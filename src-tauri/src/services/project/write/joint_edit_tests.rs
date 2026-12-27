#![cfg(test)]
use crate::services::file_history::query_file_history;
#[cfg(test)]
use crate::services::project_sync::release_project_session;
use crate::test_support::file_formats;
use crate::test_support::file_formats::read_csv_table as read_csv_data;

use super::*;
#[cfg(test)]
use crate::domain::entity_construction;
use crate::errors::{AppResult, CommittedStage};
use crate::io::{BLOCK_COMMIT, write_utf8_no_bom};
use crate::models::{
    FileChangeReplayDirection, JointEditDraft, JointEditQuery, JointEditRoot, JointSourceCreate,
    JointVariantCatalogKind, ResourceOwnerKind, WeaponSpecClass,
};
#[cfg(test)]
use crate::models::{JsonFileSave, SaveAction};
use crate::services::project::PerformanceTrace;
use crate::services::project::query::joint_edit::query_joint_edit;
#[cfg(test)]
use crate::services::project::query::joint_edit::take_joint_graph_builds;
#[cfg(test)]
use crate::services::project::query::resources;
use crate::services::project::session::csv_writes;
use crate::services::project::test_support::project_workspace;
use crate::services::{prepare_joint_edit, project, write_transactions};
#[cfg(test)]
use crate::services::{project_save, project_sync};
use crate::test_support::work_counts;
use crate::test_support::{TestWorkspace, isolated_test};
#[cfg(test)]
use crate::{io, services};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
#[cfg(windows)]
#[cfg(test)]
use std::fs::OpenOptions;
#[cfg(windows)]
#[cfg(test)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::thread;

#[path = "joint_skin_tests.rs"]
mod skin_tests;

fn fixture() -> (TestWorkspace, JointEditRoot) {
    let dir = project_workspace("joint_graph");
    for relative in [
        "data/hulls",
        "data/variants",
        "data/weapons",
        "data/strings",
    ] {
        fs::create_dir_all(dir.join(relative)).unwrap();
    }
    write_utf8_no_bom(
        &dir.join("data/hulls/ship_data.csv"),
        "name,id,tags,custom\n# comment,a,,keep\nShip,a,demo_bp,007\nOther,b,,other\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/wing_data.csv"),
        "id,variant,num\nwing,var,3\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon_data.csv"),
        "id,name,damage/shot\nweapon,Weapon,12\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/strings/descriptions.csv"),
        "id,type,text1,notes\na,SHIP,Original,007\nweapon,WEAPON,Weapon text,\n",
    )
    .unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/a.ship"),r#"{"hullId":"a","hullName":"Ship","spriteName":"graphics/a.png","builtInWeapons":{"slot":"weapon"},"custom":{"a":1,"b":2}}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon.wpn"),
        r#"{"id":"weapon","specClass":"beam","size":"SMALL","turretOffsets":[0,0],"hardpointOffsets":[0,0]}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"a","fluxVents":2,"weaponGroups":[],"wings":[]}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("joint.test");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Ship,
        id: "a".into(),
    };
    (dir, root)
}
fn payload(snapshot: JointEditSnapshot) -> JointEditSubmission {
    file_formats::joint_submission(JointEditSubmission {
        documents: Default::default(),
        csv_columns: Default::default(),
        values: snapshot
            .records
            .iter()
            .map(|record| (record.key.clone(), record.value.clone()))
            .collect(),
        base_versions: snapshot.base_versions.clone(),
        snapshot,
        json_write: Default::default(),
        create_overrides: Vec::new(),
    })
}
fn submit(payload: &JointEditSubmission) -> AppResult<WriteResult<JointEditSnapshot>> {
    let payload = file_formats::joint_submission(payload.clone());
    let transaction = write_transactions::begin(&payload, &payload.base_versions)?;
    transaction.commit(save_joint_edit(&payload)?, "联合测试")
}
fn cleanup(dir: TestWorkspace, root: &JointEditRoot) {
    release_project_session(&root.session_id).unwrap();
    dir.close().unwrap();
}

#[test]
fn joint_skin_description_changes_keep_physical_rows_and_empty_references_distinct() {
    let (dir, root) = skin_tests::skin_fixture();
    let mut current = query_joint_edit(&root).unwrap();
    for desired in [Some("a"), Some(""), None] {
        let key = current.bindings["spec"].clone();
        let mut request = payload(current);
        let JointValue::Present(data) = request.values.get_mut(&key).unwrap() else {
            unreachable!()
        };
        if let Some(id) = desired {
            data["descriptionId"] = json!(id);
        } else {
            data.as_object_mut().unwrap().remove("descriptionId");
        }
        current = submit(&request).unwrap().content.unwrap().value;
        let opened = query_joint_edit(&root).unwrap();
        assert_eq!(
            current.bindings.get("description"),
            opened.bindings.get("description")
        );
        assert_eq!(
            current.hull.as_ref().unwrap().display_bindings,
            opened.hull.as_ref().unwrap().display_bindings
        );
        if let Some(key) = current.bindings.get("description") {
            let record = current.records.iter().find(|row| row.key == *key).unwrap();
            let JointRecordTarget::Csv { identity, .. } = &record.target else {
                unreachable!()
            };
            assert_eq!(identity["id"], desired.unwrap_or("child"));
            assert_eq!(
                record.value,
                opened
                    .records
                    .iter()
                    .find(|row| row.key == *key)
                    .unwrap()
                    .value
            );
        } else {
            assert_eq!(desired, Some(""));
        }
    }
    assert_eq!(
        read_csv_data(&dir.join("data/strings/descriptions.csv"))
            .unwrap()
            .rows[0]
            .data["text1"],
        "Original"
    );
    cleanup(dir, &root);
}

#[test]
fn joint_description_rebind_uses_staged_versions_and_retains_the_submitted_row() {
    let (dir, root) = fixture();
    let snapshot = query_joint_edit(&root).unwrap();
    let spec = snapshot.bindings["spec"].clone();
    let old = snapshot.bindings["description"].clone();
    let mut request = payload(snapshot);
    for (key, field, value) in [
        (&spec, "descriptionId", "missing"),
        (&old, "text1", "Edited"),
    ] {
        let JointValue::Present(data) = request.values.get_mut(key).unwrap() else {
            unreachable!()
        };
        data[field] = json!(value);
    }
    let saved = submit(&request).unwrap().content.unwrap().value;
    let opened = query_joint_edit(&root).unwrap();
    let key = &opened.bindings["description"];
    assert_eq!(&saved.bindings["description"], key);
    let missing = saved.records.iter().find(|row| row.key == *key).unwrap();
    let actual = opened.records.iter().find(|row| row.key == *key).unwrap();
    assert_eq!(missing.source_version, None);
    assert_eq!(missing.base_versions, actual.base_versions);
    assert_eq!(missing.value, JointValue::Missing);
    let edited = saved.records.iter().find(|row| row.key == old).unwrap();
    assert_eq!(edited.base_versions, actual.base_versions);
    assert_eq!(edited.source_version.as_ref(), actual.base_versions.first());
    assert!(matches!(&edited.value, JointValue::Present(data) if data["text1"] == "Edited"));
    assert_eq!(
        read_csv_data(&dir.join("data/strings/descriptions.csv"))
            .unwrap()
            .rows[0]
            .data["text1"],
        "Edited"
    );
    let JointValue::Present(mut later) = edited.value.clone() else {
        unreachable!()
    };
    later["text1"] = json!("Typed during save");
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline: saved,
        values: BTreeMap::from([(old.clone(), JointValue::Present(later))]),
    })
    .unwrap();
    assert!(prepared.conflicts.is_empty(), "{:?}", prepared.conflicts);
    let mut next = payload(prepared.snapshot);
    next.values = prepared.values;
    let saved = submit(&next).unwrap().content.unwrap().value;
    assert_eq!(&saved.bindings["description"], key);
    let descriptions = read_csv_data(&dir.join("data/strings/descriptions.csv")).unwrap();
    assert_eq!(descriptions.rows[0].data["id"], "a");
    assert_eq!(descriptions.rows[0].data["text1"], "Typed during save");
    cleanup(dir, &root);
}

#[test]
fn joint_description_rename_fills_a_retained_missing_binding_once() {
    let (dir, root) = fixture();
    let mut current = query_joint_edit(&root).unwrap();
    for step in ["select", "restore", "rename"] {
        let key = current.bindings["spec"].clone();
        let JointValue::Present(mut data) = current
            .records
            .iter()
            .find(|record| record.key == key)
            .unwrap()
            .value
            .clone()
        else {
            unreachable!()
        };
        match step {
            "select" => data["descriptionId"] = json!("future"),
            "restore" => {
                data.as_object_mut().unwrap().remove("descriptionId");
            }
            _ => data["hullId"] = json!("future"),
        }
        let prepared = prepare_joint_edit(&JointEditDraft {
            replace_paths: Vec::new(),
            baseline: current,
            values: BTreeMap::from([(key, JointValue::Present(data))]),
        })
        .unwrap();
        assert!(prepared.conflicts.is_empty());
        let mut request = payload(prepared.snapshot);
        request.values = prepared.values;
        current = project_save::execute_typed_save::<JointEditSnapshot>(SaveAction::SaveJointEdit(
            Box::new(file_formats::joint_submission(request)),
        ))
        .unwrap()
        .content
        .unwrap()
        .value;
    }
    let opened = query_joint_edit(&current.root).unwrap();
    let key = &opened.bindings["description"];
    assert_eq!(&current.bindings["description"], key);
    let rows = current
        .records
        .iter()
        .filter(|record| record.key == *key)
        .collect::<Vec<_>>();
    assert_eq!(
        rows.len(),
        1,
        "only the physical row can occupy the binding"
    );
    let actual = opened.records.iter().find(|row| row.key == *key).unwrap();
    assert_eq!(rows[0].value, actual.value);
    assert_eq!(rows[0].target, actual.target);
    assert!(matches!(&actual.value, JointValue::Present(data) if data["text1"] == "Original"));
    cleanup(dir, &root);
}

fn variant_rename_draft(snapshot: JointEditSnapshot, next: &str) -> JointEditDraft {
    let key = snapshot.bindings["variant"].clone();
    let mut values = payload(snapshot.clone()).values;
    values.retain(|record, _| record == &key);
    if let JointValue::Present(data) = values.get_mut(&key).unwrap() {
        data["variantId"] = json!(next);
    }
    JointEditDraft {
        replace_paths: Vec::new(),
        baseline: snapshot,
        values,
    }
}

fn desktop_variant_preview() -> (JointEditSnapshot, JointEditSnapshot) {
    let dir = project_workspace("joint_ordered_preview");
    fs::create_dir_all(dir.join("data/variants")).unwrap();
    fs::write(
        dir.join("data/variants/parent.variant"),
        r#"{
        "variantId":"parent","hullId":"base",
        "fluxVents":2147483648.0,"fluxCapacitors":9223372036854775807,
        "modules":[{"23":"active","1":"ignored"}],
        "weaponGroups":[{"mode":"LINKED","weapons":{"23":"large","12":"old","1":"small"}}]
    }"#,
    )
    .unwrap();
    let manifest = project::open_reader_session(&dir, None).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Variant,
        id: "parent".into(),
    };
    let snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["variant"].clone();
    // The JS client replaced one weapon and serialized every untouched number and index key too.
    let candidate = json!({
        "variantId":"parent","hullId":"base",
        "fluxVents":2147483648_i64,"fluxCapacitors":9223372036854776000_u64,
        "modules":[{"1":"ignored","23":"active"}],
        "weaponGroups":[{"mode":"LINKED","weapons":{"1":"small","12":"small","23":"large"}}]
    });
    let query = JointEditQuery {
        root: root.clone(),
        row_key: None,
        replace_paths: vec![],
        values: Some(BTreeMap::from([(key, JointValue::Present(candidate))])),
        new_sources: vec![],
        catalog: None,
        catalog_source: None,
    };
    let preview = joint_edit::query_joint_edit_request(&query).unwrap();
    cleanup(dir, &root);
    (snapshot, preview)
}

#[test]
fn joint_desktop_preview_retains_exact_flux_types_after_weapon_changes() {
    let (snapshot, preview) = desktop_variant_preview();
    let initial = snapshot.hull.unwrap().flux_numbers;
    assert_eq!(initial["fluxVents"], FileValue::Float(2147483648.0));
    assert_eq!(initial["fluxCapacitors"], FileValue::Integer(i64::MAX));
    assert_eq!(preview.hull.unwrap().flux_numbers, initial);
}

#[test]
fn joint_desktop_preview_preserves_physical_order_for_numeric_slot_keys() {
    let (snapshot, preview) = desktop_variant_preview();
    assert_eq!(snapshot.hull.unwrap().modules[0].slot_id, "23");
    let hull = preview.hull.unwrap();
    assert_eq!(hull.modules[0].slot_id, "23");
    let record = preview
        .records
        .iter()
        .find(|record| record.key == hull.variant_key)
        .unwrap();
    let JointValue::Present(data) = &record.value else {
        panic!("missing variant")
    };
    let weapons = &data["weaponGroups"][0]["weapons"];
    assert_eq!(
        weapons.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["23", "12", "1"]
    );
    assert_eq!(weapons["12"], "small");
}

#[test]
fn joint_desktop_save_retains_inherited_variants_and_replacement_previews() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("variant_desktop_layers");
    let core = game.join("starsector-core/data/variants");
    fs::create_dir_all(&core).unwrap();
    fs::write(core.join("var.variant"),
        r#"{"variantId":"var","hullId":"a","fluxVents":2147483648.0,"fluxCapacitors":9223372036854775807,"modules":[{"23":"module","1":"ignored"}]}"#,
    ).unwrap();
    let physical = dir.join("data/variants/var.variant");
    fs::write(&physical, r#"{"variantId":"var","hullId":"a"}"#).unwrap();
    let before = fs::read(&physical).unwrap();
    root.session_id = project::open_project_session_traced(
        &dir,
        Some(&game),
        &mut PerformanceTrace::new("joint.variant.layers"),
    )
    .unwrap()
    .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let mut snapshot = query_joint_edit(&root).unwrap();
    let hull = snapshot.hull.as_ref().unwrap();
    let flux = hull.flux_numbers.clone();
    assert_eq!(flux["fluxVents"], FileValue::Float(2147483648.0));
    assert_eq!(flux["fluxCapacitors"], FileValue::Integer(i64::MAX));
    assert_eq!(hull.modules[0].slot_id, "23");
    let key = hull.variant_key.clone();
    let record = snapshot
        .records
        .iter_mut()
        .find(|record| record.key == key)
        .unwrap();
    let projected = json!({"variantId":"var","hullId":"a","fluxVents":2147483648_i64,
        "fluxCapacitors":9223372036854776000_u64,"modules":[{"1":"ignored","23":"module"}]});
    record.composition.as_mut().unwrap().layers[0].data = projected.clone();
    let mut input = payload(snapshot);
    let csv = &input.snapshot.bindings["hullCsv"];
    input.values.retain(|target, _| target == csv);
    let Some(JointValue::Present(row)) = input.values.get_mut(csv) else {
        panic!("missing CSV")
    };
    row["name"] = json!("Edited");
    let saved = submit(&input).unwrap().content.unwrap().value;
    assert_eq!(fs::read(&physical).unwrap(), before);
    let receipt = saved.hull.unwrap();
    assert_eq!(receipt.flux_numbers, flux);
    assert_eq!(receipt.modules[0].slot_id, "23");
    let preview = joint_edit::query_joint_edit_request(&JointEditQuery {
        root: root.clone(),
        row_key: None,
        values: Some(BTreeMap::from([(key, JointValue::Present(projected))])),
        new_sources: vec![],
        catalog: None,
        catalog_source: None,
        replace_paths: vec!["data/variants/var.variant".into()],
    })
    .unwrap()
    .hull
    .unwrap();
    assert_eq!(preview.flux_numbers, flux);
    assert_eq!(preview.modules[0].slot_id, "23");
    cleanup(dir, &root);
    game.close().unwrap();
}

fn rounded_desktop_snapshot() -> (TestWorkspace, JointEditRoot, JointEditSnapshot) {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    fs::write(
        dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"a","fluxVents":2147483648.0,"fluxCapacitors":9223372036854775807}"#,
    ).unwrap();
    let mut snapshot = query_joint_edit(&root).unwrap();
    let record = snapshot
        .records
        .iter_mut()
        .find(|item| item.key == snapshot.bindings["variant"])
        .unwrap();
    let JointValue::Present(value) = &mut record.value else {
        panic!("missing variant")
    };
    value["fluxVents"] = json!(2147483648_i64);
    value["fluxCapacitors"] = json!(9223372036854776000_u64);
    (dir, root, snapshot)
}

