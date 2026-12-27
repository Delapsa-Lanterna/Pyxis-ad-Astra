#![cfg(test)]
use crate::services::file_history::query_file_history;
#[cfg(test)]
use crate::services::project_sync::release_project_session;
use crate::test_support::file_formats::read_csv_table as read_csv_data;
use crate::test_support::file_formats::read_json_value as read_json_file;

use crate::errors::AppResult;
use crate::io::{FileChangeSetBuilder, write_utf8_no_bom};
use crate::models::{
    CsvSave, JointEditSnapshot, JsonDocumentOrigin, SaveAction, SpecSave, WriteContentTarget, *,
};
use crate::services;
use crate::services::project::PerformanceTrace;
#[cfg(test)]
use crate::services::project::session::csv_writes;
use crate::services::project::test_support::project_workspace;
use crate::services::project::write::planned_entities;
use crate::services::{project, project_save, write_transactions};
use crate::test_support::file_formats as csv_patch;
use crate::test_support::{self, TestWorkspace};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn fixture(explicit: bool) -> (TestWorkspace, ProjectManifest) {
    let root = project_workspace("default_ship_description");
    fs::create_dir_all(root.join("data/hulls")).unwrap();
    fs::create_dir_all(root.join("data/strings")).unwrap();
    let mut data = json!({"hullId":"old","hullSize":"FRIGATE","custom":{"keep":1}});
    if explicit {
        data["descriptionId"] = json!("old");
    }
    write_utf8_no_bom(&root.join("data/hulls/old.ship"), &data.to_string()).unwrap();
    write_utf8_no_bom(
        &root.join("data/hulls/other.ship"),
        r#"{"hullId":"other","descriptionId":"old"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &root.join("data/hulls/ship_data.csv"),
        "id,name\nold,Old\nother,Other\n",
    )
    .unwrap();
    write_utf8_no_bom(&root.join("data/strings/descriptions.csv"),"id,type,text1,text2,custom\n#note,SHIP,Comment,,007\nold,SHIP,Original,Second,001\nold,WEAPON,Other type,,002\n").unwrap();
    let mut trace = PerformanceTrace::new("description.rename");
    let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
    (root, manifest)
}

fn rename(root: &Path, manifest: &ProjectManifest, mode: &str) -> AppResult<WriteResult<Value>> {
    rename_with(root, manifest, mode, |_| {})
}

fn rename_with(
    root: &Path,
    manifest: &ProjectManifest,
    mode: &str,
    edit: impl FnOnce(&mut Value),
) -> AppResult<WriteResult<Value>> {
    let info = services::query_entity_edit_target(&manifest.session_id, EntityKind::Ship, "old")?;
    let mut data = read_json_file(&root.join("data/hulls/old.ship"))?;
    data["hullId"] = json!("new");
    edit(&mut data);
    match mode {
        "spec" => project_save::execute_save_action(SaveAction::SaveEditorSpec(SpecSave {
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
            target: info.target,
            base_versions: info.base_versions,
            document: csv_patch::json_write(&data),
            json_write: Default::default(),
        })),
        "csv" => {
            let EntityLinkedRecord::Csv { row_key, .. } =
                info.target.linked_record.clone().unwrap()
            else {
                unreachable!()
            };
            project_save::execute_save_action(SaveAction::SaveCsvPatch(CsvSave {
                row_order: None,
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                table: CsvTableKey::Ships,
                base_versions: info.base_versions,
                patches: vec![CsvRowPatch {
                    columns: (json!({"id":"new","name":"Old"})
                        .as_object()
                        .unwrap()
                        .clone())
                    .keys()
                    .cloned()
                    .collect(),
                    comment_changed: true,

                    row_key,
                    action: CsvRowPatchAction::Upsert,
                    row: json!({"id":"new","name":"Old"})
                        .as_object()
                        .unwrap()
                        .clone(),
                    is_comment: false,
                    insert_at: None,
                }],
                associated_specs: vec![csv_patch::prepared_spec_write(
                    &manifest.session_id,
                    CsvTableKey::Ships,
                    AssociatedSpecChange::Rename {
                        previous_id: "old".into(),
                        create: AssociatedSpecCreateParams::Ship {
                            id: "new".into(),
                            hull_name: "Old".into(),
                        },
                    },
                )?],
                json_write: Default::default(),
            }))
            .map(|receipt| {
                receipt.with_content(
                    WriteContentTarget::Json {
                        origin: JsonDocumentOrigin::ModInfo,
                    },
                    json!(null),
                )
            })
        }
        "joint" => {
            let baseline = services::query_joint_edit_request(&JointEditQuery {
                replace_paths: Vec::new(),
                catalog: None,
                catalog_source: None,
                root: JointEditRoot {
                    session_id: manifest.session_id.clone(),
                    mod_root: manifest.mod_root.clone(),
                    kind: JointEditKind::Ship,
                    id: "old".into(),
                },
                row_key: None,
                values: None,
                new_sources: Vec::new(),
            })?;
            let key = baseline.bindings["spec"].clone();
            let prepared = services::prepare_joint_edit(&JointEditDraft {
                replace_paths: Vec::new(),
                baseline,
                values: BTreeMap::from([(key, JointValue::Present(data))]),
            })?;
            project_save::execute_typed_save::<JointEditSnapshot>(SaveAction::SaveJointEdit(
                Box::new(csv_patch::joint_submission(JointEditSubmission {
                    documents: Default::default(),
                    csv_columns: Default::default(),
                    base_versions: prepared.snapshot.base_versions.clone(),
                    snapshot: prepared.snapshot,
                    values: prepared.values,
                    json_write: Default::default(),
                    create_overrides: Vec::new(),
                })),
            ))
            .map(|receipt| {
                let content = receipt.content.as_ref().unwrap();
                let owner = content.target.clone();
                let snapshot = json!(content.value);
                receipt.with_content(owner, snapshot)
            })
        }
        _ => unreachable!(),
    }
}

