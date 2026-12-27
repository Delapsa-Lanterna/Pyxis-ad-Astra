use super::{Action, Batch, Operation, invalid};
use crate::domain::{entity_definitions, json_composition, misc_config, schema};
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::file_content::{JsonSource, JsonWrite, SaveLayout};
use crate::models::{
    EntityEditTarget, EntityKind, EntityTargetState, JsonComposition, JsonWriteOptions,
};
use crate::parsers;
use crate::services::project::query::entity_targets;
use crate::services::project::write::entity_write::{associated_specs, content, single_files};
use crate::services::project::write::planned_json::{self, targets::Kind};
use serde_json::{Value, json};

pub(super) fn create_document(value: &Value) -> AppResult<JsonWrite> {
    let prepared = schema::prepare_value(value)?;
    Ok(JsonWrite {
        content: prepared.value,
        target: prepared.target,
        layout: SaveLayout::Expanded,
    })
}

/// The destination's effective identity and required fields must match whether a file
/// was requested by its own ID or as part of editing its registration.
pub(super) fn checked_spec(
    kind: EntityKind,
    next: &str,
    composition: &JsonComposition,
    local: &Value,
    original: Option<(&JsonSource, &JsonComposition)>,
) -> AppResult<Value> {
    let field = entity_definitions::entity_spec_definition(kind)
        .expect("file kind")
        .id_field;
    let effective = json_composition::compose_game_json(composition, local)?;
    if effective[field] != next {
        return Err(invalid(format!(
            "The effective identity in {field} is hidden by another source (expected {next})"
        )));
    }
    // Indexed documents have dedicated validation in their save path.
    if !matches!(
        kind,
        EntityKind::Variant | EntityKind::Skin | EntityKind::Faction
    ) {
        let definition = parsers::bundled_schema(schema::entity_schema_id(kind));
        let baseline;
        let prior = if let Some((source, previous)) = original {
            let data = source.content.to_json()?;
            baseline = json_composition::compose_game_json(previous, &data)?;
            Some((&baseline, content::has_local_id(kind, &data)))
        } else {
            None
        };
        schema::validate_document_change(definition, prior, &effective, true)?;
    }
    Ok(effective)
}

impl Batch {
    fn stage_config(&mut self, op: &Operation<'_>) -> AppResult<Value> {
        let target = self.targets.get(&mut self.session, op.kind, op.id)?;
        let Kind::Config(kind) = target.kind else {
            unreachable!("registered config")
        };
        let path = &target.path;
        let file = self.root.resolve_relative(path, "Registered config")?;
        let mut review = op.review(path, path);
        if op.action == Action::Delete {
            if !file.is_file() {
                return Err(invalid(format!("Missing local configuration: {path}")));
            }
            self.builder.text_file(path, None)?;
        } else {
            if file.try_exists()? {
                return Err(invalid(format!("Configuration already exists: {path}")));
            }
            if !target.composition.layers.is_empty() {
                op.overwrite(&mut review, path)?;
            }
            let value = Value::Object(op.fields.expect("create").clone());
            let effective = json_composition::compose_game_json(&target.composition, &value)?;
            misc_config::validate_misc_config_save(
                kind,
                &effective,
                &parsers::bundled_schema(misc_config::misc_config_schema_id(kind))["root"],
                &target.composition,
            )?;
            io::stage_json_document(&mut self.builder, path, None, &create_document(&value)?)?;
        }
        Ok(review)
    }

    fn spec_request(
        &self,
        op: &Operation<'_>,
        before: &EntityEditTarget,
        previous: Option<&JsonComposition>,
        composition: &JsonComposition,
    ) -> AppResult<(JsonWrite, Value)> {
        let kind = before.kind;
        let definition = entity_definitions::entity_spec_definition(kind).expect("file kind");
        let field = definition.id_field;
        let (request, original) = if let Some(fields) = op.fields {
            if fields.get(field).is_some_and(|value| value != op.id) {
                return Err(invalid(format!("Conflicting identity in {field}")));
            }
            let mut value = Value::Object(fields.clone());
            value[field] = json!(op.id);
            (create_document(&value)?, None)
        } else {
            let source = planned_json::read(&self.root, &before.write.rel_path)?;
            let draft = associated_specs::rename_document(&source, field, op.next)?;
            (draft.request(SaveLayout::PreserveStructure), Some(source))
        };
        let prior = original.as_deref().zip(previous);
        let effective = checked_spec(
            kind,
            op.next,
            composition,
            &request.content.to_json()?,
            prior,
        )?;
        Ok((request, effective))
    }

