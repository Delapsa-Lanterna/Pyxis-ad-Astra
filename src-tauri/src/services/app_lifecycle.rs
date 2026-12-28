use crate::diagnostics;
use crate::errors::{AppError, AppResult, ErrorDiagnostic};
use crate::models::{
    AppSettings, CloseDecision, CloseDocument, CloseIntent, ClosePhase, CloseResult, CloseScope,
    CloseStatus,
};
use crate::services::{
    app_lifecycle, app_log, file_history, java_analysis, java_project, performance_monitor,
    project, project_sync, windows, workspace_persistence,
};
use crate::services::{configure_media_cache, media_cache_usage};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::slice;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(any(test, windows))]
mod external_write;
#[cfg(any(test, windows))]
pub(crate) use external_write::with_external_write_guard;

#[derive(Default)]
struct Progress {
    phase: Option<ClosePhase>,
    changes: BTreeMap<String, Vec<CloseDocument>>,
    save: bool,
    focus: Option<String>,
    waiting: BTreeSet<String>,
    cancelled: bool,
    diagnostic: Option<ErrorDiagnostic>,
    destroying: BTreeSet<String>,
    destroyed: BTreeSet<String>,
    result: Option<CloseResult>,
    released_sessions: Vec<String>,
}
impl CloseTask {
    fn check_handoff(&self, label: &str) -> AppResult<()> {
        if self.labels.iter().any(|held| held == label)
            && matches!(
                self.state()?.phase,
                Some(
                    ClosePhase::GuardWrite
                        | ClosePhase::BeginSave
                        | ClosePhase::Save
                        | ClosePhase::Verify
                )
            )
        {
            return Err(AppError::message(
                "window.close_save_conflict",
                "另一个窗口正打开关联文件。请先关闭那个窗口，再选择保存全部并关闭。",
            ));
        }
        Ok(())
    }

    fn state(&self) -> AppResult<MutexGuard<'_, Progress>> {
        self.progress.lock().map_err(|_| poisoned())
    }
}

pub fn close_displaced(
    app: &AppHandle,
    owner: &str,
    reservation_id: &str,
    displaced: Vec<String>,
) -> Result<(), AppError> {
    for label in displaced {
        let result = app_lifecycle::close_clean_window(app, &label);
        if !matches!(result, Ok(ref result) if result.status == CloseStatus::Closed) {
            windows::release_targets(owner, reservation_id)?;
            return result.and_then(|_| {
                Err(AppError::message(
                    "window.target_unsaved",
                    "已取消切换编辑窗口",
                ))
            });
        }
    }
    Ok(())
}

pub fn prepare_log_directory(app_data: &Path, directory: &str) -> AppResult<PathBuf> {
    let roots = workspace_persistence::load_persisted_workspace_roots(app_data)?;
    app_log::prepare_log_directory(app_data, directory, &roots)
}

pub fn resolve_existing_log_directory(app_data: &Path, directory: &str) -> AppResult<PathBuf> {
    let roots = workspace_persistence::load_persisted_workspace_roots(app_data)?;
    app_log::resolve_existing_log_directory(app_data, directory, &roots)
}

