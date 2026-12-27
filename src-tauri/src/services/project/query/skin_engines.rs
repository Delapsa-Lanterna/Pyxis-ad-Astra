//! Validate engine indices in physical skin order against the final effective hull graph.
use super::entities::EffectiveSpecs;
use crate::errors::{AppError, AppResult};
use crate::models::EntityKind;
use crate::services::project::model::ProjectSession;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::iter;

pub(in crate::services::project) type CandidateSpecs =
    BTreeMap<(EntityKind, String), Option<Value>>;

fn consumes_slots(skin: &Value) -> bool {
    skin["engineSlotChanges"]
        .as_object()
        .is_some_and(|entries| !entries.is_empty())
}

fn base_id(skin: &Value) -> AppResult<&str> {
    skin["baseHullId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            AppError::message("config.missing_field", "缺少 baseHullId").at_field("baseHullId")
        })
}

struct Engines<'a> {
    skins: EffectiveSpecs<'a>,
    ships: EffectiveSpecs<'a>,
    counts: BTreeMap<String, Option<usize>>,
}

impl<'a> Engines<'a> {
    fn new(session: &'a ProjectSession) -> AppResult<Self> {
        Ok(Self {
            skins: EffectiveSpecs::new(session, EntityKind::Skin)?,
            ships: EffectiveSpecs::new(session, EntityKind::Ship)?,
            counts: BTreeMap::new(),
        })
    }

    fn count(&mut self, id: &str, proposed: &CandidateSpecs) -> AppResult<usize> {
        let slots = |hull: &Value| hull["engineSlots"].as_array().map_or(0, Vec::len);
        let count = if let Some(candidate) = proposed.get(&(EntityKind::Ship, id.to_owned())) {
            candidate.as_ref().map(slots)
        } else if let Some(count) = self.counts.get(id) {
            *count
        } else {
            let count = self.ships.read(id)?.as_ref().map(slots);
            self.counts.insert(id.to_owned(), count);
            count
        };
        count.ok_or_else(|| {
            AppError::message("config.reference_missing", format!("找不到基础船体：{id}"))
                .at_field("baseHullId")
        })
    }

    fn check(&mut self, data: &Value, proposed: &CandidateSpecs) -> AppResult<()> {
        if !consumes_slots(data) {
            return Ok(());
        }
        let mut id = base_id(data)?.to_owned();
        let mut parents = Vec::new();
        let mut seen = BTreeSet::new();
        while seen.insert(id.clone()) {
            let parent = match proposed.get(&(EntityKind::Skin, id.clone())) {
                Some(value) => value.clone(),
                None => self.skins.read(&id)?,
            };
            let Some(parent) = parent else {
                let mut count = self.count(&id, proposed)?;
                for layer in parents.iter().rev().chain(iter::once(data)) {
                    let removed = layer["removeEngineSlots"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_u64)
                        .filter(|index| *index < count as u64)
                        .collect::<BTreeSet<_>>();
                    count -= removed.len();
                    if let Some(changes) = layer["engineSlotChanges"].as_object() {
                        for key in changes.keys() {
                            if !key.parse::<usize>().is_ok_and(|index| index < count) {
                                return Err(AppError::message(
                                    "config.shape_invalid",
                                    format!("引擎槽索引超出当前船体范围：{key}"),
                                )
                                .at_field(format!("engineSlotChanges[{key:?}]")));
                            }
                        }
                    }
                }
                return Ok(());
            };
            id = base_id(&parent)
                .map_err(|error| match self.skins.paths.get(&id) {
                    Some(path) => error.at_path(path),
                    None => error,
                })?
                .to_owned();
            parents.push(parent);
        }
        Err(AppError::message("skin.base_cycle", "循环船体皮肤引用").at_field("baseHullId"))
    }
}

/// Check a stored document in the current project. Layer or graph failures retain the source path.
pub(in crate::services::project) fn validate(
    session: &ProjectSession,
    skin: &Value,
) -> AppResult<()> {
    if consumes_slots(skin) {
        Engines::new(session)?.check(skin, &CandidateSpecs::new())?;
    }
    Ok(())
}

/// Include untouched descendants of changed hulls. An existing unrelated error must not
/// stop a valid edit. A removed override may expose a different inherited skin or ship.
pub(in crate::services::project) fn validate_candidates(
    session: &ProjectSession,
    specs: &CandidateSpecs,
) -> AppResult<()> {
    if !specs
        .keys()
        .any(|(kind, _)| matches!(kind, EntityKind::Ship | EntityKind::Skin))
    {
        return Ok(());
    }
    let mut graph = Engines::new(session)?;
    let mut ids = graph.skins.paths.keys().cloned().collect::<BTreeSet<_>>();
    ids.extend(
        specs
            .keys()
            .filter(|(kind, _)| *kind == EntityKind::Skin)
            .map(|(_, id)| id.clone()),
    );
    for id in ids {
        let change = specs.get(&(EntityKind::Skin, id.clone()));
        let saved;
        let skin = match change {
            Some(candidate) => candidate.as_ref(),
            None => {
                saved = graph.skins.read(&id)?;
                saved.as_ref()
            }
        };
        let Some(skin) = skin else { continue };
        if let Err(error) = graph.check(skin, specs) {
            if change.is_none()
                && graph
                    .check(skin, &CandidateSpecs::new())
                    .is_err_and(|before| {
                        before.code() == error.code() && before.to_string() == error.to_string()
                    })
            {
                continue;
            }
            return Err(error.at_path(graph.skins.paths.get(&id).unwrap_or(&id)));
        }
    }
    Ok(())
}
