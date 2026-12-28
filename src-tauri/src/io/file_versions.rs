use crate::errors::{AppError, AppResult};
use crate::io;
#[cfg(test)]
use crate::io::csv_files;
use crate::io::{FsRootBoundary, canonical_path};
use crate::models::{FileChangeKind, FileChangeRecord, FileSnapshot, FileVersion, ReviewedFile};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hex::encode;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, Metadata};
use std::io::Read;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::panic;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::OnceLock;
use std::thread::{self, Builder};
#[cfg(windows)]
use std::time::{Duration, Instant};
use walkdir::WalkDir;
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
};

pub fn file_version(path: &Path) -> AppResult<FileVersion> {
    Ok(file_version_snapshot(path)?.version)
}

pub(crate) struct FileVersionSnapshot {
    pub version: FileVersion,
    pub members: Vec<(String, String)>,
}

/// Expose the sorted member versions that produced the directory fingerprint.
/// Callers can check their cached sources against this exact read.
pub(crate) fn file_version_snapshot(path: &Path) -> AppResult<FileVersionSnapshot> {
    let canonical = canonical_path(path, "versioned file")?;
    version_from_path(&canonical, &[], &BTreeMap::new())
}

pub(crate) fn directory_version_from_files<'a>(
    path: &Path,
    versions: impl IntoIterator<Item = &'a FileVersion>,
) -> AppResult<FileVersion> {
    let canonical = canonical_path(path, "versioned directory")?;
    let known = versions
        .into_iter()
        .filter_map(|version| Some((Path::new(&version.path), version.fingerprint.as_deref()?)))
        .collect();
    Ok(version_from_path(&canonical, &[], &known)?.version)
}

fn version_from_path(
    path: &Path,
    recreated: &[(PathBuf, String)],
    known: &BTreeMap<&Path, &str>,
) -> AppResult<FileVersionSnapshot> {
    let mut files = Vec::new();
    let fingerprint = if path.is_file() {
        read_authorized_bytes(path)?.0.fingerprint
    } else if path.is_dir() {
        let mut pending = Vec::new();
        for entry in WalkDir::new(path).follow_root_links(false) {
            let entry =
                entry.map_err(|error| AppError::message("io.walk_failed", error.to_string()))?;
            if entry.file_type().is_file() && !known.contains_key(entry.path()) {
                pending.push(entry.into_path());
                continue;
            }
            io::validate_walk_entry(entry.path(), "versioned directory")?;
            if entry.depth() > 0 && (entry.file_type().is_file() || entry.file_type().is_dir()) {
                let name = io::forward_slash_relative_path(path, entry.path());
                let hash = if entry.file_type().is_file() {
                    known[entry.path()].to_owned()
                } else {
                    String::new()
                };
                files.push((name, hash));
            }
        }
        for group in read_file_groups(&pending, |batch| directory_hashes(path, batch))? {
            files.extend(group);
        }
        for (missing, fingerprint) in recreated {
            if let Ok(relative) = missing.strip_prefix(path) {
                files.push((io::forward_slash_path(relative), fingerprint.clone()));
            }
        }
        Some(directory_fingerprint(&mut files)?)
    } else {
        None
    };
    Ok(FileVersionSnapshot {
        version: FileVersion {
            path: path.to_string_lossy().to_string(),
            fingerprint,
        },
        members: files,
    })
}

/// Keep small source sets on the caller. Large sets share one bounded read
/// phase and return results in discovery order regardless of completion order.
pub(crate) fn read_file_groups<T: Send>(
    paths: &[PathBuf],
    read: impl Fn(&[PathBuf]) -> AppResult<T> + Sync,
) -> AppResult<Vec<T>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let groups = (paths.len() / 16).min(12);
    if groups < 2 {
        return Ok(vec![read(paths)?]);
    }
    let workers = groups.min(thread::available_parallelism()?.get());
    thread::scope(|scope| {
        let mut tasks = Vec::with_capacity(workers);
        let read = &read;
        for group in paths.chunks(paths.len().div_ceil(workers)) {
            tasks.push(Builder::new().spawn_scoped(scope, move || read(group))?);
        }
        tasks
            .into_iter()
            .map(|task| {
                task.join()
                    .unwrap_or_else(|error| panic::resume_unwind(error))
            })
            .collect()
    })
}

