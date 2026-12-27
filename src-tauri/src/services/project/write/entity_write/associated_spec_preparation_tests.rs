use super::*;
#[cfg(test)]
use crate::domain::{entity_construction, entity_definitions};
use crate::io::{read_utf8_no_bom, write_utf8_no_bom};
use crate::models::{
    AssociatedSpecCreateParams, AssociatedSpecMode, AssociatedSpecResolution, AssociatedSpecWrite,
    CsvRowPatch, CsvRowPatchAction, CsvSave, CsvSearchField, EntityLinkedRecord, EntityTargetState,
    FileChangeReplayDirection, ProjectManifest, SaveAction, WeaponSpecClass,
};
#[cfg(test)]
use crate::services::file_history;
use crate::services::project::PerformanceTrace;
#[cfg(test)]
use crate::services::project::model;
use crate::services::project::query::csv_window;
use crate::services::project::test_support::project_workspace;
#[cfg(test)]
use crate::services::project_sync::release_project_session;
use crate::services::{project, project_save, write_transactions};
use crate::test_support::file_formats;
#[cfg(test)]
use crate::test_support::work_counts;
#[cfg(test)]
use crate::{io, services, test_support};
use serde_json::json;
use std::fmt::Write;
#[cfg(test)]
use std::fs;
use std::slice::from_ref;

fn cases() -> Vec<AssociatedSpecCreateParams> {
    vec![
        AssociatedSpecCreateParams::Ship {
            id: "next".into(),
            hull_name: "CSV name".into(),
        },
        AssociatedSpecCreateParams::Weapon {
            id: "next".into(),
            spec_class: WeaponSpecClass::Beam,
        },
        AssociatedSpecCreateParams::Weapon {
            id: "next".into(),
            spec_class: WeaponSpecClass::Projectile,
        },
        AssociatedSpecCreateParams::System { id: "next".into() },
        AssociatedSpecCreateParams::Skill { id: "next".into() },
    ]
}

fn request(
    manifest: &ProjectManifest,
    change: AssociatedSpecChange,
    mode: AssociatedSpecMode,
) -> CsvSave {
    batch_request(manifest, vec![change], mode)
}

fn batch_request(
    manifest: &ProjectManifest,
    changes: Vec<AssociatedSpecChange>,
    mode: AssociatedSpecMode,
) -> CsvSave {
    let table = match &changes[0] {
        AssociatedSpecChange::Create { create } | AssociatedSpecChange::Rename { create, .. } => {
            create.table()
        }
        _ => unreachable!(),
    };
    let prepared = prepare_csv_associated_specs(&manifest.session_id, table, &changes).unwrap();
    assert_eq!(prepared.len(), changes.len());
    let window = csv_window::query_csv_table_window(
        &manifest.session_id,
        table,
        0,
        changes.len(),
        None,
        CsvSearchField::IdName,
    )
    .unwrap();
    let mut patches = Vec::new();
    let mut associated_specs = Vec::new();
    let mut base_versions = window.base_versions;
    for (index, (change, prepared)) in changes.into_iter().zip(prepared).enumerate() {
        for version in prepared.base_versions {
            if !base_versions.iter().any(|base| base.path == version.path) {
                base_versions.push(version);
            }
        }
        let row_key = if matches!(change, AssociatedSpecChange::Rename { .. }) {
            window.rows[index].row_key.clone()
        } else {
            format!("{}:new:{index}", table.as_str())
        };
        let row = json!({"id":change.id(),"name":"CSV name","unknown":"007"})
            .as_object()
            .unwrap()
            .clone();
        patches.push(CsvRowPatch {
            columns: row.keys().cloned().collect(),
            comment_changed: true,
            row_key,
            insert_at: None,
            action: CsvRowPatchAction::Upsert,
            row,
            is_comment: false,
        });
        associated_specs.push(AssociatedSpecWrite {
            change,
            target: prepared.target,
            resolution: Some(AssociatedSpecResolution {
                mode,
                original: prepared.original,
                destination: prepared.destination,
            }),
        });
    }
    CsvSave {
        row_order: None,
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
        table,
        base_versions,
        patches,
        associated_specs,
        json_write: Default::default(),
    }
}

