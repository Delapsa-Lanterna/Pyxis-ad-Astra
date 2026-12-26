use super::{JavaProject, artifacts, entry, unavailable};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary};
use crate::models::java_project::{
    JavaArtifact, JavaDeploy, JavaDeployPreview, JavaDeploySource, JavaDeployState, JavaPrevious,
};
use crate::models::{FileVersion, WindowIdentity, WriteResult, windows_path_key};
use crate::services::file_history::{file_writes, previous_file};
use crate::services::project;
use serde_json::json;
use std::path::Path;
use std::slice;
use std::sync::Arc;

pub(crate) const DEPLOY_LABEL: &str = "部署 Java 产物";

struct Target {
    project: Arc<JavaProject>,
    session_id: String,
    mod_root: String,
    declared: bool,
    version: FileVersion,
    bytes: u64,
}
fn is_jar(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("jar"))
}

fn resolve(identity: WindowIdentity, target: &str) -> AppResult<Target> {
    let WindowIdentity::CodeEditor {
        session_id,
        mod_root,
    } = identity
    else {
        return Err(AppError::message(
            "java_project.window",
            "Code editor window required",
        ));
    };
    project::ensure_project_session_mod_root(&session_id, &mod_root)?;
    let project = entry(&session_id)?;
    let manifest = project::current_project_manifest(&session_id)?;
    let boundary = FsRootBoundary::new(Path::new(&mod_root), "Deploy root")?;
    let path = boundary.resolve_relative(target, "Deploy target")?;
    let settings = project
        .state
        .lock()
        .map_err(unavailable)?
        .stored
        .settings
        .clone();
    let declared = manifest
        .mod_info
        .as_ref()
        .and_then(|info| info.get("jars"))
        .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
        .transpose()?
        .unwrap_or_default();
    let matches = |candidate: &String| {
        boundary
            .resolve_relative(candidate, "Deploy target")
            .is_ok_and(|candidate| {
                windows_path_key(&candidate.to_string_lossy())
                    == windows_path_key(&path.to_string_lossy())
            })
    };
    let declared = declared.iter().any(matches);
    if !declared && !settings.primary_jar.as_ref().is_some_and(matches) {
        return Err(AppError::message(
            "java_project.deploy_target",
            "请选择主 JAR 或 Mod 信息中的加载目标",
        ));
    }
    let (version, bytes) = if path.try_exists()? {
        if !path.is_file() {
            return Err(
                AppError::message("java_project.deploy_target", "部署目标必须是文件")
                    .at_path(&path),
            );
        }
        let (version, bytes) = io::read_authorized_bytes(&path)?;
        (version, bytes.len() as u64)
    } else {
        (
            FileVersion {
                path: path.to_string_lossy().into_owned(),
                fingerprint: None,
            },
            0,
        )
    };
    Ok(Target {
        project,
        session_id,
        mod_root,
        declared,
        version,
        bytes,
    })
}

pub fn inspect(identity: WindowIdentity, target: &str) -> AppResult<JavaDeployState> {
    let current = resolve(identity, target)?;
    let history = file_writes(&current.mod_root, &current.version.path, DEPLOY_LABEL)?;
    let build = current
        .project
        .state
        .lock()
        .map_err(unavailable)?
        .stored
        .build
        .clone();
    let mut changed_artifacts = Vec::new();
    if let Some(build) = build {
        for artifact in build.artifacts {
            let path = Path::new(&artifact.path);
            if !is_jar(path) {
                continue;
            }
            let version =
                if windows_path_key(&artifact.path) == windows_path_key(&current.version.path) {
                    current.version.clone()
                } else {
                    io::file_version(path)?
                };
            if version.fingerprint.as_ref() != Some(&artifact.fingerprint) {
                changed_artifacts.push(artifact.id);
            }
        }
    }
    Ok(JavaDeployState {
        target: current.version,
        bytes: current.bytes,
        declared: current.declared,
        changed_artifacts,
        history: history.entries,
        previous: history.previous.map(|entry_id| JavaPrevious {
            entry_id,
            revision: history.revision,
        }),
    })
}

fn source(target: &Target, artifact: &JavaDeploySource) -> AppResult<(JavaArtifact, Vec<u8>)> {
    match artifact {
        JavaDeploySource::Build(id) => {
            let (source, bytes) = artifacts::read_artifact(&target.project, id)?;
            if !is_jar(Path::new(&source.path)) {
                return Err(AppError::message(
                    "java_project.jar",
                    "请选择 JAR 产物进行部署",
                ));
            }
            Ok((source, bytes))
        }
        JavaDeploySource::Previous(previous) => {
            let change = previous_file(
                &target.mod_root,
                &target.version.path,
                DEPLOY_LABEL,
                previous.entry_id,
                previous.revision,
            )?;
            if io::version_after_change(&change)?.fingerprint != target.version.fingerprint {
                return Err(changed(target));
            }
            let bytes = io::snapshot_bytes(
                change.before_text.as_deref(),
                change.before_data_base64.as_deref(),
            )?;
            Ok((
                JavaArtifact {
                    id: previous.entry_id.to_string(),
                    path: change.before_path,
                    bytes: bytes.len() as u64,
                    fingerprint: io::fingerprint(&bytes),
                },
                bytes,
            ))
        }
    }
}

fn changed(target: &Target) -> AppError {
    AppError::message("write.version_conflict", "部署目标或内容已变化，请重新确认")
        .at_path(&target.version.path)
}

pub fn preview(
    identity: WindowIdentity,
    artifact: JavaDeploySource,
    target: &str,
) -> AppResult<JavaDeployPreview> {
    let current = resolve(identity, target)?;
    let (source, _) = source(&current, &artifact)?;
    Ok(JavaDeployPreview {
        source,
        exists: current.version.fingerprint.is_some(),
        target_bytes: current.bytes,
        declared: current.declared,
        request: JavaDeploy {
            session_id: current.session_id,
            mod_root: current.mod_root,
            artifact,
            target: target.into(),
            base_versions: vec![current.version],
        },
    })
}
pub fn write(input: &JavaDeploy) -> AppResult<WriteResult> {
    let current = resolve(
        WindowIdentity::CodeEditor {
            session_id: input.session_id.clone(),
            mod_root: input.mod_root.clone(),
        },
        &input.target,
    )?;
    // Explicit approval belongs to this exact target, even when another queued write completed first.
    if input.base_versions.as_slice() != slice::from_ref(&current.version) {
        return Err(changed(&current));
    }
    let (source, bytes) = source(&current, &input.artifact)?;
    let mut changes = FileChangeSetBuilder::new(Path::new(&input.mod_root))?;
    let (text, data) = io::snapshot_content(bytes);
    changes.file(&input.target, text, data)?;
    let result = WriteResult::from_changes(changes.apply()?);
    diagnostics::info("java_project.deployment_written", &json!({"sessionId":input.session_id,"artifactId":source.id,"target":input.target,"bytes":source.bytes,"changes":result.changes.len()}).to_string());
    Ok(result)
}
