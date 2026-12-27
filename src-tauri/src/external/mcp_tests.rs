use super::{CAPABILITIES_KEY, Frame, MODERN, Protocol, VERSION_KEY, deliver, receive};
use crate::external::{Access, Options, capabilities};
use serde_json::{Value, json};
use std::io::{self, Write};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc;

fn call(id: &Value, name: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{
        "_meta":{(VERSION_KEY):MODERN,(CAPABILITIES_KEY):{}},"name":name
    }})
}

// Model a client that replies in the instant it sees a frame boundary,
// before stdio returns control to the sender.
struct ImmediateClient {
    protocol: Protocol,
    request: Value,
    response: Vec<u8>,
    next: Option<Frame>,
}

impl Write for ImmediateClient {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes == b"\n" {
            assert!(self.next.is_none());
            let value: Value = serde_json::from_slice(&self.response).unwrap();
            assert_eq!(value["id"], self.request["id"]);
            self.next = self.protocol.accept(&mut self.request, &[]);
        } else {
            assert!(
                self.protocol
                    .pending
                    .lock()
                    .unwrap()
                    .contains_key(&self.request["id"]),
                "a partial frame must still own its ID"
            );
            self.response.extend_from_slice(bytes);
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn modern_id_is_reusable_when_the_client_receives_the_newline() {
    let mut client = ImmediateClient {
        protocol: Protocol::default(),
        request: json!({"jsonrpc":"2.0","id":787,"method":"server/discover","params":{
            "_meta":{(VERSION_KEY):MODERN,(CAPABILITIES_KEY):{}}
        }}),
        response: Vec::new(),
        next: None,
    };
    let Some(Frame::Message(first)) = client.protocol.accept(&mut client.request.clone(), &[])
    else {
        panic!("Expected the initial discovery request")
    };
    let pending = Arc::clone(&client.protocol.pending);
    let reply = json!({"jsonrpc":"2.0","id":787,"result":{"text":"a\nb"}});
    assert!(deliver(&mut client, &pending, &first, Some(&reply)).is_ok());
    let Some(Frame::Message(next)) = client.next else {
        panic!("The full line was delivered before the ID became reusable")
    };
    let mut cancel =
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":787}});
    assert!(client.protocol.accept(&mut cancel, &[]).is_none());
    assert!(!first.cancelled.load(Ordering::Acquire));
    assert!(next.cancelled.load(Ordering::Acquire));
    assert!(deliver(&mut Vec::new(), &pending, &next, None).is_ok());
    assert!(pending.lock().unwrap().is_empty());
}

#[test]
fn duplicate_ids_cannot_displace_the_original_cancellation_target() {
    let tools = capabilities(&Options::default(), true);
    let mut protocol = Protocol::default();
    let Frame::Message(original) = protocol
        .accept(&mut call(&json!(1), "project_inspect"), &tools)
        .unwrap()
    else {
        panic!("Expected the first request")
    };
    let Frame::Message(text) = protocol
        .accept(&mut call(&json!("1"), "project_inspect"), &tools)
        .unwrap()
    else {
        panic!("String IDs are distinct")
    };
    let Frame::Failure(duplicate) = protocol
        .accept(&mut call(&json!(1), "project_inspect"), &tools)
        .unwrap()
    else {
        panic!("Expected duplicate ID failure")
    };
    assert_eq!(duplicate["error"]["code"], -32600);
    let mut cancel =
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}});
    assert!(protocol.accept(&mut cancel, &tools).is_none());
    assert!(original.cancelled.load(Ordering::Acquire));
    assert!(!text.cancelled.load(Ordering::Acquire));
}

#[test]
fn an_unterminated_final_call_cannot_write_on_a_closed_pipe() {
    let tools = capabilities(
        &Options {
            access: Access::Apply,
            build: true,
            deploy: true,
            ..Options::default()
        },
        true,
    );
    for tool in &tools {
        let bytes = serde_json::to_vec(&call(&json!(9), tool.name)).unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        receive(bytes.as_slice(), &tx, &mut Protocol::default(), &tools).unwrap();
        let Frame::Message(request) = rx.try_recv().unwrap() else {
            panic!("Expected a parsed call")
        };
        assert_eq!(
            request.cancelled.load(Ordering::Acquire),
            tool.access == Access::Apply,
            "{}",
            tool.name
        );
    }
}

#[test]
fn legacy_id_history_is_bounded_even_for_large_string_ids() {
    let mut protocol = Protocol::default();
    let mut ping = json!({"jsonrpc":"2.0","method":"ping","id":"a".repeat(4*1024*1024)});
    assert!(matches!(
        protocol.accept(&mut ping, &[]),
        Some(Frame::Message(_))
    ));
    let mut next = json!({"jsonrpc":"2.0","method":"ping","id":"b".repeat(4*1024*1024+1)});
    let Some(Frame::Failure(response)) = protocol.accept(&mut next, &[]) else {
        panic!("Expected a bounded legacy ID history")
    };
    assert_eq!(response["error"]["code"], -32603);
}