#[test]
fn default_description_command_rename() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(false);
        let shared = fs::read(root.join("data/hulls/other.ship")).unwrap();
        csv_writes::take_render_counts();
        let receipt = rename(&root, &manifest, mode).unwrap();
        assert_eq!(
            csv_writes::take_render_counts(),
            BTreeMap::from([(CsvTableKey::Ships, 1), (CsvTableKey::Descriptions, 1)]),
            "{mode}"
        );
        let rows = read_csv_data(&root.join("data/strings/descriptions.csv")).unwrap();
        assert_eq!(rows.header, ["id", "type", "text1", "text2", "custom"]);
        assert!(rows.rows[0].is_comment);
        assert_eq!(
            rows.rows[1].data,
            json!({"id":"new","type":"SHIP","text1":"Original","text2":"Second","custom":"001"})
                .as_object()
                .unwrap()
                .clone()
        );
        assert_eq!(rows.rows[2].data["id"], "old");
        assert_eq!(
            fs::read(root.join("data/hulls/other.ship")).unwrap(),
            shared
        );
        assert!(
            read_json_file(&root.join("data/hulls/new.ship"))
                .unwrap()
                .get("descriptionId")
                .is_none()
        );
        assert_eq!(receipt.changes.len(), 3);
        let undo = write_transactions::replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Undo,
            receipt.history.undo_stack[0].id,
            receipt.history.revision,
        )
        .unwrap();
        assert_eq!(
            read_csv_data(&root.join("data/strings/descriptions.csv"))
                .unwrap()
                .rows[1]
                .data["id"],
            "old"
        );
        write_transactions::replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Redo,
            undo.history.redo_stack[0].id,
            undo.history.revision,
        )
        .unwrap();
        assert_eq!(
            read_csv_data(&root.join("data/strings/descriptions.csv"))
                .unwrap()
                .rows[1]
                .data["id"],
            "new"
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn explicit_description_commands() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(true);
        let before = fs::read(root.join("data/strings/descriptions.csv")).unwrap();
        let receipt = rename(&root, &manifest, mode).unwrap();
        assert_eq!(
            fs::read(root.join("data/strings/descriptions.csv")).unwrap(),
            before
        );
        assert_eq!(
            read_json_file(&root.join("data/hulls/new.ship")).unwrap()["descriptionId"],
            "old"
        );
        assert_eq!(receipt.changes.len(), 2);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn rename_uses_the_effective_description_at_the_previous_ship_path() {
    if test_support::isolated_test() {
        return;
    }
    let mut failures = Vec::new();
    for replace in [false, true] {
        for mode in ["csv", "spec", "joint", "ship", "shipSpec"] {
            let work = project_workspace("effective_ship_description");
            let root = work.join("local");
            let parent = work.join("parent");
            for directory in [&root, &parent] {
                fs::create_dir_all(directory.join("data/hulls")).unwrap();
            }
            fs::create_dir_all(root.join("data/strings")).unwrap();
            let original = "data/hulls/old.ship";
            let destination = "data/hulls/new.ship";
            let descriptions = "data/strings/descriptions.csv";
            let previous =
                "id,type,text1\nold,SHIP,Another ship\nmine,SHIP,Actual\nold,WEAPON,Other type\n";
            write_utf8_no_bom(&root.join(descriptions), previous).unwrap();
            write_utf8_no_bom(
                &root.join("data/hulls/ship_data.csv"),
                "id,name,mass,shield type,hitpoints\nold,Old,3,NONE,100\n",
            )
            .unwrap();
            write_utf8_no_bom(&root.join(original), "{hullId:'old',hullName:'Patch'}").unwrap();
            let replacements = if replace {
                vec![original, destination]
            } else {
                vec![]
            };
            write_utf8_no_bom(
                &root.join("mod_info.json"),
                &json!({"id":"local","name":"Local","version":"1","replace":replacements})
                    .to_string(),
            )
            .unwrap();
            for (id, path) in [("old", original), ("new", destination)] {
                write_utf8_no_bom(
                    &parent.join(path),
                    &json!({"hullId":id,"descriptionId":"mine"}).to_string(),
                )
                .unwrap();
            }
            let mut trace = PerformanceTrace::new("description.reference");
            let reference =
                project::open_project_session_traced(&parent, None, &mut trace).unwrap();
            let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
            let session = &manifest.session_id;
            project::set_reference_order(vec![reference.session_id.clone(), session.clone()])
                .unwrap();
            project::set_reference_sources(&[reference.session_id]).unwrap();
            let composition = services::query_json_composition(session, original).unwrap();
            assert_eq!(composition.replace, replace);
            assert_eq!(composition.layers[0].data["descriptionId"], "mine");
            let moved = if mode == "ship" || mode == "shipSpec" {
                let mut op = json!({"operation":"rename","kind":mode,"id":"old","nextId":"new","allowOverwrite":true});
                if mode == "ship" {
                    op["associated"] = json!("overwrite");
                }
                let mut builder = FileChangeSetBuilder::new(&root).unwrap();
                let (review, _) = planned_entities::stage(session, &[op], &mut builder).unwrap();
                let moved = builder
                    .staged_changes()
                    .iter()
                    .any(|change| Path::new(&change.after_path).ends_with(descriptions));
                assert_eq!(review[0]["descriptionRename"].is_object(), moved);
                assert_eq!(
                    fs::read_to_string(root.join(descriptions)).unwrap(),
                    previous
                );
                moved
            } else {
                let saved = rename(&root, &manifest, mode).unwrap();
                let after = fs::read_to_string(root.join(descriptions)).unwrap();
                let moved = after != previous;
                if moved {
                    assert_eq!(after, previous.replacen("old,SHIP", "new,SHIP", 1));
                }
                assert_eq!(saved.changes.len(), if moved { 3 } else { 2 });
                assert_eq!(
                    read_json_file(&root.join(destination)).unwrap(),
                    json!({"hullId":"new","hullName":"Patch"})
                );
                write_transactions::replay(
                    session,
                    &manifest.mod_root,
                    FileChangeReplayDirection::Undo,
                    saved.history.undo_stack[0].id,
                    saved.history.revision,
                )
                .unwrap();
                assert_eq!(
                    fs::read_to_string(root.join(descriptions)).unwrap(),
                    previous
                );
                moved
            };
            if moved != replace {
                failures.push((mode, replace, moved));
            }
            project::set_reference_sources(&[]).unwrap();
            work.close().unwrap();
        }
    }
    assert!(
        failures.is_empty(),
        "(mode, local replacement, moved): {failures:?}"
    );
}

#[test]
fn explicit_description_edits_do_not_move_an_unrelated_row_on_rename() {
    for mode in ["spec", "joint"] {
        for remove in [true, false] {
            let (root, manifest) = fixture(remove);
            let path = root.join("data/strings/descriptions.csv");
            let before = fs::read(&path).unwrap();
            let saved = rename_with(&root, &manifest, mode, |data| {
                if remove {
                    data.as_object_mut().unwrap().remove("descriptionId");
                } else {
                    data["descriptionId"] = json!("custom");
                }
            })
            .unwrap();
            assert_eq!(fs::read(&path).unwrap(), before, "{mode} remove={remove}");
            let spec = read_json_file(&root.join("data/hulls/new.ship")).unwrap();
            assert_eq!(
                spec.get("descriptionId").and_then(Value::as_str),
                (!remove).then_some("custom")
            );
            assert_eq!(saved.changes.len(), 2);
            release_project_session(&manifest.session_id).unwrap();
            root.close().unwrap();
        }
    }
}

fn description_view(snapshot: &Value) -> Value {
    let record = |binding: &str| {
        snapshot["records"]
            .as_array()
            .unwrap()
            .iter()
            .find(|record| record["key"] == snapshot["bindings"][binding])
            .unwrap()
    };
    let description = record("description");
    let spec = record("spec");
    json!({
        "description":snapshot["bindings"]["description"],
        "display":snapshot["hull"]["displayBindings"]["description"],
        "id":description["target"]["identity"],
        "rowKey":if description["source"]["source"] == "mod" { &description["target"]["rowKey"] } else { &Value::Null },
        "source":description["source"],
        "referencedBy":description["referencedBy"],
        "sourceVersion":description["sourceVersion"],
        "baseVersions":description["baseVersions"],
        "value":description["value"],
        "composition":spec["composition"],
        "document":spec["document"],
        "resources":spec["resourceRefs"],
        "hull":snapshot["hull"]["spec"],
        "sprite":snapshot["hull"]["sprite"],
    })
}

#[test]
fn joint_ship_receipt_matches_reopening_the_saved_description_and_layers() {
    if test_support::isolated_test() {
        return;
    }
    let mut failures = Vec::new();
    for mode in ["added", "removed", "inherited", "missing", "default"] {
        let (root, initial) = fixture(mode == "removed");
        release_project_session(&initial.session_id).unwrap();
        let rows = root.join("data/strings/descriptions.csv");
        let previous = if mode == "missing" {
            "id,type,text1\nnew,SHIP,Already here\n".to_owned()
        } else {
            fs::read_to_string(&rows).unwrap()
                + "mine,SHIP,Original binding,,001\nactual,SHIP,Destination,,003\n"
        };
        write_utf8_no_bom(&rows, &previous).unwrap();
        let reference = project_workspace("joint_description_reference");
        let mut trace = PerformanceTrace::new("description.receipt");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        if mode == "inherited" {
            fs::create_dir_all(reference.join("data/hulls")).unwrap();
            for (id, owner) in [("old", "mine"), ("new", "actual")] {
                let path = reference.join(format!("data/hulls/{id}.ship"));
                write_utf8_no_bom(
                    &path,
                    &json!({"hullId":id,"descriptionId":owner,"spriteName":format!("graphics/{id}.png")}).to_string(),
                )
                .unwrap();
            }
            let parent =
                project::open_project_session_traced(&reference, None, &mut trace).unwrap();
            project::set_reference_order(vec![
                parent.session_id.clone(),
                manifest.session_id.clone(),
            ])
            .unwrap();
            project::set_reference_sources(&[parent.session_id]).unwrap();
        }
        let result = rename_with(&root, &manifest, "joint", |data| {
            if mode == "added" {
                data["descriptionId"] = json!("actual");
            } else if mode == "removed" {
                data.as_object_mut().unwrap().remove("descriptionId");
            }
        })
        .unwrap();
        let snapshot = result.content.unwrap().value;
        let opened = services::query_joint_edit_request(&JointEditQuery {
            root: JointEditRoot {
                kind: JointEditKind::Ship,
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                id: "new".into(),
            },
            row_key: None,
            replace_paths: vec![],
            values: None,
            new_sources: vec![],
            catalog: None,
            catalog_source: None,
        })
        .unwrap();
        let expected_id = match mode {
            "added" | "inherited" => "actual",
            _ => "new",
        };
        let expected = description_view(&json!(opened));
        let actual = description_view(&snapshot);
        assert_eq!(expected["id"]["id"], expected_id, "{mode}");
        if expected != actual {
            let fields = expected
                .as_object()
                .unwrap()
                .keys()
                .filter(|field| expected[*field] != actual[*field])
                .cloned()
                .collect::<Vec<_>>();
            failures.push((mode, fields, actual["id"].clone(), expected["id"].clone()));
        }
        if mode != "default" {
            assert_eq!(fs::read_to_string(&rows).unwrap(), previous);
        }
        project::set_reference_sources(&[]).unwrap();
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
        reference.close().unwrap();
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
fn description_collision_is_atomic() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(false);
        release_project_session(&manifest.session_id).unwrap();
        let path = root.join("data/strings/descriptions.csv");
        let text = fs::read_to_string(&path).unwrap() + "new,SHIP,Occupied,,keep\n";
        write_utf8_no_bom(&path, &text).unwrap();
        let mut trace = PerformanceTrace::new("description.collision");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let error = rename(&root, &manifest, mode).unwrap_err();
        assert_eq!(error.code(), "ship.description_target_exists");
        assert!(root.join("data/hulls/old.ship").exists());
        assert!(!root.join("data/hulls/new.ship").exists());
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .undo_stack
                .is_empty()
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn description_version_conflict() {
    let (root, manifest) = fixture(false);
    let info =
        services::query_entity_edit_target(&manifest.session_id, EntityKind::Ship, "old").unwrap();
    assert!(
        info.base_versions
            .iter()
            .any(|version| version.path.ends_with("descriptions.csv"))
    );
    let path = root.join("data/strings/descriptions.csv");
    let text = fs::read_to_string(&path)
        .unwrap()
        .replace("Original", "External");
    write_utf8_no_bom(&path, &text).unwrap();
    let mut data = read_json_file(&root.join("data/hulls/old.ship")).unwrap();
    data["hullId"] = json!("new");
    let error = project_save::execute_save_action(SaveAction::SaveEditorSpec(SpecSave {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
        target: info.target,
        base_versions: info.base_versions,
        document: csv_patch::json_write(&data),
        json_write: Default::default(),
    }))
    .unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    assert!(root.join("data/hulls/old.ship").exists());
    assert!(!root.join("data/hulls/new.ship").exists());
    assert_eq!(fs::read_to_string(path).unwrap(), text);
    release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn missing_description_stays_missing() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(false);
        release_project_session(&manifest.session_id).unwrap();
        let path = root.join("data/strings/descriptions.csv");
        fs::remove_file(&path).unwrap();
        let mut trace = PerformanceTrace::new("description.absent");
        let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
        let receipt = rename(&root, &manifest, mode).unwrap();
        assert!(!path.exists());
        assert_eq!(receipt.changes.len(), 2);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn core_description_copy_rename() {
    let (root, manifest) = fixture(false);
    release_project_session(&manifest.session_id).unwrap();
    let path = root.join("data/strings/descriptions.csv");
    fs::remove_file(&path).unwrap();
    let game = project_workspace("default_description_core");
    let core = game.join("starsector-core/data/strings");
    fs::create_dir_all(&core).unwrap();
    let core_text = "id,type,text1,text5,notes\nold,SHIP,Core description,Fifth,kept\n";
    write_utf8_no_bom(&core.join("descriptions.csv"), core_text).unwrap();
    let mut trace = PerformanceTrace::new("description.core");
    let manifest = project::open_project_session_traced(&root, Some(&game), &mut trace).unwrap();
    let receipt = rename(&root, &manifest, "joint").unwrap();
    let rows = read_csv_data(&path).unwrap();
    assert_eq!(rows.rows[0].data["id"], "new");
    assert_eq!(rows.rows[0].data["text1"], "Core description");
    assert_eq!(rows.rows[0].data["text5"], "Fifth");
    assert_eq!(
        fs::read_to_string(core.join("descriptions.csv")).unwrap(),
        core_text
    );
    let value = receipt.content.unwrap().value;
    let key = value["bindings"]["description"].as_str().unwrap();
    let record = value["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["key"] == key)
        .unwrap();
    assert_eq!(record["value"]["value"]["id"], "new");
    release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
    game.close().unwrap();
}
