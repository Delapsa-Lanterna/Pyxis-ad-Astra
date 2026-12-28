use crate::errors::{AppError, AppResult};
#[cfg(test)]
use crate::test_support::work_counts;
use std::collections::BTreeMap;
use std::collections::btree_map::Entry;
use std::fs::File;
#[cfg(unix)]
use std::fs::TryLockError;
use std::io::Error;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr;
use std::sync::{Arc, Mutex, PoisonError, RwLock, Weak};
#[cfg(windows)]
use windows_sys::Win32::Foundation::{
    ERROR_ALREADY_EXISTS, ERROR_SUCCESS, GetLastError, SetLastError,
};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO, FILE_READ_ATTRIBUTES, FileIdInfo,
    GetFileInformationByHandleEx,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{CreateMutexExW, SYNCHRONIZATION_SYNCHRONIZE};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) struct DirectoryId {
    volume: u64,
    file: u128,
}

/// Keeps one physical project directory exclusively leased to this process until the last drop.
#[derive(Debug)]
pub(crate) struct ProjectOwnership {
    id: DirectoryId,
    pub(crate) openings: RwLock<()>,
}

struct Registration {
    owner: Weak<ProjectOwnership>,
    #[cfg(windows)]
    _handle: OwnedHandle,
    #[cfg(unix)]
    _handle: File,
}

static OWNERS: Mutex<BTreeMap<DirectoryId, Registration>> = Mutex::new(BTreeMap::new());

impl Drop for ProjectOwnership {
    fn drop(&mut self) {
        // Release even while unwinding. New claims still report a poisoned registry.
        let mut owners = OWNERS.lock().unwrap_or_else(PoisonError::into_inner);
        // A concurrent opener can take over the handle after the last Arc expires,
        // before its destructor enters the registry. Only retire our own generation.
        if owners
            .get(&self.id)
            .is_some_and(|entry| ptr::eq(entry.owner.as_ptr(), self))
        {
            owners.remove(&self.id);
        }
    }
}

/// Opaque input for binding a plan to the physical directory across short-lived CLI processes.
pub(crate) fn project_directory_identity(root: &Path) -> AppResult<[u8; 24]> {
    let (_, id) = project_directory(root)?;
    Ok(id.bytes())
}

impl DirectoryId {
    #[cfg(windows)]
    pub(crate) fn resolve(root: &Path) -> AppResult<Self> {
        project_directory(root).map(|(_, id)| id)
    }

    pub(crate) fn bytes(self) -> [u8; 24] {
        let mut key = [0u8; 24];
        key[..8].copy_from_slice(&self.volume.to_le_bytes());
        key[8..].copy_from_slice(&self.file.to_le_bytes());
        key
    }
}

impl ProjectOwnership {
    pub(crate) fn identity(&self) -> [u8; 24] {
        self.id.bytes()
    }
}

fn project_directory(root: &Path) -> AppResult<(File, DirectoryId)> {
    let failure = |error: Error| {
        AppError::context("无法检查项目目录是否正被使用", error.into()).at_path(root)
    };
    #[cfg(windows)]
    let directory = File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(root);
    #[cfg(unix)]
    let directory = File::open(root);
    let directory = directory.map_err(failure)?;
    let metadata = directory.metadata().map_err(failure)?;
    if !metadata.is_dir() {
        return Err(
            AppError::message("path.not_directory", "请选择项目所在的文件夹").at_path(root),
        );
    }

    #[cfg(windows)]
    let id = directory_id(&directory).map_err(failure)?;
    #[cfg(unix)]
    let id = DirectoryId {
        volume: metadata.dev(),
        file: u128::from(metadata.ino()),
    };

    Ok((directory, id))
}

#[cfg(windows)]
impl DirectoryId {
    fn name(self) -> String {
        format!(
            "PyxisAdAstra.Project.{:016x}.{:032x}",
            self.volume, self.file
        )
    }

    pub(super) fn pipe_name(self) -> String {
        format!(r"\\.\pipe\{}", self.name())
    }
}

