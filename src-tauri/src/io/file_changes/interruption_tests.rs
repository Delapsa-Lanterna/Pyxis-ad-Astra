use super::directory::{DIRECTORY_STEP, Step};
use super::{FILE_PREPARED, FILE_STEP, FileChangeSetBuilder};
use crate::errors::AppError;
use crate::io;
use crate::io::mod_creation::create_new_mod;
use crate::models::FileChangeReplayDirection;
use crate::models::write_recovery::{RecoveryConfirmation, RecoveryQuery, WriteOperation};
use crate::services::write_recovery::{self, RecoveryRoot};
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
#[cfg(windows)]
use std::cell::RefCell;
#[cfg(windows)]
use std::fs::File;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::{env, fs, thread};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

const CHILD_ROOT: &str = "PYXIS_TEST_INTERRUPTED_PROJECT";

fn interrupted_writer(root: &Path) {
    let mut candidate = FileChangeSetBuilder::new(root).unwrap();
    candidate
        .text_file("first.txt", Some("written".into()))
        .unwrap();
    candidate
        .text_file("second.txt", Some("queued".into()))
        .unwrap();
    FILE_STEP.with(|step| {
        *step.borrow_mut() = Some(Box::new(|index, _| {
            if index == 1 {
                // No unwinding, Drop, in-memory rollback or completion handlers.
                process::exit(73);
            }
            Ok(())
        }));
    });
    candidate.apply().unwrap();
    panic!("the second step was never reached");
}

#[test]
fn a_partial_batch_blocks_the_next_writer_even_after_the_directory_moves() {
    if let Some(root) = env::var_os(CHILD_ROOT) {
        write_recovery::initialize();
        return interrupted_writer(Path::new(&root));
    }
    let workspace = TestWorkspace::new("interrupted_batch");
    let root = workspace.join("project");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("mod_info.json"), r#"{"id":"test"}"#).unwrap();
    fs::write(root.join("second.txt"), "before").unwrap();
    let result = Command::new(env::current_exe().unwrap())
        .args(["--exact", thread::current().name().unwrap(), "--nocapture"])
        .env(CHILD_ROOT, &root)
        .env("LOCALAPPDATA", workspace.outer().join("local"))
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(73), "{result:?}");
    let moved = workspace.join("renamed");
    fs::rename(&root, &moved).unwrap();
    assert_eq!(fs::read(moved.join("first.txt")).unwrap(), b"written");
    assert_eq!(fs::read(moved.join("second.txt")).unwrap(), b"before");
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 3);
    fs::create_dir(&root).unwrap();
    let write = |path: &Path| {
        let mut next = FileChangeSetBuilder::new(path)?;
        next.text_file("other.txt", Some("unrelated".into()))?;
        next.apply()
    };
    write(&root).unwrap();
    assert_eq!(fs::read(root.join("other.txt")).unwrap(), b"unrelated");
    let err = write(&moved).expect_err("a new edit must wait for review of the interrupted batch");
    assert_eq!(err.code(), "recovery.pending");
    assert!(!moved.join("other.txt").exists());
    workspace.close().unwrap();
}

fn launch(root: &Path, case: &str) {
    let result = Command::new(env::current_exe().unwrap())
        .args(["--exact", thread::current().name().unwrap(), "--nocapture"])
        .env(CHILD_ROOT, root)
        .env("PYXIS_TEST_INTERRUPT_CASE", case)
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(73), "{result:?}");
}

