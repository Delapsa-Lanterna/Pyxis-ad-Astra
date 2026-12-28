use super::{Record, RecordHandle, VERSION, handoff, record_path, staged_file};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileReadBatch, FsRootBoundary};
use crate::models::write_recovery::{
    RecoveryConfirmation, RecoveryFile, RecoveryOperation, RecoveryQuery, RecoveryReport,
    RecoveryReview, RecoveryState, RecoverySummary,
};
use crate::models::{ReviewedFile, windows_path_key};
use hex::encode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

// Even two maximum-length Windows names per row must fit through the desktop bridge.
// Stop at a byte boundary as well as the requested row count.
const PAGE_BYTES: usize = 4 * 1024 * 1024;

fn invalid() -> AppError {
    AppError::message("recovery.invalid", "无法读取这页结果，请从第一页重新检查")
}

fn stale() -> AppError {
    AppError::message("recovery.stale", "中断记录或文件已变化，请重新检查")
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn safe_path(name: &str) -> bool {
    !name.contains('\\')
        && io::validate_safe_relative_path(Path::new(name), "recovery target").is_ok()
        && !name.split('/').any(io::invalid_windows_name)
}

fn valid_entry(file: &ReviewedFile) -> bool {
    safe_path(&file.path)
        && file.old_path.as_deref().is_none_or(safe_path)
        && file.before_hash.as_deref().is_none_or(digest)
        && file.after_hash.as_deref().is_none_or(digest)
}

#[derive(Deserialize)]
struct Version {
    version: u32,
}

fn parse(bytes: &[u8], identity: [u8; 24]) -> Result<Record, RecoveryOperation> {
    let record: Record = match serde_json::from_slice(bytes) {
        Ok(record) => record,
        Err(_) => {
            return Err(
                if serde_json::from_slice::<Version>(bytes).is_ok_and(|v| v.version != VERSION) {
                    RecoveryOperation::Unsupported
                } else {
                    RecoveryOperation::Damaged
                },
            );
        }
    };
    if record.version != VERSION {
        return Err(RecoveryOperation::Unsupported);
    }
    let intent = &record.intent;
    if intent.root_id != encode(identity)
        || intent.files.is_empty()
        || !intent.files.iter().all(valid_entry)
        || !digest(&record.transaction_id)
        || io::sha256_digest(&serde_json::to_vec(intent).map_err(|_| RecoveryOperation::Damaged)?)
            != record.transaction_id
    {
        return Err(RecoveryOperation::Damaged);
    }
    Ok(record)
}

#[derive(Debug, Serialize)]
enum Observed {
    Missing,
    Present { path: String, hash: String },
    WrongType { path: String, hash: String },
    Unknown(&'static str),
}

impl Observed {
    fn hash(&self) -> Option<String> {
        match self {
            Self::Present { hash, .. } | Self::WrongType { hash, .. } => Some(hash.clone()),
            _ => None,
        }
    }
    fn matches(&self, path: &str, hash: Option<&str>) -> bool {
        match self {
            Self::Missing => hash.is_none(),
            Self::Present {
                path: name,
                hash: actual,
            } => name == path && Some(actual.as_str()) == hash,
            _ => false,
        }
    }
    fn missing(&self) -> bool {
        matches!(self, Self::Missing)
    }
}

struct Reader<'a> {
    boundary: &'a FsRootBoundary,
    batch: FileReadBatch,
}

impl Reader<'_> {
    fn read(&self, name: &str, directory: bool) -> AppResult<Observed> {
        let path = self.boundary.resolve_relative(name, "recovery target")?;
        let metadata = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Observed::Missing),
            Err(error) => return Err(error.into()),
        };
        io::validate_walk_metadata(&path, &metadata, "recovery target")?;
        let actual = io::forward_slash_relative_path(self.boundary.root(), &path);
        if !metadata.is_file() && !metadata.is_dir() {
            return Ok(Observed::Unknown("recovery.type_changed"));
        }
        let hash = self.batch.review_digest(&path, metadata.is_dir())?;
        if metadata.is_dir() != directory {
            return Ok(Observed::WrongType { path: actual, hash });
        }
        Ok(Observed::Present { path: actual, hash })
    }

    fn observe(&self, name: &str, directory: bool) -> Observed {
        self.read(name, directory)
            .unwrap_or_else(|error| Observed::Unknown(error.code()))
    }

    fn classify(
        &self,
        file: ReviewedFile,
        index: usize,
        transaction: &str,
        review: &mut Sha256,
    ) -> AppResult<RecoveryFile> {
        let target = self.observe(&file.path, file.directory);
        let previous = file.old_path.as_deref().unwrap_or(&file.path);
        // Both lookups succeed on Windows for case-only renames. Use the actual spelling on disk.
        let same = file.old_path.is_none()
            || (cfg!(windows) && windows_path_key(previous) == windows_path_key(&file.path));
        let source = (!same).then(|| self.observe(previous, file.directory));
        let old = source.as_ref().unwrap_or(&target);
        let area = handoff(Path::new(&file.path), transaction, index);
        let staged = if file.directory {
            area.join("next")
        } else {
            staged_file(&area)
        };
        let staged = io::forward_slash_path(&staged);
        let prepared = if file.after_hash.is_some() {
            self.observe(&staged, file.directory)
        } else {
            Observed::Missing
        };
        let original = area.join("original");
        let original = io::forward_slash_path(&original);
        let retained =
            if file.before_hash.is_some() && (file.directory || file.after_hash.is_some()) {
                self.observe(&original, file.directory)
            } else {
                Observed::Missing
            };
        review.update(serde_json::to_vec(&(
            &target, &source, &retained, &prepared,
        ))?);
        let before = file.before_hash.as_deref();
        let after = file.after_hash.as_deref();
        let is_before = old.matches(previous, before) && (same || target.missing());
        let is_after = target.matches(&file.path, after) && (same || old.missing());
        let observed = [old, &target, &retained, &prepared];
        let unknown = observed.into_iter().find_map(|item| match item {
            Observed::Unknown(code) => Some(*code),
            _ => None,
        });
        let (state, reason) = if let Some(code) = unknown {
            (RecoveryState::Unknown, Some(code))
        } else if observed
            .iter()
            .any(|item| matches!(item, Observed::WrongType { .. }))
        {
            (RecoveryState::Changed, Some("recovery.type_changed"))
        } else if !retained.missing() && !retained.matches(&original, before) {
            (RecoveryState::Changed, Some("recovery.original_changed"))
        } else if is_before && is_after {
            (RecoveryState::Unchanged, None)
        } else if is_after {
            (RecoveryState::After, None)
        } else if is_before {
            (RecoveryState::Before, None)
        } else if !retained.missing() && target.missing() && old.missing() {
            (RecoveryState::Intermediate, Some("recovery.displaced"))
        } else if file.old_path.is_some()
            && (same || old.missing())
            && before.is_some()
            && target.matches(&file.path, before)
        {
            (RecoveryState::Intermediate, Some("recovery.renamed"))
        } else {
            (RecoveryState::Changed, None)
        };
        Ok(RecoveryFile {
            index,
            state,
            reason,
            actual_hash: target.hash(),
            old_actual_hash: file.old_path.as_ref().map(|_| old.hash()),
            original_path: matches!(retained, Observed::Present { .. }).then_some(original),
            staged_path: matches!(prepared, Observed::Present { .. }).then_some(staged),
            path: file.path,
            old_path: file.old_path,
            directory: file.directory,
            before_hash: file.before_hash,
            after_hash: file.after_hash,
        })
    }
}