    pub(super) fn stage_file(&mut self, op: &Operation<'_>) -> AppResult<Value> {
        let Some(kind) = op.file else {
            return self.stage_config(op);
        };
        let previous = if op.action != Action::Create {
            Some(
                self.targets
                    .get(&mut self.session, op.kind, op.id)?
                    .composition,
            )
        } else {
            None
        };
        let snapshot = entity_targets::batch_target(
            &mut self.targets.indexes,
            &mut self.session,
            kind,
            op.id,
        )?;
        let before = snapshot.target;
        if op.action == Action::Delete {
            let path = &before.write.rel_path;
            let mut review = op.review(path, path);
            if let Some(delete_target) = op.delete_target {
                self.delete_indexed(&before, delete_target)?;
            } else {
                single_files::stage_delete_file(&mut self.builder, &before)?;
            }
            if kind != EntityKind::Mission && op.delete_target != Some(false) {
                self.remove_spec(kind, op.id, &mut review)?;
            }
            return Ok(review);
        }
        let targets = &self.targets.indexes[&kind];
        if op.action == Action::Create {
            if before.state == EntityTargetState::Existing
                || kind == EntityKind::Mission && before.linked_record.is_some()
            {
                return Err(AppError::EntityTargetExists {
                    target: Box::new(before),
                });
            }
            io::verify_versions(&self.session.manifest.mod_root, &snapshot.base_versions)?;
        }
        let intent = entity_targets::identity_intent_in(&self.session, targets, &before, op.next)?;
        if intent.filename_taken && !op.keep_filename {
            return Err(invalid("Destination filename already exists"));
        }
        let path = if op.keep_filename {
            &before.write.rel_path
        } else {
            &intent.next_write.rel_path
        };
        let mut review = op.review(path, &before.write.rel_path);
        if intent.inherits {
            review["inherits"] = json!(true);
        }
        if kind == EntityKind::Mission {
            op.review_sources(&mut self.session, &mut review, "mission", None)?;
            let (identity, edits) = self.save_mission(op, before)?;
            if !edits.is_empty() {
                review["javaEdits"] = Value::Array(edits);
            }
            self.identities.push(identity);
            return Ok(review);
        }
        let composition = self.targets.composition(&self.session, path)?;
        let shadow = self.available_path(kind, op.next)?;
        if shadow.is_some()
            || (!composition.layers.is_empty()
                && (op.action == Action::Create || path != &before.write.rel_path))
        {
            op.overwrite(&mut review, shadow.as_deref().unwrap_or(path))?;
            if shadow.is_some() {
                op.review_sources(&mut self.session, &mut review, op.kind, None)?;
            }
        }
        let (request, effective) =
            self.spec_request(op, &before, previous.as_ref(), &composition)?;
        if op.action == Action::Rename {
            self.remove_spec(kind, op.id, &mut review)?;
        }

        let options = JsonWriteOptions {
            preserve_structure: true,
            keep_filename: op.keep_filename,
            ..Default::default()
        };
        let identity = if kind == EntityKind::Faction {
            self.save_faction(op, before, intent, request, options)?
        } else {
            self.check_linked_rows(&before, op, &mut review)?;
            let validated = content::prepare_candidate(
                &self.session,
                &before,
                request.content.to_json()?,
                &effective,
                previous.as_ref(),
            )?;
            let staged = content::stage_validated_entity(
                &mut self.session,
                &mut self.builder,
                &before,
                op.next,
                &request,
                &options,
                validated,
            )?;
            let staged = content::stage_associations(
                &mut self.session,
                &mut self.builder,
                staged,
                &options,
            )?;
            if let Some(rename) = &staged.description {
                op.review_description(&mut self.session, &mut review, rename)?;
            }
            for output in staged.outputs {
                self.queue_table(output)?;
            }
            staged.identity
        };
        self.specs.insert((kind, op.next.into()), Some(effective));
        self.identities.push(identity);
        Ok(review)
    }
}
