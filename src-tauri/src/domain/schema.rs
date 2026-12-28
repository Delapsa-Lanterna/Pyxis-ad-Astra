use crate::errors::{AppError, AppResult, ErrorLocation, FieldProblem};
use crate::models::EntityKind;
use crate::models::file_content::PreparedValue;
use crate::models::file_content::{ChildFormats, JsonTarget, OutputFormat};
use crate::models::file_value::{Text, Value as FileValue};
use crate::parsers::game::number;
use serde_json::{Deserializer, Number, Value};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::iter;

pub(crate) mod csv;
#[cfg(test)]
mod csv_tests;
pub(crate) mod game_number;

/// Maps a file entity to its bundled definition for inspection and validation.
pub(crate) fn entity_schema_id(kind: EntityKind) -> &'static str {
    match kind {
        EntityKind::Ship => "spec-ship",
        EntityKind::Weapon => "spec-weapon",
        EntityKind::Projectile => "spec-projectile",
        EntityKind::System => "spec-system",
        EntityKind::Faction => "faction",
        EntityKind::Variant => "variant",
        EntityKind::Skin => "skin",
        EntityKind::Skill => "skill",
        EntityKind::Mission => "mission",
    }
}

#[derive(Clone, Copy, Debug)]
pub enum ScalarKind {
    Text,
    Integer,
    Float,
    Boolean,
}

#[derive(Clone, Debug)]
pub struct ScalarRule {
    pub kind: ScalarKind,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
}

fn hexadecimal(raw: &str) -> bool {
    let unsigned = raw.trim_prefix(['+', '-']);
    unsigned.starts_with("0x") || unsigned.starts_with("0X")
}

/// Parses an unsigned or signed decimal or hexadecimal literal after the caller's
/// whitespace and suffix rules. Field validation and game loading decide on overflow.
pub(crate) fn numeric_literal(raw: &str) -> Option<f64> {
    if hexadecimal(raw) {
        number::hex_float(raw)
    } else if raw
        .trim_prefix(['+', '-'])
        .starts_with(|ch: char| ch.is_ascii_digit() || ch == '.')
    {
        raw.parse().ok()
    } else {
        None
    }
}

/// Preserve exact integers when filtering, ordering or checking a write precondition.
/// The raw cell remains authoritative even when a floating column accepts the value.
#[derive(Clone)]
pub(crate) enum Numeric {
    Integer(i128),
    // Only integral text beyond i128 needs a string. Digits are canonical:
    // a possible minus sign, no exponent and no leading zeroes.
    Large(Box<str>),
    Float(f64),
}

fn compare_digits(a: &str, b: &str) -> Ordering {
    let order = a.len().cmp(&b.len()).then_with(|| a.cmp(b));
    match (a.starts_with('-'), b.starts_with('-')) {
        (true, true) => order.reverse(),
        (false, false) => order,
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
    }
}

impl Numeric {
    pub(crate) fn json_number(value: &Number) -> Self {
        if let Some(integer) = value.as_i64() {
            Self::Integer(integer.into())
        } else if let Some(integer) = value.as_u64() {
            Self::Integer(integer.into())
        } else {
            Self::Float(value.as_f64().expect("finite JSON number"))
        }
    }

    pub(crate) fn field(raw: &str, parsed: f64) -> Self {
        if let Ok(integer) = raw.parse::<i128>() {
            return Self::Integer(integer);
        }
        if hexadecimal(raw) {
            return field_integer(raw, parsed)
                .map_or(Self::Float(parsed), |n| Self::Integer(n.into()));
        }
        let Some(digits) = decimal_integer(raw) else {
            return Self::Float(parsed);
        };
        match digits.parse::<i128>() {
            Ok(value) => Self::Integer(value),
            Err(_) => Self::Large(digits.into_boxed_str()),
        }
    }

    pub(crate) fn compare(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Integer(a), Self::Integer(b)) => a.cmp(b),
            (Self::Float(a), Self::Float(b)) => a.partial_cmp(b).expect("finite values"),
            (Self::Large(a), Self::Large(b)) => compare_digits(a, b),
            (Self::Large(a), Self::Integer(_)) => {
                if a.starts_with('-') {
                    Ordering::Less
                } else {
                    Ordering::Greater
                }
            }
            // Every f64 with this many digits is already integral. Formatting
            // with zero fractional digits exposes the exact binary value.
            (Self::Large(a), Self::Float(b)) => compare_digits(a, &format!("{b:.0}")),
            (Self::Integer(_), Self::Float(b)) if *b >= -(i128::MIN as f64) => Ordering::Less,
            (Self::Integer(_), Self::Float(b)) if *b < i128::MIN as f64 => Ordering::Greater,
            (Self::Integer(a), Self::Float(b)) => a
                .cmp(&(*b as i128))
                .then_with(|| 0.0_f64.partial_cmp(&b.fract()).expect("finite fraction")),
            (Self::Integer(_) | Self::Float(_), Self::Large(_))
            | (Self::Float(_), Self::Integer(_)) => other.compare(self).reverse(),
        }
    }

    pub(crate) fn double(&self) -> f64 {
        match self {
            Self::Integer(n) => *n as f64,
            Self::Float(n) => *n,
            Self::Large(n) => n.parse().expect("finite decimal integer"),
        }
    }
}

pub(crate) fn field_literal(text: &str) -> &str {
    text.trim().trim_suffix(['f', 'F', 'd', 'D'])
}

/// Returns the complete field literal without its optional type suffix and its finite value.
pub(crate) fn field_number(input: &str) -> Option<(&str, f64)> {
    let raw = field_literal(input);
    numeric_literal(raw)
        .filter(|value| value.is_finite())
        .map(|value| (raw, value))
}

/// Decimal integer fields retain every digit, including integral exponents beyond f64 precision.
pub(crate) fn field_integer(raw: &str, parsed: f64) -> Option<i64> {
    if hexadecimal(raw) {
        (parsed.fract() == 0.0 && parsed >= i64::MIN as f64 && parsed < 9223372036854775808.0)
            .then_some(parsed as i64)
    } else {
        decimal_integer(raw)?.parse().ok()
    }
}

