use crate::domain::schema::{self, ScalarKind, ScalarRule};
use crate::errors::{AppError, AppResult};
use crate::models::file_value::Value as FileValue;
use crate::models::{CORVUS_SPAWNPOINTS, JsonComposition, MiscConfigFileKind, MiscConfigKind};
use serde_json::Value;

pub const MISC_CONFIG_FILES: &[MiscConfigKind] = &[
    MiscConfigKind::Strings,
    MiscConfigKind::EngineStyles,
    MiscConfigKind::HullStyles,
    MiscConfigKind::Sounds,
    MiscConfigKind::Settings,
    MiscConfigKind::CustomEntities,
    MiscConfigKind::Planets,
    MiscConfigKind::DefaultShipRoles,
];
pub fn misc_config_path(kind: MiscConfigKind) -> &'static str {
    match kind {
        MiscConfigKind::Strings => "data/strings/strings.json",
        MiscConfigKind::EngineStyles => "data/config/engine_styles.json",
        MiscConfigKind::HullStyles => "data/config/hull_styles.json",
        MiscConfigKind::Sounds => "data/config/sounds.json",
        MiscConfigKind::Settings => "data/config/settings.json",
        MiscConfigKind::CustomEntities => "data/config/custom_entities.json",
        MiscConfigKind::Planets => "data/config/planets.json",
        MiscConfigKind::DefaultShipRoles => "data/world/factions/default_ship_roles.json",
    }
}
pub fn config_file_path(kind: MiscConfigFileKind) -> &'static str {
    match kind {
        MiscConfigFileKind::Json(kind) => misc_config_path(kind),
        MiscConfigFileKind::CorvusSpawnpoints => CORVUS_SPAWNPOINTS,
    }
}
pub fn misc_config_schema_id(kind: MiscConfigKind) -> &'static str {
    match kind {
        MiscConfigKind::EngineStyles => "engine-styles",
        MiscConfigKind::HullStyles => "hull-styles",
        MiscConfigKind::Sounds => "sounds",
        MiscConfigKind::Settings => "game-settings",
        MiscConfigKind::CustomEntities => "custom-entities",
        MiscConfigKind::Planets => "planets",
        MiscConfigKind::DefaultShipRoles => "default-ship-roles",
        MiscConfigKind::Strings => "strings",
    }
}

/// A save with no known base or replacement may be a partial override.
/// Check required members and sound indices only when the merged content is complete.
pub fn validate_misc_config_save(
    kind: MiscConfigKind,
    effective: &Value,
    schema: &Value,
    composition: &JsonComposition,
) -> AppResult<()> {
    let complete = composition.replace || !composition.layers.is_empty();
    validate_misc_config(kind, effective, schema, complete)
}

pub fn validate_misc_config(
    kind: MiscConfigKind,
    data: &Value,
    schema: &Value,
    complete: bool,
) -> AppResult<()> {
    schema::validate_field(schema, data, misc_config_path(kind), complete).map_err(|error| {
        AppError::Validation {
            code: "misc_config.shape_invalid",
            issues: error.field_problems(),
        }
    })?;
    if kind == MiscConfigKind::Sounds && complete {
        validate_sound_indices(data)?;
    }
    Ok(())
}

fn validate_sound_indices(data: &Value) -> AppResult<()> {
    let rule = ScalarRule {
        kind: ScalarKind::Integer,
        minimum: Some(0.0),
        maximum: None,
    };
    for (name, group) in data.as_object().expect("validated sound object") {
        if name == "music" || !group.is_object() {
            continue;
        }
        let length = group["sounds"].as_array().expect("sound sample list").len();
        for (key, value) in group.as_object().expect("sound group") {
            if key == "sounds" {
                continue;
            }
            if let Some(indices) = value["sounds"].as_array() {
                for index in indices {
                    let input = index
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| index.to_string());
                    let prepared = rule.prepare(&input)?;
                    if let FileValue::Integer(index) = prepared.value
                        && index as usize >= length
                    {
                        return Err(AppError::message(
                            "config.shape_invalid",
                            format!(
                                "{name}/{key}/sounds 中的音频编号 {index} 无效。{}",
                                schema::available_indices("音频", length)
                            ),
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}
