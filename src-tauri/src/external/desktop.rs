//! Send an authorized project request to its desktop session.
use super::{Capability, Failure, Options, VERSION, argument};
use crate::errors::AppError;
use crate::services::project_session;
use serde_json::{Value, json};
use std::sync::atomic::AtomicBool;

pub(super) fn forward(
    options: &Options,
    tool: &Capability,
    input: &Value,
    cancelled: &AtomicBool,
) -> Result<Value, Failure> {
    let path = options
        .project
        .as_deref()
        .ok_or_else(|| argument("--project is required"))?;
    let body = json!({"version":VERSION,"access":options.access.name(),"name":tool.name,"input":input,"delete":options.delete,"replace":options.replace});
    let response = project_session::request_desktop_project(path, &body, cancelled)?;
    if let Some(value) = response.get("result") {
        return Ok(value.clone());
    }
    if let Some(value) = response
        .get("error")
        .filter(|error| error["code"].is_string())
    {
        return Err(Failure(value.clone()));
    }
    Err(AppError::message(
        "bridge.uncertain",
        "Invalid desktop response. Check the files before submitting another write.",
    )
    .into())
}
