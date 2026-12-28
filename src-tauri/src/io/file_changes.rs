use crate::errors::{AppError, AppResult, CommittedStage};
use crate::io::write_recovery::{self, Journal};
use crate::io::{
    FileReadBatch, FsRootBoundary, PathReadBatch, validate_safe_relative_path, validate_walk_entry,
};
use crate::models::ReviewedFile;
use crate::models::file_content::{CsvSource, JsonSource};
use crate::models::write_recovery::WriteOperation;
use crate::models::{
    FileChangeKind, FileChangeRecord, FileChangeReplayDirection, FileSnapshot, FileVersion,
};
use crate::parsers::game::text;
use crate::{io, models};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use std::borrow::Cow;
#[cfg(test)]
use std::cell::Cell;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Error, ErrorKind, Write};
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process;
#[cfg(windows)]
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, Weak};
use walkdir::WalkDir;
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_UNABLE_TO_MOVE_REPLACEMENT_2;
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, MOVEFILE_WRITE_THROUGH, MoveFileExW, ReplaceFileW,
};

mod directory;
#[cfg(test)]
#[path = "file_changes/interruption_tests.rs"]
mod interruption_tests;
use directory::{CreatedParents, DirectoryPublication};

static ROOT_WRITE_COORDINATORS: LazyLock<Mutex<BTreeMap<String, Weak<RootWriteCoordinator>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

#[derive(Default)]
struct RootWriteTurns {
    next: u64,
    serving: u64,
}

struct RootWriteCoordinator {
    turns: Mutex<RootWriteTurns>,
    released: Condvar,
}

thread_local! {
    static ACTIVE_WRITES: RefCell<BTreeMap<String, Weak<RootWriteLease>>> = const { RefCell::new(BTreeMap::new()) };
}

struct Publication {
    operation: WriteOperation,
    journal: Option<Journal>,
    incomplete: bool,
}

#[derive(Clone, Copy)]
enum WriteMode<'a> {
    Private,
    Project(Option<&'a [ReviewedFile]>),
}

struct RootWriteLease {
    publication: Mutex<Option<Publication>>,
    root: String,
    identity: [u8; 24],
    boundary: FsRootBoundary,
    paths: PathReadBatch,
    files: Mutex<BTreeMap<PathBuf, CapturedFile>>,
    recreated_sources: Mutex<Vec<String>>,
    coordinator: Arc<RootWriteCoordinator>,
    retry: Option<WriteRetry>,
}
struct CapturedFile {
    version: FileVersion,
    bytes: Option<Arc<[u8]>>,
    json: Option<Arc<JsonSource>>,
    csv: Option<Arc<CsvSource>>,
}
pub(crate) fn active_root_boundary(root: &Path) -> Option<FsRootBoundary> {
    ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .values()
            .filter_map(Weak::upgrade)
            .find(|lease| same_physical_path(root, lease.boundary.root()))
            .map(|lease| lease.boundary.clone())
    })
}
fn source_lease(path: &Path) -> Option<Arc<RootWriteLease>> {
    ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .values()
            .rev()
            .filter_map(Weak::upgrade)
            .find(|lease| path.starts_with(lease.boundary.root()))
    })
}
pub(crate) fn captured_file(path: &Path) -> Option<(FileVersion, Vec<u8>)> {
    source_lease(path).and_then(|lease| {
        let files = lease.files.lock().expect("owned source capture");
        let file = files.get(path)?;
        Some((file.version.clone(), file.bytes.as_ref()?.to_vec()))
    })
}
pub(crate) fn capture_file(version: &FileVersion, bytes: &[u8]) {
    let path = Path::new(&version.path);
    if let Some(lease) = source_lease(path) {
        let mut files = lease.files.lock().expect("owned source capture");
        let file = files
            .entry(path.to_path_buf())
            .or_insert_with(|| CapturedFile {
                version: version.clone(),
                bytes: None,
                json: None,
                csv: None,
            });
        if file.version != *version {
            file.version = version.clone();
            file.json = None;
            file.csv = None;
        }
        file.bytes = Some(Arc::from(bytes));
    }
}
pub(crate) fn captured_json(version: &FileVersion) -> Option<Arc<JsonSource>> {
    source_lease(Path::new(&version.path)).and_then(|lease| {
        lease
            .files
            .lock()
            .expect("owned source capture")
            .get(Path::new(&version.path))
            .filter(|file| file.version == *version)
            .and_then(|file| file.json.clone())
    })
}
pub(crate) fn capture_json(version: &FileVersion, source: Arc<JsonSource>) {
    if let Some(lease) = source_lease(Path::new(&version.path))
        && let Some(file) = lease
            .files
            .lock()
            .expect("owned source capture")
            .get_mut(Path::new(&version.path))
            .filter(|file| file.version == *version)
    {
        file.json = Some(source);
    }
}
pub(crate) fn captured_csv(version: &FileVersion) -> Option<Arc<CsvSource>> {
    source_lease(Path::new(&version.path)).and_then(|lease| {
        lease
            .files
            .lock()
            .expect("owned source capture")
            .get(Path::new(&version.path))
            .filter(|file| file.version == *version)
            .and_then(|file| file.csv.clone())
    })
}
pub(crate) fn capture_csv(version: &FileVersion, source: Arc<CsvSource>) {
    if let Some(lease) = source_lease(Path::new(&version.path))
        && let Some(file) = lease
            .files
            .lock()
            .expect("owned source capture")
            .get_mut(Path::new(&version.path))
            .filter(|file| file.version == *version)
    {
        file.csv = Some(source);
    }
}
pub(crate) fn reset_write_reads(root: &str) {
    if let Some(lease) = active_write_lease(root) {
        lease.paths.clear();
        for file in lease
            .files
            .lock()
            .expect("owned source capture")
            .values_mut()
        {
            file.bytes = None;
        }
    }
}

type WriteRetry = Arc<dyn Fn(&AppError) -> AppResult<()> + Send + Sync>;

fn active_write_lease(root: &str) -> Option<Arc<RootWriteLease>> {
    if let Some(lease) = ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .get(&models::windows_path_key(root))
            .and_then(Weak::upgrade)
    }) {
        return Some(lease);
    }
    let path = io::canonical_path(Path::new(root), "active save root").ok()?;
    ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .get(&models::windows_path_key(&path.to_string_lossy()))
            .and_then(Weak::upgrade)
    })
}

pub struct RootWriteLock {
    _lease: Arc<RootWriteLease>,
}

impl RootWriteLock {
    pub fn apply_changes(
        &self,
        changes: &[FileChangeRecord],
        direction: FileChangeReplayDirection,
    ) -> AppResult<()> {
        apply_transaction_changes(changes, direction, &self._lease, WriteMode::Project(None))
    }
}

/// Keep the intent live through registration of versions, history and the delivery receipt.
/// A read-only refresh shares the root queue but never enters this scope.
pub(crate) fn with_project_publication<T>(
    root: &str,
    operation: WriteOperation,
    action: impl FnOnce() -> AppResult<T>,
) -> AppResult<T> {
    let lease = active_write_lease(root).expect("queued publication holds the root lease");
    write_recovery::require_clear(lease.boundary.root(), lease.identity)?;
    *lease.publication.lock().expect("owned publication") = Some(Publication {
        operation,
        journal: None,
        incomplete: false,
    });
    let result = action();
    let publication = lease
        .publication
        .lock()
        .expect("owned publication")
        .take()
        .expect("publication scope");
    if result.is_ok()
        && !publication.incomplete
        && let Some(journal) = publication.journal
    {
        retry_committed(&lease.root, CommittedStage::Cleanup, || journal.finish())?;
    }
    result
}

/// The existing root lease carries recovery for exactly one active write's disk steps.
pub fn with_write_retry<T>(
    root: &Path,
    retry: impl Fn(&AppError) -> AppResult<()> + Send + Sync + 'static,
    action: impl FnOnce() -> AppResult<T>,
) -> AppResult<T> {
    let _lease = acquire_root_write_lock_with_retry(root, Some(Arc::new(retry)))?;
    action()
}

/// Completed write steps stay on their stack while the owning request awaits recovery.
pub fn retry_write<T>(root: &str, mut action: impl FnMut() -> AppResult<T>) -> AppResult<T> {
    loop {
        match action() {
            Ok(value) => return Ok(value),
            Err(error) => {
                let retry = active_write_lease(root).and_then(|lease| lease.retry.clone());
                match retry {
                    Some(retry) => {
                        retry(&error)?;
                        reset_write_reads(root);
                    }
                    None => return Err(error),
                }
            }
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static BLOCK_COMMIT: RefCell<Vec<CommittedStage>> = const { RefCell::new(Vec::new()) };
}

/// Keep the published change on the current stack and resume only the unfinished operation.
pub(crate) fn retry_committed<T>(
    root: &str,
    stage: CommittedStage,
    mut action: impl FnMut() -> AppResult<T>,
) -> AppResult<T> {
    retry_write(root, || {
        #[cfg(test)]
        if BLOCK_COMMIT.with(|stages| {
            let mut stages = stages.borrow_mut();
            if stages.first() == Some(&stage) {
                stages.remove(0);
                true
            } else {
                false
            }
        }) {
            return Err(AppError::Committed {
                stage,
                source: Box::new(AppError::message(
                    "fixture.stage_failure",
                    "commit step unavailable",
                )),
            });
        }
        action().map_err(|source| AppError::Committed {
            stage,
            source: Box::new(source),
        })
    })
    .inspect_err(|_| {
        // A failed independent receipt still delivers the committed bytes to open windows.
        // Successful delivery alone must not discard the pending disk review.
        if let Some(lease) = active_write_lease(root)
            && let Some(publication) = lease
                .publication
                .lock()
                .expect("owned publication")
                .as_mut()
        {
            publication.incomplete = true;
        }
    })
}

impl Drop for RootWriteLease {
    fn drop(&mut self) {
        if let Ok(mut turns) = self.coordinator.turns.lock() {
            turns.serving += 1;
            self.coordinator.released.notify_all();
        }
    }
}

pub fn acquire_root_write_lock(root: &Path) -> AppResult<RootWriteLock> {
    acquire_root_write_lock_with_retry(root, None)
}

pub fn accept_source_recreation(root: &str, paths: Vec<String>) -> AppResult<()> {
    let paths = paths
        .into_iter()
        .map(|path| {
            io::canonical_path(Path::new(&path), "confirmed save source")
                .map(|path| path.to_string_lossy().into_owned())
        })
        .collect::<AppResult<Vec<_>>>()?;
    let lease = active_write_lease(root).expect("source confirmation belongs to the current save");
    *lease
        .recreated_sources
        .lock()
        .map_err(|_| AppError::message("write.lock_poisoned", "无法记录要重新创建的文件"))? = paths;
    Ok(())
}

pub fn source_recreation_allowed(root: &str, path: &str) -> bool {
    let Some(lease) = active_write_lease(root) else {
        return false;
    };
    let sources = lease
        .recreated_sources
        .lock()
        .expect("save source registration is available");
    if sources.is_empty() {
        return false;
    }
    let Ok(path) = io::canonical_path(Path::new(path), "recreated save source") else {
        return false;
    };
    sources
        .iter()
        .any(|owned| same_physical_path(Path::new(owned), &path))
}

fn acquire_root_write_lock_with_retry(
    directory: &Path,
    retry: Option<WriteRetry>,
) -> AppResult<RootWriteLock> {
    if let Some(lease) = ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .values()
            .filter_map(Weak::upgrade)
            .find(|lease| same_physical_path(directory, lease.boundary.root()))
    }) {
        return Ok(RootWriteLock { _lease: lease });
    }
    let boundary = FsRootBoundary::new(directory, "write root")?;
    let canonical_root = boundary.root().to_string_lossy().to_string();
    #[cfg(windows)]
    let canonical_root = models::windows_path_key(&canonical_root);
    // Nested synchronous services share the transaction's lease.
    if let Some(lease) = ACTIVE_WRITES.with(|active| {
        active
            .borrow()
            .get(&models::windows_path_key(&canonical_root))
            .and_then(Weak::upgrade)
    }) {
        return Ok(RootWriteLock { _lease: lease });
    }
    // Bind before queueing. A replacement at this path must not inherit
    // the queued writes or receive an earlier project's rollback.
    let identity = io::project_directory_identity(boundary.root())?;
    let coordinator = {
        let mut coordinators = ROOT_WRITE_COORDINATORS.lock().map_err(|_| {
            AppError::message("write.lock_poisoned", "write coordinator lock poisoned")
        })?;
        coordinators.retain(|_, coordinator| coordinator.strong_count() > 0);
        if let Some(coordinator) = coordinators.get(&canonical_root).and_then(Weak::upgrade) {
            coordinator
        } else {
            let coordinator = Arc::new(RootWriteCoordinator {
                turns: Mutex::new(RootWriteTurns::default()),
                released: Condvar::new(),
            });
            coordinators.insert(canonical_root.clone(), Arc::downgrade(&coordinator));
            coordinator
        }
    };
    let mut turns = coordinator
        .turns
        .lock()
        .map_err(|_| AppError::message("write.lock_poisoned", "write coordinator lock poisoned"))?;
    let turn = turns.next;
    turns.next += 1;
    while turns.serving != turn {
        turns = coordinator.released.wait(turns).map_err(|_| {
            AppError::message("write.lock_poisoned", "write coordinator lock poisoned")
        })?;
    }
    drop(turns);
    let lease = Arc::new(RootWriteLease {
        publication: Mutex::new(None),
        root: canonical_root.clone(),
        identity,
        paths: PathReadBatch::new(boundary.root()),
        boundary,
        files: Mutex::new(BTreeMap::new()),
        recreated_sources: Mutex::new(Vec::new()),
        coordinator,
        retry,
    });
    ACTIVE_WRITES.with(|active| {
        let mut active = active.borrow_mut();
        active.retain(|_, lease| lease.strong_count() > 0);
        active.insert(
            models::windows_path_key(&canonical_root),
            Arc::downgrade(&lease),
        );
    });
    Ok(RootWriteLock { _lease: lease })
}

