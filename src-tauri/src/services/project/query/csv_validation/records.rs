//! Schema inspection and validation expose physical records, without preparing editor targets.
use super::context::Request;
use super::entity_key;
use super::table::{Problem, Table};
use crate::domain::{csv_column_order, entity_definitions, json_composition, schema};
use crate::errors::{AppError, AppResult, ErrorLocation, FieldProblem};
use crate::models::file_content::CsvDocument;
use crate::models::file_value::text_position;
use crate::models::{CsvTableKey, EntityKind};
use crate::parsers;
use crate::services::project::definitions::entity_definitions as definitions;
use crate::services::project::model::{self, MISSION_LIST_REL_PATH};
use crate::services::project::query::entity_records::{self, Collection};
use crate::services::project::query::external_records::{self, KINDS, Kind};
use crate::services::project::query::json_layers::JsonLayerBatch;
use crate::services::project::query::{entities, skin_engines};
use crate::services::project::session::{csv_tables, lock_ready_session, session_handle};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Describe {
    kind: Kind,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Validate {
    kind: Option<Kind>,
    ids: Option<Vec<String>>,
}

fn file_schema(kind: EntityKind) -> &'static Value {
    parsers::bundled_schema(schema::entity_schema_id(kind))
}

/// Returns the registered CSV columns or resolved file schema for a single named kind.
/// Unknown names and additional arguments are rejected before looking up assets.
pub(crate) fn describe_schema(input: &Value) -> AppResult<Value> {
    let request: Describe = external_records::decode(input)?;
    let schema = match request.kind.0 {
        Collection::Table(table) => csv_column_order::csv_schema(table),
        Collection::File(kind) => file_schema(kind),
        Collection::Missions => file_schema(EntityKind::Mission),
    };
    Ok(json!({"kind":input["kind"],"schema":schema}))
}

#[derive(Default)]
struct Report<'a> {
    checked: usize,
    wanted: Option<HashSet<&'a str>>,
    issues: Vec<Value>,
}

impl Report<'_> {
    fn record(&mut self, id: &str) {
        self.checked += 1;
        if let Some(wanted) = &mut self.wanted {
            wanted.remove(id);
        }
    }

    fn file(
        &mut self,
        name: &str,
        kind: EntityKind,
        id: &str,
        path: &str,
        data: &Value,
        complete: bool,
    ) -> AppResult<()> {
        self.record(id);
        for mut problem in schema::document_issues(file_schema(kind), data, complete) {
            let file = if kind == EntityKind::Mission && problem.path.starts_with("descriptor.") {
                format!("data/missions/{id}/descriptor.json")
            } else {
                path.to_owned()
            };
            problem.location.get_or_insert_with(Default::default).path = Some(file);
            let mut issue = serde_json::to_value(problem)?;
            issue["kind"] = name.into();
            issue["id"] = id.into();
            self.issues.push(issue);
        }
        Ok(())
    }

    fn finish(self, ids: Option<&[String]>) -> Value {
        let missing = ids
            .into_iter()
            .flatten()
            .filter(|id| {
                self.wanted
                    .as_ref()
                    .is_some_and(|wanted| wanted.contains(id.as_str()))
            })
            .collect::<Vec<_>>();
        let errors = self
            .issues
            .iter()
            .filter(|issue| issue["severity"] == "error")
            .count();
        let mut result = json!({
            "valid":errors == 0 && missing.is_empty(),
            "checkedCount":self.checked,
            "errorCount":errors,
            "warningCount":self.issues.len() - errors,
            "missingIds":missing
        });
        result["issues"] = Value::Array(self.issues);
        result
    }
}

