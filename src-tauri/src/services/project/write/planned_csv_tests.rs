use super::stage;
use crate::io::FileChangeSetBuilder;
use crate::models::CsvTableKey;
use crate::services::project::open_reader_session;
use crate::services::project::session::{
    csv_tables, csv_writes::take_render_counts, lock_ready_session, session_handle,
};
use crate::services::project::test_support::project_workspace;
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

const WEAPON: &str = "data/weapons/weapon_data.csv";
const SHIP: &str = "data/hulls/ship_data.csv";
const WEAPONS: &str = concat!(
    "name,id,OPs,OPs,noDPSInTooltip,custom\r\n",
    "#atlas,atlas,invalid,invalid\r\n\r\n",
    "\"A,\r\nB\",atlas,004,\"6.0\",TRUE,\"original\",extra\r\n",
    "Other,other,2\n",
    "Legacy,legacy,1.5\r\n",
    "Twin,twice,1\r\nTwin2,twice,2\r\n",
    "Short,short"
);
const SHIPS: &str = "id,name,mass,shield type,hitpoints\ns,S,2,NONE,10\n";

fn fixture() -> (TestWorkspace, PathBuf, String) {
    let work = project_workspace("planned_csv");
    let root = work.join("mods/local");
    for (path, text) in [
        (WEAPON, WEAPONS),
        (SHIP, SHIPS),
        (
            "data/hulls/wing_data.csv",
            "id,variant,formation,num,role,role desc,refit\nprobe_wing,lost,CLAW,1,FIGHTER,,1\n",
        ),
        (
            "data/characters/skills/skill_data.csv",
            "name,id,order\nHidden,#hidden,2\n",
        ),
        (
            "data/strings/descriptions.csv",
            "id,type,text1\natlas,WEAPON,Item\nboth,SHIP,One\nboth,WEAPON,Two\n",
        ),
        ("data/campaign/sim_opponents.csv", "variant id\nopponent\n"),
    ] {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    fs::create_dir_all(work.join("starsector-core/data/weapons")).unwrap();
    fs::write(
        work.join("starsector-core").join(WEAPON),
        "id,name,OPs\nvanilla,Core,3\n",
    )
    .unwrap();
    let manifest = open_reader_session(&root, Some(&work)).unwrap();
    (work, root, manifest.session_id)
}

fn edit(kind: &str, id: &str, field: &str, expected: Value, value: Value) -> Value {
    let mut edit = json!({"operation":"set_field","kind":kind,"id":id,"field":field});
    edit["expected"] = expected;
    edit["value"] = value;
    edit
}

#[test]
fn stages_one_preserved_document_per_table_and_reports_in_request_order() {
    let (work, root, session) = fixture();
    let request = [
        edit("weapon", "atlas", "OPs", json!(6), json!(8)),
        edit("ship", "s", "hitpoints", json!("10"), json!(12)),
        edit("weapon", "other", "OPs", json!(2), json!("003")),
        edit(
            "weapon",
            "atlas",
            "noDPSInTooltip",
            json!(true),
            json!(false),
        ),
        edit("weapon", "short", "OPs", json!(""), json!(4)),
        edit(
            "weapon",
            "legacy",
            "name",
            json!("Legacy"),
            json!("#Saved, text"),
        ),
    ];
    let handle = session_handle(&session).unwrap();
    assert!(handle.ownership.is_none());
    {
        let mut active = lock_ready_session(&handle).unwrap();
        csv_tables::ensure_registered_table_rows(&mut active, CsvTableKey::Weapons).unwrap();
    }
    let original = lock_ready_session(&handle).unwrap().csv_tables["weapons"].clone();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    take_render_counts();
    let review = stage(&session, &request, &mut builder).unwrap();
    assert_eq!(review.len(), request.len());
    for ((operation, item), (before, after, path)) in request.iter().zip(&review).zip([
        ("6.0", "8", WEAPON),
        ("10", "12", SHIP),
        ("2", "003", WEAPON),
        ("TRUE", "false", WEAPON),
        ("", "4", WEAPON),
        ("Legacy", "#Saved, text", WEAPON),
    ]) {
        assert_eq!(
            *item,
            json!({"operation":"set_field","kind":operation["kind"],"id":operation["id"],
            "field":operation["field"],"before":before,"after":after,"path":path})
        );
    }
    assert_eq!(
        take_render_counts(),
        BTreeMap::from([(CsvTableKey::Weapons, 1), (CsvTableKey::Ships, 1)])
    );
    assert_eq!(builder.staged_changes().len(), 2);
    let expected = WEAPONS
        .replace("\"6.0\",TRUE", "8,false")
        .replace("other,2", "other,003")
        .replace("Short,short", "Short,short,,4")
        .replace("Legacy,legacy", "\"#Saved, text\",legacy");
    for (path, before, after) in [
        (WEAPON, WEAPONS, expected),
        (SHIP, SHIPS, SHIPS.replace(",10\n", ",12\n")),
    ] {
        let change = builder
            .staged_changes()
            .iter()
            .find(|change| change.before_text.as_deref() == Some(before))
            .unwrap();
        assert_eq!(change.after_text.as_deref(), Some(after.as_str()));
        assert_eq!(fs::read_to_string(root.join(path)).unwrap(), before);
    }
    let active = lock_ready_session(&handle).unwrap();
    assert_eq!(
        serde_json::to_value(&active.csv_tables["weapons"]).unwrap(),
        serde_json::to_value(&original).unwrap()
    );
    assert!(active.loaded_edit_targets.is_empty());
    drop(active);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn linked_identity_updates_an_all_space_csv_id_by_exact_text() {
    let root = project_workspace("space_csv_id");
    let file = root.join(SHIP);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let text = "id,mass\n ,1\n  ,2\n";
    fs::write(&file, text).unwrap();
    let session = open_reader_session(&root, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let request = edit("ship", "  ", "mass", json!(2), json!(7));
    let review = stage(&session, &[request], &mut builder).unwrap();
    assert_eq!(review[0]["id"], "  ");
    assert_eq!(
        builder.staged_changes()[0].after_text.as_deref(),
        Some("id,mass\n ,1\n  ,7\n")
    );
    drop(builder);
    root.close().unwrap();
}

#[test]
fn numeric_preconditions_reject_an_adjacent_integer_even_when_double_precision_rounds_it() {
    let root = project_workspace("exact_csv_expectation");
    let file = root.join(SHIP);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let text = "id,mass\ns,9007199254740993\nt,-9.007199254740993e15\nx,0x1.4p1F\n";
    fs::write(&file, text).unwrap();
    let session = open_reader_session(&root, None).unwrap().session_id;
    for (id, actual) in [("s", 9007199254740993_i64), ("t", -9007199254740993_i64)] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let change = |expected| edit("ship", id, "mass", expected, json!(7));
        let wrong = change(json!(actual - actual.signum()));
        let error = stage(&session, &[wrong], &mut builder).unwrap_err();
        assert_eq!(error.code(), "plan.expected_mismatch");
        assert!(builder.staged_changes().is_empty());
        let accepted = [
            change(json!(actual)),
            edit("ship", "x", "mass", json!(2.5), json!(3)),
        ];
        let changes = stage(&session, &accepted, &mut builder).unwrap();
        assert_eq!(
            changes[0]["before"],
            if id == "s" {
                "9007199254740993"
            } else {
                "-9.007199254740993e15"
            }
        );
        assert_eq!(changes[1]["before"], "0x1.4p1F");
    }
    assert_eq!(fs::read_to_string(&file).unwrap(), text);
    root.close().unwrap();
}

#[test]
fn rejects_unknown_or_ambiguous_targets_and_inexact_expectations() {
    let (work, root, session) = fixture();
    let valid = edit("weapon", "atlas", "OPs", json!(6), json!(8));
    let invalid = |field: &str, value: Value| {
        let mut request = valid.clone();
        request[field] = value;
        request
    };
    let mut missing = valid.clone();
    missing.as_object_mut().unwrap().remove("expected");
    let mut requests = vec![
        vec![],
        vec![valid.clone(), valid.clone()],
        vec![
            valid.clone(),
            edit("weapon", "atlas", "OPs", json!(8), json!(9)),
        ],
    ];
    for operation in [
        missing,
        json!([]),
        invalid("extra", json!(true)),
        invalid("source", json!("core")),
        invalid("operation", json!("delete")),
        invalid("kind", json!("weaponSpec")),
        invalid("kind", json!("unknown")),
        invalid("expected", Value::Null),
        invalid("expected", json!("6")),
        invalid("expected", json!(7)),
        invalid("value", Value::Null),
        invalid("value", json!({"nested":1})),
        invalid("value", json!([])),
        invalid("value", json!("6.0")),
        invalid("id", json!("")),
        invalid("id", json!("missing")),
        invalid("value", json!(6)),
        invalid("value", json!(true)),
        invalid("expected", json!(false)),
        edit("weapon", "atlas", "name", json!("A,\nB"), json!(1)),
        edit("weapon", "twice", "OPs", json!(2), json!(4)),
        edit("weapon", "legacy", "OPs", json!("1.5"), json!(1.5)),
        edit("weapon", "vanilla", "OPs", json!(3), json!(4)),
        edit("weapon", "atlas", "id", json!("atlas"), json!("renamed")),
        edit("weapon", "atlas", "range", json!(""), json!(100)),
        edit(
            "weapon",
            "atlas",
            "custom",
            json!("original"),
            json!("changed"),
        ),
        edit("skill", "#hidden", "order", json!(2), json!(3)),
        edit(
            "description",
            "atlas",
            "type",
            json!("WEAPON"),
            json!("SHIP"),
        ),
        edit(
            "description",
            "both",
            "text1",
            json!("One"),
            json!("changed"),
        ),
        edit(
            "simOpponent",
            "opponent",
            "variant id",
            json!("opponent"),
            json!("another"),
        ),
    ] {
        requests.push(vec![operation]);
    }
    for operations in requests {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        assert!(
            stage(&session, &operations, &mut builder).is_err(),
            "{operations:?}"
        );
        assert!(builder.staged_changes().is_empty());
    }
    assert_eq!(fs::read_to_string(root.join(WEAPON)).unwrap(), WEAPONS);
    work.close().unwrap();
}

#[test]
fn validates_the_whole_candidate_before_staging_any_table() {
    let (work, root, session) = fixture();
    for invalid in [
        edit("weapon", "legacy", "OPs", json!("1.5"), json!(2.5)),
        edit("weapon", "atlas", "OPs", json!(6), json!("2147483648")),
        edit("weapon", "other", "OPs", json!(2), json!("bad")),
        edit(
            "weapon",
            "atlas",
            "noDPSInTooltip",
            json!(true),
            json!("yes"),
        ),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let operations = [
            edit("ship", "s", "hitpoints", json!(10), json!(15)),
            invalid,
        ];
        let error = stage(&session, &operations, &mut builder).unwrap_err();
        assert_eq!(error.code(), "csv.validation_failed", "{error}");
        assert_eq!(error.field_problems()[0].code, "csv.value_invalid");
        assert_eq!(error.location().unwrap().path.as_deref(), Some(WEAPON));
        assert!(builder.staged_changes().is_empty());
    }
    assert_eq!(fs::read_to_string(root.join(SHIP)).unwrap(), SHIPS);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let changed = [edit(
        "wing",
        "probe_wing",
        "variant",
        json!("lost"),
        json!("still_missing"),
    )];
    let error = stage(&session, &changed, &mut builder).unwrap_err();
    assert_eq!(error.field_problems()[0].code, "csv.variant_missing");
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn requires_the_session_root_and_unchanged_full_source() {
    let (work, root, session) = fixture();
    let operations = [edit("weapon", "atlas", "OPs", json!(6), json!(8))];
    let mut other = FileChangeSetBuilder::new(&work.join("starsector-core")).unwrap();
    assert!(stage(&session, &operations, &mut other).is_err());
    assert!(other.staged_changes().is_empty());
    drop(other);
    let handle = session_handle(&session).unwrap();
    csv_tables::ensure_registered_table_rows(
        &mut lock_ready_session(&handle).unwrap(),
        CsvTableKey::Weapons,
    )
    .unwrap();
    let external = WEAPONS.replace("original", "concurrent");
    fs::write(root.join(WEAPON), &external).unwrap();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(&session, &operations, &mut builder).unwrap_err();
    assert_eq!(error.code(), "write.version_conflict");
    assert!(builder.staged_changes().is_empty());
    assert_eq!(fs::read_to_string(root.join(WEAPON)).unwrap(), external);
    drop(builder);
    work.close().unwrap();
}
