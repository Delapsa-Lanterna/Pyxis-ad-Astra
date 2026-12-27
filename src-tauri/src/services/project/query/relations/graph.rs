use super::super::entity_records::Collection;
use super::super::external_records::page::{self, Page, Version};
use super::super::external_records::{self, KINDS};
use super::super::json_layers::JsonLayerBatch;
use super::fields::{self, Selection, Usage};
use super::{Direction, ReferenceIndex, missing, name, source_index};
use crate::domain::schema::field_path;
use crate::domain::{entity_definitions, json_composition};
use crate::errors::{AppError, AppResult};
use crate::models::{CsvTableKey, EntityKind, FileVersion, windows_path_key};
use crate::services::project;
use crate::services::project::model::{ProjectSession, ReferenceSnapshot, SessionCsvTable};
use crate::services::project::session::references::reference_revision;
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core::{self, CatalogGeneration};
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
#[cfg(test)]
use std::path::Path;
use std::sync::{Arc, Weak};
use std::{iter, mem};

struct Record {
    kind: Collection,
    id: String,
    layer: usize,
    source: Value,
    ship_description: bool,
    uses: Vec<Usage>,
}

impl Record {
    fn identity(&self) -> Value {
        json!({"kind":name(self.kind),"id":self.id,"source":self.source})
    }
}

fn pair(kind: Collection) -> Option<Collection> {
    match kind {
        Collection::Table(key) => entity_definitions::associated_spec_definition(key)
            .map(|spec| Collection::File(spec.entity_kind)),
        Collection::File(kind) => entity_definitions::entity_spec_definition(kind)?
            .csv_table
            .map(Collection::Table),
        Collection::Missions => None,
    }
}

// A reference author sees its own data first, then only explicitly published peers.
// Core never acquires dependencies on a Mod that happens to be open in the receiver.
fn lookup_order(session: &ProjectSession) -> AppResult<BTreeMap<usize, Vec<usize>>> {
    let published = project::reference_sources()?;
    let ids = published
        .sources
        .iter()
        .filter_map(|origin| {
            if origin.session_id == session.manifest.session_id {
                Some(0)
            } else {
                session
                    .references
                    .iter()
                    .position(|view| view.identity == *origin)
                    .map(|i| i + 1)
            }
        })
        .collect::<Vec<_>>();
    let mut order = BTreeMap::from([(usize::MAX, vec![usize::MAX])]);
    for index in 0..=session.references.len() {
        let mut layers = vec![index];
        layers.extend(ids.iter().copied().filter(|id| *id != index));
        if session.manifest.core_available {
            layers.push(usize::MAX);
        }
        order.insert(index, layers);
    }
    Ok(order)
}

// Weak identities detect copy-on-write replacements without keeping old contents alive.
pub(super) struct Indexed {
    session: String,
    versions: Weak<BTreeMap<String, FileVersion>>,
    tables: Vec<Weak<SessionCsvTable>>,
    revision: u64,
    references: Vec<Weak<ReferenceSnapshot>>,
    generation: Option<CatalogGeneration>,
    core_paths: BTreeSet<String>,
    graph: Graph,
}

fn generation(session: &ProjectSession) -> AppResult<Option<CatalogGeneration>> {
    session
        .manifest
        .starsector_root
        .as_deref()
        .filter(|_| session.manifest.core_available)
        .map(core::catalog_generation)
        .transpose()
}

impl Indexed {
    fn matches(&self, session: &ProjectSession, core: &Option<CatalogGeneration>) -> bool {
        self.session == session.manifest.session_id
            && self.revision == session.reference_revision
            && self.generation == *core
            && self
                .versions
                .ptr_eq(&Arc::downgrade(&session.source_versions))
            && self.references.len() == session.references.len()
            && self
                .references
                .iter()
                .zip(&session.references)
                .all(|(old, new)| old.ptr_eq(&Arc::downgrade(new)))
            && self.tables.len() == session.csv_tables.len()
            && self
                .tables
                .iter()
                .zip(session.csv_tables.values())
                .all(|(old, new)| old.ptr_eq(&Arc::downgrade(new)))
    }
}

type SharedPath = BTreeMap<usize, (usize, Vec<Usage>)>;

