//! Only the stdio adapter owns the protocol streams and request lifetimes.
use super::{
    Access, Capability, ENVIRONMENT, Failure, MAX_REQUEST, Runtime, VERSION, argument,
    capabilities, execute, output,
};
use crate::errors::AppResult;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, Read, Write};
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::Builder;

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;

// The handshake only negotiates legacy revisions. Modern requests carry their own metadata.
const MODERN: &str = "2026-07-28";
const LEGACY: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
const CLIENT_KEY: &str = "io.modelcontextprotocol/clientInfo";
const CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
const INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";

enum Method {
    Initialize(&'static str),
    Discover,
    Ping,
    List,
    Call(usize, Value),
}

struct Request {
    id: Value,
    modern: bool,
    method: Method,
    cancelled: Arc<AtomicBool>,
    suppress_reply: AtomicBool,
}

impl Request {
    fn cancel(&self) {
        if !matches!(self.method, Method::Initialize(_)) {
            self.suppress_reply.store(true, Ordering::Release);
            self.cancelled.store(true, Ordering::Release);
        }
    }
}

#[derive(Clone, Copy)]
enum Interruption {
    Disconnect,
    Backpressure,
}

enum Frame {
    Message(Arc<Request>),
    Failure(Value),
}

type Pending = Arc<Mutex<HashMap<Value, Arc<Request>>>>;

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    New,
    Initializing,
    Ready,
}

#[derive(Default)]
struct Protocol {
    phase: Phase,
    // Legacy IDs are unique for the session. Modern IDs can be reused after delivery.
    legacy_ids: HashSet<Value>,
    legacy_bytes: usize,
    pending: Pending,
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    // MCP error envelopes omit an unreadable ID. Both SDK generations reject a null ID.
    let mut reply = json!({"jsonrpc":"2.0","error":{"code":code,"message":message}});
    if !id.is_null() {
        reply["id"].clone_from(id);
    }
    reply
}

fn valid_id(id: &Value) -> bool {
    id.is_string() || id.is_i64() || id.is_u64()
}

fn valid_identity(value: &Value) -> bool {
    value["name"].is_string() && value["version"].is_string()
}

fn valid_params(body: &Value) -> bool {
    body.get("params").is_none_or(Value::is_object)
        && body["params"].get("_meta").is_none_or(Value::is_object)
}

impl Protocol {
    fn notify(&mut self, method: &str, params: &Value) {
        match method {
            "notifications/initialized" if self.phase == Phase::Initializing => {
                self.phase = Phase::Ready
            }
            "notifications/cancelled"
                if valid_id(&params["requestId"])
                    && params.get("reason").is_none_or(Value::is_string) =>
            {
                if let Some(request) = self
                    .pending
                    .lock()
                    .expect("pending requests")
                    .get(&params["requestId"])
                {
                    request.cancel();
                }
            }
            _ => {}
        }
    }

    fn method(
        &mut self,
        id: &Value,
        name: &str,
        params: &mut Value,
        modern: bool,
        tools: &[Capability],
    ) -> Result<Method, Value> {
        let invalid = |message| error(id, -32602, message);
        let meta = &params["_meta"];
        if modern {
            let Some(requested) = meta[VERSION_KEY].as_str() else {
                return Err(invalid("Expected protocol version metadata"));
            };
            if requested != MODERN {
                let mut failure = error(id, -32022, "Unsupported protocol version");
                failure["error"]["data"] = json!({"requested":requested,"supported":[MODERN]});
                return Err(failure);
            }
            if !meta[CAPABILITIES_KEY].is_object()
                || meta
                    .get(CLIENT_KEY)
                    .is_some_and(|info| !valid_identity(info))
            {
                return Err(invalid("Invalid client capabilities or identity"));
            }
        }
        match name {
            "server/discover" => Ok(Method::Discover),
            "initialize" if !modern => {
                if self.phase != Phase::New {
                    return Err(error(id, -32600, "Already initialized"));
                }
                let Some(requested) = params["protocolVersion"].as_str() else {
                    return Err(invalid("Expected protocolVersion"));
                };
                if !params["capabilities"].is_object() || !valid_identity(&params["clientInfo"]) {
                    return Err(invalid("Invalid client capabilities or identity"));
                }
                self.phase = Phase::Initializing;
                let version = LEGACY
                    .into_iter()
                    .find(|v| *v == requested)
                    .unwrap_or(LEGACY[0]);
                Ok(Method::Initialize(version))
            }
            "ping" if !modern => Ok(Method::Ping),
            _ if !modern && self.phase != Phase::Ready => {
                Err(error(id, -32600, "Initialize the server first"))
            }
            "tools/list" if params.get("cursor").is_some() => Err(invalid("Invalid cursor")),
            "tools/list" => Ok(Method::List),
            "tools/call" => {
                let Some(index) = tools.iter().position(|tool| params["name"] == tool.name) else {
                    return Err(invalid("Unknown or unavailable tool"));
                };
                let arguments = match params.get_mut("arguments") {
                    None => json!({}),
                    Some(input) if input.is_object() => input.take(),
                    Some(_) => return Err(invalid("Expected an arguments object")),
                };
                Ok(Method::Call(index, arguments))
            }
            _ => Err(error(id, -32601, "Method not found")),
        }
    }

