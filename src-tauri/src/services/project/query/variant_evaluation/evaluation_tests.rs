use super::{compare_variants, evaluate_variant};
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
fn rejects_unknown_inputs_and_unsafe_preview_identifiers_before_opening() {
    for input in [
        json!(["fixture"]),
        json!({"id":""}),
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
