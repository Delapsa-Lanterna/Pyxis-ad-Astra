use super::super::model::{
    EntityListEntry, MISSION_LIST_REL_PATH, MISSION_LIST_TABLE_KEY, ProjectSession, SessionCsvRow,
};
use super::super::session::csv_tables::{
    ensure_registered_table_rows, ensure_session_table_rows, loaded_csv_rows,
    loaded_registered_csv_rows,
};
use super::factions;
use crate::domain::entity_definitions::{
    EntitySpecDefinition, FACTION_SPEC_DEFINITION, PROJECTILE_SPEC_DEFINITION,
    SHIP_SPEC_DEFINITION, SKILL_SPEC_DEFINITION, SKIN_SPEC_DEFINITION, SYSTEM_SPEC_DEFINITION,
    VARIANT_SPEC_DEFINITION, WEAPON_SPEC_DEFINITION,
    associated_spec_tables as domain_associated_spec_tables, csv_id_active,
};
use crate::domain::entity_identity;
use crate::domain::entity_identity::path_is_or_in_dir;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::io::relative_path_contains;
use crate::models::{
    CsvTableKey, EntityKind, EntitySummaries, GameScanWarning, InvalidatedQueryKind,
    ResourceSource, SkinFile, VariantFile,
};
use crate::services::project::definitions::projectiles;
use crate::services::project::session::source_versions::capture_changed_versions;

use crate::services::project::sources::core::{load_core_faction_files, load_core_variant_files};
use crate::services::project::sources::documents::LoadedSpecRecord;
use crate::services::project::sources::json_documents::{
    refresh_skin_files_from, refresh_variant_files_from,
};
use crate::services::project::sources::{SourceReader, core, documents};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::Arc;

type EntityListLoader = fn(&mut ProjectSession) -> AppResult<Vec<EntityListEntry>>;
type EntityCoreListLoader = fn(&ProjectSession) -> AppResult<Vec<EntityListEntry>>;

pub(in crate::services::project) struct ProjectEntityDefinition {
    pub kind: EntityKind,
    pub spec: Option<&'static EntitySpecDefinition>,
    pub csv_table: Option<CsvTableKey>,
    pub source_options: &'static [&'static str],
    pub path_matches: fn(&ProjectEntityDefinition, &str) -> bool,
    pub query_impacts: &'static [InvalidatedQueryKind],
    pub prepare: fn(&mut ProjectSession) -> AppResult<()>,
    pub detail: fn(&mut ProjectSession, &str) -> AppResult<Option<Value>>,
    pub list: EntityListLoader,
    pub core_list: Option<EntityCoreListLoader>,
    pub refresh: fn(&ProjectSession, &mut SourceReader) -> AppResult<EntityRefresh>,
}

pub(in crate::services::project) fn entity_definition(
    kind: EntityKind,
) -> AppResult<&'static ProjectEntityDefinition> {
    PROJECT_ENTITY_DEFINITIONS
        .iter()
        .find(|definition| definition.kind == kind)
        .ok_or_else(|| {
            AppError::message("entity.kind_unknown", format!("未注册的实体种类: {kind:?}"))
        })
}

pub(in crate::services::project) fn entity_definitions() -> &'static [ProjectEntityDefinition] {
    &PROJECT_ENTITY_DEFINITIONS
}

pub(in crate::services::project) fn associated_spec_tables() -> Vec<CsvTableKey> {
    domain_associated_spec_tables()
}

const VARIANT_ID_SOURCE: &str = "variants.variantId";

