use crate::errors::{AppResult, CommittedStage};
use crate::io;
use crate::models::{
    CommittedSessionUpdate, ProjectInvalidation, SessionContentUpdate, WriteResult,
    windows_path_key,
};
use crate::services::project;
use std::sync::Arc;

pub(super) fn refresh_committed_sessions<T>(
    root: &str,
    session_id: Option<&str>,
    result: &WriteResult<T>,
) -> AppResult<Vec<CommittedSessionUpdate>> {
    let changes = &result.changes;
    // Structured entity handoffs already own their paths. Plain moves follow the committed direction, including replay.
    let renames = if result.identity_changes.is_empty() {
        changes
            .iter()
            .filter(|change| {
                change.before_exists
                    && change.after_exists
                    && change.before_path != change.after_path
            })
            .map(|change| (change.before_path.clone(), change.after_path.clone()))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let affected = io::retry_committed(root, CommittedStage::Projection, || {
        if changes.is_empty() {
            Ok(session_id
                .map(|id| {
                    project::current_project_manifest(id)
                        .map(|manifest| vec![(id.to_string(), manifest.mod_root)])
                })
                .transpose()?
                .unwrap_or_default())
        } else {
            project::affected_session_ids(changes)
        }
    })?;
    affected
        .into_iter()
        .map(|(session_id, mod_root)| {
            let mut update = io::retry_committed(root, CommittedStage::Projection, || {
                let result = if changes.is_empty() {
                    project::current_project_manifest(&session_id).map(|manifest| {
                        SessionContentUpdate {
                            manifest,
                            invalidation: ProjectInvalidation::default(),
                        }
                    })
                } else {
                    project::invalidate_project_session(&session_id, changes)
                };
                if result.is_err() {
                    project::mark_session_pending(&session_id)?;
                }
                result
            })?;
            if !renames.is_empty() && windows_path_key(&mod_root) == windows_path_key(root) {
                update.invalidation.renames = Some(renames.clone());
            }
            Ok(CommittedSessionUpdate {
                session_id,
                mod_root,
                content: Arc::new(update),
            })
        })
        .collect()
}