    fn register_id(&mut self, id: &Value, modern: bool) -> Result<(), Value> {
        if self
            .pending
            .lock()
            .expect("pending requests")
            .contains_key(id)
            || (!modern && self.legacy_ids.contains(id))
        {
            return Err(error(id, -32600, "Duplicate request ID"));
        }
        if !modern {
            // Keep replay protection bounded even when every legacy ID is a large string.
            let bytes = size_of::<Value>() + id.as_str().map_or(0, str::len);
            if self.legacy_bytes + bytes > MAX_REQUEST as usize {
                return Err(error(
                    id,
                    -32603,
                    "Legacy request ID history full. Start a new connection.",
                ));
            }
            self.legacy_ids.insert(id.clone());
            self.legacy_bytes += bytes;
        }
        Ok(())
    }

    fn accept(&mut self, body: &mut Value, tools: &[Capability]) -> Option<Frame> {
        let id = &body["id"];
        if body["jsonrpc"] != "2.0"
            || !body["method"].is_string()
            || (body.get("id").is_some() && !valid_id(id))
        {
            return Some(Frame::Failure(error(
                if valid_id(id) { id } else { &Value::Null },
                -32600,
                "Invalid request",
            )));
        }
        let name = body["method"].as_str()?;
        if body.get("id").is_none() {
            if valid_params(body) {
                self.notify(name, &body["params"]);
            }
            return None;
        }
        if !valid_params(body) {
            return Some(Frame::Failure(error(
                id,
                -32602,
                "Expected params and metadata objects",
            )));
        }
        let meta = &body["params"]["_meta"];
        let modern = name == "server/discover"
            || [VERSION_KEY, CAPABILITIES_KEY, CLIENT_KEY]
                .iter()
                .any(|key| meta.get(*key).is_some());
        if let Err(failure) = self.register_id(id, modern) {
            return Some(Frame::Failure(failure));
        }
        let id = body["id"].take();
        let method = body["method"].take();
        let method = match self.method(&id, method.as_str()?, &mut body["params"], modern, tools) {
            Ok(method) => method,
            Err(failure) => return Some(Frame::Failure(failure)),
        };
        let request = Arc::new(Request {
            id,
            modern,
            method,
            cancelled: Arc::default(),
            suppress_reply: AtomicBool::new(false),
        });
        self.pending
            .lock()
            .expect("pending requests")
            .insert(request.id.clone(), Arc::clone(&request));
        Some(Frame::Message(request))
    }

    // A closed input pipe can still have a client waiting for read results. Revoke only mutations.
    fn interrupt_writes(&self, tools: &[Capability], reason: Interruption) {
        for request in self.pending.lock().expect("pending requests").values() {
            if let Method::Call(index, _) = request.method
                && tools[index].access == Access::Apply
            {
                match reason {
                    Interruption::Disconnect => request.cancel(),
                    Interruption::Backpressure => request.cancelled.store(true, Ordering::Release),
                }
            }
        }
    }
}

fn describe(tool: &Capability) -> Value {
    json!({"name":tool.name,"description":tool.description,"inputSchema":tool.schema,
        "annotations":{"readOnlyHint":tool.access!=Access::Apply,"destructiveHint":tool.access==Access::Apply,"openWorldHint":false}})
}

fn response(runtime: &mut Runtime, tools: &[Capability], request: &Request) -> Value {
    let info = json!({"name":"pyxis-ad-astra","version":VERSION});
    let mut result = match &request.method {
        Method::Initialize(version) => {
            json!({"protocolVersion":version,"serverInfo":info,"capabilities":{"tools":{}}})
        }
        Method::Discover => json!({"supportedVersions":[MODERN],"capabilities":{"tools":{}}}),
        Method::Ping => json!({}),
        Method::List => {
            let mut list = json!({});
            list["tools"] = tools.iter().map(describe).collect();
            list
        }
        Method::Call(index, input) => {
            runtime.cancelled = Arc::clone(&request.cancelled);
            let (value, failed) = match execute(runtime, &tools[*index], input) {
                Ok(value) => (value, false),
                Err(error) => (json!(error), true),
            };
            let mut result =
                json!({"content":[{"type":"text","text":value.to_string()}],"isError":failed});
            result["structuredContent"] = value;
            result
        }
    };
    if request.modern {
        result["resultType"] = json!("complete");
        result["_meta"][INFO_KEY] = info;
        if matches!(request.method, Method::Discover | Method::List) {
            // The launch grant is private to this process and can change on every restart.
            result["ttlMs"] = json!(0);
            result["cacheScope"] = json!("private");
        }
    }
    let mut reply = json!({"jsonrpc":"2.0","id":request.id});
    reply["result"] = result;
    reply
}

