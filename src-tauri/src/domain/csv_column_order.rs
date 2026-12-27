use crate::domain::schema_sources::CONFIG_FIELD_SOURCES;
use crate::models::CsvTableKey;
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::Value;
use std::collections::BTreeMap;
#[cfg(test)]
use std::path::Path;
use std::sync::LazyLock;

// Project the grouped rules once, using the same column attributes as the browser.
pub(super) static CSV_SCHEMAS: LazyLock<BTreeMap<CsvTableKey, Value>> = LazyLock::new(|| {
    include!(concat!(env!("OUT_DIR"), "/csv_schemas.rs"))
        .into_iter()
        .map(|(table, text)| {
            #[cfg(test)]
            work_counts::record("csv-schema-parse", Path::new(table));
            let mut asset: Value = serde_json::from_str(text).expect("bundled CSV schema");
            assert_eq!(asset["$schema"], "pyxis-ad-astra/csv-columns/v1");
            assert_eq!(asset["table"], table);
            let validation = asset["validation"].take();
            for column in asset["columns"].as_array_mut().expect("CSV schema columns") {
                let key = column["key"].as_str().expect("CSV column name").to_owned();
                let includes = |rule: &str| {
                    validation[rule]
                        .as_array()
                        .is_some_and(|keys| keys.iter().any(|v| v == key.as_str()))
                };
                if column["control"] == "number" {
                    column["valueType"] = Value::from(if includes("integer") {
                        "integer"
                    } else {
                        "float"
                    });
                }
                for rule in ["required", "requiredColumn", "script"] {
                    if includes(rule) {
                        column[rule] = true.into();
                    }
                }
                for rule in ["warningMin", "warningMax"] {
                    if let Some(bound) = validation[rule].get(&key) {
                        column[rule] = bound.clone();
                    }
                }
                if let Some(source) = column["source"]
                    .as_str()
                    .filter(|s| s.starts_with("config:"))
                {
                    assert!(
                        CONFIG_FIELD_SOURCES.contains_key(source),
                        "unknown CSV source {source}"
                    );
                }
            }
            asset["validation"] = validation;
            (
                CsvTableKey::from_key(table).expect("registered CSV table"),
                asset,
            )
        })
        .collect()
});

/// Returns the registered column definitions with their effective validation rules.
pub(crate) fn csv_schema(table: CsvTableKey) -> &'static Value {
    &CSV_SCHEMAS[&table]
}

/// Returns the asset order for new headers and ordered column insertion.
pub fn standard_csv_columns(table: CsvTableKey) -> Vec<String> {
    csv_schema(table)["columns"]
        .as_array()
        .expect("CSV schema columns")
        .iter()
        .map(|column| column["key"].as_str().expect("CSV column name").to_owned())
        .collect()
}
/// Existing columns keep their order; only added columns receive a standard insertion position.
pub fn add_ordered_csv_columns(header: &mut Vec<String>, added: &[String], standard: &[String]) {
    for column in added {
        if header.contains(column) {
            continue;
        }
        let position = standard
            .iter()
            .position(|known| known == column)
            .and_then(|index| {
                standard[index + 1..]
                    .iter()
                    .find_map(|next| header.iter().position(|known| known == next))
            })
            .unwrap_or(header.len());
        header.insert(position, column.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_order_keeps_custom_data() {
        let mut header = vec![
            "custom".into(),
            "id".into(),
            "name".into(),
            "custom2".into(),
        ];
        add_ordered_csv_columns(
            &mut header,
            &["hitpoints".into()],
            &standard_csv_columns(CsvTableKey::Ships),
        );
        assert_eq!(header, ["custom", "id", "name", "custom2", "hitpoints"]);
    }
}