/// Discovery and reads run separately. Check shared ancestors once within
/// this physical batch, including the directories above the source root.
fn validate_discovered_parents(path: &Path, parents: &mut BTreeSet<PathBuf>) -> AppResult<()> {
    for parent in path.ancestors().skip(1) {
        if !parents.insert(parent.to_path_buf()) {
            break;
        }
        io::validate_walk_entry(parent, "source directory")?;
    }
    Ok(())
}

pub(crate) fn validate_discovered_file(
    path: &Path,
    parents: &mut BTreeSet<PathBuf>,
) -> AppResult<()> {
    validate_discovered_parents(path, parents)?;
    io::validate_walk_entry(path, "source file")
}

fn open_discovered_file(
    path: &Path,
    parents: &mut BTreeSet<PathBuf>,
) -> AppResult<(File, Metadata)> {
    #[cfg(windows)]
    validate_discovered_parents(path, parents)?;
    #[cfg(not(windows))]
    validate_discovered_file(path, parents)?;
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) => {
            // Opening a junction as a regular file fails before it yields a handle.
            #[cfg(windows)]
            io::validate_walk_entry(path, "source file")?;
            return Err(AppError::from(error).at_path(path));
        }
    };
    let metadata = file
        .metadata()
        .map_err(|error| AppError::from(error).at_path(path))?;
    #[cfg(windows)]
    io::validate_walk_metadata(path, &metadata, "source file")?;
    Ok((file, metadata))
}

pub(crate) fn read_discovered_document(
    path: &Path,
    parents: &mut BTreeSet<PathBuf>,
) -> AppResult<(FileVersion, Vec<u8>, Metadata)> {
    let (mut file, metadata) = open_discovered_file(path, parents)?;
    let (version, bytes) = read_source_bytes(path, || {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    })?;
    Ok((version, bytes, metadata))
}

fn directory_hashes(root: &Path, paths: &[PathBuf]) -> AppResult<Vec<(String, String)>> {
    let mut results = Vec::with_capacity(paths.len());
    let mut parents = BTreeSet::new();
    let mut buffer = [0u8; 32768];
    for path in paths {
        let (mut file, _) = open_discovered_file(path, &mut parents)?;
        let mut hash = FINGERPRINT_OFFSET;
        let mut size = 0u64;
        loop {
            let len = file
                .read(&mut buffer)
                .map_err(|error| AppError::from(error).at_path(path))?;
            if len == 0 {
                break;
            }
            size += len as u64;
            hash = hash_bytes(hash, &buffer[..len]);
        }
        #[cfg(test)]
        csv_files::record_csv_disk_read(path);
        results.push((
            io::forward_slash_relative_path(root, path),
            format!("{size}:{hash:016x}"),
        ));
    }
    Ok(results)
}

pub fn version_after_change(change: &FileChangeRecord) -> AppResult<FileVersion> {
    let content = if !change.after_exists {
        None
    } else {
        Some(match change.kind {
            FileChangeKind::File => fingerprint(&snapshot_bytes(
                change.after_text.as_deref(),
                change.after_data_base64.as_deref(),
            )?),
            FileChangeKind::Directory => {
                let mut files = change
                    .after_files
                    .iter()
                    .map(|file| {
                        Ok((
                            file.rel_path.replace('\\', "/"),
                            if file.is_directory() {
                                String::new()
                            } else {
                                fingerprint(&snapshot_bytes(
                                    file.text.as_deref(),
                                    file.data_base64.as_deref(),
                                )?)
                            },
                        ))
                    })
                    .collect::<AppResult<Vec<_>>>()?;
                directory_fingerprint(&mut files)?
            }
        })
    };
    Ok(FileVersion {
        path: change.after_path.clone(),
        fingerprint: content,
    })
}

pub(crate) fn snapshot_bytes(text: Option<&str>, binary: Option<&str>) -> AppResult<Vec<u8>> {
    if let Some(text) = text {
        return Ok(text.as_bytes().to_vec());
    }
    STANDARD
        .decode(binary.expect("applied snapshot has content"))
        .map_err(|error| AppError::message("changeset.invalid_data", error.to_string()))
}

/// Portable byte identity for externally reviewed contents and receipts.
pub(crate) fn sha256_digest(bytes: &[u8]) -> String {
    encode(Sha256::digest(bytes))
}

const FINGERPRINT_OFFSET: u64 = 0xcbf29ce484222325;

