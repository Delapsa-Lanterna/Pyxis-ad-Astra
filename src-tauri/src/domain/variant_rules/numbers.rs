//! Loaded costs are game values. Editor validity is checked independently so a
//! lossy conversion can be reported together with the charge that actually applies.
use crate::domain::schema::{self, csv};
use crate::models::CsvTableKey;
use serde_json::Value;

pub(super) fn double(text: &str) -> Option<f64> {
    // Java trims only code points through U+0020 and accepts exactly these special spellings.
    let raw = text.trim_matches(|ch| ch <= '\u{20}');
    match raw.trim_prefix(['+', '-']) {
        "NaN" => return Some(f64::NAN),
        "Infinity" => {
            return Some(if raw.starts_with('-') {
                f64::NEG_INFINITY
            } else {
                f64::INFINITY
            });
        }
        _ => {}
    }
    schema::numeric_literal(raw.trim_suffix(['f', 'F', 'd', 'D']))
}

pub(super) fn number_value(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| double(value.as_str()?))
}

pub(super) fn allocation(value: &Value) -> Option<i32> {
    // JSONObject.getInt takes a Long's low bits. Double and text operands saturate.
    if value.is_null() {
        Some(0)
    } else if let Some(raw) = value.as_i64() {
        Some(raw as i32)
    } else {
        number_value(value).map(|n| n as i32)
    }
}

pub(super) fn flux_limit(size: &str) -> i32 {
    match size {
        "FIGHTER" => 5,
        "FRIGATE" => 10,
        "DESTROYER" => 20,
        "CRUISER" => 30,
        "CAPITAL_SHIP" => 50,
        _ => 100,
    }
}

pub(super) fn flux(base: f32, count: i32, increment: f32) -> f32 {
    // MutableStat receives an already rounded flat modifier.
    let bonus = count as f32 * increment;
    base + bonus
}

pub(super) fn equipment_cost(table: CsvTableKey, raw: &str) -> i32 {
    let parsed = double(raw).unwrap_or(0.0);
    let loaded = match table {
        CsvTableKey::Weapons => parsed as i32 as f32,
        CsvTableKey::Wings => parsed as f32,
        _ => unreachable!("only weapon and wing costs use float rounding"),
    };
    // Negative equipment costs are clamped after rounding so negative tie behavior is immaterial.
    (loaded.round() as i32).max(0)
}

pub(super) fn hullmod_field(size: &str) -> Option<&'static str> {
    match size {
        "FRIGATE" => Some("cost_frigate"),
        "DESTROYER" => Some("cost_dest"),
        "CRUISER" => Some("cost_cruiser"),
        "CAPITAL_SHIP" => Some("cost_capital"),
        _ => None,
    }
}

pub(super) fn hullmod_cost(row: &Value, size: &str) -> Option<i32> {
    if matches!(size, "FIGHTER" | "DEFAULT") {
        return Some(2);
    }
    number_value(&row[hullmod_field(size)?]).map(|n| n as i32)
}

pub(super) fn invalid_cost(table: CsvTableKey, field: &str, raw: &str) -> bool {
    if raw.trim().is_empty() {
        return table == CsvTableKey::Hullmods;
    }
    let column = csv::columns(table)
        .iter()
        .find(|column| column.key == field)
        .expect("registered variant cost column");
    match column.check(raw) {
        Ok(Some(number)) => table != CsvTableKey::Hullmods && number < 0.0,
        _ => true,
    }
}

pub(super) fn add_equipment(total: i32, cost: i32) -> i32 {
    // Each mount and each bay is a separate int += float operation.
    (total as f32 + cost as f32) as i32
}

pub(super) struct Totals {
    pub used: Option<i32>,
    pub remaining: Option<i32>,
    pub overflow: bool,
}

pub(super) fn totals(
    total: Option<i32>,
    equipment: Option<i32>,
    hullmods: Option<i64>,
    vents: Option<i32>,
    capacitors: Option<i32>,
) -> Totals {
    let sum = match (equipment, hullmods, vents, capacitors) {
        (Some(items), Some(mods), Some(vents), Some(caps)) => {
            Some(i64::from(items) + mods + i64::from(vents) + i64::from(caps))
        }
        _ => None,
    };
    // Keep the wide values solely to detect overflow in either signed operation.
    let used = sum.map(|n| n as i32);
    let balance = total
        .zip(used)
        .map(|(limit, used)| i64::from(limit) - i64::from(used));
    Totals {
        used,
        remaining: balance.map(|n| n as i32),
        overflow: sum
            .into_iter()
            .chain(balance)
            .any(|n| i32::try_from(n).is_err()),
    }
}
