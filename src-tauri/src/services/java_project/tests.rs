#![cfg(test)]
use super::deployment::DEPLOY_LABEL;
use super::process::JAVA_ENCODING;
#[cfg(windows)]
use super::tasks::Task;
use super::*;
use crate::models::java_project::GradleProject;
use crate::models::java_project::{GradleModel, JavaBuildResult, JavaProjectSettings};
use crate::models::java_project::{JavaArtifact, JavaDeploy, JavaDeploySource};
use crate::models::java_project::{JavaBuildMode, JavaTaskPhase, JavaTaskResult};
use crate::models::{FileChangeReplayDirection, SaveAction, TextSave, WindowIdentity};
use crate::services::file_history::file_writes;
use crate::services::project::PerformanceTrace;
use crate::services::project::test_support::project_workspace;
use crate::services::{project_save, write_transactions};
use crate::test_support::TestWorkspace;
#[cfg(windows)]
use crate::test_support::file_formats;
use crate::test_support::work_counts;
use pyxis_java_analysis::versions::DEFAULT_LANGUAGE;
use std::env;
use std::fs;
#[cfg(windows)]
use std::fs::File;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
#[cfg(windows)]
use std::process::Child;
use std::process::Command;
use std::slice;
use std::thread;
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{ERROR_SHARING_VIOLATION, WAIT_OBJECT_0, WAIT_TIMEOUT};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};

fn fixture(root: &Path) -> Arc<JavaProject> {
    Arc::new(JavaProject {
        session: "fixture".into(),
        file: root.join("configuration/project.json"),
        state: Mutex::new(ProjectState {
            stored: StoredProject::default(),
            persisted: None,
            snapshot: JavaProjectSnapshot {
                task_result: JavaTaskResult {
                    log_path: Some(io::forward_slash_path(&root.join("operation.log"))),
                    task_id: Some("fixture".into()),
                    ..Default::default()
                },
                ..Default::default()
            },
            owner: "sample".into(),
            source_directories: BTreeSet::new(),
            input_generation: 0,
            receipt: None,
        }),
        changed: Condvar::new(),
        cancelled: AtomicBool::new(false),
        input_generation: AtomicU64::new(1),
    })
}

fn register_fixture(root: &Path, project: &Arc<JavaProject>) -> String {
    let key = project_key(root).unwrap();
    PROJECTS
        .lock()
        .unwrap()
        .insert(key.clone(), Arc::clone(project));
    key
}

#[cfg(windows)]
#[test]
fn java_config_preserves_last_complete_model() {
    let root = TestWorkspace::new("java_configuration_publication");
    let entry = fixture(&root);
    persist(&entry, &StoredProject::default()).unwrap();
    let next = StoredProject {
        fingerprint: "next".into(),
        ..Default::default()
    };
    file_formats::check_config_publication(&entry.file, || persist(&entry, &next).map(drop));
    let loaded: StoredProject =
        serde_json::from_str(&io::read_utf8_no_bom(&entry.file).unwrap()).unwrap();
    assert_eq!(loaded.fingerprint, next.fingerprint);
    root.close().unwrap();
}

#[test]
fn configuration_roundtrip_isolated_paths_and_actual_target() {
    let work = TestWorkspace::new("java_project_configuration");
    let root = work.join("sample");
    fs::create_dir(&root).unwrap();
    let entry = fixture(&root);
    let settings = JavaProjectSettings {
        sources: Some(vec!["source/main".into(), "source/generated".into()]),
        libraries: vec!["jars/api.jar".into()],
        primary_jar: Some("jars/sample.jar".into()),
        ..Default::default()
    };
    let stored = StoredProject {
        settings: settings.clone(),
        ..Default::default()
    };
    persist(&entry, &stored).unwrap();
    let restored: StoredProject =
        serde_json::from_str(&io::read_utf8_no_bom(&entry.file).unwrap()).unwrap();
    assert_eq!(restored.settings, settings);
    assert_eq!(
        paths(root.to_str().unwrap(), settings.sources.as_ref().unwrap())
            .unwrap()
            .len(),
        2
    );
    assert!(paths(root.to_str().unwrap(), &["../outside".into()]).is_err());
    assert_eq!(DEFAULT_LANGUAGE, "17");
    work.close().unwrap();
}

#[test]
fn manual_configuration_uses_its_sources_with_a_cached_gradle_model() {
    let work = project_workspace("java_manual_configuration");
    fs::write(work.join("build.gradle"), "invalid Gradle script").unwrap();
    fs::create_dir(work.join("manual")).unwrap();
    let manifest = project::open_project_session_traced(
        &work,
        None,
        &mut PerformanceTrace::new("java.configuration"),
    )
    .unwrap();
    let mut entry = fixture(work.as_path());
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id;
    {
        let mut state = entry.state.lock().unwrap();
        state.stored.settings.sources = Some(vec!["manual".into()]);
        state.stored.model = Some(GradleModel {
            projects: vec![GradleProject {
                path: ":".into(),
                sources: vec!["gradle-source".into()],
                ..Default::default()
            }],
            ..Default::default()
        });
    }
    let snapshot = describe(&entry, true).unwrap();
    assert_eq!(snapshot.mode, "manual");
    assert_eq!(
        snapshot.sources,
        paths(&manifest.mod_root, &["manual".into()]).unwrap()
    );
    assert!(snapshot.selected_project.is_none());
    {
        let mut state = entry.state.lock().unwrap();
        state.stored.settings.build_mode = JavaBuildMode::Gradle;
        state.stored.settings.primary_jar = Some("jars/manual.jar".into());
        state.stored.model.as_mut().unwrap().projects.clear();
    }
    assert!(describe(&entry, true).unwrap().artifacts.is_empty());
    work.close().unwrap();
}

