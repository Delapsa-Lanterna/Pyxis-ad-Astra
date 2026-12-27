//! Window-independent JDT queries use the same project revision and instance owner as the editor.
use super::management::ComponentManagement;
use super::requests::checked_response;
use super::sessions::Launch;
use super::{initialize_at, sessions};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::windows_path_key;
use crate::services::java_project::headless as java_project;
use crate::services::java_project::inputs::{self, JavaInputExtras, JavaInputs};
use crate::services::project;
use pyxis_java_analysis::protocol::{AnalysisResult, Diagnostic};
use pyxis_java_analysis::versions::JDT_VERSION;
use pyxis_java_analysis::{AnalysisRequest, AnalysisRuntime, java_path};
use serde::Deserialize;
use serde_json::{Value, json};
use std::iter;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

#[cfg(test)]
#[path = "headless_tests.rs"]
mod tests;

struct Runtime {
    engine: Arc<AnalysisRuntime>,
    manager: Arc<ComponentManagement>,
}

static ACTIVE: Mutex<Option<Arc<Runtime>>> = Mutex::new(None);

fn state() -> AppResult<MutexGuard<'static, Option<Arc<Runtime>>>> {
    ACTIVE
        .lock()
        .map_err(|_| AppError::message("java_analysis.session_lock", "Java runtime unavailable"))
}

fn active() -> AppResult<Arc<Runtime>> {
    state()?.clone().ok_or_else(|| {
        AppError::message(
            "java_analysis.not_started",
            "Java analysis has not been initialized",
        )
    })
}

/// Registers the private configuration without starting a JVM or modifying dependencies.
pub(crate) fn initialize(config_root: &Path) -> AppResult<()> {
    let mut state = state()?;
    if let Some(runtime) = state.as_ref() {
        return if runtime.engine.paths().root == config_root.join("java-analysis") {
            Ok(())
        } else {
            Err(AppError::message(
                "java_analysis.already_initialized",
                "A different Java configuration is already active",
            ))
        };
    }
    let engine = Arc::new(initialize_at(config_root)?);
    sessions::register_runtime(&engine)?;
    let manager = ComponentManagement::new(Arc::clone(&engine));
    *state = Some(Arc::new(Runtime { engine, manager }));
    Ok(())
}

/// Verifies the pinned desktop inventory without scheduling a download or launching Java.
pub(crate) fn dependency_status() -> AppResult<Value> {
    let current = active()?;
    let (instances, projects) = current.engine.managed_counts()?;
    let mut status = json!({"jdtVersion":JDT_VERSION,
        "dependencySet":current.engine.package().version,"instances":instances,"projects":projects});
    match current.manager.inspect() {
        Ok((installation, _, _)) => status["installation"] = json!(installation),
        Err(error) => {
            let damaged = error.code() == "java_analysis.dependencies_damaged";
            status["installation"] = json!(if damaged { "damaged" } else { "unchecked" });
            status["error"] = json!({
                "code":error.code(),
                "message":if damaged { "Invalid Java analysis dependency directory configuration" } else { "Could not inspect Java analysis dependencies" }
            });
        }
    }
    Ok(status)
}

/// Waits for the owned engine and all its reader threads before relinquishing its workspace.
pub(crate) fn shutdown() -> AppResult<()> {
    let Some(runtime) = state()?.take() else {
        return Ok(());
    };
    let manager = runtime.manager.shutdown();
    let sessions = sessions::stop_owned_analysis(&runtime.engine);
    let engine = runtime.engine.shutdown().map_err(AppError::from);
    manager.and(sessions).and(engine)
}

#[derive(Clone, Copy, PartialEq)]
enum Query {
    Diagnostics,
    Symbols,
    Definition,
    References,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    path: Option<String>,
    offset: Option<u32>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("java_analysis.invalid_request", message)
}

fn request(query: Query, input: &Value) -> AppResult<Request> {
    if !input.is_object()
        || input.get("path").is_some_and(Value::is_null)
        || input.get("offset").is_some_and(Value::is_null)
    {
        return Err(invalid("Expected named Java query arguments"));
    }
    let request = Request::deserialize(input).map_err(|error| invalid(error.to_string()))?;
    if request.path.is_none() && query != Query::Diagnostics {
        return Err(invalid("A project-relative Java source path is required"));
    }
    if matches!(query, Query::Definition | Query::References) != request.offset.is_some() {
        return Err(invalid(
            "Only definition and reference queries require a UTF-16 offset",
        ));
    }
    if request
        .offset
        .is_some_and(|offset| offset > i32::MAX as u32)
    {
        return Err(invalid("The UTF-16 offset exceeds the Java string limit"));
    }
    Ok(request)
}

