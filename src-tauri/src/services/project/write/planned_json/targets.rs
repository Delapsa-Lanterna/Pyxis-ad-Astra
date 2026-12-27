use super::{INFO, invalid};
use crate::domain::{entity_definitions, entity_identity, misc_config};
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::file_value::Value as FileValue;
use crate::models::{
    EntityKind, EntityTargetState, JsonComposition, MiscConfigKind, file_content_id,
};
use crate::services::project::model::{MISSION_LIST_TABLE_KEY, ProjectSession};
use crate::services::project::query::{
    entity_targets::{self, EntityTargetIndex},
    external_records,
    json_layers::JsonLayerBatch,
};
use crate::services::project::session::csv_tables;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::slice;

#[derive(Clone, Copy)]
pub(in crate::services::project::write) enum Kind {
    Entity(EntityKind),
    Config(MiscConfigKind),
    ModInfo,
}

pub(in crate::services::project::write) struct Target {
    pub kind: Kind,
    pub path: String,
    pub composition: JsonComposition,
}

#[derive(Default)]
pub(in crate::services::project::write) struct Targets {
    pub indexes: BTreeMap<EntityKind, EntityTargetIndex>,
    duplicates: BTreeMap<EntityKind, BTreeSet<String>>,
    layers: Option<JsonLayerBatch>,
}

impl Targets {
    pub fn get(&mut self, session: &mut ProjectSession, name: &str, id: &str) -> AppResult<Target> {
        let root = &session.manifest.mod_root;
        let (kind, path) = match name {
            "modInfo" => {
                if session
                    .manifest
                    .mod_info
                    .as_ref()
                    .and_then(|info| info["id"].as_str())
                    != Some(id)
                {
                    return Err(missing(name, id));
                }
                return Ok(Target {
                    kind: Kind::ModInfo,
                    path: INFO.into(),
                    composition: JsonComposition::default(),
                });
            }
            "config" => {
                let kind: MiscConfigKind = serde_json::from_value(Value::String(id.into()))
                    .map_err(|_| invalid(format!("Unknown configuration: {id}")))?;
                let relative = misc_config::misc_config_path(kind);
                if let Some(version) = session.source_versions.get(relative) {
                    io::verify_versions(root, slice::from_ref(version))?;
                }
                (Kind::Config(kind), relative.to_owned())
            }
            _ => {
                let kind = external_records::file_kind(name)
                    .ok_or_else(|| invalid(format!("Unknown JSON record kind: {name}")))?;
                entity_identity::validate_entity_id(id, "Invalid entity ID")?;
                let snapshot = entity_targets::batch_target(&mut self.indexes, session, kind, id)?;
                let target = snapshot.target;
                if target.state != EntityTargetState::Existing {
                    return Err(missing(name, id));
                }
                io::verify_versions(&session.manifest.mod_root, &snapshot.base_versions)?;
                let relative = target.write.rel_path;
                if kind == EntityKind::Mission {
                    if target.linked_record.is_none() {
                        return Err(missing(name, id));
                    }
                    let table = csv_tables::session_table(session, MISSION_LIST_TABLE_KEY)?;
                    let rows = csv_tables::loaded_csv_rows(table, MISSION_LIST_TABLE_KEY)?;
                    let matches = rows
                        .iter()
                        .filter(|row| {
                            !row.is_comment
                                && row.data.get("mission").and_then(Value::as_str) == Some(id)
                        })
                        .count();
                    match matches {
                        0 => return Err(missing(name, id)),
                        1 => {
                            return Ok(Target {
                                kind: Kind::Entity(kind),
                                path: relative,
                                composition: JsonComposition::default(),
                            });
                        }
                        _ => return Err(ambiguous(name, id)),
                    }
                }
                let definition =
                    entity_definitions::entity_spec_definition(kind).expect("file target");
                // The faction index also authorizes explicit, root-relative faction paths.
                if kind != EntityKind::Faction || target.linked_record.is_none() {
                    definition.validate_rel_path(&relative, "Invalid specification path")?;
                }
                let duplicates = self.duplicates.entry(kind).or_insert_with(|| {
                    // The UI keeps a single winning record per identity. A field request
                    // must identify exactly one physical document, including hidden duplicates.
                    let mut seen = BTreeSet::new();
                    let mut duplicates = BTreeSet::new();
                    for (path, document) in session.documents.iter() {
                        if !path.ends_with(definition.extension) {
                            continue;
                        }
                        let value = match document.content.get(definition.id_field) {
                            Some(FileValue::Text(text)) => text.as_str(),
                            _ => None,
                        };
                        let identity = file_content_id(value, Path::new(path));
                        if !seen.insert(identity.clone()) {
                            duplicates.insert(identity);
                        }
                    }
                    duplicates
                });
                if duplicates.contains(id) {
                    return Err(ambiguous(name, id));
                }
                (Kind::Entity(kind), relative)
            }
        };
        let composition = self.composition(session, &path)?;
        Ok(Target {
            kind,
            path,
            composition,
        })
    }

    pub fn composition(
        &mut self,
        session: &ProjectSession,
        path: &str,
    ) -> AppResult<JsonComposition> {
        let layers = match &mut self.layers {
            Some(layers) => layers,
            None => self.layers.insert(JsonLayerBatch::new(session)?),
        };
        let composition = layers.read(path)?;
        for layer in &composition.layers {
            // A cached Core or reference layer can outlive the bytes used to compose it.
            io::verify_versions(&layer.source.root, slice::from_ref(&layer.version))?;
            if !layer.data.is_object() {
                return Err(
                    AppError::message("json.merge_type", "Expected object layer sources")
                        .at_path(path),
                );
            }
        }
        Ok(composition)
    }
}

fn missing(kind: &str, id: &str) -> AppError {
    AppError::message(
        "entity.not_found",
        format!("Missing local {kind} record: {id}"),
    )
}

fn ambiguous(kind: &str, id: &str) -> AppError {
    AppError::message(
        "entity.ambiguous_id",
        format!("Multiple local {kind} records for ID: {id}"),
    )
}