#[test]
fn joint_desktop_save_replays_one_slot_without_rewriting_adjacent_numbers() {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let path = dir.join("data/variants/var.variant");
    fs::write(&path, r#"{
        "variantId":"var","hullId":"a","fluxVents":2147483648.0,"fluxCapacitors":9223372036854775807,
        "weaponGroups":[{"mode":"LINKED","weapons":{"23":"weapon","12":"old","1":"weapon"}}]
    }"#).unwrap();
    let mut snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["variant"].clone();
    let initial = snapshot.hull.as_ref().unwrap().flux_numbers.clone();
    let record = snapshot
        .records
        .iter_mut()
        .find(|item| item.key == key)
        .unwrap();
    let JointValue::Present(data) = &mut record.value else {
        panic!("missing variant")
    };
    data["fluxVents"] = json!(2147483648_i64);
    data["fluxCapacitors"] = json!(9223372036854776000_u64);
    data["weaponGroups"][0]["weapons"] = json!({"1":"weapon","12":"old","23":"weapon"});
    let mut input = payload(snapshot);
    input.values.retain(|id, _| id == &key);
    let Some(JointValue::Present(data)) = input.values.get_mut(&key) else {
        panic!("missing variant")
    };
    data["weaponGroups"][0]["weapons"]["12"] = json!("weapon");
    let edit = file_formats::replace_edit(
        vec![
            key,
            "value".into(),
            "weaponGroups".into(),
            "0".into(),
            "weapons".into(),
            "12".into(),
        ],
        &json!("weapon"),
    );
    services::prepare_joint_save(&mut input, &[edit], &[]).unwrap();
    let receipt = submit(&input).unwrap().content.unwrap().value;
    let written = file_formats::read_json_value(&path).unwrap();
    let weapons = &written["weaponGroups"][0]["weapons"];
    assert_eq!(weapons["12"], "weapon");
    assert_eq!(
        weapons.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["23", "12", "1"]
    );
    assert_eq!(written["fluxVents"], json!(2147483648.0));
    assert_eq!(written["fluxCapacitors"], json!(i64::MAX));
    assert_eq!(receipt.hull.unwrap().flux_numbers, initial);
    assert_eq!(
        query_joint_edit(&root).unwrap().hull.unwrap().flux_numbers,
        initial
    );
    cleanup(dir, &root);
}

#[test]
fn joint_desktop_save_retains_types_in_an_unedited_variants_receipt() {
    let (dir, root, snapshot) = rounded_desktop_snapshot();
    let path = dir.join("data/variants/var.variant");
    let before = fs::read(&path).unwrap();
    let flux = snapshot.hull.as_ref().unwrap().flux_numbers.clone();
    let mut input = payload(snapshot);
    let csv = &input.snapshot.bindings["hullCsv"];
    input.values.retain(|key, _| key == csv);
    let Some(JointValue::Present(row)) = input.values.get_mut(csv) else {
        panic!("missing CSV")
    };
    row["name"] = json!("Edited");
    let saved = submit(&input).unwrap().content.unwrap().value;
    assert_eq!(fs::read(path).unwrap(), before);
    assert_eq!(saved.hull.unwrap().flux_numbers, flux);
    assert_eq!(
        query_joint_edit(&root).unwrap().hull.unwrap().flux_numbers,
        flux
    );
    cleanup(dir, &root);
}

#[test]
fn joint_desktop_save_distinguishes_a_user_edit_from_an_external_number_change() {
    let (dir, root, snapshot) = rounded_desktop_snapshot();
    let key = snapshot.bindings["variant"].clone();
    let mut values = payload(snapshot.clone()).values;
    values.retain(|id, _| id == &key);
    let Some(JointValue::Present(data)) = values.get_mut(&key) else {
        panic!("missing variant")
    };
    data["fluxVents"] = json!(4);
    let draft = JointEditDraft {
        baseline: snapshot,
        values,
        replace_paths: vec![],
    };
    let accepted = joint_edit::prepare_joint_edit(&draft).unwrap();
    assert!(accepted.conflicts.is_empty(), "{:?}", accepted.conflicts);
    fs::write(dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"a","fluxVents":2147483648,"fluxCapacitors":9223372036854775807}"#,
    ).unwrap();
    let changed = joint_edit::prepare_joint_edit(&draft).unwrap();
    assert_eq!(changed.conflicts.len(), 1);
    assert_eq!(changed.conflicts[0].path, ["fluxVents"]);
    cleanup(dir, &root);
}

#[test]
fn joint_reads_reuse_sources_and_limit_parent_work() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let unrelated = dir.join("data/variants/unrelated.variant");
    write_utf8_no_bom(
        &unrelated,
        r#"{"variantId":"unrelated","hullId":"a","weaponGroups":[]}"#,
    )
    .unwrap();
    fs::create_dir_all(dir.join("data/hulls/skins")).unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/skins/overlay.skin"),
        r#"{"skinHullId":"overlay","baseHullId":"a"}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("joint.reuse");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    for (kind, id) in [
        (JointEditKind::Ship, "a"),
        (JointEditKind::Skin, "overlay"),
        (JointEditKind::Weapon, "weapon"),
        (JointEditKind::Wing, "wing"),
        (JointEditKind::Variant, "var"),
    ] {
        root.kind = kind;
        root.id = id.into();
        let reads = work_counts::count("read", &unrelated);
        let parses = work_counts::count("parse", &unrelated);
        let hull_parses = work_counts::count("parse", &dir.join("data/hulls/a.ship"));
        for _ in 0..2 {
            assert_eq!(query_joint_edit(&root).unwrap().root, root);
        }
        thread::scope(|scope| {
            let first = scope.spawn(|| query_joint_edit(&root).unwrap());
            let second = scope.spawn(|| query_joint_edit(&root).unwrap());
            assert_eq!(first.join().unwrap().root, root);
            assert_eq!(second.join().unwrap().root, root);
        });
        assert_eq!(
            work_counts::count("read", &unrelated) - reads,
            0,
            "{kind:?}"
        );
        assert_eq!(work_counts::count("parse", &unrelated), parses, "{kind:?}");
        assert_eq!(
            work_counts::count("parse", &dir.join("data/hulls/a.ship")),
            hull_parses,
            "{kind:?}"
        );
    }
    let draft = variant_rename_draft(query_joint_edit(&root).unwrap(), "next");
    let reads = work_counts::count("read", &unrelated);
    let parses = work_counts::count("parse", &unrelated);
    for _ in 0..2 {
        prepare_joint_edit(&draft).unwrap();
    }
    thread::scope(|scope| {
        let first = scope.spawn(|| prepare_joint_edit(&draft).unwrap());
        let second = scope.spawn(|| prepare_joint_edit(&draft).unwrap());
        first.join().unwrap();
        second.join().unwrap();
    });
    assert_eq!(work_counts::count("read", &unrelated) - reads, 4);
    assert_eq!(work_counts::count("parse", &unrelated), parses);
    cleanup(dir, &root);
}

#[test]
fn joint_parent_changes_are_read_before_rename() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let parent = dir.join("data/variants/parent.variant");
    write_utf8_no_bom(
        &parent,
        r#"{"variantId":"parent","hullId":"a","weaponGroups":[]}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("joint.parent.current");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let draft = variant_rename_draft(query_joint_edit(&root).unwrap(), "renamed");
    let prepared = prepare_joint_edit(&draft).unwrap();
    let mut submitted = payload(prepared.snapshot);
    submitted.values = prepared.values;
    write_utf8_no_bom(
        &parent,
        r#"{"variantId":"parent","hullId":"a","modules":{"late":"var"},"weaponGroups":[]}"#,
    )
    .unwrap();
    assert_eq!(
        prepare_joint_save(&mut submitted, &[], &[])
            .unwrap_err()
            .code(),
        "write.version_conflict"
    );
    assert!(
        query_file_history(&root.session_id, &root.mod_root)
            .unwrap()
            .undo_stack
            .is_empty()
    );
    write_utf8_no_bom(
        &parent,
        r#"{"variantId":"parent","hullId":"a","weaponGroups":[]}"#,
    )
    .unwrap();
    let added = dir.join("data/variants/added.variant");
    write_utf8_no_bom(
        &added,
        r#"{"variantId":"added","hullId":"a","modules":{"new":"var"},"weaponGroups":[]}"#,
    )
    .unwrap();
    let error = prepare_joint_edit(&draft).unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    assert!(
        error
            .location()
            .unwrap()
            .path
            .as_deref()
            .unwrap()
            .ends_with("added.variant")
    );
    fs::remove_file(added).unwrap();
    assert!(
        query_joint_edit(&root)
            .unwrap()
            .records
            .iter()
            .all(|record| record
                .source
                .as_ref()
                .is_none_or(|source| !source.path.ends_with("parent.variant")))
    );
    for modules in [json!({"A":"var"}), json!([{"B":"var"}])] {
        write_utf8_no_bom(
            &parent,
            &json!({"variantId":"parent","hullId":"a","modules":modules,"custom":"retained","weaponGroups":[]})
                .to_string(),
        )
        .unwrap();
        let parses = work_counts::count("parse", &parent);
        let current = prepare_joint_edit(&variant_rename_draft(
            query_joint_edit(&root).unwrap(),
            "renamed",
        ))
        .unwrap()
        .snapshot;
        assert_eq!(work_counts::count("parse", &parent), parses + 1);
        assert!(current.records.iter().any(|record| {
            matches!(&record.value, JointValue::Present(data) if data.get("modules") == Some(&modules))
        }));
        let variant = current
            .records
            .iter()
            .find(|record| record.key == current.bindings["variant"])
            .unwrap();
        assert!(variant.referenced_by.contains(&"Variant:parent".into()));
    }
    let snapshot = prepare_joint_edit(&variant_rename_draft(
        query_joint_edit(&root).unwrap(),
        "renamed",
    ))
    .unwrap()
    .snapshot;
    let key = snapshot.bindings["variant"].clone();
    let mut input = payload(snapshot);
    input.values.retain(|record, _| record == &key);
    let JointValue::Present(data) = input.values.get_mut(&key).unwrap() else {
        panic!("variant is present");
    };
    data["variantId"] = json!("renamed");
    input
        .base_versions
        .push(io::file_version(&dir.join("data/variants/renamed.variant")).unwrap());
    let result = submit(&input).unwrap();
    assert_eq!(result.changes.len(), 2);
    let current = file_formats::read_json_value(&parent).unwrap();
    assert_eq!(current["modules"], json!([{"B":"renamed"}]));
    assert_eq!(current["custom"], "retained");
    fs::remove_file(&parent).unwrap();
    root.id = "renamed".into();
    let error = prepare_joint_edit(&variant_rename_draft(
        query_joint_edit(&root).unwrap(),
        "again",
    ))
    .unwrap_err();
    assert!(error.to_string().contains("parent.variant"));
    cleanup(dir, &root);
}

#[test]
fn readonly_dependency_version_changes_reject_the_captured_save() {
    let (dir, root) = fixture();
    let snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["csv"].clone();
    let mut input = payload(snapshot);
    input.values.retain(|record, _| record == &key);
    let dependency = dir.join("data/weapons/weapon.wpn");
    write_utf8_no_bom(
        &dependency,
        r#"{"id":"weapon","specClass":"beam","size":"LARGE"}"#,
    )
    .unwrap();
    assert_eq!(
        prepare_joint_save(&mut input, &[], &[]).unwrap_err().code(),
        "write.version_conflict"
    );
    let error = submit(&input).unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    assert!(
        query_file_history(&root.session_id, &root.mod_root)
            .unwrap()
            .undo_stack
            .is_empty()
    );
    cleanup(dir, &root);
}

#[test]
fn joint_receipt_resumes_after_publication_without_applying_the_edit_twice() {
    let (dir, root) = fixture();
    let snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["spec"].clone();
    let mut input = payload(snapshot);
    services::prepare_joint_save(
        &mut input,
        &[file_formats::replace_edit(
            vec![key.clone(), "value".into(), "hullName".into()],
            &json!("One save"),
        )],
        &[],
    )
    .unwrap();
    let path = dir.join("data/hulls/a.ship");
    let session = root.session_id.clone();
    let mod_root = root.mod_root.clone();
    BLOCK_COMMIT.with(|stages| stages.borrow_mut().push(CommittedStage::Receipt));
    let written: WriteResult<JointEditSnapshot> = io::with_write_retry(
        &dir,
        move |error| {
            assert_eq!(error.committed_stage(), Some(CommittedStage::Receipt));
            assert_eq!(
                file_formats::read_json_value(&path)?["hullName"],
                "One save"
            );
            assert!(
                query_file_history(&session, &mod_root)?
                    .undo_stack
                    .is_empty()
            );
            Ok(())
        },
        || project_save::execute_typed_save(SaveAction::SaveJointEdit(Box::new(input))),
    )
    .unwrap();
    assert!(BLOCK_COMMIT.with(|pending| pending.borrow().is_empty()));
    assert_eq!(written.history.undo_stack.len(), 1);
    assert_eq!(written.changes.len(), 1);
    let saved = written.content.unwrap().value;
    let record = saved
        .records
        .iter()
        .find(|record| record.key == key)
        .unwrap();
    let JointValue::Present(data) = &record.value else {
        panic!("the prepared ship remains in the receipt")
    };
    assert_eq!(data["hullName"], "One save");
    cleanup(dir, &root);
}

#[test]
fn queued_joint_save_reuses_the_verified_graph() {
    for (kind, id, binding, field, value) in [
        (JointEditKind::Ship, "a", "spec", "hullName", json!("Saved")),
        (
            JointEditKind::Weapon,
            "weapon",
            "spec",
            "size",
            json!("MEDIUM"),
        ),
        (JointEditKind::Wing, "wing", "csv", "num", json!("5")),
        (
            JointEditKind::Variant,
            "var",
            "variant",
            "fluxVents",
            json!(7),
        ),
        (JointEditKind::Skin, "child", "spec", "fpMod", json!(180)),
    ] {
        let (dir, mut root) = if kind == JointEditKind::Skin {
            skin_tests::skin_fixture()
        } else {
            fixture()
        };
        root.kind = kind;
        root.id = id.into();
        let snapshot = query_joint_edit(&root).unwrap();
        let key = snapshot.bindings[binding].clone();
        let mut input = payload(snapshot);
        take_joint_graph_builds();
        services::prepare_joint_save(
            &mut input,
            &[file_formats::replace_edit(
                vec![key.clone(), "value".into(), field.into()],
                &value,
            )],
            &[],
        )
        .unwrap();
        let result = submit(&input).unwrap();
        assert_eq!(take_joint_graph_builds(), 0, "{kind:?}");
        assert_eq!(result.changes.len(), 1, "{kind:?}");
        assert_eq!(result.history.undo_stack.len(), 1, "{kind:?}");
        let saved = result.content.unwrap().value;
        let record = saved
            .records
            .iter()
            .find(|record| record.key == key)
            .unwrap();
        let JointValue::Present(data) = &record.value else {
            panic!("saved record exists")
        };
        assert_eq!(data[field], value, "{kind:?}");
        cleanup(dir, &root);
    }
}

#[test]
fn invalid_joint_files_collect_every_location_before_writing() {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let mut input = payload(query_joint_edit(&root).unwrap());
    let before_variant = fs::read(dir.join("data/variants/var.variant")).unwrap();
    let before_weapon = fs::read(dir.join("data/weapons/weapon.wpn")).unwrap();
    for record in &input.snapshot.records {
        let JointRecordTarget::Spec { target } = &record.target else {
            continue;
        };
        let Some(JointValue::Present(data)) = input.values.get_mut(&record.key) else {
            continue;
        };
        if target.kind == EntityKind::Variant {
            data["weaponGroups"] = json!([{"mode":"LINKED"}]);
        }
        if target.kind == EntityKind::Weapon {
            data["turretOffsets"] = json!([]);
            data["hardpointOffsets"] = json!([]);
        }
    }
    let error = submit(&input).unwrap_err();
    let issues = error.field_problems();
    assert_eq!(issues.len(), 3);
    assert!(
        issues
            .iter()
            .any(|issue| issue.path == "weaponGroups[0][\"weapons\"]")
    );
    assert!(issues.iter().any(|issue| issue.path == "turretOffsets"));
    assert!(issues.iter().any(|issue| issue.path == "hardpointOffsets"));
    assert!(
        issues
            .iter()
            .all(|issue| issue.location.as_ref().unwrap().path.is_some())
    );
    assert_eq!(
        fs::read(dir.join("data/variants/var.variant")).unwrap(),
        before_variant
    );
    assert_eq!(
        fs::read(dir.join("data/weapons/weapon.wpn")).unwrap(),
        before_weapon
    );
    assert!(
        query_file_history(&root.session_id, &root.mod_root)
            .unwrap()
            .undo_stack
            .is_empty()
    );
    cleanup(dir, &root);
}

