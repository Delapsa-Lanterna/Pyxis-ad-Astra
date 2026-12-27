use super::super::definitions::entity_definitions::entity_definition;
use super::super::model::{self, MISSION_LIST_TABLE_KEY, ProjectSession};
use super::super::session::{csv_tables, lock_ready_session, session_handle};
use super::csv_validation::business_id;
use super::entity_presentation::EntityPresentation;
use super::entity_targets;
use super::json_layers::JsonLayerBatch;
use crate::domain::{entity_definitions, json_composition};
use crate::errors::{AppError, AppResult};
use crate::models::file_content::JsonFileContent;
use crate::models::{
    CsvTableKey, EntityData, EntityKind, EntityLocationEntry, EntityLocationTarget, ResourceSource,
};
use crate::services::project::sources::core;
use serde_json::Value;
use std::collections::BTreeMap;

fn document(session: &ProjectSession, kind: EntityKind, id: &str) -> Option<JsonFileContent> {
    if let Some(record) = session
        .spec_records(kind)
        .and_then(|records| records.get(id))
    {
        return Some(JsonFileContent::from(record.document.as_ref()));
    }
    let local = match kind {
        EntityKind::Variant => session
            .variant_files
            .iter()
            .find(|file| file.variant_id == id)
            .and_then(|file| session.documents.get(&file.rel_path))
            .map(|source| JsonFileContent::from(source.as_ref())),
        EntityKind::Skin => session
            .skin_files
            .iter()
            .find(|file| file.skin_hull_id == id)
            .and_then(|file| session.documents.get(&file.rel_path))
            .map(|source| JsonFileContent::from(source.as_ref())),
        EntityKind::Mission => session
            .documents
            .get(&format!("data/missions/{id}/descriptor.json"))
            .map(|source| JsonFileContent::from(source.as_ref())),
        _ => None,
    };
    local.or_else(|| {
        session
            .reference_spec(kind, id)
            .map(|record| JsonFileContent::from(record.document.as_ref()))
    })
}
pub fn query_entity(session_id: &str, kind: EntityKind, id: &str) -> AppResult<Option<EntityData>> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let definition = entity_definition(kind)?;
    (definition.prepare)(&mut session)?;
    let targets = entity_targets::prepare_entity_targets(&mut session, kind)?;
    let target = targets.describe(&session, id);
    let reference = target
        .target
        .source
        .as_ref()
        .filter(|source| source.source == ResourceSource::Reference)
        .and_then(|source| source.reference.as_deref());
    let data = if let Some(reference) = reference {
        session
            .references
            .iter()
            .find(|view| view.identity == *reference)
            .expect("registered reference source")
            .read(|session| {
                (definition.prepare)(session)?;
                (definition.detail)(session, id)
            })?
    } else {
        (definition.detail)(&mut session, id)?
    };
    let Some(data) = data else {
        return Ok(None);
    };
    let (composition, resource_refs) =
        EntityPresentation::new(&session).read(&target.target, &data, false)?;
    let document = document(&session, kind, id);
    entity_targets::remember_edit_targets(&mut session, [&target.target].into_iter());
    Ok(Some(EntityData {
        kind,
        id: id.to_owned(),
        target: target.target,
        base_versions: target.base_versions,
        data,
        document,
        composition,
        resource_refs,
    }))
}
/// List lightweight local identities without resolving editor targets, documents or images.
pub fn query_entity_locations(session_id: &str) -> AppResult<Vec<EntityLocationEntry>> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let mut entries = Vec::new();
    for spec in model::csv_table_specs() {
        let table = spec.key;
        if table == CsvTableKey::CorvusSpawnpoints
            || !session.manifest.table_summaries[&table].available
        {
            continue;
        }
        csv_tables::ensure_registered_table_rows(&mut session, table)?;
        for row in csv_tables::loaded_registered_csv_rows(&session, table)? {
            let Some(id) = business_id(table, row.is_comment, &row.data) else {
                continue;
            };
            entries.push(EntityLocationEntry {
                id: id.to_owned(),
                name: model::string_from_row(&row.data, "name").unwrap_or_default(),
                target: EntityLocationTarget::Table {
                    table,
                    row_key: row.row_key.clone(),
                },
            });
        }
    }
    for file in session.variant_files.iter() {
        entries.push(EntityLocationEntry {
            id: file.variant_id.clone(),
            name: model::string_field(&file.data, "displayName").unwrap_or_default(),
            target: EntityLocationTarget::Variant,
        });
    }
    for file in session.skin_files.iter() {
        entries.push(EntityLocationEntry {
            id: file.skin_hull_id.clone(),
            name: model::string_field(&file.data, "hullName").unwrap_or_default(),
            target: EntityLocationTarget::Skin,
        });
    }
    for (id, file) in session.faction_files.iter() {
        entries.push(EntityLocationEntry {
            id: id.clone(),
            name: model::string_field(&file.data, "displayName").unwrap_or_default(),
            target: EntityLocationTarget::Faction,
        });
    }
    for (id, file) in session.projectile_specs.iter() {
        if file.location.source == ResourceSource::Mod {
            entries.push(EntityLocationEntry {
                id: id.clone(),
                name: String::new(),
                target: EntityLocationTarget::Projectile,
            });
        }
    }
    if session.manifest.entity_summaries.missions > 0 {
        csv_tables::ensure_session_table_rows(&mut session, MISSION_LIST_TABLE_KEY)?;
        let table = csv_tables::session_table(&session, MISSION_LIST_TABLE_KEY)?;
        for row in csv_tables::loaded_csv_rows(table, MISSION_LIST_TABLE_KEY)? {
            if row.is_comment {
                continue;
            }
            if let Some(id) = row.data.get("mission").and_then(Value::as_str)
                && entity_definitions::csv_id_active(EntityKind::Mission, id)
                && !id.trim().is_empty()
            {
                entries.push(EntityLocationEntry {
                    id: id.trim().to_owned(),
                    name: model::string_from_row(&row.data, "name").unwrap_or_default(),
                    target: EntityLocationTarget::Mission,
                });
            }
        }
    }
    Ok(entries)
}

