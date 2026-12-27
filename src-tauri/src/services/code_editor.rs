use crate::errors::{AppError, AppResult, ErrorDiagnostic};
use crate::models::code_editor::{CodeEditorDelivery, CodeEditorOpen, CodeEditorResult};
use crate::models::{ManagedWindowInput, ManagedWindowRequest, WindowIdentity};
use crate::services::windows;
use crate::services::windows::OpenedWindow;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use tauri::AppHandle;
use tauri::ipc::Channel;

#[derive(Default)]
struct Lane {
    tasks: VecDeque<Arc<OpenTask>>,
    channel: Option<Channel<CodeEditorDelivery>>,
}
type Receipt = Result<Vec<CodeEditorResult>, ErrorDiagnostic>;
pub struct OpenTask {
    delivery: CodeEditorDelivery,
    result: Mutex<Option<Receipt>>,
    changed: Condvar,
}
impl OpenTask {
    pub fn wait(&self) -> Receipt {
        let mut result = self.result.lock().map_err(|_| lock_error().diagnostic())?;
        while result.is_none() {
            result = self
                .changed
                .wait(result)
                .map_err(|_| lock_error().diagnostic())?;
        }
        result
            .as_ref()
            .expect("editor queue delivered a receipt")
            .clone()
    }
    fn fail(&self, diagnostic: ErrorDiagnostic) -> AppResult<()> {
        if self.delivery.files.is_empty() || self.delivery.java_type.is_some() {
            return self.complete(Err(diagnostic));
        }
        self.complete(Ok(self
            .delivery
            .files
            .iter()
            .map(|file| CodeEditorResult {
                path: file.path.clone(),
                java_type: None,
                diagnostic: Some(diagnostic.clone()),
            })
            .collect()))
    }
    fn complete(&self, result: Receipt) -> AppResult<()> {
        *self.result.lock().map_err(|_| lock_error())? = Some(result);
        self.changed.notify_all();
        Ok(())
    }
}
static LANES: LazyLock<Mutex<BTreeMap<String, Lane>>> = LazyLock::new(Default::default);
static OPENING: Mutex<()> = Mutex::new(());

pub(crate) fn open_window(
    app: &AppHandle,
    owner: &str,
    key: String,
    input: CodeEditorOpen,
) -> AppResult<(OpenedWindow, Arc<OpenTask>)> {
    if input.configuration.is_some()
        && (!input.files.is_empty() || input.java_type.is_some() || input.script.is_some())
    {
        return Err(AppError::message(
            "code_editor.configuration_request",
            "Configuration navigation requires a separate request",
        ));
    }
    if input.script.is_some() && (!input.files.is_empty() || input.java_type.is_some()) {
        return Err(AppError::message(
            "code_editor.script_request",
            "Script creation requires a separate request",
        ));
    }
    // Window construction and queue admission share one receive order, including initial creation.
    let _opening = OPENING.lock().map_err(|_| lock_error())?;
    let opened = windows::register_window_request(
        app,
        owner,
        ManagedWindowRequest {
            identity: WindowIdentity::CodeEditor {
                session_id: input.session_id,
                mod_root: input.mod_root,
            },
            title: "代码编辑器".into(),
            input: ManagedWindowInput::CodeEditor,
            width: 1120.0,
            height: 780.0,
            min_width: 800.0,
            min_height: 520.0,
        },
    )?;
    let task = enqueue(
        &opened.label,
        CodeEditorDelivery {
            key,
            files: input.files,
            java_type: input.java_type,
            script: input.script,
            configuration: input.configuration,
        },
    )?;
    Ok((opened, task))
}
fn lock_error() -> AppError {
    AppError::message("code_editor.queue_lock", "Code editor queue unavailable")
}
fn lanes() -> AppResult<MutexGuard<'static, BTreeMap<String, Lane>>> {
    LANES.lock().map_err(|_| lock_error())
}
fn publish(lane: &mut Lane) -> AppResult<()> {
    if let (Some(task), Some(channel)) = (lane.tasks.front(), &lane.channel)
        && let Err(error) = channel.send(task.delivery.clone())
    {
        let diagnostic =
            AppError::message("code_editor.delivery_failed", error.to_string()).diagnostic();
        for pending in lane.tasks.drain(..) {
            pending.fail(diagnostic.clone())?;
        }
        lane.channel = None;
        return Err(error.into());
    }
    Ok(())
}
fn enqueue(label: &str, delivery: CodeEditorDelivery) -> AppResult<Arc<OpenTask>> {
    let mut lanes = lanes()?;
    windows::current_window_context(label)?;
    let lane = lanes.entry(label.into()).or_default();
    enqueue_in(lane, delivery)
}
fn enqueue_in(lane: &mut Lane, delivery: CodeEditorDelivery) -> AppResult<Arc<OpenTask>> {
    let task = Arc::new(OpenTask {
        delivery,
        result: Mutex::new(None),
        changed: Condvar::new(),
    });
    lane.tasks.push_back(Arc::clone(&task));
    if lane.tasks.len() == 1 {
        publish(lane)?;
    }
    Ok(task)
}
pub fn subscribe(label: &str, channel: Channel<CodeEditorDelivery>) -> AppResult<()> {
    let mut lanes = lanes()?;
    if !matches!(
        windows::current_window_context(label)?.identity,
        WindowIdentity::CodeEditor { .. }
    ) {
        return Err(AppError::message(
            "code_editor.window_identity",
            "Code editor window required",
        ));
    }
    let lane = lanes.entry(label.into()).or_default();
    lane.channel = Some(channel);
    publish(lane)
}
pub fn finish(label: &str, key: &str, results: Receipt) -> AppResult<()> {
    let mut lanes = lanes()?;
    let lane = lanes
        .get_mut(label)
        .ok_or_else(|| AppError::message("code_editor.released", "Code editor queue released"))?;
    if !lane
        .tasks
        .front()
        .is_some_and(|task| task.delivery.key == key)
    {
        return Err(AppError::message(
            "code_editor.queue_owner",
            "File receipt belongs to another queue item",
        ));
    }
    let task = lane.tasks.pop_front().expect("queue front checked");
    task.complete(results)?;
    publish(lane)
}
pub fn release_window(label: &str) -> AppResult<()> {
    if let Some(lane) = lanes()?.remove(label) {
        for task in lane.tasks {
            task.fail(
                AppError::message("code_editor.released", "Code editor window released")
                    .diagnostic(),
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "code_editor_tests.rs"]
mod tests;

mod documents;
pub(crate) mod headless;
mod inspection;
mod reading;
pub use documents::{core_root, documents, location, reveal_path};
pub use inspection::inspect;
pub use reading::{read_layout, save_layout};
#[cfg(test)]
mod file_tests;
mod files;
pub use files::{change_files, preview_files};

/// Check the actual submitting window before enqueueing a file change.
pub fn authorize_file_owner(label: &str, session: &str) -> AppResult<()> {
    files::authorize_change(windows::current_window_context(label)?.identity, session)
}
mod sources;
pub use sources::sources;
