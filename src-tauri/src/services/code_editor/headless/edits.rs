use super::{
    DOCUMENT_BYTES, boundary, bytes, decode, decode_text, editable, files, invalid, resolve,
};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FileReadBatch, FsRootBoundary};
use crate::models::FileVersion;
use crate::parsers::game::text;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

const MAX_EDITS: usize = 2500;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    start: usize,
    end: usize,
    expected: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    TextEdit {
        path: String,
        version: String,
        edits: Vec<Edit>,
    },
    TextReplace {
        path: String,
        version: String,
        find: String,
        replace: String,
        count: usize,
        confirm: bool,
    },
    TextTranscode {
        path: String,
        version: String,
        encoding: String,
        confirm: bool,
    },
    FileCreate {
        path: String,
        text: String,
        confirm: bool,
    },
    FileMove {
        path: String,
        target: String,
        version: String,
        confirm: bool,
    },
    FileDelete {
        path: String,
        version: String,
        confirm: bool,
    },
}

/// Identifies operations that belong to the saved-text stage of a project plan.
pub(crate) fn is_operation(name: &str) -> bool {
    matches!(
        name,
        "text_edit"
            | "text_replace"
            | "text_transcode"
            | "file_create"
            | "file_move"
            | "file_delete"
    )
}

fn conflict() -> AppError {
    AppError::message(
        "write.version_conflict",
        "The saved text or selection changed. Review it again.",
    )
}

fn size(bytes: usize) -> AppResult<()> {
    if bytes > DOCUMENT_BYTES {
        return Err(AppError::message(
            "text.large",
            "Project text exceeds 4 MiB",
        ));
    }
    Ok(())
}

fn edit(source: &str, edits: &mut [Edit]) -> AppResult<String> {
    if !(1..=MAX_EDITS).contains(&edits.len()) {
        return Err(invalid("Expected 1 to 2500 text edits"));
    }
    edits.sort_unstable_by_key(|edit| edit.start);
    let mut text = String::new();
    let mut cursor = 0;
    let mut units = 0;
    let mut previous = None;
    for edit in edits {
        if edit.start < units || edit.end < edit.start || previous == Some(edit.start) {
            return Err(invalid("Expected distinct, non-overlapping UTF-16 ranges"));
        }
        previous = Some(edit.start);
        // Advance once, preserving the exact CR, LF, BOM and supplementary characters.
        let from = cursor;
        while units < edit.start {
            let ch = source[cursor..]
                .chars()
                .next()
                .ok_or_else(|| invalid("Edit outside source"))?;
            units += ch.len_utf16();
            cursor += ch.len_utf8();
        }
        if units != edit.start || edit.end - edit.start != edit.expected.encode_utf16().count() {
            return Err(invalid(
                "Range must cover the complete expected UTF-16 text",
            ));
        }
        if !source[cursor..].starts_with(&edit.expected) {
            return Err(conflict());
        }
        size(text.len() + cursor - from + edit.text.len())?;
        text.push_str(&source[from..cursor]);
        text.push_str(&edit.text);
        cursor += edit.expected.len();
        units = edit.end;
    }
    size(text.len() + source.len() - cursor)?;
    text.push_str(&source[cursor..]);
    Ok(text)
}

fn replace(source: &str, find: &str, replacement: &str, count: usize) -> AppResult<String> {
    if find.is_empty() || !(1..=MAX_EDITS).contains(&count) {
        return Err(invalid("Expected a nonempty literal and 1 to 2500 matches"));
    }
    if source.matches(find).count() != count {
        return Err(conflict());
    }
    // Bound expansion before allocating a replacement for a common short literal.
    let retained = source.len() - find.len() * count;
    size(retained.saturating_add(replacement.len().saturating_mul(count)))?;
    Ok(source.replace(find, replacement))
}

fn destination(root: &FsRootBoundary, path: &str, target: bool) -> AppResult<PathBuf> {
    let resolved = resolve(root, path, target)?;
    if !editable(&resolved) {
        return Err(AppError::message(
            "text.unsupported",
            "Use a registered structured operation or select an editable project text file",
        ));
    }
    Ok(resolved)
}

