use super::records::{describe_schema, validate_csv_change, validate_records};
use super::table::{Table, take_projected_rows};
use super::*;
use crate::domain::csv_column_order;
use crate::models::file_content::{CsvContent, CsvDocument, Record, RecordKind};
use crate::parsers::game;
use crate::services::project::query::{external_records, relations as relations_query};
use crate::services::project::test_support::project_workspace;
use crate::services::project::{self, PerformanceTrace, open_project_session_traced};
use crate::services::project_sync::release_project_session;
use crate::test_support::{self, work_counts};
use serde_json::{Map, json};
use std::fs;
use std::slice;

fn document(raw: &str) -> CsvDocument {
    game::read_csv(raw.as_bytes()).unwrap().document
}

#[test]
fn a_plain_edit_avoids_unrelated_core_catalogs_but_spec_edits_and_validation_read_them() {
    let work = project_workspace("validation_shared_ids");
    let local = work.join("local");
    let core = work.join("starsector-core");
    fs::create_dir_all(local.join("data/weapons")).unwrap();
    fs::create_dir_all(core.join("data/weapons/proj")).unwrap();
    let raw = "id,name,OPs\ngun,Cannon,3\n";
    fs::write(local.join("data/weapons/weapon_data.csv"), raw).unwrap();
    fs::write(
        core.join("data/weapons/gun.wpn"),
        r#"{id:"gun",projectileSpecId:"old_missing"}"#,
    )
    .unwrap();
    let session = project::open_reader_session(&local, Some(&work))
        .unwrap()
        .session_id;
    let products = || {
        ["ships", "weapons", "systems", "skills", "projectiles"]
            .map(|name| work_counts::count("core-product", &work.join(name)))
    };
    let before = products();
    for key in [
        CsvTableKey::Ships,
        CsvTableKey::Weapons,
        CsvTableKey::ShipSystems,
        CsvTableKey::Skills,
    ] {
        validate_csv_change(
            &session,
            key,
            &document(raw),
            &document(&raw.replace("Cannon", "Laser")),
        )
        .unwrap();
    }
    let error = validate_csv_change(
        &session,
        CsvTableKey::Weapons,
        &document(raw),
        &document(&raw.replace(",3", ",4.5")),
    )
    .unwrap_err();
    assert_eq!(error.field_problems()[0].code, "csv.value_invalid");
    let after_plain = products();
    let staged = BTreeMap::from([(
        (EntityKind::Weapon, "gun".to_owned()),
        Some(json!({"id":"gun","projectileSpecId":"different"})),
    )]);
    let error = records::validate_csv_with_specs(
        &session,
        CsvTableKey::Weapons,
        &document(raw),
        &document(&raw.replace(",3", ",4")),
        &staged,
        None,
    )
    .unwrap_err();
    assert_eq!(error.field_problems()[0].code, "csv.projectile_missing");
    assert!(error.field_problems()[0].message.contains("different"));
    let report = validate_records(&session, &json!({"kind":"weapon","ids":["gun"]})).unwrap();
    assert!(
        report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["code"] == "csv.projectile_missing"
                && issue["message"].as_str().unwrap().contains("old_missing"))
    );
    let after_full = products();
    release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(after_plain, before, "only the CSV values changed");
    assert_eq!(after_full[1], before[1] + 1);
    // Session initialization already needs the Core projectile catalog.
    assert_eq!(before[4], 1);
    assert_eq!(after_full[4], before[4]);
}

#[test]
fn native_validation_accepts_and_rejects_the_same_cells_as_the_editor() {
    let cases: BTreeMap<CsvTableKey, Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../src/test/fixtures/csv-validation.json"
    )))
    .unwrap();
    assert_eq!(cases.len(), model::csv_table_specs().len());
    for spec in model::csv_table_specs() {
        let table = spec.key;
        let case = &cases[&table];
        let mut row = case["valid"].as_object().unwrap().clone();
        let check = |row: &Map<String, Value>| {
            let original = CsvContent {
                header: row.keys().cloned().collect(),
                records: vec![Record {
                    kind: RecordKind::Data,
                    cells: row
                        .values()
                        .map(|value| value.as_str().unwrap().to_owned())
                        .collect(),
                }],
            };
            let saved = document(&game::write_csv(&original).unwrap());
            assert_eq!(saved.content, original);
            let errors = Table::staged(table, &saved)
                .problems(&CsvValidationContext::default(), None)
                .into_iter()
                .filter(|issue| issue.severity == "error")
                .map(|issue| issue.field)
                .collect::<Vec<_>>();
            assert_eq!(saved.content, original);
            errors
        };
        assert_eq!(check(&row), Vec::<&str>::new(), "{table:?}");
        row.extend(case["invalid"].as_object().unwrap().clone());
        assert_eq!(json!(check(&row)), case["fields"], "{table:?}");
    }
}

