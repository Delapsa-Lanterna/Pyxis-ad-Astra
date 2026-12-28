//! Read only plan-owned candidate bytes. A requested name is a lookup key, never a disk path.
use super::{Staged, digest, invalid};
use crate::errors::AppResult;
use crate::io;
use crate::models::{FileSnapshot, ReviewedFile};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use std::borrow::Cow;

// Four bytes always suffice for the next UTF-8 scalar. The cap also bounds escaped MCP text.
pub(super) const MAX_PAGE: usize = 65_536;
const DIRECTORY_PAGE: usize = 100;

/// Inspection reuses the original operations together with one reviewed path and
/// optionally one file member. Reserve for the largest pair on either side.
pub(super) fn path_bytes(staged: &Staged) -> AppResult<usize> {
    let mut largest = 0;
    for (file, record) in staged.files.iter().zip(staged.builder.staged_changes()) {
        let mut member = 0;
        for entry in record.before_files.iter().chain(&record.after_files) {
            if !entry.is_directory() {
                member = member.max(serde_json::to_vec(&entry.rel_path.replace('\\', "/"))?.len());
            }
        }
        largest = largest.max(serde_json::to_vec(&file.path)?.len() + member);
    }
    Ok(largest)
}

fn number(input: &Value, key: &str, default: usize) -> AppResult<usize> {
    match input.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or_else(|| invalid(format!("Expected a nonnegative {key}"))),
    }
}

fn touches(file: &ReviewedFile, change: &Value) -> bool {
    let matches = |value: &Value| {
        value
            .as_str()
            .is_some_and(|path| file.path == path || file.old_path.as_deref() == Some(path))
    };
    matches(&change["path"])
        || matches(&change["target"])
        || ["affectedPaths", "additionalPaths"].iter().any(|&key| {
            change[key]
                .as_array()
                .is_some_and(|paths| paths.iter().any(matches))
        })
}

fn directory(
    report: &mut Value,
    entries: &[FileSnapshot],
    offset: usize,
    limit: usize,
) -> AppResult<()> {
    if offset > entries.len() {
        return Err(invalid("Directory offset exceeds entry count"));
    }
    let mut ordered = entries
        .iter()
        .map(|entry| (entry.rel_path.replace('\\', "/"), entry))
        .collect::<Vec<_>>();
    ordered.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let end = (offset + limit.min(DIRECTORY_PAGE)).min(ordered.len());
    let mut page = Vec::new();
    for (name, saved) in &ordered[offset..end] {
        page.push(json!({"path":name,"directory":saved.is_directory(),"sha256":io::review_hash(saved.text.as_deref(),saved.data_base64.as_deref())?}));
    }
    report["entries"] = Value::Array(page);
    report["total"] = json!(ordered.len());
    report["nextOffset"] = json!((end < ordered.len()).then_some(end));
    Ok(())
}

fn content(
    report: &mut Value,
    text: Option<&str>,
    binary: Option<&str>,
    offset: usize,
    limit: usize,
) -> AppResult<()> {
    let data = match (text, binary) {
        (Some(raw), None) => Cow::Borrowed(raw.as_bytes()),
        (None, Some(raw)) => Cow::Owned(STANDARD.decode(raw)?),
        _ => return Err(invalid("Missing or ambiguous file bytes")),
    };
    if offset > data.len() {
        return Err(invalid("Byte offset exceeds file size"));
    }
    let mut end = (offset + limit).min(data.len());
    // Directory snapshots can store text as bytes. Keep the exact line endings and BOM.
    if let Ok(value) = str::from_utf8(&data)
        && !value.contains('\0')
    {
        if !value.is_char_boundary(offset) {
            return Err(invalid("Offset splits a UTF-8 character; use nextOffset"));
        }
        end = value.floor_char_boundary(end);
        report["text"] = json!(&value[offset..end]);
    } else {
        report["contentBase64"] = json!(STANDARD.encode(&data[offset..end]));
    }
    report["sha256"] = json!(digest(&data));
    report["bytes"] = json!(data.len());
    report["nextOffset"] = json!((end < data.len()).then_some(end));
    Ok(())
}

/// Inspect one reviewed file, directory listing, or member. Pagination starts at a byte
/// offset for files and a sorted entry index for directories, always on the bound revision.
pub(super) fn page(staged: &Staged, input: &Value) -> AppResult<Value> {
    let offset = number(input, "offset", 0)?;
    let limit = number(input, "limit", MAX_PAGE)?;
    if !(4..=MAX_PAGE).contains(&limit) {
        return Err(invalid("Expected a page limit from 4 to 65536"));
    }
    let (index, file) = staged
        .files
        .iter()
        .enumerate()
        .find(|(_, f)| input["path"] == f.path)
        .ok_or_else(|| invalid("Use a path from the reviewed files"))?;
    let record = &staged.builder.staged_changes()[index];
    let (exists, text, binary, entries) = match input["side"].as_str() {
        Some("before") => (
            record.before_exists,
            &record.before_text,
            &record.before_data_base64,
            &record.before_files,
        ),
        Some("after") => (
            record.after_exists,
            &record.after_text,
            &record.after_data_base64,
            &record.after_files,
        ),
        _ => return Err(invalid("Choose before or after")),
    };
    let owners = staged.review["changes"]
        .as_array()
        .expect("ordered plan operations")
        .iter()
        .enumerate()
        .filter_map(|(i, change)| touches(file, change).then_some(i))
        .collect::<Vec<_>>();
    let mut report = json!({"planId":staged.review["planId"],"file":file,"operationIndexes":owners,
        "side":input["side"],"offset":offset,"exists":exists,"nextOffset":null});
    if let Some(key) = input.get("member") {
        let entry = entries
            .iter()
            .find(|e| key == &e.rel_path.replace('\\', "/"))
            .ok_or_else(|| invalid("Use a member from this side's directory listing"))?;
        if entry.is_directory() {
            return Err(invalid("Select a file member"));
        }
        report["member"] = key.clone();
        content(
            &mut report,
            entry.text.as_deref(),
            entry.data_base64.as_deref(),
            offset,
            limit,
        )?;
    } else if !exists {
        if offset != 0 {
            return Err(invalid("No bytes exist on this side"));
        }
    } else if file.directory {
        directory(&mut report, entries, offset, limit)?;
    } else {
        content(
            &mut report,
            text.as_deref(),
            binary.as_deref(),
            offset,
            limit,
        )?;
    }
    Ok(report)
}
