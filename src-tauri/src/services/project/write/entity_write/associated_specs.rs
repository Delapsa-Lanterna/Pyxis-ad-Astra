use super::associated_spec_preparation::verify_associated_spec_file;
use super::content::{self, SpecBaseline, SpecOrigin};
use super::descriptions::{self, DescriptionRename};
use crate::domain::document_edit::JsonDraft;
use crate::domain::schema::ScalarKind;
use crate::domain::schema::ScalarRule;
use crate::domain::{entity_construction, entity_definitions, entity_identity, schema};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder};
use crate::models::file_content::DraftEdit;
use crate::models::file_content::{JsonSource, JsonWrite, SaveLayout};
use crate::models::file_value::Value as FileValue;
use crate::models::{
    AssociatedSpecChange, AssociatedSpecMode, AssociatedSpecWrite, CsvTableKey,
    EntityIdentityChange, EntityKind, EntityTargetState, JsonWriteOptions, ResourceSource,
};
use crate::parsers;
use crate::services::project::model::ProjectSession;
use crate::services::project::query::json_layers::JsonLayerBatch;
use crate::services::project::sources::core;
use crate::services::project::sources::documents::LoadedSpecRecord;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

pub(in crate::services::project::write) struct AssociationBatch<'a> {
    pub options: &'a JsonWriteOptions,
    pub layers: &'a mut Option<JsonLayerBatch>,
    pub validate_template: bool,
    pub invalid: fn(String) -> AppError,
}