#[test]
fn business_identity_and_duplicate_rules_use_physical_rows() {
    for (table, text, expected) in [
        (
            CsvTableKey::Skills,
            "name,id\nA,#archived\nB,#archived\n",
            0,
        ),
        (
            CsvTableKey::CorvusSpawnpoints,
            "faction,system,entityID\nx,A,a\nx,B,b\n",
            1,
        ),
        (CsvTableKey::SimOpponents, "variant id\nsame\nsame\n", 0),
        (
            CsvTableKey::Descriptions,
            "id,type\nx,SHIP\nx,WEAPON\nx,SHIP\n",
            1,
        ),
        (
            CsvTableKey::Weapons,
            "id,name\na,A\n#ignore\n,Heading\nA,Case\na,B\na,C\n",
            1,
        ),
    ] {
        let saved = document(text);
        let problems =
            Table::staged(table, &saved).problems(&CsvValidationContext::default(), None);
        let duplicates = problems
            .iter()
            .filter(|p| p.code == "csv.identity_duplicate")
            .collect::<Vec<_>>();
        assert_eq!(duplicates.len(), expected, "{table:?}");
        if table == CsvTableKey::Weapons {
            assert!(duplicates[0].message.contains("1、5、6"));
        }
        if table == CsvTableKey::Skills {
            assert!(problems.is_empty());
        }
    }
    let saved = document("id\n#not an entity\n\n");
    assert!(
        Table::staged(CsvTableKey::Ships, &saved)
            .problems(&CsvValidationContext::default(), None)
            .is_empty()
    );
    let saved = document("id\nsample\n");
    let problems =
        Table::staged(CsvTableKey::Ships, &saved).problems(&CsvValidationContext::default(), None);
    for field in ["mass", "shield type"] {
        assert!(
            problems
                .iter()
                .any(|p| p.code == "csv.column_missing" && p.field == field)
        );
        assert!(
            problems
                .iter()
                .any(|p| p.code == "csv.value_invalid" && p.field == field)
        );
    }
}

#[test]
fn same_table_references_use_candidate_ids_and_external_layers() {
    let mut context = CsvValidationContext {
        complete: true,
        ..Default::default()
    };
    context
        .sources
        .insert("csv:commodities.id".into(), vec!["old".into()]);
    context
        .sources
        .insert("external:csv:commodities.id".into(), vec!["outside".into()]);
    let saved = document("id,demand class\nlocal,new\nnew,outside\nother,old\n#old,\n");
    let problems = Table::staged(CsvTableKey::Commodities, &saved).problems(&context, None);
    let missing = problems
        .iter()
        .filter(|p| p.code == "csv.reference_missing")
        .collect::<Vec<_>>();
    assert_eq!(missing.len(), 1);
    assert!(missing[0].message.contains("old"));
    assert_eq!(missing[0].severity, "error");
    context.complete = false;
    let problems = Table::staged(CsvTableKey::Commodities, &saved).problems(&context, None);
    assert!(
        problems
            .iter()
            .any(|p| p.code == "csv.reference_missing" && p.severity == "warning")
    );
}

