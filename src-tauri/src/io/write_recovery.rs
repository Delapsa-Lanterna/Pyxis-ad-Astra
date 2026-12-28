//! One exclusive, checksummed intent per physical Mod, outside both the Mod and roaming settings.
//! No handler may infer ownership of a project file, or permission to change it, from this record.
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::write_recovery::WriteOperation;
use crate::models::{FileChangeRecord, ReviewedFile};
use hex::encode;
use serde::{Deserialize, Serialize};
use std::fmt::Display;
use std::fs::{self, File};
use std::io::{Error, ErrorKind, Read, Write};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process;
#[cfg(windows)]
use std::ptr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_SHARE_READ, FileDispositionInfo, SetFileInformationByHandle,
};

mod review;
mod scope;
pub(crate) use review::{acknowledge, inspect};

type Location = fn(&Path) -> AppResult<PathBuf>;
static LOCATION: OnceLock<Location> = OnceLock::new();

pub(crate) fn configure(location: Location) {
    LOCATION.get_or_init(|| location);
}

const VERSION: u32 = 1;
// Bound both reading a damaged record and preparing one. No published batch may exceed the reader's limit.
const MAX_RECORD: u64 = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Intent {
    root_id: String,
    started_at_ms: u64,
    nonce: String,
    operation: WriteOperation,
    files: Vec<ReviewedFile>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    version: u32,
    transaction_id: String,
    intent: Intent,
}

struct RecordHandle {
    file: File,
    #[cfg(not(windows))]
    path: PathBuf,
}

pub(super) struct Journal {
    handle: RecordHandle,
    transaction_id: String,
}

fn storage(error: impl Display) -> AppError {
    AppError::message(
        "recovery.storage",
        format!("无法访问本机的中断记录: {error}"),
    )
}

fn pending(root: &Path) -> AppError {
    AppError::message(
        "recovery.pending",
        format!(
            "上次保存中断，请先检查这个目录中的文件再恢复保存: {}",
            root.display()
        ),
    )
    .at_path(root)
}

fn record_folder(root: &Path) -> AppResult<PathBuf> {
    let location = LOCATION
        .get()
        .ok_or_else(|| storage("尚未设置存放中断记录的目录"))?;
    let folder = io::canonical_path(&location(root)?, "recovery storage").map_err(storage)?;
    if root.starts_with(&folder) {
        return Err(storage("项目目录和中断记录目录不能相同或相互包含"));
    }
    Ok(folder)
}

// Template creation and Gradle use separate publication mechanisms. Neither may
// start in a paused directory, even if a lower folder was selected as its root.
pub(crate) fn require_writable_directory(root: &Path) -> AppResult<()> {
    scope::require_disjoint(root, &record_folder(root)?, None, &[])
}

fn record_path(root: &Path, identity: [u8; 24]) -> AppResult<PathBuf> {
    let folder = record_folder(root)?;
    if folder.starts_with(root) {
        return Err(storage("项目目录和中断记录目录不能相同或相互包含"));
    }
    Ok(folder.join(format!("{}.json", encode(identity))))
}

