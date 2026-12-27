use super::JavaProject;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::java_project::{
    GradleModel, JavaBuildResult, JavaProjectSettings, JavaTaskResult,
};
use crate::models::{FileVersion, ProjectManifest, windows_path_key};
use hex::encode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{MAIN_SEPARATOR_STR, Path, PathBuf};
use walkdir::WalkDir;

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct StoredProject {
    pub settings: JavaProjectSettings,
    pub model: Option<GradleModel>,
    pub fingerprint: String,
    pub build: Option<JavaBuildResult>,
    pub build_versions: Vec<FileVersion>,
    pub build_configuration: String,
    pub last_task: Option<JavaTaskResult>,
}
pub(super) fn paths(root: &str, values: &[String]) -> AppResult<Vec<String>> {
    let boundary = FsRootBoundary::new(Path::new(root), "Java project")?;
    values
        .iter()
        .map(|value| {
            let path = Path::new(value);
            let path = if path.is_absolute() {
                boundary.resolve_absolute(path, "Project input")?
            } else {
                boundary.resolve_relative(value, "Project input")?
            };
            Ok(io::forward_slash_path(&path))
        })
        .collect()
}
// Windows verbatim paths require native separators after the wire path round trip.
pub(super) fn native_path(value: &str) -> PathBuf {
    PathBuf::from(value.replace('/', MAIN_SEPARATOR_STR))
}

pub(super) fn walk_project(root: &str) -> WalkDir {
    WalkDir::new(native_path(root)).follow_links(false)
}

pub(super) fn build_files(root: &str) -> AppResult<Vec<String>> {
    walk_project(root)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || !entry.file_type().is_dir()
                || !excluded_directory(&entry.file_name().to_string_lossy())
        })
        .filter_map(|entry| match entry {
            Ok(entry)
                if entry.file_type().is_file()
                    && is_build_file(&entry.file_name().to_string_lossy()) =>
            {
                Some(Ok(io::forward_slash_path(entry.path())))
            }
            Ok(_) => None,
            Err(error) => Some(Err(AppError::message(
                "java_project.directory",
                error.to_string(),
            ))),
        })
        .collect()
}
fn excluded_directory(name: &str) -> bool {
    [
        "build", ".gradle", ".git", "src", "data", "graphics", "sounds", "jars",
    ]
    .contains(&name.to_ascii_lowercase().as_str())
}
fn is_build_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let name = lower.as_str();
    name.ends_with(".gradle")
        || name.ends_with(".gradle.kts")
        || name.ends_with(".properties")
        || name.ends_with(".toml")
        || name == "gradlew.bat"
        || name == "gradle-wrapper.jar"
}
pub(super) fn build_directory(relative: &Path) -> bool {
    !relative
        .iter()
        .any(|part| excluded_directory(&part.to_string_lossy()))
}
pub(super) fn build_path(relative: &Path) -> bool {
    relative
        .file_name()
        .is_some_and(|name| is_build_file(&name.to_string_lossy()))
        && relative.parent().is_none_or(build_directory)
}
pub(super) fn fingerprint(
    manifest: &ProjectManifest,
    java: &Option<String>,
    settings: &JavaProjectSettings,
    files: &[String],
) -> AppResult<String> {
    Ok(fingerprints(manifest, java, settings, files, false)?.remove(0))
}

// Compare old desktop and wire spellings with the same bytes as the current identity.
pub(super) fn fingerprints(
    manifest: &ProjectManifest,
    java: &Option<String>,
    settings: &JavaProjectSettings,
    files: &[String],
    saved: bool,
) -> AppResult<Vec<String>> {
    let mut paths = vec![java.as_deref().map(windows_path_key)];
    if saved && let Some(path) = java {
        for variant in [path.replace('/', r"\"), path.replace('\\', "/")] {
            if paths.iter().flatten().all(|current| current != &variant) {
                paths.push(Some(variant));
            }
        }
    }
    let mut hashes = Vec::with_capacity(paths.len());
    for path in paths {
        let mut hash = Sha256::new();
        hash.update(serde_json::to_vec(&(path, settings, &manifest.mod_info))?);
        hashes.push(hash);
    }
    for file in files {
        let bytes = fs::read(file)?;
        for hash in &mut hashes {
            hash.update(file.as_bytes());
            hash.update(&bytes);
        }
    }
    Ok(hashes
        .into_iter()
        .map(|hash| encode(hash.finalize()))
        .collect())
}
pub(super) fn persist(entry: &JavaProject, stored: &StoredProject) -> AppResult<String> {
    fs::create_dir_all(entry.file.parent().expect("configuration file parent"))?;
    let text = serde_json::to_string_pretty(stored)?;
    let version = io::sha256_digest(text.as_bytes());
    io::publish_config_file(&entry.file, text)?;
    Ok(version)
}
