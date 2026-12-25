#![cfg(test)]
use crate::services::file_history::query_file_history;
#[cfg(test)]
use crate::services::project_sync::release_project_session;
use crate::test_support::file_formats::read_csv_table as read_csv_data;
use crate::test_support::file_formats::read_json_value as read_json_file;

use crate::errors::AppResult;
use crate::io::write_utf8_no_bom;
use crate::models::{
    CsvSave, JointEditSnapshot, JsonDocumentOrigin, SaveAction, SpecSave, WriteContentTarget, *,
};
use crate::services;
use crate::services::project::PerformanceTrace;
#[cfg(test)]
use crate::services::project::session::csv_writes;
use crate::services::project::test_support::project_workspace;
use crate::services::{project, project_save, write_transactions};
use crate::test_support::TestWorkspace;
use crate::test_support::file_formats as csv_patch;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn fixture(collision: bool) -> (TestWorkspace, ProjectManifest) {
    let root = project_workspace("weapon_description");
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    fs::create_dir_all(root.join("data/strings")).unwrap();
    write_utf8_no_bom(
        &root.join("data/weapons/old.wpn"),
        &json!({"id":"old","specClass":"projectile","turretOffsets":[0,0],"hardpointOffsets":[0,0],"descriptionId":"unused","custom":{"keep":1}})
            .to_string(),
    )
    .unwrap();
    write_utf8_no_bom(
        &root.join("data/weapons/weapon_data.csv"),
        "id,name\nold,Old\n",
    )
    .unwrap();
    let text = "id,type,text1,text2,custom\n#note,WEAPON,Comment,,007\nold,WEAPON,Original,Second,001\nold,SHIP,Other type,,002\n".to_string() + if collision {"new,WEAPON,Occupied,,keep\n"} else {""};
    write_utf8_no_bom(&root.join("data/strings/descriptions.csv"), &text).unwrap();
    let mut trace = PerformanceTrace::new("weapon.description");
    let manifest = project::open_project_session_traced(&root, None, &mut trace).unwrap();
    (root, manifest)
}

fn rename(root: &Path, manifest: &ProjectManifest, mode: &str) -> AppResult<WriteResult<Value>> {
    let info = services::query_entity_edit_target(&manifest.session_id, EntityKind::Weapon, "old")?;
    let mut data = read_json_file(&root.join("data/weapons/old.wpn"))?;
    data["id"] = json!("new");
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
                table: CsvTableKey::Weapons,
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
                    CsvTableKey::Weapons,
                    AssociatedSpecChange::Rename {
                        previous_id: "old".into(),
                        create: AssociatedSpecCreateParams::Weapon {
                            id: "new".into(),
                            spec_class: WeaponSpecClass::Projectile,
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
                    kind: JointEditKind::Weapon,
                    id: "old".into(),
                },
                row_key: None,
                values: None,
                new_sources: Vec::new(),
            })?;
            let key = baseline.bindings["spec"].clone();
            let description = baseline
                .records
                .iter()
                .find(|record| record.key == baseline.bindings["description"])
                .unwrap();
            assert!(matches!(&description.value,JointValue::Present(value) if value["id"]=="old"));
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
fn weapon_description_replay() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(false);
        csv_writes::take_render_counts();
        let receipt = rename(&root, &manifest, mode).unwrap();
        assert_eq!(
            csv_writes::take_render_counts(),
            BTreeMap::from([(CsvTableKey::Weapons, 1), (CsvTableKey::Descriptions, 1)]),
            "{mode}"
        );
        let rows = read_csv_data(&root.join("data/strings/descriptions.csv")).unwrap();
        assert!(rows.rows[0].is_comment);
        assert_eq!(
            rows.rows[1].data,
            json!({"id":"new","type":"WEAPON","text1":"Original","text2":"Second","custom":"001"})
                .as_object()
                .unwrap()
                .clone()
        );
        assert_eq!(rows.rows[2].data["id"], "old");
        assert_eq!(
            read_json_file(&root.join("data/weapons/new.wpn")).unwrap()["descriptionId"],
            "unused"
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
fn weapon_description_collision() {
    for mode in ["csv", "spec", "joint"] {
        let (root, manifest) = fixture(true);
        let path = root.join("data/strings/descriptions.csv");
        let before = fs::read(&path).unwrap();
        let error = rename(&root, &manifest, mode).unwrap_err();
        assert_eq!(error.code(), "weapon.description_target_exists");
        let location = error.location().unwrap();
        assert_eq!(location.field.as_deref(), Some("id"));
        assert!(location.row_key.is_some());
        assert_eq!(
            Path::new(location.path.as_ref().unwrap()),
            fs::canonicalize(&path).unwrap()
        );
        assert!(root.join("data/weapons/old.wpn").exists());
        assert!(!root.join("data/weapons/new.wpn").exists());
        assert_eq!(fs::read(&path).unwrap(), before);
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