impl RecoverySummary {
    fn count(&mut self, state: RecoveryState) {
        self.total += 1;
        let n = match state {
            RecoveryState::Before => &mut self.before,
            RecoveryState::After => &mut self.after,
            RecoveryState::Unchanged => &mut self.unchanged,
            RecoveryState::Changed => &mut self.changed,
            RecoveryState::Intermediate => &mut self.intermediate,
            RecoveryState::Unknown => &mut self.unknown,
        };
        *n += 1;
    }
}

fn review(
    boundary: &FsRootBoundary,
    identity: [u8; 24],
    bytes: &[u8],
    query: &RecoveryQuery,
) -> AppResult<RecoveryReview> {
    let mut hash = Sha256::new();
    hash.update(identity);
    hash.update(Sha256::digest(bytes));
    let mut summary = RecoverySummary::default();
    let mut page = Vec::new();
    let mut size = 0;
    let mut next_offset = None;
    let (operation, transaction_id, started_at_ms) = match parse(bytes, identity) {
        Err(operation) => (operation, None, None),
        Ok(record) => {
            let reader = Reader {
                boundary,
                batch: FileReadBatch::default(),
            };
            // Bind every page and the final decision to all observations, including off-page conflicts.
            for (index, file) in record.intent.files.into_iter().enumerate() {
                let row = reader.classify(file, index, &record.transaction_id, &mut hash)?;
                summary.count(row.state);
                if index >= query.offset && next_offset.is_none() {
                    size += serde_json::to_vec(&row)?.len() + 1;
                    if page.len() == query.limit || size > PAGE_BYTES {
                        if page.is_empty() {
                            return Err(invalid());
                        }
                        next_offset = Some(index);
                    } else {
                        page.push(row);
                    }
                }
            }
            (
                RecoveryOperation::Known(record.intent.operation),
                Some(record.transaction_id),
                Some(record.intent.started_at_ms),
            )
        }
    };
    let review_id = encode(hash.finalize());
    if query.review_id.as_ref().is_some_and(|id| id != &review_id) {
        return Err(stale());
    }
    if query.offset != 0 && query.offset >= summary.total {
        return Err(invalid());
    }
    if io::project_directory_identity(boundary.root())? != identity {
        return Err(stale());
    }
    Ok(RecoveryReview {
        review_id,
        transaction_id,
        started_at_ms,
        operation,
        summary,
        files: page,
        offset: query.offset,
        next_offset,
    })
}

