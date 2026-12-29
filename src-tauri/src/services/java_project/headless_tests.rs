use super::{
    JAVA, Selection, build, describe, initialize, initialize_project, prepare_deploy,
    preview_deploy, relative, status, task_output,
};
use crate::errors::AppError;
use crate::io::{self, FileChangeSetBuilder};
use crate::models::SaveAction;
use crate::models::java_project::{
    GradleModel, GradleTask, JavaArtifact, JavaBuildMode, JavaBuildResult, JavaProjectAction,
    JavaProjectSettings, JavaTaskPhase, JavaTaskResult,
};
use crate::models::write_recovery::WriteOperation;
use crate::services::java_project::build::stamp;
use crate::services::java_project::configuration::fingerprint;
use crate::services::java_project::environment::selected_java_path;
#[cfg(windows)]
use crate::services::java_project::inputs;
use crate::services::java_project::{artifacts, deployment, entry, execute, persist};
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
use crate::services::{change_plan, file_history, project, project_save};
use crate::test_support;
#[cfg(windows)]
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::thread;

fn fixture(work: &Path) -> PathBuf {
    let root = work.join("Mod 空格");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir(root.join("jars")).unwrap();
    fs::create_dir_all(work.join("game/starsector-core")).unwrap();
    fs::create_dir_all(work.join("game/jre/bin")).unwrap();
    fs::write(work.join("game/jre/bin/java.exe"), "untrusted").unwrap();
    fs::write(
        root.join("mod_info.json"),
        r#"{"id":"sample","jars":["jars/result.jar"]}"#,
    )
    .unwrap();
    fs::write(root.join("src/Entry.java"), "public class Entry {}").unwrap();
    root
}

fn open(root: &Path) -> String {
    project::open_reader_session(root, Some(&root.parent().unwrap().join("game")))
        .unwrap()
        .session_id
}

#[test]
fn a_separate_reader_can_inspect_but_cannot_build_an_owned_project() {
    const PROBE: &str = "PYXIS_TEST_JAVA_CLAIM";
    if let Some(root) = env::var_os(PROBE) {
        let root = Path::new(&root);
        let config = root.parent().unwrap().join("config");
        initialize(&config, None).unwrap();
        let session = open(root);
        let info = status(&session, &json!({})).unwrap();
        let request = json!({"configuration":info["configuration"],"confirm":true});
        let error = build(&session, &request, &AtomicBool::new(false)).unwrap_err();
        assert_eq!(error.code(), "project.busy");
        assert!(!config.exists());
        release_project_session(&session).unwrap();
        return;
    }
    let work = project_workspace("java_owned_project");
    let root = fixture(&work);
    let owner = io::try_claim_project(&root).unwrap().unwrap();
    let current = thread::current();
    let output = Command::new(env::current_exe().unwrap())
        .args(["--exact", current.name().unwrap(), "--nocapture"])
        .env(PROBE, &root)
        .output()
        .unwrap();
    drop(owner);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    work.close().unwrap();
}

#[test]
fn persistent_readers_refresh_saved_settings_and_never_fall_back_on_invalid_configuration() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_saved_settings");
    let root = fixture(&work);
    initialize(&work.join("config"), None).unwrap();
    let session = open(&root);
    let initial = status(&session, &json!({})).unwrap();
    let project = entry(&session).unwrap();
    let mut saved = project.state.lock().unwrap().stored.clone();
    saved.settings.primary_jar = Some("jars/another.jar".into());
    persist(&project, &saved).unwrap();
    let current = status(&session, &json!({})).unwrap();
    assert_eq!(current["primaryJar"], "jars/another.jar");
    assert_ne!(current["configuration"], initial["configuration"]);
    fs::write(&project.file, "{").unwrap();
    assert!(status(&session, &json!({})).is_err());
    let request = json!({"configuration":current["configuration"],"confirm":true});
    assert!(build(&session, &request, &AtomicBool::new(false)).is_err());
    assert_eq!(fs::read_to_string(&project.file).unwrap(), "{");
    fs::remove_file(&project.file).unwrap();
    assert_eq!(status(&session, &json!({})).unwrap(), initial);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn compiler_and_snapshot_paths_share_the_project_identity_and_preserve_file_case() {
    let root = "//?/D:/Mod 中文";
    for file in [
        "d:/mod 中文/src/Entry.java",
        "D:/Mod 中文/src/Entry.java",
        r"\\?\D:\Mod 中文\src\Entry.java",
    ] {
        assert_eq!(relative(root, file).as_deref(), Some("src/Entry.java"));
    }
    for file in [
        "D:/Mod 中文2/src/Entry.java",
        "../outside.jar",
        "D:/Mod 中文/../outside.jar",
        "C:/Mod 中文/src/Entry.java",
    ] {
        assert_eq!(relative(root, file), None);
    }
}