pub(super) struct Graph {
    shared: Vec<SharedPath>,
    rows: Vec<Record>,
    groups: BTreeMap<(usize, Collection), BTreeMap<String, Vec<usize>>>,
    order: BTreeMap<usize, Vec<usize>>,
    selected: Vec<usize>,
    pairs: Vec<usize>,
}

impl ReferenceIndex {
    pub(super) fn read(
        &mut self,
        session_id: &str,
        kind: Collection,
        id: &str,
        source: Option<&str>,
        input: &Value,
        operation: &str,
    ) -> AppResult<(&Graph, Version)> {
        let handle = session_handle(session_id)?;
        let mut session = lock_ready_session(&handle)?;
        let selected = source_index(&session, source)?;
        let current = generation(&session)?;
        if self
            .0
            .as_ref()
            .is_none_or(|index| !index.matches(&session, &current))
        {
            self.0 = None;
            let (graph, core_paths) = Graph::build(&mut session)?;
            // Capture after lazy tables have installed their official row IDs.
            self.0 = Some(Indexed {
                session: session_id.to_owned(),
                versions: Arc::downgrade(&session.source_versions),
                tables: session.csv_tables.values().map(Arc::downgrade).collect(),
                revision: session.reference_revision,
                references: session.references.iter().map(Arc::downgrade).collect(),
                generation: current,
                core_paths,
                graph,
            });
        }
        let index = self.0.as_mut().expect("loaded physical index");
        let graph = &mut index.graph;
        graph.mark_composed_uses(&session)?;
        if reference_revision(Some(session_id))? != session.reference_revision
            || generation(&session)? != index.generation
        {
            return Err(AppError::message(
                "reference.changed",
                "Reference sources changed during lookup",
            ));
        }
        let version = page::version(&session, None, input, operation, index.core_paths.clone())?;
        drop(session);
        graph.selected = if let Some(index) = selected {
            graph.group(index, kind, id).to_vec()
        } else {
            graph.lookup(0, kind, id).to_vec()
        };
        let Some(&first) = graph.selected.first() else {
            return Err(missing(kind, id));
        };
        graph.pairs = graph.paired(first).to_vec();
        Ok((graph, version))
    }
}

impl Graph {
    fn build(session: &mut ProjectSession) -> AppResult<(Self, BTreeSet<String>)> {
        #[cfg(test)]
        work_counts::record("reference-index", Path::new(&session.manifest.mod_root));
        let mut graph = Self {
            shared: Vec::new(),
            rows: Vec::new(),
            groups: BTreeMap::new(),
            order: lookup_order(session)?,
            selected: Vec::new(),
            pairs: Vec::new(),
        };
        let mut core = BTreeSet::new();
        for &(_, category) in KINDS {
            external_records::visit(session, category, "all", None, |origin, row| {
                page::record_core_path(&mut core, origin, &row);
                graph
                    .groups
                    .entry((origin.index, category))
                    .or_default()
                    .entry(row.id.to_owned())
                    .or_default()
                    .push(graph.rows.len());
                graph.rows.push(Record {
                    kind: category,
                    id: row.id.to_owned(),
                    layer: origin.index,
                    source: origin.source(&row),
                    ship_description: row.data.get("type").and_then(Value::as_str) == Some("SHIP"),
                    uses: fields::uses(category, row.id, row.data),
                });
            })?;
        }
        let mut paths = BTreeMap::<_, BTreeMap<usize, usize>>::new();
        for (index, row) in graph.rows.iter().enumerate() {
            if matches!(row.kind, Collection::File(_))
                && row.source["compositionScope"] != "following"
            {
                let path = row.source["path"].as_str().expect("record path");
                paths
                    .entry((row.kind, windows_path_key(path)))
                    .or_default()
                    .insert(row.layer, index);
            }
        }
        for records in paths.into_values().filter(|records| records.len() > 1) {
            graph.shared.push(
                records
                    .into_iter()
                    .map(|(layer, row)| {
                        let physical = mem::take(&mut graph.rows[row].uses);
                        (layer, (row, physical))
                    })
                    .collect(),
            );
        }
        Ok((graph, core))
    }

