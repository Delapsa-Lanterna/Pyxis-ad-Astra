use super::entity_write::content;
use super::entity_write::faction_index;
use super::nexerelin;
use crate::domain::entity_identity;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder};
use crate::models::file_content::{JsonFileContent, JsonSource};
use crate::models::{
    EntityEditTarget, EntityIdentityChange, EntityIdentityIntent, EntityKind, EntityLinkedRecord,
    EntityTargetState, IndexedConfigContent, IndexedConfigDelete, IndexedConfigEntityRefresh,
    IndexedConfigSave, WriteContentTarget, WriteResult,
};
use crate::services::project::model::ProjectSession;
use crate::services::project::query::{entity_targets, json_layers};
use crate::services::project::session::{
    csv_tables,
    csv_writes::{CsvTableDraft, PreparedCsvTable},
    lock_session, session_handle,
};
use crate::services::project::sources::project_csv;
use crate::services::project::write::entity_write::replace_paths;
use serde_json::{Value, json};
use std::path::Path;

pub(super) struct PreparedIndexed {
    pub identity: EntityIdentityChange,
    pub table: Option<PreparedCsvTable>,
    pub content: Value,
}

impl PreparedIndexed {
    pub fn apply(
        self,
        builder: FileChangeSetBuilder,
        session: &mut ProjectSession,
    ) -> AppResult<WriteResult<Value>> {
        let mut result = WriteResult::from_content(
            builder.apply()?,
            WriteContentTarget::Json {
                origin: (&self.identity.after).into(),
            },
            self.content,
        );
        if let Some(table) = self.table {
            table.accept(session);
        }
        result.identity_changes.push(self.identity);
        Ok(result)
    }
}

pub fn save_faction_entity(input: IndexedConfigSave) -> AppResult<WriteResult<Value>> {
    let next = entity_identity::validate_entity_id(&input.next_id, "无效势力 ID")?;
    let before = entity_targets::query_entity_edit_target(
        &input.session_id,
        EntityKind::Faction,
        input.previous_id.as_deref().unwrap_or(next),
    )?
    .target;
    let intent = entity_targets::query_entity_identity_intent(&input.session_id, &before, next)?;
    let handle = session_handle(&input.session_id)?;
    let mut builder = FileChangeSetBuilder::new(Path::new(&input.mod_root))?;
    // The companion source reader can lock the session while checking inherited registrations.
    let mut snapshot = lock_session(&handle)?.clone();
    let prepared = stage_faction(&mut snapshot, &mut builder, input, before, intent)?;
    let mut session = lock_session(&handle)?;
    prepared.apply(builder, &mut session)
}

pub(super) fn stage_faction(
    session: &mut ProjectSession,
    builder: &mut FileChangeSetBuilder,
    input: IndexedConfigSave,
    before: EntityEditTarget,
    intent: EntityIdentityIntent,
) -> AppResult<PreparedIndexed> {
    let IndexedConfigContent::Faction {
        document,
        nexerelin,
    } = input.content
    else {
        unreachable!("faction content")
    };
    let next = input.next_id.trim();
    if input.previous_id.is_none() && before.state == EntityTargetState::Existing {
        return Err(AppError::EntityTargetExists {
            target: Box::new(before),
        });
    }
    if input.previous_id.is_some() && before.source.is_none() && before.linked_record.is_none() {
        return Err(AppError::message(
            "config.index_row_missing",
            format!("势力列表中找不到 {}", before.id),
        ));
    }
    let mut after = before.clone();
    after.id = next.into();
    after.state = EntityTargetState::Existing;
    after.write = if input.json_write.keep_filename && before.state == EntityTargetState::Existing {
        before.write.clone()
    } else {
        intent.next_write
    };
    let source = if Path::new(&before.write.path).is_file() {
        Some(io::read_json_file(Path::new(&before.write.path))?)
    } else {
        None
    };
    let companion_only = nexerelin.is_some()
        && before.id == next
        && before.write.rel_path == after.write.rel_path
        && !input.json_write.replaces(&before.write.rel_path)
        && source
            .as_ref()
            .is_some_and(|source| source.content == document.content);
    let actual = match source {
        Some(source) if companion_only => source,
        Some(source) => source.write(&document)?,
        None => JsonSource::create(&document)?,
    };
    let value = actual.content.to_json()?;
    let index = {
        if !companion_only {
            let composition = json_layers::json_composition(session, &after.write.rel_path)?;
            content::validate_entity_content_in(
                session,
                EntityKind::Faction,
                &before.write.rel_path,
                &value,
                input.json_write.replaces(&before.write.rel_path),
                Some(&composition),
            )?;
        }
        faction_index::prepare(
            session,
            &before,
            next,
            &after.write.rel_path,
            &input.index_row,
        )?
    };
    if before.state == EntityTargetState::Existing && before.write.rel_path != after.write.rel_path
    {
        builder.rename_text_file(
            &before.write.rel_path,
            &after.write.rel_path,
            actual.text.to_string(),
        )?;
    } else {
        builder.text_file(&after.write.rel_path, Some(actual.text.to_string()))?;
    }
    let csv = if index.row_index.is_some() {
        faction_index::stage(&index.table, builder)?
    } else {
        index.table.source.clone()
    };
    let companion = nexerelin::stage(
        builder,
        &input.session_id,
        &before.id,
        next,
        nexerelin.as_ref(),
    )?;
    replace_paths::stage_replace_paths(builder, &input.json_write)?;
    after.source = Some(after.write.clone());
    after.linked_record = index.row_index.map(|row_index| EntityLinkedRecord::Index {
        path: "data/world/factions/factions.csv".into(),
        row_index,
    });
    let mut content = serde_json::to_value(IndexedConfigEntityRefresh {
        entity_id: next.into(),
        index_path: "data/world/factions/factions.csv".into(),
        index_header: index.table.header.clone(),
        index_rows: project_csv(&csv, Path::new("data/world/factions/factions.csv")).rows,
        entity_data: json!({"file":value}),
        document: Some(JsonFileContent::from(&actual)),
    })?;
    if let Some(companion) = companion {
        content["nexerelin"] = serde_json::to_value(companion)?;
    }
    let prepared = index.row_index.is_some().then(|| index.table.prepare(csv));
    Ok(PreparedIndexed {
        identity: EntityIdentityChange { before, after },
        table: prepared,
        content,
    })
}