#[cfg(windows)]
#[test]
fn project_source_discovery_rejects_links_before_jdt_can_open_them() {
    let (work, outside, link) = TestWorkspace::junction("java_link", "src/linked");
    fs::write(outside.join("Entry.java"), "class Outside {}").unwrap();
    let source = io::forward_slash_path(&work.join("src"));
    assert_eq!(
        inputs::source_files(&[source]).unwrap_err().code(),
        "path.link_rejected"
    );
    fs::remove_dir(link).unwrap();
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn persistent_queries_recheck_source_roots_after_a_passive_status_read() {
    if test_support::isolated_test() {
        return;
    }
    let (work, outside, link) = TestWorkspace::junction("java_saved_link", "pending");
    fs::write(outside.join("Other.java"), "class Outside {}").unwrap();
    let root = fixture(&work);
    initialize(&work.join("config"), None).unwrap();
    let session = open(&root);
    assert_eq!(status(&session, &json!({})).unwrap()["sourceCount"], 1);
    let linked = root.join("src/linked");
    fs::rename(link, &linked).unwrap();
    let request = inputs::inputs_for_session(&session, &Default::default());
    fs::remove_dir(linked).unwrap();
    assert_eq!(request.unwrap_err().code(), "path.link_rejected");
    let inputs = inputs::inputs_for_session(&session, &Default::default()).unwrap();
    assert_eq!(inputs.sources.len(), 1);
    assert!(!inputs.sources[0].starts_with("//?/"));
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn build_diagnostics_keep_the_compiler_error_without_private_paths() {
    let output = concat!(
        "Exception in thread \"main\" java.nio.file.InvalidPathException: Illegal character [?] in path at index 2: ",
        r"\\?\C:\private\Java 验收\sources.args",
        "\r\nD:/private/Source.java:1: error: cannot find symbol\n",
        r"Task input '\\server\private\classes' is missing",
        "\n  symbol: class Missing\n",
    );
    let diagnostic = task_output(output);
    assert!(diagnostic.contains("InvalidPathException: Illegal character [?]"));
    assert!(diagnostic.contains("symbol: class Missing"));
    assert!(!diagnostic.contains("private"));
}

#[test]
fn canonical_configuration_uses_jdk_compatible_build_and_log_paths() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_config");
    let root = fixture(&work);
    let config = work.join("Java 配置");
    fs::create_dir(&config).unwrap();
    initialize(&fs::canonicalize(&config).unwrap(), None).unwrap();
    let session = open(&root);
    let current = entry(&session).unwrap();
    let directory = current.file.parent().unwrap();
    assert!(!directory.to_string_lossy().starts_with(r"\\?\"));
    fs::create_dir_all(directory).unwrap();
    assert_eq!(
        fs::canonicalize(directory).unwrap(),
        fs::canonicalize(config.join("java-project")).unwrap()
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn status_tracks_manual_classpath_members_order_and_content_across_sessions() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_classpath");
    let root = fixture(&work);
    let config = work.join("config");
    initialize(&config, None).unwrap();
    let session = open(&root);
    let mut references = Vec::new();
    let mut libraries = Vec::new();
    for id in ["alpha", "beta"] {
        let dependency = work.join(id);
        fs::create_dir(&dependency).unwrap();
        fs::write(
            dependency.join("mod_info.json"),
            json!({"id":id,"jars":["lib.jar"]}).to_string(),
        )
        .unwrap();
        let jar = dependency.join("lib.jar");
        fs::write(&jar, id).unwrap();
        references.push(open(&dependency));
        libraries.push(io::forward_slash_path(&jar));
    }
    project::set_reference_sources(&references).unwrap();
    let build_file = config.join("java-project/build-123/result.jar");
    fs::create_dir_all(build_file.parent().unwrap()).unwrap();
    fs::write(&build_file, "success").unwrap();
    let project = entry(&session).unwrap();
    let snapshot = describe(&project, true).unwrap();
    stored_artifact(&session, &build_file);
    {
        let mut state = project.state.lock().unwrap();
        state.stored.build_versions = stamp(&snapshot, &libraries).unwrap();
        state.stored.build_configuration = snapshot.configuration;
        persist(&project, &state.stored).unwrap();
    }
    let record = fs::read(&project.file).unwrap();
    let changed = |session: &str| {
        status(session, &json!({})).unwrap()["build"]["inputsChanged"]
            .as_bool()
            .unwrap()
    };
    assert!(!changed(&session));
    fs::copy(&build_file, root.join("jars/result.jar")).unwrap();
    assert!(!changed(&session));
    let added = work.join("game/starsector-core/api.jar");
    fs::write(&added, "new").unwrap();
    assert!(changed(&session));
    release_project_session(&session).unwrap();
    let session = open(&root);
    assert!(changed(&session));
    fs::remove_file(added).unwrap();
    assert!(!changed(&session));
    project::set_reference_sources(&[references[1].clone(), references[0].clone()]).unwrap();
    assert!(changed(&session));
    project::set_reference_sources(&references).unwrap();
    assert!(!changed(&session));
    fs::remove_file(&libraries[0]).unwrap();
    assert!(changed(&session));
    fs::write(&libraries[0], "other").unwrap();
    assert!(changed(&session));
    fs::write(&libraries[0], "alpha").unwrap();
    assert!(!changed(&session));
    let source = root.join("src/Entry.java");
    fs::write(&source, "public class Entry { int i; }").unwrap();
    assert!(changed(&session));
    assert_eq!(fs::read(&project.file).unwrap(), record);
    project::set_reference_sources(&[]).unwrap();
    for reference in references {
        release_project_session(&reference).unwrap();
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn status_accepts_saved_gradle_fingerprints_for_equivalent_windows_java_paths() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_gradle_fingerprints");
    let root = fixture(&work);
    let config = work.join("config");
    let java = work.join("game/jre/bin/java.exe");
    initialize(&config, Some(&java)).unwrap();
    let session = open(&root);
    let manifest = project::current_project_manifest(&session).unwrap();
    let active = selected_java_path(&session).unwrap().unwrap();
    let current = entry(&session).unwrap();
    let mut saved = current.state.lock().unwrap().stored.clone();
    saved.settings.build_mode = JavaBuildMode::Gradle;
    saved.model = Some(GradleModel::default());
    let mut expected = None;
    for path in [
        active.clone(),
        active.replace('/', r"\"),
        active.to_uppercase(),
    ] {
        let stamp = fingerprint(&manifest, &Some(path), &saved.settings, &[]).unwrap();
        assert_eq!(expected.get_or_insert_with(|| stamp.clone()), &stamp);
    }
    for path in [active.clone(), active.replace('/', r"\")] {
        let bytes = serde_json::to_vec(&(Some(path), &saved.settings, &manifest.mod_info)).unwrap();
        saved.fingerprint = io::sha256_digest(&bytes);
        persist(&current, &saved).unwrap();
        let result = status(&session, &json!({})).unwrap();
        assert_eq!(result["stale"], false);
        assert_eq!(result["configuration"], json!(expected));
    }
    let other = work.join("other/java.exe");
    fs::create_dir(other.parent().unwrap()).unwrap();
    fs::write(&other, "other").unwrap();
    initialize(&config, Some(&other)).unwrap();
    assert_eq!(status(&session, &json!({})).unwrap()["stale"], true);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA, installed Gradle and a private GRADLE_USER_HOME"]
fn live_synced_gradle_model_reopens_with_the_same_jdk_under_headless_path_spelling() {
    let work = project_workspace("java_gradle_reopen");
    let root = fixture(&work);
    let config = work.join("Gradle 配置 🪐");
    let java = PathBuf::from(env::var_os("JAVA_PROJECT_TEST_JAVA").unwrap());
    fs::write(root.join("settings.gradle"), "rootProject.name='sample'").unwrap();
    fs::write(root.join("build.gradle"), "plugins { id 'java' }\nsourceSets.main.java.srcDirs=['src']\njava { sourceCompatibility=JavaVersion.VERSION_17; targetCompatibility=JavaVersion.VERSION_17 }").unwrap();
    initialize_project(&config).unwrap();
    *JAVA.lock().unwrap() = Selection::Launch(Some(java.to_string_lossy().replace('/', r"\")));
    let session = open(&root);
    execute(
        &session,
        "editor",
        JavaProjectAction::Save {
            settings: JavaProjectSettings {
                build_mode: JavaBuildMode::Gradle,
                ..Default::default()
            },
        },
    )
    .unwrap();
    let synced = execute(
        &session,
        "editor",
        JavaProjectAction::Sync { online: false },
    )
    .unwrap();
    assert_eq!(
        synced.task_result.phase,
        JavaTaskPhase::Succeeded,
        "{}",
        synced.output
    );
    assert!(!synced.stale);
    release_project_session(&session).unwrap();
    initialize(&config, Some(&java)).unwrap();
    let session = open(&root);
    let info = status(&session, &json!({})).unwrap();
    assert_eq!(info["stale"], false);
    assert_eq!(info["configuration"], synced.configuration);
    assert_eq!(info["sourceCount"], 1);
    assert!(
        info["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|task| task["path"] == ":jar")
    );
    fs::write(root.join("settings.gradle"), "rootProject.name='changed'").unwrap();
    assert_eq!(status(&session, &json!({})).unwrap()["stale"], true);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn interrupted_project_can_be_read_but_gradle_cannot_run_in_its_directory() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_recovery");
    let root = fixture(&work);
    let config = work.join("config");
    let java = work.join("game/jre/bin/java.exe");
    initialize(&config, Some(&java)).unwrap();
    let session = open(&root);
    let current = entry(&session).unwrap();
    {
        let mut state = current.state.lock().unwrap();
        state.stored.settings.build_mode = JavaBuildMode::Gradle;
        state.stored.model = Some(GradleModel {
            tasks: vec![GradleTask {
                path: ":jar".into(),
                group: None,
                description: None,
            }],
            ..Default::default()
        });
        state.stored.fingerprint = fingerprint(
            &project::current_project_manifest(&session).unwrap(),
            &selected_java_path(&session).unwrap(),
            &state.stored.settings,
            &[],
        )
        .unwrap();
    }
    let lease = io::acquire_root_write_lock(&root).unwrap();
    let failed =
        io::with_project_publication::<()>(root.to_str().unwrap(), WriteOperation::Write, || {
            let mut batch = FileChangeSetBuilder::new(&root)?;
            batch.text_file("sample.txt", Some("committed".into()))?;
            batch.apply()?;
            Err(AppError::message("test.receipt", "receipt failed"))
        });
    assert_eq!(failed.unwrap_err().code(), "test.receipt");
    drop(lease);
    let info = status(&session, &json!({})).unwrap();
    assert_eq!(info["mode"], "gradle");
    assert_eq!(info["tasks"][0]["path"], ":jar");
    assert_eq!(info["stale"], false);
    let configuration = info["configuration"].as_str().unwrap();
    let input = json!({"configuration":configuration,"confirm":true,"tasks":[":jar"]});
    let result = build(&session, &input, &AtomicBool::new(false));
    assert_eq!(result.unwrap_err().code(), "recovery.pending");
    for action in [
        JavaProjectAction::Detect,
        JavaProjectAction::Sync { online: false },
        JavaProjectAction::Build {
            tasks: vec![":jar".into()],
            arguments: Vec::new(),
            configuration: configuration.into(),
            online: false,
        },
    ] {
        let result = execute(&session, "owner", action);
        assert_eq!(result.unwrap_err().code(), "recovery.pending");
    }
    assert_eq!(status(&session, &json!({})).unwrap(), info);
    assert_eq!(fs::read(root.join("sample.txt")).unwrap(), b"committed");
    assert!(!config.exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn registered_gradle_tasks_require_the_saved_task_path_and_explicit_executable() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_tasks");
    let root = fixture(&work);
    initialize(&work.join("config"), None).unwrap();
    let session = open(&root);
    {
        let current = entry(&session).unwrap();
        let mut state = current.state.lock().unwrap();
        state.stored.settings.build_mode = JavaBuildMode::Gradle;
        state.stored.model = Some(GradleModel {
            tasks: vec![GradleTask {
                path: ":project:jar".into(),
                group: None,
                description: None,
            }],
            ..Default::default()
        });
    }
    let info = status(&session, &json!({})).unwrap();
    assert_eq!(info["mode"], "gradle");
    assert_eq!(info["tasks"][0]["path"], ":project:jar");
    let submit = |tasks: Value| {
        build(
            &session,
            &json!({"configuration":info["configuration"],"confirm":true,"tasks":tasks}),
            &AtomicBool::new(false),
        )
        .unwrap_err()
    };
    for tasks in [
        json!([]),
        json!(["jar"]),
        json!([":unknown"]),
        json!([":project:jar", ":project:jar"]),
        json!([":project:jar", "--online"]),
    ] {
        assert_eq!(submit(tasks).code(), "java_project.invalid_request");
    }
    assert_eq!(
        submit(json!([":project:jar"])).code(),
        "java_project.java_required"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn persisted_task_paths_cannot_select_an_unrelated_log_or_cleanup_directory() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_task_paths");
    let config = work.join("config");
    let root = fixture(&work);
    initialize(&config, None).unwrap();
    let session = open(&root);
    let foreign = config.join("other");
    fs::create_dir_all(&foreign).unwrap();
    let log = foreign.join("operation-123.log");
    fs::write(&log, "outside").unwrap();
    {
        let project = entry(&session).unwrap();
        let mut state = project.state.lock().unwrap();
        state.stored.last_task = Some(JavaTaskResult {
            task_id: Some("123".into()),
            log_path: Some(io::forward_slash_path(&log)),
            ..Default::default()
        });
        persist(&project, &state.stored).unwrap();
        assert!(artifacts::release(&project, "123/../../other").is_err());
        assert!(log.exists());
    }
    release_project_session(&session).unwrap();
    let reopened = open(&root);
    assert_eq!(
        status(&reopened, &json!({})).unwrap_err().code(),
        "java_project.task_log"
    );
    release_project_session(&reopened).unwrap();
    work.close().unwrap();
}

#[test]
fn reading_the_project_is_passive_and_a_game_directory_is_not_execution_authority() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_read");
    let config = work.join("config");
    let root = fixture(&work);
    initialize(&config, None).unwrap();
    let session = open(&root);
    let result = status(&session, &json!({})).unwrap();
    assert_eq!(result["mode"], "manual");
    assert_eq!(result["target"], "17");
    assert_eq!(result["sourceCount"], 1);
    assert_eq!(result["sources"], json!(["src"]));
    assert_eq!(result["primaryJar"], "jars/result.jar");
    assert_eq!(result["javaConfigured"], false);
    assert!(!result.to_string().contains("java_headless_read"));
    let configuration = result["configuration"].as_str().unwrap();
    for input in [
        json!({}),
        json!({"configuration":configuration}),
        json!({"configuration":configuration,"confirm":false}),
        json!({"configuration":configuration,"confirm":true,"online":true}),
        json!({"configuration":configuration,"confirm":true,"arguments":["--help"]}),
        json!({"configuration":configuration,"confirm":true,"tasks":[":jar"]}),
        json!({"configuration":configuration,"confirm":true,"java":"java.exe"}),
    ] {
        assert!(
            build(&session, &input, &AtomicBool::new(false)).is_err(),
            "{input}"
        );
    }
    assert_eq!(
        build(
            &session,
            &json!({"configuration":configuration,"confirm":true}),
            &AtomicBool::new(false),
        )
        .unwrap_err()
        .code(),
        "java_project.java_required"
    );
    assert_eq!(
        build(
            &session,
            &json!({"configuration":configuration,"confirm":true}),
            &AtomicBool::new(true),
        )
        .unwrap_err()
        .code(),
        "java_project.cancelled"
    );
    assert!(status(&session, &json!({"path":"outside"})).is_err());
    assert!(!config.exists());
    assert!(!root.join("jars/result.jar").exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

fn stored_artifact(session: &str, path: &Path) {
    let entry = entry(session).unwrap();
    let mut state = entry.state.lock().unwrap();
    let bytes = fs::read(path).unwrap();
    state.stored.build = Some(JavaBuildResult {
        mode: Default::default(),
        id: "123".into(),
        task: "javac + jar".into(),
        artifacts: vec![JavaArtifact {
            id: "123:0".into(),
            path: io::forward_slash_path(path),
            bytes: bytes.len() as u64,
            fingerprint: io::fingerprint(&bytes),
        }],
        inputs_changed: false,
        milliseconds: 1.,
    });
    persist(&entry, &state.stored).unwrap();
}

fn approve(preview: &Value) -> Value {
    json!({"artifactId":preview["artifactId"],"target":preview["target"],
        "sourceFingerprint":preview["sourceFingerprint"],
        "targetFingerprint":preview["targetFingerprint"],"confirm":true})
}

#[test]
fn a_replaced_build_record_invalidates_a_queued_deployment_even_when_the_old_jar_remains() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_newer_artifact");
    let config = work.join("config");
    let root = fixture(&work);
    initialize(&config, None).unwrap();
    let session = open(&root);
    let old = config.join("java-project/build-123/result.jar");
    let latest = config.join("java-project/build-124/result.jar");
    for path in [&old, &latest] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "same bytes").unwrap();
    }
    stored_artifact(&session, &old);
    let query = json!({"artifactId":"123:0","target":"jars/result.jar"});
    let approval = approve(&preview_deploy(&session, &query).unwrap());
    let queued = prepare_deploy(&session, &approval).unwrap();
    let project = entry(&session).unwrap();
    let mut saved = project.state.lock().unwrap().stored.clone();
    let build = saved.build.as_mut().unwrap();
    build.id = "124".into();
    build.artifacts[0].id = "124:0".into();
    build.artifacts[0].path = io::forward_slash_path(&latest);
    persist(&project, &saved).unwrap();
    assert_eq!(
        deployment::write(&queued).unwrap_err().code(),
        "java_project.artifact"
    );
    assert_eq!(
        preview_deploy(&session, &query).unwrap_err().code(),
        "java_project.artifact"
    );
    assert_eq!(
        prepare_deploy(&session, &approval).unwrap_err().code(),
        "java_project.artifact"
    );
    assert_eq!(status(&session, &json!({})).unwrap()["build"]["id"], "124");
    assert!(
        preview_deploy(
            &session,
            &json!({"artifactId":"124:0","target":"jars/result.jar"})
        )
        .is_ok()
    );
    assert!(!root.join("jars/result.jar").exists());
    assert!(old.is_file() && latest.is_file());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn deploy_checks_exact_source_and_target_after_reopening_and_at_transaction_time() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("java_headless_deploy");
    let config = work.join("config");
    let root = fixture(&work);
    initialize(&config, None).unwrap();
    let artifact = config.join("java-project/build-123/result.jar");
    fs::create_dir_all(artifact.parent().unwrap()).unwrap();
    let bytes = [0x50, 0x4b, 0xff, 0, 42];
    fs::write(&artifact, bytes).unwrap();
    let target = root.join("jars/result.jar");
    let before = fs::read(root.join("mod_info.json")).unwrap();
    let first = open(&root);
    stored_artifact(&first, &artifact);
    release_project_session(&first).unwrap();
    let session = open(&root);
    let query = json!({"artifactId":"123:0","target":"jars/result.jar"});
    let preview = preview_deploy(&session, &query).unwrap();
    assert_eq!(preview["exists"], false);
    assert_eq!(preview["sourceFingerprint"], io::fingerprint(&bytes));
    assert!(preview["targetFingerprint"].is_null());
    assert!(!preview.to_string().contains("java_headless_deploy"));
    assert!(!target.exists());
    for path in [
        "../outside.jar",
        "mod_info.json",
        "jars/private.jar",
        "jars/a:b.jar",
    ] {
        assert!(preview_deploy(&session, &json!({"artifactId":"123:0","target":path})).is_err());
    }
    let confirmed = approve(&preview);
    for field in [
        "confirm",
        "targetFingerprint",
        "sourceFingerprint",
        "target",
        "artifactId",
    ] {
        let mut missing = confirmed.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(prepare_deploy(&session, &missing).is_err(), "{field}");
    }
    for (field, value) in [
        ("confirm", json!(false)),
        ("sourceFingerprint", json!("invalid")),
        ("targetFingerprint", json!("invalid")),
        ("artifactId", json!("other")),
        ("path", json!("outside.jar")),
    ] {
        let mut invalid = confirmed.clone();
        invalid[field] = value;
        assert!(prepare_deploy(&session, &invalid).is_err(), "{field}");
    }
    let queued = prepare_deploy(&session, &confirmed).unwrap();
    fs::write(&target, "changed").unwrap();
    assert!(prepare_deploy(&session, &confirmed).is_err());
    assert!(project_save::execute_save_action(SaveAction::DeployJavaArtifact(queued)).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"changed");
    let second = approve(&preview_deploy(&session, &query).unwrap());
    let queued = prepare_deploy(&session, &second).unwrap();
    fs::write(&artifact, "changed artifact").unwrap();
    assert!(project_save::execute_save_action(SaveAction::DeployJavaArtifact(queued)).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"changed");
    fs::write(&artifact, bytes).unwrap();
    let queued = prepare_deploy(&session, &second).unwrap();
    let saved = project_save::execute_save_action(SaveAction::DeployJavaArtifact(queued)).unwrap();
    assert_eq!(saved.history.undo_stack.len(), 1);
    assert_eq!(fs::read(&target).unwrap(), bytes);
    assert_eq!(fs::read(root.join("mod_info.json")).unwrap(), before);
    let modified = fs::metadata(&target).unwrap().modified().unwrap();
    let fresh = approve(&preview_deploy(&session, &query).unwrap());
    let unchanged = prepare_deploy(&session, &fresh).unwrap();
    let receipt = change_plan::deploy(&unchanged, &AtomicBool::new(false)).unwrap();
    assert_eq!(receipt["unchanged"], true);
    assert_eq!(receipt["committed"], false);
    assert_eq!(receipt["verified"], true);
    assert_eq!(receipt["files"][0]["path"], "jars/result.jar");
    assert_eq!(receipt["files"][0]["beforeHash"], io::sha256_digest(&bytes));
    assert_eq!(receipt["files"][0]["afterHash"], io::sha256_digest(&bytes));
    let history =
        file_history::query_file_history(&session, &io::forward_slash_path(&root)).unwrap();
    assert_eq!(history.undo_stack.len(), 1);
    assert_eq!(json!(history), json!(saved.history));
    let verified = change_plan::verify(&session, &json!({"files":receipt["files"]})).unwrap();
    assert_eq!(
        verified,
        json!({"verified":true,"checked":1,"mismatches":[]})
    );
    assert_eq!(fs::metadata(&target).unwrap().modified().unwrap(), modified);
    assert_eq!(fs::read(&target).unwrap(), bytes);
    {
        let project = entry(&session).unwrap();
        let mut state = project.state.lock().unwrap();
        state.stored.build.as_mut().unwrap().artifacts[0].id = "124:0".into();
    }
    assert!(
        preview_deploy(
            &session,
            &json!({"artifactId":"124:0","target":"jars/result.jar"})
        )
        .is_err()
    );
    let outside = work.join("outside.jar");
    fs::write(&outside, bytes).unwrap();
    stored_artifact(&session, &outside);
    assert!(preview_deploy(&session, &query).is_err());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
#[ignore = "run in a separate process with JAVA_PROJECT_TEST_JAVA pointing to a complete JDK"]
fn a_failure_after_publication_keeps_the_recorded_build_and_its_jar_together() {
    let work = project_workspace("java_published_build");
    let root = fixture(&work);
    let java = PathBuf::from(env::var_os("JAVA_PROJECT_TEST_JAVA").unwrap());
    let config = work.join("config");
    initialize(&config, Some(&java)).unwrap();
    let session = open(&root);
    let old = config.join("java-project/build-123/result.jar");
    fs::create_dir_all(old.parent().unwrap()).unwrap();
    fs::write(&old, b"previous").unwrap();
    stored_artifact(&session, &old);
    // A malformed historic owner is rejected at retirement, after the new
    // record is durable but before the final project refresh can complete.
    let project = entry(&session).unwrap();
    {
        let mut state = project.state.lock().unwrap();
        state.stored.build.as_mut().unwrap().id = "invalid-id".into();
        persist(&project, &state.stored).unwrap();
    }
    let info = status(&session, &json!({})).unwrap();
    let input = json!({"configuration":info["configuration"],"confirm":true});
    let result = build(&session, &input, &AtomicBool::new(false)).unwrap();
    assert_eq!(result["phase"], "failed", "{result}");
    assert_eq!(result["error"]["code"], "java_project.artifact");
    let current = status(&session, &json!({})).unwrap();
    let artifact = &current["build"]["artifacts"][0];
    let query = json!({"artifactId":artifact["id"],"target":"jars/result.jar"});
    assert_ne!(artifact["id"], "123:0");
    assert_eq!(
        preview_deploy(&session, &query).unwrap()["sourceFingerprint"],
        artifact["fingerprint"]
    );
    assert_eq!(result["build"]["id"], current["build"]["id"]);
    release_project_session(&session).unwrap();
    let reopened = open(&root);
    assert_eq!(
        preview_deploy(&reopened, &query).unwrap()["sourceFingerprint"],
        artifact["fingerprint"]
    );
    assert_eq!(fs::read(&old).unwrap(), b"previous");
    release_project_session(&reopened).unwrap();
    work.close().unwrap();
}

#[test]
#[ignore = "run in a separate process with JAVA_PROJECT_TEST_JAVA pointing to a complete JDK"]
fn live_headless_build_uses_the_selected_jdk_and_preserves_the_last_successful_jar() {
    let work = project_workspace("java_headless_build");
    let root = fixture(&work);
    let java = PathBuf::from(env::var_os("JAVA_PROJECT_TEST_JAVA").unwrap());
    let config = work.join("Java 配置");
    fs::create_dir(&config).unwrap();
    initialize(&fs::canonicalize(&config).unwrap(), Some(&java)).unwrap();
    let first = open(&root);
    let info = status(&first, &json!({})).unwrap();
    let request = json!({"configuration":info["configuration"],"confirm":true});
    let active = AtomicBool::new(false);
    let result = build(&first, &request, &active).unwrap();
    assert_eq!(result["phase"], "succeeded", "{result}");
    let artifact = &result["build"]["artifacts"][0];
    assert!(artifact["bytes"].as_u64().unwrap() > 0);
    assert_eq!(
        status(&first, &json!({})).unwrap()["build"]["inputsChanged"],
        false
    );
    let library = work.join("game/starsector-core/api.jar");
    let published = config
        .join("java-project")
        .join(format!("build-{}", result["build"]["id"].as_str().unwrap()))
        .join(artifact["name"].as_str().unwrap());
    fs::copy(&published, &library).unwrap();
    assert_eq!(
        status(&first, &json!({})).unwrap()["build"]["inputsChanged"],
        true
    );
    fs::remove_file(library).unwrap();
    assert_eq!(
        status(&first, &json!({})).unwrap()["build"]["inputsChanged"],
        false
    );
    let query = json!({"artifactId":artifact["id"],"target":"jars/result.jar"});
    release_project_session(&first).unwrap();
    let second = open(&root);
    let preview = preview_deploy(&second, &query).unwrap();
    assert_eq!(preview["sourceFingerprint"], artifact["fingerprint"]);
    fs::write(
        root.join("src/Entry.java"),
        "public class Entry { Unknown field; }",
    )
    .unwrap();
    let failed = build(&second, &request, &active).unwrap();
    assert_eq!(failed["phase"], "failed", "{failed}");
    assert!(!failed["locations"].as_array().unwrap().is_empty());
    let output = failed["output"].as_str().unwrap();
    assert!(output.contains("Unknown"), "{failed}");
    assert!(!output.contains("java_headless_build"));
    assert!(status(&second, &json!({})).unwrap().get("output").is_none());
    assert_eq!(
        preview_deploy(&second, &query).unwrap()["sourceFingerprint"],
        artifact["fingerprint"]
    );
    // A different client can change the persisted settings without changing
    // any project file. The old confirmation must not publish even a task log.
    let project = entry(&second).unwrap();
    let mut saved = project.state.lock().unwrap().stored.clone();
    saved.settings.primary_jar = Some("jars/updated.jar".into());
    persist(&project, &saved).unwrap();
    let record = fs::read(&project.file).unwrap();
    let directory = project.file.parent().unwrap();
    let logs = fs::read_dir(directory).unwrap().count();
    assert_eq!(
        build(&second, &request, &active).unwrap_err().code(),
        "java_project.stale"
    );
    assert_eq!(fs::read(&project.file).unwrap(), record);
    assert_eq!(fs::read_dir(directory).unwrap().count(), logs);
    let changed = status(&second, &json!({})).unwrap();
    assert_eq!(changed["primaryJar"], "jars/updated.jar");
    let request = json!({"configuration":changed["configuration"],"confirm":true});
    fs::write(root.join("build.gradle"), "// changed").unwrap();
    assert_eq!(
        build(&second, &request, &active).unwrap_err().code(),
        "java_project.stale"
    );
    assert!(!root.join("jars/result.jar").exists());
    release_project_session(&second).unwrap();
    work.close().unwrap();
}
