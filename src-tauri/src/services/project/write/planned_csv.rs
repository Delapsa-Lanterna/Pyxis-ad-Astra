//! Build CSV edits on a private project snapshot. Publishing belongs to the caller's transaction.
use crate::domain::schema::csv::{self, Column};
use crate::domain::schema::{Numeric, field_literal};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder};
use crate::models::CsvTableKey;
use crate::models::file_content::SaveLayout;
use crate::services::project::model;
use crate::services::project::query::csv_validation::{business_id, records::validate_csv_change};
use crate::services::project::query::external_records::csv_kind;
use crate::services::project::session::{
    csv_tables, csv_writes::CsvTableDraft, lock_ready_session, session_handle,
};
use crate::services::project::versions::version_for_path;
use serde::Deserialize;
use serde_json::{Number, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

#[cfg(test)]
#[path = "planned_csv_tests.rs"]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edit<'a> {
    operation: &'a str,
    kind: &'a str,
    pub id: &'a str,
    field: &'a str,
    expected: Scalar,
    value: Scalar,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Scalar {
    Text(String),
    Number(Number),
    Boolean(bool),
}

impl Scalar {
    // Strings always select exact cell text, even for a previously invalid value.
    fn matches(&self, column: &Column<'_>, text: &str) -> bool {
        match self {
            Self::Text(value) => value == text,
            Self::Number(value) => {
                column.control == "number"
                    && column.check(text).is_ok_and(|parsed| {
                        parsed.is_some_and(|parsed| {
                            Numeric::field(field_literal(text), parsed)
                                .compare(Numeric::json_number(value))
                                .is_eq()
                        })
                    })
            }
            Self::Boolean(value) => {
                column.control == "boolean"
                    && text
                        .trim()
                        .eq_ignore_ascii_case(if *value { "true" } else { "false" })
            }
        }
    }

    pub(super) fn into_text(self, column: &Column<'_>) -> AppResult<String> {
        match self {
            Self::Text(value) => Ok(value),
            Self::Number(value) if column.control == "number" => Ok(value.to_string()),
            Self::Boolean(value) if column.control == "boolean" => Ok(value.to_string()),
            _ => Err(invalid(format!(
                "Value type does not match CSV column {}",
                column.key
            ))),
        }
    }
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("plan.invalid_request", message)
}

fn parse(input: &Value) -> AppResult<(CsvTableKey, Edit<'_>)> {
    if !input.is_object() {
        return Err(invalid("Expected a named CSV field edit"));
    }
    let edit = Edit::deserialize(input).map_err(|error| invalid(error.to_string()))?;
    if edit.operation != "set_field" || edit.id.trim().is_empty() {
        return Err(invalid("Expected set_field with a non-empty record ID"));
    }
    let key =
        csv_kind(edit.kind).ok_or_else(|| invalid(format!("Unknown CSV kind: {}", edit.kind)))?;
    if edit.field == model::csv_table_spec(key).entity_id_field
        || (key == CsvTableKey::Descriptions && edit.field == "type")
    {
        return Err(invalid("A field edit cannot change a record's identity"));
    }
    Ok((key, edit))
}

pub(super) fn apply(
    table: CsvTableKey,
    draft: &mut CsvTableDraft,
    edits: Vec<(usize, Edit<'_>)>,
    review: &mut [Value],
) -> AppResult<()> {
    // Read the original rows once. An ambiguous ID cannot be disambiguated by expected.
    let mut positions = HashMap::new();
    for (index, row) in draft.original_rows.iter().enumerate() {
        if let Some(id) = business_id(table, row.is_comment, &row.data) {
            positions
                .entry(id)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(index));
        }
    }
    for (index, edit) in edits {
        let position = match positions.get(edit.id) {
            Some(Some(index)) => *index,
            Some(None) => {
                return Err(AppError::message(
                    "entity.ambiguous_id",
                    format!("Multiple local records for ID: {}", edit.id),
                ));
            }
            None => {
                return Err(AppError::message(
                    "entity.not_found",
                    format!("Unknown local record ID: {}", edit.id),
                ));
            }
        };
        let column = csv::columns(table)
            .iter()
            .find(|column| {
                column.key == edit.field && draft.header.iter().any(|name| name == edit.field)
            })
            .ok_or_else(|| invalid(format!("Unknown or absent CSV column: {}", edit.field)))?;
        let row = &mut draft.rows[position];
        let before = row
            .data
            .get(edit.field)
            .and_then(Value::as_str)
            .unwrap_or("");
        if !edit.expected.matches(column, before) {
            return Err(AppError::message(
                "plan.expected_mismatch",
                format!(
                    "Unexpected CSV value for {}.{} on {}",
                    edit.kind, edit.field, edit.id
                ),
            ));
        }
        let unchanged = edit.value.matches(column, before);
        let after = edit.value.into_text(column)?;
        if unchanged || before == after {
            return Err(AppError::message(
                "plan.no_change",
                format!("Unchanged CSV field {} on {}", edit.field, edit.id),
            ));
        }
        review[index] = json!({
            "operation":edit.operation,"kind":edit.kind,"id":edit.id,"field":edit.field,
            "before":before,"after":after,"path":draft.path
        });
        row.data_mut()
            .insert(edit.field.into(), Value::String(after));
    }
    Ok(())
}

pub(super) type Edits<'a> = Vec<(usize, Edit<'a>)>;

