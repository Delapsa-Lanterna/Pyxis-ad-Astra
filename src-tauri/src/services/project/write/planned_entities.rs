//! Structural operations preview the same file changes used by the desktop editors.
use super::{
    planned_csv,
    planned_json::{self, targets::Targets},
};
use crate::domain::{entity_definitions, json_composition};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary};
use crate::models::{CsvTableKey, EntityIdentityChange, EntityKind};
use crate::services::project::model::ProjectSession;
use crate::services::project::query::{
    csv_validation::records, entities, external_records, skin_engines,
};
use crate::services::project::session::{
    csv_tables, csv_writes::PreparedCsvTable, lock_ready_session, session_handle,
};
use operation::{Action, Operation};
use serde_json::{Value, json};
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::iter;
use std::path::Path;

mod associations;
mod files;
mod indexed;
mod operation;
mod tables;
#[cfg(test)]
#[path = "planned_entities_tests.rs"]
mod tests;

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("plan.invalid_request", message)
}

struct Batch {
    session: ProjectSession,
    root: FsRootBoundary,
    builder: FileChangeSetBuilder,
    targets: Targets,
    available: BTreeMap<EntityKind, BTreeMap<String, String>>,
    restorable: BTreeMap<EntityKind, BTreeMap<String, String>>,
    review: Vec<Value>,
    identities: Vec<EntityIdentityChange>,
    tables: Vec<(CsvTableKey, PreparedCsvTable)>,
    specs: BTreeMap<(EntityKind, String), Option<Value>>,
}

impl Batch {
    fn available_path(&mut self, kind: EntityKind, id: &str) -> AppResult<Option<String>> {
        if let Entry::Vacant(entry) = self.available.entry(kind) {
            entry.insert(entities::inherited_spec_paths(&self.session, kind)?);
        }
        Ok(self.available[&kind].get(id).cloned())
    }

    fn remove_spec(&mut self, kind: EntityKind, id: &str, review: &mut Value) -> AppResult<()> {
        // Ownership conflicts include every enabled Mod. A fallback must actually
        // provide this document at the current project's position in the load order.
        if let Entry::Vacant(entry) = self.restorable.entry(kind) {
            entry.insert(entities::inherited_composable_paths(&self.session, kind)?);
        }
        let fallback = if let Some(relative) = self.restorable[&kind].get(id) {
            let mut composition = self.targets.composition(&self.session, relative)?;
            composition.replace = false;
            review["restoresSource"] = json!(relative);
            Some(json_composition::compose_game_json(
                &composition,
                &json!({}),
            )?)
        } else {
            None
        };
        self.specs.insert((kind, id.into()), fallback);
        Ok(())
    }

    fn affected_paths(&self, start: usize) -> AppResult<BTreeSet<String>> {
        let mut paths = BTreeSet::new();
        for change in &self.builder.staged_changes()[start..] {
            for path in [&change.before_path, &change.after_path] {
                let relative = Path::new(path)
                    .strip_prefix(self.builder.root())
                    .map_err(|_| invalid("Unexpected path outside the planned project"))?;
                paths.insert(io::forward_slash_path(relative));
            }
        }
        if paths.is_empty() {
            return Err(AppError::message("plan.no_change", "No physical changes"));
        }
        Ok(paths)
    }

    fn queue_table(&mut self, output: PreparedCsvTable) -> AppResult<()> {
        let table =
            CsvTableKey::from_key(&output.key).ok_or_else(|| invalid("Unknown prepared table"))?;
        self.tables.push((table, output));
        Ok(())
    }