/// Checks local records of one kind or all registered kinds. An ID filter requires a kind.
/// Query failures propagate separately from field diagnostics and missing IDs.
pub(crate) fn validate_records(session_id: &str, input: &Value) -> AppResult<Value> {
    let request: Validate = external_records::decode(input)?;
    if input.get("kind").is_some_and(Value::is_null) || input.get("ids").is_some_and(Value::is_null)
    {
        return Err(external_records::invalid("Expected non-null kind and ids"));
    }
    if let Some(ids) = &request.ids {
        if request.kind.is_none() {
            return Err(external_records::invalid("An ids filter requires kind"));
        }
        external_records::names(ids, "ids")?;
    }
    let ids = request
        .ids
        .as_ref()
        .map(|ids| ids.iter().map(String::as_str).collect::<HashSet<_>>());
    let mut report = Report {
        wanted: ids.clone(),
        ..Default::default()
    };
    let selected = || {
        KINDS
            .iter()
            .copied()
            .filter(|(_, collection)| request.kind.is_none_or(|kind| kind.0 == *collection))
    };
    let handle = session_handle(session_id)?;
    // Borrow immutable table storage only after loading the entire selection. Context
    // queries acquire their own ready-session guards, so none may run under this lock.
    let snapshot = {
        let mut session = lock_ready_session(&handle)?;
        for (_, collection) in selected() {
            if let Collection::Table(table) = collection
                && session.manifest.table_summaries[&table].available
            {
                csv_tables::ensure_registered_table_rows(&mut session, table)?;
            }
        }
        session.clone()
    };
    let mut tables = Vec::new();
    let mut layers = None;
    for (name, collection) in selected() {
        match collection {
            Collection::Table(key) if snapshot.manifest.table_summaries[&key].available => {
                let table = csv_tables::registered_session_table(&snapshot, key)?;
                tables.push((name, Table::saved(key, table)?));
            }
            Collection::Table(_) => {}
            Collection::File(kind) => {
                if layers.is_none() {
                    layers = Some(JsonLayerBatch::new(&snapshot)?);
                }
                let layers = layers.as_mut().expect("initialized file layers");
                let id_field = entity_definitions::entity_spec_definition(kind)
                    .expect("registered file kind")
                    .id_field;
                let mut outcome = Ok(());
                entities::visit_local_specs(&snapshot, kind, |id, path, data| {
                    if outcome.is_err() || ids.as_ref().is_some_and(|ids| !ids.contains(id)) {
                        return;
                    }
                    outcome = layers.read(path).and_then(|composition| {
                        let effective = json_composition::compose_game_json(&composition, data)?;
                        let complete = data[id_field].as_str().is_some_and(|id| !id.is_empty());
                        report.file(name, kind, id, path, &effective, complete)?;
                        if kind == EntityKind::Skin
                            && let Err(error) = skin_engines::validate(&snapshot, &effective)
                        {
                            for problem in error.at_path(path).field_problems() {
                                let mut issue = serde_json::to_value(problem)?;
                                issue["kind"] = name.into();
                                issue["id"] = id.into();
                                report.issues.push(issue);
                            }
                        }
                        Ok(())
                    });
                });
                outcome?;
            }
            Collection::Missions if snapshot.manifest.entity_summaries.missions > 0 => {
                let definition = definitions::entity_definition(EntityKind::Mission)?;
                // Mission details capture descriptor versions. Keep them on a private snapshot.
                let mut local = snapshot.clone();
                (definition.prepare)(&mut local)?;
                for entry in (definition.list)(&mut local)? {
                    if ids
                        .as_ref()
                        .is_some_and(|ids| !ids.contains(entry.id.as_str()))
                    {
                        continue;
                    }
                    let data = (definition.detail)(&mut local, &entry.id)?
                        .expect("registered mission in the same snapshot");
                    report.file(
                        name,
                        EntityKind::Mission,
                        &entry.id,
                        MISSION_LIST_REL_PATH,
                        &data,
                        true,
                    )?;
                }
            }
            Collection::Missions => {}
        }
    }
    if !tables.is_empty() {
        let mut dependencies = Request::default();
        for (_, table) in &tables {
            dependencies.include(table, ids.as_ref());
        }
        let context = dependencies.read(session_id)?;
        for (name, table) in &tables {
            for row in table.selected(ids.as_ref()) {
                report.record(row.id());
            }
            let problems = table.problems(&context, ids.as_ref());
            for issue in locate(table, problems) {
                let mut value = serde_json::to_value(issue.problem)?;
                value["kind"] = Value::from(*name);
                value["column"] = Value::from(issue.field);
                value["raw"] = json!(issue.raw);
                if let Some(index) = issue.index {
                    let row = &table.rows[index];
                    value["row"] = (index + 1).into();
                    value["id"] = row.id().into();
                    value["value"] = row.text(issue.field).into();
                }
                report.issues.push(value);
            }
        }
    }
    let active = session_handle(session_id)?;
    let current = lock_ready_session(&active)?;
    if current.reference_revision != snapshot.reference_revision
        || snapshot
            .source_versions
            .iter()
            .any(|(path, version)| current.source_versions.get(path) != Some(version))
    {
        return Err(AppError::message(
            "reference.changed",
            "校验期间项目内容或引用来源已变化，请刷新来源",
        ));
    }
    drop(current);
    Ok(report.finish(request.ids.as_deref()))
}

struct Located<'a> {
    problem: FieldProblem,
    index: Option<usize>,
    field: &'static str,
    raw: Option<&'a str>,
}

fn cell(table: &Table<'_>, issue: &Problem) -> Option<Range<usize>> {
    let index = table.rows[issue.index?].source?;
    entity_records::cell_span(table.document?, index, issue.field)
}