    // Only paths shared across layers need fresh composition. Restore physical
    // references first, including clear directives filtered from the last result.
    fn mark_composed_uses(&mut self, session: &ProjectSession) -> AppResult<()> {
        let mut batch = None;
        for records in &self.shared {
            for (row, physical) in records.values() {
                self.rows[*row].uses.clone_from(physical);
            }
            if batch.is_none() {
                batch = Some(JsonLayerBatch::new(session)?);
            }
            let first = &self.rows[records.values().next().expect("layers").0];
            let path = first.source["path"].as_str().expect("record path");
            let mut composition = batch.as_mut().expect("initialized batch").read(path)?;
            let local = if records.contains_key(&0) {
                session
                    .documents
                    .get(path)
                    .ok_or_else(|| {
                        AppError::message("reference.changed", "Unavailable local JSON layer")
                    })?
                    .content
                    .to_json()?
            } else {
                composition.replace = false;
                json!({})
            };
            if !local.is_object()
                || composition
                    .layers
                    .iter()
                    .any(|layer| !layer.data.is_object())
            {
                return Err(AppError::message(
                    "json.merge_type",
                    "Expected object sources for this entity",
                ));
            }
            let effective = json_composition::compose_game_json(&composition, &local)?;
            let mut selected = BTreeMap::new();
            for usage in fields::uses(
                first.kind,
                &first.id,
                effective.as_object().expect("composed file"),
            ) {
                let path = field_path(&usage.field).expect("structured reference path");
                if let Some(origin) =
                    json_composition::physical_origin(&composition, &local, &effective, &path)
                {
                    selected.insert(origin, path);
                }
            }
            let owners = composition
                .layers
                .iter()
                .map(|layer| {
                    let Some(identity) = layer.source.reference.as_deref() else {
                        return usize::MAX;
                    };
                    session
                        .references
                        .iter()
                        .position(|source| source.identity == *identity)
                        .expect("registered JSON source")
                        + 1
                })
                .chain(iter::once(0));
            for (index, owner) in owners.enumerate() {
                let Some(&(record, _)) = records.get(&owner) else {
                    continue;
                };
                self.rows[record].uses.retain_mut(|usage| {
                    let path = field_path(&usage.field).expect("structured reference path");
                    if json_composition::is_clear_directive(&composition, &local, index, &path) {
                        return false;
                    }
                    usage.selection = match selected.get(&(index, path)) {
                        Some(active) => Selection::Active(active.clone()),
                        None => Selection::Overridden,
                    };
                    true
                });
            }
        }
        Ok(())
    }

    fn group(&self, layer: usize, kind: Collection, id: &str) -> &[usize] {
        self.groups
            .get(&(layer, kind))
            .and_then(|group| group.get(id))
            .map_or(&[], Vec::as_slice)
    }

    fn lookup(&self, owner: usize, kind: Collection, id: &str) -> &[usize] {
        self.order[&owner]
            .iter()
            .map(|&layer| self.group(layer, kind, id))
            .find(|group| !group.is_empty())
            .unwrap_or(&[])
    }

    fn paired(&self, index: usize) -> &[usize] {
        let current = &self.rows[index];
        pair(current.kind).map_or(&[], |kind| self.lookup(current.layer, kind, &current.id))
    }

    // Registration and file are two physical forms of one game identity. Within
    // the first matching layer a skin takes precedence over a base hull.
    fn resolve(&self, author: &Record, usage: &Usage) -> Vec<usize> {
        for &layer in &self.order[&author.layer] {
            if usage.kind == Collection::Table(CsvTableKey::Ships) {
                let skins = self.group(layer, Collection::File(EntityKind::Skin), &usage.id);
                if !skins.is_empty() {
                    return skins.to_vec();
                }
            }
            let mut matches = self.group(layer, usage.kind, &usage.id).to_vec();
            if usage.kind == Collection::Table(CsvTableKey::Descriptions) {
                matches.retain(|&index| self.rows[index].ship_description);
            }
            if !matches.is_empty() {
                return matches;
            }
            if let Some(kind) = pair(usage.kind) {
                let specs = self.group(layer, kind, &usage.id);
                if !specs.is_empty() {
                    return specs.to_vec();
                }
            }
        }
        Vec::new()
    }

