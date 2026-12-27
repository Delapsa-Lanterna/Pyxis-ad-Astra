use crate::errors::AppResult;
use crate::io::FileChangeSetBuilder;
use crate::parsers::game;
use crate::services::change_plan;
use crate::services::project::open_reader_session;
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::test_support::project_workspace;
use crate::services::project::write::planned_entities;
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::slice;

const SHIP: &str = "data/hulls/nested/source.ship";
const SHIP_TEXT: &str = concat!(
    "{hullId:'unit', hullName:'First', width:5, # original\r\n",
    "extra:{'a/b~c':null,raw:1e0,parts:[false,2]}}"
);
const VARIANT: &str = "data/variants/unit.variant";
const INFO: &str = "mod_info.json";
const STRINGS: &str = "data/strings/strings.json";
const SETTINGS: &str = "data/config/settings.json";
const MISSION: &str = "data/missions/unit/descriptor.json";
const TEXT: &str = "data/missions/unit/mission_text.txt";

fn stage(
    session: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<Vec<Value>> {
    planned_entities::stage(session, operations, builder).map(|(review, _)| review)
}

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn fixture() -> (TestWorkspace, PathBuf, String) {
    let work = project_workspace("planned_json");
    let root = work.join("mods/local");
    for (path, text) in [
        (
            INFO,
            "{id:'local',name:'Local',version:'1',gameVersion:'1',# keep\nreplace:['data/old.json']}",
        ),
        (SHIP, SHIP_TEXT),
        ("data/hulls/ship_data.csv", "id,name\nunit,First\n"),
        ("data/weapons/unit.wpn", "{id:'unit',width:4}"),
        ("data/weapons/weapon_data.csv", "id,name\nunit,First\n"),
        (
            "data/shipsystems/unit.system",
            "{id:'unit',runScriptWhilePaused:false}",
        ),
        ("data/shipsystems/ship_systems.csv", "id,name\nunit,First\n"),
        (
            "data/characters/skills/unit.skill",
            "{id:'unit',elite:false}",
        ),
        (
            "data/characters/skills/skill_data.csv",
            "id,name\nunit,First\n",
        ),
        ("data/weapons/proj/unit.proj", "{id:'unit',width:1}"),
        (
            "data/hulls/skins/unit.skin",
            "{skinHullId:'unit',baseHullId:'base',hullName:'First'}",
        ),
        (
            "data/world/factions/factions.csv",
            "faction\nunit.faction\n",
        ),
        (
            "data/world/factions/unit.faction",
            concat!(
                "{id:'unit',displayName:'First',displayNameWithArticle:'The First',",
                "logo:'logo.png',crest:'crest.png',color:[1,2,3,4],names:{},",
                "knownShips:{},knownFighters:{},knownWeapons:{},portraits:{}}",
            ),
        ),
        (
            VARIANT,
            "{variantId:'unit', hullId:'unit', displayName:'First', weaponGroups:[], hullMods:['local'], # variant\nunknown:3}",
        ),
        (
            "data/missions/mission_list.csv",
            "mission\nunit\n#disabled\n",
        ),
        (MISSION, "{title:'First',extra:true}"),
        (TEXT, "Original\r\n"),
        (STRINGS, "{group:{own:'First'}}"),
        (SETTINGS, "{graphics:{icons:{items:['local.png']}}}"),
    ] {
        write(&root, path, text);
    }
    let game = work.join("starsector-core");
    for (path, text) in [
        (
            VARIANT,
            "{variantId:'unit',hullId:'unit',weaponGroups:[],hullMods:['base'],goalVariant:true}",
        ),
        (STRINGS, "{group:{inherited:'Base',untouched:'Keep'}}"),
        (SETTINGS, "{graphics:{icons:{items:['core.png']}}}"),
        (
            "data/hulls/core.ship",
            "{hullId:'vanilla',hullName:'First'}",
        ),
    ] {
        write(&game, path, text);
    }
    let manifest = open_reader_session(&root, Some(&work)).unwrap();
    (work, root, manifest.session_id)
}

fn edit(kind: &str, id: &str, field: &str, expected: Value, value: Value) -> Value {
    let mut edit = json!({"operation":"set_field","kind":kind,"id":id,"field":field});
    edit["expected"] = expected;
    edit["value"] = value;
    edit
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

#[test]
fn updates_each_local_spec_using_its_physical_path_and_preserves_source_tokens() {
    let (work, root, session) = fixture();
    let operations = [
        edit(
            "shipSpec",
            "unit",
            "/hullName",
            json!("First"),
            json!("Next"),
        ),
        edit(
            "variant",
            "unit",
            "/displayName",
            json!("First"),
            json!("Next"),
        ),
        edit("skin", "unit", "/hullName", json!("First"), json!("Next")),
        edit("weaponSpec", "unit", "/width", json!(4), json!(7)),
        edit("skillSpec", "unit", "/elite", json!(false), json!(true)),
        edit(
            "systemSpec",
            "unit",
            "/runScriptWhilePaused",
            json!(false),
            json!(true),
        ),
        edit("projectile", "unit", "/width", json!(1), json!(3)),
        edit(
            "faction",
            "unit",
            "/displayName",
            json!("First"),
            json!("Next"),
        ),
        edit(
            "shipSpec",
            "unit",
            "/extra/parts/0",
            json!(false),
            json!(true),
        ),
        edit(
            "shipSpec",
            "unit",
            "/extra/a~1b~0c",
            Value::Null,
            json!([null, true]),
        ),
        json!({"operation":"set_field","kind":"shipSpec","id":"unit","field":"/extra/new","expectedMissing":true,"value":null}),
    ];
    let handle = session_handle(&session).unwrap();
    assert!(handle.ownership.is_none());
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let reviews = stage(&session, &operations, &mut builder).unwrap();
    assert_eq!(reviews.len(), operations.len());
    assert_eq!(builder.staged_changes().len(), 8);
    for ((item, operation), path) in reviews.iter().zip(&operations).zip([
        SHIP,
        VARIANT,
        "data/hulls/skins/unit.skin",
        "data/weapons/unit.wpn",
        "data/characters/skills/unit.skill",
        "data/shipsystems/unit.system",
        "data/weapons/proj/unit.proj",
        "data/world/factions/unit.faction",
        SHIP,
        SHIP,
        SHIP,
    ]) {
        assert_eq!(item["kind"], operation["kind"]);
        assert_eq!(item["field"], operation["field"]);
        assert_eq!(item["path"], path);
        assert_eq!(item["before"], operation["expected"]);
        assert_eq!(item["after"], operation["value"]);
        assert_eq!(
            document(&builder, path).pointer(item["field"].as_str().unwrap()),
            Some(&item["after"])
        );
    }
    assert_eq!(reviews[10]["beforeMissing"], true);
    assert_ne!(reviews[9]["beforeMissing"], true);
    assert!(after(&builder, SHIP).contains("width:5, # original\r\n"));
    assert!(after(&builder, SHIP).contains("raw:1e0"));
    assert_eq!(fs::read_to_string(root.join(SHIP)).unwrap(), SHIP_TEXT);
    assert!(
        lock_ready_session(&handle)
            .unwrap()
            .loaded_edit_targets
            .is_empty()
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn composes_inherited_values_and_writes_only_local_overrides_in_request_order() {
    let (work, root, session) = fixture();
    let operations = [
        edit(
            "mission",
            "unit",
            "/descriptor/title",
            json!("First"),
            json!("Next"),
        ),
        edit(
            "config",
            "strings",
            "/group/inherited",
            json!("Base"),
            json!("Override"),
        ),
        edit(
            "modInfo",
            "local",
            "/name",
            json!("Local"),
            json!("Override"),
        ),
        edit(
            "mission",
            "unit",
            "/text/content",
            json!("Original\r\n"),
            json!("Next\n"),
        ),
        edit(
            "variant",
            "unit",
            "/hullMods/1",
            json!("local"),
            json!("next"),
        ),
        edit(
            "config",
            "strings",
            "/group/own",
            json!("First"),
            json!("Next"),
        ),
    ];
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let review = stage(&session, &operations, &mut builder).unwrap();
    assert_eq!(review.len(), operations.len());
    assert_eq!(builder.staged_changes().len(), 5);
    for ((operation, item), path) in operations
        .iter()
        .zip(&review)
        .zip([MISSION, STRINGS, INFO, TEXT, VARIANT, STRINGS])
    {
        assert_eq!(item["path"], path);
        assert_eq!(item["before"], operation["expected"]);
        assert_eq!(item["after"], operation["value"]);
    }
    assert_eq!(after(&builder, TEXT), "Next\n");
    assert_eq!(
        document(&builder, MISSION),
        json!({"title":"Next","extra":true})
    );
    assert_eq!(
        document(&builder, STRINGS),
        json!({"group":{"own":"Next","inherited":"Override"}})
    );
    assert_eq!(document(&builder, VARIANT)["hullMods"], json!(["next"]));
    assert!(document(&builder, VARIANT).get("goalVariant").is_none());
    assert!(after(&builder, VARIANT).contains("# variant"));
    assert_eq!(document(&builder, INFO)["name"], "Override");
    assert!(after(&builder, INFO).contains("# keep"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn requires_explicit_whole_file_consent_and_merges_the_replace_list_once() {
    let (work, root, session) = fixture();
    let mut change = edit(
        "variant",
        "unit",
        "/hullMods/0",
        json!("base"),
        json!("updated"),
    );
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let error = stage(&session, slice::from_ref(&change), &mut builder).unwrap_err();
    assert_eq!(error.code(), "plan.replace_required");
    assert!(builder.staged_changes().is_empty());
    change["allowReplace"] = json!(true);
    let mut settings = edit(
        "config",
        "settings",
        "/graphics/icons/items/0",
        json!("core.png"),
        json!("new.png"),
    );
    settings["allowReplace"] = json!(true);
    assert!(stage(&session, &[settings], &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    let requests = [
        change,
        edit("modInfo", "local", "/name", json!("Local"), json!("New")),
    ];
    let review = stage(&session, &requests, &mut builder).unwrap();
    assert_eq!(review[0]["wholeFileReplace"], true);
    assert_eq!(review[0]["additionalPaths"], json!([INFO]));
    assert_eq!(builder.staged_changes().len(), 2);
    assert_eq!(
        document(&builder, VARIANT)["hullMods"],
        json!(["updated", "local"])
    );
    assert_eq!(document(&builder, VARIANT)["goalVariant"], true);
    assert_eq!(
        document(&builder, INFO)["replace"],
        json!(["data/old.json", VARIANT])
    );
    assert_eq!(document(&builder, INFO)["name"], "New");
    assert!(after(&builder, INFO).contains("# keep"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn inspection_attributes_a_replace_entry_to_its_inherited_edit_and_the_explicit_manifest_edit() {
    let (work, root, session) = fixture();
    let mut variant = edit(
        "variant",
        "unit",
        "/hullMods/0",
        json!("base"),
        json!("updated"),
    );
    variant["allowReplace"] = json!(true);
    let operations = [
        variant,
        edit("modInfo", "local", "/name", json!("Local"), json!("New")),
        edit("shipSpec", "unit", "/width", json!(5), json!(6)),
    ];
    let review = change_plan::review(&session, &operations).unwrap();
    for (file, indices) in [
        (INFO, json!([0, 1])),
        (VARIANT, json!([0])),
        (SHIP, json!([2])),
    ] {
        let page = change_plan::inspect(
            &session,
            &operations,
            &json!({"path":file,"side":"after","planId":review["planId"]}),
        )
        .unwrap();
        assert_eq!(page["operationIndexes"], indices, "{file}");
    }
    assert_eq!(fs::read_to_string(root.join(SHIP)).unwrap(), SHIP_TEXT);
    work.close().unwrap();
}

#[test]
fn uses_the_registered_config_keys_and_validates_merged_sound_indices() {
    let work = project_workspace("planned_configs");
    let root = work.join("mods/local");
    let files = [
        (
            "engineStyles",
            "data/config/engine_styles.json",
            "{sample:{mode:'NONE'}}",
            "/sample/mode",
            json!("NONE"),
            json!("PARTICLES"),
        ),
        (
            "hullStyles",
            "data/config/hull_styles.json",
            "{sample:{hyperspaceJitterColor:[1,2,3,4]}}",
            "/sample/hyperspaceJitterColor/1",
            json!(2),
            json!(50),
        ),
        (
            "sounds",
            "data/config/sounds.json",
            "{sample:{fx:{pitch:1,volume:1,sounds:[0]}}}",
            "/sample/fx/sounds/0",
            json!(0),
            json!(1),
        ),
        (
            "settings",
            SETTINGS,
            "{graphics:{icons:{item:'first.png'}}}",
            "/graphics/icons/item",
            json!("first.png"),
            json!("new.png"),
        ),
        (
            "customEntities",
            "data/config/custom_entities.json",
            "{sample:{size:4}}",
            "/sample/size",
            json!(4),
            json!(5),
        ),
        (
            "planets",
            "data/config/planets.json",
            "{sample:{size:4}}",
            "/sample/size",
            json!(4),
            json!(5),
        ),
        (
            "defaultShipRoles",
            "data/world/factions/default_ship_roles.json",
            "{role:{sample:4}}",
            "/role/sample",
            json!(4),
            json!(5),
        ),
        (
            "strings",
            STRINGS,
            "{sample:'First'}",
            "/sample",
            json!("First"),
            json!("Next"),
        ),
    ];
    for (_, path, text, _, _, _) in &files {
        write(&root, path, text);
    }
    write(
        &work.join("starsector-core"),
        "data/config/sounds.json",
        "{sample:{sounds:[{file:'first.ogg'},{file:'other.ogg'}]}}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let operations = files
        .iter()
        .map(|(key, _, _, field, before, after)| {
            edit("config", key, field, before.clone(), after.clone())
        })
        .collect::<Vec<_>>();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let mut invalid = operations[2].clone();
    invalid["value"] = json!(2);
    let error = stage(&session, &[invalid], &mut builder).unwrap_err();
    assert_eq!(error.code(), "config.shape_invalid");
    assert!(error.to_string().contains("sample/fx/sounds"));
    assert!(builder.staged_changes().is_empty());
    let reviews = stage(&session, &operations, &mut builder).unwrap();
    assert_eq!(reviews.len(), files.len());
    assert_eq!(builder.staged_changes().len(), files.len());
    for ((_, path, _, field, _, value), item) in files.iter().zip(&reviews) {
        assert_eq!(item["path"], *path);
        assert_eq!(document(&builder, path).pointer(field), Some(value));
    }
    drop(builder);
    work.close().unwrap();
}

#[test]
fn preserves_existing_clear_and_explicit_primitive_types_for_supplemental_content() {
    let work = project_workspace("planned_sparse");
    let root = work.join("mods/local");
    let path = "data/config/custom_entities.json";
    write(
        &root,
        path,
        "{sample:{values:['core_clearArray',false], raw:'0', keep:1e0}}",
    );
    write(
        &work.join("starsector-core"),
        path,
        "{sample:{values:[4,5],baseColor:[1,2,3,4],music_main:['core'],extra:['first'],unused:true}}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let args = [
        edit(
            "config",
            "customEntities",
            "/sample/values/0",
            json!(false),
            json!(0),
        ),
        edit(
            "config",
            "customEntities",
            "/sample/raw",
            json!("0"),
            Value::Null,
        ),
        edit(
            "config",
            "customEntities",
            "/sample/baseColor/0",
            json!(1),
            json!(9),
        ),
        edit(
            "config",
            "customEntities",
            "/sample/music_main",
            json!(["core"]),
            json!(["local"]),
        ),
        edit(
            "config",
            "customEntities",
            "/sample/extra",
            json!(["first"]),
            json!(["first", "second"]),
        ),
    ];
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    stage(&session, &args, &mut builder).unwrap();
    assert_eq!(
        document(&builder, path),
        json!({"sample":{"values":["core_clearArray",0],"raw":null,"keep":1.0,"baseColor":[9,2,3,4],"music_main":["local"],"extra":["second"]}})
    );
    assert!(after(&builder, path).contains("keep:1e0"));
    drop(builder);
    work.close().unwrap();
}

#[test]
fn rejects_ambiguous_physical_sources_and_detects_legacy_invalid_field_changes() {
    let work = project_workspace("planned_duplicates");
    for (path, text) in [
        ("data/hulls/a.ship", "{hullId:'a',hullName:'A'}"),
        ("data/hulls/b.ship", "{hullId:'a',hullName:'A'}"),
        ("data/hulls/c.ship", "{hullId:'c',hullName:'A',width:'bad'}"),
        (
            "data/variants/a.variant",
            "{variantId:'a',hullId:'a',displayName:'A',weaponGroups:[]}",
        ),
        (
            "data/variants/b.variant",
            "{variantId:'a',hullId:'a',displayName:'A',weaponGroups:[]}",
        ),
        ("data/missions/mission_list.csv", "mission\nunit\nunit\n"),
        (MISSION, "{title:'A'}"),
    ] {
        write(&work, path, text);
    }
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    for (kind, id, field) in [
        ("shipSpec", "a", "/hullName"),
        ("variant", "a", "/displayName"),
        ("mission", "unit", "/descriptor/title"),
    ] {
        let op = edit(kind, id, field, json!("A"), json!("B"));
        assert_eq!(
            stage(&session, &[op], &mut builder).unwrap_err().code(),
            "entity.ambiguous_id"
        );
    }
    let invalid = edit("shipSpec", "c", "/width", json!("bad"), json!("also bad"));
    assert!(stage(&session, &[invalid], &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    let valid = edit("shipSpec", "c", "/hullName", json!("A"), json!("B"));
    stage(&session, &[valid], &mut builder).unwrap();
    assert_eq!(document(&builder, "data/hulls/c.ship")["width"], "bad");
    drop(builder);
    work.close().unwrap();
}

#[test]
fn a_slot_rename_cannot_discard_either_builtin_even_with_an_explicit_replacement_map() {
    let work = project_workspace("planned_rename_collision");
    let stored = json!({"hullId":"unit","weaponSlots":[{"id":"A","type":"BUILT_IN","locations":[0,1]}],
        "builtInWeapons":{"A":"laser","B":"missile"}});
    write(&work, SHIP, &stored.to_string());
    let session = open_reader_session(&work, None).unwrap().session_id;
    let change = |key: &str, from: Value, to: Value| edit("shipSpec", "unit", key, from, to);
    let mut renamed = stored["weaponSlots"].clone();
    renamed[0]["id"] = json!("B");
    for rename in [
        change("/weaponSlots/0/id", json!("A"), json!("B")),
        change("/weaponSlots", stored["weaponSlots"].clone(), renamed),
    ] {
        for mapping in [json!({"B":"laser"}), json!({"B":"missile"})] {
            let replace = change("/builtInWeapons", stored["builtInWeapons"].clone(), mapping);
            for operations in [[rename.clone(), replace.clone()], [replace, rename.clone()]] {
                let mut builder = FileChangeSetBuilder::new(&work).unwrap();
                let error = stage(&session, &operations, &mut builder).unwrap_err();
                let conflict = error
                    .field_problems()
                    .into_iter()
                    .find(|issue| issue.code == "spec.builtin_slot_conflict")
                    .unwrap();
                assert_eq!(conflict.path, r#"builtInWeapons["B"]"#);
                assert!(builder.staged_changes().is_empty());
            }
        }
    }
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let remove = [
        change("/weaponSlots", stored["weaponSlots"].clone(), json!([])),
        change(
            "/builtInWeapons",
            stored["builtInWeapons"].clone(),
            json!({"B":"missile"}),
        ),
    ];
    stage(&session, &remove, &mut builder).unwrap();
    assert_eq!(
        document(&builder, SHIP)["builtInWeapons"],
        json!({"B":"missile"})
    );
    assert_eq!(
        fs::read_to_string(work.join(SHIP)).unwrap(),
        stored.to_string()
    );
    work.close().unwrap();
}

#[test]
fn a_lone_muzzle_axis_has_a_specific_diagnostic_and_survives_an_unrelated_edit() {
    let work = project_workspace("half_muzzle");
    let path = "data/weapons/unit.wpn";
    let original = json!({"id":"unit","specClass":"beam","width":12,"turretOffsets":[1],"hardpointOffsets":[2]});
    write(&work, path, &original.to_string());
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    for field in ["turretOffsets", "hardpointOffsets"] {
        let operation = edit(
            "weaponSpec",
            "unit",
            &format!("/{field}"),
            original[field].clone(),
            json!([4]),
        );
        let error = stage(&session, &[operation], &mut builder).unwrap_err();
        let issues = error.field_problems();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].path, field);
        assert_eq!(issues[0].code, "spec.coordinate_invalid");
        assert!(issues[0].message.contains("纵坐标"));
        assert!(builder.staged_changes().is_empty());
    }
    stage(
        &session,
        &[edit("weaponSpec", "unit", "/width", json!(12), json!(13))],
        &mut builder,
    )
    .unwrap();
    let mut expected = original.clone();
    expected["width"] = json!(13);
    assert_eq!(document(&builder, path), expected);
    assert_eq!(
        fs::read_to_string(work.join(path)).unwrap(),
        original.to_string()
    );
    drop(builder);
    work.close().unwrap();
}

#[test]
fn mixed_slot_rename_and_existing_incomplete_coordinates_are_checked_on_the_final_candidate() {
    let work = project_workspace("planned_coordinates");
    let stored = json!({"hullId":"unit","hullName":"Old","bounds":[1,2,3],
        "weaponSlots":[{"id":"A.1","type":"BUILT_IN","locations":[1,2]},{"id":"bay","type":"LAUNCH_BAY","locations":[1,2,3,4]}],
        "builtInWeapons":{"A.1":"laser","orphan":"previous"}});
    write(&work, SHIP, &stored.to_string());
    let session = open_reader_session(&work, None).unwrap().session_id;
    let change = |key: &str, from: Value, to: Value| edit("shipSpec", "unit", key, from, to);
    let rename = change("/weaponSlots/0/id", json!("A.1"), json!("B"));
    for (op, path) in [
        (rename.clone(), r#"builtInWeapons["A.1"]"#),
        (change("/bounds/2", json!(3), json!(6)), "bounds"),
        (
            change("/weaponSlots/1/locations/3", json!(4), json!("bad")),
            "weaponSlots[1].locations[3]",
        ),
        (
            change(
                "/weaponSlots/1/locations",
                json!([1, 2, 3, 4]),
                json!({"0":1,"1":2}),
            ),
            "weaponSlots[1].locations",
        ),
    ] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        let err = stage(&session, &[op], &mut builder).unwrap_err();
        assert_eq!(err.field_problems()[0].path, path);
        assert!(builder.staged_changes().is_empty());
    }
    let mapping = change(
        "/builtInWeapons",
        stored["builtInWeapons"].clone(),
        json!({"B":"laser","orphan":"previous"}),
    );
    for operations in [[rename.clone(), mapping.clone()], [mapping, rename]] {
        let mut builder = FileChangeSetBuilder::new(&work).unwrap();
        stage(&session, &operations, &mut builder).unwrap();
        let candidate = document(&builder, SHIP);
        assert_eq!(candidate["bounds"], stored["bounds"]);
        assert_eq!(
            candidate["builtInWeapons"],
            json!({"B":"laser","orphan":"previous"})
        );
        assert_eq!(candidate["weaponSlots"][0]["id"], "B");
    }
    assert_eq!(
        fs::read_to_string(work.join(SHIP)).unwrap(),
        stored.to_string()
    );
    work.close().unwrap();
}

#[test]
fn checks_nested_spec_edits_and_allows_unchanged_full_and_sparse_issues() {
    let work = project_workspace("planned_nested_specs");
    let sparse = "data/hulls/patch.ship";
    for (path, text) in [
        (
            SHIP,
            "{hullId:'unit',hullName:'Old',weaponSlots:[{id:'A',locations:[0,2]},{id:'B'}]}",
        ),
        (sparse, "{hullName:'Old',engineSlots:[{angle:'bad'}]}"),
        (
            "data/weapons/unit.wpn",
            "{id:'unit',specClass:'beam',turretOffsets:[0,0],hardpointOffsets:[0,0],smokeSpec:{cloudDuration:2}}",
        ),
        (
            "data/weapons/proj/unit.proj",
            "{id:'unit',explosionSpec:{duration:2},engineSlots:[{loc:[0,2]}]}",
        ),
    ] {
        write(&work, path, text);
    }
    let session = open_reader_session(&work, None).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let duplicate = edit(
        "shipSpec",
        "unit",
        "/weaponSlots/1/id",
        json!("B"),
        json!("A"),
    );
    let error = stage(&session, &[duplicate], &mut builder).unwrap_err();
    let issues = error.field_problems();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].path, "weaponSlots[1].id");
    assert_eq!(issues[0].code, "spec.slot_id_duplicate");
    let empty = edit(
        "weaponSpec",
        "unit",
        "/turretOffsets",
        json!([0, 0]),
        json!([]),
    );
    let error = stage(&session, &[empty], &mut builder).unwrap_err();
    assert_eq!(error.code(), "spec.weapon_turret_barrel_required");
    for (kind, field, path) in [
        (
            "shipSpec",
            "/weaponSlots/0/locations/1",
            "weaponSlots[0].locations[1]",
        ),
        (
            "weaponSpec",
            "/smokeSpec/cloudDuration",
            "smokeSpec.cloudDuration",
        ),
        (
            "projectile",
            "/explosionSpec/duration",
            "explosionSpec.duration",
        ),
        (
            "projectile",
            "/engineSlots/0/loc/1",
            "engineSlots[0].loc[1]",
        ),
    ] {
        let edit = edit(kind, "unit", field, json!(2), Value::Null);
        let error = stage(&session, &[edit], &mut builder).unwrap_err();
        assert_eq!(error.field_problems()[0].path, path);
    }
    let invalid = edit(
        "shipSpec",
        "patch",
        "/engineSlots/0/angle",
        json!("bad"),
        json!("other"),
    );
    assert!(stage(&session, &[invalid], &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    let edits =
        ["unit", "patch"].map(|id| edit("shipSpec", id, "/hullName", json!("Old"), json!("New")));
    stage(&session, &edits, &mut builder).unwrap();
    assert_eq!(document(&builder, sparse)["engineSlots"][0]["angle"], "bad");
    assert_eq!(document(&builder, SHIP)["weaponSlots"][1]["id"], "B");
    drop(builder);
    work.close().unwrap();
}

#[test]
fn a_cached_composed_value_cannot_authorize_an_edit_after_its_source_changes() {
    let (work, root, session) = fixture();
    let operations = [edit(
        "variant",
        "unit",
        "/goalVariant",
        json!(true),
        json!(false),
    )];
    {
        let mut preview = FileChangeSetBuilder::new(&root).unwrap();
        stage(&session, &operations, &mut preview).unwrap();
        assert_eq!(document(&preview, VARIANT)["goalVariant"], false);
    }
    write(
        &work.join("starsector-core"),
        VARIANT,
        "{variantId:'unit',hullId:'unit',weaponGroups:[],hullMods:['base'],goalVariant:false}",
    );
    let mut changed = FileChangeSetBuilder::new(&root).unwrap();
    assert!(stage(&session, &operations, &mut changed).is_err());
    assert!(changed.staged_changes().is_empty());
    drop(changed);
    work.close().unwrap();
}

#[test]
fn whole_file_consent_cannot_change_an_implicit_file_identity() {
    let work = project_workspace("planned_identity");
    let root = work.join("mods/local");
    let game = work.join("starsector-core");
    write(&root, INFO, "{id:'local'}");
    let path = "data/hulls/skins/fallback.skin";
    write(&root, path, "{hullName:'Keep'}");
    write(
        &game,
        path,
        "{skinHullId:'different',baseHullId:'base',tags:['old']}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let mut operation = edit("skin", "fallback", "/tags/0", json!("old"), json!("new"));
    operation["allowReplace"] = json!(true);
    let error = stage(&session, &[operation], &mut builder).unwrap_err();
    assert_eq!(error.code(), "spec.id_mismatch");
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn replacing_a_sparse_file_checks_newly_required_fields() {
    let work = project_workspace("planned_required_override");
    let root = work.join("mods/local");
    let path = "data/hulls/unit.ship";
    write(&root, INFO, "{id:'local'}");
    write(&root, path, "{hullName:'Patch'}");
    write(
        &work.join("starsector-core"),
        path,
        "{hullId:'unit',tags:['old']}",
    );
    let session = open_reader_session(&root, Some(&work)).unwrap().session_id;
    let mut op = edit("shipSpec", "unit", "/tags/0", json!("old"), json!("next"));
    op["allowReplace"] = json!(true);
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    let issues = stage(&session, &[op], &mut builder)
        .unwrap_err()
        .field_problems();
    assert!(issues.iter().any(|issue| issue.path == "width"));
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    work.close().unwrap();
}

#[test]
fn preserves_the_callers_prior_changes_when_a_target_collides() {
    let (work, root, session) = fixture();
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    builder
        .text_file(SHIP, Some("previous".to_owned()))
        .unwrap();
    let operations = [
        edit(
            "mission",
            "unit",
            "/descriptor/title",
            json!("First"),
            json!("Next"),
        ),
        edit(
            "shipSpec",
            "unit",
            "/hullName",
            json!("First"),
            json!("Next"),
        ),
    ];
    assert!(stage(&session, &operations, &mut builder).is_err());
    assert_eq!(builder.staged_changes().len(), 1);
    assert_eq!(after(&builder, SHIP), "previous");
    drop(builder);
    work.close().unwrap();
}

#[test]
fn rejects_overlaps_identity_changes_unknown_origins_and_missing_values() {
    let (work, root, session) = fixture();
    let valid = edit(
        "shipSpec",
        "unit",
        "/hullName",
        json!("First"),
        json!("Next"),
    );
    let invalid = |field: &str, value: Value| {
        let mut request = valid.clone();
        request[field] = value;
        request
    };
    let mut missing = valid.clone();
    missing.as_object_mut().unwrap().remove("expected");
    let mut cases = vec![
        vec![],
        vec![valid.clone(), valid.clone()],
        vec![
            edit(
                "shipSpec",
                "unit",
                "/extra/parts",
                json!([false, 2]),
                json!([true, 3]),
            ),
            edit(
                "shipSpec",
                "unit",
                "/extra/parts/0",
                json!(false),
                json!(true),
            ),
        ],
    ];
    for value in [
        missing,
        json!([]),
        invalid("path", json!(SHIP)),
        invalid("source", json!("core")),
        invalid("operation", json!("create")),
        invalid("kind", json!("ship")),
        invalid("id", json!("vanilla")),
        invalid("id", json!("../source")),
        invalid("id", json!(" unit ")),
        invalid("expected", Value::Null),
        invalid("expectedMissing", json!(true)),
        invalid("value", json!("First")),
        invalid("field", json!("hullName")),
        invalid("field", json!("/extra/a~2b")),
        edit(
            "shipSpec",
            "unit",
            "/extra/parts/00",
            json!(false),
            json!(true),
        ),
        edit(
            "shipSpec",
            "unit",
            "/extra/parts/2",
            Value::Null,
            json!(true),
        ),
        edit(
            "shipSpec",
            "unit",
            "/extra/missing",
            Value::Null,
            json!(true),
        ),
        edit(
            "shipSpec",
            "unit",
            "/extra/parts/0",
            json!("false"),
            json!(true),
        ),
        json!({"operation":"set_field","kind":"shipSpec","id":"unit","field":"/extra/a~1b~0c","expectedMissing":true,"value":true}),
        edit("shipSpec", "unit", "/hullId", json!("unit"), json!("other")),
        edit(
            "variant",
            "unit",
            "/variantId",
            json!("unit"),
            json!("other"),
        ),
        edit("skin", "unit", "/skinHullId", json!("unit"), json!("other")),
        edit("modInfo", "local", "/id", json!("local"), json!("other")),
        edit(
            "modInfo",
            "local",
            "/replace/0",
            json!("data/old.json"),
            json!("other"),
        ),
        edit("modInfo", "other", "/name", json!("Local"), json!("Other")),
        edit(
            "mission",
            "unit",
            "/list/mission",
            json!("unit"),
            json!("other"),
        ),
        edit(
            "config",
            STRINGS,
            "/group/own",
            json!("First"),
            json!("Other"),
        ),
        edit(
            "config",
            "strings",
            "/group/inherited",
            Value::Null,
            json!("Other"),
        ),
    ] {
        cases.push(vec![value]);
    }
    for operations in cases {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        assert!(
            stage(&session, &operations, &mut builder).is_err(),
            "{operations:?}"
        );
        assert!(builder.staged_changes().is_empty());
    }
    work.close().unwrap();
}

#[test]
fn validates_the_entire_document_before_staging_and_rejects_a_stale_source() {
    let (work, root, session) = fixture();
    let good = edit(
        "shipSpec",
        "unit",
        "/hullName",
        json!("First"),
        json!("Next"),
    );
    for invalid in [
        edit("shipSpec", "unit", "/width", json!(5), json!("invalid")),
        edit(
            "variant",
            "unit",
            "/weaponGroups",
            json!([]),
            json!([{"mode":"UNKNOWN"}]),
        ),
        edit("skillSpec", "unit", "/elite", json!(false), json!(4)),
        edit(
            "mission",
            "unit",
            "/descriptor/title",
            json!("First"),
            json!(123),
        ),
        edit(
            "mission",
            "unit",
            "/text/content",
            json!("Original\r\n"),
            Value::Null,
        ),
        edit(
            "config",
            "strings",
            "/group/own",
            json!("First"),
            json!(false),
        ),
        edit("modInfo", "local", "/name", json!("Local"), json!("")),
    ] {
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let operations = [good.clone(), invalid];
        assert!(
            stage(&session, &operations, &mut builder).is_err(),
            "{operations:?}"
        );
        assert!(builder.staged_changes().is_empty());
    }
    let mut other = FileChangeSetBuilder::new(&work.join("starsector-core")).unwrap();
    assert!(stage(&session, slice::from_ref(&good), &mut other).is_err());
    assert!(other.staged_changes().is_empty());
    drop(other);
    write(&root, SHIP, &SHIP_TEXT.replace("original", "external"));
    let mut builder = FileChangeSetBuilder::new(&root).unwrap();
    assert_eq!(
        stage(&session, &[good], &mut builder).unwrap_err().code(),
        "write.version_conflict"
    );
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    work.close().unwrap();
}
