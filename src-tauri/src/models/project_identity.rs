use crate::models::{
    EntityEditTarget as ModelsEntityEditTarget, ProjectSessionId as ModelsProjectSessionId,
};
use serde::{Deserialize, Serialize};

pub type ProjectSessionId = String;

pub trait SessionModScope {
    fn session_id(&self) -> Option<&ModelsProjectSessionId>;
    fn mod_root(&self) -> &str;
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum CsvTableKey {
    Ships,
    Weapons,
    Wings,
    Hullmods,
    ShipSystems,
    Industries,
    Skills,
    Abilities,
    Commodities,
    SpecialItems,
    Submarkets,
    MarketConditions,
    CorvusSpawnpoints,
    SimOpponents,
    Descriptions,
}

impl CsvTableKey {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ships => "ships",
            Self::Weapons => "weapons",
            Self::Wings => "wings",
            Self::Hullmods => "hullmods",
            Self::ShipSystems => "shipSystems",
            Self::Industries => "industries",
            Self::Skills => "skills",
            Self::Abilities => "abilities",
            Self::Commodities => "commodities",
            Self::SpecialItems => "specialItems",
            Self::Submarkets => "submarkets",
            Self::MarketConditions => "marketConditions",
            Self::CorvusSpawnpoints => "corvusSpawnpoints",
            Self::SimOpponents => "simOpponents",
            Self::Descriptions => "descriptions",
        }
    }

    pub fn from_key(value: &str) -> Option<Self> {
        match value {
            "ships" => Some(Self::Ships),
            "weapons" => Some(Self::Weapons),
            "wings" => Some(Self::Wings),
            "hullmods" => Some(Self::Hullmods),
            "shipSystems" => Some(Self::ShipSystems),
            "industries" => Some(Self::Industries),
            "skills" => Some(Self::Skills),
            "abilities" => Some(Self::Abilities),
            "commodities" => Some(Self::Commodities),
            "specialItems" => Some(Self::SpecialItems),
            "submarkets" => Some(Self::Submarkets),
            "marketConditions" => Some(Self::MarketConditions),
            "corvusSpawnpoints" => Some(Self::CorvusSpawnpoints),
            "simOpponents" => Some(Self::SimOpponents),
            "descriptions" => Some(Self::Descriptions),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum EntityKind {
    Ship,
    Weapon,
    Projectile,
    System,
    Skill,
    Faction,
    Mission,
    Variant,
    Skin,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum ResourceSource {
    Mod,
    Reference,
    Core,
}

impl ResourceSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mod => "mod",
            Self::Reference => "reference",
            Self::Core => "core",
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum ResourceOwnerKind {
    Ship,
    Weapon,
    Variant,
    Skin,
    Faction,
    Mission,
    Hullmods,
    ShipSystems,
    Industries,
    Skills,
    Abilities,
    Commodities,
    SpecialItems,
    Submarkets,
    MarketConditions,
    Texture,
}

impl From<EntityKind> for ResourceOwnerKind {
    fn from(kind: EntityKind) -> Self {
        match kind {
            EntityKind::Ship => Self::Ship,
            EntityKind::Weapon => Self::Weapon,
            EntityKind::Variant => Self::Variant,
            EntityKind::Skin => Self::Skin,
            EntityKind::Faction => Self::Faction,
            EntityKind::Mission => Self::Mission,
            EntityKind::Skill => Self::Skills,
            EntityKind::System => Self::ShipSystems,
            EntityKind::Projectile => Self::Weapon,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<ReferenceSource>,
    pub source: ResourceSource,
    pub rel_path: String,
    pub owner_kind: ResourceOwnerKind,
    pub owner_id: String,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceSource {
    pub session_id: String,
    pub mod_root: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceScope {
    pub session_id: ProjectSessionId,
    pub revision: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceSources {
    pub revision: u64,
    pub sources: Vec<ReferenceSource>,
    pub order: Vec<String>,
    /// A publishing session consumes the other sources, so its own inputs can stay current.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retained_scope: Option<ReferenceScope>,
}

impl ReferenceSources {
    /// Sources outside the published tab order are visible to the receiver.
    pub(crate) fn preceding_filter(&self, receiver: &str) -> impl Fn(&str) -> bool + use<> {
        let later = self
            .order
            .iter()
            .skip_while(|id| id.as_str() != receiver)
            .cloned()
            .collect::<Vec<_>>();
        move |source| !later.iter().any(|id| id == source)
    }

    /// Returns the revision of the ordered inputs visible to this receiver.
    pub fn revision_for(&self, session_id: &str) -> u64 {
        self.retained_scope
            .as_ref()
            .filter(|scope| scope.session_id == session_id)
            .map_or(self.revision, |scope| scope.revision)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    pub path: String,
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EntityFileLocation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<Box<ReferenceSource>>,
    pub source: ResourceSource,
    pub root: String,
    pub rel_path: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EntityLinkedRecord {
    Csv { table: CsvTableKey, row_key: String },
    Index { path: String, row_index: usize },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EntityTargetState {
    Existing,
    Create,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EntityEditTarget {
    pub kind: EntityKind,
    pub id: String,
    #[serde(deserialize_with = "super::serde_fields::deserialize_nullable")]
    pub source: Option<EntityFileLocation>,
    pub write: EntityFileLocation,
    pub state: EntityTargetState,
    #[serde(deserialize_with = "super::serde_fields::deserialize_nullable")]
    pub linked_record: Option<EntityLinkedRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityTargetSnapshot {
    pub target: EntityEditTarget,
    pub base_versions: Vec<FileVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityIdentityIntent {
    pub source: EntityEditTarget,
    pub next_id: String,
    pub next_write: EntityFileLocation,
    pub destination_version: FileVersion,
    /// Another file already uses the renamed file name; keeping the current name avoids it.
    #[serde(default)]
    pub filename_taken: bool,
    /// The current file composes same-path base layers that a rename would stop inheriting.
    #[serde(default)]
    pub inherits: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityIdentityChange {
    pub before: EntityEditTarget,
    pub after: EntityEditTarget,
}

/// Payloads carrying a project-session scope: `session_id` and `mod_root` are
/// validated together so a command can never pair one session with another
/// mod's root. `session_id` is `None` for recovery-mode payloads that
/// legitimately operate without a session.
macro_rules! impl_session_mod_scope_required {
    ($($ty:ty),* $(,)?) => {$(
        impl $crate::models::SessionModScope for $ty {
            fn session_id(&self) -> Option<&$crate::models::ProjectSessionId> {
                Some(&self.session_id)
            }
            fn mod_root(&self) -> &str {
                &self.mod_root
            }
        }
    )*};
}

macro_rules! impl_session_mod_scope_optional {
    ($($ty:ty),* $(,)?) => {$(
        impl $crate::models::SessionModScope for $ty {
            fn session_id(&self) -> Option<&$crate::models::ProjectSessionId> {
                self.session_id.as_ref()
            }
            fn mod_root(&self) -> &str {
                &self.mod_root
            }
        }
    )*};
}

pub(crate) use impl_session_mod_scope_optional;
pub(crate) use impl_session_mod_scope_required;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityIdentityIntentPayload {
    pub session_id: ProjectSessionId,
    pub source: ModelsEntityEditTarget,
    pub next_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn file_versions_keep_optional_input_and_explicit_null_output() {
        for value in [
            json!({"path":"M:/mod/new.ship"}),
            json!({"path":"M:/mod/new.ship","fingerprint":null}),
        ] {
            let version: FileVersion = serde_json::from_value(value).unwrap();
            assert_eq!(
                serde_json::to_value(version).unwrap(),
                json!({"path":"M:/mod/new.ship","fingerprint":null})
            );
        }
    }
}
