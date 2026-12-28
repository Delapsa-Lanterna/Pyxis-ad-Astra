use crate::errors::{AppError, AppResult};
use serde_json::{Value, json};

/// Every installed variant needs the same equipment shapes. Inline previews also
/// check file identifiers before the session opens and require one slot per array item.
pub(crate) fn validate_equipment(
    data: &Value,
    preview_id: Option<fn(&str) -> AppResult<()>>,
) -> AppResult<()> {
    let invalid = |path: &str, message: &str| {
        let code = if preview_id.is_some() {
            "variant.invalid_request"
        } else {
            "variant.invalid_data"
        };
        AppError::message(code, message).at_field(path)
    };
    let map = |entries: &Value, path: &str, single: bool| -> AppResult<()> {
        let items = entries
            .as_object()
            .ok_or_else(|| invalid(path, "请用 JSON 对象填写装备，键名为槽位 ID，值为装备 ID"))?;
        if single && (items.is_empty() || (preview_id.is_some() && items.len() != 1)) {
            return Err(invalid(path, "请为每个模块单独填写一组槽位 ID 和装配 ID"));
        }
        for (slot, value) in items {
            let field = || format!("{path}[{}]", json!(slot));
            let id = value
                .as_str()
                .ok_or_else(|| invalid(&field(), "装备 ID 应为字符串"))?;
            if let Some(check) = preview_id {
                check(id).map_err(|error| error.at_field(field()))?;
            }
        }
        Ok(())
    };
    if let Some(modules) = data.get("modules") {
        if let Some(items) = modules.as_array() {
            for (index, item) in items.iter().enumerate() {
                map(item, &format!("modules[{index}]"), true)?;
            }
        } else {
            map(modules, "modules", false)?;
        }
    }
    for key in ["wings", "hullMods", "permaMods", "sMods", "sModdedBuiltIns"] {
        if let Some(values) = data.get(key) {
            let items = values
                .as_array()
                .ok_or_else(|| invalid(key, "应为装备 ID 列表"))?;
            if let Some(index) = items.iter().position(|id| !id.is_string()) {
                return Err(invalid(&format!("{key}[{index}]"), "装备 ID 应为字符串"));
            }
        }
    }
    if let Some(groups) = data.get("weaponGroups") {
        let groups = groups
            .as_array()
            .ok_or_else(|| invalid("weaponGroups", "应为武器组列表"))?;
        for (index, group) in groups.iter().enumerate() {
            let path = format!("weaponGroups[{index}]");
            if !group.is_object() {
                return Err(invalid(&path, "应为武器组对象"));
            }
            map(&group["weapons"], &format!("{path}.weapons"), false)?;
        }
    }
    Ok(())
}