#[test]
fn invalid_joint_record_reports_file_and_field_without_writing() {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let before = fs::read(dir.join("data/variants/var.variant")).unwrap();
    let history = query_file_history(&root.session_id, &root.mod_root).unwrap();
    let mut input = payload(query_joint_edit(&root).unwrap());
    let key = input.snapshot.bindings["variant"].clone();
    let JointValue::Present(data) = input.values.get_mut(&key).unwrap() else {
        unreachable!()
    };
    data["weaponGroups"] = json!([{"mode":"LINKED","autofire": true}]);
    let error = submit(&input).unwrap_err();
    assert_eq!(error.code(), "config.shape_invalid");
    let diagnostic = error.diagnostic();
    let location = diagnostic.location.unwrap();
    assert_eq!(
        location.field.as_deref(),
        Some("weaponGroups[0][\"weapons\"]")
    );
    assert_eq!(
        location.path.as_deref(),
        fs::canonicalize(dir.join("data/variants/var.variant"))
            .unwrap()
            .to_str()
    );
    assert_eq!(
        fs::read(dir.join("data/variants/var.variant")).unwrap(),
        before
    );
    assert_eq!(
        query_file_history(&root.session_id, &root.mod_root)
            .unwrap()
            .revision,
        history.revision
    );
    cleanup(dir, &root);
}

#[test]
fn resolved_joint_conflict_checks_the_selected_content() {
    for select_draft in [false, true] {
        let (dir, mut root) = fixture();
        root.kind = JointEditKind::Variant;
        root.id = "var".into();
        let baseline = query_joint_edit(&root).unwrap();
        let key = baseline.bindings["variant"].clone();
        let JointValue::Present(mut draft) = baseline
            .records
            .iter()
            .find(|record| record.key == key)
            .unwrap()
            .value
            .clone()
        else {
            unreachable!()
        };
        let mut disk = draft.clone();
        disk["weaponGroups"] = json!([{"mode":"LINKED","autofire":true,"weapons":{}}]);
        let path = dir.join("data/variants/var.variant");
        write_utf8_no_bom(&path, &disk.to_string()).unwrap();
        draft["weaponGroups"] = json!([{"mode":"LINKED","autofire":true}]);
        let prepared = prepare_joint_edit(&JointEditDraft {
            replace_paths: Vec::new(),
            baseline,
            values: BTreeMap::from([(key.clone(), JointValue::Present(draft.clone()))]),
        })
        .unwrap();
        assert_eq!(prepared.conflicts.len(), 1);
        assert_eq!(prepared.conflicts[0].path, ["weaponGroups"]);
        let mut input = payload(prepared.snapshot);
        input.values = prepared.values;
        if select_draft {
            input.values.insert(key, JointValue::Present(draft));
        }
        let before = fs::read(&path).unwrap();
        let result = submit(&input);
        if select_draft {
            let error = result.unwrap_err();
            assert_eq!(error.code(), "config.shape_invalid");
            assert_eq!(
                error.diagnostic().location.unwrap().field.as_deref(),
                Some("weaponGroups[0][\"weapons\"]")
            );
        } else {
            assert!(result.unwrap().changes.is_empty());
        }
        assert_eq!(fs::read(&path).unwrap(), before);
        cleanup(dir, &root);
    }
}

#[test]
fn mod_only_joint_save_survives_missing_game_and_core_directories() {
    for remove_game in [false, true] {
        let (dir, mut root) = fixture();
        release_project_session(&root.session_id).unwrap();
        let game = project_workspace("joint_missing_original");
        fs::create_dir(game.join("starsector-core")).unwrap();
        root.session_id = project::open_project_session_traced(
            &dir,
            Some(&game),
            &mut PerformanceTrace::new("joint.missing.core"),
        )
        .unwrap()
        .session_id;
        let snapshot = query_joint_edit(&root).unwrap();
        let mut input = payload(snapshot);
        let key = input.snapshot.bindings["spec"].clone();
        if let JointValue::Present(value) = input.values.get_mut(&key).unwrap() {
            value["hullName"] = json!("Captured");
        }
        if remove_game {
            fs::remove_dir_all(&game).unwrap();
        } else {
            fs::remove_dir_all(game.join("starsector-core")).unwrap();
        }
        let saved = submit(&input).unwrap();
        assert_eq!(saved.history.undo_stack.len(), 1);
        assert_eq!(
            file_formats::read_json_value(&dir.join("data/hulls/a.ship")).unwrap()["hullName"],
            "Captured"
        );
        cleanup(dir, &root);
        if !remove_game {
            fs::remove_dir_all(game).unwrap();
        }
    }
}

#[test]
fn confirmed_joint_save_recreates_spec_and_full_csv_from_loaded_content() {
    let (dir, root) = fixture();
    let snapshot = query_joint_edit(&root).unwrap();
    let mut values = snapshot
        .records
        .iter()
        .map(|record| (record.key.clone(), record.value.clone()))
        .collect::<BTreeMap<_, _>>();
    let spec_key = snapshot.bindings["spec"].clone();
    if let JointValue::Present(value) = values.get_mut(&spec_key).unwrap() {
        value["hullName"] = json!("Captured");
    }
    let csv_key = snapshot.bindings["csv"].clone();
    if let JointValue::Present(value) = values.get_mut(&csv_key).unwrap() {
        value["custom"] = json!("009");
    }
    fs::remove_file(dir.join("data/hulls/a.ship")).unwrap();
    fs::remove_file(dir.join("data/hulls/ship_data.csv")).unwrap();
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline: snapshot,
        values,
    })
    .unwrap();
    assert!(prepared.conflicts.is_empty());
    let mut input = payload(prepared.snapshot);
    input.values = prepared.values;
    let saved = io::with_write_retry(
        Path::new(&root.mod_root),
        |_| panic!("loaded recovery sources are complete"),
        || {
            io::accept_source_recreation(
                &root.mod_root,
                vec![
                    PathBuf::from(&root.mod_root)
                        .join("data/hulls/a.ship")
                        .to_string_lossy()
                        .into(),
                    PathBuf::from(&root.mod_root)
                        .join("data/hulls/ship_data.csv")
                        .to_string_lossy()
                        .into(),
                ],
            )?;
            services::prepare_joint_save(
                &mut input,
                &[
                    file_formats::replace_edit(
                        vec![spec_key.clone(), "value".into(), "hullName".into()],
                        &(json!("Captured")),
                    ),
                    file_formats::replace_edit(
                        vec![csv_key.clone(), "value".into(), "custom".into()],
                        &(json!("009")),
                    ),
                ],
                &[],
            )?;
            submit(&input)
        },
    )
    .unwrap();
    assert_eq!(saved.history.undo_stack.len(), 1);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/hulls/a.ship")).unwrap()["hullName"],
        "Captured"
    );
    let table = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(table.rows.len(), 3);
    assert_eq!(table.rows[1].data["custom"], "009");
    assert_eq!(table.rows[2].data["id"], "b");
    assert!(table.rows[0].is_comment);
    cleanup(dir, &root);
}

#[test]
fn variant_module_layers_follow_last_slot_and_keep_sparse_local_content() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("module_sources");
    let core = game.join("starsector-core/data/variants");
    fs::create_dir_all(&core).unwrap();
    write_utf8_no_bom(&core.join("var.variant"),r#"{"variantId":"var","hullId":"a","modules":[{"B":"retired"},{"A":"module"}],"unknown":"keep"}"#).unwrap();
    let local = dir.join("data/variants/var.variant");
    write_utf8_no_bom(&local,r#"{"variantId":"var","hullId":"a","modules":[{"B":"module"}],"fluxVents":2,"weaponGroups":[],"__replaceBase":{"custom":23},"custom":{"__replaceBase":false}}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/module.variant"),
        r#"{"variantId":"module","hullId":"a","weaponGroups":[]}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("module.sources");
    root.session_id = project::open_project_session_traced(&dir, Some(&game), &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let directories = work_counts::count("layer-directory", &core);
    let composed = work_counts::count("joint-layer", &local);
    let snapshot = query_joint_edit(&root).unwrap();
    assert_eq!(
        work_counts::count("layer-directory", &core),
        directories + 1
    );
    assert_eq!(work_counts::count("joint-layer", &local), composed + 1);
    let key = snapshot.bindings["variant"].clone();
    let bindings = &snapshot.variants[&key].modules;
    assert_eq!(
        bindings
            .iter()
            .map(|item| item.slot_id.as_str())
            .collect::<Vec<_>>(),
        ["B", "A"]
    );
    assert_eq!(bindings[0].variant_key, bindings[1].variant_key);
    assert_eq!(snapshot.variants.len(), 2);
    assert!(!snapshot.records.iter().any(
        |record| matches!(&record.target,JointRecordTarget::Spec{target} if target.id=="retired")
    ));
    let mut write = payload(snapshot);
    write.values.retain(|k, _| k == &key);
    let JointValue::Present(data) = write.values.get_mut(&key).unwrap() else {
        panic!("variant is present")
    };
    assert_eq!(data["modules"], json!([{"B":"module"}]));
    data["fluxVents"] = json!(5);
    let result = submit(&write).unwrap();
    assert_eq!(result.changes.len(), 1);
    let written = file_formats::read_json_value(&local).unwrap();
    assert_eq!(written["fluxVents"], 5);
    assert_eq!(written["modules"], json!([{"B":"module"}]));
    assert_eq!(written["__replaceBase"], json!({"custom":23}));
    assert_eq!(written["custom"]["__replaceBase"], false);
    assert!(written.get("unknown").is_none());
    let loaded = query_joint_edit(&root).unwrap();
    assert_eq!(loaded.variants[&key].modules.len(), 2);
    assert_eq!(work_counts::count("joint-layer", &local), composed + 3);
    let mut cleared = payload(loaded);
    cleared.values.retain(|k, _| k == &key);
    let JointValue::Present(data) = cleared.values.get_mut(&key).unwrap() else {
        panic!("variant is present")
    };
    data["modules"] = json!([{"B":"retired"}]);
    let preview = joint_edit::query_joint_edit_values(
        &root,
        Some(&cleared.values),
        &[],
        &[],
        &BTreeSet::new(),
    )
    .unwrap();
    let child_key = &preview.variants[&key].modules[1].variant_key;
    let child = preview
        .records
        .iter()
        .find(|r| &r.key == child_key)
        .unwrap();
    assert!(child.referenced_by.contains(&"Variant:var".into()));
    // Identical authored content with an explicit, separate whole-file intent.
    let JointValue::Present(data) = cleared.values.get_mut(&key).unwrap() else {
        unreachable!()
    };
    data["modules"] = json!([{"B":"module"}]);
    let replaced = services::query_joint_edit_request(&JointEditQuery {
        root: root.clone(),
        row_key: None,
        values: Some(cleared.values),
        replace_paths: vec!["data/variants/var.variant".into()],
        new_sources: Vec::new(),
        catalog: None,
        catalog_source: None,
    })
    .unwrap();
    let replaced_record = replaced.records.iter().find(|r| r.key == key).unwrap();
    assert!(replaced_record.composition.as_ref().unwrap().replace);
    assert_eq!(replaced.variants[&key].modules.len(), 1);
    assert!(
        matches!(&replaced_record.value, JointValue::Present(data) if data["__replaceBase"]["custom"] == 23)
    );
    assert_eq!(
        query_joint_edit(&root).unwrap().variants[&key]
            .modules
            .len(),
        2
    );
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn variant_modules_atomic_history() {
    let (dir, mut root) = fixture();
    write_utf8_no_bom(&dir.join("data/hulls/a.ship"), r#"{"hullId":"a","weaponSlots":[{"id":"M1","type":"STATION_MODULE"},{"id":"M2","type":"STATION_MODULE"}]}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/variants/var.variant"), r#"{"variantId":"var","hullId":"a","fluxVents":2,"modules":[{"M2":"module"},{"M1":"module"}],"unknown":"007","weaponGroups":[]}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/module.variant"),
        r#"{"variantId":"module","hullId":"a","fluxVents":1,"unknown":true,"weaponGroups":[]}"#,
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("variant.modules");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let snapshot = query_joint_edit(&root).unwrap();
    let main_key = snapshot.bindings["variant"].clone();
    let main = &snapshot.variants[&main_key];
    assert_eq!(
        main.modules
            .iter()
            .map(|module| module.slot_id.as_str())
            .collect::<Vec<_>>(),
        ["M2", "M1"]
    );
    assert_eq!(main.modules[0].variant_key, main.modules[1].variant_key);
    let module_key = main.modules[0].variant_key.clone();
    let module = snapshot
        .records
        .iter()
        .find(|record| record.key == module_key)
        .unwrap();
    assert!(module.referenced_by.contains(&"Variant:var".into()));
    let mut write = payload(snapshot);
    write
        .values
        .retain(|key, _| key == &main_key || key == &module_key);
    for (key, vents) in [(&main_key, 5), (&module_key, 8)] {
        if let JointValue::Present(data) = write.values.get_mut(key).unwrap() {
            data["fluxVents"] = json!(vents);
        }
    }
    let result = submit(&write).unwrap();
    assert_eq!(result.changes.len(), 2);
    let main = file_formats::read_json_value(&dir.join("data/variants/var.variant")).unwrap();
    assert_eq!(main["modules"], json!([{"M2":"module"},{"M1":"module"}]));
    assert_eq!(main["unknown"], "007");
    let restored = write_transactions::replay(
        &root.session_id,
        &root.mod_root,
        FileChangeReplayDirection::Undo,
        result.history.undo_stack[0].id,
        result.history.revision,
    )
    .unwrap();
    assert_eq!(restored.changes.len(), 2);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/module.variant")).unwrap()["fluxVents"],
        1
    );
    cleanup(dir, &root);
}

#[test]
fn variant_rename_all_mod_parents() {
    let (dir, mut root) = fixture();
    for (name, modules) in [
        ("parent_a", json!({"A":"var"})),
        ("parent_b", json!([{"B":"var"},{"C":"var"}])),
    ] {
        write_utf8_no_bom(
            &dir.join(format!("data/variants/{name}.variant")),
            &json!({"variantId":name,"hullId":"a","modules":modules,"unknown":"007","weaponGroups":[]}).to_string(),
        )
        .unwrap();
    }
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("variant.rename.parents");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    let info =
        services::query_entity_edit_target(&root.session_id, EntityKind::Variant, "var").unwrap();
    assert_eq!(info.base_versions.len(), 3);
    let mut versions = info.base_versions;
    versions.push(io::file_version(&dir.join("data/variants/new.variant")).unwrap());
    let result = project_save::execute_save_action(SaveAction::SaveVariantEntity(JsonFileSave {
        session_id: root.session_id.clone(),
        mod_root: root.mod_root.clone(),
        previous_id: Some("var".into()),
        next_id: "new".into(),
        rel_path: Some("data/variants/var.variant".into()),
        document: file_formats::json_write(
            &(json!({"variantId":"new","hullId":"a","fluxVents":3,"weaponGroups":[]})),
        ),
        json_write: Default::default(),
        base_versions: versions,
    }))
    .unwrap();
    assert_eq!(result.changes.len(), 3);
    assert_eq!(result.history.undo_stack.len(), 1);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/parent_a.variant")).unwrap()["modules"],
        json!({"A":"new"})
    );
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/parent_b.variant")).unwrap()["modules"],
        json!([{"B":"new"},{"C":"new"}])
    );
    let undo = write_transactions::replay(
        &root.session_id,
        &root.mod_root,
        FileChangeReplayDirection::Undo,
        result.history.undo_stack[0].id,
        result.history.revision,
    )
    .unwrap();
    assert_eq!(undo.changes.len(), 3);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/parent_a.variant")).unwrap()["modules"],
        json!({"A":"var"})
    );
    cleanup(dir, &root);
}

#[test]
fn variant_rename_tracks_each_parent_and_rejects_a_new_file() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let variants = dir.join("data/variants");
    for i in 0..24 {
        let module = if i % 3 == 0 { "var" } else { "other" };
        let id = format!("parent_{i}");
        let file = variants.join(format!("slot_{i}.variant"));
        write_utf8_no_bom(
            &file,
            &json!({"variantId":id,"hullId":"a","modules":[{"M":module}],"custom":i}).to_string(),
        )
        .unwrap();
    }
    let mut trace = PerformanceTrace::new("variant.parent.scope");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let draft = variant_rename_draft(query_joint_edit(&root).unwrap(), "new");
    let snapshot = prepare_joint_edit(&draft).unwrap().snapshot;
    for i in 0..24 {
        let id = format!("parent_{i}");
        let key = serde_json::to_string(&("spec", EntityKind::Variant, &id)).unwrap();
        let matches = snapshot
            .records
            .iter()
            .filter(|record| record.key == key)
            .collect::<Vec<_>>();
        if i % 3 != 0 {
            assert!(matches.is_empty());
            continue;
        }
        let [record] = matches.as_slice() else {
            panic!("expected one record for {id}")
        };
        let JointValue::Present(data) = &record.value else {
            panic!("parent must be present")
        };
        assert_eq!(data["custom"], i);
        assert_eq!(data["variantId"], id);
        let path = variants.join(format!("slot_{i}.variant"));
        let version = io::file_version(&path).unwrap();
        assert_eq!(record.source_version.as_ref(), Some(&version));
        assert!(snapshot.base_versions.contains(&version));
    }
    let late = variants.join("late.variant");
    write_utf8_no_bom(
        &late,
        r#"{"variantId":"late","hullId":"a","modules":{"M":"var"}}"#,
    )
    .unwrap();
    let error = prepare_joint_edit(&draft).unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    let detail = serde_json::to_value(error).unwrap();
    assert!(
        detail["location"]["path"]
            .as_str()
            .unwrap()
            .ends_with("late.variant")
    );
    assert!(!variants.join("new.variant").exists());
    cleanup(dir, &root);
}