pub fn query_entity_list(session_id: &str, kind: EntityKind) -> AppResult<Vec<EntityData>> {
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let definition = entity_definition(kind)?;
    (definition.prepare)(&mut session)?;
    let entries = (definition.list)(&mut session)?;
    let targets = entity_targets::prepare_entity_targets(&mut session, kind)?;
    let mut records = Vec::with_capacity(entries.len());
    let mut presentation = EntityPresentation::new(&session);
    for entry in entries {
        let target = targets.describe(&session, &entry.id);
        let (composition, resource_refs) = presentation.read(&target.target, &entry.data, true)?;
        records.push(EntityData {
            kind,
            id: entry.id,
            target: target.target,
            base_versions: target.base_versions,
            data: entry.data,
            document: None,
            composition,
            resource_refs,
        });
    }
    if matches!(
        kind,
        EntityKind::Variant | EntityKind::Skin | EntityKind::Faction | EntityKind::Mission
    ) {
        entity_targets::remember_edit_targets(
            &mut session,
            records.iter().map(|entry| &entry.target),
        );
    }
    Ok(records)
}

pub(super) fn visit_local_specs(
    session: &ProjectSession,
    kind: EntityKind,
    mut visit: impl FnMut(&str, &str, &Value),
) {
    if let Some(records) = session.spec_records(kind) {
        for (id, file) in records {
            if file.location.source == ResourceSource::Mod {
                visit(id, &file.location.rel_path, &file.data);
            }
        }
    } else if kind == EntityKind::Variant {
        for file in session.variant_files.iter() {
            visit(&file.variant_id, &file.rel_path, &file.data);
        }
    } else if kind == EntityKind::Skin {
        for file in session.skin_files.iter() {
            visit(&file.skin_hull_id, &file.rel_path, &file.data);
        }
    }
}