fn stage_one(
    root: &FsRootBoundary,
    reader: &FileReadBatch,
    builder: &mut FileChangeSetBuilder,
    input: &Value,
    budget: &mut usize,
) -> AppResult<Value> {
    // Struct deserialization also accepts positional arrays. The edit contract
    // requires every range and its expected text to be named explicitly.
    if input
        .get("edits")
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| !item.is_object()))
    {
        return Err(invalid("Expected named text edits"));
    }
    let operation: Operation = decode(input)?;
    let (path, version, confirmed) = match &operation {
        Operation::FileCreate { path, confirm, .. } => (path, None, *confirm),
        Operation::TextEdit { path, version, .. } => (path, Some(version), true),
        Operation::TextReplace {
            path,
            version,
            confirm,
            ..
        }
        | Operation::TextTranscode {
            path,
            version,
            confirm,
            ..
        }
        | Operation::FileMove {
            path,
            version,
            confirm,
            ..
        }
        | Operation::FileDelete {
            path,
            version,
            confirm,
        } => (path, Some(version), *confirm),
    };
    if !confirmed {
        return Err(invalid(
            "Confirm this file operation before including it in a plan",
        ));
    }
    let source = destination(root, path, version.is_none())?;
    let path = io::forward_slash_relative_path(root.root(), &source);
    let creating = version.is_none();
    let content = if let Some(expected) = version {
        let bytes = bytes(reader, &source)?;
        if io::sha256_digest(&bytes) != *expected {
            return Err(conflict());
        }
        // Let the root transaction capture exactly the limited read we just approved.
        // Publication still checks the original disk bytes after any intervening write.
        io::capture_file(
            &FileVersion {
                path: source.to_string_lossy().into_owned(),
                fingerprint: Some(io::fingerprint(&bytes)),
            },
            &bytes,
        );
        bytes
    } else {
        if source.try_exists()? {
            return Err(files::target_exists(&source));
        }
        files::existing_parent(&source)?;
        Vec::new()
    };
    let mut target = None;
    let (after, count) = match operation {
        Operation::FileCreate { text, .. } => (Some(text), 1),
        Operation::TextEdit { mut edits, .. } => {
            let next = edit(text::plain_utf8(&content)?, &mut edits)?;
            (Some(next), edits.len())
        }
        Operation::TextReplace {
            find,
            replace: replacement,
            count,
            ..
        } => {
            let next = replace(text::plain_utf8(&content)?, &find, &replacement, count)?;
            (Some(next), count)
        }
        Operation::TextTranscode { encoding, .. } => {
            if encoding == "utf-8" {
                return Err(invalid("Choose a legacy source encoding for transcoding"));
            }
            // Valid UTF-8 can also be a legacy byte sequence. Honor the reviewed
            // source encoding just as the editor does, without guessing from the bytes.
            (Some(decode_text(&content, &encoding)?), 1)
        }
        Operation::FileDelete { .. } => {
            text::plain_utf8(&content)?;
            (None, 1)
        }
        Operation::FileMove {
            target: requested, ..
        } => {
            let to = destination(root, &requested, true)?;
            if to.parent() != Some(files::existing_parent(&to)?) {
                return Err(AppError::message(
                    "code_editor.parent",
                    "Move into an existing directory",
                ));
            }
            target = Some(io::forward_slash_relative_path(root.root(), &to));
            (Some(text::plain_utf8(&content)?.to_owned()), 1)
        }
    };
    let after_bytes = after.as_ref().map_or(0, String::len);
    size(after_bytes)?;
    if after
        .as_ref()
        .is_some_and(|body| text::binary(body.as_bytes()))
    {
        return Err(AppError::message(
            "text.binary",
            "A text edit cannot publish binary contents",
        ));
    }
    *budget = budget
        .checked_sub(content.len() + after_bytes)
        .ok_or_else(|| AppError::message("write.snapshot_bytes", "Text review exceeds 32 MiB"))?;
    let before = builder.staged_changes().len();
    if let Some(name) = target.as_deref() {
        builder.rename_text_file(
            &path,
            name,
            after.expect("moving preserves the source text"),
        )?;
    } else {
        builder.text_file(&path, after)?;
    }
    let change = builder
        .staged_changes()
        .get(before)
        .ok_or_else(|| AppError::message("plan.no_change", "The file operation has no effect"))?;
    if change.before_exists == creating {
        return Err(conflict());
    }
    let mut review = json!({"operation":input["operation"],"path":path,"count":count,
        "beforeBytes":content.len(),"afterBytes":after_bytes});
    if let Some(target) = target {
        review["target"] = json!(target);
    }
    Ok(review)
}

/// Stages a complete batch on its owning project. Any failure leaves the caller's
/// builder untouched, including conflicts with another operation in the same plan.
pub(crate) fn stage(
    session: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<Vec<Value>> {
    if operations.is_empty() {
        return Err(invalid("Expected at least one file operation"));
    }
    let root = boundary(session)?;
    if !io::same_physical_path(root.root(), builder.root()) {
        return Err(AppError::message(
            "path.outside_root",
            "The plan belongs to another project",
        ));
    }
    let mut candidate = FileChangeSetBuilder::new(root.root())?;
    let mut budget = files::MAX_BYTES;
    let reader = FileReadBatch::default();
    let mut result = Vec::with_capacity(operations.len());
    for operation in operations {
        result.push(stage_one(
            &root,
            &reader,
            &mut candidate,
            operation,
            &mut budget,
        )?);
    }
    builder.append_staged(candidate)?;
    Ok(result)
}
