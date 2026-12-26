use crate::errors::AppResult;
use crate::models::java_project::{
    GameLogChunk, GameLogCursor, JavaDeployPreview, JavaDeploySource, JavaDeployState,
    JavaProjectAction, JavaProjectSnapshot,
};
use crate::services::java_project::{deployment, game_log};
use crate::services::{java_project, windows};
use tauri::WebviewWindow;

#[command_macros::command(async)]
pub fn java_project(
    window: WebviewWindow,
    action: JavaProjectAction,
) -> AppResult<JavaProjectSnapshot> {
    let identity = windows::current_window_context(window.label())?.identity;
    let (session, _) = java_project::window_project(identity)?;
    java_project::execute(&session, window.label(), action)
}

/// Reads the owning project's game log. The cursor identifies bytes, never a file.
#[command_macros::command(async)]
pub fn read_game_log(
    window: WebviewWindow,
    cursor: Option<GameLogCursor>,
) -> AppResult<GameLogChunk> {
    let identity = windows::current_window_context(window.label())?.identity;
    let (session, _) = java_project::window_project(identity)?;
    game_log::read(&session, cursor)
}
#[command_macros::command(async)]
pub fn preview_java_deployment(
    window: WebviewWindow,
    artifact: JavaDeploySource,
    target: String,
) -> AppResult<JavaDeployPreview> {
    deployment::preview(
        windows::current_window_context(window.label())?.identity,
        artifact,
        &target,
    )
}

#[command_macros::command(async)]
pub fn inspect_java_deployment(
    window: WebviewWindow,
    target: String,
) -> AppResult<JavaDeployState> {
    deployment::inspect(
        windows::current_window_context(window.label())?.identity,
        &target,
    )
}
