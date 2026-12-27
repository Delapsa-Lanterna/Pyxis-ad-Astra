use crate::domain::schema;
use crate::errors::AppResult;
use crate::models::file_value::{Text, Value as FileValue};
use crate::models::{
    EntityKind, JointEditConflict, JointEditRecord, JointRecordTarget, JointValue, JsonComposition,
};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::mem;

// ECMAScript enumerates canonical array indices before ordinary object keys.
fn index_key(key: &str) -> bool {
    key.parse::<u32>()
        .is_ok_and(|i| i != u32::MAX && i.to_string() == key)
}

fn has_indices(value: &Value) -> bool {
    match value {
        Value::Object(items) => {
            items.keys().any(|k| index_key(k)) || items.values().any(has_indices)
        }
        Value::Array(items) => items.iter().any(has_indices),
        _ => false,
    }
}

// Only affected inherited fields need the same lossless wire format as a local document.
pub(crate) fn variant_layers(
    composition: Option<&JsonComposition>,
) -> AppResult<BTreeMap<usize, FileValue>> {
    let mut result = BTreeMap::new();
    if let Some(composition) = composition {
        for (index, layer) in composition.layers.iter().enumerate() {
            let mut fields = Vec::new();
            for key in ["fluxVents", "fluxCapacitors", "weaponGroups", "modules"] {
                if let Some(value) = layer.data.get(key)
                    && (value.is_f64()
                        || value.as_i64().is_some_and(|n| i32::try_from(n).is_err())
                        || has_indices(value))
                {
                    fields.push((Text::new(key), schema::prepare_value(value)?.value));
                }
            }
            if !fields.is_empty() {
                result.insert(index, FileValue::Object(fields));
            }
        }
    }
    Ok(result)
}

// Recover only information lost in a JS round trip. The draft owns additions, edits and removals.
pub(crate) fn restore_projection(draft: &mut Value, original: &Value) {
    match (draft, original) {
        (Value::Number(value), Value::Number(source)) if value.as_f64() == source.as_f64() => {
            value.clone_from(source);
        }
        (Value::Object(items), Value::Object(source)) => {
            if items.keys().any(|key| index_key(key)) {
                let mut pending = mem::take(items).into_iter().collect::<Vec<_>>();
                let ranks = source
                    .keys()
                    .enumerate()
                    .map(|(i, key)| (key, i))
                    .collect::<BTreeMap<_, _>>();
                pending.sort_by_key(|(key, _)| ranks.get(key).copied().unwrap_or(usize::MAX));
                items.extend(pending);
            }
            for (key, value) in items {
                if let Some(previous) = source.get(key) {
                    restore_projection(value, previous);
                }
            }
        }
        (Value::Array(items), Value::Array(source)) => {
            let shifted = items.len() != source.len();
            for (index, value) in items.iter_mut().enumerate() {
                let prior = if shifted && has_indices(value) {
                    source
                        .iter()
                        .find(|item| *item == value)
                        .or_else(|| source.get(index))
                } else {
                    source.get(index)
                };
                if let Some(previous) = prior {
                    restore_projection(value, previous);
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn restore_record(record: &mut JointEditRecord) -> AppResult<()> {
    if !matches!(&record.target, JointRecordTarget::Spec {target} if target.kind == EntityKind::Variant)
    {
        return Ok(());
    }
    if let (Some(document), JointValue::Present(value)) = (&record.document, &mut record.value) {
        restore_projection(value, &document.content.to_json()?);
    }
    if let Some(composition) = &mut record.composition {
        for (index, fields) in &record.variant_layers {
            if let Some(layer) = composition.layers.get_mut(*index) {
                restore_projection(&mut layer.data, &fields.to_json()?);
            }
        }
    }
    Ok(())
}

pub fn merge_joint_value(
    record_key: &str,
    path: &[String],
    base: &JointValue,
    disk: &JointValue,
    draft: &JointValue,
    conflicts: &mut Vec<JointEditConflict>,
) -> JointValue {
    if draft == base || disk == draft {
        return disk.clone();
    }
    if disk == base {
        return draft.clone();
    }
    if let (
        JointValue::Present(Value::Object(base)),
        JointValue::Present(Value::Object(disk)),
        JointValue::Present(Value::Object(draft)),
    ) = (base, disk, draft)
    {
        let keys = base
            .keys()
            .chain(disk.keys())
            .chain(draft.keys())
            .collect::<BTreeSet<_>>();
        let mut merged = Map::new();
        for key in keys {
            let mut nested = path.to_vec();
            nested.push(key.clone());
            let slot = |object: &Map<String, Value>| {
                object
                    .get(key)
                    .cloned()
                    .map(JointValue::Present)
                    .unwrap_or(JointValue::Missing)
            };
            if let JointValue::Present(value) = merge_joint_value(
                record_key,
                &nested,
                &slot(base),
                &slot(disk),
                &slot(draft),
                conflicts,
            ) {
                merged.insert(key.clone(), value);
            }
        }
        return JointValue::Present(Value::Object(merged));
    }
    conflicts.push(JointEditConflict {
        record_key: record_key.to_string(),
        path: path.to_vec(),
        baseline: base.clone(),
        disk: disk.clone(),
        draft: draft.clone(),
    });
    disk.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn present(value: Value) -> JointValue {
        JointValue::Present(value)
    }

    #[test]
    fn merges_independent_fields_and_preserves_prototype_named_business_keys() {
        let mut conflicts = Vec::new();
        let result = merge_joint_value(
            "record",
            &[],
            &present(json!({"nested":{"a":1,"b":2},"__proto__":"base"})),
            &present(json!({"nested":{"a":3,"b":2},"__proto__":"disk"})),
            &present(json!({"nested":{"a":1,"b":4},"__proto__":"base"})),
            &mut conflicts,
        );
        assert_eq!(
            result,
            present(json!({"nested":{"a":3,"b":4},"__proto__":"disk"}))
        );
        assert!(conflicts.is_empty());
    }

    #[test]
    fn conflicts_distinguish_absence_null_arrays_and_raw_text() {
        let mut conflicts = Vec::new();
        merge_joint_value(
            "record",
            &[],
            &present(json!({"remove":1,"array":[1],"text":"before"})),
            &present(json!({"remove":null,"array":[2],"text":"disk"})),
            &present(json!({"array":[3],"text":"{unfinished"})),
            &mut conflicts,
        );
        assert_eq!(conflicts.len(), 3);
        assert_eq!(conflicts[0].path, vec!["array"]);
        assert_eq!(conflicts[1].disk, present(Value::Null));
        assert_eq!(conflicts[1].draft, JointValue::Missing);
        assert_eq!(conflicts[2].path, vec!["text"]);
    }

    #[test]
    fn identical_edits_and_unilateral_deletions_are_not_conflicts() {
        let mut conflicts = Vec::new();
        assert_eq!(
            merge_joint_value(
                "record",
                &[],
                &present(json!({"a":1})),
                &present(json!({"a":2})),
                &present(json!({"a":2})),
                &mut conflicts
            ),
            present(json!({"a":2}))
        );
        assert_eq!(
            merge_joint_value(
                "record",
                &[],
                &present(Value::Null),
                &present(Value::Null),
                &JointValue::Missing,
                &mut conflicts
            ),
            JointValue::Missing
        );
        assert!(conflicts.is_empty());
    }
}
