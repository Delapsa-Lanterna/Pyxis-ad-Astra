//! Each local named-pipe connection carries one request and one response.
use super::project_ownership::{self, ProjectOwnership};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use channel::Channel;
use security::Peer;
use serde_json::{Value, json};
use std::io::{Error, ErrorKind, Result as IoResult, Write};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::Path;
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{Builder, JoinHandle};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_NO_DATA, ERROR_PIPE_BUSY};

mod channel;
mod security;

// All frames start with a little-endian PID and byte length. Only the listener
// may send an empty frame, once, to request a fresh decision before publication.
const GREETING: &[u8] = concat!("PyxisAdAstra/2/", env!("CARGO_PKG_VERSION")).as_bytes();
const DECISION_LIMIT: usize = b"false".len();
const REQUEST_LIMIT: usize = 8 * 1024 * 1024;
const RESPONSE_LIMIT: usize = 16 * 1024 * 1024;
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_WAIT: Duration = Duration::from_secs(60);

fn wide(name: &str) -> Vec<u16> {
    name.encode_utf16().chain([0]).collect()
}

struct Frame {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for Frame {
    fn write(&mut self, data: &[u8]) -> IoResult<usize> {
        if data.len() > self.limit - self.bytes.len() {
            return Err(Error::new(
                ErrorKind::FileTooLarge,
                "Project bridge JSON frame exceeds its byte limit",
            ));
        }
        self.bytes.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> IoResult<()> {
        Ok(())
    }
}

fn encode(value: &Value, limit: usize) -> IoResult<Vec<u8>> {
    let mut frame = Frame {
        bytes: vec![0; 8],
        limit: limit + 8,
    };
    serde_json::to_writer(&mut frame, value)?;
    let length = (frame.bytes.len() - 8) as u32;
    frame.bytes[..4].copy_from_slice(&process::id().to_le_bytes());
    frame.bytes[4..8].copy_from_slice(&length.to_le_bytes());
    Ok(frame.bytes)
}

fn header(channel: &Channel, peer: &Peer, end: Instant) -> IoResult<usize> {
    let mut pid = [0; 4];
    let mut length = [0; 4];
    channel.read(&mut pid, end)?;
    peer.check(u32::from_le_bytes(pid))?;
    channel.read(&mut length, end)?;
    Ok(u32::from_le_bytes(length) as usize)
}

fn payload(channel: &Channel, length: usize, limit: usize, end: Instant) -> IoResult<Value> {
    if !(1..=limit).contains(&length) {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "Invalid project bridge frame length",
        ));
    }
    let mut data = vec![0; length];
    channel.read(&mut data, end)?;
    Ok(serde_json::from_slice(&data)?)
}

fn publication_allowed(channel: &Channel, peer: &Peer, end: Instant) -> IoResult<bool> {
    peer.check(peer.pid)?;
    let mut check = [0; 8];
    check[..4].copy_from_slice(&process::id().to_le_bytes());
    channel.write(&check, end)?;
    let length = header(channel, peer, end)?;
    let decision = payload(channel, length, DECISION_LIMIT, end)?;
    peer.check(peer.pid)?;
    channel.active()?;
    decision
        .as_bool()
        .ok_or_else(|| Error::new(ErrorKind::InvalidData, "Invalid publication decision"))
}

fn client_error(stage: &'static str, error: &Error) -> AppError {
    let code = match error.kind() {
        ErrorKind::TimedOut => "bridge.timeout",
        ErrorKind::PermissionDenied => "bridge.untrusted_peer",
        _ => stage,
    };
    AppError::message(code, format!("Project bridge ({stage}): {error}"))
}

/// Sends a single request to the owner of an authorized root. Only a missing
/// listener returns None. A lost reply after transmission is never retried.
pub(crate) fn call_project_bridge(
    root: &Path,
    request: &Value,
    timeout: Duration,
    cancelled: &AtomicBool,
) -> AppResult<Option<Value>> {
    let end = Instant::now() + timeout.min(MAX_WAIT);
    let name = project_ownership::project_pipe_name(root)?;
    let packet = encode(request, REQUEST_LIMIT)
        .map_err(|error| client_error("bridge.request_too_large", &error))?;
    let Some(pipe) =
        channel::open(&name, end).map_err(|error| client_error("bridge.unavailable", &error))?
    else {
        return Ok(None);
    };
    let peer =
        Peer::server(&pipe).map_err(|error| client_error("bridge.untrusted_peer", &error))?;
    let channel = Channel::new(pipe, None)?;
    let mut hello = [0; GREETING.len()];
    channel
        .read(&mut hello, end)
        .map_err(|error| client_error("bridge.untrusted_peer", &error))?;
    if hello != GREETING {
        return Err(AppError::message(
            "bridge.protocol",
            "Incompatible desktop bridge",
        ));
    }
    peer.check(peer.pid)
        .map_err(|error| client_error("bridge.untrusted_peer", &error))?;
    let result = channel.write(&packet, end).and_then(|()| {
        let mut length = header(&channel, &peer, end)?;
        if length == 0 {
            let decision = Value::Bool(!cancelled.load(Ordering::Acquire));
            channel.write(&encode(&decision, DECISION_LIMIT)?, end)?;
            length = header(&channel, &peer, end)?;
        }
        payload(&channel, length, RESPONSE_LIMIT, end)
    });
    result.map(Some).map_err(|error| {
        AppError::message(
            "bridge.uncertain",
            format!("The desktop may have received this request. Verify its outcome before retrying: {error}"),
        )
    })
}

/// Consume immediately before publication. A cancelled or lost caller denies the write.
pub(crate) type ConfirmPublish = Box<dyn FnOnce() -> AppResult<()> + Send>;
type Handler = dyn Fn(u32, Value, ConfirmPublish) -> Value + Send + Sync;