fn interrupted_changes(root: &Path, case: &str) {
    if case == "claimed" {
        let scope = RecoveryRoot::external(root.to_str().unwrap()).unwrap();
        let review = status(&scope);
        assert_eq!(review["summary"]["after"], 1);
        let error = scope
            .acknowledge(approval(&review), || panic!("another process owns the Mod"))
            .unwrap_err();
        assert_eq!(error.code(), "project.busy");
        assert!(error.to_string().contains("进程"), "{error}");
        process::exit(73);
    }
    if matches!(case, "write" | "undo" | "redo") {
        return interrupt_receipt(root, case);
    }
    let mut changes = FileChangeSetBuilder::new(root).unwrap();
    if case == "prepared" {
        changes
            .text_file("original.txt", Some("private replacement".into()))
            .unwrap();
        FILE_PREPARED.with(|step| step.set(Some(|_, _| process::exit(73))));
    } else if case == "handoff" {
        let files = changes.directory_files("source").unwrap();
        changes.rename_directory("source", "target", files).unwrap();
        DIRECTORY_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(|_, phase| {
                if phase == Step::Displaced {
                    process::exit(73);
                }
                Ok(())
            }));
        });
    } else {
        changes
            .text_file("original.txt", Some("private replacement".into()))
            .unwrap();
        changes.text_file("removed.bin", None).unwrap();
        changes
            .rename_text_file("old.txt", "renamed.txt", "after".into())
            .unwrap();
        changes.text_file("added.txt", Some("new".into())).unwrap();
        changes
            .file("binary", None, Some("AAEC/w==".into()))
            .unwrap();
        changes.delete_directory("source").unwrap();
        changes
            .text_file("tail.txt", Some("never written".into()))
            .unwrap();
        let stop = case.parse::<usize>().unwrap();
        FILE_STEP.with(|step| {
            *step.borrow_mut() = Some(Box::new(move |index, _| {
                if index == stop {
                    process::exit(73)
                }
                Ok(())
            }));
        });
    }
    changes.apply().unwrap();
    panic!("expected to exit inside the selected step");
}

fn child() -> bool {
    if let Some(root) = env::var_os(CHILD_ROOT) {
        write_recovery::initialize();
        interrupted_changes(
            Path::new(&root),
            &env::var("PYXIS_TEST_INTERRUPT_CASE").unwrap(),
        );
        return true;
    }
    false
}

fn project() -> TestWorkspace {
    let root = TestWorkspace::new("recovery_review");
    fs::create_dir_all(root.join("source").join("empty")).unwrap();
    fs::write(root.join("source").join("untouched.txt"), b"keep me").unwrap();
    fs::write(root.join("mod_info.json"), b"{}").unwrap();
    fs::write(root.join("original.txt"), b"private preimage").unwrap();
    fs::write(root.join("old.txt"), b"initial").unwrap();
    fs::write(root.join("removed.bin"), [0, 0xff, 0x42]).unwrap();
    root
}

fn status(scope: &RecoveryRoot) -> Value {
    serde_json::to_value(scope.status(&RecoveryQuery::default()).unwrap()).unwrap()
}

fn approval(review: &Value) -> RecoveryConfirmation {
    RecoveryConfirmation {
        review_id: review["reviewId"].as_str().unwrap().into(),
        confirm: true,
    }
}

#[test]
fn fresh_read_classifies_both_sides_at_every_interruption_without_replaying_any_step() {
    if child() {
        return;
    }
    for cut in 0..=6 {
        let work = project();
        launch(&work, &cut.to_string());
        let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
        let report = status(&scope);
        assert_eq!(report["operation"], "write");
        assert_eq!(
            report["summary"],
            json!({"total":7,"before":7-cut,"after":cut,"intermediate":0,"unknown":0,"changed":0,"unchanged":0})
        );
        for (i, file) in report["files"].as_array().unwrap().iter().enumerate() {
            assert_eq!(file["index"], i);
            assert_eq!(file["state"], if i < cut { "after" } else { "before" });
        }
        assert_eq!(report["files"][2]["oldPath"], "old.txt");
        assert_eq!(report["files"][2]["path"], "renamed.txt");
        assert_eq!(report["files"][5]["directory"], true);
        assert_eq!(
            report["files"][4]["afterHash"],
            io::sha256_digest(&[0, 1, 2, 255])
        );
        assert_eq!(report, status(&scope));
        assert!(work.join("tail.txt").try_exists().is_ok_and(|v| !v));
        assert_eq!(work.join("source").join("empty").is_dir(), cut <= 5);
        assert_eq!(work.join("removed.bin").exists(), cut <= 1);
        assert_eq!(work.join("renamed.txt").exists(), cut > 2);
        assert_eq!(work.join("old.txt").exists(), cut <= 2);
        assert_eq!(work.join("added.txt").exists(), cut > 3);
        let private = work
            .outer()
            .join("local")
            .join("com.delapsa-lanterna.pyxis-ad-astra")
            .join("recovery");
        let records = fs::read_dir(&private)
            .unwrap()
            .map(|f| fs::read(f.unwrap().path()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(records.len(), 1);
        let text = String::from_utf8(records[0].clone()).unwrap();
        for secret in [
            "private replacement",
            "private preimage",
            "never written",
            "AAEC/w==",
            "keep me",
            work.to_str().unwrap(),
        ] {
            assert!(!text.contains(secret), "{secret}");
        }
        assert!(!report.to_string().contains("private preimage"));
        let ack = scope.acknowledge(approval(&report), || Ok(())).unwrap();
        assert_eq!(serde_json::to_value(ack).unwrap(), json!({"pending":false}));
        assert_eq!(status(&scope), json!({"pending":false}));
        assert_eq!(fs::read_dir(&private).unwrap().count(), 0);
        assert_eq!(work.join("source").join("empty").is_dir(), cut <= 5);
        assert_eq!(work.join("added.txt").exists(), cut > 3);
        assert!(!work.join("tail.txt").exists());
        work.close().unwrap();
    }
}

#[test]
fn a_second_process_can_inspect_but_cannot_confirm_an_owned_project_without_a_window() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "1");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let before = status(&scope);
    let owner = io::try_claim_project(&work).unwrap().unwrap();
    launch(&work, "claimed");
    assert_eq!(status(&scope), before);
    drop(owner);
    scope.acknowledge(approval(&before), || Ok(())).unwrap();
    assert_eq!(status(&scope), json!({"pending":false}));
    assert_eq!(
        fs::read(work.join("original.txt")).unwrap(),
        b"private replacement"
    );
    assert_eq!(fs::read(work.join("removed.bin")).unwrap(), [0, 0xff, 0x42]);
    work.close().unwrap();
}

