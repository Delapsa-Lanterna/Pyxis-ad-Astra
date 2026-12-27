use super::{
    CsvTableKey, EntityEditTarget, EntityFileLocation, EntityKind, FileVersion, JointEditRoot,
    JsonWriteOptions, ResourceRef, SessionModScope,
};
use crate::models::file_content::{JsonFileContent, JsonWrite};
use crate::models::file_value::Value as FileValue;
use crate::models::{JsonComposition, ResourceSource};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditQuery {
    #[serde(default)]
    pub replace_paths: Vec<String>,
    pub root: JointEditRoot,
    pub row_key: Option<String>,
    pub values: Option<BTreeMap<String, JointValue>>,
    pub new_sources: Vec<JointSourceCreate>,
    pub catalog: Option<JointVariantCatalogKind>,
    pub catalog_source: Option<ResourceSource>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JointVariantCatalogKind {
    Weapons,
    Wings,
    Hullmods,
    Variants,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointVariantEntry {
    pub module_hull: Option<JointModuleHull>,
    pub id: String,
    pub label: String,
    pub data: Value,
    pub spec: Option<Value>,
    pub spec_source: Option<EntityFileLocation>,
    pub spec_version: Option<FileVersion>,
    pub source: EntityFileLocation,
    pub source_version: FileVersion,
    pub resource_refs: BTreeMap<String, ResourceRef>,
    pub projectile: Option<JointPreviewSpec>,
    pub primary_role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JointModuleHull {
    pub id: String,
    pub name: String,
    pub hints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointPreviewSpec {
    pub kind: EntityKind,
    pub id: String,
    pub data: Value,
    pub resource_refs: BTreeMap<String, ResourceRef>,
    pub source: Option<EntityFileLocation>,
    pub source_version: Option<FileVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointVariantPreview {
    pub hull: JointHull,
    pub spec: Value,
    pub specs: Vec<JointPreviewSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointVariantCatalogRead {
    pub root: JointEditRoot,
    pub core_root: Option<String>,
    pub reference_mods: Vec<JointCatalogReferenceMod>,
    pub reference_settings: JointReferenceSettings,
    pub catalog: JointVariantCatalog,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointCatalogReferenceMod {
    pub mod_root: String,
    pub name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum JointEditReadResult {
    Snapshot(Box<JointEditSnapshot>),
    Catalog(Box<JointVariantCatalogRead>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointVariantCatalog {
    pub kind: JointVariantCatalogKind,
    pub entries: Vec<JointVariantEntry>,
    pub wing_previews: BTreeMap<String, JointVariantPreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointSourceCreate {
    pub kind: EntityKind,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum JointRecordTarget {
    Spec {
        target: EntityEditTarget,
    },
    Csv {
        table: CsvTableKey,
        row_key: String,
        identity: BTreeMap<String, String>,
        write: EntityFileLocation,
    },
    Text {
        write: EntityFileLocation,
    },
}

impl JointRecordTarget {
    pub fn write(&self) -> &EntityFileLocation {
        match self {
            Self::Spec { target } => &target.write,
            Self::Csv { write, .. } | Self::Text { write } => write,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "state", content = "value", rename_all = "camelCase")]
pub enum JointValue {
    Missing,
    Present(Value),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditRecord {
    pub document: Option<JsonFileContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composition: Option<JsonComposition>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub variant_layers: BTreeMap<usize, FileValue>,
    pub key: String,
    pub target: JointRecordTarget,
    pub source: Option<EntityFileLocation>,
    pub source_version: Option<FileVersion>,
    pub value: JointValue,
    pub base_versions: Vec<FileVersion>,
    pub resource_refs: BTreeMap<String, ResourceRef>,
    pub referenced_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditSnapshot {
    pub root: JointEditRoot,
    pub bindings: BTreeMap<String, String>,
    pub reference_settings: JointReferenceSettings,
    pub records: Vec<JointEditRecord>,
    pub base_versions: Vec<FileVersion>,
    pub hull: Option<JointHull>,
    pub new_sources: Vec<JointSourceCreate>,
    pub variants: BTreeMap<String, JointHull>,
    pub catalog: Option<JointVariantCatalog>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointFieldBinding {
    pub record_key: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointHull {
    pub spec: Value,
    pub variant_key: String,
    pub hull_key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub flux_numbers: BTreeMap<String, FileValue>,
    pub skin_keys: Vec<String>,
    pub fields: BTreeMap<String, Vec<JointFieldBinding>>,
    pub display_bindings: BTreeMap<String, String>,
    pub weapons: BTreeMap<String, String>,
    pub sprite: Option<ResourceRef>,
    pub slots: Vec<Value>,
    pub hints: Vec<String>,
    pub built_in_weapons: BTreeMap<String, String>,
    pub built_in_mods: Vec<String>,
    pub built_in_wings: Vec<String>,
    pub modules: Vec<JointModuleBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointModuleBinding {
    pub slot_id: String,
    pub variant_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointReferenceSettings {
    pub resources: BTreeMap<String, ResourceRef>,
    pub values: BTreeMap<String, Value>,
    #[serde(skip)]
    pub flux_sources: BTreeMap<String, EntityFileLocation>,
    pub versions: Vec<FileVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditDraft {
    #[serde(default)]
    pub replace_paths: Vec<String>,
    pub baseline: JointEditSnapshot,
    pub values: BTreeMap<String, JointValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditConflict {
    pub record_key: String,
    pub path: Vec<String>,
    pub baseline: JointValue,
    pub disk: JointValue,
    pub draft: JointValue,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditPrepared {
    pub snapshot: JointEditSnapshot,
    pub values: BTreeMap<String, JointValue>,
    pub conflicts: Vec<JointEditConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEditSubmission {
    pub csv_columns: BTreeMap<String, Vec<String>>,
    pub documents: BTreeMap<String, JsonWrite>,
    pub snapshot: JointEditSnapshot,
    pub values: BTreeMap<String, JointValue>,
    pub base_versions: Vec<FileVersion>,
    pub json_write: JsonWriteOptions,
    pub create_overrides: Vec<String>,
}

impl SessionModScope for JointEditSubmission {
    fn session_id(&self) -> Option<&String> {
        Some(&self.snapshot.root.session_id)
    }
    fn mod_root(&self) -> &str {
        &self.snapshot.root.mod_root
    }
}