const PROJECT_ENTITY_DEFINITIONS: [ProjectEntityDefinition; 9] = [
    ProjectEntityDefinition {
        kind: EntityKind::Ship,
        spec: Some(&SHIP_SPEC_DEFINITION),
        csv_table: Some(CsvTableKey::Ships),
        source_options: &["ships.id", "wings.id"],
        path_matches: spec_path_matches,
        query_impacts: &[InvalidatedQueryKind::HullReferences],
        prepare: prepare_none,
        detail: ship_detail,
        list: ship_list,
        core_list: None,
        refresh: refresh_ship,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Weapon,
        spec: Some(&WEAPON_SPEC_DEFINITION),
        csv_table: Some(CsvTableKey::Weapons),
        source_options: &["weapons.id"],
        path_matches: spec_path_matches,
        query_impacts: &[],
        prepare: prepare_weapon,
        detail: weapon_detail,
        list: weapon_list,
        core_list: None,
        refresh: refresh_weapon,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Projectile,
        spec: Some(&PROJECTILE_SPEC_DEFINITION),
        csv_table: None,
        source_options: &["projectiles.id"],
        path_matches: spec_path_matches,
        query_impacts: &[],
        prepare: prepare_none,
        detail: projectile_detail,
        list: projectile_list,
        core_list: None,
        refresh: refresh_projectile,
    },
    ProjectEntityDefinition {
        kind: EntityKind::System,
        spec: Some(&SYSTEM_SPEC_DEFINITION),
        csv_table: Some(CsvTableKey::ShipSystems),
        source_options: &[],
        path_matches: spec_path_matches,
        query_impacts: &[],
        prepare: prepare_none,
        detail: system_detail,
        list: system_list,
        core_list: None,
        refresh: refresh_system,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Skill,
        spec: Some(&SKILL_SPEC_DEFINITION),
        csv_table: Some(CsvTableKey::Skills),
        source_options: &[],
        path_matches: spec_path_matches,
        query_impacts: &[],
        prepare: prepare_skill,
        detail: skill_detail,
        list: skill_list,
        core_list: None,
        refresh: refresh_skill,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Faction,
        spec: Some(&FACTION_SPEC_DEFINITION),
        csv_table: None,
        source_options: &["factions.id", "ships.tags", "weapons.tags", "wings.tags"],
        path_matches: faction_path_matches,
        query_impacts: &[],
        prepare: prepare_none,
        detail: faction_detail,
        list: faction_list,
        core_list: Some(faction_core_list),
        refresh: refresh_faction,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Mission,
        spec: None,
        csv_table: None,
        source_options: &[],
        path_matches: mission_path_matches,
        query_impacts: &[],
        prepare: prepare_mission,
        detail: mission_detail,
        list: mission_list,
        core_list: None,
        refresh: refresh_mission,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Variant,
        spec: Some(&VARIANT_SPEC_DEFINITION),
        csv_table: None,
        source_options: &["wings.id", VARIANT_ID_SOURCE],
        path_matches: spec_path_matches,
        query_impacts: &[],
        prepare: prepare_none,
        detail: variant_detail,
        list: variant_list,
        core_list: Some(variant_core_list),
        refresh: refresh_variant,
    },
    ProjectEntityDefinition {
        kind: EntityKind::Skin,
        spec: Some(&SKIN_SPEC_DEFINITION),
        csv_table: None,
        source_options: &["ships.id", "ships.tags", "wings.id"],
        path_matches: spec_path_matches,
        query_impacts: &[InvalidatedQueryKind::HullReferences],
        prepare: prepare_none,
        detail: skin_detail,
        list: skin_list,
        core_list: None,
        refresh: refresh_skin,
    },
];

fn prepare_none(_session: &mut ProjectSession) -> AppResult<()> {
    Ok(())
}

fn spec_path_matches(definition: &ProjectEntityDefinition, path: &str) -> bool {
    definition.spec.is_some_and(|spec| spec.path_matches(path))
}

fn faction_path_matches(_definition: &ProjectEntityDefinition, path: &str) -> bool {
    path_is_or_in_dir(path, "data/world/factions") || path.ends_with(".faction")
}

fn mission_path_matches(_definition: &ProjectEntityDefinition, path: &str) -> bool {
    path_is_or_in_dir(path, "data/missions") || relative_path_contains(path, MISSION_LIST_REL_PATH)
}

fn prepare_weapon(session: &mut ProjectSession) -> AppResult<()> {
    ensure_registered_table_rows(session, CsvTableKey::Weapons)
}

