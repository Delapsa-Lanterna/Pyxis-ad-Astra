use super::{
    definition, dependency_status, diagnostics, initialize, locate, references, shutdown, symbols,
};
use crate::services::java_analysis::initialize_at;
use crate::services::java_project::headless;
use crate::services::project;
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
use crate::test_support;
use serde_json::json;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::slice;

const SOURCE: &str =
    "class Entry { String label = \"🌠\"; int run() { return Library.answer(); } }";

fn fixture(work: &Path) -> String {
    let root = work.join("Mod 中文");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(root.join("data")).unwrap();
    fs::create_dir_all(work.join("game/starsector-core")).unwrap();
    fs::create_dir_all(work.join("game/jre/lib")).unwrap();
    fs::write(root.join("mod_info.json"), r#"{"id":"fixture"}"#).unwrap();
    fs::write(root.join("src/Entry.java"), SOURCE).unwrap();
    fs::write(root.join("data/Other.java"), "class Other {}").unwrap();
    project::open_reader_session(&root, Some(&work.join("game")))
        .unwrap()
        .session_id
}

#[test]
fn archive_declarations_identify_the_unit_and_version_without_a_host_path() {
    for (prefix, kind) in [("classes", "decompiled"), ("sources-875", "attached")] {
        let id = format!("jar:file:///D:/private/library.jar!/digest/{prefix}/api/Entry.java");
        let item = locate(&[], &id, json!({})).unwrap();
        assert_eq!(item["source"], "archive");
        assert_eq!(item["path"], "api/Entry.java");
        assert_eq!(item["archiveKind"], kind);
        assert_eq!(item["archiveVersion"], format!("digest/{prefix}"));
        assert!(!item.to_string().contains("private"));
    }
    for id in [
        "jar:file:///D:/outside.jar",
        "jar:file:///D:/a.jar!/v/classes/../outside.java",
    ] {
        assert!(locate(&[], id, json!({})).is_err());
    }
}

#[test]
fn missing_dependencies_do_not_trigger_installation_or_an_unscoped_source_read() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_missing");
    let config = work.join("configuration");
    let java = work.join("jdk/bin/java.exe");
    fs::create_dir_all(java.parent().unwrap()).unwrap();
    fs::write(&java, "not an executable").unwrap();
    let session = fixture(&work);
    headless::initialize(&config, Some(&java)).unwrap();
    initialize(&config).unwrap();
    let status = dependency_status().unwrap();
    assert_eq!(status["installation"], "missing");
    assert_eq!(status["instances"], 0);
    for path in [
        "../escape.java",
        "jar:foo",
        "data/Other.java",
        "src/Unknown.java",
        "src/Entry.java:stream",
        "mod_info.json",
    ] {
        let error = symbols(&session, &json!({"path":path})).unwrap_err();
        assert_ne!(error.code(), "java_analysis.dependencies_missing", "{path}");
    }
    for invalid in [
        json!({}),
        json!({"path":"src/Entry.java","offset":-1}),
        json!({"path":"src/Entry.java","offset":u32::MAX}),
        json!({"path":"src/Entry.java","offset":0,"source":"class Other {}"}),
        json!({"path":"src/Entry.java","offset":0,"purpose":"assist"}),
    ] {
        assert_eq!(
            definition(&session, &invalid).unwrap_err().code(),
            "java_analysis.invalid_request"
        );
        assert_eq!(
            references(&session, &invalid).unwrap_err().code(),
            "java_analysis.invalid_request"
        );
    }
    assert_eq!(
        diagnostics(&session, &json!({})).unwrap_err().code(),
        "java_analysis.dependencies_missing"
    );
    assert_eq!(
        symbols(&session, &json!({"path":"src/Entry.java"}))
            .unwrap_err()
            .code(),
        "java_analysis.dependencies_missing"
    );
    assert!(!config.exists());
    shutdown().unwrap();
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
#[ignore = "run in a separate process with JAVA_ANALYSIS_TEST_JAVA and the local verified JDT archive"]
fn live_headless_queries_use_jdt_bindings_utf16_and_fresh_source_versions() {
    let work = project_workspace("java_headless_jdt");
    let config = work.join("config");
    let java = PathBuf::from(env::var_os("JAVA_ANALYSIS_TEST_JAVA").unwrap());
    let session = fixture(&work);
    let home = java.parent().unwrap().parent().unwrap();
    for name in ["lib/jrt-fs.jar", "lib/modules", "release"] {
        fs::copy(home.join(name), work.join("game/jre").join(name)).unwrap();
    }
    let archive =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("target/java-analysis/jdt-dependencies.zip");
    initialize_at(&config).unwrap().import(&archive).unwrap();
    let dependency = work.join("reference");
    fs::create_dir_all(dependency.join("src")).unwrap();
    fs::write(dependency.join("mod_info.json"), r#"{"id":"library"}"#).unwrap();
    let library = "public class Library { public static int answer(){return 42;} }";
    fs::write(dependency.join("src/Library.java"), library).unwrap();
    let other = project::open_reader_session(&dependency, Some(&work.join("game")))
        .unwrap()
        .session_id;
    project::set_reference_sources(slice::from_ref(&other)).unwrap();
    headless::initialize(&config, Some(&java)).unwrap();
    initialize(&config).unwrap();
    assert_eq!(dependency_status().unwrap()["installation"], "installed");
    let entry = work.join("Mod 中文/src/Entry.java");
    fs::write(&entry, b"class Entry {} // invalid:\xff").unwrap();
    for args in [json!({}), json!({}), json!({"path":"src/Entry.java"})] {
        let failure = json!(diagnostics(&session, &args).unwrap_err());
        assert_eq!(failure["code"], "java_analysis.operation_failed");
        assert_eq!(failure["details"]["code"], "engine.invalid_encoding");
        assert_eq!(failure["location"]["path"], "src/Entry.java");
        assert!(!failure.to_string().contains("java_headless_jdt"));
        assert_eq!(dependency_status().unwrap()["instances"], 0);
    }
    fs::write(&entry, SOURCE).unwrap();
    let summary = diagnostics(&session, &json!({})).unwrap();
    assert_eq!(summary["inspectedFiles"], 2, "{summary}");
    assert_eq!(summary["errors"], 0, "{summary}");
    assert_eq!(summary["unresolved"], 0);
    assert_eq!(summary["recovered"], 0);
    assert_eq!(summary["bindingFailures"], json!([]));
    let file = json!({"path":"src/Entry.java"});
    let outline = symbols(&session, &file).unwrap();
    assert!(
        outline["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["name"] == "run")
    );
    let offset = SOURCE
        .split_once("answer")
        .unwrap()
        .0
        .encode_utf16()
        .count();
    let location = json!({"path":"src/Entry.java","offset":offset});
    let target = definition(&session, &location).unwrap();
    assert_eq!(
        target["locations"][0]["path"], "src/Library.java",
        "{target}"
    );
    assert_eq!(target["locations"][0]["modId"], "library");
    assert_eq!(
        target["locations"][0]["range"]["start"],
        library.find("answer").unwrap()
    );
    let calls = references(&session, &location).unwrap();
    assert_eq!(calls["locations"][0]["path"], "src/Entry.java", "{calls}");
    assert_eq!(calls["locations"][0]["range"]["start"], offset);
    assert_eq!(calls["revision"], summary["revision"]);
    assert!(!calls.to_string().contains("java_headless_jdt"));
    assert_eq!(dependency_status().unwrap()["instances"], 1);
    for query in [definition, references] {
        let position = json!({"path":"src/Entry.java","offset":123});
        let failure = json!(query(&session, &position).unwrap_err());
        assert_eq!(failure["details"]["code"], "engine.invalid_offset");
        assert_eq!(failure["details"]["offset"], 123);
        assert_eq!(failure["location"]["path"], "src/Entry.java");
        assert!(!failure.to_string().contains("java_headless_jdt"));
    }
    let constructor = "public class Entry { Entry(int n) {} static Entry make() { return new Entry(1); } public static void run() { make(); } }";
    fs::write(&entry, constructor).unwrap();
    let calls = references(&session, &json!({"path":"src/Entry.java","offset":22})).unwrap();
    assert_eq!(calls["locations"][0]["range"]["start"], 70);
    assert_eq!(calls["locations"][0]["role"], "call");
    let declaration = definition(&session, &json!({"path":"src/Entry.java","offset":71})).unwrap();
    assert_eq!(declaration["locations"][0]["range"]["start"], 21);
    assert_eq!(calls["binding"]["key"], declaration["binding"]["key"]);
    fs::write(&entry, b"class Entry {} // invalid:\xff").unwrap();
    let failure = json!(diagnostics(&session, &file).unwrap_err());
    assert_eq!(failure["details"]["code"], "engine.invalid_encoding");
    assert_eq!(failure["location"]["path"], "src/Entry.java");
    fs::write(&entry, "class Entry { void run(){ unknown(); } }").unwrap();
    let unknown = diagnostics(&session, &json!({})).unwrap();
    assert_eq!(
        unknown["unresolved"].as_u64().unwrap() + unknown["recovered"].as_u64().unwrap(),
        1
    );
    assert_eq!(unknown["bindingFailures"][0]["path"], "src/Entry.java");
    assert_eq!(unknown["bindingFailures"][0]["kind"], "MethodInvocation");
    assert!(!unknown.to_string().contains("java_headless_jdt"));
    fs::write(
        work.join("Mod 中文/src/Entry.java"),
        "class Entry { Missing value; }",
    )
    .unwrap();
    let changed = diagnostics(&session, &file).unwrap();
    assert!(changed["errors"].as_u64().unwrap() > 0, "{changed}");
    assert!(changed["revision"].as_u64().unwrap() > summary["revision"].as_u64().unwrap());
    assert_eq!(changed["diagnostics"][0]["path"], "src/Entry.java");
    release_project_session(&session).unwrap();
    assert_eq!(dependency_status().unwrap()["instances"], 0);
    project::set_reference_sources(&[]).unwrap();
    release_project_session(&other).unwrap();
    shutdown().unwrap();
    assert_eq!(
        fs::read_dir(config.join("java-analysis/workspaces"))
            .unwrap()
            .count(),
        0
    );
    work.close().unwrap();
}
