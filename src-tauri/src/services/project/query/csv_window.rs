use super::super::model::SessionCsvRow;
use super::super::resources::table_references::{csv_icon_resource_ref, csv_row_resource_ref};
use super::super::session::csv_tables::{
    ensure_registered_table_rows, loaded_registered_csv_rows, registered_session_table,
};
use super::super::session::{lock_ready_session, session_handle};
use crate::errors::{AppError, AppResult};
#[cfg(test)]
use crate::io::csv_files;
use crate::io::{FsRootBoundary, read_versioned_csv};
use crate::models::file_content::RecordKind;
use crate::models::{
    CsvRowPreview, CsvRowRecord, CsvSearchField, CsvTableIndex, CsvTableKey, CsvTableRowsRead,
    EntityFileLocation, ResourceRef, ResourceSource,
};
use crate::services::project::session::csv_tables;
use crate::services::project::sources::core;
use crate::services::project::{model, versions};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

pub fn query_csv_source_index(
    session_id: &str,
    table: CsvTableKey,
    columns: &[String],
    source: &EntityFileLocation,
) -> AppResult<CsvTableIndex> {
    let handle = session_handle(session_id)?;
    let session = lock_ready_session(&handle)?;
    let root = match source.source {
        ResourceSource::Mod => session.manifest.mod_root.clone(),
        ResourceSource::Core => {
            core::core_dir(session.manifest.starsector_root.as_deref().ok_or_else(|| {
                AppError::message("csv.source_missing", "请先在设置中选择 Starsector 安装目录")
            })?)?
            .to_string_lossy()
            .into_owned()
        }
        ResourceSource::Reference => session
            .references
            .iter()
            .find(|view| source.reference.as_deref() == Some(&view.identity))
            .map(|view| view.identity.mod_root.clone())
            .ok_or_else(|| {
                AppError::message("csv.source_changed", "引用的 Mod 已变化，请重新加载表格")
            })?,
    };
    let boundary = FsRootBoundary::new(Path::new(&root), "CSV validation source")?;
    let path = boundary.resolve_relative(model::csv_table_spec(table).rel_path, "CSV source")?;
    let (version, csv) = read_versioned_csv(&path)?;
    let content = &csv.document.content;
    let fields = content
        .header
        .iter()
        .enumerate()
        .filter(|(_, key)| columns.contains(key))
        .collect::<Vec<_>>();
    let rows = content
        .records
        .iter()
        .enumerate()
        .map(|(index, row)| CsvRowRecord {
            row_key: format!("{}:source:{index}", table.as_str()),
            is_comment: row.kind == RecordKind::Comment,
            data: fields
                .iter()
                .filter_map(|&(i, key)| {
                    row.cells
                        .get(i)
                        .map(|cell| (key.clone(), Value::String(cell.clone())))
                })
                .collect(),
        })
        .collect::<Vec<_>>();
    Ok(CsvTableIndex {
        table,
        header: content.header.clone(),
        total_rows: rows.len(),
        row_keys: rows.iter().map(|row| row.row_key.clone()).collect(),
        validation_rows: rows,
        rows: Vec::new(),
        base_versions: vec![version],
    })
}

pub fn query_csv_table_index(
    session_id: &str,
    table: CsvTableKey,
    initial_count: usize,
    search: Option<String>,
    search_field: CsvSearchField,
    validation_columns: &[String],
) -> AppResult<CsvTableIndex> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    ensure_registered_table_rows(&mut session, table)?;
    let table_data = registered_session_table(&session, table)?;
    let rows_ref = loaded_registered_csv_rows(&session, table)?;
    let search = search.unwrap_or_default().trim().to_lowercase();
    let mut rows = Vec::with_capacity(initial_count.min(rows_ref.len()));
    let mut row_keys = Vec::with_capacity(rows_ref.len());
    if search.is_empty() {
        row_keys.extend(rows_ref.iter().map(|row| row.row_key.clone()));
        rows.extend(rows_ref.iter().take(initial_count).map(|row| CsvRowRecord {
            row_key: row.row_key.clone(),
            data: row.data.as_ref().clone(),
            is_comment: row.is_comment,
        }));
    } else {
        for row in rows_ref
            .iter()
            .filter(|row| csv_row_matches(row, &search, search_field, table))
        {
            row_keys.push(row.row_key.clone());
            if rows.len() < initial_count {
                rows.push(CsvRowRecord {
                    row_key: row.row_key.clone(),
                    data: row.data.as_ref().clone(),
                    is_comment: row.is_comment,
                });
            }
        }
    }
    let base_versions = vec![versions::version_for_path(&session, &table_data.path)];
    #[cfg(test)]
    csv_files::record_csv_row_copies(rows.len());
    Ok(CsvTableIndex {
        validation_rows: if validation_columns.is_empty() {
            Vec::new()
        } else {
            rows_ref
                .iter()
                .map(|row| CsvRowRecord {
                    row_key: row.row_key.clone(),
                    is_comment: row.is_comment,
                    data: validation_columns
                        .iter()
                        .filter_map(|key| {
                            row.data.get(key).map(|value| (key.clone(), value.clone()))
                        })
                        .collect(),
                })
                .collect()
        },
        base_versions,
        table,
        header: table_data.header.clone(),
        total_rows: rows_ref.len(),
        row_keys,
        rows,
    })
}