#[test]
fn relationships_use_the_matching_ship_weapon_and_skill_branches() {
    let mut context = CsvValidationContext {
        complete: true,
        ..Default::default()
    };
    context.entities.insert(
        "ship:s".into(),
        json!({"hullSize":"CRUISER","weaponSlots":[]}),
    );
    context.entities.insert(
        "weapon:w".into(),
        json!({"specClass":"beam","type":"ENERGY"}),
    );
    context
        .entities
        .insert("skill:k".into(), json!({"governingAptitude":"tech"}));
    context
        .entities
        .insert("skin:paint".into(), json!({"baseHullId":"s"}));
    context
        .entities
        .insert("variant:v".into(), json!({"hullId":"paint"}));
    context
        .sources
        .insert("aptitudeEffect:tech".into(), vec!["k".into()]);
    for (table, text, codes) in [
        (
            CsvTableKey::Ships,
            "id,mass,shield type,min crew,max crew,hints,breakProb\ns,10,NONE,3,2,CARRIER,1.1\n",
            &["csv.range_order", "csv.hint.CARRIER", "csv.number_range"][..],
        ),
        (
            CsvTableKey::Weapons,
            "id,name,damage/shot,hints\nw,Gun,2,\"CONSERVE_2,DIRECT_AIM\"\n",
            &[
                "csv.branch_field",
                "csv.hint.CONSERVE_BRANCH",
                "csv.hint.DIRECT_AIM",
            ],
        ),
        (
            CsvTableKey::ShipSystems,
            "id,name,noDissipation,noHardDissipation,max uses\na,Demo,TRUE,true,0\n",
            &["csv.dissipation_flags", "csv.uses_zero", "csv.spec_missing"],
        ),
        (
            CsvTableKey::Skills,
            "id,name,order,tier,icon,description\nk,Skill,1,2,,\n",
            &["csv.aptitude_override", "csv.image_empty"],
        ),
        (
            CsvTableKey::Wings,
            "id,variant\nAlpha_WING,v\n",
            &["csv.wing_suffix", "csv.wing_hull"],
        ),
        (
            CsvTableKey::Hullmods,
            "id,sModDesc,hiddenEverywhere,unlocked\nx,%d,true,true\n",
            &["csv.format_invalid", "csv.hidden_flags"],
        ),
        (
            CsvTableKey::Industries,
            "id,upgrade\nx,x\n",
            &["csv.self_reference"],
        ),
        (
            CsvTableKey::SpecialItems,
            "id,plugin,plugin params\nitem,com.fs.starfarer.api.campaign.impl.items.MultiBlueprintItemPlugin,missing\n",
            &["csv.blueprint_tag.\"missing\""],
        ),
    ] {
        let saved = document(text);
        let problems = Table::staged(table, &saved).problems(&context, None);
        for code in codes {
            assert!(problems.iter().any(|p| p.code == *code), "{table:?} {code}");
        }
    }
    for (kind, burst, reason) in [
        ("MISSILE", 1, Some("burst size")),
        ("MISSILE", 2, None),
        ("ENERGY", 2, Some("导弹武器")),
    ] {
        context.entities.insert(
            "weapon:w".into(),
            json!({"type":kind, "specClass":"projectile"}),
        );
        let saved = document(&format!(
            "id,name,burst size,hints\nw,Gun,{burst},RESET_BARREL_INDEX_ON_BURST\n"
        ));
        let problems = Table::staged(CsvTableKey::Weapons, &saved).problems(&context, None);
        let hint = problems
            .iter()
            .find(|p| p.code == "csv.hint.RESET_BARREL_INDEX_ON_BURST");
        match reason {
            Some(expected) => assert!(hint.unwrap().message.contains(expected)),
            None => assert!(hint.is_none()),
        }
    }
    for (desc, invalid) in [
        ("%1$s and %%", false),
        ("%10$s", false),
        ("%11$s", true),
        ("30%", true),
    ] {
        let saved = document(&format!("id,desc\naddon,{desc}\n"));
        let problems = Table::staged(CsvTableKey::Hullmods, &saved).problems(&context, None);
        assert_eq!(
            problems.iter().any(|p| p.code == "csv.format_invalid"),
            invalid,
            "{desc}"
        );
    }
    let saved = document("id,type,text1\npaint,SHIP,Sample\n");
    assert!(
        Table::staged(CsvTableKey::Descriptions, &saved)
            .problems(&context, None)
            .is_empty()
    );
}

