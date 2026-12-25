use super::super::model::{self, CsvTableSpec, ProjectSession};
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

/// Project the requested physical fields, without preparing write targets or loading images.
pub fn query_entity_records(
    session_id: &str,
    selection: &EntityRecordSelection,
) -> AppResult<Vec<EntityRecord>> {
    let handle = session_handle(session_id)?;
    if selection.files.contains_key(&EntityKind::Mission) {
        return Err(AppError::message(
            "entity.unsupported_file",
            "战役由目录和清单共同定义",
        ));
    }
    let mut session = lock_ready_session(&handle)?;
    let mut records = Records {
        selection,
        entries: Vec::new(),
    };
    if selection.core {
        let root = session
            .manifest
            .starsector_root
            .clone()
            .filter(|_| session.manifest.core_available)
            .ok_or_else(|| AppError::message("entity.core_missing", "原版来源未设置"))?;
        drop(session);
        records.core(&root)?;
    } else {
        records.local(&mut session)?;
    }
    Ok(records.entries)
}

struct Records<'a> {
    selection: &'a EntityRecordSelection,
    entries: Vec<EntityRecord>,
}

fn locate_cell(source: &CsvDocument, index: usize, field: &str) -> Option<EntityCellPosition> {
    let cells = &source.records.get(index)?.cells;
    // Projection zips the physical cells with the header. The last present duplicate wins.
    let (_, span) = source
        .content
        .header
        .iter()
        .zip(cells)
        .rfind(|(name, _)| *name == field)?;
    let (line, column) = text_position(&source.source[..span.start]);
    Some(EntityCellPosition {
        line,
        column,
        raw: source.source[span.clone()].to_string(),
    })
}

impl Records<'_> {
    fn local(&mut self, session: &mut ProjectSession) -> AppResult<()> {
        for (&table, fields) in &self.selection.tables {
            if !session.manifest.table_summaries[&table].available {
                continue;
            }
            csv_tables::ensure_registered_table_rows(session, table)?;
            let spec = model::csv_table_spec(table);
            let source = csv_tables::registered_session_table(session, table)?
                .source
                .as_deref();
            for row in csv_tables::loaded_registered_csv_rows(session, table)? {
                if !row.is_comment {
                    self.row(
                        spec,
                        fields,
                        &row.data,
                        || row.row_key.clone(),
                        source
                            .zip(row.source_row)
                            .map(|(file, index)| (&file.document, index)),
                    );
                }
            }
        }
        for (&kind, fields) in &self.selection.files {
            visit_local_specs(session, kind, |id, path, data| {
                self.file(kind, fields, id, path, data)
            });
        }
        Ok(())
    }

    fn core(&mut self, root: &str) -> AppResult<()> {
        for (&table, fields) in &self.selection.tables {
            let spec = model::csv_table_spec(table);
            if let Some(csv) = core::load_core_csv_table(root, spec.rel_path)? {
                for (index, row) in csv.rows.iter().enumerate() {
                    if !row.is_comment {
                        self.row(
                            spec,
                            fields,
                            &row.data,
                            || format!("{}:source:{index}", table.as_str()),
                            None,
                        );
                    }
                }
            }
        }
        for (&kind, fields) in &self.selection.files {
            visit_core_specs(root, kind, |id, path, data| {
                self.file(kind, fields, id, path, data)
            })?;
        }
        Ok(())
    }

    fn file(
        &mut self,
        kind: EntityKind,
        fields: &[String],
        id: &str,
        rel_path: &str,
        data: &Value,
    ) {
        if self
            .selection
            .id
            .as_deref()
            .is_some_and(|target| target != id)
        {
            return;
        }
        let name = match kind {
            EntityKind::Skin | EntityKind::Ship => "hullName",
            EntityKind::Faction | EntityKind::Variant => "displayName",
            _ => "name",
        };
        self.entries.push(EntityRecord {
            id: id.to_owned(),
            name: model::string_field(data, name).unwrap_or_default(),
            data: fields
                .iter()
                .filter_map(|key| data.get(key).map(|v| (key.clone(), v.clone())))
                .collect(),
            target: EntityRecordTarget::File {
                entity_kind: kind,
                rel_path: rel_path.to_owned(),
            },
        });
    }

    fn row(
        &mut self,
        spec: &CsvTableSpec,
        fields: &[String],
        data: &Map<String, Value>,
        row_key: impl FnOnce() -> String,
        source: Option<(&CsvDocument, usize)>,
    ) {
        let Some(raw) = data.get(spec.entity_id_field).and_then(Value::as_str) else {
            return;
        };
        let id = raw.trim();
        if id.is_empty()
            || self
                .selection
                .id
                .as_deref()
                .is_some_and(|target| target != id)
            || (spec.key == CsvTableKey::Skills
                && !entity_definitions::csv_id_active(EntityKind::Skill, raw))
        {
            return;
        }
        let row_key = row_key();
        let cell = self.selection.locate.as_ref().and_then(|request| {
            if request.row_key != row_key || !fields.contains(&request.column) {
                return None;
            }
            let (document, index) = source?;
            locate_cell(document, index, &request.column)
        });
        self.entries.push(EntityRecord {
            id: id.to_owned(),
            name: model::string_from_row(data, "name").unwrap_or_default(),
            data: fields
                .iter()
                .filter_map(|key| data.get(key).map(|v| (key.clone(), v.clone())))
                .collect(),
            target: EntityRecordTarget::Table {
                table: spec.key,
                row_key,
                cell,
            },
        });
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
                "id,name,OPs,custom\n#gun,Comment,0,keep\n,Empty,0,keep\ngun,First,{cost},keep\ngun,Second,2,keep\n"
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
