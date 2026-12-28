use super::descriptions::DescriptionRename;
use super::{descriptions, variant_references};
use crate::domain::{
    entity_construction, entity_definitions, entity_identity, json_composition, save_edits, schema,
};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder};
use crate::models::file_content::{JsonFileContent, JsonSource, JsonWrite, SaveLayout};
use crate::models::file_value::Value as FileValue;
use crate::models::{
    CsvTableKey, EntityEditTarget, EntityFileLocation, EntityIdentityChange, EntityKind,
    EntityLinkedRecord, EntityTargetState, JsonComposition, JsonWriteOptions, ResourceSource,
    SaveEdit, SpecSave, WriteContentTarget, WriteResult, file_content_id,
};
use crate::parsers;
use crate::services::project::model::{self, ProjectSession};
use crate::services::project::query::{
    entity_targets,
    json_layers::{self, JsonLayerBatch},
    skin_engines::{self, CandidateSpecs},
};
use crate::services::project::session::{
    csv_tables,
    csv_writes::{CsvTableDraft, PreparedCsvTable},
    lock_session, session_handle,
};
use crate::services::project::write::entity_write::replace_paths;
use serde_json::Value;
use std::path::Path;
use std::slice;
use std::sync::Arc;

fn content_schema(kind: EntityKind) -> Option<&'static Value> {
    match kind {
        EntityKind::Skill | EntityKind::Mission => None,
        _ => Some(parsers::bundled_schema(schema::entity_schema_id(kind))),
    }
}
pub(in crate::services::project) fn has_local_id(kind: EntityKind, data: &Value) -> bool {
    let id = entity_definitions::entity_spec_definition(kind)
        .expect("file kind")
        .id_field;
    data[id].as_str().is_some_and(|value| !value.is_empty())
}

pub(in crate::services::project::write) fn checked_composition(
    batch: &mut Option<JsonLayerBatch>,
    session: &ProjectSession,
    path: &str,
) -> AppResult<JsonComposition> {
    let layers = match batch {
        Some(layers) => layers,
        None => batch.insert(JsonLayerBatch::new(session)?),
    };
    let composition = layers.read(path)?;
    for layer in &composition.layers {
        // A cached Core or reference layer can outlive the bytes used to compose it.
        io::verify_versions(&layer.source.root, slice::from_ref(&layer.version))?;
        if !layer.data.is_object() {
            return Err(
                AppError::message("json.merge_type", "Expected object layer sources").at_path(path),
            );
        }
    }
    Ok(composition)
}

pub(in crate::services::project::write) struct SpecBaseline {
    pub effective: Value,
    complete: bool,
}

impl SpecBaseline {
    pub(in crate::services::project::write) fn read(
        kind: EntityKind,
        source: &JsonSource,
        previous: Option<&JsonComposition>,
        location: &EntityFileLocation,
    ) -> AppResult<Self> {
        let data = source.content.to_json()?;
        let complete = has_local_id(kind, &data);
        let effective = if let Some(previous) = previous {
            // A selected Core or reference file can already be part of the old path.
            // Appending its arrays again would change the baseline for unchanged issues.
            let included = location.source != ResourceSource::Mod
                && !previous.replace
                && previous.layers.iter().any(|layer| {
                    io::same_physical_path(Path::new(&layer.source.path), Path::new(&location.path))
                });
            let supplement = if included {
                Value::Object(Default::default())
            } else {
                data
            };
            json_composition::compose_game_json(previous, &supplement)?
        } else {
            data
        };
        Ok(Self {
            effective,
            complete,
        })
    }
}