pub struct FileChangeSetBuilder {
    boundary: FsRootBoundary,
    changes: Vec<FileChangeRecord>,
    _write_lock: RootWriteLock,
}

impl FileChangeSetBuilder {
    pub fn new(root: &Path) -> AppResult<Self> {
        let boundary = FsRootBoundary::new(root, "changeset root")?;
        let write_lock = acquire_root_write_lock(boundary.root())?;
        Ok(Self {
            boundary,
            changes: Vec::new(),
            _write_lock: write_lock,
        })
    }

    pub fn root(&self) -> &Path {
        self.boundary.root()
    }

    pub fn text_file(
        &mut self,
        rel_path: impl AsRef<str>,
        after_text: Option<String>,
    ) -> AppResult<&mut Self> {
        self.file(rel_path, after_text, None)
    }

    pub fn file(
        &mut self,
        rel_path: impl AsRef<str>,
        after_text: Option<String>,
        after_data_base64: Option<String>,
    ) -> AppResult<&mut Self> {
        let target = self
            .boundary
            .resolve_relative(rel_path.as_ref(), "relative file")?;
        self.stage(build_file_change(&target, after_text, after_data_base64)?);
        Ok(self)
    }

    pub fn rename_text_file(
        &mut self,
        before_rel_path: &str,
        after_rel_path: &str,
        text: String,
    ) -> AppResult<&mut Self> {
        let before = self
            .boundary
            .resolve_relative(before_rel_path, "rename source")?;
        let after = self
            .boundary
            .resolve_relative_target(after_rel_path, "rename target")?;
        require_rename_target(&before, &after)?;
        let mut change = build_text_change(&before, Some(text))?;
        change.after_path = after.to_string_lossy().to_string();
        self.stage(change);
        Ok(self)
    }

    pub fn delete_directory(&mut self, rel_path: impl AsRef<str>) -> AppResult<&mut Self> {
        let target = self
            .boundary
            .resolve_relative(rel_path.as_ref(), "relative directory")?;
        self.stage(build_directory_delete_change(&target)?);
        Ok(self)
    }

    pub fn rename_directory(
        &mut self,
        source_rel_path: &str,
        target_rel_path: &str,
        after_files: Vec<FileSnapshot>,
    ) -> AppResult<&mut Self> {
        let source = self
            .boundary
            .resolve_relative(source_rel_path, "rename directory source")?;
        let target = self
            .boundary
            .resolve_relative_target(target_rel_path, "rename directory target")?;
        require_rename_target(&source, &target)?;
        let mut change = build_directory_replace_change(&source, after_files)?;
        change.after_path = target.to_string_lossy().to_string();
        self.stage(change);
        Ok(self)
    }

    pub fn directory_files(&self, rel_path: &str) -> AppResult<Vec<FileSnapshot>> {
        let path = self
            .boundary
            .resolve_relative(rel_path, "directory snapshot")?;
        if path.exists() {
            snapshot_directory(&path)
        } else {
            Ok(Vec::new())
        }
    }

    fn stage(&mut self, change: FileChangeRecord) {
        if change.before_path != change.after_path
            || change.before_exists != change.after_exists
            || change.before_text != change.after_text
            || change.before_data_base64 != change.after_data_base64
            || change.before_files != change.after_files
        {
            self.changes.push(change);
        }
    }

    pub(crate) fn staged_changes(&self) -> &[FileChangeRecord] {
        &self.changes
    }

    pub(crate) fn append_staged(&mut self, candidate: Self) -> AppResult<()> {
        if !same_physical_path(self.root(), candidate.root()) {
            return Err(AppError::message(
                "path.outside_root",
                "不能合并不同项目的变更",
            ));
        }
        // Sorted slash-terminated names place every descendant next to its ancestor.
        // A case-only rename has one physical key, even though it preserves two spellings.
        let mut paths = Vec::new();
        for change in self.changes.iter().chain(&candidate.changes) {
            let before = models::windows_path_key(&change.before_path);
            let after = models::windows_path_key(&change.after_path);
            if before != after {
                paths.push((format!("{before}/"), &change.before_path));
            }
            paths.push((format!("{after}/"), &change.after_path));
        }
        paths.sort_unstable();
        if let Some(pair) = paths
            .windows(2)
            .find(|pair| pair[1].0.starts_with(&pair[0].0))
        {
            return Err(AppError::message(
                "plan.path_conflict",
                format!(
                    "以下路径相同或相互包含，请分开处理：{}、{}",
                    pair[0].1, pair[1].1
                ),
            )
            .at_path(pair[1].1));
        }
        self.changes.extend(candidate.changes);
        Ok(())
    }

    /// Reuse the exact hashes of this builder's staged records after rechecking an external plan.
    pub(crate) fn apply_reviewed(self, files: &[ReviewedFile]) -> AppResult<Vec<FileChangeRecord>> {
        apply_transaction_changes(
            &self.changes,
            FileChangeReplayDirection::Redo,
            &self._write_lock._lease,
            WriteMode::Project(Some(files)),
        )?;
        Ok(self.changes)
    }

    pub fn apply(self) -> AppResult<Vec<FileChangeRecord>> {
        self._write_lock
            .apply_changes(&self.changes, FileChangeReplayDirection::Redo)?;
        Ok(self.changes)
    }
}

/// Private settings have no project history but need the same version checks, publication and rollback.
pub(crate) fn publish_config_file(path: &Path, text: String) -> AppResult<()> {
    let mut builder =
        FileChangeSetBuilder::new(path.parent().expect("configuration file has a parent"))?;
    builder.stage(build_text_change(path, Some(text))?);
    apply_transaction_changes(
        &builder.changes,
        FileChangeReplayDirection::Redo,
        &builder._write_lock._lease,
        WriteMode::Private,
    )
}

pub fn resolve_change_paths(
    root: &str,
    mut changes: Vec<FileChangeRecord>,
    direction: FileChangeReplayDirection,
) -> AppResult<Vec<FileChangeRecord>> {
    let boundary = FsRootBoundary::new(Path::new(root), "changeset root")?;
    for change in &mut changes {
        let (source, target) = match direction {
            FileChangeReplayDirection::Redo => (&mut change.before_path, &mut change.after_path),
            FileChangeReplayDirection::Undo => (&mut change.after_path, &mut change.before_path),
        };
        let resolved = boundary.resolve_absolute(Path::new(source), "changeset source")?;
        let destination = if source == target {
            resolved.clone()
        } else {
            boundary.resolve_absolute_target(Path::new(target), "changeset target")?
        };
        *source = resolved.to_string_lossy().into();
        *target = destination.to_string_lossy().into();
        for file in change.before_files.iter().chain(change.after_files.iter()) {
            validate_safe_relative_path(Path::new(&file.rel_path), "file snapshot")?;
        }
    }
    Ok(changes)
}

pub fn build_text_change(path: &Path, after_text: Option<String>) -> AppResult<FileChangeRecord> {
    build_file_change(path, after_text, None)
}

pub fn build_file_change(
    path: &Path,
    after_text: Option<String>,
    after_data_base64: Option<String>,
) -> AppResult<FileChangeRecord> {
    let canonical = io::canonical_path(path, "file change")?;
    let path = canonical.as_path();
    if path.exists() {
        validate_walk_entry(path, "file change")?;
    }
    let before_exists = path.exists();
    let (before_text, before_data_base64) = if before_exists {
        snapshot_file_content(path)?
    } else {
        (None, None)
    };
    if let Some(data) = &after_data_base64 {
        STANDARD.decode(data).map_err(|e| {
            AppError::context(format!("解码文件数据失败 ({})", path.display()), e.into())
        })?;
    }
    Ok(FileChangeRecord {
        kind: FileChangeKind::File,
        before_path: path.to_string_lossy().to_string(),
        after_path: path.to_string_lossy().to_string(),
        before_exists,
        before_text,
        before_data_base64,
        before_files: vec![],
        after_exists: after_text.is_some() || after_data_base64.is_some(),
        after_text,
        after_data_base64,
        after_files: vec![],
    })
}

pub fn build_directory_delete_change(path: &Path) -> AppResult<FileChangeRecord> {
    let canonical = io::canonical_path(path, "directory change")?;
    let path = canonical.as_path();
    if path.exists() {
        validate_walk_entry(path, "directory change")?;
    }
    let before_exists = path.exists();
    let before_files = if before_exists {
        snapshot_directory(path)?
    } else {
        vec![]
    };
    Ok(FileChangeRecord {
        kind: FileChangeKind::Directory,
        before_path: path.to_string_lossy().to_string(),
        after_path: path.to_string_lossy().to_string(),
        before_exists,
        before_text: None,
        before_data_base64: None,
        before_files,
        after_exists: false,
        after_text: None,
        after_data_base64: None,
        after_files: vec![],
    })
}

pub fn build_directory_replace_change(
    path: &Path,
    after_files: Vec<FileSnapshot>,
) -> AppResult<FileChangeRecord> {
    let canonical = io::canonical_path(path, "directory change")?;
    let path = canonical.as_path();
    if path.exists() {
        validate_walk_entry(path, "directory change")?;
    }
    let before_exists = path.exists();
    let before_files = if before_exists {
        snapshot_directory(path)?
    } else {
        vec![]
    };
    Ok(FileChangeRecord {
        kind: FileChangeKind::Directory,
        before_path: path.to_string_lossy().to_string(),
        after_path: path.to_string_lossy().to_string(),
        before_exists,
        before_text: None,
        before_data_base64: None,
        before_files,
        after_exists: true,
        after_text: None,
        after_data_base64: None,
        after_files,
    })
}

fn apply_transaction_changes(
    changes: &[FileChangeRecord],
    direction: FileChangeReplayDirection,
    lease: &RootWriteLease,
    mode: WriteMode<'_>,
) -> AppResult<()> {
    let directed: Cow<'_, [FileChangeRecord]> = match direction {
        FileChangeReplayDirection::Redo => Cow::Borrowed(changes),
        FileChangeReplayDirection::Undo => Cow::Owned(
            changes
                .iter()
                .rev()
                .map(FileChangeRecord::reversed)
                .collect(),
        ),
    };
    let changes = &directed;
    if changes.is_empty() {
        return Ok(());
    }
    let journal = match mode {
        WriteMode::Private => None,
        WriteMode::Project(reviewed) => {
            let operation = lease
                .publication
                .lock()
                .expect("owned publication")
                .as_ref()
                .map(|p| p.operation)
                .unwrap_or(match direction {
                    FileChangeReplayDirection::Undo => WriteOperation::Undo,
                    FileChangeReplayDirection::Redo => WriteOperation::Write,
                });
            Some(Journal::prepare(
                lease.boundary.root(),
                lease.identity,
                operation,
                changes,
                reviewed,
            )?)
        }
    };
    let mut unresolved = false;
    let mut directories = BTreeMap::new();
    let mut parents = CreatedParents::default();
    let mut result = (|| {
        // Stage all trees before changing a mission list or any other public path.
        for (index, change) in changes.iter().enumerate() {
            if matches!(change.kind, FileChangeKind::Directory) {
                lease.paths.clear();
                validate_change_boundary(lease, change)?;
                parents.prepare(lease, &change.after_path)?;
                directories
                    .entry(index)
                    .or_insert(DirectoryPublication::reserve(
                        change,
                        journal
                            .as_ref()
                            .map(|j| j.handoff(change, index))
                            .as_deref(),
                    )?)
                    .prepare(change)?;
            }
        }
        apply_steps(
            changes,
            lease,
            &mut directories,
            &mut parents,
            journal.as_ref(),
            &mut unresolved,
        )
    })();
    let committed = result.is_ok();
    for (index, mut directory) in directories {
        let release = || {
            lease.files.lock().expect("owned source capture").clear();
            lease.paths.clear();
            let boundary = validate_change_root(lease)?;
            parents.verify(&changes[index].after_path)?;
            directory.release(&boundary, &changes[index], committed)
        };
        let cleanup = if committed {
            retry_committed(&lease.root, CommittedStage::Cleanup, release)
        } else {
            retry_write(&lease.root, release)
        };
        if let Err(error) = cleanup {
            unresolved = true;
            result = Err(match result {
                Ok(()) => AppError::context("文件夹已保存，但未能清理临时目录", error),
                Err(failure) => AppError::context(format!("清理临时目录失败: {error}"), failure),
            });
        }
    }
    // Temporary trees may still occupy a new parent until their release above.
    let result = result.map_err(|error| {
        if committed {
            error
        } else {
            parents.rollback(lease, error, &mut unresolved)
        }
    });
    lease.files.lock().expect("owned source capture").clear();
    lease.paths.clear();
    if let Some(journal) = journal
        && !unresolved
    {
        if let Err(failure) = result {
            // Full rollback is terminal. An interrupted or incomplete rollback keeps the intent.
            return Err(match retry_write(&lease.root, || journal.finish()) {
                Ok(()) => failure,
                Err(error) => AppError::context(format!("清理中断记录失败: {error}"), failure),
            });
        }
        let mut scope = lease.publication.lock().expect("owned publication");
        if let Some(publication) = scope.as_mut() {
            publication.journal = Some(journal);
        } else {
            drop(scope);
            retry_committed(&lease.root, CommittedStage::Cleanup, || journal.finish())?;
        }
    }
    result
}

