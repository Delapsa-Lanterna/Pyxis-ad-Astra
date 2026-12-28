use super::stage;
use crate::domain::entity_construction;
use crate::io::FileChangeSetBuilder;
use crate::models::AssociatedSpecCreateParams;
use crate::parsers::game;
use crate::services::project::query::csv_validation::records;
use crate::services::project::test_support::project_workspace;
use crate::services::project::write::plan_sources;
use crate::services::project::{self, open_reader_session};
use crate::test_support::{TestWorkspace, isolated_test};
use encoding_rs::GBK;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::slice;

const SHIP: &str = "data/hulls/nested/unit.ship";
const SHIPS: &str = "data/hulls/ship_data.csv";
const DESCRIPTIONS: &str = "data/strings/descriptions.csv";
const CHILD: &str = "data/variants/child.variant";
const PARENT: &str = "data/variants/parent.variant";
const FACTIONS: &str = "data/world/factions/factions.csv";
const NEX: &str = "data/config/exerelinFactionConfig/mod_factions.csv";
const MISSIONS: &str = "data/missions/mission_list.csv";
const SKILLS: &str = "data/characters/skills/skill_data.csv";
const WEAPONS: &str = "data/weapons/weapon_data.csv";
const SETTINGS: &str = "data/config/settings.json";
const SYSTEMS: &str = "data/shipsystems/ship_systems.csv";
const WINGS: &str = "data/hulls/wing_data.csv";
const OPPONENTS: &str = "data/campaign/sim_opponents.csv";

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn fixture() -> (TestWorkspace, PathBuf, String) {
    let work = project_workspace("planned_entities");
    let root = work.join("mods/local");
    for (path, text) in [
        (
            "mod_info.json",
            "{id:'local',name:'Local',version:'1',gameVersion:'1'}",
        ),
        (
            SHIP,
            "{hullId:'unit',hullName:'First',width:4, # original\r\nextra:1e0}",
        ),
        (
            SHIPS,
            "id,name,mass,shield type,hitpoints\r\nunit,First,3,NONE,10\r\n",
        ),
        (
            DESCRIPTIONS,
            "id,type,text1\nunit,SHIP,Text\nunit,WEAPON,Other\n",
        ),
        (
            CHILD,
            "{variantId:'child',hullId:'unit',weaponGroups:[],extra:4} # preserve",
        ),
        (
            PARENT,
            "{variantId:'parent',hullId:'unit',weaponGroups:[],modules:{S:'child'}}",
        ),
        (
            WEAPONS,
            "id,name,OPs\nold,One,1\n#disabled,Off,0\nother,Other,2\n",
        ),
        ("data/weapons/existing.wpn", "{id:'existing',extra:4}"),
        (
            "data/weapons/old.wpn",
            concat!(
                "{id:'old',specClass:'beam',type:'ENERGY',size:'SMALL',extra:6,",
                "turretSprite:'graphics/t.png',hardpointSprite:'graphics/h.png',",
                "turretOffsets:[10,0],hardpointOffsets:[15,0],textureType:'SMOOTH'}",
            ),
        ),
        ("data/weapons/wrong.wpn", "{id:'different',extra:4}"),
        ("data/weapons/proj/bolt.proj", "{id:'bolt',width:1}"),
        (SKILLS, "id,name,order\n"),
        (
            "data/characters/skills/active.skill",
            "{id:'active',effectGroups:[]}",
        ),
        (
            "data/characters/skills/shared.skill",
            "{id:'shared',effectGroups:[]}",
        ),
        (FACTIONS, "faction\nunit.faction\n"),
        (
            "data/world/factions/unit.faction",
            concat!(
                "{id:'unit',displayName:'First',displayNameWithArticle:'The First',",
                "logo:'logo.png',crest:'crest.png',color:[1,2,3,4],names:{},",
                "knownShips:{},knownFighters:{},knownWeapons:{},portraits:{}}",
            ),
        ),
        (NEX, "faction\nunit\n"),
        (
            "data/config/exerelinFactionConfig/unit.json",
            "{untouched:true}",
        ),
        (MISSIONS, "mission,name\nunit,First\n#disabled,Disabled\n"),
        (
            "data/missions/unit/descriptor.json",
            "{title:'First',extra:true}",
        ),
        ("data/missions/unit/mission_text.txt", "First\r\n"),
        (
            "data/missions/unit/MissionDefinition.java",
            "package data.missions.unit;\n// data.missions.unit\n",
        ),
        (SETTINGS, "{sample:true}"),
    ] {
        write(&root, path, text);
    }
    fs::write(root.join("data/missions/unit/image.png"), [0, 255, 2]).unwrap();
    let core = work.join("starsector-core");
    write(
        &core,
        "data/hulls/core.ship",
        "{hullId:'vanilla',hullName:'Vanilla'}",
    );
    write(&core, WEAPONS, "id,name,OPs\nvanilla,Core,1\n");
    write(&core, SHIPS, "id,name,mass\noccupied,Core,3\n");
    for base in [&root, &core] {
        write(base, SYSTEMS, "id,name\n");
        write(
            base,
            WINGS,
            "id,variant,formation,num,role,role desc,refit\n",
        );
    }
    write(&root, OPPONENTS, "variant id\n");
    write(
        &core,
        "data/characters/skills/shared.skill",
        "{id:'shared',effectGroups:[]}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    (work, root, session)
}

fn after<'a>(builder: &'a FileChangeSetBuilder, path: &str) -> &'a str {
    builder
        .staged_changes()
        .iter()
        .find(|change| Path::new(&change.after_path).ends_with(path))
        .unwrap_or_else(|| panic!("Expected staged file {path}"))
        .after_text
        .as_deref()
        .unwrap()
}

fn document(builder: &FileChangeSetBuilder, path: &str) -> Value {
    game::read_json(after(builder, path).as_bytes())
        .unwrap()
        .content
        .to_json()
        .unwrap()
}

fn rename(kind: &str, id: &str, next: &str) -> Value {
    json!({"operation":"rename","kind":kind,"id":id,"nextId":next})
}

fn remove(kind: &str, id: &str) -> Value {
    json!({"operation":"delete","kind":kind,"id":id,"confirmed":true})
}

fn create(kind: &str, id: &str, value: Value) -> Value {
    let mut operation = json!({"operation":"create","kind":kind,"id":id});
    operation["value"] = value;
    operation
}

fn linked_ship(from: &str, to: &str) -> Value {
    let mut op = rename("ship", from, to);
    op["associated"] = json!("overwrite");
    op
}

fn ship_row(root: &Path) {
    write(
        root,
        SHIPS,
        "id,name,mass,shield type,hitpoints\nunit,First,3,NONE,10\n",
    );
}

fn reference_project(root: &Path, reference: &Path) -> String {
    write(
        root,
        "mod_info.json",
        "{id:'local',name:'Local',version:'1',gameVersion:'1'}",
    );
    if !reference.join("mod_info.json").exists() {
        write(
            reference,
            "mod_info.json",
            "{id:'ref',name:'Reference',version:'1',gameVersion:'1'}",
        );
    }
    let session = open_reader_session(root, None).unwrap().session_id;
    let other = open_reader_session(reference, None).unwrap().session_id;
    project::set_reference_order(vec![other.clone(), session.clone()]).unwrap();
    project::set_reference_sources(&[other]).unwrap();
    session
}

