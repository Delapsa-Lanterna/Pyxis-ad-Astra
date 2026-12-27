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
    let inspect = matches!(
        tool,
        JavaTool::Status
            | JavaTool::Diagnostics
            | JavaTool::Symbols
            | JavaTool::Definition
            | JavaTool::References
    );
    if !runtime.java_ready || inspect {
        let config =
            project::configuration_directory(runtime.options.config.as_deref(), &runtime.sessions)?;
        if !runtime.java_ready {
            project::initialize(&config, runtime.options.java.as_deref().map(Path::new))?;
            runtime.java_ready = true;
        }
        if inspect {
            analysis::initialize(&config)?;
        }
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

#[cfg(test)]
mod tests {
    use super::{JavaTool, Options, Runtime, execute_java};
    use crate::services::project::test_support::project_workspace;
    use crate::test_support;
    use serde_json::json;
    use std::fs;

    #[test]
    fn broken_analysis_metadata_does_not_block_project_status_or_deployment_checks() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("external_java_metadata");
        let config = work.join("config");
        let root = work.join("mod");
        let game = work.join("game");
        fs::create_dir_all(config.join("java-analysis")).unwrap();
        let settings = config.join("java-analysis/dependencies.json");
        fs::write(&settings, "{").unwrap();
        fs::create_dir_all(game.join("starsector-core")).unwrap();
        fs::create_dir(game.join("mods")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/Entry.java"), "class Entry {}").unwrap();
        fs::write(
            root.join("mod_info.json"),
            r#"{"id":"fixture","jars":["jars/result.jar"]}"#,
        )
        .unwrap();
        let mut runtime = Runtime::new(
            Options {
                project: Some(root.to_string_lossy().into_owned()),
                game: Some(game.to_string_lossy().into_owned()),
                config: Some(config.to_string_lossy().into_owned()),
                ..Default::default()
            },
            false,
        );
        let inspect = json!({"artifactId":"123:0","target":"jars/result.jar"});
        let error = execute_java(&mut runtime, JavaTool::DeployPreview, &inspect).unwrap_err();
        assert_eq!(error.code(), "java_project.artifact");
        let status = execute_java(&mut runtime, JavaTool::Status, &json!({})).unwrap();
        assert_eq!(status["sourceCount"], 1);
        assert_eq!(status["analysis"]["installation"], "damaged");
        assert_eq!(
            status["analysis"]["error"]["code"],
            "java_analysis.dependencies_damaged"
        );
        assert_eq!(status["analysis"]["instances"], 0);
        assert!(!status.to_string().contains("external_java_metadata"));
        let input = json!({"configuration":status["configuration"], "confirm":true});
        let failure = execute_java(&mut runtime, JavaTool::Build, &input).unwrap_err();
        assert_eq!(failure.code(), "java_project.java_required");
        runtime.close().unwrap();
        assert_eq!(fs::read(&settings).unwrap(), b"{");
        assert_eq!(
            fs::read_dir(config.join("java-analysis")).unwrap().count(),
            1
        );
        work.close().unwrap();
    }
}