    fn validate(&mut self, session_id: &str) -> AppResult<()> {
        skin_engines::validate_candidates(&self.session, &self.specs)?;
        let mut affected = BTreeSet::new();
        // Changes to a spec can introduce errors in an otherwise untouched table.
        // Follow the same registration and reference edges as the saved validation context.
        for (kind, _) in self.specs.keys() {
            let consumers: &[CsvTableKey] = match kind {
                EntityKind::Projectile => &[CsvTableKey::Weapons],
                EntityKind::Weapon => &[CsvTableKey::Weapons, CsvTableKey::Descriptions],
                EntityKind::Ship | EntityKind::Skin => &[
                    CsvTableKey::Ships,
                    CsvTableKey::Wings,
                    CsvTableKey::Descriptions,
                ],
                EntityKind::Variant => &[
                    CsvTableKey::Ships,
                    CsvTableKey::Wings,
                    CsvTableKey::SimOpponents,
                ],
                EntityKind::System => &[
                    CsvTableKey::ShipSystems,
                    CsvTableKey::Ships,
                    CsvTableKey::Descriptions,
                ],
                EntityKind::Skill => &[CsvTableKey::Skills],
                EntityKind::Faction => &[CsvTableKey::Descriptions],
                EntityKind::Mission => &[],
            };
            affected.extend(consumers.iter().copied());
        }
        for (key, _) in &self.tables {
            match key {
                CsvTableKey::ShipSystems => {
                    affected.insert(CsvTableKey::Ships);
                }
                CsvTableKey::Wings => {
                    affected.insert(CsvTableKey::SimOpponents);
                }
                _ => {}
            }
        }
        for (key, after) in &self.tables {
            affected.remove(key);
            let current = csv_tables::registered_session_table(&self.session, *key)?;
            let before = match &current.source {
                Some(source) => source.clone(),
                None => csv_tables::empty_csv_source(&current.header)?,
            };
            records::validate_csv_with_specs(
                session_id,
                *key,
                &before.document,
                &after.source.document,
                &self.specs,
                self.proposed_options(*key)?,
            )?;
        }
        for key in affected {
            if !self.session.manifest.table_summaries[&key].available {
                continue;
            }
            csv_tables::ensure_registered_table_rows(&mut self.session, key)?;
            let table = csv_tables::registered_session_table(&self.session, key)?;
            if let Some(source) = &table.source {
                records::validate_csv_with_specs(
                    session_id,
                    key,
                    &source.document,
                    &source.document,
                    &self.specs,
                    self.proposed_options(key)?,
                )?;
            }
        }
        Ok(())
    }
}

pub(in crate::services) fn stage(
    session_id: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<(Vec<Value>, Vec<EntityIdentityChange>)> {
    if operations.is_empty() {
        return Err(invalid("Expected at least one entity operation"));
    }
    let handle = session_handle(session_id)?;
    let session = lock_ready_session(&handle)?.clone();
    if !io::same_physical_path(builder.root(), Path::new(&session.manifest.mod_root)) {
        return Err(invalid("The plan root must match the project session"));
    }
    io::verify_versions(&session.manifest.mod_root, &session.manifest.base_versions)?;
    let mut batch = Batch {
        session,
        root: FsRootBoundary::new(builder.root(), "Entity plan")?,
        builder: FileChangeSetBuilder::new(builder.root())?,
        targets: Targets::default(),
        available: BTreeMap::new(),
        restorable: BTreeMap::new(),
        review: vec![Value::Null; operations.len()],
        identities: Vec::new(),
        tables: Vec::new(),
        specs: BTreeMap::new(),
    };
    let (fields, documents): (Vec<_>, Vec<_>) = operations
        .iter()
        .enumerate()
        .filter(|(_, input)| input["operation"] == "set_field")
        .partition(|(_, input)| {
            input["kind"]
                .as_str()
                .and_then(external_records::csv_kind)
                .is_some()
        });
    let mut fields = planned_csv::grouped(fields.into_iter())?;
    let mut groups = BTreeMap::<CsvTableKey, Vec<Operation<'_>>>::new();
    for &key in fields.keys() {
        groups.entry(key).or_default();
    }
    let mut claimed = BTreeSet::new();
    let mut claimed_files = BTreeSet::new();
    for (index, input) in operations.iter().enumerate() {
        if input["operation"] == "set_field" {
            continue;
        }
        let op = Operation::parse(index, input)?;
        for id in iter::once(op.id).chain((op.action == Action::Rename).then_some(op.next)) {
            if !claimed.insert((op.kind, id)) {
                return Err(invalid(format!(
                    "Conflicting operations on {} {id}",
                    op.kind
                )));
            }
            let file = op.file.or_else(|| {
                op.associated?;
                entity_definitions::associated_spec_definition(op.table?)
                    .map(|definition| definition.entity_kind)
            });
            if let Some(kind) = file
                && !claimed_files.insert((kind, id))
            {
                return Err(invalid(format!("Conflicting file operations for {id}")));
            }
        }
        if let Some(table) = op.table {
            groups.entry(table).or_default().push(op);
        } else {
            let start = batch.builder.staged_changes().len();
            let mut review = batch.stage_file(&op)?;
            review["affectedPaths"] = json!(batch.affected_paths(start)?);
            batch.review[index] = review;
        }
    }
    for (table, ops) in groups {
        batch.stage_table(table, &ops, fields.remove(&table).unwrap_or_default())?;
    }
    // A document edit also supersedes a same-plan association that just reads that file.
    if !documents.is_empty() {
        planned_json::stage_documents(
            &mut batch.session,
            &mut batch.targets,
            documents.into_iter(),
            &mut batch.builder,
            &mut batch.review,
            &mut batch.specs,
        )?;
    }
    batch.validate(session_id)?;
    builder.append_staged(batch.builder)?;
    Ok((batch.review, batch.identities))
}
