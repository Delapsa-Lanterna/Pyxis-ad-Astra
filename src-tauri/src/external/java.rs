use super::catalog::object;
use super::{Access, Capability, Operation, Options, Runtime};
use crate::errors::AppResult;
use crate::services::change_plan;
use crate::services::java_analysis::headless as analysis;
use crate::services::java_project::headless as project;
use serde_json::{Value, json};
use std::path::Path;

#[derive(Clone, Copy)]
pub(super) enum JavaTool {
    Status,
    Diagnostics,
    Symbols,
    Definition,
    References,
    Build,
    DeployPreview,
    Deploy,
}

pub(super) fn entries(options: &Options) -> Vec<Capability> {
    let text = json!({"type":"string","minLength":1});
    let source = object(json!({"path":text}), &["path"]);
    let cursor = object(
        json!({"path":text,"offset":{"type":"integer","minimum":0,"maximum":2147483647,"description":"Zero-based UTF-16 offset"}}),
        &["path", "offset"],
    );
    let tool = |name, description, operation, access, schema| Capability {
        name,
        description,
        access,
        schema,
        operation: Operation::Java(operation),
    };
    let mut tools = vec![
        tool(
            "java_status",
            "Inspect the local Java project, installed dependencies, build configuration and artifacts.",
            JavaTool::Status,
            Access::Read,
            object(json!({}), &[]),
        ),
        tool(
            "java_diagnostics",
            "Get JDT diagnostics for the project or a particular saved source. Requires --java.",
            JavaTool::Diagnostics,
            Access::Read,
            object(json!({"path":text}), &[]),
        ),
        tool(
            "java_symbols",
            "Read Java declarations in one saved file. Requires --java.",
            JavaTool::Symbols,
            Access::Read,
            source,
        ),
        tool(
            "java_definition",
            "Resolve a Java binding in a saved source with JDT.",
            JavaTool::Definition,
            Access::Read,
            cursor.clone(),
        ),
        tool(
            "java_references",
            "Find references to the Java binding at a saved source location.",
            JavaTool::References,
            Access::Read,
            cursor,
        ),
        tool(
            "java_deploy_preview",
            "Review a registered build artifact, its destination and both versions.",
            JavaTool::DeployPreview,
            Access::Read,
            object(
                json!({"artifactId":text,"target":text}),
                &["artifactId", "target"],
            ),
        ),
    ];
    let confirm = json!({"type":"boolean","const":true});
    if options.build {
        tools.push(tool("java_build","Run the explicitly confirmed project build with the authorized JDK.",JavaTool::Build,Access::Apply,
            object(json!({"configuration":text,"tasks":{"type":"array","items":text,"uniqueItems":true},"confirm":confirm}),&["configuration","confirm"])));
    }
    if options.deploy {
        tools.push(tool("java_deploy","Deploy one reviewed build to the confirmed target after rechecking both versions.",JavaTool::Deploy,Access::Apply,
            object(json!({"artifactId":text,"target":text,"sourceFingerprint":text,"targetFingerprint":{"type":["string","null"]},"confirm":confirm}),&["artifactId","target","sourceFingerprint","targetFingerprint","confirm"])));
    }
    tools
}

pub(super) fn execute_java(
    runtime: &mut Runtime,
    tool: JavaTool,
    input: &Value,
) -> AppResult<Value> {
    let session = runtime.session()?.session_id.clone();
    if !runtime.java_ready {
        let config =
            project::configuration_directory(runtime.options.config.as_deref(), &runtime.sessions)?;
        project::initialize(&config, runtime.options.java.as_deref().map(Path::new))?;
        analysis::initialize(&config)?;
        runtime.java_ready = true;
    }
    match tool {
        JavaTool::Status => {
            let mut status = project::status(&session, input)?;
            status["analysis"] = analysis::dependency_status()?;
            Ok(status)
        }
        JavaTool::Diagnostics => analysis::diagnostics(&session, input),
        JavaTool::Symbols => analysis::symbols(&session, input),
        JavaTool::Definition => analysis::definition(&session, input),
        JavaTool::References => analysis::references(&session, input),
        JavaTool::Build => project::build(&session, input, &runtime.cancelled),
        JavaTool::DeployPreview => project::preview_deploy(&session, input),
        JavaTool::Deploy => {
            let request = project::prepare_deploy(&session, input)?;
            change_plan::deploy(&request, &runtime.cancelled)
        }
    }
}

pub(super) fn shutdown() -> AppResult<()> {
    analysis::shutdown()
}