#[test]
fn joint_variant_rename_parents() {
    let (dir, mut root) = fixture();
    write_utf8_no_bom(
        &dir.join("data/variants/parent.variant"),
        r#"{"variantId":"parent","hullId":"a","modules":[{"M":"var"}],"displayName":"keep","weaponGroups":[]}"#,
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("variant.joint.rename");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let mut write = payload(
        prepare_joint_edit(&variant_rename_draft(
            query_joint_edit(&root).unwrap(),
            "new",
        ))
        .unwrap()
        .snapshot,
    );
    let key = write.snapshot.bindings["variant"].clone();
    write.values.retain(|record, _| record == &key);
    if let JointValue::Present(data) = write.values.get_mut(&key).unwrap() {
        data["variantId"] = json!("new");
    }
    write
        .base_versions
        .push(io::file_version(&dir.join("data/variants/new.variant")).unwrap());
    let result = submit(&write).unwrap();
    assert_eq!(result.changes.len(), 2);
    let data = file_formats::read_json_value(&dir.join("data/variants/parent.variant")).unwrap();
    assert_eq!(data["modules"], json!([{"M":"new"}]));
    assert_eq!(data["displayName"], "keep");
    cleanup(dir, &root);
}

#[test]
fn variant_skin_slots_and_sources() {
    let (dir, mut root) = fixture();
    fs::create_dir_all(dir.join("data/hulls/skins")).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/a.ship"), r#"{"hullId":"a","weaponSlots":[{"id":"A","type":"BALLISTIC","size":"SMALL"},{"id":"B","type":"MISSILE","size":"SMALL"}],"builtInWeapons":{"B":"weapon"},"builtInMods":["old"],"builtInWings":["wing"]}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/skins/skin.skin"), r#"{"skinHullId":"skin","baseHullId":"a","ordnancePoints":120,"fighterBays":2,"weaponSlotChanges":{"A":{"size":"LARGE","type":"HYBRID"}},"removeWeaponSlots":["B"],"removeBuiltInMods":["old"],"builtInMods":["new"]}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"skin","fluxVents":2,"weaponGroups":[]}"#,
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("variant.skin");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let snapshot = query_joint_edit(&root).unwrap();
    let hull = &snapshot.variants[&snapshot.bindings["variant"]];
    assert_eq!(hull.slots.len(), 1);
    assert_eq!(hull.slots[0]["size"], "LARGE");
    assert_eq!(hull.built_in_mods, ["new"]);
    assert!(hull.built_in_weapons.is_empty());
    assert_eq!(hull.built_in_wings, ["wing"]);
    assert_eq!(
        hull.fields["ordnance points"].last().unwrap().path,
        "ordnancePoints"
    );
    assert_eq!(
        hull.fields["fighter bays"].last().unwrap().path,
        "fighterBays"
    );
    assert_eq!(
        hull.display_bindings["csv"],
        hull.fields["name"][0].record_key
    );
    let description = snapshot
        .records
        .iter()
        .find(|record| record.key == hull.display_bindings["description"])
        .unwrap();
    assert!(
        matches!(&description.target, JointRecordTarget::Csv { identity, .. } if identity["id"] == "skin" && identity["type"] == "SHIP")
    );
    cleanup(dir, &root);
}

#[test]
fn module_variant_catalog_lightweight_sources_and_skins() {
    if isolated_test() {
        return;
    }
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("module_catalog");
    for (relative, content) in [
        (
            "data/hulls/ship_data.csv",
            "id,name,hints\na,,MODULE\nb,Other,NOT_MODULE\n",
        ),
        (
            "data/hulls/b.ship",
            r#"{"hullId":"b","hullName":"Other","spriteName":"graphics/b.png"}"#,
        ),
        (
            "data/hulls/skins/removed.skin",
            r#"{"skinHullId":"removed","baseHullId":"a","removeHints":["MODULE"]}"#,
        ),
        (
            "data/hulls/skins/added.skin",
            r#"{"skinHullId":"added","baseHullId":"b","addHints":["MODULE"],"hullName":"Skin name"}"#,
        ),
        (
            "data/variants/twin.variant",
            r#"{"variantId":"twin","hullId":"a","displayName":"Twin","weaponGroups":[]}"#,
        ),
        (
            "data/variants/removed.variant",
            r#"{"variantId":"removed","hullId":"removed","weaponGroups":[]}"#,
        ),
        (
            "data/variants/added.variant",
            r#"{"variantId":"added","hullId":"added","weaponGroups":[]}"#,
        ),
        (
            "data/variants/ordinary.variant",
            r#"{"variantId":"ordinary","hullId":"b","weaponGroups":[]}"#,
        ),
    ] {
        let path = dir.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_utf8_no_bom(&path, content).unwrap();
    }
    for (relative, content) in [
        (
            "data/hulls/ship_data.csv",
            "id,name,hints\ncore_ship,Core,MODULE\n",
        ),
        (
            "data/hulls/core.ship",
            r#"{"hullId":"core_ship","spriteName":"graphics/core.png"}"#,
        ),
        (
            "data/variants/core.variant",
            r#"{"variantId":"core","hullId":"core_ship","weaponGroups":[]}"#,
        ),
        (
            "data/variants/var.variant",
            r#"{"variantId":"var","hullId":"core_ship","weaponGroups":[]}"#,
        ),
        (
            "data/variants/shared.variant",
            r#"{"variantId":"shared","hullId":"core_ship","weaponGroups":[]}"#,
        ),
    ] {
        let path = game.join("starsector-core").join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_utf8_no_bom(&path, content).unwrap();
    }
    let mut trace = PerformanceTrace::new("module.catalog.test");
    let references = project_workspace("module_catalog_references");
    let mut manifests = Vec::new();
    for (folder, name, entries) in [
        ("ref-a", "Reference A", &[("shared", "First")][..]),
        (
            "ref-b",
            "Reference B",
            &[("shared", "Second"), ("unique", "Second only")][..],
        ),
        ("empty", "Empty reference", &[][..]),
    ] {
        let path = references.join(folder);
        fs::create_dir_all(path.join("data/variants")).unwrap();
        write_utf8_no_bom(
            &path.join("mod_info.json"),
            &json!({"id":folder,"name":name,"version":"1"}).to_string(),
        )
        .unwrap();
        for (id, label) in entries {
            write_utf8_no_bom(
                &path.join("data/variants").join(format!("{id}.variant")),
                &json!({"variantId":id,"hullId":"a","displayName":label,"weaponGroups":[]})
                    .to_string(),
            )
            .unwrap();
        }
        manifests
            .push(project::open_project_session_traced(&path, Some(&game), &mut trace).unwrap());
    }
    project::set_reference_sources(
        &manifests
            .iter()
            .map(|manifest| manifest.session_id.clone())
            .collect::<Vec<_>>(),
    )
    .unwrap();
    root.session_id = project::open_project_session_traced(&dir, Some(&game), &mut trace)
        .unwrap()
        .session_id;
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon.wpn"),
        "invalid weapon content",
    )
    .unwrap();
    let local = services::query_variant_catalog(
        &root,
        JointVariantCatalogKind::Variants,
        Some(ResourceSource::Mod),
    )
    .unwrap();
    let mut ids = local
        .catalog
        .entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, ["added", "shared", "twin", "unique", "var"]);
    assert_eq!(
        local
            .reference_mods
            .iter()
            .map(|reference| (reference.mod_root.as_str(), reference.name.as_deref()))
            .collect::<Vec<_>>(),
        [
            (manifests[0].mod_root.as_str(), Some("Reference A")),
            (manifests[1].mod_root.as_str(), Some("Reference B")),
            (manifests[2].mod_root.as_str(), Some("Empty reference")),
        ]
    );
    assert!(
        local
            .core_root
            .as_deref()
            .unwrap()
            .ends_with("starsector-core")
    );
    let shared = local
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "shared")
        .unwrap();
    let unique = local
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "unique")
        .unwrap();
    assert_eq!(
        shared.source.reference.as_ref().unwrap().session_id,
        manifests[0].session_id
    );
    assert_eq!(shared.label, "First");
    assert_eq!(
        unique.source.reference.as_ref().unwrap().session_id,
        manifests[1].session_id
    );
    assert!(local.catalog.wing_previews.is_empty());
    for entry in &local.catalog.entries {
        assert_eq!(entry.data.as_object().unwrap().len(), 3);
        assert!(entry.spec.is_none() && entry.projectile.is_none());
        let expected_source = if ["shared", "unique"].contains(&entry.id.as_str()) {
            ResourceSource::Reference
        } else {
            ResourceSource::Mod
        };
        assert_eq!(entry.source.source, expected_source);
        assert!(
            entry
                .module_hull
                .as_ref()
                .unwrap()
                .hints
                .iter()
                .any(|hint| hint == "MODULE")
        );
    }
    let twin = local
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "twin")
        .unwrap();
    assert_eq!(twin.module_hull.as_ref().unwrap().name, "Ship");
    assert_eq!(twin.label, "Twin");
    let added = local
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "added")
        .unwrap();
    assert_eq!(added.module_hull.as_ref().unwrap().name, "Skin name");
    let core = services::query_variant_catalog(
        &root,
        JointVariantCatalogKind::Variants,
        Some(ResourceSource::Core),
    )
    .unwrap();
    assert_eq!(core.catalog.entries.len(), 1);
    assert_eq!(core.catalog.entries[0].id, "core");
    assert_eq!(
        core.catalog.entries[0].resource_refs["icon"].source,
        ResourceSource::Core
    );
    project::set_reference_sources(&[]).unwrap();
    cleanup(dir, &root);
    references.close().unwrap();
    game.close().unwrap();
}

#[test]
fn variant_weapon_catalog_sources() {
    let (dir, root) = fixture();
    let snapshot = services::query_variant_catalog(
        &JointEditRoot {
            kind: JointEditKind::Variant,
            id: "var".into(),
            ..root.clone()
        },
        JointVariantCatalogKind::Weapons,
        None,
    )
    .unwrap();
    let catalog = snapshot.catalog;
    assert_eq!(catalog.entries.len(), 1);
    assert_eq!(catalog.entries[0].id, "weapon");
    assert_eq!(catalog.entries[0].spec.as_ref().unwrap()["size"], "SMALL");
    assert_eq!(catalog.entries[0].source.source, ResourceSource::Mod);
    assert!(
        catalog.entries[0]
            .source_version
            .path
            .ends_with("weapon_data.csv")
    );
    cleanup(dir, &root);
}

#[test]
fn weapon_catalog_reuses_only_the_rows_for_verified_file_bytes() {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let path = dir.join("data/weapons/weapon_data.csv");
    let read = || {
        services::query_variant_catalog(&root, JointVariantCatalogKind::Weapons, None)
            .unwrap()
            .catalog
            .entries
            .remove(0)
    };
    let original = read();
    let reads = work_counts::count("read", &path);
    let parses = work_counts::count("parse", &path);
    let same = read();
    assert_eq!(same.source_version, original.source_version);
    assert_eq!(same.data, original.data);
    assert_eq!(work_counts::count("read", &path), reads + 1);
    assert_eq!(work_counts::count("parse", &path), parses);
    fs::write(&path, "id,name,damage/shot\nweapon,Update,13\n").unwrap();
    let update = read();
    assert_eq!(work_counts::count("read", &path), reads + 2);
    assert_eq!(work_counts::count("parse", &path), parses + 1);
    assert_eq!(update.data["damage/shot"], "13");
    assert_eq!(update.data["name"], "Update");
    assert_ne!(update.source_version, original.source_version);
    assert_eq!(update.source_version, io::file_version(&path).unwrap());
    assert_eq!(original.data["damage/shot"], "12");
    cleanup(dir, &root);
}

#[test]
fn weapon_catalog_keeps_current_disk_values_and_versions_together() {
    let (dir, mut root) = fixture();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let path = dir.join("data/weapons/weapon.wpn");
    let parses = work_counts::count("parse", &path);
    let reads = work_counts::count("read", &path);
    let read = || services::query_variant_catalog(&root, JointVariantCatalogKind::Weapons, None);
    for _ in 0..2 {
        assert_eq!(
            read().unwrap().catalog.entries[0].spec.as_ref().unwrap()["size"],
            "SMALL"
        );
    }
    thread::scope(|scope| {
        let first = scope.spawn(read);
        let second = scope.spawn(read);
        assert_eq!(first.join().unwrap().unwrap().catalog.entries.len(), 1);
        assert_eq!(second.join().unwrap().unwrap().catalog.entries.len(), 1);
    });
    assert_eq!(work_counts::count("read", &path), reads + 4);
    assert_eq!(work_counts::count("parse", &path), parses);
    write_utf8_no_bom(
        &path,
        r#"{"id":"weapon","size":"MEDIUM","turretSprite":"graphics/new.png","specClass":"beam"}"#,
    )
    .unwrap();
    let current = read().unwrap();
    let entry = &current.catalog.entries[0];
    assert_eq!(entry.spec.as_ref().unwrap()["size"], "MEDIUM");
    assert_eq!(
        entry.spec_version.as_ref().unwrap(),
        &io::file_version(&path).unwrap()
    );
    for name in ["turretSprite", "icon"] {
        let sprite = &entry.resource_refs[name];
        assert_eq!(sprite.rel_path, "graphics/new.png");
        assert_eq!(sprite.owner_id, "weapon");
    }
    assert_eq!(work_counts::count("parse", &path), parses + 1);
    write_utf8_no_bom(&path, "{invalid").unwrap();
    let error = read().unwrap_err();
    assert_eq!(
        error.location().unwrap().path.as_deref(),
        Some(entry.spec_source.as_ref().unwrap().path.as_str())
    );
    cleanup(dir, &root);
}

