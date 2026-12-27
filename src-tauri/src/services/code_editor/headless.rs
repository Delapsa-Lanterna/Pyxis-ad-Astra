//! Read and stage saved project text without creating a window or a working copy.
use super::documents::DOCUMENT_BYTES;
use super::files;
use crate::domain::entity_definitions::ENTITY_SPEC_DEFINITIONS;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileReadBatch, FsRootBoundary, PathReadBatch};
use crate::models::file_value;
use crate::models::{FileEntry, FileKind, windows_path_key};
use crate::parsers::game::text;
use crate::services::project;
use crate::services::project::query::file_browser;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::iter;
use std::path::{Path, PathBuf};

mod edits;
pub(crate) use edits::{is_operation, stage};

#[cfg(test)]
#[path = "headless/headless_tests.rs"]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    directory: Option<String>,
    #[serde(default)]
    recursive: bool,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    encoding: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    query: String,
    directory: Option<String>,
    paths: Option<Vec<String>>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("text.invalid_request", message)
}

fn decode<'a, T: Deserialize<'a>>(input: &'a Value) -> AppResult<T> {
    if !input
        .as_object()
        .is_some_and(|fields| fields.values().all(|value| !value.is_null()))
    {
        return Err(invalid("Expected named text arguments"));
    }
    T::deserialize(input).map_err(|error| invalid(error.to_string()))
}

fn limit(requested: Option<usize>) -> AppResult<usize> {
    let count = requested.unwrap_or(100);
    if !(1..=500).contains(&count) {
        return Err(invalid("Expected a page of 1 to 500 items"));
    }
    Ok(count)
}

fn boundary(session: &str) -> AppResult<FsRootBoundary> {
    let manifest = project::current_project_manifest(session)?;
    FsRootBoundary::new(Path::new(&manifest.mod_root), "Text project")
}

fn visible(path: &str) -> bool {
    !path.split(['/', '\\']).any(|name| name.starts_with('.'))
}

fn resolve(root: &FsRootBoundary, path: &str, target: bool) -> AppResult<PathBuf> {
    let resolved = files::resolve(root, path, target)?;
    if !visible(path) || !visible(&io::forward_slash_relative_path(root.root(), &resolved)) {
        return Err(AppError::message(
            "text.restricted",
            "Hidden project paths are restricted",
        ));
    }
    Ok(resolved)
}

fn editable(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        [
            "java",
            "kt",
            "kts",
            "gradle",
            "groovy",
            "properties",
            "xml",
            "txt",
            "md",
            "log",
        ]
        .iter()
        .any(|name| extension.eq_ignore_ascii_case(name))
    })
}

fn readable(path: &Path) -> bool {
    editable(path)
        || path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("json")
                || extension.eq_ignore_ascii_case("csv")
                || ENTITY_SPEC_DEFINITIONS
                    .iter()
                    .any(|spec| extension.eq_ignore_ascii_case(spec.extension_without_dot()))
        })
}

fn bytes(reader: &FileReadBatch, path: &Path) -> AppResult<Vec<u8>> {
    if !readable(path) {
        return Err(AppError::message(
            "text.unsupported",
            "Unsupported project text type",
        ));
    }
    if !path.is_file() {
        return Err(AppError::message(
            "text.missing",
            "Expected a saved project file",
        ));
    }
    let bytes = reader
        .read_limited(path, DOCUMENT_BYTES)?
        .ok_or_else(|| AppError::message("text.large", "Project text exceeds 4 MiB"))?;
    if text::binary(&bytes) {
        return Err(AppError::message(
            "text.binary",
            "Binary contents are unavailable as text",
        ));
    }
    Ok(bytes)
}

fn decode_text(bytes: &[u8], encoding: &str) -> AppResult<String> {
    if !matches!(encoding, "utf-8" | "gbk" | "gb18030" | "windows-1252") {
        return Err(invalid("Choose utf-8, gbk, gb18030 or windows-1252"));
    }
    text::decode_plain(bytes, encoding).map_err(AppError::from)
}

fn entries(
    session: &str,
    root: &FsRootBoundary,
    directory: Option<&str>,
    recursive: bool,
) -> AppResult<Vec<FileEntry>> {
    let directory = directory
        .map(|path| {
            let path = resolve(root, path, false)?;
            if !path.is_dir() {
                return Err(invalid("Expected an existing project directory"));
            }
            Ok(io::forward_slash_relative_path(root.root(), &path))
        })
        .transpose()?;
    let mut entries = if recursive {
        let result = file_browser::query_file_search(session, "", directory.as_deref())?;
        let matches: BTreeSet<_> = result.matched_paths.into_iter().collect();
        result
            .entries
            .into_iter()
            .filter(|entry| matches.contains(&entry.rel_path))
            .collect()
    } else {
        file_browser::query_file_directory(session, directory.as_deref())?.entries
    };
    entries.retain(|item| visible(&item.rel_path));
    entries.sort_unstable_by(|left, right| left.rel_path.cmp(&right.rel_path));
    Ok(entries)
}

/// Enumerates one authorized directory or its subtree, with deterministic path ordering.
pub(crate) fn list(session: &str, input: &Value) -> AppResult<Value> {
    let request: List = decode(input)?;
    let limit = limit(request.limit)?;
    let root = boundary(session)?;
    let entries = entries(
        session,
        &root,
        request.directory.as_deref(),
        request.recursive,
    )?;
    let total = entries.len();
    let items = entries.into_iter().skip(request.offset).take(limit).map(|entry| {
        json!({"path":entry.rel_path,"kind":entry.kind,"bytes":entry.size_bytes,"modifiedAt":entry.modified_at})
    }).collect::<Vec<_>>();
    let next = request.offset + items.len();
    Ok(
        json!({"entries":items,"total":total,"truncated":next<total,"nextOffset":(next<total).then_some(next)}),
    )
}