#[cfg(windows)]
impl ProjectOwnership {
    pub(super) fn pipe_name(&self) -> String {
        self.id.pipe_name()
    }
}

/// Claims an already authorized directory. Local callers share the lease across threads.
/// A competing process returns None. Identity and system errors remain distinct failures.
pub(crate) fn try_claim_project(root: &Path) -> AppResult<Option<Arc<ProjectOwnership>>> {
    let failure = |error: Error| {
        AppError::context("无法检查项目目录是否正被使用", error.into()).at_path(root)
    };
    #[cfg(windows)]
    let (_directory, id) = project_directory(root)?;
    #[cfg(unix)]
    let (directory, id) = project_directory(root)?;
    let mut owners = OWNERS.lock().map_err(|_| {
        AppError::message("write.lock_poisoned", "无法锁定项目目录，请重新打开项目").at_path(root)
    })?;
    let registration = match owners.entry(id) {
        Entry::Occupied(existing) => existing.into_mut(),
        Entry::Vacant(vacant) => {
            #[cfg(windows)]
            let Some(handle) = create_mutex(id).map_err(failure)? else {
                return Ok(None);
            };
            #[cfg(unix)]
            let handle = match directory.try_lock() {
                Ok(()) => directory,
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Error(error)) => return Err(failure(error)),
            };
            #[cfg(test)]
            work_counts::record("project-ownership", root);
            vacant.insert(Registration {
                owner: Weak::new(),
                _handle: handle,
            })
        }
    };
    if let Some(owner) = registration.owner.upgrade() {
        return Ok(Some(owner));
    }
    let owner = Arc::new(ProjectOwnership {
        id,
        openings: RwLock::new(()),
    });
    registration.owner = Arc::downgrade(&owner);
    Ok(Some(owner))
}

#[cfg(windows)]
fn directory_id(directory: &File) -> Result<DirectoryId, Error> {
    let mut info = FILE_ID_INFO::default();
    // The open handle identifies the physical directory even through aliases or a rename.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            directory.as_raw_handle(),
            FileIdInfo,
            ptr::from_mut(&mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(Error::last_os_error());
    }
    Ok(DirectoryId {
        volume: info.VolumeSerialNumber,
        file: u128::from_le_bytes(info.FileId.Identifier),
    })
}

#[cfg(windows)]
fn create_mutex(id: DirectoryId) -> Result<Option<OwnedHandle>, Error> {
    // This name is shared across Windows sessions and application versions.
    let name = format!(r"Global\{}", id.name())
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    // Only object existence matters. Use a non-inheritable handle, the caller's default
    // ACL and no thread ownership, so the last local lease can be dropped on any thread.
    let (raw, status) = unsafe {
        SetLastError(ERROR_SUCCESS);
        let raw = CreateMutexExW(ptr::null(), name.as_ptr(), 0, SYNCHRONIZATION_SYNCHRONIZE);
        (raw, GetLastError())
    };
    if raw.is_null() {
        return Err(Error::from_raw_os_error(status as i32));
    }
    // Both creation and opening return a fresh handle that must be closed once.
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    Ok((status != ERROR_ALREADY_EXISTS).then_some(handle))
}

#[cfg(all(test, windows))]
#[path = "project_bridge/project_bridge_tests.rs"]
mod bridge_tests;

#[cfg(test)]
mod tests {
    use super::try_claim_project;
    #[cfg(windows)]
    use crate::test_support;
    use crate::test_support::TestWorkspace;
    use crate::test_support::work_counts;
    use std::path::Path;
    use std::process::Command;
    use std::sync::{Arc, Barrier};
    use std::{array, env, fs, mem, thread};

    const PROBE_ROOT: &str = "PYXIS_TEST_OWNERSHIP_PROBE";