pub fn delete_faction(input: &IndexedConfigDelete) -> AppResult<WriteResult<Value>> {
    let target = entity_targets::query_entity_edit_target(
        &input.session_id,
        EntityKind::Faction,
        &input.id,
    )?
    .target;
    let handle = session_handle(&input.session_id)?;
    let mut builder = FileChangeSetBuilder::new(Path::new(&input.mod_root))?;
    let mut snapshot = lock_session(&handle)?.clone();
    let prepared = stage_faction_delete(&mut snapshot, &mut builder, input, &target)?;
    let mut session = lock_session(&handle)?;
    let result = WriteResult::from_changes(builder.apply()?).with_content(
        WriteContentTarget::Json {
            origin: (&target).into(),
        },
        Value::Null,
    );
    if let Some(prepared) = prepared {
        prepared.accept(&mut session);
    }
    Ok(result)
}

pub(super) fn stage_faction_delete(
    session: &mut ProjectSession,
    builder: &mut FileChangeSetBuilder,
    input: &IndexedConfigDelete,
    target: &EntityEditTarget,
) -> AppResult<Option<PreparedCsvTable>> {
    if target.linked_record.is_none() {
        return Err(AppError::message(
            "config.index_row_missing",
            format!("势力列表中找不到 {}", target.id),
        ));
    }
    csv_tables::ensure_session_table_rows(session, "faction-index")?;
    let mut index = CsvTableDraft::read_named(session, "faction-index")?;
    let actual = if let Some(EntityLinkedRecord::Index { row_index, .. }) = target.linked_record {
        index.rows.remove(row_index);
        Some(faction_index::stage(&index, builder)?)
    } else {
        None
    };
    if input.delete_target || actual.is_none() {
        builder.text_file(&target.write.rel_path, None)?;
        nexerelin::remove(builder, &input.session_id, &target.id)?;
    }
    Ok(actual.map(|source| index.prepare(source)))
}

#[cfg(test)]
mod tests {
    use crate::test_support::file_formats;

    use crate::services::project_sync::release_project_session;

    use super::*;

    #[cfg(test)]
    use crate::models::SaveAction;
    use crate::models::{IndexedConfigDelete, IndexedConfigKind, IndexedConfigSave};
    use crate::services::project;
    #[cfg(test)]
    use crate::services::project::PerformanceTrace;
    #[cfg(test)]
    use crate::services::project::query::entity_targets;
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::services::project_save;
    use serde_json::json;
    #[cfg(test)]
    use std::fs;

