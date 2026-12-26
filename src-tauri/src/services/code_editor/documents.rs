use crate::errors::{AppError, AppResult};
use crate::io::{self, FileReadBatch, FsRootBoundary};
use crate::models::WindowIdentity;
use crate::models::code_editor::CodeDocument;
use crate::parsers::game::text;
use crate::services::{project, system_open};
use std::io::ErrorKind;
use std::path::Path;

use super::sources::{core_boundary, owner_session};

fn authorized_root(identity: WindowIdentity, source: Option<&str>) -> AppResult<FsRootBoundary> {
    let owner = owner_session(identity)?;
    let Some(id) = source else {
        return core_boundary(&project::current_project_manifest(&owner)?)?
            .ok_or_else(|| AppError::message("code_editor.core", "当前工程没有可用的 Core"));
    };
    if id != owner
        && !project::reference_sources()?
            .sources
            .iter()
            .any(|item| item.session_id == id)
    {
        return Err(AppError::message(
            "code_editor.source",
            "当前工程没有引用此来源",
        ));
    }
    let manifest = project::current_project_manifest(id)?;
    FsRootBoundary::new(Path::new(&manifest.mod_root), "Code project")
}

pub fn core_root(identity: WindowIdentity) -> AppResult<FsRootBoundary> {
    authorized_root(identity, None)
}

const DOCUMENT_BYTES: usize = 4 * 1024 * 1024;

fn read_document(
    root: &FsRootBoundary,
    reader: &FileReadBatch,
    path: &str,
) -> AppResult<CodeDocument> {
    let path = root.resolve_relative(path, "Code source")?;
    let Some(bytes) = reader
        .read_limited(&path, DOCUMENT_BYTES)
        .map_err(|error| match error {
            AppError::Io(cause) if cause.kind() == ErrorKind::NotFound => {
                AppError::message("text.missing", format!("文件已删除或移动，{cause}"))
                    .at_path(&path)
            }
            other => other.at_path(&path),
        })?
    else {
        return Ok(CodeDocument::Large);
    };
    if text::binary(&bytes) {
        return Ok(CodeDocument::Binary);
    }
    let text =
        text::into_plain_utf8(bytes).map_err(|error| AppError::from(error).at_path(&path))?;
    Ok(CodeDocument::Text { text })
}

pub fn documents(
    identity: WindowIdentity,
    source: Option<&str>,
    paths: &[String],
) -> AppResult<Vec<CodeDocument>> {
    if paths.is_empty() || paths.len() > 32 {
        return Err(AppError::message(
            "code_editor.batch",
            "每批可读取 1 至 32 份文件",
        ));
    }
    let root = authorized_root(identity, source)?;
    let reader = FileReadBatch::default();
    let mut result = Vec::with_capacity(paths.len());
    let mut bytes = 0;
    // Return a complete prefix so the next request can resume without splitting a document.
    for path in paths {
        let item =
            read_document(&root, &reader, path).unwrap_or_else(|error| CodeDocument::Problem {
                diagnostic: error.diagnostic(),
            });
        if let CodeDocument::Text { text } = &item {
            bytes += text.len();
        }
        result.push(item);
        if bytes >= DOCUMENT_BYTES {
            break;
        }
    }
    Ok(result)
}

/// Locate an authorized file, or open a source directory when no relative path is supplied.
pub fn reveal_path(
    identity: WindowIdentity,
    source: Option<&str>,
    path: Option<&str>,
) -> AppResult<()> {
    let root = authorized_root(identity, source)?;
    let path = match path {
        Some(path) => root.resolve_relative(path, "Code location")?,
        None => root.root().to_owned(),
    };
    io::validate_walk_entry(&path, "Code location")?;
    system_open::open_path(&path)
}