fn apply_steps(
    changes: &[FileChangeRecord],
    lease: &RootWriteLease,
    directories: &mut BTreeMap<usize, DirectoryPublication>,
    parents: &mut CreatedParents,
    journal: Option<&Journal>,
    unresolved: &mut bool,
) -> AppResult<()> {
    let rollback = changes
        .iter()
        .map(|change| {
            let mut original = FileChangeRecord {
                kind: change.kind,
                before_path: change.before_path.clone(),
                after_path: change.before_path.clone(),
                before_exists: change.before_exists,
                before_text: None,
                before_data_base64: None,
                before_files: Vec::new(),
                after_exists: change.before_exists,
                after_text: change.before_text.clone(),
                after_data_base64: change.before_data_base64.clone(),
                // Directory rollback moves the displaced tree, including metadata, back to its original name.
                after_files: Vec::new(),
            };
            if matches!(change.kind, FileChangeKind::Directory)
                || change.before_path == change.after_path
            {
                return vec![original];
            }
            if same_physical_path(
                Path::new(&change.before_path),
                Path::new(&change.after_path),
            ) {
                original.before_path.clone_from(&change.after_path);
                return vec![original];
            }
            // A distinct rename can only claim a vacant destination. Its inverse removes the same kind.
            let destination = FileChangeRecord {
                kind: change.kind,
                before_path: change.after_path.clone(),
                after_path: change.after_path.clone(),
                before_exists: true,
                before_text: None,
                before_data_base64: None,
                before_files: Vec::new(),
                after_exists: false,
                after_text: None,
                after_data_base64: None,
                after_files: Vec::new(),
            };
            vec![original, destination]
        })
        .collect::<Vec<_>>();
    for (index, change) in changes.iter().enumerate() {
        let mut started = false;
        let area = journal
            .filter(|_| change.after_exists && matches!(change.kind, FileChangeKind::File))
            .map(|journal| journal.handoff(change, index));
        let applied = (|| {
            #[cfg(test)]
            FILE_STEP.with(|step| {
                if let Some(step) = &mut *step.borrow_mut() {
                    step(index, change).inspect_err(|_| started = true)?;
                }
                Ok::<(), AppError>(())
            })?;
            // A conflict observed before applying a step belongs to the external writer.
            lease.paths.clear();
            validate_change_boundary(lease, change)?;
            if matches!(change.kind, FileChangeKind::File) && change.after_exists {
                parents.prepare(lease, &change.after_path)?;
            }
            apply_one(
                change,
                directories.get_mut(&index),
                area.as_deref(),
                &mut started,
                || {
                    parents.verify(&change.after_path)?;
                    verify_step(lease, change, change)
                },
            )
        })();
        if let Err(error) = applied {
            *unresolved = true;
            lease.files.lock().expect("owned source capture").clear();
            lease.paths.clear();
            let rollback = &rollback[..index + usize::from(started)];
            let total = rollback.iter().map(Vec::len).sum::<usize>();
            let mut restore_errors = Vec::new();
            for (completed_steps, (original, applied_index)) in rollback
                .iter()
                .enumerate()
                .rev()
                .flat_map(|(index, steps)| steps.iter().rev().map(move |step| (step, index)))
                .enumerate()
            {
                loop {
                    let restored = (|| {
                        lease.files.lock().expect("owned source capture").clear();
                        lease.paths.clear();
                        if let Some(directory) = directories.get_mut(&applied_index) {
                            let change = &changes[applied_index];
                            validate_change_boundary(lease, change)?;
                            parents.verify(&change.after_path)?;
                            return directory.restore(change);
                        }
                        validate_change_boundary(lease, original)?;
                        parents.verify(&original.after_path)?;
                        let current = build_current_state(Path::new(&original.after_path))?;
                        if matches_output(&current, original)
                            && original.before_path == original.after_path
                        {
                            return Ok(());
                        }
                        // Only the failed step may have left partial bytes. Earlier steps own their exact output.
                        if applied_index != index {
                            let written = &changes[applied_index];
                            let destination = same_physical_path(
                                Path::new(&original.after_path),
                                Path::new(&written.after_path),
                            );
                            if (destination && !matches_output(&current, written))
                                || (!destination && current.after_exists)
                            {
                                return Err(version_conflict(&original.after_path));
                            }
                        }
                        apply_file_change(original, None, &mut false, || {
                            verify_step(lease, original, &current)
                        })
                    })();
                    match restored {
                        Ok(()) => break,
                        Err(restore_error) => match &lease.retry {
                            Some(retry) => {
                                let pending = rollback
                                    .iter()
                                    .rev()
                                    .flat_map(|steps| steps.iter().rev())
                                    .skip(completed_steps)
                                    .map(|step| step.after_path.as_str())
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                let completed = rollback
                                    .iter()
                                    .rev()
                                    .flat_map(|steps| steps.iter().rev())
                                    .take(completed_steps)
                                    .map(|step| step.after_path.as_str())
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                let progress = format!(
                                    "保存失败：{error}\n正在恢复原文件，已完成 {completed_steps}/{total} 步。\n已处理的路径：\n{completed}\n仍需恢复的路径：\n{pending}"
                                );
                                retry(
                                    &AppError::context(progress.clone(), restore_error)
                                        .at_path(&original.after_path),
                                )
                                .map_err(|ended| {
                                    AppError::context(progress, ended).at_path(&original.after_path)
                                })?;
                            }
                            None => {
                                restore_errors
                                    .push(format!("{}: {restore_error}", original.after_path));
                                break;
                            }
                        },
                    }
                }
            }
            // A foreign handle may prevent cleanup even after the public file was restored.
            *unresolved = !restore_errors.is_empty()
                || area.is_some_and(|area| {
                    let missing = |path: &Path| {
                        matches!(fs::symlink_metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
                    };
                    !missing(&area) || !missing(&write_recovery::staged_file(&area))
                });
            return Err(changeset_apply_error(error, &restore_errors));
        }
    }
    Ok(())
}

fn verify_step(
    lease: &RootWriteLease,
    change: &FileChangeRecord,
    expected: &FileChangeRecord,
) -> AppResult<bool> {
    lease.paths.clear();
    lease.files.lock().expect("owned source capture").clear();
    validate_change_boundary(lease, change)?;
    require_change_source(expected)?;
    Ok(expected.before_exists)
}

fn matches_output(current: &FileChangeRecord, expected: &FileChangeRecord) -> bool {
    current.after_exists == expected.after_exists
        && current.after_text == expected.after_text
        && current.after_data_base64 == expected.after_data_base64
        && current.after_files == expected.after_files
}

fn version_conflict(path: &str) -> AppError {
    AppError::message(
        "write.version_conflict",
        format!("文件已被修改，请载入外部版本后重新保存: {path}"),
    )
    .at_path(path)
}

/// Verify the physical source and destination against the exact change before applying it.
pub fn require_change_source(change: &FileChangeRecord) -> AppResult<()> {
    let source = Path::new(&change.before_path);
    if change.before_path != change.after_path {
        require_rename_target(source, Path::new(&change.after_path))?;
    }
    let current = match change.kind {
        FileChangeKind::File => build_text_change(source, None)?,
        FileChangeKind::Directory => build_directory_delete_change(source)?,
    };
    if current.before_exists != change.before_exists
        || current.before_text != change.before_text
        || current.before_data_base64 != change.before_data_base64
        || current.before_files != change.before_files
    {
        return Err(version_conflict(&change.before_path));
    }
    Ok(())
}

fn validate_change_root(lease: &RootWriteLease) -> AppResult<FsRootBoundary> {
    let root_path = lease.boundary.root();
    let metadata = fs::symlink_metadata(root_path)
        .map_err(|error| AppError::from(error).at_path(root_path))?;
    io::validate_walk_metadata(root_path, &metadata, "save root")?;
    if !metadata.is_dir() {
        return Err(AppError::message(
            "path.not_directory",
            "保存位置已不再是文件夹，请检查项目目录",
        )
        .at_path(root_path));
    }
    if io::project_directory_identity(root_path)? != lease.identity {
        return Err(AppError::message(
            "write.version_conflict",
            "项目目录已被替换，请先还原原来的目录",
        )
        .at_path(root_path));
    }
    FsRootBoundary::new(root_path, "save root")
}

fn validate_change_boundary(lease: &RootWriteLease, change: &FileChangeRecord) -> AppResult<()> {
    let boundary = validate_change_root(lease)?;
    boundary.resolve_absolute(Path::new(&change.before_path), "save source")?;
    if change.before_path != change.after_path {
        boundary.resolve_absolute_target(Path::new(&change.after_path), "save destination")?;
    }
    Ok(())
}

pub fn same_physical_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left == right
            || io::canonical_path(left, "source path")
                .ok()
                .zip(io::canonical_path(right, "target path").ok())
                .is_some_and(|(left, right)| left == right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

pub fn require_rename_target(source: &Path, target: &Path) -> AppResult<()> {
    if target.exists() && !same_physical_path(source, target) {
        return Err(AppError::message(
            "spec.target_exists",
            format!("重命名目标已存在: {}", target.display()),
        ));
    }
    Ok(())
}

fn validate_relative_path(path: &str) -> AppResult<&Path> {
    validate_safe_relative_path(Path::new(path), "relative file")
}

fn apply_one(
    change: &FileChangeRecord,
    directory: Option<&mut DirectoryPublication>,
    handoff: Option<&Path>,
    started: &mut bool,
    verify: impl FnOnce() -> AppResult<bool>,
) -> AppResult<()> {
    match change.kind {
        FileChangeKind::File => apply_file_change(change, handoff, started, verify),
        FileChangeKind::Directory => directory
            .expect("directory was staged before publishing")
            .publish(change, started, verify),
    }
}

fn rename_source(source: &Path, target: &Path) -> AppResult<()> {
    require_rename_target(source, target)?;
    // A name claimed after verification belongs to the other writer. Case-only moves retain the source identity.
    #[cfg(windows)]
    if !same_physical_path(source, target) {
        return publish_file(source, target, false, None)
            .map_err(|error| AppError::from(error).at_path(target));
    }
    fs::rename(source, target).map_err(|error| AppError::from(error).at_path(target))
}

#[cfg(windows)]
fn publish_file(
    temporary: &Path,
    target: &Path,
    replace: bool,
    handoff: Option<&Path>,
) -> Result<(), Error> {
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let output = wide(target);
    let prepared = wide(temporary);
    // All three paths are absolute, NUL-terminated and live for the synchronous calls.
    let move_new = |from: &[u16]| {
        if unsafe { MoveFileExW(from.as_ptr(), output.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    };
    if !replace {
        return move_new(&prepared);
    }
    // Hold delete access through the entire handoff, including removal of the displaced file.
    let _source = File::options().access_mode(DELETE).open(target)?;
    with_replacement_path(target, handoff, |previous| {
        let displaced = wide(previous);
        let success = unsafe {
            ReplaceFileW(
                output.as_ptr(),
                prepared.as_ptr(),
                displaced.as_ptr(),
                0,
                ptr::null(),
                ptr::null(),
            )
        };
        if success != 0 {
            return Ok(());
        }
        let failure = Error::last_os_error();
        // Only this result leaves the original at the supplied backup path.
        if failure.raw_os_error() == Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 as i32) {
            move_new(&displaced).map_err(|error| {
                Error::other(format!(
                    "{failure}，恢复被替换文件失败 ({}): {error}",
                    previous.display()
                ))
            })?;
        }
        Err(failure)
    })
}

#[cfg(windows)]
fn with_replacement_path(
    target: &Path,
    handoff: Option<&Path>,
    replace: impl FnOnce(&Path) -> Result<(), Error>,
) -> Result<(), Error> {
    // ReplaceFileW must rename into a vacant path. Even a shared attributes handle on a
    // placeholder file blocks the rename (ERROR 1175), so reserve its parent instead.
    let directory = reserve_handoff(target, handoff)?;
    let previous = directory.join("original");
    let result = replace(&previous);
    if result.is_ok() {
        fs::remove_file(&previous).map_err(|error| {
            Error::other(format!(
                "清理替换时留下的文件失败 ({}): {error}",
                previous.display()
            ))
        })?;
    }
    // A failed restore or an external file must survive cleanup.
    if let Err(error) = fs::remove_dir(&directory) {
        let cleanup = format!(
            "清理替换时留下的目录失败 ({}): {error}",
            directory.display()
        );
        return Err(Error::other(match result {
            Ok(()) => cleanup,
            Err(failure) => format!("{failure}，{cleanup}"),
        }));
    }
    result
}

#[cfg(not(windows))]
fn publish_file(
    temporary: &Path,
    target: &Path,
    replace: bool,
    _handoff: Option<&Path>,
) -> Result<(), Error> {
    if replace {
        fs::rename(temporary, target)
    } else {
        fs::hard_link(temporary, target)?;
        fs::remove_file(temporary)
    }
}

fn reserve_handoff(target: &Path, handoff: Option<&Path>) -> Result<PathBuf, Error> {
    if let Some(path) = handoff {
        fs::create_dir(path)?;
        return Ok(path.to_owned());
    }
    reserve_temporary(target, |path| fs::create_dir(path)).map(|(path, ())| path)
}

fn reserve_temporary<T>(
    path: &Path,
    create: impl Fn(&Path) -> Result<T, Error>,
) -> Result<(PathBuf, T), Error> {
    static NEXT_FILE: AtomicU64 = AtomicU64::new(0);
    loop {
        let sequence = NEXT_FILE.fetch_add(1, Ordering::Relaxed);
        let temporary = path.with_file_name(format!(".pyxis-{}-{sequence}.tmp", process::id()));
        match create(&temporary) {
            Ok(resource) => return Ok((temporary, resource)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

fn publish_bytes(
    path: &Path,
    bytes: &[u8],
    handoff: Option<&Path>,
    prepare: impl FnOnce() -> AppResult<bool>,
) -> AppResult<()> {
    let (temporary, mut file) = if let Some(area) = handoff {
        let staged = write_recovery::staged_file(area);
        File::create_new(&staged).map(|file| (staged, file))
    } else {
        reserve_temporary(path, |path| File::create_new(path))
    }
    .map_err(|error| AppError::from(error).at_path(path))?;
    let prepared = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let published = prepared
        .map_err(|error| AppError::from(error).at_path(path))
        .and_then(|_| {
            #[cfg(test)]
            if let Some(hook) = FILE_PREPARED.with(|step| step.take()) {
                hook(&temporary, path)
            }
            prepare()
        })
        .and_then(|replace| {
            publish_file(&temporary, path, replace, handoff)
                .map_err(|error| AppError::from(error).at_path(path))
        });
    if let Err(failure) = published {
        if let Err(cleanup) = fs::remove_file(&temporary)
            && cleanup.kind() != ErrorKind::NotFound
        {
            return Err(AppError::context(
                format!(
                    "清理保存时创建的临时文件失败 ({}): {cleanup}",
                    temporary.display()
                ),
                failure,
            )
            .at_path(path));
        }
        return Err(failure);
    }
    Ok(())
}

fn apply_file_change(
    change: &FileChangeRecord,
    handoff: Option<&Path>,
    started: &mut bool,
    verify: impl FnOnce() -> AppResult<bool>,
) -> AppResult<()> {
    let source = Path::new(&change.before_path);
    let path = Path::new(&change.after_path);
    if path.exists() {
        validate_walk_entry(path, "file change")?;
    }
    if !change.after_exists {
        if verify()? {
            fs::remove_file(source)?;
        }
        return Ok(());
    }
    let bytes = if let Some(text) = &change.after_text {
        Cow::Borrowed(text.as_bytes())
    } else if let Some(data) = &change.after_data_base64 {
        Cow::Owned(STANDARD.decode(data).map_err(|error| {
            AppError::context(
                format!("解码文件数据失败 ({})", path.display()),
                error.into(),
            )
        })?)
    } else {
        return Err(AppError::message(
            "changeset.missing_content",
            "changeset missing file content",
        ));
    };
    publish_bytes(path, &bytes, handoff, || {
        let exists = verify()?;
        if source != path && exists {
            rename_source(source, path)?;
        }
        *started = exists;
        Ok(exists)
    })
}

fn build_current_state(path: &Path) -> AppResult<FileChangeRecord> {
    if path.exists() {
        validate_walk_entry(path, "current changeset state")?;
    }
    if path.is_dir() {
        // before and after are the same current state; walk once.
        let files = snapshot_directory(path)?;
        return Ok(FileChangeRecord {
            kind: FileChangeKind::Directory,
            before_path: path.to_string_lossy().to_string(),
            after_path: path.to_string_lossy().to_string(),
            before_exists: true,
            before_text: None,
            before_data_base64: None,
            before_files: files.clone(),
            after_exists: true,
            after_text: None,
            after_data_base64: None,
            after_files: files,
        });
    }
    let exists = path.exists();
    let (text, data_base64) = if exists {
        snapshot_file_content(path)?
    } else {
        (None, None)
    };
    Ok(FileChangeRecord {
        kind: FileChangeKind::File,
        before_path: path.to_string_lossy().to_string(),
        after_path: path.to_string_lossy().to_string(),
        before_exists: exists,
        before_text: text.clone(),
        before_data_base64: data_base64.clone(),
        before_files: vec![],
        after_exists: exists,
        after_text: text,
        after_data_base64: data_base64,
        after_files: vec![],
    })
}

fn changeset_apply_error(apply_error: AppError, rollback_errors: &[String]) -> AppError {
    if rollback_errors.is_empty() {
        return apply_error;
    }
    AppError::context(
        format!(
            "changeset apply failed and rollback failed; disk state may be partially changed; rollback errors: {}",
            rollback_errors.join(" | ")
        ),
        apply_error,
    )
}

/// Capture an existing file or tree as an insertion. The inverse is the exact deletion.
pub(crate) fn snapshot_insertion(
    path: &Path,
    max_bytes: usize,
    max_entries: usize,
) -> AppResult<(FileChangeRecord, usize)> {
    let metadata =
        fs::symlink_metadata(path).map_err(|error| AppError::from(error).at_path(path))?;
    io::validate_walk_metadata(path, &metadata, "file operation")?;
    let reader = FileReadBatch::default();
    let mut bytes = 0;
    let mut read = |item: &Path| {
        let data = reader
            .read_limited(item, max_bytes - bytes)
            .map_err(|error| error.at_path(item))?
            .ok_or_else(|| {
                AppError::message(
                    "write.snapshot_bytes",
                    format!("文件操作超过 {max_bytes} 字节，请分批处理"),
                )
                .at_path(item)
            })?;
        bytes += data.len();
        Ok::<_, AppError>(snapshot_content(data))
    };
    let (kind, after_files, (after_text, after_data_base64)) = if metadata.is_dir() {
        (
            FileChangeKind::Directory,
            snapshot_members(path, max_entries, read)?,
            (None, None),
        )
    } else if metadata.is_file() {
        (FileChangeKind::File, Vec::new(), read(path)?)
    } else {
        return Err(
            AppError::message("write.snapshot_type", "仅可操作普通文件和目录").at_path(path),
        );
    };
    Ok((
        FileChangeRecord {
            kind,
            before_path: path.to_string_lossy().into_owned(),
            after_path: path.to_string_lossy().into_owned(),
            before_exists: false,
            before_text: None,
            before_data_base64: None,
            before_files: Vec::new(),
            after_exists: true,
            after_text,
            after_data_base64,
            after_files,
        },
        bytes,
    ))
}

fn snapshot_directory(path: &Path) -> AppResult<Vec<FileSnapshot>> {
    snapshot_members(path, usize::MAX, snapshot_file_content)
}

fn snapshot_members(
    path: &Path,
    max_entries: usize,
    mut read: impl FnMut(&Path) -> AppResult<(Option<String>, Option<String>)>,
) -> AppResult<Vec<FileSnapshot>> {
    let mut files = Vec::new();
    for entry in WalkDir::new(path).follow_root_links(false).into_iter() {
        let entry = entry.map_err(|error| {
            AppError::context(
                format!("遍历目录失败 ({})", path.display()),
                AppError::message("io.walk_failed", error.to_string()),
            )
        })?;
        validate_walk_entry(entry.path(), "directory snapshot")?;
        if entry.depth() == 0 {
            continue;
        }
        if files.len() == max_entries {
            return Err(AppError::message(
                "write.snapshot_entries",
                format!("目录包含超过 {max_entries} 项，请分批处理"),
            )
            .at_path(path));
        }
        let rel_path = entry
            .path()
            .strip_prefix(path)
            .map_err(|error| AppError::message("path.relative_failed", error.to_string()))?
            .to_string_lossy()
            .replace('\\', "/");
        if entry.file_type().is_dir() {
            files.push(FileSnapshot {
                rel_path,
                text: None,
                data_base64: None,
            });
        } else {
            let (text, data_base64) = read(entry.path())?;
            files.push(FileSnapshot {
                rel_path,
                text,
                data_base64,
            });
        }
    }
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(files)
}

fn snapshot_file_content(path: &Path) -> AppResult<(Option<String>, Option<String>)> {
    let (_, bytes) = io::read_authorized_bytes(path)?;
    Ok(snapshot_content(bytes))
}

pub(crate) fn snapshot_content(bytes: Vec<u8>) -> (Option<String>, Option<String>) {
    if text::binary(&bytes) {
        return (None, Some(STANDARD.encode(bytes)));
    }
    match String::from_utf8(bytes) {
        Ok(text) => (Some(text), None),
        Err(error) => (None, Some(STANDARD.encode(error.into_bytes()))),
    }
}

fn restore_snapshot_file(path: &Path, file: &FileSnapshot) -> AppResult<()> {
    if file.is_directory() {
        fs::create_dir(path).map_err(|error| AppError::from(error).at_path(path))?;
        return Ok(());
    }
    if let Some(text) = &file.text {
        publish_bytes(path, text.as_bytes(), None, || Ok(false))?;
        return Ok(());
    }
    let data = file.data_base64.as_deref().ok_or_else(|| {
        AppError::message(
            "changeset.missing_snapshot_data",
            "directory snapshot missing file data",
        )
    })?;
    let bytes = STANDARD.decode(data).map_err(|e| {
        AppError::context(format!("解码文件数据失败 ({})", path.display()), e.into())
    })?;
    publish_bytes(path, &bytes, None, || Ok(false))?;
    Ok(())
}

#[cfg(test)]
type PreparedStep = fn(&Path, &Path);

#[cfg(test)]
type FileStep = Box<dyn FnMut(usize, &FileChangeRecord) -> AppResult<()>>;

#[cfg(test)]
thread_local! {
    static FILE_PREPARED: Cell<Option<PreparedStep>> = const { Cell::new(None) };
    pub(crate) static FILE_STEP: RefCell<Option<FileStep>> = const { RefCell::new(None) };
}

#[cfg(test)]
mod tests {
    use super::directory::{DIRECTORY_STEP, Step};
    use crate::test_support::file_formats;

    use crate::services::file_history::query_file_history;
    use crate::services::project_sync::release_project_session;

    use super::*;
    #[cfg(windows)]
    #[cfg(test)]
    use crate::io::file_changes::resolve_change_paths;
    use crate::io::{read_utf8_no_bom, write_utf8_no_bom};
    #[cfg(test)]
    use crate::models::{EntityKind, SaveAction, SpecSave};
    #[cfg(test)]
    use crate::services;
    #[cfg(test)]
    use crate::services::project::PerformanceTrace;
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::services::{project, project_save};
    #[cfg(windows)]
    #[cfg(test)]
    use crate::test_support;
    use crate::test_support::TestWorkspace;
    #[cfg(test)]
    use base64::engine::general_purpose::STANDARD;
    #[cfg(windows)]
    #[cfg(test)]
    use std::fs::OpenOptions;
    #[cfg(test)]
    use std::io::{Error, ErrorKind, Read};
    #[cfg(test)]
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;
    #[cfg(test)]
    use std::time::Instant;
    use std::{fs, thread};
    #[cfg(windows)]
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
    };

    #[test]
    fn append_staged_checks_roots_directory_boundaries_and_case_before_merging() {
        let root = project_workspace("append_candidates");
        let other = project_workspace("append_other");
        fs::create_dir(root.join("old")).unwrap();
        fs::write(root.join("old/leaf.txt"), "old").unwrap();
        fs::write(root.join("first.txt"), "first").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let mut directory = FileChangeSetBuilder::new(&root).unwrap();
        directory
            .rename_directory("old", "next", directory.directory_files("old").unwrap())
            .unwrap();
        builder.append_staged(directory).unwrap();
        let mut valid = FileChangeSetBuilder::new(&root).unwrap();
        valid
            .rename_text_file("first.txt", "FIRST.txt", "first".into())
            .unwrap();
        valid
            .text_file("next-door.txt", Some("original".into()))
            .unwrap();
        builder.append_staged(valid).unwrap();
        assert_eq!(builder.staged_changes().len(), 3);
        for path in [
            "NEXT/nested.txt",
            "old/leaf.txt",
            "first.txt",
            "Next-Door.txt",
        ] {
            let mut conflicting = FileChangeSetBuilder::new(&root).unwrap();
            conflicting
                .text_file("good.txt", Some("good".into()))
                .unwrap();
            conflicting.text_file(path, Some("invalid".into())).unwrap();
            assert!(builder.append_staged(conflicting).is_err(), "{path}");
            assert_eq!(builder.staged_changes().len(), 3);
        }
        let mut duplicate = FileChangeSetBuilder::new(&root).unwrap();
        duplicate.text_file("same.txt", Some("A".into())).unwrap();
        duplicate.text_file("Same.txt", Some("B".into())).unwrap();
        assert!(builder.append_staged(duplicate).is_err());
        let mut foreign = FileChangeSetBuilder::new(&other).unwrap();
        foreign
            .text_file("unrelated.txt", Some("other".into()))
            .unwrap();
        assert!(builder.append_staged(foreign).is_err());
        assert_eq!(builder.staged_changes().len(), 3);
        drop(builder);
        root.close().unwrap();
        other.close().unwrap();
    }

    #[test]
    fn directory_publication_preserves_complete_trees_at_every_failure() {
        for stage in
            (0..4)
                .map(Step::Member)
                .chain([Step::Prepared, Step::Displaced, Step::Published])
        {
            let root = project_workspace("directory_publication");
            let original = root.join("old");
            fs::create_dir_all(original.join("images/empty")).unwrap();
            fs::write(original.join("images/icon.bin"), [0, 255, 7]).unwrap();
            fs::write(original.join("descriptor.json"), "before").unwrap();
            #[cfg(windows)]
            fs::write(original.join("descriptor.json:fixture"), "metadata").unwrap();
            fs::write(root.join("mission_list.csv"), "old").unwrap();
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            builder
                .text_file("mission_list.csv", Some("new".into()))
                .unwrap();
            let mut members = builder.directory_files("old").unwrap();
            assert_eq!(members.len(), 4);
            members
                .iter_mut()
                .find(|item| item.rel_path == "descriptor.json")
                .unwrap()
                .text = Some("after".into());
            builder.rename_directory("old", "new", members).unwrap();
            let parent = root.to_path_buf();
            DIRECTORY_STEP.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |area, at| {
                    if at != stage {
                        return Ok(());
                    }
                    let source = if matches!(at, Step::Displaced | Step::Published) {
                        area.join("original")
                    } else {
                        parent.join("old")
                    };
                    assert_eq!(fs::read(source.join("descriptor.json"))?, b"before");
                    assert_eq!(fs::read(source.join("images/icon.bin"))?, [0, 255, 7]);
                    assert!(source.join("images/empty").is_dir());
                    if matches!(at, Step::Member(_)) {
                        assert_eq!(fs::read(parent.join("mission_list.csv"))?, b"old");
                        assert!(!parent.join("new").exists());
                    } else {
                        let next = if at == Step::Published {
                            parent.join("new")
                        } else {
                            area.join("next")
                        };
                        assert_eq!(fs::read(next.join("descriptor.json"))?, b"after");
                        assert_eq!(fs::read(next.join("images/icon.bin"))?, [0, 255, 7]);
                        assert!(next.join("images/empty").is_dir());
                    }
                    Err(AppError::message(
                        "fixture.directory_failure",
                        "injected directory failure",
                    ))
                }));
            });
            let result = builder.apply();
            DIRECTORY_STEP.with(|hook| *hook.borrow_mut() = None);
            let error = result.unwrap_err();
            assert_eq!(
                error.code(),
                "fixture.directory_failure",
                "{stage:?}: {error}"
            );
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2, "{stage:?}");
            assert_eq!(fs::read(root.join("mission_list.csv")).unwrap(), b"old");
            assert_eq!(
                fs::read(original.join("descriptor.json")).unwrap(),
                b"before"
            );
            assert_eq!(
                fs::read(original.join("images/icon.bin")).unwrap(),
                [0, 255, 7]
            );
            assert!(original.join("images/empty").is_dir());
            #[cfg(windows)]
            assert_eq!(
                fs::read(original.join("descriptor.json:fixture")).unwrap(),
                b"metadata"
            );
            root.close().unwrap();
        }
    }

    #[test]
    fn directory_handoff_keeps_unowned_files_during_rename_and_recovery() {
        for stage in [Step::Prepared, Step::Displaced, Step::Published] {
            let root = project_workspace("directory_foreign");
            fs::create_dir(root.join("old")).unwrap();
            fs::write(root.join("old/file.txt"), "old").unwrap();
            let external = root.join(if stage == Step::Prepared {
                "old/external.txt"
            } else if stage == Step::Displaced {
                "new"
            } else {
                "new/external.txt"
            });
            let late = external.clone();
            DIRECTORY_STEP.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |_, at| {
                    if at == stage {
                        fs::write(&late, "foreign")?;
                        if stage == Step::Published {
                            return Err(AppError::message(
                                "fixture.directory_failure",
                                "injected directory failure",
                            ));
                        }
                    }
                    Ok(())
                }));
            });
            let paused = Arc::new(AtomicUsize::new(0));
            let blocked = paused.clone();
            let file = external.clone();
            let result = with_write_retry(
                &root,
                move |error| {
                    assert_eq!(stage, Step::Published, "{error}");
                    assert_eq!(blocked.fetch_add(1, Ordering::SeqCst), 0);
                    assert_eq!(fs::read(&file)?, b"foreign");
                    fs::rename(
                        &file,
                        file.parent()
                            .unwrap()
                            .parent()
                            .unwrap()
                            .join("retained.txt"),
                    )?;
                    Ok(())
                },
                || {
                    let mut builder = FileChangeSetBuilder::new(&root)?;
                    let mut files = builder.directory_files("old")?;
                    files[0].text = Some("new".into());
                    builder.rename_directory("old", "new", files)?;
                    builder.apply()
                },
            );
            DIRECTORY_STEP.with(|hook| *hook.borrow_mut() = None);
            let error = result.unwrap_err();
            assert_eq!(
                error.code(),
                match stage {
                    Step::Prepared => "write.version_conflict",
                    Step::Displaced => "spec.target_exists",
                    _ => "fixture.directory_failure",
                },
                "{stage:?}: {error}"
            );
            assert_eq!(fs::read(root.join("old/file.txt")).unwrap(), b"old");
            assert_eq!(
                paused.load(Ordering::SeqCst),
                usize::from(stage == Step::Published)
            );
            let kept = if stage == Step::Published {
                root.join("retained.txt")
            } else {
                external
            };
            assert_eq!(fs::read(kept).unwrap(), b"foreign");
            assert!(fs::read_dir(&root).unwrap().all(|item| {
                !item
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".pyxis-")
            }));
            root.close().unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn busy_second_directory_restores_first_and_keeps_both_originals() {
        let root = project_workspace("two_missions");
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        for name in ["a", "b"] {
            let directory = root.join(name);
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("descriptor.json"), name).unwrap();
            fs::write(directory.join("descriptor.json:fixture"), "original").unwrap();
            let mut files = builder.directory_files(name).unwrap();
            files[0].text = Some("after".into());
            builder
                .rename_directory(name, &format!("{name}2"), files)
                .unwrap();
        }
        let locked = File::options()
            .read(true)
            .share_mode(1)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(root.join("b"))
            .unwrap();
        let published = Arc::new(AtomicUsize::new(0));
        let observed = published.clone();
        DIRECTORY_STEP.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |_, stage| {
                if stage == Step::Published {
                    observed.fetch_add(1, Ordering::SeqCst);
                }
                Ok(())
            }))
        });
        let result = builder.apply();
        DIRECTORY_STEP.with(|hook| *hook.borrow_mut() = None);
        drop(locked);
        assert!(result.is_err());
        assert_eq!(published.load(Ordering::SeqCst), 1);
        for name in ["a", "b"] {
            assert_eq!(
                fs::read(root.join(name).join("descriptor.json")).unwrap(),
                name.as_bytes()
            );
            assert_eq!(
                fs::read(root.join(name).join("descriptor.json:fixture")).unwrap(),
                b"original"
            );
        }
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        root.close().unwrap();
    }

    #[test]
    fn directory_cleanup_waits_for_foreign_entries_without_republishing() {
        for stage in [Step::Prepared, Step::Published] {
            let root = project_workspace("directory_cleanup");
            fs::create_dir(root.join("old")).unwrap();
            fs::write(root.join("old/file.txt"), "old").unwrap();
            let entries = Arc::new(Mutex::new(None));
            let retained = entries.clone();
            DIRECTORY_STEP.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |area, at| {
                    if at == stage {
                        let foreign = area
                            .join(if at == Step::Prepared {
                                "next"
                            } else {
                                "original"
                            })
                            .join("external.txt");
                        assert!(retained.lock().unwrap().is_none());
                        fs::write(&foreign, "external")?;
                        *retained.lock().unwrap() = Some(foreign);
                    }
                    Ok(())
                }))
            });
            let parent = root.to_path_buf();
            let paused = Arc::new(AtomicUsize::new(0));
            let blocked = paused.clone();
            let result = with_write_retry(
                &root,
                move |error| {
                    assert_eq!(error.code(), "write.version_conflict");
                    assert_eq!(
                        error.committed_stage(),
                        (stage == Step::Published).then_some(CommittedStage::Cleanup)
                    );
                    assert_eq!(blocked.fetch_add(1, Ordering::SeqCst), 0);
                    let foreign = entries.lock().unwrap().take().unwrap();
                    assert_eq!(fs::read(&foreign)?, b"external");
                    let active = if stage == Step::Prepared {
                        "old"
                    } else {
                        "new"
                    };
                    assert_eq!(
                        fs::read(parent.join(active).join("file.txt"))?,
                        active.as_bytes()
                    );
                    fs::rename(foreign, parent.join("retained.txt"))?;
                    Ok(())
                },
                || {
                    let mut builder = FileChangeSetBuilder::new(&root)?;
                    let mut files = builder.directory_files("old")?;
                    files[0].text = Some("new".into());
                    builder.rename_directory("old", "new", files)?;
                    builder.apply()
                },
            );
            DIRECTORY_STEP.with(|hook| *hook.borrow_mut() = None);
            if stage == Step::Prepared {
                assert_eq!(result.unwrap_err().code(), "write.version_conflict");
                assert_eq!(fs::read(root.join("old/file.txt")).unwrap(), b"old");
            } else {
                result.unwrap();
                assert_eq!(fs::read(root.join("new/file.txt")).unwrap(), b"new");
            }
            assert_eq!(paused.load(Ordering::SeqCst), 1);
            assert_eq!(fs::read(root.join("retained.txt")).unwrap(), b"external");
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
            root.close().unwrap();
        }
    }

    #[test]
    fn renamed_directory_is_removed_and_original_tree_restored_after_later_failure() {
        let root = project_workspace("restore_directory_rename");
        let before = root.join("old");
        fs::create_dir_all(before.join("nested/empty")).unwrap();
        fs::write(before.join("nested/a.bin"), [0, 255, 7]).unwrap();
        fs::write(before.join("data.txt"), "original\r\n").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let mut files = builder.directory_files("old").unwrap();
        files
            .iter_mut()
            .find(|entry| entry.rel_path == "data.txt")
            .unwrap()
            .text = Some("submitted".into());
        builder.rename_directory("old", "new", files).unwrap();
        builder
            .text_file("other.txt", Some("submitted".into()))
            .unwrap();
        fs::write(root.join("other.txt"), "external").unwrap();
        let error = builder.apply().unwrap_err();
        assert_eq!(error.code(), "write.version_conflict");
        assert!(!root.join("new").exists());
        assert_eq!(fs::read(root.join("other.txt")).unwrap(), b"external");
        assert_eq!(fs::read(before.join("data.txt")).unwrap(), b"original\r\n");
        assert_eq!(fs::read(before.join("nested/a.bin")).unwrap(), [0, 255, 7]);
        assert!(before.join("nested/empty").is_dir());
        root.close().unwrap();
    }

    #[test]
    fn rename_collision_after_verification_does_not_start_a_restore() {
        for directory in [false, true] {
            let root = project_workspace("rename_claimed");
            let before = root.join("old");
            let after = root.join("new");
            let mut change = if directory {
                fs::create_dir(&before).unwrap();
                build_directory_replace_change(&before, Vec::new()).unwrap()
            } else {
                fs::write(&before, "original").unwrap();
                build_text_change(&before, Some("submitted".into())).unwrap()
            };
            change.after_path = after.to_string_lossy().into_owned();
            let mut started = false;
            let mut prepared = directory.then(|| {
                let mut staged = DirectoryPublication::reserve(&change, None).unwrap();
                staged.prepare(&change).unwrap();
                staged
            });
            let error = apply_one(&change, prepared.as_mut(), None, &mut started, || {
                require_change_source(&change)?;
                fs::write(&after, "external")?;
                Ok(true)
            })
            .unwrap_err();
            assert_eq!(error.code(), "spec.target_exists");
            assert!(!started);
            if let Some(mut staged) = prepared {
                let boundary = FsRootBoundary::new(&root, "renamed directory").unwrap();
                staged.release(&boundary, &change, false).unwrap();
            }
            assert_eq!(fs::read(&after).unwrap(), b"external");
            if directory {
                assert!(before.is_dir())
            } else {
                assert_eq!(fs::read(&before).unwrap(), b"original")
            }
            root.close().unwrap();
        }
    }

    #[test]
    fn creation_does_not_replace_an_externally_claimed_name() {
        let root = project_workspace("publish_create_conflict");
        let target = root.join("created.txt");
        let result = publish_bytes(&target, b"submitted", None, || {
            fs::write(&target, "external")?;
            Ok(false)
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"external");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[test]
    fn file_replacement_keeps_open_readers_on_their_original_bytes() {
        let root = project_workspace("publish_on_close");
        let path = root.join("settings.json");
        fs::write(&path, b"original").unwrap();
        let mut reader = File::open(&path).unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .text_file("settings.json", Some("new".into()))
            .unwrap();
        let changes = builder.apply().unwrap();
        let mut previous = Vec::new();
        reader.read_to_end(&mut previous).unwrap();
        drop(reader);
        assert_eq!(previous, b"original");
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            changes,
        )
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"original");
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn repeated_replacement_preserves_streams_and_releases_displaced_names() {
        let root = project_workspace("preserve_metadata");
        let target = root.join("sample.variant");
        let stream = root.join("sample.variant:fixture");
        fs::write(&target, "initial").unwrap();
        fs::write(&stream, [0, 1, 7, 8]).unwrap();
        let created = fs::metadata(&target).unwrap().created().unwrap();
        let mut last = "initial".to_owned();
        for index in 0..64 {
            let mut reader = File::open(&target).unwrap();
            let value = format!("revision-{index}");
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            builder
                .text_file("sample.variant", Some(value.clone()))
                .unwrap();
            let result = builder.apply().unwrap();
            assert_eq!(result.len(), 1);
            let mut held = String::new();
            reader.read_to_string(&mut held).unwrap();
            drop(reader);
            assert_eq!(held, last);
            assert_eq!(fs::read_to_string(&target).unwrap(), value);
            assert_eq!(fs::read(&stream).unwrap(), [0, 1, 7, 8]);
            assert_eq!(fs::metadata(&target).unwrap().created().unwrap(), created);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
            last = value;
        }
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn replacement_reserves_a_vacant_path_while_the_parent_is_observed() {
        let root = project_workspace("observed_replacement");
        let target = root.join("data.txt");
        fs::write(&target, "before").unwrap();
        let mut observer = None;
        with_replacement_path(&target, None, |previous| {
            let parent = previous.parent().unwrap();
            assert_eq!(parent.parent(), Some(root.as_ref()));
            assert!(parent.is_dir());
            observer = Some(
                File::options()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                    .open(parent)?,
            );
            assert!(!previous.try_exists()?);
            fs::rename(&target, previous)?;
            fs::write(&target, "after")
        })
        .unwrap();
        drop(observer);
        assert_eq!(fs::read(&target).unwrap(), b"after");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn replacement_cleanup_preserves_foreign_files_and_the_original_failure() {
        for failed in [false, true] {
            let root = project_workspace("replacement_cleanup");
            let target = root.join("data.txt");
            fs::write(&target, "before").unwrap();
            let mut external = PathBuf::new();
            let error = with_replacement_path(&target, None, |previous| {
                external = previous.with_file_name("other.txt");
                fs::write(&external, "external")?;
                if failed {
                    return Err(Error::other("replacement blocked"));
                }
                fs::rename(&target, previous)?;
                fs::write(&target, "after")
            })
            .unwrap_err()
            .to_string();
            let parent = external.parent().unwrap();
            assert!(error.contains(parent.to_string_lossy().as_ref()));
            assert_eq!(error.contains("replacement blocked"), failed);
            assert_eq!(fs::read(&external).unwrap(), b"external");
            assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                if failed { "before" } else { "after" }
            );
            root.close().unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn replacement_failure_releases_both_reserved_names() {
        let root = project_workspace("publish_readonly");
        let target = root.join("original.txt");
        fs::write(&target, "before").unwrap();
        let original = fs::metadata(&target).unwrap().permissions();
        let mut locked = original.clone();
        locked.set_readonly(true);
        fs::set_permissions(&target, locked).unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .text_file("made/inside/a.txt", Some("created".into()))
            .unwrap();
        builder
            .text_file("original.txt", Some("after".into()))
            .unwrap();
        let result = builder.apply();
        fs::set_permissions(&target, original).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"before");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn failed_publish_preserves_open_file_and_removes_own_temporary() {
        let root = project_workspace("publish_locked");
        let path = root.join("data.txt");
        fs::write(&path, "old").unwrap();
        let reader = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder.text_file("data.txt", Some("new".into())).unwrap();
        let result = builder.apply();
        drop(reader);
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn case_only_rename_rolls_back_the_spelling_even_with_equal_content() {
        let root = project_workspace("rollback_case");
        let path = root.join("Sample.txt");
        fs::write(&path, "same").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .rename_text_file("Sample.txt", "sample.txt", "same".into())
            .unwrap();
        builder
            .text_file("later.txt", Some("later".into()))
            .unwrap();
        fs::write(root.join("later.txt"), "external").unwrap();
        let error = builder.apply().unwrap_err();
        assert_eq!(error.code(), "write.version_conflict");
        assert!(
            fs::read_dir(&root)
                .unwrap()
                .any(|entry| entry.unwrap().file_name() == "Sample.txt")
        );
        assert_eq!(fs::read(&path).unwrap(), b"same");
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn junction_substitution_before_publish_preserves_the_external_file() {
        let (root, outside, linked) = TestWorkspace::junction("step_changed_junction", "linked");
        let actual = root.join("data");
        fs::create_dir(&actual).unwrap();
        fs::write(actual.join("file.txt"), "original").unwrap();
        fs::write(outside.join("file.txt"), "external").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .text_file("data/file.txt", Some("updated".into()))
            .unwrap();
        fs::rename(&actual, root.join("held")).unwrap();
        fs::rename(&linked, &actual).unwrap();
        let result = builder.apply();
        fs::rename(&actual, &linked).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"external");
        assert_eq!(fs::read(root.join("held/file.txt")).unwrap(), b"original");
        root.close().unwrap();
    }

    #[test]
    fn creating_a_file_rechecks_the_root_after_preparation() {
        let root = project_workspace("create_vanished_root");
        let held = root.with_extension("held");
        let removed = root.clone();
        let moved = held.clone();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |_, _| {
                fs::rename(&removed, &moved)?;
                Ok(())
            }))
        });
        let result = (|| {
            let mut builder = FileChangeSetBuilder::new(&root)?;
            builder.text_file("created.txt", Some("Written".into()))?;
            builder.apply()
        })();
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(result.is_err());
        assert!(!root.exists());
        assert!(held.is_dir());
        fs::rename(&held, &root).unwrap();
        assert!(!root.join("created.txt").exists());
        root.close().unwrap();
    }

    #[test]
    fn failed_publication_removes_new_parents_but_keeps_existing_and_populated_directories() {
        let root = project_workspace("rollback_created_parents");
        fs::create_dir(root.join("existing")).unwrap();
        fs::write(root.join("original.txt"), "before").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        for name in [
            "existing/made/inside/a.txt",
            "existing/made/inside/b.txt",
            "shared/inside/own.txt",
        ] {
            builder.text_file(name, Some("created".into())).unwrap();
        }
        builder
            .rename_text_file("original.txt", "moved/nested/next.txt", "after".into())
            .unwrap();
        builder.text_file("last.txt", Some("last".into())).unwrap();
        let shared = root.join("shared/inside/external.txt");
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |index, change| {
                if index == 4 {
                    fs::write(&shared, "external")?;
                    fs::write(&change.after_path, "conflict")?;
                }
                Ok(())
            }))
        });
        let error = builder.apply().unwrap_err();
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert_eq!(error.code(), "write.version_conflict");
        assert_eq!(fs::read(root.join("original.txt")).unwrap(), b"before");
        assert_eq!(fs::read(root.join("last.txt")).unwrap(), b"conflict");
        assert_eq!(
            fs::read(root.join("shared/inside/external.txt")).unwrap(),
            b"external"
        );
        assert!(!root.join("shared/inside/own.txt").exists());
        assert!(root.join("existing").is_dir());
        assert!(!root.join("existing/made").exists());
        assert!(!root.join("moved").exists());
        root.close().unwrap();
    }

    #[test]
    fn failed_publication_reclaims_parents_before_the_first_handoff() {
        let root = project_workspace("rollback_before_handoff");
        fs::write(root.join("original.txt"), "before").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .rename_text_file("original.txt", "made/nested/next.txt", "after".into())
            .unwrap();
        fs::remove_file(root.join("original.txt")).unwrap();
        assert_eq!(
            builder.apply().unwrap_err().code(),
            "write.version_conflict"
        );
        assert!(!root.join("made").exists());
        root.close().unwrap();
    }

    #[test]
    fn failed_publication_leaves_replacement_directories_and_their_new_identical_files_intact() {
        for replacement in [false, true] {
            let root = project_workspace("rollback_replaced_parent");
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            builder
                .text_file("made/nested/file.txt", Some("same".into()))
                .unwrap();
            builder.text_file("last.txt", Some("last".into())).unwrap();
            let nested = root.join("made/nested");
            let original = root.join("held");
            FILE_STEP.with(|step| {
                *step.borrow_mut() = Some(Box::new(move |index, change| {
                    if index == 1 {
                        fs::rename(&nested, &original)?;
                        fs::create_dir(&nested)?;
                        if replacement {
                            fs::write(nested.join("file.txt"), "same")?;
                        }
                        fs::write(&change.after_path, "conflict")?;
                    }
                    Ok(())
                }))
            });
            let error = builder.apply().unwrap_err();
            FILE_STEP.with(|step| *step.borrow_mut() = None);
            assert_eq!(error.code(), "write.version_conflict");
            assert_eq!(fs::read(root.join("held/file.txt")).unwrap(), b"same");
            assert!(root.join("made/nested").is_dir());
            assert_eq!(root.join("made/nested/file.txt").exists(), replacement);
            root.close().unwrap();
        }
    }

    #[test]
    fn failed_publication_reclaims_parents_of_staged_and_published_trees() {
        for stage in [Step::Member(0), Step::Prepared, Step::Published] {
            let root = project_workspace("rollback_staged_parents");
            fs::create_dir(root.join("old")).unwrap();
            fs::write(root.join("old/member"), "original").unwrap();
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            let files = builder.directory_files("old").unwrap();
            builder
                .rename_directory("old", "made/inside/new", files)
                .unwrap();
            DIRECTORY_STEP.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |_, at| {
                    if at == stage {
                        return Err(AppError::message(
                            "fixture.directory_failure",
                            "staged failure",
                        ));
                    }
                    Ok(())
                }));
            });
            let error = builder.apply().unwrap_err();
            DIRECTORY_STEP.with(|hook| *hook.borrow_mut() = None);
            assert_eq!(error.code(), "fixture.directory_failure");
            assert_eq!(fs::read(root.join("old/member")).unwrap(), b"original");
            assert!(!root.join("made").exists(), "{stage:?}");
            root.close().unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn failed_publication_retries_parent_cleanup_after_the_file_was_restored() {
        let root = project_workspace("rollback_locked_parent");
        let parent = root.join("made/inside");
        let locked = Arc::new(Mutex::new(None));
        let lock = locked.clone();
        let path = parent.clone();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |index, change| {
                if index == 1 {
                    let file = File::options()
                        .read(true)
                        .share_mode(1)
                        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                        .open(&path)?;
                    *lock.lock().unwrap() = Some(file);
                    fs::write(&change.after_path, "external")?;
                }
                Ok(())
            }))
        });
        let retries = Arc::new(AtomicUsize::new(0));
        let count = retries.clone();
        let result = with_write_retry(
            &root,
            move |error| {
                assert_eq!(count.fetch_add(1, Ordering::SeqCst), 0, "{error}");
                assert!(error.committed_stage().is_none());
                assert_eq!(fs::read_dir(&parent)?.count(), 0);
                drop(locked.lock().unwrap().take().unwrap());
                Ok(())
            },
            || {
                let mut builder = FileChangeSetBuilder::new(&root)?;
                builder.text_file("made/inside/first.txt", Some("created".into()))?;
                builder.text_file("last.txt", Some("last".into()))?;
                builder.apply()
            },
        );
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert_eq!(result.unwrap_err().code(), "write.version_conflict");
        assert_eq!(retries.load(Ordering::SeqCst), 1);
        assert!(!root.join("made").exists());
        assert_eq!(fs::read(root.join("last.txt")).unwrap(), b"external");
        root.close().unwrap();
    }

    #[test]
    fn external_changes_between_steps_preserve_foreign_bytes_and_restore_prior_writes() {
        for initial in [None, Some("captured")] {
            let root = project_workspace("source_step_conflict");
            let first = root.join("first.txt");
            let second = root.join("second.txt");
            fs::write(&first, "before").unwrap();
            if let Some(text) = initial {
                fs::write(&second, text).unwrap();
            }
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            builder
                .text_file("first.txt", Some("first".into()))
                .unwrap();
            builder
                .text_file("second.txt", Some("second".into()))
                .unwrap();
            FILE_STEP.with(|step| {
                *step.borrow_mut() = Some(Box::new(|index, change| {
                    if index == 1 {
                        fs::write(&change.before_path, "external")?;
                    }
                    Ok(())
                }))
            });
            let error = builder.apply().unwrap_err();
            FILE_STEP.with(|step| *step.borrow_mut() = None);
            assert_eq!(error.code(), "write.version_conflict");
            assert_eq!(fs::read(&first).unwrap(), b"before");
            assert_eq!(fs::read(&second).unwrap(), b"external");
            root.close().unwrap();
        }
    }

    #[test]
    fn concurrent_changes_to_completed_steps_are_preserved_during_rollback() {
        let root = project_workspace("restore_step_conflict");
        let first = root.join("first.txt");
        fs::write(&first, "before").unwrap();
        let moved = first.clone();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .text_file("first.txt", Some("updated".into()))
            .unwrap();
        builder.text_file("next.txt", Some("next".into())).unwrap();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |index, _| {
                if index == 1 {
                    fs::write(&moved, "external")?;
                    return Err(Error::from(ErrorKind::WriteZero).into());
                }
                Ok(())
            }))
        });
        let error = builder.apply().unwrap_err();
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(error.to_string().contains("first.txt"));
        assert_eq!(fs::read(&first).unwrap(), b"external");
        assert!(!root.join("next.txt").exists());
        root.close().unwrap();
    }

    #[test]
    fn failed_file_step_restores_all_previous_bytes_and_partial_output() {
        for failed in 0..3 {
            let root = project_workspace("restore_file_positions");
            let originals = [
                vec![0x81, 0x93, 0x0d, 0x0a],
                b"second\r\n".to_vec(),
                vec![0xef, 0xbb, 0xbf, b'x'],
            ];
            for (index, bytes) in originals.iter().enumerate() {
                fs::write(root.join(format!("{index}.txt")), bytes).unwrap();
            }
            FILE_STEP.with(|step| {
                *step.borrow_mut() = Some(Box::new(move |index, change| {
                    if index == failed {
                        fs::write(&change.after_path, "partial")?;
                        return Err(AppError::from(Error::from(ErrorKind::WriteZero)));
                    }
                    Ok(())
                }))
            });
            let retries = Arc::new(AtomicUsize::new(0));
            let count = retries.clone();
            let result = with_write_retry(
                &root,
                move |_| {
                    count.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                || {
                    let mut builder = FileChangeSetBuilder::new(&root)?;
                    for index in 0..3 {
                        builder.text_file(format!("{index}.txt"), Some("saved".into()))?;
                    }
                    builder.apply()
                },
            );
            FILE_STEP.with(|step| *step.borrow_mut() = None);
            assert!(result.is_err());
            assert_eq!(retries.load(Ordering::SeqCst), 0);
            for (index, bytes) in originals.iter().enumerate() {
                assert_eq!(fs::read(root.join(format!("{index}.txt"))).unwrap(), *bytes);
            }
            root.close().unwrap();
        }
    }

    #[test]
    fn replacing_the_root_mid_save_neither_publishes_nor_rolls_back_into_the_new_project() {
        let mut outcomes = Vec::new();
        for second in ["second", "changed"] {
            let work = project_workspace("restore_replaced_root");
            let original = work.join("original");
            let other = work.join("other");
            let held = work.join("held");
            for (folder, first, second) in
                [(&original, "first", "second"), (&other, "saved", second)]
            {
                fs::create_dir(folder).unwrap();
                fs::write(folder.join("first.txt"), first).unwrap();
                fs::write(folder.join("second.txt"), second).unwrap();
            }
            let (root, replacement, displaced) = (original.clone(), other.clone(), held.clone());
            FILE_STEP.with(|step| {
                *step.borrow_mut() = Some(Box::new(move |index, _| {
                    if index == 1 {
                        fs::rename(&root, &displaced)?;
                        fs::rename(&replacement, &root)?;
                    }
                    Ok(())
                }))
            });
            let (root, replacement, displaced) = (original.clone(), other.clone(), held.clone());
            let count = Arc::new(AtomicUsize::new(0));
            let calls = Arc::clone(&count);
            let result = with_write_retry(
                &original,
                move |_error| {
                    assert_eq!(calls.fetch_add(1, Ordering::SeqCst), 0);
                    fs::rename(&root, &replacement)?;
                    fs::rename(&displaced, &root)?;
                    Ok(())
                },
                || {
                    let mut builder = FileChangeSetBuilder::new(&original)?;
                    builder.text_file("first.txt", Some("saved".into()))?;
                    builder.text_file("second.txt", Some("updated".into()))?;
                    builder.apply()
                },
            );
            FILE_STEP.with(|step| *step.borrow_mut() = None);
            let (first_root, second_root) = if held.exists() {
                (&held, &original)
            } else {
                (&original, &other)
            };
            let read = |path: &Path, name: &str| fs::read_to_string(path.join(name)).unwrap();
            outcomes.push((
                result.is_err(),
                count.load(Ordering::SeqCst),
                read(first_root, "first.txt"),
                read(first_root, "second.txt"),
                read(second_root, "first.txt"),
                read(second_root, "second.txt"),
            ));
            work.close().unwrap();
        }
        assert_eq!(
            outcomes,
            ["second", "changed"].map(|second| (
                true,
                1,
                "first".to_owned(),
                "second".to_owned(),
                "saved".to_owned(),
                second.to_owned()
            ))
        );
    }

    #[test]
    fn vanished_root_waits_for_restoration_without_recreating_it() {
        let root = project_workspace("restore_vanished_root");
        let held = root.with_extension("held");
        fs::write(root.join("first.txt"), "first").unwrap();
        fs::write(root.join("second.txt"), "second").unwrap();
        let removed = root.clone();
        let stored = held.clone();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |index, _| {
                if index == 1 {
                    fs::rename(&removed, &stored)?;
                }
                Ok(())
            }))
        });
        let restore_root = root.clone();
        let restore_held = held.clone();
        let recovered = Arc::new(AtomicUsize::new(0));
        let calls = recovered.clone();
        let result = with_write_retry(
            &root,
            move |error| {
                assert!(
                    error
                        .location()
                        .and_then(|location| location.path.as_ref())
                        .is_some()
                );
                assert!(!restore_root.exists());
                fs::rename(&restore_held, &restore_root)?;
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            || {
                let mut builder = FileChangeSetBuilder::new(&root)?;
                builder.text_file("first.txt", Some("saved".into()))?;
                builder.text_file("second.txt", Some("saved".into()))?;
                builder.apply()
            },
        );
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(result.is_err());
        assert_eq!(recovered.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_to_string(root.join("first.txt")).unwrap(), "first");
        assert_eq!(
            fs::read_to_string(root.join("second.txt")).unwrap(),
            "second"
        );
        assert!(!held.exists());
        root.close().unwrap();
    }

    #[test]
    fn failed_business_save_restores_files_without_advancing_history_or_session() {
        let root = project_workspace("restore_business_save");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let spec = root.join("data/hulls/original.ship");
        let csv = root.join("data/hulls/ship_data.csv");
        let original_spec = r#"{"hullId":"original","hullName":"Original"}"#;
        let original_csv = "id,name,custom\r\noriginal,Original,001\r\nother,Other,002\r\n";
        fs::write(&spec, original_spec).unwrap();
        fs::write(&csv, original_csv).unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("restore.business"),
        )
        .unwrap();
        let info =
            services::query_entity_edit_target(&manifest.session_id, EntityKind::Ship, "original")
                .unwrap();
        let intent =
            services::query_entity_identity_intent(&manifest.session_id, &info.target, "saved")
                .unwrap();
        let mut versions = info.base_versions;
        versions.push(intent.destination_version);
        let action = SaveAction::SaveEditorSpec(SpecSave {
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
            target: info.target,
            document: file_formats::json_write(
                &(serde_json::json!({"hullId":"saved","hullName":"Captured"})),
            ),
            base_versions: versions,
            json_write: Default::default(),
        });
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(|index, change| {
                if index == 1 {
                    fs::write(&change.after_path, "partial")?;
                    return Err(AppError::message("io.unexpected", "injected write failure"));
                }
                Ok(())
            }))
        });
        let failed = with_write_retry(
            &root,
            |_| panic!("original files are available"),
            || project_save::execute_save_action(action.clone()),
        );
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(failed.is_err());
        assert_eq!(fs::read(&spec).unwrap(), original_spec.as_bytes());
        assert_eq!(fs::read(&csv).unwrap(), original_csv.as_bytes());
        assert!(!root.join("data/hulls/saved.ship").exists());
        assert!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .undo_stack
                .is_empty()
        );
        assert!(
            services::query_entity(&manifest.session_id, EntityKind::Ship, "original")
                .unwrap()
                .is_some()
        );
        let saved = project_save::execute_save_action(action).unwrap();
        assert_eq!(saved.history.undo_stack.len(), 1);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn recovery_reverses_create_delete_rename_and_directory_steps() {
        let root = project_workspace("restore_mixed_file_steps");
        fs::write(root.join("deleted.bin"), [0, 255, 1]).unwrap();
        fs::write(root.join("renamed.txt"), "old-name").unwrap();
        fs::create_dir(root.join("directory")).unwrap();
        fs::write(root.join("directory/nested.bin"), [0, 128]).unwrap();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(|index, _| {
                if index == 4 {
                    return Err(AppError::message("io.unexpected", "injected file failure"));
                }
                Ok(())
            }))
        });
        let result = with_write_retry(
            &root,
            |_| panic!("all original files remain accessible"),
            || {
                let mut builder = FileChangeSetBuilder::new(&root)?;
                builder.text_file("created.txt", Some("new".into()))?;
                builder.text_file("deleted.bin", None)?;
                builder.rename_text_file("renamed.txt", "next.txt", "new-name".into())?;
                builder.delete_directory("directory")?;
                builder.text_file("last.txt", Some("last".into()))?;
                builder.apply()
            },
        );
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(result.is_err());
        assert!(!root.join("created.txt").exists());
        assert!(!root.join("last.txt").exists());
        assert!(!root.join("next.txt").exists());
        assert_eq!(fs::read(root.join("deleted.bin")).unwrap(), [0, 255, 1]);
        assert_eq!(
            fs::read_to_string(root.join("renamed.txt")).unwrap(),
            "old-name"
        );
        assert_eq!(
            fs::read(root.join("directory/nested.bin")).unwrap(),
            [0, 128]
        );
        root.close().unwrap();
    }

    #[test]
    fn rename_roundtrips_paths_and_content() {
        let root = project_workspace("rename_roundtrip");
        let old = root.join("nested/old.spec");
        let next = root.join("nested/new.spec");
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::write(&old, "before").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .rename_text_file("nested/old.spec", "nested/new.spec", "after".into())
            .unwrap();
        let changes = builder.apply().unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(
            Path::new(&changes[0].before_path),
            root.canonicalize().unwrap().join("nested").join("old.spec")
        );
        assert_eq!(
            Path::new(&changes[0].after_path).canonicalize().unwrap(),
            next.canonicalize().unwrap()
        );
        assert!(!old.exists());
        assert_eq!(fs::read_to_string(&next).unwrap(), "after");
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            changes.clone(),
        )
        .unwrap();
        assert!(!next.exists());
        assert_eq!(fs::read_to_string(&old).unwrap(), "before");
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            changes,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&next).unwrap(), "after");
        root.close().unwrap();
    }

    #[test]
    fn rename_failure_restores_source_and_releases_target() {
        let root = project_workspace("rename_rollback");
        fs::write(root.join("old.spec"), "before").unwrap();
        fs::create_dir(root.join("blocked")).unwrap();
        let mut renamed = build_text_change(&root.join("old.spec"), Some("after".into())).unwrap();
        renamed.after_path = root.join("new.spec").to_string_lossy().into();
        let blocked = build_text_change(&root.join("blocked"), Some("bad".into())).unwrap_err();
        assert!(!blocked.code().is_empty());
        let mut failed = renamed.clone();
        failed.before_path = root.join("blocked").to_string_lossy().into();
        failed.after_path = failed.before_path.clone();
        assert!(
            apply_file_change_set(
                &root.to_string_lossy(),
                FileChangeReplayDirection::Redo,
                vec![renamed, failed]
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(root.join("old.spec")).unwrap(), "before");
        assert!(!root.join("new.spec").exists());
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn case_only_rename_preserves_actual_filename_through_replay() {
        let root = project_workspace("case_only_rename");
        fs::write(root.join("Demo.spec"), "before").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .rename_text_file("Demo.spec", "demo.spec", "after".into())
            .unwrap();
        let changes = builder.apply().unwrap();
        let filename = || {
            fs::read_dir(&root)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name()
        };
        assert_eq!(filename(), "demo.spec");
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            changes.clone(),
        )
        .unwrap();
        assert_eq!(filename(), "Demo.spec");
        assert_eq!(
            fs::read_to_string(root.join("Demo.spec")).unwrap(),
            "before"
        );
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            changes,
        )
        .unwrap();
        assert_eq!(filename(), "demo.spec");
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn accepted_change_paths_expand_aliases_and_preserve_rename_case() {
        let root = project_workspace("changeset_alias_case");
        fs::write(root.join("Original.spec"), "before").unwrap();
        let mut change =
            build_text_change(&root.join("Original.spec"), Some("after".into())).unwrap();
        let short_root = test_support::short_path(&root);
        change.before_path = short_root.join("Original.spec").to_string_lossy().into();
        change.after_path = short_root.join("original.spec").to_string_lossy().into();
        let changes = resolve_change_paths(
            &root.to_string_lossy(),
            vec![change],
            FileChangeReplayDirection::Redo,
        )
        .unwrap();
        assert_eq!(
            changes[0].before_path,
            root.join("Original.spec")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
        );
        assert_eq!(
            changes[0].after_path,
            root.canonicalize()
                .unwrap()
                .join("original.spec")
                .to_string_lossy()
        );
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            changes.clone(),
        )
        .unwrap();
        assert_eq!(
            fs::read_dir(&root)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name(),
            "original.spec"
        );
        let undo = resolve_change_paths(
            &short_root.to_string_lossy(),
            changes,
            FileChangeReplayDirection::Undo,
        )
        .unwrap();
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            undo,
        )
        .unwrap();
        assert_eq!(
            fs::read_dir(&root)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name(),
            "Original.spec"
        );
        assert_eq!(
            fs::read_to_string(root.join("Original.spec")).unwrap(),
            "before"
        );
        root.close().unwrap();
    }

    #[test]
    fn root_queue_is_fifo_and_reentrant() {
        let root = project_workspace("fifo_root_queue");
        let held = acquire_root_write_lock(&root).unwrap();
        let nested = acquire_root_write_lock(&root).unwrap();
        let (sent, received) = mpsc::channel();
        let mut workers = Vec::new();
        for index in 1..=2 {
            let worker_root = root.clone();
            let sent = sent.clone();
            workers.push(thread::spawn(move || {
                let _lease = acquire_root_write_lock(&worker_root).unwrap();
                sent.send(index).unwrap();
            }));
            let start = Instant::now();
            while held._lease.coordinator.turns.lock().unwrap().next < index + 1 {
                assert!(start.elapsed() < Duration::from_secs(3));
                thread::yield_now();
            }
        }
        drop(nested);
        assert!(received.recv_timeout(Duration::from_millis(30)).is_err());
        drop(held);
        assert_eq!(received.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
        assert_eq!(received.recv_timeout(Duration::from_secs(3)).unwrap(), 2);
        for worker in workers {
            worker.join().unwrap();
        }
        root.close().unwrap();
    }

    #[test]
    fn root_write_lock_serializes_same_canonical_root() {
        let root = project_workspace("root_write_lock_serializes");
        let held = acquire_root_write_lock(&root).unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (released_tx, released_rx) = mpsc::channel();
        let thread_root = root.clone();
        let worker = thread::spawn(move || {
            started_tx.send(()).unwrap();
            let _lock = acquire_root_write_lock(&thread_root).unwrap();
            released_tx.send(()).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(released_rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(held);
        released_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn later_snapshot_failure_keeps_all_earlier_targets_unchanged() {
        let root = project_workspace("snapshot_preflight");
        let first = root.join("first.txt");
        let second = root.join("second.txt");
        fs::write(&first, "first before").unwrap();
        fs::write(&second, "second before").unwrap();
        let changes = [
            build_text_change(&first, Some("first after".to_string())).unwrap(),
            build_text_change(&second, Some("second after".to_string())).unwrap(),
        ];
        let locked = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&second)
            .unwrap();
        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            changes.to_vec(),
        );
        let first_after = fs::read_to_string(&first).unwrap();
        drop(locked);
        assert!(result.is_err());
        assert_eq!(first_after, "first before");
        root.close().unwrap();
    }

    #[test]
    fn root_write_reports_apply_and_restore_errors() {
        let root = project_workspace("rollback_reports_restore_errors");
        let file = root.join("blocked.txt");
        fs::write(&file, "before").unwrap();
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        builder
            .text_file("blocked.txt", Some("after".into()))
            .unwrap();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(|_, change| {
                fs::remove_file(&change.after_path)?;
                fs::create_dir(&change.after_path)?;
                Err(Error::from(ErrorKind::WriteZero).into())
            }));
        });
        let error = builder.apply().unwrap_err().to_string();
        FILE_STEP.with(|step| *step.borrow_mut() = None);
        assert!(error.contains("changeset apply failed and rollback failed"));
        assert!(error.contains("rollback_reports_restore_errors"));
        root.close().unwrap();
    }

    #[test]
    fn changeset_apply_error_includes_apply_and_rollback_errors() {
        let error = changeset_apply_error(
            AppError::message("changeset.apply_failed", "apply failed"),
            &[
                "first rollback failed".to_string(),
                "second rollback failed".to_string(),
            ],
        )
        .to_string();

        assert!(error.contains("changeset apply failed and rollback failed"));
        assert!(error.contains("apply failed"));
        assert!(error.contains("first rollback failed"));
        assert!(error.contains("second rollback failed"));
    }

    #[test]
    fn directory_delete_change_roundtrips_text_snapshot() {
        let root = project_workspace("directory_delete_roundtrip");
        let dir = root.join("data/missions/demo");
        fs::create_dir_all(dir.join("nested")).unwrap();
        fs::create_dir_all(dir.join("empty/nested")).unwrap();
        write_utf8_no_bom(&dir.join("descriptor.json"), "{\"title\":\"Demo\"}").unwrap();
        write_utf8_no_bom(&dir.join("nested/readme.txt"), "details").unwrap();
        fs::write(dir.join("icon.bin"), [0, 159, 146, 150]).unwrap();

        let change = build_directory_delete_change(&dir).unwrap();
        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change.clone()],
        )
        .unwrap();
        assert!(!dir.exists());

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            vec![change],
        )
        .unwrap();

        let descriptor = read_utf8_no_bom(&dir.join("descriptor.json")).unwrap();
        let nested = read_utf8_no_bom(&dir.join("nested/readme.txt")).unwrap();
        let icon = fs::read(dir.join("icon.bin")).unwrap();
        assert_eq!(descriptor, "{\"title\":\"Demo\"}");
        assert_eq!(nested, "details");
        assert_eq!(icon, vec![0, 159, 146, 150]);
        assert!(dir.join("empty/nested").is_dir());
        root.close().unwrap();
    }

    #[test]
    fn binary_file_change_can_create_undo_and_redo() {
        let root = project_workspace("binary_file_create_history");
        let path = root.join("graphics/ships/demo.png");
        let change = build_file_change(&path, None, Some(STANDARD.encode([1, 2, 3]))).unwrap();

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change.clone()],
        )
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), vec![1, 2, 3]);

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            vec![change.clone()],
        )
        .unwrap();
        assert!(!path.exists());

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        )
        .unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(bytes, vec![1, 2, 3]);
        root.close().unwrap();
    }

    #[test]
    fn binary_file_change_can_overwrite_and_restore() {
        let root = project_workspace("binary_file_overwrite_history");
        let path = root.join("graphics/ships/demo.png");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, [9, 8, 7]).unwrap();
        let change = build_file_change(&path, None, Some(STANDARD.encode([1, 2, 3]))).unwrap();

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change.clone()],
        )
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), vec![1, 2, 3]);

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            vec![change.clone()],
        )
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), vec![9, 8, 7]);

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        )
        .unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(bytes, vec![1, 2, 3]);
        root.close().unwrap();
    }

    #[test]
    fn binary_file_change_can_delete_and_restore() {
        let root = project_workspace("binary_file_delete_history");
        let path = root.join("graphics/ships/demo.png");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, [9, 8, 7]).unwrap();
        let change = build_file_change(&path, None, None).unwrap();

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change.clone()],
        )
        .unwrap();
        assert!(!path.exists());

        apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Undo,
            vec![change],
        )
        .unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(bytes, vec![9, 8, 7]);
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_changeset_path_outside_mod_root() {
        let root = project_workspace("changeset_rejects_external_path");
        let outside = project_workspace("changeset_rejects_external_outside");
        let change =
            build_file_change(&outside.join("outside.txt"), Some("bad".to_string()), None).unwrap();

        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        );

        assert!(result.is_err());
        outside.close().unwrap();
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_parent_dir_escape() {
        let root = project_workspace("changeset_rejects_parent_dir_escape");
        let mut change =
            build_file_change(&root.join("inside.txt"), Some("bad".to_string()), None).unwrap();
        change.before_path = root.join("..").join("outside.txt").to_string_lossy().into();
        change.after_path = change.before_path.clone();

        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        );

        assert!(result.is_err());
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn replay_rejects_junction_parent_and_directory_delete() {
        let (root, outside, link) = TestWorkspace::junction("replay_junction", "linked");
        let external = outside.join("outside.txt");
        fs::write(&external, "external").unwrap();
        for (kind, path) in [
            (FileChangeKind::File, link.join("added.txt")),
            (FileChangeKind::Directory, link.clone()),
        ] {
            let file = matches!(kind, FileChangeKind::File);
            let target = path.to_string_lossy().into_owned();
            let change = FileChangeRecord {
                kind,
                before_path: target.clone(),
                after_path: target,
                before_exists: !file,
                before_text: None,
                before_data_base64: None,
                before_files: Vec::new(),
                after_exists: file,
                after_text: file.then(|| "added".into()),
                after_data_base64: None,
                after_files: Vec::new(),
            };
            let error = apply_file_change_set(
                &root.to_string_lossy(),
                FileChangeReplayDirection::Redo,
                vec![change],
            )
            .unwrap_err();
            assert_eq!(error.code(), "path.link_rejected");
            assert_eq!(fs::read(&external).unwrap(), b"external");
            assert!(!outside.join("added.txt").exists());
            assert!(link.is_dir());
        }
        fs::remove_dir(link).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_link_parent_escape() {
        let (root, _outside, linked) =
            TestWorkspace::directory_link("replay_link_escape", "linked").unwrap();
        let change = FileChangeRecord {
            kind: FileChangeKind::File,
            before_path: linked.join("outside.txt").to_string_lossy().to_string(),
            after_path: linked.join("outside.txt").to_string_lossy().to_string(),
            before_exists: false,
            before_text: None,
            before_data_base64: None,
            before_files: vec![],
            after_exists: true,
            after_text: Some("bad".to_string()),
            after_data_base64: None,
            after_files: vec![],
        };

        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        );

        assert!(result.is_err());
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_link_directory_delete() {
        let (root, _outside, linked) =
            TestWorkspace::directory_link("replay_link_directory_delete", "linked").unwrap();
        let change = FileChangeRecord {
            kind: FileChangeKind::Directory,
            before_path: linked.to_string_lossy().to_string(),
            after_path: linked.to_string_lossy().to_string(),
            before_exists: true,
            before_text: None,
            before_data_base64: None,
            before_files: vec![],
            after_exists: false,
            after_text: None,
            after_data_base64: None,
            after_files: vec![],
        };

        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        );

        assert!(result.is_err());
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_directory_snapshot_parent_dir_before_apply() {
        let root = project_workspace("changeset_rejects_snapshot_parent_dir");
        let dir = root.join("data/missions/demo");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(&dir.join("mission_text.txt"), "keep").unwrap();
        let change = FileChangeRecord {
            kind: FileChangeKind::Directory,
            before_path: dir.to_string_lossy().to_string(),
            after_path: dir.to_string_lossy().to_string(),
            before_exists: true,
            before_text: None,
            before_data_base64: None,
            before_files: vec![],
            after_exists: true,
            after_text: None,
            after_data_base64: None,
            after_files: vec![FileSnapshot {
                rel_path: "../outside.txt".to_string(),
                text: Some("bad".to_string()),
                data_base64: None,
            }],
        };

        let result = apply_file_change_set(
            &root.to_string_lossy(),
            FileChangeReplayDirection::Redo,
            vec![change],
        );
        let text = read_utf8_no_bom(&dir.join("mission_text.txt")).unwrap();

        assert!(result.is_err());
        assert_eq!(text, "keep");
        root.close().unwrap();
    }

    #[test]
    fn replay_rejects_invalid_directory_snapshot_relative_paths_before_apply() {
        let root = project_workspace("changeset_rejects_invalid_snapshot_rel_path");
        let dir = root.join("data/missions/demo");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(&dir.join("mission_text.txt"), "keep").unwrap();

        for rel_path in ["", ".", "nested/./bad.txt", "C:outside.txt"] {
            let change = FileChangeRecord {
                kind: FileChangeKind::Directory,
                before_path: dir.to_string_lossy().to_string(),
                after_path: dir.to_string_lossy().to_string(),
                before_exists: true,
                before_text: None,
                before_data_base64: None,
                before_files: vec![],
                after_exists: true,
                after_text: None,
                after_data_base64: None,
                after_files: vec![FileSnapshot {
                    rel_path: rel_path.to_string(),
                    text: Some("bad".to_string()),
                    data_base64: None,
                }],
            };

            let result = apply_file_change_set(
                &root.to_string_lossy(),
                FileChangeReplayDirection::Redo,
                vec![change],
            );
            let text = read_utf8_no_bom(&dir.join("mission_text.txt")).unwrap();

            assert!(result.is_err(), "{rel_path}");
            assert_eq!(text, "keep", "{rel_path}");
        }

        root.close().unwrap();
    }

    fn apply_file_change_set(
        root: &str,
        direction: FileChangeReplayDirection,
        changes: Vec<FileChangeRecord>,
    ) -> AppResult<()> {
        let lease = acquire_root_write_lock(Path::new(root))?;
        let changes = resolve_change_paths(root, changes, direction)?;
        lease.apply_changes(&changes, direction)
    }
}
