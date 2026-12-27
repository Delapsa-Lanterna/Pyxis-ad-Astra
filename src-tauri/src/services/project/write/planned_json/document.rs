use crate::domain::{document_edit::JsonDraft, schema};
use crate::errors::{AppError, AppResult};
use crate::models::file_content::{DraftEdit, JsonSource, SaveLayout};
use crate::models::file_value::Text;
use serde_json::Value;
use std::sync::Arc;

/// Keep every unchanged node bound to its original source tokens. In particular, do not
/// regenerate a parent object when adding a sparse override to one existing dictionary.
pub(super) fn render(
    source: Arc<JsonSource>,
    before: &Value,
    after: &Value,
) -> AppResult<Arc<JsonSource>> {
    let mut draft = JsonDraft::open(source);
    update(&mut draft, &mut Vec::new(), before, after)?;
    let result = draft.save(SaveLayout::PreserveStructure)?;
    if result.content.to_json()? != *after {
        return Err(AppError::message(
            "plan.render_mismatch",
            "The rendered JSON does not match the requested values",
        ));
    }
    Ok(result)
}

fn update(
    draft: &mut JsonDraft,
    path: &mut Vec<Text>,
    before: &Value,
    after: &Value,
) -> AppResult<()> {
    if before == after {
        return Ok(());
    }
    match (before, after) {
        (Value::Object(original), Value::Object(next)) => {
            let mut insert = Vec::new();
            for (key, value) in next {
                if let Some(old) = original.get(key) {
                    path.push(Text::new(key));
                    update(draft, path, old, value)?;
                    path.pop();
                } else {
                    insert.push((Text::new(key), schema::prepare_value(value)?));
                }
            }
            // Delete from the end so original indices remain stable.
            for (index, key) in original.keys().enumerate().rev() {
                if !next.contains_key(key) {
                    draft.edit(&DraftEdit::ObjectSplice {
                        path: path.clone(),
                        index,
                        delete: 1,
                        insert: Vec::new(),
                    })?;
                }
            }
            if !insert.is_empty() {
                draft.edit(&DraftEdit::ObjectSplice {
                    path: path.clone(),
                    index: next.len() - insert.len(),
                    delete: 0,
                    insert,
                })?;
            }
        }
        (Value::Array(original), Value::Array(next)) if original.len() == next.len() => {
            for (index, (old, value)) in original.iter().zip(next).enumerate() {
                if old != value {
                    path.push(Text::new(index.to_string()));
                    update(draft, path, old, value)?;
                    path.pop();
                }
            }
        }
        (Value::Array(original), Value::Array(next)) => {
            let start = original
                .iter()
                .zip(next)
                .take_while(|(a, b)| a == b)
                .count();
            let common = original[start..]
                .iter()
                .rev()
                .zip(next[start..].iter().rev())
                .take_while(|(a, b)| a == b)
                .count();
            draft.edit(&DraftEdit::ArraySplice {
                path: path.clone(),
                index: start,
                delete: original.len() - common - start,
                insert: next[start..next.len() - common]
                    .iter()
                    .map(schema::prepare_value)
                    .collect::<AppResult<_>>()?,
            })?;
        }
        _ => draft.edit(&DraftEdit::Replace {
            path: path.clone(),
            value: schema::prepare_value(after)?,
        })?,
    }
    Ok(())
}
