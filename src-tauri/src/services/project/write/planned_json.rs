//! Plan typed field edits on the exact authorized JSON documents of a private snapshot.
use self::fields::Edit;
use self::targets::{Kind, Target, Targets};
use super::entity_write::{content, replace_paths};
use crate::domain::{entity_definitions, json_composition, misc_config, schema};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary};
use crate::models::file_content::JsonSource;
use crate::models::{EntityKind, MiscConfigKind, file_content_id};
use crate::parsers;
use crate::services::project::model::ProjectSession;
use crate::services::project::session::{lock_ready_session, session_handle};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

mod document;
mod fields;
pub(super) mod targets;

#[cfg(test)]
#[path = "planned_json_tests.rs"]
mod tests;

const INFO: &str = "mod_info.json";

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("plan.invalid_request", message)
}

pub(super) fn read(root: &FsRootBoundary, path: &str) -> AppResult<Arc<JsonSource>> {
    let file = root.resolve_relative(path, "JSON document")?;
    if !file.try_exists()? {
        return Err(AppError::message(
            "entity.not_found",
            format!("Missing local file: {path}"),
        ));
    }
    let (_, source) = io::read_versioned_json(&file)?;
    Ok(Arc::new(source))
}

fn validate(
    session: &ProjectSession,
    target: &Target,
    local: &Value,
    before: &Value,
    after: &Value,
    replacing: bool,
) -> AppResult<()> {
    match target.kind {
        Kind::ModInfo => schema::validate_document_change(
            parsers::bundled_schema("mod-info"),
            before,
            after,
            true,
        ),
        Kind::Config(kind) => {
            let definition = parsers::bundled_schema(misc_config::misc_config_schema_id(kind));
            let complete =
                replacing || target.composition.replace || !target.composition.layers.is_empty();
            misc_config::validate_misc_config(kind, after, &definition["root"], complete)
        }
        Kind::Entity(kind) => {
            content::validate_entity_content_in(
                session,
                kind,
                &target.path,
                local,
                replacing,
                Some(&target.composition),
            )?;
            // These editor kinds have additional schema fields beyond their specialized save rules.
            if !matches!(
                kind,
                EntityKind::Variant | EntityKind::Faction | EntityKind::Skin
            ) {
                let definition =
                    entity_definitions::entity_spec_definition(kind).expect("specification");
                let complete = local[definition.id_field]
                    .as_str()
                    .is_some_and(|id| !id.is_empty());
                schema::validate_document_change(
                    parsers::bundled_schema(schema::entity_schema_id(kind)),
                    before,
                    after,
                    complete,
                )?;
            }
            Ok(())
        }
    }
}

