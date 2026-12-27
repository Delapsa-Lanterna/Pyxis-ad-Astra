//! Desktop cooperation speaks only the registered operations over an authenticated local pipe.
use super::{
    Access, Capability, Failure, Options, Runtime, VERSION, argument, capabilities, check,
    check_write_grant, execute_local,
};
use crate::errors::{AppError, AppResult};
use crate::models::ResourceSource;
use crate::services::{app_lifecycle, project, project_session};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::atomic::AtomicBool;
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    version: String,
    access: Access,
    delete: bool,
    replace: bool,
    name: String,
    input: Value,
}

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

fn context(root: &str, access: Access) -> AppResult<(Runtime, Vec<String>)> {
    let projects = project::registered_manifests(root, ResourceSource::Mod)?;
    let current = projects
        .first()
        .ok_or_else(|| AppError::message("bridge.not_open", "The desktop project has closed"))?;
    project::ensure_project_session_mod_root(&current.session_id, root)?;
    let ids = projects
        .iter()
        .map(|project| project.session_id.clone())
        .collect();
    let references = project::reference_sources()?;
    let before = references.preceding_filter(&current.session_id);
    let mut sessions = vec![current.clone()];
    let mut position = 0;
    for item in references
        .sources
        .iter()
        .filter(|r| r.session_id != current.session_id)
    {
        let reference = project::current_project_manifest(&item.session_id)?;
        if before(&item.session_id) {
            position += 1;
        }
        sessions.push(reference);
    }
    let options = Options {
        desktop: true,
        project: Some(current.mod_root.clone()),
        access,
        order: Some(position),
        ..Options::default()
    };
    let mut runtime = Runtime::new(options, false);
    runtime.sessions = sessions;
    Ok((runtime, ids))
}

fn handle(
    app: &AppHandle,
    root: &str,
    request: Value,
    confirm: impl FnOnce() -> AppResult<()>,
) -> AppResult<Value> {
    let request: Request = serde_json::from_value(request)?;
    if request.version != VERSION {
        return Err(argument("Desktop version mismatch"));
    }
    let (mut runtime, ids) = context(root, request.access)?;
    let tool = capabilities(&runtime.options)
        .into_iter()
        .find(|item| item.name == request.name)
        .ok_or_else(|| AppError::message("external.denied", "Unavailable desktop operation"))?;
    runtime.options.delete = request.delete;
    runtime.options.replace = request.replace;
    check(&runtime, &tool, &request.input)?;
    if tool.access == Access::Apply {
        check_write_grant(&runtime.options, &request.input)?;
    }
    if tool.access != Access::Apply {
        return execute_local(&mut runtime, &tool, &request.input, |_| confirm());
    }
    app_lifecycle::with_external_write_guard(app, &ids, |verify_windows| {
        let _pause = project::hold_session_openings()?;
        let (mut desktop, registered) = context(root, request.access)?;
        if registered != ids {
            return Err(AppError::message(
                "bridge.busy",
                "Desktop editors have changed",
            ));
        }
        desktop.options.delete = request.delete;
        desktop.options.replace = request.replace;
        execute_local(&mut desktop, &tool, &request.input, |_| {
            confirm()?;
            verify_windows()
        })
    })
}

pub(crate) fn desktop_request(
    app: &AppHandle,
    root: &str,
    _pid: u32,
    request: Value,
    confirm: Box<dyn FnOnce() -> AppResult<()> + Send>,
) -> Value {
    match handle(app, root, request, confirm) {
        Ok(value) => json!({"result":value}),
        Err(error) => json!({"error":error}),
    }
}
