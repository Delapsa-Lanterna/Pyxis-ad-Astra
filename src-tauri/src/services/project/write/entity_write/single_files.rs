use super::content;
use crate::domain::entity_definitions::{self, EntitySpecDefinition};
use crate::domain::entity_identity;
use crate::errors::{AppError, AppResult};
use crate::io::FileChangeSetBuilder;
use crate::models::file_value::Value as FileValue;
use crate::models::{
    EntityEditTarget, EntityKind, EntityTargetState, JsonFileDelete, JsonFileSave,
    WriteContentTarget, WriteResult,
};
use crate::services::project::query::entity_targets;
use crate::services::project::sources::json_documents;
use serde_json::Value;
use std::path::Path;

pub fn spec_entity_definition(kind: EntityKind) -> AppResult<&'static EntitySpecDefinition> {
    entity_definitions::entity_spec_definition(kind)
        .ok_or_else(|| AppError::message("spec.kind_unknown", "这类内容没有对应的 JSON 规格文件"))
}
pub fn save_file_entity(input: &JsonFileSave, kind: EntityKind) -> AppResult<WriteResult<Value>> {
    entity_targets::require_entity_version_scope(
        &input.session_id,
        kind,
        input.previous_id.as_deref().unwrap_or(&input.next_id),
        &input.base_versions,
    )?;
    json_file_save_context(
        &input.session_id,
        kind,
        input.previous_id.as_deref(),
        &input.next_id,
        input.rel_path.as_deref(),
    )?;
    let definition = spec_entity_definition(kind)?;
    let next = entity_identity::validate_entity_id(&input.next_id, definition.invalid_id_message)?;
    if input
        .document
        .content
        .get(definition.id_field)
        .is_some_and(|value| match value {
            FileValue::Text(value) => value
                .as_str()
                .is_some_and(|value| !value.is_empty() && value != next),
            _ => true,
        })
    {
        return Err(AppError::message(
            "spec.id_mismatch",
            "文件内容 ID 与保存目标不一致",
        ));
    }
    let before = entity_targets::query_entity_edit_target(
        &input.session_id,
        kind,
        input.previous_id.as_deref().unwrap_or(next),
    )?
    .target;
    content::write_entity_file(
        &input.session_id,
        &before,
        next,
        &input.document,
        &input.json_write,
        |after, actual| {
            let value = if kind == EntityKind::Variant {
                serde_json::to_value(json_documents::build_variant_file(
                    Path::new(&input.mod_root),
                    &after.write.rel_path,
                    actual,
                )?)?
            } else {
                serde_json::to_value(json_documents::build_skin_file(
                    Path::new(&input.mod_root),
                    &after.write.rel_path,
                    actual,
                )?)?
            };
            let target = WriteContentTarget::Json {
                origin: after.into(),
            };
            Ok((target, value))
        },
    )
}

pub fn create_json_entity_file(
    input: &JsonFileSave,
    kind: EntityKind,
) -> AppResult<WriteResult<Value>> {
    let target =
        entity_targets::query_entity_edit_target(&input.session_id, kind, &input.next_id)?.target;
    if target.state == EntityTargetState::Existing {
        return Err(AppError::EntityTargetExists {
            target: Box::new(target),
        });
    }
    save_file_entity(input, kind)
}
pub fn delete_json_entity_file(input: &JsonFileDelete, kind: EntityKind) -> AppResult<WriteResult> {
    entity_targets::require_entity_version_scope(
        &input.session_id,
        kind,
        &input.entity_id,
        &input.base_versions,
    )?;
    let target =
        entity_targets::query_entity_edit_target(&input.session_id, kind, &input.entity_id)?.target;
    if target.write.rel_path != input.rel_path {
        return Err(AppError::message(
            "spec.target_changed",
            "要删除的文件已有变化",
        ));
    }
    let mut builder = FileChangeSetBuilder::new(Path::new(&input.mod_root))?;
    stage_delete_file(&mut builder, &target)?;
    Ok(WriteResult::from_changes(builder.apply()?))
}
pub(in crate::services::project) fn stage_delete_file(
    builder: &mut FileChangeSetBuilder,
    target: &EntityEditTarget,
) -> AppResult<()> {
    builder.text_file(&target.write.rel_path, None)?;
    Ok(())
}
pub fn json_file_save_context(
    session: &str,
    kind: EntityKind,
    previous: Option<&str>,
    next: &str,
    relative: Option<&str>,
) -> AppResult<bool> {
    let target =
        entity_targets::query_entity_edit_target(session, kind, previous.unwrap_or(next))?.target;
    if let Some(relative) = relative {
        if target.write.rel_path != relative {
            return Err(
                AppError::message("spec.target_changed", "所选文件与原先打开的文件不一致")
                    .at_path(Path::new(relative)),
            );
        }
        Ok(target.source.is_some())
    } else if previous.is_some() {
        Err(AppError::message(
            "spec.source_path_required",
            "请先选择要编辑的文件",
        ))
    } else {
        Ok(false)
    }
}
