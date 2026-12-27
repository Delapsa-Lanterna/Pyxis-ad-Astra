use super::invalid;
use crate::errors::{AppError, AppResult};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::mem;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request<'a> {
    operation: &'a str,
    kind: &'a str,
    id: &'a str,
    field: &'a str,
    #[serde(default)]
    expected: Value,
    #[serde(default)]
    expected_missing: bool,
    #[serde(default)]
    allow_replace: bool,
    value: Value,
}

pub(super) struct Edit<'a> {
    pub index: usize,
    pub keys: Vec<String>,
    request: Request<'a>,
}

impl Edit<'_> {
    pub fn permits_replacement(&self) -> bool {
        self.request.allow_replace
    }

    pub fn apply(&self, document: &mut Value, path: &str, review: &mut [Value]) -> AppResult<()> {
        let request = &self.request;
        let (key, parents) = self.keys.split_last().expect("non-root field pointer");
        let parent = parents.iter().try_fold(document, |current, key| {
            if current.is_array() {
                current.get_mut(array_index(key)?)
            } else {
                current.get_mut(key)
            }
            .ok_or_else(|| invalid(format!("Unknown parent of {}", request.field)))
        })?;
        let before = match parent {
            Value::Object(fields) => fields.insert(key.clone(), request.value.clone()),
            Value::Array(items) => {
                let slot = items
                    .get_mut(array_index(key)?)
                    .ok_or_else(|| invalid("Array index is outside the existing list"))?;
                Some(mem::replace(slot, request.value.clone()))
            }
            _ => return Err(invalid("Expected an object or array at the parent path")),
        };
        if before.as_ref() != (!request.expected_missing).then_some(&request.expected) {
            return Err(AppError::message(
                "plan.expected_mismatch",
                format!(
                    "Unexpected JSON value for {} on {}",
                    request.field, request.id
                ),
            ));
        }
        if before.as_ref() == Some(&request.value) {
            return Err(AppError::message(
                "plan.no_change",
                format!("Unchanged JSON field {} on {}", request.field, request.id),
            ));
        }
        let mut item = json!({
            "operation":request.operation,"kind":request.kind,"id":request.id,
            "field":request.field,"before":before,"after":request.value,"path":path,
        });
        if before.is_none() {
            item["beforeMissing"] = true.into();
        }
        review[self.index] = item;
        Ok(())
    }
}

fn array_index(key: &str) -> AppResult<usize> {
    let invalid_index = || invalid("Expected a canonical zero-based array index");
    if key.starts_with('+') || (key.len() > 1 && key.starts_with('0')) {
        return Err(invalid_index());
    }
    key.parse().map_err(|_| invalid_index())
}

fn pointer(field: &str) -> AppResult<Vec<String>> {
    let parts = field
        .strip_prefix('/')
        .ok_or_else(|| invalid("Expected a non-root JSON Pointer"))?;
    parts
        .split('/')
        .map(|part| {
            let mut key = String::new();
            let mut chars = part.chars();
            while let Some(ch) = chars.next() {
                key.push(if ch == '~' {
                    match chars.next() {
                        Some('0') => '~',
                        Some('1') => '/',
                        _ => return Err(invalid("Invalid JSON Pointer escape")),
                    }
                } else {
                    ch
                });
            }
            Ok(key)
        })
        .collect()
}

pub(super) type Groups<'a> = BTreeMap<(&'a str, &'a str), Vec<Edit<'a>>>;

pub(super) fn groups<'a>(
    operations: impl Iterator<Item = (usize, &'a Value)>,
) -> AppResult<Groups<'a>> {
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for (index, input) in operations {
        if !input.is_object() {
            return Err(invalid("Expected a named JSON field edit"));
        }
        let request = Request::deserialize(input).map_err(|error| invalid(error.to_string()))?;
        if request.operation != "set_field"
            || request.id.trim().is_empty()
            || request.id != request.id.trim()
        {
            return Err(invalid("Expected set_field with an exact, non-empty ID"));
        }
        if input.get("expected").is_some() == request.expected_missing {
            return Err(invalid("Provide either expected or expectedMissing=true"));
        }
        let keys = pointer(request.field)?;
        groups
            .entry((request.kind, request.id))
            .or_default()
            .push(Edit {
                index,
                keys,
                request,
            });
    }
    for group in groups.values() {
        let mut paths = group
            .iter()
            .map(|edit| edit.keys.as_slice())
            .collect::<Vec<_>>();
        paths.sort_unstable();
        if paths.windows(2).any(|pair| pair[1].starts_with(pair[0])) {
            return Err(AppError::message(
                "plan.duplicate_field",
                "Repeated or overlapping JSON fields",
            ));
        }
    }
    Ok(groups)
}