pub(super) fn grouped<'a>(
    operations: impl Iterator<Item = (usize, &'a Value)>,
) -> AppResult<BTreeMap<CsvTableKey, Edits<'a>>> {
    let mut tables = BTreeMap::<_, Vec<_>>::new();
    let mut seen = HashSet::new();
    for (index, input) in operations {
        let (table, edit) = parse(input)?;
        if !seen.insert((table.as_str(), edit.id, edit.field)) {
            return Err(AppError::message(
                "plan.duplicate_field",
                format!("Repeated CSV field {} on {}", edit.field, edit.id),
            ));
        }
        tables.entry(table).or_default().push((index, edit));
    }
    Ok(tables)
}

/// Stages one document per local CSV and returns field changes in the caller's order.
/// The caller owns the root transaction, final version checks, publication and acceptance.
pub(in crate::services) fn stage(
    session_id: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<Vec<Value>> {
    if operations.is_empty() {
        return Err(invalid("Expected at least one CSV field edit"));
    }
    let tables = grouped(operations.iter().enumerate())?;
    let handle = session_handle(session_id)?;
    let mut snapshot = lock_ready_session(&handle)?.clone();
    if !io::same_physical_path(builder.root(), Path::new(&snapshot.manifest.mod_root)) {
        return Err(AppError::message(
            "session.mod_root_mismatch",
            "CSV plan belongs to a different project",
        ));
    }
    let mut versions = Vec::with_capacity(tables.len());
    for &table in tables.keys() {
        let path = model::csv_table_spec(table).rel_path;
        let version = version_for_path(&snapshot, path);
        if !snapshot.manifest.table_summaries[&table].available || version.fingerprint.is_none() {
            return Err(AppError::message(
                "entity.not_found",
                format!("Missing local CSV: {path}"),
            ));
        }
        if builder.staged_changes().iter().any(|change| {
            [change.before_path.as_str(), change.after_path.as_str()]
                .iter()
                .any(|path| io::same_physical_path(Path::new(path), Path::new(&version.path)))
        }) {
            return Err(invalid(format!("CSV file already staged: {path}")));
        }
        versions.push(version);
    }
    io::verify_versions(&snapshot.manifest.mod_root, &versions)?;
    let mut review = vec![Value::Null; operations.len()];
    let mut output = Vec::with_capacity(tables.len());
    for (table, edits) in tables {
        csv_tables::ensure_registered_table_rows(&mut snapshot, table)?;
        let mut draft = CsvTableDraft::read(&snapshot, table)?;
        apply(table, &mut draft, edits, &mut review)?;
        let rendered = draft.output(SaveLayout::PreserveStructure)?;
        validate_csv_change(
            session_id,
            table,
            &draft.source.document,
            &rendered.document,
        )?;
        output.push((draft.path, rendered.document.source.clone()));
    }
    // Keep the shared builder untouched until every candidate has passed validation.
    for (path, source) in output {
        builder.text_file(path, Some(source.to_string()))?;
    }
    Ok(review)
}