struct SourceRoot {
    root: PathBuf,
    kind: &'static str,
    mod_id: Option<String>,
}

fn origins(inputs: &JavaInputs) -> AppResult<Vec<SourceRoot>> {
    let mut roots = Vec::new();
    for session in iter::once(&inputs.session_id).chain(&inputs.referenced_sessions) {
        let manifest = project::current_project_manifest(session)?;
        let root = io::canonical_path(Path::new(&manifest.mod_root), "Java project root")?;
        roots.push(SourceRoot {
            root: java_path(&root),
            kind: if session == &inputs.session_id {
                "local"
            } else {
                "reference"
            },
            mod_id: manifest
                .mod_info
                .as_ref()
                .and_then(|info| info["id"].as_str())
                .map(str::to_owned),
        });
    }
    // A reference may be nested below another source. Use its most specific authorization.
    roots.sort_by_key(|root| root.root.components().count());
    roots.reverse();
    Ok(roots)
}

fn locate(roots: &[SourceRoot], file: &str, mut record: Value) -> AppResult<Value> {
    // BinarySources identifies an archive unit by digest and either its sidecar CRC or
    // the decompiled class marker. Keep that identity separate from the source path.
    if let Some(name) = file.strip_prefix("jar:") {
        let invalid_entry = || invalid("Invalid archive declaration from JDT");
        let (_, id) = name.rsplit_once("!/").ok_or_else(invalid_entry)?;
        let (digest, document) = id.split_once('/').ok_or_else(invalid_entry)?;
        let (origin, entry) = document.split_once('/').ok_or_else(invalid_entry)?;
        let kind = match origin {
            "classes" => "decompiled",
            _ if origin.starts_with("sources-") => "attached",
            _ => return Err(invalid_entry()),
        };
        io::validate_safe_relative_path(Path::new(entry), "Archive declaration")?;
        record["source"] = json!("archive");
        record["archiveKind"] = json!(kind);
        record["archiveVersion"] = json!(format!("{digest}/{origin}"));
        record["path"] = json!(entry);
        return Ok(record);
    }
    for source in roots {
        if Path::new(file).is_absolute()
            && let Some(relative) = java_project::relative(&source.root.to_string_lossy(), file)
        {
            record["source"] = json!(source.kind);
            record["modId"] = json!(source.mod_id);
            record["path"] = json!(relative);
            return Ok(record);
        }
    }
    Err(AppError::message(
        "java_analysis.source_scope",
        "JDT returned a source outside this project's authorized roots",
    ))
}

fn scoped_failure(roots: &[SourceRoot], error: AppError) -> AppError {
    if error.java_request().is_none() {
        return error;
    }
    let Some(path) = error
        .location()
        .and_then(|location| location.path.as_deref())
    else {
        return error;
    };
    match locate(roots, path, json!({})) {
        Ok(location) => error.at_path(location["path"].as_str().expect("located Java source")),
        Err(scope) => scope,
    }
}

fn source_path(inputs: &JavaInputs, relative: &str) -> AppResult<String> {
    if !relative.ends_with(".java") || relative.split(['/', '\\']).any(io::invalid_windows_name) {
        return Err(invalid("Expected a project-relative .java file"));
    }
    let boundary = FsRootBoundary::new(Path::new(&inputs.mod_root), "Java project")?;
    let file = java_path(&boundary.resolve_relative(relative, "Java source")?);
    let key = PathBuf::from(windows_path_key(&file.to_string_lossy()));
    if !file.is_file()
        || !inputs
            .sources
            .iter()
            .any(|root| key.starts_with(windows_path_key(root)))
    {
        return Err(AppError::message(
            "java_analysis.source_scope",
            "The Java file must exist inside an active project source root",
        ));
    }
    Ok(io::forward_slash_path(&file))
}

fn problems(roots: &[SourceRoot], items: &[Diagnostic]) -> AppResult<Vec<Value>> {
    items.iter().map(|diagnostic| {
        let file = diagnostic.file.as_deref().ok_or_else(||invalid("Expected a JDT project file"))?;
        locate(roots,file,json!({
            "id":diagnostic.id,"severity":diagnostic.severity,"message":diagnostic.message,
            "line":diagnostic.line,"column":diagnostic.column,"start":diagnostic.start,"end":diagnostic.end,
            "version":diagnostic.version
        }))
    }).collect()
}