#[test]
fn changed_or_cancelled_reviews_never_release_the_gate_or_touch_an_external_edit() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "4");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let first = scope
        .status(&RecoveryQuery {
            limit: 2,
            ..RecoveryQuery::default()
        })
        .unwrap();
    let review = serde_json::to_value(first).unwrap();
    assert_eq!(review["nextOffset"], 2);
    let stale = approval(&review);
    let continuation = RecoveryQuery {
        review_id: Some(stale.review_id.clone()),
        offset: 2,
        limit: 2,
    };
    fs::write(work.join("tail.txt"), b"foreign").unwrap();
    assert_eq!(
        scope.status(&continuation).unwrap_err().code(),
        "recovery.stale"
    );
    assert_eq!(
        scope.acknowledge(stale, || Ok(())).unwrap_err().code(),
        "recovery.stale"
    );
    let changed = status(&scope);
    assert_eq!(changed["files"][6]["state"], "changed");
    assert_ne!(review["reviewId"], changed["reviewId"]);
    let mut refused = approval(&changed);
    refused.confirm = false;
    assert_eq!(
        scope
            .acknowledge(refused, || panic!("not authorized"))
            .unwrap_err()
            .code(),
        "recovery.invalid"
    );
    let err = scope
        .acknowledge(approval(&changed), || {
            Err(AppError::message("bridge.cancelled", "cancelled"))
        })
        .unwrap_err();
    assert_eq!(err.code(), "bridge.cancelled");
    assert_eq!(changed, status(&scope));
    let err = scope
        .acknowledge(approval(&changed), || {
            fs::write(work.join("tail.txt"), b"concurrent edit")?;
            Ok(())
        })
        .unwrap_err();
    assert_eq!(err.code(), "recovery.stale");
    let current = status(&scope);
    assert_ne!(current["reviewId"], changed["reviewId"]);
    scope.acknowledge(approval(&current), || Ok(())).unwrap();
    assert_eq!(fs::read(work.join("tail.txt")).unwrap(), b"concurrent edit");
    assert_eq!(fs::read(work.join("added.txt")).unwrap(), b"new");
    work.close().unwrap();
}

#[test]
fn review_locates_the_displaced_directory_and_never_removes_a_public_or_private_file() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "handoff");
    assert!(!work.join("source").exists() && !work.join("target").exists());
    fs::remove_file(work.join("mod_info.json")).unwrap();
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    let entry = &report["files"][0];
    assert_eq!(entry["state"], "intermediate");
    let original = work.join(entry["originalPath"].as_str().unwrap());
    assert!(original.join("empty").is_dir());
    assert_eq!(
        fs::read(original.join("untouched.txt")).unwrap(),
        b"keep me"
    );
    fs::write(original.join("untouched.txt"), b"external").unwrap();
    assert_eq!(
        scope
            .acknowledge(approval(&report), || Ok(()))
            .unwrap_err()
            .code(),
        "recovery.stale"
    );
    let revised = status(&scope);
    assert_eq!(revised["files"][0]["state"], "changed");
    scope.acknowledge(approval(&revised), || Ok(())).unwrap();
    assert_eq!(
        fs::read(original.join("untouched.txt")).unwrap(),
        b"external"
    );
    assert!(!work.join("source").exists() && !work.join("target").exists());
    work.close().unwrap();
}