#[test]
fn literal_registration_allows_repair_without_redirecting_linked_file_operations() {
    let work = project_workspace("raw_csv_repair");
    write(
        &work,
        SYSTEMS,
        "id,name\n old ,Spaced\nold,Exact\n  ,Blank\n",
    );
    write(&work, "data/shipsystems/old.system", "{id:'old'}");
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let mut linked = remove("system", " old ");
    linked["associated"] = json!("delete");
    for operation in [
        linked,
        rename("system", "old", " fresh "),
        create("system", " new ", json!({})),
    ] {
        assert!(stage(&session, &[operation], &mut builder).is_err());
        assert!(builder.staged_changes().is_empty());
    }
    let changes = [rename("system", " old ", "fresh"), remove("system", "  ")];
    stage(&session, &changes, &mut builder).unwrap();
    assert_eq!(
        after(&builder, SYSTEMS),
        "id,name\nfresh,Spaced\nold,Exact\n"
    );
    assert_eq!(builder.staged_changes().len(), 1);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn literal_registration_rejects_nonportable_mission_directories() {
    let work = project_workspace("windows_mission_names");
    write(&work, MISSIONS, "mission,name\n");
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut accepted = Vec::new();
    for id in ["probe.", "NUL", "lpt1.story"] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        let op = create(
            "mission",
            id,
            json!({"descriptor":{"title":"Probe"},"text":{"content":"Story"}}),
        );
        if stage(&session, &[op], &mut builder).is_ok() || !builder.staged_changes().is_empty() {
            accepted.push(id);
        }
    }
    work.close().unwrap();
    assert!(accepted.is_empty(), "{accepted:?}");
}

#[test]
fn linked_identity_moves_only_the_exact_registration_in_either_order() {
    for (before, expected) in [
        (
            " old ,Spaced\nold,Exact\n",
            Some(" old ,Spaced\nfresh,Exact\n"),
        ),
        (
            "old,Exact\n old ,Spaced\n",
            Some("fresh,Exact\n old ,Spaced\n"),
        ),
        (" old ,Spaced\n", None),
    ] {
        let work = project_workspace("exact_spec_registration");
        write(&work, SYSTEMS, &format!("id,name\n{before}"));
        write(&work, "data/shipsystems/old.system", "{id:'old'}");
        let session = open_reader_session(&work, None).unwrap().session_id;
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        stage(
            &session,
            &[rename("systemSpec", "old", "fresh")],
            &mut builder,
        )
        .unwrap();
        let registration = builder
            .staged_changes()
            .iter()
            .find(|change| Path::new(&change.after_path).ends_with(SYSTEMS))
            .and_then(|change| change.after_text.clone());
        drop(builder);
        work.close().unwrap();
        assert_eq!(
            registration,
            expected.map(|rows| format!("id,name\n{rows}"))
        );
    }
}