#[derive(Clone, Copy)]
pub(in crate::services::project::write) enum SpecOrigin<'a> {
    Read(&'a Path),
    Draft,
    Create,
    Rename(&'a SpecBaseline),
}

/// The destination's effective identity and required fields must match whether a file
/// was requested by its own ID or as part of editing its registration.
pub(in crate::services::project::write) fn checked_spec(
    kind: EntityKind,
    next: &str,
    composition: &JsonComposition,
    local: &Value,
    origin: SpecOrigin<'_>,
    invalid: impl FnOnce(String) -> AppError,
) -> AppResult<Value> {
    let field = entity_definitions::entity_spec_definition(kind)
        .expect("file kind")
        .id_field;
    let effective = json_composition::compose_game_json(composition, local)?;
    let matched = match origin {
        SpecOrigin::Read(path) => file_content_id(effective[field].as_str(), path) == next,
        _ => effective[field] == next,
    };
    if !matched {
        return Err(invalid(format!(
            "The effective identity in {field} is hidden by another source (expected {next})"
        )));
    }
    if matches!(origin, SpecOrigin::Read(_) | SpecOrigin::Draft) {
        return Ok(effective);
    }
    // Indexed documents have dedicated validation in their save path.
    if !matches!(
        kind,
        EntityKind::Variant | EntityKind::Skin | EntityKind::Faction
    ) {
        let definition = parsers::bundled_schema(schema::entity_schema_id(kind));
        let prior = match origin {
            SpecOrigin::Rename(previous) => Some((&previous.effective, previous.complete)),
            _ => None,
        };
        schema::validate_document_change(definition, prior, &effective, true)?;
    }
    Ok(effective)
}

pub(in crate::services::project) fn validate_entity_content_in(
    session: &ProjectSession,
    kind: EntityKind,
    relative: &str,
    data: &Value,
    replacing: bool,
    composition: Option<&JsonComposition>,
) -> AppResult<()> {
    let effective = effective_data(data, replacing, composition)?;
    validate_fields(session, kind, relative, data, &effective, composition)?;
    if matches!(kind, EntityKind::Ship | EntityKind::Skin) {
        let field = entity_definitions::entity_spec_definition(kind)
            .expect("hull kind")
            .id_field;
        let id = file_content_id(data[field].as_str(), Path::new(relative));
        let proposed = CandidateSpecs::from([((kind, id), Some(effective))]);
        skin_engines::validate_candidates(session, &proposed)?;
    }
    Ok(())
}

pub(in crate::services::project) fn effective_data(
    data: &Value,
    replacing: bool,
    composition: Option<&JsonComposition>,
) -> AppResult<Value> {
    let mut composition = composition.cloned().unwrap_or_default();
    composition.replace |= replacing;
    json_composition::compose_game_json(&composition, data)
}

/// Field checks run immediately. Cross-document constraints run once the entire batch is known.
pub(in crate::services::project) fn validate_fields(
    session: &ProjectSession,
    kind: EntityKind,
    relative: &str,
    data: &Value,
    effective: &Value,
    previous: Option<&JsonComposition>,
) -> AppResult<()> {
    let Some(definition) = content_schema(kind) else {
        return Ok(());
    };
    let mut issues = Vec::new();
    let mut code = "config.shape_invalid";
    let mut collect = |result: AppResult<()>| {
        if let Err(error) = result {
            if issues.is_empty() {
                code = error.code();
            }
            issues.extend(error.field_problems());
        }
    };
    let complete = has_local_id(kind, data);
    if !complete {
        collect(schema::validate_partial_document(definition, effective));
    } else if matches!(
        kind,
        EntityKind::Faction | EntityKind::Variant | EntityKind::Skin
    ) {
        collect(schema::validate_document(definition, effective));
    }
    if kind == EntityKind::Weapon && complete && effective.get("specClass").is_some() {
        collect(entity_construction::validate_weapon_editor_spec(
            effective,
            &Path::new(&session.manifest.mod_root).join(relative),
            definition,
        ));
    }
    if complete && matches!(kind, EntityKind::Ship | EntityKind::Projectile) {
        issues.extend(
            schema::document_issues(definition, effective, true)
                .into_iter()
                .filter(|issue| {
                    matches!(
                        issue.code.as_str(),
                        "spec.coordinate_invalid"
                            | "spec.builtin_slot_missing"
                            | "spec.slot_id_duplicate"
                    )
                }),
        );
    }
    // The field path alone cannot distinguish a retained incomplete point from a new one.
    let tracked = |code: &str| {
        matches!(
            code,
            "spec.coordinate_invalid" | "spec.builtin_slot_missing"
        )
    };
    let keep_previous = issues.iter().any(|issue| tracked(&issue.code));
    let check_slots = kind == EntityKind::Ship && effective["weaponSlots"].is_array();
    if (keep_previous || check_slots)
        && let Some(saved) = session.spec_records(kind).and_then(|records| {
            records.values().find(|record| {
                record.location.rel_path == relative
                    && record.location.source == ResourceSource::Mod
            })
        })
    {
        let original = saved.document.content.to_json()?;
        let before = effective_data(&original, false, previous)?;
        if keep_previous {
            let mut old =
                schema::document_issues(definition, &before, has_local_id(kind, &original));
            old.retain(|issue| tracked(&issue.code));
            schema::retain_changed_issues(&mut issues, &before, effective, &old);
        }
        if check_slots {
            schema::check_builtin_renames(definition, &before, effective, &mut issues);
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(AppError::Validation { code, issues })
    }
}
pub fn prepare_spec_save(
    input: &mut SpecSave,
    edits: &[SaveEdit],
    identities: &[EntityIdentityChange],
) -> AppResult<()> {
    for identity in identities {
        if identity.before.kind == input.target.kind && identity.before.id == input.target.id {
            input.target = identity.after.clone();
        }
    }
    if io::source_recreation_allowed(&input.mod_root, &input.target.write.path)
        && !Path::new(&input.target.write.path).exists()
    {
        return Ok(());
    }
    let snapshot = entity_targets::query_entity_edit_target(
        &input.session_id,
        input.target.kind,
        &input.target.id,
    )?;
    input.target = snapshot.target;
    input.base_versions = snapshot.base_versions;
    if !edits.is_empty() && Path::new(&input.target.write.path).is_file() {
        input.document = save_edits::prepare_json_write(
            Arc::new(io::read_json_file(Path::new(&input.target.write.path))?),
            edits,
            input.document.layout,
        )?;
    }
    Ok(())
}
fn content_id<'a>(target: &'a EntityEditTarget, request: &'a JsonWrite) -> &'a str {
    let field = entity_definitions::entity_spec_definition(target.kind)
        .expect("specification definition")
        .id_field;
    match request.content.get(field) {
        Some(FileValue::Text(text)) => text
            .as_str()
            .filter(|text| !text.is_empty())
            .unwrap_or(&target.id),
        _ => &target.id,
    }
}
pub fn write_spec_request(input: &SpecSave) -> AppResult<WriteResult<JsonFileContent>> {
    entity_targets::require_entity_version_scope(
        &input.session_id,
        input.target.kind,
        &input.target.id,
        &input.base_versions,
    )?;
    let next = content_id(&input.target, &input.document).to_owned();
    save_entity_spec(
        &input.session_id,
        &input.target,
        &next,
        &input.document,
        &input.json_write,
    )
}
pub(in crate::services::project) struct StagedEntityWrite {
    pub document: JsonSource,
    pub identity: EntityIdentityChange,
    pub linked_csv: Option<(CsvTableKey, CsvTableDraft)>,
    pub description_rename: Option<DescriptionRename>,
}
pub(in crate::services::project) struct ValidatedEntityContent<'a> {
    explicit_description: bool,
    previous: Option<&'a JsonComposition>,
}
pub(in crate::services::project) fn prepare_candidate<'a>(
    session: &ProjectSession,
    target: &EntityEditTarget,
    data: &Value,
    effective: &Value,
    previous: Option<&'a JsonComposition>,
) -> AppResult<ValidatedEntityContent<'a>> {
    validate_fields(
        session,
        target.kind,
        &target.write.rel_path,
        data,
        effective,
        previous,
    )
    .map_err(|error| error.at_path(&target.write.path))?;
    Ok(ValidatedEntityContent {
        explicit_description: data.get("descriptionId").is_some(),
        previous,
    })
}