fn prepare(
    session: &ProjectSession,
    target: &Target,
    source: Arc<JsonSource>,
    edits: &[Edit<'_>],
    review: &mut [Value],
) -> AppResult<(Arc<JsonSource>, bool, Value)> {
    let local = source.content.to_json()?;
    if !local.is_object() {
        return Err(invalid("Expected a JSON object"));
    }
    let before = json_composition::compose_game_json(&target.composition, &local)?;
    let mut after = before.clone();
    for edit in edits {
        let key = edit.keys[0].as_str();
        let protected = match target.kind {
            Kind::Entity(kind) => {
                entity_definitions::entity_spec_definition(kind)
                    .expect("specification")
                    .id_field
                    == key
            }
            Kind::Config(_) => false,
            Kind::ModInfo => matches!(key, "id" | "replace"),
        };
        if protected {
            return Err(invalid(
                "Field edits cannot change identity or replacement policy",
            ));
        }
        edit.apply(&mut after, &target.path, review)?;
    }
    let candidate =
        json_composition::sparse_game_json(&target.composition, &local, &before, &after)?;
    let replacing = candidate.is_none();
    if replacing {
        if let Kind::Entity(kind) = target.kind {
            // A sparse file may get its identity from the filename. Materializing an
            // inherited ID must not turn a field edit into a file identity change.
            let key = entity_definitions::entity_spec_definition(kind)
                .expect("specification")
                .id_field;
            let path = Path::new(&target.path);
            if file_content_id(local[key].as_str(), path)
                != file_content_id(after[key].as_str(), path)
            {
                return Err(AppError::message(
                    "spec.id_mismatch",
                    "Whole-file replacement would change the local entity ID",
                ));
            }
        }
        if matches!(target.kind, Kind::Config(MiscConfigKind::Settings)) {
            return Err(AppError::message(
                "json.replace_unsupported",
                "settings.json does not support whole-file replacement",
            ));
        }
        if !edits.iter().all(Edit::permits_replacement) {
            return Err(AppError::message(
                "plan.replace_required",
                "Editing inherited content requires allowReplace=true on all edits of this file",
            ));
        }
        for edit in edits {
            review[edit.index]["wholeFileReplace"] = true.into();
            review[edit.index]["additionalPaths"] = json!([INFO]);
        }
    }
    let candidate = candidate.as_ref().unwrap_or(&after);
    validate(session, target, candidate, &before, &after, replacing)?;
    Ok((
        document::render(source, &local, candidate)?,
        replacing,
        after,
    ))
}

fn mission(
    root: &FsRootBoundary,
    path: &str,
    id: &str,
    edits: &[Edit<'_>],
    review: &mut [Value],
    output: &mut Vec<(String, String)>,
) -> AppResult<()> {
    let descriptor = format!("{path}/descriptor.json");
    let text = format!("{path}/mission_text.txt");
    let mut before = json!({"list":{"mission":id}});
    let mut source = None;
    for edit in edits {
        match edit.keys[0].as_str() {
            "descriptor" if edit.keys.len() > 1 => {
                if source.is_none() {
                    let original = read(root, &descriptor)?;
                    before["descriptor"] = original.content.to_json()?;
                    source = Some(original);
                }
            }
            "text" if edit.keys.len() == 2 && edit.keys[1] == "content" => {
                let file = root.resolve_relative(&text, "Mission text")?;
                let (_, bytes) = io::read_versioned_bytes(&file)?;
                before["text"] = json!({"content":io::decode_text(&file,&bytes)?});
            }
            _ => {
                return Err(invalid(
                    "Expected /descriptor/... or /text/content for a mission",
                ));
            }
        }
    }
    let mut after = before.clone();
    for edit in edits {
        let relative = if edit.keys[0] == "text" {
            &text
        } else {
            &descriptor
        };
        edit.apply(&mut after, relative, review)?;
    }
    schema::validate_document_change(parsers::bundled_schema("mission"), &before, &after, true)?;
    if let Some(source) = source {
        let result = document::render(source, &before["descriptor"], &after["descriptor"])?;
        output.push((descriptor, result.text.to_string()));
    }
    if let Some(value) = after["text"]["content"].as_str() {
        output.push((text, value.into()));
    }
    Ok(())
}

/// Stage one result per physical file. Publication, version rechecks and session acceptance
/// belong to the caller's transaction, so previews also work with an unowned reader session.
pub(in crate::services) fn stage(
    session_id: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<Vec<Value>> {
    if operations.is_empty() {
        return Err(invalid("Expected at least one JSON field edit"));
    }
    let handle = session_handle(session_id)?;
    let mut snapshot = lock_ready_session(&handle)?.clone();
    if !io::same_physical_path(builder.root(), Path::new(&snapshot.manifest.mod_root)) {
        return Err(AppError::message(
            "session.mod_root_mismatch",
            "JSON plan belongs to a different project",
        ));
    }
    io::verify_versions(
        &snapshot.manifest.mod_root,
        &snapshot.manifest.base_versions,
    )?;
    let mut review = vec![Value::Null; operations.len()];
    let mut staged = FileChangeSetBuilder::new(builder.root())?;
    stage_documents(
        &mut snapshot,
        &mut Targets::default(),
        operations.iter().enumerate(),
        &mut staged,
        &mut review,
        &mut BTreeMap::new(),
    )?;
    builder.append_staged(staged)?;
    Ok(review)
}

/// Record each document's final effective fields for same-plan CSV references.
pub(super) fn stage_documents<'a>(
    snapshot: &mut ProjectSession,
    targets: &mut Targets,
    operations: impl Iterator<Item = (usize, &'a Value)>,
    builder: &mut FileChangeSetBuilder,
    review: &mut [Value],
    specs: &mut BTreeMap<(EntityKind, String), Option<Value>>,
) -> AppResult<()> {
    let groups = fields::groups(operations)?;
    let root = FsRootBoundary::new(builder.root(), "JSON plan")?;
    let mut output = Vec::new();
    let mut info = None;
    let mut replacements = Vec::new();
    for ((name, id), edits) in groups {
        let target = targets.get(snapshot, name, id)?;
        if matches!(target.kind, Kind::Entity(EntityKind::Mission)) {
            mission(&root, &target.path, id, &edits, review, &mut output)
                .map_err(|error| error.at_path(&target.path))?;
            continue;
        }
        let source = read(&root, &target.path)?;
        let (actual, replacing, effective) = prepare(snapshot, &target, source, &edits, review)
            .map_err(|error| error.at_path(&target.path))?;
        if let Kind::Entity(kind) = target.kind {
            specs.insert((kind, id.to_owned()), Some(effective));
        }
        if replacing {
            replacements.push(target.path.clone());
        }
        if matches!(target.kind, Kind::ModInfo) {
            info = Some(actual);
        } else {
            output.push((target.path, actual.text.to_string()));
        }
    }
    if !replacements.is_empty() {
        let source = match info {
            Some(source) => source,
            None => read(&root, INFO)?,
        };
        info = Some(
            replace_paths::prepare_replace_paths(&source, &replacements)
                .map_err(|error| error.at_path(INFO))?
                .unwrap_or(source),
        );
    }
    if let Some(info) = info {
        output.push((INFO.into(), info.text.to_string()));
    }
    for (path, text) in output {
        builder.text_file(path, Some(text))?;
    }
    Ok(())
}