    fn child_can_claim(root: &Path) -> bool {
        let current = thread::current();
        let name = current.name().expect("named test thread");
        let output = Command::new(env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture"])
            .env(PROBE_ROOT, root)
            .output()
            .unwrap();
        let diagnostics = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{name}: {diagnostics}");
        diagnostics
            .lines()
            .find_map(|line| line.strip_prefix("PYXIS_CLAIMED="))
            .expect("child reported the actual claim result")
            .parse()
            .unwrap()
    }

    fn probe_in_child() -> bool {
        let Some(root) = env::var_os(PROBE_ROOT) else {
            return false;
        };
        let claim = try_claim_project(Path::new(&root)).unwrap();
        eprintln!("PYXIS_CLAIMED={}", claim.is_some());
        // Process exit must release the OS object even if no Rust destructor ran.
        mem::forget(claim);
        true
    }

    #[test]
    fn excludes_other_processes_until_the_last_local_session_releases() {
        if probe_in_child() {
            return;
        }
        let workspace = TestWorkspace::new("shared_project_ownership");
        let root = workspace.join("共享 Project");
        fs::create_dir(&root).unwrap();
        let first = try_claim_project(&root).unwrap().unwrap();
        let second = try_claim_project(&root).unwrap().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(work_counts::count("project-ownership", &root), 1);
        assert!(!child_can_claim(&root));
        assert!(child_can_claim(&workspace));
        drop(first);
        assert!(!child_can_claim(&root));
        thread::spawn(move || drop(second)).join().unwrap();
        assert!(child_can_claim(&root));
        let next = try_claim_project(&root).unwrap().unwrap();
        assert_eq!(work_counts::count("project-ownership", &root), 2);
        assert!(!child_can_claim(&root));
        drop(next);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        workspace.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn aliases_and_renames_keep_one_physical_directory_occupied() {
        if probe_in_child() {
            return;
        }
        let (workspace, outside, junction) = TestWorkspace::junction("project_alias", "linked");
        let root = outside.join("Long Project 目录");
        fs::create_dir(&root).unwrap();
        let owner = try_claim_project(&root).unwrap().unwrap();
        let short = test_support::short_path(&root);
        assert_ne!(short, root);
        for alias in [
            short,
            outside.join("LONG PROJECT 目录"),
            junction.join("Long Project 目录"),
        ] {
            let alias_owner = try_claim_project(&alias).unwrap().unwrap();
            assert!(Arc::ptr_eq(&owner, &alias_owner));
            assert!(!child_can_claim(&alias));
        }
        assert_eq!(work_counts::count("project-ownership", &root), 1);
        let renamed = outside.join("Moved");
        fs::rename(&root, &renamed).unwrap();
        fs::create_dir(&root).unwrap();
        assert!(child_can_claim(&root));
        assert!(!child_can_claim(&renamed));
        drop(owner);
        assert!(child_can_claim(&renamed));
        workspace.close().unwrap();
    }

    #[test]
    fn simultaneous_local_sessions_share_the_same_lease() {
        let workspace = TestWorkspace::new("concurrent_ownership");
        let barrier = Barrier::new(8);
        thread::scope(|scope| {
            let workers: [_; 8] = array::from_fn(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    try_claim_project(&workspace).unwrap().unwrap()
                })
            });
            let claims = workers.map(|worker| worker.join().unwrap());
            for claim in &claims[1..] {
                assert!(Arc::ptr_eq(&claims[0], claim));
            }
        });
        assert_eq!(work_counts::count("project-ownership", &workspace), 1);
        workspace.close().unwrap();
    }

    #[test]
    fn missing_and_non_directory_roots_return_errors_with_their_paths() {
        let workspace = TestWorkspace::new("invalid_ownership");
        let file = workspace.join("file");
        fs::write(&file, "unchanged").unwrap();
        for (path, code) in [
            (file, "path.not_directory"),
            (workspace.join("missing"), "io.unexpected"),
        ] {
            let error = try_claim_project(&path).unwrap_err();
            assert_eq!(error.code(), code);
            assert_eq!(error.location().unwrap().path.as_deref(), path.to_str());
        }
        workspace.close().unwrap();
    }
}
