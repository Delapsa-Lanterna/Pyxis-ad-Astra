use super::records::{describe_schema, validate_csv_change, validate_records};
use super::table::Table;
use super::*;
use crate::domain::csv_column_order;
use crate::models::file_content::{CsvContent, CsvDocument, Record, RecordKind};
use crate::parsers::game;
use crate::services::project::query::external_records;
use crate::services::project::test_support::project_workspace;
use crate::services::project::{PerformanceTrace, open_project_session_traced};
use crate::services::project_sync::release_project_session;
use crate::test_support::work_counts;
use serde_json::{Map, json};
use std::fs;

fn document(raw: &str) -> CsvDocument {
    game::read_csv(raw.as_bytes()).unwrap().document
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
        json!({"kind":"weapon","ids":[" "]}),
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