fn prepare_entity_content<'a>(
    session: &ProjectSession,
    target: &EntityEditTarget,
    request: &JsonWrite,
    options: &JsonWriteOptions,
    composition: Option<&'a JsonComposition>,
) -> AppResult<ValidatedEntityContent<'a>> {
    let data = request.content.to_json()?;
    validate_entity_content_in(
        session,
        target.kind,
        &target.write.rel_path,
        &data,
        options.replaces(&target.write.rel_path),
        composition,
    )
    .map_err(|error| error.at_path(&target.write.path))?;
    Ok(ValidatedEntityContent {
        explicit_description: data.get("descriptionId").is_some(),
        previous: composition,
    })
}
pub(in crate::services::project) fn stage_entity_content(
    session: &mut ProjectSession,
    builder: &mut FileChangeSetBuilder,
    target: &EntityEditTarget,
    next: &str,
    request: &JsonWrite,
    options: &JsonWriteOptions,
    composition: Option<&JsonComposition>,
) -> AppResult<StagedEntityWrite> {
    let validated = prepare_entity_content(session, target, request, options, composition)?;
    stage_validated_entity(session, builder, target, next, request, options, &validated)
}
pub(in crate::services::project) fn stage_validated_entity(
    session: &mut ProjectSession,
    builder: &mut FileChangeSetBuilder,
    target: &EntityEditTarget,
    next: &str,
    request: &JsonWrite,
    options: &JsonWriteOptions,
    validated: &ValidatedEntityContent<'_>,
) -> AppResult<StagedEntityWrite> {
    let definition =
        entity_definitions::entity_spec_definition(target.kind).expect("file entity definition");
    let next = entity_identity::validate_entity_id(next, definition.invalid_id_message)?;
    let mut current =
        entity_targets::describe_entity_target(session, target.kind, &target.id)?.target;
    if current.source.is_none() {
        current.source.clone_from(&target.source);
    }
    if current != *target {
        return Err(AppError::message(
            "spec.target_changed",
            format!(
                "{}文件或关联的表格行已有变化，请载入外部版本",
                definition.display_name
            ),
        ));
    }
    let relative = if options.keep_filename || next == target.id {
        target.write.rel_path.clone()
    } else if target.state == EntityTargetState::Create {
        definition.default_rel_path(next)
    } else {
        io::forward_slash_path(
            &Path::new(&target.write.rel_path)
                .with_file_name(format!("{next}{}", definition.extension)),
        )
    };
    let mut after = target.clone();
    after.id = next.into();
    after.state = EntityTargetState::Existing;
    after.write = entity_targets::location(&session.manifest.mod_root, &relative);
    after.source = Some(after.write.clone());
    let source: Option<Arc<JsonSource>> = if Path::new(&target.write.path).is_file() {
        Some(Arc::new(io::read_json_file(Path::new(&target.write.path))?))
    } else if let Some(source) = session.documents.get(&target.write.rel_path) {
        Some(source.clone())
    } else if let Some(source) = &target.source {
        Some(Arc::new(
            session.read_spec_source(target.kind, &target.id, source)?.1,
        ))
    } else {
        None
    };
    let mut declared = validated.explicit_description;
    if target.kind == EntityKind::Ship
        && next != target.id
        && !declared
        && let Some(original) = source.as_deref()
    {
        let prior = SpecBaseline::read(
            target.kind,
            original,
            validated.previous,
            target.source.as_ref().unwrap_or(&target.write),
        )?;
        declared = prior.effective.get("descriptionId").is_some();
    }
    let document = match source {
        Some(source) => source.write(request)?,
        None => JsonSource::create(request)?,
    };
    if target.state == EntityTargetState::Existing && target.write.rel_path != relative {
        builder.rename_text_file(&target.write.rel_path, &relative, document.text.to_string())?;
    } else {
        builder.text_file(&relative, Some(document.text.to_string()))?;
    }
    let linked_csv = if next != target.id {
        if let Some(EntityLinkedRecord::Csv { table, row_key }) = &target.linked_record {
            csv_tables::ensure_registered_table_rows(session, *table)?;
            let mut draft = CsvTableDraft::read(session, *table)?;
            let row = draft
                .rows
                .iter_mut()
                .find(|row| row.row_key == *row_key)
                .ok_or_else(|| AppError::message("csv.row_key_unknown", "关联的表格行已变化"))?;
            row.data_mut()
                .insert("id".into(), Value::String(next.into()));
            Some((*table, draft))
        } else {
            None
        }
    } else {
        None
    };
    let description_rename =
        descriptions::description_rename(target.kind, &target.id, next, declared);
    Ok(StagedEntityWrite {
        document,
        identity: EntityIdentityChange {
            before: target.clone(),
            after,
        },
        linked_csv,
        description_rename,
    })
}
pub fn save_entity_spec(
    session_id: &str,
    target: &EntityEditTarget,
    next: &str,
    request: &JsonWrite,
    options: &JsonWriteOptions,
) -> AppResult<WriteResult<JsonFileContent>> {
    write_entity_file(
        session_id,
        target,
        next,
        request,
        options,
        |after, document| {
            Ok((
                WriteContentTarget::Spec {
                    target: Box::new(after.clone()),
                },
                JsonFileContent::from(document),
            ))
        },
    )
}