pub fn query_csv_table_rows(
    session_id: &str,
    table: CsvTableKey,
    row_keys: Vec<String>,
) -> AppResult<CsvTableRowsRead> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    ensure_registered_table_rows(&mut session, table)?;
    let state = csv_tables::session_table_mut(&mut session, table.as_str())?;
    let rows = state.rows.as_ref().expect("CSV rows have been loaded");
    let positions = state.row_index.get_or_insert_with(|| {
        rows.iter()
            .enumerate()
            .map(|(index, row)| (row.row_key.clone(), index))
            .collect()
    });
    let rows = row_keys
        .into_iter()
        .map(|row_key| {
            let index = *positions.get(&row_key).ok_or_else(|| {
                AppError::message(
                    "table.row_key_unknown",
                    format!("CSV row key does not exist: {row_key}"),
                )
            })?;
            let row = &rows[index];
            Ok(CsvRowRecord {
                row_key,
                data: row.data.as_ref().clone(),
                is_comment: row.is_comment,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    let base_versions = vec![versions::version_for_path(
        &session,
        &registered_session_table(&session, table)?.path,
    )];
    #[cfg(test)]
    csv_files::record_csv_row_copies(rows.len());
    Ok(CsvTableRowsRead {
        base_versions,
        table,
        rows,
    })
}

#[cfg(test)]
pub fn query_csv_table_window(
    session_id: &str,
    table: CsvTableKey,
    start: usize,
    count: usize,
    search: Option<String>,
    search_field: CsvSearchField,
) -> AppResult<CsvTableIndex> {
    let mut index =
        query_csv_table_index(session_id, table, start + count, search, search_field, &[])?;
    index.rows = index.rows.into_iter().skip(start).collect();
    Ok(index)
}

pub fn query_csv_row_preview(
    session_id: &str,
    table: CsvTableKey,
    row_key: &str,
) -> AppResult<CsvRowPreview> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    ensure_registered_table_rows(&mut session, table)?;
    let row = loaded_registered_csv_rows(&session, table)?
        .iter()
        .find(|row| row.row_key == row_key);
    Ok(CsvRowPreview {
        resource_ref: row
            .filter(|row| !row.is_comment)
            .and_then(|row| csv_row_resource_ref(&session, table, &row.data)),
    })
}

pub fn query_csv_row_resources(
    session_id: &str,
    table: CsvTableKey,
    row_keys: Vec<String>,
    drafts: Vec<CsvRowRecord>,
) -> AppResult<BTreeMap<String, Option<ResourceRef>>> {
    let mut rows = drafts
        .into_iter()
        .map(|row| (row.row_key.clone(), row))
        .collect::<BTreeMap<_, _>>();
    let missing = row_keys
        .iter()
        .filter(|key| !rows.contains_key(*key))
        .cloned()
        .collect();
    rows.extend(
        query_csv_table_rows(session_id, table, missing)?
            .rows
            .into_iter()
            .map(|row| (row.row_key.clone(), row)),
    );
    Ok(row_keys
        .into_iter()
        .map(|row_key| {
            let row = rows
                .get(&row_key)
                .expect("Requested CSV rows have been read or supplied as drafts");
            (
                row_key,
                (!row.is_comment)
                    .then(|| csv_icon_resource_ref(ResourceSource::Mod, table, &row.data))
                    .flatten(),
            )
        })
        .collect())
}

fn csv_row_matches(
    row: &SessionCsvRow,
    search: &str,
    field: CsvSearchField,
    table: CsvTableKey,
) -> bool {
    if search.is_empty() {
        return true;
    }
    let id_field = model::csv_table_spec(table).entity_id_field;
    let matches = |key: &str| {
        row.data
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| value.to_lowercase().contains(search))
    };
    match field {
        CsvSearchField::IdName => matches(id_field) || matches("name"),
        CsvSearchField::Id => matches(id_field),
        CsvSearchField::Name => matches("name"),
        CsvSearchField::Tags => matches("tags"),
    }
}

#[cfg(test)]
mod tests {
    use crate::services::project::sources;
    use crate::services::project_sync::release_project_session;

    use super::*;
    #[cfg(test)]
    use crate::models::{CsvSave, CsvTableRowsPayload, ResourceOwnerKind, SaveAction};
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::services::project::{PerformanceTrace, open_project_session_traced};
    #[cfg(test)]
    use crate::services::project_save;
    #[cfg(test)]
    use crate::{commands, io};
    use serde_json::json;
    #[cfg(test)]
    use std::fs;

    #[test]
    fn source_index_reads_the_authorized_core_table_with_matching_versions() {
        let work = project_workspace("csv_source_index");
        let root = work.join("mods/sample");
        let core = work.join("starsector-core");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(core.join("data/weapons")).unwrap();
        let path = core.join("data/weapons/weapon_data.csv");
        fs::write(&path, "id,name,OPs,custom\none,One,1.5,retained\n").unwrap();
        let manifest = open_project_session_traced(
            &root,
            Some(&work),
            &mut PerformanceTrace::new("csv.source"),
        )
        .unwrap();
        let source = EntityFileLocation {
            source: ResourceSource::Core,
            reference: None,
            root: "ignored-root".into(),
            path: "ignored-path".into(),
            rel_path: "ignored.csv".into(),
        };
        let index = query_csv_source_index(
            &manifest.session_id,
            CsvTableKey::Weapons,
            &["id".into(), "OPs".into()],
            &source,
        )
        .unwrap();
        assert_eq!(index.validation_rows.len(), 1);
        assert_eq!(index.validation_rows[0].data["OPs"], "1.5");
        assert!(!index.validation_rows[0].data.contains_key("custom"));
        assert_eq!(index.base_versions, [io::file_version(&path).unwrap()]);
        fs::write(
            &path,
            "id,OPs,OPs,other\nfirst,12\nsecond,1,2,extra\nthird\n#comment,9,8\n\n",
        )
        .unwrap();
        let selected = query_csv_source_index(
            &manifest.session_id,
            CsvTableKey::Weapons,
            &["OPs".into(), "id".into()],
            &source,
        )
        .unwrap();
        assert_eq!(selected.validation_rows[0].data["OPs"], "12");
        assert_eq!(selected.validation_rows[1].data["OPs"], "2");
        assert!(!selected.validation_rows[2].data.contains_key("OPs"));
        let current = sources::project_csv(&io::read_csv_data(&path).unwrap(), &path);
        assert_eq!(selected.header, current.header);
        assert_eq!(selected.validation_rows.len(), current.rows.len());
        for (index, (row, mut expected)) in selected
            .validation_rows
            .iter()
            .zip(current.rows)
            .enumerate()
        {
            expected.data.retain(|key, _| key == "id" || key == "OPs");
            assert_eq!(row.data, expected.data);
            assert_eq!(row.is_comment, expected.is_comment);
            assert_eq!(row.row_key, format!("weapons:source:{index}"));
        }
        assert_ne!(selected.base_versions, index.base_versions);
        assert_eq!(selected.base_versions, [io::file_version(&path).unwrap()]);
        release_project_session(&manifest.session_id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn index_and_keyed_batches_preserve_identity_and_refresh_the_lookup_after_a_write() {
        let root = project_workspace("csv_keyed_batches");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hulls/ship_data.csv"),
            "id,name\na,Alpha\n#comment,Comment\n,,\nb,Beta\n",
        )
        .unwrap();
        io::write_utf8_no_bom(&root.join("data/hulls/a.ship"), r#"{"hullId":"a"}"#).unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let index = query_csv_table_index(
            &manifest.session_id,
            CsvTableKey::Ships,
            1,
            None,
            CsvSearchField::IdName,
            &["id".to_string()],
        )
        .unwrap();
        assert_eq!(index.validation_rows.len(), 4);
        assert_eq!(index.validation_rows[3].data["id"], "b");
        assert_eq!(index.validation_rows[3].data.len(), 1);
        assert!(index.validation_rows[1].is_comment);
        assert_eq!(index.base_versions.len(), 1);
        assert_eq!(
            index.base_versions[0].path,
            root.join("data/hulls/ship_data.csv")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert_eq!(index.rows.len(), 1);
        assert_eq!(index.row_keys.len(), 4);
        let search = query_csv_table_index(
            &manifest.session_id,
            CsvTableKey::Ships,
            0,
            Some("beta".to_owned()),
            CsvSearchField::Name,
            &[],
        )
        .unwrap();
        assert_eq!(search.row_keys, [index.row_keys[3].clone()]);
        assert_eq!(search.base_versions, index.base_versions);
        assert!(search.validation_rows.is_empty());
        assert!(search.rows.is_empty());
        let requested = vec![
            index.row_keys[3].clone(),
            index.row_keys[1].clone(),
            index.row_keys[2].clone(),
        ];
        let batch =
            query_csv_table_rows(&manifest.session_id, CsvTableKey::Ships, requested.clone())
                .unwrap();
        assert_eq!(
            batch
                .rows
                .iter()
                .map(|row| row.row_key.clone())
                .collect::<Vec<_>>(),
            requested
        );
        assert_eq!(batch.rows[0].data["id"], "b");
        assert!(batch.rows[1].is_comment);
        assert_eq!(batch.rows[2].data["id"], "");
        let saved = project_save::execute_save_action(SaveAction::SaveCsvPatch(CsvSave {
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
            table: CsvTableKey::Ships,
            base_versions: index.base_versions.clone(),
            patches: vec![],
            associated_specs: vec![],
            json_write: Default::default(),
            row_order: Some(index.row_keys.iter().rev().cloned().collect()),
        }))
        .unwrap();
        assert_eq!(saved.changes.len(), 1);
        let batch =
            query_csv_table_rows(&manifest.session_id, CsvTableKey::Ships, requested).unwrap();
        assert_eq!(batch.rows[0].data["id"], "b");
        assert!(batch.rows[1].is_comment);
        let requested_rows = commands::query_csv_table_rows(CsvTableRowsPayload {
            session_id: manifest.session_id.clone(),
            table: CsvTableKey::Ships,
            row_keys: vec![index.row_keys[0].clone(); 161],
        })
        .unwrap();
        assert_eq!(requested_rows.rows.len(), 161);
        assert!(
            requested_rows
                .rows
                .iter()
                .all(|row| row.row_key == index.row_keys[0])
        );
        assert!(
            query_csv_table_rows(
                &manifest.session_id,
                CsvTableKey::Ships,
                vec!["unknown".into()]
            )
            .is_err()
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn search_fields_only_match_their_business_columns() {
        let row = SessionCsvRow {source_row: None,
            row_key: "row".to_string(),
            is_comment: false,
            data: json!({"id":"Alpha","name":"银河舰船","tags":"demo_bp,RARE","description":"only-description"})
                .as_object().unwrap().clone().into(),
        };
        for (field, search, expected) in [
            (CsvSearchField::IdName, "alpha", true),
            (CsvSearchField::IdName, "银河", true),
            (CsvSearchField::IdName, "demo", false),
            (CsvSearchField::Id, "alpha", true),
            (CsvSearchField::Id, "银河", false),
            (CsvSearchField::Name, "银河", true),
            (CsvSearchField::Name, "alpha", false),
            (CsvSearchField::Tags, "bp", true),
            (CsvSearchField::Tags, "rare", true),
            (CsvSearchField::Tags, "alpha", false),
            (CsvSearchField::IdName, "only-description", false),
        ] {
            assert_eq!(
                csv_row_matches(&row, search, field, CsvTableKey::Ships),
                expected
            );
        }
        for field in [
            CsvSearchField::IdName,
            CsvSearchField::Id,
            CsvSearchField::Name,
            CsvSearchField::Tags,
        ] {
            assert!(csv_row_matches(&row, "", field, CsvTableKey::Ships));
        }
    }

    #[test]
    fn sim_opponent_preview_resolves_its_variant_hull_sprite() {
        let root = project_workspace("sim_opponent_preview");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(root.join("data/variants")).unwrap();
        fs::create_dir_all(root.join("data/campaign")).unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hulls/ship_data.csv"),
            "id,name\nship_a,Ship A\n",
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hulls/ship_a.ship"),
            r#"{"hullId":"ship_a","spriteName":"graphics/ships/ship_a.png"}"#,
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/variants/variant_a.variant"),
            r#"{"variantId":"variant_a","hullId":"ship_a"}"#,
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/campaign/sim_opponents.csv"),
            "variant id\nvariant_a\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let index = query_csv_table_index(
            &manifest.session_id,
            CsvTableKey::SimOpponents,
            1,
            None,
            CsvSearchField::Id,
            &[],
        )
        .unwrap();
        let preview = query_csv_row_preview(
            &manifest.session_id,
            CsvTableKey::SimOpponents,
            &index.row_keys[0],
        )
        .unwrap();

        let resource = preview.resource_ref.expect("sim opponent preview");
        assert_eq!(resource.rel_path, "graphics/ships/ship_a.png");
        assert_eq!(resource.owner_kind, ResourceOwnerKind::Ship);
        assert_eq!(resource.owner_id, "ship_a");
        assert_eq!(resource.key, "thumbnail");
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn row_image_batches_preserve_requested_identity_and_skip_comment_images() {
        let root = project_workspace("csv_row_image_batch");
        fs::create_dir_all(root.join("data/hullmods")).unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hullmods/hull_mods.csv"),
            "name,id,sprite\n# heading,,\nSample,first,graphics/hullmods/first.png\nSample,second,graphics/hullmods/second.png\n",
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let index = query_csv_table_index(
            &manifest.session_id,
            CsvTableKey::Hullmods,
            10,
            None,
            CsvSearchField::Id,
            &[],
        )
        .unwrap();
        let resources = query_csv_row_resources(
            &manifest.session_id,
            CsvTableKey::Hullmods,
            vec![
                index.row_keys[2].clone(),
                index.row_keys[0].clone(),
                index.row_keys[1].clone(),
            ],
            Vec::new(),
        )
        .unwrap();

        assert_eq!(
            resources[&index.row_keys[2]].as_ref().unwrap().rel_path,
            "graphics/hullmods/second.png"
        );
        assert!(resources[&index.row_keys[0]].is_none());
        assert_eq!(
            resources[&index.row_keys[1]].as_ref().unwrap().rel_path,
            "graphics/hullmods/first.png"
        );
        let mut draft = index.rows[1].clone();
        draft.row_key = "hullmods:new:0".into();
        draft
            .data
            .insert("sprite".into(), json!("graphics/hullmods/draft.png"));
        let resources = query_csv_row_resources(
            &manifest.session_id,
            CsvTableKey::Hullmods,
            vec![draft.row_key.clone()],
            vec![draft],
        )
        .unwrap();
        assert_eq!(
            resources["hullmods:new:0"].as_ref().unwrap().rel_path,
            "graphics/hullmods/draft.png"
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn search_uses_registered_ids_and_preserves_comment_rows() {
        let row = SessionCsvRow {
            source_row: None,
            row_key: "row".to_string(),
            is_comment: true,
            data: json!({"variant id":"#demo","id":"wrong-field"})
                .as_object()
                .unwrap()
                .clone()
                .into(),
        };
        for field in [CsvSearchField::IdName, CsvSearchField::Id] {
            assert!(csv_row_matches(
                &row,
                "demo",
                field,
                CsvTableKey::SimOpponents
            ));
            assert!(!csv_row_matches(
                &row,
                "wrong-field",
                field,
                CsvTableKey::SimOpponents
            ));
        }
        assert!(!csv_row_matches(
            &row,
            "demo",
            CsvSearchField::Name,
            CsvTableKey::SimOpponents
        ));
        assert!(!csv_row_matches(
            &row,
            "demo",
            CsvSearchField::Tags,
            CsvTableKey::SimOpponents
        ));
    }

    #[test]
    fn window_search_normalizes_text_and_returns_exact_counts() {
        let root = project_workspace("csv_search_fields");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        io::write_utf8_no_bom(&root.join("data/hulls/ship_data.csv"),
            "id,name,tags,description\r\nAlpha,银河,demo_bp,description\r\nBeta,Alpha,rare,description\r\n#Alpha,注释,disabled,description\r\n").unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        for (field, search, count) in [
            (CsvSearchField::IdName, "  ALPHA  ", 3),
            (CsvSearchField::Id, "alpha", 2),
            (CsvSearchField::Name, "alpha", 1),
            (CsvSearchField::Name, "银河", 1),
            (CsvSearchField::Tags, "BP", 1),
            (CsvSearchField::IdName, "description", 0),
            (CsvSearchField::Tags, "  ", 3),
        ] {
            let window = query_csv_table_window(
                &manifest.session_id,
                CsvTableKey::Ships,
                0,
                80,
                Some(search.to_string()),
                field,
            )
            .unwrap();
            assert_eq!(window.total_rows, 3);
            assert_eq!(window.row_keys.len(), count);
            assert_eq!(window.rows.len(), count);
        }
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