#[test]
fn weapon_catalog_combines_layers_and_reads_each_loaded_projectile_once() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("weapon_catalog_layers");
    let core = game.join("starsector-core");
    let shot = dir.join("data/weapons/proj/salvo.proj");
    fs::create_dir_all(shot.parent().unwrap()).unwrap();
    fs::create_dir_all(core.join("data/weapons/proj")).unwrap();
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon_data.csv"),
        "id,name\nweapon,First\ntwin,Second\nhidden,Third\n",
    )
    .unwrap();
    for (id, hint) in [
        ("weapon", "RENDER_LOADED_MISSILES"),
        ("twin", "RENDER_LOADED_MISSILES_UNLESS_HIDDEN"),
        ("hidden", "OTHER"),
    ] {
        let relative = format!("data/weapons/{id}.wpn");
        fs::write(core.join(&relative), json!({"id":id,"specClass":"projectile","size":"SMALL","type":"MISSILE","projectileSpecId":"salvo","renderHints":[hint],"turretSprite":"graphics/core.png"}).to_string()).unwrap();
        fs::write(
            dir.join(&relative),
            json!({"id":id,"size":"MEDIUM","hardpointSprite":"graphics/mod.png"}).to_string(),
        )
        .unwrap();
    }
    write_utf8_no_bom(
        &core.join("data/weapons/proj/salvo.proj"),
        r#"{"id":"salvo","sprite":"graphics/missile.png","length":8}"#,
    )
    .unwrap();
    write_utf8_no_bom(&shot, r#"{"id":"salvo","length":10}"#).unwrap();
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    root.session_id = project::open_project_session_traced(
        &dir,
        Some(&game),
        &mut PerformanceTrace::new("catalog.layers"),
    )
    .unwrap()
    .session_id;
    let before = work_counts::count("catalog-spec", &shot);
    let reads = work_counts::count("read", &shot);
    let parses = work_counts::count("parse", &shot);
    let catalog = services::query_variant_catalog(&root, JointVariantCatalogKind::Weapons, None)
        .unwrap()
        .catalog;
    assert_eq!(catalog.entries.len(), 3);
    for weapon in &catalog.entries {
        let spec = weapon.spec.as_ref().unwrap();
        assert_eq!(spec["type"], "MISSILE");
        assert_eq!(spec["size"], "MEDIUM");
        assert_eq!(weapon.resource_refs["icon"].source, ResourceSource::Core);
        assert_eq!(
            weapon.resource_refs["turretSprite"].source,
            ResourceSource::Core
        );
        assert_eq!(
            weapon.resource_refs["hardpointSprite"].source,
            ResourceSource::Mod
        );
        if weapon.id == "hidden" {
            assert!(weapon.projectile.is_none());
        } else {
            let projectile = weapon.projectile.as_ref().unwrap();
            assert_eq!(projectile.id, "salvo");
            assert_eq!(projectile.data["length"], 10);
            assert_eq!(
                projectile.source.as_ref().unwrap().source,
                ResourceSource::Mod
            );
            assert_eq!(
                projectile.resource_refs["sprite"].source,
                ResourceSource::Core
            );
        }
    }
    assert_eq!(work_counts::count("catalog-spec", &shot), before + 1);
    assert_eq!(work_counts::count("read", &shot), reads + 1);
    assert_eq!(work_counts::count("parse", &shot), parses);
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn wing_preview_uses_composed_mounts_and_editing_keeps_local_documents() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("wing_catalog_layers");
    let core = game.join("starsector-core");
    fs::create_dir_all(core.join("data/weapons/proj")).unwrap();
    fs::create_dir_all(core.join("data/hulls")).unwrap();
    write_utf8_no_bom(&core.join("data/hulls/a.ship"),r#"{"hullId":"a","descriptionId":"shared","weaponSlots":[{"id":"slot","type":"MISSILE","mount":"TURRET","size":"SMALL"}]}"#).unwrap();
    write_utf8_no_bom(&core.join("data/weapons/weapon.wpn"),r#"{"id":"weapon","specClass":"projectile","type":"MISSILE","size":"SMALL","turretSprite":"graphics/core.png","projectileSpecId":"rocket","renderHints":["RENDER_LOADED_MISSILES"]}"#).unwrap();
    write_utf8_no_bom(
        &core.join("data/weapons/proj/rocket.proj"),
        r#"{"id":"rocket","sprite":"graphics/rocket.png","size":[10,20],"center":[5,10]}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon.wpn"),
        r#"{"id":"weapon","turretOffsets":[0,2]}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/strings/descriptions.csv"),
        "id,type,text1\nshared,SHIP,Shared text\na,SHIP,Other text\n",
    )
    .unwrap();
    root.session_id = project::open_project_session_traced(
        &dir,
        Some(&game),
        &mut PerformanceTrace::new("wing.preview.layers"),
    )
    .unwrap()
    .session_id;
    let snapshot = query_joint_edit(&root).unwrap();
    let description = snapshot
        .records
        .iter()
        .find(|record| record.key == snapshot.bindings["description"])
        .unwrap();
    assert!(
        matches!(&description.value, JointValue::Present(data) if data["text1"]=="Shared text")
    );
    let weapon=snapshot.records.iter().find(|record|matches!(&record.target,JointRecordTarget::Spec{target} if target.kind==EntityKind::Weapon)).unwrap();
    assert!(weapon.document.is_some());
    assert!(weapon.composition.is_some());
    assert!(
        matches!(&weapon.value,JointValue::Present(data) if data.get("turretSprite").is_none())
    );
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let result =
        services::query_variant_catalog(&root, JointVariantCatalogKind::Wings, None).unwrap();
    let preview = &result.catalog.wing_previews["var"];
    assert_eq!(preview.hull.slots.len(), 1);
    let weapon = preview
        .specs
        .iter()
        .find(|spec| spec.kind == EntityKind::Weapon)
        .unwrap();
    assert_eq!(weapon.data["type"], "MISSILE");
    assert_eq!(weapon.data["turretOffsets"], json!([0, 2]));
    assert_eq!(weapon.data["projectileSpecId"], "rocket");
    assert_eq!(
        weapon.resource_refs["turretSprite"].source,
        ResourceSource::Core
    );
    let shot = preview
        .specs
        .iter()
        .find(|spec| spec.kind == EntityKind::Projectile)
        .unwrap();
    assert_eq!(shot.id, "rocket");
    assert_eq!(shot.data["size"], json!([10, 20]));
    assert_eq!(shot.resource_refs["sprite"].source, ResourceSource::Core);
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn weapon_render_hints_skin_chain() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    fs::create_dir_all(dir.join("data/hulls/skins")).unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/ship_data.csv"),
        "name,id,hints\nShip,a,\"WEAPONS_FRONT_TO_BACK, CIVILIAN\"\n",
    )
    .unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/skins/inner.skin"), r#"{"skinHullId":"inner","baseHullId":"a","removeHints":["WEAPONS_FRONT_TO_BACK"],"addHints":["WEAPONS_BACK_TO_FRONT"]}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/skins/outer.skin"), r#"{"skinHullId":"outer","baseHullId":"inner","removeHints":["WEAPONS_BACK_TO_FRONT"],"addHints":["WEAPONS_FRONT_TO_BACK","PHASE"]}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"outer","weaponGroups":[]}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("weapon.render.hints");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let snapshot = query_joint_edit(&root).unwrap();
    let hull = &snapshot.variants[&snapshot.bindings["variant"]];
    assert_eq!(hull.hints, ["CIVILIAN", "PHASE", "WEAPONS_FRONT_TO_BACK"]);
    let outer = hull.skin_keys.last().unwrap();
    let projected = services::query_joint_edit_request(&JointEditQuery {
        replace_paths: Vec::new(),
        root: root.clone(),
        row_key: None,
        new_sources: Vec::new(),
        catalog: None,
        catalog_source: None,
        values: Some(BTreeMap::from([(
            outer.clone(),
            JointValue::Present(json!({
                "skinHullId":"outer", "baseHullId":"inner", "addHints":["WEAPONS_FRONT_TO_BACK"]
            })),
        )])),
    })
    .unwrap();
    assert_eq!(
        projected.variants[&projected.bindings["variant"]].hints,
        ["CIVILIAN", "WEAPONS_BACK_TO_FRONT", "WEAPONS_FRONT_TO_BACK"]
    );
    cleanup(dir, &root);
}

#[test]
fn wing_catalog_shares_one_preview_and_version_across_registered_wings() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let mut rows = String::from("id,variant,num\n");
    for index in 0..128 {
        rows.push_str(&format!("wing_{index},var,{}\n", index + 1));
    }
    rows.push_str("unknown,missing,1\n");
    fs::write(dir.join("data/hulls/wing_data.csv"), rows).unwrap();
    root.session_id = project::open_project_session_traced(
        &dir,
        None,
        &mut PerformanceTrace::new("wings.shared"),
    )
    .unwrap()
    .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let result =
        services::query_variant_catalog(&root, JointVariantCatalogKind::Wings, None).unwrap();
    let catalog = &result.catalog;
    assert_eq!(catalog.entries.len(), 129);
    assert_eq!(catalog.wing_previews.len(), 1);
    assert_eq!(catalog.wing_previews["var"].spec["hullId"], "a");
    let version = io::file_version(&dir.join("data/variants/var.variant")).unwrap();
    for entry in &catalog.entries {
        if entry.id == "unknown" {
            assert!(entry.spec_source.is_none() && entry.spec_version.is_none());
        } else {
            assert_eq!(entry.data["variant"], "var");
            assert_eq!(entry.spec_version.as_ref(), Some(&version));
            assert_eq!(
                entry.data["num"],
                (entry
                    .id
                    .strip_prefix("wing_")
                    .unwrap()
                    .parse::<usize>()
                    .unwrap()
                    + 1)
                .to_string()
            );
        }
    }
    let wire = serde_json::to_value(catalog).unwrap();
    assert_eq!(wire["wingPreviews"].as_object().unwrap().len(), 1);
    assert!(
        wire["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry.get("preview").is_none())
    );
    cleanup(dir, &root);
}

#[test]
fn variant_wing_catalog_core_reference() {
    let (dir, mut root) = fixture();
    let game = project_workspace("variant_catalog_core");
    let core = game.join("starsector-core");
    fs::create_dir_all(core.join("data/hulls")).unwrap();
    fs::create_dir_all(core.join("data/variants")).unwrap();
    write_utf8_no_bom(
        &core.join("data/hulls/fighter.ship"),
        r#"{"hullId":"fighter","hullName":"Spec name","spriteName":"graphics/fighter.png"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/hulls/ship_data.csv"),
        "id,name\nfighter,Authority fighter\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/variants/fighter_var.variant"),
        r#"{"variantId":"fighter_var","hullId":"fighter","displayName":"Support Fighter","weaponGroups":[]}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/wing_data.csv"),
        "id,variant,num\nwing,fighter_var,3\n",
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("variant.wing.catalog");
    root.session_id = project::open_project_session_traced(&dir, Some(&game), &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let snapshot =
        services::query_variant_catalog(&root, JointVariantCatalogKind::Wings, None).unwrap();
    let entries = snapshot.catalog.entries;
    assert!(snapshot.catalog.wing_previews.contains_key("fighter_var"));
    assert_eq!(entries[0].label, "Authority fighter Support Fighter");
    assert_eq!(entries[0].source.source, ResourceSource::Mod);
    assert_eq!(
        entries[0].spec_source.as_ref().unwrap().source,
        ResourceSource::Core
    );
    assert_eq!(
        entries[0].resource_refs["icon"].source,
        ResourceSource::Core
    );
    assert!(
        entries[0]
            .spec_version
            .as_ref()
            .unwrap()
            .path
            .ends_with("fighter_var.variant")
    );
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn four_roots_capture_versions() {
    let (dir, root) = fixture();
    for (kind, id) in [
        (JointEditKind::Ship, "a"),
        (JointEditKind::Weapon, "weapon"),
        (JointEditKind::Wing, "wing"),
        (JointEditKind::Variant, "var"),
    ] {
        let snapshot = query_joint_edit(&JointEditRoot {
            kind,
            id: id.into(),
            ..root.clone()
        })
        .unwrap();
        assert!(!snapshot.records.is_empty());
        assert!(snapshot.base_versions.iter().all(|version| {
            windows_path_key(&version.path).starts_with(&windows_path_key(&root.mod_root))
        }));
        assert_eq!(
            snapshot
                .base_versions
                .iter()
                .filter(|version| version.path.ends_with("ship_data.csv"))
                .count(),
            usize::from(kind != JointEditKind::Weapon)
        );
        assert!(
            snapshot
                .records
                .iter()
                .any(|record| record.target.write().rel_path.ends_with(".wpn")),
            "kind={kind:?}; root={}; records={:?}",
            root.mod_root,
            snapshot
                .records
                .iter()
                .map(|record| &record.target)
                .collect::<Vec<_>>()
        );
    }
    write_utf8_no_bom(
        &dir.join("data/hulls/a.ship"),
        r#"{"hullId":"a","weaponSlots":[]}"#,
    )
    .unwrap();
    let changed = query_joint_edit(&root).unwrap();
    assert_eq!(
        changed
            .records
            .iter()
            .filter(|record| record.target.write().rel_path.ends_with(".wpn"))
            .count(),
        0
    );
    cleanup(dir, &root);
}

fn wing_fixture() -> (TestWorkspace, JointEditRoot) {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/ship_data.csv"),"name,id,hitpoints,armor rating,min crew,max speed,shield type,custom\nShip,a,750,200,3,140,NONE,007\nOther,b,1000,300,4,90,NONE,008\n").unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/a.ship"),r#"{"hullId":"a","hullSize":"FIGHTER","spriteName":"graphics/a.png","weaponSlots":[{"id":"one"},{"id":"two"}],"builtInWeapons":{"one":"weapon"},"custom":"keep"}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/b.ship"),
        r#"{"hullId":"b","hullSize":"FIGHTER","weaponSlots":[],"spriteName":"graphics/b.png"}"#,
    )
    .unwrap();
    write_utf8_no_bom(&dir.join("data/variants/var.variant"),r#"{"variantId":"var","hullId":"a","displayName":"Support Fighter","weaponGroups":[{"mode":"LINKED","weapons":{"one":"weapon","two":"weapon"}}],"custom":"keep"}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/wing_data.csv"),"id,variant,num,op cost,range,refit,role,custom\nwing,var,3,12,0,10,SUPPORT,007\nother_wing,var,2,10,100,8,FIGHTER,008\n").unwrap();
    let mut trace = PerformanceTrace::new("wing.test");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    (
        dir,
        JointEditRoot {
            session_id: manifest.session_id,
            mod_root: manifest.mod_root,
            kind: JointEditKind::Wing,
            id: "wing".into(),
        },
    )
}

#[test]
fn variant_weapon_groups_project_last_assignment_and_keep_original_references() {
    let (dir, mut root) = wing_fixture();
    release_project_session(&root.session_id).unwrap();
    let path = dir.join("data/variants/var.variant");
    let groups = json!([
        {"mode":"LINKED","weapons":{"one":"weapon","two":"weapon"},"custom":"first"},
        {"mode":"ALTERNATING","weapons":{"two":"second","absent":"weapon"},"custom":"last"}
    ]);
    write_utf8_no_bom(
        &path,
        &json!({"variantId":"var","hullId":"a","weaponGroups":groups,"fluxVents":2}).to_string(),
    )
    .unwrap();
    let second = dir.join("data/weapons/second.wpn");
    write_utf8_no_bom(&second, r#"{"id":"second","specClass":"beam","size":"SMALL","turretOffsets":[0,0],"hardpointOffsets":[0,0]}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/weapons/weapon_data.csv"),
        "id,name,OPs\nweapon,First,5\nsecond,Second,10\n",
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("variant.weapons");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    let expected = BTreeMap::from([
        ("one".into(), "weapon".into()),
        ("two".into(), "second".into()),
    ]);
    let parses = work_counts::count("parse", &second);
    let wing = query_joint_edit(&root).unwrap();
    assert_eq!(wing.hull.unwrap().weapons, expected);
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    let snapshot = query_joint_edit(&root).unwrap();
    assert_eq!(work_counts::count("parse", &second), parses);
    let key = snapshot.bindings["variant"].clone();
    assert_eq!(snapshot.variants[&key].weapons, expected);
    let mut write = payload(snapshot);
    write.values.retain(|k, _| k == &key);
    let JointValue::Present(data) = write.values.get_mut(&key).unwrap() else {
        panic!("variant is present")
    };
    assert_eq!(data["weaponGroups"], groups);
    data["fluxVents"] = json!(4);
    let result = submit(&write).unwrap();
    assert_eq!(result.changes.len(), 1);
    assert_eq!(
        result.content.unwrap().value.variants[&key].weapons,
        expected
    );
    assert_eq!(
        file_formats::read_json_value(&path).unwrap()["weaponGroups"],
        groups
    );
    assert_eq!(
        query_joint_edit(&root).unwrap().variants[&key].weapons,
        expected
    );
    let JointValue::Present(data) = write.values.get_mut(&key).unwrap() else {
        panic!("variant is present")
    };
    data["weaponGroups"][1]["weapons"] = json!({"one":"second","two":"weapon"});
    let preview =
        joint_edit::query_joint_edit_values(&root, Some(&write.values), &[], &[], &BTreeSet::new())
            .unwrap();
    assert_eq!(
        preview.variants[&key].weapons,
        BTreeMap::from([
            ("one".into(), "weapon".into()),
            ("two".into(), "weapon".into())
        ])
    );
    cleanup(dir, &root);
}

#[test]
fn wing_sources_and_fitted_weapons() {
    let (dir, root) = wing_fixture();
    let path = dir.join("data/hulls/wing_data.csv");
    let prepared = work_counts::count("joint-csv-index", &path);
    let snapshot = query_joint_edit(&root).unwrap();
    assert_eq!(work_counts::count("joint-csv-index", &path), prepared + 1);
    let hull = snapshot.hull.as_ref().unwrap();
    assert_eq!(
        snapshot.variants[&snapshot.bindings["variant"]].weapons,
        hull.weapons
    );
    assert_eq!(
        hull.weapons,
        BTreeMap::from([
            ("one".into(), "weapon".into()),
            ("two".into(), "weapon".into())
        ])
    );
    assert_eq!(hull.fields["min crew"][0].path, "min crew");
    assert_eq!(
        hull.fields["hitpoints"][0].record_key,
        snapshot.bindings["hullCsv"]
    );
    let csv = snapshot
        .records
        .iter()
        .find(|record| record.key == snapshot.bindings["hullCsv"])
        .unwrap();
    assert!(csv.referenced_by.contains(&"Wing:wing".into()));
    assert!(csv.referenced_by.contains(&"Wing:other_wing".into()));
    let description = snapshot
        .records
        .iter()
        .find(|record| record.key == snapshot.bindings["description"])
        .unwrap();
    assert!(
        matches!(&description.target,JointRecordTarget::Csv{identity,..} if identity["id"]=="a" && identity["type"]=="SHIP")
    );
    cleanup(dir, &root);
}

#[test]
fn wing_skin_sources_and_slots() {
    let (dir, mut root) = wing_fixture();
    release_project_session(&root.session_id).unwrap();
    fs::create_dir_all(dir.join("data/hulls/skins")).unwrap();
    write_utf8_no_bom(&dir.join("data/hulls/skins/skin.skin"),r#"{"skinHullId":"skin","baseHullId":"a","hullName":"Skin Name","maxSpeed":190,"tech":"Midline","descriptionId":"a","removeWeaponSlots":["one"],"builtInWeapons":{"two":"special"},"spriteName":"graphics/skin.png"}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/variants/var.variant"),r#"{"variantId":"var","hullId":"skin","weaponGroups":[{"mode":"LINKED","weapons":{"one":"weapon","two":"weapon"}}]}"#).unwrap();
    let mut trace = PerformanceTrace::new("wing.skin");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    let snapshot = query_joint_edit(&root).unwrap();
    let hull = snapshot.hull.as_ref().unwrap();
    assert_eq!(
        hull.weapons,
        BTreeMap::from([("two".into(), "special".into())])
    );
    assert_eq!(hull.fields["max speed"].last().unwrap().path, "maxSpeed");
    assert_eq!(hull.fields["name"].last().unwrap().path, "hullName");
    assert_eq!(
        hull.fields["tech/manufacturer"].last().unwrap().path,
        "tech"
    );
    assert_eq!(
        hull.display_bindings["csv"],
        hull.fields["min crew"][0].record_key
    );
    assert_eq!(
        hull.display_bindings["description"],
        snapshot.bindings["description"]
    );
    assert_eq!(
        hull.display_bindings.get("system"),
        snapshot.bindings.get("system")
    );
    assert_eq!(hull.sprite.as_ref().unwrap().rel_path, "graphics/skin.png");
    assert_eq!(
        hull.sprite.as_ref().unwrap().owner_kind,
        ResourceOwnerKind::Skin
    );
    let mut payload = payload(snapshot);
    let source = payload.snapshot.hull.as_ref().unwrap().fields["max speed"]
        .last()
        .unwrap()
        .record_key
        .clone();
    let JointValue::Present(data) = payload.values.get_mut(&source).unwrap() else {
        unreachable!()
    };
    data["maxSpeed"] = json!(210);
    let saved = submit(&payload).unwrap();
    assert_eq!(saved.changes.len(), 1);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/hulls/skins/skin.skin")).unwrap()["maxSpeed"],
        json!(210)
    );
    assert_eq!(
        read_csv_data(&dir.join("data/hulls/ship_data.csv"))
            .unwrap()
            .rows[0]
            .data["max speed"],
        json!("140")
    );
    cleanup(dir, &root);
}

#[test]
fn wing_joint_save_and_replay() {
    let (dir, root) = wing_fixture();
    let baseline = query_joint_edit(&root).unwrap();
    let mut payload = payload(baseline);
    for (binding, field, value) in [
        ("csv", "op cost", json!("14")),
        ("hullCsv", "hitpoints", json!("900")),
        ("variant", "displayName", json!("New Fighter")),
        ("description", "text1", json!("New description")),
    ] {
        let key = payload.snapshot.bindings[binding].clone();
        let JointValue::Present(data) = payload.values.get_mut(&key).unwrap() else {
            unreachable!()
        };
        data[field] = value;
    }
    let saved = submit(&payload).unwrap();
    assert_eq!(saved.changes.len(), 4);
    assert_eq!(saved.history.undo_stack.len(), 1);
    let refreshed = query_joint_edit(&root).unwrap();
    let csv = refreshed
        .records
        .iter()
        .find(|record| record.key == refreshed.bindings["hullCsv"])
        .unwrap();
    assert!(
        matches!(&csv.value,JointValue::Present(data) if data["hitpoints"]=="900" && data["custom"]=="007")
    );
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/var.variant")).unwrap()["custom"],
        json!("keep")
    );
    let undo = write_transactions::replay(
        &root.session_id,
        &root.mod_root,
        FileChangeReplayDirection::Undo,
        saved.history.undo_stack[0].id,
        saved.history.revision,
    )
    .unwrap();
    assert_eq!(undo.changes.len(), 4);
    assert_eq!(
        read_csv_data(&dir.join("data/hulls/ship_data.csv"))
            .unwrap()
            .rows[0]
            .data["hitpoints"],
        json!("750")
    );
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/variants/var.variant")).unwrap()["displayName"],
        json!("Support Fighter")
    );
    cleanup(dir, &root);
}

