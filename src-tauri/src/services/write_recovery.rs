//! Bind an interruption review to the directory granted by the caller, independently
//! of project parsing, source refresh and any recoverable in-process write.
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary, write_recovery};
use crate::models::write_recovery::{RecoveryConfirmation, RecoveryQuery, RecoveryReport};
use crate::services::project_session::require_descriptor;
use crate::{app_data_dir, diagnostics};
use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

pub(crate) fn initialize() {
    write_recovery::configure(app_data_dir::recovery_directory);
}

pub(crate) struct RecoveryRoot {
    path: String,
    boundary: FsRootBoundary,
    identity: [u8; 24],
    expired: AtomicBool,
    external: bool,
}

impl RecoveryRoot {
    pub(crate) fn desktop(path: &str) -> AppResult<Self> {
        let boundary = FsRootBoundary::new(Path::new(path), "mod root")?;
        let identity = io::project_directory_identity(boundary.root())?;
        Ok(Self {
            path: path.to_owned(),
            boundary,
            identity,
            expired: AtomicBool::new(false),
            external: false,
        })
    }

    pub(crate) fn external(path: &str) -> AppResult<Self> {
        let mut grant = Self::desktop(path)?;
        grant.external = true;
        // Even mod_info.json itself can be missing following a partial rename.
        if !write_recovery::has_record(grant.boundary.root(), grant.identity)? {
            require_descriptor(grant.boundary.root())?;
        }
        Ok(grant)
    }

    fn expire(&self) -> AppError {
        self.expired.store(true, Ordering::Release);
        AppError::message(
            "session.root_changed",
            "项目目录已更换，请重新打开项目并检查文件",
        )
    }

    pub(crate) fn ensure_current(&self, path: &str) -> AppResult<()> {
        if self.expired.load(Ordering::Acquire) {
            return Err(self.expire());
        }
        let target = Path::new(path);
        match FsRootBoundary::new(target, "mod root")
            .and_then(|boundary| io::project_directory_identity(boundary.root()))
        {
            Ok(identity) if identity == self.identity => Ok(()),
            Ok(_) => Err(self.expire()),
            Err(error)
                if matches!(error.code(), "path.link_rejected" | "path.not_directory")
                    || !target.try_exists()? =>
            {
                Err(self.expire())
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) fn status(&self, input: &RecoveryQuery) -> AppResult<RecoveryReport> {
        self.ensure_current(&self.path)?;
        let report = write_recovery::inspect(&self.boundary, self.identity, input)?;
        if self.external && !report.pending {
            require_descriptor(self.boundary.root())?;
        }
        Ok(report)
    }

    pub(crate) fn acknowledge(
        &self,
        input: RecoveryConfirmation,
        approve: impl FnOnce() -> AppResult<()>,
    ) -> AppResult<RecoveryReport> {
        self.ensure_current(&self.path)?;
        write_recovery::acknowledge(&self.boundary, self.identity, input, || {
            approve()?;
            self.ensure_current(&self.path)
        })
    }
}

pub(crate) fn notify_acknowledged(app: &AppHandle, review_id: &str) {
    if let Err(error) = app.emit("write-recovery-acknowledged", review_id) {
        diagnostics::failure(
            "recovery.notification_failed",
            error,
            json!({"reviewId":review_id}),
        );
    }
}
