use crate::errors::{AppError, AppResult};
#[cfg(windows)]
use crate::io;
use crate::io::FsRootBoundary;
use crate::models::SessionModScope;
use crate::services::project::configure_persistent_index_cache;
use crate::services::{app_settings, project};
use crate::{app_data_dir, diagnostics};
#[cfg(windows)]
use serde_json::Value;
use serde_json::json;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::atomic::AtomicBool;
#[cfg(windows)]
use std::time::Duration;
use tauri::AppHandle;

pub fn resolve_project_session_roots(
    app_handle: &AppHandle,
    mod_root: &str,
    starsector_root: Option<&str>,
) -> AppResult<(PathBuf, Option<PathBuf>)> {
    if let Ok(app_data_dir) = app_data_dir::data_directory(app_handle)
        && let Err(error) = configure_persistent_index_cache(&app_data_dir)
    {
        diagnostics::failure(
            "cache.index_configuration_failed",
            error,
            json!({"modRoot":mod_root,"directory":app_data_dir}),
        );
    }
    let mod_root_boundary = FsRootBoundary::new(Path::new(&mod_root), "mod root")?;
    let mod_root_path = mod_root_boundary.root();
    let starsector_root = project::resolve_core_root(
        app_settings::starsector_root()?.as_deref(),
        starsector_root,
        Some(mod_root_path),
    )?;
    Ok((mod_root_path.to_path_buf(), starsector_root))
}

pub fn ensure_session_mod_scope(scope: &impl SessionModScope) -> AppResult<()> {
    if let Some(session_id) = scope.session_id() {
        project::ensure_project_session_mod_root(session_id, scope.mod_root())?;
    }
    Ok(())
}

/// Resolve only the directory explicitly granted by the external caller.
pub(crate) fn external_mod_root(path: &str) -> AppResult<PathBuf> {
    let boundary = FsRootBoundary::new(Path::new(path), "mod root")?;
    let root = boundary.root();
    if !project::is_mod_root(root) {
        return Err(
            AppError::message("project.descriptor_missing", "项目目录缺少 mod_info.json")
                .at_path(root),
        );
    }
    Ok(root.to_path_buf())
}

/// Only contact the desktop owner of the exact authorized project.
#[cfg(windows)]
pub(crate) fn request_desktop_project(
    path: &str,
    request: &Value,
    cancelled: &AtomicBool,
) -> AppResult<Value> {
    let root = external_mod_root(path)?;
    io::call_project_bridge(&root, request, Duration::from_secs(60), cancelled)?.ok_or_else(|| {
        AppError::message(
            "bridge.not_open",
            "Open this project in the desktop application before using --context desktop",
        )
    })
}
