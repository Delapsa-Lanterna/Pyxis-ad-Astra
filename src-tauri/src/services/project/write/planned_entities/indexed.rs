use super::{Action, Batch, Operation, files::create_document, invalid};
use crate::domain::{document_edit::JsonDraft, schema};
use crate::errors::AppResult;
use crate::io;
use crate::models::file_content::{JsonWrite, SaveLayout};
use crate::models::{
    EntityEditTarget, EntityIdentityChange, EntityIdentityIntent, EntityKind, IndexedConfigContent,
    IndexedConfigDelete, IndexedConfigKind, IndexedConfigSave, JsonWriteOptions,
};
use crate::parsers;
use crate::services::project::model::MISSION_LIST_TABLE_KEY;
use crate::services::project::session::{csv_tables, csv_writes::CsvTableDraft};
use crate::services::project::write::{config_entity, faction_identity, planned_json};
use serde_json::{Map, Value, json};
use std::path::Path;

impl Batch {
    fn indexed_request(
        &self,
        op: &Operation<'_>,
        content: IndexedConfigContent,
        index_row: Map<String, Value>,
        json_write: JsonWriteOptions,
    ) -> IndexedConfigSave {
        IndexedConfigSave {
            base_versions: Vec::new(),
            session_id: self.session.manifest.session_id.clone(),
            mod_root: self.session.manifest.mod_root.clone(),
            previous_id: (op.action == Action::Rename).then(|| op.id.to_owned()),
            next_id: op.next.into(),
            index_row,
            content,
            json_write,
        }
    }

    pub(super) fn save_mission(
        &mut self,
        op: &Operation<'_>,
        before: EntityEditTarget,
    ) -> AppResult<(EntityIdentityChange, Vec<Value>)> {
        let (document, text, row) = if let Some(fields) = op.fields {
            if fields
                .keys()
                .any(|key| !matches!(key.as_str(), "list" | "descriptor" | "text"))
            {
                return Err(invalid("Unknown mission source"));
            }
            let descriptor = fields
                .get("descriptor")
                .filter(|item| item.is_object())
                .ok_or_else(|| invalid("Mission descriptor must be an object"))?;
            let text = fields
                .get("text")
                .and_then(Value::as_object)
                .filter(|data| data.len() == 1)
                .and_then(|data| data.get("content"))
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("Expected mission text.content"))?;
            let mut row = match fields.get("list") {
                Some(Value::Object(row)) => row.clone(),
                None => Map::new(),
                _ => return Err(invalid("Mission list must be an object")),
            };
            if row.get("mission").is_some_and(|id| id != op.id)
                || row.values().any(|value| !value.is_string())
            {
                return Err(invalid("Invalid mission list row"));
            }
            row.insert("mission".into(), json!(op.id));
            schema::validate_document(
                parsers::bundled_schema("mission"),
                &json!({
                    "descriptor":descriptor, "list":row, "text":{"content":text}
                }),
            )?;
            (create_document(descriptor)?, text.to_owned(), row)
        } else {
            let relative = &before.write.rel_path;
            let source = planned_json::read(&self.root, &format!("{relative}/descriptor.json"))?;
            let path = self
                .root
                .resolve_relative(&format!("{relative}/mission_text.txt"), "Mission text")?;
            let (_, bytes) = io::read_versioned_bytes(&path)?;
            (
                JsonDraft::open(source).request(SaveLayout::PreserveStructure),
                io::decode_text(&path, &bytes)?,
                Map::new(),
            )
        };
        let input = self.indexed_request(
            op,
            IndexedConfigContent::Mission { document, text },
            row,
            JsonWriteOptions {
                preserve_structure: true,
                ..Default::default()
            },
        );
        let index = CsvTableDraft::read_named(&self.session, MISSION_LIST_TABLE_KEY)?;
        let (prepared, edits) =
            config_entity::stage_mission(&mut self.builder, input, before, index)?;
        Ok((prepared.identity, edits))
    }

    fn check_faction_index(&self, target: &EntityEditTarget, destination: &str) -> AppResult<()> {
        let table =
            csv_tables::read_retained_csv(&self.session, "data/world/factions/factions.csv")?;
        let source = Path::new(&target.write.path);
        let mut matches = 0;
        for entry in io::faction_index_entries(&self.root, &table)? {
            if io::same_physical_path(&entry.path, source) {
                matches += 1;
            } else if io::same_physical_path(&entry.path, Path::new(destination)) {
                return Err(invalid("Destination faction already registered"));
            }
        }
        if matches > usize::from(target.linked_record.is_some()) {
            return Err(invalid("Ambiguous faction registration"));
        }
        Ok(())
    }

    pub(super) fn save_faction(
        &mut self,
        op: &Operation<'_>,
        before: EntityEditTarget,
        intent: EntityIdentityIntent,
        document: JsonWrite,
        options: JsonWriteOptions,
    ) -> AppResult<EntityIdentityChange> {
        self.check_faction_index(
            &before,
            if options.keep_filename {
                &before.write.path
            } else {
                &intent.next_write.path
            },
        )?;
        let input = self.indexed_request(
            op,
            IndexedConfigContent::Faction {
                document,
                nexerelin: None,
            },
            Map::new(),
            options,
        );
        Ok(faction_identity::stage_faction(
            &mut self.session,
            &mut self.builder,
            input,
            before,
            intent,
        )?
        .identity)
    }

    pub(super) fn delete_indexed(
        &mut self,
        before: &EntityEditTarget,
        delete_target: bool,
    ) -> AppResult<()> {
        let input = IndexedConfigDelete {
            session_id: self.session.manifest.session_id.clone(),
            mod_root: self.session.manifest.mod_root.clone(),
            base_versions: Vec::new(),
            kind: if before.kind == EntityKind::Mission {
                IndexedConfigKind::Mission
            } else {
                IndexedConfigKind::Faction
            },
            id: before.id.clone(),
            delete_target,
        };
        if before.kind == EntityKind::Mission {
            let index = CsvTableDraft::read_named(&self.session, MISSION_LIST_TABLE_KEY)?;
            config_entity::stage_mission_delete(&mut self.builder, &input, index)?;
        } else {
            self.check_faction_index(before, &before.write.path)?;
            faction_identity::stage_faction_delete(
                &mut self.session,
                &mut self.builder,
                &input,
                before,
            )?;
        }
        Ok(())
    }
}