pub fn apply_settings_runtime(value: &AppSettings) -> Result<bool, AppError> {
    app_log::configure_runtime(value)?;
    configure_media_cache(&value.cache_limits.backend_media)?;
    file_history::set_history_limit(value.file_history_limit as usize)?;
    project_sync::configure_source_watch(value.watch_file_changes)?;
    performance_monitor::initialize(value.performance_monitor_enabled, media_cache_usage);
    let enabled = performance_monitor::enabled();
    if enabled {
        project_sync::observe_deliveries(performance_monitor::now, performance_monitor::record)?;
    }
    Ok(enabled)
}
struct CloseTask {
    external_write: bool,
    only_if_clean: bool,
    owner: String,
    scope: CloseScope,
    labels: Vec<String>,
    progress: Mutex<Progress>,
    changed: Condvar,
}
static OPERATIONS: LazyLock<Mutex<BTreeMap<u64, Arc<CloseTask>>>> = LazyLock::new(Default::default);
static READY: LazyLock<(Mutex<BTreeMap<String, bool>>, Condvar)> = LazyLock::new(Default::default);
static SEQUENCE: AtomicU64 = AtomicU64::new(0);
fn poisoned() -> AppError {
    AppError::message("lifecycle.state_poisoned", "无法检查窗口能否关闭")
}
pub fn ready(label: &str) -> AppResult<()> {
    READY
        .0
        .lock()
        .map_err(|_| poisoned())?
        .insert(label.into(), true);
    READY.1.notify_all();
    Ok(())
}
pub fn loading(label: &str) -> AppResult<()> {
    READY.0.lock().map_err(|_| poisoned())?.remove(label);
    for operation in OPERATIONS.lock().map_err(|_| poisoned())?.values() {
        if operation.external_write && operation.labels.iter().any(|held| held == label) {
            operation.state()?.cancelled = true;
            operation.changed.notify_all();
        }
    }
    Ok(())
}
pub fn startup_failed(label: &str) -> AppResult<()> {
    READY
        .0
        .lock()
        .map_err(|_| poisoned())?
        .insert(label.into(), false);
    READY.1.notify_all();
    Ok(())
}
pub fn reply(
    label: &str,
    id: u64,
    phase: ClosePhase,
    accepted: bool,
    diagnostic: Option<ErrorDiagnostic>,
    decision: Option<CloseDecision>,
) -> AppResult<()> {
    if let Some(operation) = OPERATIONS.lock().map_err(|_| poisoned())?.get(&id) {
        let mut state = operation.state()?;
        if state.phase == Some(phase) && state.waiting.remove(label) {
            state.cancelled |= !accepted || diagnostic.is_some();
            if !state.cancelled {
                match (phase, decision) {
                    (ClosePhase::GuardWrite, Some(CloseDecision::Guarded)) => (),
                    (ClosePhase::GuardWrite, _) => state.cancelled = true,
                    (ClosePhase::Prepare, Some(CloseDecision::Changes { documents }))
                        if !documents.is_empty() =>
                    {
                        state.changes.insert(label.into(), documents);
                    }
                    (ClosePhase::Confirm, Some(CloseDecision::Save))
                        if !operation.only_if_clean && !state.changes.is_empty() =>
                    {
                        state.save = true
                    }
                    (ClosePhase::Confirm, Some(CloseDecision::Discard))
                        if !operation.only_if_clean => {}
                    (ClosePhase::Confirm, None) if !state.changes.is_empty() => {
                        state.cancelled = true
                    }
                    (_, None) => (),
                    _ => state.cancelled = true,
                }
            }
            if state.cancelled
                && matches!(
                    phase,
                    ClosePhase::Save | ClosePhase::BeginSave | ClosePhase::Verify
                )
            {
                state.focus.get_or_insert_with(|| label.into());
            }
            if diagnostic.is_some() {
                state.diagnostic = diagnostic;
            }
            operation.changed.notify_all();
        }
    }
    Ok(())
}
pub fn destroyed(label: &str) -> AppResult<()> {
    READY.0.lock().map_err(|_| poisoned())?.remove(label);
    READY.1.notify_all();
    for operation in OPERATIONS.lock().map_err(|_| poisoned())?.values() {
        let mut state = operation.state()?;
        state.destroyed.insert(label.into());
        if state.waiting.remove(label) && !state.destroying.contains(label) {
            state.cancelled = true;
        }
        if (operation.owner == label
            || operation.external_write && operation.labels.iter().any(|held| held == label))
            && !state.destroying.contains(label)
            && state.result.is_none()
        {
            state.cancelled = true;
        }
        operation.changed.notify_all();
    }
    Ok(())
}
fn phase(
    app: &AppHandle,
    id: u64,
    operation: &CloseTask,
    phase: ClosePhase,
    labels: &[String],
) -> AppResult<bool> {
    {
        let mut state = operation.state()?;
        if state.cancelled {
            return Ok(false);
        }
        state.phase = Some(phase);
        state.waiting = labels
            .iter()
            .filter(|label| !state.destroyed.contains(*label))
            .cloned()
            .collect();
    }
    for label in labels {
        if operation.state()?.destroyed.contains(label) {
            continue;
        }
        if label != "main" && !windows::wait_ready(label)? {
            destroyed(label)?;
            continue;
        }
        let mut ready = READY.0.lock().map_err(|_| poisoned())?;
        while !ready.contains_key(label) && app.get_webview_window(label).is_some() {
            if operation.state()?.cancelled {
                return Ok(false);
            }
            ready = READY.1.wait(ready).map_err(|_| poisoned())?;
        }
        let failed = ready.get(label) == Some(&false);
        drop(ready);
        if failed {
            operation.state()?.waiting.remove(label);
            continue;
        }
        if let Some(window) = app.get_webview_window(label) {
            let documents = if phase == ClosePhase::Confirm {
                operation
                    .state()?
                    .changes
                    .values()
                    .flatten()
                    .cloned()
                    .collect()
            } else {
                Vec::new()
            };
            if phase == ClosePhase::Save || phase == ClosePhase::Confirm && !documents.is_empty() {
                window.show()?;
                window.unminimize()?;
                window.set_focus()?;
            }
            app.emit_to(
                label,
                "window-lifecycle-close-requested",
                CloseIntent {
                    documents,
                    write_paths: Vec::new(),
                    only_if_clean: operation.only_if_clean,
                    operation_id: id,
                    phase,
                    scope: operation.scope.clone(),
                    released_sessions: operation.state()?.released_sessions.clone(),
                },
            )?;
        } else {
            destroyed(label)?;
        }
    }
    let mut state = operation.state()?;
    while !state.waiting.is_empty() && !state.cancelled {
        state = operation.changed.wait(state).map_err(|_| poisoned())?;
    }
    Ok(!state.cancelled)
}
fn destroy(app: &AppHandle, operation: &CloseTask, label: &str) -> AppResult<()> {
    operation.state()?.destroying.insert(label.into());
    if let Some(window) = app.get_webview_window(label) {
        window.destroy()?;
    } else {
        destroyed(label)?;
    }
    let mut state = operation.state()?;
    while !state.destroyed.contains(label) {
        state = operation.changed.wait(state).map_err(|_| poisoned())?;
    }
    Ok(())
}
fn child_windows(operation: &CloseTask) -> impl Iterator<Item = &String> {
    operation
        .labels
        .iter()
        .filter(|label| label.as_str() != "main")
}
pub fn request_close(app: &AppHandle, owner: &str, scope: CloseScope) -> AppResult<CloseResult> {
    Ok(
        execute_close(app, owner, scope, false).unwrap_or_else(|error| CloseResult {
            status: CloseStatus::Failed,
            diagnostic: Some(error.diagnostic()),
            ..Default::default()
        }),
    )
}
pub fn close_clean_window(app: &AppHandle, label: &str) -> AppResult<CloseResult> {
    execute_close(app, label, CloseScope::Window, true)
}
fn execute_close(
    app: &AppHandle,
    owner: &str,
    mut scope: CloseScope,
    only_if_clean: bool,
) -> AppResult<CloseResult> {
    if owner == "main" && scope == CloseScope::Window {
        scope = CloseScope::Application;
    }
    if owner != "main" && scope != CloseScope::Window {
        return Err(AppError::message(
            "lifecycle.owner_mismatch",
            "请从对应的窗口执行关闭操作",
        ));
    }
    if let CloseScope::Sessions { session_ids } = &mut scope {
        session_ids.sort();
        session_ids.dedup();
    }
    let (id, operation, execute, parent) = loop {
        let mut operations = OPERATIONS.lock().map_err(|_| poisoned())?;
        // A save waiting for a displaced editor must not join its own close.
        if only_if_clean {
            for active in operations.values() {
                active.check_handoff(owner)?;
            }
        }
        if let Some((id, operation)) = operations
            .iter()
            .find(|(_, op)| !op.external_write && op.owner == owner && op.scope == scope)
        {
            break (*id, operation.clone(), false, None);
        } else {
            let id = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
            let parent = if only_if_clean {
                operations
                    .iter()
                    .find(|(_, operation)| {
                        operation.labels.iter().any(|label| label == owner)
                            && matches!(
                                operation.state().map(|state| state.phase),
                                Ok(Some(ClosePhase::Hold | ClosePhase::Settle))
                            )
                    })
                    .map(|(id, operation)| (*id, operation.clone()))
            } else {
                None
            };
            let labels = match windows::hold_close(
                id,
                owner,
                &scope,
                parent.as_ref().map(|(id, _)| *id),
                None,
            )? {
                Ok(labels) => labels,
                Err(blocking) => {
                    let blocking = operations[&blocking].clone();
                    drop(operations);
                    let mut state = blocking.state()?;
                    while state.result.is_none() {
                        state = blocking.changed.wait(state).map_err(|_| poisoned())?;
                    }
                    continue;
                }
            };
            if let Some((_, parent)) = &parent {
                parent.state()?.destroying.insert(owner.into());
            }
            let operation = Arc::new(CloseTask {
                external_write: false,
                only_if_clean,
                owner: owner.into(),
                scope,
                labels,
                progress: Mutex::new(Progress::default()),
                changed: Condvar::new(),
            });
            operations.insert(id, operation.clone());
            break (id, operation, true, parent);
        }
    };
    if !execute {
        let mut state = operation.state()?;
        while state.result.is_none() {
            state = operation.changed.wait(state).map_err(|_| poisoned())?;
        }
        return Ok(state.result.clone().expect("completed close result"));
    }
    let mut result = CloseResult {
        status: CloseStatus::Cancelled,
        ..Default::default()
    };
    let mut opening = None;
    let mut confirmed = false;
    let executed = (|| -> AppResult<()> {
        opening = (operation.scope == CloseScope::Application)
            .then(project::hold_session_openings)
            .transpose()?;
        for step in [ClosePhase::Hold, ClosePhase::Settle, ClosePhase::Prepare] {
            if !phase(app, id, &operation, step, &operation.labels)? {
                return Ok(());
            }
        }
        let main = vec!["main".into()];
        if !phase(
            app,
            id,
            &operation,
            ClosePhase::Confirm,
            slice::from_ref(&operation.owner),
        )? {
            return Ok(());
        }
        if operation.state()?.save {
            // Every receiving window must accept receipts before the first writer starts.
            if !phase(
                app,
                id,
                &operation,
                ClosePhase::BeginSave,
                &operation.labels,
            )? {
                return Ok(());
            }
            for label in child_windows(&operation).chain(main.iter()) {
                if !operation.state()?.changes.contains_key(label) {
                    continue;
                }
                if !windows::with_close_saver(id, label, || {
                    phase(
                        app,
                        id,
                        &operation,
                        ClosePhase::Save,
                        slice::from_ref(label),
                    )
                })? {
                    return Ok(());
                }
            }
        }
        if !phase(app, id, &operation, ClosePhase::Verify, &operation.labels)? {
            return Ok(());
        }
        for label in child_windows(&operation) {
            if !phase(
                app,
                id,
                &operation,
                ClosePhase::Flush,
                slice::from_ref(label),
            )? {
                return Ok(());
            }
        }
        if operation.scope == CloseScope::Application
            && !phase(app, id, &operation, ClosePhase::Flush, &main)?
        {
            return Ok(());
        }
        if operation.scope == CloseScope::Application {
            java_project::shutdown()?;
            java_analysis::shutdown(app)?;
        }
        confirmed = true;
        for label in child_windows(&operation) {
            destroy(app, &operation, label)?;
        }
        if !operation.state()?.cancelled {
            result.status = CloseStatus::Closed;
        }
        Ok(())
    })();
    let release = (|| -> AppResult<()> {
        if confirmed {
            let sessions = match &operation.scope {
                CloseScope::Sessions { session_ids } => session_ids.clone(),
                CloseScope::Application => project::registered_session_ids()?,
                CloseScope::Window => Vec::new(),
            };
            for session in sessions {
                if windows::session_has_windows(&session)? {
                    continue;
                }
                project_sync::release_project_session(&session)?;
                operation.state()?.released_sessions.push(session.clone());
                result.released_sessions.push(session);
            }
            if executed.is_ok()
                && !operation.state()?.cancelled
                && operation.scope == CloseScope::Application
            {
                destroy(app, &operation, "main")?;
            }
        }
        Ok(())
    })();
    if let Some(diagnostic) = executed
        .err()
        .or(release.err())
        .map(|error| error.diagnostic())
        .or(operation.state()?.diagnostic.clone())
    {
        result.status = CloseStatus::Failed;
        result.diagnostic = Some(diagnostic);
    }
    {
        let mut state = operation.state()?;
        result.destroyed_windows = operation
            .labels
            .iter()
            .filter(|label| state.destroyed.contains(*label))
            .cloned()
            .collect();
        state.cancelled = false;
    }
    if let Err(error) = phase(app, id, &operation, ClosePhase::Resume, &operation.labels) {
        result.status = CloseStatus::Failed;
        result.diagnostic = Some(error.diagnostic());
    }
    if let Some(diagnostic) = operation.state()?.diagnostic.clone() {
        result.status = CloseStatus::Failed;
        result.diagnostic = Some(diagnostic);
    }
    windows::release_close(id)?;
    if let Some((_, parent)) = parent {
        parent.state()?.destroying.remove(owner);
    }
    drop(opening);
    let focus = operation.state()?.focus.clone();
    let focus = focus.as_deref().unwrap_or(owner);
    if let Some(window) = app.get_webview_window(focus)
        && let Err(error) = window.set_focus()
    {
        diagnostics::failure(
            "window.focus_restore_failed",
            error,
            json!({"operationId":id,"window":focus}),
        );
    }
    {
        let mut state = operation.state()?;
        state.result = Some(result.clone());
        operation.changed.notify_all();
    }
    OPERATIONS.lock().map_err(|_| poisoned())?.remove(&id);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::write_utf8_no_bom;
    use crate::models::{LOG_FILE, PersistedWorkspace};
    use crate::services::workspace_persistence::save_workspace;
    use crate::test_support::{TestWorkspace, work_counts};

    #[test]
    fn child_window_stages_include_every_managed_window() {
        let operation = CloseTask {
            external_write: false,
            only_if_clean: false,
            owner: "main".into(),
            scope: CloseScope::Application,
            labels: vec!["main".into(), "managed-1".into(), "managed-2".into()],
            progress: Mutex::new(Progress::default()),
            changed: Condvar::new(),
        };
        assert_eq!(
            child_windows(&operation)
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["managed-1", "managed-2"]
        );
    }
    #[test]
    fn confirmed_save_refuses_to_wait_on_its_own_window_handoff() {
        let operation = CloseTask {
            external_write: false,
            owner: "main".into(),
            labels: vec!["main".into(), "associated-spec".into()],
            scope: CloseScope::Application,
            only_if_clean: false,
            progress: Mutex::new(Progress::default()),
            changed: Condvar::new(),
        };
        for step in [
            ClosePhase::Hold,
            ClosePhase::Settle,
            ClosePhase::BeginSave,
            ClosePhase::Save,
            ClosePhase::Verify,
        ] {
            operation.state().unwrap().phase = Some(step);
            assert!(operation.check_handoff("other").is_ok());
            assert_eq!(
                operation.check_handoff("associated-spec").is_ok(),
                matches!(step, ClosePhase::Hold | ClosePhase::Settle)
            );
        }
    }

    #[test]
    fn dirty_windows_require_one_explicit_choice_before_any_close_save() {
        for (only_if_clean, decision, save, cancelled) in [
            (false, Some(CloseDecision::Save), true, false),
            (false, Some(CloseDecision::Discard), false, false),
            (false, None, false, true),
            (true, Some(CloseDecision::Save), false, true),
            (true, Some(CloseDecision::Discard), false, true),
        ] {
            let id = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
            let labels = vec!["scope-owner".to_string(), "scope-child".to_string()];
            let operation = Arc::new(CloseTask {
                external_write: false,
                owner: labels[0].clone(),
                scope: CloseScope::Application,
                labels: labels.clone(),
                only_if_clean,
                progress: Mutex::new(Progress {
                    phase: Some(ClosePhase::Prepare),
                    waiting: labels.iter().cloned().collect(),
                    ..Default::default()
                }),
                changed: Condvar::new(),
            });
            OPERATIONS.lock().unwrap().insert(id, operation.clone());
            for label in labels.iter().rev() {
                reply(
                    label,
                    id,
                    ClosePhase::Prepare,
                    true,
                    None,
                    Some(CloseDecision::Changes {
                        documents: vec![CloseDocument {
                            label: label.clone(),
                            paths: vec![format!("{label}.txt")],
                        }],
                    }),
                )
                .unwrap();
            }
            {
                let mut state = operation.state().unwrap();
                assert_eq!(state.changes.len(), 2);
                assert_eq!(state.changes["scope-child"][0].paths, ["scope-child.txt"]);
                assert!(!state.save);
                state.phase = Some(ClosePhase::Confirm);
                state.waiting.insert(operation.owner.clone());
            }
            reply(
                &labels[1],
                id,
                ClosePhase::Confirm,
                true,
                None,
                Some(CloseDecision::Save),
            )
            .unwrap();
            assert!(!operation.state().unwrap().save);
            reply(
                &operation.owner,
                id,
                ClosePhase::Confirm,
                true,
                None,
                decision,
            )
            .unwrap();
            assert_eq!(operation.state().unwrap().save, save);
            assert_eq!(operation.state().unwrap().cancelled, cancelled);
            if save {
                let mut state = operation.state().unwrap();
                state.phase = Some(ClosePhase::Save);
                state.waiting.insert(labels[1].clone());
                drop(state);
                reply(&labels[1], id, ClosePhase::Save, false, None, None).unwrap();
                assert_eq!(
                    operation.state().unwrap().focus.as_deref(),
                    Some("scope-child")
                );
            }
            OPERATIONS.lock().unwrap().remove(&id);
        }
    }
    #[test]
    fn close_replies_bind_participant_and_phase_and_expected_destroy_preserves_scope() {
        let id = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        let operation = Arc::new(CloseTask {
            external_write: false,
            owner: "close-fixture-owner".into(),
            scope: CloseScope::Application,
            labels: vec!["close-fixture-child".into()],
            only_if_clean: false,
            progress: Mutex::new(Progress::default()),
            changed: Condvar::new(),
        });
        {
            let mut state = operation.state().unwrap();
            state.phase = Some(ClosePhase::Prepare);
            state.waiting.insert("close-fixture-child".into());
        }
        OPERATIONS.lock().unwrap().insert(id, operation.clone());
        reply("other-fixture", id, ClosePhase::Prepare, false, None, None).unwrap();
        reply(
            "close-fixture-child",
            id,
            ClosePhase::Confirm,
            false,
            None,
            None,
        )
        .unwrap();
        assert_eq!(operation.state().unwrap().waiting.len(), 1);
        reply(
            "close-fixture-child",
            id,
            ClosePhase::Prepare,
            true,
            None,
            None,
        )
        .unwrap();
        assert!(operation.state().unwrap().waiting.is_empty());
        {
            let mut state = operation.state().unwrap();
            state.waiting.insert("close-fixture-child".into());
            state.destroying.insert("close-fixture-child".into());
        }
        destroyed("close-fixture-child").unwrap();
        assert!(!operation.state().unwrap().cancelled);
        assert!(
            operation
                .state()
                .unwrap()
                .destroyed
                .contains("close-fixture-child")
        );
        destroyed("close-fixture-owner").unwrap();
        assert!(operation.state().unwrap().cancelled);
        OPERATIONS.lock().unwrap().remove(&id);
    }

    #[test]
    fn directory_actions_read_one_workspace_snapshot_each() {
        let app_data = TestWorkspace::new("directory_action_reads");
        save_workspace(&app_data, &PersistedWorkspace::default()).unwrap();
        let path = app_data.join("workspace.json");
        let requested = app_data.outer().join("custom_logs");
        let before = work_counts::count("read", &path);
        let canonical = prepare_log_directory(&app_data, &requested.to_string_lossy()).unwrap();
        assert_eq!(work_counts::count("read", &path) - before, 1);
        assert!(canonical.join(LOG_FILE).is_file());
        let before = work_counts::count("read", &path);
        assert_eq!(
            resolve_existing_log_directory(&app_data, &requested.to_string_lossy()).unwrap(),
            canonical
        );
        assert_eq!(work_counts::count("read", &path) - before, 1);
        write_utf8_no_bom(&path, "{").unwrap();
        let before = work_counts::count("read", &path);
        assert_eq!(
            prepare_log_directory(&app_data, &requested.to_string_lossy())
                .unwrap_err()
                .code(),
            "parse.json"
        );
        assert_eq!(work_counts::count("read", &path) - before, 1);
        app_data.close().unwrap();
    }
}
