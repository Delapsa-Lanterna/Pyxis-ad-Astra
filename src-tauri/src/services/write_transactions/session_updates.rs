use crate::errors::{AppResult, CommittedStage};
use crate::io;
use crate::models::{
    CommittedSessionUpdate, ProjectInvalidation, SessionContentUpdate, WriteResult,
    windows_path_key,
};
use crate::services::project;
use std::collections::BTreeSet;
use std::sync::Arc;

pub(super) fn refresh_committed_sessions<T>(
    root: &str,
    session_id: Option<&str>,
    result: &WriteResult<T>,
) -> AppResult<Vec<CommittedSessionUpdate>> {
    let changes = &result.changes;
    // Only the matching move is already delivered by an entity handoff. Keep the actual
    // spelling and direction for all other paths, including case-only moves and undo.
    let pair = |from: &str, to: &str| (windows_path_key(from), windows_path_key(to));
    let entity_moves = result
        .identity_changes
        .iter()
        .filter(|identity| identity.before.write.path != identity.after.write.path)
        .map(|identity| pair(&identity.before.write.path, &identity.after.write.path))
        .collect::<BTreeSet<_>>();
    let moves = changes
        .iter()
        .filter(|change| {
            change.before_exists && change.after_exists && change.before_path != change.after_path
        })
        .collect::<Vec<_>>();
    let publisher = windows_path_key(root);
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
            if !moves.is_empty() {
                let owner = windows_path_key(&mod_root);
                if io::relative_path_contains(&owner, &publisher) {
                    // Enclosing projects see a nested entity as a file in their own tree.
                    let renames = moves
                        .iter()
                        .filter(|change| {
                            owner != publisher
                                || !entity_moves
                                    .contains(&pair(&change.before_path, &change.after_path))
                        })
                        .map(|change| (change.before_path.clone(), change.after_path.clone()))
                        .collect::<Vec<_>>();
                    update.invalidation.renames = (!renames.is_empty()).then_some(renames);
                }
            }
            Ok(CommittedSessionUpdate {
                session_id,
                mod_root,
                content: Arc::new(update),
            })
        })
        .collect()
}
