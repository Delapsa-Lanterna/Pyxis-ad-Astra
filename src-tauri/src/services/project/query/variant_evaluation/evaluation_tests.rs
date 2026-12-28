use super::{compare_variants, evaluate_variant, joint_edit};
use crate::models::{JointEditKind, JointEditRoot};
use crate::services::project;
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
use crate::test_support::{self, work_counts};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::slice;
use walkdir::WalkDir;

const WEAPONS: &str = "data/weapons/weapon_data.csv";
const ROOT: &str = "data/variants/ships/fixture.variant";

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn setup(root: &Path) {
    write(root, "mod_info.json", r#"{"id":"fixture"}"#);
    write(
        root,
        "data/hulls/ship_data.csv",
        "id,ordnance points,max flux,flux dissipation,fighter bays,shield type,shield upkeep\nbase,55,500,40,2,OMNI,0.5\n",
    );
    write(
        root,
        "data/hulls/base.ship",
        r#"{
        "hullId":"base","hullSize":"FRIGATE","builtInMods":["fixed"],
        "builtInWeapons":{"fixed":"light"},"builtInWings":["patrol"],
        "weaponSlots":[
          {"id":"fixed","type":"ENERGY","size":"SMALL"},
          {"id":"main","type":"ENERGY","size":"MEDIUM"},
          {"id":"system","type":"SYSTEM","size":"SMALL"},
          {"id":"port","type":"STATION_MODULE"},{"id":"starboard","type":"STATION_MODULE"}
        ]}"#,
    );
    write(
        root,
        "data/hulls/skins/skin.skin",
        r#"{
        "skinHullId":"skin","baseHullId":"base","ordnancePoints":70,
        "weaponSlotChanges":{"main":{"type":"HYBRID"}},"builtInMods":["skinmod"]
    }"#,
    );
    write(
        root,
        "data/weapons/light.wpn",
        r#"{"id":"light","type":"ENERGY","size":"SMALL"}"#,
    );
    write(
        root,
        "data/weapons/heavy.wpn",
        r#"{"id":"heavy","type":"BALLISTIC","size":"MEDIUM"}"#,
    );
    write(root, WEAPONS, "id,OPs\nlight,3\nheavy,8\n");
    write(root, "data/hulls/wing_data.csv", "id,op cost\npatrol,6.5\n");
    write(
        root,
        "data/hullmods/hull_mods.csv",
        "id,cost_frigate,script\nfixed,13,mod.AdjustCosts\nskinmod,12\nordinary,5\npermanent,4\nspecial,8\n",
    );
    write(
        root,
        "data/config/settings.json",
        r#"{"fluxPerCapacitor":250,"dissipationPerVent":12}"#,
    );
    write(
        root,
        ROOT,
        r#"{
        "variantId":"fixture","hullId":"skin","fluxVents":2,"fluxCapacitors":3,
        "hullMods":["fixed","ordinary","ordinary","permanent","special"],
        "permaMods":["permanent","special"],"sMods":["special"],"sModdedBuiltIns":["fixed"],
        "wings":["patrol","patrol"],
        "weaponGroups":[{"weapons":{"fixed":"light","main":"heavy"}}],
        "modules":[{"port":"sub"},{"starboard":"sub"}]
    }"#,
    );
    write(
        root,
        "data/variants/sub.variant",
        r#"{"variantId":"sub","hullId":"base","fluxVents":4}"#,
    );
}

