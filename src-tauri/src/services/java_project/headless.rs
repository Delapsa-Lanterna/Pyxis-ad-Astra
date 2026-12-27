//! Project operations for a process with one launch-time Java selection and project grant.
use super::tasks::{self, Task};
use super::{
    artifacts, deployment, describe, entry, execute, initialize as initialize_project, unavailable,
};
use crate::app_data_dir;
use crate::errors::{AppError, AppResult, ErrorDiagnostic};
use crate::io::{self, FsRootBoundary};
use crate::models::java_project::{
    JavaArtifact, JavaBuildMode, JavaBuildResult, JavaDeploy, JavaDeployPreview, JavaDeploySource,
    JavaProjectAction, JavaProjectOperation, JavaProjectSnapshot,
};
use crate::models::{ProjectManifest, windows_path_key};
use crate::services::project;
use pyxis_java_analysis::java_path;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;

#[cfg(test)]
#[path = "headless_tests.rs"]
mod tests;

/// The private configuration directory cannot be a project input or publication target.
pub(crate) fn configuration_directory(
    directory: Option<&str>,
    sources: &[ProjectManifest],
) -> AppResult<PathBuf> {
    let path = app_data_dir::external_directory(directory)?;
    let config = io::canonical_path(&path, "Java configuration")?;
    let config_key = windows_path_key(&config.to_string_lossy());
    let private = Path::new(&config_key);
    for source in sources {
        for root in [
            Some(source.mod_root.as_str()),
            source.starsector_root.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            let key = windows_path_key(root);
            let path = Path::new(&key);
            if private.starts_with(path) || path.starts_with(private) {
                return Err(AppError::message(
                    "java_project.config_scope",
                    "Java configuration must be separate from the game and project roots",
                ));
            }
        }
    }
    Ok(config)
}

// An explicit launch without Java is distinct from a desktop process using settings.
#[derive(Clone)]
pub(super) enum Selection {
    Desktop,
    Launch(Option<String>),
}

static JAVA: Mutex<Selection> = Mutex::new(Selection::Desktop);

pub(super) fn selection() -> AppResult<Selection> {
    Ok(JAVA.lock().map_err(unavailable)?.clone())
}

/// Returns only the executable explicitly selected for this process. The game root
/// authorizes access to game data and its standard library, never process execution.
pub(crate) fn java_executable() -> AppResult<PathBuf> {
    if let Selection::Launch(Some(path)) = selection()? {
        let path = io::canonical_path(Path::new(&path), "Java executable")?;
        if path.is_file() {
            return Ok(path);
        }
    }
    Err(AppError::message(
        "java_project.java_required",
        "Select a Java 17 or newer java.exe when launching this process",
    ))
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("java_project.invalid_request", message)
}

