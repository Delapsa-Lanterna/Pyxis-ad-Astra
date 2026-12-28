use super::headless::{self, Selection};
use super::{JavaProject, unavailable};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::java_project::JavaArtifact;
use crate::models::java_project::JavaProjectSettings;
use crate::models::windows_path_key;
use crate::services::project;
use crate::services::system_open;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

pub(super) fn is_jar(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("jar"))
}

fn jar_target(value: &str) -> bool {
    is_jar(Path::new(value))
        && value
            .split(['/', '\\'])
            .all(|part| !part.is_empty() && !io::invalid_windows_name(part))
}

pub(super) fn resolve_jar(root: &FsRootBoundary, value: &str) -> AppResult<PathBuf> {
    let invalid = || {
        AppError::message(
            "java_project.deploy_target",
            "请选择项目内以 .jar 结尾的相对路径",
        )
        .at_path(value)
    };
    if !jar_target(value) {
        return Err(invalid());
    }
    let path = root.resolve_relative(value, "Deploy target")?;
    // An 8.3 alias can truncate a longer extension to .jar. Check the resolved name as well.
    if !is_jar(&path) {
        return Err(invalid());
    }
    Ok(path)
}

pub(super) fn primary_jar(settings: &JavaProjectSettings, game_jars: &[String]) -> Option<String> {
    settings
        .primary_jar
        .clone()
        .or_else(|| (game_jars.len() == 1).then(|| game_jars[0].clone()))
        .filter(|value| jar_target(value))
}
pub(super) fn deploy_targets(settings: &JavaProjectSettings, game_jars: &[String]) -> Vec<String> {
    let mut targets = Vec::new();
    for path in game_jars.iter().chain(settings.primary_jar.iter()) {
        if jar_target(path)
            && !targets
                .iter()
                .any(|target: &String| windows_path_key(target) == windows_path_key(path))
        {
            targets.push(path.clone());
        }
    }
    targets
}
pub(super) fn read_artifact(entry: &JavaProject, id: &str) -> AppResult<(JavaArtifact, Vec<u8>)> {
    let scope = match headless::selection()? {
        Selection::Desktop => None,
        Selection::Launch(_) => Some(project::current_project_manifest(&entry.session)?.mod_root),
    };
    let missing = || AppError::message("java_project.artifact", "构建产物已变化，请重新选择");
    let state = entry.state.lock().map_err(unavailable)?;
    let build = state.stored.build.as_ref().ok_or_else(missing)?;
    let artifact = build
        .artifacts
        .iter()
        .find(|item| item.id == id)
        .ok_or_else(missing)?;
    if let Some(root) = scope {
        let configuration = entry
            .file
            .parent()
            .expect("project configuration directory");
        headless::check_artifact(configuration, &root, build, artifact)?;
    }
    let artifact = artifact.clone();
    drop(state);
    let (version, bytes) = io::read_versioned_bytes(Path::new(&artifact.path))?;
    if version.fingerprint.as_ref() != Some(&artifact.fingerprint) {
        return Err(AppError::message(
            "java_project.artifact_changed",
            "构建产物已被修改，请重新构建或选择其他产物",
        ));
    }
    Ok((artifact, bytes))
}
pub(super) fn locate(entry: &JavaProject, id: &str) -> AppResult<()> {
    system_open::open_path(Path::new(&read_artifact(entry, id)?.0.path))
}

pub(super) fn task_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())
}

pub(super) fn release(entry: &JavaProject, id: &str) -> AppResult<()> {
    // The previous identity is restored from disk and must designate one owned directory.
    if !task_id(id) {
        return Err(AppError::message(
            "java_project.artifact",
            "Invalid build directory identity",
        ));
    }
    let directory = entry
        .file
        .parent()
        .expect("project configuration directory")
        .join(format!("build-{id}"));
    if directory.is_dir()
        && let Err(error) = fs::remove_dir_all(&directory)
    {
        diagnostics::fault(
            "java_project.artifact_cleanup_failed",
            error,
            json!({"sessionId":entry.session,"artifactId":id,"path":directory}),
        );
    }
    Ok(())
}
