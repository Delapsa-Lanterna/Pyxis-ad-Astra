use crate::errors::{AppError, AppResult};
use crate::io::{self, FileReadBatch, FsRootBoundary, PathReadBatch};
use crate::models::code_editor::{CodeDestination, CodeDocument, CodeLocation};
use crate::models::{ProjectManifest, WindowIdentity};
use crate::parsers::game::text;
use crate::services::{project, system_open};
use std::io::ErrorKind;
use std::path::Path;

use super::sources::{core_boundary, owner_session};

fn authorized_manifest(
    identity: WindowIdentity,
    source: Option<&str>,
) -> AppResult<ProjectManifest> {
    let owner = owner_session(identity)?;
    let Some(id) = source else {
        return project::current_project_manifest(&owner);
    };
    if id != owner
        && !project::reference_sources()?
            .sources
            .iter()
            .any(|item| item.session_id == id)
    {
        return Err(AppError::message(
            "code_editor.source",
            "这个 Mod 不在当前项目的引用列表中",
        ));
    }
    project::current_project_manifest(id)
}
fn require_core(manifest: &ProjectManifest) -> AppResult<FsRootBoundary> {
    core_boundary(manifest)?
        .ok_or_else(|| AppError::message("code_editor.core", "找不到当前游戏的 Core 目录"))
}

fn authorized_root(identity: WindowIdentity, source: Option<&str>) -> AppResult<FsRootBoundary> {
    let manifest = authorized_manifest(identity, source)?;
    if source.is_none() {
        return require_core(&manifest);
    }
    FsRootBoundary::new(Path::new(&manifest.mod_root), "Code project")
}

/// Only a published session or the caller's actual Core can become a main-window request.
pub fn location(
    identity: WindowIdentity,
    source: Option<&str>,
    target: CodeDestination,
    field: Option<String>,
) -> AppResult<CodeLocation> {
    let manifest = authorized_manifest(identity, source)?;
    if source.is_none() {
        require_core(&manifest)?;
    }
    Ok(CodeLocation {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        core: source.is_none(),
        target,
        field,
    })
}

pub fn core_root(identity: WindowIdentity) -> AppResult<FsRootBoundary> {
    authorized_root(identity, None)
}

pub(super) const DOCUMENT_BYTES: usize = 4 * 1024 * 1024;

fn read_document(
    root: &FsRootBoundary,
    reader: &FileReadBatch,
    path: &str,
) -> AppResult<CodeDocument> {
    let path = root.resolve_relative(path, "Code source")?;
    let Some(bytes) = reader
        .read_limited(&path, DOCUMENT_BYTES)
        .map_err(|error| match error {
            AppError::Io(cause) if cause.kind() == ErrorKind::NotFound => AppError::message(
                "text.missing",
                format!("找不到文件，可能已删除或移动。{cause}"),
            )
            .at_path(&path),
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
    let _paths = PathReadBatch::parents_only(root.root());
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
