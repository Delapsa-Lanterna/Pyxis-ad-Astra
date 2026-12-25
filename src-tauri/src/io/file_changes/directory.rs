use super::{
    rename_source, require_rename_target, reserve_temporary, restore_snapshot_file,
    snapshot_directory, validate_relative_path, version_conflict,
};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::{FileChangeRecord, FileSnapshot};
#[cfg(test)]
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Both names live on the destination volume. Keep the original tree until all file steps succeed.
pub(super) struct DirectoryPublication {
    area: PathBuf,
    staged: bool,
    displaced: bool,
    published: bool,
    written: usize,
}

impl DirectoryPublication {
    pub(super) fn reserve(change: &FileChangeRecord) -> AppResult<Self> {
        let path = Path::new(&change.after_path);
        let parent = path
            .parent()
            .expect("the change targets a directory below its root");
        fs::create_dir_all(parent).map_err(|error| AppError::from(error).at_path(parent))?;
        let (area, ()) = reserve_temporary(path, |path| fs::create_dir(path))
            .map_err(|error| AppError::from(error).at_path(path))?;
        Ok(Self {
            area,
            staged: false,
            displaced: false,
            published: false,
            written: 0,
        })
    }

    pub(super) fn prepare(&mut self, change: &FileChangeRecord) -> AppResult<()> {
        if !change.after_exists {
            return Ok(());
        }
        let next = self.area.join("next");
        fs::create_dir(&next).map_err(|error| AppError::from(error).at_path(&next))?;
        self.staged = true;
        let boundary = FsRootBoundary::new(&next, "staged directory")?;
        for file in &change.after_files {
            let target = boundary.resolve_relative(&file.rel_path, "staged directory member")?;
            #[cfg(test)]
            directory_step(&self.area, Step::Member(self.written))?;
            restore_snapshot_file(&target, file)?;
            self.written += 1;
        }
        Ok(())
    }

    pub(super) fn publish(
        &mut self,
        change: &FileChangeRecord,
        started: &mut bool,
        verify: impl FnOnce() -> AppResult<bool>,
    ) -> AppResult<()> {
        let source = Path::new(&change.before_path);
        let target = Path::new(&change.after_path);
        let next = self.area.join("next");
        #[cfg(test)]
        directory_step(&self.area, Step::Prepared)?;
        if self.staged {
            require_tree(&next, &change.after_files)?;
        }
        let exists = verify()?;
        io::validate_walk_entry(&self.area, "directory handoff")?;
        if exists {
            if source != target {
                require_rename_target(source, target)?;
            }
            rename_source(source, &self.area.join("original"))?;
            self.displaced = true;
            *started = true;
        }
        #[cfg(test)]
        directory_step(&self.area, Step::Displaced)?;
        if self.staged {
            rename_source(&next, target)?;
            self.staged = false;
            self.published = true;
            *started = true;
        }
        #[cfg(test)]
        directory_step(&self.area, Step::Published)?;
        Ok(())
    }

    pub(super) fn restore(&mut self, change: &FileChangeRecord) -> AppResult<()> {
        io::validate_walk_entry(&self.area, "directory recovery")?;
        if self.published {
            let target = Path::new(&change.after_path);
            require_tree(target, &change.after_files)?;
            rename_source(target, &self.area.join("next"))?;
            self.published = false;
            self.staged = true;
        }
        if self.displaced {
            let original = self.area.join("original");
            io::validate_walk_entry(&original, "original directory")?;
            rename_source(&original, Path::new(&change.before_path))?;
            self.displaced = false;
        }
        Ok(())
    }

    pub(super) fn release(
        &mut self,
        boundary: &FsRootBoundary,
        change: &FileChangeRecord,
        committed: bool,
    ) -> AppResult<()> {
        boundary.resolve_absolute(&self.area, "directory cleanup")?;
        if self.displaced && !committed {
            return Err(
                AppError::message("write.original_retained", "原目录仍保留在临时位置")
                    .at_path(self.area.join("original")),
            );
        }
        if self.displaced {
            remove_tree(&self.area.join("original"), &change.before_files)?;
            self.displaced = false;
        }
        if self.staged {
            remove_tree(&self.area.join("next"), &change.after_files[..self.written])?;
            self.staged = false;
        }
        fs::remove_dir(&self.area).map_err(|error| AppError::from(error).at_path(&self.area))
    }
}

fn require_tree(path: &Path, expected: &[FileSnapshot]) -> AppResult<()> {
    io::validate_walk_entry(path, "directory publication")?;
    if snapshot_directory(path)? != expected {
        return Err(version_conflict(&path.to_string_lossy()));
    }
    Ok(())
}

// Never recursively delete an unaccounted entry. A resumed cleanup may find an already removed prefix.
fn remove_tree(path: &Path, expected: &[FileSnapshot]) -> AppResult<()> {
    io::validate_walk_entry(path, "directory cleanup")?;
    let owned = expected
        .iter()
        .map(|item| (&item.rel_path, item))
        .collect::<BTreeMap<_, _>>();
    let files = snapshot_directory(path)?;
    for file in &files {
        if owned.get(&file.rel_path).copied() != Some(file) {
            return Err(version_conflict(
                &path.join(&file.rel_path).to_string_lossy(),
            ));
        }
    }
    for file in files.iter().rev() {
        let target = path.join(validate_relative_path(&file.rel_path)?);
        let removed = if file.is_directory() {
            fs::remove_dir(&target)
        } else {
            fs::remove_file(&target)
        };
        removed.map_err(|error| AppError::from(error).at_path(&target))?;
    }
    fs::remove_dir(path).map_err(|error| AppError::from(error).at_path(path))
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    Member(usize),
    Prepared,
    Displaced,
    Published,
}
#[cfg(test)]
type Hook = Box<dyn FnMut(&Path, Step) -> AppResult<()>>;
#[cfg(test)]
thread_local! {
    pub(super) static DIRECTORY_STEP: RefCell<Option<Hook>> = const { RefCell::new(None) };
}
#[cfg(test)]
fn directory_step(area: &Path, step: Step) -> AppResult<()> {
    DIRECTORY_STEP.with(|hook| match hook.borrow_mut().as_mut() {
        Some(run) => run(area, step),
        None => Ok(()),
    })
}