pub(crate) fn inspect(
    boundary: &FsRootBoundary,
    identity: [u8; 24],
    query: &RecoveryQuery,
) -> AppResult<RecoveryReport> {
    if !(1..=200).contains(&query.limit)
        || query.offset != 0 && query.review_id.is_none()
        || query.review_id.as_deref().is_some_and(|v| !digest(v))
    {
        return Err(invalid());
    }
    let path = record_path(boundary.root(), identity)?;
    let Some(handle) = RecordHandle::load(&path, false)? else {
        if query.review_id.is_some() {
            return Err(stale());
        }
        return Ok(RecoveryReport {
            pending: false,
            review: None,
        });
    };
    let result = review(boundary, identity, &handle.bytes()?, query)?;
    Ok(RecoveryReport {
        pending: true,
        review: Some(result),
    })
}

pub(crate) fn acknowledge(
    boundary: &FsRootBoundary,
    identity: [u8; 24],
    input: RecoveryConfirmation,
    approve: impl FnOnce() -> AppResult<()>,
) -> AppResult<RecoveryReport> {
    if !input.confirm || !digest(&input.review_id) {
        return Err(invalid());
    }
    let owner = io::try_claim_project(boundary.root())?
        .ok_or_else(|| {
            AppError::message(
                "project.busy",
                "其他进程正在使用这个项目。若已在桌面打开，请在窗口中核对。否则请等占用结束后重新核对。",
            )
        })?;
    if owner.identity() != identity {
        return Err(stale());
    }
    let path = record_path(boundary.root(), identity)?;
    let handle = RecordHandle::load(&path, true)?.ok_or_else(stale)?;
    let bytes = handle.bytes()?;
    let query = RecoveryQuery {
        review_id: Some(input.review_id),
        limit: 1,
        ..RecoveryQuery::default()
    };
    let first = review(boundary, identity, &bytes, &query)?;
    if matches!(first.operation, RecoveryOperation::Unsupported) {
        return Err(AppError::message(
            "recovery.unsupported",
            "请用兼容这份中断记录的星界罗盘版本检查文件",
        ));
    }
    approve()?;
    // The desktop bridge may have waited for the caller. Recheck disk after the decision.
    review(boundary, identity, &bytes, &query)?;
    handle.retire()?;
    Ok(RecoveryReport {
        pending: false,
        review: None,
    })
}