fn exchange(
    channel: &Channel,
    owner: &Arc<ProjectOwnership>,
    handler: &Arc<Handler>,
) -> IoResult<()> {
    let end = Instant::now() + FRAME_TIMEOUT;
    let peer = Peer::client(&channel.pipe)?;
    channel.write(GREETING, end)?;
    let length = header(channel, &peer, end)?;
    let request = payload(channel, length, REQUEST_LIMIT, end)?;
    peer.check(peer.pid)?;
    channel.active()?;
    // A user decision can outlive either endpoint. Keep the lease until the
    // accepted action finishes, while allowing shutdown to release the pipe.
    // Never give a detached handler access to the pipe or a subsequent connection.
    let check = Arc::new(channel::event()?);
    let notify = Arc::clone(&check);
    let (approve, decision) = mpsc::sync_channel(1);
    let confirm: ConfirmPublish = Box::new(move || {
        channel::signal(&notify)?;
        match decision.recv_timeout(FRAME_TIMEOUT) {
            Ok(true) => Ok(()),
            Ok(false) => Err(AppError::message(
                "plan.cancelled",
                "Cancelled before publication",
            )),
            Err(error) => Err(AppError::message(
                "bridge.cancelled",
                format!("Publication was not confirmed: {error}"),
            )),
        }
    });
    let pid = peer.pid;
    let handler = Arc::clone(handler);
    let lease = Arc::clone(owner);
    let worker = Builder::new()
        .name("project-bridge-request".into())
        .spawn(move || {
            let _lease = lease;
            handler(pid, request, confirm)
        })?;
    let end = Instant::now() + MAX_WAIT;
    if channel.wait_for(worker.as_raw_handle(), Some(&check), Some(end))? {
        let allowed = publication_allowed(channel, &peer, end.min(Instant::now() + FRAME_TIMEOUT))?;
        approve
            .send(allowed)
            .map_err(|_| Error::other("Publication check expired"))?;
        channel.wait_for(worker.as_raw_handle(), None, Some(end))?;
    }
    let response = worker
        .join()
        .map_err(|_| Error::other("Desktop bridge handler failed"))?;
    let packet = encode(&response, RESPONSE_LIMIT)?;
    let end = Instant::now() + FRAME_TIMEOUT;
    channel.write(&packet, end)?;
    // DisconnectNamedPipe discards unread bytes. Wait for the client's EOF
    // using cancellable I/O instead of a blocking FlushFileBuffers.
    match channel.read(&mut [0], end) {
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::BrokenPipe | ErrorKind::UnexpectedEof
            ) =>
        {
            Ok(())
        }
        Err(error) => Err(error),
        Ok(()) => Err(Error::new(
            ErrorKind::InvalidData,
            "Extra data after a project request",
        )),
    }
}

fn listen(
    channel: &Channel,
    owner: &Arc<ProjectOwnership>,
    handler: &Arc<Handler>,
) -> IoResult<()> {
    loop {
        match channel.accept() {
            Ok(()) => {
                if let Err(error) = exchange(channel, owner, handler) {
                    if error.kind() == ErrorKind::Interrupted {
                        return Ok(());
                    }
                    diagnostics::failure("bridge.exchange", error, json!({}));
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => return Ok(()),
            // A probing client can close before the listener starts its accept.
            Err(error) if error.raw_os_error() == Some(ERROR_NO_DATA as i32) => {}
            Err(error) => return Err(error),
        }
        channel.disconnect()?;
    }
}

/// Owns the listener for one desktop project. Dropping it interrupts pending
/// accepts and I/O, then waits for the listener to release its OS handles.
#[derive(Debug)]
pub(crate) struct ProjectBridge {
    stop: Arc<OwnedHandle>,
    listener: Option<JoinHandle<()>>,
}

impl Drop for ProjectBridge {
    fn drop(&mut self) {
        if let Err(error) = channel::signal(&self.stop) {
            diagnostics::fault("bridge.stop", error, json!({}));
            return;
        }
        if let Some(worker) = self.listener.take()
            && worker.join().is_err()
        {
            diagnostics::fault(
                "bridge.listener",
                Error::other("Desktop bridge listener failed"),
                json!({}),
            );
        }
    }
}

/// Binds a single, logon-restricted endpoint to the existing lease. A verified
/// client PID and decoded JSON are passed to the handler once per request.
pub(crate) fn start_project_bridge(
    owner: &Arc<ProjectOwnership>,
    handler: impl Fn(u32, Value, ConfirmPublish) -> Value + Send + Sync + 'static,
) -> AppResult<ProjectBridge> {
    let pipe = security::listener(&owner.pipe_name()).map_err(|error| {
        let code = if matches!(
            error.raw_os_error().map(|code| code as u32),
            Some(ERROR_ACCESS_DENIED | ERROR_PIPE_BUSY)
        ) {
            "bridge.in_use"
        } else {
            "bridge.unavailable"
        };
        AppError::message(code, format!("Create desktop project pipe: {error}"))
    })?;
    let stop = Arc::new(channel::event()?);
    let channel = Channel::new(pipe, Some(Arc::clone(&stop)))?;
    let owner = Arc::clone(owner);
    let handler: Arc<Handler> = Arc::new(handler);
    let worker = Builder::new()
        .name("project-bridge-listener".into())
        .spawn(move || {
            if let Err(error) = listen(&channel, &owner, &handler) {
                diagnostics::fault("bridge.listener", error, json!({}));
            }
        })?;
    Ok(ProjectBridge {
        stop,
        listener: Some(worker),
    })
}
