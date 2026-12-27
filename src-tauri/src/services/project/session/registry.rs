use super::super::model::ProjectSession;
use super::source_versions;
use crate::errors::{AppError, AppResult};
use crate::io::{self, ProjectOwnership};
#[cfg(windows)]
use crate::io::{ConfirmPublish, ProjectBridge};
use crate::models::ProjectSessionId;
use crate::models::windows_path_key;
use crate::services::project::model::ReferenceSnapshot;
#[cfg(windows)]
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

pub(super) struct SessionRoots {
    project: [u8; 24],
    core: Option<[u8; 24]>,
    expired: AtomicBool,
}

fn present_identity(path: &Path) -> AppResult<Option<[u8; 24]>> {
    match io::project_directory_identity(path) {
        Ok(identity) => Ok(Some(identity)),
        Err(_) if !path.try_exists()? => Ok(None),
        Err(error) => Err(error),
    }
}

impl SessionRoots {
    pub(super) fn capture(
        root: &Path,
        game: Option<&Path>,
        owner: Option<&ProjectOwnership>,
    ) -> AppResult<Self> {
        Ok(Self {
            project: match owner {
                Some(owner) => owner.identity(),
                None => io::project_directory_identity(root)?,
            },
            core: game
                .map(|path| present_identity(&path.join("starsector-core")))
                .transpose()?
                .flatten(),
            expired: AtomicBool::new(false),
        })
    }
}

#[derive(Clone)]
pub(in crate::services::project) struct RegisteredSession {
    pub session_id: String,
    pub(super) roots: Arc<SessionRoots>,
    pub root: String,
    pub core_root: Option<String>,
    pub handle: Arc<Mutex<ProjectSession>>,
    pub reference: Option<Arc<ReferenceSnapshot>>,
    pub ownership: Option<Arc<ProjectOwnership>>,
    #[cfg(windows)]
    pub(super) bridge: Option<Arc<ProjectBridge>>,
}

impl RegisteredSession {
    pub(super) fn ensure_current(&self) -> AppResult<()> {
        if !self.roots.expired.load(Ordering::Acquire) {
            let project = present_identity(Path::new(&self.root))?;
            let core = self
                .core_root
                .as_deref()
                .map(|path| present_identity(Path::new(path)))
                .transpose()?
                .flatten();
            // An offline game still permits a desktop save of an already captured Mod-only draft.
            // Reattaching a different game must never redirect the captured session.
            let offline = self.ownership.is_some() && core.is_none();
            if project != Some(self.roots.project) || !offline && core != self.roots.core {
                self.roots.expired.store(true, Ordering::Release);
            }
        }
        if self.roots.expired.load(Ordering::Acquire) {
            return Err(AppError::message(
                "session.root_changed",
                "项目或原版目录已更换，请关闭并重新打开项目",
            )
            .at_path(Path::new(&self.root)));
        }
        Ok(())
    }
}

static PROJECT_SESSIONS: LazyLock<Mutex<BTreeMap<ProjectSessionId, RegisteredSession>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

pub(in crate::services::project) fn sessions()
-> &'static Mutex<BTreeMap<ProjectSessionId, RegisteredSession>> {
    &PROJECT_SESSIONS
}

/// Lock the session registry; poison maps to the shared AppError form. The
/// registry lock is only ever held for map insert/remove/get plus Arc clones.
pub(in crate::services::project) fn lock_registry()
-> AppResult<MutexGuard<'static, BTreeMap<ProjectSessionId, RegisteredSession>>> {
    sessions()
        .lock()
        .map_err(|_| AppError::message("session.lock_poisoned", "project session lock poisoned"))
}