#[test]
fn wing_reference_and_graph() {
    let (dir, root) = wing_fixture();
    let mut payload = payload(query_joint_edit(&root).unwrap());
    let key = payload.snapshot.bindings["variant"].clone();
    let JointValue::Present(data) = payload.values.get_mut(&key).unwrap() else {
        unreachable!()
    };
    data["hullId"] = json!("b");
    let saved = submit(&payload).unwrap();
    assert!(saved.content.unwrap().value.hull.is_none());
    let next = query_joint_edit(&root).unwrap();
    let hull = next
        .records
        .iter()
        .find(|record| record.key == next.hull.as_ref().unwrap().hull_key)
        .unwrap();
    assert!(matches!(&hull.target,JointRecordTarget::Spec{target} if target.id=="b"));
    assert_eq!(saved.changes.len(), 1);
    cleanup(dir, &root);
}

#[test]
fn wing_creates_skin_and_versions() {
    let (dir, mut root) = wing_fixture();
    release_project_session(&root.session_id).unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/var.variant"),
        r#"{"variantId":"var","hullId":"new_skin","weaponGroups":[]}"#,
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("wing.create");
    root.session_id = project::open_project_session_traced(&dir, None, &mut trace)
        .unwrap()
        .session_id;
    let baseline = services::query_joint_edit_request(&JointEditQuery {
        replace_paths: Vec::new(),
        catalog: None,
        catalog_source: None,
        root: root.clone(),
        row_key: None,
        values: None,
        new_sources: vec![JointSourceCreate {
            kind: EntityKind::Skin,
            id: "new_skin".into(),
        }],
    })
    .unwrap();
    let key = baseline.bindings["hull"].clone();
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline,
        values: BTreeMap::from([(key,JointValue::Present(json!({
            "skinHullId":"new_skin","baseHullId":"a","hullName":"New Skin","maxSpeed":180,"descriptionId":"a"
        })))]),
    }).unwrap();
    assert!(
        prepared
            .snapshot
            .base_versions
            .iter()
            .any(|version| version.path.ends_with("a.ship"))
    );
    let payload = file_formats::joint_submission(JointEditSubmission {
        documents: Default::default(),
        csv_columns: Default::default(),
        base_versions: prepared.snapshot.base_versions.clone(),
        snapshot: prepared.snapshot,
        values: prepared.values,
        json_write: Default::default(),
        create_overrides: Vec::new(),
    });
    let saved = submit(&payload).unwrap();
    assert_eq!(saved.changes.len(), 1);
    let next = query_joint_edit(&root).unwrap();
    assert_eq!(
        next.hull.as_ref().unwrap().fields["max speed"]
            .last()
            .unwrap()
            .path,
        "maxSpeed"
    );
    assert!(dir.join("data/hulls/skins/new_skin.skin").exists());
    cleanup(dir, &root);
}

#[test]
fn weapon_projection_icons_and_source() {
    let (dir, root) = fixture();
    fs::create_dir_all(dir.join("data/config")).unwrap();
    write_utf8_no_bom(&dir.join("data/config/settings.json"), r#"{"graphics":{"ui":{"icon_kinetic":"graphics/kinetic.png","icon_energy":"graphics/energy.png"}}}"#).unwrap();
    let weapon_root = JointEditRoot {
        kind: JointEditKind::Weapon,
        id: "weapon".into(),
        ..root.clone()
    };
    let baseline = query_joint_edit(&weapon_root).unwrap();
    let spec_key = baseline.bindings["spec"].clone();
    let csv_key = baseline.bindings["csv"].clone();
    let draft = BTreeMap::from([
        (
            spec_key,
            JointValue::Present(
                json!({"id":"weapon","specClass":"projectile","projectileSpecId":"missing","descriptionId":"ignored"}),
            ),
        ),
        (
            csv_key.clone(),
            JointValue::Present(json!({"id":"weapon","type":"KINETIC"})),
        ),
    ]);
    let projected = services::query_joint_edit_request(&JointEditQuery {
        replace_paths: Vec::new(),
        catalog: None,
        catalog_source: None,
        root: weapon_root,
        row_key: None,
        values: Some(draft),
        new_sources: Vec::new(),
    })
    .unwrap();
    let csv = projected
        .records
        .iter()
        .find(|record| record.key == csv_key)
        .unwrap();
    assert_eq!(
        csv.resource_refs["damageIcon"].rel_path,
        "graphics/kinetic.png"
    );
    assert_eq!(csv.resource_refs["damageIcon"].source, ResourceSource::Mod);
    assert!(
        projected
            .reference_settings
            .versions
            .iter()
            .any(|version| version.path.ends_with("settings.json"))
    );
    let description = projected
        .records
        .iter()
        .find(|record| record.key == projected.bindings["description"])
        .unwrap();
    assert!(matches!(&description.value,JointValue::Present(data) if data["text1"]=="Weapon text"));
    let projectile = projected
        .records
        .iter()
        .find(|record| record.key == projected.bindings["projectile"])
        .unwrap();
    assert_eq!(projectile.value, JointValue::Missing);
    cleanup(dir, &root);
}

#[test]
fn loaded_missile_resource_versions() {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    fs::create_dir_all(dir.join("data/weapons/proj")).unwrap();
    write_utf8_no_bom(&dir.join("data/weapons/proj/rocket.proj"),r#"{"id":"rocket","specClass":"missile","sprite":"graphics/rocket.png","size":[12,24],"center":[6,12]}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/weapons/weapon.wpn"),r#"{"id":"weapon","specClass":"projectile","type":"MISSILE","size":"SMALL","projectileSpecId":"rocket","renderHints":["RENDER_LOADED_MISSILES"]}"#).unwrap();
    let mut trace = PerformanceTrace::new("joint.missile.resource");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        kind: JointEditKind::Weapon,
        id: "weapon".into(),
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    let record = snapshot
        .records
        .iter()
        .find(|record| record.key == snapshot.bindings["projectile"])
        .unwrap();
    assert_eq!(
        record.resource_refs["sprite"].rel_path,
        "graphics/rocket.png"
    );
    assert_eq!(
        record.resource_refs["sprite"].owner_kind,
        ResourceOwnerKind::from(EntityKind::Projectile)
    );
    cleanup(dir, &root);
}

#[test]
fn one_receipt_saves_and_replays() {
    let (dir, root) = fixture();
    let mut input = payload(query_joint_edit(&root).unwrap());
    for record in &input.snapshot.records {
        if let JointValue::Present(mut value) = record.value.clone() {
            match &record.target {
                JointRecordTarget::Spec { target } if target.kind == EntityKind::Ship => {
                    value["hullName"] = json!("Updated")
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                } => value["name"] = json!("Updated"),
                JointRecordTarget::Csv {
                    table: CsvTableKey::Descriptions,
                    identity,
                    ..
                } if identity["id"] == "a" => value["text1"] = json!("Updated text"),
                _ => continue,
            }
            input
                .values
                .insert(record.key.clone(), JointValue::Present(value));
        }
    }
    let result = submit(&input).unwrap();
    assert_eq!(result.changes.len(), 3);
    assert_eq!(result.history.undo_stack.len(), 1);
    let csv = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(csv.header, vec!["name", "id", "tags", "custom"]);
    assert!(csv.rows[0].is_comment);
    assert_eq!(csv.rows[1].data["custom"], "007");
    assert_eq!(csv.rows[2].data["name"], "Other");
    let undo = write_transactions::replay(
        &root.session_id,
        &root.mod_root,
        FileChangeReplayDirection::Undo,
        result.history.undo_stack[0].id,
        result.history.revision,
    )
    .unwrap();
    assert_eq!(undo.changes.len(), 3);
    assert_eq!(
        read_csv_data(&dir.join("data/strings/descriptions.csv"))
            .unwrap()
            .rows[0]
            .data["text1"],
        "Original"
    );
    cleanup(dir, &root);
}

#[test]
fn prepare_reports_field_conflicts() {
    let (dir, root) = fixture();
    let baseline = query_joint_edit(&root).unwrap();
    let record=baseline.records.iter().find(|record|matches!(&record.target,JointRecordTarget::Spec {target} if target.kind==EntityKind::Ship)).unwrap();
    let mut edited = match &record.value {
        JointValue::Present(value) => value.clone(),
        _ => panic!("ship exists"),
    };
    edited["custom"]["a"] = json!(4);
    edited["hullName"] = json!("Draft");
    let mut disk = edited.clone();
    disk["custom"]["a"] = json!(1);
    disk["custom"]["b"] = json!(9);
    disk["hullName"] = json!("Disk");
    write_utf8_no_bom(&dir.join("data/hulls/a.ship"), &disk.to_string()).unwrap();
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline: baseline.clone(),
        values: BTreeMap::from([(record.key.clone(), JointValue::Present(edited))]),
    })
    .unwrap();
    assert_eq!(prepared.conflicts.len(), 1);
    assert_eq!(prepared.conflicts[0].path, vec!["hullName"]);
    assert!(
        matches!(&prepared.values[&record.key],JointValue::Present(value) if value["custom"]==json!({"a":4,"b":9}))
    );
    assert_eq!(
        submit(&payload(baseline)).unwrap_err().code(),
        "write.version_conflict"
    );
    cleanup(dir, &root);
}
#[test]
fn ui_and_engine_resource_versions() {
    let (dir, root) = fixture();
    fs::create_dir_all(dir.join("data/config")).unwrap();
    write_utf8_no_bom(&dir.join("data/config/settings.json"), r#"{"graphics":{"ui":{"checkmark":"graphics/check.png","checkmark_locked":"graphics/locked.png"}}}"#).unwrap();
    write_utf8_no_bom(
        &dir.join("data/config/engine_styles.json"),
        r#"{"HIGH_TECH":{"engineColor":[100,165,255,255]}}"#,
    )
    .unwrap();
    let snapshot = query_joint_edit(&root).unwrap();
    let engines = resources::query_engine_render_assets(&root.session_id, &[]).unwrap();
    assert_eq!(
        snapshot.reference_settings.resources["checkmark"].rel_path,
        "graphics/check.png"
    );
    assert_eq!(
        engines.resources["graphics/fx/engineglow32.png"].source,
        ResourceSource::Mod
    );
    assert_eq!(
        engines.styles["HIGH_TECH"]["engineColor"],
        json!([100, 165, 255, 255])
    );
    assert_eq!(snapshot.reference_settings.versions.len(), 1);
    assert_eq!(engines.versions.len(), 1);
    cleanup(dir, &root);
}

#[test]
fn hullmod_catalog_ui_icons() {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("joint_hullmod_catalog");
    let core = game.join("starsector-core");
    for path in [
        core.join("data/config"),
        core.join("data/hullmods"),
        dir.join("data/config"),
        dir.join("data/hullmods"),
    ] {
        fs::create_dir_all(path).unwrap();
    }
    write_utf8_no_bom(&core.join("data/config/settings.json"), r#"{"graphics":{"ui":{"sortIcon":"graphics/core-sort.png","ui_border1b_e":"graphics/core-edge.png"}}}"#).unwrap();
    write_utf8_no_bom(&dir.join("data/config/settings.json"), r#"{"graphics":{"ui":{"sortIcon":"graphics/mod-sort.png","ui_border1b_w":"graphics/mod-edge.png"}}}"#).unwrap();
    write_utf8_no_bom(
        &core.join("data/hullmods/hull_mods.csv"),
        "id,name,sprite\nshared,Core shared,graphics/shared.png\ncore,Core generic,\n",
    )
    .unwrap();
    write_utf8_no_bom(&dir.join("data/hullmods/hull_mods.csv"), "id,name,sprite,desc,hidden\nshared,Mod generic,,Params %s,FALSE\nexplicit,Explicit,graphics/explicit.png,Static,TRUE\n").unwrap();
    let mut trace = PerformanceTrace::new("joint.hullmod.resources");
    let manifest = project::open_project_session_traced(&dir, Some(&game), &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let result =
        services::query_variant_catalog(&root, JointVariantCatalogKind::Hullmods, None).unwrap();
    assert_eq!(result.catalog.entries.len(), 3);
    let shared = result
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "shared")
        .unwrap();
    assert_eq!(shared.label, "Mod generic");
    assert_eq!(shared.resource_refs["icon"].source, ResourceSource::Mod);
    assert_eq!(
        shared.resource_refs["icon"].rel_path,
        "graphics/hullmods/generic_mod.png"
    );
    assert_eq!(shared.data["desc"], "Params %s");
    let generic = result
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "core")
        .unwrap();
    assert_eq!(generic.resource_refs["icon"].source, ResourceSource::Core);
    assert_eq!(generic.resource_refs["icon"].owner_id, "core");
    assert_eq!(
        generic.resource_refs["icon"].rel_path,
        "graphics/hullmods/generic_mod.png"
    );
    let explicit = result
        .catalog
        .entries
        .iter()
        .find(|entry| entry.id == "explicit")
        .unwrap();
    assert_eq!(
        explicit.resource_refs["icon"].rel_path,
        "graphics/explicit.png"
    );
    assert_eq!(explicit.data["hidden"], "TRUE");
    assert_eq!(
        result.reference_settings.resources["sortIcon"].source,
        ResourceSource::Mod
    );
    assert_eq!(
        result.reference_settings.resources["ui_border1b_e"].source,
        ResourceSource::Core
    );
    assert_eq!(
        result.reference_settings.resources["ui_border1b_w"].source,
        ResourceSource::Mod
    );
    assert_eq!(result.reference_settings.versions.len(), 2);
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn rename_keeps_csv_field_edits() {
    let (dir, root) = fixture();
    let mut input = payload(query_joint_edit(&root).unwrap());
    for record in &input.snapshot.records {
        if let JointValue::Present(mut value) = record.value.clone() {
            match &record.target {
                JointRecordTarget::Spec { target } if target.kind == EntityKind::Ship => {
                    value["hullId"] = json!("A")
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                } => value["name"] = json!("Renamed"),
                JointRecordTarget::Csv {
                    table: CsvTableKey::Descriptions,
                    identity,
                    ..
                } if identity["id"] == "a" => value["text1"] = json!("Edited description"),
                _ => continue,
            }
            input
                .values
                .insert(record.key.clone(), JointValue::Present(value));
        }
    }
    csv_writes::take_render_counts();
    let saved = submit(&input).unwrap();
    assert_eq!(
        csv_writes::take_render_counts(),
        BTreeMap::from([(CsvTableKey::Ships, 1), (CsvTableKey::Descriptions, 1)])
    );
    assert_eq!(saved.content.unwrap().value.root.id, "A");
    let rows = read_csv_data(&dir.join("data/hulls/ship_data.csv"))
        .unwrap()
        .rows;
    assert_eq!(rows[1].data["id"], "A");
    assert_eq!(rows[1].data["name"], "Renamed");
    let descriptions = read_csv_data(&dir.join("data/strings/descriptions.csv")).unwrap();
    assert_eq!(descriptions.rows[0].data["id"], "A");
    assert_eq!(descriptions.rows[0].data["text1"], "Edited description");
    assert_eq!(descriptions.rows[0].data["notes"], "007");
    assert!(dir.join("data/hulls/A.ship").exists());
    cleanup(dir, &root);
}

#[test]
fn late_change_rejects_confirmed_write() {
    let (dir, root) = fixture();
    let baseline = query_joint_edit(&root).unwrap();
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline: baseline.clone(),
        values: payload(baseline).values,
    })
    .unwrap();
    let mut input = payload(prepared.snapshot);
    let spec=input.snapshot.records.iter().find(|record|matches!(&record.target,JointRecordTarget::Spec {target} if target.kind==EntityKind::Ship)).unwrap();
    let key = spec.key.clone();
    if let JointValue::Present(value) = input.values.get_mut(&key).unwrap() {
        value["hullName"] = json!("Draft");
    }
    services::prepare_joint_save(
        &mut input,
        &[file_formats::replace_edit(
            vec![key, "value".into(), "hullName".into()],
            &(json!("Draft")),
        )],
        &[],
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/strings/descriptions.csv"),
        "id,type,text1,notes\na,SHIP,Later,007\n",
    )
    .unwrap();
    assert_eq!(submit(&input).unwrap_err().code(), "write.version_conflict");
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/hulls/a.ship")).unwrap()["hullName"],
        "Ship"
    );
    assert!(
        query_file_history(&root.session_id, &root.mod_root)
            .unwrap()
            .undo_stack
            .is_empty()
    );
    cleanup(dir, &root);
}