pub(super) fn visit_core_specs(
    root: &str,
    kind: EntityKind,
    mut visit: impl FnMut(&str, &str, &Value),
) -> AppResult<()> {
    let files = match kind {
        EntityKind::Variant => {
            for file in core::load_core_variant_files(root)?.iter() {
                visit(&file.variant_id, &file.rel_path, &file.data);
            }
            return Ok(());
        }
        EntityKind::Skin => {
            for file in core::load_core_skin_files(root)?.iter() {
                visit(&file.skin_hull_id, &file.rel_path, &file.data);
            }
            return Ok(());
        }
        EntityKind::Mission => return Ok(()),
        EntityKind::Ship => core::load_core_ship_files(root)?,
        EntityKind::Weapon => core::load_core_weapon_specs(root)?,
        EntityKind::Projectile => core::load_core_projectile_specs(root)?,
        EntityKind::System => core::load_core_system_files(root)?,
        EntityKind::Skill => core::load_core_skill_files(root)?,
        EntityKind::Faction => core::load_core_faction_files(root)?,
    };
    for (id, file) in files.iter() {
        visit(id, &file.location.rel_path, &file.data);
    }
    Ok(())
}

/// Returns physical spec identities across the session's authorized sources.
pub(in crate::services::project) fn entity_spec_paths(
    session: &ProjectSession,
    kind: EntityKind,
) -> AppResult<BTreeMap<String, String>> {
    let mut available = inherited_spec_paths(session, kind)?;
    add_local_paths(session, kind, &mut available);
    Ok(available)
}

fn add_local_paths(
    session: &ProjectSession,
    kind: EntityKind,
    available: &mut BTreeMap<String, String>,
) {
    visit_local_specs(session, kind, |id, path, _| {
        if entity_definitions::csv_id_active(kind, id) {
            available.insert(id.to_owned(), path.to_owned());
        }
    });
}

/// Lower-priority identities remain visible when a local document moves or disappears.
pub(in crate::services::project) fn inherited_spec_paths(
    session: &ProjectSession,
    kind: EntityKind,
) -> AppResult<BTreeMap<String, String>> {
    inherited_paths(
        session,
        kind,
        session.references.iter().map(|source| &source.session),
    )
}

/// Composed validation and a deleted file's fallback must select an eligible path
/// before reading layers. A later Mod may have the same ID at an unrelated path.
pub(in crate::services::project) fn inherited_composable_paths(
    session: &ProjectSession,
    kind: EntityKind,
) -> AppResult<BTreeMap<String, String>> {
    let references = session
        .preceding_references()?
        .map(|source| &source.session)
        .collect::<Vec<_>>();
    inherited_paths(session, kind, references.into_iter())
}

fn inherited_paths<'a>(
    session: &ProjectSession,
    kind: EntityKind,
    references: impl DoubleEndedIterator<Item = &'a ProjectSession>,
) -> AppResult<BTreeMap<String, String>> {
    let mut available = BTreeMap::new();
    let mut remember = |id: &str, path: &str, _: &Value| {
        available.insert(id.to_owned(), path.to_owned());
    };
    if let Some(root) = &session.manifest.starsector_root {
        visit_core_specs(root, kind, &mut remember)?;
    }
    for reference in references.rev() {
        visit_local_specs(reference, kind, &mut remember);
    }
    available.retain(|id, _| entity_definitions::csv_id_active(kind, id));
    Ok(available)
}

/// Resolves physical documents against the same ordered layers for queries and staged checks.
/// The index belongs to this immutable snapshot and may be reused across a whole dependency walk.
pub(in crate::services::project) struct EffectiveSpecs<'a> {
    session: &'a ProjectSession,
    kind: EntityKind,
    pub paths: BTreeMap<String, String>,
    indexed: BTreeMap<&'a str, &'a Value>,
    layers: JsonLayerBatch,
}

