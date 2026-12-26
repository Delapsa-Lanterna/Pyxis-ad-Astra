use crate::errors::{AppError, AppResult, ErrorDiagnostic};
use crate::models::FileEntry;
use crate::models::code_editor::{
    CodeDestination, CodeDocument, CodeEditorDelivery, CodeEditorOpen, CodeEditorResult,
    CodeEditorSources, CodeFileOperation, CodeFilePreview, CodeFormat, CodeInspection, CodeLayout,
};
use crate::services::{code_editor, query_root_files, windows};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, WebviewWindow, async_runtime};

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
pub fn inspect_code_document(format: CodeFormat, text: String) -> AppResult<CodeInspection> {
    code_editor::inspect(format, &text)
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
) -> Result<Vec<CodeEditorResult>, ErrorDiagnostic> {
    let (opened, task) = code_editor::open_window(&app, window.label(), key, input)
        .map_err(|error| error.diagnostic())?;
    let owner = window.label().to_string();
    async_runtime::spawn_blocking(move || {
        if let Err(error) = windows::await_window_request(&owner, opened.request_id) {
            code_editor::release_window(&opened.label).map_err(|failure| failure.diagnostic())?;
            return Err(error);
        }
        task.wait()
    })
    .await
    .map_err(|error| AppError::message("code_editor.queue_wait", error.to_string()).diagnostic())?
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
    results: Vec<CodeEditorResult>,
    diagnostic: Option<ErrorDiagnostic>,
) -> AppResult<()> {
    code_editor::finish(window.label(), &key, diagnostic.map_or(Ok(results), Err))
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
pub fn locate_code_record(
    app: AppHandle,
    window: WebviewWindow,
    source: Option<String>,
    target: CodeDestination,
    field: Option<String>,
) -> AppResult<()> {
    let request = code_editor::location(
        windows::current_window_context(window.label())?.identity,
        source.as_deref(),
        target,
        field,
    )?;
    windows::focus_window(&app, "main")?;
    app.emit_to("main", "code-record-requested", request)?;
    Ok(())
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

#[command_macros::command(async)]
pub fn read_code_layout(app: AppHandle, window: WebviewWindow) -> AppResult<Option<CodeLayout>> {
    code_editor::read_layout(
        &app,
        windows::current_window_context(window.label())?.identity,
    )
}
#[command_macros::command(async)]
pub fn save_code_layout(
    app: AppHandle,
    window: WebviewWindow,
    layout: CodeLayout,
) -> AppResult<()> {
    code_editor::save_layout(
        &app,
        windows::current_window_context(window.label())?.identity,
        &layout,
    )
}