fn record_directory(work: &TestWorkspace) -> PathBuf {
    work.outer()
        .join("local")
        .join("com.delapsa-lanterna.pyxis-ad-astra")
        .join("recovery")
}

fn sole_record(work: &TestWorkspace) -> PathBuf {
    let mut files = fs::read_dir(record_directory(work)).unwrap();
    let result = files.next().unwrap().unwrap().path();
    assert!(files.next().is_none());
    result
}

#[test]
fn the_staged_tree_is_identified_and_the_review_binds_it_without_cleaning_up() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "handoff");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    let staged = work.join(
        report["files"][0]["stagedPath"]
            .as_str()
            .expect("locate the unpublished tree"),
    );
    let item = staged.join("untouched.txt");
    assert_eq!(fs::read(&item).unwrap(), b"keep me");
    fs::write(&item, "another program").unwrap();
    assert_eq!(
        scope
            .acknowledge(approval(&report), || Ok(()))
            .unwrap_err()
            .code(),
        "recovery.stale"
    );
    let updated = status(&scope);
    scope.acknowledge(approval(&updated), || Ok(())).unwrap();
    assert_eq!(fs::read(&item).unwrap(), b"another program");
    work.close().unwrap();
}

#[test]
fn pending_child_also_protects_text_and_enclosing_directory_writes_from_the_parent() {
    if child() {
        return;
    }
    let work = project();
    let root = work.join("bundle").join("mod");
    fs::create_dir_all(&root).unwrap();
    fs::rename(work.join("source"), root.join("source")).unwrap();
    fs::write(root.join("mod_info.json"), b"{}").unwrap();
    for name in ["original.txt", "old.txt", "removed.bin"] {
        fs::rename(work.join(name), root.join(name)).unwrap();
    }
    launch(&root, "1");
    let scope = RecoveryRoot::external(root.to_str().unwrap()).unwrap();
    let report = status(&scope);
    // Broken descriptors must not turn a child into an unprotected subdirectory.
    fs::remove_file(root.join("mod_info.json")).unwrap();
    let mut edit = FileChangeSetBuilder::new(&work).unwrap();
    edit.text_file("sibling.txt", Some("independent".into()))
        .unwrap();
    edit.apply().unwrap();
    for path in ["bundle/mod/original.txt", "bundle/mod/other/new.txt"] {
        let mut candidate = FileChangeSetBuilder::new(&work).unwrap();
        candidate
            .text_file(path, Some("from parent".into()))
            .unwrap();
        assert_eq!(candidate.apply().unwrap_err().code(), "recovery.pending");
    }
    let mut candidate = FileChangeSetBuilder::new(&work).unwrap();
    candidate.delete_directory("bundle").unwrap();
    assert_eq!(candidate.apply().unwrap_err().code(), "recovery.pending");
    assert_eq!(
        fs::read(root.join("original.txt")).unwrap(),
        b"private replacement"
    );
    assert!(!root.join("other").exists());
    assert_eq!(status(&scope), report);
    scope.acknowledge(approval(&report), || Ok(())).unwrap();
    let mut candidate = FileChangeSetBuilder::new(&work).unwrap();
    candidate.delete_directory("bundle").unwrap();
    candidate.apply().unwrap();
    assert_eq!(fs::read(work.join("sibling.txt")).unwrap(), b"independent");
    work.close().unwrap();
}