impl<'a> EffectiveSpecs<'a> {
    pub fn new(session: &'a ProjectSession, kind: EntityKind) -> AppResult<Self> {
        let indexed = match kind {
            EntityKind::Variant => session
                .variant_files
                .iter()
                .map(|file| (file.variant_id.as_str(), &file.data))
                .collect(),
            EntityKind::Skin => session
                .skin_files
                .iter()
                .map(|file| (file.skin_hull_id.as_str(), &file.data))
                .collect(),
            _ => BTreeMap::new(),
        };
        let mut paths = inherited_composable_paths(session, kind)?;
        add_local_paths(session, kind, &mut paths);
        Ok(Self {
            session,
            kind,
            paths,
            indexed,
            layers: JsonLayerBatch::new(session)?,
        })
    }

    pub fn read(&mut self, id: &str) -> AppResult<Option<Value>> {
        // Registration alone does not establish a physical document.
        let Some(relative) = self.paths.get(id) else {
            return Ok(None);
        };
        let local = self
            .session
            .spec_records(self.kind)
            .and_then(|records| records.get(id))
            .filter(|record| record.location.source == ResourceSource::Mod)
            .map(|record| &record.data)
            .or_else(|| self.indexed.get(id).copied());
        let mut composition = self.layers.read(relative)?;
        if local.is_none() && composition.layers.is_empty() {
            return Ok(None);
        }
        composition.replace &= local.is_some();
        let empty = Value::Object(Default::default());
        json_composition::compose_game_json(&composition, local.unwrap_or(&empty)).map(Some)
    }
}