fn invalid_hull(hull: &str, skin: &str, field: &str) {
    let work = project_workspace("joint_invalid_hull");
    let path = "data/hulls/base.ship";
    write(&work, path, hull);
    write(&work, "data/hulls/skins/skin.skin", skin);
    write(&work, ROOT, r#"{"variantId":"fixture","hullId":"skin"}"#);
    let manifest = project::open_reader_session(&work, None).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Skin,
        id: "skin".into(),
    };
    for error in [
        joint_edit::query_joint_edit(&root).unwrap_err(),
        evaluate_variant(&root.session_id, &json!({"id":"fixture"})).unwrap_err(),
    ] {
        assert_eq!(error.code(), "config.shape_invalid");
        let location = error.diagnostic().location.unwrap();
        assert_eq!(location.field.as_deref(), Some(field));
        let expected = if field.starts_with("removeEngineSlots") {
            "data/hulls/skins/skin.skin"
        } else {
            path
        };
        assert!(Path::new(location.path.as_ref().unwrap()).ends_with(expected));
    }
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn joint_invalid_engine_reports_slot_on_both_read_paths() {
    invalid_hull(
        r#"{"hullId":"base","engineSlots":[null]}"#,
        r#"{"skinHullId":"skin","baseHullId":"base","engineSlotChanges":{"0":{"angle":10}}}"#,
        "engineSlots[0]",
    );
}

#[test]
fn joint_invalid_root_reports_the_candidate_ship_file() {
    let work = project_workspace("joint_invalid_root");
    write(&work, "data/hulls/base.ship", r#"{"hullId":"base"}"#);
    let manifest = project::open_reader_session(&work, None).unwrap();
    for value in [json!([]), json!(1), json!(false), Value::Null] {
        let candidate = json!({
            "root":{"sessionId":manifest.session_id,"modRoot":manifest.mod_root,"kind":"ship","id":"base"},
            "values":{(json!(["spec","ship","base"]).to_string()):{"state":"present","value":value}},
            "newSources":[]
        });
        let error =
            joint_edit::query_joint_edit_request(&serde_json::from_value(candidate).unwrap())
                .unwrap_err();
        assert_eq!(error.code(), "config.shape_invalid");
        let location = error.diagnostic().location.unwrap();
        assert!(Path::new(location.path.as_ref().unwrap()).ends_with("data/hulls/base.ship"));
    }
    release_project_session(&manifest.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn joint_invalid_engine_removal_identifies_the_physical_skin_item() {
    for value in [json!(false), Value::Null] {
        invalid_hull(
            r#"{"hullId":"base","engineSlots":[{}]}"#,
            &json!({"skinHullId":"skin","baseHullId":"base","removeEngineSlots":[value]})
                .to_string(),
            "removeEngineSlots[0]",
        );
    }
}

#[test]
fn joint_engine_removal_uses_original_indices_and_changes_use_the_compacted_list() {
    let work = project_workspace("joint_engine_indices");
    write(
        &work,
        "data/hulls/base.ship",
        r#"{"hullId":"base","engineSlots":[{"id":"A"},{"id":"B"},{"id":"C"},{"id":"D"}]}"#,
    );
    write(
        &work,
        "data/hulls/skins/skin.skin",
        r#"{"skinHullId":"skin","baseHullId":"base","removeEngineSlots":[0.0,"2",0,"0.75",4294967296,2147483648,9],"engineSlotChanges":{"+01":{"angle":10}}}"#,
    );
    let manifest = project::open_reader_session(&work, None).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Skin,
        id: "skin".into(),
    };
    let hull = joint_edit::query_joint_edit(&root).unwrap().hull.unwrap();
    assert_eq!(
        hull.spec["engineSlots"],
        json!([{"id":"B"},{"id":"D","angle":10}])
    );
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn evaluates_skin_equipment_and_shared_modules_without_changing_the_source() {
    let work = project_workspace("variant_evaluate");
    setup(&work);
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let original = fs::read(work.join(ROOT)).unwrap();
    let before = work_counts::count("joint-csv-index", &work.join(WEAPONS));
    let input = json!({"id":"fixture"});
    let result = evaluate_variant(&session, &input).unwrap();
    assert_eq!(result["id"], "fixture");
    assert_eq!(result["source"]["kind"], "local");
    assert_eq!(result["source"]["path"], ROOT);
    assert_eq!(result["hullId"], "skin");
    assert_eq!(result["hullSize"], "FRIGATE");
    assert_eq!(result["opTotal"], 70);
    assert_eq!(result["opUsed"], 25);
    assert_eq!(result["opRemaining"], 45);
    assert_eq!(result["capacity"].as_f64(), Some(1250.0));
    assert_eq!(result["dissipation"].as_f64(), Some(64.0));
    assert_eq!(result["shieldFlux"].as_f64(), Some(20.0));
    assert_eq!(result["fluxLimit"], 10);
    assert_eq!(result["budget"]["weapons"], 8);
    assert_eq!(result["budget"]["wings"], 7);
    assert_eq!(result["budget"]["hullMods"], 5);
    assert_eq!(result["modules"].as_array().unwrap().len(), 2);
    assert_eq!(result["moduleReports"].as_array().unwrap().len(), 1);
    assert_eq!(result["moduleReports"][0]["opUsed"], 4);
    for hull in [&result, &result["moduleReports"][0]] {
        assert_eq!(
            hull["coverage"],
            json!({"mode":"static","scripts":false,"combat":false})
        );
        let fixed = hull["hullMods"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "fixed")
            .unwrap();
        assert_eq!(fixed["script"], "mod.AdjustCosts");
        assert_eq!(fixed["cost"], 0);
    }
    assert_eq!(result["diagnostics"], json!([]));
    let items = |key: &str| result[key].as_array().unwrap();
    assert!(
        items("weapons")
            .iter()
            .any(|w| w["slot"] == "main" && w["compatible"] == true && w["cost"] == 8)
    );
    assert!(
        items("weapons")
            .iter()
            .any(|w| w["slot"] == "fixed" && w["builtin"] == true && w["cost"] == 0)
    );
    assert_eq!(items("wings")[0]["cost"], 0);
    assert_eq!(items("wings")[1]["cost"], 7);
    assert_eq!(items("hullMods").len(), 5);
    for (id, category) in [
        ("fixed", "builtin"),
        ("skinmod", "builtin"),
        ("ordinary", "normal"),
        ("permanent", "permanent"),
        ("special", "s"),
    ] {
        let item = items("hullMods")
            .iter()
            .find(|item| item["id"] == id)
            .unwrap();
        assert_eq!(item["category"], category);
        assert_eq!(item["strengthened"], id == "fixed");
    }
    assert_eq!(
        work_counts::count("joint-csv-index", &work.join(WEAPONS)),
        before + 1
    );
    let same = compare_variants(&session, &json!({"left":input,"right":input})).unwrap();
    assert_eq!(same["differences"], json!([]));
    assert_eq!(same["delta"]["opUsed"], 0);
    assert_eq!(
        work_counts::count("joint-csv-index", &work.join(WEAPONS)),
        before + 2
    );
    let changed = json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","fluxVents":6,"weaponGroups":[{"weapons":{"main":"light"}}]}});
    let comparison = compare_variants(&session, &json!({"left":input,"right":changed})).unwrap();
    assert_eq!(comparison["left"], result);
    assert_eq!(comparison["right"]["source"]["kind"], "preview");
    assert_eq!(comparison["right"]["opUsed"], 9);
    assert_eq!(comparison["right"]["opRemaining"], 46);
    assert_eq!(comparison["delta"]["opUsed"], -16);
    assert_eq!(comparison["delta"]["opRemaining"], 1);
    assert!(
        comparison["differences"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "weapon" && d["key"] == "main")
    );
    assert!(!comparison.to_string().contains("variant_evaluate"));
    assert_eq!(fs::read(work.join(ROOT)).unwrap(), original);
    assert_eq!(evaluate_variant(&session, &input).unwrap(), result);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn reports_the_actual_group_for_duplicates_conflicts_and_missing_slots() {
    let work = project_workspace("variant_diagnostics");
    setup(&work);
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let preview = json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base",
        "weaponGroups":[{"weapons":{"fixed":"heavy","main":"light"}},{"weapons":{"main":"heavy","system":"light","gone":"light"}}],
        "modules":{"absent":"missing"},"fluxVents":45}});
    let result = evaluate_variant(&session, &preview).unwrap();
    assert_eq!(result["opUsed"], 59);
    assert_eq!(result["opRemaining"], -4);
    let budget_warning = result["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["code"] == "variant.op_budget")
        .unwrap();
    assert_eq!(budget_warning["severity"], "warning");
    assert!(budget_warning["message"].as_str().unwrap().contains("脚本"));
    let flux = result["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["code"] == "variant.flux_limit")
        .unwrap();
    assert!(
        flux["message"]
            .as_str()
            .unwrap()
            .contains("耗散通道数量超过该舰级的上限 10")
    );
    for (code, path) in [
        (
            "variant.builtin_weapon_conflict",
            "weaponGroups[0].weapons[\"fixed\"]",
        ),
        (
            "variant.weapon_slot_duplicate",
            "weaponGroups[0].weapons[\"main\"]",
        ),
        (
            "variant.weapon_slot_missing",
            "weaponGroups[1].weapons[\"gone\"]",
        ),
        (
            "variant.system_slot_equipped",
            "weaponGroups[1].weapons[\"system\"]",
        ),
        ("variant.weapon_compatibility", "weaponSlots[\"main\"]"),
        ("variant.module_missing", "modules[\"absent\"]"),
        ("variant.flux_limit", "fluxVents"),
        ("variant.op_budget", "variantId"),
    ] {
        let item = result["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["code"] == code)
            .unwrap_or_else(|| panic!("{code}: {result}"));
        assert_eq!(item["path"], path);
        if code == "variant.weapon_compatibility" {
            let weapon = result["weapons"]
                .as_array()
                .unwrap()
                .iter()
                .find(|weapon| weapon["slot"] == "main")
                .unwrap();
            assert_eq!(weapon["reasons"], json!(["mount_type"]));
            assert!(item["message"].as_str().unwrap().contains("挂载类型不兼容"));
        }
        assert_eq!(
            item["severity"],
            if code == "variant.builtin_weapon_conflict" {
                "error"
            } else {
                "warning"
            }
        );
    }
    let invalid = json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base",
        "weaponGroups":[{"weapons":{"main":""}}],"wings":["patrol","","unknown"],"hullMods":["missing"]}});
    let result = evaluate_variant(&session, &invalid).unwrap();
    assert!(result["opUsed"].is_null() && result["opRemaining"].is_null());
    assert_eq!(result["bayCount"], 3);
    for code in [
        "variant.weapon_id_empty",
        "variant.wing_missing",
        "variant.hullmod_missing",
        "variant.op_source",
    ] {
        assert!(
            result["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| d["code"] == code),
            "{code}"
        );
    }
    for slot in ["fixed", "main"] {
        let invalid = json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base",
            "weaponGroups":[{"weapons":{(slot):""}},{"weapons":{(slot):"light"}}]}});
        let result = evaluate_variant(&session, &invalid).unwrap();
        assert!(result["opUsed"].is_null() && result["opRemaining"].is_null());
        let diagnostics = result["diagnostics"].as_array().unwrap();
        assert!(
            diagnostics
                .iter()
                .any(|d| d["code"] == "variant.weapon_id_empty")
        );
        assert!(
            !diagnostics
                .iter()
                .any(|d| d["code"] == "variant.weapon_slot_duplicate")
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn preserves_raw_invalid_charges_and_limits_projection_to_stored_slots() {
    let work = project_workspace("variant_raw");
    setup(&work);
    write(&work, WEAPONS, "id,OPs\nlight,3\nheavy,9.7\n");
    write(
        &work,
        "data/hulls/ship_data.csv",
        "id,ordnance points,fighter bays\nbase,55,2147483647\n",
    );
    write(&work, "data/hulls/wing_data.csv", "id,op cost\npatrol,-3\n");
    write(
        &work,
        "data/hullmods/hull_mods.csv",
        "id,cost_frigate\nfixed,4\nordinary,4.9\n",
    );
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let input = json!({"id":"future","variant":{"variantId":"future","hullId":"base",
        "weaponGroups":[{"weapons":{"main":"heavy"}}],"wings":["patrol","patrol"],
        "hullMods":["ordinary"],"modules":{"port":"future"}}});
    let result = evaluate_variant(&session, &input).unwrap();
    assert_eq!(result["opUsed"], 13);
    assert_eq!(result["bayCount"], i32::MAX);
    assert_eq!(result["wings"].as_array().unwrap().len(), 2);
    assert_eq!(result["wings"][1]["rawCost"], "-3");
    assert_eq!(result["wings"][1]["cost"], 0);
    assert_eq!(result["modules"][0]["id"], "future");
    assert_eq!(result["moduleReports"], json!([]));
    for code in [
        "variant.weapon_op_invalid",
        "variant.wing_op_invalid",
        "variant.hullmod_op_invalid",
    ] {
        assert!(
            result["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|issue| issue["code"] == code),
            "{code}: {result}"
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_slot_order_and_cost_match_game_loadouts_before_and_after_resize() {
    let work = project_workspace("variant_buckets");
    setup(&work);
    write(&work, WEAPONS, "id,OPs\nlight,1\nheavy,16777216\n");
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../../src/test/fixtures/variant-rules.json"
    ))
    .unwrap();
    let slots = cases["slotOrder"][1]["order"]
        .as_array()
        .unwrap()
        .iter()
        .map(|slot| json!({"id":slot,"type":"UNIVERSAL","size":"MEDIUM"}))
        .collect::<Vec<_>>();
    write(
        &work,
        "data/hulls/base.ship",
        &json!({"hullId":"base","hullSize":"CRUISER","weaponSlots":slots}).to_string(),
    );
    let mut requests = Vec::new();
    for case in cases["slotOrder"].as_array().unwrap() {
        for (heavy, used) in case["heavy"]
            .as_array()
            .unwrap()
            .iter()
            .zip(case["totals"].as_array().unwrap())
        {
            let id = format!("ship_{}", requests.len());
            let mut groups = Vec::new();
            for group in case["groups"].as_array().unwrap() {
                let mut weapons = json!({});
                for slot in group.as_array().unwrap() {
                    weapons[slot.as_str().unwrap()] =
                        json!(if slot == heavy { "heavy" } else { "light" });
                }
                groups.push(json!({"mode":"LINKED","weapons":weapons}));
            }
            let variant = json!({"variantId":id,"hullId":"base","weaponGroups":groups});
            write(
                &work,
                &format!("data/variants/{id}.variant"),
                &variant.to_string(),
            );
            requests.push((json!({"id":id,"variant":variant}), &case["order"], used));
        }
    }
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    for (preview, expected, used) in requests {
        for request in [json!({"id":preview["id"]}), preview] {
            let report = evaluate_variant(&session, &request).unwrap();
            let slots = report["weapons"]
                .as_array()
                .unwrap()
                .iter()
                .map(|w| &w["slot"])
                .collect::<Vec<_>>();
            assert_eq!(json!(slots), *expected, "{request}");
            assert_eq!(report["opUsed"], *used, "{request}");
        }
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn order_rounding_and_integer_overflow_remain_visible_in_the_report() {
    let work = project_workspace("variant_order");
    setup(&work);
    write(&work, WEAPONS, "id,OPs\nlight,1\nheavy,16777216\n");
    write(
        &work,
        "data/hulls/base.ship",
        r#"{"hullId":"base","hullSize":"CRUISER","weaponSlots":[]}"#,
    );
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    for (weapons, expected) in [
        (json!({"C":"light","B":"light","A":"heavy"}), 16_777_216),
        (json!({"C":"heavy","B":"light","A":"light"}), 16_777_218),
    ] {
        let input = json!({"id":"future","variant":{"variantId":"future","hullId":"base","weaponGroups":[{"weapons":weapons}]}});
        assert_eq!(
            evaluate_variant(&session, &input).unwrap()["opUsed"],
            expected
        );
    }
    // These keys collide in the initial Java map. Object equality disregards
    // their order, but the order still changes the rounded equipment total.
    let preview = |weapons: Value| json!({"id":"future","variant":{"variantId":"future","hullId":"base","weaponGroups":[{"weapons":weapons}]}});
    let left = preview(json!({"A":"heavy","Q":"light","a":"light"}));
    let right = preview(json!({"Q":"light","a":"light","A":"heavy"}));
    let comparison = compare_variants(&session, &json!({"left":left,"right":right})).unwrap();
    assert_eq!(comparison["left"]["opUsed"], 16_777_216);
    assert_eq!(comparison["right"]["opUsed"], 16_777_218);
    assert_eq!(comparison["delta"]["opUsed"], 2);
    let input = json!({"id":"future","variant":{"variantId":"future","hullId":"base","fluxVents":2147483647,"fluxCapacitors":5}});
    let result = evaluate_variant(&session, &input).unwrap();
    assert_eq!(result["opUsed"], -2147483644);
    assert_eq!(result["opRemaining"], -2147483597);
    assert!(
        result["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "variant.op_overflow")
    );
    assert!(!work.join("data/variants/future.variant").exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_malformed_equipment_is_rejected_in_saved_previews_and_children() {
    let work = project_workspace("variant_malformed");
    setup(&work);
    let cases = [
        (
            json!({"weaponGroups":[{"weapons":{"main":7}}]}),
            r#"weaponGroups[0].weapons["main"]"#,
        ),
        (json!({"weaponGroups":[{}]}), "weaponGroups[0].weapons"),
        (json!({"wings":[7]}), "wings[0]"),
        (json!({"hullMods":[true]}), "hullMods[0]"),
        (json!({"permaMods":{}}), "permaMods"),
        (json!({"sMods":[null]}), "sMods[0]"),
        (json!({"sModdedBuiltIns":[7]}), "sModdedBuiltIns[0]"),
        (
            json!({"modules":[{"port":7},{"port":"sub"}]}),
            r#"modules[0]["port"]"#,
        ),
        (json!({"modules":[{}]}), "modules[0]"),
    ];
    let mut requests = Vec::new();
    for (index, (mut variant, path)) in cases.into_iter().enumerate() {
        let id = format!("invalid_{index}");
        variant["variantId"] = json!(id);
        variant["hullId"] = json!("base");
        write(
            &work,
            &format!("data/variants/{id}.variant"),
            &variant.to_string(),
        );
        requests.push((id, variant, path));
    }
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    for (id, variant, path) in requests {
        let saved = json!({"id":id});
        let preview = json!({"id":id,"variant":variant});
        for (request, code) in [
            (&saved, "variant.invalid_data"),
            (&preview, "variant.invalid_request"),
        ] {
            let error = evaluate_variant(&session, request).unwrap_err();
            assert_eq!(error.code(), code);
            assert_eq!(error.location().unwrap().field.as_deref(), Some(path));
        }
        let parent = json!({"id":"parent","variant":{"variantId":"parent","hullId":"base","modules":{"port":id}}});
        let error =
            compare_variants(&session, &json!({"left":{"id":"sub"},"right":parent})).unwrap_err();
        assert_eq!(error.code(), "variant.invalid_data");
        assert_eq!(error.location().unwrap().field.as_deref(), Some(path));
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_saved_module_pairs_use_game_order_and_disclose_ignored_slots() {
    let work = project_workspace("variant_module_pairs");
    setup(&work);
    let pairs = [
        json!({"port":"missing","starboard":"sub"}),
        json!({"starboard":"sub","port":"missing"}),
    ];
    for (index, pair) in pairs.iter().enumerate() {
        let id = format!("pair_{index}");
        let data = json!({"variantId":id,"hullId":"base","modules":[pair]});
        write(
            &work,
            &format!("data/variants/{id}.variant"),
            &data.to_string(),
        );
    }
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    for (index, pair) in pairs.iter().enumerate() {
        let id = format!("pair_{index}");
        let report = evaluate_variant(&session, &json!({"id":id})).unwrap();
        assert_eq!(
            report["modules"],
            json!([{"slot":"starboard","id":"sub","available":true}])
        );
        assert_eq!(report["moduleReports"][0]["id"], "sub");
        assert_eq!(report["diagnostics"][0]["code"], "variant.module_ignored");
        assert_eq!(report["diagnostics"][0]["path"], r#"modules[0]["port"]"#);
        assert!(
            report["diagnostics"][0]["message"]
                .as_str()
                .unwrap()
                .contains("只使用槽位 starboard，忽略槽位 port")
        );
        let preview = json!({"id":id,"variant":{"variantId":id,"hullId":"base","modules":[pair]}});
        assert_eq!(
            evaluate_variant(&session, &preview).unwrap_err().code(),
            "variant.invalid_request"
        );
    }
    for modules in [
        json!([{"port":"sub"},{"starboard":"missing"}]),
        json!({"port":"sub","starboard":"missing"}),
    ] {
        let preview =
            json!({"id":"p","variant":{"variantId":"p","hullId":"base","modules":modules}});
        let report = evaluate_variant(&session, &preview).unwrap();
        assert_eq!(report["modules"].as_array().unwrap().len(), 2);
        assert_eq!(
            report["diagnostics"][0]["path"],
            if modules.is_array() {
                r#"modules[1]["starboard"]"#
            } else {
                r#"modules["starboard"]"#
            }
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_missing_weapons_keep_slot_definition_and_charge_independent() {
    let work = project_workspace("variant_missing_weapon");
    setup(&work);
    write(
        &work,
        "data/hulls/base.ship",
        r#"{"hullId":"base","hullSize":"FRIGATE","builtInWeapons":{"missing":"absent"}}"#,
    );
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let input = json!({"id":"p","variant":{"variantId":"p","hullId":"base","weaponGroups":[{"weapons":{"unknown":"absent","paid":"light"}}]}});
    let report = evaluate_variant(&session, &input).unwrap();
    let weapon = |slot: &str| {
        report["weapons"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["slot"] == slot)
            .unwrap()
    };
    for slot in ["missing", "unknown"] {
        assert_eq!(weapon(slot)["compatible"], false);
        assert_eq!(weapon(slot)["compatibilityKnown"], false);
        assert_eq!(
            weapon(slot)["reasons"],
            json!(["slot_missing", "weapon_missing"])
        );
    }
    let missing = report["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| {
            item["code"] == "variant.weapon_compatibility"
                && item["path"] == r#"builtInWeapons["missing"]"#
        })
        .unwrap();
    assert!(
        missing["message"]
            .as_str()
            .unwrap()
            .contains("找不到武器 absent 的表格记录或规格文件")
    );
    assert_eq!(weapon("missing")["cost"], 0);
    assert!(weapon("unknown")["cost"].is_null());
    assert_eq!(weapon("paid")["cost"], 3);
    assert_eq!(weapon("paid")["reasons"], json!(["slot_missing"]));
    assert!(report["opUsed"].is_null());
    assert!(
        report["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["path"] == r#"builtInWeapons["missing"]"#)
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_diagnostics_identify_physical_mods_and_module_indices() {
    let work = project_workspace("variant_positions");
    setup(&work);
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let input = json!({"id":"p","variant":{"variantId":"p","hullId":"base",
        "hullMods":["normal","normal"],"sMods":["special_absent"],"permaMods":["perma_absent"],
        "modules":[{"port":"sub"},{"port":"absent"}]}});
    let report = evaluate_variant(&session, &input).unwrap();
    let paths = report["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|issue| issue["path"].as_str().unwrap())
        .collect::<Vec<_>>();
    for path in [
        "hullMods[0]",
        "hullMods[1]",
        "sMods[0]",
        "permaMods[0]",
        r#"modules[1]["port"]"#,
    ] {
        assert!(paths.contains(&path), "{paths:?}");
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_layers_report_local_and_inherited_array_positions() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("variant_layers");
    let local = work.join("receiver");
    let reference = work.join("source");
    setup(&reference);
    write(&local, "mod_info.json", r#"{"id":"receiver"}"#);
    write(
        &reference,
        ROOT,
        r#"{"variantId":"fixture","hullId":"base","hullMods":["absent"],"permaMods":["removed"],"modules":[{"port":"sub"}]}"#,
    );
    write(
        &local,
        ROOT,
        r#"{"variantId":"fixture","hullId":"base","hullMods":["absent"],"permaMods":["core_clearArray","other"],"modules":[{"starboard":"lost"}]}"#,
    );
    let source = project::open_reader_session(&reference, None)
        .unwrap()
        .session_id;
    let session = project::open_reader_session(&local, None)
        .unwrap()
        .session_id;
    project::set_reference_sources(slice::from_ref(&source)).unwrap();
    let report = evaluate_variant(&session, &json!({"id":"fixture"})).unwrap();
    let diagnostics = report["diagnostics"].as_array().unwrap();
    for (path, owner, physical) in [
        ("hullMods[0]", "fixture", json!(["hullMods", "0"])),
        ("hullMods[1]", "receiver", json!(["hullMods", "0"])),
        ("permaMods[0]", "receiver", json!(["permaMods", "1"])),
        (
            r#"modules[1]["starboard"]"#,
            "receiver",
            json!(["modules", "0", "starboard"]),
        ),
    ] {
        let item = diagnostics
            .iter()
            .find(|d| d["path"] == path)
            .unwrap_or_else(|| panic!("{path}: {diagnostics:?}"));
        assert_eq!(item["source"]["modId"], owner);
        assert_eq!(item["physicalPath"], physical);
    }
    assert_eq!(report["hullMods"].as_array().unwrap().len(), 3);
    project::set_reference_sources(&[]).unwrap();
    release_project_session(&source).unwrap();
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_joint_hull_uses_the_last_slot_definition_and_keeps_the_source() {
    let work = project_workspace("variant_duplicate_slots");
    setup(&work);
    write(
        &work,
        "data/hulls/base.ship",
        r#"{"hullId":"base","weaponSlots":[{"id":"WS 010","type":"ENERGY"},{"id":"WS 010","type":"SYSTEM"}]}"#,
    );
    write(
        &work,
        ROOT,
        r#"{"variantId":"fixture","hullId":"base","weaponGroups":[{"weapons":{"WS 010":"light"}}]}"#,
    );
    let manifest = project::open_reader_session(&work, None).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Variant,
        id: "fixture".into(),
    };
    let snapshot = joint_edit::query_joint_edit(&root).unwrap();
    let hull = snapshot.hull.unwrap();
    assert_eq!(hull.slots.len(), 1);
    assert_eq!(hull.slots[0]["type"], "SYSTEM");
    let record = snapshot
        .records
        .iter()
        .find(|r| r.key == hull.hull_key)
        .unwrap();
    let source = serde_json::to_value(&record.value).unwrap();
    assert_eq!(source["value"]["weaponSlots"].as_array().unwrap().len(), 2);
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_float_overflow_identifies_each_input_and_unknown_delta() {
    let work = project_workspace("variant_float_overflow");
    setup(&work);
    write(
        &work,
        "data/hulls/ship_data.csv",
        "id,ordnance points,max flux,flux dissipation,shield type,shield upkeep\nbase,55,500,40,OMNI,1e38\n",
    );
    write(
        &work,
        "data/config/settings.json",
        r#"{"fluxPerCapacitor":1e38,"dissipationPerVent":1e38}"#,
    );
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let input = json!({"id":"p","variant":{"variantId":"p","hullId":"base","fluxVents":4,"fluxCapacitors":4}});
    let comparison = compare_variants(&session, &json!({"left":input,"right":input})).unwrap();
    let report = &comparison["left"];
    for (result, field, source) in [
        ("capacity", "fluxPerCapacitor", "data/config/settings.json"),
        (
            "dissipation",
            "dissipationPerVent",
            "data/config/settings.json",
        ),
        ("shieldFlux", "shield upkeep", "data/hulls/ship_data.csv"),
    ] {
        assert!(report[result].is_null() && comparison["delta"][result].is_null());
        assert!(
            report["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|issue| issue["code"] == "variant.flux_overflow"
                    && issue["path"] == field
                    && issue["source"]["path"] == source
                    && !issue["raw"].is_null()),
            "{report}"
        );
    }
    assert_eq!(report["opUsed"], 8);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_compare_uses_effective_empty_bays_and_autofire() {
    let work = project_workspace("variant_comparison");
    setup(&work);
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let left = json!({"id":"p","variant":{"variantId":"p","hullId":"base","weaponGroups":[{"weapons":{"main":"light"}}]}});
    let mut right = left.clone();
    right["variant"]["wings"] = json!(["", ""]);
    right["variant"]["weaponGroups"][0]["autofire"] = json!(false);
    let compare =
        |right: &Value| compare_variants(&session, &json!({"left":left,"right":right})).unwrap();
    assert_eq!(compare(&right)["differences"], json!([]));
    right["variant"]["weaponGroups"][0]["autofire"] = json!(true);
    right["variant"]["wings"][1] = json!("patrol");
    assert_eq!(compare(&right)["differences"].as_array().unwrap().len(), 2);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn spaced_equipment_and_variant_ids_select_distinct_sources_for_saved_and_previewed_loadouts() {
    let work = project_workspace("spaced_loadouts");
    setup(&work);
    write(&work, WEAPONS, "id,OPs\nlight,3\nheavy,8\n heavy ,17\n");
    write(
        &work,
        "data/weapons/actual.wpn",
        r#"{"id":" heavy ","type":"ENERGY","size":"MEDIUM"}"#,
    );
    let saved = json!({"variantId":"fixture ","hullId":"base","weaponGroups":[{"weapons":{"main":" heavy "}}]});
    let path = "data/variants/distinct.variant";
    write(&work, path, &saved.to_string());
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    let report = evaluate_variant(&session, &json!({"id":"fixture "})).unwrap();
    assert_eq!(report["source"]["path"], path);
    assert_eq!(report["opUsed"], 17);
    let main = report["weapons"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["slot"] == "main")
        .unwrap();
    assert_eq!(main["compatible"], true);
    let mut preview = saved.clone();
    preview["weaponGroups"][0]["weapons"]["main"] = json!("heavy");
    let comparison = compare_variants(
        &session,
        &json!({"left":{"id":"fixture "},"right":{"id":"fixture ","variant":preview}}),
    )
    .unwrap();
    assert_eq!(comparison["left"], report);
    assert_eq!(comparison["right"]["opUsed"], 8);
    assert_eq!(comparison["delta"]["opUsed"], -9);
    assert_eq!(
        fs::read_to_string(work.join(path)).unwrap(),
        saved.to_string()
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn rejects_unknown_inputs_and_unsafe_preview_identifiers_before_opening() {
    for input in [
        json!(["fixture"]),
        json!({"id":""}),
        json!({"id":"   "}),
        json!({"id":".. "}),
        json!({"id":"CON "}),
        json!({"id":"bad/ "}),
        json!({"id":"fixture ","variant":{"variantId":"fixture","hullId":"base"}}),
        json!({"id":"../escape"}),
        json!({"id":"fixture","path":"x"}),
        json!({"id":"fixture","variant":null}),
        json!({"id":"fixture","variant":{"variantId":"other","hullId":"base"}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"../outside"}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","modules":{"x":"../outside"}}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","modules":[42]}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","modules":{"x":null}}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","modules":[{"x":false}]}}),
        json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","weaponGroups":[{"weapons":{"x":"../outside"}}]}}),
    ] {
        assert_eq!(
            evaluate_variant("unknown", &input).unwrap_err().code(),
            "variant.invalid_request",
            "{input}"
        );
    }
    for input in [
        json!({"left":{"id":"x"},"right":["y"]}),
        json!({"left":{"id":"x","path":"x"},"right":{"id":"y"}}),
        json!({"left":{"id":"x"},"right":{"id":"y"},"extra":1}),
    ] {
        assert_eq!(
            compare_variants("unknown", &input).unwrap_err().code(),
            "variant.invalid_request"
        );
    }
    let work = project_workspace("variant_missing");
    setup(&work);
    let session = project::open_reader_session(&work, None)
        .unwrap()
        .session_id;
    assert_eq!(
        evaluate_variant(&session, &json!({"id":"unknown"}))
            .unwrap_err()
            .code(),
        "variant.not_found"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_sources_follow_sparse_skin_settings_and_replacement_fields() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("variant_field_sources");
    let reference = work.join("reference");
    let skin = "data/hulls/skins/skin.skin";
    setup(&reference);
    let source = project::open_reader_session(&reference, None)
        .unwrap()
        .session_id;
    project::set_reference_sources(slice::from_ref(&source)).unwrap();
    for (name, replace, total, field, path) in [
        ("merged", json!([]), 70, "ordnancePoints", skin),
        (
            "replaced",
            json!([skin]),
            55,
            "ordnance points",
            "data/hulls/ship_data.csv",
        ),
    ] {
        let root = work.join(name);
        write(
            &root,
            "mod_info.json",
            &json!({"id":name,"replace":replace}).to_string(),
        );
        write(&root, skin, r#"{"skinHullId":"skin","baseHullId":"base"}"#);
        write(
            &root,
            "data/config/settings.json",
            r#"{"fluxPerCapacitor":300}"#,
        );
        write(
            &root,
            ROOT,
            r#"{"variantId":"fixture","hullId":"skin","fluxVents":1}"#,
        );
        let session = project::open_reader_session(&root, None)
            .unwrap()
            .session_id;
        let report = evaluate_variant(&session, &json!({"id":"fixture"})).unwrap();
        assert_eq!(report["opTotal"], total);
        assert_eq!(
            report["opSource"]["source"],
            json!({"kind":"reference","modId":"fixture","path":path})
        );
        assert_eq!(report["opSource"]["physicalPath"], json!([field]));
        for (field, owner, path) in [
            ("fluxVents", name, ROOT),
            ("fluxCapacitors", "fixture", ROOT),
            ("fluxPerCapacitor", name, "data/config/settings.json"),
            ("dissipationPerVent", "fixture", "data/config/settings.json"),
            ("max flux", "fixture", "data/hulls/ship_data.csv"),
            ("flux dissipation", "fixture", "data/hulls/ship_data.csv"),
            ("shield upkeep", "fixture", "data/hulls/ship_data.csv"),
        ] {
            let item = &report["fluxSources"][field];
            assert_eq!(item["source"]["modId"], owner, "{field}: {report}");
            assert_eq!(item["source"]["path"], path);
            assert_eq!(item["physicalPath"], json!([field]));
            assert!(!item["raw"].is_null());
        }
        assert_eq!(report["capacity"], 1400.0);
        assert_eq!(report["dissipation"], 52.0);
        release_project_session(&session).unwrap();
    }
    project::set_reference_sources(&[]).unwrap();
    release_project_session(&source).unwrap();
    work.close().unwrap();
}

#[test]
fn variant_inherited_flux_keeps_number_types_on_the_desktop_wire() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("variant_flux_wire");
    let local = work.join("receiver");
    let reference = work.join("source");
    setup(&reference);
    write(&local, "mod_info.json", r#"{"id":"receiver"}"#);
    write(&local, ROOT, r#"{"variantId":"fixture","hullId":"base"}"#);
    write(
        &reference,
        ROOT,
        r#"{"variantId":"fixture","hullId":"base","fluxVents":2147483648.0,"fluxCapacitors":9223372036854775807}"#,
    );
    let source = project::open_reader_session(&reference, None)
        .unwrap()
        .session_id;
    let manifest = project::open_reader_session(&local, None).unwrap();
    project::set_reference_sources(slice::from_ref(&source)).unwrap();
    let root = JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Variant,
        id: "fixture".into(),
    };
    let report = evaluate_variant(&root.session_id, &json!({"id":"fixture"})).unwrap();
    assert_eq!(report["vents"], i32::MAX);
    assert_eq!(report["capacitors"], -1);
    assert_eq!(report["opUsed"], 2147483646);
    let snapshot = joint_edit::query_joint_edit(&root).unwrap();
    let wire = serde_json::to_value(snapshot.hull.unwrap()).unwrap();
    assert_eq!(
        wire["fluxNumbers"]["fluxVents"],
        json!({"kind":"float","value":"41e0000000000000"})
    );
    assert_eq!(
        wire["fluxNumbers"]["fluxCapacitors"],
        json!({"kind":"integer","value":"9223372036854775807"})
    );
    project::set_reference_sources(&[]).unwrap();
    release_project_session(&source).unwrap();
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn saved_reference_and_sparse_local_overrides_use_effective_values() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("variant_reference");
    let local = work.join("receiver");
    let reference = work.join("source");
    setup(&reference);
    write(&local, "mod_info.json", r#"{"id":"receiver"}"#);
    write(
        &local,
        ROOT,
        r#"{"variantId":"fixture","hullId":"skin","fluxVents":5}"#,
    );
    write(
        &local,
        "data/weapons/heavy.wpn",
        r#"{"id":"heavy","size":"MEDIUM"}"#,
    );
    let session = project::open_reader_session(&local, None)
        .unwrap()
        .session_id;
    let source = project::open_reader_session(&reference, None)
        .unwrap()
        .session_id;
    project::set_reference_sources(slice::from_ref(&source)).unwrap();
    let result = evaluate_variant(&session, &json!({"id":"fixture"})).unwrap();
    assert_eq!(result["opUsed"], 28);
    assert_eq!(result["source"]["kind"], "local");
    assert_eq!(result["moduleReports"][0]["source"]["kind"], "reference");
    let main = result["weapons"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["slot"] == "main")
        .unwrap();
    assert_eq!(main["compatible"], true);
    assert_eq!(main["source"]["kind"], "reference");
    let empty = json!({"id":"fixture","variant":{"variantId":"fixture","hullId":"base","weaponGroups":[],"wings":[],"hullMods":[]}});
    assert_eq!(evaluate_variant(&session, &empty).unwrap()["opUsed"], 0);
    project::set_reference_sources(&[]).unwrap();
    release_project_session(&source).unwrap();
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn bundled_game_and_mod_samples_match_independent_cost_and_flux_totals() {
    let work = project_workspace("variant_original_samples");
    let game = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("src/test/browser/game");
    let expected: Value = serde_json::from_str(include_str!(
        "../../../../../../src/test/fixtures/variant-rules.json"
    ))
    .unwrap();
    for name in ["starsector-core", "ICE", "Kratogen_TA", "Polaris_Prime"] {
        let layer = if name == "starsector-core" {
            Path::new(name).to_owned()
        } else {
            Path::new("mods").join(name)
        };
        for file in WalkDir::new(game.join(&layer).join("data")) {
            let file = file.unwrap();
            if file.file_type().is_file() {
                let target = work.join(file.path().strip_prefix(&game).unwrap());
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                fs::copy(file.path(), target).unwrap();
            }
        }
        let root = if name == "starsector-core" {
            work.join("reader")
        } else {
            work.join(&layer)
        };
        write(&root, "mod_info.json", &json!({"id":name}).to_string());
        let session = project::open_reader_session(&root, Some(&work))
            .unwrap()
            .session_id;
        for test in expected["samples"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|test| test["mod"] == name)
        {
            let input = json!({"id":test["id"]});
            let result = evaluate_variant(&session, &input)
                .unwrap_or_else(|error| panic!("{input}: {error}"));
            for key in [
                "opTotal",
                "opUsed",
                "opRemaining",
                "capacity",
                "dissipation",
            ] {
                assert_eq!(
                    result[key].as_f64(),
                    test[key].as_f64(),
                    "{input} {key}: {result}"
                );
            }
            for key in ["weapons", "wings", "hullMods"] {
                assert_eq!(result["budget"][key], test[key], "{input} {key}");
            }
            assert_eq!(
                result["source"]["kind"],
                if name == "starsector-core" {
                    "core"
                } else {
                    "local"
                }
            );
        }
        release_project_session(&session).unwrap();
    }
    work.close().unwrap();
}
