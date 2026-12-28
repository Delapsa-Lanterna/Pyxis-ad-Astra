use super::super::model::{self, MISSION_LIST_REL_PATH, MISSION_LIST_TABLE_KEY, ProjectSession};
use super::super::session::{csv_tables, lock_ready_session, session_handle};
use super::super::sources::core;
use super::entities::{visit_core_specs, visit_local_specs};
use crate::domain::entity_definitions;
use crate::errors::{AppError, AppResult};
use crate::models::file_content::CsvDocument;
use crate::models::file_value::text_position;
use crate::models::{
    CsvTableKey, EntityCellPosition, EntityKind, EntityRecord, EntityRecordSelection,
    EntityRecordTarget,
};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::ops::Range;

/// Project the requested physical fields, without preparing write targets or loading images.
pub fn query_entity_records(
    session_id: &str,
    selection: &EntityRecordSelection,
) -> AppResult<Vec<EntityRecord>> {
    let handle = session_handle(session_id)?;
    if selection.files.contains_key(&EntityKind::Mission) {
        return Err(AppError::message(
            "entity.unsupported_file",
            "读取战役需要战役目录和 mission_list.csv",
        ));
    }
    let mut session = lock_ready_session(&handle)?;
    if selection.core {
        let root = session
            .manifest
            .starsector_root
            .clone()
            .filter(|_| session.manifest.core_available)
            .ok_or_else(|| AppError::message("entity.core_missing", "请先在设置中选择游戏目录"))?;
        drop(session);
        RecordSource::Core(&root).project(selection)
    } else {
        RecordSource::Local(&mut session).project(selection)
    }
}