fn inspect(session: &str, input: &Value, query: Query) -> AppResult<Value> {
    let request = request(query, input)?;
    let java = java_project::java_executable()?;
    let current = active()?;
    let inputs = inputs::inputs_for_session(session, &JavaInputExtras::default())?;
    let file = request
        .path
        .as_deref()
        .map(|path| source_path(&inputs, path))
        .transpose()?;
    let roots = origins(&inputs)?;
    let sources = inputs.sources.clone();
    let (_, refresh) = sessions::start_project(
        &current.engine,
        &current.manager,
        session,
        &java,
        Launch::External(inputs),
    )
    .map_err(|error| scoped_failure(&roots, error))?;
    let call = |request| {
        checked_response(sessions::request_project(
            &current.engine,
            session,
            request,
        )?)
        .map_err(|error| scoped_failure(&roots, error))
    };
    let project = format!("session:{session}");
    // A persistent client has no editor file list or working copies. JDT reuses the
    // current AST for unchanged files and advances its revision only on real changes.
    if refresh {
        call(AnalysisRequest::RefreshSources {
            id: json!(session),
            project: project.clone(),
            expected_revision: 0,
            paths: sources,
            retained: Vec::new(),
        })?;
    }
    let Some(file) = file else {
        let result = call(AnalysisRequest::Analyze {
            id: json!(session),
            project,
            force_full: false,
        })?;
        let Some(AnalysisResult::Analysis(summary)) = result.result else {
            unreachable!("analyze is checked by the Java protocol");
        };
        let failures = summary
            .binding_failures
            .iter()
            .map(|failure| {
                locate(
                    &roots,
                    &failure.file,
                    json!({"kind":failure.kind, "range":failure.range}),
                )
            })
            .collect::<AppResult<Vec<_>>>()?;
        return Ok(
            json!({"revision":summary.revision,"inspectedFiles":summary.files,"errors":summary.errors,
            "unresolved":summary.unresolved,"recovered":summary.recovered,"bindingFailures":failures,
            "diagnostics":problems(&roots,&summary.diagnostics)?}),
        );
    };
    let purpose = match query {
        Query::Diagnostics | Query::Symbols => "document",
        Query::Definition => "declaration",
        Query::References => "references",
    };
    let result = call(AnalysisRequest::Inspect {
        id: json!(session),
        project,
        revision: 0,
        file,
        source: None,
        offset: request.offset.unwrap_or(0),
        purpose: purpose.into(),
    })?;
    let Some(AnalysisResult::Inspection(result)) = result.result else {
        unreachable!("inspect is checked by the Java protocol");
    };
    let mut output =
        json!({"revision":result.revision,"path":request.path,"version":result.version});
    match query {
        Query::Diagnostics => {
            output["inspectedFiles"] = json!(1);
            output["errors"] = json!(
                result
                    .diagnostics
                    .iter()
                    .filter(|d| d.severity == "error")
                    .count()
            );
            output["diagnostics"] = Value::Array(problems(&roots, &result.diagnostics)?);
        }
        Query::Symbols => output["symbols"] = json!(result.outline),
        Query::Definition | Query::References => {
            output["binding"] = json!(result.binding);
            output["binaryName"] = json!(result.binary_name);
            output["referenceCount"] = json!(result.reference_count);
            output["locations"] = Value::Array(
                result
                    .locations
                    .iter()
                    .map(|location| {
                        locate(
                            &roots,
                            &location.file,
                            json!({"version":location.version,
                    "range":location.range,"line":location.line,"column":location.column,
                    "context":location.context,"sample":location.sample,"role":location.role}),
                        )
                    })
                    .collect::<AppResult<_>>()?,
            );
        }
    }
    Ok(output)
}

/// Checks one active source or all accepted Java roots, reporting versioned JDT diagnostics.
pub(crate) fn diagnostics(session: &str, input: &Value) -> AppResult<Value> {
    inspect(session, input, Query::Diagnostics)
}

/// Returns the selected source's JDT outline and reference counts, rejecting other file kinds.
pub(crate) fn symbols(session: &str, input: &Value) -> AppResult<Value> {
    inspect(session, input, Query::Symbols)
}

/// Resolves a UTF-16 position to a JDT declaration within the accepted project and its libraries.
pub(crate) fn definition(session: &str, input: &Value) -> AppResult<Value> {
    inspect(session, input, Query::Definition)
}

/// Returns the actual uses of the selected binding, excluding the declaration.
pub(crate) fn references(session: &str, input: &Value) -> AppResult<Value> {
    inspect(session, input, Query::References)
}
