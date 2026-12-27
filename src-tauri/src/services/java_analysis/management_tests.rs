use super::{
    ComponentManagement, ManagementAction, ManagementCompletion, ManagementOperation,
    ManagementSnapshot,
};
use crate::errors::AppError;
use crate::services::java_analysis::{initialize_at, start};
use crate::test_support::TestWorkspace;
use pyxis_java_analysis::transfer::TransferControl;
use pyxis_java_analysis::versions::JDT_VERSION;
use pyxis_java_analysis::{
    AnalysisRequest, AnalysisRuntime, Builtin, Error as AnalysisError, Manifest, Package,
    PackageFile, dependencies, java_path,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::test::{mock_builder, mock_context, noop_assets};

fn listener(values: &Arc<Mutex<Vec<Value>>>) -> Channel<ManagementSnapshot> {
    let values = Arc::clone(values);
    Channel::new(move |body| {
        let InvokeResponseBody::Json(text) = body else {
            panic!("JSON management snapshot");
        };
        values
            .lock()
            .unwrap()
            .push(serde_json::from_str(&text).unwrap());
        Ok(())
    })
}

fn other_dependencies(root: &Path, package: &Package) -> PathBuf {
    let files = vec![PackageFile {
        path: "lib/old.jar".into(),
        bytes: 3,
        sha256: hex::encode(Sha256::digest(b"old")),
    }];
    let hash = hex::encode(Sha256::digest(serde_json::to_vec(&files).unwrap()));
    let version = format!("jdt-{}-{}", JDT_VERSION, &hash[..16]);
    assert_ne!(version, package.version);
    let directory = root.join(&version);
    fs::create_dir_all(directory.join("lib")).unwrap();
    fs::write(directory.join("lib/old.jar"), b"old").unwrap();
    let manifest = Manifest {
        version,
        protocol: package.protocol,
        java: package.java,
        bundles: vec!["lib/old.jar".into()],
        files,
    };
    fs::write(
        directory.join("engine.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    assert_eq!(dependencies::inspect(&directory).unwrap(), manifest);
    directory
}

fn check_dependency_failure(runtime: &Arc<AnalysisRuntime>, state: &str, code: &str) {
    let manager = ComponentManagement::new(Arc::clone(runtime));
    let snapshot = manager
        .begin(ManagementAction::Refresh, "inspect-fixture".into())
        .unwrap()
        .wait()
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(snapshot.phase, "succeeded");
    assert_eq!(snapshot.installation, state);
    let failed: AppError = runtime
        .start(&runtime.paths().root.join("absent-java.exe"))
        .unwrap_err()
        .into();
    let expected = runtime
        .dependency_directory()
        .unwrap()
        .join(&runtime.package().version);
    assert_eq!(failed.code(), code, "{failed}");
    assert_eq!(
        failed.location().and_then(|place| place.path.as_deref()),
        Some(expected.to_string_lossy().as_ref())
    );
    assert!(failed.to_string().contains(&runtime.package().version));
    assert_eq!(runtime.managed_counts().unwrap(), (0, 0));
    assert!(!runtime.paths().workspaces.exists());
    assert!(!runtime.paths().logs.exists());
    manager.shutdown().unwrap();
}

#[test]
fn malformed_installation_settings_keep_the_manager_available_for_explicit_repair() {
    for value in ["{", r#""relative-directory""#] {
        let work = TestWorkspace::new("java_dependency_settings");
        let config = work.join("java-analysis");
        fs::create_dir(&config).unwrap();
        let settings = config.join("dependencies.json");
        fs::write(&settings, value).unwrap();
        let runtime = Arc::new(initialize_at(&work).unwrap());
        let manager = ComponentManagement::new(Arc::clone(&runtime));
        let snapshot = manager
            .begin(ManagementAction::Refresh, "inspect-damaged".into())
            .unwrap()
            .wait()
            .unwrap();
        assert_eq!(snapshot.installation, "damaged");
        assert!(snapshot.error.unwrap().contains("dependencies.json"));
        assert!(snapshot.installation_path.is_empty());
        for result in [
            runtime.verify_dependencies(),
            runtime.remove_dependencies(),
            runtime.start(&work.join("missing-java.exe")).map(drop),
        ] {
            let failure = AppError::from(result.unwrap_err());
            assert_eq!(failure.code(), "java_analysis.dependencies_damaged");
            assert_eq!(
                failure.location().unwrap().path.as_deref(),
                settings.to_str()
            );
        }
        assert_eq!(runtime.managed_counts().unwrap(), (0, 0));
        assert_eq!(fs::read_to_string(&settings).unwrap(), value);
        assert_eq!(fs::read_dir(&config).unwrap().count(), 1);
        let repaired = work.join("selected");
        fs::create_dir(&repaired).unwrap();
        let next = manager
            .begin(
                ManagementAction::Directory {
                    directory: repaired.to_string_lossy().into_owned(),
                },
                "select-directory".into(),
            )
            .unwrap()
            .wait()
            .unwrap();
        assert_eq!(next.installation, "missing");
        assert!(next.error.is_none());
        assert_eq!(
            runtime.dependency_directory().unwrap(),
            fs::canonicalize(&repaired).unwrap()
        );
        manager.shutdown().unwrap();
        runtime.shutdown().unwrap();
        let reopened = initialize_at(&work).unwrap();
        assert_eq!(
            reopened.dependency_directory().unwrap(),
            fs::canonicalize(&repaired).unwrap()
        );
        reopened.shutdown().unwrap();
        work.close().unwrap();
    }
}

#[test]
fn dependency_state_records_one_warning_with_no_java_work() {
    let work = TestWorkspace::new("java_dependency_events");
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let runtime = AnalysisRuntime::new(
        &work,
        Arc::new(move |event| sink.lock().unwrap().push(event)),
    )
    .unwrap();
    let java = work.join("java.exe");
    assert!(runtime.start(&java).is_err());
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].code, "java_analysis.start_failed");
    assert!(!events[0].fault);
    assert_eq!(
        events[0].context["dependencySet"],
        runtime.package().version
    );
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn dependency_state_ignores_a_linked_sibling_manifest() {
    let (work, outside, link) = TestWorkspace::junction("java_dependency_link", "link");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let other = other_dependencies(&work.join("other"), runtime.package());
    fs::copy(other.join("engine.json"), outside.join("engine.json")).unwrap();
    let root = runtime.dependency_directory().unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::rename(link, root.join(other.file_name().unwrap())).unwrap();
    check_dependency_failure(&runtime, "missing", "java_analysis.dependencies_missing");
    work.close().unwrap();
}

#[test]
fn dependency_state_missing_ignores_staging_locks_and_unrelated_manifests() {
    let work = TestWorkspace::new("java_dependency_absent");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let root = runtime.dependency_directory().unwrap();
    let check =
        || check_dependency_failure(&runtime, "missing", "java_analysis.dependencies_missing");
    check();
    assert!(!runtime.paths().root.exists());
    let other = other_dependencies(&root, runtime.package());
    fs::rename(
        &other,
        root.join(format!(
            "{}.staging",
            other.file_name().unwrap().to_string_lossy()
        )),
    )
    .unwrap();
    fs::write(
        root.join(format!("{}.lock", runtime.package().version)),
        b"",
    )
    .unwrap();
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("engine.json"), b"broken").unwrap();
    fs::create_dir(root.join("jdt-unrelated")).unwrap();
    fs::write(root.join("jdt-unrelated/engine.json"), b"{}").unwrap();
    check();
    work.close().unwrap();
}

#[test]
fn dependency_state_detects_a_different_inventory_at_the_same_jdt_version() {
    let work = TestWorkspace::new("java_dependency_mismatch");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let root = runtime.dependency_directory().unwrap();
    let other = other_dependencies(&root, runtime.package());
    let original = fs::read(other.join("engine.json")).unwrap();
    check_dependency_failure(
        &runtime,
        "incompatible",
        "java_analysis.dependencies_mismatch",
    );
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    assert_eq!(manager.inspect().unwrap(), ("incompatible".into(), 0, 0));
    assert_eq!(fs::read(other.join("engine.json")).unwrap(), original);
    assert_eq!(fs::read(other.join("lib/old.jar")).unwrap(), b"old");
    assert!(!root.join(&runtime.package().version).exists());
    fs::rename(&other, root.join(&runtime.package().version)).unwrap();
    check_dependency_failure(
        &runtime,
        "incompatible",
        "java_analysis.dependencies_mismatch",
    );
    work.close().unwrap();
}

#[test]
fn dependency_state_partial_or_corrupt_current_installation_takes_precedence() {
    let work = TestWorkspace::new("java_dependency_partial");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let root = runtime.dependency_directory().unwrap();
    let other = other_dependencies(&root, runtime.package());
    let current = root.join(&runtime.package().version);
    fs::create_dir(&current).unwrap();
    let check =
        || check_dependency_failure(&runtime, "damaged", "java_analysis.dependencies_damaged");
    check();
    fs::write(current.join("engine.json"), b"{").unwrap();
    check();
    let builtin: Builtin = serde_json::from_slice(include_bytes!(
        "../../../java-analysis/resources/builtin.json"
    ))
    .unwrap();
    fs::write(
        current.join("engine.json"),
        serde_json::to_vec(&builtin.dependencies).unwrap(),
    )
    .unwrap();
    check();
    let jar = current.join(&runtime.package().artifacts[0].path);
    fs::create_dir_all(jar.parent().unwrap()).unwrap();
    fs::write(&jar, b"corrupt").unwrap();
    check();
    assert_eq!(fs::read(jar).unwrap(), b"corrupt");
    assert_eq!(fs::read(other.join("lib/old.jar")).unwrap(), b"old");
    work.close().unwrap();
}

#[test]
fn dependency_state_start_publishes_inventory_changes_without_a_settings_refresh() {
    let work = TestWorkspace::new("java_dependency_updates");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    let app = mock_builder()
        .manage(Arc::clone(&runtime))
        .manage(Arc::clone(&manager))
        .build(mock_context(noop_assets()))
        .unwrap();
    let root = runtime.dependency_directory().unwrap();
    let old = other_dependencies(&root, runtime.package());
    let current = root.join(&runtime.package().version);
    let first = manager
        .begin(ManagementAction::Refresh, "initial".into())
        .unwrap()
        .wait()
        .unwrap();
    assert_eq!(first.installation, "incompatible");
    let delivered = Arc::new(Mutex::new(Vec::new()));
    manager
        .subscribe("main".into(), "observed".into(), listener(&delivered))
        .unwrap();
    let attempt = |code, status, bytes| {
        let error = start(app.handle(), &work.join("unused-java.exe")).unwrap_err();
        assert_eq!(error.code(), code);
        let last = delivered.lock().unwrap().last().unwrap().clone();
        assert_eq!(last["installation"], status);
        assert_eq!(last["installedBytes"], bytes);
        assert_eq!(last["instances"], 0);
        assert_eq!(last["operationKey"], "initial");
        assert_eq!(manager.snapshot().unwrap().installation, status);
    };
    fs::rename(&old, work.join("previous")).unwrap();
    attempt("java_analysis.dependencies_missing", "missing", 0);
    fs::create_dir(&current).unwrap();
    fs::write(current.join("engine.json"), b"bad").unwrap();
    attempt("java_analysis.dependencies_damaged", "damaged", 3);
    fs::rename(current, work.join("partial")).unwrap();
    fs::rename(work.join("previous"), &old).unwrap();
    attempt("java_analysis.dependencies_mismatch", "incompatible", 0);
    attempt("java_analysis.dependencies_mismatch", "incompatible", 0);
    assert_eq!(delivered.lock().unwrap().len(), 4);
    manager.shutdown().unwrap();
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn dependency_state_never_counts_a_directory_link_as_managed_bytes() {
    let (work, outside, link) = TestWorkspace::junction("java_dependency_bytes", "linked");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    let root = runtime.dependency_directory().unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::write(outside.join("unmanaged"), b"other files").unwrap();
    let target = root.join(&runtime.package().version);
    fs::rename(link, &target).unwrap();
    assert_eq!(
        manager.inspect().unwrap_err().code(),
        "java_analysis.staging_link"
    );
    fs::rename(
        &target,
        root.join(format!("{}.staging", runtime.package().version)),
    )
    .unwrap();
    assert_eq!(
        manager.inspect().unwrap_err().code(),
        "java_analysis.staging_link"
    );
    assert_eq!(fs::read(outside.join("unmanaged")).unwrap(), b"other files");
    manager.shutdown().unwrap();
    work.close().unwrap();
}

#[test]
fn dependency_state_ignores_an_unrelated_manifest_with_an_unmatched_inventory_hash() {
    let work = TestWorkspace::new("java_dependency_identity");
    let runtime = Arc::new(initialize_at(&work).unwrap());
    let root = runtime.dependency_directory().unwrap();
    let manifest = other_dependencies(&root, runtime.package()).join("engine.json");
    let mut changed: Manifest = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    changed.files[0].bytes += 1;
    fs::write(&manifest, serde_json::to_vec(&changed).unwrap()).unwrap();
    check_dependency_failure(&runtime, "missing", "java_analysis.dependencies_missing");
    work.close().unwrap();
}

#[test]
fn management_subscriptions_refresh_failure_and_closed_state() {
    let work = TestWorkspace::new("java_management");
    let runtime = Arc::new(initialize_at(&work.join("config")).unwrap());
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    let first = Arc::new(Mutex::new(Vec::new()));
    let second = Arc::new(Mutex::new(Vec::new()));
    manager
        .subscribe("main".into(), "main-subscription".into(), listener(&first))
        .unwrap();
    manager
        .subscribe(
            "second".into(),
            "second-subscription".into(),
            listener(&second),
        )
        .unwrap();
    manager
        .begin(ManagementAction::Refresh, "refresh-first".into())
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(manager.snapshot().unwrap().installation, "missing");
    assert_eq!(manager.snapshot().unwrap().installed_bytes, 0);
    assert!(!runtime.paths().root.exists());
    let package = runtime.package();
    assert_eq!(
        manager.snapshot().unwrap().download_bytes,
        package.artifacts.iter().map(|file| file.bytes).sum::<u64>()
    );
    let directory = runtime
        .dependency_directory()
        .unwrap()
        .join(&package.version);
    fs::create_dir_all(directory.join("lib")).unwrap();
    fs::write(directory.join("lib/sample.jar"), b"sample-jar").unwrap();
    fs::write(directory.join("engine.json"), b"invalid").unwrap();
    let stage = directory.with_file_name(format!("{}.staging", package.version));
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("partial"), b"stage").unwrap();
    let inspection = manager.inspect().unwrap();
    assert_eq!(inspection, ("damaged".into(), 5, 17));
    manager
        .begin(ManagementAction::Refresh, "refresh-size".into())
        .unwrap();
    manager.join_worker().unwrap();
    let before = first.lock().unwrap().len();
    manager
        .begin(
            ManagementAction::Probe {
                java_path: work.join("absent-java.exe").to_string_lossy().into_owned(),
            },
            "probe-failure".into(),
        )
        .unwrap();
    manager.join_worker().unwrap();
    let failed = manager.snapshot().unwrap();
    assert_eq!(failed.installed_bytes, 17);
    assert_eq!(failed.staged_bytes, 5);
    assert_eq!(failed.phase, "failed");
    assert!(failed.error.is_some());
    let next_control = TransferControl::default();
    {
        let mut state = manager.state().unwrap();
        state.current = Some(ManagementOperation {
            key: "next-download".into(),
            action: ManagementAction::Download,
            control: next_control.clone(),
            completion: Arc::new(ManagementCompletion::default()),
        });
        state.snapshot.operation_key = Some("next-download".into());
        state.snapshot.active = true;
        state.snapshot.phase = "downloading".into();
    }
    let stale = manager.cancel("refresh-first").unwrap();
    assert_eq!(stale.operation_key.as_deref(), Some("next-download"));
    assert_eq!(stale.phase, "downloading");
    assert!(next_control.check().is_ok());
    let cancelled = manager.cancel("next-download").unwrap();
    assert_eq!(cancelled.phase, "cancelling");
    assert!(matches!(
        next_control.check(),
        Err(AnalysisError::Cancelled)
    ));
    {
        let mut state = manager.state().unwrap();
        state.snapshot.active = false;
        state.current = None;
    }
    assert!(first.lock().unwrap().len() > before);
    assert_eq!(first.lock().unwrap().len(), second.lock().unwrap().len());
    manager.unsubscribe("main", "main-subscription").unwrap();
    let before = first.lock().unwrap().len();
    manager
        .begin(ManagementAction::Refresh, "refresh-last".into())
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(first.lock().unwrap().len(), before);
    manager.shutdown().unwrap();
    assert!(
        manager
            .begin(ManagementAction::Refresh, "after-shutdown".into())
            .is_err()
    );
    runtime.shutdown().unwrap();
    drop(manager);
    drop(runtime);
    work.close().unwrap();
}

#[test]
fn queued_component_operations_run_fifo_and_cancel_uses_the_owned_operation() {
    let work = TestWorkspace::new("java_management_count_order");
    let runtime = Arc::new(initialize_at(&work.join("config")).unwrap());
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    let current_control = TransferControl::default();
    {
        let mut state = manager.state().unwrap();
        state.current = Some(ManagementOperation {
            key: "queue-first".into(),
            action: ManagementAction::Refresh,
            control: current_control.clone(),
            completion: Arc::new(ManagementCompletion::default()),
        });
        state.worker_running = true;
        state.snapshot.operation_key = Some("queue-first".into());
        state.snapshot.action = Some(ManagementAction::Refresh);
        state.snapshot.active = true;
        state.snapshot.phase = "checking".into();
    }
    let second = manager
        .begin(
            ManagementAction::Probe {
                java_path: "fixture-java".into(),
            },
            "queue-second".into(),
        )
        .unwrap();
    assert_eq!(second.snapshot.queued, 1);
    let stale = manager.cancel("expired-operation").unwrap();
    assert_eq!(stale.operation_key.as_deref(), Some("queue-first"));
    assert_eq!(stale.queued, 1);
    manager.cancel("queue-second").unwrap();
    let second_receipt = second.wait().unwrap();
    assert_eq!(
        second_receipt.operation_key.as_deref(),
        Some("queue-second")
    );
    assert_eq!(second_receipt.phase, "cancelled");
    assert_eq!(manager.snapshot().unwrap().queued, 0);
    assert_eq!(manager.cancel("queue-first").unwrap().phase, "cancelling");
    assert!(matches!(
        current_control.check(),
        Err(AnalysisError::Cancelled)
    ));
    {
        let mut state = manager.state().unwrap();
        state.current = None;
        state.worker_running = false;
        state.snapshot.active = false;
    }
    manager.shutdown().unwrap();
    runtime.shutdown().unwrap();
    drop(manager);
    drop(runtime);
    work.close().unwrap();
}

#[test]
#[ignore = "requires JAVA_ANALYSIS_TEST_JAVA and JAVA_ANALYSIS_TEST_JAVA_OTHER"]
fn live_management_install_repair_selfcheck_stop_remove_and_release() {
    let java =
        PathBuf::from(env::var_os("JAVA_ANALYSIS_TEST_JAVA").expect("explicit Java 17 executable"));
    let work = TestWorkspace::new("java_component_live");
    let runtime = Arc::new(initialize_at(&work.join("configuration 中文 spaces")).unwrap());
    let manager = ComponentManagement::new(Arc::clone(&runtime));
    let deliveries = Arc::new(Mutex::new(Vec::new()));
    manager
        .subscribe(
            "main".into(),
            "live-subscription".into(),
            listener(&deliveries),
        )
        .unwrap();
    let mut operation_keys = [
        "download-first",
        "refresh-damaged",
        "repair",
        "self-check-refresh",
        "stop-analysis",
        "remove-package",
        "download-final",
    ]
    .into_iter();
    let mut execute = |action| {
        manager
            .begin(action, operation_keys.next().unwrap().into())
            .unwrap();
        manager.join_worker().unwrap();
        let snapshot = manager.snapshot().unwrap();
        assert_eq!(snapshot.phase, "succeeded", "{snapshot:?}");
        snapshot
    };
    let started = Instant::now();
    let downloaded = execute(ManagementAction::Download);
    let download_ms = started.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(downloaded.installation, "installed");
    let package = runtime.package();
    let installation = runtime
        .dependency_directory()
        .unwrap()
        .join(&package.version);
    let libraries = fs::read_dir(installation.join("lib")).unwrap();
    let mut count = 0;
    let mut bytes = 0;
    for library in libraries {
        count += 1;
        bytes += library.unwrap().metadata().unwrap().len();
    }
    assert_eq!(count, package.artifacts.len());
    assert_eq!(downloaded.download_bytes, bytes);
    assert_eq!(
        downloaded.installed_bytes,
        bytes
            + fs::metadata(installation.join("engine.json"))
                .unwrap()
                .len()
    );
    assert!(runtime.installed().unwrap());
    let jar = installation.join(&package.artifacts[0].path);
    fs::write(&jar, b"fixture corruption").unwrap();
    assert_eq!(execute(ManagementAction::Refresh).installation, "damaged");
    execute(ManagementAction::Download);
    assert!(runtime.installed().unwrap());
    let test = ManagementAction::Test {
        java_path: java.to_string_lossy().into_owned(),
    };
    let beginning = manager
        .begin(test.clone(), "live-self-check".into())
        .unwrap();
    assert_eq!(
        manager
            .begin(test, "duplicate-self-check".into())
            .unwrap()
            .operation_key,
        beginning.operation_key
    );
    let queued = execute(ManagementAction::Refresh);
    manager.join_worker().unwrap();
    assert_eq!(queued.phase, "succeeded");
    assert!(queued.environment.as_ref().unwrap().released);
    let receipt = beginning.wait().unwrap();
    assert_eq!(receipt.operation_key.as_deref(), Some("live-self-check"));
    assert_eq!(receipt.phase, "succeeded");
    let self_check_ms = receipt.environment.as_ref().unwrap().milliseconds;
    assert_eq!(runtime.instance_count().unwrap(), 0);
    assert_eq!(
        fs::read_dir(&runtime.paths().workspaces).unwrap().count(),
        0
    );
    let started = Instant::now();
    for _ in 0..100 {
        assert_eq!(manager.snapshot().unwrap().projects, 0);
    }
    let snapshot_ms = started.elapsed().as_secs_f64() * 1000.0 / 100.0;
    let instance = runtime.start(&java).unwrap();
    let source = work.join("source");
    fs::create_dir(&source).unwrap();
    runtime
        .request(
            &instance,
            &AnalysisRequest::Open {
                id: json!(1),
                project: "neutral".into(),
                sources: vec![java_path(&source).to_string_lossy().into_owned()],
                classpath: vec![],
                java_home: java
                    .parent()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
                language: Some("17".into()),
            },
        )
        .unwrap();
    assert_eq!(manager.snapshot().unwrap().projects, 1);
    manager
        .begin(ManagementAction::Download, "download-in-use".into())
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(manager.snapshot().unwrap().phase, "failed");
    execute(ManagementAction::Stop);
    assert_eq!(runtime.instance_count().unwrap(), 0);
    assert_eq!(runtime.project_count().unwrap(), 0);
    let instance = runtime.start(&java).unwrap();
    runtime.close(&instance).unwrap();
    manager
        .begin(
            ManagementAction::Probe {
                java_path: work.join("missing-java.exe").to_string_lossy().into_owned(),
            },
            "probe-missing".into(),
        )
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(manager.snapshot().unwrap().phase, "failed");
    let other_java =
        env::var("JAVA_ANALYSIS_TEST_JAVA_OTHER").expect("explicit Java runtime below 17");
    manager
        .begin(
            ManagementAction::Probe {
                java_path: other_java,
            },
            "probe-wrong-version".into(),
        )
        .unwrap();
    manager.join_worker().unwrap();
    assert_eq!(manager.snapshot().unwrap().phase, "failed");
    assert!(
        manager
            .snapshot()
            .unwrap()
            .error
            .unwrap()
            .contains("Java 17 or newer is required")
    );
    manager
        .begin(
            ManagementAction::Test {
                java_path: java.to_string_lossy().into_owned(),
            },
            "self-check-cancelled".into(),
        )
        .unwrap();
    assert_eq!(
        manager
            .cancel("live-self-check")
            .unwrap()
            .operation_key
            .as_deref(),
        Some("self-check-cancelled")
    );
    assert_eq!(
        manager.cancel("self-check-cancelled").unwrap().phase,
        "cancelling"
    );
    manager.join_worker().unwrap();
    assert_eq!(manager.snapshot().unwrap().phase, "cancelled");
    assert_eq!(runtime.instance_count().unwrap(), 0);
    assert_eq!(
        fs::read_dir(&runtime.paths().workspaces).unwrap().count(),
        0
    );
    let saved_logs = fs::read_dir(&runtime.paths().logs).unwrap().count();
    assert_eq!(saved_logs, 3);
    let removed = execute(ManagementAction::Remove);
    assert_eq!(removed.installation, "missing");
    assert_eq!(removed.staged_bytes, 0);
    assert_eq!(
        fs::read_dir(&runtime.paths().logs).unwrap().count(),
        saved_logs
    );
    execute(ManagementAction::Download);
    manager
        .begin(
            ManagementAction::Test {
                java_path: java.to_string_lossy().into_owned(),
            },
            "self-check-shutdown".into(),
        )
        .unwrap();
    let shutdown_started = Instant::now();
    manager.shutdown().unwrap();
    let shutdown_ms = shutdown_started.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(runtime.instance_count().unwrap(), 0);
    assert_eq!(
        fs::read_dir(&runtime.paths().workspaces).unwrap().count(),
        0
    );
    runtime.shutdown().unwrap();
    println!(
        "{}",
        json!({"downloadMilliseconds":download_ms,"snapshotMeanMilliseconds":snapshot_ms,"selfCheckMilliseconds":self_check_ms,"shutdownWaitMilliseconds":shutdown_ms,"jarFiles":count,"downloadBytes":bytes,"installedBytes":downloaded.installed_bytes,"logFiles":saved_logs,"deliveries":deliveries.lock().unwrap().len(),"workspaceFiles":0,"instances":0,"projects":0})
    );
    drop(manager);
    drop(runtime);
    work.close().unwrap();
}