pub(super) fn write_entity_file<T>(
    session_id: &str,
    target: &EntityEditTarget,
    next: &str,
    request: &JsonWrite,
    options: &JsonWriteOptions,
    prepare: impl FnOnce(&EntityEditTarget, &JsonSource) -> AppResult<(WriteContentTarget, T)>,
) -> AppResult<WriteResult<T>> {
    let mut builder = FileChangeSetBuilder::new(Path::new(&target.write.root))?;
    let handle = session_handle(session_id)?;
    let mut session = lock_session(&handle)?;
    let composition = json_layers::json_composition(&session, &target.write.rel_path)?;
    let staged = stage_entity_content(
        &mut session,
        &mut builder,
        target,
        next,
        request,
        options,
        Some(&composition),
    )?;
    let staged = stage_associations(&mut session, &mut builder, staged, options)?;
    let (target, content) = prepare(&staged.identity.after, &staged.document)?;
    let mut result = WriteResult::from_content(builder.apply()?, target, content);
    for output in staged.outputs {
        output.accept(&mut session);
    }
    result.identity_changes.push(staged.identity);
    Ok(result)
}

pub(in crate::services::project) struct PreparedEntity {
    pub identity: EntityIdentityChange,
    pub outputs: Vec<PreparedCsvTable>,
    pub description: Option<DescriptionRename>,
    document: JsonSource,
}