fn hash_bytes(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    hash
}

pub(crate) fn fingerprint(bytes: &[u8]) -> String {
    let hash = hash_bytes(FINGERPRINT_OFFSET, bytes);
    format!("{}:{hash:016x}", bytes.len())
}

fn directory_fingerprint(files: &mut [(String, String)]) -> AppResult<String> {
    files.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(fingerprint(&serde_json::to_vec(files)?))
}

pub fn read_versioned_bytes(path: &Path) -> AppResult<(FileVersion, Vec<u8>)> {
    let path = canonical_path(path, "source file")?;
    read_authorized_bytes(&path)
}

pub(crate) fn read_authorized_bytes(path: &Path) -> AppResult<(FileVersion, Vec<u8>)> {
    read_source_bytes(path, || Ok(fs::read(path)?))
}

/// Reads a changed file without accepting a writer's truncated or partial contents.
/// All readers of the physical source batch share the first contention deadline.
#[cfg(windows)]
pub(crate) fn read_changed_bytes(
    path: &Path,
    waiting: &OnceLock<Instant>,
) -> AppResult<(FileVersion, Vec<u8>)> {
    read_source_bytes(path, || {
        let mut file = open_stable_file(path, waiting)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    })
}

/// A search batch shares the same contention deadline as a source notification batch.
#[derive(Default)]
pub(crate) struct FileReadBatch {
    #[cfg(windows)]
    waiting: OnceLock<Instant>,
}

/// The receipt, the interruption record and a fresh disk read must agree on exact bytes.
pub(crate) fn review_hash(text: Option<&str>, binary: Option<&str>) -> AppResult<Option<String>> {
    match (text, binary) {
        (Some(data), None) => Ok(Some(sha256_digest(data.as_bytes()))),
        (None, Some(data)) => Ok(Some(sha256_digest(&STANDARD.decode(data)?))),
        (None, None) => Ok(None),
        _ => Err(AppError::message(
            "changeset.invalid_data",
            "Ambiguous file content",
        )),
    }
}

pub(crate) fn reviewed_file(root: &Path, change: &FileChangeRecord) -> AppResult<ReviewedFile> {
    let relative = |path: &str| {
        Path::new(path)
            .strip_prefix(root)
            .map(io::forward_slash_path)
            .map_err(|_| AppError::message("path.outside_root", "File is outside the project"))
    };
    let directory = matches!(change.kind, FileChangeKind::Directory);
    let content =
        |exists: bool, files: &[FileSnapshot], text: Option<&str>, binary: Option<&str>| {
            if !exists {
                return Ok(None);
            }
            if !directory {
                return review_hash(text, binary);
            }
            let entries = files
                .iter()
                .map(|item| {
                    Ok((
                        item.rel_path.replace('\\', "/"),
                        review_hash(item.text.as_deref(), item.data_base64.as_deref())?,
                    ))
                })
                .collect::<AppResult<Vec<_>>>()?;
            directory_review_digest(entries).map(Some)
        };
    Ok(ReviewedFile {
        path: relative(&change.after_path)?,
        old_path: (change.before_path != change.after_path)
            .then(|| relative(&change.before_path))
            .transpose()?,
        directory,
        before_hash: content(
            change.before_exists,
            &change.before_files,
            change.before_text.as_deref(),
            change.before_data_base64.as_deref(),
        )?,
        after_hash: content(
            change.after_exists,
            &change.after_files,
            change.after_text.as_deref(),
            change.after_data_base64.as_deref(),
        )?,
    })
}

pub(crate) fn directory_review_digest(
    mut entries: Vec<(String, Option<String>)>,
) -> AppResult<String> {
    entries.sort_unstable();
    Ok(sha256_digest(&serde_json::to_vec(&entries)?))
}