/// Registers only the configuration directory and explicit Java selection. Never runs a
/// project tool, creates configuration files or discovers an executable inside a Mod.
pub(crate) fn initialize(config_root: &Path, java: Option<&Path>) -> AppResult<()> {
    let selected = java
        .map(|path| {
            let path = io::canonical_path(path, "Java executable")?;
            if !path
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("java.exe"))
            {
                return Err(invalid("Select the Java 17 or newer java.exe at launch"));
            }
            Ok(io::forward_slash_path(&java_path(&path)))
        })
        .transpose()?;
    initialize_project(config_root)?;
    *JAVA.lock().map_err(unavailable)? = Selection::Launch(selected);
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Build {
    configuration: String,
    #[serde(default)]
    tasks: Vec<String>,
    confirm: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preview {
    artifact_id: String,
    target: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    artifact_id: String,
    target: String,
    source_fingerprint: String,
    // Null confirms that no file existed. An omitted field is never consent to create one.
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    target_fingerprint: Option<String>,
    confirm: bool,
}

fn decode<'a, T: Deserialize<'a>>(input: &'a Value) -> AppResult<T> {
    if !input.is_object() {
        return Err(invalid("Expected named Java project arguments"));
    }
    T::deserialize(input).map_err(|error| invalid(error.to_string()))
}

/// Compiler diagnostics use native Java paths while snapshots use persisted wire paths.
/// Compare the Windows identity but keep the original case of the relative components.
pub(crate) fn relative(root: &str, value: &str) -> Option<String> {
    let path = Path::new(value);
    if !path.is_absolute() {
        return io::validate_safe_relative_path(path, "Project input")
            .ok()
            .map(io::forward_slash_path);
    }
    io::validate_safe_absolute_path(path, "Project input").ok()?;
    let key = windows_path_key(value);
    let suffix = Path::new(&key).strip_prefix(windows_path_key(root)).ok()?;
    let skip = path
        .components()
        .count()
        .checked_sub(suffix.components().count())?;
    Some(io::forward_slash_path(
        &path.components().skip(skip).collect::<PathBuf>(),
    ))
}

fn diagnostic(error: Option<&ErrorDiagnostic>) -> Value {
    error.map_or(
        Value::Null,
        |error| json!({"code":error.code,"message":error.message}),
    )
}

// Only a confirmed build returns its own log tail. Keep the diagnostic preceding a path,
// including when javac rejected a private @file before reporting any source locations.
fn task_output(output: &str) -> String {
    let mut result = String::with_capacity(output.len());
    for line in output.lines() {
        let path = line.match_indices(['/', '\\']).find(|(index, separator)| {
            *separator == "\\"
                || *index == 0
                || line[..*index].ends_with([':', ' ', '\t', '\'', '"', '=', '(', '/'])
        });
        if let Some((index, _)) = path {
            let prefix = &line[..index];
            if let Some(end) = prefix.rfind([' ', '\t']) {
                result.push_str(&prefix[..=end]);
            }
            result.push_str("<path>");
        } else {
            result.push_str(line);
        }
        result.push('\n');
    }
    result
}

fn artifact_info(artifact: &JavaArtifact) -> Value {
    json!({"id":artifact.id,"name":Path::new(&artifact.path).file_name().map(|name|name.to_string_lossy()),
        "bytes":artifact.bytes,"fingerprint":artifact.fingerprint,
        "jar":artifacts::is_jar(Path::new(&artifact.path))})
}

// The private configuration, JVM path, absolute task log and raw compiler output remain
// owned by the tool. Only locations inside the granted project are addressable here.
fn report(snapshot: &JavaProjectSnapshot) -> Value {
    let root = &snapshot.mod_root;
    let paths = |items: &[String]| {
        items
            .iter()
            .filter_map(|path| relative(root, path))
            .collect::<Vec<_>>()
    };
    let task = &snapshot.task_result;
    let java = snapshot.java_path.as_deref().map(Path::new);
    let jdk = java.and_then(Path::parent).is_some_and(|bin| {
        ["java.exe", "javac.exe", "jar.exe"]
            .iter()
            .all(|name| bin.join(name).is_file())
    });
    let locations = snapshot
        .locations
        .iter()
        .filter_map(|item| {
            let path = relative(root, &item.path)?;
            Some(json!({"path":path,"line":item.line,"column":item.column,"message":item.message}))
        })
        .collect::<Vec<_>>();
    let build = snapshot.build.as_ref().map(|build| json!({
        "id":build.id,"mode":build.mode,"inputsChanged":build.inputs_changed,"milliseconds":build.milliseconds,
        "artifacts":build.artifacts.iter().map(artifact_info).collect::<Vec<_>>()
    }));
    json!({
        "mode":snapshot.mode,"target":snapshot.target,"configuration":snapshot.configuration,
        "javaConfigured":java.is_some(),"javaAvailable":java.is_some_and(Path::is_file),"jdkAvailable":jdk,
        "sourceCount":snapshot.source_count,"sources":paths(&snapshot.sources),
        "libraries":paths(&snapshot.libraries),"libraryCount":snapshot.libraries.len(),
        "missing":paths(&snapshot.missing),"primaryJar":snapshot.primary_jar,"deployTargets":snapshot.deploy_targets,
        "tasks":snapshot.tasks,"selectedProject":snapshot.selected_project,"stale":snapshot.stale,
        "gradleAvailable":snapshot.gradle.is_some(),"gradleError":diagnostic(snapshot.gradle_error.as_ref()),
        "configurationError":diagnostic(snapshot.configuration_error.as_ref()),"active":snapshot.active,
        "phase":task.phase,"exitCode":task.exit_code,"error":diagnostic(task.error.as_ref()),
        "milliseconds":task.milliseconds,"locations":locations,"build":build
    })
}

/// Describes the accepted local project and its last task without executing any build command.
pub(crate) fn status(session: &str, input: &Value) -> AppResult<Value> {
    if !input
        .as_object()
        .is_some_and(|properties| properties.is_empty())
    {
        return Err(invalid("Java project status takes no parameters"));
    }
    let current = execute(session, session, JavaProjectAction::Refresh)?;
    Ok(report(&current))
}

/// Runs only the confirmed configuration and registered tasks, with downloads disabled.
/// Task failures retain the desktop task phase, diagnostics and last successful artifact.
pub(crate) fn build(session: &str, input: &Value, cancelled: &AtomicBool) -> AppResult<Value> {
    let request: Build = decode(input)?;
    if !request.confirm || request.configuration.is_empty() {
        return Err(invalid(
            "Confirm the exact project configuration before building",
        ));
    }
    // Only external writers take this lease. Hold it across configuration reload,
    // child process completion, artifact retirement and task record publication.
    let manifest = project::current_project_manifest(session)?;
    let _owner = io::try_claim_project(Path::new(&manifest.mod_root))?.ok_or_else(|| {
        AppError::message("project.busy", "This project is owned by another process")
    })?;
    let project = entry(session)?;
    let task = Task::external(&project, cancelled);
    task.check()?;
    let current = describe(&project, false)?;
    let mut selected = BTreeSet::new();
    match current.mode.as_str() {
        "manual" if request.tasks.is_empty() => {}
        "gradle"
            if !request.tasks.is_empty()
                && request.tasks.iter().all(|name| {
                    selected.insert(name)
                        && name.starts_with(':')
                        && name
                            .chars()
                            .all(|c| c.is_alphanumeric() || ":_-.".contains(c))
                        && current.tasks.iter().any(|task| task.path == *name)
                }) => {}
        _ => {
            return Err(invalid(
                "Select only registered Gradle tasks or omit tasks for a manual build",
            ));
        }
    }
    java_executable()?;
    let result = tasks::operate(
        task,
        session,
        &JavaProjectOperation::Build {
            tasks: request.tasks,
            arguments: Vec::new(),
            online: false,
        },
        Some(&request.configuration),
    )?;
    let mut response = report(&result);
    response["output"] = json!(task_output(&result.output));
    Ok(response)
}

/// Validates both the persisted build identity and its physical scope before reading a
/// deployable JAR. The caller cannot supply an artifact path, even after a process restart.
pub(super) fn check_artifact(
    configuration: &Path,
    root: &str,
    build: &JavaBuildResult,
    artifact: &JavaArtifact,
) -> AppResult<()> {
    let invalid_artifact = || {
        AppError::message(
            "java_project.artifact",
            "The selected JAR is outside the successful build",
        )
    };
    if !artifacts::task_id(&build.id)
        || !build.artifacts.iter().enumerate().any(|(index, item)| {
            item.id == artifact.id && artifact.id == format!("{}:{index}", build.id)
        })
    {
        return Err(invalid_artifact());
    }
    let path = Path::new(&artifact.path);
    if !artifacts::is_jar(path) || !path.is_absolute() {
        return Err(invalid_artifact());
    }
    let owned = match build.mode {
        JavaBuildMode::Manual => configuration.join(format!("build-{}", build.id)),
        JavaBuildMode::Gradle => PathBuf::from(root),
    };
    let boundary = FsRootBoundary::new(&owned, "Java build output")?;
    let source = boundary.resolve_absolute(path, "Java artifact")?;
    if !artifacts::is_jar(&source)
        || (build.mode == JavaBuildMode::Manual && source.parent() != Some(boundary.root()))
    {
        return Err(invalid_artifact());
    }
    Ok(())
}

fn preview(session: &str, id: String, target: &str) -> AppResult<JavaDeployPreview> {
    if id.is_empty() {
        return Err(invalid(
            "Expected an artifact from the last successful build",
        ));
    }
    let result = deployment::preview_for_session(session, JavaDeploySource::Build(id), target)?;
    if windows_path_key(&result.source.path)
        == windows_path_key(&result.request.base_versions[0].path)
    {
        return Err(invalid(
            "The build artifact already occupies the deployment target",
        ));
    }
    Ok(result)
}

/// Returns source and target identities for review, without creating a destination or a write.
pub(crate) fn preview_deploy(session: &str, input: &Value) -> AppResult<Value> {
    let request: Preview = decode(input)?;
    let result = preview(session, request.artifact_id, &request.target)?;
    Ok(json!({
        "artifactId":result.source.id,"target":request.target,"exists":result.exists,
        "declared":result.declared,"sourceBytes":result.source.bytes,"targetBytes":result.target_bytes,
        "sourceFingerprint":result.source.fingerprint,"targetFingerprint":result.request.base_versions[0].fingerprint
    }))
}

/// Produces one versioned deployment for the owning project's save queue. Rejects a stale
/// preview before queuing; the normal transaction verifies the source and target again.
pub(crate) fn prepare_deploy(session: &str, input: &Value) -> AppResult<JavaDeploy> {
    let approval: Approval = decode(input)?;
    if !approval.confirm {
        return Err(invalid("Confirm the deployment preview before submitting"));
    }
    let result = preview(session, approval.artifact_id, &approval.target)?;
    if result.source.fingerprint != approval.source_fingerprint
        || result.request.base_versions[0].fingerprint != approval.target_fingerprint
    {
        return Err(AppError::message(
            "write.version_conflict",
            "Deployment inputs changed. Review a fresh preview.",
        ));
    }
    Ok(result.request)
}