impl ScalarRule {
    pub fn prepare(&self, input: &str) -> AppResult<PreparedValue> {
        let (value, output) = match self.kind {
            ScalarKind::Text => (FileValue::Text(Text::new(input)), OutputFormat::Value),
            ScalarKind::Boolean => match input.trim().to_ascii_lowercase().as_str() {
                "true" => (FileValue::Bool(true), OutputFormat::Value),
                "false" => (FileValue::Bool(false), OutputFormat::Value),
                _ => return Err(input_error("请输入 true 或 false")),
            },
            ScalarKind::Integer | ScalarKind::Float => {
                let (raw, parsed) =
                    field_number(input).ok_or_else(|| input_error("请输入完整的数字"))?;
                if self.minimum.is_some_and(|min| parsed < min)
                    || self.maximum.is_some_and(|max| parsed > max)
                {
                    return Err(input_error("数值超出字段允许范围"));
                }
                match self.kind {
                    ScalarKind::Integer => {
                        let integer = field_integer(raw, parsed).ok_or_else(|| {
                            input_error(
                                "请填写 -9223372036854775808 到 9223372036854775807 之间的整数",
                            )
                        })?;
                        (FileValue::Integer(integer), OutputFormat::Integer)
                    }
                    ScalarKind::Float => (
                        FileValue::Float(if parsed == 0.0 { 0.0 } else { parsed }),
                        OutputFormat::Float,
                    ),
                    _ => unreachable!("numeric field rule"),
                }
            }
        };
        Ok(PreparedValue {
            value,
            target: JsonTarget::generated(output),
        })
    }
}

fn decimal_integer(raw: &str) -> Option<String> {
    let negative = raw.starts_with('-');
    let raw = raw.trim_prefix(['+', '-']);
    let (mantissa, exponent) = raw
        .split_once(['e', 'E'])
        .map_or(Some((raw, 0)), |(a, b)| Some((a, b.parse::<i64>().ok()?)))?;
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let mut digits = format!("{whole}{fraction}");
    let scale = exponent.checked_sub(fraction.len() as i64)?;
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() {
        return Some("0".into());
    }
    digits = trimmed.to_owned();
    if scale < 0 {
        let count = scale.unsigned_abs() as usize;
        if count > digits.len() || !digits[digits.len() - count..].bytes().all(|b| b == b'0') {
            return None;
        }
        digits.truncate(digits.len() - count);
    } else {
        // A finite f64 input can have at most 309 digits before the point.
        if scale > 308 || digits.len() + scale as usize > 309 {
            return None;
        }
        digits.extend(iter::repeat_n('0', scale as usize));
    }
    if negative {
        digits.insert(0, '-');
    }
    Some(digits)
}

fn input_error(message: &str) -> AppError {
    AppError::message("config.value_invalid", message)
}

