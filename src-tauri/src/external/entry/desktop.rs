//! Bind requests from the local pipe to live desktop sessions and their write guards.
use crate::errors::{AppError, AppResult};
use crate::external::{
    Access, Options, Runtime, VERSION, argument, capabilities, check, check_write_grant,
    execute_local,
};
use crate::models::ResourceSource;
use crate::services::{app_lifecycle, project};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    version: String,
    project_identity: [u8; 24],
    access: Access,
    delete: bool,
    replace: bool,
    name: String,
    input: Value,
}

fn context(root: &str, request: &Request) -> AppResult<(Runtime, Vec<String>)> {
    let projects = project::registered_manifests(root, ResourceSource::Mod)?;
    let current = projects
        .first()
        .ok_or_else(|| AppError::message("bridge.not_open", "The desktop project has closed"))?;
    project::ensure_desktop_project(&current.session_id, root, request.project_identity)?;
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
        access: request.access,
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
    let (mut runtime, ids) = context(root, &request)?;
    let tool = capabilities(&runtime.options, runtime.persistent)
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
        return execute_local(&mut runtime, &tool, &request.input, None);
    }
    app_lifecycle::with_external_write_guard(app, &ids, |guard| {
        let (mut desktop, registered) = context(root, &request)?;
        if registered != ids {
            return Err(AppError::message(
                "bridge.busy",
                "Desktop editors have changed",
            ));
        }
        desktop.options.delete = request.delete;
        desktop.options.replace = request.replace;
        execute_local(
            &mut desktop,
            &tool,
            &request.input,
            Some(Box::new(|changes| guard.confirm(changes, confirm))),
        )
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

#[cfg(test)]
mod tests {
    use super::{Request, VERSION, context};
    use crate::io;
    use crate::services::project::test_support::project_workspace;
    use crate::services::project::{PerformanceTrace, open_project_session_traced};
    use crate::test_support;
    use serde_json::json;
    use std::fs;

    #[test]
    fn the_desktop_rechecks_the_authorized_identity_after_handoff() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("desktop_handoff");
        let root = work.join("project");
        fs::create_dir(&root).unwrap();
        let mut request: Request = serde_json::from_value(json!({
            "version":VERSION,"projectIdentity":io::project_directory_identity(&root).unwrap(),
            "access":"read","delete":false,"replace":false,"name":"project_inspect","input":{}
        }))
        .unwrap();
        fs::rename(&root, work.join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("mod_info.json"), "{}").unwrap();
        let project =
            open_project_session_traced(&root, None, &mut PerformanceTrace::new("fixture"))
                .unwrap();
        let Err(error) = context(&project.mod_root, &request) else {
            panic!("a request for a different project reached the new owner");
        };
        assert_eq!(error.code(), "session.root_changed");
        request.project_identity = io::project_directory_identity(&root).unwrap();
        assert_eq!(
            context(&project.mod_root, &request).unwrap().1,
            [project.session_id]
        );
        work.close().unwrap();
    }
}
