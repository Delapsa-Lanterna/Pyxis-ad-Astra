//! Numeric conversions used by the game's JSON and spreadsheet loaders.
use super::numeric_literal;
use serde_json::Value;

pub(crate) fn double(text: &str) -> Option<f64> {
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
    numeric_literal(raw.trim_suffix(['f', 'F', 'd', 'D']))
}

pub(crate) fn number_value(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| double(value.as_str()?))
}

pub(crate) fn json_integer(value: &Value) -> Option<i32> {
    // JSONObject.getInt takes a Long's low bits. Double and text operands saturate.
    if let Some(raw) = value.as_i64() {
        Some(raw as i32)
    } else {
        number_value(value).map(|n| n as i32)
    }
}