pub(in crate::services::project) fn stage_associations(
    session: &mut ProjectSession,
    builder: &mut FileChangeSetBuilder,
    staged: StagedEntityWrite,
    options: &JsonWriteOptions,
) -> AppResult<PreparedEntity> {
    let mut tables = staged.linked_csv.into_iter().collect::<Vec<_>>();
    let mut description = None;
    if let Some(rename) = staged.description_rename {
        csv_tables::ensure_registered_table_rows(session, CsvTableKey::Descriptions)?;
        if let Some(edits) = descriptions::prepare_description_renames(session, &[rename])? {
            description = edits.moved.into_iter().next();
            tables.push((CsvTableKey::Descriptions, edits.table));
        }
    }
    variant_references::stage_variant_parents(
        session,
        &staged.identity.before,
        &staged.identity.after,
        builder,
    )?;
    let mut outputs = Vec::new();
    for (key, table) in tables {
        let output = table.output(SaveLayout::PreserveStructure)?;
        builder.text_file(
            model::csv_table_spec(key).rel_path,
            Some(output.document.source.to_string()),
        )?;
        outputs.push(table.prepare(output));
    }
    replace_paths::stage_replace_paths(builder, options)?;
    Ok(PreparedEntity {
        description,
        document: staged.document,
        identity: staged.identity,
        outputs,
    })
}