#[test]
fn game_log_requires_a_matching_code_window_and_game_root() {
    let work = project_workspace("game_log_owner");
    fs::create_dir(work.join("jars")).unwrap();
    let artifact_path = work.join("mod_info.json");
    fs::write(&artifact_path, r#"{"id":"log_sample"}"#).unwrap();
    let manifest =
        project::open_project_session_traced(&work, None, &mut PerformanceTrace::new("java.log"))
            .unwrap();
    assert_eq!(
        window_project(WindowIdentity::TextEditor {
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
            path: artifact_path.to_string_lossy().into_owned()
        })
        .unwrap_err()
        .code(),
        "java_project.window"
    );
    assert_eq!(
        window_project(WindowIdentity::CodeEditor {
            session_id: manifest.session_id.clone(),
            mod_root: work.join("jars").to_string_lossy().into_owned()
        })
        .unwrap_err()
        .code(),
        "session.mod_root_mismatch"
    );
    assert_eq!(
        game_log::read(&manifest.session_id, None)
            .unwrap_err()
            .code(),
        "java_project.log_root"
    );
    work.close().unwrap();
}

fn register_build(
    root: &Path,
    manifest: &ProjectManifest,
    artifact_path: &Path,
) -> Arc<JavaProject> {
    let mut entry = fixture(root);
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id.clone();
    entry.state.lock().unwrap().stored.build = Some(JavaBuildResult {
        mode: Default::default(),
        id: "sample-build".into(),
        task: "jar".into(),
        artifacts: vec![JavaArtifact {
            id: "artifact".into(),
            path: io::forward_slash_path(artifact_path),
            bytes: fs::metadata(artifact_path).unwrap().len(),
            fingerprint: io::file_version(artifact_path)
                .unwrap()
                .fingerprint
                .unwrap(),
        }],
        inputs_changed: false,
        milliseconds: 1.,
    });
    register_fixture(root, &entry);
    entry
}

#[test]
fn deployment_protects_existing_files_even_with_a_matching_version_and_manifest() {
    let work = project_workspace("deployment_protection");
    let info = r#"{"id":"safe","jars":["mod_info.json","main.jar.bak","good.JaR"]}"#;
    fs::write(work.join("mod_info.json"), info).unwrap();
    fs::write(work.join("Entry.java"), "class Entry {}").unwrap();
    let artifact = work.join("built.jar");
    let jar = [0x50, 0x4b, 0xff, 0, 42];
    fs::write(&artifact, jar).unwrap();
    let manifest = project::open_project_session_traced(
        &work,
        None,
        &mut PerformanceTrace::new("java.deployment.protection"),
    )
    .unwrap();
    let entry = register_build(&work, &manifest, &artifact);
    entry.state.lock().unwrap().stored.settings.primary_jar = Some("Entry.java".into());
    let identity = WindowIdentity::CodeEditor {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
    };
    let source = || JavaDeploySource::Build("artifact".into());
    for target in ["Entry.java", "mod_info.json"] {
        let path = work.join(target);
        let before = fs::read(&path).unwrap();
        let version = io::file_version(&path).unwrap();
        let writes = || file_writes(&manifest.mod_root, &version.path, DEPLOY_LABEL).unwrap();
        let revision = writes().revision;
        let result =
            project_save::execute_save_action(SaveAction::DeployJavaArtifact(JavaDeploy {
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                artifact: source(),
                target: target.into(),
                base_versions: vec![version.clone()],
            }));
        assert_eq!(fs::read(&path).unwrap(), before, "overwrote {target}");
        assert_eq!(writes().revision, revision);
        assert_eq!(result.unwrap_err().code(), "java_project.deploy_target");
        assert_eq!(
            deployment::inspect(identity.clone(), target)
                .unwrap_err()
                .code(),
            "java_project.deploy_target"
        );
        assert_eq!(
            deployment::preview(identity.clone(), source(), target)
                .unwrap_err()
                .code(),
            "java_project.deploy_target"
        );
    }
    let snapshot = describe(&entry, true).unwrap();
    assert_eq!(
        snapshot.game_jars,
        ["mod_info.json", "main.jar.bak", "good.JaR"]
    );
    assert_eq!(snapshot.settings.primary_jar.as_deref(), Some("Entry.java"));
    assert!(snapshot.primary_jar.is_none());
    assert_eq!(snapshot.deploy_targets, ["good.JaR"]);
    let approved = deployment::preview(identity, source(), "good.JaR").unwrap();
    let saved = project_save::execute_save_action(SaveAction::DeployJavaArtifact(approved.request))
        .unwrap();
    assert_eq!(fs::read(work.join("good.JaR")).unwrap(), jar);
    assert_eq!(saved.history.undo_stack.len(), 1);
    release_session(&manifest.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn deployment_rejects_an_invalid_primary_jar_without_replacing_project_settings() {
    let work = project_workspace("deployment_settings");
    fs::write(
        work.join("mod_info.json"),
        r#"{"id":"sample","jars":["mod_info.json"]}"#,
    )
    .unwrap();
    let manifest = project::open_project_session_traced(
        &work,
        None,
        &mut PerformanceTrace::new("java.deployment.settings"),
    )
    .unwrap();
    let mut entry = fixture(work.as_path());
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id.clone();
    register_fixture(&work, &entry);
    let save = |path: &str| {
        execute(
            &manifest.session_id,
            "code",
            JavaProjectAction::Save {
                settings: JavaProjectSettings {
                    primary_jar: Some(path.into()),
                    ..Default::default()
                },
            },
        )
    };
    let valid = save("my.JAR").unwrap();
    let before = fs::read(&entry.file).unwrap();
    for target in [
        "mod_info.json",
        "entry.java",
        "output.jar.bak",
        ".jar",
        "game.jar ",
        "a:stream.jar",
        "NUL.jar",
        "bad./lib.jar",
        "../invalid.jar",
        "lib//a.jar",
    ] {
        let result = save(target);
        assert_eq!(fs::read(&entry.file).unwrap(), before, "wrote {target}");
        assert_eq!(result.unwrap_err().code(), "java_project.deploy_target");
    }
    let current = execute(&manifest.session_id, "code", JavaProjectAction::Read).unwrap();
    assert_eq!(current.settings.primary_jar, valid.settings.primary_jar);
    assert_eq!(current.deploy_targets, ["my.JAR"]);
    release_session(&manifest.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn deployment_versions_binary_history_noop_and_artifact_changes() {
    let work = project_workspace("java_deployment");
    fs::write(
        work.join("mod_info.json"),
        r#"{"id":"build_sample","jars":["jars/sample.jar"]}"#,
    )
    .unwrap();
    fs::create_dir(work.join("jars")).unwrap();
    let artifact_path = work.join("compiled.jar");
    let bytes = [0x50, 0x4b, 0xff, 0, 1, 2];
    fs::write(&artifact_path, bytes).unwrap();
    let manifest = project::open_project_session_traced(
        &work,
        None,
        &mut PerformanceTrace::new("java.deployment"),
    )
    .unwrap();
    register_build(&work, &manifest, &artifact_path);
    let identity = WindowIdentity::CodeEditor {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
    };
    let artifact = || JavaDeploySource::Build("artifact".into());
    assert!(deployment::preview(identity.clone(), artifact(), "unregistered.jar").is_err());
    let preview = deployment::preview(identity.clone(), artifact(), "jars/sample.jar").unwrap();
    assert!(!preview.exists);
    assert!(preview.declared);
    let initial = deployment::inspect(identity.clone(), "jars/sample.jar").unwrap();
    assert!(initial.target.fingerprint.is_none());
    assert!(initial.previous.is_none());
    let saved =
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(preview.request)).unwrap();
    assert_eq!(fs::read(work.join("jars/sample.jar")).unwrap(), bytes);
    assert_eq!(saved.history.undo_stack.len(), 1);
    let undo = write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Undo,
        saved.history.undo_stack[0].id,
        saved.history.revision,
    )
    .unwrap();
    assert!(!work.join("jars/sample.jar").exists());
    write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Redo,
        undo.history.redo_stack[0].id,
        undo.history.revision,
    )
    .unwrap();
    assert_eq!(fs::read(work.join("jars/sample.jar")).unwrap(), bytes);
    let current = deployment::preview(identity.clone(), artifact(), "jars/sample.jar").unwrap();
    let noop =
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(current.request.clone()))
            .unwrap();
    assert!(noop.changes.is_empty());
    let status = || deployment::inspect(identity.clone(), "jars/sample.jar").unwrap();
    let first = status();
    assert_eq!(first.history.len(), 1);
    assert_eq!(first.bytes, bytes.len() as u64);
    assert!(first.previous.is_none());
    assert!(first.declared);
    assert_eq!(first.target.fingerprint, Some(io::fingerprint(&bytes)));
    let mut empty = current.request.clone();
    empty.base_versions.clear();
    let mut wrong = current.request.clone();
    wrong.base_versions = vec![io::file_version(&artifact_path).unwrap()];
    for mismatched in [empty, wrong] {
        assert_eq!(
            project_save::execute_save_action(SaveAction::DeployJavaArtifact(mismatched))
                .unwrap_err()
                .code(),
            "write.version_conflict"
        );
    }
    let older = [0x50, 0x4b, 0, 0xff, 7];
    let destination = work.join("jars/sample.jar");
    fs::write(&destination, older).unwrap();
    let approved = deployment::preview(identity.clone(), artifact(), "jars/sample.jar").unwrap();
    let mut queued = SaveAction::DeployJavaArtifact(approved.request);
    assert!(queued.versions().is_empty());
    let saved = project_save::execute_save_action(queued).unwrap();
    assert_eq!(saved.history.undo_stack.len(), 2);
    let recover = || {
        deployment::preview(
            identity.clone(),
            JavaDeploySource::Previous(status().previous.unwrap()),
            "jars/sample.jar",
        )
    };
    let stale = recover().unwrap();
    assert_eq!(stale.source.fingerprint, io::fingerprint(&older));
    let notes = work.join("notes.txt");
    fs::write(&notes, "before").unwrap();
    project_save::execute_save_action(SaveAction::SaveTextFile(TextSave {
        session_id: Some(manifest.session_id.clone()),
        mod_root: manifest.mod_root.clone(),
        path: notes.to_string_lossy().into_owned(),
        text: "next".into(),
        base_versions: vec![io::file_version(&notes).unwrap()],
    }))
    .unwrap();
    assert_eq!(
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(stale.request))
            .unwrap_err()
            .code(),
        "history.version_conflict"
    );
    let fresh = recover().unwrap();
    fs::write(&destination, [0xff, 7]).unwrap();
    assert_eq!(recover().unwrap_err().code(), "write.version_conflict");
    assert_eq!(
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(fresh.request))
            .unwrap_err()
            .code(),
        "write.version_conflict"
    );
    assert_eq!(fs::read(&destination).unwrap(), [0xff, 7]);
    fs::write(&destination, bytes).unwrap();
    let restored = project_save::execute_save_action(SaveAction::DeployJavaArtifact(
        recover().unwrap().request,
    ))
    .unwrap();
    assert_eq!(restored.history.undo_stack.len(), 4);
    assert_eq!(fs::read(&destination).unwrap(), older);
    assert_eq!(fs::read(&notes).unwrap(), b"next");
    assert_eq!(status().history.len(), 3);
    write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Undo,
        restored.history.undo_stack.last().unwrap().id,
        restored.history.revision,
    )
    .unwrap();
    assert_eq!(fs::read(&destination).unwrap(), bytes);
    assert_eq!(fs::read(&notes).unwrap(), b"next");
    assert_eq!(status().history.len(), 2);

    fs::write(work.join("jars/sample.jar"), [0xff, 9]).unwrap();
    assert!(
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(current.request)).is_err()
    );
    let next = deployment::preview(identity.clone(), artifact(), "jars/sample.jar").unwrap();
    fs::write(&artifact_path, [0xff, 8]).unwrap();
    assert_eq!(
        deployment::inspect(identity.clone(), "jars/sample.jar")
            .unwrap()
            .changed_artifacts,
        ["artifact"]
    );
    assert_eq!(
        deployment::preview(identity, artifact(), "jars/sample.jar")
            .unwrap_err()
            .code(),
        "java_project.artifact_changed"
    );
    assert!(
        project_save::execute_save_action(SaveAction::DeployJavaArtifact(next.request)).is_err()
    );
    assert_eq!(fs::read(work.join("jars/sample.jar")).unwrap(), [0xff, 9]);
    release_session(&manifest.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn cancellation_waits_for_owned_process_and_bounded_log() {
    let work = TestWorkspace::new("java_project_cancel");
    let entry = fixture(work.as_path());
    let log = work.join("operation.log");
    let owned = Arc::clone(&entry);
    let action = thread::spawn(move || {
        tasks::run_process(
            owned.task(),
            Command::new("powershell.exe").args([
                "-NoProfile",
                "-Command",
                "[Console]::WriteLine('started'); [Threading.Thread]::Sleep(30000)",
            ]),
            &log,
        )
    });
    thread::sleep(Duration::from_millis(250));
    entry.cancelled.store(true, Ordering::Release);
    assert_eq!(
        action.join().unwrap().unwrap_err().code(),
        "java_project.cancelled"
    );
    fs::write(work.join("large.log"), "x".repeat(20000)).unwrap();
    assert_eq!(process::tail(&work.join("large.log")).unwrap().len(), 8192);
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn request_cancellation_waits_for_the_build_descendant_to_release_its_file() {
    let work = TestWorkspace::new("java_request_cancel");
    let entry = fixture(&work);
    let log = work.join("operation.log");
    let lock = work.join("child.lock");
    let request = AtomicBool::new(false);
    // The signal must depend only on acquiring the lock, not on discovering shell modules.
    let command = concat!(
        "& powershell.exe -NoProfile -NonInteractive -Command '",
        "$PSModuleAutoLoadingPreference = ''None''; $ErrorActionPreference = ''Stop''; ",
        "$file = [System.IO.File]::Open($env:PYXIS_LOCK, [System.IO.FileMode]::CreateNew); ",
        "[Console]::WriteLine(''ready''); [Threading.Thread]::Sleep(15000); $file.Dispose()'",
    );
    let (ready, result) = thread::scope(|scope| {
        let child = scope.spawn(|| {
            tasks::run_process(
                Task::external(&entry, &request),
                Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", command])
                    .env("PYXIS_LOCK", &lock),
                &log,
            )
        });
        let ready = (0..500).any(|_| {
            thread::sleep(Duration::from_millis(20));
            fs::read_to_string(&log).is_ok_and(|output| output.lines().any(|line| line == "ready"))
                && File::open(&lock).is_err_and(|error| {
                    error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32)
                })
        });
        request.store(true, Ordering::Release);
        (ready, child.join().unwrap())
    });
    assert!(ready, "{:?}", fs::read_to_string(&log));
    assert_eq!(result.unwrap_err().code(), "java_project.cancelled");
    assert!(File::open(lock).is_ok());
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn build_completion_releases_all_workers_on_cancel_and_on_launcher_exit() {
    const GROUP: &str = "PYXIS_TEST_WORKERS";
    const INDEX: &str = "PYXIS_TEST_WORKER_INDEX";
    const WORKERS: usize = 10;
    let helper = || {
        let mut command = Command::new(env::current_exe().unwrap());
        command.args(["--exact", thread::current().name().unwrap(), "--nocapture"]);
        command
    };
    let until = |ready: &dyn Fn() -> bool| {
        let start = Instant::now();
        while !ready() {
            assert!(start.elapsed() < Duration::from_secs(25), "worker setup");
            thread::sleep(Duration::from_millis(10));
        }
    };
    if let Some(root) = env::var_os(GROUP) {
        let root = PathBuf::from(root);
        if let Ok(index) = env::var(INDEX) {
            let index: usize = index.parse().unwrap();
            let _guard = File::options()
                .share_mode(0)
                .create_new(true)
                .write(true)
                .open(root.join(format!("{index}.lock")))
                .unwrap();
            fs::write(root.join(format!("{index}.ready")), []).unwrap();
            thread::sleep(Duration::from_secs(45));
            panic!("the build left a worker running");
        }
        // The launcher leaves a live pool behind, as a build tool can when it returns.
        let children: Vec<_> = (0..WORKERS)
            .map(|i| helper().env(INDEX, i.to_string()).spawn().unwrap())
            .collect();
        let ids: Vec<_> = children.iter().map(Child::id).collect();
        fs::write(root.join("ids.json"), serde_json::to_vec(&ids).unwrap()).unwrap();
        fs::write(root.join("started"), []).unwrap();
        until(&|| root.join("finish").exists());
        return;
    }

    for cancel in [true, false] {
        let work = TestWorkspace::new("java_worker_pool");
        let root = work.as_path();
        let entry = fixture(root);
        let log = root.join("operation.log");
        let request = AtomicBool::new(false);
        let (result, observed) = thread::scope(|scope| {
            let mut command = helper();
            command.env(GROUP, root);
            let owned = Task::external(&entry, &request);
            let task = scope.spawn(move || tasks::run_process(owned, &mut command, &log));
            until(&|| {
                root.join("started").exists()
                    && (0..WORKERS).all(|i| root.join(format!("{i}.ready")).exists())
            });
            let ids: Vec<u32> =
                serde_json::from_slice(&fs::read(root.join("ids.json")).unwrap()).unwrap();
            assert_eq!(ids.len(), WORKERS);
            let workers: Vec<_> = ids
                .iter()
                .map(|id| {
                    // Keep the original identities alive across termination. A fresh PID lookup
                    // after completion would not distinguish exit from identifier reuse.
                    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, *id) };
                    assert!(!raw.is_null());
                    assert_eq!(unsafe { WaitForSingleObject(raw, 0) }, WAIT_TIMEOUT);
                    unsafe { OwnedHandle::from_raw_handle(raw) }
                })
                .collect();
            let locks: Vec<_> = (0..WORKERS)
                .map(|i| root.join(format!("{i}.lock")))
                .collect();
            for lock in &locks {
                assert_eq!(File::open(lock).unwrap_err().raw_os_error(), Some(32));
            }
            if cancel {
                request.store(true, Ordering::Release);
            } else {
                fs::write(root.join("finish"), []).unwrap();
            }
            let result = task.join().unwrap();
            let observed: Vec<_> = workers
                .iter()
                .zip(&locks)
                .map(|(worker, lock)| {
                    let signal = unsafe { WaitForSingleObject(worker.as_raw_handle(), 0) };
                    (signal, File::open(lock).err().map(|err| err.raw_os_error()))
                })
                .collect();
            (result, observed)
        });
        assert_eq!(
            observed,
            vec![(WAIT_OBJECT_0, None); WORKERS],
            "cancel={cancel}"
        );
        if cancel {
            assert_eq!(result.unwrap_err().code(), "java_project.cancelled");
        } else {
            result.unwrap();
        }
        work.close().unwrap();
    }
}