#[test]
fn a_partial_record_blocks_writes_and_future_versions_require_a_compatible_reader() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "2");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let before = status(&scope);
    let file = sole_record(&work);
    let bytes = fs::read(&file).unwrap();
    fs::write(&file, br#"{"version":2,"future":"new"}"#).unwrap();
    let future = status(&scope);
    assert_eq!(future["operation"], "unsupported");
    assert_eq!(
        scope
            .acknowledge(approval(&future), || panic!("future version"))
            .unwrap_err()
            .code(),
        "recovery.unsupported"
    );
    let mut changed: Value = serde_json::from_slice(&bytes).unwrap();
    changed["intent"]["files"][0]["path"] = json!("other.txt");
    fs::write(&file, serde_json::to_vec(&changed).unwrap()).unwrap();
    let mismatch = status(&scope);
    assert_eq!(mismatch["operation"], "damaged");
    assert_eq!(mismatch["files"], json!([]));
    fs::write(&file, &bytes[..bytes.len() / 2]).unwrap();
    let torn = status(&scope);
    assert_eq!(torn["operation"], "damaged");
    for obsolete in [&before, &future, &mismatch] {
        assert_eq!(
            scope
                .acknowledge(approval(obsolete), || panic!("stale"))
                .unwrap_err()
                .code(),
            "recovery.stale"
        );
    }
    let mut next = FileChangeSetBuilder::new(&work).unwrap();
    next.text_file("other.txt", Some("lost".into())).unwrap();
    assert_eq!(next.apply().unwrap_err().code(), "recovery.pending");
    scope.acknowledge(approval(&torn), || Ok(())).unwrap();
    assert!(!file.exists());
    assert_eq!(
        fs::read(work.join("original.txt")).unwrap(),
        b"private replacement"
    );
    assert!(!work.join("other.txt").exists());
    work.close().unwrap();
}

#[test]
fn metadata_must_be_durable_before_even_creating_a_parent_directory() {
    let work = project();
    let folder = record_directory(&work);
    fs::create_dir_all(folder.parent().unwrap()).unwrap();
    fs::write(&folder, b"do not replace me").unwrap();
    let mut first = FileChangeSetBuilder::new(&work).unwrap();
    first
        .text_file("brand/new.txt", Some("new".into()))
        .unwrap();
    assert_eq!(first.apply().unwrap_err().code(), "recovery.storage");
    assert!(!work.join("brand").exists());
    let settings = work.outer().join("settings");
    fs::create_dir(&settings).unwrap();
    io::publish_config_file(&settings.join("private.json"), "{}".into()).unwrap();
    assert_eq!(fs::read(settings.join("private.json")).unwrap(), b"{}");
    assert_eq!(fs::read(&folder).unwrap(), b"do not replace me");
    work.close().unwrap();
}

#[test]
fn after_disk_before_receipt_holds_one_intent_until_explicit_review() {
    if child() {
        return;
    }
    for operation in ["undo", "redo", "write"] {
        let work = project();
        launch(&work, operation);
        let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
        let first = status(&scope);
        assert_eq!(first["operation"], operation);
        assert_eq!(first["summary"]["after"], 2);
        assert_eq!(first["summary"]["total"], 2);
        let undo = operation == "undo";
        let row = &first["files"][usize::from(undo)];
        assert_eq!(row["oldPath"], if undo { "OLD.txt" } else { "old.txt" });
        assert_eq!(row["path"], if undo { "old.txt" } else { "OLD.txt" });
        let current = if undo { "initial" } else { "replacement" };
        assert_eq!(
            fs::read(work.join(row["path"].as_str().unwrap())).unwrap(),
            current.as_bytes()
        );
        assert_eq!(work.join("new.txt").exists(), !undo);
        let lease = io::acquire_root_write_lock(&work).unwrap();
        for op in [
            WriteOperation::Write,
            WriteOperation::Undo,
            WriteOperation::Redo,
        ] {
            assert_eq!(
                io::with_project_publication(work.to_str().unwrap(), op, || Ok(()))
                    .unwrap_err()
                    .code(),
                "recovery.pending"
            );
        }
        drop(lease);
        scope.acknowledge(approval(&first), || Ok(())).unwrap();
        assert_eq!(work.join("new.txt").exists(), !undo);
        work.close().unwrap();
    }
}