fn locate<'a>(table: &Table<'a>, issues: Vec<Problem>) -> Vec<Located<'a>> {
    let path = model::csv_table_spec(table.key).rel_path;
    let mut positions = BTreeMap::new();
    let spans = issues
        .iter()
        .map(|issue| {
            let span = cell(table, issue);
            let offset = span.as_ref().map(|span| span.start).or_else(|| {
                let document = table.document?;
                match issue.index {
                    Some(index) => {
                        Some(document.records.get(table.rows[index].source?)?.span.start)
                    }
                    None => Some(document.header.start),
                }
            });
            if let Some(offset) = offset {
                positions.insert(offset, (1, 1));
            }
            (span, offset)
        })
        .collect::<Vec<_>>();
    // Scan each text segment once even if many cells fail out of physical order.
    if let Some(document) = table.document {
        let (mut start, mut line, mut column) = (0, 1, 1);
        for (&offset, position) in &mut positions {
            let (lines, last) = text_position(&document.source[start..offset]);
            column = if lines == 1 { column + last - 1 } else { last };
            line += lines - 1;
            *position = (line, column);
            start = offset;
        }
    }
    issues
        .into_iter()
        .zip(spans)
        .map(|(issue, (span, offset))| {
            let key = issue.index.and_then(|index| table.rows[index].key);
            let position = offset.map(|offset| positions[&offset]);
            let raw = span.map(|span| &table.document.expect("source cell layout").source[span]);
            let location = ErrorLocation {
                path: Some(path.to_owned()),
                field: Some(issue.field.into()),
                row_key: key.map(Into::into),
                line: position.map(|p| p.0),
                column: position.map(|p| p.1),
            };
            let problem = FieldProblem {
                severity: issue.severity.into(),
                code: issue.code,
                message: issue.message,
                path: key.map_or_else(
                    || issue.field.to_owned(),
                    |key| format!("{key}/{}", issue.field),
                ),
                location: Some(Box::new(location)),
            };
            Located {
                problem,
                index: issue.index,
                field: issue.field,
                raw,
            }
        })
        .collect()
}

#[derive(Hash, PartialEq, Eq)]
struct ErrorIdentity<'a> {
    id: Option<&'a str>,
    description: Option<&'a str>,
    occurrence: usize,
    code: &'a str,
    field: &'static str,
    value: Option<&'a str>,
    related_id: Option<&'a str>,
}

fn identity<'a>(table: &'a Table<'_>, problem: &'a Problem) -> ErrorIdentity<'a> {
    let row = problem.index.map(|index| &table.rows[index]);
    ErrorIdentity {
        id: row.map(|row| row.id()),
        description: row
            .filter(|_| table.key == CsvTableKey::Descriptions)
            .map(|row| row.text("type")),
        occurrence: row.map_or(0, |row| row.occurrence),
        code: &problem.code,
        field: problem.field,
        value: row.map(|row| row.text(problem.field)),
        related_id: problem.related_id.as_deref(),
    }
}

/// Checks actual output against its original table using a single authorized source query.
/// Unchanged invalid cells may survive unrelated edits. Changed invalid text, new errors,
/// and larger duplicate groups fail with candidate file locations before any write.
pub(crate) fn validate_csv_change(
    session_id: &str,
    table: CsvTableKey,
    before: &CsvDocument,
    after: &CsvDocument,
) -> AppResult<()> {
    validate_csv_with_specs(session_id, table, before, after, &BTreeMap::new(), None)
}

/// Compare both versions against a common snapshot, then project the proposed files and registration IDs.
pub(in crate::services::project) fn validate_csv_with_specs(
    session_id: &str,
    table: CsvTableKey,
    before: &CsvDocument,
    after: &CsvDocument,
    specs: &BTreeMap<(EntityKind, String), Option<Value>>,
    options: Option<(&str, Vec<String>)>,
) -> AppResult<()> {
    let previous = Table::staged(table, before);
    let candidate = Table::staged(table, after);
    let mut dependencies = Request::default();
    dependencies.include(&previous, None);
    dependencies.include(&candidate, None);
    for ((kind, _), spec) in specs {
        if let Some(spec) = spec {
            dependencies.include_spec(*kind, spec);
        }
    }
    let mut context = dependencies.read(session_id)?;
    let baseline = previous.problems(&context, None);
    let known = baseline
        .iter()
        .filter(|issue| issue.severity == "error")
        .map(|issue| (identity(&previous, issue), issue.count))
        .collect::<HashMap<_, _>>();
    if let Some((source, values)) = options {
        context.sources.insert(source.into(), values);
    }
    for ((kind, id), spec) in specs {
        let key = entity_key(*kind, id);
        if let Some(spec) = spec {
            context.entities.insert(key, spec.clone());
        } else {
            context.entities.remove(&key);
        }
    }
    let errors = candidate
        .problems(&context, None)
        .into_iter()
        .filter(|issue| {
            issue.severity == "error"
                && known
                    .get(&identity(&candidate, issue))
                    .is_none_or(|count| issue.count > *count)
        })
        .collect::<Vec<_>>();
    if errors.is_empty() {
        return Ok(());
    }
    Err(AppError::Validation {
        code: "csv.validation_failed",
        issues: locate(&candidate, errors)
            .into_iter()
            .map(|issue| issue.problem)
            .collect(),
    })
}