fn open(root: &Path) -> ProjectManifest {
    let mut trace = PerformanceTrace::new("associated.spec.fixture");
    project::open_project_session_traced(root, None, &mut trace).unwrap()
}

#[test]
fn batch_rename_indexes_once_per_snapshot_and_preserves_every_link() {
    for count in [1, 10, 100] {
        let root = project_workspace("associated_batch_index");
        let directory = root.join("data/weapons");
        fs::create_dir_all(&directory).unwrap();
        let table = directory.join("weapon_data.csv");
        let mut source = String::from("id,name,unknown\n");
        for index in 0..5000 {
            writeln!(source, "old{index},Original,{index}").unwrap();
        }
        write_utf8_no_bom(&table, &source).unwrap();
        let changes = (0..count)
            .map(|index| {
                let previous_id = format!("old{index}");
                write_utf8_no_bom(
                    &directory.join(format!("{previous_id}.wpn")),
                    &format!("{{id:'{previous_id}',specClass:'projectile',custom:{index}}}\n"),
                )
                .unwrap();
                AssociatedSpecChange::Rename {
                    previous_id,
                    create: AssociatedSpecCreateParams::Weapon {
                        id: format!("next{index}"),
                        spec_class: WeaponSpecClass::Projectile,
                    },
                }
            })
            .collect();
        let manifest = open(&root);
        let builds = || work_counts::count("entity-target-index", &root);
        let before = builds();
        let input = batch_request(&manifest, changes, AssociatedSpecMode::Overwrite);
        assert_eq!(builds() - before, 1);
        let links = input
            .patches
            .iter()
            .map(|patch| patch.row_key.clone())
            .collect::<Vec<_>>();
        let saved = project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
        assert_eq!(builds() - before, 3);
        assert_eq!(saved.history.undo_stack.len(), 1);
        assert_eq!(saved.base_versions.len(), count + 1);
        assert_eq!(saved.identity_changes.len(), count);
        let rows = file_formats::read_csv_table(&table).unwrap().rows;
        assert_eq!(rows.len(), 5000);
        assert_eq!(rows[count].data["id"], format!("old{count}"));
        for (index, identity) in saved.identity_changes.iter().enumerate() {
            let id = format!("next{index}");
            assert_eq!(identity.before.id, format!("old{index}"));
            assert_eq!(identity.after.id, id);
            assert_eq!(
                identity.after.linked_record,
                Some(EntityLinkedRecord::Csv {
                    table: CsvTableKey::Weapons,
                    row_key: links[index].clone(),
                })
            );
            assert_eq!(rows[index].data["id"], id);
            let data = file_formats::read_json_value(&directory.join(format!("{id}.wpn"))).unwrap();
            assert_eq!(data["id"], id);
            assert_eq!(data["custom"], index);
            assert!(!directory.join(format!("old{index}.wpn")).exists());
        }
        let undo = write_transactions::replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Undo,
            saved.history.undo_stack[0].id,
            saved.history.revision,
        )
        .unwrap();
        assert_eq!(builds() - before, 4);
        assert_eq!(read_utf8_no_bom(&table).unwrap(), source);
        assert_eq!(undo.identity_changes.len(), count);
        let redo = write_transactions::replay(
            &manifest.session_id,
            &manifest.mod_root,
            FileChangeReplayDirection::Redo,
            undo.history.redo_stack[0].id,
            undo.history.revision,
        )
        .unwrap();
        assert_eq!(builds() - before, 5);
        assert_eq!(redo.base_versions, saved.base_versions);
        assert_eq!(redo.identity_changes.len(), count);
        for (restored, initial) in redo.identity_changes.iter().zip(&saved.identity_changes) {
            assert_eq!(restored.before, initial.before);
            assert_eq!(restored.after, initial.after);
        }
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn weapon_source_directory_survives_rename_delete_and_default_creation() {
    let root = project_workspace("weapon_source_directory");
    let directory = "data/shipsystems/wpn";
    fs::create_dir_all(root.join(directory)).unwrap();
    fs::create_dir_all(root.join("data/weapons")).unwrap();
    write_utf8_no_bom(
        &root.join("data/weapons/weapon_data.csv"),
        "id,name\nold,Original\n",
    )
    .unwrap();
    let mut params = cases().remove(1);
    let mut data = entity_construction::create_associated_spec(&params);
    data["id"] = json!("old");
    write_utf8_no_bom(
        &root.join(format!("{directory}/old.wpn")),
        &data.to_string(),
    )
    .unwrap();
    let manifest = open(&root);
    let input = request(
        &manifest,
        AssociatedSpecChange::Rename {
            previous_id: "old".into(),
            create: params.clone(),
        },
        AssociatedSpecMode::Overwrite,
    );
    assert_eq!(
        input.associated_specs[0]
            .resolution
            .as_ref()
            .unwrap()
            .destination
            .location
            .rel_path,
        format!("{directory}/next.wpn")
    );
    let saved = project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
    assert_eq!(
        file_formats::read_json_value(&root.join(format!("{directory}/next.wpn"))).unwrap()["id"],
        "next"
    );
    assert_eq!(saved.changes.len(), 2);
    let undo = write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Undo,
        saved.history.undo_stack.last().unwrap().id,
        saved.history.revision,
    )
    .unwrap();
    assert!(root.join(format!("{directory}/old.wpn")).is_file());
    write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Redo,
        undo.history.redo_stack.last().unwrap().id,
        undo.history.revision,
    )
    .unwrap();
    let mut deletion = request(
        &manifest,
        AssociatedSpecChange::Rename {
            previous_id: "next".into(),
            create: params.clone(),
        },
        AssociatedSpecMode::Overwrite,
    );
    deletion.patches[0].action = CsvRowPatchAction::Delete;
    deletion.associated_specs[0].change = AssociatedSpecChange::Delete { id: "next".into() };
    deletion.associated_specs[0].resolution = None;
    let deleted = project_save::execute_save_action(SaveAction::SaveCsvPatch(deletion)).unwrap();
    assert!(!root.join(format!("{directory}/next.wpn")).exists());
    write_transactions::replay(
        &manifest.session_id,
        &manifest.mod_root,
        FileChangeReplayDirection::Undo,
        deleted.history.undo_stack.last().unwrap().id,
        deleted.history.revision,
    )
    .unwrap();
    assert!(root.join(format!("{directory}/next.wpn")).is_file());
    if let AssociatedSpecCreateParams::Weapon { id, .. } = &mut params {
        *id = "fresh".into();
    }
    let creation = request(
        &manifest,
        AssociatedSpecChange::Create { create: params },
        AssociatedSpecMode::Overwrite,
    );
    assert_eq!(
        creation.associated_specs[0]
            .resolution
            .as_ref()
            .unwrap()
            .destination
            .location
            .rel_path,
        "data/weapons/fresh.wpn"
    );
    project_save::execute_save_action(SaveAction::SaveCsvPatch(creation)).unwrap();
    assert_eq!(
        file_formats::read_json_value(&root.join("data/weapons/fresh.wpn")).unwrap()["id"],
        "fresh"
    );
    release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn all_formats_read_and_replace_existing_targets_with_one_reversible_save() {
    for (params, directory) in cases().into_iter().flat_map(|params| {
        entity_definitions::associated_spec_definition(params.table())
            .unwrap()
            .source_dirs()
            .iter()
            .map(move |directory| (params.clone(), *directory))
    }) {
        for rename in [false, true] {
            for mode in [AssociatedSpecMode::Read, AssociatedSpecMode::Overwrite] {
                for late in [false, true] {
                    let root = project_workspace("associated_existing_target");
                    let table = params.table();
                    let definition = entity_definitions::associated_spec_definition(table).unwrap();
                    let csv_path = root.join(model::csv_table_spec(table).rel_path);
                    fs::create_dir_all(csv_path.parent().unwrap()).unwrap();
                    let csv_before = if rename {
                        "id,name,unknown\nold,Original,001\n"
                    } else {
                        "id,name,unknown\n"
                    };
                    write_utf8_no_bom(&csv_path, csv_before).unwrap();
                    let old = root.join(format!(
                        "{}/nested/filename{}",
                        directory, definition.extension
                    ));
                    fs::create_dir_all(old.parent().unwrap()).unwrap();
                    let mut data = entity_construction::create_associated_spec(&params);
                    data[definition.id_field] = json!("old");
                    data["custom"] = json!({"preserve":[1,2]});
                    let original = serde_json::to_string(&data).unwrap();
                    if rename {
                        write_utf8_no_bom(&old, &original).unwrap();
                    }
                    let destination =
                        root.join(format!("{}/nested/next{}", directory, definition.extension));
                    let mut existing = entity_construction::create_associated_spec(&params);
                    existing["custom"] = json!({"destination":true});
                    let target_text = format!(
                        "{}\n# custom formatting\n",
                        serde_json::to_string(&existing).unwrap()
                    );
                    if !late {
                        write_utf8_no_bom(&destination, &target_text).unwrap();
                    }
                    let manifest = open(&root);
                    if late {
                        write_utf8_no_bom(&destination, &target_text).unwrap();
                    }
                    let change = if rename {
                        AssociatedSpecChange::Rename {
                            previous_id: "old".into(),
                            create: params.clone(),
                        }
                    } else {
                        AssociatedSpecChange::Create {
                            create: params.clone(),
                        }
                    };
                    let input = request(&manifest, change, mode);
                    assert!(io::same_physical_path(
                        Path::new(
                            &input.associated_specs[0]
                                .resolution
                                .as_ref()
                                .unwrap()
                                .destination
                                .location
                                .path
                        ),
                        &destination.canonicalize().unwrap()
                    ));
                    let result =
                        project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
                    assert_eq!(result.history.undo_stack.len(), 1);
                    let expected_changes = 1
                        + usize::from(rename)
                        + usize::from(mode == AssociatedSpecMode::Overwrite);
                    assert_eq!(result.changes.len(), expected_changes);
                    assert!(!rename || !old.exists());
                    if mode == AssociatedSpecMode::Read {
                        assert_eq!(read_utf8_no_bom(&destination).unwrap(), target_text);
                    } else {
                        let actual = file_formats::read_json_value(&destination).unwrap();
                        assert_eq!(actual[definition.id_field], "next");
                        assert_eq!(actual.get("custom"), rename.then(|| &data["custom"]));
                    }
                    let info = services::query_entity_edit_target(
                        &manifest.session_id,
                        definition.entity_kind,
                        "next",
                    )
                    .unwrap();
                    assert_eq!(info.target.state, EntityTargetState::Existing);
                    assert_eq!(
                        info.target.write.rel_path,
                        format!("{}/nested/next{}", directory, definition.extension)
                    );
                    let undo = write_transactions::replay(
                        &manifest.session_id,
                        &manifest.mod_root,
                        FileChangeReplayDirection::Undo,
                        result.history.undo_stack[0].id,
                        result.history.revision,
                    )
                    .unwrap();
                    assert_eq!(read_utf8_no_bom(&csv_path).unwrap(), csv_before);
                    assert_eq!(read_utf8_no_bom(&destination).unwrap(), target_text);
                    if rename {
                        assert_eq!(read_utf8_no_bom(&old).unwrap(), original);
                    }
                    write_transactions::replay(
                        &manifest.session_id,
                        &manifest.mod_root,
                        FileChangeReplayDirection::Redo,
                        undo.history.redo_stack[0].id,
                        undo.history.revision,
                    )
                    .unwrap();
                    assert!(!rename || !old.exists());
                    release_project_session(&manifest.session_id).unwrap();
                    root.close().unwrap();
                }
            }
        }
    }
}

