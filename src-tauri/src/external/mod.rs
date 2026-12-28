//! One process has one immutable project grant. Both protocols discover and execute the same operations.
use crate::errors::{AppError, AppResult};
use crate::models::ProjectManifest;
use crate::models::write_recovery::{RecoveryConfirmation, RecoveryQuery};
use crate::services;
use crate::services::change_plan::Confirmation;
use crate::services::code_editor::headless;
#[cfg(windows)]
use crate::services::project_session::DesktopProject;
use crate::services::write_recovery::RecoveryRoot;
use crate::services::{
    ReferenceIndex, change_plan, misc_config, project, project_session, project_sync,
};
use java::JavaTool;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::env;
use std::fmt::{Display, Error, Formatter};
use std::iter;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

mod catalog;
mod cli;
#[cfg(windows)]
mod desktop;
pub(crate) mod entry;
mod java;
mod mcp;
mod output;
#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;

const MAX_REQUEST: u64 = 8 * 1024 * 1024;
// Keep room for a continuation, RPC metadata and the desktop forwarder. A
// reviewed path and member may need more space than an ordinary cursor.
const CONTINUATION_BYTES: usize = MAX_REQUEST as usize - 4096;
const INSPECTION_OVERHEAD: usize = 1024;
const VERSION: &str = env!("CARGO_PKG_VERSION");
const ENVIRONMENT: &str = "  --project DIR       Authorized Mod directory (recovery can inspect a pending write without mod_info.json)
  --context MODE      standalone (default) | desktop (open editors' saved state and sources)
  --game DIR          Optional Starsector installation for Core
  --reference DIR     Ordered reference Mod (repeatable)
  --position N        Number of references before this Mod (default: all)
  --access LEVEL      read | propose (default) | apply
  --java FILE         Explicit Java 17+ java.exe for analysis and builds
  --config-root DIR   Private Java configuration (defaults to the application directory)
  --allow-delete      Permit confirmed deletions with apply access
  --allow-replace     Permit confirmed replacements and overrides with apply access
  --allow-build       Expose confirmed Java builds with apply access
  --allow-deploy      Expose confirmed Java deployments with apply access";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "lowercase")]
enum Access {
    Read,
    #[default]
    Propose,
    Apply,
}

impl Access {
    fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Propose => "propose",
            Self::Apply => "apply",
        }
    }
}

#[derive(Default)]
struct Options {
    access: Access,
    desktop: bool,
    delete: bool,
    replace: bool,
    java: Option<String>,
    config: Option<String>,
    build: bool,
    deploy: bool,
    project: Option<String>,
    game: Option<String>,
    references: Vec<String>,
    order: Option<usize>,
    json: bool,
    stdin: bool,
    input: Option<String>,
    help: bool,
    version: bool,
    words: Vec<String>,
}

fn argument(message: impl Into<String>) -> AppError {
    AppError::message("external.arguments", message)
}

