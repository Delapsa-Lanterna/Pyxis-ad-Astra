use super::{
    CsvTableKey, EntityEditTarget, EntityKind, FileVersion, JsonComposition, ProjectSessionId,
    ResourceRef,
};
use crate::models::file_content::JsonFileContent;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityData {
    pub composition: Option<JsonComposition>,
    pub target: EntityEditTarget,
    pub base_versions: Vec<FileVersion>,
    pub kind: EntityKind,
    pub id: String,
    pub data: Value,
    pub document: Option<JsonFileContent>,
    pub resource_refs: BTreeMap<String, ResourceRef>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryEntityPayload {
    pub session_id: ProjectSessionId,
    pub kind: EntityKind,
    pub id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryEntityListPayload {
    pub session_id: ProjectSessionId,
    pub kind: EntityKind,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityLocationsPayload {
    pub session_id: ProjectSessionId,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRecordsPayload {
    pub session_id: ProjectSessionId,
    #[serde(flatten)]
    pub selection: EntityRecordSelection,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRecordSelection {
    pub core: bool,
    pub id: Option<String>,
    pub locate: Option<EntityCellRequest>,
    pub tables: BTreeMap<CsvTableKey, Vec<String>>,
    pub files: BTreeMap<EntityKind, Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityCellRequest {
    pub row_key: String,
    pub column: String,
}

#[derive(Debug, Serialize)]
pub struct EntityCellPosition {
    pub line: usize,
    pub column: usize,
    pub raw: String,
}

#[derive(Debug, Serialize)]
pub struct EntityRecord {
    pub id: String,
    pub name: String,
    pub data: Map<String, Value>,
    #[serde(flatten)]
    pub target: EntityRecordTarget,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EntityRecordTarget {
    Table {
        table: CsvTableKey,
        row_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cell: Option<EntityCellPosition>,
    },
    File {
        entity_kind: EntityKind,
        rel_path: String,
    },
}

#[derive(Debug, Serialize)]
pub struct EntityLocationEntry {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub target: EntityLocationTarget,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EntityLocationTarget {
    Table { table: CsvTableKey, row_key: String },
    Skin,
    Variant,
    Faction,
    Mission,
    Projectile,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(test)]
    use crate::models::{EntityEditTarget, EntityFileLocation, EntityTargetState, ResourceSource};
    use serde_json::{Map, json};

    #[test]
    fn entity_fields_accept_session_and_projected_keys() {
        let input: EntityRecordsPayload = serde_json::from_value(json!({
            "sessionId":"sample","core":true,"tables":{"ships":["armor rating"]},"files":{"ship":["builtInWeapons"]}
        })).unwrap();
        assert_eq!(input.session_id, "sample");
        assert!(input.selection.core);
        assert_eq!(
            input.selection.tables[&CsvTableKey::Ships],
            ["armor rating"]
        );
        assert_eq!(input.selection.files[&EntityKind::Ship], ["builtInWeapons"]);
        assert_eq!(input.selection.id, None);
    }

    #[test]
    fn entity_data_serializes_empty_resource_refs_explicitly() {
        let entity = EntityData {
            document: None,
            composition: None,
            target: EntityEditTarget {
                kind: EntityKind::Projectile,
                id: "demo_projectile".to_string(),
                source: None,
                write: EntityFileLocation {
                    reference: None,
                    source: ResourceSource::Mod,
                    root: "mod".to_string(),
                    rel_path: "data/weapons/proj/demo_projectile.proj".to_string(),
                    path: "mod/data/weapons/proj/demo_projectile.proj".to_string(),
                },
                state: EntityTargetState::Create,
                linked_record: None,
            },
            base_versions: Vec::new(),
            kind: EntityKind::Projectile,
            id: "demo_projectile".to_string(),
            data: Value::Object(Map::new()),
            resource_refs: BTreeMap::new(),
        };

        let target = serde_json::to_value(&entity.target).unwrap();
        let value = serde_json::to_value(entity).unwrap();

        assert_eq!(
            value,
            json!({
                "target": target,
                "kind": "projectile",
                "id": "demo_projectile",
                "data": {},
            "resourceRefs": {}, "baseVersions": [], "document":null, "composition":null
            })
        );
    }
}
