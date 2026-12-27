use super::super::entity_records::Collection;
use super::super::external_records::{self, KINDS};
use super::fields::{self, Usage};
use super::{Direction, missing, name, source_index};
use crate::domain::entity_definitions;
use crate::errors::{AppError, AppResult};
use crate::models::{CsvTableKey, EntityKind};
use crate::services::project;
use crate::services::project::model::ProjectSession;
use crate::services::project::session::references::reference_revision;
use crate::services::project::session::{lock_ready_session, session_handle};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::iter;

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

pub(super) struct Graph {
    rows: Vec<Record>,
    groups: BTreeMap<(usize, Collection), BTreeMap<String, Vec<usize>>>,
    order: BTreeMap<usize, Vec<usize>>,
    selected: Vec<usize>,
    pairs: Vec<usize>,
}

impl Graph {
    pub(super) fn read(
        session_id: &str,
        kind: Collection,
        id: &str,
        source: Option<&str>,
    ) -> AppResult<Self> {
        let handle = session_handle(session_id)?;
        let mut session = lock_ready_session(&handle)?;
        let selected = source_index(&session, source)?;
        let mut graph = Self {
            rows: Vec::new(),
            groups: BTreeMap::new(),
            order: lookup_order(&session)?,
            selected: Vec::new(),
            pairs: Vec::new(),
        };
        for &(_, category) in KINDS {
            external_records::visit(&mut session, category, "all", None, |origin, row| {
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
                    uses: fields::uses(category, &row),
                });
            })?;
        }
        if reference_revision(Some(session_id))? != session.reference_revision {
            return Err(AppError::message(
                "reference.changed",
                "Reference sources changed during lookup",
            ));
        }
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
        Ok(graph)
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

    pub(super) fn find(&self, direction: &Direction, limit: usize) -> Value {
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
                        if total < limit {
                            outgoing.push(edge(author, usage, None, 0));
                        }
                        total += 1;
                    } else {
                        for &target in &targets {
                            if total < limit {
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
                        if total < limit {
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
        result["truncated"] = json!(total > limit);
        result
    }

    pub(super) fn impact(&self, depth: usize, limit: usize) -> Value {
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
                if total < limit {
                    let usage = &record.uses[slot];
                    affected.push(json!({"record":record.identity(),"field":usage.field,"ordinal":usage.ordinal,
                        "via":self.rows[index].identity(),"depth":distance+1}));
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
        result["truncated"] = json!(total > limit || deeper);
        result
    }
}

fn edge(author: &Record, usage: &Usage, target: Option<&Record>, duplicates: usize) -> Value {
    let destination = target.map_or_else(
        || json!({"kind":name(usage.kind),"id":usage.id}),
        Record::identity,
    );
    json!({"author":author.identity(),"field":usage.field,"ordinal":usage.ordinal,
        "target":destination,"missing":target.is_none(),"duplicates":duplicates})
}