fn line_starts(source: &str) -> impl Iterator<Item = usize> + '_ {
    iter::once(0).chain(
        source
            .match_indices(['\r', '\n'])
            .filter_map(|(byte, separator)| {
                (separator != "\r" || !source[byte + 1..].starts_with('\n')).then_some(byte + 1)
            }),
    )
}

/// Returns whole physical lines including their original endings. The version always
/// identifies the entire on-disk file, even for an excerpt decoded in a legacy encoding.
pub(crate) fn read(session: &str, input: &Value) -> AppResult<Value> {
    let request: Read = decode(input)?;
    let first = request.start_line.unwrap_or(1);
    let last = request.end_line.unwrap_or(usize::MAX);
    if first == 0 || first > last {
        return Err(invalid("Expected a one-based inclusive line range"));
    }
    let root = boundary(session)?;
    let path = resolve(&root, &request.path, false)?;
    let bytes = bytes(&FileReadBatch::default(), &path)?;
    let encoding = request.encoding.as_deref().unwrap_or("utf-8");
    let source = decode_text(&bytes, encoding)?;
    let mut start = None;
    let mut end = source.len();
    let mut lines = 0;
    for (index, byte) in line_starts(&source).enumerate() {
        lines += 1;
        if index + 1 == first {
            start = Some(byte);
        }
        if index == last {
            end = byte;
        }
    }
    let start = start.ok_or_else(|| invalid("The requested start line is after the final line"))?;
    let excerpt = &source[start..end];
    let offset = source[..start].encode_utf16().count();
    Ok(
        json!({"path":io::forward_slash_relative_path(root.root(),&path),"bytes":bytes.len(),
        "version":io::sha256_digest(&bytes),"encoding":encoding,"text":excerpt,
        "startLine":first,"endLine":lines.min(last),"totalLines":lines,
        "start":offset,"end":offset+excerpt.encode_utf16().count(),"editable":editable(&path)}),
    )
}

struct Results {
    offset: usize,
    limit: usize,
    total: usize,
    matches: Vec<Value>,
    skipped: Vec<Value>,
    searched: usize,
}

impl Results {
    fn scan(&mut self, path: &str, source: &str, query: &str) {
        self.searched += 1;
        let (mut previous, mut units, mut line, mut column) = (0, 0, 1, 1);
        let mut version = None;
        let length = query.encode_utf16().count();
        for (byte, _) in source.match_indices(query) {
            self.total += 1;
            if self.total <= self.offset || self.matches.len() >= self.limit {
                continue;
            }
            // Advance from the last reported start. If that start split CRLF, the
            // preceding CR already accounted for the break, but both units count.
            let prefix = &source[previous..byte];
            units += prefix.encode_utf16().count();
            let skip = usize::from(
                prefix.starts_with('\n')
                    && previous > 0
                    && source.as_bytes()[previous - 1] == b'\r',
            );
            let (rows, tail) = file_value::text_position(&prefix[skip..]);
            line += rows - 1;
            column = if rows == 1 { column + tail - 1 } else { tail };
            previous = byte;
            let version = version.get_or_insert_with(|| io::sha256_digest(source.as_bytes()));
            self.matches.push(json!({"path":path,"version":version,"start":units,"end":units+length,"line":line,"column":column}));
        }
    }
}

/// Searches literal saved text, reporting unsupported files and read failures separately.
pub(crate) fn search(session: &str, input: &Value) -> AppResult<Value> {
    let request: Search = decode(input)?;
    if request.query.is_empty() || request.paths.is_some() && request.directory.is_some() {
        return Err(invalid(
            "Supply nonempty text and either paths or a directory",
        ));
    }
    let mut result = Results {
        offset: request.offset,
        limit: limit(request.limit)?,
        total: 0,
        matches: Vec::new(),
        skipped: Vec::new(),
        searched: 0,
    };
    let root = boundary(session)?;
    let _paths = PathReadBatch::parents_only(root.root());
    let reader = FileReadBatch::default();
    let mut inspect = |path: &str, target: AppResult<PathBuf>| {
        let source = target
            .and_then(|path| bytes(&reader, &path))
            .and_then(|data| text::into_plain_utf8(data).map_err(AppError::from));
        match source {
            Ok(source) => result.scan(path, &source, &request.query),
            Err(error) => result
                .skipped
                .push(json!({"path":path,"reason":error.code()})),
        }
    };
    if let Some(paths) = request.paths {
        if paths.is_empty() {
            return Err(invalid("Expected one or more project paths"));
        }
        let mut seen = BTreeSet::new();
        for path in paths {
            let target = resolve(&root, &path, false)?;
            let path = io::forward_slash_relative_path(root.root(), &target);
            if !seen.insert(windows_path_key(&path)) {
                return Err(invalid("Duplicate project path"));
            }
            inspect(&path, Ok(target));
        }
    } else {
        for entry in entries(session, &root, request.directory.as_deref(), true)? {
            if entry.kind != FileKind::Directory {
                inspect(&entry.rel_path, resolve(&root, &entry.rel_path, false));
            }
        }
    }
    let next = result.offset + result.matches.len();
    Ok(
        json!({"matches":result.matches,"skipped":result.skipped,"searched":result.searched,"total":result.total,
        "truncated":next<result.total,"nextOffset":(next<result.total).then_some(next)}),
    )
}