pub(super) enum RecordSource<'a> {
    Local(&'a mut ProjectSession),
    Core(&'a str),
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Collection {
    Table(CsvTableKey),
    File(EntityKind),
    Missions,
}

// All fields are borrowed until the visitor selects a projection. This keeps
// read-only searches independent of resource resolution and editor targets.
pub(super) struct PhysicalRecord<'a> {
    pub id: &'a str,
    pub data: &'a Map<String, Value>,
    pub path: &'a str,
    pub row_key: Option<Cow<'a, str>>,
    position: Option<(&'a CsvDocument, usize)>,
}

/// Locates the projected cell's byte span, returning None for an absent row or field.
pub(super) fn cell_span(source: &CsvDocument, index: usize, field: &str) -> Option<Range<usize>> {
    let cells = &source.records.get(index)?.cells;
    // Projection zips the physical cells with the header. The last present duplicate wins.
    source
        .content
        .header
        .iter()
        .zip(cells)
        .rfind(|(name, _)| *name == field)
        .map(|(_, span)| span.clone())
}

fn locate_cell(source: &CsvDocument, index: usize, field: &str) -> Option<EntityCellPosition> {
    let span = cell_span(source, index, field)?;
    let (line, column) = text_position(&source.source[..span.start]);
    Some(EntityCellPosition {
        line,
        column,
        raw: source.source[span].to_string(),
    })
}

impl RecordSource<'_> {
    /// Visits active physical records in source order and propagates source read failures.
    pub(super) fn visit(
        &mut self,
        collection: Collection,
        mut consume: impl FnMut(PhysicalRecord<'_>),
    ) -> AppResult<()> {
        let (key, path, identity, skip) = match collection {
            Collection::File(kind) => {
                let empty = Map::new();
                let file = |id: &str, path: &str, data: &Value| {
                    consume(PhysicalRecord {
                        id,
                        path,
                        data: data.as_object().unwrap_or(&empty),
                        row_key: None,
                        position: None,
                    })
                };
                match self {
                    Self::Local(session) => visit_local_specs(session, kind, file),
                    Self::Core(root) => visit_core_specs(root, kind, file)?,
                }
                return Ok(());
            }
            Collection::Table(table) => {
                if let Self::Local(session) = self
                    && !session.manifest.table_summaries[&table].available
                {
                    return Ok(());
                }
                let spec = model::csv_table_spec(table);
                (
                    table.as_str(),
                    spec.rel_path,
                    spec.entity_id_field,
                    (table == CsvTableKey::Skills).then_some(EntityKind::Skill),
                )
            }
            Collection::Missions => (
                MISSION_LIST_TABLE_KEY,
                MISSION_LIST_REL_PATH,
                "mission",
                Some(EntityKind::Mission),
            ),
        };
        let mut row = |data: &Map<String, Value>,
                       row_key: Cow<'_, str>,
                       position: Option<(&CsvDocument, usize)>| {
            let Some(raw) = data.get(identity).and_then(Value::as_str) else {
                return;
            };
            if !raw.is_empty()
                && skip.is_none_or(|kind| entity_definitions::csv_id_active(kind, raw))
            {
                consume(PhysicalRecord {
                    id: raw,
                    data,
                    path,
                    row_key: Some(row_key),
                    position,
                });
            }
        };
        match self {
            Self::Local(session) => {
                csv_tables::ensure_session_table_rows(session, key)?;
                let table = csv_tables::session_table(session, key)?;
                for item in csv_tables::loaded_csv_rows(table, key)? {
                    if !item.is_comment {
                        let position = table
                            .source
                            .as_deref()
                            .zip(item.source_row)
                            .map(|(source, index)| (&source.document, index));
                        row(&item.data, Cow::Borrowed(&item.row_key), position);
                    }
                }
            }
            Self::Core(root) => {
                if let Some(csv) = core::load_core_csv_table(root, path)? {
                    for (index, item) in csv.rows.iter().enumerate() {
                        if !item.is_comment {
                            row(
                                &item.data,
                                Cow::Owned(format!("{key}:source:{index}")),
                                None,
                            );
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn project(&mut self, selection: &EntityRecordSelection) -> AppResult<Vec<EntityRecord>> {
        let mut entries = Vec::new();
        let tables = selection
            .tables
            .iter()
            .map(|(&key, fields)| (Collection::Table(key), fields));
        let files = selection
            .files
            .iter()
            .map(|(&kind, fields)| (Collection::File(kind), fields));
        for (collection, fields) in tables.chain(files) {
            self.visit(collection, |record| {
                // Desktop lookups historically normalize table IDs. External visitors
                // use the physical ID so that edits can distinguish surrounding spaces.
                let id = if let Collection::Table(_) = collection {
                    let id = record.id.trim();
                    if id.is_empty() {
                        return;
                    }
                    id
                } else {
                    record.id
                };
                if selection.id.as_deref().is_some_and(|target| target != id) {
                    return;
                }
                let (name, target) = match collection {
                    Collection::File(entity_kind) => {
                        let name = match entity_kind {
                            EntityKind::Skin | EntityKind::Ship => "hullName",
                            EntityKind::Faction | EntityKind::Variant => "displayName",
                            _ => "name",
                        };
                        (
                            name,
                            EntityRecordTarget::File {
                                entity_kind,
                                rel_path: record.path.to_owned(),
                            },
                        )
                    }
                    Collection::Table(table) => {
                        let row_key = record.row_key.expect("table row identity").into_owned();
                        let cell = selection.locate.as_ref().and_then(|request| {
                            if request.row_key != row_key || !fields.contains(&request.column) {
                                return None;
                            }
                            let (document, index) = record.position?;
                            locate_cell(document, index, &request.column)
                        });
                        (
                            "name",
                            EntityRecordTarget::Table {
                                table,
                                row_key,
                                cell,
                            },
                        )
                    }
                    Collection::Missions => {
                        unreachable!("the editor projects only registered tables and files")
                    }
                };
                entries.push(EntityRecord {
                    id: id.to_owned(),
                    name: model::string_from_row(record.data, name).unwrap_or_default(),
                    data: fields
                        .iter()
                        .filter_map(|key| record.data.get(key).map(|v| (key.clone(), v.clone())))
                        .collect(),
                    target,
                });
            })?;
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::project::performance::PerformanceTrace;
    use crate::services::project::session::open_project_session_traced;
    use crate::services::project::test_support::project_workspace;
    use crate::services::project_sync::release_project_session;
    use serde_json::{Value, json};
    use std::fs;

    #[test]
    fn cell_locations_use_the_saved_row_and_last_present_column() {
        let work = project_workspace("entity_cell");
        let local = work.join("mods/local");
        fs::create_dir_all(local.join("data/weapons")).unwrap();
        fs::write(
            local.join("mod_info.json"),
            r#"{"id":"local","name":"Local"}"#,
        )
        .unwrap();
        fs::write(
            local.join("data/weapons/weapon_data.csv"),
            "id,OPs,name,OPs\r\n#one,1,Ignore,2\r\ngun,1,\"a\r\n星🚀\",\"1.50\"\r\ngun,12.5\r\n",
        )
        .unwrap();
        let manifest =
            open_project_session_traced(&local, None, &mut PerformanceTrace::new("entity.cell"))
                .unwrap();
        let query = |input: Value| {
            let selection = serde_json::from_value(input).unwrap();
            serde_json::to_value(query_entity_records(&manifest.session_id, &selection).unwrap())
                .unwrap()
        };
        let mut request = json!({"core":false,"id":"gun","tables":{"weapons":["OPs"]},"files":{}});
        let rows = query(request.clone());
        assert_eq!(rows[0]["data"]["OPs"], "1.50");
        assert_eq!(rows[1]["data"]["OPs"], "12.5");
        assert!(rows[0].get("cell").is_none());
        request["locate"] = json!({"rowKey":rows[0]["rowKey"],"column":"OPs"});
        let first = query(request.clone());
        assert_eq!(
            first[0]["cell"],
            json!({"line":4,"column":6,"raw":"\"1.50\""})
        );
        assert!(first[1].get("cell").is_none());
        request["locate"]["rowKey"] = rows[1]["rowKey"].clone();
        assert_eq!(
            query(request.clone())[1]["cell"],
            json!({"line":5,"column":5,"raw":"12.5"})
        );
        request["locate"]["column"] = json!("name");
        assert!(query(request)[1].get("cell").is_none());
        assert_eq!(text_position("before\rsecond\r\nthird\n🚀"), (4, 3));
        release_project_session(&manifest.session_id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn physical_fields_keep_duplicate_rows_and_nested_references_without_arming_targets() {
        let work = project_workspace("entity_records");
        let local = work.join("mods/local");
        let core = work.join("starsector-core");
        for (dir, cost) in [(&local, "1.5"), (&core, "13")] {
            fs::create_dir_all(dir.join("data/weapons")).unwrap();
            fs::create_dir_all(dir.join("data/variants")).unwrap();
            fs::write(dir.join("data/weapons/weapon_data.csv"), format!(
                "id,name,OPs,custom\n#gun,Comment,0,keep\n,Empty,0,keep\ngun,First,{cost},keep\n gun ,Second,2,keep\n   ,Blank,9,keep\n"
            )).unwrap();
            fs::write(
                dir.join("data/weapons/gun.wpn"),
                r#"{id:"gun",projectileSpecId:"shot",turretSprite:"image.png"}"#,
            )
            .unwrap();
            fs::write(
                dir.join("data/variants/sample.variant"),
                r#"{variantId:"sample",hullId:"ship",weaponGroups:[{weapons:{A:"gun",B:"gun"}}]}"#,
            )
            .unwrap();
        }
        let manifest = open_project_session_traced(
            &local,
            Some(&work),
            &mut PerformanceTrace::new("entity.records"),
        )
        .unwrap();
        let mut selection: EntityRecordSelection = serde_json::from_value(json!({
            "core":false,
            "tables":{"weapons":["OPs"],"hullmods":["cost_frigate"]},
            "files":{"variant":["weaponGroups"],"weapon":["projectileSpecId"]}
        }))
        .unwrap();
        for (core, cost) in [(false, "1.5"), (true, "13")] {
            selection.core = core;
            let records = serde_json::to_value(
                query_entity_records(&manifest.session_id, &selection).unwrap(),
            )
            .unwrap();
            let records = records.as_array().unwrap();
            assert_eq!(records.len(), 4);
            assert_eq!(records[0]["data"], json!({"OPs":cost}));
            assert_eq!(records[0]["kind"], "table");
            assert_eq!(records[1]["id"], "gun");
            assert_ne!(records[0]["rowKey"], records[1]["rowKey"]);
            assert_eq!(records[2]["entityKind"], "weapon");
            assert_eq!(records[2]["relPath"], "data/weapons/gun.wpn");
            assert_eq!(records[2]["data"], json!({"projectileSpecId":"shot"}));
            assert_eq!(
                records[3]["data"],
                json!({"weaponGroups":[{"weapons":{"A":"gun","B":"gun"}}]})
            );
            selection.id = Some("gun".into());
            assert_eq!(
                query_entity_records(&manifest.session_id, &selection)
                    .unwrap()
                    .len(),
                3
            );
            selection.id = None;
        }
        let handle = session_handle(&manifest.session_id).unwrap();
        assert!(
            lock_ready_session(&handle)
                .unwrap()
                .loaded_edit_targets
                .is_empty()
        );
        release_project_session(&manifest.session_id).unwrap();
        assert!(query_entity_records(&manifest.session_id, &selection).is_err());
        work.close().unwrap();
    }
}