fn interrupt_receipt(root: &Path, case: &str) {
    let mut builder = FileChangeSetBuilder::new(root).unwrap();
    builder
        .rename_text_file("old.txt", "OLD.txt", "replacement".into())
        .unwrap();
    builder
        .text_file("new.txt", Some("created".into()))
        .unwrap();
    let lease = io::acquire_root_write_lock(root).unwrap();
    let operation = match case {
        "undo" => WriteOperation::Undo,
        "redo" => WriteOperation::Redo,
        _ => WriteOperation::Write,
    };
    let changes = if case == "write" {
        None
    } else {
        let changes = builder.apply().unwrap();
        if case == "redo" {
            lease
                .apply_changes(&changes, FileChangeReplayDirection::Undo)
                .unwrap();
        }
        Some(changes)
    };
    io::with_project_publication::<()>(root.to_str().unwrap(), operation, || {
        if let Some(changes) = changes {
            let direction = if case == "undo" {
                FileChangeReplayDirection::Undo
            } else {
                FileChangeReplayDirection::Redo
            };
            lease.apply_changes(&changes, direction)?;
        } else {
            let mut edit = FileChangeSetBuilder::new(root)?;
            edit.rename_text_file("old.txt", "OLD.txt", "replacement".into())?;
            edit.text_file("new.txt", Some("created".into()))?;
            edit.apply()?;
        }
        let scope = RecoveryRoot::desktop(root.to_str().unwrap())?;
        assert_eq!(
            scope.status(&RecoveryQuery::default()).unwrap_err().code(),
            "project.busy"
        );
        process::exit(73)
    })
    .unwrap();
}

#[test]
fn a_new_mod_template_cannot_write_inside_a_paused_project() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "1");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    let create = |parent: &Path| create_new_mod(parent, "other", r#"{"id":"other"}"#);
    for parent in [work.as_path(), &work.join("source")] {
        assert_eq!(create(parent).unwrap_err().code(), "recovery.pending");
        assert!(!parent.join("other").exists());
    }
    let sibling = work.outer().join("unrelated");
    fs::create_dir(&sibling).unwrap();
    assert!(create(&sibling).unwrap().join("mod_info.json").is_file());
    assert_eq!(status(&scope), report);
    scope.acknowledge(approval(&report), || Ok(())).unwrap();
    assert!(create(&work).unwrap().join("mod_info.json").is_file());
    work.close().unwrap();
}

#[test]
fn editing_a_subdirectory_as_its_own_text_root_cannot_bypass_the_mod_pause() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "1");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    let dir = work.join("source");
    let mut edit = FileChangeSetBuilder::new(&dir).unwrap();
    edit.text_file("untouched.txt", Some("different".into()))
        .unwrap();
    assert_eq!(edit.apply().unwrap_err().code(), "recovery.pending");
    assert_eq!(fs::read(dir.join("untouched.txt")).unwrap(), b"keep me");
    scope.acknowledge(approval(&report), || Ok(())).unwrap();
    work.close().unwrap();
}

#[test]
fn an_incomplete_file_handoff_reports_only_the_prepared_location_and_never_publishes_it() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "prepared");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    let row = &report["files"][0];
    assert_eq!(row["state"], "before");
    assert!(row.get("originalPath").is_none());
    let staged = work.join(row["stagedPath"].as_str().expect("prepared file"));
    assert_eq!(fs::read(&staged).unwrap(), b"private replacement");
    assert_eq!(
        fs::read(work.join("original.txt")).unwrap(),
        b"private preimage"
    );
    fs::write(&staged, b"partial bytes").unwrap();
    assert_eq!(
        scope
            .acknowledge(approval(&report), || Ok(()))
            .unwrap_err()
            .code(),
        "recovery.stale"
    );
    let next = status(&scope);
    assert_eq!(next["files"][0]["state"], "before");
    scope.acknowledge(approval(&next), || Ok(())).unwrap();
    assert_eq!(fs::read(staged).unwrap(), b"partial bytes");
    assert_eq!(
        fs::read(work.join("original.txt")).unwrap(),
        b"private preimage"
    );
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn a_foreign_handle_preventing_temp_cleanup_keeps_the_exact_location_for_review() {
    thread_local! {
        static OBSERVER: RefCell<Option<File>> = const { RefCell::new(None) };
    }
    let work = project();
    let mut edit = FileChangeSetBuilder::new(&work).unwrap();
    edit.text_file("original.txt", Some("staged bytes".into()))
        .unwrap();
    FILE_PREPARED.with(|hook| {
        hook.set(Some(|staged, target| {
            let held = File::options()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .open(staged)
                .unwrap();
            OBSERVER.with(|lock| *lock.borrow_mut() = Some(held));
            fs::write(target, "foreign edit").unwrap();
        }))
    });
    let error = edit.apply().unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    OBSERVER.with(|lock| drop(lock.borrow_mut().take()));
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    let report = status(&scope);
    assert_eq!(report["pending"], true, "cleanup is incomplete");
    let row = &report["files"][0];
    assert_eq!(row["state"], "changed");
    let staged = work.join(row["stagedPath"].as_str().unwrap());
    assert_eq!(fs::read(&staged).unwrap(), b"staged bytes");
    scope.acknowledge(approval(&report), || Ok(())).unwrap();
    assert_eq!(fs::read(&staged).unwrap(), b"staged bytes");
    assert_eq!(
        fs::read(work.join("original.txt")).unwrap(),
        b"foreign edit"
    );
    work.close().unwrap();
}

