use crate::domain::schema::value_at;
use crate::errors::{AppError, AppResult};
use crate::models::JsonComposition;
use serde_json::{Map, Value};
use std::iter;

fn has_clear_marker(items: &[Value]) -> bool {
    items.first().and_then(Value::as_str) == Some("core_clearArray")
}

fn resets_array(key: &str, length: usize) -> bool {
    let name = key.to_ascii_lowercase();
    (length == 4 && (name.contains("color") || name.contains("button")))
        || name.starts_with("music_")
}

/// Merges a supplemental JSON source using LoadingUtils collection rules.
/// Never stringify supplemental scalars to mimic LoadingUtils. The editor must preserve the written
/// JSON types for validation, value controls and lossless saves, including false, zero and null.
pub fn merge_game_json(target: &mut Value, incoming: &Value, excluded: &[String]) -> AppResult<()> {
    let target = target
        .as_object_mut()
        .ok_or_else(|| merge_type_error("$", "object"))?;
    let incoming = incoming
        .as_object()
        .ok_or_else(|| merge_type_error("$", "object"))?;
    for (key, value) in incoming {
        if excluded.contains(key) {
            continue;
        }
        match value {
            Value::Array(items) => {
                let current = target
                    .entry(key)
                    .or_insert_with(|| Value::Array(Vec::new()));
                let current = current
                    .as_array_mut()
                    .ok_or_else(|| merge_type_error(key, "array"))?;
                let clear = has_clear_marker(items);
                if clear || resets_array(key, current.len()) {
                    current.clear();
                }
                current.extend(items[usize::from(clear)..].iter().cloned());
            }
            Value::Object(_) => {
                let current = target
                    .entry(key)
                    .or_insert_with(|| Value::Object(Map::new()));
                if !current.is_object() {
                    return Err(merge_type_error(key, "object"));
                }
                merge_game_json(current, value, excluded)?;
            }
            _ => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    Ok(())
}

fn merge_type_error(key: &str, kind: &str) -> AppError {
    AppError::message(
        "json.merge_type",
        format!("Value for key {key} must be a JSON {kind}"),
    )
}

pub fn compose_game_json(composition: &JsonComposition, local: &Value) -> AppResult<Value> {
    if composition.replace {
        return Ok(local.clone());
    }
    if let Some(layer) = composition.layers.iter().rev().find(|layer| layer.replace) {
        return Ok(layer.data.clone());
    }
    let mut values = composition
        .layers
        .iter()
        .map(|layer| &layer.data)
        .chain(iter::once(local));
    let mut result = values.next().expect("local JSON source").clone();
    for value in values {
        merge_game_json(&mut result, value, &composition.excluded)?;
    }
    Ok(result)
}

/// Only the first item of an array actually merged into a previous document
/// can clear it. Arrays nested inside an array element are copied verbatim.
pub(crate) fn is_clear_directive(
    composition: &JsonComposition,
    local: &Value,
    owner: usize,
    path: &[String],
) -> bool {
    if owner == 0 || composition.replace || composition.layers.iter().any(|layer| layer.replace) {
        return false;
    }
    let Some((index, parents)) = path.split_last() else {
        return false;
    };
    let data = composition
        .layers
        .get(owner)
        .map_or(local, |layer| &layer.data);
    index == "0"
        && parents
            .iter()
            .try_fold(data, |object, key| object.as_object()?.get(key))
            .and_then(Value::as_array)
            .is_some_and(|items| has_clear_marker(items))
}

/// Resolves a merged path to a layer index and physical path. The local file
/// follows all inherited layers. An array owns each complete element.
pub(crate) fn physical_origin(
    composition: &JsonComposition,
    local: &Value,
    effective: &Value,
    keys: &[String],
) -> Option<(usize, Vec<String>)> {
    value_at(effective, keys)?;
    let layers = &composition.layers;
    if composition.replace || layers.is_empty() {
        return Some((layers.len(), keys.to_vec()));
    }
    if let Some(index) = layers.iter().rposition(|layer| layer.replace) {
        return Some((index, keys.to_vec()));
    }
    let data = |index: usize| layers.get(index).map_or(local, |layer| &layer.data);
    let mut current = effective;
    for (depth, key) in keys.iter().enumerate() {
        if let Some(array) = current.as_array() {
            let wanted = key.parse::<usize>().ok()?;
            // Walk the surviving suffix backwards to account for clears and resets.
            let mut end = array.len();
            for index in (0..=layers.len()).rev() {
                let Some(items) = value_at(data(index), &keys[..depth]).and_then(Value::as_array)
                else {
                    continue;
                };
                let header = usize::from(index > 0 && has_clear_marker(items));
                let start = end.checked_sub(items.len() - header)?;
                if wanted >= start {
                    let mut physical = keys.to_vec();
                    physical[depth] = (wanted - start + header).to_string();
                    return Some((index, physical));
                }
                end = start;
            }
            return None;
        }
        if composition.excluded.contains(key) {
            return Some((0, keys.to_vec()));
        }
        current = current.get(key)?;
    }
    let index = (0..=layers.len())
        .rev()
        .find(|&index| value_at(data(index), keys).is_some())?;
    Some((index, keys.to_vec()))
}

/// Converts a change of the effective document to edits of the owning file.
/// None means that merging a sparse local override cannot express the requested value.
pub(crate) fn sparse_game_json(
    composition: &JsonComposition,
    local: &Value,
    before: &Value,
    after: &Value,
) -> AppResult<Option<Value>> {
    if composition.replace || composition.layers.is_empty() {
        return Ok(Some(after.clone()));
    }
    let inherited = compose_game_json(composition, &Value::Object(Map::new()))?;
    let mut candidate = local.clone();
    if !apply_object(&mut candidate, &inherited, before, after) {
        return Ok(None);
    }
    Ok((compose_game_json(composition, &candidate)? == *after).then_some(candidate))
}

fn apply_object(local: &mut Value, inherited: &Value, before: &Value, after: &Value) -> bool {
    let target = local.as_object_mut().expect("local object");
    let fields = after.as_object().expect("edited object");
    // Hidden keys and untouched overrides remain owned by the local file.
    target.retain(|key, _| before.get(key).is_none() || fields.contains_key(key));
    for (key, next) in fields {
        if before.get(key) == Some(next) {
            continue;
        }
        let base = &inherited[key];
        match next {
            Value::Object(_) => {
                let current = target
                    .entry(key)
                    .or_insert_with(|| Value::Object(Map::new()));
                if !current.is_object() {
                    *current = Value::Object(Map::new());
                }
                if !apply_object(current, base, &before[key], next) {
                    return false;
                }
            }
            Value::Array(items) => {
                let previous = target.get(key).and_then(Value::as_array);
                let mut values = Vec::new();
                if let Some(previous) = previous.filter(|values| has_clear_marker(values)) {
                    // The marker is a source instruction, never a displayed item or a generated edit.
                    values.push(previous[0].clone());
                } else if let Some(prefix) = base.as_array()
                    && !prefix.is_empty()
                    && !resets_array(key, prefix.len())
                {
                    let Some(suffix) = items.strip_prefix(prefix.as_slice()) else {
                        return false;
                    };
                    if suffix.is_empty() {
                        target.remove(key);
                    } else {
                        target.insert(key.clone(), Value::Array(suffix.to_vec()));
                    }
                    continue;
                }
                values.extend_from_slice(items);
                target.insert(key.clone(), Value::Array(values));
            }
            _ => {
                target.insert(key.clone(), next.clone());
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joint_invalid_composition_rejects_non_object_roots() {
        for root in [serde_json::json!([]), Value::Bool(true), Value::Null] {
            let object = serde_json::json!({"hullId":"base"});
            for (mut base, layer) in [(root.clone(), object.clone()), (object, root)] {
                let before = base.clone();
                let error = merge_game_json(&mut base, &layer, &[]).unwrap_err();
                assert_eq!(error.code(), "json.merge_type");
                assert_eq!(base, before);
            }
        }
    }

    #[test]
    fn shared_game_merge_cases() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../src/test/fixtures/json-composition.json"
        ))
        .unwrap();
        for case in cases {
            let mut result = case["base"].clone();
            let excluded: Vec<String> = case
                .get("excluded")
                .map(|value| serde_json::from_value(value.clone()).unwrap())
                .unwrap_or_default();
            let outcome = merge_game_json(&mut result, &case["local"], &excluded);
            if case["error"] == true {
                assert_eq!(
                    outcome.unwrap_err().code(),
                    "json.merge_type",
                    "{}",
                    case["name"]
                );
            } else {
                outcome.unwrap();
                assert_eq!(result, case["expected"], "{}", case["name"]);
            }
        }
    }

    #[test]
    fn supplemental_json_scalars_keep_their_original_types() {
        let mut base = serde_json::json!({"name":"base"});
        merge_game_json(
            &mut base,
            &serde_json::json!({"amount":4,"enabled":false,"empty":null,"nested":{"rank":2}}),
            &[],
        )
        .unwrap();
        assert_eq!(base["amount"], Value::Number(4.into()));
        assert_eq!(base["enabled"], Value::Bool(false));
        assert_eq!(base["empty"], Value::Null);
        assert_eq!(base["nested"]["rank"], Value::Number(2.into()));
    }
}