pub fn prepare_document(value: &Value, schema: &Value) -> AppResult<PreparedValue> {
    if let Some(root) = schema.get("root") {
        return prepare_field(value, root);
    }
    let mut prepared = prepare_value(value)?;
    for field in schema["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|section| section["fields"].as_array().into_iter().flatten())
    {
        let key = field["key"].as_str().expect("schema field key");
        let path = key
            .strip_prefix("file.")
            .unwrap_or(key)
            .replace('[', ".")
            .replace(']', "");
        let path = path.split('.').collect::<Vec<_>>();
        prepare_path(&mut prepared.value, &mut prepared.target, &path, field)?;
    }
    Ok(prepared)
}
pub fn prepare_value(value: &Value) -> AppResult<PreparedValue> {
    let (value, children) = match value {
        Value::Null => (FileValue::Null, None),
        Value::Bool(value) => (FileValue::Bool(*value), None),
        Value::String(value) => (FileValue::Text(Text::new(value)), None),
        Value::Number(number) => {
            let value = if let Some(value) = number.as_i64() {
                FileValue::Integer(value)
            } else if number.is_u64() {
                return Err(input_error("整数超出文件支持的范围"));
            } else {
                FileValue::Float(number.as_f64().expect("JSON float"))
            };
            (value, None)
        }
        Value::Array(values) => {
            let (values, targets) = values
                .iter()
                .map(prepare_value)
                .collect::<AppResult<Vec<_>>>()?
                .into_iter()
                .map(|prepared| (prepared.value, prepared.target))
                .unzip();
            (FileValue::Array(values), Some(ChildFormats::Array(targets)))
        }
        Value::Object(fields) => {
            let (fields, targets) = fields
                .iter()
                .map(|(key, value)| prepare_value(value).map(|value| (Text::new(key), value)))
                .collect::<AppResult<Vec<_>>>()?
                .into_iter()
                .map(|(key, prepared)| ((key.clone(), prepared.value), (key, prepared.target)))
                .unzip();
            (
                FileValue::Object(fields),
                Some(ChildFormats::Object(targets)),
            )
        }
    };
    Ok(PreparedValue {
        value,
        target: JsonTarget {
            source: None,
            output: OutputFormat::Value,
            children,
        },
    })
}
fn prepare_field(value: &Value, field: &Value) -> AppResult<PreparedValue> {
    if let Some(fields) = field["variants"].as_array()
        && let Some(field) = fields.iter().find(|field| shape(field, value))
    {
        return prepare_field(value, field);
    }
    if matches!(
        field["type"].as_str(),
        Some("integer" | "float" | "boolean")
    ) {
        let kind = match field["type"].as_str().expect("scalar type") {
            "integer" => ScalarKind::Integer,
            "float" => ScalarKind::Float,
            _ => ScalarKind::Boolean,
        };
        let input = value
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| value.to_string());
        return ScalarRule {
            kind,
            minimum: field["min"].as_f64(),
            maximum: field["max"].as_f64(),
        }
        .prepare(&input);
    }
    let mut prepared = prepare_value(value)?;
    match (&mut prepared.value, &mut prepared.target.children, value) {
        (
            FileValue::Object(values),
            Some(ChildFormats::Object(targets)),
            Value::Object(original),
        ) => {
            for ((key, value), (_, target)) in values.iter_mut().zip(targets) {
                let name = key.as_str().expect("business object key");
                let rule = field["nested"]
                    .as_array()
                    .and_then(|fields| {
                        fields
                            .iter()
                            .find(|field| field["key"].as_str() == Some(name))
                    })
                    .or_else(|| field.get("valueSchema"));
                if let Some(rule) = rule {
                    let prepared = prepare_field(&original[name], rule)?;
                    *value = prepared.value;
                    *target = prepared.target;
                }
            }
        }
        (FileValue::Array(values), Some(ChildFormats::Array(targets)), Value::Array(original)) => {
            if let Some(item) = field.get("item") {
                for ((value, target), original) in values.iter_mut().zip(targets).zip(original) {
                    let prepared = prepare_field(original, item)?;
                    *value = prepared.value;
                    *target = prepared.target;
                }
            }
        }
        _ => {}
    }
    Ok(prepared)
}
fn prepare_path(
    value: &mut FileValue,
    target: &mut JsonTarget,
    path: &[&str],
    field: &Value,
) -> AppResult<()> {
    if path.is_empty() {
        let original = value.to_json()?;
        let prepared = prepare_field(&original, field)?;
        *value = prepared.value;
        *target = prepared.target;
        return Ok(());
    }
    match (value, &mut target.children) {
        (FileValue::Object(values), Some(ChildFormats::Object(targets))) => {
            if let Some(index) = values.iter().position(|(key, _)| key.equals(path[0])) {
                prepare_path(
                    &mut values[index].1,
                    &mut targets[index].1,
                    &path[1..],
                    field,
                )?;
            }
        }
        (FileValue::Array(values), Some(ChildFormats::Array(targets))) => {
            if let Ok(index) = path[0].parse::<usize>()
                && index < values.len()
            {
                prepare_path(&mut values[index], &mut targets[index], &path[1..], field)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn validate_document(schema: &Value, data: &Value) -> AppResult<()> {
    checked(document_issues(schema, data, true))
}
pub fn validate_partial_document(schema: &Value, data: &Value) -> AppResult<()> {
    checked(document_issues(schema, data, false))
}
pub fn validate_field(field: &Value, data: &Value, path: &str, complete: bool) -> AppResult<()> {
    let mut issues = Vec::new();
    inspect(field, Some(data), path, complete, data, &mut issues);
    checked(issues)
}
fn checked(issues: Vec<FieldProblem>) -> AppResult<()> {
    if issues.is_empty() {
        Ok(())
    } else {
        Err(AppError::Validation {
            code: "config.shape_invalid",
            issues,
        })
    }
}
fn problem(field: &Value, path: &str, message: &str) -> FieldProblem {
    let code = if field.get("coordinate").is_some() {
        "spec.coordinate_invalid"
    } else {
        "config.shape_invalid"
    };
    labelled_problem(
        field,
        path,
        field["issueCode"].as_str().unwrap_or(code),
        field["issueMessage"].as_str().unwrap_or(message),
    )
}
fn labelled_problem(field: &Value, path: &str, code: &str, message: &str) -> FieldProblem {
    FieldProblem {
        severity: "error".into(),
        code: code.into(),
        path: path.into(),
        message: format!(
            "{} ({path}): {message}",
            field["label"].as_str().unwrap_or(path)
        ),
        location: Some(Box::new(ErrorLocation {
            field: Some(path.into()),
            ..Default::default()
        })),
    }
}
/// Decodes a non-root JSON Pointer shared by configuration reads and reviewed edits.
pub(crate) fn json_pointer(field: &str) -> Result<Vec<String>, &'static str> {
    let parts = field
        .strip_prefix('/')
        .ok_or("Expected a non-root JSON Pointer")?;
    parts
        .split('/')
        .map(|part| {
            let mut key = String::new();
            let mut chars = part.chars();
            while let Some(ch) = chars.next() {
                key.push(if ch == '~' {
                    match chars.next() {
                        Some('0') => '~',
                        Some('1') => '/',
                        _ => return Err("Invalid JSON Pointer escape"),
                    }
                } else {
                    ch
                });
            }
            Ok(key)
        })
        .collect()
}

/// Parses schema paths with array indices and JSON-quoted dictionary names.
pub(crate) fn field_path(mut field: &str) -> Option<Vec<String>> {
    let mut keys = Vec::new();
    while !field.is_empty() {
        if let Some(tail) = field.strip_prefix('[') {
            let (key, rest) = if tail.starts_with('"') {
                let mut values = Deserializer::from_str(tail).into_iter::<String>();
                let key = values.next()?.ok()?;
                (key, &tail[values.byte_offset()..])
            } else {
                let end = tail.find(']')?;
                let index = &tail[..end];
                if !index.bytes().all(|byte| byte.is_ascii_digit())
                    || index.parse::<usize>().is_err()
                {
                    return None;
                }
                (index.to_owned(), &tail[end..])
            };
            field = rest.strip_prefix(']')?;
            keys.push(key);
        } else {
            if !keys.is_empty() {
                field = field.strip_prefix('.')?;
            }
            let end = field.find(['.', '[', ']']).unwrap_or(field.len());
            if end == 0 {
                return None;
            }
            keys.push(field[..end].to_owned());
            field = &field[end..];
        }
    }
    Some(keys)
}

pub(crate) fn value_at<'a>(root: &'a Value, keys: &[String]) -> Option<&'a Value> {
    keys.iter().try_fold(root, |item, key| {
        if let Some(array) = item.as_array() {
            array.get(key.parse::<usize>().ok()?)
        } else {
            item.get(key)
        }
    })
}

/// The bundled weapon schema keeps the class rule first, followed by the mount rules.
pub(crate) fn weapon_save_rules(schema: &Value) -> &[Value] {
    schema["definitions"]["save"]["nested"]
        .as_array()
        .expect("bundled weapon rules")
}

pub(crate) fn retain_changed_issues(
    issues: &mut Vec<FieldProblem>,
    before: &Value,
    after: &Value,
    previous: &[FieldProblem],
) {
    let keys = previous
        .iter()
        .map(|item| (&item.path, &item.code, &item.message))
        .collect::<HashSet<_>>();
    issues.retain(|issue| {
        !keys.contains(&(&issue.path, &issue.code, &issue.message))
            || field_path(&issue.path)
                .is_none_or(|keys| value_at(before, &keys) != value_at(after, &keys))
    });
}

// ShipHullSpecLoader selects from the original list, then removes all selected engines at once.
pub(crate) fn removed_engines(skin: &Value, count: usize) -> AppResult<HashSet<usize>> {
    let mut removed = HashSet::new();
    if let Some(items) = skin["removeEngineSlots"].as_array() {
        for (position, value) in items.iter().enumerate() {
            let index = game_number::json_integer(value).ok_or_else(|| {
                AppError::message(
                    "config.shape_invalid",
                    "请填写要移除的引擎槽序号，从 0 开始",
                )
                .at_field(format!("removeEngineSlots[{position}]"))
            })?;
            if let Ok(index) = usize::try_from(index)
                && index < count
            {
                removed.insert(index);
            }
        }
    }
    Ok(removed)
}

pub(crate) fn available_indices(item: &str, count: usize) -> String {
    match count {
        0 => format!("没有可用的{item}"),
        1 => "可用编号为 0".into(),
        _ => format!("可用编号为 0 到 {}", count - 1),
    }
}

pub(crate) fn engine_index(key: &str, count: usize) -> Option<usize> {
    usize::try_from(key.parse::<i32>().ok()?)
        .ok()
        .filter(|index| *index < count)
}

/// A whole-document update can hide a rename by replacing both the slot array
/// and the weapon map. Compare identities, not array offsets, so reordering and
/// deleting a slot do not claim some other slot's unassigned weapon.
pub(crate) fn check_builtin_renames(
    definition: &Value,
    before: &Value,
    after: &Value,
    issues: &mut Vec<FieldProblem>,
) {
    let Some(weapons) = before["builtInWeapons"].as_object() else {
        return;
    };
    if weapons.len() < 2 || before["weaponSlots"] == after["weaponSlots"] {
        return;
    }
    fn slots(document: &Value) -> impl Iterator<Item = &str> {
        document["weaponSlots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|slot| slot["id"].as_str())
    }
    let old = slots(before).collect::<HashSet<_>>();
    let new = slots(after).collect::<HashSet<_>>();
    if !old.difference(&new).any(|id| weapons.contains_key(*id)) {
        return;
    }
    for id in weapons
        .keys()
        .filter(|id| new.contains(id.as_str()) && !old.contains(id.as_str()))
    {
        issues.push(labelled_problem(
            &definition["definitions"]["builtInWeapons"],
            &format!("builtInWeapons[{}]", Value::String(id.clone())),
            "spec.builtin_slot_conflict",
            &format!("槽位 {id} 已有内置武器，改名会覆盖原记录，请换一个 ID"),
        ));
    }
}

/// New documents must pass all checks. Only unchanged errors may survive an edit.
/// A sparse file can become complete when a rename or replacement writes its first local ID.
pub(crate) fn validate_document_change(
    schema: &'static Value,
    before: Option<(&Value, bool)>,
    after: &Value,
    complete: bool,
) -> AppResult<()> {
    let mut issues = document_issues(schema, after, complete);
    if !issues.is_empty()
        && let Some((before, was_complete)) = before
    {
        retain_changed_issues(
            &mut issues,
            before,
            after,
            &document_issues(schema, before, was_complete),
        );
    }
    if schema["id"] == "spec-ship"
        && let Some((previous, _)) = before
    {
        check_builtin_renames(schema, previous, after, &mut issues);
    }
    if schema["id"] == "spec-weapon"
        && let Some(code) = weapon_save_rules(schema)
            .iter()
            .filter_map(|rule| rule["issueCode"].as_str())
            .find(|code| issues.iter().any(|issue| issue.code == *code))
    {
        return Err(AppError::Validation { code, issues });
    }
    checked(issues)
}

fn read_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    if path.contains(['.', '[']) {
        value_at(root, &field_path(path)?)
    } else {
        root.get(path)
    }
}
fn visible(condition: &Value, root: &Value) -> bool {
    let branch = |condition: &Value| {
        condition
            .as_object()
            .expect("schema condition object")
            .iter()
            .all(|(key, expected)| {
                let value = read_path(root, key).unwrap_or(&Value::Null);
                if let Some(options) = expected.as_array() {
                    options.contains(value)
                } else {
                    value
                        .as_f64()
                        .or_else(|| value.as_str()?.parse().ok())
                        .is_some_and(|actual| {
                            actual > expected["gt"].as_f64().expect("schema threshold")
                        })
                }
            })
    };
    match condition {
        Value::Null => true,
        Value::Array(branches) => branches.iter().any(branch),
        _ => branch(condition),
    }
}
fn required(field: &Value, read: impl Fn(&str) -> Option<Value>) -> bool {
    field["required"] == true
        || field["requiredWhen"].as_object().is_some_and(|conditions| {
            conditions.iter().all(|(key, expected)| {
                let value = read(key);
                if expected.is_string() {
                    value.as_ref() == Some(expected)
                } else if let Some(minimum) = expected["min"].as_f64() {
                    value
                        .as_ref()
                        .and_then(Value::as_f64)
                        .is_some_and(|v| v >= minimum)
                } else {
                    value.is_none()
                }
            })
        })
}
fn shape(field: &Value, value: &Value) -> bool {
    match field["type"].as_str().expect("schema field type") {
        "json" => true,
        "object" => value.is_object() || field["format"] == "array-of-entries" && value.is_array(),
        "array" | "string-array" | "tag-select" | "color-rgb" | "color-rgba" => value.is_array(),
        "integer" | "float" => value.is_number() || value.is_string(),
        "boolean" => {
            value.is_boolean()
                || value.as_str().is_some_and(|v| {
                    v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false")
                })
        }
        _ => value.is_string(),
    }
}
pub fn document_issues(schema: &Value, data: &Value, complete: bool) -> Vec<FieldProblem> {
    let mut issues = Vec::new();
    if let Some(root) = schema.get("root") {
        inspect(
            root,
            Some(data),
            root["key"].as_str().expect("root key"),
            complete,
            data,
            &mut issues,
        );
        return issues;
    }
    let fields = schema["sections"]
        .as_array()
        .expect("schema sections")
        .iter()
        .flat_map(|section| {
            section["fields"]
                .as_array()
                .expect("schema section fields")
                .iter()
                .map(move |field| (field, visible(&section["visibleWhen"], data)))
        })
        .collect::<Vec<_>>();
    inspect_fields(&fields, data, "", complete, &mut issues);
    inspect_spec_definitions(schema, data, complete, &mut issues);
    if issues.len() > 1 {
        let mut seen = HashSet::new();
        issues.retain(|item| {
            seen.insert((item.path.clone(), item.code.clone(), item.message.clone()))
        });
    }
    issues
}

fn inspect_fields(
    fields: &[(&Value, bool)],
    data: &Value,
    prefix: &str,
    complete: bool,
    issues: &mut Vec<FieldProblem>,
) {
    for (field, section_visible) in fields {
        let key = field["key"].as_str().expect("field key");
        let key = key.trim_prefix("file.");
        let mut effective = (*field).clone();
        effective["required"] = Value::Bool(
            *section_visible
                && required(field, |key| {
                    read_path(data, key.trim_prefix("file."))
                        .cloned()
                        .or_else(|| {
                            fields
                                .iter()
                                .find(|(field, _)| field["key"] == key)
                                .and_then(|(field, _)| field.get("default"))
                                .cloned()
                        })
                }),
        );
        if matches!(field["coordinate"].as_str(), Some("point" | "points"))
            && let Some((name, suffix)) = key.rsplit_once('[')
            && let Some(source) = read_path(data, name)
        {
            let multiple = field["coordinate"] == "points";
            let offset = usize::from(suffix == "1]");
            if let Some(items) = source
                .as_array()
                .filter(|v| v.len() >= 2 && v.len().is_multiple_of(2) && (multiple || v.len() == 2))
            {
                for (i, item) in items.iter().enumerate().skip(offset).step_by(2) {
                    inspect(
                        &effective,
                        Some(item),
                        &format!("{prefix}{name}[{i}]"),
                        complete,
                        data,
                        issues,
                    );
                }
            } else if offset == 0 {
                let message = if multiple {
                    "应按横、纵坐标成对填写"
                } else {
                    "应填写一组横、纵坐标"
                };
                issues.push(problem(field, &format!("{prefix}{name}"), message));
            }
            continue;
        }
        inspect(
            &effective,
            read_path(data, key),
            &format!("{prefix}{key}"),
            complete,
            data,
            issues,
        );
    }
}

// The canvas editors bind these definitions to individual objects and array rows.
// Their field keys use paths relative to the row, including indexed coordinates.
fn inspect_spec_definitions(
    schema: &Value,
    data: &Value,
    complete: bool,
    issues: &mut Vec<FieldProblem>,
) {
    let definitions = &schema["definitions"];
    let rows = |name: &str| {
        data[name]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter(|(_, row)| row.is_object())
    };
    let nested = |field: &Value, row: &Value, prefix: &str, issues: &mut Vec<FieldProblem>| {
        let fields = field["nested"]
            .as_array()
            .expect("specification field group")
            .iter()
            .map(|field| (field, true))
            .collect::<Vec<_>>();
        inspect_fields(&fields, row, prefix, complete, issues);
    };
    let declared = |field: &Value, issues: &mut Vec<FieldProblem>| {
        let key = field["key"].as_str().expect("specification field");
        if field["nested"].is_array() && data[key].is_object() {
            nested(field, &data[key], &format!("{key}."), issues);
        } else {
            inspect(field, data.get(key), key, complete, data, issues);
        }
    };
    match schema["id"].as_str() {
        Some("spec-weapon") => {
            // The first save rule is already referenced by the specClass section field.
            for field in &weapon_save_rules(schema)[1..] {
                declared(field, issues);
            }
            for name in ["muzzleFlashSpec", "smokeSpec"] {
                declared(&definitions[name], issues);
            }
            return;
        }
        Some("spec-projectile") => declared(&definitions["explosion"], issues),
        Some("spec-ship") => {
            for name in [
                "bounds",
                "weaponSlots",
                "builtInMods",
                "builtInWings",
                "builtInWeapons",
            ] {
                declared(&definitions[name], issues);
            }
            let mut seen = HashSet::new();
            for (index, slot) in rows("weaponSlots") {
                let prefix = format!("weaponSlots[{index}].");
                nested(&definitions["slot"], slot, &prefix, issues);
                let Some(id) = slot["id"].as_str() else {
                    continue;
                };
                if !seen.insert(id) {
                    let mut issue = problem(
                        &definitions["slot"],
                        &format!("{prefix}id"),
                        &format!("槽位 ID {id} 已被使用"),
                    );
                    issue.code = "spec.slot_id_duplicate".into();
                    issues.push(issue);
                }
                if matches!(slot["type"].as_str(), Some("BUILT_IN" | "DECORATIVE"))
                    && let Some(weapon) = data["builtInWeapons"].get(id)
                {
                    inspect(
                        &definitions["builtInWeapon"],
                        Some(weapon),
                        &format!("builtInWeapons[{}]", slot["id"]),
                        complete,
                        data,
                        issues,
                    );
                }
            }
            if (complete || data["weaponSlots"].is_array())
                && let Some(weapons) = data["builtInWeapons"].as_object()
            {
                for id in weapons.keys().filter(|key| !seen.contains(key.as_str())) {
                    let mut issue = problem(
                        &definitions["builtInWeapons"],
                        &format!("builtInWeapons[{}]", Value::String(id.clone())),
                        &format!("内置武器找不到槽位 {id}，请同时修改槽位 ID 和对应的武器记录"),
                    );
                    issue.code = "spec.builtin_slot_missing".into();
                    issues.push(issue);
                }
            }
        }
        _ => return,
    }
    declared(&definitions["engineSlots"], issues);
    for (index, engine) in rows("engineSlots") {
        let prefix = format!("engineSlots[{index}].");
        nested(&definitions["engine"], engine, &prefix, issues);
        if engine["style"] == "CUSTOM" {
            nested(&definitions["customEngine"], engine, &prefix, issues);
        }
    }
}

fn inspect(
    field: &Value,
    value: Option<&Value>,
    path: &str,
    complete: bool,
    root: &Value,
    issues: &mut Vec<FieldProblem>,
) {
    if value.is_none() && !visible(&field["visibleWhen"], root) {
        return;
    }
    let Some(value) = value else {
        if complete && field["required"] == true {
            // Absence belongs to the document's required-field policy, not to coordinate shape.
            issues.push(labelled_problem(
                field,
                path,
                field["issueCode"]
                    .as_str()
                    .unwrap_or("config.shape_invalid"),
                field["issueMessage"].as_str().unwrap_or("必填字段未设置"),
            ));
        }
        return;
    };
    if complete
        && field["required"] == true
        && field["allowEmptyString"] != true
        && value.as_str().is_some_and(|v| v.trim().is_empty())
    {
        issues.push(problem(field, path, "必填字段未设置"));
        return;
    }
    if let Some(variants) = field["variants"].as_array() {
        if let Some(candidate) = variants.iter().find(|candidate| shape(candidate, value)) {
            let mut candidate = candidate.clone();
            candidate["required"] = field["required"].clone();
            inspect(&candidate, Some(value), path, complete, root, issues);
        } else {
            issues.push(problem(field, path, "内容类型不符合字段定义"));
        }
        return;
    }
    if !shape(field, value) {
        issues.push(problem(field, path, "内容类型不符合字段定义"));
        return;
    }
    match field["type"].as_str().expect("schema field type") {
        "object" if value.is_array() => {
            // Validate physical entries before any repeated slot can mask an earlier value.
            let entries = value.as_array().expect("array-of-entries");
            count(field, path, entries.len(), complete, issues);
            let mut item = field.clone();
            for key in ["minEntries", "minEntriesWhenComplete", "maxEntries"] {
                item.as_object_mut().expect("object schema").remove(key);
            }
            for (index, entry) in entries.iter().enumerate() {
                let at = format!("{path}[{index}]");
                if entry.as_object().is_some_and(|object| object.len() == 1) {
                    inspect(&item, Some(entry), &at, complete, root, issues);
                } else {
                    issues.push(problem(field, &at, "每一项只能填写一对名称和值"));
                }
            }
        }
        "object" => {
            let object = value.as_object().expect("object shape");
            count(field, path, object.len(), complete, issues);
            if complete && let Some(keys) = field["exclusiveKeys"].as_array() {
                let keys = keys.iter().map(|key| key.as_str().expect("exclusive key"));
                if keys.clone().filter(|key| object.contains_key(*key)).count() != 1 {
                    let names = keys.collect::<Vec<_>>().join("、");
                    issues.push(problem(
                        field,
                        path,
                        &format!("请在 {names} 中选择一项填写"),
                    ));
                }
            }
            let nested = field["nested"].as_array();
            for child in nested.into_iter().flatten() {
                let key = child["key"].as_str().expect("child key");
                let mut effective = child.clone();
                effective["required"] = Value::Bool(required(child, |key| {
                    object.get(key).cloned().or_else(|| {
                        nested
                            .and_then(|fields| fields.iter().find(|f| f["key"] == key))
                            .and_then(|f| f.get("default"))
                            .cloned()
                    })
                }));
                inspect(
                    &effective,
                    object.get(key),
                    &format!("{path}[{}]", Value::String(key.into())),
                    complete,
                    root,
                    issues,
                );
            }
            if field["allowExtraFields"] == true {
                for (key, value) in object.iter().filter(|(key, _)| {
                    !nested.is_some_and(|fields| fields.iter().any(|f| f["key"] == **key))
                }) {
                    let path = format!("{path}[{}]", Value::String(key.clone()));
                    if field["reservedKeys"]
                        .as_array()
                        .is_some_and(|keys| keys.iter().any(|v| v.as_str() == Some(key)))
                    {
                        issues.push(problem(field, &path, "名称为保留名称"));
                    }
                    if let Some(schema) = field.get("keySchema") {
                        inspect(
                            schema,
                            Some(&Value::String(key.clone())),
                            &path,
                            true,
                            root,
                            issues,
                        );
                    }
                    if let Some(schema) = field.get("valueSchema") {
                        inspect(schema, Some(value), &path, complete, root, issues);
                    }
                }
            }
        }
        "array" | "string-array" | "tag-select" | "color-rgb" | "color-rgba" => {
            let items = value.as_array().expect("array shape");
            if field["coordinate"] == "points" && !items.len().is_multiple_of(2) {
                let message = if items.len() == 1 {
                    "请补齐这个点的纵坐标"
                } else {
                    "请补齐最后一个点的纵坐标，或删除多出的数值"
                };
                issues.push(labelled_problem(
                    field,
                    path,
                    "spec.coordinate_invalid",
                    message,
                ));
            } else {
                count(field, path, items.len(), complete, issues);
            }
            let kind = field["type"].as_str().expect("array type");
            if kind.starts_with("color-")
                && (items.len() != if kind == "color-rgb" { 3 } else { 4 }
                    || items.iter().any(|v| v.as_u64().is_none_or(|v| v > 255)))
            {
                issues.push(problem(field, path, "颜色通道应为 0 至 255 的整数"));
            }
            if matches!(kind, "string-array" | "tag-select")
                && items.iter().any(|v| {
                    !v.is_string()
                        || field["options"]
                            .as_array()
                            .is_some_and(|options| !options.contains(v))
                })
            {
                issues.push(problem(field, path, "列表项不符合字段定义"));
            }
            if let Some(item) = field.get("item") {
                for (index, value) in items.iter().enumerate() {
                    inspect(
                        item,
                        Some(value),
                        &format!("{path}[{index}]"),
                        complete,
                        root,
                        issues,
                    );
                }
            }
        }
        "integer" | "float" => {
            let input = value
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| value.to_string());
            let rule = ScalarRule {
                kind: if field["type"] == "integer" {
                    ScalarKind::Integer
                } else {
                    ScalarKind::Float
                },
                minimum: field["min"].as_f64(),
                maximum: field["max"].as_f64(),
            };
            match rule.prepare(&input) {
                Err(_) => issues.push(problem(field, path, "数值不符合字段定义")),
                Ok(prepared)
                    if field.get("coordinate").is_some()
                        && matches!(prepared.value,FileValue::Float(value) if !(value as f32).is_finite()) =>
                {
                    issues.push(problem(field, path, "坐标超出游戏数值范围"))
                }
                Ok(_) => {}
            }
        }
        "enum"
            if field["options"]
                .as_array()
                .is_some_and(|options| !options.is_empty() && !options.contains(value))
                && (field["required"] == true || value.as_str() != Some("")) =>
        {
            issues.push(problem(field, path, "值不在允许范围内"));
        }
        _ => {}
    }
}
fn count(field: &Value, path: &str, length: usize, complete: bool, issues: &mut Vec<FieldProblem>) {
    let minimum = if complete {
        field
            .get("minEntriesWhenComplete")
            .unwrap_or(&field["minEntries"])
    } else {
        &field["minEntries"]
    };
    if let Some(min) = minimum.as_u64().filter(|&min| (length as u64) < min) {
        issues.push(problem(
            field,
            path,
            &format!("至少需要 {min} 项，当前有 {length} 项"),
        ));
    } else if let Some(max) = field["maxEntries"]
        .as_u64()
        .filter(|&max| (length as u64) > max)
    {
        issues.push(problem(
            field,
            path,
            &format!("最多允许 {max} 项，当前有 {length} 项"),
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parsers;
    use serde_json::json;

    #[test]
    fn collects_every_structural_failure_and_keeps_partial_omissions() {
        let schema = json!({"sections":[{"fields":[
            {"key":"count","label":"Count","type":"integer"},
            {"key":"choice","label":"Choice","type":"object","exclusiveKeys":["a","b"]},
            {"key":"items","label":"Items","type":"array","item":{"type":"object","nested":[{"key":"name","type":"string","required":true}]}}
        ]}]});
        let data = json!({"count":null,"choice":{"a":1,"b":2},"items":[{},{}]});
        let issues = document_issues(&schema, &data, true);
        assert_eq!(
            issues
                .iter()
                .map(|issue| issue.path.as_str())
                .collect::<Vec<_>>(),
            [
                "count",
                "choice",
                "items[0][\"name\"]",
                "items[1][\"name\"]"
            ]
        );
        assert!(document_issues(&schema, &json!({"items":[{}]}), false).is_empty());
        let error = validate_document(&schema, &data)
            .unwrap_err()
            .at_path("fixture.json");
        let wire = serde_json::to_value(error).unwrap();
        assert_eq!(wire["issues"].as_array().unwrap().len(), 4);
        assert!(
            wire["issues"]
                .as_array()
                .unwrap()
                .iter()
                .all(|issue| issue["location"]["path"] == "fixture.json")
        );
    }

    #[test]
    fn indexed_coordinates_require_arrays_and_every_launch_port_is_checked() {
        let ship = parsers::bundled_schema("spec-ship");
        let projectile = parsers::bundled_schema("spec-projectile");
        let weapon = parsers::bundled_schema("spec-weapon");
        for (schema, data, expected) in [
            (ship, json!({"center":{"0":1,"1":2}}), "center"),
            (ship, json!({"moduleAnchor":[0,1e40]}), "moduleAnchor[1]"),
            (
                weapon,
                json!({"hardpointOffsets":[1,2,"0x1p+128",4]}),
                "hardpointOffsets[2]",
            ),
            (ship, json!({"shieldCenter":[4]}), "shieldCenter"),
            (ship, json!({"moduleAnchor":"0,0"}), "moduleAnchor"),
            (ship, json!({"bounds":[0,1,2]}), "bounds"),
            (
                ship,
                json!({"engineSlots":[{"location":[1,2,3]}]}),
                "engineSlots[0].location",
            ),
            (projectile, json!({"size":{"0":1,"1":2}}), "size"),
            (
                projectile,
                json!({"engineSlots":[{"loc":false}]}),
                "engineSlots[0].loc",
            ),
            (weapon, json!({"turretOffsets":[1,2,3]}), "turretOffsets"),
            (
                weapon,
                json!({"hardpointOffsets":[1,2,"x",4]}),
                "hardpointOffsets[2]",
            ),
            (
                ship,
                json!({"weaponSlots":[{"type":"LAUNCH_BAY","locations":[1,2,3]}]}),
                "weaponSlots[0].locations",
            ),
        ] {
            let issues = document_issues(schema, &data, false);
            assert!(
                issues.iter().any(|issue| issue.path == expected),
                "{data}: {issues:?}"
            );
        }
        let mut valid = json!({"weaponSlots":[{"type":"LAUNCH_BAY","locations":[1,2,3,4,5,6]}]});
        assert!(document_issues(ship, &valid, false).is_empty());
        for i in 0..6 {
            let point = &mut valid["weaponSlots"][0]["locations"][i];
            let old = point.take();
            *point = json!("outside");
            let issues = document_issues(ship, &valid, false);
            assert_eq!(issues.len(), 1);
            assert_eq!(issues[0].path, format!("weaponSlots[0].locations[{i}]"));
            valid["weaponSlots"][0]["locations"][i] = old;
        }
        assert!(document_issues(weapon, &json!({"turretOffsets":[0,0,1,2,3,4]}), false).is_empty());
    }

    #[test]
    fn a_shared_projectile_constraint_reports_once_per_physical_field() {
        let schema = parsers::bundled_schema("spec-projectile");
        let issues = document_issues(
            schema,
            &json!({"specClass":"projectile","glowRadius":"bad","hitGlowRadius":"bad"}),
            false,
        );
        let paths = issues
            .iter()
            .map(|problem| problem.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(paths, ["glowRadius", "hitGlowRadius"]);
    }

    #[test]
    fn renaming_a_slot_requires_its_builtin_weapon_to_move_in_the_same_document() {
        let schema = parsers::bundled_schema("spec-ship");
        let original =
            json!({"weaponSlots":[{"id":"A.1","type":"BUILT_IN"}],"builtInWeapons":{"A.1":"gun"}});
        let mut changed = original.clone();
        changed["weaponSlots"][0]["id"] = json!("B");
        let error = validate_document_change(schema, Some((&original, false)), &changed, false)
            .unwrap_err();
        assert_eq!(error.field_problems()[0].path, "builtInWeapons[\"A.1\"]");
        changed["builtInWeapons"] = json!({"B":"gun"});
        validate_document_change(schema, Some((&original, false)), &changed, false).unwrap();
        let mut unrelated = changed.clone();
        unrelated["builtInWeapons"]["extra"] = json!("sample");
        let mut renamed = unrelated.clone();
        renamed["hullName"] = json!("New");
        validate_document_change(schema, Some((&unrelated, false)), &renamed, false).unwrap();
    }

    #[test]
    fn variant_module_validation_checks_each_physical_entry() {
        let schema = parsers::bundled_schema("variant");
        for complete in [true, false] {
            let paths = |modules: Value| {
                let data = json!({"variantId":"base", "hullId":"ship", "weaponGroups":[], "modules":modules});
                document_issues(schema, &data, complete)
                    .into_iter()
                    .map(|issue| issue.path)
                    .collect::<Vec<_>>()
            };
            assert!(paths(json!([{"L":"first"},{"L":"last"}])).is_empty());
            assert_eq!(paths(json!({"L":7})), [r#"modules["L"]"#]);
            assert_eq!(paths(json!([{"L":7},{"L":"last"}])), [r#"modules[0]["L"]"#]);
            assert_eq!(
                paths(json!([{"L":"first"},{"L":7}])),
                [r#"modules[1]["L"]"#]
            );
            assert_eq!(
                paths(json!([{"L":7},{"L":"last"},{},{"L":"ok","R":"child"}, {"R":false}])),
                [
                    r#"modules[0]["L"]"#,
                    "modules[2]",
                    "modules[3]",
                    r#"modules[4]["R"]"#
                ]
            );
        }
    }

    #[test]
    fn document_checks_declared_required_paths_and_visibility() {
        let schema = json!({"sections":[{"fields":[
            {"key":"width","type":"float","required":true},
            {"key":"center[0]","type":"float","required":true},
            {"key":"textureType","type":"string","required":true,"visibleWhen":{"specClass":["beam"]}}
        ]}]});
        let mut data = json!({"width":2,"center":[1,2],"specClass":"projectile"});
        validate_document(&schema, &data).unwrap();
        data.as_object_mut().unwrap().remove("width");
        assert!(
            validate_document(&schema, &data)
                .unwrap_err()
                .to_string()
                .contains("width")
        );
        validate_partial_document(&schema, &json!({})).unwrap();
        assert!(validate_partial_document(&schema, &json!({"width":"invalid"})).is_err());
        data["width"] = json!(2);
        data["center[0]"] = json!(2);
        data["center"] = json!([]);
        assert!(
            validate_document(&schema, &data)
                .unwrap_err()
                .to_string()
                .contains("center[0]")
        );
        data["center"] = json!([1, 2]);
        data["specClass"] = json!("beam");
        assert!(
            validate_document(&schema, &data)
                .unwrap_err()
                .to_string()
                .contains("textureType")
        );
        data["textureType"] = json!("SMOOTH");
        validate_document(&schema, &data).unwrap();
    }

    #[test]
    fn bounds_schema_consumes_the_shared_numeric_item_rule() {
        let schema = parsers::bundled_schema("spec-ship");
        let bounds = &schema["definitions"]["bounds"];
        for value in [
            json!([]),
            json!([0, 0]),
            json!([0, 0, 2.625, 0]),
            json!([0, 0, "7e1", -2]),
        ] {
            validate_field(bounds, &value, "bounds", true).unwrap();
        }
        for value in [
            json!("invalid"),
            json!([0, 0, 2.625]),
            json!([0, 1e40]),
            json!([0, 0, "invalid", 2]),
            json!([null, 0]),
        ] {
            assert!(validate_field(bounds, &value, "bounds", true).is_err());
        }
    }

    #[test]
    fn required_string_presence_and_complete_cardinality_are_independent() {
        let field = json!({"key":"file","type":"path","required":true,"allowEmptyString":true});
        validate_field(&field, &json!(""), "file", true).unwrap();
        let schema = json!({"sections":[{"fields":[field]}]});
        assert_eq!(document_issues(&schema, &json!({}), true).len(), 1);
        assert!(document_issues(&schema, &json!({}), false).is_empty());
        let root = json!({"key":"file","type":"object","minEntriesWhenComplete":1});
        validate_field(&root, &json!({}), "file", false).unwrap();
        assert_eq!(
            validate_field(&root, &json!({}), "file", true)
                .unwrap_err()
                .field_problems()
                .len(),
            1
        );
        validate_field(&root, &json!({"effect":[]}), "file", true).unwrap();
    }
}
