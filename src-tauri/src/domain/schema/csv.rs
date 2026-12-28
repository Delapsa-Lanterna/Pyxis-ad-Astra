//! Typed CSV checks consume the same projected columns as schema inspection.
use super::{ScalarKind, ScalarRule};
use crate::domain::csv_column_order::CSV_SCHEMAS;
use crate::models::CsvTableKey;
use crate::models::file_value::Value as FileValue;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Column<'a> {
    pub key: &'a str,
    pub control: &'a str,
    pub source: Option<&'a str>,
    #[serde(default)]
    pub script: bool,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub required_column: bool,
    pub warning_min: Option<f64>,
    pub warning_max: Option<f64>,
    value_type: Option<&'a str>,
    options: Option<Vec<&'a str>>,
    min: Option<f64>,
    max: Option<f64>,
}

/// Borrows the projected definitions so validation never reparses assets per row.
pub(crate) fn columns(table: CsvTableKey) -> &'static [Column<'static>] {
    static COLUMNS: LazyLock<BTreeMap<CsvTableKey, Vec<Column<'static>>>> = LazyLock::new(|| {
        CSV_SCHEMAS
            .iter()
            .map(|(&table, schema)| {
                (
                    table,
                    Vec::deserialize(&schema["columns"]).expect("projected CSV columns"),
                )
            })
            .collect()
    });
    &COLUMNS[&table]
}

/// Splits a game list while preserving exact spelling inside each item.
pub(crate) fn list(raw: &str) -> impl Iterator<Item = &str> {
    raw.split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
}

impl<'a> Column<'a> {
    /// Variant fields use the entity graph, while ordinary references use source options.
    pub(crate) fn reference_source(&self) -> Option<&'a str> {
        self.source
            .filter(|source| self.control == "reference" && *source != "csv:variants.variantId")
    }

    /// Checks the stored text without converting it to the game's lossy runtime representation.
    /// Only numeric columns return a number, for use by the separate advisory bounds.
    pub(crate) fn check(&self, raw: &str) -> Result<Option<f64>, &'static str> {
        if raw.is_empty()
            || (self.required || matches!(self.control, "number" | "boolean"))
                && raw.trim().is_empty()
        {
            return if self.required {
                Err("必填字段不能为空")
            } else {
                Ok(None)
            };
        }
        if let Some(options) = &self.options {
            let valid = if self.control == "tags" {
                list(raw).all(|item| options.contains(&item))
            } else {
                options.contains(&raw)
            };
            if !valid {
                return Err("值不在允许范围内");
            }
        }
        let (kind, message) = match self.control {
            "number" if self.value_type == Some("integer") => {
                (ScalarKind::Integer, "请输入有效整数")
            }
            "number" => (ScalarKind::Float, "请输入完整的数字"),
            "boolean" => (ScalarKind::Boolean, "请输入 true 或 false"),
            _ => return Ok(None),
        };
        let value = ScalarRule {
            kind,
            minimum: self.min,
            maximum: self.max,
        }
        .prepare(raw)
        .map_err(|_| message)?;
        match value.value {
            FileValue::Integer(number) => i32::try_from(number)
                .map(|n| Some(f64::from(n)))
                .map_err(|_| "请填写 -2147483648 到 2147483647 之间的整数"),
            FileValue::Float(number) => Ok(Some(number)),
            FileValue::Bool(_) => Ok(None),
            _ => unreachable!("CSV scalar declaration"),
        }
    }
}
