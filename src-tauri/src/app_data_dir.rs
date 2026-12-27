use crate::errors::{AppError, AppResult};
use serde_json::Value;
use std::env;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Resolve the desktop configuration without creating an application or its directories.
pub(crate) fn external_directory(config: Option<&str>) -> AppResult<PathBuf> {
    if let Some(root) = config {
        return Ok(root.into());
    }
    let config: Value = serde_json::from_slice(include_bytes!("../tauri.conf.json"))?;
    let id = config["identifier"]
        .as_str()
        .expect("Tauri application identifier");
    env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .map(|value| PathBuf::from(value).join(id))
        .ok_or_else(|| {
            AppError::message(
                "desktop.data_directory_unavailable",
                "Pass --config-root to select the Java configuration directory",
            )
        })
}

pub fn data_directory(app_handle: &AppHandle) -> AppResult<PathBuf> {
    app_handle
        .path()
        .app_data_dir()
        .map_err(|error| AppError::message("desktop.data_directory_unavailable", error.to_string()))
}