impl Options {
    fn parse(mut args: impl Iterator<Item = String>) -> AppResult<Self> {
        let mut options = Self::default();
        let mut seen = BTreeSet::new();
        while let Some(arg) = args.next() {
            if !arg.starts_with('-') {
                options.words.push(arg);
                continue;
            }
            if arg != "--reference" && !seen.insert(arg.clone()) {
                return Err(argument(format!("Repeated option: {arg}")));
            }
            let mut value = || {
                args.next()
                    .filter(|v| !v.trim().is_empty() && !v.starts_with('-'))
                    .ok_or_else(|| argument(format!("Expected a value for {arg}")))
            };
            match arg.as_str() {
                "--help" | "-h" => options.help = true,
                "--version" | "-V" => options.version = true,
                "--json" => options.json = true,
                "--stdin" => options.stdin = true,
                "--input" => options.input = Some(value()?),
                "--project" => options.project = Some(value()?),
                "--game" => options.game = Some(value()?),
                "--reference" => options.references.push(value()?),
                "--position" => {
                    options.order = Some(
                        value()?
                            .parse()
                            .map_err(|_| argument("Invalid project position"))?,
                    )
                }
                "--context" => {
                    options.desktop = match value()?.as_str() {
                        "standalone" => false,
                        "desktop" => true,
                        _ => return Err(argument("Expected standalone or desktop")),
                    }
                }
                "--java" => options.java = Some(value()?),
                "--config-root" => options.config = Some(value()?),
                "--allow-delete" => options.delete = true,
                "--allow-replace" => options.replace = true,
                "--allow-build" => options.build = true,
                "--allow-deploy" => options.deploy = true,
                "--access" => {
                    options.access = match value()?.as_str() {
                        "read" => Access::Read,
                        "propose" => Access::Propose,
                        "apply" => Access::Apply,
                        _ => return Err(argument("Expected read, propose or apply")),
                    }
                }
                _ => return Err(argument(format!("Unknown option: {arg}"))),
            }
        }
        if options.desktop
            && (options.game.is_some()
                || options.order.is_some()
                || !options.references.is_empty()
                || options.config.is_some()
                || options.java.is_some()
                || options.deploy
                || options.build)
        {
            return Err(argument(
                "Desktop context uses the open project's sources. Select standalone for a separate game, references or Java environment.",
            ));
        }
        if (options.delete || options.replace || options.build || options.deploy)
            && options.access != Access::Apply
        {
            return Err(argument("Additional write grants require --access apply"));
        }
        if options.order.is_some_and(|i| i > options.references.len()) {
            return Err(argument(
                "Position must be between 0 and the number of references",
            ));
        }
        if options.input.is_some() && options.stdin {
            return Err(argument("Choose either --stdin or --input"));
        }
        // Resolve explicit launch paths once. The original project boundary still checks each root.
        for root in options
            .project
            .iter_mut()
            .chain(&mut options.game)
            .chain(&mut options.references)
            .chain(&mut options.config)
            .chain(&mut options.java)
        {
            let path = Path::new(root);
            if path.is_relative() {
                *root = env::current_dir()?
                    .join(path)
                    .to_string_lossy()
                    .into_owned();
            }
        }
        Ok(options)
    }
}

struct Runtime {
    options: Options,
    #[cfg(windows)]
    desktop_project: DesktopProject,
    persistent: bool,
    java_ready: bool,
    sessions: Vec<ProjectManifest>,
    recovery: Option<RecoveryRoot>,
    reference_index: ReferenceIndex,
    reviews: VecDeque<(String, Vec<Value>)>,
    cancelled: Arc<AtomicBool>,
}

impl Runtime {
    fn new(options: Options, persistent: bool) -> Self {
        Self {
            options,
            #[cfg(windows)]
            desktop_project: DesktopProject::default(),
            persistent,
            java_ready: false,
            sessions: Vec::new(),
            recovery: None,
            reference_index: ReferenceIndex::default(),
            reviews: VecDeque::new(),
            cancelled: Arc::default(),
        }
    }

