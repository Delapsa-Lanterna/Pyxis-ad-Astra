use crate::errors::{AppError, AppResult};
use crate::io;
#[cfg(test)]
use crate::io::csv_files;
use crate::io::{FsRootBoundary, canonical_path};
use crate::models::{FileChangeKind, FileChangeRecord, FileVersion};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hex::encode;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::fs::File;
use std::io::Read;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::OnceLock;
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::{Duration, Instant};
use walkdir::WalkDir;
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};

pub fn file_version(path: &Path) -> AppResult<FileVersion> {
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
    version_from_path(&canonical, &[], &known)
}

fn version_from_path(
    path: &Path,
    recreated: &[(PathBuf, String)],
    known: &BTreeMap<&Path, &str>,
) -> AppResult<FileVersion> {
    let fingerprint = if path.is_file() {
        read_authorized_bytes(path)?.0.fingerprint
    } else if path.is_dir() {
        let mut files = Vec::new();
        for entry in WalkDir::new(path) {
            let entry =
                entry.map_err(|error| AppError::message("io.walk_failed", error.to_string()))?;
            io::validate_walk_entry(entry.path(), "versioned directory")?;
            if entry.file_type().is_dir() && entry.depth() > 0 {
                let relative = entry
                    .path()
                    .strip_prefix(path)
                    .expect("walk entry belongs to root");
                files.push((io::forward_slash_path(relative), String::new()));
            } else if entry.file_type().is_file() {
                files.push((
                    io::forward_slash_path(
                        entry
                            .path()
                            .strip_prefix(path)
                            .expect("walk entry belongs to root"),
                    ),
                    {
                        if let Some(fingerprint) = known.get(entry.path()) {
                            (*fingerprint).to_owned()
                        } else {
                            let bytes = fs::read(entry.path())
                                .map_err(|error| AppError::from(error).at_path(entry.path()))?;
                            #[cfg(test)]
                            csv_files::record_csv_disk_read(entry.path());
                            fingerprint(&bytes)
                        }
                    },
                ));
            }
        }
        for (missing, fingerprint) in recreated {
            if let Ok(relative) = missing.strip_prefix(path) {
                files.push((io::forward_slash_path(relative), fingerprint.clone()));
            }
        }
        Some(directory_fingerprint(files)?)
    } else {
        None
    };
    Ok(FileVersion {
        path: path.to_string_lossy().to_string(),
        fingerprint,
    })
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
                let files = change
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
                directory_fingerprint(files)?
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

pub(crate) fn fingerprint(bytes: &[u8]) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    format!("{}:{hash:016x}", bytes.len())
}

pub(crate) fn directory_fingerprint(mut files: Vec<(String, String)>) -> AppResult<String> {
    files.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(fingerprint(&serde_json::to_vec(&files)?))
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
        let current = version_from_path(&path, &recreated, &BTreeMap::new())?;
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
    #[cfg(windows)]
    #[cfg(test)]
    use crate::io::file_versions::{file_version, verify_versions};
    use crate::io::{
        acquire_root_write_lock, read_json_file, read_versioned_bytes, reset_write_reads,
    };
    #[cfg(windows)]
    #[cfg(test)]
    use crate::test_support;
    use crate::test_support::TestWorkspace;
    use crate::test_support::work_counts;
    #[cfg(windows)]
    #[cfg(test)]
    use std::{fs, slice};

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