#[test]
fn queued_joint_changes_follow_consecutive_renames_and_preserve_current_fields() {
    let (dir, root) = fixture();
    let snapshot = query_joint_edit(&root).unwrap();
    let spec = snapshot.bindings["spec"].clone();
    let csv = snapshot.bindings["csv"].clone();
    let mut queued = payload(snapshot.clone());
    let edits = vec![
        file_formats::replace_edit(
            vec![spec, "value".into(), "hullName".into()],
            &(json!("Queued")),
        ),
        file_formats::replace_edit(vec![csv, "value".into(), "name".into()], &(json!("Queued"))),
    ];
    let mut identities = Vec::new();
    let mut latest = snapshot;
    for id in ["renamed", "final"] {
        let mut request = payload(latest);
        let key = request.snapshot.bindings["spec"].clone();
        let JointValue::Present(data) = request.values.get_mut(&key).unwrap() else {
            unreachable!()
        };
        data["hullId"] = json!(id);
        data["custom"]["a"] = json!(7);
        request
            .base_versions
            .push(io::file_version(&dir.join(format!("data/hulls/{id}.ship"))).unwrap());
        let result = submit(&request).unwrap();
        identities.extend(result.identity_changes);
        latest = result.content.unwrap().value;
    }
    let _lease = project_sync::prepare_versions(
        &root.mod_root,
        &mut queued.base_versions,
        &latest.base_versions,
        &identities,
    )
    .unwrap();
    services::prepare_joint_save(&mut queued, &edits, &identities).unwrap();
    assert_eq!(queued.snapshot.root.id, "final");
    let result = submit(&queued).unwrap();
    let saved = file_formats::read_json_value(&dir.join("data/hulls/final.ship")).unwrap();
    assert_eq!(saved["hullId"], "final");
    assert_eq!(saved["hullName"], "Queued");
    assert_eq!(saved["custom"]["a"], 7);
    let rows = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    let row = rows
        .rows
        .iter()
        .find(|row| row.data["id"] == "final")
        .unwrap();
    assert_eq!(row.data["name"], "Queued");
    assert_eq!(result.changes.len(), 2);
    cleanup(dir, &root);
}