#[test]
fn every_external_kind_describes_its_actual_asset() {
    let kinds = external_records::record_kinds().collect::<Vec<_>>();
    assert_eq!(kinds.len(), 24);
    for kind in kinds {
        let result = describe_schema(&json!({"kind":kind})).unwrap();
        let size = serde_json::to_vec(&result).unwrap().len();
        assert!(size <= 256 * 1024, "{kind} schema exceeds one page: {size}");
        assert_eq!(result["kind"], kind);
        let schema = &result["schema"];
        if let Some(table) = schema["table"].as_str() {
            assert_eq!(
                schema,
                csv_column_order::csv_schema(CsvTableKey::from_key(table).unwrap())
            );
        } else {
            assert!(
                schema["sections"].is_array() || schema["root"].is_object(),
                "{kind}"
            );
        }
    }
    let gun = describe_schema(&json!({"kind":"weapon"})).unwrap();
    assert_eq!(gun["schema"]["table"], "weapons");
    let spec = describe_schema(&json!({"kind":"weaponSpec"})).unwrap();
    assert_eq!(spec["schema"]["id"], "spec-weapon");
    for invalid in [
        json!({}),
        json!(["ship"]),
        json!({"kind":"weapons"}),
        json!({"kind":"ship","ids":[]}),
    ] {
        assert!(describe_schema(&invalid).is_err());
    }
}

#[test]
fn record_validation_filters_local_ids_and_preserves_actual_cells() {
    let work = project_workspace("csv_external_report");
    let local = work.join("mods/local");
    fs::create_dir_all(local.join("data/weapons")).unwrap();
    fs::create_dir_all(local.join("data/variants")).unwrap();
    fs::create_dir_all(local.join("data/missions/sample")).unwrap();
    fs::create_dir_all(work.join("starsector-core")).unwrap();
    let file = local.join("data/weapons/weapon_data.csv");
    fs::write(&file, "id,OPs,name,OPs\r\n#one,1,Ignore,2\r\ngun,1,\"a\r\n星🚀\",\"1.50\"\r\ngun,12.5\r\nother,bad,Other\r\n").unwrap();
    fs::write(
        local.join("data/weapons/gun.wpn"),
        "{id:'gun',specClass:'projectile',projectileSpecId:'gone',muzzleFlashSpec:{particleCount:1}}",
    )
    .unwrap();
    fs::write(
        local.join("data/variants/demo.variant"),
        r#"{variantId:"demo",hullId:"ship",weaponGroups:[{mode:"invalid",weapons:{}}]}"#,
    )
    .unwrap();
    fs::write(
        local.join("data/missions/mission_list.csv"),
        "mission\nsample\n",
    )
    .unwrap();
    fs::write(
        local.join("data/missions/sample/descriptor.json"),
        r#"{title:5}"#,
    )
    .unwrap();
    let manifest = open_project_session_traced(
        &local,
        Some(&work),
        &mut PerformanceTrace::new("validation.report"),
    )
    .unwrap();
    let session = &manifest.session_id;
    for input in [
        json!({"ids":["gun"]}),
        json!({"kind":"unknown"}),
        json!({"kind":null}),
        json!({"kind":"weapon","ids":null}),
        json!({"kind":"weapon","ids":[]}),
        json!({"kind":"weapon","ids":[""]}),
        json!({"kind":"weapon","ids":["a","a"]}),
        json!({"kind":"weapon","extra":true}),
        json!(["weapon"]),
    ] {
        assert!(validate_records(session, &input).is_err(), "{input}");
    }
    let query = json!({"kind":"weapon","ids":["gun","gone"]});
    let result = validate_records(session, &query).unwrap();
    assert_eq!(result["checkedCount"], 2);
    assert_eq!(result["missingIds"], json!(["gone"]));
    assert_eq!(result["valid"], false);
    let issues = result["issues"].as_array().unwrap();
    assert!(issues.iter().any(|i| i["code"] == "csv.identity_duplicate"));
    assert!(
        issues
            .iter()
            .any(|i| i["code"] == "csv.projectile_missing" && i["severity"] == "error")
    );
    let invalid = issues
        .iter()
        .filter(|i| i["code"] == "csv.value_invalid")
        .collect::<Vec<_>>();
    assert_eq!(invalid.len(), 2);
    for (issue, raw, line, column) in [(invalid[0], "\"1.50\"", 4, 6), (invalid[1], "12.5", 5, 5)] {
        assert_eq!(issue["column"], "OPs");
        assert_eq!(issue["raw"], raw);
        assert_eq!(issue["id"], "gun");
        assert_eq!(issue["location"]["line"], line);
        assert_eq!(issue["location"]["column"], column);
        assert_eq!(issue["location"]["path"], "data/weapons/weapon_data.csv");
        assert!(issue["location"]["rowKey"].is_string());
    }
    let before = work_counts::count("read", &file);
    assert_eq!(validate_records(session, &query).unwrap(), result);
    assert_eq!(work_counts::count("read", &file), before);
    let all = validate_records(session, &json!({})).unwrap();
    let issues = all["issues"].as_array().unwrap();
    for path in [
        "muzzleFlashSpec.length",
        "turretOffsets",
        "hardpointOffsets",
    ] {
        assert!(issues.iter().any(|i| i["kind"] == "weaponSpec"
            && i["path"] == path
            && i["location"]["path"] == "data/weapons/gun.wpn"));
    }
    assert!(
        issues
            .iter()
            .any(|i| i["kind"] == "variant" && i["id"] == "demo")
    );
    assert!(
        issues
            .iter()
            .any(|i| i["kind"] == "mission" && i["path"] == "descriptor.title")
    );
    assert!(
        issues
            .iter()
            .any(|i| i["kind"] == "weapon" && i["id"] == "other")
    );
    assert_eq!(
        all["errorCount"],
        issues.iter().filter(|v| v["severity"] == "error").count()
    );
    assert!(
        lock_ready_session(&session_handle(session).unwrap())
            .unwrap()
            .loaded_edit_targets
            .is_empty()
    );
    release_project_session(session).unwrap();
    assert!(validate_records(session, &query).is_err());
    work.close().unwrap();
}