    fn submitted(&mut self, input: &Value, consume: bool) -> AppResult<Value> {
        let id = input["planId"]
            .as_str()
            .filter(|id| {
                id.len() == 64
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .ok_or_else(|| argument("Expected a planId from change_plan"))?;
        let index = self.reviews.iter().position(|(key, _)| key == id);
        let mut request = input.clone();
        if !request
            .as_object()
            .expect("checked object")
            .contains_key("operations")
        {
            let index = index.ok_or_else(|| {
                AppError::message(
                    "plan.unknown",
                    "Plan unavailable. Supply the reviewed operations or request a fresh plan.",
                )
            })?;
            request["operations"] = Value::Array(self.reviews[index].1.clone());
        }
        // Reading successive review pages must not consume the one-use publication.
        if consume && let Some(index) = index {
            self.reviews.remove(index);
        }
        Ok(request)
    }

    fn remember(&mut self, input: &Value, report: &Value) {
        if self.persistent {
            let id = report["planId"].as_str().expect("review digest");
            self.reviews.retain(|(key, _)| key != id);
            if self.reviews.len() == 8 {
                self.reviews.pop_front();
            }
            self.reviews.push_back((
                id.to_owned(),
                input["operations"]
                    .as_array()
                    .expect("accepted operations")
                    .clone(),
            ));
        }
    }

    fn recovery_root(&mut self) -> AppResult<&RecoveryRoot> {
        let path = self
            .options
            .project
            .as_deref()
            .ok_or_else(|| argument("--project is required"))?;
        // A broken descriptor may prevent a normal session from opening. Pin this grant
        // independently and reject a replacement even if the captured path still parses.
        let capture = self
            .recovery
            .is_none()
            .then(|| RecoveryRoot::external(path));
        if let Some(current) = self.sessions.first() {
            project::ensure_project_session_mod_root(&current.session_id, path)?;
        }
        if let Some(root) = capture {
            self.recovery = Some(root?);
        }
        Ok(self.recovery.as_ref().expect("bound recovery grant"))
    }

    fn session(&mut self) -> AppResult<&ProjectManifest> {
        if self.sessions.is_empty() {
            let open = self.open();
            if let Err(error) = open {
                self.close().map_err(|cleanup| {
                    AppError::context(format!("{error}; release failed"), cleanup)
                })?;
                return Err(error);
            }
        }
        self.sessions[0] = project::current_project_manifest(&self.sessions[0].session_id)?;
        Ok(&self.sessions[0])
    }

    fn open(&mut self) -> AppResult<()> {
        let input = &self.options;
        let path = input
            .project
            .as_deref()
            .ok_or_else(|| argument("--project is required"))?;
        if let Some(root) = &self.recovery {
            root.ensure_current(path)?;
        }
        let game = input
            .game
            .as_deref()
            .map(|root| project::resolve_game_mods_directory(Path::new(root)).map(|pair| pair.0))
            .transpose()?;
        let mut roots = BTreeSet::new();
        if let Some(root) = game.as_deref() {
            let core = project::core_dir(&root.to_string_lossy())?;
            if core.exists() {
                roots.insert(core);
            }
        }
        if self.persistent {
            project_sync::configure_source_watch(true)?;
        }
        for item in iter::once(path).chain(input.references.iter().map(String::as_str)) {
            let root = project_session::external_mod_root(item)?;
            if roots
                .iter()
                .any(|known| root.starts_with(known) || known.starts_with(&root))
            {
                return Err(AppError::message(
                    "project.overlap",
                    "The project, its reference directories and Core must have distinct non-overlapping roots",
                ));
            }
            roots.insert(root.clone());
            let session =
                project_sync::open_external_session(&root, game.as_deref(), self.persistent)?;
            self.sessions.push(session);
        }
        if let Some(root) = &self.recovery {
            // A replacement while registering sources cannot become the new grant.
            root.ensure_current(path)?;
        }
        if self.sessions.len() > 1 {
            let ids: Vec<_> = self.sessions[1..]
                .iter()
                .map(|s| s.session_id.clone())
                .collect();
            let mut order = ids.clone();
            order.insert(
                input.order.unwrap_or(ids.len()),
                self.sessions[0].session_id.clone(),
            );
            project::set_reference_order(order)?;
            project::set_reference_sources(&ids)?;
        }
        Ok(())
    }

    fn close(&mut self) -> AppResult<()> {
        self.reference_index = ReferenceIndex::default();
        let mut errors = Vec::new();
        if self.java_ready
            && let Err(error) = java::shutdown()
        {
            errors.push(error.to_string());
        }
        for session in self.sessions.drain(..).rev() {
            if let Err(error) = project_sync::release_project_session(&session.session_id) {
                errors.push(error.to_string());
            }
        }
        if self.persistent {
            project_sync::configure_source_watch(false)?;
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(AppError::message("external.release", errors.join("; ")))
        }
    }
}

#[derive(Clone, Copy)]
enum Operation {
    Java(JavaTool),
    Plan,
    PlanDetail,
    Apply,
    Verify,
    RecoveryStatus,
    RecoveryAcknowledge,
    List,
    ReadFile,
    TextSearch,
    Evaluate,
    CompareVariants,
    Schema,
    Validate,
    Source,
    References,
    Impact,
    Asset,
    AssetReferences,
    Config,
    Inspect,
    Search,
    Get,
    Compare,
}

#[cfg(windows)]
impl Operation {
    fn is_recovery(self) -> bool {
        matches!(self, Self::RecoveryStatus | Self::RecoveryAcknowledge)
    }
}

struct Capability {
    name: &'static str,
    description: &'static str,
    schema: Value,
    access: Access,
    operation: Operation,
}

impl Capability {
    fn command(&self) -> String {
        self.name.replace('_', " ")
    }
}

fn capabilities(options: &Options, persistent: bool) -> Vec<Capability> {
    catalog::entries(persistent)
        .into_iter()
        .chain(java::entries(options))
        .filter(|c| {
            c.access <= options.access
                && !(options.desktop && matches!(c.operation, Operation::Java(_)))
        })
        .collect()
}

#[derive(Serialize)]
#[serde(transparent)]
struct Failure(Value);

impl<E: Into<AppError>> From<E> for Failure {
    fn from(error: E) -> Self {
        let error: AppError = error.into();
        Self(json!(error))
    }
}

impl Display for Failure {
    fn fmt(&self, out: &mut Formatter<'_>) -> Result<(), Error> {
        out.write_str(
            self.0["message"]
                .as_str()
                .unwrap_or("External operation failed"),
        )
    }
}

/// Keep precise field and line diagnostics, using scope names for launch-time directories.
fn scope_error(value: &mut Value, roots: &[(String, &str)]) {
    match value {
        Value::Object(fields) => {
            for (name, field) in fields {
                if !matches!(name.as_str(), "code" | "committedStage") {
                    scope_error(field, roots);
                }
            }
        }
        Value::Array(list) => {
            for item in list {
                scope_error(item, roots);
            }
        }
        Value::String(text) => {
            for (path, label) in roots {
                if !Path::new(path).is_absolute() {
                    continue;
                }
                let native = path.replace('/', r"\");
                let native = native.strip_prefix(r"\\?\").unwrap_or(&native);
                for prefix in [
                    format!(r"\\?\{native}"),
                    native.to_owned(),
                    native.replace('\\', "/"),
                ] {
                    *text = text.replace(&prefix, label);
                }
            }
        }
        _ => {}
    }
}

fn execute(runtime: &mut Runtime, tool: &Capability, input: &Value) -> Result<Value, Failure> {
    dispatch_request(runtime, tool, input).map_err(|mut failure| {
        let options = &runtime.options;
        let mut roots = Vec::new();
        for project in &runtime.sessions {
            roots.push((project.mod_root.clone(), "<project>"));
            if let Some(game) = project.starsector_root.as_ref() {
                roots.push((game.clone(), "<game>"));
            }
        }
        for (path, label) in [
            (&options.project, "<project>"),
            (&options.game, "<game>"),
            (&options.config, "<configuration>"),
            (&options.java, "<java>"),
        ] {
            if let Some(path) = path {
                roots.push((path.clone(), label));
            }
        }
        roots.extend(
            options
                .references
                .iter()
                .map(|path| (path.clone(), "<reference>")),
        );
        roots.sort_by_key(|(name, _)| Reverse(name.len()));
        if matches!(tool.operation, Operation::Apply) && failure.0["committedStage"].is_string() {
            failure.0["planId"] = input["planId"].clone();
            failure.0["committed"] = json!(true);
            failure.0["recovery"] = json!("change_verify");
        }
        scope_error(&mut failure.0, &roots);
        failure
    })
}

fn dispatch_request(
    runtime: &mut Runtime,
    tool: &Capability,
    input: &Value,
) -> Result<Value, Failure> {
    let bytes = check(runtime, tool, input)?;
    let request;
    let input = if matches!(tool.operation, Operation::PlanDetail | Operation::Apply) {
        request = runtime.submitted(input, matches!(tool.operation, Operation::Apply))?;
        &request
    } else {
        input
    };
    if tool.access == Access::Apply && runtime.cancelled.load(Ordering::Acquire) {
        return Err(
            AppError::message("plan.cancelled", "Request cancelled before dispatch").into(),
        );
    }
    if matches!(tool.operation, Operation::Apply) {
        check_write_grant(&runtime.options, input)?;
    }
    let mut result = if runtime.options.desktop && !matches!(tool.operation, Operation::Schema) {
        #[cfg(windows)]
        {
            desktop::forward(runtime, tool, input)?
        }
        #[cfg(not(windows))]
        {
            return Err(argument("The desktop context requires Windows").into());
        }
    } else {
        execute_local(runtime, tool, input, None)?
    };
    if matches!(tool.operation, Operation::Java(JavaTool::Build))
        && matches!(
            result["phase"].as_str(),
            Some("failed" | "offlineFailed" | "cancelled")
        )
    {
        return Err(Failure(json!({
            "code":"java_project.build_failed",
            "message":"The build did not complete successfully. Any listed artifacts belong to the last registered build.",
            "details":result
        })));
    }
    if matches!(tool.operation, Operation::Plan) {
        let paths = result["summary"]["inspectionPathBytes"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| argument("Missing inspection budget. Use the same executable for the desktop and external commands."))?;
        let limit = CONTINUATION_BYTES
            .min((MAX_REQUEST as usize - INSPECTION_OVERHEAD).saturating_sub(paths));
        check_plan_bytes(bytes, limit)?;
        result["budget"] = json!({"maxRequestBytes":MAX_REQUEST,"maxOperationsBytes":limit,"operationsBytes":bytes,"remainingBytes":limit-bytes});
        runtime.remember(input, &result);
    }
    Ok(result)
}

fn check_write_grant(options: &Options, input: &Value) -> AppResult<()> {
    let operations = input["operations"]
        .as_array()
        .ok_or_else(|| argument("Expected reviewed operations"))?;
    for op in operations {
        let name = op["operation"].as_str().unwrap_or("");
        if !options.delete
            && (matches!(name, "delete" | "file_delete")
                || op["deleteTarget"] == true
                || op["associated"] == "delete")
        {
            return Err(AppError::message(
                "external.denied",
                "Confirmed deletion requires --allow-delete",
            ));
        }
        if !options.replace
            && (name == "text_replace"
                || op["allowReplace"] == true
                || op["allowOverwrite"] == true)
        {
            return Err(AppError::message(
                "external.denied",
                "Confirmed replacement requires --allow-replace",
            ));
        }
    }
    Ok(())
}

fn check(runtime: &Runtime, tool: &Capability, input: &Value) -> AppResult<usize> {
    if runtime.options.access < tool.access {
        return Err(AppError::message(
            "external.denied",
            "Operation exceeds the launch grant",
        ));
    }
    let object = input
        .as_object()
        .ok_or_else(|| argument("Expected a JSON object"))?;
    for key in object.keys() {
        if tool.schema["properties"].get(key).is_none() {
            return Err(argument(format!("Unknown parameter: {key}")));
        }
    }
    for key in tool.schema["required"]
        .as_array()
        .expect("tool requirements")
    {
        let key = key.as_str().expect("field key");
        if !object.contains_key(key) {
            return Err(argument(format!("Missing required parameter: {key}")));
        }
    }
    let bytes = if let Some(operations) = object.get("operations") {
        serde_json::to_vec(operations)?.len()
    } else {
        0
    };
    check_plan_bytes(bytes, CONTINUATION_BYTES)?;
    if !matches!(tool.operation, Operation::PlanDetail)
        && let Some(marker) = ["cursor", "offset"]
            .into_iter()
            .find(|key| tool.schema["properties"].get(*key).is_some())
    {
        let query = object
            .iter()
            .filter(|(key, _)| *key != marker)
            .collect::<BTreeMap<_, _>>();
        let size = serde_json::to_vec(&query)?.len();
        if size > CONTINUATION_BYTES {
            return Err(argument(format!(
                "The query without {marker} requires {size} compact UTF-8 bytes. Reduce it to {CONTINUATION_BYTES} bytes to allow subsequent pages."
            )));
        }
    }
    Ok(bytes)
}

fn check_plan_bytes(bytes: usize, limit: usize) -> AppResult<()> {
    if bytes > limit {
        return Err(AppError::message(
            "external.plan_too_large",
            format!(
                "The operations require {bytes} compact UTF-8 bytes, exceeding the {limit}-byte limit. Reduce the plan by at least {} bytes to allow an independent handoff.",
                bytes - limit
            ),
        ));
    }
    Ok(())
}

fn execute_local(
    runtime: &mut Runtime,
    tool: &Capability,
    input: &Value,
    confirm: Confirmation<'_>,
) -> AppResult<Value> {
    let mut session = || {
        runtime
            .session()
            .map(|manifest| manifest.session_id.clone())
    };
    let result = match tool.operation {
        Operation::Java(action) => java::execute_java(runtime, action, input)?,
        Operation::List => headless::list(&session()?, input)?,
        Operation::ReadFile => headless::read(&session()?, input)?,
        Operation::TextSearch => headless::search(&session()?, input)?,
        Operation::Schema => services::describe_schema(input)?,
        Operation::Verify => change_plan::verify(&session()?, input)?,
        Operation::RecoveryStatus => {
            let query: RecoveryQuery = serde_json::from_value(input.clone())
                .map_err(|error| argument(error.to_string()))?;
            serde_json::to_value(runtime.recovery_root()?.status(&query)?)?
        }
        Operation::RecoveryAcknowledge => {
            let approval: RecoveryConfirmation = serde_json::from_value(input.clone())
                .map_err(|error| argument(error.to_string()))?;
            let cancelled = Arc::clone(&runtime.cancelled);
            let result = runtime.recovery_root()?.acknowledge(approval, || {
                if let Some(confirm) = confirm {
                    confirm(&[])?;
                }
                if cancelled.load(Ordering::Acquire) {
                    return Err(AppError::message(
                        "plan.cancelled",
                        "Request cancelled before acknowledging the review",
                    ));
                }
                Ok(())
            })?;
            serde_json::to_value(result)?
        }
        Operation::Plan | Operation::PlanDetail | Operation::Apply => {
            let operations = input["operations"]
                .as_array()
                .ok_or_else(|| argument("Expected operations array"))?;
            if matches!(tool.operation, Operation::Plan) {
                change_plan::review(&session()?, operations)?
            } else if matches!(tool.operation, Operation::PlanDetail) {
                change_plan::inspect(&session()?, operations, input)?
            } else {
                let id = input["planId"]
                    .as_str()
                    .ok_or_else(|| argument("Invalid review ID"))?;
                change_plan::apply(
                    &session()?,
                    operations,
                    id,
                    &runtime.cancelled,
                    runtime.options.delete,
                    confirm,
                )?
            }
        }
        Operation::Evaluate => services::evaluate_variant(&session()?, input)?,
        Operation::CompareVariants => services::compare_variants(&session()?, input)?,
        Operation::Validate => services::validate_records(&session()?, input)?,
        Operation::Source => services::explain_source(&session()?, input)?,
        Operation::References => {
            let id = session()?;
            runtime.reference_index.find(&id, input)?
        }
        Operation::Impact => {
            let id = session()?;
            runtime.reference_index.impact(&id, input)?
        }
        Operation::Config => misc_config::inspect_configuration(&session()?, input)?,
        Operation::Asset => services::inspect_asset(&session()?, input)?,
        Operation::AssetReferences => services::asset_references(&session()?, input)?,
        Operation::Inspect => {
            let current = project::current_project_manifest(&session()?)?;
            let references = runtime.sessions[1..].iter().map(|source|{
                let item=project::current_project_manifest(&source.session_id)?;
                Ok(json!({"modRoot":item.mod_root,"modId":item.mod_info.as_ref().and_then(|info|info.get("id"))}))
            }).collect::<AppResult<Vec<_>>>()?;
            json!({
                "modId":current.mod_info.as_ref().and_then(|info|info.get("id")),
                "modRoot":current.mod_root, "gameRoot":current.starsector_root,
                "coreAvailable":current.core_available, "references":references,
                "position":runtime.options.order.unwrap_or(references.len()),
                "context":if runtime.options.desktop{"desktop"}else{"standalone"},"content":"saved",
                "access":runtime.options.access.name(),"entities":current.entity_summaries,
                "tables":current.table_entity_summaries, "warnings":current.warnings,
                "recordKinds":services::record_kinds().collect::<Vec<_>>(),
                "version":VERSION
            })
        }
        Operation::Search => services::search_records(&session()?, input)?,
        Operation::Get => services::get_records(&session()?, input)?,
        Operation::Compare => services::compare_records(&session()?, input)?,
    };
    Ok(result)
}
