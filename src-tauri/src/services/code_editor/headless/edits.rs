use super::files::MAX_BYTES;
use super::{
    DOCUMENT_BYTES, boundary, bytes, decode, decode_text, editable, files, invalid, line_starts,
    resolve,
};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FileReadBatch, FsRootBoundary};
use crate::models::FileVersion;
use crate::parsers::game::text;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

const MAX_EDITS: usize = 2500;

// Review limits apply only to what is disclosed. The stage and its digest still
// cover every requested change and the exact, unabridged bytes on both sides.
struct ReviewBudget {
    snapshot_bytes: usize,
    characters: usize,
    positions: usize,
}

impl ReviewBudget {
    fn positions(&mut self, count: usize) -> usize {
        let shown = count.min(32).min(self.positions);
        self.positions -= shown;
        shown
    }

    fn excerpt<'a>(&mut self, text: &'a str) -> &'a str {
        let limit = text
            .char_indices()
            .nth(160.min(self.characters))
            .map_or(text.len(), |(byte, _)| byte);
        let mut end = line_starts(&text[..limit]).nth(3).unwrap_or(limit);
        // Preserve the original delimiters, including a CRLF at the cut.
        if text[..end].ends_with('\r') && text[end..].starts_with('\n') {
            end -= 1;
        }
        let shown = &text[..end];
        self.characters -= shown.chars().count();
        shown
    }

    fn file(&mut self, review: &mut Value, text: &str) {
        let shown = self.excerpt(text);
        review["totalLines"] = json!(line_starts(text).count());
        review["preview"] = json!(shown);
        review["truncated"] = json!(shown.len() < text.len());
    }

    fn edits(&mut self, review: &mut Value, edits: &[Edit]) {
        let shown = self.positions(edits.len());
        let mut truncated = shown < edits.len();
        let mut ranges = Vec::with_capacity(shown);
        // The sorted expected selections have already been matched byte-for-byte.
        // Never include surrounding lines or shift later offsets by earlier edits.
        for edit in &edits[..shown] {
            let before = self.excerpt(&edit.expected);
            let after = self.excerpt(&edit.text);
            let clipped = before.len() < edit.expected.len() || after.len() < edit.text.len();
            truncated |= clipped;
            ranges.push(json!({"start":edit.start,"end":edit.end,"before":before,"after":after,"truncated":clipped}));
        }
        review["count"] = json!(edits.len());
        review["edits"] = Value::Array(ranges);
        review["truncated"] = json!(truncated);
    }
}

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

fn replace(
    source: &str,
    find: &str,
    replacement: &str,
    count: usize,
    budget: &mut ReviewBudget,
    review: &mut Value,
) -> AppResult<String> {
    if find.is_empty() || !(1..=MAX_EDITS).contains(&count) {
        return Err(invalid("Expected a nonempty literal and 1 to 2500 matches"));
    }
    let shown = budget.positions(count);
    let mut matches = source.match_indices(find);
    let mut ranges = Vec::with_capacity(shown);
    let length = find.encode_utf16().count();
    let (mut previous, mut end) = (0, 0);
    for (byte, _) in matches.by_ref().take(shown) {
        let start = end + source[previous..byte].encode_utf16().count();
        end = start + length;
        previous = byte + find.len();
        ranges.push(json!({"start":start,"end":end}));
    }
    if ranges.len() + matches.count() != count {
        return Err(conflict());
    }
    // Bound expansion before allocating a replacement for a common short literal.
    let retained = source.len() - find.len() * count;
    size(retained.saturating_add(replacement.len().saturating_mul(count)))?;
    let before = budget.excerpt(find);
    let after = budget.excerpt(replacement);
    review["count"] = json!(count);
    review["find"] = json!(before);
    review["replace"] = json!(after);
    review["matches"] = Value::Array(ranges);
    review["truncated"] =
        json!(shown < count || before.len() < find.len() || after.len() < replacement.len());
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
    budget: &mut ReviewBudget,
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
    let mut review = json!({"operation":input["operation"],"path":path,"count":1,
        "beforeBytes":content.len(),"truncated":false});
    let after = match operation {
        Operation::FileCreate { text, .. } => {
            budget.file(&mut review, &text);
            Some(text)
        }
        Operation::TextEdit { mut edits, .. } => {
            let next = edit(text::plain_utf8(&content)?, &mut edits)?;
            budget.edits(&mut review, &edits);
            Some(next)
        }
        Operation::TextReplace {
            find,
            replace: replacement,
            count,
            ..
        } => Some(replace(
            text::plain_utf8(&content)?,
            &find,
            &replacement,
            count,
            budget,
            &mut review,
        )?),
        Operation::TextTranscode { encoding, .. } => {
            if encoding == "utf-8" {
                return Err(invalid("Choose a legacy source encoding for transcoding"));
            }
            // Valid UTF-8 can also be a legacy byte sequence. Honor the reviewed
            // source encoding just as the editor does, without guessing from the bytes.
            let text = decode_text(&content, &encoding)?;
            review["sourceEncoding"] = json!(encoding);
            review["targetEncoding"] = json!("utf-8");
            budget.file(&mut review, &text);
            Some(text)
        }
        Operation::FileDelete { .. } => {
            // File removal is authorized by identity and version, not a text selection.
            review["totalLines"] = json!(line_starts(text::plain_utf8(&content)?).count());
            None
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
            Some(text::plain_utf8(&content)?.to_owned())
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
    budget.snapshot_bytes = budget
        .snapshot_bytes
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
    review["afterBytes"] = json!(after_bytes);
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
    let mut budget = ReviewBudget {
        snapshot_bytes: MAX_BYTES,
        characters: 16_384,
        positions: 512,
    };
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