#[test]
fn ordinary_failure_clears_only_after_successful_rollback() {
    for conflict in [false, true] {
        let work = project();
        let mut edit = FileChangeSetBuilder::new(&work).unwrap();
        edit.text_file("original.txt", Some("ours".into())).unwrap();
        edit.text_file("tail.txt", Some("not reached".into()))
            .unwrap();
        let first = work.join("original.txt");
        FILE_STEP.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |index, _| {
                if index == 1 {
                    if conflict {
                        fs::write(&first, b"foreign")?;
                    }
                    return Err(AppError::message("test.step", "stop after first write"));
                }
                Ok(())
            }))
        });
        let result = edit.apply();
        FILE_STEP.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(result.unwrap_err().code(), "test.step");
        let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
        let report = status(&scope);
        assert_eq!(report["pending"], conflict);
        assert!(!work.join("tail.txt").exists());
        if conflict {
            assert_eq!(report["files"][0]["state"], "changed");
            scope.acknowledge(approval(&report), || Ok(())).unwrap();
            assert_eq!(fs::read(work.join("original.txt")).unwrap(), b"foreign");
        } else {
            assert_eq!(
                fs::read(work.join("original.txt")).unwrap(),
                b"private preimage"
            );
            assert_eq!(fs::read_dir(record_directory(&work)).unwrap().count(), 0);
        }
        work.close().unwrap();
    }
}

#[test]
fn a_failed_commit_after_publication_does_not_look_like_a_clean_rollback() {
    let work = project();
    let root = work.to_str().unwrap();
    let lease = io::acquire_root_write_lock(&work).unwrap();
    let failed = io::with_project_publication::<()>(root, WriteOperation::Write, || {
        let mut edit = FileChangeSetBuilder::new(&work)?;
        edit.text_file("original.txt", Some("committed".into()))?;
        edit.apply()?;
        assert_eq!(fs::read(work.join("original.txt")).unwrap(), b"committed");
        Err(AppError::message("test.receipt", "receipt failed"))
    });
    assert_eq!(failed.unwrap_err().code(), "test.receipt");
    drop(lease);
    let scope = RecoveryRoot::external(root).unwrap();
    let report = status(&scope);
    assert_eq!(report["files"][0]["state"], "after");
    scope.acknowledge(approval(&report), || Ok(())).unwrap();
    assert_eq!(fs::read(work.join("original.txt")).unwrap(), b"committed");
    work.close().unwrap();
}

#[test]
fn a_type_conflict_still_binds_every_actual_byte_on_both_sides_of_the_review() {
    if child() {
        return;
    }
    let work = project();
    launch(&work, "6");
    let scope = RecoveryRoot::external(work.to_str().unwrap()).unwrap();
    fs::create_dir(work.join("tail.txt")).unwrap();
    let inner = work.join("tail.txt").join("extra");
    let unexpected = work.join("source");
    fs::write(&inner, b"initial").unwrap();
    fs::write(&unexpected, b"initial").unwrap();
    for path in [&inner, &unexpected] {
        let first = status(&scope);
        assert_eq!(first["summary"]["changed"], 2);
        let err = scope
            .acknowledge(approval(&first), || {
                fs::write(path, b"another")?;
                Ok(())
            })
            .unwrap_err();
        assert_eq!(err.code(), "recovery.stale");
        let updated = status(&scope);
        assert_ne!(updated["reviewId"], first["reviewId"]);
        for slot in [5, 6] {
            assert_eq!(updated["files"][slot]["reason"], "recovery.type_changed");
            assert_eq!(
                updated["files"][slot]["actualHash"].as_str().unwrap().len(),
                64
            );
        }
    }
    scope
        .acknowledge(approval(&status(&scope)), || Ok(()))
        .unwrap();
    assert_eq!(fs::read(&inner).unwrap(), b"another");
    assert_eq!(fs::read(&unexpected).unwrap(), b"another");
    work.close().unwrap();
}