#[test]
fn cached_description_reuses_source_counts_and_invalidates_resource_versions() {
    let work = project_workspace("java_project_cached_inputs");
    fs::create_dir(work.join("src")).unwrap();
    fs::create_dir(work.join("assets")).unwrap();
    fs::create_dir(work.join("src/old.package")).unwrap();
    fs::write(work.join("src/old.package/Entry.java"), "class Entry {}").unwrap();
    let resource = work.join("assets/value.txt");
    fs::write(&resource, "first").unwrap();
    let manifest =
        project::open_project_session_traced(&work, None, &mut PerformanceTrace::new("java.cache"))
            .unwrap();
    let mut entry = fixture(work.as_path());
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id;
    let first = describe(&entry, true).unwrap();
    for _ in 0..4 {
        assert_eq!(describe(&entry, false).unwrap().revision, first.revision);
    }
    assert_eq!(work_counts::count("java-source-walk", &work.join("src")), 1);
    {
        let mut state = entry.state.lock().unwrap();
        state.stored.build = Some(JavaBuildResult {
            mode: Default::default(),
            id: "cached".into(),
            task: "jar".into(),
            artifacts: Vec::new(),
            inputs_changed: false,
            milliseconds: 1.,
        });
        state.snapshot.build = state.stored.build.clone();
        state.stored.build_configuration = first.configuration;
        state.stored.build_versions = vec![io::file_version(&work.join("assets")).unwrap()];
    }
    fs::write(&resource, "other").unwrap();
    fs::write(work.join("src/Other.java"), "class Other {}").unwrap();
    let mut change = JavaProjectChange::default();
    let root = PathBuf::from(windows_path_key(&first.mod_root));
    let affected = |path: &Path, change: &mut JavaProjectChange| {
        let path = io::canonical_path(path, "Java project change").unwrap();
        let path = path.to_string_lossy().into_owned();
        let key = PathBuf::from(windows_path_key(&path));
        changed_inputs(
            &root,
            &entry.state.lock().unwrap(),
            &[(&path, key, Path::new(&path).is_dir())],
            change,
        )
    };
    assert!(!affected(&work.join("README.txt"), &mut change));
    assert!(!affected(&work.join("src/removed.README"), &mut change));
    assert!(!affected(&work.join("jars/unrelated.jar"), &mut change));
    assert!(!affected(&work.join("data/ignored.gradle"), &mut change));
    assert!(affected(&resource, &mut change));
    assert!(affected(&work.join("src/Other.java"), &mut change));
    assert_eq!(change.source_paths.len(), 1);
    assert!(!change.configuration);
    assert!(affected(&work.join("build.gradle.kts"), &mut change));
    assert!(change.configuration);
    fs::rename(work.join("src/old.package"), work.join("src/new.package")).unwrap();
    let mut folders = JavaProjectChange::default();
    for directory in ["src/old.package", "src/new.package"] {
        assert!(affected(&work.join(directory), &mut folders));
    }
    assert_eq!(folders.source_paths.len(), 2);
    assert!(!folders.configuration);
    fs::create_dir(work.join("subproject")).unwrap();
    fs::write(work.join("subproject/build.gradle"), "").unwrap();
    assert!(affected(&work.join("subproject"), &mut folders));
    assert!(folders.configuration);
    fs::remove_file(work.join("subproject/build.gradle")).unwrap();
    fs::remove_dir(work.join("subproject")).unwrap();
    entry.input_generation.fetch_add(1, Ordering::AcqRel);
    let changed = describe(&entry, false).unwrap();
    assert_eq!(changed.source_count, 2);
    assert!(changed.build.unwrap().inputs_changed);
    assert!(
        describe(&entry, true)
            .unwrap()
            .build
            .unwrap()
            .inputs_changed
    );
    assert_eq!(work_counts::count("java-source-walk", &work.join("src")), 3);
    work.close().unwrap();
}

