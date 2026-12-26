use crate::errors::{AppError, AppResult};
use crate::models::code_editor::{
    CodeDocument, CodeEditorDelivery, CodeEditorOpen, CodeEditorSources, CodeFileOperation,
    CodeFilePreview,
};
use crate::models::{FileEntry, TextFileOpenResult};
use crate::services::{code_editor, query_root_files, windows};
use tauri::ipc::Channel;
use tauri::{AppHandle, WebviewWindow, async_runtime};

#[command_macros::command(async)]
pub fn code_editor_sources(window: WebviewWindow) -> AppResult<CodeEditorSources> {
    code_editor::sources(windows::current_window_context(window.label())?.identity)
}

#[command_macros::command(async)]
pub fn code_editor_core_files(window: WebviewWindow) -> AppResult<Vec<FileEntry>> {
    let identity = windows::current_window_context(window.label())?.identity;
    query_root_files(&code_editor::core_root(identity)?)
}

#[command_macros::command(async)]
pub fn code_editor_documents(
    window: WebviewWindow,
    source: Option<String>,
    paths: Vec<String>,
) -> AppResult<Vec<CodeDocument>> {
    code_editor::documents(
        windows::current_window_context(window.label())?.identity,
        source.as_deref(),
        &paths,
    )
}

#[command_macros::command(async)]
pub async fn open_code_editor(
    app: AppHandle,
    window: WebviewWindow,
    key: String,
    input: CodeEditorOpen,
) -> AppResult<Vec<TextFileOpenResult>> {
    let (opened, task) = code_editor::open_window(&app, window.label(), key, input)?;
    let owner = window.label().to_string();
    async_runtime::spawn_blocking(move || {
        if let Err(error) = windows::await_window_request(&owner, opened.request_id) {
            code_editor::release_window(&opened.label)?;
            return Err(AppError::message("code_editor.window_open", error.message));
        }
        task.wait()
    })
    .await
    .map_err(|error| AppError::message("code_editor.queue_wait", error.to_string()))?
}
#[command_macros::command]
pub fn subscribe_code_editor(
    window: WebviewWindow,
    channel: Channel<CodeEditorDelivery>,
) -> AppResult<()> {
    code_editor::subscribe(window.label(), channel)
}
#[command_macros::command]
pub fn finish_code_editor_open(
    window: WebviewWindow,
    key: String,
    results: Vec<TextFileOpenResult>,
) -> AppResult<()> {
    code_editor::finish(window.label(), &key, results)
}

#[command_macros::command(async)]
pub fn preview_code_files(
    window: WebviewWindow,
    operation: CodeFileOperation,
) -> AppResult<CodeFilePreview> {
    code_editor::preview_files(
        windows::current_window_context(window.label())?.identity,
        operation,
    )
}

#[command_macros::command(async)]
pub fn reveal_code_path(
    window: WebviewWindow,
    source: Option<String>,
    path: Option<String>,
) -> AppResult<()> {
    code_editor::reveal_path(
        windows::current_window_context(window.label())?.identity,
        source.as_deref(),
        path.as_deref(),
    )
}