    fn subjects(&self) -> impl Iterator<Item = usize> + '_ {
        self.selected.iter().chain(&self.pairs).copied()
    }

    fn summary(&self) -> Value {
        let identities = |indices: &[usize]| {
            indices
                .iter()
                .map(|&index| self.rows[index].identity())
                .collect::<Vec<_>>()
        };
        json!({"records":identities(&self.selected),"pairs":identities(&self.pairs),
            "coverage":{"saved":true,"physicalFields":true,"java":false,"freeText":false,"missionDescriptors":false}})
    }

    pub(super) fn find(
        &self,
        direction: &Direction,
        limit: usize,
        page: &Page<'_>,
        version: &Version,
    ) -> AppResult<Value> {
        let mut result = self.summary();
        let mut outgoing = Vec::new();
        let mut incoming = Vec::new();
        let mut total = 0;
        let subjects = self.subjects().collect::<BTreeSet<_>>();
        if !matches!(direction, Direction::Incoming) {
            for index in self.subjects() {
                let author = &self.rows[index];
                for usage in &author.uses {
                    let targets = self.resolve(author, usage);
                    if targets.is_empty() {
                        if page.includes(total, limit) {
                            outgoing.push(edge(author, usage, None, 0));
                        }
                        total += 1;
                    } else {
                        for &target in &targets {
                            if page.includes(total, limit) {
                                outgoing.push(edge(
                                    author,
                                    usage,
                                    Some(&self.rows[target]),
                                    targets.len(),
                                ));
                            }
                            total += 1;
                        }
                    }
                }
            }
        }
        if !matches!(direction, Direction::Outgoing) {
            let id = &self.rows[self.selected[0]].id;
            for author in &self.rows {
                for usage in author.uses.iter().filter(|usage| usage.id == *id) {
                    let matches = self.resolve(author, usage);
                    if let Some(&target) = matches.iter().find(|index| subjects.contains(*index)) {
                        if page.includes(total, limit) {
                            incoming.push(edge(
                                author,
                                usage,
                                Some(&self.rows[target]),
                                matches.len(),
                            ));
                        }
                        total += 1;
                    }
                }
            }
        }
        result["outgoing"] = Value::Array(outgoing);
        result["incoming"] = Value::Array(incoming);
        result["total"] = json!(total);
        page.rows(version, total, result, &["outgoing", "incoming"])
    }

    pub(super) fn impact(
        &self,
        depth: usize,
        limit: usize,
        page: &Page<'_>,
        version: &Version,
    ) -> AppResult<Value> {
        let mut reverse = vec![Vec::new(); self.rows.len()];
        for (author, record) in self.rows.iter().enumerate() {
            for (slot, usage) in record.uses.iter().enumerate() {
                for target in self.resolve(record, usage) {
                    reverse[target].push((author, slot));
                }
            }
        }
        // Use breadth-first order: the first visit is the shortest dependency path.
        // A paired registration is part of its spec, not an extra hop.
        let mut seen = self.subjects().collect::<BTreeSet<_>>();
        let mut pending = self
            .subjects()
            .map(|index| (index, 0))
            .collect::<VecDeque<_>>();
        let mut affected = Vec::new();
        let mut total = 0;
        let mut deeper = false;
        while let Some((index, distance)) = pending.pop_front() {
            for &(author, slot) in &reverse[index] {
                if seen.contains(&author) {
                    continue;
                }
                if distance == depth {
                    deeper = true;
                    continue;
                }
                let record = &self.rows[author];
                if page.includes(total, limit) {
                    let usage = &record.uses[slot];
                    affected.push(usage.describe(json!({"record":record.identity(),"field":usage.field,"ordinal":usage.ordinal,
                        "via":self.rows[index].identity(),"depth":distance+1})));
                }
                total += 1;
                for &next in iter::once(&author).chain(self.paired(author)) {
                    if seen.insert(next) {
                        pending.push_back((next, distance + 1));
                    }
                }
            }
        }
        let mut result = self.summary();
        result["affected"] = Value::Array(affected);
        result["total"] = json!(total);
        result["depthLimited"] = json!(deeper);
        result["truncated"] = json!(deeper);
        page.rows(version, total, result, &["affected"])
    }
}

fn edge(author: &Record, usage: &Usage, target: Option<&Record>, duplicates: usize) -> Value {
    let destination = target.map_or_else(
        || json!({"kind":name(usage.kind),"id":usage.id}),
        Record::identity,
    );
    usage.describe(
        json!({"author":author.identity(),"field":usage.field,"ordinal":usage.ordinal,
        "target":destination,"missing":target.is_none(),"duplicates":duplicates}),
    )
}
