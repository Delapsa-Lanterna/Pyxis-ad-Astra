use super::super::session::{lock_ready_session, lock_session, session_handle};
use crate::domain::{entity_identity, json_composition, misc_config};
use crate::errors::{AppError, AppResult};
use crate::io::{
    FsRootBoundary, acquire_root_write_lock, decode_text, file_version, read_versioned_bytes,
    read_versioned_csv, read_versioned_json,
};
use crate::models::file_content::JsonFileContent;
use crate::models::{
    EntityEditTarget, EntityKind, EntityLinkedRecord, JsonDocumentOrigin, JsonRecoveryPlan,
    JsonRecoveryRequest, JsonSourceIdentity,
};
use crate::services::project;
use crate::services::project::query::entity_presentation::{self, EntityPresentation};
use crate::services::project::query::json_layers;
use crate::services::project::sources::project_csv;
use crate::{io, parsers};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

pub fn prepare_json_source_recovery(request: JsonRecoveryRequest) -> AppResult<JsonRecoveryPlan> {
    project::ensure_project_session_mod_root(&request.session_id, &request.mod_root)?;
    let _lease = acquire_root_write_lock(Path::new(&request.mod_root))?;
    let boundary = FsRootBoundary::new(Path::new(&request.mod_root), "JSON recovery root")?;
    let original = match &request.origin {
        JsonDocumentOrigin::ModInfo | JsonDocumentOrigin::MiscConfig { .. } => None,
        JsonDocumentOrigin::Entity { target } => {
            Some(json_recovery_origin(&request.session_id, target)?)
        }
    };
    // Index versions protect the save scope; only an owned registration is a recovery source.
    let owns_index = original.as_ref().is_some_and(|target| {
        matches!(target.linked_record, Some(EntityLinkedRecord::Index { .. }))
    });
    let paths = match original.as_ref() {
        None => vec![(
            "file",
            match request.origin {
                JsonDocumentOrigin::MiscConfig { file } => misc_config::misc_config_path(file),
                _ => "mod_info.json",
            }
            .to_string(),
            true,
        )],
        Some(target) => match target.kind {
            EntityKind::Variant | EntityKind::Skin => {
                vec![("file", target.write.rel_path.clone(), true)]
            }
            EntityKind::Faction => vec![
                ("file", target.write.rel_path.clone(), true),
                ("index", "data/world/factions/factions.csv".into(), false),
                (
                    "nexerelin",
                    entity_identity::nexerelin_faction_path(&target.id)?,
                    true,
                ),
            ],
            EntityKind::Mission => vec![
                (
                    "descriptor",
                    format!("{}/descriptor.json", target.write.rel_path),
                    true,
                ),
                (
                    "text",
                    format!("{}/mission_text.txt", target.write.rel_path),
                    false,
                ),
                ("index", "data/missions/mission_list.csv".into(), false),
            ],
            _ => {
                return Err(AppError::message(
                    "json.recovery_kind_invalid",
                    "暂时无法补回这类文件",
                ));
            }
        },
    };
    let mut versions = Vec::new();
    let mut missing = Vec::new();
    let mut current = BTreeMap::new();
    let mut documents = BTreeMap::new();
    let mut index = None;
    let config_layers = match &request.origin {
        JsonDocumentOrigin::MiscConfig { file } => Some(json_layers::query_json_composition(
            &request.session_id,
            misc_config::misc_config_path(*file),
        )?),
        _ => None,
    };
    for (key, relative, json) in paths {
        let path = boundary.resolve_relative_target(&relative, "JSON recovery source")?;
        let version = if !path
            .try_exists()
            .map_err(|error| AppError::from(error).at_path(&path))?
        {
            if key != "nexerelin" && (key != "index" || owns_index) {
                missing.push(relative);
            }
            file_version(&path)?
        } else if key == "index" {
            let (version, source) = read_versioned_csv(&path)?;
            let table = project_csv(&source, &path);
            current.insert(key.to_string(), serde_json::to_value(&table)?);
            index = Some((table, source));
            version
        } else if json {
            let (version, source) = read_versioned_json(&path)?;
            documents.insert(key.to_string(), JsonFileContent::from(&source));
            let value = source.content.to_json()?;
            if let (JsonDocumentOrigin::MiscConfig { file }, Some(composition)) =
                (&request.origin, &config_layers)
            {
                let effective = json_composition::compose_game_json(composition, &value)?;
                misc_config::validate_misc_config(
                    *file,
                    &effective,
                    &parsers::bundled_schema(misc_config::misc_config_schema_id(*file))["root"],
                    false,
                )
                .map_err(|error| error.at_path(&path))?;
            }
            current.insert(key.to_string(), value);
            version
        } else {
            let (version, bytes) = read_versioned_bytes(&path)?;
            current.insert(key.to_string(), Value::String(decode_text(&path, &bytes)?));
            version
        };
        versions.push(version);
    }
    if let Some(target) = original.as_ref() {
        if target.kind == EntityKind::Mission {
            let directory = boundary
                .resolve_relative_target(&target.write.rel_path, "mission recovery directory")?;
            versions.push(io::directory_version_from_files(&directory, &versions)?);
        }
        let index_path = match target.kind {
            EntityKind::Faction => Some("data/world/factions/factions.csv"),
            EntityKind::Mission => Some("data/missions/mission_list.csv"),
            _ => None,
        };
        if owns_index
            && let (Some(index_path), Some((table, source))) = (index_path, index.as_ref())
        {
            let linked = if target.kind == EntityKind::Faction {
                io::faction_index_entries(&boundary, table, Some(source))?
                    .iter()
                    .any(|entry| io::same_physical_path(&entry.path, Path::new(&target.write.path)))
            } else {
                table.rows.iter().any(|row| {
                    !row.is_comment
                        && row.data.get("mission").and_then(Value::as_str) == Some(&target.id)
                })
            };
            if !linked && !missing.iter().any(|path| path == index_path) {
                missing.push(index_path.to_string());
            }
        }
    }
    let (composition, resource_refs) = if let Some(target) = original.as_ref() {
        let handle = session_handle(&request.session_id)?;
        let session = lock_ready_session(&handle)?;
        let mission = serde_json::json!({"descriptor": current.get("descriptor")});
        let data = if target.kind == EntityKind::Mission {
            Some(&mission)
        } else {
            current.get("file")
        };
        match data {
            Some(data) => EntityPresentation::new(&session).read(target, data, false)?,
            None => (
                entity_presentation::entity_composition(&session, target, &mut None)?,
                BTreeMap::new(),
            ),
        }
    } else {
        (config_layers, BTreeMap::new())
    };
    Ok(JsonRecoveryPlan {
        documents,
        request,
        base_versions: versions,
        missing_paths: missing,
        current_sources: current,
        composition,
        resource_refs,
    })
}

pub(crate) fn json_recovery_origin(
    session_id: &str,
    identity: &JsonSourceIdentity,
) -> AppResult<EntityEditTarget> {
    let handle = session_handle(session_id)?;
    let session = lock_session(&handle)?;
    session
        .loaded_edit_targets
        .iter()
        .rev()
        .find(|origin| {
            origin.kind == identity.kind
                && origin.id == identity.id
                && identity
                    .rel_path
                    .as_ref()
                    .is_none_or(|path| path == &origin.write.rel_path)
        })
        .cloned()
        .ok_or_else(|| {
            AppError::message(
                "json.recovery_target_changed",
                "找不到先前打开的文件，请核对文件路径和 ID",
            )
        })
}
