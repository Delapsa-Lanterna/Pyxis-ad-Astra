use super::super::AFTER_TEXT_STAGE;
use super::{apply, digest, review, review_file, verify};
use crate::errors::{AppError, AppResult, CommittedStage};
use crate::io::{BLOCK_COMMIT, FileChangeSetBuilder};
use crate::models::write_recovery::{RecoveryConfirmation, RecoveryQuery};
use crate::services::project::test_support::project_workspace;
use crate::services::write_recovery::RecoveryRoot;
use crate::services::{project, project_sync};
use crate::test_support::work_counts;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use tauri::ipc::{Channel, InvokeResponseBody};

#[test]
fn independent_apply_checks_the_full_core_once_and_rejects_stale_reviews() {
    let work = project_workspace("plan_single_snapshot");
    let root = work.join("local");
    let source = work.join("starsector-core/data/strings/unrelated.txt");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::create_dir_all(source.parent().unwrap()).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    fs::write(&source, "first").unwrap();
    let session = project::open_reader_session(&root, Some(&work))
        .unwrap()
        .session_id;
    let ops = [
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let reviewed = review(&session, &ops).unwrap();
    let id = reviewed["planId"].as_str().unwrap();
    let publish = || apply_without_delete(&session, &ops, id, &AtomicBool::new(false));
    fs::write(&source, "other").unwrap();
    assert_eq!(publish().unwrap_err().code(), "plan.stale");
    assert_eq!(fs::read_to_string(root.join(CSV)).unwrap(), TABLE);
    fs::write(&source, "first").unwrap();
    let reads = || work_counts::count("read", &source);
    let start = reads();
    let receipt = publish().unwrap();
    let checked = reads() - start;
    assert_eq!(receipt["verified"], true);
    assert_eq!(
        fs::read_to_string(root.join(CSV)).unwrap(),
        TABLE.replace('6', "9")
    );
    assert_eq!(fs::read_to_string(&source).unwrap(), "first");
    project_sync::release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(
        checked, 1,
        "every Core file is still checked at publication"
    );
}

#[test]
fn mixed_plan_rejects_sources_changed_during_text_staging() {
    let work = project_workspace("mixed_sources");
    let root = work.join("local");
    let source = work.join("starsector-core/data/strings/unrelated.txt");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::create_dir_all(source.parent().unwrap()).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    fs::write(&source, "first").unwrap();
    let session = project::open_reader_session(&root, Some(&work))
        .unwrap()
        .session_id;
    let ops = [
        json!({"operation":"file_create","confirm":true,"path":"notes.txt","text":"draft"}),
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let plan = review(&session, &ops).unwrap();
    let changed = source.clone();
    AFTER_TEXT_STAGE.set(Some(Box::new(move || fs::write(changed, "other").unwrap())));
    let result = apply_without_delete(
        &session,
        &ops,
        plan["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    );
    let saved = fs::read_to_string(root.join(CSV)).unwrap();
    let created = root.join("notes.txt").exists();
    assert_eq!(fs::read_to_string(&source).unwrap(), "other");
    project_sync::release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(result.unwrap_err().code(), "plan.stale");
    assert_eq!(saved, TABLE);
    assert!(!created);
}

#[test]
fn desktop_confirmation_is_after_validation_and_before_the_first_disk_change() {
    let root = project_workspace("plan_guard");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let ops = vec![
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let plan = review(&session, &ops).unwrap();
    let result = apply(
        &session,
        &ops,
        plan["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
        false,
        Some(Box::new(|changes| {
            assert_eq!(changes.len(), 1);
            assert!(Path::new(&changes[0].after_path).ends_with(CSV));
            assert_eq!(fs::read_to_string(root.join(CSV)).unwrap(), TABLE);
            Err(AppError::message(
                "plan.cancelled",
                "Client has disconnected",
            ))
        })),
    );
    assert_eq!(result.unwrap_err().code(), "plan.cancelled");
    assert_eq!(fs::read_to_string(root.join(CSV)).unwrap(), TABLE);
    let result = apply(
        &session,
        &ops,
        "stale",
        &AtomicBool::new(false),
        false,
        Some(Box::new(|_| {
            panic!("stale plans must not request publication")
        })),
    );
    assert_eq!(result.unwrap_err().code(), "plan.stale");
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn a_core_edit_during_confirmation_invalidates_the_review_before_publication() {
    let work = project_workspace("plan_confirm_sources");
    let root = work.join("local");
    let source = work.join("starsector-core/data/strings/strings.json");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::create_dir_all(source.parent().unwrap()).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    fs::write(&source, r#"{"ui":{"title":"start"}}"#).unwrap();
    let session = project::open_reader_session(&root, Some(&work))
        .unwrap()
        .session_id;
    let ops = [
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let plan = review(&session, &ops).unwrap();
    let result = apply(
        &session,
        &ops,
        plan["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
        false,
        Some(Box::new(|changes| {
            assert_eq!(changes.len(), 1);
            fs::write(&source, r#"{"ui":{"title":"after"}}"#).unwrap();
            Ok(())
        })),
    );
    assert_eq!(
        fs::read_to_string(&source).unwrap(),
        r#"{"ui":{"title":"after"}}"#
    );
    assert_eq!(fs::read_to_string(root.join(CSV)).unwrap(), TABLE);
    assert_eq!(result.unwrap_err().code(), "plan.stale");
    project_sync::release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn selecting_an_existing_spec_needs_delete_permission_when_it_removes_the_original() {
    let root = project_workspace("implicit_delete");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::write(root.join(CSV), "id,name,OPs\nold,Original,1\n").unwrap();
    let old = root.join("data/weapons/old.wpn");
    let existing = root.join("data/weapons/existing.wpn");
    fs::write(&old, "{id:'old',extra:6}").unwrap();
    fs::write(&existing, "{id:'existing',extra:4}").unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let ops = vec![
        json!({"operation":"rename","kind":"weapon","id":"old","nextId":"existing","associated":"read","allowOverwrite":true}),
    ];
    let plan = review(&session, &ops).unwrap();
    let id = plan["planId"].as_str().unwrap();
    let blocked = apply_without_delete(&session, &ops, id, &AtomicBool::new(false));
    assert_eq!(blocked.unwrap_err().code(), "external.denied");
    assert_eq!(fs::read_to_string(&old).unwrap(), "{id:'old',extra:6}");
    assert_eq!(
        fs::read_to_string(&existing).unwrap(),
        "{id:'existing',extra:4}"
    );
    assert!(
        fs::read_to_string(root.join(CSV))
            .unwrap()
            .contains("old,Original")
    );
    let allowed = apply(&session, &ops, id, &AtomicBool::new(false), true, None).unwrap();
    assert_eq!(allowed["verified"], true);
    assert!(!old.exists());
    assert_eq!(
        fs::read_to_string(&existing).unwrap(),
        "{id:'existing',extra:4}"
    );
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn an_embedded_mod_is_not_in_the_parent_projects_write_scope() {
    let root = project_workspace("plan_nested_mod");
    let child = root.join("backup/test");
    fs::create_dir_all(&child).unwrap();
    fs::write(child.join("mod_info.json"), "{id:'child'}").unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let ops = vec![
        json!({"operation":"file_create","path":"backup/test/source.txt","text":"draft","confirm":true}),
    ];
    let nested = review(&session, &ops);
    assert_eq!(nested.unwrap_err().code(), "project.nested_mod");
    fs::remove_file(child.join("mod_info.json")).unwrap();
    let allowed = review(&session, &ops).unwrap();
    fs::write(child.join("mod_info.json"), "{id:'child'}").unwrap();
    let blocked = apply_without_delete(
        &session,
        &ops,
        allowed["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    );
    assert_eq!(blocked.unwrap_err().code(), "project.nested_mod");
    assert!(!child.join("source.txt").exists());
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    builder
        .rename_directory(
            "backup",
            "archive",
            builder.directory_files("backup").unwrap(),
        )
        .unwrap();
    assert!(
        matches!(review_file(builder.root(),&builder.staged_changes()[0]),Err(e) if e.code()=="project.nested_mod")
    );
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

fn apply_without_delete(
    session: &str,
    operations: &[Value],
    id: &str,
    cancelled: &AtomicBool,
) -> AppResult<Value> {
    apply(session, operations, id, cancelled, false, None)
}

const CSV: &str = "data/weapons/weapon_data.csv";
const TABLE: &str = "name,id,OPs\r\nAlpha,alpha,6\r\n";

#[test]
fn plan_identity_accepts_reordered_members_but_preserves_operation_order() {
    let root = project_workspace("plan_client_order");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let name = json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"name","expected":"Alpha","value":"Edited"});
    let cost = json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9});
    let original = review(&session, &[name.clone(), cost.clone()]).unwrap();
    let reversed = review(&session, &[cost, name.clone()]).unwrap();
    assert_ne!(original["planId"], reversed["planId"]);
    let forwarded = [
        name,
        json!({"value":9,"expected":"6","field":"OPs","id":"alpha","kind":"weapon","operation":"set_field"}),
    ];
    let result = apply_without_delete(
        &session,
        &forwarded,
        original["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(result["verified"], true);
    assert_eq!(
        fs::read_to_string(root.join(CSV)).unwrap(),
        TABLE.replace("Alpha", "Edited").replace(",6", ",9")
    );
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn an_updated_review_input_and_a_cancelled_publication_both_preserve_the_snapshot() {
    let root = project_workspace("cancel_review");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::create_dir_all(root.join("data/config")).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let op = json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9});
    let ops = vec![op];
    let report = review(&session, &ops).unwrap();
    let id = report["planId"].as_str().unwrap();
    let error = apply_without_delete(&session, &ops, id, &AtomicBool::new(true)).unwrap_err();
    assert_eq!(error.code(), "plan.cancelled");
    fs::write(root.join("data/config/settings.json"), "{}").unwrap();
    let error = apply_without_delete(&session, &ops, id, &AtomicBool::new(false)).unwrap_err();
    assert_eq!(error.code(), "plan.stale");
    assert_eq!(fs::read_to_string(root.join(CSV)).unwrap(), TABLE);
    let outside =
        json!({"files":[{"path":"../../not-granted","beforeHash":null,"afterHash":null}]});
    assert!(verify(&session, &outside).is_err());
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn a_history_failure_keeps_the_commit_stage_and_never_replays_the_disk_step() {
    let root = project_workspace("post_commit_plan");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let ops = vec![
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let report = review(&session, &ops).unwrap();
    let id = report["planId"].as_str().unwrap();
    BLOCK_COMMIT.with(|stages| stages.borrow_mut().push(CommittedStage::History));
    let error = apply_without_delete(&session, &ops, id, &AtomicBool::new(false)).unwrap_err();
    assert!(matches!(
        error.committed_stage(),
        Some(CommittedStage::History)
    ));
    assert_eq!(
        fs::read_to_string(root.join(CSV)).unwrap(),
        TABLE.replace(",6", ",9")
    );
    assert_eq!(
        verify(&session, &json!({"files":report["files"]})).unwrap()["verified"],
        true
    );
    assert!(apply_without_delete(&session, &ops, id, &AtomicBool::new(false)).is_err());
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn a_directory_receipt_covers_names_empty_directories_and_binary_data() {
    let root = project_workspace("review_directory");
    fs::create_dir_all(root.join("old/empty")).unwrap();
    fs::write(root.join("old/java.class"), [0xff, 0xfe, 0, 1]).unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    builder
        .rename_directory("old", "new", builder.directory_files("old").unwrap())
        .unwrap();
    let record = review_file(builder.root(), &builder.staged_changes()[0]).unwrap();
    let input = json!({"files":[record]});
    builder.apply().unwrap();
    assert_eq!(verify(&session, &input).unwrap()["verified"], true);
    fs::remove_dir(root.join("new/empty")).unwrap();
    assert_eq!(verify(&session, &input).unwrap()["verified"], false);
    fs::create_dir(root.join("new/empty")).unwrap();
    fs::write(root.join("new/java.class"), [0xff, 0xfe, 0, 2]).unwrap();
    assert_eq!(verify(&session, &input).unwrap()["verified"], false);
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn a_rename_receipt_checks_the_saved_spelling_even_when_the_bytes_are_unchanged() {
    let root = project_workspace("review_rename_case");
    fs::write(root.join("Sample.txt"), "case").unwrap();
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    let ops = [
        json!({"operation":"file_move","path":"Sample.txt","target":"sample.txt",
        "version":digest(b"case"),"confirm":true}),
    ];
    let plan = review(&session, &ops).unwrap();
    let mut input = json!({"files":plan["files"]});
    let check = |value: &Value| verify(&session, value).unwrap();
    assert_eq!(check(&input)["verified"], false);
    let receipt = apply_without_delete(
        &session,
        &ops,
        plan["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(receipt["verified"], true);
    input["files"][0]["afterHash"] = json!(digest(b"case").to_ascii_uppercase());
    assert_eq!(check(&input)["verified"], true);
    fs::rename(root.join("sample.txt"), root.join("Sample.txt")).unwrap();
    assert_eq!(check(&input)["verified"], false);
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn verification_requires_both_explicit_hashes_even_for_absent_files() {
    let root = project_workspace("verify_omitted");
    let session = project::open_reader_session(&root, None)
        .unwrap()
        .session_id;
    for item in [
        json!({"path":"absent","beforeHash":null}),
        json!({"path":"absent","afterHash":null}),
        json!({"path":"absent","beforeHash":"x","afterHash":null}),
        json!(["absent", null, false, null, null]),
        json!({"path":"absent","beforeHash":null,"afterHash":null,"oldPath":null}),
    ] {
        let result = verify(&session, &json!({"files":[item]}));
        assert_eq!(result.unwrap_err().code(), "plan.invalid");
    }
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn replacing_the_entire_directory_invalidates_even_a_byte_identical_review() {
    let root = project_workspace("plan_root_alias");
    let project = root.join("mod");
    for name in ["mod", "new"] {
        fs::create_dir_all(root.join(name).join("data/weapons")).unwrap();
        fs::write(root.join(name).join(CSV), TABLE).unwrap();
    }
    let session = project::open_reader_session(&project, None)
        .unwrap()
        .session_id;
    let ops = vec![
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let report = review(&session, &ops).unwrap();
    project_sync::release_project_session(&session).unwrap();
    fs::rename(&project, root.join("old")).unwrap();
    fs::rename(root.join("new"), &project).unwrap();
    let session = project::open_reader_session(&project, None)
        .unwrap()
        .session_id;
    let result = apply_without_delete(
        &session,
        &ops,
        report["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    );
    assert_eq!(result.unwrap_err().code(), "plan.stale");
    assert_eq!(fs::read_to_string(project.join(CSV)).unwrap(), TABLE);
    project_sync::release_project_session(&session).unwrap();
    root.close().unwrap();
}

#[test]
fn a_failed_disk_receipt_still_delivers_the_committed_result_to_open_windows() {
    let root = project_workspace("plan_receipt_delivery");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::write(root.join(CSV), TABLE).unwrap();
    let manifest = project::open_reader_session(&root, None).unwrap();
    let session = &manifest.session_id;
    let operations = vec![
        json!({"operation":"set_field","kind":"weapon","id":"alpha","field":"OPs","expected":"6","value":9}),
    ];
    let plan = review(session, &operations).unwrap();
    let (send, receive) = mpsc::channel();
    let label = "reviewed-write-receipt";
    project_sync::register(
        label,
        Some(manifest.mod_root.clone()),
        true,
        Channel::new(move |response| {
            let data = match response {
                InvokeResponseBody::Json(json) => json.into_bytes(),
                InvokeResponseBody::Raw(bytes) => bytes,
            };
            send.send(serde_json::from_slice::<Value>(&data).unwrap())
                .unwrap();
            Ok(())
        }),
    )
    .unwrap();
    BLOCK_COMMIT.with(|stages| stages.borrow_mut().push(CommittedStage::Receipt));
    let result = apply_without_delete(
        session,
        &operations,
        plan["planId"].as_str().unwrap(),
        &AtomicBool::new(false),
    );
    project_sync::release_window(label).unwrap();
    let delivered: Vec<_> = receive
        .try_iter()
        .filter(|item| item["kind"] == "saved" && item["event"]["sessionId"] == *session)
        .collect();
    assert_eq!(
        fs::read_to_string(root.join(CSV)).unwrap(),
        TABLE.replace(",6", ",9")
    );
    assert_eq!(delivered.len(), 1);
    assert_eq!(
        delivered[0]["event"]["result"]["changes"][0]["afterText"],
        TABLE.replace(",6", ",9")
    );
    assert_eq!(
        result.unwrap_err().committed_stage(),
        Some(CommittedStage::Receipt)
    );
    assert_eq!(
        verify(session, &json!({"files":plan["files"]})).unwrap()["verified"],
        true
    );
    project_sync::release_project_session(session).unwrap();
    let scope = RecoveryRoot::desktop(&manifest.mod_root).unwrap();
    let pending = scope.status(&RecoveryQuery::default()).unwrap();
    let value = serde_json::to_value(pending).unwrap();
    assert_eq!(value["pending"], true);
    assert_eq!(value["summary"]["after"], 1);
    assert_eq!(value["files"][0]["path"], CSV);
    scope
        .acknowledge(
            RecoveryConfirmation {
                review_id: value["reviewId"].as_str().unwrap().to_owned(),
                confirm: true,
            },
            || Ok(()),
        )
        .unwrap();
    assert_eq!(
        fs::read_to_string(root.join(CSV)).unwrap(),
        TABLE.replace(",6", ",9")
    );
    root.close().unwrap();
}
