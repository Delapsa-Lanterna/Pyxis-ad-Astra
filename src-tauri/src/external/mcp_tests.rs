use super::{CAPABILITIES_KEY, Frame, MODERN, Protocol, VERSION_KEY, receive};
use crate::external::{Access, Options, capabilities};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::sync::mpsc;

fn call(id: &Value, name: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{
        "_meta":{(VERSION_KEY):MODERN,(CAPABILITIES_KEY):{}},"name":name
    }})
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
