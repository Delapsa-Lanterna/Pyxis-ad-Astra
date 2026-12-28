//! A parent editor can reach a nested project even if its descriptor has been damaged.
//! Compare physical directories, including each old directory in a captured tree.
use super::{pending, storage};
use crate::errors::AppResult;
use crate::io::{self, FsRootBoundary};
use crate::models::{FileChangeKind, FileChangeRecord};
use hex::encode;
use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

pub(super) fn require_disjoint(
    root: &Path,
    folder: &Path,
    own: Option<&Path>,
    changes: &[FileChangeRecord],
) -> AppResult<()> {
    // The ordinary, single-project path needs one enumeration, not a probe for every ancestor.
    let mut active = BTreeSet::new();
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if own.is_none() && error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(storage(error)),
    };
    for entry in entries {
        let entry = entry.map_err(storage)?;
        if own.is_none_or(|path| entry.path() != path)
            && let Some(stem) = entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .strip_suffix(".json")
            && stem.len() == 48
            && stem.bytes().all(|ch| ch.is_ascii_hexdigit())
        {
            active.insert(stem.to_owned());
        }
    }
    if active.is_empty() {
        return Ok(());
    }
    let check = |path: &Path| -> AppResult<()> {
        if active.contains(&encode(io::project_directory_identity(path)?)) {
            return Err(pending(path));
        }
        Ok(())
    };
    // Opening a lower directory as a standalone text root cannot bypass a containing pause.
    for parent in root.ancestors().skip(usize::from(own.is_some())) {
        check(parent)?
    }
    if changes.is_empty() {
        return Ok(());
    }
    let boundary = FsRootBoundary::new(root, "publication root")?;
    let mut seen = BTreeSet::new();
    let mut descendant = |path: &Path| -> AppResult<()> {
        if path == root || !seen.insert(path.to_path_buf()) {
            return Ok(());
        }
        let authorized = boundary.resolve_absolute(path, "publication subtree")?;
        match fs::symlink_metadata(&authorized) {
            Ok(metadata) if metadata.is_dir() => check(&authorized),
            Ok(_) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    };
    for change in changes {
        let directory = matches!(change.kind, FileChangeKind::Directory);
        for name in [&change.before_path, &change.after_path] {
            for path in Path::new(name)
                .ancestors()
                .skip(usize::from(!directory))
                .take_while(|p| *p != root)
            {
                descendant(path)?;
            }
        }
        if directory {
            for item in change
                .before_files
                .iter()
                .filter(|item| item.is_directory())
            {
                let relative =
                    io::validate_safe_relative_path(Path::new(&item.rel_path), "project subtree")?;
                descendant(&Path::new(&change.before_path).join(relative))?;
            }
        }
    }
    Ok(())
}