#[test]
fn utf8_log_tail_and_configuration_rejection_preserve_owned_state() {
    let work = project_workspace("java_task_boundaries");
    let log = work.join("unicode.log");
    fs::write(&log, "中".repeat(3000)).unwrap();
    let tail = process::tail(&log).unwrap();
    let locations = process::locations(
        "C:/sample/source/Entry.java:3: error\nBuild file 'C:/sample/build.gradle.kts' line: 7\nC:/sample/source/Entry.java:3: duplicate",
    );
    assert_eq!(locations.len(), 2);
    assert_eq!(locations[0].line, 3);
    assert_eq!(locations[1].path, "C:/sample/build.gradle.kts");
    assert_eq!(tail.len(), 8190);
    assert_eq!(tail, "中".repeat(2730));
    let manifest =
        project::open_project_session_traced(&work, None, &mut PerformanceTrace::new("java.task"))
            .unwrap();
    let mut entry = fixture(work.as_path());
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id;
    let error = tasks::operate(
        entry.task(),
        "window",
        &JavaProjectOperation::Build {
            tasks: Vec::new(),
            arguments: Vec::new(),
            online: false,
        },
        Some("expired"),
    )
    .unwrap_err();
    assert_eq!(error.code(), "java_project.stale");
    assert!(!entry.state.lock().unwrap().snapshot.active);
    let result =
        tasks::operate(entry.task(), "window", &JavaProjectOperation::Detect, None).unwrap();
    assert_eq!(result.task_result.phase, JavaTaskPhase::Failed);
    assert!(result.task_result.error.is_some());
    assert_eq!(
        result.task_result.operation,
        Some(JavaProjectOperation::Detect)
    );
    assert!(!result.active);
    let stored: StoredProject =
        serde_json::from_str(&io::read_utf8_no_bom(&entry.file).unwrap()).unwrap();
    assert_eq!(
        stored.last_task.unwrap().task_id,
        result.task_result.task_id
    );
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA"]
fn live_build_reads_each_dependency_twice_and_reuses_its_description() {
    let work = project_workspace("java_dependency_reads");
    let game = work.join("game");
    let root = game.join("mods/sample");
    for path in [
        game.join("jre"),
        game.join("starsector-core"),
        root.join("src"),
        work.join("empty"),
    ] {
        fs::create_dir_all(path).unwrap();
    }
    fs::write(
        root.join("mod_info.json"),
        r#"{"id":"sample","jars":["jars/sample.jar"]}"#,
    )
    .unwrap();
    fs::write(root.join("src/Entry.java"), "class Entry {}").unwrap();
    let java = PathBuf::from(env::var("JAVA_PROJECT_TEST_JAVA").unwrap());
    let library = game.join("starsector-core/api.jar");
    assert!(
        Command::new(java.parent().unwrap().join("jar.exe"))
            .current_dir(work.as_path())
            .args([
                "--create",
                "--file",
                "game/starsector-core/api.jar",
                "-C",
                "empty",
                "."
            ])
            .output()
            .unwrap()
            .status
            .success()
    );
    let manifest = project::open_project_session_traced(
        &root,
        Some(&game),
        &mut PerformanceTrace::new("java.reads"),
    )
    .unwrap();
    let mut entry = fixture(work.as_path());
    Arc::get_mut(&mut entry).unwrap().session = manifest.session_id;
    let snapshot = JavaProjectSnapshot {
        mod_root: manifest.mod_root,
        sources: vec![io::forward_slash_path(&root.join("src"))],
        java_path: Some(java.to_string_lossy().into()),
        target: DEFAULT_LANGUAGE.into(),
        primary_jar: Some("jars/sample.jar".into()),
        ..Default::default()
    };
    let key = register_fixture(&root, &entry);
    let before = work_counts::count("read", &library);
    let (built, versions) = build::run(entry.task(), &snapshot, &[], &[], false).unwrap();
    assert_eq!(work_counts::count("read", &library) - before, 2);
    assert!(!built.inputs_changed);
    let canonical_library = io::canonical_path(&library, "Dependency").unwrap();
    assert!(
        versions
            .iter()
            .any(|version| windows_path_key(&version.path)
                == windows_path_key(&canonical_library.to_string_lossy()))
    );
    release_session(&entry.session).unwrap();
    assert!(!PROJECTS.lock().unwrap().contains_key(&key));
    work.close().unwrap();
}

#[test]
fn session_release_leaves_input_registry_available_until_task_finishes() {
    let work = TestWorkspace::new("java_project_release");
    let entry = fixture(work.as_path());
    entry.state.lock().unwrap().snapshot.active = true;
    let key = register_fixture(&work, &entry);
    let closing = thread::spawn(|| release_session("fixture"));
    for _ in 0..1000 {
        if entry.cancelled.load(Ordering::Acquire) {
            break;
        }
        thread::sleep(Duration::from_millis(1));
    }
    let cancelled = entry.cancelled.load(Ordering::Acquire);
    let available = PROJECTS.try_lock().is_ok();
    entry.state.lock().unwrap().snapshot.active = false;
    entry.changed.notify_all();
    closing.join().unwrap().unwrap();
    assert!(cancelled && available);
    assert!(!PROJECTS.lock().unwrap().contains_key(&key));
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA and installed Gradle"]
fn live_gradle_model_uses_selected_java_and_preserves_sources() {
    let work = TestWorkspace::new("java_project_gradle");
    let root = work.join("project 中文 spaces 🪐");
    fs::create_dir_all(root.join("source/main")).unwrap();
    fs::write(root.join("source/main/Sample.java"), "class Sample {}").unwrap();
    fs::write(root.join("settings.gradle"), "rootProject.name='sample'").unwrap();
    let build = "plugins { id 'java' }\nsourceSets.main.java.srcDirs=['source/main','source/generated']\ntasks.named('jar') { destinationDirectory=file('jars'); archiveFileName='sample.jar' }\njava { sourceCompatibility=JavaVersion.VERSION_17; targetCompatibility=JavaVersion.VERSION_17 }";
    fs::write(root.join("build.gradle"), build).unwrap();
    let entry = fixture(work.as_path());
    let snapshot = JavaProjectSnapshot {
        mod_root: io::forward_slash_path(&fs::canonicalize(&root).unwrap()),
        java_path: Some(env::var("JAVA_PROJECT_TEST_JAVA").unwrap()),
        target: DEFAULT_LANGUAGE.into(),
        ..Default::default()
    };
    let model = gradle::synchronize(&entry, &snapshot, false, false)
        .unwrap()
        .unwrap();
    assert_eq!(model.projects.len(), 1);
    assert_eq!(model.projects[0].sources.len(), 2);
    assert!(model.projects[0].artifacts[0].ends_with("sample.jar"));
    assert_eq!(model.projects[0].target, "17");
    assert_eq!(
        fs::read_to_string(root.join("build.gradle")).unwrap(),
        build
    );
    let built = gradle::run_task(entry.task(), &snapshot, false, &[":jar".into()], &[]).unwrap();
    assert_eq!(built.projects[0].artifacts.len(), 1, "{built:?}");
    assert!(!built.inputs_changed);
    assert!(root.join("jars/sample.jar").is_file());
    fs::create_dir(root.join("assets")).unwrap();
    fs::write(root.join("assets/value.txt"), "before").unwrap();
    fs::write(root.join("build.gradle"),format!("{build}\nsourceSets.main.resources.srcDirs=['assets']\ntasks.named('jar') {{ doLast {{ file('assets/value.txt').text='after' }} }}")).unwrap();
    assert!(
        gradle::run_task(entry.task(), &snapshot, false, &[":jar".into()], &[])
            .unwrap()
            .inputs_changed
    );
    assert_eq!(
        fs::read_to_string(root.join("assets/value.txt")).unwrap(),
        "after"
    );
    fs::write(
        root.join("build.gradle"),
        build.replace("VERSION_17", "VERSION_21"),
    )
    .unwrap();
    assert!(
        gradle::synchronize(&entry, &snapshot, false, false)
            .unwrap_err()
            .code()
            == "java_project.execution"
    );
    fs::write(root.join("build.gradle"), build).unwrap();
    fs::write(
        root.join("source/main/Sample.java"),
        "class Sample { Missing value; }",
    )
    .unwrap();
    assert_eq!(
        gradle::run_task(entry.task(), &snapshot, false, &[":jar".into()], &[])
            .unwrap_err()
            .code(),
        "java_project.execution"
    );
    let output = process::tail(&tasks::log(&entry).unwrap()).unwrap();
    assert!(
        process::locations(&output)
            .iter()
            .any(|location| location.path.contains("中文")),
        "{output}"
    );
    fs::write(root.join("source/main/Sample.java"), "class Sample {}").unwrap();
    fs::remove_file(root.join("build.gradle")).unwrap();
    fs::write(root.join("build.gradle.kts"), "plugins { java }\njava { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }\nsourceSets.main { java.setSrcDirs(listOf(\"source/main\", \"generated\")) }").unwrap();
    assert_eq!(
        gradle::synchronize(&entry, &snapshot, false, false)
            .unwrap()
            .unwrap()
            .projects[0]
            .sources
            .len(),
        2
    );
    fs::remove_file(root.join("build.gradle.kts")).unwrap();
    fs::write(
        root.join("settings.gradle"),
        "rootProject.name='sample'; include 'one','two'",
    )
    .unwrap();
    fs::write(root.join("build.gradle"), "").unwrap();
    for name in ["one", "two"] {
        fs::create_dir_all(root.join(name).join("src/main/java")).unwrap();
        fs::write(
            root.join(name).join("src/main/java/Sample.java"),
            "class Sample {}",
        )
        .unwrap();
        fs::write(root.join(name).join("build.gradle"),"plugins { id 'java' }; java {sourceCompatibility=JavaVersion.VERSION_17;targetCompatibility=JavaVersion.VERSION_17}").unwrap();
    }
    let multi = gradle::synchronize(&entry, &snapshot, false, false)
        .unwrap()
        .unwrap();
    assert_eq!(
        multi
            .projects
            .iter()
            .map(|project| project.path.as_str())
            .collect::<Vec<_>>(),
        [":one", ":two"]
    );
    fs::create_dir_all(root.join("gradle/wrapper")).unwrap();
    fs::write(root.join("gradlew.bat"), "@echo off\r\nexit /b 0\r\n").unwrap();
    fs::write(
        root.join("gradle/wrapper/gradle-wrapper.properties"),
        "distributionUrl=https\\://example.invalid/gradle-pyxis-missing-bin.zip\n",
    )
    .unwrap();
    assert_eq!(
        gradle::synchronize(&entry, &snapshot, false, false)
            .unwrap_err()
            .code(),
        "java_project.wrapper_download"
    );
    let mut detection = snapshot;
    detection.mode = "gradle".into();
    assert_eq!(
        gradle::synchronize(&entry, &detection, true, true)
            .unwrap_err()
            .code(),
        "java_project.gradle_invalid"
    );
    assert!(
        !fs::read_dir(entry.file.parent().unwrap())
            .unwrap()
            .any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("sync-"))
    );
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA"]
fn live_gradle_runs_non_java_projects_tasks_and_arguments() {
    let work = TestWorkspace::new("gradle_generic_tasks");
    let root = work.join("project");
    fs::create_dir_all(root.join("child")).unwrap();
    fs::write(
        root.join("settings.gradle"),
        "rootProject.name='sample'; include 'child'",
    )
    .unwrap();
    fs::write(root.join("build.gradle"), "tasks.register('writeNote') { description='Write a note'; outputs.file('note.txt'); doLast { file('note.txt').text=providers.gradleProperty('note').get() } }").unwrap();
    fs::write(root.join("child/build.gradle"), "tasks.register('checkNote') { group='verification'; description='Check a note'; doLast { assert rootProject.file('note.txt').text == providers.gradleProperty('note').get() } }").unwrap();
    let entry = fixture(work.as_path());
    let snapshot = JavaProjectSnapshot {
        mod_root: io::forward_slash_path(&root),
        java_path: Some(env::var("JAVA_PROJECT_TEST_JAVA").unwrap()),
        target: DEFAULT_LANGUAGE.into(),
        ..Default::default()
    };
    let model = gradle::synchronize(&entry, &snapshot, false, false)
        .unwrap()
        .unwrap();
    assert!(model.projects.is_empty());
    let note = model
        .tasks
        .iter()
        .find(|task| task.path == ":writeNote")
        .unwrap();
    assert_eq!(note.description.as_deref(), Some("Write a note"));
    assert!(note.group.is_none());
    assert!(model.tasks.iter().any(
        |task| task.path == ":child:checkNote" && task.group.as_deref() == Some("verification")
    ));
    let result = gradle::run_task(
        entry.task(),
        &snapshot,
        false,
        &[":writeNote".into(), ":child:checkNote".into()],
        &["-Pnote=sample value".into()],
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(root.join("note.txt")).unwrap(),
        "sample value"
    );
    assert!(result.outputs.iter().any(|path| path.ends_with("note.txt")));
    assert!(gradle::run_task(entry.task(), &snapshot, false, &[":absent".into()], &[]).is_err());
    assert!(
        process::tail(&tasks::log(&entry).unwrap())
            .unwrap()
            .contains("absent")
    );
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA"]
fn live_manual_jar_contains_only_classes_at_target_17_and_preserves_errors() {
    let work = TestWorkspace::new("java_manual_build");
    // Exercise names outside legacy Windows code pages even on a Chinese workstation.
    let root = work.join("project 中文 日本語 Я 🪐 #");
    for directory in ["first", "second", "output", "dependent", "failure"] {
        fs::create_dir_all(root.join(directory)).unwrap();
    }
    fs::write(
        root.join("first/Entry.java"),
        "public class Entry { Helper value; }",
    )
    .unwrap();
    fs::write(root.join("second/Helper.java"), "class Helper {}").unwrap();
    fs::write(root.join("second/resource.txt"), "resource").unwrap();
    let entry = fixture(work.as_path());
    let java = PathBuf::from(env::var("JAVA_PROJECT_TEST_JAVA").unwrap());
    let snapshot = JavaProjectSnapshot {
        mod_root: io::forward_slash_path(&root),
        sources: vec![
            io::forward_slash_path(&root.join("first")),
            io::forward_slash_path(&root.join("second")),
        ],
        java_path: Some(java.to_string_lossy().into()),
        target: DEFAULT_LANGUAGE.into(),
        game_jars: vec!["jars/结果 日本語 Я 🪐.jar".into()],
        primary_jar: Some("jars/结果 日本語 Я 🪐.jar".into()),
        ..Default::default()
    };
    let files = inputs::source_files(&snapshot.sources).unwrap();
    let jar = build::manual(
        entry.task(),
        &snapshot,
        &root.join("output"),
        &root.join("build.log"),
        &[],
        &files,
    )
    .unwrap();
    let bin = java.parent().unwrap();
    assert_eq!(Path::new(&jar), root.join("output/结果 日本語 Я 🪐.jar"));
    // Do not make the verification tools depend on the argument encoding under test.
    fs::copy(&jar, work.join("checked.jar")).unwrap();
    let listing = Command::new(bin.join("jar.exe"))
        .current_dir(work.as_path())
        .args(["tf", "checked.jar"])
        .output()
        .unwrap();
    assert!(listing.status.success());
    let listing = String::from_utf8(listing.stdout).unwrap();
    assert!(listing.contains("Entry.class") && listing.contains("Helper.class"));
    assert!(!listing.contains(".java") && !listing.contains("resource.txt"));
    let detail = Command::new(bin.join("javap.exe"))
        .args(JAVA_ENCODING.map(|option| format!("-J{option}")))
        .current_dir(work.as_path())
        .args(["-verbose", "-classpath", "checked.jar", "Entry"])
        .output()
        .unwrap();
    assert!(detail.status.success());
    assert!(
        String::from_utf8(detail.stdout)
            .unwrap()
            .contains("major version: 61")
    );
    let successful = fs::read(&jar).unwrap();
    let deep = root.join("длинный путь 🪐/".repeat(18));
    fs::create_dir_all(&deep).unwrap();
    let source = deep.join("Dependent.java");
    assert!(source.to_string_lossy().encode_utf16().count() > 260);
    fs::write(&source, "public class Dependent extends Entry {}").unwrap();
    let dependent = build::manual(
        entry.task(),
        &snapshot,
        &root.join("dependent"),
        &root.join("dependent.log"),
        slice::from_ref(&jar),
        &[source],
    )
    .unwrap();
    assert!(fs::metadata(dependent).unwrap().len() > 0);
    fs::write(
        root.join("first/Entry.java"),
        "public class Entry { Missing value; }",
    )
    .unwrap();
    assert_eq!(
        build::manual(
            entry.task(),
            &snapshot,
            &root.join("failure"),
            &root.join("failure.log"),
            &[],
            &files
        )
        .unwrap_err()
        .code(),
        "java_project.execution"
    );
    assert!(
        process::tail(&root.join("failure.log"))
            .unwrap()
            .contains("Missing")
    );
    let (_, positions) = process::completed(&root.join("failure.log")).unwrap();
    assert_eq!(
        fs::canonicalize(&positions[0].path).unwrap(),
        fs::canonicalize(root.join("first/Entry.java")).unwrap()
    );
    assert_eq!(positions[0].line, 1);
    assert_eq!(positions[0].column, Some("public class Entry { ".len() + 1));
    assert!(!positions[0].message.is_empty());
    assert_eq!(fs::read(&jar).unwrap(), successful);
    assert!(!root.join("output/classes").exists());
    work.close().unwrap();
}

#[test]
fn compiler_locations_follow_utf16_carets_uri_paths_and_explicit_columns() {
    let input = concat!(
        "D:\\中文 A\\字符.java:2: 错误: 找不到符号\r\n",
        "\t/* 😀中文 */ \tMissing value;\r\n",
        "\t           \t^\r\n",
        "D:\\中文 A\\字符.java:2:22: error: another problem\n",
        "  x\n  ^\n",
        "e: file:///D:/%E4%B8%AD%E6%96%87%20A/build.gradle.kts:9:7: Unresolved reference: q\n",
        "Settings file 'D:/中文 A/settings.gradle' line: 12\n",
        "relative.java:1: ignored\nD:/other.java:0: ignored\n"
    );
    let entries = process::locations(input);
    assert_eq!(entries.len(), 4);
    assert_eq!((entries[0].line, entries[0].column), (2, Some(14)));
    assert_eq!(entries[0].message, "错误: 找不到符号");
    assert_eq!(entries[1].column, Some(22));
    assert_eq!(entries[1].message, "error: another problem");
    assert_eq!(entries[2].path, "D:/中文 A/build.gradle.kts");
    assert_eq!((entries[2].line, entries[2].column), (9, Some(7)));
    assert_eq!(entries[2].message, "Unresolved reference: q");
    assert_eq!((entries[3].line, entries[3].column), (12, None));
}

#[test]
fn completed_output_keeps_first_errors_with_bounded_cost_and_tail() {
    let work = TestWorkspace::new("java_compiler_locations");
    let file = work.join("output.log");
    let mut output = "C:/src/First.java:8: error: missing\n  X x;\n  ^\n".to_owned();
    output.push_str(&"x".repeat(150_000));
    output.push_str("C:/suffix.java:3:4: discarded suffix\n");
    for line in 1..600 {
        output.push_str(&format!("C:/src/Next.java:{line}:7: error\n"));
    }
    fs::write(&file, output).unwrap();
    let (tail, entries) = process::completed(&file).unwrap();
    assert_eq!(tail.len(), 8192);
    assert!(!tail.contains("First"));
    assert_eq!(entries.len(), 500);
    assert_eq!(entries[0].path, "C:/src/First.java");
    assert_eq!(entries[0].column, Some(3));
    assert_eq!(entries[499].line, 499);
    work.close().unwrap();
}