#[test]
fn a_changed_missing_projectile_is_a_new_error_on_the_same_weapon() {
    let work = project_workspace("changed_projectile");
    let local = work.join("mods/local");
    fs::create_dir_all(local.join("data/weapons")).unwrap();
    fs::create_dir_all(work.join("starsector-core")).unwrap();
    fs::write(
        local.join("data/weapons/gun.wpn"),
        r#"{id:"gun",projectileSpecId:"gone"}"#,
    )
    .unwrap();
    let manifest = open_project_session_traced(
        &local,
        Some(&work),
        &mut PerformanceTrace::new("validation.projectile"),
    )
    .unwrap();
    let check = |projectile: &str| {
        let specs = BTreeMap::from([(
            (EntityKind::Weapon, "gun".to_owned()),
            Some(json!({"id":"gun","projectileSpecId":projectile})),
        )]);
        records::validate_csv_with_specs(
            &manifest.session_id,
            CsvTableKey::Weapons,
            &document("id,name,OPs\ngun,First,1\n"),
            &document("id,name,OPs\ngun,First,2\n"),
            &specs,
            None,
        )
    };
    check("gone").unwrap();
    let error = check("new_missing").unwrap_err();
    assert_eq!(error.field_problems()[0].code, "csv.projectile_missing");
    assert!(error.field_problems()[0].message.contains("new_missing"));
    release_project_session(&manifest.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn field_edits_check_only_changed_records_and_keep_physical_error_positions() {
    let root = project_workspace("csv_change_footprint");
    let id =
        open_project_session_traced(&root, None, &mut PerformanceTrace::new("validation.rows"))
            .unwrap()
            .session_id;
    let mut table = String::from("id,name,OPs,OPs\r\n#comment,unchanged,1\r\n\r\n");
    for index in 0..5000 {
        table.push_str(&format!("w{index},武器{index},2,3\r\n"));
    }
    table.push_str("last,\"line\r\n二🌠\",2,\"3\"\r\nshort,z,5\r\n");
    let before = document(&table);
    for (value, invalid) in [("4", false), ("2.5", true)] {
        let text = table
            .replace("二🌠\",2,\"3\"", &format!("二🌠\",2,\"{value}\""))
            .replace("short,z,5", "short,z,7");
        let after = document(&text);
        take_projected_rows();
        let result = validate_csv_change(&id, CsvTableKey::Weapons, &before, &after);
        let rows = take_projected_rows();
        assert_eq!(result.is_err(), invalid);
        if let Err(error) = result {
            let issues = error.field_problems();
            assert_eq!(issues.len(), 1);
            assert_eq!(issues[0].code, "csv.value_invalid");
            let location = issues[0].location.as_ref().unwrap();
            assert_eq!((location.line, location.column), (Some(5005), Some(8)));
            assert!(
                issues[0].message.starts_with("第 5003 行 / OPs = \"2.5\""),
                "{}",
                issues[0].message
            );
        }
        assert_eq!(rows, 4, "two old and two actual rendered records");
    }
    release_project_session(&id).unwrap();
    root.close().unwrap();
}

#[test]
fn field_edit_checks_match_the_full_validator_for_short_records_duplicates_and_dependencies() {
    let work = project_workspace("csv_change_equivalence");
    let root = work.join("local");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(work.join("starsector-core/data")).unwrap();
    let session = open_project_session_traced(
        &root,
        Some(&work),
        &mut PerformanceTrace::new("validation.delta"),
    )
    .unwrap()
    .session_id;
    let weapons = "id,name,OPs,OPs\na,A,1,2\na,B,3,1.5\nb,B,4\n#c,C,1\n";
    let local = "id,demand class\na,b\nb,b\nc,b\n";
    let descriptions = "id,type,text1\na,SHIP,One\na,WEAPON,Two\n";
    let mut cases = vec![
        (
            CsvTableKey::Commodities,
            local,
            local.replace("a,b", "a,c"),
            true,
        ),
        (
            CsvTableKey::Commodities,
            local,
            local.replace("a,b", "a,absent"),
            false,
        ),
        (
            CsvTableKey::Commodities,
            local,
            local.replace("b,b", "x,x"),
            false,
        ),
        (
            CsvTableKey::Descriptions,
            descriptions,
            descriptions.replace("SHIP", "WEAPON"),
            false,
        ),
        (
            CsvTableKey::Descriptions,
            descriptions,
            descriptions.replace("One", "Different"),
            true,
        ),
    ];
    for (from, to, ok) in [
        ("a,B,3,1.5", "a,Y,3,1.5", true),
        ("a,A,1,2", "a,A,1,2.5", false),
        ("a,B,3,1.5", "a,B,3,2.5", false),
        ("b,B,4", "b,B,4,4.5", false),
        ("b,B,4", "b,B,4,5", true),
        ("b,B,4", "a,B,4", false),
        ("#c,C,1", "a,C,1", false),
        ("#c,C,1", "#c,C,1\nb,B,4", false),
        ("id,name", "id,label", false),
    ] {
        cases.push((CsvTableKey::Weapons, weapons, weapons.replace(from, to), ok));
    }
    for (key, from, to, ok) in cases {
        let (before, after) = (document(from), document(&to));
        let full = records::validate_csv_with_specs(
            &session,
            key,
            &before,
            &after,
            &BTreeMap::new(),
            None,
        );
        let fields = validate_csv_change(&session, key, &before, &after);
        assert_eq!(full.is_ok(), ok, "full baseline: {to}: {full:?}");
        let problems = |result: AppResult<()>| {
            result
                .err()
                .map(|error| (error.code(), json!(error.field_problems())))
        };
        assert_eq!(problems(fields), problems(full), "{key:?}: {to}");
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn submitted_changes_reject_new_issues_and_replacement_of_invalid_text() {
    let work = project_workspace("csv_external_change");
    let local = work.join("mods/local");
    fs::create_dir_all(local.join("data/weapons")).unwrap();
    fs::create_dir_all(work.join("starsector-core")).unwrap();
    let manifest = open_project_session_traced(
        &local,
        Some(&work),
        &mut PerformanceTrace::new("validation.change"),
    )
    .unwrap();
    let session = &manifest.session_id;
    let before = document("id,name,OPs\ngun,Old,1.5\nb,Other,2\n");
    let check =
        |text: &str| validate_csv_change(session, CsvTableKey::Weapons, &before, &document(text));
    check("id,name,OPs\ngun,New,1.5\nb,Other,2\n").unwrap();
    check("id,name,OPs\ngun,New,1\nb,Other,2\n").unwrap();
    for (candidate, expected) in [
        ("id,name,OPs\ngun,Old,2.5\nb,Other,2\n", "csv.value_invalid"),
        (
            "id,name,OPs\ngun,Old,1.5\nb,Other,3.5\n",
            "csv.value_invalid",
        ),
        (
            "id,name,OPs\ngun,Old,1.5\ngun,Other,2\n",
            "csv.identity_duplicate",
        ),
        ("id,OPs\ngun,1.5\nb,2\n", "csv.column_missing"),
    ] {
        let error = check(candidate).unwrap_err();
        assert!(
            error.field_problems().iter().any(|i| i.code == expected),
            "{error}"
        );
    }
    let old = document("variant id\nv\n");
    let new = document("variant id\nanother\n");
    let error = validate_csv_change(session, CsvTableKey::SimOpponents, &old, &new).unwrap_err();
    assert_eq!(error.field_problems()[0].code, "csv.variant_missing");
    release_project_session(session).unwrap();
    work.close().unwrap();
}

#[test]
fn literal_registration_reports_mission_directory_collisions_by_windows_name() {
    let root = project_workspace("mission_directory_key");
    fs::create_dir_all(root.join("data/missions")).unwrap();
    fs::write(
        root.join("data/missions/mission_list.csv"),
        "mission,name\nprobe,First\nProbe,Second\n probe. ,Third\n#probe,Disabled\nNUL,Reserved\n",
    )
    .unwrap();
    let session = open_project_session_traced(
        &root,
        None,
        &mut PerformanceTrace::new("validation.directory"),
    )
    .unwrap()
    .session_id;
    let report = validate_records(&session, &json!({"kind":"mission"})).unwrap();
    release_project_session(&session).unwrap();
    root.close().unwrap();
    let issues = report["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 4, "{report}");
    for (row, id) in ["probe", "Probe", " probe. "].iter().enumerate() {
        assert_eq!(issues[row]["id"], *id);
        assert_eq!(issues[row]["conflictingRows"], json!([1, 2, 3]));
    }
    assert_eq!(issues[3]["code"], "mission.identity_invalid");
}

#[test]
fn validation_uses_exact_mission_rows_and_exposes_descriptor_collisions() {
    let work = project_workspace("csv_raw_missions");
    fs::create_dir_all(work.join("data/missions/alone")).unwrap();
    fs::create_dir_all(work.join("data/weapons")).unwrap();
    fs::write(
        work.join("data/missions/alone/descriptor.json"),
        "{title:7}",
    )
    .unwrap();
    fs::write(
        work.join("data/missions/mission_list.csv"),
        "mission,name\n alone ,Only\n probe ,Spaced\nprobe,Plain\n   ,Blank\n",
    )
    .unwrap();
    fs::write(
        work.join("data/weapons/weapon_data.csv"),
        "name,id\nBlank,   \n",
    )
    .unwrap();
    let session =
        open_project_session_traced(&work, None, &mut PerformanceTrace::new("validation.raw"))
            .unwrap()
            .session_id;
    let validate =
        |id: &str| validate_records(&session, &json!({"kind":"mission","ids":[id]})).unwrap();
    let report = validate(" alone ");
    assert_eq!(report["checkedCount"], 1);
    assert_eq!(report["missingIds"], json!([]));
    assert!(
        report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == " alone "
                && i["path"] == "descriptor.title"
                && i["location"]["path"] == "data/missions/alone/descriptor.json")
    );
    assert_eq!(validate("alone")["missingIds"], json!(["alone"]));
    for (id, row) in [(" probe ", 2), ("probe", 3)] {
        let report = validate(id);
        assert_eq!(report["checkedCount"], 1);
        let issue = &report["issues"][0];
        assert_eq!(issue["code"], "mission.identity_duplicate");
        assert_eq!(issue["id"], id);
        assert_eq!(issue["row"], row);
        assert_eq!(issue["directoryId"], "probe");
        assert_eq!(issue["conflictingRows"], json!([2, 3]));
        assert!(issue["location"]["rowKey"].is_string());
    }
    let blank = validate("   ");
    assert_eq!(blank["issues"][0]["code"], "mission.identity_invalid");
    let csv = validate_records(&session, &json!({"kind":"weapon","ids":["   "]})).unwrap();
    assert_eq!(csv["checkedCount"], 1);
    assert!(
        csv["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["code"] == "csv.identity_whitespace")
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn validation_advice_uses_the_scalar_parser_for_hex_and_suffixes() {
    let saved = document("id,min spread,max spread\nw,0x1.8p1D, 2f \n");
    let issues = Table::staged(CsvTableKey::Weapons, &saved)
        .problems(&CsvValidationContext::default(), None);
    assert!(issues.iter().any(|i| i.code == "csv.spread_order"));
    assert!(
        !issues.iter().any(
            |i| i.code == "csv.value_invalid" && matches!(i.field, "min spread" | "max spread")
        )
    );
}

#[test]
fn validation_distinguishes_later_specs_from_missing_projectiles() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("csv_layer_visibility");
    let local = work.join("mods/local");
    let reference = work.join("mods/upstream");
    fs::create_dir_all(work.join("starsector-core/data/weapons")).unwrap();
    fs::create_dir_all(local.join("data/weapons")).unwrap();
    fs::create_dir_all(reference.join("data/weapons/proj")).unwrap();
    fs::write(local.join("mod_info.json"), r#"{id:"local"}"#).unwrap();
    fs::write(reference.join("mod_info.json"), r#"{id:"peer"}"#).unwrap();
    fs::write(
        local.join("data/weapons/weapon_data.csv"),
        "id,name\nother,Other\nown,Own\nbase,Base\n",
    )
    .unwrap();
    fs::write(
        local.join("data/weapons/own.wpn"),
        r#"{id:"own",projectileSpecId:"later"}"#,
    )
    .unwrap();
    fs::write(
        reference.join("data/weapons/other.wpn"),
        r#"{id:"other",projectileSpecId:"gone"}"#,
    )
    .unwrap();
    fs::write(
        reference.join("data/weapons/proj/later.proj"),
        r#"{id:"later"}"#,
    )
    .unwrap();
    fs::write(
        reference.join("data/weapons/alt.wpn"),
        r#"{id:"base",projectileSpecId:"alt"}"#,
    )
    .unwrap();
    fs::write(
        work.join("starsector-core/data/weapons/base.wpn"),
        r#"{id:"base",projectileSpecId:"base_shot"}"#,
    )
    .unwrap();
    let open = |path: &Path| {
        open_project_session_traced(
            path,
            Some(&work),
            &mut PerformanceTrace::new("validation.layers"),
        )
        .unwrap()
        .session_id
    };
    let session = open(&local);
    let upstream = open(&reference);
    let mut results = Vec::new();
    for order in [
        vec![session.clone(), upstream.clone()],
        vec![upstream.clone(), session.clone()],
    ] {
        project::set_reference_order(order).unwrap();
        project::set_reference_sources(slice::from_ref(&upstream)).unwrap();
        let get = external_records::get_records(
            &session,
            &json!({"kind":"weaponSpec","ids":["other"],"fields":["projectileSpecId"]}),
        )
        .unwrap();
        let explain = relations_query::explain_source(
            &session,
            &json!({"kind":"weaponSpec","id":"other","field":"projectileSpecId"}),
        )
        .unwrap();
        let report = validate_records(&session, &json!({"kind":"weapon"})).unwrap();
        results.push((get, explain, report));
    }
    project::set_reference_sources(&[]).unwrap();
    project::set_reference_order(vec![]).unwrap();
    for id in [upstream, session] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
    for ((get, source, report), scope) in results.iter().zip(["following", "preceding"]) {
        assert_eq!(get["records"][0]["source"]["compositionScope"], scope);
        assert_eq!(source["source"]["compositionScope"], scope);
        assert_eq!(source["value"], "gone");
        assert_eq!(report["sourceScope"][scope], json!(["peer"]));
        let issues = report["issues"].as_array().unwrap();
        let issue = |id: &str| {
            issues
                .iter()
                .find(|i| {
                    i["id"] == id
                        && (i["code"] == "csv.projectile_missing"
                            || i["code"] == "csv.spec_missing")
                })
                .unwrap()
        };
        let other = issue("other");
        if scope == "following" {
            assert_eq!(other["code"], "csv.spec_missing");
            assert_eq!(other["excludedSources"], json!(["peer"]));
            let reason = other["message"].as_str().unwrap();
            for fragment in ["other", "peer", "排在当前 Mod 之后"] {
                assert!(reason.contains(fragment), "{reason}");
            }
            assert_eq!(issue("own")["excludedSources"], json!(["peer"]));
            assert!(
                issue("base")["message"]
                    .as_str()
                    .unwrap()
                    .contains("base_shot")
            );
        } else {
            assert_eq!(other["code"], "csv.projectile_missing");
            assert!(other["message"].as_str().unwrap().contains("gone"));
            assert!(other.get("excludedSources").is_none());
            assert!(
                issues
                    .iter()
                    .all(|i| i["id"] != "own" || i["code"] != "csv.projectile_missing")
            );
            assert!(issue("base")["message"].as_str().unwrap().contains("alt"));
        }
    }
}
