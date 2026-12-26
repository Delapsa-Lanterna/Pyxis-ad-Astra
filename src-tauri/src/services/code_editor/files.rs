use super::sources::owner_session;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::code_editor::{CodeFileChange, CodeFileOperation, CodeFilePreview};
use crate::models::{
    FileChangeKind, FileChangeRecord, FileChangeReplayDirection, FileSnapshot, WindowIdentity,
    WriteResult, windows_path_key,
};
use crate::services::project;
use std::path::{Path, PathBuf};

// Both directions stay in process memory for history. Bound the capture before allocating it.
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;

struct Plan {
    change: FileChangeRecord,
    review: String,
    files: Vec<String>,
    directories: Vec<String>,
    bytes: usize,
}

fn invalid_name(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .expect("one segment")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    part.ends_with([' ', '.'])
        || part.chars().any(|c| c < ' ' || r#"<>:"|?*"#.contains(c))
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONOUT$" | "CONIN$"
        )
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
}

fn resolve(root: &FsRootBoundary, path: &str, target: bool) -> AppResult<PathBuf> {
    if path.split(['/', '\\']).any(invalid_name) {
        return Err(
            AppError::message("code_editor.path", "请使用有效的 Windows 文件或目录名称")
                .at_path(path),
        );
    }
    if target {
        root.resolve_relative_target(path, "Code destination")
    } else {
        root.resolve_relative(path, "Code source")
    }
}

fn target_exists(path: &Path) -> AppError {
    AppError::message("code_editor.exists", "目标已存在，请选择其他路径").at_path(path)
}

fn existing_parent(target: &Path) -> AppResult<&Path> {
    let mut path = target.parent().expect("target is a project child");
    while !path
        .try_exists()
        .map_err(|error| AppError::from(error).at_path(path))?
    {
        path = path.parent().ok_or_else(|| {
            AppError::message("code_editor.parent", "项目目录已变化").at_path(target)
        })?;
    }
    if !path.is_dir() {
        return Err(AppError::message("code_editor.parent", "上级路径应为目录").at_path(path));
    }
    Ok(path)
}

// Own all new parents in the same change. Undo removes precisely the tree the user created.
fn creation(parent: &Path, target: &Path, text: Option<&str>) -> AppResult<FileChangeRecord> {
    if let Some(text) = text
        && target.parent() == Some(parent)
    {
        return io::build_text_change(target, Some(text.to_owned()));
    }
    let first = target
        .ancestors()
        .find(|p| p.parent() == Some(parent))
        .expect("known parent");
    let mut entries = Vec::new();
    for path in target.ancestors().take_while(|item| *item != first) {
        entries.push(FileSnapshot {
            rel_path: io::forward_slash_relative_path(first, path),
            text: if path == target {
                text.map(str::to_owned)
            } else {
                None
            },
            data_base64: None,
        });
    }
    entries.reverse();
    io::build_directory_replace_change(first, entries)
}

