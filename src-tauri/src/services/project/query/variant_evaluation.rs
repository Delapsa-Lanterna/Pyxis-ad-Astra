//! Read-only refit requests share the editor's source graph and its root-scoped read batch.
use super::super::model;
use super::super::session::{lock_ready_session, session_handle};
use super::joint_edit;
use crate::domain::variant_rules;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::{
    EntityKind, FileVersion, JointEditKind, JointEditRoot, JointEditSnapshot, JointValue,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::iter;
use std::path::Path;
use std::slice;

#[cfg(test)]
#[path = "variant_evaluation/evaluation_tests.rs"]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Evaluation {
    id: String,
    variant: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Compare {
    left: Evaluation,
    right: Evaluation,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("variant.invalid_request", message)
}

fn check_object(input: &Value) -> AppResult<()> {
    if !input.is_object() || input.get("variant").is_some_and(|data| !data.is_object()) {
        return Err(invalid(
            "Expected a named variant request with an optional object preview",
        ));
    }
    Ok(())
}

impl Evaluation {
    fn same_loadout(&self, other: &Self) -> AppResult<bool> {
        if self.id != other.id {
            return Ok(false);
        }
        // JSON object equality ignores the order of colliding weapon slot keys.
        Ok(match (&self.variant, &other.variant) {
            (None, None) => true,
            (Some(a), Some(b)) => serde_json::to_vec(a)? == serde_json::to_vec(b)?,
            _ => false,
        })
    }

    fn validate(&self) -> AppResult<()> {
        let check = |value: &str| {
            joint_edit::validate_source_identifier(value)
                .map_err(|error| invalid(error.to_string()))
        };
        if self.id.is_empty() || self.id.trim() != self.id {
            return Err(invalid(
                "Expected a non-empty variant ID without surrounding whitespace",
            ));
        }
        check(&self.id)?;
        let Some(data) = &self.variant else {
            return Ok(());
        };
        if data["variantId"] != self.id
            || data["hullId"]
                .as_str()
                .is_none_or(|id| id.trim().is_empty())
        {
            return Err(invalid(
                "The preview requires a matching variantId and a hullId",
            ));
        }
        check(data["hullId"].as_str().expect("checked hullId"))?;
        if let Some(modules) = data.get("modules") {
            let maps = modules
                .as_array()
                .map_or_else(|| slice::from_ref(modules), Vec::as_slice);
            for map in maps {
                let entries = map
                    .as_object()
                    .ok_or_else(|| invalid("Expected a module map or an array of module maps"))?;
                for id in entries.values() {
                    check(id.as_str().ok_or_else(|| invalid("Expected a module ID"))?)?;
                }
            }
        }
        for name in ["wings", "hullMods", "permaMods", "sMods", "sModdedBuiltIns"] {
            if let Some(ids) = data.get(name)
                && ids
                    .as_array()
                    .is_none_or(|ids| ids.iter().any(|id| !id.is_string()))
            {
                return Err(invalid(format!("Expected an array of IDs for {name}")));
            }
        }
        if let Some(groups) = data.get("weaponGroups") {
            for group in groups
                .as_array()
                .ok_or_else(|| invalid("Expected an array of weapon groups"))?
            {
                let weapons = group["weapons"]
                    .as_object()
                    .ok_or_else(|| invalid("Expected a weapon map in each group"))?;
                for id in weapons.values() {
                    check(id.as_str().ok_or_else(|| invalid("Expected a weapon ID"))?)?;
                }
            }
        }
        Ok(())
    }
}

fn changed() -> AppError {
    AppError::message(
        "variant.source_changed",
        "Variant sources changed during evaluation",
    )
}

fn versions(snapshot: &JointEditSnapshot) -> impl Iterator<Item = &FileVersion> {
    snapshot
        .base_versions
        .iter()
        .chain(&snapshot.reference_settings.versions)
        .chain(
            snapshot
                .records
                .iter()
                .filter_map(|record| record.source_version.as_ref()),
        )
        .chain(
            snapshot
                .records
                .iter()
                .filter_map(|record| record.composition.as_ref())
                .flat_map(|layers| layers.layers.iter().map(|layer| &layer.version)),
        )
}

fn run(session_id: &str, left: &Evaluation, right: Option<&Evaluation>) -> AppResult<Value> {
    let handle = session_handle(session_id)?;
    // Nested graph captures reuse the caller's lease and cached file versions.
    let _lease = io::acquire_root_write_lock(Path::new(&handle.root))?;
    let session = lock_ready_session(&handle)?;
    let revision = session.reference_revision;
    let mod_ids = iter::once(&*session)
        .chain(session.references.iter().map(|view| &view.session))
        .filter_map(|layer| {
            Some((
                layer.manifest.mod_root.clone(),
                model::string_field(layer.manifest.mod_info.as_ref()?, "id")?,
            ))
        })
        .collect::<BTreeMap<_, _>>();
    let variants = session.variant_files.clone();
    drop(session);
    let capture = |request: &Evaluation| {
        let root = JointEditRoot {
            session_id: session_id.to_owned(),
            mod_root: handle.root.clone(),
            kind: JointEditKind::Variant,
            id: request.id.clone(),
        };
        let mut replace = Vec::new();
        let mut values = BTreeMap::new();
        if let Some(variant) = &request.variant {
            // A preview is a complete loadout, so inherited arrays must not be appended to it.
            if let Some(file) = variants
                .iter()
                .rev()
                .find(|file| file.variant_id == request.id)
            {
                replace.push(file.rel_path.clone());
            }
            let key = serde_json::to_string(&("spec", EntityKind::Variant, &request.id))?;
            values.insert(key, JointValue::Present(variant.clone()));
        }
        joint_edit::query_joint_edit_values(
            &root,
            request.variant.as_ref().map(|_| &values),
            &replace,
            &[],
            &BTreeSet::new(),
        )
    };
    let first = capture(left)?;
    let result = variant_rules::evaluate(&first, left.variant.is_some(), &mod_ids)?;
    let output = match right {
        None => result,
        Some(other) if left.same_loadout(other)? => variant_rules::compare(&result, &result),
        Some(other) => {
            let second = capture(other)?;
            let known = versions(&first)
                .map(|version| (&version.path, &version.fingerprint))
                .collect::<BTreeMap<_, _>>();
            if versions(&second).any(|version| {
                known
                    .get(&version.path)
                    .is_some_and(|fingerprint| **fingerprint != version.fingerprint)
            }) {
                return Err(changed());
            }
            let comparison = variant_rules::evaluate(&second, other.variant.is_some(), &mod_ids)?;
            variant_rules::compare(&result, &comparison)
        }
    };
    if lock_ready_session(&handle)?.reference_revision != revision {
        return Err(changed());
    }
    Ok(output)
}

/// Returns one effective loadout or a complete in-memory preview. Rejects invalid
/// identities, missing roots and inconsistent source snapshots without writing.
pub(crate) fn evaluate_variant(session_id: &str, input: &Value) -> AppResult<Value> {
    check_object(input)?;
    let request = Evaluation::deserialize(input).map_err(|error| invalid(error.to_string()))?;
    request.validate()?;
    run(session_id, &request, None)
}

/// Evaluates both sides within one project grant and returns deltas and equipment
/// differences. Incompatible versions of a shared input invalidate the comparison.
pub(crate) fn compare_variants(session_id: &str, input: &Value) -> AppResult<Value> {
    check_object(&input["left"])?;
    check_object(&input["right"])?;
    let request = Compare::deserialize(input).map_err(|error| invalid(error.to_string()))?;
    request.left.validate()?;
    request.right.validate()?;
    run(session_id, &request.left, Some(&request.right))
}
