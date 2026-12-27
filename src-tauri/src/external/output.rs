//! Standard output is a delivery boundary. Once a publication is reported,
//! a broken stream cannot undo it or authorize another attempt.
use super::Failure;
use serde_json::{Value, json};
use std::io::{Error, Write};

fn failed(error: &Error, value: &Value) -> Failure {
    let payload = value
        .get("result")
        .and_then(|result| result.get("structuredContent"))
        .unwrap_or(value);
    let mut diagnostic = json!({"code":"external.output_failed","message":format!("Failed to deliver the response: {error}")});
    for key in ["planId", "committed", "verified", "target"] {
        if let Some(value) = payload.get(key) {
            diagnostic[key] = value.clone();
        }
    }
    if payload["committed"] == true || payload["committedStage"].is_string() {
        diagnostic["committed"] = json!(true);
        diagnostic["committedStage"] = payload
            .get("committedStage")
            .cloned()
            .unwrap_or_else(|| json!("delivery"));
        diagnostic["recovery"] = json!("change_verify");
        diagnostic["message"] = json!(format!(
            "Files were committed. Verify the reviewed files before any further changes. Failed to deliver the response: {error}"
        ));
    }
    Failure(diagnostic)
}

/// Emit one UTF-8 JSON response. Serde's I/O errors and a failing terminator or
/// flush all refer to delivery, even if the client already consumed a prefix.
pub(super) fn send(out: &mut impl Write, value: &Value, pretty: bool) -> Result<(), Failure> {
    send_frame(out, value, pretty, || {})
}

/// Invoke the frame owner after the JSON body and before publishing the terminator.
pub(super) fn send_frame(
    out: &mut impl Write,
    value: &Value,
    pretty: bool,
    before_terminator: impl FnOnce(),
) -> Result<(), Failure> {
    let result = if pretty {
        serde_json::to_writer_pretty(&mut *out, value)
    } else {
        serde_json::to_writer(&mut *out, value)
    };
    result
        .map_err(Error::from)
        .and_then(|()| {
            before_terminator();
            out.write_all(b"\n")
        })
        .and_then(|()| out.flush())
        .map_err(|error| failed(&error, value))
}

/// Keep diagnostics for human-readable help on the same channel as other output failures.
pub(super) fn text(out: &mut impl Write, value: &str) -> Result<(), Failure> {
    writeln!(out, "{value}")
        .and_then(|()| out.flush())
        .map_err(|error| failed(&error, &Value::Null))
}
