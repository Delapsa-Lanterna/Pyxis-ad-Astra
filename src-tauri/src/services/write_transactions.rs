use super::{app_settings, file_history, project};
use crate::errors::{AppResult, CommittedStage};
use crate::io::{self, FsRootBoundary, RootWriteLock};
use crate::models::windows_path_key;
use crate::models::{
    EntityIdentityChange, FileChangeRecord, FileChangeReplayDirection, FileVersion,
    SessionModScope, WriteResult,
};
use crate::services;
use crate::services::project::PerformanceTrace;
#[cfg(test)]
use crate::services::text_file_editing;
use std::collections::BTreeMap;
use std::path::Path;

mod session_updates;

pub struct WriteTransaction {
    root: String,
    session_id: Option<String>,
    base: Vec<FileVersion>,
    lease: RootWriteLock,
}
fn acquire(root: &str, session: Option<&str>) -> AppResult<WriteTransaction> {
    let lease = io::acquire_root_write_lock(Path::new(root))?;
    if let Some(session) = session {
        project::ensure_project_session_mod_root(session, root)?;
    }
    let boundary = FsRootBoundary::new(Path::new(root), "write root")?;
    Ok(WriteTransaction {
        root: boundary.root().to_string_lossy().into_owned(),
        session_id: session.map(str::to_owned),
        base: Vec::new(),
        lease,
    })
}
pub fn begin(
    scope: &(impl SessionModScope + ?Sized),
    versions: &[FileVersion],
) -> AppResult<WriteTransaction> {
    let mut transaction = acquire(scope.mod_root(), scope.session_id().map(String::as_str))?;
    io::reset_write_reads(&transaction.root);
    app_settings::ensure_core_editing_allowed(&transaction.root)?;
    io::verify_versions(&transaction.root, versions)?;
    transaction.base = versions.to_vec();
    Ok(transaction)
}
impl WriteTransaction {
    pub(crate) fn receipt<T>(&self, prepare: impl FnMut() -> AppResult<T>) -> AppResult<T> {
        io::retry_committed(&self.root, CommittedStage::Receipt, prepare)
    }
    pub fn commit<T>(self, mut result: WriteResult<T>, label: &str) -> AppResult<WriteResult<T>> {
        let mut trace = PerformanceTrace::new("project.commit");
        let timer = trace.timer();
        let moved = result
            .changes
            .iter()
            .filter(|change| change.before_path != change.after_path)
            .map(|change| windows_path_key(&change.before_path))
            .collect::<Vec<_>>();
        let mut versions = self
            .base
            .into_iter()
            .filter(|version| {
                let path = windows_path_key(&version.path);
                !moved
                    .iter()
                    .any(|moved| io::relative_path_contains(moved, &path))
            })
            .map(|version| (windows_path_key(&version.path), version))
            .collect::<BTreeMap<_, _>>();
        for change in &result.changes {
            let version = io::retry_committed(&self.root, CommittedStage::Versions, || {
                io::version_after_change(change)
            })?;
            versions.insert(windows_path_key(&version.path), version);
        }
        for version in versions.values_mut() {
            if Path::new(&version.path).is_dir()
                && result
                    .changes
                    .iter()
                    .any(|change| Path::new(&change.after_path).starts_with(&version.path))
            {
                *version = io::retry_committed(&self.root, CommittedStage::Versions, || {
                    io::file_version(Path::new(&version.path))
                })?;
            }
        }
        result.base_versions = versions.into_values().collect();
        trace.record_stage("versions", timer, Vec::new);
        let timer = trace.timer();
        if self.session_id.is_some() {
            result.history = io::retry_committed(&self.root, CommittedStage::History, || {
                file_history::record_write(
                    &self.root,
                    &result.changes,
                    &result.identity_changes,
                    label,
                )
            })?;
        }
        trace.record_stage("history", timer, Vec::new);
        let timer = trace.timer();
        result.session_updates = session_updates::refresh_committed_sessions(
            &self.root,
            self.session_id.as_deref(),
            &result,
        )?;
        trace.record_stage("projection", timer, Vec::new);
        let timer = trace.timer();
        if let Some(session) = self.session_id.as_deref() {
            let actual = io::retry_committed(&self.root, CommittedStage::Identity, || {
                services::query_identity_versions(session, &result.identity_changes)
            })?;
            if !actual.is_empty() {
                result.base_versions = actual;
            }
        }
        trace.record_stage("identity", timer, Vec::new);
        Ok(result)
    }
}
pub fn replay(
    session: &str,
    root: &str,
    direction: FileChangeReplayDirection,
    entry_id: u64,
    revision: u64,
) -> AppResult<WriteResult> {
    let transaction = acquire(root, Some(session))?;
    app_settings::ensure_core_editing_allowed(&transaction.root)?;
    let entry = file_history::prepare_replay(&transaction.root, direction, entry_id, revision)?;
    let changes = match direction {
        FileChangeReplayDirection::Redo => entry.changes.clone(),
        FileChangeReplayDirection::Undo => entry
            .changes
            .iter()
            .rev()
            .map(FileChangeRecord::reversed)
            .collect(),
    };
    for change in &changes {
        io::require_change_source(change)?;
    }
    let changes = io::resolve_change_paths(root, changes, FileChangeReplayDirection::Redo)?;
    transaction
        .lease
        .apply_changes(&changes, FileChangeReplayDirection::Redo)?;
    let mut result = WriteResult::from_changes(changes);
    result.base_versions = result
        .changes
        .iter()
        .map(|change| {
            io::retry_committed(&transaction.root, CommittedStage::Versions, || {
                io::version_after_change(change)
            })
        })
        .collect::<AppResult<_>>()?;
    result.identity_changes = entry
        .identity_changes
        .iter()
        .map(|identity| match direction {
            FileChangeReplayDirection::Redo => identity.clone(),
            FileChangeReplayDirection::Undo => EntityIdentityChange {
                before: identity.after.clone(),
                after: identity.before.clone(),
            },
        })
        .collect();
    result.history = io::retry_committed(&transaction.root, CommittedStage::History, || {
        file_history::accept_replay(&transaction.root, direction, &entry)
    })?;
    result.session_updates =
        session_updates::refresh_committed_sessions(&transaction.root, Some(session), &result)?;
    let versions = io::retry_committed(&transaction.root, CommittedStage::Identity, || {
        services::query_identity_versions(session, &result.identity_changes)
    })?;
    if !versions.is_empty() {
        result.base_versions = versions;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use crate::test_support;
    use crate::test_support::file_formats;

    use crate::services::file_history::query_file_history;
    use crate::services::project_sync::release_project_session;

    use super::*;
    #[cfg(test)]
    use crate::commands;
    use crate::io::file_version;
    #[cfg(test)]
    use crate::io::{BLOCK_COMMIT, FILE_STEP, FileChangeSetBuilder};
    #[cfg(test)]
    use crate::models::{
        CloseProjectSessionPayload, CsvRowPatch, CsvRowPatchAction, CsvSave, CsvSearchField,
        CsvTableKey, FileReplay, JsonFileSave, SaveRequest,
    };
    use crate::models::{EntityKind, IndexedConfigKind, IndexedConfigSave, SaveAction, TextSave};
    #[cfg(test)]
    use crate::services::app_settings;
    use crate::services::project::PerformanceTrace;
    use crate::services::project::test_support::project_workspace;
    use crate::services::{change_plan, project, project_save, project_sync};
    use crate::{io, services};
    use serde_json::{Value, json};
    use std::fs;
    #[cfg(windows)]
    use std::fs::File;
    #[cfg(windows)]
    use std::os::windows::fs::OpenOptionsExt;
    use std::sync::Arc;
    #[cfg(windows)]
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use tauri::async_runtime;
    use tauri::ipc::{Channel, InvokeResponseBody};

    #[test]
    fn a_nested_move_reaches_the_parent_editor_and_preserves_its_file_identity() {
        if test_support::isolated_test() {
            return;
        }
        let workspace = project_workspace("nested_move");
        let open = |name: &str| {
            let root = workspace.join(name);
            fs::create_dir(&root).unwrap();
            fs::write(root.join("mod_info.json"), "{}").unwrap();
            if name == "parent/nested" {
                fs::write(root.join("notes.txt"), "saved").unwrap();
                fs::create_dir_all(root.join("data/variants")).unwrap();
                fs::write(
                    root.join("data/variants/demo.variant"),
                    r#"{"variantId":"demo","hullId":"hull","weaponGroups":[]}"#,
                )
                .unwrap();
            }
            project::open_project_session_traced(&root, None, &mut PerformanceTrace::new("fixture"))
                .unwrap()
        };
        let outer = open("parent");
        let sibling = open("parent/nest");
        let inner = open("parent/nested");
        let before = Path::new(&inner.mod_root).join("notes.txt");
        let after = Path::new(&inner.mod_root).join("moved.txt");
        let old_variant = Path::new(&inner.mod_root).join("data/variants/demo.variant");
        let new_variant = Path::new(&inner.mod_root).join("data/variants/next.variant");
        let (tx, rx) = mpsc::channel();
        for (label, project) in [("parent", &outer), ("sibling", &sibling), ("child", &inner)] {
            let tx = tx.clone();
            project_sync::register(
                label,
                Some(project.mod_root.clone()),
                true,
                Channel::new(move |body| {
                    if let InvokeResponseBody::Raw(bytes) = body {
                        let delivery: Value = serde_json::from_slice(&bytes).unwrap();
                        if delivery["kind"] == "saved" {
                            tx.send((label, delivery["event"].clone())).unwrap();
                        }
                    }
                    Ok(())
                }),
            )
            .unwrap();
        }
        let operations = [
            json!({"operation":"file_move","path":"notes.txt","target":"moved.txt",
            "version":io::sha256_digest(b"saved"),"confirm":true}),
            json!({"operation":"rename","kind":"variant","id":"demo","nextId":"next"}),
        ];
        let plan = change_plan::review(&inner.session_id, &operations).unwrap();
        let applied = change_plan::apply(
            &inner.session_id,
            &operations,
            plan["planId"].as_str().unwrap(),
            &AtomicBool::new(false),
            false,
            None,
        )
        .unwrap();
        assert_eq!(applied["verified"], true);
        assert_eq!(fs::read(&after).unwrap(), b"saved");
        for label in ["parent", "sibling", "child"] {
            project_sync::release_window(label).unwrap();
        }
        let events = rx.try_iter().collect::<Vec<_>>();
        assert_eq!(
            events.iter().map(|(label, _)| *label).collect::<Vec<_>>(),
            ["child", "parent"]
        );
        for (label, event) in events {
            let session = if label == "child" { &inner } else { &outer };
            let updates = event["result"]["sessionUpdates"].as_array().unwrap();
            let update = updates
                .iter()
                .find(|u| u["sessionId"] == session.session_id)
                .unwrap();
            let moves = update["content"]["invalidation"]["renames"]
                .as_array()
                .unwrap();
            assert!(moves.contains(&json!([before, after])));
            assert_eq!(
                moves.contains(&json!([old_variant, new_variant])),
                label == "parent"
            );
        }
        workspace.close().unwrap();
    }

    #[test]
    fn mixed_plan_keeps_plain_moves_separate_from_entity_handoffs_in_both_directions() {
        let root = project_workspace("mixed_moves");
        fs::create_dir_all(root.join("data/variants")).unwrap();
        fs::write(
            root.join("data/variants/demo.variant"),
            r#"{"variantId":"demo","hullId":"hull","weaponGroups":[]}"#,
        )
        .unwrap();
        fs::write(root.join("notes.txt"), "keep").unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("project.openSession"),
        )
        .unwrap();
        let session = &manifest.session_id;
        let ops = [
            json!({"operation":"rename","kind":"variant","id":"demo","nextId":"next"}),
            json!({"operation":"file_move","path":"notes.txt","target":"moved.txt",
                "version":io::sha256_digest(b"keep"),"confirm":true}),
        ];
        let plan = change_plan::review(session, &ops).unwrap();
        let label = "mixed-moves";
        let (send, receive) = mpsc::channel();
        project_sync::register(
            label,
            Some(manifest.mod_root.clone()),
            true,
            Channel::new(move |body| {
                if let InvokeResponseBody::Raw(bytes) = body {
                    send.send(serde_json::from_slice::<Value>(&bytes).unwrap())
                        .unwrap();
                }
                Ok(())
            }),
        )
        .unwrap();
        let applied = change_plan::apply(
            session,
            &ops,
            plan["planId"].as_str().unwrap(),
            &AtomicBool::new(false),
            false,
            None,
        )
        .unwrap();
        assert_eq!(applied["verified"], true);
        let history = query_file_history(session, &manifest.mod_root).unwrap();
        assert_eq!(history.undo_stack.len(), 1);
        let mut revision = history.revision;
        for (direction, note) in [
            (FileChangeReplayDirection::Undo, "notes.txt"),
            (FileChangeReplayDirection::Redo, "moved.txt"),
        ] {
            let request = SaveRequest {
                id: format!("mixed-{direction:?}"),
                close_operation_id: None,
                edits: Vec::new(),
                action: SaveAction::ApplyFileChangeSet(FileReplay {
                    session_id: session.clone(),
                    mod_root: manifest.mod_root.clone(),
                    direction,
                    entry_id: history.undo_stack[0].id,
                    revision,
                }),
            };
            let replayed =
                async_runtime::block_on(project_save::submit_project_save(label.into(), request))
                    .unwrap();
            revision = replayed.history.revision;
            assert_eq!(fs::read(root.join(note)).unwrap(), b"keep");
        }
        project_sync::release_window(label).unwrap();
        let saved: Vec<_> = receive
            .try_iter()
            .filter(|item| item["kind"] == "saved")
            .collect();
        assert_eq!(saved.len(), 3);
        let path = |name: &str| Path::new(&manifest.mod_root).join(name);
        for (index, delivery) in saved.iter().enumerate() {
            let result = &delivery["event"]["result"];
            let (before, after, old_id, new_id) = if index == 1 {
                ("moved.txt", "notes.txt", "next", "demo")
            } else {
                ("notes.txt", "moved.txt", "demo", "next")
            };
            let identity = &result["identityChanges"][0];
            assert_eq!(identity["before"]["id"], old_id);
            assert_eq!(identity["after"]["id"], new_id);
            let update = &result["sessionUpdates"][0];
            assert_eq!(update["sessionId"], *session);
            assert_eq!(
                update["content"]["invalidation"]["renames"],
                json!([[path(before), path(after)]])
            );
        }
        release_project_session(session).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn committed_projection_is_built_once_per_affected_session_and_reused() {
        let root = project_workspace("commit_projection_once");
        fs::create_dir_all(root.join("data/variants")).unwrap();
        let path = root.join("data/variants/demo.variant");
        fs::write(
            &path,
            r#"{"variantId":"demo","hullId":"hull","weaponGroups":[]}"#,
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let first = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let second = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let loaded =
            services::query_entity_edit_target(&first.session_id, EntityKind::Variant, "demo")
                .unwrap();
        let saved =
            project_save::execute_save_action(SaveAction::SaveVariantEntity(JsonFileSave {
                session_id: first.session_id.clone(),
                mod_root: first.mod_root.clone(),
                base_versions: loaded.base_versions,
                previous_id: Some("demo".into()),
                next_id: "next".into(),
                rel_path: Some(loaded.target.write.rel_path),
                document: file_formats::json_write(
                    &(serde_json::json!({"variantId":"next","hullId":"hull","weaponGroups":[]})),
                ),
                json_write: Default::default(),
            }))
            .unwrap();
        assert_eq!(saved.session_updates.len(), 2);
        for update in &saved.session_updates {
            assert_eq!(update.content.manifest.session_id, update.session_id);
            assert_eq!(update.content.manifest.mod_root, update.mod_root);
            assert!(
                services::query_entity(&update.session_id, EntityKind::Variant, "next")
                    .unwrap()
                    .is_some()
            );
        }
        commands::close_project_session(CloseProjectSessionPayload {
            session_id: first.session_id,
        })
        .unwrap();
        commands::close_project_session(CloseProjectSessionPayload {
            session_id: second.session_id,
        })
        .unwrap();
        root.close().unwrap();
    }

    #[test]
    fn projection_failure_retains_disk_history_and_recovers_exact_commit() {
        let root = project_workspace("commit_projection_pending");
        fs::create_dir_all(root.join("data/variants")).unwrap();
        let path = root.join("data/variants/demo.variant");
        fs::write(
            &path,
            r#"{"variantId":"demo","hullId":"hull","weaponGroups":[]}"#,
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let loaded =
            services::query_entity_edit_target(&manifest.session_id, EntityKind::Variant, "demo")
                .unwrap();
        let bad = root.join("data/variants/broken.variant");
        fs::write(&bad, "{").unwrap();
        let check_root = root.clone();
        let check_session = manifest.session_id.clone();
        let saved = io::with_write_retry(
            &root,
            move |error| {
                assert_eq!(error.code(), "parse.json_syntax");
                assert_eq!(error.committed_stage(),Some(CommittedStage::Projection));
                assert_eq!(
                    file_formats::read_json_value(&check_root.join("data/variants/next.variant"))?
                        .get("variantId"),
                    Some(&serde_json::json!("next"))
                );
                assert_eq!(
                    query_file_history(&check_session, &check_root.to_string_lossy())?
                        .undo_stack
                        .len(),
                    1
                );
                assert_eq!(
                    services::query_entity(&check_session, EntityKind::Variant, "next")
                        .unwrap_err()
                        .code(),
                    "session.content_pending"
                );
                fs::remove_file(&bad)?;
                Ok(())
            },
            || {
                project_save::execute_save_action(SaveAction::SaveVariantEntity(JsonFileSave {
                    session_id: manifest.session_id.clone(),
                    mod_root: manifest.mod_root.clone(),
                    base_versions: loaded.base_versions,
                    previous_id: Some("demo".into()),
                    next_id: "next".into(),
                    rel_path: Some(loaded.target.write.rel_path),
                    document: file_formats::json_write(
                        &(serde_json::json!({"variantId":"next","hullId":"hull","weaponGroups":[]})),
                    ),
                    json_write: Default::default(),
                }))
            },
        )
        .unwrap();
        assert_eq!(saved.history.undo_stack.len(), 1);
        assert_eq!(
            saved.session_updates[0].content.manifest.session_id,
            manifest.session_id
        );
        assert!(
            services::query_entity(&manifest.session_id, EntityKind::Variant, "next")
                .unwrap()
                .is_some()
        );
        assert_eq!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .undo_stack
                .len(),
            1
        );
        commands::close_project_session(CloseProjectSessionPayload {
            session_id: manifest.session_id,
        })
        .unwrap();
        root.close().unwrap();
    }

    #[test]
    fn committed_projection_recovery_uses_read_authorization_for_core_roots() {
        let fixture = project_workspace("core_projection_read_authority");
        fs::create_dir_all(fixture.join("mods")).unwrap();
        let root = fixture.join("starsector-core");
        fs::create_dir_all(root.join("data/variants")).unwrap();
        let path = root.join("data/variants/demo.variant");
        fs::write(
            &path,
            r#"{"variantId":"demo","hullId":"hull","weaponGroups":[]}"#,
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        assert!(app_settings::ensure_core_editing_allowed(&manifest.mod_root).is_err());
        let repair = root.join("data/variants/broken.variant");
        let read_root = manifest.mod_root.clone();
        let receipt = io::with_write_retry(
            &root,
            move |_| {
                assert!(app_settings::ensure_core_editing_allowed(&read_root).is_err());
                fs::remove_file(&repair)?;
                Ok(())
            },
            || {
                let transaction = acquire(&manifest.mod_root, Some(&manifest.session_id)).unwrap();
                let mut builder = FileChangeSetBuilder::new(&root).unwrap();
                builder
                    .text_file(
                        "data/variants/demo.variant",
                        Some(
                            r#"{"variantId":"demo","hullId":"hull","displayName":"Written","weaponGroups":[]}"#
                                .to_string(),
                        ),
                    )
                    .unwrap();
                let changes = builder.apply().unwrap();
                let broken = root.join("data/variants/broken.variant");
                fs::write(&broken, "{").unwrap();

                transaction.commit(
                    WriteResult::<()>::new(changes, Vec::new(), None),
                    "已写盘 fixture",
                )
            },
        )
        .unwrap();
        assert_eq!(
            receipt.session_updates[0].content.manifest.session_id,
            manifest.session_id
        );
        assert_eq!(
            services::query_entity(&manifest.session_id, EntityKind::Variant, "demo")
                .unwrap()
                .unwrap()
                .data["displayName"],
            "Written"
        );
        commands::close_project_session(CloseProjectSessionPayload {
            session_id: manifest.session_id,
        })
        .unwrap();
        fixture.close().unwrap();
    }

    #[test]
    fn mission_rename_history_combines_directory_and_nested_writes() {
        assert_mission_rename_replay("new");
    }

    #[test]
    fn mission_case_only_rename_replays_actual_directory_names() {
        assert_mission_rename_replay("Old");
    }

    fn assert_mission_rename_replay(next_id: &str) {
        let root = project_workspace("transaction_mission_rename");
        fs::create_dir_all(root.join("data/missions/old")).unwrap();
        fs::write(
            root.join("data/missions/mission_list.csv"),
            "mission,custom\nold,keep\n",
        )
        .unwrap();
        fs::write(
            root.join("data/missions/old/descriptor.json"),
            r#"{"title":"Old"}"#,
        )
        .unwrap();
        fs::write(root.join("data/missions/old/mission_text.txt"), "old text").unwrap();
        fs::write(root.join("data/missions/old/extra.bin"), [0, 255, 128]).unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let base =
            services::query_entity_edit_target(&manifest.session_id, EntityKind::Mission, "old")
                .unwrap()
                .base_versions;
        let saved = project_save::execute_save_action(SaveAction::SaveIndexedConfigEntity(
            IndexedConfigSave {
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                base_versions: base,
                previous_id: Some("old".to_string()),
                next_id: next_id.to_string(),
                index_row: serde_json::from_value(serde_json::json!({"mission":next_id})).unwrap(),
                content: file_formats::indexed_content(
                    IndexedConfigKind::Mission,
                    &(serde_json::json!({"descriptor":{"title":"New"},"text":"new text"})),
                ),
                json_write: Default::default(),
            },
        ))
        .unwrap();
        let directory_name = || {
            fs::read_dir(root.join("data/missions"))
                .unwrap()
                .map(|entry| entry.unwrap())
                .find(|entry| entry.file_type().unwrap().is_dir())
                .unwrap()
                .file_name()
                .to_string_lossy()
                .to_string()
        };
        assert_eq!(directory_name(), next_id);
        let snapshot =
            services::query_entity_edit_target(&manifest.session_id, EntityKind::Mission, next_id)
                .unwrap();
        assert_eq!(saved.base_versions, snapshot.base_versions);
        assert_eq!(saved.identity_changes[0].after.id, next_id);
        assert_eq!(saved.session_updates[0].content.invalidation.renames, None);
        assert_eq!(
            file_formats::read_csv_table(&root.join("data/missions/mission_list.csv"))
                .unwrap()
                .rows[0]
                .data["custom"],
            "keep"
        );
        let undone = replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Undo,
            saved.history.undo_stack[0].id,
            saved.history.revision,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(root.join("data/missions/old/mission_text.txt")).unwrap(),
            "old text"
        );
        assert_eq!(directory_name(), "old");
        assert_eq!(undone.session_updates[0].content.invalidation.renames, None);
        assert_eq!(
            fs::read(root.join("data/missions/old/extra.bin")).unwrap(),
            [0, 255, 128]
        );
        replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Redo,
            undone.history.redo_stack[0].id,
            undone.history.revision,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(root.join(format!("data/missions/{next_id}/mission_text.txt")))
                .unwrap(),
            "new text"
        );
        assert_eq!(directory_name(), next_id);
        assert_eq!(
            fs::read(root.join(format!("data/missions/{next_id}/extra.bin"))).unwrap(),
            [0, 255, 128]
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn commit_and_both_replay_directions_resume_only_the_interrupted_step() {
        let root = project_workspace("commit_resume");
        let path = root.join("notes.txt");
        fs::write(&path, "A").unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("project.openSession"),
        )
        .unwrap();
        let session = &manifest.session_id;
        let mod_root = &manifest.mod_root;
        let stages = [
            CommittedStage::Versions,
            CommittedStage::History,
            CommittedStage::Projection,
            CommittedStage::Identity,
        ];
        for (index, value) in ["B", "A", "B"].into_iter().enumerate() {
            let history = query_file_history(session, mod_root).unwrap();
            let before = history.revision;
            let file = path.clone();
            let root_key = mod_root.clone();
            let count = Arc::new(AtomicUsize::new(0));
            let step = count.clone();
            let writes = Arc::new(AtomicUsize::new(0));
            let published = writes.clone();
            FILE_STEP.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |_, _| {
                    published.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }))
            });
            BLOCK_COMMIT.with(|pending| *pending.borrow_mut() = stages.to_vec());
            let receipt = io::with_write_retry(
                &root,
                move |error| {
                    let at = step.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(error.committed_stage(), Some(stages[at]));
                    assert_eq!(error.code(), "fixture.stage_failure");
                    assert_eq!(fs::read(&file)?, value.as_bytes());
                    let actual = file_history::snapshot_for_root(&root_key)?;
                    assert_eq!(actual.revision, before + u64::from(at >= 2));
                    Ok(())
                },
                || {
                    if index == 0 {
                        let payload = TextSave {
                            session_id: Some(session.clone()),
                            mod_root: mod_root.clone(),
                            path: path.to_string_lossy().into_owned(),
                            text: value.into(),
                            base_versions: vec![file_version(&path)?],
                        };
                        let transaction = begin(&payload, &payload.base_versions)?;
                        let written = text_file_editing::save_text_file(
                            mod_root,
                            &payload.path,
                            payload.text,
                        )?;
                        transaction.commit(written, "write notes")
                    } else if index == 1 {
                        replay(
                            session,
                            mod_root,
                            FileChangeReplayDirection::Undo,
                            history.undo_stack[0].id,
                            before,
                        )
                    } else {
                        replay(
                            session,
                            mod_root,
                            FileChangeReplayDirection::Redo,
                            history.redo_stack[0].id,
                            before,
                        )
                    }
                },
            )
            .unwrap();
            FILE_STEP.with(|hook| *hook.borrow_mut() = None);
            assert_eq!(writes.load(Ordering::SeqCst), 1);
            assert_eq!(count.load(Ordering::SeqCst), stages.len());
            assert_eq!(receipt.base_versions, vec![file_version(&path).unwrap()]);
            assert_eq!(receipt.history.revision, before + 1);
            assert_eq!(receipt.history.undo_stack.len(), usize::from(index != 1));
            assert_eq!(receipt.history.redo_stack.len(), usize::from(index == 1));
        }
        release_project_session(session).unwrap();
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn busy_directory_member_resumes_version_read_before_recording_history() {
        let root = project_workspace("commit_locked");
        let folder = root.join("notes");
        fs::create_dir(&folder).unwrap();
        let changed = folder.join("a.txt");
        let other = folder.join("b.txt");
        fs::write(&changed, "before").unwrap();
        fs::write(&other, "other").unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("project.openSession"),
        )
        .unwrap();
        let session = &manifest.session_id;
        let mod_root = &manifest.mod_root;
        let lock = Arc::new(Mutex::new(None));
        let handle = lock.clone();
        let actual = changed.clone();
        let key = mod_root.clone();
        let expected = other.clone();
        let receipt = io::with_write_retry(
            &root,
            move |error| {
                assert_eq!(error.committed_stage(), Some(CommittedStage::Versions));
                assert_eq!(error.code(), "io.unexpected");
                assert_eq!(
                    Path::new(error.location().unwrap().path.as_ref().unwrap()).file_name(),
                    expected.file_name()
                );
                assert_eq!(fs::read(&actual)?, b"after");
                assert!(file_history::snapshot_for_root(&key)?.undo_stack.is_empty());
                drop(
                    handle
                        .lock()
                        .unwrap()
                        .take()
                        .expect("one blocked directory read"),
                );
                Ok(())
            },
            || {
                let payload = TextSave {
                    session_id: Some(session.clone()),
                    mod_root: mod_root.clone(),
                    path: changed.to_string_lossy().into_owned(),
                    text: "after".into(),
                    base_versions: vec![file_version(&folder)?],
                };
                let transaction = begin(&payload, &payload.base_versions)?;
                let written =
                    text_file_editing::save_text_file(mod_root, &payload.path, payload.text)?;
                *lock.lock().unwrap() =
                    Some(File::options().read(true).share_mode(0).open(&other)?);
                transaction.commit(written, "write in directory")
            },
        )
        .unwrap();
        assert!(lock.lock().unwrap().is_none());
        assert_eq!(receipt.history.undo_stack.len(), 1);
        assert!(
            receipt
                .base_versions
                .contains(&file_version(&folder).unwrap())
        );
        assert!(
            receipt
                .base_versions
                .contains(&file_version(&changed).unwrap())
        );
        release_project_session(session).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn committed_history_and_replay_follow_disk_direction() {
        let root = project_workspace("transaction_history_direction");
        let path = root.join("notes.txt");
        fs::write(&path, "A").unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let payload = TextSave {
            session_id: Some(manifest.session_id.clone()),
            mod_root: manifest.mod_root.clone(),
            path: path.to_string_lossy().to_string(),
            text: "B".to_string(),
            base_versions: vec![file_version(&path).unwrap()],
        };
        let transaction = begin(&payload, &payload.base_versions).unwrap();
        let result = text_file_editing::save_text_file(
            &payload.mod_root,
            &payload.path,
            payload.text.clone(),
        )
        .unwrap();
        let saved = transaction.commit(result, "save notes").unwrap();
        assert_eq!(saved.history.undo_stack.len(), 1);
        assert!(begin(&payload, &payload.base_versions).is_err());
        let undone = replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Undo,
            saved.history.undo_stack[0].id,
            saved.history.revision,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "A");
        assert_eq!(undone.changes[0].before_text.as_deref(), Some("B"));
        assert_eq!(undone.changes[0].after_text.as_deref(), Some("A"));
        assert!(undone.history.undo_stack.is_empty());
        let redone = replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Redo,
            undone.history.redo_stack[0].id,
            undone.history.revision,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "B");
        assert_eq!(redone.changes[0].after_text.as_deref(), Some("B"));
        assert!(
            replay(
                &manifest.session_id,
                &manifest.mod_root,
                FileChangeReplayDirection::Undo,
                saved.history.undo_stack[0].id,
                saved.history.revision
            )
            .is_err()
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn failed_operation_releases_queue_without_advancing_history() {
        let root = project_workspace("transaction_failure");
        let path = root.join("notes.txt");
        fs::write(&path, "A").unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let payload = TextSave {
            session_id: Some(manifest.session_id.clone()),
            mod_root: manifest.mod_root.clone(),
            path: path.to_string_lossy().to_string(),
            text: "B".to_string(),
            base_versions: vec![file_version(&path).unwrap()],
        };
        {
            let _transaction = begin(&payload, &payload.base_versions).unwrap();
        }
        assert!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .undo_stack
                .is_empty()
        );
        let transaction = begin(&payload, &payload.base_versions).unwrap();
        let result = text_file_editing::save_text_file(
            &payload.mod_root,
            &payload.path,
            payload.text.clone(),
        )
        .unwrap();
        assert_eq!(
            transaction
                .commit(result, "saved")
                .unwrap()
                .history
                .undo_stack
                .len(),
            1
        );
        release_project_session(&manifest.session_id).unwrap();
        assert!(begin(&payload, &payload.base_versions).is_err());
        root.close().unwrap();
    }

    #[test]
    fn csv_undo_queries_actual_disk_state() {
        let root = project_workspace("csv_history_actual_direction");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let path = root.join("data/hulls/ship_data.csv");
        fs::write(&path, "id,name\na,A\nb,B\n").unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let query = || {
            services::query_csv_table_window(
                &manifest.session_id,
                CsvTableKey::Ships,
                0,
                20,
                None,
                CsvSearchField::IdName,
            )
            .unwrap()
        };
        let original = query();
        let payload = CsvSave {
            row_order: None,
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
            table: CsvTableKey::Ships,
            patches: vec![CsvRowPatch {
                columns: vec!["id".into(), "name".into()],
                comment_changed: true,

                is_comment: false,
                insert_at: None,
                row_key: original.rows[0].row_key.clone(),
                action: CsvRowPatchAction::Upsert,
                row: serde_json::from_value(serde_json::json!({"id":"a","name":"Saved"})).unwrap(),
            }],
            associated_specs: Vec::new(),
            json_write: Default::default(),
            base_versions: original.base_versions,
        };
        let saved = project_save::execute_save_action(SaveAction::SaveCsvPatch(payload)).unwrap();
        assert_eq!(query().rows[0].data["name"], "Saved");
        let undone = replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Undo,
            saved.history.undo_stack[0].id,
            saved.history.revision,
        )
        .unwrap();
        assert_eq!(query().rows[0].data["name"], "A");
        assert_eq!(fs::read_to_string(&path).unwrap(), "id,name\na,A\nb,B\n");
        assert_eq!(
            undone.changes[0].after_text.as_deref(),
            Some("id,name\na,A\nb,B\n")
        );
        fs::write(&path, "id,name\na,External\nb,B\n").unwrap();
        assert!(
            replay(
                &manifest.session_id,
                &manifest.mod_root,
                FileChangeReplayDirection::Redo,
                undone.history.redo_stack[0].id,
                undone.history.revision
            )
            .is_err()
        );
        assert_eq!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .revision,
            undone.history.revision
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
