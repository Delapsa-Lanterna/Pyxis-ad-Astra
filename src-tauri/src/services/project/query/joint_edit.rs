use super::super::model::{ProjectSession, WEAPON_SPRITE_FIELDS, csv_table_spec, string_field};
use super::super::query::entity_targets::{self, EntityTargetIndex};
use super::super::session::{csv_tables, lock_ready_session, session_handle};
use super::json_layers::JsonLayerBatch;
use crate::domain::joint_hull::{JointHullIndex, description_id};
use crate::domain::{
    entity_definitions, entity_identity, joint_edit, json_composition as domain_json_composition,
    variant_modules,
};
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::io::{FsRootBoundary, PathReadBatch, file_version};
use crate::models::file_content::JsonFileContent;
use crate::models::*;
use crate::services::project::model::SessionCsvRow;
use crate::services::project::query::{
    entity_presentation as query_entity_presentation, hull_references,
};
use crate::services::project::resources::entity_references;
use crate::services::project::resources::{resource_identity, table_references};
use crate::services::project::sources::documents::LoadedSpecRecord;
use crate::services::project::sources::{SourceReader, core, documents, project_csv};
use crate::services::project::{ensure_project_session_mod_root, resources, versions};
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::{Map, Value};
use std::borrow::Cow;
#[cfg(test)]
use std::cell::Cell;
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

#[cfg(test)]
#[path = "joint_edit/source_id_tests.rs"]
mod tests;

#[cfg(test)]
thread_local! {
    static JOINT_GRAPH_BUILDS: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
pub(in crate::services::project) fn take_joint_graph_builds() -> usize {
    JOINT_GRAPH_BUILDS.with(|count| count.replace(0))
}

#[cfg(test)]
pub fn query_joint_edit(root: &JointEditRoot) -> AppResult<JointEditSnapshot> {
    query_joint_edit_values(root, None, &[], &[], &BTreeSet::new())
}

/// Rejects path fragments and reserved file names before deriving a fallback target.
/// Missing weapon assignments remain visible to the refit diagnostics.
pub(super) fn validate_source_identifier(id: &str) -> AppResult<()> {
    // A fallback spec always appends its extension. A space before it belongs
    // to the ID. Only the reserved-name check should see the unpadded stem.
    if id.contains(['/', '\\']) || io::invalid_windows_name(id.trim_end_matches(' ')) {
        return Err(AppError::message(
            "joint.invalid_source_id",
            "ID 不能包含路径，也不能使用 Windows 保留的文件名",
        ));
    }
    Ok(())
}

// Reference identities are exact. Only display labels and token lists trim whitespace.
fn reference_id(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)?
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

pub fn query_joint_edit_request(query: &JointEditQuery) -> AppResult<JointEditSnapshot> {
    let _lease = io::acquire_root_write_lock(Path::new(&query.root.mod_root))?;
    let mut root = query.root.clone();
    if let Some(row_key) = &query.row_key {
        ensure_project_session_mod_root(&root.session_id, &root.mod_root)?;
        let table = match root.kind {
            JointEditKind::Ship => CsvTableKey::Ships,
            JointEditKind::Weapon => CsvTableKey::Weapons,
            JointEditKind::Wing => CsvTableKey::Wings,
            JointEditKind::Variant | JointEditKind::Skin => {
                return Err(AppError::message(
                    "joint.row_kind",
                    "请用文件 ID 指定装配或皮肤",
                ));
            }
        };
        let handle = session_handle(&root.session_id)?;
        let mut session = lock_ready_session(&handle)?;
        csv_tables::ensure_registered_table_rows(&mut session, table)?;
        let (_, rows, _) = csv_tables::read_table_snapshot(&session, table)?;
        let row = rows
            .iter()
            .find(|row| row.row_key == *row_key && !row.is_comment)
            .ok_or_else(|| {
                AppError::message("joint.row_changed", "表格中找不到原来的行，请刷新后重试")
            })?;
        root.id = row
            .data
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::message("joint.id_missing", "所选行没有 ID"))?
            .into();
    }
    query_joint_graph(
        &root,
        query.values.as_ref(),
        &query.replace_paths,
        &query.new_sources,
        &BTreeSet::new(),
        &[],
        true,
    )
}

pub(in crate::services::project) fn renamed_variants(
    records: &[JointEditRecord],
    values: &BTreeMap<String, JointValue>,
) -> BTreeSet<String> {
    records
        .iter()
        .filter_map(|record| {
            let JointRecordTarget::Spec { target } = &record.target else {
                return None;
            };
            if target.kind != EntityKind::Variant {
                return None;
            }
            let JointValue::Present(data) = values.get(&record.key)? else {
                return None;
            };
            data.get("variantId")
                .and_then(Value::as_str)
                .filter(|next| !next.is_empty() && *next != target.id)
                .map(|_| target.id.clone())
        })
        .collect()
}

pub(in crate::services::project) fn retained_joint_sources(
    snapshot: &JointEditSnapshot,
) -> AppResult<BTreeMap<String, JointValue>> {
    let mut values = BTreeMap::new();
    for record in &snapshot.records {
        if let Some(source) = &record.source
            && source.source == ResourceSource::Mod
            && !Path::new(&source.path)
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(&source.path))?
        {
            let mut value = record.value.clone();
            if let (Some(document), JointValue::Present(current)) = (&record.document, &mut value) {
                joint_edit::restore_projection(current, &document.content.to_json()?);
            }
            values.insert(record.key.clone(), value);
        }
    }
    Ok(values)
}