pub(in crate::services::project) fn query_entity_specs(
    session_id: &str,
    kind: EntityKind,
    ids: &[String],
) -> AppResult<Vec<Option<Value>>> {
    let handle = session_handle(session_id)?;
    // Project data and source records are shared immutable snapshots. Keep navigation free while composing a large table.
    let session = lock_ready_session(&handle)?.clone();
    let mut specs = EffectiveSpecs::new(&session, kind)?;
    let result = ids
        .iter()
        .map(|id| specs.read(id))
        .collect::<AppResult<Vec<_>>>()?;
    let active = session_handle(session_id)?;
    let current = lock_ready_session(&active)?;
    if (!session.references.is_empty() || !current.references.is_empty())
        && session.reference_revision != current.reference_revision
        || session.source_versions != current.source_versions
    {
        return Err(AppError::message(
            "reference.changed",
            "引用来源已变化，请刷新来源",
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use crate::services::project_sync::release_project_session;
    use std::sync::Arc;

    use super::super::super::definitions::entity_definitions::registered_mission_rows;
    use super::super::super::session::open_project_session_traced;
    use super::*;
    #[cfg(test)]
    use crate::io::faction_index;
    use crate::io::write_utf8_no_bom;
    #[cfg(test)]
    use crate::models::{EntityLinkedRecord, EntitySummaries, ProjectManifest};
    #[cfg(test)]
    use crate::services::project::model::{ProjectSession, SessionCsvTable};
    #[cfg(test)]
    use crate::services::project::performance::PerformanceTrace;
    use crate::services::project::test_support::project_workspace;
    use crate::test_support::work_counts;
    use serde_json::{Map, Value, json};
    use std::collections::BTreeMap;
    #[cfg(test)]
    use std::collections::HashMap;
    #[cfg(test)]
    use std::fs;

    #[test]
    fn literal_registration_keeps_desktop_locations_details_and_rows_consistent() {
        let root = project_workspace("weapon_exact_registration");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        fs::write(
            root.join("data/weapons/weapon_data.csv"),
            "id,name\n gun ,Spaced\ngun,Exact\n  ,Blank\n",
        )
        .unwrap();
        fs::write(root.join("data/weapons/gun.wpn"), "{id:'gun'}").unwrap();
        let session = open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("project.openSession"),
        )
        .unwrap()
        .session_id;
        let rows = query_entity_locations(&session).unwrap();
        let list = query_entity_list(&session, EntityKind::Weapon).unwrap();
        let entity = query_entity(&session, EntityKind::Weapon, "gun")
            .unwrap()
            .unwrap();
        release_project_session(&session).unwrap();
        root.close().unwrap();
        for (index, id) in [" gun ", "gun", "  "].iter().enumerate() {
            assert_eq!(&rows[index].id, id);
            assert_eq!(&list[index].id, id);
            assert_eq!(list[index].data["spec"]["id"] == "gun", *id == "gun");
        }
        assert_eq!(entity.data["csvRow"]["name"], "Exact");
        assert_eq!(entity.target, list[1].target);
    }

    #[test]
    fn location_catalog_resolves_only_local_business_identities() {
        let root = project_workspace("entity_catalog");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(root.join("data/campaign")).unwrap();
        fs::create_dir_all(root.join("data/missions")).unwrap();
        fs::write(
            root.join("data/hulls/ship_data.csv"),
            "id,name\nship_a,Sample\n#comment,Comment\n,Blank\nship_a,Duplicate\n",
        )
        .unwrap();
        fs::write(
            root.join("data/campaign/sim_opponents.csv"),
            "variant id\nopponent\n",
        )
        .unwrap();
        fs::write(
            root.join("data/missions/mission_list.csv"),
            "mission,name\nexample,Example\n",
        )
        .unwrap();
        let manifest = open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("project.openSession"),
        )
        .unwrap();
        let read =
            || serde_json::to_value(query_entity_locations(&manifest.session_id).unwrap()).unwrap();
        let first = read();
        assert_eq!(read(), first);
        let entries = first.as_array().unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0]["table"], "ships");
        assert_eq!(entries[0]["name"], "Sample");
        assert_eq!(entries[0]["id"], "ship_a");
        assert_ne!(entries[0]["rowKey"], entries[1]["rowKey"]);
        assert_eq!(entries[2]["id"], "opponent");
        assert_eq!(entries[3]["kind"], "mission");
        assert_eq!(entries[3]["name"], "Example");
        release_project_session(&manifest.session_id).unwrap();
        assert!(query_entity_locations(&manifest.session_id).is_err());
        root.close().unwrap();
    }

    #[test]
    fn variant_listing_shares_layer_roots_and_replaces_only_matching_targets() {
        let work = project_workspace("variant_layer_list");
        let local = work.join("mods/local");
        let core = work.join("starsector-core");
        let directory = core.join("data/variants");
        fs::create_dir_all(local.join("data/variants")).unwrap();
        fs::create_dir_all(local.join("data/hulls")).unwrap();
        fs::create_dir_all(&core).unwrap();
        fs::write(
            local.join("data/hulls/sample.ship"),
            r#"{hullId:"sample",spriteName:"graphics/sample.png"}"#,
        )
        .unwrap();
        for index in 0..48 {
            fs::write(
                local.join(format!("data/variants/loadout_{index}.variant")),
                json!({"variantId":format!("loadout_{index}"),"hullId":"sample"}).to_string(),
            )
            .unwrap();
        }
        let manifest = open_project_session_traced(
            &local,
            Some(&work),
            &mut PerformanceTrace::new("variant.list"),
        )
        .unwrap();
        let id = &manifest.session_id;
        let ship = query_entity(id, EntityKind::Ship, "sample")
            .unwrap()
            .unwrap();
        let before = work_counts::count("layer-directory", &directory);
        for round in 1..=2 {
            let list = query_entity_list(id, EntityKind::Variant).unwrap();
            assert_eq!(list.len(), 48);
            assert_eq!(
                work_counts::count("layer-directory", &directory) - before,
                round
            );
            let handle = session_handle(id).unwrap();
            let session = lock_ready_session(&handle).unwrap();
            assert_eq!(session.loaded_edit_targets.len(), 49);
            assert_eq!(session.loaded_edit_targets[0], ship.target);
            for (record, target) in list.iter().zip(&session.loaded_edit_targets[1..]) {
                assert_eq!(record.target, *target);
                assert_eq!(
                    record.resource_refs["sprite"].rel_path,
                    "graphics/sample.png"
                );
            }
        }
        release_project_session(id).unwrap();
        work.close().unwrap();
    }
    #[test]
    fn faction_list_prepares_one_index_and_matches_loaded_nested_targets() {
        let root = project_workspace("faction_list_target_projection");
        fs::create_dir_all(root.join("data/world/factions/nested")).unwrap();
        write_utf8_no_bom(&root.join("data/world/factions/factions.csv"),
                "faction,file,custom\r\nalias,data/world/factions/nested/one.faction,kept\r\ntwo,data/world/factions/two.faction,other\r\n").unwrap();
        write_utf8_no_bom(
            &root.join("data/world/factions/nested/one.faction"),
            r#"{"id":"one","displayName":"One"}"#,
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/world/factions/two.faction"),
            r#"{"id":"two","displayName":"Two"}"#,
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        faction_index::take_faction_index_reads();
        let list = query_entity_list(&manifest.session_id, EntityKind::Faction).unwrap();
        assert_eq!(faction_index::take_faction_index_reads(), 1);
        assert_eq!(list.len(), 2);
        for record in &list {
            let detail = query_entity(&manifest.session_id, EntityKind::Faction, &record.id)
                .unwrap()
                .unwrap();
            assert_eq!(record.target, detail.target);
            assert_eq!(record.base_versions, detail.base_versions);
        }
        assert_eq!(
            list[0].target.write.rel_path,
            "data/world/factions/nested/one.faction"
        );
        assert!(matches!(
            &list[0].target.linked_record,
            Some(EntityLinkedRecord::Index { row_index: 0, .. })
        ));
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn mission_entity_query_returns_index_descriptor_text_and_icon_ref() {
        let root = project_workspace("mission_entity_query");
        fs::create_dir_all(root.join("data/missions/demo")).unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/mission_list.csv"),
            "mission,name\r\ndemo,Demo Mission\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/demo/descriptor.json"),
            r#"{"title":"Demo","icon":"icon.png"}"#,
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/demo/mission_text.txt"),
            "mission text",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let list = query_entity_list(&manifest.session_id, EntityKind::Mission).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Mission, "demo")
            .unwrap()
            .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "demo");
        assert_eq!(entity.data["list"]["mission"], "demo");
        assert_eq!(entity.data["descriptor"]["title"], "Demo");
        assert_eq!(entity.data["text"], "mission text");
        assert_eq!(
            entity
                .resource_refs
                .get("icon")
                .map(|resource| resource.rel_path.as_str()),
            Some("data/missions/demo/icon.png")
        );
        root.close().unwrap();
    }

    #[test]
    fn mission_entity_query_returns_none_for_unregistered_mission() {
        let root = project_workspace("mission_entity_missing");
        fs::create_dir_all(root.join("data/missions/demo")).unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/mission_list.csv"),
            "mission,name\r\ndemo,Demo Mission\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Mission, "missing").unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert!(entity.is_none());
        root.close().unwrap();
    }

    #[test]
    fn mission_list_icon_descriptor_errors_are_not_hidden() {
        let root = project_workspace("mission_list_icon_descriptor_error");
        fs::create_dir_all(root.join("data/missions/demo")).unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/mission_list.csv"),
            "mission,name\r\ndemo,Demo Mission\r\n",
        )
        .unwrap();
        write_utf8_no_bom(&root.join("data/missions/demo/descriptor.json"), "{").unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let error = query_entity_list(&manifest.session_id, EntityKind::Mission)
            .unwrap_err()
            .to_string();

        let _ = release_project_session(&manifest.session_id);
        assert!(error.contains("descriptor.json"));
        root.close().unwrap();
    }

    #[test]
    fn registered_mission_rows_requires_loaded_csv_rows() {
        let mut csv_tables = BTreeMap::new();
        csv_tables.insert(
            MISSION_LIST_TABLE_KEY.to_string(),
            SessionCsvTable {
                missing_baseline: false,
                row_index: None,
                header: vec!["mission".to_string()],
                path: "data/missions/mission_list.csv".to_string(),
                rows: None,
                next_row_seq: 0,
                source: None,
            },
        );
        let session = ProjectSession {
            documents: Default::default(),
            reference_revision: 0,
            references: Vec::new(),
            loaded_edit_targets: Vec::new(),
            content_pending: false,
            source_versions: Default::default(),
            source_scopes: Default::default(),
            source_stamps: Default::default(),
            manifest: ProjectManifest {
                base_versions: Vec::new(),
                session_id: "test".to_string(),
                mod_root: "mod".to_string(),
                starsector_root: None,
                core_available: false,
                associated_spec_tables: Vec::new(),
                mod_info: Some(Value::Object(Map::new())),
                table_summaries: BTreeMap::new(),
                table_entity_summaries: BTreeMap::new(),
                entity_summaries: EntitySummaries::default(),
                warnings: Vec::new(),
            },
            faction_files: Default::default(),
            faction_blueprint_tags: HashMap::new(),
            csv_tables: csv_tables
                .into_iter()
                .map(|(key, table)| (key, Arc::new(table)))
                .collect(),
            ship_files: Default::default(),
            variant_files: Default::default(),
            skin_files: Default::default(),
            variant_warnings: Vec::new(),
            skin_warnings: Vec::new(),
            weapon_specs: Default::default(),
            projectile_specs: Default::default(),
            system_files: Default::default(),
            skill_files: Default::default(),
        };

        let error = registered_mission_rows(&session).unwrap_err().to_string();

        assert!(error.contains("CSV rows are not loaded: missions"));
    }

    #[test]
    fn mission_entity_list_registers_only_rows_with_a_mission_id() {
        let root = project_workspace("mission_entity_rows_with_mission_id");
        fs::create_dir_all(root.join("data/missions")).unwrap();
        write_utf8_no_bom(
            &root.join("data/missions/mission_list.csv"),
            "mission,name\r\n,Auxiliary row\r\ndemo,Demo Mission\r\n#comment,\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entities = query_entity_list(&manifest.session_id, EntityKind::Mission).unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entities.len(), 1);
        assert_eq!(entities[0].id, "demo");
        root.close().unwrap();
    }

    #[test]
    fn weapon_entity_query_returns_spec_and_csv_row() {
        let root = project_workspace("weapon_entity_query");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/weapon_data.csv"),
            "id,type,range,beam speed\r\ndemo_weapon,ENERGY,700,1200\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/demo_weapon.wpn"),
            r#"{"id":"demo_weapon","specClass":"beam","turretSprite":"graphics/weapons/demo.png"}"#,
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Weapon, "demo_weapon")
            .unwrap()
            .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entity.data["spec"]["specClass"], "beam");
        assert_eq!(entity.data["csvRow"]["range"], "700");
        assert_eq!(
            entity
                .resource_refs
                .get("turretSprite")
                .map(|resource| resource.rel_path.as_str()),
            Some("graphics/weapons/demo.png")
        );
        root.close().unwrap();
    }

    #[test]
    fn weapon_entity_query_uses_csv_registration_without_spec() {
        let root = project_workspace("weapon_entity_csv_only");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/weapon_data.csv"),
            "id,type,range,beam speed\r\ndemo_weapon,ENERGY,700,1200\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Weapon, "demo_weapon")
            .unwrap()
            .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entity.data["spec"], Value::Object(Map::new()));
        assert_eq!(entity.data["csvRow"]["range"], "700");
        root.close().unwrap();
    }

    #[test]
    fn weapon_entity_list_includes_local_spec_files() {
        let root = project_workspace("weapon_entity_list_csv_boundary");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/weapon_data.csv"),
            "id,type,range\r\ncsv_weapon,ENERGY,700\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/spec_only.wpn"),
            r#"{"id":"spec_only","specClass":"beam"}"#,
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entities = query_entity_list(&manifest.session_id, EntityKind::Weapon).unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entities.len(), 2);
        assert_eq!(entities[0].id, "csv_weapon");
        assert_eq!(entities[0].data["csvRow"]["range"], "700");
        assert_eq!(entities[0].data["spec"], Value::Object(Map::new()));
        root.close().unwrap();
    }

    #[test]
    fn weapon_entity_list_registers_only_rows_with_an_id() {
        let root = project_workspace("weapon_entity_rows_with_id");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/weapon_data.csv"),
            "id,type,number\r\n,ENERGY,69\r\ndemo_weapon,ENERGY,70\r\n#comment,,\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entities = query_entity_list(&manifest.session_id, EntityKind::Weapon).unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entities.len(), 1);
        assert_eq!(entities[0].id, "demo_weapon");
        root.close().unwrap();
    }

    #[test]
    fn weapon_entity_query_reads_local_spec_without_csv_row() {
        let root = project_workspace("weapon_entity_unregistered_spec");
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/weapon_data.csv"),
            "id,type,range,beam speed\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/weapons/demo_weapon.wpn"),
            r#"{"id":"demo_weapon","specClass":"beam"}"#,
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Weapon, "demo_weapon").unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entity.unwrap().data["spec"]["specClass"], "beam");
        root.close().unwrap();
    }

    #[test]
    fn skill_entity_list_includes_local_spec_files() {
        let root = project_workspace("skill_entity_list_csv_boundary");
        fs::create_dir_all(root.join("data/characters/skills")).unwrap();
        write_utf8_no_bom(
                &root.join("data/characters/skills/skill_data.csv"),
                "id,name,icon\r\nskill_one,Skill One,graphics/icons/skill_one.png\r\n#comment,,\r\n,,\r\n",
            )
            .unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/skill_one.skill"),
            r#"{"id":"skill_one","effect":"demo"}"#,
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/spec_only.skill"),
            r#"{"id":"spec_only"}"#,
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entities = query_entity_list(&manifest.session_id, EntityKind::Skill).unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entities.len(), 2);
        assert_eq!(entities[0].id, "skill_one");
        assert_eq!(entities[0].data["spec"]["effect"], "demo");
        assert_eq!(entities[0].data["csvRow"]["name"], "Skill One");
        assert_eq!(
            entities[0]
                .resource_refs
                .get("icon")
                .map(|resource| resource.rel_path.as_str()),
            Some("graphics/icons/skill_one.png")
        );
        root.close().unwrap();
    }

    #[test]
    fn skill_entity_query_uses_empty_spec_for_registered_skill_without_file() {
        let root = project_workspace("skill_entity_csv_only");
        fs::create_dir_all(root.join("data/characters/skills")).unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/skill_data.csv"),
            "id,name\r\nskill_one,Skill One\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Skill, "skill_one")
            .unwrap()
            .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entity.data["spec"], Value::Object(Map::new()));
        assert_eq!(entity.data["csvRow"]["name"], "Skill One");
        assert!(!entity.resource_refs.contains_key("icon"));
        root.close().unwrap();
    }

    #[test]
    fn skill_entity_query_reads_local_spec_without_csv_row() {
        let root = project_workspace("skill_entity_unregistered");
        fs::create_dir_all(root.join("data/characters/skills")).unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/skill_data.csv"),
            "id,name\r\nskill_one,Skill One\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/missing.skill"),
            r#"{"id":"missing"}"#,
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entity = query_entity(&manifest.session_id, EntityKind::Skill, "missing").unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entity.unwrap().data["spec"]["id"], "missing");
        root.close().unwrap();
    }

    #[test]
    fn skill_entity_list_registers_only_rows_with_an_id() {
        let root = project_workspace("skill_entity_rows_with_id");
        fs::create_dir_all(root.join("data/characters/skills")).unwrap();
        write_utf8_no_bom(
            &root.join("data/characters/skills/skill_data.csv"),
            "id,name\r\n,Auxiliary row\r\nskill_one,Skill One\r\n#comment,\r\n",
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let entities = query_entity_list(&manifest.session_id, EntityKind::Skill).unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(entities.len(), 1);
        assert_eq!(entities[0].id, "skill_one");
        root.close().unwrap();
    }
}
