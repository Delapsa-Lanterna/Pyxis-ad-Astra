//! Prepare the same file bytes for review and publication. A prepared builder never leaves the root lock.
use crate::errors::{AppError, AppResult, CommittedStage};
use crate::io::{self, FileChangeSetBuilder, FileReadBatch, FsRootBoundary};
use crate::models::java_project::JavaDeploy;
use crate::models::{
    EntityIdentityChange, FileChangeKind, FileChangeRecord, FileSnapshot, ProjectManifest,
    WriteResult, windows_path_key,
};
use crate::services::java_project::deployment::{self, DEPLOY_LABEL};
use crate::services::{project, project_save, write_transactions};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

mod inspection;

#[cfg(test)]
#[path = "change_plan_tests.rs"]
mod tests;

const LIMIT: usize = 5000;

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("plan.invalid", message)
}

fn digest(bytes: &[u8]) -> String {
    io::sha256_digest(bytes)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct File {
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    directory: bool,
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    before_hash: Option<String>,
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    after_hash: Option<String>,
}

fn hash(text: Option<&str>, binary: Option<&str>) -> AppResult<Option<String>> {
    match (text, binary) {
        (Some(data), None) => Ok(Some(digest(data.as_bytes()))),
        (None, Some(data)) => Ok(Some(digest(&STANDARD.decode(data)?))),
        (None, None) => Ok(None),
        _ => Err(invalid("Ambiguous file content")),
    }
}

fn tree_hash(files: &[FileSnapshot]) -> AppResult<String> {
    let entries = files
        .iter()
        .map(|item| {
            Ok((
                item.rel_path.replace('\\', "/"),
                hash(item.text.as_deref(), item.data_base64.as_deref())?,
            ))
        })
        .collect::<AppResult<Vec<_>>>()?;
    io::directory_review_digest(entries)
}

fn nested_project() -> AppError {
    AppError::message(
        "project.nested_mod",
        "Open the nested Mod separately before editing it",
    )
}

fn ensure_owner(root: &Path, file: &Path) -> AppResult<()> {
    let relative = file
        .strip_prefix(root)
        .map_err(|_| invalid("File is outside the project"))?;
    for parent in relative
        .ancestors()
        .skip(1)
        .filter(|path| !path.as_os_str().is_empty())
    {
        if root.join(parent).join("mod_info.json").try_exists()? {
            return Err(nested_project());
        }
    }
    Ok(())
}

impl File {
    fn from_change(root: &Path, change: &FileChangeRecord) -> AppResult<Self> {
        let relative = |path: &str| io::forward_slash_relative_path(root, Path::new(path));
        ensure_owner(root, Path::new(&change.before_path))?;
        if change.after_path != change.before_path {
            ensure_owner(root, Path::new(&change.after_path))?;
        }
        let directory = matches!(change.kind, FileChangeKind::Directory);
        if directory
            && change
                .before_files
                .iter()
                .chain(&change.after_files)
                .any(|file| {
                    Path::new(&file.rel_path)
                        .file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case("mod_info.json"))
                })
        {
            return Err(nested_project());
        }
        let content =
            |exists: bool, files: &[FileSnapshot], text: Option<&str>, binary: Option<&str>| {
                if !exists {
                    Ok(None)
                } else if directory {
                    tree_hash(files).map(Some)
                } else {
                    hash(text, binary)
                }
            };
        Ok(Self {
            path: relative(&change.after_path),
            old_path: (change.before_path != change.after_path)
                .then(|| relative(&change.before_path)),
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
}

struct Staged {
    builder: FileChangeSetBuilder,
    files: Vec<File>,
    identities: Vec<EntityIdentityChange>,
    sources: String,
    review: Value,
}

fn stage(manifest: &ProjectManifest, operations: &[Value]) -> AppResult<Staged> {
    if !(1..=LIMIT).contains(&operations.len()) {
        return Err(invalid("Expected 1 to 5000 typed operations"));
    }
    let session = &manifest.session_id;
    let mut builder = FileChangeSetBuilder::new(Path::new(&manifest.mod_root))?;
    let (changes, sources, identities) =
        project_save::stage_plan(session, operations, &mut builder)?;
    if builder.staged_changes().is_empty() {
        return Err(AppError::message(
            "plan.no_change",
            "The operation would not change any file",
        ));
    }
    let files = builder
        .staged_changes()
        .iter()
        .map(|change| File::from_change(builder.root(), change))
        .collect::<AppResult<Vec<_>>>()?;
    // Client serializers may reorder object members between proposal and publication.
    // Sort only the digest input. Array order, rendered file bytes and review details still bind the plan.
    let mut ordered = operations.to_vec();
    for item in &mut ordered {
        item.sort_all_objects();
    }
    let id = digest(&serde_json::to_vec(&(
        env!("CARGO_PKG_VERSION"),
        &sources,
        ordered,
        &changes,
        &files,
    ))?);
    let review = json!({"planId":id,"changes":changes,"files":files,
        "summary":{"files":files.len(),"operations":operations.len()}});
    Ok(Staged {
        builder,
        files,
        sources,
        review,
        identities,
    })
}

pub(crate) fn review(session: &str, operations: &[Value]) -> AppResult<Value> {
    let manifest = project::current_project_manifest(session)?;
    let mut staged = stage(&manifest, operations)?;
    staged.review["summary"]["inspectionPathBytes"] = json!(inspection::path_bytes(&staged)?);
    Ok(staged.review)
}

fn reviewed(manifest: &ProjectManifest, operations: &[Value], id: &str) -> AppResult<Staged> {
    let staged = stage(manifest, operations)?;
    if staged.review["planId"] != id {
        return Err(AppError::message(
            "plan.stale",
            "The project, sources or operations have changed. Review a fresh plan.",
        ));
    }
    Ok(staged)
}

/// Restage the original operations without applying them. Never expose content
/// from a changed source or a different proposal under a previously reviewed ID.
pub(crate) fn inspect(session: &str, operations: &[Value], input: &Value) -> AppResult<Value> {
    let manifest = project::current_project_manifest(session)?;
    let id = input["planId"]
        .as_str()
        .ok_or_else(|| invalid("Expected a review ID"))?;
    let staged = reviewed(&manifest, operations, id)?;
    inspection::page(&staged, input)
}

/// Only desktop publication can pause between restaging and the first write.
pub(crate) type Confirmation<'a> =
    Option<Box<dyn FnOnce(&[FileChangeRecord]) -> AppResult<()> + 'a>>;

pub(crate) fn apply(
    session: &str,
    operations: &[Value],
    id: &str,
    cancelled: &AtomicBool,
    allow_delete: bool,
    confirm: Confirmation<'_>,
) -> AppResult<Value> {
    let manifest = project::current_project_manifest(session)?;
    let owner = io::try_claim_project(Path::new(&manifest.mod_root))?.ok_or_else(|| {
        AppError::message("project.busy", "This project is owned by another process")
    })?;
    project_save::publish_reviewed(&manifest, || {
        let transaction = write_transactions::begin(&manifest, &[])?;
        let Staged {
            builder,
            files,
            identities,
            sources,
            ..
        } = reviewed(&manifest, operations, id)?;
        // An associated-spec rename can reuse a file and remove its predecessor.
        if !allow_delete
            && builder
                .staged_changes()
                .iter()
                .any(|change| change.before_exists && !change.after_exists)
        {
            return Err(AppError::message(
                "external.denied",
                "Removing a file from the reviewed change set requires --allow-delete",
            ));
        }
        let current = io::try_claim_project(builder.root())?;
        if !current
            .as_ref()
            .is_some_and(|value| Arc::ptr_eq(&owner, value))
        {
            return Err(AppError::message(
                "plan.stale",
                "Project ownership changed during preparation",
            ));
        }
        if cancelled.load(Ordering::Acquire) {
            return Err(AppError::message(
                "plan.cancelled",
                "Cancelled before publication",
            ));
        }
        if let Some(confirm) = confirm {
            confirm(builder.staged_changes())?;
            // Restaging verified the sources. Only desktop approval introduced
            // a wait in which even a non-target input could have changed.
            project_save::verify_plan_sources(session, &sources)?;
        }
        project::current_project_manifest(session)?;
        if cancelled.load(Ordering::Acquire) {
            return Err(AppError::message(
                "plan.cancelled",
                "Cancelled before publication",
            ));
        }
        let mut written = WriteResult::from_changes(builder.apply()?);
        written.identity_changes = identities;
        let committed = transaction.commit(written, "应用外部修改")?;
        // Deliver the committed state to all windows even if the independent disk read fails.
        let receipt = io::retry_committed(&manifest.mod_root, CommittedStage::Receipt, || {
            let report = verify_files(&manifest.mod_root, &files)?;
            Ok(
                json!({"planId":id,"committed":true,"verified":report["verified"],"mismatches":report["mismatches"],"files":files}),
            )
        });
        Ok((committed, receipt))
    })?
}

pub(crate) fn deploy(input: &JavaDeploy, cancelled: &AtomicBool) -> AppResult<Value> {
    let manifest = project::current_project_manifest(&input.session_id)?;
    let root = Path::new(&manifest.mod_root);
    let _owner = io::try_claim_project(root)?.ok_or_else(|| {
        AppError::message("project.busy", "This project is open in another process")
    })?;
    project_save::publish_reviewed(&manifest, || {
        let transaction = write_transactions::begin(input, &input.base_versions)?;
        if cancelled.load(Ordering::Acquire) {
            return Err(AppError::message(
                "plan.cancelled",
                "Cancelled before deployment",
            ));
        }
        let target = FsRootBoundary::new(root, "deployment root")?
            .resolve_relative(&input.target, "deployment target")?;
        ensure_owner(root, &target)?;
        let written = deployment::write(input)?;
        if written.changes.is_empty() {
            // The transaction captured the reviewed target. Verify against a fresh handle
            // without recording another deployment or marking a receipt failure as committed.
            let (_, bytes) = io::read_authorized_bytes(&target)?;
            let hash = digest(&bytes);
            let files = [File {
                path: io::forward_slash_relative_path(root, &target),
                old_path: None,
                directory: false,
                before_hash: Some(hash.clone()),
                after_hash: Some(hash),
            }];
            let report = verify_files(&manifest.mod_root, &files)?;
            let receipt = json!({
                "target":input.target, "files":files, "unchanged":true, "committed":false,
                "verified":report["verified"], "mismatches":report["mismatches"]
            });
            return Ok((written, Ok(receipt)));
        }
        let committed = transaction.commit(written, DEPLOY_LABEL)?;
        let receipt = io::retry_committed(&manifest.mod_root, CommittedStage::Receipt, || {
            let files = committed
                .changes
                .iter()
                .map(|change| File::from_change(root, change))
                .collect::<AppResult<Vec<_>>>()?;
            let report = verify_files(&manifest.mod_root, &files)?;
            Ok(
                json!({"target":input.target,"files":files,"unchanged":false,"committed":true,"verified":report["verified"],"mismatches":report["mismatches"]}),
            )
        });
        Ok((committed, receipt))
    })?
}

pub(crate) fn verify(session: &str, input: &Value) -> AppResult<Value> {
    let manifest = project::current_project_manifest(session)?;
    // Serde also accepts positional sequences for structs, and Option treats
    // explicit null like an omitted key. Receipts allow only named file fields.
    let items = input["files"]
        .as_array()
        .ok_or_else(|| invalid("Expected files array"))?;
    let files = items
        .iter()
        .map(|item| {
            if !item.is_object()
                || item
                    .get("oldPath")
                    .is_some_and(|path| path.as_str().is_none_or(str::is_empty))
            {
                return Err(invalid(
                    "Each file must be an object; omit oldPath unless it is a nonempty string",
                ));
            }
            serde_json::from_value::<File>(item.clone()).map_err(|err| invalid(err.to_string()))
        })
        .collect::<AppResult<Vec<_>>>()?;
    verify_files(&manifest.mod_root, &files)
}

fn verify_files(root: &str, files: &[File]) -> AppResult<Value> {
    if !(1..=LIMIT * 8).contains(&files.len()) {
        return Err(invalid(
            "Expected the file list returned with one reviewed plan",
        ));
    }
    io::reset_write_reads(root);
    let boundary = FsRootBoundary::new(Path::new(root), "project root")?;
    let reader = FileReadBatch::default();
    let mut mismatches = Vec::new();
    let mut paths = BTreeSet::new();
    let mut check = |name: &str, expected: Option<&str>, file: &File| -> AppResult<()> {
        if !paths.insert(windows_path_key(name))
            || expected.is_some_and(|value| {
                value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return Err(invalid(
                "Expected distinct relative paths and SHA-256 digests",
            ));
        }
        let path = boundary.resolve_relative(name, "verified file")?;
        let actual = if path.try_exists()? {
            if path.is_dir() != file.directory {
                mismatches.push(json!({"path":name,"expected":expected,"actualType":if path.is_dir(){"directory"}else{"file"}}));
                return Ok(());
            }
            // A Windows lookup succeeds under either spelling of a case-only rename.
            if file.old_path.is_some()
                && expected.is_some()
                && path.file_name() != Path::new(name).file_name()
            {
                let actual = io::forward_slash_relative_path(boundary.root(), &path);
                mismatches.push(json!({"path":name,"expected":expected,"actualPath":actual}));
                return Ok(());
            }
            Some(reader.review_digest(&path, file.directory)?)
        } else {
            None
        };
        if actual != expected.map(str::to_ascii_lowercase) {
            mismatches.push(json!({"path":name,"expected":expected,"actual":actual}));
        }
        Ok(())
    };
    for file in files {
        if file
            .before_hash
            .as_deref()
            .is_some_and(|value| value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(invalid("Expected SHA-256 beforeHash or null"));
        }
        if let Some(name) = file.old_path.as_ref()
            && windows_path_key(name) != windows_path_key(&file.path)
        {
            check(name, None, file)?;
        }
        check(&file.path, file.after_hash.as_deref(), file)?;
    }
    Ok(json!({"verified":mismatches.is_empty(),"checked":files.len(),"mismatches":mismatches}))
}