pub fn query_variant_catalog(
    root: &JointEditRoot,
    kind: JointVariantCatalogKind,
    source: Option<ResourceSource>,
) -> AppResult<JointVariantCatalogRead> {
    let _lease = io::acquire_root_write_lock(Path::new(&root.mod_root))?;
    ensure_project_session_mod_root(&root.session_id, &root.mod_root)?;
    let handle = session_handle(&root.session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let (reference_settings, damage_icons) = reference_settings(&session)?;
    // A Core batch has its own root. Keep parent path discovery local to this read.
    let _core_paths = session
        .manifest
        .starsector_root
        .as_ref()
        .map(|game| PathReadBatch::new(&Path::new(game).join("starsector-core")));
    let catalog = if matches!(kind, JointVariantCatalogKind::Variants) {
        module_variant_catalog(&mut session, source.expect("module catalog source"))?
    } else {
        variant_catalog(&mut session, kind, damage_icons)?
    };
    let mut root = root.clone();
    root.mod_root.clone_from(&session.manifest.mod_root);
    let core_root = session.manifest.starsector_root.as_ref().map(|root| {
        Path::new(root)
            .join("starsector-core")
            .to_string_lossy()
            .into_owned()
    });
    let reference_mods = session
        .references
        .iter()
        .map(|view| JointCatalogReferenceMod {
            mod_root: view.identity.mod_root.clone(),
            name: view
                .session
                .manifest
                .mod_info
                .as_ref()
                .and_then(|data| string_field(data, "name")),
        })
        .collect();
    Ok(JointVariantCatalogRead {
        root,
        core_root,
        reference_mods,
        reference_settings,
        catalog,
    })
}

pub(in crate::services::project) fn query_joint_edit_values(
    root: &JointEditRoot,
    values: Option<&BTreeMap<String, JointValue>>,
    replace_paths: &[String],
    new_sources: &[JointSourceCreate],
    parent_ids: &BTreeSet<String>,
) -> AppResult<JointEditSnapshot> {
    query_joint_graph(
        root,
        values,
        replace_paths,
        new_sources,
        parent_ids,
        &[],
        false,
    )
}

pub(in crate::services::project) fn query_joint_graph(
    root: &JointEditRoot,
    values: Option<&BTreeMap<String, JointValue>>,
    replace_paths: &[String],
    new_sources: &[JointSourceCreate],
    parent_ids: &BTreeSet<String>,
    previous: &[JointEditRecord],
    desktop: bool,
) -> AppResult<JointEditSnapshot> {
    for source in new_sources {
        if !matches!(
            source.kind,
            EntityKind::Ship | EntityKind::Skin | EntityKind::Variant
        ) {
            return Err(AppError::message(
                "joint.create_kind",
                "这里只能创建船体、皮肤或装配文件",
            ));
        }
        entity_identity::validate_entity_id(&source.id, "要创建的文件 ID 无效")?;
    }
    let _lease = io::acquire_root_write_lock(Path::new(&root.mod_root))?;
    ensure_project_session_mod_root(&root.session_id, &root.mod_root)?;
    let handle = session_handle(&root.session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let mut root = root.clone();
    root.mod_root.clone_from(&session.manifest.mod_root);
    #[cfg(test)]
    JOINT_GRAPH_BUILDS.with(|count| count.set(count.get() + 1));
    let (reference_settings, damage_icons) = reference_settings(&session)?;
    let _core_paths = session
        .manifest
        .starsector_root
        .as_ref()
        .map(|game| PathReadBatch::new(&Path::new(game).join("starsector-core")));
    let mut graph = JointGraph {
        layers: None,
        sources: joint_sources(&session)?,
        session: &mut session,
        records: BTreeMap::new(),
        visiting: BTreeSet::new(),
        tables: BTreeMap::new(),
        targets: BTreeMap::new(),
        core_systems: None,
        core_sources: BTreeMap::new(),
        scope: JointGraphScope::Editing,
        draft_values: values,
        desktop,
        replace_paths,
        bindings: BTreeMap::new(),
        damage_icons,
        new_sources,
    };
    match root.kind {
        JointEditKind::Ship => graph.spec(EntityKind::Ship, &root.id, "root")?,
        JointEditKind::Skin => graph.spec(EntityKind::Skin, &root.id, "root")?,
        JointEditKind::Weapon => graph.spec(EntityKind::Weapon, &root.id, "root")?,
        JointEditKind::Variant => {
            graph.bindings.insert(
                "variant".into(),
                serde_json::to_string(&("spec", EntityKind::Variant, &root.id))?,
            );
            graph.spec(EntityKind::Variant, &root.id, "root")?;
        }
        JointEditKind::Wing => {
            graph.bindings.insert(
                "csv".into(),
                serde_json::to_string(&(
                    "csv",
                    CsvTableKey::Wings,
                    BTreeMap::from([("id", root.id.as_str())]),
                ))?,
            );
            let row = graph.csv(
                CsvTableKey::Wings,
                BTreeMap::from([("id".into(), root.id.clone())]),
                "root",
            )?;
            if let Some(id) = reference_id(&row, "variant") {
                graph.bindings.insert(
                    "variant".into(),
                    serde_json::to_string(&("spec", EntityKind::Variant, &id))?,
                );
                graph.spec(EntityKind::Variant, &id, &root.id)?;
            }
        }
    }
    // An earlier save can switch the active description while edits to its former row are pending.
    // Resolve those identities against the same authoritative table as the current binding.
    for record in previous {
        if let JointRecordTarget::Csv {
            table: CsvTableKey::Descriptions,
            identity,
            ..
        } = &record.target
            && !graph.records.contains_key(&record.key)
        {
            graph.csv(CsvTableKey::Descriptions, identity.clone(), &root.id)?;
        }
    }
    let mut bindings = graph.bindings;
    let new_sources = graph
        .new_sources
        .iter()
        .filter(|source| {
            graph.records.contains_key(
                &serde_json::to_string(&("spec", source.kind, &source.id))
                    .expect("source identity serializes"),
            )
        })
        .cloned()
        .collect();
    let wings = graph.tables.remove(&CsvTableKey::Wings);
    let mut records = graph.records.into_values().collect::<Vec<_>>();
    let graph_count = records.len();
    let mut variant_ids = parent_ids.clone();
    if let Some(values) = values {
        variant_ids.extend(renamed_variants(&records, values));
    }
    let mut sources = graph.sources;
    let mut targets = graph.targets;
    let parents = session.variant_files.clone();
    if !variant_ids.is_empty() {
        let known = parents
            .iter()
            .map(|parent| parent.rel_path.as_str())
            .collect::<BTreeSet<_>>();
        for path in sources.discover("data/variants", &["variant"], true)? {
            if !known.contains(sources.key(&path).as_str()) {
                return Err(AppError::message(
                    "write.version_conflict",
                    "发现新的装配文件，请刷新后重新确认改名",
                )
                .at_path(&path));
            }
        }
        sources.stage_directory("data/variants", |key, version| {
            session.source_versions.get(key) != Some(version)
        })?;
    }
    for parent in parents.iter().filter(|_| !variant_ids.is_empty()) {
        let (parent_version, content, document) = if !Path::new(&parent.path).exists()
            && io::source_recreation_allowed(&session.manifest.mod_root, &parent.path)
        {
            (
                file_version(Path::new(&parent.path))?,
                Cow::Borrowed(&parent.data),
                session.documents[&parent.rel_path].clone(),
            )
        } else {
            let version = sources
                .versions
                .get(&parent.rel_path)
                .cloned()
                .map(Ok)
                .unwrap_or_else(|| file_version(Path::new(&parent.path)))?;
            let (content, source) =
                if session.source_versions.get(&parent.rel_path) == Some(&version) {
                    (
                        Cow::Borrowed(&parent.data),
                        session.documents[&parent.rel_path].clone(),
                    )
                } else {
                    let source = sources.json_source(Path::new(&version.path))?;
                    (Cow::Owned(source.content.to_json()?), source)
                };
            (version, content, source)
        };
        if !variant_modules::module_entries(content.get("modules"))
            .iter()
            .any(|(_, id)| variant_ids.contains(id))
        {
            continue;
        }
        let key = serde_json::to_string(&("spec", EntityKind::Variant, &parent.variant_id))?;
        if records.iter().any(|record| record.key == key) {
            continue;
        }
        let mut info = entity_targets::batch_target(
            &mut targets,
            &mut session,
            EntityKind::Variant,
            &parent.variant_id,
        )?;
        for version in &mut info.base_versions {
            if windows_path_key(&version.path) == windows_path_key(&parent_version.path) {
                *version = parent_version.clone();
            }
        }
        let source = info.target.source.clone();
        records.push(JointEditRecord {
            document: Some(JsonFileContent::from(document.as_ref())),
            composition: None,
            variant_layers: BTreeMap::new(),
            key,
            target: JointRecordTarget::Spec {
                target: info.target,
            },
            source,
            source_version: Some(parent_version),
            value: JointValue::Present(content.into_owned()),
            base_versions: info.base_versions,
            resource_refs: BTreeMap::new(),
            referenced_by: vec!["module-parent".into()],
        });
    }
    csv_tables::ensure_registered_table_rows(&mut session, CsvTableKey::Wings)?;
    // Rename-only parents belong to the write scope, not to the projected assembly.
    let index = JointHullIndex::new(&records[..graph_count])?;
    let (hull, variants) = index.project(root.kind, &root.id, &bindings)?;
    if let Some(hull) = &hull {
        if root.kind == JointEditKind::Wing {
            bindings.insert("spec".into(), hull.hull_key.clone());
        }
        bindings.insert(
            "hullCsv".into(),
            hull.fields["hitpoints"][0].record_key.clone(),
        );
        if root.kind == JointEditKind::Skin {
            bindings.insert("csv".into(), hull.display_bindings["csv"].clone());
        }
        if let Some(description) = hull.display_bindings.get("description") {
            bindings.insert("description".into(), description.clone());
        }
        let system = index.field(&hull.fields["system id"]);
        if let Some(id) = system
            .as_ref()
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            bindings.insert(
                "system".into(),
                serde_json::to_string(&("spec", EntityKind::System, id))?,
            );
        }
        let field = &hull.fields["shield type"][0];
        if let Some(record) = records.iter().find(|record| record.key == field.record_key)
            && let JointValue::Present(data) = &record.value
            && string_field(data, &field.path).as_deref() == Some("PHASE")
        {
            let id = reference_id(data, "defense id").unwrap_or_else(|| "phasecloak".into());
            bindings.insert(
                "defense".into(),
                serde_json::to_string(&("spec", EntityKind::System, id))?,
            );
        }
    }
    let references = reference_catalog(&session, &records, &index, wings, &[])?;
    for record in &mut records {
        if let Some(owners) = references.get(&record.key) {
            record.referenced_by = owners.iter().cloned().collect();
        }
    }
    let mut versions = BTreeMap::new();
    for record in &records {
        for version in &record.base_versions {
            versions.insert(windows_path_key(&version.path), version.clone());
        }
    }
    for version in records
        .iter()
        .filter_map(|record| record.source_version.as_ref())
    {
        if let Some(accepted) = versions.get_mut(&windows_path_key(&version.path)) {
            *accepted = version.clone();
        }
    }
    Ok(JointEditSnapshot {
        root: root.clone(),
        bindings,
        reference_settings,
        records,
        base_versions: versions.into_values().collect(),
        hull,
        new_sources,
        variants,
        catalog: None,
    })
}

fn renders_loaded_missiles(data: &Value) -> bool {
    data.get("renderHints")
        .and_then(Value::as_array)
        .is_some_and(|hints| {
            hints.iter().any(|hint| {
                matches!(
                    hint.as_str(),
                    Some("RENDER_LOADED_MISSILES" | "RENDER_LOADED_MISSILES_UNLESS_HIDDEN")
                )
            })
        })
}

fn catalog_spec(
    session: &ProjectSession,
    layers: &mut JsonLayerBatch,
    kind: EntityKind,
    id: &str,
    core: Option<&BTreeMap<String, LoadedSpecRecord>>,
) -> AppResult<Option<JointPreviewSpec>> {
    let registered = session
        .spec_records(kind)
        .expect("weapon and projectile records")
        .get(id);
    let reference;
    let record = if let Some(local) =
        registered.filter(|source| source.location.source == ResourceSource::Mod)
    {
        local
    } else {
        reference = session.reference_spec(kind, id);
        let Some(record) = reference
            .as_ref()
            .or(registered)
            .or_else(|| core.and_then(|records| records.get(id)))
        else {
            return Ok(None);
        };
        record
    };
    #[cfg(test)]
    work_counts::record("catalog-spec", Path::new(&record.location.path));
    let (version, local) = session.read_spec_value(record)?;
    let source = &record.location;
    let composition = (source.source == ResourceSource::Mod)
        .then(|| layers.read(&source.rel_path))
        .transpose()?
        .filter(|layers| !layers.replace && !layers.layers.is_empty());
    let effective = composition
        .as_ref()
        .map(|layers| domain_json_composition::compose_game_json(layers, &local))
        .transpose()?;
    let data = effective.as_ref().unwrap_or(&local);
    let mut resource_refs = match kind {
        EntityKind::Weapon => entity_references::weapon_resource_refs(id, data),
        EntityKind::Projectile => entity_references::projectile_resource_refs(id, data),
        _ => unreachable!("only weapons and their loaded projectiles carry catalog specs"),
    };
    for resource in resource_refs.values_mut() {
        resource.source = source.source;
    }
    resource_identity::apply_source_reference(source, &mut resource_refs);
    if let Some(layers) = composition {
        entity_references::apply_resource_origins(&mut resource_refs, &local, &layers);
    }
    Ok(Some(JointPreviewSpec {
        kind,
        id: id.into(),
        source: Some(source.clone()),
        source_version: Some(version),
        data: effective.unwrap_or(local),
        resource_refs,
    }))
}

fn variant_catalog(
    session: &mut ProjectSession,
    kind: JointVariantCatalogKind,
    damage_icons: BTreeMap<String, ResourceRef>,
) -> AppResult<JointVariantCatalog> {
    let table = match kind {
        JointVariantCatalogKind::Weapons => CsvTableKey::Weapons,
        JointVariantCatalogKind::Wings => CsvTableKey::Wings,
        JointVariantCatalogKind::Hullmods => CsvTableKey::Hullmods,
        JointVariantCatalogKind::Variants => unreachable!("module catalogs use hull summaries"),
    };
    csv_tables::ensure_registered_table_rows(session, table)?;
    let rows = JointCsvIndex::load(session, table)?;
    let core = session
        .manifest
        .starsector_root
        .as_ref()
        .map(|root| {
            core::load_core_source_data(root, csv_table_spec(table).core_source_requirements)
        })
        .transpose()?;
    // The effective variant is shared by every wing naming it. Resolve the source and version once in load order.
    let mut wing_variants = BTreeMap::new();
    if matches!(kind, JointVariantCatalogKind::Wings) {
        let mut requested = rows
            .rows
            .values()
            .filter_map(|row| row.data.get("variant").and_then(Value::as_str))
            .collect::<BTreeSet<_>>();
        let variants = session
            .variant_files
            .iter()
            .map(|variant| (variant, ResourceSource::Mod))
            .chain(
                session
                    .references
                    .iter()
                    .flat_map(|view| view.session.variant_files.iter())
                    .map(|variant| (variant, ResourceSource::Reference)),
            )
            .chain(
                core.iter()
                    .flat_map(|data| data.variant_files.iter())
                    .map(|variant| (variant, ResourceSource::Core)),
            );
        for (variant, source) in variants {
            if requested.remove(variant.variant_id.as_str()) {
                let (location, version) = variant_source(session, variant, source)?;
                wing_variants.insert(
                    variant.variant_id.clone(),
                    (
                        variant.hull_id.clone(),
                        string_field(&variant.data, "displayName").unwrap_or_default(),
                        location,
                        version,
                    ),
                );
            }
            if requested.is_empty() {
                break;
            }
        }
    }
    let hull_ids = wing_variants
        .values()
        .map(|(hull, ..)| hull.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let wing_hulls = if hull_ids.is_empty() {
        None
    } else {
        Some(hull_references::build_hull_references(session, &hull_ids)?)
    };
    let wing_previews = catalog_wing_previews(
        session,
        wing_variants.keys().cloned().collect(),
        damage_icons,
    )?;
    let descriptions = if matches!(kind, JointVariantCatalogKind::Weapons) {
        csv_tables::ensure_registered_table_rows(session, CsvTableKey::Descriptions)?;
        Some(JointCsvIndex::load(session, CsvTableKey::Descriptions)?)
    } else {
        None
    };
    let mut layers = matches!(kind, JointVariantCatalogKind::Weapons)
        .then(|| JsonLayerBatch::new(session))
        .transpose()?;
    let mut core_projectiles = None;
    let mut projectiles = BTreeMap::<String, Option<JointPreviewSpec>>::new();
    let mut entries = Vec::with_capacity(rows.rows.len());
    for row in rows.rows.into_values() {
        let id = row.data["id"]
            .as_str()
            .expect("catalog row has ID")
            .to_owned();
        let mut refs = BTreeMap::new();
        let mut spec_source = None;
        let mut spec_version = None;
        let mut spec = None;
        let mut projectile = None;
        let wing_variant = row
            .data
            .get("variant")
            .and_then(Value::as_str)
            .and_then(|id| wing_variants.get(id));
        if let Some(layers) = layers.as_mut() {
            if let Some(weapon) = catalog_spec(
                session,
                layers,
                EntityKind::Weapon,
                &id,
                core.as_ref().map(|data| data.weapon_specs.as_ref()),
            )? {
                spec_source = weapon.source;
                spec_version = weapon.source_version;
                refs = weapon.resource_refs;
                // The icon must use the same effective sprite and owner as the displayed weapon.
                if let Some(sprite) = WEAPON_SPRITE_FIELDS
                    .iter()
                    .find_map(|field| refs.get(*field))
                {
                    refs.insert(
                        "icon".into(),
                        ResourceRef {
                            key: "sprite".into(),
                            ..sprite.clone()
                        },
                    );
                }
                if renders_loaded_missiles(&weapon.data)
                    && let Some(shot) = reference_id(&weapon.data, "projectileSpecId")
                {
                    let current = match projectiles.entry(shot) {
                        Entry::Occupied(found) => found.into_mut(),
                        Entry::Vacant(slot) => {
                            if core_projectiles.is_none()
                                && let Some(game) = &session.manifest.starsector_root
                            {
                                core_projectiles = Some(core::load_core_projectile_specs(game)?);
                            }
                            let data = catalog_spec(
                                session,
                                layers,
                                EntityKind::Projectile,
                                slot.key(),
                                core_projectiles.as_deref(),
                            )?;
                            slot.insert(data)
                        }
                    };
                    projectile.clone_from(current);
                }
                spec = Some(weapon.data);
            }
        } else if let Some((hull, ..)) = wing_variant
            && let Some(resource) = wing_hulls
                .as_ref()
                .and_then(|hulls| hulls.sprites.get(hull))
        {
            refs.insert("icon".into(), resource.clone());
        } else if let Some(resource) = table_references::csv_source_resource_ref(
            row.source.source,
            table,
            &id,
            &row.data,
            core.as_ref(),
            session,
        )? {
            refs.insert("icon".into(), resource);
            resource_identity::apply_source_reference(&row.source, &mut refs);
        }
        let label = if let (Some((hull, name, location, version)), Some(hulls)) =
            (wing_variant, &wing_hulls)
        {
            spec_source = Some(location.clone());
            spec_version = Some(version.clone());
            [
                hulls
                    .hull_names
                    .get(hull)
                    .cloned()
                    .unwrap_or_else(|| hull.clone()),
                name.clone(),
            ]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
        } else {
            row.data
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| id.clone())
        };
        let primary_role = row
            .data
            .get("primaryRoleStr")
            .and_then(Value::as_str)
            .filter(|role| !role.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                descriptions
                    .as_ref()
                    .and_then(|catalog| {
                        catalog.rows.get(
                            &serde_json::to_string(&BTreeMap::from([
                                ("id", id.as_str()),
                                ("type", "WEAPON"),
                            ]))
                            .expect("description identity serializes"),
                        )
                    })
                    .and_then(|row| row.data.get("text2"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        entries.push(JointVariantEntry {
            module_hull: None,
            id,
            label,
            data: Value::Object(Arc::unwrap_or_clone(row.data)),
            spec,
            spec_source,
            spec_version,
            source: row.source,
            source_version: row.version,
            resource_refs: refs,
            projectile,
            primary_role,
        });
    }
    Ok(JointVariantCatalog {
        kind,
        entries,
        wing_previews,
    })
}

fn variant_source(
    session: &ProjectSession,
    variant: &VariantFile,
    source: ResourceSource,
) -> AppResult<(EntityFileLocation, FileVersion)> {
    let variant_path = windows_path_key(&variant.path);
    if source != ResourceSource::Core
        && let Some(view) = session.references.iter().find(|view| {
            let path = Path::new(&view.identity.mod_root).join(&variant.rel_path);
            windows_path_key(&path.to_string_lossy()) == variant_path
        })
    {
        return Ok((
            view.location(&variant.rel_path),
            view.session.source_versions[&variant.rel_path].clone(),
        ));
    }
    let root = if source == ResourceSource::Core {
        core::core_dir(
            session
                .manifest
                .starsector_root
                .as_ref()
                .expect("Core variant root"),
        )?
    } else {
        session.manifest.mod_root.clone().into()
    };
    Ok((
        location(source, &root, &variant.rel_path),
        file_version(Path::new(&variant.path))?,
    ))
}

fn module_variant_catalog(
    session: &mut ProjectSession,
    source: ResourceSource,
) -> AppResult<JointVariantCatalog> {
    let mod_variants = session.variant_files.iter().chain(
        session
            .references
            .iter()
            .flat_map(|view| view.session.variant_files.iter()),
    );
    let variants = if source == ResourceSource::Mod {
        let mut seen = BTreeSet::new();
        mod_variants
            .filter(|file| seen.insert(file.variant_id.as_str()))
            .cloned()
            .collect::<Vec<_>>()
    } else {
        let files = session
            .manifest
            .starsector_root
            .as_ref()
            .map(|root| core::load_core_variant_files(root))
            .transpose()?;
        let mut seen: BTreeSet<_> = mod_variants.map(|file| file.variant_id.as_str()).collect();
        files
            .iter()
            .flat_map(|files| files.iter())
            .filter(|file| seen.insert(file.variant_id.as_str()))
            .cloned()
            .collect::<Vec<_>>()
    };
    if variants.is_empty() {
        return Ok(JointVariantCatalog {
            kind: JointVariantCatalogKind::Variants,
            entries: Vec::new(),
            wing_previews: BTreeMap::new(),
        });
    }
    let mut graph = JointGraph {
        layers: None,
        sources: joint_sources(session)?,
        session,
        records: BTreeMap::new(),
        visiting: BTreeSet::new(),
        tables: BTreeMap::new(),
        targets: BTreeMap::new(),
        core_systems: None,
        core_sources: BTreeMap::new(),
        scope: JointGraphScope::HullCatalog,
        draft_values: None,
        desktop: false,
        replace_paths: &[],
        bindings: BTreeMap::new(),
        damage_icons: BTreeMap::new(),
        new_sources: &[],
    };
    let mut hulls = BTreeMap::new();
    let mut entries = Vec::new();
    for variant in variants.iter() {
        if !hulls.contains_key(&variant.hull_id) {
            graph.records.clear();
            graph.visiting.clear();
            graph.spec(EntityKind::Variant, &variant.variant_id, "catalog")?;
            let key = serde_json::to_string(&("spec", EntityKind::Variant, &variant.variant_id))?;
            let index = JointHullIndex::new(graph.records.values())?;
            let hull = index.variant(&key)?;
            let summary = hull.map(|hull| {
                let name_value = index.field(&hull.fields["name"]);
                let name = name_value
                    .as_ref()
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
                    .or_else(|| string_field(&hull.spec, "hullName"))
                    .unwrap_or_else(|| variant.hull_id.clone());
                (
                    JointModuleHull {
                        id: variant.hull_id.clone(),
                        name,
                        hints: hull.hints,
                    },
                    hull.sprite,
                )
            });
            hulls.insert(variant.hull_id.clone(), summary);
        }
        let Some((hull, sprite)) = hulls[&variant.hull_id].as_ref() else {
            continue;
        };
        if !hull.hints.iter().any(|hint| hint == "MODULE") {
            continue;
        }
        let (location, version) = variant_source(graph.session, variant, source)?;
        entries.push(JointVariantEntry {
            id: variant.variant_id.clone(),
            label: string_field(&variant.data, "displayName")
                .unwrap_or_else(|| variant.variant_id.clone()),
            data: serde_json::json!({"variantId":variant.variant_id,"hullId":variant.hull_id,"displayName":string_field(&variant.data, "displayName").unwrap_or_default()}),
            module_hull: Some(hull.clone()),
            source_version: version,
            source: location,
            resource_refs: sprite
                .clone()
                .map(|sprite| BTreeMap::from([("icon".into(), sprite)]))
                .unwrap_or_default(),
            spec: None,
            spec_source: None,
            spec_version: None,
            projectile: None,
            primary_role: None,
        });
    }
    Ok(JointVariantCatalog {
        kind: JointVariantCatalogKind::Variants,
        entries,
        wing_previews: BTreeMap::new(),
    })
}

fn catalog_wing_previews(
    session: &mut ProjectSession,
    ids: Vec<String>,
    damage_icons: BTreeMap<String, ResourceRef>,
) -> AppResult<BTreeMap<String, JointVariantPreview>> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut graph = JointGraph {
        layers: None,
        sources: joint_sources(session)?,
        session,
        records: BTreeMap::new(),
        visiting: BTreeSet::new(),
        tables: BTreeMap::new(),
        targets: BTreeMap::new(),
        core_systems: None,
        core_sources: BTreeMap::new(),
        scope: JointGraphScope::Preview,
        draft_values: None,
        desktop: false,
        replace_paths: &[],
        bindings: BTreeMap::new(),
        damage_icons,
        new_sources: &[],
    };
    for id in &ids {
        graph.spec(EntityKind::Variant, id, "catalog")?;
    }
    let records = graph.records.into_values().collect::<Vec<_>>();
    let index = JointHullIndex::new(&records)?;
    let mut previews = BTreeMap::new();
    for id in ids {
        let key = serde_json::to_string(&("spec", EntityKind::Variant, &id))?;
        let Some(hull) = index.variant(&key)? else {
            continue;
        };
        let Some(spec) = index.value(&hull.hull_key) else {
            continue;
        };
        let weapons = hull.weapons.values().collect::<BTreeSet<_>>();
        let projectiles = weapons
            .iter()
            .filter_map(|id| index.spec(EntityKind::Weapon, id))
            .filter_map(|record| index.value(&record.key))
            .filter_map(|data| reference_id(data, "projectileSpecId"))
            .collect::<BTreeSet<_>>();
        let specs = records
            .iter()
            .filter_map(|record| {
                let JointRecordTarget::Spec { target } = &record.target else {
                    return None;
                };
                let relevant = record.key == hull.hull_key
                    || hull.skin_keys.contains(&record.key)
                    || (target.kind == EntityKind::Weapon && weapons.contains(&target.id))
                    || (target.kind == EntityKind::Projectile && projectiles.contains(&target.id));
                let JointValue::Present(data) = &record.value else {
                    return None;
                };
                relevant.then(|| JointPreviewSpec {
                    kind: target.kind,
                    id: target.id.clone(),
                    data: data.clone(),
                    resource_refs: record.resource_refs.clone(),
                    source: record.source.clone(),
                    source_version: record.source_version.clone(),
                })
            })
            .collect();
        previews.insert(
            id,
            JointVariantPreview {
                hull,
                spec: spec.clone(),
                specs,
            },
        );
    }
    Ok(previews)
}

fn reference_settings(
    session: &ProjectSession,
) -> AppResult<(JointReferenceSettings, BTreeMap<String, ResourceRef>)> {
    let mut result = JointReferenceSettings {
        resources: BTreeMap::new(),
        values: BTreeMap::new(),
        flux_sources: BTreeMap::new(),
        versions: Vec::new(),
    };
    let mut roots = Vec::new();
    let mut icons = BTreeMap::new();
    if let Some(game) = &session.manifest.starsector_root {
        let core = Path::new(game).join("starsector-core");
        if core
            .try_exists()
            .map_err(|error| AppError::from(error).at_path(&core))?
        {
            roots.push((core::core_dir(game)?, ResourceSource::Core, None));
        }
    }
    roots.extend(session.references.iter().rev().map(|view| {
        (
            Path::new(&view.identity.mod_root).to_path_buf(),
            ResourceSource::Reference,
            Some(view.identity.clone()),
        )
    }));
    roots.push((
        Path::new(&session.manifest.mod_root).to_path_buf(),
        ResourceSource::Mod,
        None,
    ));
    for (root, source, reference) in roots {
        let resource = |path: &str, owner, id: &str, key: &str| {
            let mut resource = resources::resource_ref(source, path, owner, id, key);
            resource.reference.clone_from(&reference);
            resource
        };
        let boundary = FsRootBoundary::new(&root, "joint reference settings")?;
        let relative = "data/config/settings.json";
        let path = boundary.resolve_relative(relative, "reference settings")?;
        if path.exists() {
            let (settings_version, document) = io::read_versioned_json(&path)?;
            let data = document.content.to_json()?;
            for key in [
                "baseSensorFrigate",
                "baseSensorDestroyer",
                "baseSensorCruiser",
                "baseSensorCapital",
                "fluxPerCapacitor",
                "dissipationPerVent",
                "defaultDModRepairPartsBaseValueDivisor",
                "minDModRepairCostInParts",
                "shipSalaryBySize",
            ] {
                if let Some(value) = data.get(key) {
                    result.values.insert(key.into(), value.clone());
                    if matches!(key, "fluxPerCapacitor" | "dissipationPerVent") {
                        let mut file = location(source, &root, relative);
                        file.reference = reference.clone().map(Box::new);
                        result.flux_sources.insert(key.into(), file);
                    }
                }
            }
            if let Some(colors) = data.get("designTypeColors").and_then(Value::as_object) {
                let value = result
                    .values
                    .entry("designTypeColors".into())
                    .or_insert_with(|| Value::Object(Default::default()));
                value
                    .as_object_mut()
                    .expect("design colors are an object")
                    .extend(colors.clone());
            }
            for (damage, key) in [
                ("KINETIC", "icon_kinetic"),
                ("HIGH_EXPLOSIVE", "icon_high_explosive"),
                ("FRAGMENTATION", "icon_fragmentation"),
                ("ENERGY", "icon_energy"),
                ("OTHER", "icon_other"),
            ] {
                if let Some(path) = data
                    .get("graphics")
                    .and_then(|value| value.get("ui"))
                    .and_then(|value| value.get(key))
                    .and_then(Value::as_str)
                {
                    icons.insert(
                        damage.into(),
                        resource(path, ResourceOwnerKind::Weapon, "damage-type", key),
                    );
                }
            }
            result.versions.push(settings_version);
            for (group, key) in [
                ("ui", "checkmark"),
                ("ui", "checkmark_locked"),
                ("ui", "checkmark_unlocked"),
                ("ui", "sortIcon"),
                ("ui", "ui_border1_bot_left"),
                ("ui", "ui_border1_bot_right"),
                ("ui", "ui_border1_bot"),
                ("ui", "ui_border1_left"),
                ("ui", "ui_border1_right"),
                ("ui", "ui_border1_top_left"),
                ("ui", "ui_border1_top_right"),
                ("ui", "ui_border1_top"),
                ("ui", "ui_border1b_e"),
                ("ui", "ui_border1b_e_bot"),
                ("ui", "ui_border1b_e_top"),
                ("ui", "ui_border1b_w"),
                ("ui", "ui_border1b_w_bot"),
                ("ui", "ui_border1b_w_top"),
                ("ui", "toggle20_on"),
                ("ui", "toggle20_off"),
                ("misc", "fighterButtonBlank"),
                ("fleetScreen", "icon_more_info"),
            ] {
                if let Some(path) = data
                    .get("graphics")
                    .and_then(|value| value.get(group))
                    .and_then(|value| value.get(key))
                    .and_then(Value::as_str)
                {
                    result.resources.insert(
                        key.into(),
                        resource(path, ResourceOwnerKind::Ship, "refit-ui", key),
                    );
                }
            }
        }
    }
    Ok((result, icons))
}

pub fn prepare_joint_edit(draft: &JointEditDraft) -> AppResult<JointEditPrepared> {
    let retained = retained_joint_sources(&draft.baseline)?;
    let parent_ids = renamed_variants(&draft.baseline.records, &draft.values);
    let mut snapshot = query_joint_graph(
        &draft.baseline.root,
        Some(&retained),
        &[],
        &draft.baseline.new_sources,
        &parent_ids,
        &draft.baseline.records,
        false,
    )?;
    for version in &mut snapshot.base_versions {
        if version.fingerprint.is_none()
            && let Some(original) = draft.baseline.base_versions.iter().find(|original| {
                windows_path_key(&original.path) == windows_path_key(&version.path)
                    && original.fingerprint.is_some()
            })
        {
            *version = original.clone();
        }
    }
    let current = snapshot
        .records
        .iter()
        .map(|record| (&record.key, record))
        .collect::<BTreeMap<_, _>>();
    let mut values = BTreeMap::new();
    let mut conflicts = Vec::new();
    for base in draft
        .baseline
        .records
        .iter()
        .filter(|record| draft.values.contains_key(&record.key))
    {
        let mut baseline = base.value.clone();
        let mut edited = draft.values[&base.key].clone();
        if let (JointRecordTarget::Spec { target }, Some(document)) = (&base.target, &base.document)
            && target.kind == EntityKind::Variant
        {
            let source = document.content.to_json()?;
            for value in [&mut baseline, &mut edited] {
                if let JointValue::Present(data) = value {
                    joint_edit::restore_projection(data, &source);
                }
            }
        }
        let mut disk = current
            .get(&base.key)
            .map(|record| record.value.clone())
            .unwrap_or(JointValue::Missing);
        if matches!(disk, JointValue::Missing)
            && base.source.as_ref().is_some_and(|source| {
                source.source == ResourceSource::Mod && !Path::new(&source.path).exists()
            })
        {
            disk = baseline.clone();
        }
        values.insert(
            base.key.clone(),
            joint_edit::merge_joint_value(
                &base.key,
                &[],
                &baseline,
                &disk,
                &edited,
                &mut conflicts,
            ),
        );
    }
    for record in &snapshot.records {
        if let (JointRecordTarget::Spec { target }, Some(JointValue::Present(data))) =
            (&record.target, values.get(&record.key))
        {
            let definition = entity_definitions::entity_spec_definition(target.kind)
                .expect("joint spec has format");
            if let Some(id) = data
                .get(definition.id_field)
                .and_then(Value::as_str)
                .filter(|id| *id != target.id)
            {
                let id = entity_identity::validate_entity_id(id, definition.invalid_id_message)?;
                let relative = if target.state == EntityTargetState::Create {
                    definition.default_rel_path(id)
                } else {
                    io::forward_slash_path(
                        &Path::new(&target.write.rel_path)
                            .with_file_name(format!("{id}{}", definition.extension)),
                    )
                };
                let path =
                    FsRootBoundary::new(Path::new(&snapshot.root.mod_root), "joint identity root")?
                        .resolve_relative(&relative, "joint identity destination")?;
                let version = file_version(&path)?;
                if !snapshot.base_versions.iter().any(|current| {
                    windows_path_key(&current.path) == windows_path_key(&version.path)
                }) {
                    snapshot.base_versions.push(version);
                }
            }
        }
    }
    if !snapshot.new_sources.is_empty() {
        let projected = query_joint_edit_values(
            &draft.baseline.root,
            Some(&values),
            &draft.replace_paths,
            &snapshot.new_sources,
            &parent_ids,
        )?;
        for record in projected.records {
            if !snapshot
                .records
                .iter()
                .any(|existing| existing.key == record.key)
            {
                snapshot.records.push(record);
            }
        }
        for version in projected.base_versions {
            if !snapshot
                .base_versions
                .iter()
                .any(|existing| windows_path_key(&existing.path) == windows_path_key(&version.path))
            {
                snapshot.base_versions.push(version);
            }
        }
    }
    Ok(JointEditPrepared {
        snapshot,
        values,
        conflicts,
    })
}

#[derive(Clone, Copy, PartialEq)]
enum JointGraphScope {
    Editing,
    Preview,
    HullCatalog,
}
struct JointGraph<'a> {
    layers: Option<JsonLayerBatch>,
    sources: SourceReader,
    session: &'a mut ProjectSession,
    records: BTreeMap<String, JointEditRecord>,
    visiting: BTreeSet<(EntityKind, String)>,
    tables: BTreeMap<CsvTableKey, JointCsvIndex>,
    targets: BTreeMap<EntityKind, EntityTargetIndex>,
    core_systems: Option<BTreeMap<String, LoadedSpecRecord>>,
    core_sources: BTreeMap<EntityKind, BTreeMap<String, EntityFileLocation>>,
    scope: JointGraphScope,
    draft_values: Option<&'a BTreeMap<String, JointValue>>,
    desktop: bool,
    replace_paths: &'a [String],
    bindings: BTreeMap<String, String>,
    damage_icons: BTreeMap<String, ResourceRef>,
    new_sources: &'a [JointSourceCreate],
}

fn joint_sources(session: &ProjectSession) -> AppResult<SourceReader> {
    SourceReader::for_session(Path::new(&session.manifest.mod_root))
}

pub(in crate::services::project) fn spec_resources(
    kind: EntityKind,
    id: &str,
    effective: Option<&Value>,
    source: Option<&EntityFileLocation>,
    value: Option<&Value>,
    composition: Option<&JsonComposition>,
) -> BTreeMap<String, ResourceRef> {
    let resources = match (effective, kind) {
        (Some(data), EntityKind::Ship) => entity_references::ship_resource_refs(id, data),
        (Some(data), EntityKind::Weapon) => entity_references::weapon_resource_refs(id, data),
        (Some(data), EntityKind::Projectile) => {
            entity_references::projectile_resource_refs(id, data)
        }
        (Some(data), EntityKind::Skin) => string_field(data, "spriteName")
            .map(|path| {
                BTreeMap::from([(
                    "sprite".into(),
                    resources::resource_ref(
                        ResourceSource::Mod,
                        &path,
                        ResourceOwnerKind::Skin,
                        id,
                        "sprite",
                    ),
                )])
            })
            .unwrap_or_default(),
        _ => BTreeMap::new(),
    };
    let mut resources = resources;
    if let Some(source) = source {
        resource_identity::apply_source_reference(source, &mut resources);
    }
    if source.is_some_and(|source| source.source == ResourceSource::Core) {
        for resource in resources.values_mut() {
            resource.source = ResourceSource::Core;
        }
    }
    if let (Some(local), Some(sources)) = (value, composition) {
        entity_references::apply_resource_origins(&mut resources, local, sources);
    }
    resources
}

pub(in crate::services::project) fn description_identity(
    kind: EntityKind,
    id: &str,
    effective: Option<&Value>,
) -> Option<BTreeMap<String, String>> {
    let typ = match kind {
        EntityKind::Ship | EntityKind::Skin => "SHIP",
        EntityKind::Weapon => "WEAPON",
        EntityKind::System => "SHIP_SYSTEM",
        _ => return None,
    };
    let id = description_id(kind, id, effective)?;
    Some(BTreeMap::from([
        ("id".into(), id),
        ("type".into(), typ.into()),
    ]))
}

pub(in crate::services::project) fn bind_descriptions(
    session: &mut ProjectSession,
    records: &mut Vec<JointEditRecord>,
    owners: Vec<(BTreeMap<String, String>, String)>,
    staged: Option<&[SessionCsvRow]>,
) -> AppResult<()> {
    let table = CsvTableKey::Descriptions;
    let mut catalog = None;
    for (identity, owner) in owners {
        if records.iter().any(|record| {
            matches!(&record.target, JointRecordTarget::Csv {
                table: CsvTableKey::Descriptions, identity: target, ..
            } if target == &identity)
        }) {
            continue;
        }
        let index = match &catalog {
            Some(index) => index,
            None => {
                csv_tables::ensure_registered_table_rows(session, table)?;
                catalog.insert(JointCsvIndex::with_staged(session, table, staged)?)
            }
        };
        let key = serde_json::to_string(&("csv", table, &identity))?;
        records.push(index.record(table, key, identity, &owner, records.len())?);
    }
    Ok(())
}

impl JointGraph<'_> {
    fn csv(
        &mut self,
        table: CsvTableKey,
        identity: BTreeMap<String, String>,
        parent: &str,
    ) -> AppResult<Value> {
        let key = serde_json::to_string(&("csv", table, &identity))?;
        if let Some(record) = self.records.get_mut(&key) {
            if !record.referenced_by.iter().any(|id| id == parent) {
                record.referenced_by.push(parent.into());
            }
            return Ok(match &record.value {
                JointValue::Present(value) => value.clone(),
                JointValue::Missing => Value::Null,
            });
        }
        if !self.tables.contains_key(&table) {
            csv_tables::ensure_registered_table_rows(self.session, table)?;
            self.tables
                .insert(table, JointCsvIndex::load(self.session, table)?);
        }
        let mut record =
            self.tables[&table].record(table, key.clone(), identity, parent, self.records.len())?;
        let value = self.projected_value(
            &key,
            match record.value {
                JointValue::Present(data) => Some(data),
                JointValue::Missing => None,
            },
        );
        let source = record.source.as_ref();
        let mut resource_refs = if table == CsvTableKey::Weapons {
            value
                .as_ref()
                .map(|data| string_field(data, "type").unwrap_or_else(|| "OTHER".into()))
                .and_then(|damage| self.damage_icons.get(&damage))
                .map(|resource| BTreeMap::from([("damageIcon".into(), resource.clone())]))
                .unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        if table == CsvTableKey::Hullmods
            && let Some(data) = value.as_ref().and_then(Value::as_object)
            && let Some(icon) = table_references::csv_icon_resource_ref(
                source
                    .as_ref()
                    .map(|location| location.source)
                    .unwrap_or(ResourceSource::Mod),
                table,
                data,
            )
        {
            resource_refs.insert("icon".into(), icon);
            if let Some(source) = source {
                resource_identity::apply_source_reference(source, &mut resource_refs);
            }
        }
        record.value = value
            .clone()
            .map(JointValue::Present)
            .unwrap_or(JointValue::Missing);
        record.resource_refs = resource_refs;
        self.records.insert(key, record);
        Ok(value.unwrap_or(Value::Null))
    }

    fn spec(&mut self, kind: EntityKind, id: &str, parent: &str) -> AppResult<()> {
        validate_source_identifier(id)?;
        let key = serde_json::to_string(&("spec", kind, id))?;
        let is_root = self.scope == JointGraphScope::Editing && self.records.is_empty();
        if is_root {
            self.bindings.insert("spec".into(), key.clone());
        }
        if let Some(record) = self.records.get_mut(&key)
            && !record.referenced_by.iter().any(|entry| entry == parent)
        {
            record.referenced_by.push(parent.into());
        }
        if !self.visiting.insert((kind, id.into())) {
            return Ok(());
        }
        let info = entity_targets::batch_target(&mut self.targets, self.session, kind, id)?;
        let mut target = info.target;
        if target.source.is_none() {
            target.source = self.core_source(kind, id)?;
        }
        let source_read = target
            .source
            .as_ref()
            .filter(|source| source.reference.is_some() || Path::new(&source.path).exists())
            .map(|source| {
                if source.reference.is_none() && source.source == ResourceSource::Mod {
                    let version = self.sources.stage_version(Path::new(&source.path))?;
                    if self.session.source_versions.get(&source.rel_path) == Some(&version)
                        && let Some(document) = self.session.documents.get(&source.rel_path)
                    {
                        // Only graph members retain a matching parsed document in this capture.
                        self.sources
                            .retain_json(&source.rel_path, &version, document.clone());
                    }
                    let document = self.sources.json_source(Path::new(&source.path))?;
                    Ok((
                        self.sources.versions[&source.rel_path].clone(),
                        document.as_ref().clone(),
                    ))
                } else {
                    self.session.read_spec_source(kind, id, source)
                }
            })
            .transpose()?;
        let source_version = source_read.as_ref().map(|(version, _)| version.clone());
        let editing = self.scope == JointGraphScope::Editing;
        let document = source_read
            .as_ref()
            .filter(|_| editing)
            .map(|(_, source)| JsonFileContent::from(source));
        let value = source_read
            .map(|(_, source)| source.content.to_json())
            .transpose()?;
        let mut composition =
            query_entity_presentation::entity_composition(self.session, &target, &mut self.layers)?;
        let replacing = self.replace_paths.contains(&target.write.rel_path);
        let value = if self.desktop
            && kind == EntityKind::Variant
            && let Some(JointValue::Present(draft)) =
                self.draft_values.and_then(|values| values.get(&key))
            && let Some(source) = &value
        {
            let mut projected = draft.clone();
            if replacing && let Some(layers) = &composition {
                let merged = domain_json_composition::compose_game_json(layers, source)?;
                joint_edit::restore_projection(&mut projected, &merged);
            } else {
                joint_edit::restore_projection(&mut projected, source);
            }
            Some(projected)
        } else {
            self.projected_value(&key, value)
        };
        if replacing && let Some(layers) = &mut composition {
            layers.replace = true;
        }
        let effective = value
            .as_ref()
            .map(|value| {
                composition.as_ref().map_or_else(
                    || Ok(value.clone()),
                    |sources| domain_json_composition::compose_game_json(sources, value),
                )
            })
            .transpose()?;
        let source = target.source.clone();
        let mut versions = Vec::new();
        if editing {
            versions.push(
                source_version
                    .as_ref()
                    .filter(|version| {
                        windows_path_key(&version.path) == windows_path_key(&target.write.path)
                    })
                    .cloned()
                    .map(Ok)
                    .unwrap_or_else(|| file_version(Path::new(&target.write.path)))?,
            );
            for version in info.base_versions {
                if !versions.iter().any(|current| {
                    windows_path_key(&current.path) == windows_path_key(&version.path)
                }) {
                    versions.push(version);
                }
            }
        }
        let resources = spec_resources(
            kind,
            id,
            effective.as_ref(),
            source.as_ref(),
            value.as_ref(),
            composition.as_ref(),
        );
        // Read-only catalog graphs consume effective values directly. Editable graphs retain the sparse source and its layers.
        let (stored, composition) = if editing {
            (value, composition)
        } else {
            (effective.clone(), None)
        };
        self.records.insert(
            key.clone(),
            JointEditRecord {
                document,
                variant_layers: if kind == EntityKind::Variant {
                    joint_edit::variant_layers(composition.as_ref())?
                } else {
                    BTreeMap::new()
                },
                composition,
                key,
                target: JointRecordTarget::Spec { target },
                source,
                source_version,
                value: stored
                    .map(JointValue::Present)
                    .unwrap_or(JointValue::Missing),
                base_versions: versions,
                resource_refs: resources,
                referenced_by: vec![parent.into()],
            },
        );
        let csv_table = match kind {
            EntityKind::Ship => Some(CsvTableKey::Ships),
            EntityKind::Weapon if self.scope == JointGraphScope::Editing => {
                Some(CsvTableKey::Weapons)
            }
            EntityKind::System => Some(CsvTableKey::ShipSystems),
            _ => None,
        };
        let csv = csv_table
            .map(|table| self.csv(table, BTreeMap::from([("id".into(), id.into())]), id))
            .transpose()?;
        if is_root && let Some(table) = csv_table {
            self.bindings.insert(
                "csv".into(),
                serde_json::to_string(&("csv", table, BTreeMap::from([("id", id)])))?,
            );
        }
        if self.scope == JointGraphScope::Editing
            && let Some(identity) = description_identity(kind, id, effective.as_ref())
        {
            if is_root {
                self.bindings.insert(
                    "description".into(),
                    serde_json::to_string(&("csv", CsvTableKey::Descriptions, &identity))?,
                );
            }
            self.csv(CsvTableKey::Descriptions, identity, id)?;
        }
        if self.scope == JointGraphScope::Editing
            && kind == EntityKind::Ship
            && let Some(row) = &csv
            && string_field(row, "shield type").as_deref() == Some("PHASE")
        {
            let defense = reference_id(row, "defense id").unwrap_or_else(|| "phasecloak".into());
            self.spec(EntityKind::System, &defense, id)?;
            if is_root {
                self.bindings.insert(
                    "defense".into(),
                    serde_json::to_string(&("spec", EntityKind::System, defense))?,
                );
            }
        }
        let system = if kind == EntityKind::Ship {
            csv.as_ref().and_then(|row| reference_id(row, "system id"))
        } else {
            effective.as_ref().and_then(|data| {
                reference_id(data, "shipSystemId").or_else(|| reference_id(data, "systemId"))
            })
        };
        if self.scope == JointGraphScope::Editing
            && let Some(system) = system
        {
            if is_root {
                self.bindings.insert(
                    "system".into(),
                    serde_json::to_string(&("spec", EntityKind::System, &system))?,
                );
            }
            self.spec(EntityKind::System, &system, id)?;
        }
        let Some(data) = effective else {
            return Ok(());
        };
        if self.scope == JointGraphScope::Editing {
            for field in ["builtInMods", "hullMods", "permaMods", "sMods"] {
                if let Some(mods) = data.get(field).and_then(Value::as_array) {
                    for module in mods.iter().filter_map(Value::as_str) {
                        self.csv(
                            CsvTableKey::Hullmods,
                            BTreeMap::from([("id".into(), module.into())]),
                            id,
                        )?;
                    }
                }
            }
        }
        if matches!(kind, EntityKind::Variant | EntityKind::Skin) {
            let field = if kind == EntityKind::Variant {
                "hullId"
            } else {
                "baseHullId"
            };
            if let Some(hull) = reference_id(&data, field) {
                let hull_kind = if self.has_skin(&hull)? {
                    EntityKind::Skin
                } else {
                    EntityKind::Ship
                };
                if kind == EntityKind::Variant
                    && self.bindings.get("variant")
                        == Some(&serde_json::to_string(&("spec", kind, id))?)
                {
                    self.bindings.insert(
                        "hull".into(),
                        serde_json::to_string(&("spec", hull_kind, &hull))?,
                    );
                }
                self.spec(hull_kind, &hull, id)?;
            }
        }
        if kind == EntityKind::Skin {
            self.csv(
                CsvTableKey::Ships,
                BTreeMap::from([("id".into(), id.into())]),
                id,
            )?;
        }
        if kind == EntityKind::Variant {
            if self.scope == JointGraphScope::Editing {
                for (_, module) in variant_modules::active_modules(data.get("modules")) {
                    self.spec(EntityKind::Variant, &module, id)?;
                }
            }
            if self.scope != JointGraphScope::HullCatalog
                && let Some(groups) = data.get("weaponGroups").and_then(Value::as_array)
            {
                for group in groups {
                    if let Some(weapons) = group.get("weapons").and_then(Value::as_object) {
                        for weapon in weapons.values().filter_map(Value::as_str) {
                            self.spec(EntityKind::Weapon, weapon, id)?;
                        }
                    }
                }
            }
        }
        if self.scope == JointGraphScope::Editing {
            for field in ["wings", "builtInWings"] {
                if let Some(wings) = data.get(field).and_then(Value::as_array) {
                    for wing in wings
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|id| !id.is_empty())
                    {
                        let row = self.csv(
                            CsvTableKey::Wings,
                            BTreeMap::from([("id".into(), wing.into())]),
                            id,
                        )?;
                        if let Some(variant) = reference_id(&row, "variant") {
                            self.spec(EntityKind::Variant, &variant, wing)?;
                        }
                    }
                }
            }
        }
        if self.scope != JointGraphScope::HullCatalog
            && let Some(weapons) = data.get("builtInWeapons").and_then(Value::as_object)
        {
            for weapon in weapons.values().filter_map(Value::as_str) {
                self.spec(EntityKind::Weapon, weapon, id)?;
            }
        }
        if kind == EntityKind::Weapon
            && (self.scope == JointGraphScope::Editing || renders_loaded_missiles(&data))
            && let Some(projectile) = reference_id(&data, "projectileSpecId")
        {
            if is_root {
                self.bindings.insert(
                    "projectile".into(),
                    serde_json::to_string(&("spec", EntityKind::Projectile, &projectile))?,
                );
            }
            self.spec(EntityKind::Projectile, &projectile, id)?;
        }
        Ok(())
    }

    fn projected_value(&self, key: &str, current: Option<Value>) -> Option<Value> {
        match self.draft_values.and_then(|values| values.get(key)) {
            Some(JointValue::Present(value)) => Some(value.clone()),
            Some(JointValue::Missing) => None,
            None => current,
        }
    }

    fn has_skin(&mut self, id: &str) -> AppResult<bool> {
        if self
            .new_sources
            .iter()
            .any(|source| source.kind == EntityKind::Skin && source.id == id)
        {
            if self.session.ship_files.contains_key(id)
                || self.core_source(EntityKind::Ship, id)?.is_some()
            {
                return Err(AppError::message(
                    "skin.id_conflict",
                    "已有船体使用这个 ID，请为皮肤选择其他 ID",
                ));
            }
            return Ok(true);
        }
        if self
            .session
            .skin_files
            .iter()
            .any(|skin| skin.skin_hull_id == id)
        {
            return Ok(true);
        }
        Ok(self.core_source(EntityKind::Skin, id)?.is_some())
    }

    fn core_source(&mut self, kind: EntityKind, id: &str) -> AppResult<Option<EntityFileLocation>> {
        if let Some(record) = self.session.reference_spec(kind, id) {
            return Ok(Some(record.location));
        }
        let Some(root) = &self.session.manifest.starsector_root else {
            return Ok(None);
        };
        let core = Path::new(root).join("starsector-core");
        if !self.core_sources.contains_key(&kind) {
            let sources = match kind {
                EntityKind::Ship => core::load_core_ship_files(root)?
                    .iter()
                    .map(|(id, record)| (id.clone(), record.location.clone()))
                    .collect(),
                EntityKind::Weapon => core::load_core_weapon_specs(root)?
                    .iter()
                    .map(|(id, record)| (id.clone(), record.location.clone()))
                    .collect(),
                EntityKind::Projectile => core::load_core_projectile_specs(root)?
                    .iter()
                    .map(|(id, record)| (id.clone(), record.location.clone()))
                    .collect(),
                EntityKind::Variant => core::load_core_variant_files(root)?
                    .iter()
                    .map(|file| {
                        (
                            file.variant_id.clone(),
                            location(ResourceSource::Core, &core, &file.rel_path),
                        )
                    })
                    .collect(),
                EntityKind::Skin => core::load_core_skin_files(root)?
                    .iter()
                    .map(|file| {
                        (
                            file.skin_hull_id.clone(),
                            location(ResourceSource::Core, &core, &file.rel_path),
                        )
                    })
                    .collect(),
                EntityKind::System => {
                    if self.core_systems.is_none() {
                        self.core_systems = Some(documents::load_spec_records(
                            &core,
                            "data/shipsystems",
                            "system",
                            "id",
                            ResourceSource::Core,
                        )?);
                    }
                    self.core_systems
                        .as_ref()
                        .expect("core systems loaded")
                        .iter()
                        .map(|(id, record)| (id.clone(), record.location.clone()))
                        .collect()
                }
                _ => BTreeMap::new(),
            };
            self.core_sources.insert(kind, sources);
        }
        Ok(self.core_sources[&kind].get(id).cloned())
    }
}

fn location(source: ResourceSource, root: &Path, rel_path: &str) -> EntityFileLocation {
    EntityFileLocation {
        reference: None,
        source,
        root: root.to_string_lossy().into(),
        rel_path: rel_path.into(),
        path: root.join(rel_path).to_string_lossy().into(),
    }
}

pub(in crate::services::project) fn staged_references(
    session: &ProjectSession,
    records: &[JointEditRecord],
    index: &JointHullIndex<'_>,
    identities: &[EntityIdentityChange],
    wings: Option<&[SessionCsvRow]>,
) -> AppResult<BTreeMap<String, BTreeSet<String>>> {
    let wings = JointCsvIndex::with_staged(session, CsvTableKey::Wings, wings)?;
    reference_catalog(session, records, index, Some(wings), identities)
}

fn reference_catalog(
    session: &ProjectSession,
    records: &[JointEditRecord],
    index: &JointHullIndex<'_>,
    wings: Option<JointCsvIndex>,
    identities: &[EntityIdentityChange],
) -> AppResult<BTreeMap<String, BTreeSet<String>>> {
    let current = records
        .iter()
        .filter_map(|record| match (&record.target, &record.value) {
            (JointRecordTarget::Spec { target }, JointValue::Present(data)) => Some((
                (target.kind, target.id.as_str()),
                index.value(&record.key).unwrap_or(data),
            )),
            _ => None,
        })
        .collect::<BTreeMap<_, _>>();
    let mut references = BTreeMap::<String, BTreeSet<String>>::new();
    let mut owner_keys = BTreeMap::new();
    let core_ships = session
        .manifest
        .starsector_root
        .as_ref()
        .filter(|root| Path::new(root).join("starsector-core").is_dir())
        .map(|root| core::load_core_ship_files(root))
        .transpose()?;
    let core_variants = session
        .manifest
        .starsector_root
        .as_ref()
        .filter(|root| Path::new(root).join("starsector-core").is_dir())
        .map(|root| core::load_core_variant_files(root))
        .transpose()?;
    let core_skins = session
        .manifest
        .starsector_root
        .as_ref()
        .filter(|root| Path::new(root).join("starsector-core").is_dir())
        .map(|root| core::load_core_skin_files(root))
        .transpose()?;
    {
        let mut add = |key: String, owner: String| {
            references.entry(key).or_default().insert(owner);
        };
        let skin_ids = session
            .skin_files
            .iter()
            .map(|skin| skin.skin_hull_id.as_str())
            .chain(
                core_skins
                    .iter()
                    .flat_map(|skins| skins.iter())
                    .map(|skin| skin.skin_hull_id.as_str()),
            )
            .collect::<BTreeSet<_>>();
        let records = session
            .ship_files
            .iter()
            .map(|(id, record)| (EntityKind::Ship, id.as_str(), &record.data))
            .chain(
                session
                    .weapon_specs
                    .iter()
                    .map(|(id, record)| (EntityKind::Weapon, id.as_str(), &record.data)),
            )
            .chain(session.variant_files.iter().map(|record| {
                (
                    EntityKind::Variant,
                    record.variant_id.as_str(),
                    &record.data,
                )
            }))
            .chain(
                session
                    .skin_files
                    .iter()
                    .map(|record| (EntityKind::Skin, record.skin_hull_id.as_str(), &record.data)),
            )
            .filter(|(kind, id, _)| {
                !identities
                    .iter()
                    .any(|change| change.before.kind == *kind && change.before.id == *id)
            })
            .chain(identities.iter().filter_map(|change| {
                let target = &change.after;
                let key = (target.kind, target.id.as_str());
                current.get(&key).map(|data| (key.0, key.1, *data))
            }))
            .chain(
                core_ships
                    .iter()
                    .flat_map(|files| files.iter())
                    .map(|(id, record)| (EntityKind::Ship, id.as_str(), &record.data)),
            )
            .chain(
                core_variants
                    .iter()
                    .flat_map(|files| files.iter())
                    .map(|record| {
                        (
                            EntityKind::Variant,
                            record.variant_id.as_str(),
                            &record.data,
                        )
                    }),
            )
            .chain(
                core_skins
                    .iter()
                    .flat_map(|files| files.iter())
                    .map(|record| (EntityKind::Skin, record.skin_hull_id.as_str(), &record.data)),
            );
        let mut seen = BTreeSet::new();
        for (kind, id, data) in records {
            let data = current.get(&(kind, id)).copied().unwrap_or(data);
            if !seen.insert((kind, id)) {
                continue;
            }
            let owner = format!("{kind:?}:{id}");
            owner_keys.insert(owner.clone(), serde_json::to_string(&("spec", kind, id))?);
            add(serde_json::to_string(&("spec", kind, id))?, owner.clone());
            if matches!(kind, EntityKind::Ship | EntityKind::Skin) {
                add(
                    serde_json::to_string(&(
                        "csv",
                        CsvTableKey::Ships,
                        BTreeMap::from([("id", id)]),
                    ))?,
                    owner.clone(),
                );
            }
            if let Some(identity) = description_identity(kind, id, Some(data)) {
                add(
                    serde_json::to_string(&("csv", CsvTableKey::Descriptions, identity))?,
                    owner.clone(),
                );
            }
            for field in ["hullId", "baseHullId"] {
                if let Some(hull) = reference_id(data, field) {
                    let target = if skin_ids.contains(hull.as_str()) {
                        EntityKind::Skin
                    } else {
                        EntityKind::Ship
                    };
                    add(
                        serde_json::to_string(&("spec", target, hull))?,
                        owner.clone(),
                    );
                }
            }
            if let Some(system) =
                reference_id(data, "shipSystemId").or_else(|| reference_id(data, "systemId"))
            {
                add(
                    serde_json::to_string(&("spec", EntityKind::System, system))?,
                    owner.clone(),
                );
            }
            if let Some(projectile) = reference_id(data, "projectileSpecId") {
                add(
                    serde_json::to_string(&("spec", EntityKind::Projectile, projectile))?,
                    owner.clone(),
                );
            }
            if let Some(weapons) = data.get("builtInWeapons").and_then(Value::as_object) {
                for weapon in weapons.values().filter_map(Value::as_str) {
                    add(
                        serde_json::to_string(&("spec", EntityKind::Weapon, weapon))?,
                        owner.clone(),
                    );
                }
            }
            if let Some(groups) = data.get("weaponGroups").and_then(Value::as_array) {
                for group in groups {
                    if let Some(weapons) = group.get("weapons").and_then(Value::as_object) {
                        for weapon in weapons.values().filter_map(Value::as_str) {
                            add(
                                serde_json::to_string(&("spec", EntityKind::Weapon, weapon))?,
                                owner.clone(),
                            );
                        }
                    }
                }
            }
            for (_, module) in variant_modules::active_modules(data.get("modules")) {
                add(
                    serde_json::to_string(&("spec", EntityKind::Variant, &module))?,
                    owner.clone(),
                );
            }
        }
        let wings = match wings {
            Some(index) => index,
            None => JointCsvIndex::load(session, CsvTableKey::Wings)?,
        };
        for row in wings.rows.values() {
            if let (Some(id), Some(variant)) = (
                row.data.get("id").and_then(Value::as_str),
                row.data.get("variant").and_then(Value::as_str),
            ) {
                add(
                    serde_json::to_string(&("spec", EntityKind::Variant, variant))?,
                    format!("Wing:{id}"),
                );
            }
        }
    }
    let direct = references;
    let mut references = records
        .iter()
        .filter_map(|record| {
            direct
                .get(&record.key)
                .map(|owners| (record.key.clone(), owners.clone()))
        })
        .collect::<BTreeMap<_, _>>();
    for owners in references.values_mut() {
        let mut pending = owners.iter().cloned().collect::<Vec<_>>();
        while let Some(owner) = pending.pop() {
            if let Some(key) = owner_keys.get(&owner)
                && let Some(parents) = direct.get(key)
            {
                for parent in parents {
                    if owners.insert(parent.clone()) {
                        pending.push(parent.clone());
                    }
                }
            }
        }
    }
    Ok(references)
}

struct JointCsvRow {
    row_key: String,
    data: Arc<Map<String, Value>>,
    source: EntityFileLocation,
    version: FileVersion,
}
struct JointCsvIndex {
    write: EntityFileLocation,
    version: FileVersion,
    rows: BTreeMap<String, JointCsvRow>,
}
impl JointCsvIndex {
    fn record(
        &self,
        table: CsvTableKey,
        key: String,
        identity: BTreeMap<String, String>,
        parent: &str,
        ordinal: usize,
    ) -> AppResult<JointEditRecord> {
        let found = self.rows.get(&serde_json::to_string(&identity)?);
        let row_key = found
            .filter(|row| row.source.source == ResourceSource::Mod)
            .map(|row| row.row_key.clone())
            .unwrap_or_else(|| format!("{}:new:joint-{ordinal}", table.as_str()));
        Ok(JointEditRecord {
            document: None,
            composition: None,
            variant_layers: BTreeMap::new(),
            key,
            target: JointRecordTarget::Csv {
                table,
                row_key,
                identity,
                write: self.write.clone(),
            },
            source: found.map(|row| row.source.clone()),
            source_version: found.map(|row| row.version.clone()),
            value: found
                .map(|row| JointValue::Present(Value::Object(row.data.as_ref().clone())))
                .unwrap_or(JointValue::Missing),
            base_versions: vec![self.version.clone()],
            resource_refs: BTreeMap::new(),
            referenced_by: vec![parent.into()],
        })
    }
    fn load(session: &ProjectSession, table: CsvTableKey) -> AppResult<Self> {
        Self::with_staged(session, table, None)
    }
    fn with_staged(
        session: &ProjectSession,
        table: CsvTableKey,
        staged: Option<&[SessionCsvRow]>,
    ) -> AppResult<Self> {
        let relative = csv_table_spec(table).rel_path;
        let boundary = FsRootBoundary::new(Path::new(&session.manifest.mod_root), "joint CSV")?;
        let path = boundary.resolve_relative(relative, "joint CSV")?;
        #[cfg(test)]
        work_counts::record("joint-csv-index", &path);
        let write = location(ResourceSource::Mod, boundary.root(), relative);
        let loaded;
        let (version, mod_rows) = if let Some(rows) = staged {
            // The write layer assigns the final version to every local record of this table.
            (versions::version_for_path(session, relative), rows)
        } else {
            loaded = if path
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(&path))?
            {
                csv_tables::read_versioned_table_rows(session, table, &path)?
            } else {
                let (_, rows, _) = csv_tables::read_table_snapshot(session, table)?;
                (
                    versions::version_for_path(session, relative),
                    Arc::new(rows),
                )
            };
            (loaded.0, loaded.1.as_slice())
        };
        let mut catalog = Self {
            write: write.clone(),
            version: version.clone(),
            rows: BTreeMap::new(),
        };
        catalog.add_rows(table, mod_rows, &write, &version)?;
        for view in &session.references {
            let rows = view.table(table)?;
            let location = view.location(relative);
            let version = versions::version_for_path(&view.session, relative);
            catalog.add_rows(table, &rows, &location, &version)?;
        }
        if let Some(root) = &session.manifest.starsector_root {
            let core = Path::new(root).join("starsector-core");
            let source_path = core.join(relative);
            if source_path.exists() {
                let source = location(ResourceSource::Core, &core, relative);
                let (source_version, source_csv) = io::read_versioned_csv(&source_path)?;
                let csv = project_csv(&source_csv, &source_path);
                let rows = csv
                    .rows
                    .into_iter()
                    .enumerate()
                    .map(|(index, row)| SessionCsvRow {
                        source_row: Some(index),
                        row_key: format!("core:{}:row:{index}", table.as_str()),
                        data: row.data.into(),
                        is_comment: row.is_comment,
                    })
                    .collect::<Vec<_>>();
                catalog.add_rows(table, &rows, &source, &source_version)?;
            }
        }
        Ok(catalog)
    }
    fn add_rows(
        &mut self,
        table: CsvTableKey,
        rows: &[SessionCsvRow],
        source: &EntityFileLocation,
        version: &FileVersion,
    ) -> AppResult<()> {
        for row in rows.iter().filter(|row| !row.is_comment) {
            let Some(id) = row
                .data
                .get(csv_table_spec(table).entity_id_field)
                .and_then(Value::as_str)
            else {
                continue;
            };
            let mut identity = BTreeMap::from([("id".to_string(), id.to_string())]);
            if table == CsvTableKey::Descriptions {
                identity.insert(
                    "type".into(),
                    row.data
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .into(),
                );
            }
            self.rows
                .entry(serde_json::to_string(&identity)?)
                .or_insert_with(|| JointCsvRow {
                    row_key: row.row_key.clone(),
                    data: row.data.clone(),
                    source: source.clone(),
                    version: version.clone(),
                });
        }
        Ok(())
    }
}
