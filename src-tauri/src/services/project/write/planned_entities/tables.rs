use super::{Action, Batch, Operation, associations, files, invalid};
use crate::domain::{entity_definitions, json_composition, schema::csv};
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::{
    AssociatedSpecMode, CsvRowPatch, CsvRowPatchAction, CsvTableKey, EntityEditTarget,
    EntityLinkedRecord, JsonWriteOptions, file_content_id,
};
use crate::services::project::model::{self, SessionCsvRow};
use crate::services::project::query::{csv_validation::business_id, entities, external_records};
use crate::services::project::session::{csv_tables, csv_writes::CsvTableDraft};
use crate::services::project::sources::core;
use crate::services::project::versions::version_for_path;
use crate::services::project::write::{
    csv_patch,
    planned_csv::{self, Edits, Scalar},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

fn row_patch(
    table: CsvTableKey,
    op: &Operation<'_>,
    original: Option<&SessionCsvRow>,
    header: &[String],
) -> AppResult<CsvRowPatch> {
    let field = model::csv_table_spec(table).entity_id_field;
    let mut row = Map::new();
    if let Some(fields) = op.fields {
        if fields.get(field).is_some_and(|value| value != op.id) {
            return Err(invalid(format!("Conflicting CSV identity in {field}")));
        }
        for (key, value) in fields {
            let text =
                if let Some(column) = csv::columns(table).iter().find(|column| column.key == key) {
                    Scalar::deserialize(value)
                        .map_err(|error| invalid(error.to_string()))?
                        .into_text(column)?
                } else if header.contains(key) {
                    value
                        .as_str()
                        .ok_or_else(|| invalid("Expected a string for a custom column"))?
                        .to_owned()
                } else {
                    return Err(invalid(format!("Unknown CSV column: {key}")));
                };
            row.insert(key.clone(), Value::String(text));
        }
    }
    if op.action != Action::Delete {
        row.insert(field.into(), json!(op.next));
        if business_id(table, false, &row) != Some(op.next) {
            return Err(invalid("Inactive CSV identity"));
        }
    }
    Ok(CsvRowPatch {
        columns: row.keys().cloned().collect(),
        comment_changed: false,
        insert_at: None,
        row_key: original.map_or_else(
            || format!("{}:new:{}", table.as_str(), op.index),
            |row| row.row_key.clone(),
        ),
        action: if op.action == Action::Delete {
            CsvRowPatchAction::Delete
        } else {
            CsvRowPatchAction::Upsert
        },
        row,
        is_comment: false,
    })
}

impl Batch {
    fn external_ids(&self, table: CsvTableKey) -> AppResult<BTreeSet<String>> {
        let mut ids = BTreeSet::new();
        for view in &self.session.references {
            ids.extend(view.table(table)?.iter().filter_map(|row| {
                business_id(table, row.is_comment, &row.data).map(str::to_owned)
            }));
        }
        if let Some(game) = &self.session.manifest.starsector_root
            && let Some(csv) =
                core::load_core_csv_table(game, model::csv_table_spec(table).rel_path)?
        {
            ids.extend(csv.rows.iter().filter_map(|row| {
                business_id(table, row.is_comment, &row.data).map(str::to_owned)
            }));
        }
        Ok(ids)
    }

    pub(super) fn proposed_options(
        &self,
        consumer: CsvTableKey,
    ) -> AppResult<Option<(&'static str, Vec<String>)>> {
        let (source, table) = match consumer {
            CsvTableKey::Ships => ("csv:shipSystems.id", CsvTableKey::ShipSystems),
            CsvTableKey::SimOpponents => ("csv:wings.id", CsvTableKey::Wings),
            _ => return Ok(None),
        };
        let pending = self.tables.iter().find(|(key, _)| *key == table);
        let associated = entity_definitions::associated_spec_definition(table)
            .map(|definition| definition.entity_kind);
        if pending.is_none() && !self.specs.keys().any(|(kind, _)| Some(*kind) == associated) {
            return Ok(None);
        }

        let mut ids = self.external_ids(table)?;
        if let Some((_, proposed)) = pending {
            ids.extend(proposed.rows.iter().filter_map(|row| {
                business_id(table, row.is_comment, &row.data).map(str::to_owned)
            }));
        } else {
            let original = csv_tables::read_retained_csv(
                &self.session,
                model::csv_table_spec(table).rel_path,
            )?;
            ids.extend(original.rows.iter().filter_map(|row| {
                business_id(table, row.is_comment, &row.data).map(str::to_owned)
            }));
        }
        // A registered system still needs a physical spec in the final source set.
        if let Some(kind) = associated {
            let available = entities::entity_spec_paths(&self.session, kind)?;
            ids.retain(|id| match self.specs.get(&(kind, id.clone())) {
                Some(candidate) => candidate.is_some(),
                None => available.contains_key(id),
            });
        }
        Ok(Some((source, ids.into_iter().collect())))
    }

    pub(super) fn check_linked_rows(
        &mut self,
        target: &EntityEditTarget,
        op: &Operation<'_>,
        review: &mut Value,
    ) -> AppResult<()> {
        let next = op.next;
        let Some(EntityLinkedRecord::Csv { table, .. }) = &target.linked_record else {
            return Ok(());
        };
        if target.id == next {
            return Ok(());
        }
        let state = csv_tables::registered_session_table(&self.session, *table)?;
        let ids = csv_tables::loaded_csv_rows(state, table.as_str())?
            .iter()
            .filter_map(|row| business_id(*table, row.is_comment, &row.data));
        if ids.filter(|id| *id == target.id || *id == next).count() != 1 {
            return Err(invalid("Ambiguous or occupied linked registration"));
        }
        if self.external_ids(*table)?.contains(next) {
            op.overwrite(review, &state.path)?;
            let kind = external_records::record_kinds()
                .find(|kind| external_records::csv_kind(kind) == Some(*table))
                .expect("linked table");
            op.review_sources(&mut self.session, review, kind, None)?;
        }
        Ok(())
    }

    pub(super) fn stage_table(
        &mut self,
        table: CsvTableKey,
        ops: &[Operation<'_>],
        fields: Edits<'_>,
    ) -> AppResult<()> {
        let path = model::csv_table_spec(table).rel_path;
        let version = version_for_path(&self.session, path);
        io::verify_versions(&self.session.manifest.mod_root, &[version])?;
        csv_tables::ensure_registered_table_rows(&mut self.session, table)?;
        let mut draft = CsvTableDraft::read(&self.session, table)?;
        if !fields.is_empty() {
            let removed = ops
                .iter()
                .filter(|op| op.action == Action::Delete)
                .map(|op| op.id)
                .collect::<BTreeSet<_>>();
            if fields.iter().any(|(_, edit)| removed.contains(edit.id)) {
                return Err(invalid("A removed row cannot also have field edits"));
            }
            planned_csv::apply(table, &mut draft, fields, &mut self.review)?;
        }
        let mut rows = BTreeMap::<_, Option<&SessionCsvRow>>::new();
        for row in &draft.rows {
            if let Some(id) = business_id(table, row.is_comment, &row.data) {
                rows.entry(id)
                    .and_modify(|value| *value = None)
                    .or_insert(Some(row));
            }
        }
        let inherited = if ops.iter().any(|op| op.action != Action::Delete) {
            self.external_ids(table)?
        } else {
            BTreeSet::new()
        };
        let mut patches = Vec::new();
        let mut associations = Vec::new();
        for op in ops {
            let mut review = op.review(path, path);
            let original = if op.action == Action::Create {
                None
            } else {
                let row = rows.get(op.id).ok_or_else(|| {
                    AppError::message(
                        "entity.not_found",
                        format!("Missing local record: {}", op.id),
                    )
                })?;
                Some(row.ok_or_else(|| {
                    AppError::message(
                        "entity.ambiguous_id",
                        format!("Multiple local records for {}", op.id),
                    )
                })?)
            };
            if op.action != Action::Delete {
                if rows.contains_key(op.next) {
                    return Err(invalid(format!("CSV identity already exists: {}", op.next)));
                }
                if inherited.contains(op.next) {
                    op.overwrite(&mut review, path)?;
                    op.review_sources(&mut self.session, &mut review, op.kind, None)?;
                }
            }
            let patch = row_patch(table, op, original, &draft.header)?;
            if op.associated.is_some() {
                let data = original.map_or(&patch.row, |row| row.data.as_ref());
                associations.push((op, associations::change(table, op, data)?));
            }
            patches.push(patch);
            self.review[op.index] = review;
        }
        let specs = self.prepare_associations(table, associations)?;
        let start = self.builder.staged_changes().len();
        let staged = csv_patch::stage_csv_patch(
            &mut self.session,
            &mut self.builder,
            draft,
            patches,
            &specs,
            &JsonWriteOptions {
                preserve_structure: true,
                ..Default::default()
            },
            None,
        )?;
        let paths = self.affected_paths(start)?;
        for op in ops {
            let review = &mut self.review[op.index];
            let moved = staged.moved_descriptions.iter().find(|change| {
                op.associated.is_some() && change.previous_id == op.id && change.next_id == op.next
            });
            if let Some(rename) = moved {
                op.review_description(&mut self.session, review, rename)?;
            }
            let files = paths
                .iter()
                .filter(|file| {
                    file.as_str() == path
                        || op.associated.is_some()
                            && (review["associatedPath"] == file.as_str()
                                || review["associatedOriginal"] == file.as_str()
                                || moved.is_some()
                                    && file.as_str()
                                        == model::csv_table_spec(CsvTableKey::Descriptions)
                                            .rel_path)
                })
                .collect::<Vec<_>>();
            review["affectedPaths"] = json!(files);
        }
        if let Some(output) = staged.description {
            self.queue_table(output)?;
        }
        self.queue_table(staged.prepared)?;
        for ((identity, document), spec) in
            staged.identities.iter().zip(staged.documents).zip(specs)
        {
            let Some(document) = document else {
                continue;
            };
            let target = &identity.after;
            let relative = &target.write.rel_path;
            let composition = self.targets.composition(&self.session, relative)?;
            let local = document.current.content.to_json()?;
            let resolution = spec.resolution.as_ref().expect("associated document");
            let value = if resolution.mode == AssociatedSpecMode::Read {
                let value = json_composition::compose_game_json(&composition, &local)?;
                let field = entity_definitions::entity_spec_definition(target.kind)
                    .expect("file kind")
                    .id_field;
                if file_content_id(value[field].as_str(), Path::new(relative)) != target.id {
                    return Err(invalid(
                        "The effective identity of the associated file is hidden by another source",
                    ));
                }
                value
            } else {
                let previous;
                let prior = if let Some(source) = document.previous.as_deref() {
                    let location = &resolution
                        .original
                        .as_ref()
                        .expect("rename origin")
                        .location;
                    previous = self
                        .targets
                        .composition(&self.session, &location.rel_path)?;
                    Some((source, &previous))
                } else {
                    None
                };
                files::checked_spec(target.kind, &target.id, &composition, &local, prior)
                    .map_err(|e| e.at_path(&target.write.path))?
            };
            self.specs
                .insert((target.kind, target.id.clone()), Some(value));
        }
        self.identities.extend(staged.identities);
        Ok(())
    }
}