#[test]
fn linked_identity_rejects_shared_mission_directories_and_reserved_destinations() {
    let mut failures = Vec::new();
    for (alias, source) in [
        (" old ", true),
        ("OLD", true),
        ("Old.", true),
        (" fresh ", false),
        ("FRESH", false),
        ("Fresh.", false),
    ] {
        let work = project_workspace("mission_alias");
        write(
            &work,
            MISSIONS,
            &format!("mission,name\nold,Original\n{alias},Reserved\n"),
        );
        write(
            &work,
            "data/missions/old/descriptor.json",
            "{title:'Before'}",
        );
        write(&work, "data/missions/old/mission_text.txt", "Text");
        let session = open_reader_session(&work, None).unwrap().session_id;
        let mut requests = vec![rename("mission", "old", "fresh")];
        if source {
            for target in [false, true] {
                let mut delete = remove("mission", "old");
                delete["deleteTarget"] = json!(target);
                requests.push(delete);
            }
            requests.push(json!({"operation":"set_field","kind":"mission","id":"old",
                "field":"/descriptor/title","expected":"Before","value":"After"}));
        }
        for request in requests {
            let mut builder = FileChangeSetBuilder::new(&work).unwrap();
            let result = stage(&session, slice::from_ref(&request), &mut builder);
            let expected = if source {
                "entity.ambiguous_id"
            } else {
                "config.entity_exists"
            };
            if result
                .as_ref()
                .err()
                .is_none_or(|error| error.code() != expected)
                || !builder.staged_changes().is_empty()
            {
                failures.push((alias, request, result.err()));
            }
        }
        work.close().unwrap();
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
fn linked_identity_reports_every_external_mission_directory_alias() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("mission_reference_alias");
    let local = work.join("local");
    let reference = work.join("parent");
    write(&local, MISSIONS, "mission,name\n");
    write(
        &reference,
        MISSIONS,
        "mission,name\nProbe,First\n probe. ,Second\n#probe,Disabled\n",
    );
    let session = reference_project(&local, &reference);
    let mut op = create(
        "mission",
        "probe",
        json!({"descriptor":{"title":"Probe"},"text":{"content":"Story"},"list":{"name":"Local"}}),
    );
    let mut builder = FileChangeSetBuilder::new(&local).unwrap();
    let denied = stage(&session, slice::from_ref(&op), &mut builder).unwrap_err();
    assert!(denied.to_string().contains("allowOverwrite"), "{denied}");
    assert!(builder.staged_changes().is_empty());
    op["allowOverwrite"] = json!(true);
    let (review, _) = stage(&session, &[op], &mut builder).unwrap();
    let ids = review[0]["overwrittenRecords"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["Probe", " probe. "]);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn restoring_a_deleted_file_only_uses_active_preceding_layers() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("restore_active_layer");
    let root = work.join("local");
    let reference = work.join("later");
    let path = "data/weapons/proj/bolt.proj";
    let fallback = "data/weapons/proj/parent.proj";
    write(&root, path, "{id:'bolt',width:4}");
    write(&reference, fallback, "{id:'bolt',width:6}");
    write(
        &root,
        "data/weapons/existing.wpn",
        "{id:'existing',projectileSpecId:'bolt'}",
    );
    write(&root, WEAPONS, "id,name,OPs\nexisting,Existing,3\n");
    write(&work.join("starsector-core"), WEAPONS, "id,name,OPs\n");
    write(&root, "mod_info.json", "{id:'local'}");
    write(&reference, "mod_info.json", "{id:'peer'}");
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let other = open_reader_session(&reference, Some(&work))
        .unwrap()
        .session_id;
    project::set_reference_order(vec![other.clone(), session.clone()]).unwrap();
    project::set_reference_sources(slice::from_ref(&other)).unwrap();
    let operation = remove("projectile", "bolt");
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let (review, _) = stage(&session, slice::from_ref(&operation), &mut builder).unwrap();
    assert_eq!(review[0]["restoresSource"], fallback);
    drop(builder);
    project::set_reference_order(vec![session.clone(), other.clone()]).unwrap();
    project::set_reference_sources(slice::from_ref(&other)).unwrap();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(&session, &[operation], &mut builder).unwrap_err();
    assert_eq!(error.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    assert!(root.join(path).exists());
    assert!(reference.join(fallback).exists());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn linked_specs_cannot_drop_required_values_from_the_original_path() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("linked_sparse");
    let root = work.join("local");
    let reference = work.join("parent");
    let path = "data/hulls/unit.ship";
    let mut base = entity_construction::create_associated_spec(&AssociatedSpecCreateParams::Ship {
        id: "unit".into(),
        hull_name: "Base".into(),
    });
    base["spriteName"] = json!("graphics/test.png");
    write(&reference, path, &base.to_string());
    write(&root, path, "{hullName:'Patch'}");
    ship_row(&root);
    let session = reference_project(&root, &reference);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let mut results = Vec::new();
    for operation in [
        rename("shipSpec", "unit", "fresh"),
        linked_ship("unit", "fresh"),
    ] {
        let error = stage(&session, &[operation], &mut builder).unwrap_err();
        let fields = error
            .field_problems()
            .into_iter()
            .map(|issue| issue.path)
            .collect::<Vec<_>>();
        for expected in ["spriteName", "width", "center[0]", "shieldRadius"] {
            assert!(fields.iter().any(|f| f == expected), "{fields:?}");
        }
        results.push(fields);
        assert!(builder.staged_changes().is_empty());
    }
    assert_eq!(results[0], results[1]);
    assert_eq!(
        fs::read_to_string(root.join(path)).unwrap(),
        "{hullName:'Patch'}"
    );
    assert_eq!(
        fs::read_to_string(reference.join(path)).unwrap(),
        base.to_string()
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn linked_specs_cannot_publish_an_incomplete_creation_template() {
    let work = project_workspace("linked_template");
    write(&work, SHIPS, "id,name,mass,shield type,hitpoints\n");
    let session = open_reader_session(&work, None).unwrap().session_id;
    let fields = json!({"name":"Fresh","mass":3,"shield type":"NONE","hitpoints":100});
    let mut creation = create("ship", "fresh", fields.clone());
    creation["associated"] = json!("overwrite");
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let error = stage(&session, &[creation], &mut builder).unwrap_err();
    assert!(
        error
            .field_problems()
            .iter()
            .any(|problem| problem.path == "spriteName")
    );
    assert!(builder.staged_changes().is_empty());
    let mut explicit =
        entity_construction::create_associated_spec(&AssociatedSpecCreateParams::Ship {
            id: "fresh".into(),
            hull_name: "Fresh".into(),
        });
    explicit["spriteName"] = json!("graphics/ship.png");
    stage(
        &session,
        &[
            create("ship", "fresh", fields),
            create("shipSpec", "fresh", explicit),
        ],
        &mut builder,
    )
    .unwrap();
    assert_eq!(
        document(&builder, "data/hulls/fresh.ship")["spriteName"],
        "graphics/ship.png"
    );
    assert!(after(&builder, SHIPS).contains("fresh,Fresh"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn linked_specs_request_permission_when_only_the_identity_changes() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("linked_shadow");
    let root = work.join("local");
    let reference = work.join("parent");
    ship_row(&root);
    write(
        &root,
        "data/hulls/fresh.ship",
        "{hullId:'unit',hullName:'Unit'}",
    );
    let shadow = "data/hulls/alias.ship";
    write(&reference, shadow, "{hullId:'fresh',hullName:'Taken'}");
    let session = reference_project(&root, &reference);
    for mut op in [
        rename("shipSpec", "unit", "fresh"),
        linked_ship("unit", "fresh"),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let error = stage(&session, slice::from_ref(&op), &mut builder).unwrap_err();
        assert!(error.to_string().contains("allowOverwrite"), "{error}");
        assert!(builder.staged_changes().is_empty());
        op["allowOverwrite"] = json!(true);
        let (checks, _) = stage(&session, &[op], &mut builder).unwrap();
        assert!(
            checks[0]["overwrites"]
                .as_array()
                .unwrap()
                .contains(&json!(shadow))
        );
        let record = &checks[0]["overwrittenRecords"][0];
        assert_eq!(record["source"]["path"], shadow);
        assert_eq!(record["source"]["modId"], "ref");
        assert_eq!(record["id"], "fresh");
        assert_eq!(
            document(&builder, "data/hulls/fresh.ship")["hullId"],
            "fresh"
        );
    }
    work.close().unwrap();
}

#[test]
fn linked_specs_still_require_the_final_id_to_equal_the_requested_id_with_permission() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("linked_hidden");
    let root = work.join("local");
    let reference = work.join("parent");
    ship_row(&root);
    write(
        &root,
        "data/hulls/unit.ship",
        "{hullId:'unit',hullName:'Unit'}",
    );
    write(
        &reference,
        "mod_info.json",
        "{id:'ref',name:'Ref',version:'1',replace:['data/hulls/fresh.ship']}",
    );
    write(
        &reference,
        "data/hulls/fresh.ship",
        "{hullId:'other',hullName:'Other'}",
    );
    let session = reference_project(&root, &reference);
    for mut op in [
        rename("shipSpec", "unit", "fresh"),
        linked_ship("unit", "fresh"),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        op["allowOverwrite"] = json!(true);
        let error = stage(&session, &[op], &mut builder).unwrap_err();
        assert!(error.to_string().contains("identity"), "{error}");
        assert!(builder.staged_changes().is_empty());
    }
    work.close().unwrap();
}

#[test]
fn linked_reviews_only_claim_description_rows_that_move() {
    let work = project_workspace("linked_review");
    write(
        &work,
        SHIPS,
        "id,name,mass,shield type,hitpoints\na,One,3,NONE,10\nb,Two,3,NONE,10\n",
    );
    write(&work, "data/hulls/a.ship", "{hullId:'a',hullName:'One'}");
    write(
        &work,
        "data/hulls/b.ship",
        "{hullId:'b',hullName:'Two',descriptionId:'mine'}",
    );
    write(
        &work,
        DESCRIPTIONS,
        "id,type,text1\na,SHIP,First\nmine,SHIP,Second\nb,WEAPON,Other\n",
    );
    let session = open_reader_session(&work, None).unwrap().session_id;
    let a = linked_ship("a", "aa");
    let b = linked_ship("b", "bb");
    for ops in [vec![b.clone()], vec![a.clone(), b.clone()], vec![b, a]] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        let (review, _) = stage(&session, &ops, &mut builder).unwrap();
        for (check, op) in review.iter().zip(ops.iter()) {
            let paths = check["affectedPaths"].as_array().unwrap();
            assert_eq!(
                paths.contains(&json!(DESCRIPTIONS)),
                op["id"] == "a",
                "{review:?}"
            );
            assert!(paths.contains(&json!(SHIPS)));
        }
        if ops.len() == 2 {
            assert_eq!(
                after(&builder, DESCRIPTIONS),
                "id,type,text1\naa,SHIP,First\nmine,SHIP,Second\nb,WEAPON,Other\n"
            );
        }
    }
    work.close().unwrap();
}

#[test]
fn linked_reviews_cover_referenced_missions_and_only_the_matching_description_type() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("linked_reference");
    let root = work.join("local");
    let reference = work.join("parent");
    ship_row(&root);
    write(
        &root,
        "data/hulls/unit.ship",
        "{hullId:'unit',hullName:'Unit'}",
    );
    write(&root, DESCRIPTIONS, "id,type,text1\nunit,SHIP,First\n");
    let parent = "id,type,text1\nfresh,SHIP,External\nother,WEAPON,Other\n";
    write(&reference, DESCRIPTIONS, parent);
    for (dir, name) in [(&root, "old"), (&reference, "intro")] {
        write(dir, MISSIONS, &format!("mission,name\n{name},Story\n"));
        write(
            dir,
            &format!("data/missions/{name}/descriptor.json"),
            "{title:'Title'}",
        );
        write(
            dir,
            &format!("data/missions/{name}/mission_text.txt"),
            "Story",
        );
    }
    let session = reference_project(&root, &reference);
    for (mut op, expected) in [
        (
            create(
                "mission",
                "intro",
                json!({"descriptor":{"title":"Intro"},"text":{"content":"Story"},"list":{"name":"Local"}}),
            ),
            MISSIONS,
        ),
        (rename("mission", "old", "intro"), MISSIONS),
        (rename("shipSpec", "unit", "fresh"), DESCRIPTIONS),
        (linked_ship("unit", "fresh"), DESCRIPTIONS),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let error = stage(&session, slice::from_ref(&op), &mut builder).unwrap_err();
        assert!(
            error.to_string().contains("allowOverwrite"),
            "{op}: {error}"
        );
        assert!(builder.staged_changes().is_empty());
        op["allowOverwrite"] = json!(true);
        let (review, _) = stage(&session, &[op], &mut builder).unwrap();
        assert!(
            review[0]["overwrites"]
                .as_array()
                .unwrap()
                .contains(&json!(expected))
        );
        assert!(
            review[0]["affectedPaths"]
                .as_array()
                .unwrap()
                .contains(&json!(expected))
        );
        let shadow = &review[0]["overwrittenRecords"][0];
        assert_eq!(shadow["source"]["path"], expected);
        assert_eq!(shadow["source"]["modId"], "ref");
        if expected == DESCRIPTIONS {
            assert_eq!(shadow["type"], "SHIP");
            assert_eq!(
                review[0]["descriptionRename"],
                json!({"before":"unit","after":"fresh","type":"SHIP"})
            );
        }
    }
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let (review, _) = stage(&session, &[linked_ship("unit", "other")], &mut builder).unwrap();
    assert!(review[0].get("overwrites").is_none());
    assert_eq!(
        after(&builder, DESCRIPTIONS),
        "id,type,text1\nother,SHIP,First\n"
    );
    assert_eq!(
        fs::read_to_string(reference.join(DESCRIPTIONS)).unwrap(),
        parent
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn renames_specs_with_linked_rows_descriptions_and_parent_variants() {
    let (work, root, session) = fixture();
    let mut variant = rename("variant", "child", "next_child");
    variant["keepFilename"] = json!(true);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let (reviews, identities) = stage(
        &session,
        &[rename("shipSpec", "unit", "next"), variant],
        &mut builder,
    )
    .unwrap();
    assert_eq!(identities.len(), 2);
    assert_eq!(identities[0].before.id, "unit");
    assert_eq!(identities[0].after.id, "next");
    assert_eq!(reviews[0]["oldPath"], SHIP);
    let next = "data/hulls/nested/next.ship";
    assert_eq!(reviews[0]["path"], next);
    for path in [SHIP, next, SHIPS, DESCRIPTIONS] {
        assert!(
            reviews[0]["affectedPaths"]
                .as_array()
                .unwrap()
                .contains(&json!(path))
        );
    }
    assert!(after(&builder, next).contains("# original\r\nextra:1e0"));
    assert_eq!(document(&builder, next)["hullId"], "next");
    assert_eq!(
        after(&builder, SHIPS),
        "id,name,mass,shield type,hitpoints\r\nnext,First,3,NONE,10\r\n"
    );
    assert_eq!(
        after(&builder, DESCRIPTIONS),
        "id,type,text1\nnext,SHIP,Text\nunit,WEAPON,Other\n"
    );
    assert_eq!(reviews[1]["path"], CHILD);
    assert!(after(&builder, CHILD).contains("# preserve"));
    assert_eq!(document(&builder, CHILD)["variantId"], "next_child");
    assert_eq!(document(&builder, PARENT)["modules"]["S"], "next_child");
    assert!(root.join(SHIP).is_file());
    assert!(!root.join(next).exists());
    assert!(
        fs::read_to_string(root.join(PARENT))
            .unwrap()
            .contains("'child'")
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn rename_compares_required_fields_with_the_previous_path_and_local_identity() {
    let work = project_workspace("planned_rename_baseline");
    let root = work.join("mods/local");
    let path = "data/hulls/unit.ship";
    write(&root, path, "{hullId:'unit',hullName:'Old'}");
    write(&root, "data/hulls/partial.ship", "{hullName:'Patch'}");
    write(
        &work.join("starsector-core"),
        path,
        "{hullId:'unit',width:2}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    for id in ["unit", "partial"] {
        let op = rename("shipSpec", id, "next");
        let issues = stage(&session, &[op], &mut builder)
            .unwrap_err()
            .field_problems();
        assert!(issues.iter().any(|issue| issue.path == "width"));
        assert!(builder.staged_changes().is_empty());
    }
    let mut keep = rename("shipSpec", "unit", "next");
    keep["keepFilename"] = json!(true);
    stage(&session, &[keep], &mut builder).unwrap();
    assert_eq!(
        document(&builder, path),
        json!({"hullId":"next","hullName":"Old"})
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn prepares_typed_creation_and_confirmed_removal_without_writing() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let operations = [
        create(
            "variant",
            "new_one",
            json!({"hullId":"unit","weaponGroups":[],"custom":false}),
        ),
        remove("projectile", "bolt"),
        create("config", "strings", json!({"group":{"first":"First"}})),
        create("config", "sounds", json!({})),
        remove("config", "settings"),
    ];
    let (reviews, _) = stage(&session, &operations, &mut builder).unwrap();
    let value = document(&builder, "data/variants/new_one.variant");
    assert_eq!(value["variantId"], "new_one");
    assert_eq!(value["custom"], false);
    assert_eq!(document(&builder, "data/config/sounds.json"), json!({}));
    assert_eq!(
        document(&builder, "data/strings/strings.json")["group"]["first"],
        "First"
    );
    for (index, op) in operations.iter().enumerate() {
        assert_eq!(reviews[index]["id"], op["id"]);
        assert_eq!(reviews[index]["operation"], op["operation"]);
    }
    for path in ["data/weapons/proj/bolt.proj", SETTINGS] {
        assert!(
            builder.staged_changes().iter().any(
                |change| !change.after_exists && Path::new(&change.before_path).ends_with(path)
            )
        );
        assert!(root.join(path).is_file());
    }
    drop(builder);
    work.close().unwrap();
}

#[test]
fn creates_a_ship_only_with_well_formed_slots_and_builtin_equipment() {
    let (work, root, session) = fixture();
    let mut ship = entity_construction::create_associated_spec(&AssociatedSpecCreateParams::Ship {
        id: "fresh".into(),
        hull_name: "Fresh".into(),
    });
    ship["spriteName"] = json!("graphics/ship.png");
    ship["weaponSlots"] = json!([{
        "id":"A.1","type":"BUILT_IN","size":"SMALL","mount":"HIDDEN",
        "angle":0,"arc":90,"locations":[0,0]
    }]);
    ship["builtInWeapons"] = json!({"A.1":false});
    ship["engineSlots"] =
        json!([{"style":"CUSTOM","angle":0,"length":1,"width":2,"location":[0,0]}]);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let invalid = create("shipSpec", "fresh", ship.clone());
    let issues = stage(&session, &[invalid], &mut builder)
        .unwrap_err()
        .field_problems();
    assert_eq!(issues.len(), 2);
    for path in [r#"builtInWeapons["A.1"]"#, "engineSlots[0].styleSpec"] {
        assert!(issues.iter().any(|issue| issue.path == path));
    }
    assert!(builder.staged_changes().is_empty());
    ship["builtInWeapons"]["A.1"] = json!("old");
    ship["engineSlots"][0]["styleId"] = json!("custom");
    let valid = create("shipSpec", "fresh", ship.clone());
    stage(&session, &[valid], &mut builder).unwrap();
    assert_eq!(document(&builder, "data/hulls/fresh.ship"), ship);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn validates_sound_creation_against_available_samples_or_whole_file_replacement() {
    let path = "data/config/sounds.json";
    for (replace, inherited, error) in [
        (false, false, None),
        (true, false, Some("misc_config.shape_invalid")),
        (false, true, Some("config.shape_invalid")),
    ] {
        let work = project_workspace("planned_sound_creation");
        let root = work.join("mods/local");
        let paths = if replace { vec![path] } else { vec![] };
        write(
            &root,
            "mod_info.json",
            &json!({"id":"local","replace":paths}).to_string(),
        );
        if inherited {
            write(
                &work.join("starsector-core"),
                path,
                "{sample:{sounds:[{file:'first.ogg'}]}}",
            );
        }
        let session = open_reader_session(&root, inherited.then_some(work.as_ref()))
            .unwrap()
            .session_id;
        let value = json!({"sample":{"fx":{"pitch":1,"volume":1,"sounds":[1]}}});
        let mut request = create("config", "sounds", value.clone());
        if inherited {
            request["allowOverwrite"] = json!(true);
        }
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let result = plan_sources::stage(&session, &[request], &mut builder);
        if let Some(code) = error {
            assert_eq!(result.unwrap_err().code(), code);
            assert!(builder.staged_changes().is_empty());
        } else {
            result.unwrap();
            assert_eq!(document(&builder, path), value);
        }
        assert!(!root.join(path).exists());
        drop(builder);
        work.close().unwrap();
    }
}

#[test]
fn mission_java_review_lists_only_the_original_byte_ranges_in_each_member() {
    let work = project_workspace("mission_java_review");
    write(
        &work,
        "mod_info.json",
        "{id:'local',name:'Local',version:'1',gameVersion:'1'}",
    );
    write(&work, MISSIONS, "mission,name\nunit,First\n");
    let dir = work.join("data/missions/unit");
    write(&dir, "descriptor.json", "{title:'First'}");
    write(&dir, "mission_text.txt", "Original text");
    let first = "// 中文 🌠\r\npackage data.missions.unit;\r\nclass MissionDefinition { data.missions.unit.Helper ref; }";
    let second = "// 中文\r\npackage data.missions.unit;\r\nclass Helper { String hint = \"data.missions.unit\"; }";
    write(&dir, "MissionDefinition.java", first);
    let (bytes, _, failed) = GBK.encode(second);
    assert!(!failed);
    fs::write(dir.join("Helper.java"), &bytes).unwrap();
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let (reviews, _) = stage(
        &session,
        &[rename("mission", "unit", "longer")],
        &mut builder,
    )
    .unwrap();
    let edit = |member: &str, encoding: &str, start: usize| {
        json!({
            "member":member,"encoding":encoding,"startByte":start,"endByte":start+4,
            "before":"unit","after":"longer"
        })
    };
    let legacy = bytes.windows(4).position(|part| part == b"unit").unwrap();
    assert_eq!(
        reviews[0]["javaEdits"],
        json!([
            edit("Helper.java", "gbk", legacy),
            edit(
                "MissionDefinition.java",
                "utf-8",
                first.find("unit").unwrap()
            ),
            edit(
                "MissionDefinition.java",
                "utf-8",
                first.rfind("unit").unwrap()
            ),
        ])
    );
    assert_eq!(fs::read(dir.join("Helper.java")).unwrap(), bytes.as_ref());
    assert_eq!(
        fs::read_to_string(dir.join("MissionDefinition.java")).unwrap(),
        first
    );
    assert!(!work.join("data/missions/longer").exists());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn preserves_mission_files_and_updates_both_faction_indexes() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let (reviews, identities) = stage(
        &session,
        &[
            rename("mission", "unit", "next"),
            rename("faction", "unit", "next"),
        ],
        &mut builder,
    )
    .unwrap();
    assert_eq!(identities.len(), 2);
    assert_eq!(reviews[0]["path"], "data/missions/next");
    assert_eq!(
        after(&builder, MISSIONS),
        "mission,name\nnext,First\n#disabled,Disabled\n"
    );
    let directory = builder
        .staged_changes()
        .iter()
        .find(|record| Path::new(&record.after_path).ends_with("data/missions/next"))
        .unwrap();
    let file = |name: &str| {
        directory
            .after_files
            .iter()
            .find(|f| f.rel_path == name)
            .unwrap()
    };
    assert_eq!(
        file("MissionDefinition.java").text.as_deref(),
        Some("package data.missions.next;\n// data.missions.unit\n")
    );
    assert_eq!(file("mission_text.txt").text.as_deref(), Some("First\r\n"));
    assert_eq!(
        file("image.png").data_base64,
        directory
            .before_files
            .iter()
            .find(|f| f.rel_path == "image.png")
            .unwrap()
            .data_base64
    );
    assert_eq!(after(&builder, FACTIONS), "faction\nnext.faction\n");
    assert_eq!(after(&builder, NEX), "faction\nnext\n");
    assert_eq!(
        after(&builder, "data/config/exerelinFactionConfig/next.json"),
        "{untouched:true}"
    );
    assert_eq!(
        document(&builder, "data/world/factions/next.faction")["id"],
        "next"
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn creates_mission_and_requires_an_explicit_scope_for_indexed_removal() {
    let (work, root, session) = fixture();
    {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let operation = create(
            "mission",
            "intro",
            json!({
                "descriptor":{"title":"Intro","extra":true},"text":{"content":"A new story"},
                "list":{"name":"Story"}
            }),
        );
        stage(&session, &[operation], &mut builder).unwrap();
        assert!(after(&builder, MISSIONS).contains("intro,Story"));
        assert_eq!(
            after(&builder, "data/missions/intro/mission_text.txt"),
            "A new story"
        );
        assert_eq!(
            document(&builder, "data/missions/intro/descriptor.json")["extra"],
            true
        );
    }
    for kind in ["mission", "faction"] {
        for delete_target in [false, true] {
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            let mut operation = remove(kind, "unit");
            operation["deleteTarget"] = json!(delete_target);
            stage(&session, &[operation], &mut builder).unwrap();
            let index = if kind == "mission" {
                MISSIONS
            } else {
                FACTIONS
            };
            assert!(!after(&builder, index).contains("unit"));
            assert_eq!(
                builder
                    .staged_changes()
                    .iter()
                    .any(|change| !change.after_exists),
                delete_target
            );
            if !delete_target {
                assert_eq!(builder.staged_changes().len(), 1);
            }
        }
    }
    work.close().unwrap();
}

#[test]
fn groups_table_rows_and_supports_read_overwrite_and_delete_associations() {
    let (work, root, session) = fixture();
    let mut read = create("weapon", "existing", json!({"name":"Existing","OPs":3}));
    read["associated"] = json!("read");
    let mut skill = create("skill", "pilot", json!({"name":"Pilot","order":1}));
    skill["associated"] = json!("overwrite");
    let mut delete = remove("ship", "unit");
    delete["associated"] = json!("delete");
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(&session, slice::from_ref(&skill), &mut builder).unwrap_err();
    assert_eq!(error.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    skill["value"]["description"] = json!("Pilot training");
    skill["value"]["icon"] = json!("");
    let mut unlinked = skill.clone();
    unlinked.as_object_mut().unwrap().remove("associated");
    let error = stage(&session, &[unlinked], &mut builder).unwrap_err();
    assert_eq!(error.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    let (reviews, _) = stage(
        &session,
        &[
            read.clone(),
            skill,
            rename("weapon", "old", "changed"),
            delete,
            remove("weapon", "other"),
        ],
        &mut builder,
    )
    .unwrap();
    assert_eq!(reviews[0]["associated"], "read");
    assert_eq!(reviews[1]["associated"], "overwrite");
    assert!(after(&builder, SKILLS).contains("Pilot training"));
    assert_eq!(reviews[2]["id"], "old");
    assert_eq!(reviews[3]["associated"], "delete");
    assert_eq!(reviews[4]["id"], "other");
    let weapons = after(&builder, WEAPONS);
    for line in ["changed,One,1", "#disabled,Off,0", "existing,Existing,3"] {
        assert!(weapons.contains(line), "{weapons}");
    }
    assert!(!weapons.contains("other"));
    assert_eq!(
        builder
            .staged_changes()
            .iter()
            .filter(|change| Path::new(&change.after_path).ends_with(WEAPONS))
            .count(),
        1
    );
    assert!(
        !builder
            .staged_changes()
            .iter()
            .any(|change| Path::new(&change.after_path).ends_with("existing.wpn"))
    );
    assert_eq!(
        document(&builder, "data/characters/skills/pilot.skill")["id"],
        "pilot"
    );
    assert!(
        builder
            .staged_changes()
            .iter()
            .any(|change| !change.after_exists && Path::new(&change.before_path).ends_with(SHIP))
    );
    drop(builder);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    read["associated"] = json!("overwrite");
    assert!(stage(&session, &[read.clone()], &mut builder).is_err());
    read["allowOverwrite"] = json!(true);
    let error = stage(&session, &[read], &mut builder).unwrap_err();
    assert!(
        error
            .field_problems()
            .iter()
            .any(|problem| problem.path == "projectileSpecId")
    );
    assert!(builder.staged_changes().is_empty());
    let mut replacement = rename("weapon", "old", "existing");
    replacement["associated"] = json!("overwrite");
    replacement["allowOverwrite"] = json!(true);
    let (reviews, _) = stage(&session, &[replacement], &mut builder).unwrap();
    assert_eq!(document(&builder, "data/weapons/existing.wpn")["extra"], 6);
    assert_eq!(reviews[0]["allowOverwrite"], true);
    assert_eq!(
        document(&builder, "data/weapons/existing.wpn")["id"],
        "existing"
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn requires_permission_for_an_implicit_inherited_csv_override() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let mut operation = rename("shipSpec", "unit", "occupied");
    assert!(stage(&session, slice::from_ref(&operation), &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    operation["allowOverwrite"] = json!(true);
    let (review, _) = stage(&session, &[operation], &mut builder).unwrap();
    assert_eq!(review[0]["overwrites"], json!([SHIPS]));
    assert_eq!(review[0]["overwrittenRecords"][0]["source"]["kind"], "core");
    assert_eq!(review[0]["overwrittenRecords"][0]["id"], "occupied");
    assert!(after(&builder, SHIPS).contains("occupied,First"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn refuses_to_guess_which_same_type_description_to_rename() {
    let work = project_workspace("ambiguous_description");
    let root = work.join("mods/local");
    write(&root, SHIP, "{hullId:'unit',hullName:'First'}");
    write(
        &root,
        DESCRIPTIONS,
        "id,type,text1\nunit,SHIP,One\nunit,SHIP,Two\n",
    );
    let session = open_reader_session(&root, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(
        &session,
        &[rename("shipSpec", "unit", "next")],
        &mut builder,
    )
    .unwrap_err();
    assert_eq!(error.code(), "entity.ambiguous_id");
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn reading_an_existing_association_reports_and_confirms_removal_of_the_previous_file() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let mut operation = rename("weapon", "old", "existing");
    operation["associated"] = json!("read");
    assert!(stage(&session, slice::from_ref(&operation), &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    operation["allowOverwrite"] = json!(true);
    let (review, _) = stage(&session, &[operation], &mut builder).unwrap();
    assert_eq!(review[0]["overwrites"], json!(["data/weapons/old.wpn"]));
    assert_eq!(review[0]["associatedPath"], "data/weapons/existing.wpn");
    assert_eq!(builder.staged_changes().len(), 2);
    assert!(
        builder
            .staged_changes()
            .iter()
            .any(|change| !change.after_exists
                && Path::new(&change.before_path).ends_with("data/weapons/old.wpn"))
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn validates_new_registrations_against_remaining_sources_after_removal() {
    let (work, root, session) = fixture();
    let requests = |id| {
        [
            remove("skillSpec", id),
            create(
                "skill",
                id,
                json!({"name":"Pilot","order":1,"description":"New","icon":""}),
            ),
        ]
    };
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(&session, &requests("active"), &mut builder).unwrap_err();
    assert_eq!(error.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    stage(&session, &requests("shared"), &mut builder).unwrap();
    assert!(after(&builder, SKILLS).contains("shared"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn checks_a_new_ships_system_against_the_proposed_registration_and_spec() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let ship = create(
        "ship",
        "fresh",
        json!({
            "name":"Fresh","mass":2,"shield type":"NONE","system id":"phase"
        }),
    );
    let mut system = create("system", "phase", json!({"name":"Phase"}));
    let missing = stage(&session, &[ship.clone(), system.clone()], &mut builder).unwrap_err();
    assert_eq!(missing.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    system["associated"] = json!("overwrite");
    stage(&session, &[ship, system], &mut builder).unwrap();
    assert!(after(&builder, SHIPS).contains("phase"));
    assert!(after(&builder, SYSTEMS).contains("Phase"));
    assert_eq!(
        document(&builder, "data/shipsystems/phase.system")["id"],
        "phase"
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn checks_a_simulator_opponent_against_the_proposed_wing_in_either_order() {
    let (work, root, session) = fixture();
    let wing = create(
        "wing",
        "fresh_wing",
        json!({
            "variant":"child","formation":"CLAW","num":1,"role":"FIGHTER","refit":10
        }),
    );
    let opponent = create("simOpponent", "fresh_wing", json!({}));
    for operations in [[opponent.clone(), wing.clone()], [wing, opponent]] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let (review, _) = stage(&session, &operations, &mut builder).unwrap();
        assert_eq!(review[0]["kind"], operations[0]["kind"]);
        assert!(after(&builder, WINGS).contains("fresh_wing"));
        assert!(after(&builder, OPPONENTS).contains("fresh_wing"));
    }
    work.close().unwrap();
}

#[test]
fn resolves_an_existing_ships_field_against_same_plan_system_creation_and_deletion() {
    let work = project_workspace("mixed_ship_and_system");
    let root = work.join("mods/local");
    write(
        &root,
        SHIPS,
        "id,name,mass,shield type,system id\r\nunit,First,3,NONE,\r\n",
    );
    write(&root, SYSTEMS, "id,name\nold,Old\n");
    write(&root, "data/shipsystems/old.system", "{id:'old'}");
    write(&work.join("starsector-core"), SYSTEMS, "id,name\n");
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let edit = |value: &str| {
        json!({
            "operation":"set_field","kind":"ship","id":"unit","field":"system id","expected":"","value":value
        })
    };
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let failure = stage(
        &session,
        &[edit("old"), remove("system", "old")],
        &mut builder,
    )
    .unwrap_err();
    assert_eq!(failure.code(), "csv.validation_failed");
    assert!(builder.staged_changes().is_empty());
    let mut system = create("system", "fresh", json!({"name":"Fresh"}));
    system["associated"] = json!("overwrite");
    let (review, _) = stage(&session, &[system, edit("fresh")], &mut builder).unwrap();
    assert_eq!(review[1]["after"], "fresh");
    assert_eq!(
        after(&builder, SHIPS),
        "id,name,mass,shield type,system id\r\nunit,First,3,NONE,fresh\r\n"
    );
    assert!(after(&builder, SYSTEMS).contains("fresh,Fresh"));
    assert_eq!(builder.staged_changes().len(), 3);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn renders_one_candidate_for_direct_field_and_structural_edits_in_the_same_csv() {
    let (work, root, session) = fixture();
    let edit = json!({
        "operation":"set_field","kind":"weapon","id":"old","field":"OPs","expected":1,"value":3
    });
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    for other in [edit.clone(), remove("weapon", "old")] {
        assert!(stage(&session, &[edit.clone(), other], &mut builder).is_err());
        assert!(builder.staged_changes().is_empty());
    }
    let (review, _) = stage(&session, &[edit, remove("weapon", "other")], &mut builder).unwrap();
    assert_eq!(review[0]["operation"], "set_field");
    assert_eq!(review[1]["operation"], "delete");
    assert_eq!(
        after(&builder, WEAPONS),
        "id,name,OPs\nold,One,3\n#disabled,Off,0\n"
    );
    assert_eq!(builder.staged_changes().len(), 1);
    drop(builder);
    work.close().unwrap();
}

const ENGINE: &str = r#"{"style":"LOW_TECH","angle":0,"length":3,"width":2,"location":[0,0]}"#;
const SKIN: &str = "data/hulls/skins/paint.skin";
const PAINT: &str =
    "{skinHullId:'paint',baseHullId:'carrier',hullName:'Paint',engineSlotChanges:{'0':{angle:10}}}";

fn change_engine() -> Value {
    json!({
        "operation":"set_field","kind":"skin","id":"paint","field":"/engineSlotChanges/0/angle",
        "expected":10,"value":35
    })
}

#[test]
fn engine_dependencies_report_the_physical_skin_on_a_fresh_validation() {
    let work = project_workspace("engine_stored");
    write(&work, SHIP, "{hullId:'carrier',engineSlots:[]}");
    write(&work, SKIN, PAINT);
    let session = open_reader_session(&work, None).unwrap().session_id;
    let report =
        records::validate_records(&session, &json!({"kind":"skin","ids":["paint"]})).unwrap();
    assert_eq!(report["valid"], false);
    assert_eq!(report["errorCount"], 1);
    let issue = &report["issues"][0];
    assert_eq!(issue["path"], "engineSlotChanges[\"0\"]");
    assert_eq!(issue["location"]["path"], SKIN);
    assert_eq!(issue["id"], "paint");
    let message = issue["message"].as_str().unwrap();
    assert!(message.contains("引擎槽 0"));
    assert!(message.contains("没有可用的引擎槽"));
    work.close().unwrap();
}

#[test]
fn engine_dependencies_see_the_final_ship_even_when_the_skin_is_not_edited() {
    let work = project_workspace("engine_closure");
    let ship = format!("{{hullId:'carrier',engineSlots:[{ENGINE}]}}");
    write(&work, SHIP, &ship);
    write(&work, SKIN, PAINT);
    let session = open_reader_session(&work, None).unwrap().session_id;
    let remove = json!({
        "operation":"set_field","kind":"shipSpec","id":"carrier","field":"/engineSlots",
        "expected":[serde_json::from_str::<Value>(ENGINE).unwrap()],"value":[]
    });
    for ops in [
        vec![change_engine(), remove.clone()],
        vec![remove.clone(), change_engine()],
        vec![remove],
    ] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        let error = plan_sources::stage(&session, &ops, &mut builder).unwrap_err();
        assert_eq!(error.code(), "config.shape_invalid");
        assert!(
            error
                .field_problems()
                .iter()
                .any(|p| p.path == "engineSlotChanges[\"0\"]")
        );
        assert!(builder.staged_changes().is_empty());
        assert_eq!(fs::read_to_string(work.join(SHIP)).unwrap(), ship);
        assert_eq!(fs::read_to_string(work.join(SKIN)).unwrap(), PAINT);
    }
    work.close().unwrap();
}

#[test]
fn engine_dependencies_accept_inserting_and_addressing_a_slot_in_one_review() {
    let work = project_workspace("engine_insert");
    write(&work, SHIP, "{hullId:'carrier',engineSlots:[]}");
    write(
        &work,
        SKIN,
        "{skinHullId:'paint',baseHullId:'carrier',hullName:'Paint'}",
    );
    let session = open_reader_session(&work, None).unwrap().session_id;
    let insert = json!({
        "operation":"set_field","kind":"shipSpec","id":"carrier","field":"/engineSlots",
        "expected":[],"value":[serde_json::from_str::<Value>(ENGINE).unwrap()]
    });
    let set = json!({
        "operation":"set_field","kind":"skin","id":"paint","field":"/engineSlotChanges",
        "expectedMissing":true,"value":{"0":{"angle":16}}
    });
    for ops in [[insert.clone(), set.clone()], [set, insert]] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        plan_sources::stage(&session, &ops, &mut builder).unwrap();
        assert_eq!(
            document(&builder, SKIN)["engineSlotChanges"]["0"]["angle"],
            16
        );
        assert_eq!(document(&builder, SHIP)["engineSlots"][0]["width"], 2);
    }
    work.close().unwrap();
}

#[test]
fn engine_dependencies_use_the_composed_parent_chain_and_report_its_broken_links() {
    let work = project_workspace("engine_layers");
    let root = work.join("mods/patch");
    let core = work.join("starsector-core");
    let parent = "data/hulls/skins/parent.skin";
    write(
        &core,
        SHIP,
        &format!("{{hullId:'carrier',engineSlots:[{ENGINE}]}}"),
    );
    write(
        &core,
        parent,
        "{skinHullId:'parent',baseHullId:'carrier',hullName:'Parent'}",
    );
    write(&root, parent, "{hullName:'Local'}");
    write(&root, SKIN, &PAINT.replace("carrier", "parent"));
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    plan_sources::stage(&session, &[change_engine()], &mut builder).unwrap();
    assert_eq!(builder.staged_changes().len(), 1);
    assert_eq!(
        document(&builder, SKIN)["engineSlotChanges"]["0"]["angle"],
        35
    );
    assert_eq!(
        fs::read_to_string(root.join(parent)).unwrap(),
        "{hullName:'Local'}"
    );
    drop(builder);
    for (next, code) in [
        ("paint", "skin.base_cycle"),
        ("absent", "config.reference_missing"),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let change = json!({
            "operation":"set_field","kind":"skin","id":"paint","field":"/baseHullId",
            "expected":"parent","value":next
        });
        let error = plan_sources::stage(&session, &[change], &mut builder).unwrap_err();
        assert_eq!(error.code(), code);
        assert!(builder.staged_changes().is_empty());
    }
    work.close().unwrap();
}

#[test]
fn validates_the_final_json_reference_before_delivering_mixed_changes() {
    let work = project_workspace("mixed_weapon_and_projectile");
    let root = work.join("mods/local");
    let path = "data/weapons/unit.wpn";
    write(&root, WEAPONS, "id,name,OPs\nunit,First,3\n");
    write(&root, path, "{id:'unit',projectileSpecId:'old'}");
    write(&root, "data/weapons/proj/old.proj", "{id:'old',width:1}");
    write(&root, "data/weapons/proj/new.proj", "{id:'new',width:2}");
    write(&work.join("starsector-core"), WEAPONS, "id,name,OPs\n");
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let edit = |value: &str| {
        json!({
            "operation":"set_field","kind":"weaponSpec","id":"unit",
            "field":"/projectileSpecId","expected":"old","value":value
        })
    };
    let cost = json!({
        "operation":"set_field","kind":"weapon","id":"unit","field":"OPs","expected":3,"value":4
    });
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    for ops in [
        vec![cost.clone(), edit("missing")],
        vec![edit("missing")],
        vec![remove("projectile", "old")],
    ] {
        let failure = plan_sources::stage(&session, &ops, &mut builder).unwrap_err();
        assert_eq!(failure.code(), "csv.validation_failed");
        assert!(
            failure
                .field_problems()
                .iter()
                .any(|issue| issue.code == "csv.projectile_missing")
        );
        assert!(builder.staged_changes().is_empty());
    }
    let (review, _) = plan_sources::stage(
        &session,
        &[edit("new"), remove("projectile", "old"), cost],
        &mut builder,
    )
    .unwrap();
    assert_eq!(review[0]["after"], "new");
    assert_eq!(review[1]["operation"], "delete");
    assert_eq!(review[2]["after"], "4");
    assert_eq!(document(&builder, path)["projectileSpecId"], "new");
    assert!(after(&builder, WEAPONS).contains("unit,First,4"));
    assert_eq!(builder.staged_changes().len(), 3);
    drop(builder);
    work.close().unwrap();
}

#[test]
fn denies_unconfirmed_unscoped_colliding_or_invalid_requests_before_handoff() {
    let (work, root, session) = fixture();
    let mut invalid = create("weapon", "wrong", json!({"name":"Test"}));
    invalid["associated"] = json!("read");
    for op in [
        invalid,
        remove("mission", "unit"),
        remove("faction", "unit"),
        json!({"operation":"delete","kind":"shipSpec","id":"unit"}),
        json!({"operation":"delete","kind":"shipSpec","id":"unit","confirmed":false}),
        json!({"operation":"delete","kind":"shipSpec","id":"unit","confirmed":true,"path":"mod_info.json"}),
        json!({"operation":"rename","kind":"shipSpec","id":"unit","nextId":"ok","saveAction":{}}),
        create(
            "variant",
            "child",
            json!({"hullId":"unit","weaponGroups":[]}),
        ),
        create(
            "variant",
            "new_one",
            json!({"variantId":"other","weaponGroups":[]}),
        ),
        create("weapon", "other", json!({"name":"New","OPs":1})),
        create("weapon", "bad", json!({"name":"New","OPs":1.5})),
        create("weapon", "new_one", json!({"id":"wrong","name":"New"})),
        create("shipSpec", "vanilla", json!({"hullName":"Shadow"})),
        remove("shipSpec", "vanilla"),
        remove("config", "../mod_info.json"),
        rename("weapon", "old", "other"),
        rename("variant", "child", "parent"),
        rename("shipSpec", "unit", "../outside"),
        rename("variant", "child", "child"),
        rename("variant", "missing", "new_one"),
        rename("config", "settings", "sounds"),
        remove("modInfo", "local"),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        assert!(
            stage(&session, slice::from_ref(&op), &mut builder).is_err(),
            "{op}"
        );
        assert!(builder.staged_changes().is_empty(), "{op}");
    }
    for operations in [
        [rename("shipSpec", "unit", "next"), remove("ship", "unit")],
        [
            rename("variant", "child", "next"),
            remove("variant", "parent"),
        ],
        [rename("weapon", "old", "next"), remove("weapon", "old")],
        [remove("projectile", "bolt"), remove("unknown", "missing")],
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        assert!(
            stage(&session, &operations, &mut builder).is_err(),
            "{operations:?}"
        );
        assert!(builder.staged_changes().is_empty());
    }
    work.close().unwrap();
}