pub(in crate::services::project) struct StagedAssociatedSpec {
    pub identity: EntityIdentityChange,
    pub description_rename: Option<DescriptionRename>,
    pub read_record: Option<LoadedSpecRecord>,
    pub effective: Option<Value>,
}
fn id(source: &JsonSource, field: &str, path: &str) -> String {
    source
        .content
        .get(field)
        .and_then(|value| match value {
            FileValue::Text(text) => text.as_str(),
            _ => None,
        })
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            Path::new(path)
                .file_stem()
                .expect("spec filename")
                .to_string_lossy()
                .into_owned()
        })
}
fn template_schema(kind: EntityKind) -> &'static Value {
    parsers::bundled_schema(match kind {
        EntityKind::Ship => "spec-ship",
        EntityKind::Weapon => "spec-weapon",
        EntityKind::System => "spec-system",
        _ => unreachable!("associated specification kind"),
    })
}
pub(in crate::services::project::write) fn stage_associated_spec(
    session: &ProjectSession,
    builder: &mut FileChangeSetBuilder,
    table: CsvTableKey,
    spec: &AssociatedSpecWrite,
    batch: &mut AssociationBatch<'_>,
) -> AppResult<StagedAssociatedSpec> {
    let AssociatedSpecWrite {
        change,
        target,
        resolution,
    } = spec;
    let resolution = resolution.as_ref();
    let options = batch.options;
    let definition = entity_definitions::associated_spec_definition(table)
        .ok_or_else(|| AppError::message("table.no_associated_spec", "这张表没有关联文件"))?;
    let next = entity_identity::validate_entity_id(change.id(), definition.invalid_id_message)?;
    if target.kind != definition.entity_kind {
        return Err(AppError::message(
            "table.associated_spec_kind_mismatch",
            "关联文件的类型与这张表不匹配",
        ));
    }
    let relative = resolution
        .map(|resolution| resolution.destination.location.rel_path.clone())
        .unwrap_or_else(|| target.write.rel_path.clone());
    let mut description_rename = None;
    let mut read_record = None;
    let mut effective = None;
    match change {
        AssociatedSpecChange::Delete { .. } => {
            builder.text_file(&target.write.rel_path, None)?;
        }
        AssociatedSpecChange::Create { create } | AssociatedSpecChange::Rename { create, .. } => {
            if create.table() != table {
                return Err(AppError::message(
                    "table.associated_spec_kind_mismatch",
                    "无法为这张表创建此类文件",
                ));
            }
            let resolution = resolution.ok_or_else(|| {
                AppError::message(
                    "spec.preparation_required",
                    "请先确认关联文件的处理方式再保存",
                )
            })?;
            definition.validate_rel_path(&relative, "关联文件的保存路径无效")?;
            if !io::same_physical_path(
                Path::new(&resolution.destination.location.root),
                builder.root(),
            ) {
                return Err(AppError::message(
                    "path.outside_root",
                    "关联文件必须保存在当前 Mod 内",
                ));
            }
            verify_associated_spec_file(&resolution.destination)?;
            if let Some(original) = &resolution.original {
                let core = original.location.source == ResourceSource::Core
                    && session
                        .manifest
                        .starsector_root
                        .as_ref()
                        .map(|game| core::core_dir(game))
                        .transpose()?
                        .is_some_and(|root| {
                            io::same_physical_path(&root, Path::new(&original.location.root))
                        });
                if original.location.source != ResourceSource::Mod
                    && !core
                    && target.source.as_ref() != Some(&original.location)
                {
                    return Err(AppError::message(
                        "spec.target_changed",
                        "用于创建关联文件的原文件已变化",
                    ));
                }
                if original.location.source == ResourceSource::Mod {
                    definition
                        .validate_rel_path(&original.location.rel_path, "关联文件的原路径无效")?;
                    if !io::same_physical_path(Path::new(&original.location.root), builder.root()) {
                        return Err(AppError::message(
                            "path.outside_root",
                            "原文件不属于当前 Mod",
                        ));
                    }
                }
                verify_associated_spec_file(original)?;
            }
            let original = resolution
                .original
                .as_ref()
                .filter(|file| file.version.fingerprint.is_some() && file.problem.is_none());
            let mut moved = false;
            let local;
            let baseline;
            let origin;
            if resolution.mode == AssociatedSpecMode::Read {
                if let Some(original) = original {
                    let source = io::read_json_file(Path::new(&original.location.path))?;
                    if id(&source, definition.id_field, &original.location.path) != target.id {
                        return Err(AppError::message(
                            "spec.target_changed",
                            "原文件中的 ID 已变化",
                        ));
                    }
                }
                let source = Arc::new(io::read_json_file(&builder.root().join(&relative))?);
                if id(&source, definition.id_field, &relative) != next {
                    return Err(AppError::message(
                        "spec.path_id_mismatch",
                        "关联文件的 ID 与表格中的 ID 不一致",
                    ));
                }
                local = source.content.to_json()?;
                origin = SpecOrigin::Read(Path::new(&relative));
                read_record = Some(LoadedSpecRecord {
                    id: next.into(),
                    location: resolution.destination.location.clone(),
                    data: local.clone(),
                    document: source,
                });
            } else {
                let source = if let Some(original) = original {
                    let source = Arc::new(io::read_json_file(Path::new(&original.location.path))?);
                    if id(&source, definition.id_field, &original.location.path) != target.id {
                        return Err(AppError::message(
                            "spec.path_id_mismatch",
                            "原文件中的 ID 已变化",
                        ));
                    }
                    let prior = content::checked_composition(
                        batch.layers,
                        session,
                        &original.location.rel_path,
                    )?;
                    baseline =
                        SpecBaseline::read(target.kind, &source, Some(&prior), &original.location)?;
                    origin = SpecOrigin::Rename(&baseline);
                    description_rename = descriptions::description_rename(
                        target.kind,
                        &target.id,
                        next,
                        baseline.effective.get("descriptionId").is_some(),
                    );
                    let draft = rename_document(&source, definition.id_field, next)?;
                    draft.save(if options.preserve_structure {
                        SaveLayout::PreserveStructure
                    } else {
                        SaveLayout::Expanded
                    })?
                } else {
                    let value = entity_construction::create_associated_spec(create);
                    origin = if batch.validate_template {
                        SpecOrigin::Create
                    } else {
                        SpecOrigin::Draft
                    };
                    description_rename = descriptions::description_rename(
                        target.kind,
                        &target.id,
                        next,
                        value.get("descriptionId").is_some(),
                    );
                    let prepared = if target.kind == EntityKind::Skill {
                        schema::prepare_value(&value)?
                    } else {
                        schema::prepare_document(&value, template_schema(target.kind))?
                    };
                    Arc::new(JsonSource::create(&JsonWrite {
                        content: prepared.value,
                        target: prepared.target,
                        layout: SaveLayout::Expanded,
                    })?)
                };
                local = source.content.to_json()?;
                if target.kind == EntityKind::Weapon {
                    entity_construction::validate_weapon_spec_class(
                        &local,
                        &builder.root().join(&relative),
                        parsers::bundled_schema("spec-weapon"),
                    )?;
                }
                if let Some(original) = original.filter(|original| {
                    original.location.source == ResourceSource::Mod
                        && original.location.rel_path != relative
                        && (resolution.destination.version.fingerprint.is_none()
                            || io::same_physical_path(
                                Path::new(&original.location.path),
                                &builder.root().join(&relative),
                            ))
                }) {
                    builder.rename_text_file(
                        &original.location.rel_path,
                        &relative,
                        source.text.to_string(),
                    )?;
                    moved = true;
                } else {
                    builder.text_file(&relative, Some(source.text.to_string()))?;
                }
            }
            let mut composition = content::checked_composition(batch.layers, session, &relative)?;
            composition.replace |= options.replaces(&relative);
            effective = Some(
                content::checked_spec(
                    target.kind,
                    next,
                    &composition,
                    &local,
                    origin,
                    batch.invalid,
                )
                .map_err(|error| error.at_path(builder.root().join(&relative)))?,
            );
            if !moved
                && let Some(original) = resolution.original.as_ref().filter(|file| {
                    file.location.source == ResourceSource::Mod
                        && file.version.fingerprint.is_some()
                        && !io::same_physical_path(
                            Path::new(&file.location.path),
                            &builder.root().join(&relative),
                        )
                })
            {
                builder.text_file(&original.location.rel_path, None)?;
            }
        }
    }
    let mut after = target.clone();
    after.id = next.into();
    after.write.rel_path = relative;
    after.write.path = builder
        .root()
        .join(&after.write.rel_path)
        .to_string_lossy()
        .into_owned();
    after.state = if matches!(change, AssociatedSpecChange::Delete { .. }) {
        EntityTargetState::Create
    } else {
        EntityTargetState::Existing
    };
    after.source = (after.state == EntityTargetState::Existing).then(|| after.write.clone());
    Ok(StagedAssociatedSpec {
        identity: EntityIdentityChange {
            before: target.clone(),
            after,
        },
        description_rename,
        read_record,
        effective,
    })
}
pub(in crate::services::project) fn accept_read_record(
    session: &mut ProjectSession,
    kind: EntityKind,
    record: LoadedSpecRecord,
) {
    Arc::make_mut(&mut session.documents)
        .insert(record.location.rel_path.clone(), record.document.clone());
    let records = match kind {
        EntityKind::Ship => &mut session.ship_files,
        EntityKind::Weapon => &mut session.weapon_specs,
        EntityKind::System => &mut session.system_files,
        EntityKind::Skill => &mut session.skill_files,
        _ => unreachable!("associated kind"),
    };
    Arc::make_mut(records).insert(record.id.clone(), record);
    match kind {
        EntityKind::Ship => session.manifest.entity_summaries.ships = session.ship_files.len(),
        EntityKind::Weapon => {
            session.manifest.entity_summaries.weapons = session.weapon_specs.len()
        }
        EntityKind::System => {
            session.manifest.entity_summaries.systems = session.system_files.len()
        }
        EntityKind::Skill => session.manifest.entity_summaries.skills = session.skill_files.len(),
        _ => unreachable!("associated kind"),
    }
}
pub(in crate::services::project) fn rename_document(
    source: &Arc<JsonSource>,
    field: &str,
    next: &str,
) -> AppResult<JsonDraft> {
    let mut draft = JsonDraft::open(source.clone());
    let value = ScalarRule {
        kind: ScalarKind::Text,
        minimum: None,
        maximum: None,
    }
    .prepare(next)?;
    if source.content.get(field).is_some() {
        draft.replace(&[field.into()], value)?;
    } else {
        let FileValue::Object(fields) = &source.content else {
            unreachable!("JSON root")
        };
        draft.edit(&DraftEdit::ObjectSplice {
            path: Vec::new(),
            index: fields.len(),
            delete: 0,
            insert: vec![(field.into(), value)],
        })?;
    }
    Ok(draft)
}