/// The registry lock is only ever held for map insert/remove/get plus the Arc
/// clone returned here; all session work — including disk IO — happens on the
/// per-session lock so one session can never block another.
pub(crate) fn session_handle(session_id: &str) -> AppResult<RegisteredSession> {
    lock_registry()?.get(session_id).cloned().ok_or_else(|| {
        AppError::message(
            "session.unknown",
            format!("unknown project session: {session_id}"),
        )
    })
}
/// Share one listener over the lifetime of all desktop sessions on the same physical root.
#[cfg(windows)]
pub(crate) fn bind_project_bridge(
    session_id: &str,
    handler: impl Fn(u32, Value, ConfirmPublish) -> Value + Send + Sync + 'static,
) -> AppResult<()> {
    let mut entries = lock_registry()?;
    let owner = entries
        .get(session_id)
        .and_then(|entry| entry.ownership.as_ref())
        .ok_or_else(|| AppError::message("bridge.not_open", "No active desktop project"))?;
    let existing = entries
        .values()
        .find(|entry| {
            entry.bridge.is_some()
                && entry
                    .ownership
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, owner))
        })
        .and_then(|entry| entry.bridge.clone());
    let bridge = if let Some(existing) = existing {
        existing
    } else {
        Arc::new(io::start_project_bridge(owner, handler)?)
    };
    entries
        .get_mut(session_id)
        .expect("registered while locked")
        .bridge = Some(bridge);
    Ok(())
}

pub(crate) fn registered_mod_session(root: &str) -> AppResult<Option<String>> {
    let root = windows_path_key(root);
    Ok(lock_registry()?
        .values()
        .find(|entry| windows_path_key(&entry.root) == root)
        .map(|entry| entry.session_id.clone()))
}

/// Lock a session handle, mapping poisoning to the shared AppError form.
pub(crate) fn lock_session(
    handle: &RegisteredSession,
) -> AppResult<MutexGuard<'_, ProjectSession>> {
    handle
        .handle
        .lock()
        .map_err(|_| AppError::message("session.lock_poisoned", "project session lock poisoned"))
}

pub(super) fn lock_content_ready_session(
    handle: &RegisteredSession,
) -> AppResult<MutexGuard<'_, ProjectSession>> {
    let session = lock_session(handle)?;
    handle.ensure_current()?;
    if session.content_pending {
        return Err(AppError::message(
            "session.content_pending",
            "项目已写盘，等待会话内容同步",
        ));
    }
    Ok(session)
}

/// Unregister a session and return its root only when no same-root registrations remain.
pub(crate) fn unregister_project_session(session_id: &str) -> AppResult<Option<String>> {
    let captured = lock_registry()?.get(session_id).cloned();
    let snapshot = captured
        .as_ref()
        .map(|entry| lock_session(entry).map(|session| session.clone()))
        .transpose()?;
    let mut registered = lock_registry()?;
    let removed = registered.remove(session_id);
    let last_for_root = removed
        .as_ref()
        .is_some_and(|removed| !registered.values().any(|entry| entry.root == removed.root));
    drop(registered);
    if let Some(entry) = removed.filter(|_| last_for_root) {
        // Never publish an old snapshot under a replacement directory's name.
        match entry.ensure_current() {
            Ok(()) => source_versions::persist_session_sources(
                snapshot
                    .as_ref()
                    .expect("removed session has a captured snapshot"),
            )?,
            Err(error) if error.code() == "session.root_changed" => {}
            Err(error) => return Err(error),
        }
        Ok(Some(entry.root))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::project::test_support::project_workspace;
    use crate::services::project::{
        PerformanceTrace, open_project_session_traced, reference_sources_changed,
    };

    #[test]
    fn unregister_returns_only_the_last_registered_root_and_keeps_captured_handles() {
        let root = project_workspace("unregister_root");
        let mut trace = PerformanceTrace::new("unregister.fixture");
        let first = open_project_session_traced(&root, None, &mut trace).unwrap();
        let second = open_project_session_traced(&root, None, &mut trace).unwrap();
        let captured = session_handle(&first.session_id).unwrap();
        let first_result = unregister_project_session(&first.session_id).unwrap();
        reference_sources_changed(Some(&first.session_id)).unwrap();
        let duplicate = unregister_project_session(&first.session_id).unwrap();
        let last_result = unregister_project_session(&second.session_id).unwrap();
        reference_sources_changed(Some(&second.session_id)).unwrap();
        assert!(first_result.is_none());
        assert!(duplicate.is_none());
        assert_eq!(last_result, Some(first.mod_root));
        assert_eq!(
            lock_session(&captured).unwrap().manifest.session_id,
            first.session_id
        );
        assert!(session_handle(&first.session_id).is_err());
        root.close().unwrap();
    }
}