fn prepare_skill(session: &mut ProjectSession) -> AppResult<()> {
    ensure_registered_table_rows(session, CsvTableKey::Skills)
}

fn prepare_mission(session: &mut ProjectSession) -> AppResult<()> {
    ensure_session_table_rows(session, MISSION_LIST_TABLE_KEY)
}

fn ship_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session.ship_files.get(id).map(|record| record.data.clone()))
}

fn weapon_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    registered_spec_detail(session, EntityKind::Weapon, CsvTableKey::Weapons, id)
}

fn projectile_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session
        .projectile_specs
        .get(id)
        .map(|record| record.data.clone()))
}

fn system_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session
        .system_files
        .get(id)
        .map(|record| record.data.clone()))
}

fn skill_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    registered_spec_detail(session, EntityKind::Skill, CsvTableKey::Skills, id)
}

fn faction_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session
        .faction_files
        .get(id)
        .map(|record| record.data.clone()))
}

fn mission_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    build_mission_entity(session, id)
}

fn variant_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session
        .variant_files
        .iter()
        .find(|item| item.variant_id == id)
        .map(|item| item.data.clone()))
}

fn skin_detail(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    Ok(session
        .skin_files
        .iter()
        .find(|item| item.skin_hull_id == id)
        .map(|item| item.data.clone()))
}

fn ship_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .ship_files
        .iter()
        .map(|(id, record)| entity_list_entry(EntityKind::Ship, id, record.data.clone()))
        .collect())
}

fn weapon_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    registered_spec_list(session, EntityKind::Weapon, CsvTableKey::Weapons)
}

fn projectile_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .projectile_specs
        .iter()
        .map(|(id, record)| entity_list_entry(EntityKind::Projectile, id, record.data.clone()))
        .collect())
}

fn system_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .system_files
        .iter()
        .map(|(id, record)| entity_list_entry(EntityKind::System, id, record.data.clone()))
        .collect())
}

fn skill_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    registered_spec_list(session, EntityKind::Skill, CsvTableKey::Skills)
}

fn faction_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .faction_files
        .iter()
        .map(|(id, record)| entity_list_entry(EntityKind::Faction, id, record.data.clone()))
        .collect())
}

fn faction_core_list(session: &ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    let Some(root) = session.manifest.starsector_root.as_ref() else {
        return Ok(Vec::new());
    };
    Ok(load_core_faction_files(root)?
        .iter()
        .map(|(id, record)| entity_list_entry(EntityKind::Faction, id, record.data.clone()))
        .collect())
}

fn mission_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(registered_mission_rows(session)?
        .into_iter()
        .map(|entry| {
            let data = Map::from_iter([("list".into(), Value::Object(entry.data.clone()))]);
            entity_list_entry(EntityKind::Mission, entry.id, Value::Object(data))
        })
        .collect())
}

fn variant_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .variant_files
        .iter()
        .map(|item| entity_list_entry(EntityKind::Variant, &item.variant_id, item.data.clone()))
        .collect())
}

/// Core-only variant entities: the complement a variant reference domain
/// offers on top of the Mod's own list when a Starsector root is configured.
fn variant_core_list(session: &ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    let Some(root) = session.manifest.starsector_root.as_ref() else {
        return Ok(Vec::new());
    };
    Ok(load_core_variant_files(root)?
        .iter()
        .map(|item| entity_list_entry(EntityKind::Variant, &item.variant_id, item.data.clone()))
        .collect())
}

fn skin_list(session: &mut ProjectSession) -> AppResult<Vec<EntityListEntry>> {
    Ok(session
        .skin_files
        .iter()
        .map(|item| entity_list_entry(EntityKind::Skin, &item.skin_hull_id, item.data.clone()))
        .collect())
}

fn entity_list_entry(kind: EntityKind, id: &str, data: Value) -> EntityListEntry {
    EntityListEntry {
        kind,
        id: id.to_string(),
        data,
    }
}

#[derive(Debug)]
pub(in crate::services::project) struct RegisteredCsvEntityRow<'a> {
    id: &'a str,
    data: &'a Map<String, Value>,
}

