use super::super::super::model::{ProjectSession, SessionCsvRow};
use super::super::super::session::csv_writes::CsvTableDraft;
use crate::domain::csv_column_order;
use crate::errors::{AppError, AppResult};
use crate::models::{CsvTableKey, EntityKind};
use crate::services::project::model;
use crate::services::project::sources::core;
use serde_json::{Map, Value};
use std::path::Path;

#[derive(Clone)]
pub(in crate::services::project) struct DescriptionRename {
    pub previous_id: String,
    pub next_id: String,
    pub description_type: &'static str,
}

pub(in crate::services::project) fn description_rename(
    kind: EntityKind,
    previous: &str,
    next: &str,
    source: &Value,
) -> Option<DescriptionRename> {
    let typ = match kind {
        EntityKind::Ship if source.get("descriptionId").is_none() => "SHIP",
        EntityKind::Weapon => "WEAPON",
        _ => return None,
    };
    (previous != next).then(|| DescriptionRename {
        previous_id: previous.into(),
        next_id: next.into(),
        description_type: typ,
    })
}

pub(in crate::services::project) fn rename_description_row(
    session: &ProjectSession,
    table: &mut CsvTableDraft,
    previous: &str,
    next: &str,
    typ: &str,
) -> AppResult<bool> {
    let CsvTableDraft {
        header,
        rows,
        next_row_seq: sequence,
        ..
    } = table;
    let matches = |data: &Map<String, Value>, is_comment: bool, id: &str| {
        !is_comment
            && data.get("id").and_then(Value::as_str) == Some(id)
            && data.get("type").and_then(Value::as_str) == Some(typ)
    };
    let mut originals = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| matches(&row.data, row.is_comment, previous));
    let source = originals.next().map(|(index, _)| index);
    if let Some((_, row)) = originals.next() {
        return Err(AppError::message(
            "entity.ambiguous_id",
            format!("描述身份不唯一: {previous} / {typ}"),
        )
        .at_field("id")
        .at_row(&row.row_key)
        .at_path(
            Path::new(&session.manifest.mod_root)
                .join(model::csv_table_spec(CsvTableKey::Descriptions).rel_path),
        ));
    }
    let core = if source.is_none() {
        session
            .manifest
            .starsector_root
            .as_ref()
            .map(|root| {
                core::load_core_csv_table(
                    root,
                    model::csv_table_spec(CsvTableKey::Descriptions).rel_path,
                )
            })
            .transpose()?
            .flatten()
    } else {
        None
    };
    let inherited = core.as_ref().and_then(|table| {
        table
            .rows
            .iter()
            .find(|row| matches(&row.data, row.is_comment, previous))
    });
    if source.is_none() && inherited.is_none() {
        return Ok(false);
    }
    let core_collision = session
        .manifest
        .starsector_root
        .as_ref()
        .map(|root| {
            core::load_core_csv_table(
                root,
                model::csv_table_spec(CsvTableKey::Descriptions).rel_path,
            )
        })
        .transpose()?
        .flatten()
        .is_some_and(|table| {
            table
                .rows
                .iter()
                .any(|row| matches(&row.data, row.is_comment, next))
        });
    if rows
        .iter()
        .any(|row| matches(&row.data, row.is_comment, next))
        || core_collision
    {
        let error = AppError::message(
            if typ == "SHIP" {
                "ship.description_target_exists"
            } else {
                "weapon.description_target_exists"
            },
            format!("描述 ID 已存在: {next} / {typ}"),
        )
        .at_field("id")
        .at_path(
            Path::new(&session.manifest.mod_root).join(&session.csv_tables["descriptions"].path),
        );
        return Err(match source {
            Some(index) => error.at_row(&rows[index].row_key),
            None => error,
        });
    }
    if let Some(index) = source {
        rows[index]
            .data_mut()
            .insert("id".into(), Value::String(next.into()));
    } else {
        let mut data = inherited
            .expect("inherited description exists")
            .data
            .clone();
        data.insert("id".into(), Value::String(next.into()));
        let added = data
            .keys()
            .filter(|key| !header.contains(key))
            .cloned()
            .collect::<Vec<_>>();
        csv_column_order::add_ordered_csv_columns(
            header,
            &added,
            &csv_column_order::standard_csv_columns(CsvTableKey::Descriptions),
        );
        rows.push(SessionCsvRow {
            source_row: None,
            row_key: format!("descriptions:row:{sequence}"),
            data: data.into(),
            is_comment: false,
        });
        *sequence += 1;
    }
    Ok(true)
}

pub(in crate::services::project) struct DescriptionEdits {
    pub table: CsvTableDraft,
    pub moved: Vec<DescriptionRename>,
}

pub(in crate::services::project) fn prepare_description_renames(
    session: &ProjectSession,
    renames: &[DescriptionRename],
) -> AppResult<Option<DescriptionEdits>> {
    if renames.is_empty() {
        return Ok(None);
    }
    let mut table = CsvTableDraft::read(session, CsvTableKey::Descriptions)?;
    let mut moved = Vec::new();
    for rename in renames {
        if rename_description_row(
            session,
            &mut table,
            &rename.previous_id,
            &rename.next_id,
            rename.description_type,
        )? {
            moved.push(rename.clone());
        }
    }
    if moved.is_empty() {
        return Ok(None);
    }
    Ok(Some(DescriptionEdits { table, moved }))
}