#[test]
fn preparation_shares_actual_reads_and_keeps_invalid_files_as_choices() {
    let root = project_workspace("associated_read_counts");
    fs::create_dir_all(root.join("data/hulls")).unwrap();
    write_utf8_no_bom(&root.join("data/hulls/ship_data.csv"), "id,name\nold,Old\n").unwrap();
    let manifest = open(&root);
    let path = root.join("data/hulls/next.ship");
    write_utf8_no_bom(&path, "{broken").unwrap();
    let change = AssociatedSpecChange::Create {
        create: cases().remove(0),
    };
    let before = work_counts::count("parse", &path);
    let walks = work_counts::count("walk", &root.join("data/hulls"));
    let prepared = prepare_csv_associated_specs(
        &manifest.session_id,
        CsvTableKey::Ships,
        &[change.clone(), change.clone()],
    )
    .unwrap();
    assert_eq!(work_counts::count("parse", &path) - before, 1);
    assert_eq!(
        work_counts::count("walk", &root.join("data/hulls")) - walks,
        1
    );
    assert!(
        prepared
            .iter()
            .all(|entry| entry.destination.problem.is_some())
    );
    let input = request(&manifest, change, AssociatedSpecMode::Overwrite);
    let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
    assert_eq!(result.changes.len(), 2);
    assert_eq!(
        file_formats::read_json_value(&path).unwrap()["hullId"],
        "next"
    );
    release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn confirmed_versions_reject_replaced_and_deleted_files_before_any_csv_write() {
    for remove in [false, true] {
        let root = project_workspace("associated_version_conflict");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let csv = root.join("data/hulls/ship_data.csv");
        write_utf8_no_bom(&csv, "id,name\n").unwrap();
        let target = root.join("data/hulls/next.ship");
        write_utf8_no_bom(&target, "{hullId:'next'}").unwrap();
        let manifest = open(&root);
        let change = AssociatedSpecChange::Create {
            create: cases().remove(0),
        };
        let input = request(&manifest, change, AssociatedSpecMode::Read);
        if remove {
            fs::remove_file(&target).unwrap();
        } else {
            write_utf8_no_bom(&target, "{hullId:'next',changed:true}").unwrap();
        }
        let error = project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap_err();
        assert_eq!(error.code(), "write.version_conflict");
        assert_eq!(read_utf8_no_bom(&csv).unwrap(), "id,name\n");
        assert!(
            file_history::snapshot_for_root(&manifest.mod_root)
                .unwrap()
                .undo_stack
                .is_empty()
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

fn open_with_reference(local: &Path, reference: &Path) -> ProjectManifest {
    let parent = open(reference);
    let manifest = open(local);
    project::set_reference_order(vec![parent.session_id.clone(), manifest.session_id.clone()])
        .unwrap();
    project::set_reference_sources(&[parent.session_id]).unwrap();
    manifest
}

#[test]
fn desktop_csv_rename_checks_both_paths_before_publishing_the_batch() {
    if test_support::isolated_test() {
        return;
    }
    for (original, inherits_next, replace_next) in [
        ("{hullName:'Patch'}", false, false),
        ("{hullId:'old',hullName:'Patch'}", false, false),
        ("{hullName:'Patch'}", true, false),
        ("{hullName:'Patch'}", true, true),
    ] {
        let work = project_workspace("csv_rename_layers");
        let local = work.join("local");
        let reference = work.join("parent");
        let directory = reference.join("data/hulls");
        let old = "data/hulls/old.ship";
        let next = "data/hulls/next.ship";
        let csv = local.join("data/hulls/ship_data.csv");
        let descriptions = local.join("data/strings/descriptions.csv");
        let row = "id,name,mass,shield type\nold,CSV name,3,NONE\n";
        let text = "id,type,text1\nold,SHIP,Original\n";
        for path in [
            directory.as_path(),
            csv.parent().unwrap(),
            descriptions.parent().unwrap(),
        ] {
            fs::create_dir_all(path).unwrap();
        }
        write_utf8_no_bom(&csv, row).unwrap();
        write_utf8_no_bom(&descriptions, text).unwrap();
        write_utf8_no_bom(&local.join(old), original).unwrap();
        let info = local.join("mod_info.json");
        let previous_info = "{id:'local',name:'Local',version:'1'}";
        write_utf8_no_bom(&info, previous_info).unwrap();
        let mut base = entity_construction::create_associated_spec(&cases().remove(0));
        base["spriteName"] = json!("graphics/parent.png");
        if inherits_next {
            write_utf8_no_bom(&reference.join(next), &base.to_string()).unwrap();
        }
        base["hullId"] = json!("old");
        write_utf8_no_bom(&reference.join(old), &base.to_string()).unwrap();
        let manifest = open_with_reference(&local, &reference);
        let mut input = request(
            &manifest,
            AssociatedSpecChange::Rename {
                previous_id: "old".into(),
                create: cases().remove(0),
            },
            AssociatedSpecMode::Overwrite,
        );
        input.patches[0].columns = vec!["id".into()];
        input.patches[0].comment_changed = false;
        if replace_next {
            input.base_versions.push(io::file_version(&info).unwrap());
            input.json_write.replace_paths.push(next.into());
        }
        let lookups = || work_counts::count("layer-directory", &directory);
        let before = lookups();
        let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(input));
        if inherits_next && !replace_next {
            let saved = result.unwrap();
            assert_eq!(saved.history.undo_stack.len(), 1);
            assert_eq!(saved.changes.len(), 3);
            assert_eq!(
                file_formats::read_json_value(&local.join(next)).unwrap(),
                json!({"hullName":"Patch","hullId":"next"})
            );
            write_transactions::replay(
                &manifest.session_id,
                &manifest.mod_root,
                FileChangeReplayDirection::Undo,
                saved.history.undo_stack[0].id,
                saved.history.revision,
            )
            .unwrap();
        } else {
            assert!(
                result.is_err(),
                "Published {:?}",
                fs::read_to_string(local.join(next))
            );
            let error = result.unwrap_err();
            assert_eq!(error.code(), "config.shape_invalid");
            assert!(Path::new(error.location().unwrap().path.as_deref().unwrap()).ends_with(next));
            let fields = error.field_problems();
            for key in ["spriteName", "width", "center[0]", "shieldRadius"] {
                assert!(fields.iter().any(|field| field.path == key), "{fields:?}");
            }
            assert_eq!(lookups() - before, 1);
        }
        assert!(
            file_history::snapshot_for_root(&manifest.mod_root)
                .unwrap()
                .undo_stack
                .is_empty()
        );
        assert_eq!(read_utf8_no_bom(&csv).unwrap(), row);
        assert_eq!(read_utf8_no_bom(&descriptions).unwrap(), text);
        assert_eq!(read_utf8_no_bom(&info).unwrap(), previous_info);
        assert_eq!(read_utf8_no_bom(&local.join(old)).unwrap(), original);
        assert_eq!(
            read_utf8_no_bom(&reference.join(old)).unwrap(),
            base.to_string()
        );
        assert!(!local.join(next).exists());
        project::set_reference_sources(&[]).unwrap();
        work.close().unwrap();
    }
}

#[test]
fn desktop_csv_association_rejects_a_hidden_destination_identity() {
    if test_support::isolated_test() {
        return;
    }
    for mode in [AssociatedSpecMode::Read, AssociatedSpecMode::Overwrite] {
        let work = project_workspace("csv_hidden_id");
        let local = work.join("local");
        let reference = work.join("parent");
        let csv = local.join("data/hulls/ship_data.csv");
        let next = "data/hulls/next.ship";
        for root in [&local, &reference] {
            fs::create_dir_all(root.join("data/hulls")).unwrap();
        }
        let header = "id,name,mass,shield type\n";
        write_utf8_no_bom(&csv, header).unwrap();
        let existing = "{hullId:'next',hullName:'Existing'}";
        write_utf8_no_bom(&local.join(next), existing).unwrap();
        write_utf8_no_bom(&reference.join(next), "{hullId:'other'}").unwrap();
        write_utf8_no_bom(
            &reference.join("mod_info.json"),
            &json!({"id":"parent","name":"Parent","version":"1","replace":[next]}).to_string(),
        )
        .unwrap();
        let manifest = open_with_reference(&local, &reference);
        let mut input = request(
            &manifest,
            AssociatedSpecChange::Create {
                create: cases().remove(0),
            },
            mode,
        );
        input.patches[0].row.insert("mass".into(), json!("3"));
        input.patches[0]
            .row
            .insert("shield type".into(), json!("NONE"));
        input.patches[0].columns = input.patches[0].row.keys().cloned().collect();
        let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(input));
        assert!(result.is_err(), "Published for {mode:?}");
        let error = result.unwrap_err();
        assert_eq!(error.code(), "spec.path_id_mismatch");
        assert_eq!(read_utf8_no_bom(&local.join(next)).unwrap(), existing);
        assert_eq!(read_utf8_no_bom(&csv).unwrap(), header);
        project::set_reference_sources(&[]).unwrap();
        work.close().unwrap();
    }
}

#[test]
fn inherited_originals_supply_all_formats_without_changing_their_sources() {
    if test_support::isolated_test() {
        return;
    }
    for params in cases() {
        for reference in [false, true] {
            let root = project_workspace("associated_inherited_original");
            let game = root.join("game");
            let local = game.join("mods/local");
            let external = if reference {
                game.join("mods/reference")
            } else {
                game.join("starsector-core")
            };
            fs::create_dir_all(game.join("starsector-core")).unwrap();
            let definition =
                entity_definitions::associated_spec_definition(params.table()).unwrap();
            let csv_path = local.join(model::csv_table_spec(params.table()).rel_path);
            fs::create_dir_all(csv_path.parent().unwrap()).unwrap();
            write_utf8_no_bom(&csv_path, "id,name\nold,Original\n").unwrap();
            let source = external.join(definition.default_rel_path("old"));
            fs::create_dir_all(source.parent().unwrap()).unwrap();
            let mut data = entity_construction::create_associated_spec(&params);
            data[definition.id_field] = json!("old");
            data["custom"] = json!({"inherited":true});
            if params.table() == CsvTableKey::Ships {
                // Merging the selected layer twice would turn an existing incomplete point into a valid pair.
                data["center"] = json!([7]);
            }
            let text = data.to_string();
            write_utf8_no_bom(&source, &text).unwrap();
            let mut trace = PerformanceTrace::new("inherited.fixture");
            let manifest =
                project::open_project_session_traced(&local, Some(&game), &mut trace).unwrap();
            let external_session = if reference {
                let manifest = open(&external);
                project::set_reference_sources(from_ref(&manifest.session_id)).unwrap();
                Some(manifest.session_id)
            } else {
                None
            };
            let change = AssociatedSpecChange::Rename {
                previous_id: "old".into(),
                create: params.clone(),
            };
            let parses = work_counts::count("parse", &source);
            let input = request(&manifest, change, AssociatedSpecMode::Overwrite);
            assert_eq!(work_counts::count("parse", &source) - parses, 1);
            assert_eq!(
                input.associated_specs[0]
                    .resolution
                    .as_ref()
                    .unwrap()
                    .original
                    .as_ref()
                    .unwrap()
                    .location
                    .source,
                if reference {
                    ResourceSource::Reference
                } else {
                    ResourceSource::Core
                }
            );
            project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
            assert_eq!(read_utf8_no_bom(&source).unwrap(), text);
            assert_eq!(
                file_formats::read_json_value(&local.join(definition.default_rel_path("next")))
                    .unwrap()["custom"],
                data["custom"]
            );
            project::set_reference_sources(&Vec::new()).unwrap();
            if let Some(session) = external_session {
                release_project_session(&session).unwrap();
            }
            release_project_session(&manifest.session_id).unwrap();
            root.close().unwrap();
        }
    }
}

#[test]
fn reading_targets_retains_descriptions_and_overwriting_uses_existing_collision_rules() {
    for mode in [AssociatedSpecMode::Read, AssociatedSpecMode::Overwrite] {
        let root = project_workspace("associated_description_choice");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(root.join("data/strings")).unwrap();
        let csv = root.join("data/hulls/ship_data.csv");
        write_utf8_no_bom(&csv, "id,name\nold,Original\n").unwrap();
        for id in ["old", "next"] {
            write_utf8_no_bom(
                &root.join(format!("data/hulls/{id}.ship")),
                &json!({"hullId":id}).to_string(),
            )
            .unwrap();
        }
        let description = root.join("data/strings/descriptions.csv");
        let text = "id,type,text1\nold,SHIP,Original\nnext,SHIP,Target\n";
        write_utf8_no_bom(&description, text).unwrap();
        let manifest = open(&root);
        let input = request(
            &manifest,
            AssociatedSpecChange::Rename {
                previous_id: "old".into(),
                create: cases().remove(0),
            },
            mode,
        );
        let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(input));
        if mode == AssociatedSpecMode::Read {
            assert!(result.is_ok());
            assert!(!root.join("data/hulls/old.ship").exists());
        } else {
            assert_eq!(result.unwrap_err().code(), "ship.description_target_exists");
            assert!(root.join("data/hulls/old.ship").exists());
        }
        assert_eq!(read_utf8_no_bom(&description).unwrap(), text);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}

#[test]
fn invalid_originals_allow_target_reuse_template_replacement_and_csv_only() {
    for choice in ["read", "overwrite", "csv"] {
        let root = project_workspace("associated_invalid_original");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let csv = root.join("data/hulls/ship_data.csv");
        write_utf8_no_bom(&csv, "id,name\nold,Original\n").unwrap();
        let manifest = open(&root);
        let source = root.join("data/hulls/old.ship");
        let destination = root.join("data/hulls/next.ship");
        write_utf8_no_bom(&source, "{broken").unwrap();
        write_utf8_no_bom(&destination, "{hullId:'next',custom:true}").unwrap();
        let mut input = request(
            &manifest,
            AssociatedSpecChange::Rename {
                previous_id: "old".into(),
                create: cases().remove(0),
            },
            if choice == "read" {
                AssociatedSpecMode::Read
            } else {
                AssociatedSpecMode::Overwrite
            },
        );
        assert!(
            input.associated_specs[0]
                .resolution
                .as_ref()
                .unwrap()
                .original
                .as_ref()
                .unwrap()
                .problem
                .is_some()
        );
        if choice == "csv" {
            input.associated_specs.clear();
        }
        let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(input)).unwrap();
        assert_eq!(result.history.undo_stack.len(), 1);
        assert_eq!(source.exists(), choice == "csv");
        if choice == "overwrite" {
            assert!(
                file_formats::read_json_value(&destination)
                    .unwrap()
                    .get("custom")
                    .is_none()
            );
        } else {
            assert_eq!(
                read_utf8_no_bom(&destination).unwrap(),
                "{hullId:'next',custom:true}"
            );
        }
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
