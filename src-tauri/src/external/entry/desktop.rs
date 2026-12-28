//! Bind requests from the local pipe to live desktop sessions and their write guards.
use crate::errors::{AppError, AppResult};
use crate::external::{
    Access, Capability, Operation, Options, Runtime, VERSION, argument, capabilities, check,
    check_write_grant, execute_local,
};
use crate::models::ResourceSource;
use crate::services::{app_lifecycle, project, write_recovery};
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

fn context(root: &str, request: &Request) -> AppResult<(Runtime, Vec<String>, Capability)> {
    let projects = project::registered_manifests(root, ResourceSource::Mod)?;
    let current = projects
        .first()
        .ok_or_else(|| AppError::message("bridge.not_open", "The desktop project has closed"))?;
    project::ensure_desktop_project(&current.session_id, root, request.project_identity)?;
    let ids = projects
        .iter()
        .map(|project| project.session_id.clone())
        .collect();
    let options = Options {
        desktop: true,
        project: Some(current.mod_root.clone()),
        access: request.access,
        delete: request.delete,
        replace: request.replace,
        ..Options::default()
    };
    let mut runtime = Runtime::new(options, false);
    let tool = capabilities(&runtime.options, runtime.persistent)
        .into_iter()
        .find(|item| item.name == request.name)
        .ok_or_else(|| AppError::message("external.denied", "Unavailable desktop operation"))?;
    runtime.sessions.push(current.clone());
    // Recovery only reads the authorized project. A pending reference must not block it.
    if tool.operation.is_recovery() {
        return Ok((runtime, ids, tool));
    }
    let references = project::reference_sources()?;
    let before = references.preceding_filter(&current.session_id);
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
        runtime.sessions.push(reference);
    }
    runtime.options.order = Some(position);
    Ok((runtime, ids, tool))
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
    let (mut runtime, ids, tool) = context(root, &request)?;
    check(&runtime, &tool, &request.input)?;
    if tool.access != Access::Apply {
        return execute_local(&mut runtime, &tool, &request.input, None);
    }
    if matches!(tool.operation, Operation::RecoveryAcknowledge) {
        // Holding all draft editors would block acknowledgement of the very
        // interruption preventing them from saving. Only private metadata changes.
        let session = ids.first().expect("an authorized desktop project");
        let result = project::with_project_openings_held(session, || {
            execute_local(
                &mut runtime,
                &tool,
                &request.input,
                Some(Box::new(|_| {
                    confirm()?;
                    project::ensure_desktop_project(session, root, request.project_identity)
                })),
            )
        })?;
        write_recovery::notify_acknowledged(
            app,
            request.input["reviewId"]
                .as_str()
                .expect("acknowledged review ID"),
        );
        return Ok(result);
    }
    check_write_grant(&runtime.options, &request.input)?;
    app_lifecycle::with_external_write_guard(app, &ids, |guard| {
        let (mut desktop, registered, tool) = context(root, &request)?;
        if registered != ids {
            return Err(AppError::message(
                "bridge.busy",
                "Desktop editors have changed",
            ));
        }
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
    use crate::services::project::{self, PerformanceTrace, open_project_session_traced};
    use crate::test_support;
    use serde_json::json;
    use std::fs;
    use std::slice;

    #[test]
    fn recovery_inspects_only_the_authorized_project_while_a_reference_is_pending() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("desktop_recovery");
        let open = |name| {
            let root = work.join(name);
            fs::create_dir(&root).unwrap();
            fs::write(root.join("mod_info.json"), "{}").unwrap();
            open_project_session_traced(&root, None, &mut PerformanceTrace::new("fixture")).unwrap()
        };
        let current = open("current");
        let reference = open("reference");
        project::set_reference_sources(slice::from_ref(&reference.session_id)).unwrap();
        project::mark_session_pending(&reference.session_id).unwrap();
        let mut request: Request = serde_json::from_value(json!({
            "version":VERSION,"projectIdentity":io::project_directory_identity(&work.join("current")).unwrap(),
            "access":"apply","delete":false,"replace":false,"name":"project_inspect","input":{}
        }))
        .unwrap();
        let Err(error) = context(&current.mod_root, &request) else {
            panic!("regular inspection accepted an unavailable reference");
        };
        assert_eq!(error.code(), "session.content_pending");
        for name in ["recovery_status", "recovery_acknowledge"] {
            request.name = name.into();
            let runtime = context(&current.mod_root, &request).unwrap().0;
            assert_eq!(runtime.sessions.len(), 1);
            assert_eq!(runtime.sessions[0].session_id, current.session_id);
        }
        request.project_identity = io::project_directory_identity(&work.join("reference")).unwrap();
        let Err(error) = context(&current.mod_root, &request) else {
            panic!("the reference identity granted access to the current project's receipt");
        };
        assert_eq!(error.code(), "session.root_changed");
        work.close().unwrap();
    }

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
