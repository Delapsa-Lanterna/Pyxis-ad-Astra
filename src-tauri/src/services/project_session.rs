use crate::errors::{AppError, AppResult};
use crate::io::FsRootBoundary;
#[cfg(windows)]
use crate::io::{self, DirectoryId, write_recovery};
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
    require_descriptor(boundary.root())?;
    Ok(boundary.root().to_path_buf())
}

pub(crate) fn require_descriptor(root: &Path) -> AppResult<()> {
    if !project::is_mod_root(root) {
        return Err(
            AppError::message("project.descriptor_missing", "项目目录缺少 mod_info.json")
                .at_path(root),
        );
    }
    Ok(())
}

#[cfg(windows)]
#[derive(Default)]
pub(crate) enum DesktopProject {
    #[default]
    Unbound,
    Bound(DirectoryId),
    Expired,
}

#[cfg(windows)]
impl DesktopProject {
    fn expire(&mut self) -> AppError {
        *self = Self::Expired;
        AppError::message(
            "session.root_changed",
            "项目目录已更换，请重新启动桌面协作会话",
        )
    }

    pub(crate) fn request(
        &mut self,
        path: &str,
        mut request: Value,
        review: bool,
        cancelled: &AtomicBool,
    ) -> AppResult<Value> {
        if matches!(self, Self::Expired) {
            return Err(self.expire());
        }
        let path = Path::new(path);
        let resolve = || {
            let boundary = FsRootBoundary::new(path, "mod root")?;
            let id = DirectoryId::resolve(boundary.root())?;
            Ok::<_, AppError>((boundary, id))
        };
        let (boundary, id) = match resolve() {
            Ok(pair) => pair,
            Err(error)
                if matches!(self, Self::Bound(_))
                    && (matches!(error.code(), "path.link_rejected" | "path.not_directory")
                        || !path.try_exists()?) =>
            {
                return Err(self.expire());
            }
            Err(error) => return Err(error),
        };
        if matches!(self, Self::Bound(expected) if *expected != id) {
            return Err(self.expire());
        }
        if !review || !write_recovery::has_record(boundary.root(), id.bytes())? {
            require_descriptor(boundary.root())?;
        }
        *self = Self::Bound(id);
        // Both the endpoint and the receiver's ownership check use the same lookup.
        request["projectIdentity"] = json!(id.bytes());
        io::call_project_bridge(id, &request, Duration::from_secs(60), cancelled)?.ok_or_else(
            || {
                AppError::message(
                    "bridge.not_open",
                    "Open this project in the desktop application before using --context desktop",
                )
            },
        )
    }
}