impl FileReadBatch {
    /// Always open a new handle. A write transaction's read cache contains the pre-publication bytes.
    pub(crate) fn review_digest(&self, path: &Path, directory: bool) -> AppResult<String> {
        if !directory {
            #[cfg(windows)]
            let mut file = open_stable_file(path, &self.waiting)?;
            #[cfg(not(windows))]
            let mut file = File::open(path)?;
            let mut hash = Sha256::new();
            let mut buffer = [0u8; 32768];
            loop {
                let len = file.read(&mut buffer)?;
                if len == 0 {
                    break;
                }
                hash.update(&buffer[..len]);
            }
            return Ok(encode(hash.finalize()));
        }
        let mut entries = Vec::new();
        for entry in WalkDir::new(path).follow_root_links(false) {
            let entry =
                entry.map_err(|err| AppError::message("io.walk_failed", err.to_string()))?;
            io::validate_walk_entry(entry.path(), "reviewed directory")?;
            if entry.depth() == 0 {
                continue;
            }
            let name = io::forward_slash_relative_path(path, entry.path());
            let hash = if entry.file_type().is_dir() {
                None
            } else {
                Some(self.review_digest(entry.path(), false)?)
            };
            entries.push((name, hash));
        }
        directory_review_digest(entries)
    }
    pub(crate) fn read_limited(&self, path: &Path, limit: usize) -> AppResult<Option<Vec<u8>>> {
        #[cfg(windows)]
        let file = open_stable_file(path, &self.waiting)?;
        #[cfg(not(windows))]
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        if metadata.len() > limit as u64 {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        Ok((bytes.len() <= limit).then_some(bytes))
    }
}

#[cfg(windows)]
fn open_stable_file(path: &Path, waiting: &OnceLock<Instant>) -> AppResult<File> {
    const LIMIT: Duration = Duration::from_millis(500);
    const POLL: Duration = Duration::from_millis(10);
    // Refuse a concurrent writer only during the byte copy. Readers and renames stay shareable.
    let mut options = File::options();
    options
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    loop {
        match options.open(path) {
            Ok(file) => return Ok(file),
            Err(error) if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => {
                let elapsed = waiting.get_or_init(Instant::now).elapsed();
                if elapsed >= LIMIT {
                    return Err(AppError::message(
                        "source.writer_busy",
                        format!("source file still in use: {error}"),
                    ));
                }
                thread::sleep(POLL.min(LIMIT - elapsed));
                io::recheck_source_path(path)?;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn read_source_bytes(
    path: &Path,
    read: impl FnOnce() -> AppResult<Vec<u8>>,
) -> AppResult<(FileVersion, Vec<u8>)> {
    if let Some(file) = io::captured_file(path) {
        return Ok(file);
    }
    let bytes = read().map_err(|error| {
        AppError::context(format!("读取文本文件失败 ({})", path.display()), error).at_path(path)
    })?;
    #[cfg(test)]
    csv_files::record_csv_disk_read(path);
    let version = FileVersion {
        path: path.to_string_lossy().to_string(),
        fingerprint: Some(fingerprint(&bytes)),
    };
    io::capture_file(&version, &bytes);
    Ok((version, bytes))
}

pub fn verify_versions(root: &str, versions: &[FileVersion]) -> AppResult<()> {
    let boundary = FsRootBoundary::new(Path::new(root), "version root")?;
    let mut recreated = Vec::new();
    for version in versions {
        if let Some(fingerprint) = &version.fingerprint
            && io::source_recreation_allowed(root, &version.path)
            && !Path::new(&version.path)
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(&version.path))?
        {
            recreated.push((
                boundary.resolve_absolute(Path::new(&version.path), "confirmed source")?,
                fingerprint.clone(),
            ));
        }
    }
    for expected in versions {
        let path = boundary.resolve_absolute(Path::new(&expected.path), "versioned file")?;
        let current = version_from_path(&path, &recreated, &BTreeMap::new())?.version;
        if current.fingerprint.is_none() && io::source_recreation_allowed(root, &expected.path) {
            continue;
        }
        if current.fingerprint != expected.fingerprint {
            return Err(AppError::message(
                "write.version_conflict",
                format!("文件已被修改，请载入外部版本后重新保存: {}", path.display()),
            )
            .at_path(&path));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        directory_fingerprint, directory_version_from_files, file_version, fingerprint,
        verify_versions,
    };
    use crate::io::{
        acquire_root_write_lock, read_json_file, read_versioned_bytes, reset_write_reads,
    };
    #[cfg(windows)]
    #[cfg(test)]
    use crate::test_support;
    use crate::test_support::TestWorkspace;
    use crate::test_support::work_counts;
    use std::fs;
    #[cfg(windows)]
    use std::fs::File;
    use std::path::Path;
    #[cfg(windows)]
    use std::slice;

    #[test]
    fn directory_batches_match_saved_content_for_empty_and_multibuffer_files() {
        let work = TestWorkspace::new("complete_directory_digest");
        let directory = work.join("data");
        fs::create_dir_all(directory.join("nested/empty")).unwrap();
        let mut entries = vec![
            (String::from("nested"), String::new()),
            (String::from("nested/empty"), String::new()),
        ];
        let mut versions = Vec::new();
        for index in 0..50 {
            let bytes = vec![index; usize::from(index) * 1701];
            let relative = format!("nested/item-{index}.bin");
            let path = directory.join(&relative);
            fs::write(&path, &bytes).unwrap();
            entries.push((relative, fingerprint(&bytes)));
            versions.push(file_version(&path).unwrap());
        }
        let expected = directory_fingerprint(&mut entries).unwrap();
        let complete = file_version(&directory).unwrap();
        assert_eq!(complete.fingerprint.as_deref(), Some(expected.as_str()));
        let partial = directory_version_from_files(&directory, versions.iter().take(8)).unwrap();
        assert_eq!(complete, partial);
        for (index, version) in versions.iter().enumerate() {
            let path = Path::new(&version.path);
            assert_eq!(
                work_counts::count("read", path),
                if index < 8 { 2 } else { 3 }
            );
        }
        work.close().unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn directory_reads_check_each_leaf_on_its_open_handle() {
        let work = TestWorkspace::new("directory_open_leaf");
        let path = work.join("原版 武器.wpn");
        fs::write(&path, b"first").unwrap();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let before = file_version(&work).unwrap();
        fs::write(&path, b"later").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let conflict = verify_versions(&work.to_string_lossy(), &[before]).unwrap_err();
        assert_eq!(conflict.code(), "write.version_conflict");
        assert_eq!(work_counts::count("read", &path), 2);
        assert_eq!(work_counts::count("walk-leaf-lookup", &path), 0);
        work.close().unwrap();
    }

    #[test]
    fn write_capture_reads_once_and_final_verification_observes_external_bytes() {
        let root = TestWorkspace::new("write_source_capture");
        let path = root.join("source.txt");
        fs::write(&path, r#"{"value":"Before"}"#).unwrap();
        {
            let _lease = acquire_root_write_lock(&root).unwrap();
            let (expected, first) = read_versioned_bytes(&path).unwrap();
            assert_eq!(read_versioned_bytes(&path).unwrap().1, first);
            assert_eq!(
                read_json_file(&path).unwrap().content.to_json().unwrap()["value"],
                "Before"
            );
            read_json_file(&path).unwrap();
            assert_eq!(work_counts::count("read", &path), 1);
            assert_eq!(work_counts::count("parse", &path), 1);
            fs::write(&path, r#"{"value":"External"}"#).unwrap();
            reset_write_reads(&root.to_string_lossy());
            let failure = verify_versions(&root.to_string_lossy(), &[expected]).unwrap_err();
            assert_eq!(failure.code(), "write.version_conflict");
            assert_eq!(work_counts::count("read", &path), 2);
        }
        assert_eq!(
            read_versioned_bytes(&path).unwrap().1,
            br#"{"value":"External"}"#
        );
        assert_eq!(work_counts::count("read", &path), 3);
        root.close().unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn alias_reads_return_long_path_credentials_and_keep_conflicts() {
        let root = TestWorkspace::new("version_alias_identity");
        let path = root.join("Long version filename.txt");
        fs::write(&path, "before").unwrap();
        let version = file_version(&test_support::short_path(&path)).unwrap();
        verify_versions(
            &test_support::short_path(&root).to_string_lossy(),
            slice::from_ref(&version),
        )
        .unwrap();
        assert_eq!(version.path, path.canonicalize().unwrap().to_string_lossy());
        fs::write(&path, "external").unwrap();
        let conflict = verify_versions(&root.to_string_lossy(), &[version]).unwrap_err();
        assert_eq!(conflict.code(), "write.version_conflict");
        assert_eq!(
            conflict.location().unwrap().path.as_deref(),
            path.canonicalize().unwrap().to_str()
        );
        let missing = test_support::short_path(&root).join("nested/new.txt");
        let version = file_version(&missing).unwrap();
        assert_eq!(
            version.path,
            root.canonicalize()
                .unwrap()
                .join("nested/new.txt")
                .to_string_lossy()
        );
        assert!(version.fingerprint.is_none());
        root.close().unwrap();
    }
}
