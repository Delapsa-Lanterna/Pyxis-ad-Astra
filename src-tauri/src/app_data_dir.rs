use crate::errors::{AppError, AppResult};
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use tauri::{AppHandle, Manager};

/// Resolve the desktop configuration without creating an application or its directories.
pub(crate) fn external_directory(config: Option<&str>) -> AppResult<PathBuf> {
    if let Some(root) = config {
        return Ok(root.into());
    }
    let id = &*IDENTIFIER;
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

static IDENTIFIER: LazyLock<String> = LazyLock::new(|| {
    let config: Value = serde_json::from_slice(include_bytes!("../tauri.conf.json"))
        .expect("the application configuration is validated when building");
    config["identifier"]
        .as_str()
        .expect("Tauri application identifier")
        .to_owned()
});

/// Recovery follows the local user, independently of the selected Java configuration.
pub(crate) fn recovery_directory(_root: &Path) -> AppResult<PathBuf> {
    #[cfg(test)]
    let local = _root
        .ancestors()
        .find(|dir| {
            dir.file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("pyxis_test_"))
        })
        .map(|dir| dir.join("local"));
    #[cfg(not(test))]
    let local = env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let base =
        local.ok_or_else(|| AppError::message("recovery.storage", "无法访问本机应用数据目录"))?;
    Ok(base.join(&*IDENTIFIER).join("recovery"))
}

pub fn data_directory(app_handle: &AppHandle) -> AppResult<PathBuf> {
    app_handle
        .path()
        .app_data_dir()
        .map_err(|error| AppError::message("desktop.data_directory_unavailable", error.to_string()))
}