#[test]
fn core_override_keeps_original() {
    let dir = project_workspace("joint_core_mod");
    let game = project_workspace("joint_core_game");
    fs::create_dir_all(&dir).unwrap();
    let core = game.join("starsector-core");
    for relative in [
        "data/hulls",
        "data/weapons",
        "data/weapons/proj",
        "data/variants",
        "data/hulls/skins",
        "data/strings",
    ] {
        fs::create_dir_all(core.join(relative)).unwrap();
    }
    write_utf8_no_bom(
        &core.join("data/hulls/ship_data.csv"),
        "id,name,custom\nbase,Core,007\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/hulls/base.ship"),
        r#"{"hullId":"base","hullName":"Core","custom":{"keep":1}}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/strings/descriptions.csv"),
        "id,type,text1\nbase,SHIP,Core text\n",
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("joint.core");
    let manifest = project::open_project_session_traced(&dir, Some(&game), &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Ship,
        id: "base".into(),
    };
    let mut input = payload(query_joint_edit(&root).unwrap());
    assert!(
        input
            .snapshot
            .records
            .iter()
            .filter(|record| matches!(record.value, JointValue::Present(_)))
            .all(|record| record.source.as_ref().unwrap().source == ResourceSource::Core)
    );
    input.create_overrides = input
        .snapshot
        .records
        .iter()
        .filter(|record| {
            record
                .source
                .as_ref()
                .is_some_and(|source| source.source == ResourceSource::Core)
        })
        .map(|record| record.key.clone())
        .collect();
    services::prepare_joint_save(&mut input, &[], &[]).unwrap();
    for relative in [
        "data/hulls/base.ship",
        "data/hulls/ship_data.csv",
        "data/strings/descriptions.csv",
    ] {
        let path = core.join(relative);
        let original = fs::read(&path).unwrap();
        let mut changed = original.clone();
        changed.push(b'\n');
        for replacement in [Some(changed), None] {
            if let Some(bytes) = replacement {
                fs::write(&path, bytes).unwrap();
            } else {
                fs::remove_file(&path).unwrap();
            }
            let error = submit(&input).unwrap_err();
            assert_eq!(error.code(), "write.version_conflict", "{relative}");
            assert!(
                query_file_history(&root.session_id, &root.mod_root)
                    .unwrap()
                    .undo_stack
                    .is_empty()
            );
            assert!(!dir.join("data/hulls/base.ship").exists());
            fs::write(&path, &original).unwrap();
        }
        #[cfg(windows)]
        {
            let held = OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&path)
                .unwrap();
            let error = submit(&input).unwrap_err();
            drop(held);
            assert_eq!(error.code(), "io.unexpected");
            assert_eq!(
                Path::new(error.location().unwrap().path.as_ref().unwrap())
                    .canonicalize()
                    .unwrap(),
                path.canonicalize().unwrap()
            );
            assert!(!dir.join("data/hulls/base.ship").exists());
        }
    }
    let copied = submit(&input).unwrap();
    assert_eq!(copied.changes.len(), 3);
    assert_eq!(copied.key_map.len(), 2);
    let copied_ship = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(copied_ship.rows.len(), 1);
    assert_eq!(copied_ship.rows[0].data["id"], "base");
    assert_eq!(copied_ship.rows[0].data["name"], "Core");
    assert_eq!(copied_ship.rows[0].data["custom"], "007");
    let copied_text = read_csv_data(&dir.join("data/strings/descriptions.csv")).unwrap();
    assert_eq!(copied_text.rows[0].data["id"], "base");
    assert_eq!(copied_text.rows[0].data["type"], "SHIP");
    assert_eq!(copied_text.rows[0].data["text1"], "Core text");
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/hulls/base.ship")).unwrap()["hullName"],
        "Core"
    );
    input = payload(copied.content.unwrap().value);
    for record in &input.snapshot.records {
        if let JointValue::Present(mut value) = record.value.clone() {
            match &record.target {
                JointRecordTarget::Spec { target } if target.kind == EntityKind::Ship => {
                    value["hullName"] = json!("Override")
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                } => value["name"] = json!("Override"),
                JointRecordTarget::Csv {
                    table: CsvTableKey::Descriptions,
                    ..
                } => value["text1"] = json!("Override text"),
                _ => continue,
            }
            input
                .values
                .insert(record.key.clone(), JointValue::Present(value));
        }
    }
    let prepared = prepare_joint_edit(&JointEditDraft {
        replace_paths: Vec::new(),
        baseline: input.snapshot.clone(),
        values: input.values.clone(),
    })
    .unwrap();
    assert!(prepared.conflicts.is_empty());
    let result = submit(&input).unwrap();
    assert_eq!(result.changes.len(), 3);
    assert_eq!(result.key_map.len(), 0);
    assert_eq!(
        file_formats::read_json_value(&core.join("data/hulls/base.ship")).unwrap()["hullName"],
        "Core"
    );
    assert_eq!(
        read_csv_data(&dir.join("data/hulls/ship_data.csv"))
            .unwrap()
            .header,
        vec!["id", "name", "custom"]
    );
    let refreshed = result.content.unwrap().value;
    assert!(
        refreshed
            .records
            .iter()
            .filter(|record| matches!(record.value, JointValue::Present(_)))
            .all(|record| record.source.as_ref().unwrap().source == ResourceSource::Mod)
    );
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn partial_joint_csv_override_retains_sources_sharing_the_same_table() {
    let dir = project_workspace("partial_joint_override");
    let game = project_workspace("joint_override_core");
    let core = game.join("starsector-core/data/hulls");
    fs::create_dir_all(&core).unwrap();
    fs::create_dir_all(dir.join("data/variants")).unwrap();
    fs::create_dir_all(dir.join("data/hulls")).unwrap();
    let initial = "id,name,custom\na,Core A,007\nb,Core B,002\n";
    fs::write(core.join("ship_data.csv"), initial).unwrap();
    for id in ["a", "b"] {
        fs::write(
            core.join(format!("{id}.ship")),
            json!({"hullId":id,"hullName":"Hull"}).to_string(),
        )
        .unwrap();
    }
    fs::write(
        dir.join("data/hulls/ship_data.csv"),
        "id,name,extra\nx,Local,existing\n",
    )
    .unwrap();
    fs::write(dir.join("data/variants/main.variant"),r#"{"variantId":"main","hullId":"a","modules":{"slot":"part"},"weaponGroups":[],"wings":[]}"#).unwrap();
    fs::write(
        dir.join("data/variants/part.variant"),
        r#"{"variantId":"part","hullId":"b","weaponGroups":[],"wings":[]}"#,
    )
    .unwrap();
    let manifest = project::open_project_session_traced(
        &dir,
        Some(&game),
        &mut PerformanceTrace::new("partial.override"),
    )
    .unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Variant,
        id: "main".into(),
    };
    let snapshot = query_joint_edit(&root).unwrap();
    let ship_key = |id: &str| {
        snapshot.records.iter().find(|record|matches!(&record.target, JointRecordTarget::Csv{table:CsvTableKey::Ships,identity,..} if identity["id"]==id)).unwrap().key.clone()
    };
    let first = ship_key("a");
    let sibling = ship_key("b");
    let mut input = payload(snapshot);
    input.create_overrides = vec![first.clone()];
    let JointValue::Present(data) = input.values.get_mut(&first).unwrap() else {
        panic!("Core row exists")
    };
    data["name"] = json!("New A");
    input.csv_columns.insert(first.clone(), vec!["name".into()]);
    services::prepare_joint_save(&mut input, &[], &[]).unwrap();
    assert_eq!(input.csv_columns[&first], ["name"]);
    let saved = submit(&input).unwrap();
    assert_eq!(saved.key_map.len(), 1);
    let saved = saved.content.unwrap().value;
    let local = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(local.rows.len(), 2);
    assert_eq!(local.rows[0].data["extra"], "existing");
    assert_eq!(local.rows[1].data["id"], "a");
    assert_eq!(local.rows[1].data["name"], "New A");
    assert_eq!(local.rows[1].data["custom"], "007");
    let current = query_joint_edit(&root).unwrap();
    for (key, origin) in [
        (&first, ResourceSource::Mod),
        (&sibling, ResourceSource::Core),
    ] {
        let actual = saved.records.iter().find(|r| r.key == *key).unwrap();
        let reloaded = current.records.iter().find(|r| r.key == *key).unwrap();
        assert_eq!(actual.value, reloaded.value);
        assert_eq!(actual.source.as_ref().unwrap().source, origin);
        assert_eq!(actual.source_version, reloaded.source_version);
        assert_eq!(actual.target, reloaded.target);
    }
    assert_eq!(
        fs::read_to_string(core.join("ship_data.csv")).unwrap(),
        initial
    );
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn skin_modules_and_shared_sources() {
    let (dir, root) = fixture();
    fs::create_dir_all(dir.join("data/hulls/skins")).unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/skins/skin.skin"),
        r#"{"skinHullId":"skin","baseHullId":"a"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/b.ship"),
        r#"{"hullId":"b","descriptionId":"a"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/variants/module.variant"),
        r#"{"variantId":"module","hullId":"a","weaponGroups":[],"wings":[]}"#,
    )
    .unwrap();
    write_utf8_no_bom(&dir.join("data/variants/var.variant"),r#"{"variantId":"var","hullId":"skin","modules":{"slot":"module"},"weaponGroups":[],"wings":[]}"#).unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("joint.skin");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        kind: JointEditKind::Variant,
        id: "var".into(),
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    assert!(snapshot.records.iter().any(|record|matches!(&record.target,JointRecordTarget::Spec {target} if target.kind==EntityKind::Skin && target.id=="skin")));
    assert!(snapshot.records.iter().any(|record|matches!(&record.target,JointRecordTarget::Spec {target} if target.kind==EntityKind::Variant && target.id=="module")));
    let shared=snapshot.records.iter().find(|record|matches!(&record.target,JointRecordTarget::Csv {table:CsvTableKey::Descriptions,identity,..} if identity["id"]=="a")).unwrap();
    assert_eq!(
        shared.referenced_by,
        vec![
            "Ship:a",
            "Ship:b",
            "Skin:skin",
            "Variant:module",
            "Variant:var",
            "Wing:wing"
        ]
    );
    cleanup(dir, &root);
}

#[test]
fn builtin_wings_and_single_user() {
    let (dir, root) = fixture();
    write_utf8_no_bom(
        &dir.join("data/hulls/a.ship"),
        r#"{"hullId":"a","builtInWings":["wing"]}"#,
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("joint.builtin");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    assert!(snapshot.records.iter().any(|record| matches!(
        &record.target,
        JointRecordTarget::Csv {
            table: CsvTableKey::Wings,
            ..
        }
    )));
    assert!(snapshot.records.iter().any(|record| matches!(&record.target, JointRecordTarget::Spec { target } if target.kind == EntityKind::Variant && target.id == "var")));
    let hull = snapshot.records.iter().find(|record| matches!(&record.target, JointRecordTarget::Spec { target } if target.kind == EntityKind::Ship)).unwrap();
    assert_eq!(
        hull.referenced_by,
        vec!["Ship:a", "Variant:var", "Wing:wing"]
    );
    for (kind, id) in [
        (JointEditKind::Ship, "a"),
        (JointEditKind::Wing, "wing"),
        (JointEditKind::Variant, "var"),
    ] {
        let graph = query_joint_edit(&JointEditRoot {
            kind,
            id: id.into(),
            ..root.clone()
        })
        .unwrap();
        let variant = graph.records.iter().find(|record| matches!(&record.target, JointRecordTarget::Spec { target } if target.kind == EntityKind::Variant && target.id == "var")).unwrap();
        assert!(graph.variants.contains_key(&variant.key));
    }
    cleanup(dir, &root);
}

#[test]
fn core_system_uses_actual_source() {
    let (dir, root) = fixture();
    let game = project_workspace("joint_system_core");
    let core = game.join("starsector-core");
    fs::create_dir_all(core.join("data/shipsystems/nested")).unwrap();
    write_utf8_no_bom(
        &core.join("data/shipsystems/nested/actual.system"),
        r#"{"id":"drive","name":"Core drive","type":"STATS"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/shipsystems/ship_systems.csv"),
        "id,name\ndrive,Drive\n",
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/a.ship"),
        r#"{"hullId":"a","shipSystemId":"drive"}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/hulls/ship_data.csv"),
        "id,name,system id\na,Ship,drive\n",
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("joint.system");
    let manifest = project::open_project_session_traced(&dir, Some(&game), &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let mut input = payload(query_joint_edit(&root).unwrap());
    let record = input.snapshot.records.iter().find(|record| matches!(&record.target, JointRecordTarget::Spec { target } if target.kind == EntityKind::System)).unwrap();
    assert_eq!(record.source.as_ref().unwrap().source, ResourceSource::Core);
    assert_eq!(
        record.source.as_ref().unwrap().rel_path,
        "data/shipsystems/nested/actual.system"
    );
    if let JointValue::Present(value) = input.values.get_mut(&record.key).unwrap() {
        value["name"] = json!("Mod drive");
    }
    let saved = submit(&input).unwrap();
    assert_eq!(saved.changes.len(), 1);
    assert_eq!(
        file_formats::read_json_value(&dir.join("data/shipsystems/drive.system")).unwrap()["name"],
        "Mod drive"
    );
    assert_eq!(
        file_formats::read_json_value(&core.join("data/shipsystems/nested/actual.system")).unwrap()
            ["name"],
        "Core drive"
    );
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn missing_columns_keep_comments() {
    let (dir, root) = fixture();
    write_utf8_no_bom(
        &dir.join("data/hulls/ship_data.csv"),
        "id,name,custom,custom2\n#disabled,Disabled,keep,007\na,Ship,a,b\nb,Other,c,d\n",
    )
    .unwrap();
    let mut input = payload(query_joint_edit(&root).unwrap());
    let record = input
        .snapshot
        .records
        .iter()
        .find(|record| {
            matches!(
                &record.target,
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                }
            )
        })
        .unwrap();
    let key = record.key.clone();
    input.values.retain(|entry, _| *entry == key);
    if let JointValue::Present(value) = input.values.get_mut(&key).unwrap() {
        value["hitpoints"] = json!("999");
        value["name"] = json!("#Literal");
    }
    csv_writes::take_render_counts();
    let result = submit(&input).unwrap();
    assert_eq!(
        csv_writes::take_render_counts(),
        BTreeMap::from([(CsvTableKey::Ships, 1)])
    );
    let csv = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(csv.header, ["id", "name", "custom", "custom2", "hitpoints"]);
    assert!(csv.rows[0].is_comment);
    assert_eq!(csv.rows[0].data["custom2"], "007");
    assert_eq!(csv.rows[1].data["hitpoints"], "999");
    assert!(!csv.rows[1].is_comment);
    assert_eq!(csv.rows[1].data["name"], "#Literal");
    assert_eq!(csv.rows[2].data["name"], "Other");
    write_transactions::replay(
        &root.session_id,
        &root.mod_root,
        FileChangeReplayDirection::Undo,
        result.history.undo_stack[0].id,
        result.history.revision,
    )
    .unwrap();
    assert_eq!(
        read_csv_data(&dir.join("data/hulls/ship_data.csv"))
            .unwrap()
            .header,
        ["id", "name", "custom", "custom2"]
    );
    cleanup(dir, &root);
}

#[test]
fn csv_identity_and_draft_system() {
    let (dir, root) = fixture();
    fs::create_dir_all(dir.join("data/shipsystems")).unwrap();
    for id in ["one", "two"] {
        write_utf8_no_bom(
            &dir.join(format!("data/shipsystems/{id}.system")),
            &json!({"id":id,"type":"STATS"}).to_string(),
        )
        .unwrap();
    }
    write_utf8_no_bom(
        &dir.join("data/hulls/ship_data.csv"),
        "id,name,system id\na,Ship,one\n",
    )
    .unwrap();
    release_project_session(&root.session_id).unwrap();
    let mut trace = PerformanceTrace::new("joint.content");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let baseline = query_joint_edit(&root).unwrap();
    let row = baseline
        .records
        .iter()
        .find(|record| {
            matches!(
                &record.target,
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                }
            )
        })
        .unwrap();
    let JointRecordTarget::Csv { row_key, .. } = &row.target else {
        unreachable!()
    };
    let mut query = JointEditQuery {
        replace_paths: Vec::new(),
        catalog: None,
        catalog_source: None,
        root: JointEditRoot {
            id: "unsaved-id".into(),
            ..root.clone()
        },
        row_key: Some(row_key.clone()),
        values: None,
        new_sources: Vec::new(),
    };
    assert_eq!(
        services::query_joint_edit_request(&query).unwrap().root.id,
        "a"
    );
    let JointValue::Present(mut edited) = row.value.clone() else {
        unreachable!()
    };
    edited["system id"] = json!("two");
    query.values = Some(BTreeMap::from([(
        row.key.clone(),
        JointValue::Present(edited),
    )]));
    let projection = services::query_joint_edit_request(&query).unwrap();
    assert!(projection.records.iter().any(|record| matches!(&record.target, JointRecordTarget::Spec{target} if target.kind==EntityKind::System && target.id=="two")));
    assert!(!projection.records.iter().any(|record| matches!(&record.target, JointRecordTarget::Spec{target} if target.kind==EntityKind::System && target.id=="one")));
    assert_eq!(
        read_csv_data(&dir.join("data/hulls/ship_data.csv"))
            .unwrap()
            .rows[0]
            .data["system id"],
        "one"
    );
    cleanup(dir, &root);
}

#[test]
fn missing_ship_uses_construction() {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    fs::remove_file(dir.join("data/hulls/a.ship")).unwrap();
    let mut trace = PerformanceTrace::new("joint.missing");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["spec"].clone();
    assert_eq!(
        snapshot
            .records
            .iter()
            .find(|record| record.key == key)
            .unwrap()
            .value,
        JointValue::Missing
    );
    let mut input = payload(snapshot);
    input.values = BTreeMap::from([(
        key,
        JointValue::Present(json!({"hullId":"a","hullSize":"DESTROYER"})),
    )]);
    let result = submit(&input).unwrap();
    let data = file_formats::read_json_value(&dir.join("data/hulls/a.ship")).unwrap();
    assert_eq!(data["hullSize"], "DESTROYER");
    assert!(data["weaponSlots"].is_array());
    assert_eq!(result.changes.len(), 1);
    cleanup(dir, &root);
}

#[test]
fn missing_weapon_uses_construction() {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    fs::remove_file(dir.join("data/weapons/weapon.wpn")).unwrap();
    let mut trace = PerformanceTrace::new("joint.weapon.missing");
    let manifest = project::open_project_session_traced(&dir, None, &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        kind: JointEditKind::Weapon,
        id: "weapon".into(),
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    let key = snapshot.bindings["spec"].clone();
    let mut input = payload(snapshot);
    input.values = BTreeMap::from([(
        key,
        JointValue::Present(json!({"id":"weapon","specClass":"beam","custom":"kept"})),
    )]);
    let result = submit(&input).unwrap();
    let data = file_formats::read_json_value(&dir.join("data/weapons/weapon.wpn")).unwrap();
    assert_eq!(data["textureType"], "SMOOTH");
    assert_eq!(data["custom"], "kept");
    assert!(data["turretOffsets"].is_array());
    assert_eq!(result.changes.len(), 1);
    cleanup(dir, &root);
}

#[test]
fn core_pulse_requires_legal_override() {
    for spec_class in [WeaponSpecClass::Projectile, WeaponSpecClass::Beam] {
        let dir = project_workspace("joint_pulse_mod");
        let game = project_workspace("joint_pulse_game");
        let core = game.join("starsector-core");
        fs::create_dir_all(core.join("data/weapons")).unwrap();
        fs::create_dir_all(core.join("data/strings")).unwrap();
        let original = r#"{"id":"pulse","specClass":"pulse","custom":{"keep":1}}"#;
        write_utf8_no_bom(&core.join("data/weapons/pulse.wpn"), original).unwrap();
        write_utf8_no_bom(
            &core.join("data/weapons/weapon_data.csv"),
            "id,name\npulse,Core pulse\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &core.join("data/strings/descriptions.csv"),
            "id,type,text1\npulse,WEAPON,Core description\n",
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("joint.pulse");
        let manifest = project::open_project_session_traced(&dir, Some(&game), &mut trace).unwrap();
        let root = JointEditRoot {
            session_id: manifest.session_id,
            mod_root: manifest.mod_root,
            kind: JointEditKind::Weapon,
            id: "pulse".into(),
        };
        let snapshot = query_joint_edit(&root).unwrap();
        let mut input = payload(snapshot);
        input.create_overrides = input
            .snapshot
            .records
            .iter()
            .filter(|record| {
                record
                    .source
                    .as_ref()
                    .is_some_and(|source| source.source == ResourceSource::Core)
            })
            .map(|record| record.key.clone())
            .collect();
        let error = submit(&input).unwrap_err();
        assert_eq!(error.code(), "spec.weapon_class_unsupported");
        assert!(!dir.join("data/weapons/pulse.wpn").exists());
        let key = input.snapshot.bindings["spec"].clone();
        let JointValue::Present(mut data) = input.values[&key].clone() else {
            unreachable!()
        };
        let template =
            entity_construction::create_associated_spec(&AssociatedSpecCreateParams::Weapon {
                id: "pulse".into(),
                spec_class,
            });
        for (field, value) in template.as_object().unwrap() {
            data.as_object_mut()
                .unwrap()
                .entry(field.clone())
                .or_insert_with(|| value.clone());
        }
        data["specClass"] = template["specClass"].clone();
        input.values.insert(key, JointValue::Present(data));
        let receipt = submit(&input).unwrap();
        assert_eq!(receipt.changes.len(), 3);
        let saved = file_formats::read_json_value(&dir.join("data/weapons/pulse.wpn")).unwrap();
        assert_eq!(saved["specClass"], template["specClass"]);
        assert_eq!(saved["custom"]["keep"], 1);
        assert_eq!(
            fs::read_to_string(core.join("data/weapons/pulse.wpn")).unwrap(),
            original
        );
        cleanup(dir, &root);
        game.close().unwrap();
    }
}

#[test]
fn core_header_and_sensor_sources() {
    let (dir, root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("joint_reference_core");
    let core = game.join("starsector-core");
    fs::create_dir_all(core.join("data/config")).unwrap();
    fs::create_dir_all(core.join("data/hulls")).unwrap();
    fs::create_dir_all(dir.join("data/config")).unwrap();
    write_utf8_no_bom(
        &core.join("data/config/settings.json"),
        r#"{"baseSensorFrigate":30,"baseSensorDestroyer":60,"unrelated":99,"graphics":{"ui":{"toggle20_on":"graphics/core-on.png","toggle20_off":"graphics/core-off.png","ui_border1_top_left":"graphics/core-frame.png"}}}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &dir.join("data/config/settings.json"),
        r#"{"baseSensorFrigate":42,"graphics":{"ui":{"toggle20_on":"graphics/mod-on.png","ui_border1_top_right":"graphics/mod-frame.png"}}}"#,
    )
    .unwrap();
    write_utf8_no_bom(
        &core.join("data/hulls/ship_data.csv"),
        "id,hitpoints,name,tags\ncore,100,Core,\n",
    )
    .unwrap();
    let mut trace = PerformanceTrace::new("joint.reference");
    let manifest = project::open_project_session_traced(&dir, Some(&game), &mut trace).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        ..root
    };
    let snapshot = query_joint_edit(&root).unwrap();
    assert_eq!(snapshot.reference_settings.values["baseSensorFrigate"], 42);
    assert_eq!(
        snapshot.reference_settings.values["baseSensorDestroyer"],
        60
    );
    assert!(!snapshot.reference_settings.values.contains_key("unrelated"));
    assert_eq!(snapshot.reference_settings.versions.len(), 2);
    assert_eq!(
        snapshot.reference_settings.resources["toggle20_on"].source,
        ResourceSource::Mod
    );
    assert_eq!(
        snapshot.reference_settings.resources["toggle20_on"].rel_path,
        "graphics/mod-on.png"
    );
    assert_eq!(
        snapshot.reference_settings.resources["toggle20_off"].source,
        ResourceSource::Core
    );
    assert_eq!(
        snapshot
            .reference_settings
            .resources
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "toggle20_off",
            "toggle20_on",
            "ui_border1_top_left",
            "ui_border1_top_right"
        ]
    );
    assert_eq!(
        snapshot.reference_settings.resources["ui_border1_top_left"].source,
        ResourceSource::Core
    );
    assert_eq!(
        snapshot.reference_settings.resources["ui_border1_top_right"].source,
        ResourceSource::Mod
    );
    let key = snapshot.bindings["csv"].clone();
    let mut input = payload(snapshot);
    input.values.retain(|entry, _| entry == &key);
    if let JointValue::Present(data) = input.values.get_mut(&key).unwrap() {
        data["hitpoints"] = json!("200");
    }
    submit(&input).unwrap();
    let csv = read_csv_data(&dir.join("data/hulls/ship_data.csv")).unwrap();
    assert_eq!(csv.header, ["name", "id", "hitpoints", "tags", "custom"]);
    assert_eq!(csv.rows[1].data["custom"], "007");
    cleanup(dir, &root);
    game.close().unwrap();
}

#[test]
fn variant_catalog_core_repeated_reads() {
    let (dir, mut root) = fixture();
    release_project_session(&root.session_id).unwrap();
    let game = project_workspace("variant_catalog_core_reads");
    let core = game.join("starsector-core");
    for (relative, content) in [
        (
            "data/weapons/weapon_data.csv",
            "id,name\ncore_weapon,Core weapon\n",
        ),
        (
            "data/weapons/core_weapon.wpn",
            r#"{"id":"core_weapon","specClass":"beam","size":"MEDIUM"}"#,
        ),
        (
            "data/hulls/wing_data.csv",
            "id,variant,num\ncore_wing,core_variant,2\n",
        ),
        (
            "data/hulls/ship_data.csv",
            "id,name\ncore_ship,Core fighter\n",
        ),
        (
            "data/hulls/core_ship.ship",
            r#"{"hullId":"core_ship","hullSize":"FIGHTER","spriteName":"graphics/core.png"}"#,
        ),
        (
            "data/variants/core_variant.variant",
            r#"{"variantId":"core_variant","hullId":"core_ship","displayName":"Support","weaponGroups":[]}"#,
        ),
    ] {
        let path = core.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_utf8_no_bom(&path, content).unwrap();
    }
    let mut trace = PerformanceTrace::new("variant.catalog.fixture");
    root.session_id = project::open_project_session_traced(&dir, Some(&game), &mut trace)
        .unwrap()
        .session_id;
    root.kind = JointEditKind::Variant;
    root.id = "var".into();
    for (kind, core_id, mod_id) in [
        (JointVariantCatalogKind::Weapons, "core_weapon", "weapon"),
        (JointVariantCatalogKind::Wings, "core_wing", "wing"),
    ] {
        let initial = services::query_variant_catalog(&root, kind, None).unwrap();
        assert_eq!(initial.root, root);
        assert_eq!(initial.catalog.entries.len(), 2);
        for (id, source) in [
            (core_id, ResourceSource::Core),
            (mod_id, ResourceSource::Mod),
        ] {
            let entry = initial
                .catalog
                .entries
                .iter()
                .find(|entry| entry.id == id)
                .unwrap();
            assert_eq!(entry.source.source, source);
            assert_eq!(entry.spec_source.as_ref().unwrap().source, source);
            assert_eq!(
                entry.spec.is_some(),
                matches!(kind, JointVariantCatalogKind::Weapons)
            );
            assert_eq!(
                entry
                    .data
                    .get("variant")
                    .and_then(Value::as_str)
                    .is_some_and(|variant| initial.catalog.wing_previews.contains_key(variant)),
                matches!(kind, JointVariantCatalogKind::Wings)
            );
        }
        let expected = serde_json::to_vec(&initial).unwrap();
        for sample in 0..10 {
            let timer = trace.timer();
            let read = services::query_variant_catalog(&root, kind, None).unwrap();
            let bytes = serde_json::to_vec(&read).unwrap();
            assert_eq!(bytes, expected);
            println!(
                "CATALOG {:?} sample={} entries={} ms={} bytes={}",
                kind,
                sample,
                read.catalog.entries.len(),
                timer.elapsed_ms(),
                bytes.len()
            );
        }
    }
    cleanup(dir, &root);
    game.close().unwrap();
}