pub(in crate::services::project) fn registered_mission_rows(
    session: &ProjectSession,
) -> AppResult<Vec<RegisteredCsvEntityRow<'_>>> {
    let table = session
        .csv_tables
        .get(MISSION_LIST_TABLE_KEY)
        .ok_or_else(|| {
            AppError::message(
                "table.unknown",
                format!("unknown table: {MISSION_LIST_TABLE_KEY}"),
            )
        })?;
    Ok(registered_entity_rows(
        loaded_csv_rows(table, MISSION_LIST_TABLE_KEY)?,
        EntityKind::Mission,
    )
    .collect())
}

fn registered_entity_rows(
    rows: &[SessionCsvRow],
    kind: EntityKind,
) -> impl Iterator<Item = RegisteredCsvEntityRow<'_>> {
    let column = if kind == EntityKind::Mission {
        "mission"
    } else {
        "id"
    };
    rows.iter()
        .filter(|row| !row.is_comment)
        .filter_map(move |row| {
            let id = row.data.get(column)?.as_str()?;
            if !csv_id_active(kind, id) {
                return None;
            }
            let id = if kind == EntityKind::Mission {
                id.trim()
            } else {
                id
            };
            (!id.is_empty()).then_some(RegisteredCsvEntityRow {
                id,
                data: &row.data,
            })
        })
}

fn registered_spec_data(
    spec: Option<&LoadedSpecRecord>,
    row: Option<&Map<String, Value>>,
) -> Value {
    Value::Object(Map::from_iter([
        (
            "spec".into(),
            spec.map(|record| record.data.clone())
                .unwrap_or_else(|| Value::Object(Map::new())),
        ),
        (
            "csvRow".into(),
            Value::Object(row.cloned().unwrap_or_default()),
        ),
    ]))
}

fn registered_spec_detail(
    session: &ProjectSession,
    kind: EntityKind,
    table: CsvTableKey,
    id: &str,
) -> AppResult<Option<Value>> {
    let records = session
        .spec_records(kind)
        .expect("registered file-backed entity");
    let spec = records.get(id);
    let row = registered_entity_rows(loaded_registered_csv_rows(session, table)?, kind)
        .find(|row| row.id == id)
        .map(|row| row.data);
    Ok((spec.is_some() || row.is_some()).then(|| registered_spec_data(spec, row)))
}

fn registered_spec_list(
    session: &ProjectSession,
    kind: EntityKind,
    table: CsvTableKey,
) -> AppResult<Vec<EntityListEntry>> {
    let specs = session
        .spec_records(kind)
        .expect("registered file-backed entity");
    let mut registered = BTreeSet::new();
    let mut entries = Vec::new();
    // Keep registration order and duplicates, then append physical specifications with no active registration.
    for row in registered_entity_rows(loaded_registered_csv_rows(session, table)?, kind) {
        registered.insert(row.id);
        entries.push(entity_list_entry(
            kind,
            row.id,
            registered_spec_data(specs.get(row.id), Some(row.data)),
        ));
    }
    for (id, spec) in specs {
        if !registered.contains(id.as_str()) {
            entries.push(entity_list_entry(
                kind,
                id,
                registered_spec_data(Some(spec), None),
            ));
        }
    }
    Ok(entries)
}