// Bound the payload independently of LF or CRLF and drain an oversized frame before resuming.
fn receive(
    mut input: impl BufRead,
    tx: &SyncSender<Frame>,
    protocol: &mut Protocol,
    tools: &[Capability],
) -> AppResult<()> {
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if input
            .by_ref()
            .take(MAX_REQUEST + 2)
            .read_until(b'\n', &mut bytes)?
            == 0
        {
            break;
        }
        let line = bytes
            .strip_suffix(b"\r\n")
            .or_else(|| bytes.strip_suffix(b"\n"))
            .unwrap_or(&bytes);
        let oversized = line.len() as u64 > MAX_REQUEST;
        if oversized && !bytes.ends_with(b"\n") {
            input.skip_until(b'\n')?;
        }
        let frame = match (!oversized)
            .then(|| serde_json::from_slice(line))
            .and_then(Result::ok)
        {
            Some(mut body) => match protocol.accept(&mut body, tools) {
                Some(frame) => frame,
                None => continue,
            },
            None => Frame::Failure(error(&Value::Null, -32700, "Malformed or oversized JSON")),
        };
        if !oversized && !bytes.ends_with(b"\n") {
            protocol.interrupt_writes(tools, Interruption::Disconnect);
        }
        match tx.try_send(frame) {
            Ok(()) => {}
            Err(TrySendError::Disconnected(_)) => break,
            Err(TrySendError::Full(frame)) => {
                // A blocked reader cannot see cancellation or EOF. Revoke pending writes before waiting
                // for room and preserve every piped read in order.
                protocol.interrupt_writes(tools, Interruption::Backpressure);
                if tx.send(frame).is_err() {
                    break;
                }
            }
        }
    }
    Ok(())
}

fn deliver(
    out: &mut impl Write,
    pending: &Pending,
    request: &Request,
    reply: Option<&Value>,
) -> Result<(), Failure> {
    let release = || {
        pending
            .lock()
            .expect("pending requests")
            .remove(&request.id);
    };
    if let Some(reply) = reply
        && !request.suppress_reply.load(Ordering::Acquire)
    {
        // A client may issue its next request as soon as it sees LF, before
        // write or flush returns. Keep the ID through the entire JSON body,
        // and never remove a successor or hold the registry lock over I/O.
        output::send_frame(out, reply, false, release)
    } else {
        release();
        Ok(())
    }
}

/// Serve a single launch grant over newline-delimited JSON-RPC until EOF or a stream failure.
pub(super) fn run(runtime: &mut Runtime) -> Result<(), Failure> {
    let mut output = io::stdout().lock();
    let options = &runtime.options;
    if options.help {
        let help = format!(
            "pyxis-ad-astra.exe mcp [stdio] --project DIR\n{ENVIRONMENT}\nUse a local MCP client with UTF-8 stdin/stdout. Approval belongs to the client."
        );
        return if options.json {
            output::send(
                &mut output,
                &json!({"version":VERSION,"transport":"stdio","help":help}),
                false,
            )
        } else {
            output::text(&mut output, &help)
        };
    }
    if options.project.is_none()
        || options.input.is_some()
        || options.stdin
        || options.json
        || (!options.words.is_empty() && options.words != ["stdio"])
    {
        return Err(argument("Expected mcp [stdio] --project DIR. See mcp --help").into());
    }
    let tools: Arc<[Capability]> = capabilities(options, runtime.persistent).into();
    let registry = Arc::clone(&tools);
    let mut protocol = Protocol::default();
    let pending = Arc::clone(&protocol.pending);
    let (sender, receiver) = mpsc::sync_channel(16);
    let reader = Builder::new().name("mcp-stdin".into()).spawn(move || {
        let result = receive(io::stdin().lock(), &sender, &mut protocol, &registry);
        protocol.interrupt_writes(&registry, Interruption::Disconnect);
        result
    })?;
    for frame in receiver {
        let request = match frame {
            Frame::Failure(value) => {
                output::send(&mut output, &value, false)?;
                continue;
            }
            Frame::Message(request) => request,
        };
        let reply = (!request.suppress_reply.load(Ordering::Acquire)).then(|| {
            if request.cancelled.load(Ordering::Acquire) {
                error(
                    &request.id,
                    -32603,
                    "Input queue full. This write did not start.",
                )
            } else {
                response(runtime, &tools, &request)
            }
        });
        deliver(&mut output, &pending, &request, reply.as_ref())?;
    }
    reader
        .join()
        .map_err(|_| argument("MCP input thread failed"))?
        .map_err(Failure::from)
}