pub(crate) fn has_record(root: &Path, identity: [u8; 24]) -> AppResult<bool> {
    let path = record_path(root, identity)?;
    match fs::symlink_metadata(&path) {
        Ok(metadata) => {
            io::validate_walk_metadata(&path, &metadata, "recovery record").map_err(storage)?;
            if !metadata.is_file() {
                return Err(storage("存放中断记录的位置不是文件"));
            }
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(storage(error)),
    }
}

pub(super) fn require_clear(root: &Path, identity: [u8; 24]) -> AppResult<()> {
    if has_record(root, identity)? {
        return Err(pending(root));
    }
    Ok(())
}

impl RecordHandle {
    fn open(path: &Path, create: bool, exclusive: bool) -> Result<Self, Error> {
        let mut options = File::options();
        options.read(true).write(create).create_new(create);
        #[cfg(windows)]
        {
            options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            if exclusive {
                // Do not allow a path replacement between verifying a record and retiring it.
                let access =
                    FILE_GENERIC_READ | DELETE | if create { FILE_GENERIC_WRITE } else { 0 };
                options.access_mode(access).share_mode(0);
            } else {
                options.share_mode(FILE_SHARE_READ);
            }
        }
        let file = options.open(path)?;
        #[cfg(not(windows))]
        if exclusive {
            file.try_lock()?;
        } else {
            file.try_lock_shared()?;
        }
        Ok(Self {
            file,
            #[cfg(not(windows))]
            path: path.to_owned(),
        })
    }

    fn load(path: &Path, exclusive: bool) -> AppResult<Option<Self>> {
        let handle = match Self::open(path, false, exclusive) {
            Ok(handle) => handle,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error)
                if error.kind() == ErrorKind::WouldBlock || error.raw_os_error() == Some(32) =>
            {
                return Err(AppError::message(
                    "project.busy",
                    "这个项目正在保存或检查文件，请稍后再试",
                ));
            }
            Err(error) => return Err(storage(error)),
        };
        let meta = handle.file.metadata().map_err(storage)?;
        io::validate_walk_metadata(path, &meta, "recovery record").map_err(storage)?;
        if !meta.is_file() || meta.len() > MAX_RECORD {
            return Err(storage("中断记录的类型或大小异常"));
        }
        Ok(Some(handle))
    }

    fn bytes(&self) -> AppResult<Vec<u8>> {
        let mut bytes = Vec::new();
        (&self.file)
            .take(MAX_RECORD + 1)
            .read_to_end(&mut bytes)
            .map_err(storage)?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err(storage("中断记录过大"));
        }
        Ok(bytes)
    }

    #[cfg(windows)]
    fn retire(&self) -> AppResult<()> {
        let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
        // The handle was opened with DELETE, exclusively, and names exactly the record reviewed.
        let ok = unsafe {
            SetFileInformationByHandle(
                self.file.as_raw_handle(),
                FileDispositionInfo,
                ptr::from_ref(&info).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        if ok == 0 {
            return Err(storage(Error::last_os_error()));
        }
        Ok(())
    }

    #[cfg(not(windows))]
    fn retire(&self) -> AppResult<()> {
        fs::remove_file(&self.path).map_err(storage)
    }
}

// The preannounced name makes the two directory renames observable even if no next instruction executes.
fn handoff(target: &Path, transaction_id: &str, index: usize) -> PathBuf {
    target.with_file_name(format!(".pyxis-{}-{index}.tmp", &transaction_id[..24]))
}

pub(super) fn staged_file(handoff: &Path) -> PathBuf {
    handoff.with_extension("new.tmp")
}

impl Journal {
    pub(super) fn prepare(
        root: &Path,
        identity: [u8; 24],
        operation: WriteOperation,
        changes: &[FileChangeRecord],
        reviewed: Option<&[ReviewedFile]>,
    ) -> AppResult<Self> {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let target = record_path(root, identity)?;
        let folder = target
            .parent()
            .expect("record lives in a private directory");
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(storage)?;
        let files = match reviewed {
            Some(files) => files.to_vec(),
            None => changes
                .iter()
                .map(|change| io::reviewed_file(root, change))
                .collect::<AppResult<_>>()?,
        };
        let intent = Intent {
            root_id: encode(identity),
            started_at_ms: u64::try_from(now.as_millis()).map_err(storage)?,
            nonce: format!(
                "{}-{}-{}",
                process::id(),
                now.as_nanos(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ),
            operation,
            files,
        };
        let transaction_id = io::sha256_digest(&serde_json::to_vec(&intent)?);
        let record = Record {
            version: VERSION,
            transaction_id,
            intent,
        };
        let bytes = serde_json::to_vec(&record)?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err(storage("中断记录过大"));
        }
        fs::create_dir_all(folder).map_err(storage)?;
        let boundary = FsRootBoundary::new(folder, "recovery storage").map_err(storage)?;
        if boundary.root() != folder {
            return Err(storage("存放中断记录的目录已变化"));
        }
        let mut handle = match RecordHandle::open(&target, true, true) {
            Ok(handle) => handle,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => return Err(pending(root)),
            Err(error) => return Err(storage(error)),
        };
        if let Err(error) = handle
            .file
            .write_all(&bytes)
            .and_then(|()| handle.file.sync_all())
        {
            return Err(match handle.retire() {
                Ok(()) => storage(error),
                Err(cleanup) => AppError::context(format!("创建中断记录失败: {error}"), cleanup),
            });
        }
        // Reserve our root first, then look for overlaps. A competing descendant
        // reserving its own root must see our intent even if both start together.
        if let Err(error) = scope::require_disjoint(root, folder, Some(&target), changes) {
            return Err(match handle.retire() {
                Ok(()) => error,
                Err(cleanup) => AppError::context(format!("清理中断记录失败: {cleanup}"), error),
            });
        }
        Ok(Self {
            handle,
            transaction_id: record.transaction_id,
        })
    }

    pub(super) fn handoff(&self, change: &FileChangeRecord, index: usize) -> PathBuf {
        handoff(Path::new(&change.after_path), &self.transaction_id, index)
    }

    pub(super) fn finish(&self) -> AppResult<()> {
        self.handle.retire()
    }
}