fn build_mission_entity(session: &mut ProjectSession, id: &str) -> AppResult<Option<Value>> {
    let Some(row) = registered_mission_rows(session)?
        .into_iter()
        .find(|row| row.id == id)
        .map(|row| row.data.clone())
    else {
        return Ok(None);
    };
    let clean = entity_identity::validate_entity_id(id, "无效战役 ID")?;
    let dir = Path::new(&session.manifest.mod_root)
        .join("data/missions")
        .join(clean);
    let descriptor_path = dir.join("descriptor.json");
    let mut sources = SourceReader::new(Path::new(&session.manifest.mod_root))?;
    let descriptor = if descriptor_path.exists() {
        sources.json(&descriptor_path)?
    } else {
        Value::Object(Map::new())
    };
    let text_path = dir.join("mission_text.txt");
    let text = if text_path.exists() {
        let (version, bytes) = io::read_versioned_bytes(&text_path)?;
        let text = io::decode_text(&text_path, &bytes)?;
        sources.versions.insert(sources.key(&text_path), version);
        text
    } else {
        String::new()
    };
    let mut data = Map::new();
    data.insert("list".to_string(), Value::Object(row));
    data.insert("descriptor".to_string(), descriptor);
    data.insert("text".to_string(), Value::String(text));
    data.insert(
        "relPath".to_string(),
        Value::String(format!("data/missions/{clean}")),
    );
    capture_changed_versions(&mut sources, &[&format!("data/missions/{clean}")])?;
    Arc::make_mut(&mut session.documents).extend(sources.documents());
    Arc::make_mut(&mut session.source_versions).extend(sources.versions);
    Ok(Some(Value::Object(data)))
}

pub(in crate::services::project) enum EntityRefresh {
    Specs {
        kind: EntityKind,
        records: BTreeMap<String, LoadedSpecRecord>,
    },
    Variant {
        files: Vec<VariantFile>,
        warnings: Vec<GameScanWarning>,
    },
    Skin {
        files: Vec<SkinFile>,
        warnings: Vec<GameScanWarning>,
    },
    Faction {
        files: BTreeMap<String, LoadedSpecRecord>,
        tags: HashMap<String, String>,
    },
    Mission(usize),
}

impl EntityRefresh {
    pub fn update_summary(&self, summary: &mut EntitySummaries) {
        match self {
            Self::Specs { kind, records } => match kind {
                EntityKind::Ship => summary.ships = records.len(),
                EntityKind::Weapon => summary.weapons = records.len(),
                EntityKind::Projectile => summary.projectiles = records.len(),
                EntityKind::System => summary.systems = records.len(),
                EntityKind::Skill => summary.skills = records.len(),
                _ => unreachable!("spec refresh kinds have a record map"),
            },
            Self::Variant { files, .. } => summary.variants = files.len(),
            Self::Skin { files, .. } => summary.skins = files.len(),
            Self::Faction { files, .. } => summary.factions = files.len(),
            Self::Mission(count) => summary.missions = *count,
        }
    }
    pub fn apply(self, session: &mut ProjectSession) {
        self.update_summary(&mut session.manifest.entity_summaries);
        match self {
            Self::Specs { kind, records } => match kind {
                EntityKind::Ship => session.ship_files = records.into(),
                EntityKind::Weapon => session.weapon_specs = records.into(),
                EntityKind::Projectile => session.projectile_specs = records.into(),
                EntityKind::System => session.system_files = records.into(),
                EntityKind::Skill => session.skill_files = records.into(),
                _ => unreachable!("spec refresh kinds have a record map"),
            },
            Self::Variant { files, warnings } => {
                session.variant_files = files.into();
                session.variant_warnings = warnings;
            }
            Self::Skin { files, warnings } => {
                session.skin_files = files.into();
                session.skin_warnings = warnings;
            }
            Self::Faction { files, tags } => {
                session.faction_files = files.into();
                session.faction_blueprint_tags = tags;
            }
            Self::Mission(_) => {}
        }
    }
}

