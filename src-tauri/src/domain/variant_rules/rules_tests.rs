use super::equipment::weapon_compatibility;
use super::numbers::{
    add_equipment, allocation, double, equipment_cost, flux, flux_limit, hullmod_cost, totals,
};
use crate::domain::schema::{ScalarKind, ScalarRule};
use crate::models::CsvTableKey;
use serde_json::{Value, json};

const CASES: &str = include_str!("../../../../src/test/fixtures/variant-rules.json");

#[test]
fn game_values_and_editor_fields_share_literals_but_keep_their_own_acceptance_rules() {
    let rule = ScalarRule {
        kind: ScalarKind::Float,
        minimum: None,
        maximum: None,
    };
    for (text, value) in [("+0X1.4p3F", 10.0), (".5D", 0.5), ("-1.25e-1", -0.125)] {
        assert_eq!(double(text), Some(value));
        assert!(rule.prepare(text).is_ok());
    }
    for text in ["NaN", "-Infinity", "1e400", "0x1.0p1024"] {
        assert!(!double(text).unwrap().is_finite());
        assert!(rule.prepare(text).is_err());
    }
    for text in ["inf", "NaNf", "1ff", "+-0x1.0p1", "0x1.0"] {
        assert_eq!(double(text), None);
        assert!(rule.prepare(text).is_err());
    }
    assert_eq!(double("\u{00a0}1"), None);
    assert!(rule.prepare("\u{00a0}1").is_ok());
}

#[test]
fn loaded_costs_compatibility_and_flux_match_the_browser_editor() {
    let cases: Value = serde_json::from_str(CASES).unwrap();
    for test in cases["equipment"].as_array().unwrap() {
        let raw = test["raw"].as_str().unwrap();
        assert_eq!(
            equipment_cost(CsvTableKey::Weapons, raw),
            test["weapon"],
            "{test}"
        );
        assert_eq!(
            equipment_cost(CsvTableKey::Wings, raw),
            test["wing"],
            "{test}"
        );
    }
    let costs =
        json!({"cost_frigate":"5","cost_dest":"0x1.4p3","cost_cruiser":"15","cost_capital":"25"});
    for test in cases["hullSizes"].as_array().unwrap() {
        let size = test["size"].as_str().unwrap();
        assert_eq!(flux_limit(size), test["limit"]);
        assert_eq!(json!(hullmod_cost(&costs, size)), test["modCost"]);
    }
    for test in cases["mounts"].as_array().unwrap() {
        let issues = weapon_compatibility(&test["slot"], test, &test["weapon"]);
        assert_eq!(issues.is_empty(), test["compatible"], "{test}");
    }
    for test in cases["allocations"].as_array().unwrap() {
        assert_eq!(json!(allocation(&test["raw"])), test["loaded"], "{test}");
    }
    for test in cases["flux"].as_array().unwrap() {
        let value = flux(
            test["base"].as_f64().unwrap() as f32,
            test["count"].as_i64().unwrap() as i32,
            test["increment"].as_f64().unwrap() as f32,
        );
        assert_eq!(f64::from(value), test["total"].as_f64().unwrap(), "{test}");
    }
}

#[test]
fn costs_are_narrowed_in_game_order_and_missing_operands_remain_unknown() {
    let cases: Value = serde_json::from_str(CASES).unwrap();
    for test in cases["budgets"].as_array().unwrap() {
        let weapon = equipment_cost(CsvTableKey::Weapons, test["weapon"].as_str().unwrap());
        let wing = equipment_cost(CsvTableKey::Wings, test["wing"].as_str().unwrap());
        let modifier = hullmod_cost(&json!({"cost_cruiser":test["mod"]}), "CRUISER");
        let result = totals(
            Some(165),
            Some(add_equipment(weapon, wing)),
            modifier.map(i64::from),
            Some(0),
            Some(4),
        );
        assert_eq!(json!(result.used), test["used"], "{test}");
        assert_eq!(json!(result.remaining), test["remaining"], "{test}");
    }
    assert_eq!(add_equipment(16_777_216, 1), 16_777_216);
    assert_eq!(add_equipment(2, 16_777_216), 16_777_218);
    assert_eq!(allocation(&json!(i64::MAX)), Some(-1));
    assert_eq!(allocation(&json!(2147483648.0)), Some(i32::MAX));
    assert_eq!(allocation(&json!("invalid")), None);
    assert_eq!(allocation(&Value::Null), Some(0));
    assert_eq!(hullmod_cost(&json!({}), "FRIGATE"), None);
    assert_eq!(hullmod_cost(&json!({}), "FIGHTER"), Some(2));
    assert_eq!(hullmod_cost(&json!({}), "UNKNOWN"), None);
    let unknown = totals(Some(80), None, Some(4), Some(0), Some(3));
    assert!(unknown.used.is_none() && unknown.remaining.is_none());
    let overflow = totals(Some(i32::MIN), Some(1), Some(0), Some(0), Some(0));
    assert_eq!(overflow.remaining, Some(i32::MAX));
    assert!(overflow.overflow);
}