fn plan(root: &FsRootBoundary, operation: &CodeFileOperation) -> AppResult<Plan> {
    let (source, target) = match operation {
        CodeFileOperation::CreateFile { target, .. }
        | CodeFileOperation::CreateDirectory { target } => (None, Some(target)),
        CodeFileOperation::Move { source, target } | CodeFileOperation::Copy { source, target } => {
            (Some(source), Some(target))
        }
        CodeFileOperation::Delete { source } => (Some(source), None),
    };
    let source = source.map(|path| resolve(root, path, false)).transpose()?;
    let target = target.map(|path| resolve(root, path, true)).transpose()?;
    let moving = matches!(operation, CodeFileOperation::Move { .. });
    if let Some(to) = &target {
        let same = source
            .as_ref()
            .is_some_and(|from| moving && from != to && io::same_physical_path(from, to));
        if !same
            && to
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(to))?
        {
            return Err(target_exists(to));
        }
        if let Some(from) = &source {
            if !same
                && io::relative_path_contains(
                    &windows_path_key(&from.to_string_lossy()),
                    &windows_path_key(&to.to_string_lossy()),
                )
            {
                return Err(
                    AppError::message("code_editor.recursive", "目标不能位于源目录内").at_path(to),
                );
            }
            if to.parent() != Some(existing_parent(to)?) {
                return Err(AppError::message(
                    "code_editor.parent",
                    "移动或复制到已有目录，或先新建目标目录",
                )
                .at_path(to));
            }
        }
    }

    let (mut change, bytes) = if let Some(path) = &source {
        io::snapshot_insertion(path, MAX_BYTES, MAX_ENTRIES)?
    } else {
        let to = target.as_ref().expect("creation target");
        let text = match operation {
            CodeFileOperation::CreateFile { text, .. } => Some(text.as_str()),
            _ => None,
        };
        let bytes = text.map_or(0, str::len);
        if bytes > MAX_BYTES {
            return Err(AppError::message("write.snapshot_bytes", "新文件超过 32 MiB").at_path(to));
        }
        let change = creation(existing_parent(to)?, to, text)?;
        if change.before_exists {
            return Err(target_exists(Path::new(&change.before_path)));
        }
        (change, bytes)
    };
    let mut files = Vec::new();
    let mut directories = Vec::new();
    let relative = io::forward_slash_relative_path(root.root(), Path::new(&change.after_path));
    match change.kind {
        FileChangeKind::File => files.push(relative),
        FileChangeKind::Directory => {
            directories.push(relative.clone());
            for entry in &change.after_files {
                let path = format!("{relative}/{}", entry.rel_path);
                if entry.is_directory() {
                    directories.push(path);
                } else {
                    files.push(path);
                }
            }
        }
    }
    // Bind the user's confirmation to the operation, spelling, type, parent scope and actual bytes.
    let version = io::version_after_change(&change)?;
    let review = io::fingerprint(&serde_json::to_vec(&(
        operation,
        change.kind,
        version,
        target.as_deref(),
    ))?);
    if source.is_some() {
        if let Some(to) = target {
            change.after_path = to.to_string_lossy().into_owned();
            if moving {
                change.before_exists = true;
                change.before_files.clone_from(&change.after_files);
                change.before_text.clone_from(&change.after_text);
                change
                    .before_data_base64
                    .clone_from(&change.after_data_base64);
            } else {
                change.before_path.clone_from(&change.after_path);
            }
        } else {
            change = change.reversed();
        }
    }
    Ok(Plan {
        change,
        review,
        files,
        directories,
        bytes,
    })
}

/// Preview only the active window's own root and withhold file contents from the review list.
pub fn preview_files(
    identity: WindowIdentity,
    operation: CodeFileOperation,
) -> AppResult<CodeFilePreview> {
    let session_id = owner_session(identity)?;
    let mod_root = project::current_project_manifest(&session_id)?.mod_root;
    let root = FsRootBoundary::new(Path::new(&mod_root), "Code project")?;
    let _lease = io::acquire_root_write_lock(root.root())?;
    let plan = plan(&root, &operation)?;
    Ok(CodeFilePreview {
        request: CodeFileChange {
            session_id,
            mod_root,
            operation,
            review: plan.review,
        },
        files: plan.files,
        directories: plan.directories,
        bytes: plan.bytes,
    })
}

pub fn authorize_change(identity: WindowIdentity, request: &CodeFileChange) -> AppResult<()> {
    if owner_session(identity)? != request.session_id {
        return Err(AppError::message(
            "code_editor.owner",
            "文件操作仅适用于当前项目",
        ));
    }
    Ok(())
}

/// Run under the save transaction. A queued predecessor cannot replace a reviewed baseline.
pub fn change_files(input: &CodeFileChange) -> AppResult<WriteResult> {
    let root = FsRootBoundary::new(Path::new(&input.mod_root), "Code project")?;
    let lease = io::acquire_root_write_lock(root.root())?;
    let plan = plan(&root, &input.operation)?;
    if plan.review != input.review {
        return Err(AppError::message(
            "write.version_conflict",
            "文件操作范围或内容已变化，请重新预览",
        )
        .at_path(&plan.change.before_path));
    }
    let changes = vec![plan.change];
    lease.apply_changes(&changes, FileChangeReplayDirection::Redo)?;
    Ok(WriteResult::from_changes(changes))
}