fn refresh_spec_records(
    session: &ProjectSession,
    kind: EntityKind,
    directories: &[&str],
    extension: &str,
    id_field: &str,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    Ok(EntityRefresh::Specs {
        kind,
        records: documents::refresh_spec_records_from(
            sources,
            directories,
            extension,
            id_field,
            ResourceSource::Mod,
            session
                .spec_records(kind)
                .expect("registered specification kind"),
        )?,
    })
}
fn refresh_ship(session: &ProjectSession, sources: &mut SourceReader) -> AppResult<EntityRefresh> {
    refresh_spec_records(
        session,
        EntityKind::Ship,
        SHIP_SPEC_DEFINITION.source_dirs(),
        "ship",
        "hullId",
        sources,
    )
}
fn refresh_weapon(
    session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    refresh_spec_records(
        session,
        EntityKind::Weapon,
        WEAPON_SPEC_DEFINITION.source_dirs(),
        "wpn",
        "id",
        sources,
    )
}
fn refresh_projectile(
    session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    let core = session
        .manifest
        .starsector_root
        .as_deref()
        .map(core::load_core_projectile_specs)
        .transpose()?;
    let records = projectiles::load_projectile_specs_from(sources, core.as_deref())?;
    Ok(EntityRefresh::Specs {
        kind: EntityKind::Projectile,
        records,
    })
}
fn refresh_system(
    session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    refresh_spec_records(
        session,
        EntityKind::System,
        SYSTEM_SPEC_DEFINITION.source_dirs(),
        "system",
        "id",
        sources,
    )
}
fn refresh_skill(session: &ProjectSession, sources: &mut SourceReader) -> AppResult<EntityRefresh> {
    refresh_spec_records(
        session,
        EntityKind::Skill,
        SKILL_SPEC_DEFINITION.source_dirs(),
        "skill",
        "id",
        sources,
    )
}
fn refresh_faction(
    _session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    let files = documents::load_faction_files_from(sources, ResourceSource::Mod)?;
    let tags = factions::faction_blueprint_tags(&files);
    Ok(EntityRefresh::Faction { files, tags })
}
fn refresh_mission(
    _session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    Ok(EntityRefresh::Mission(sources.count(
        &sources.path(MISSION_LIST_REL_PATH)?,
        "mission",
        |id| csv_id_active(EntityKind::Mission, id),
    )?))
}
fn refresh_variant(
    session: &ProjectSession,
    sources: &mut SourceReader,
) -> AppResult<EntityRefresh> {
    let (files, warnings) = refresh_variant_files_from(sources, &session.variant_files)?;
    Ok(EntityRefresh::Variant { files, warnings })
}
fn refresh_skin(session: &ProjectSession, sources: &mut SourceReader) -> AppResult<EntityRefresh> {
    let (files, warnings) = refresh_skin_files_from(sources, &session.skin_files)?;
    Ok(EntityRefresh::Skin { files, warnings })
}

pub(in crate::services::project) fn source_option_origin_scopes(
    definition: &ProjectEntityDefinition,
) -> impl Iterator<Item = String> + '_ {
    // Hulls supply variant labels and sprites. The variant definition still owns the available IDs.
    let variants =
        matches!(definition.kind, EntityKind::Ship | EntityKind::Skin).then_some(VARIANT_ID_SOURCE);
    definition
        .source_options
        .iter()
        .copied()
        .chain(variants)
        .flat_map(|source| [source.to_string(), format!("csv:{source}")])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr;

    #[test]
    fn registered_rows_apply_loader_skips_without_removing_physical_rows() {
        let rows = ["#archived", "active"].map(|id| SessionCsvRow {
            row_key: id.into(),
            data: Arc::new(
                [
                    ("id".into(), Value::String(id.into())),
                    ("mission".into(), Value::String(id.into())),
                ]
                .into_iter()
                .collect(),
            ),
            is_comment: false,
            source_row: None,
        });
        for kind in [EntityKind::Skill, EntityKind::Mission] {
            let active = registered_entity_rows(&rows, kind).collect::<Vec<_>>();
            assert_eq!(active.len(), 1);
            assert_eq!(active[0].id, "active");
            assert!(ptr::eq(active[0].data, rows[1].data.as_ref()));
        }
        assert_eq!(registered_entity_rows(&rows, EntityKind::Weapon).count(), 2);
        assert_eq!(rows[0].data["id"], "#archived");
    }

    #[test]
    fn faction_source_option_scopes_include_fighter_tags() {
        let definition = entity_definition(EntityKind::Faction).unwrap();
        let scopes = source_option_origin_scopes(definition).collect::<Vec<_>>();

        assert!(scopes.contains(&"factions.id".to_string()));
        assert!(scopes.contains(&"csv:factions.id".to_string()));
        assert!(scopes.contains(&"wings.tags".to_string()));
        assert!(scopes.contains(&"csv:wings.tags".to_string()));
    }
}
