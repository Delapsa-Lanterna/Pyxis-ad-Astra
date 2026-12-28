//! Reserve the current desktop editors without entering the save or close workflow.
use super::{
    CloseIntent, ClosePhase, CloseResult, CloseScope, CloseTask, OPERATIONS, Progress, READY,
    SEQUENCE, poisoned, project, windows,
};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::models::FileChangeRecord;
use crate::services::project::NestedProjects;
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Error, Manager, Runtime};

const WINDOW_TIMEOUT: Duration = Duration::from_secs(5);

fn unavailable() -> AppError {
    AppError::message(
        "bridge.window_unavailable",
        "编辑器正在加载或已重新打开，请稍后再试",
    )
}

fn busy() -> AppError {
    AppError::message("bridge.busy", "项目正在编辑、保存或关闭，请稍后再试")
}

pub(crate) struct EditorHold<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    id: u64,
    operation: Arc<CloseTask>,
    nested: NestedProjects,
    notified: usize,
}

impl<'a, R: Runtime> EditorHold<'a, R> {
    fn reserve(app: &'a AppHandle<R>, mut session_ids: Vec<String>) -> AppResult<Self> {
        let root = project::current_project_manifest(&session_ids[0])?.mod_root;
        // Keep the actual writer first. All editors check the final absolute paths.
        let nested = NestedProjects::capture(&root)?;
        session_ids.extend(nested.parents.iter().cloned());
        let scope = CloseScope::Sessions { session_ids };
        // A concurrent close must always see the task associated with a held scope.
        let mut operations = OPERATIONS.lock().map_err(|_| poisoned())?;
        let id = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        let labels =
            windows::hold_close(id, "main", &scope, None, Some(&root))?.map_err(|_| busy())?;
        let operation = Arc::new(CloseTask {
            external_write: true,
            only_if_clean: true,
            owner: "main".into(),
            scope,
            progress: Mutex::new(Progress {
                phase: Some(ClosePhase::GuardWrite),
                waiting: labels.iter().cloned().collect(),
                ..Default::default()
            }),
            labels,
            changed: Condvar::new(),
        });
        operations.insert(id, Arc::clone(&operation));
        Ok(Self {
            app,
            id,
            operation,
            nested,
            notified: 0,
        })
    }

    fn send(&self, label: &str, phase: ClosePhase, paths: &[String]) -> Result<(), Error> {
        self.app.emit_to(
            label,
            "window-lifecycle-close-requested",
            CloseIntent {
                documents: Vec::new(),
                write_paths: paths.to_vec(),
                only_if_clean: true,
                operation_id: self.id,
                phase,
                scope: self.operation.scope.clone(),
                released_sessions: Vec::new(),
            },
        )
    }

    pub(crate) fn confirm(
        &mut self,
        changes: &[FileChangeRecord],
        approve: impl FnOnce() -> AppResult<()>,
    ) -> AppResult<()> {
        let paths = changes
            .iter()
            .flat_map(|change| [&change.before_path, &change.after_path])
            .collect::<BTreeSet<_>>()
            .into_iter()
            .cloned()
            .collect::<Vec<_>>();
        self.nested.ensure_writable(&paths)?;
        self.check_editors(&paths)?;
        approve()?;
        // A participant can be reloaded or removed during client confirmation.
        if self.operation.state()?.cancelled {
            return Err(unavailable());
        }
        // Parent projections also run after publication. Catch a replaced parent before writing.
        self.nested.ensure_current()
    }

    fn check_editors(&mut self, paths: &[String]) -> AppResult<()> {
        let operation = &self.operation;
        for label in &operation.labels {
            if self.app.get_webview_window(label).is_none()
                || READY.0.lock().map_err(|_| poisoned())?.get(label) != Some(&true)
            {
                return Err(unavailable());
            }
        }
        for label in &operation.labels {
            self.notified += 1;
            self.send(label, ClosePhase::GuardWrite, paths)
                .map_err(|error| {
                    diagnostics::failure(
                        "bridge.window_delivery_failed",
                        error,
                        json!({"operationId":self.id,"window":label}),
                    );
                    unavailable()
                })?;
        }
        let (state, _) = operation
            .changed
            .wait_timeout_while(operation.state()?, WINDOW_TIMEOUT, |state| {
                !state.cancelled && !state.waiting.is_empty()
            })
            .map_err(|_| poisoned())?;
        if state.cancelled {
            return Err(
                match state.diagnostic.as_ref().map(|error| error.code.as_str()) {
                    Some("bridge.unsaved") => AppError::message(
                        "bridge.unsaved",
                        "桌面编辑器中有未保存的修改，请先处理后再写入",
                    ),
                    Some("bridge.busy") => busy(),
                    _ => unavailable(),
                },
            );
        }
        if !state.waiting.is_empty() {
            return Err(AppError::message(
                "bridge.window_timeout",
                "等待桌面编辑器响应超时，请检查编辑器窗口",
            ));
        }
        Ok(())
    }
}

impl<R: Runtime> Drop for EditorHold<'_, R> {
    fn drop(&mut self) {
        // Notify every participant, including the one that rejected or timed out.
        for label in self.operation.labels.iter().take(self.notified) {
            if let Err(error) = self.send(label, ClosePhase::ReleaseWrite, &[]) {
                diagnostics::failure(
                    "bridge.window_release_failed",
                    error,
                    json!({"operationId":self.id,"window":label}),
                );
            }
        }
        let mut operations = OPERATIONS.lock().unwrap_or_else(PoisonError::into_inner);
        if let Err(error) = windows::release_close(self.id) {
            diagnostics::failure(
                "bridge.scope_release_failed",
                error,
                json!({"operationId":self.id}),
            );
        }
        operations.remove(&self.id);
        // A waiting close reacquires its own scope and makes its own decision.
        let mut state = self
            .operation
            .progress
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.result = Some(CloseResult::default());
        self.operation.changed.notify_all();
    }
}

pub(crate) fn with_external_write_guard<T, R: Runtime>(
    app: &AppHandle<R>,
    session_ids: &[String],
    action: impl FnOnce(&mut EditorHold<'_, R>) -> AppResult<T>,
) -> AppResult<T> {
    let session = session_ids.first().ok_or_else(unavailable)?;
    project::with_project_openings_held(session, || {
        let mut held = EditorHold::reserve(app, session_ids.to_vec())?;
        action(&mut held)
    })
}