    #[test]
    fn indexed_actual_target_keeps_columns_positions_versions_and_deletion_scope() {
        let root = project_workspace("faction_actual_index_target");
        fs::create_dir_all(root.join("data/world/factions")).unwrap();
        fs::create_dir_all(root.join("data/custom/nested")).unwrap();
        let index = root.join("data/world/factions/factions.csv");
        fs::write(
            &index,
            "id,file,note\n#comment,,first\nloaded,data/custom/nested/filename.faction,keep\n",
        )
        .unwrap();
        fs::write(
            root.join("data/custom/nested/filename.faction"),
            r#"{"id":"loaded","displayName":"Loaded"}"#,
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let info = entity_targets::query_entity_edit_target(
            &manifest.session_id,
            EntityKind::Faction,
            "loaded",
        )
        .unwrap();
        assert_eq!(
            info.target.write.rel_path,
            "data/custom/nested/filename.faction"
        );
        assert_eq!(info.base_versions.len(), 2);
        assert!(
            info.base_versions
                .iter()
                .all(|version| version.fingerprint.is_some())
        );
        let saved = project_save::execute_save_action(SaveAction::SaveIndexedConfigEntity(
                IndexedConfigSave {
                    session_id: manifest.session_id.clone(),
                    mod_root: manifest.mod_root.clone(),
                    base_versions: info.base_versions,
                    previous_id: Some("loaded".into()),
                    next_id: "next".into(),
                    index_row: Default::default(),
    content: file_formats::indexed_content(IndexedConfigKind::Faction, &(json!({"file":{
                        "id":"next","displayName":"Saved","displayNameWithArticle":"a Saved",
                        "logo":"logo.png","crest":"crest.png","color":[255,255,255,255],
                        "knownShips":{},"knownFighters":{},"knownWeapons":{},"names":{},"portraits":{},
                        "factionDoctrine":{"warships":1,"carriers":1,"phaseShips":1,"officerQuality":1,
                            "shipQuality":1,"numShips":1,"shipSize":1,"aggression":1}
                    }}))),
                    json_write: Default::default(),
                },
            ))
            .unwrap();
        let next = entity_targets::query_entity_edit_target(
            &manifest.session_id,
            EntityKind::Faction,
            "next",
        )
        .unwrap();
        assert_eq!(saved.base_versions, next.base_versions);
        assert_eq!(
            next.target.write.rel_path,
            "data/custom/nested/next.faction"
        );
        let contents = file_formats::read_csv_table(&index).unwrap();
        assert_eq!(contents.header, ["id", "file", "note"]);
        assert_eq!(contents.rows[0].data["id"], "#comment");
        assert_eq!(contents.rows[1].data["id"], "next");
        assert_eq!(
            contents.rows[1].data["file"],
            "data/custom/nested/next.faction"
        );
        assert_eq!(contents.rows[1].data["note"], "keep");
        let result = project_save::execute_save_action(SaveAction::DeleteIndexedConfigEntity(
            IndexedConfigDelete {
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                base_versions: next.base_versions,
                kind: IndexedConfigKind::Faction,
                id: "next".into(),
                delete_target: true,
            },
        ))
        .unwrap();
        assert_eq!(result.changes.len(), 2);
        assert!(!root.join("data/custom/nested/next.faction").exists());
        assert_eq!(file_formats::read_csv_table(&index).unwrap().rows.len(), 1);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn sparse_fallback_saves_validate_merged_content_and_preserve_local_bytes() {
        for local_identity in [false, true] {
            let root = project_workspace("faction_sparse_fallback");
            let relative = "data/world/factions/fixture.faction";
            let game = root.join("game");
            let core = game.join("starsector-core").join(relative);
            fs::create_dir_all(core.parent().unwrap()).unwrap();
            let base = json!({
                "id":"fixture","displayName":"Fixture","displayNameWithArticle":"the Fixture",
                "logo":"logo.png","crest":"crest.png","color":[255,255,255,255],
                "names":{},"portraits":{},"knownShips":{},"knownFighters":{},"knownWeapons":{},
                "factionDoctrine":{"warships":1,"carriers":1,"phaseShips":1,"officerQuality":1,
                    "shipQuality":1,"numShips":1,"shipSize":1,"aggression":1},
                "shipRoles":{"role":{"fallback":{"target":1}}}
            });
            fs::write(core, base.to_string()).unwrap();
            let path = root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                root.join("data/world/factions/factions.csv"),
                "faction\ndata/world/factions/fixture.faction\n",
            )
            .unwrap();
            let mut patch = json!({"shipRoles":{"role":{"fallback":{}}}});
            if local_identity {
                patch["id"] = json!("fixture");
            }
            fs::write(&path, patch.to_string()).unwrap();
            let manifest = project::open_project_session_traced(
                &root,
                Some(&game),
                &mut PerformanceTrace::new("fallback.open"),
            )
            .unwrap();
            for data in [
                patch,
                if local_identity {
                    json!({"id":"fixture"})
                } else {
                    json!({})
                },
            ] {
                let current = entity_targets::query_entity_edit_target(
                    &manifest.session_id,
                    EntityKind::Faction,
                    "fixture",
                )
                .unwrap();
                project_save::execute_save_action(SaveAction::SaveIndexedConfigEntity(
                    IndexedConfigSave {
                        session_id: manifest.session_id.clone(),
                        mod_root: manifest.mod_root.clone(),
                        base_versions: current.base_versions,
                        previous_id: Some("fixture".into()),
                        next_id: "fixture".into(),
                        index_row: Default::default(),
                        content: file_formats::indexed_content(
                            IndexedConfigKind::Faction,
                            &json!({"file":data}),
                        ),
                        json_write: Default::default(),
                    },
                ))
                .unwrap();
                assert_eq!(file_formats::read_json_value(&path).unwrap(), data);
            }
            release_project_session(&manifest.session_id).unwrap();
            root.close().unwrap();
        }
    }
}
