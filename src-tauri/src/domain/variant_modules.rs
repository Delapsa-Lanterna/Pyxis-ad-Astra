use serde_json::Value;
use std::collections::BTreeMap;

pub fn module_entries(value: Option<&Value>) -> Vec<(String, String)> {
    match value {
        Some(Value::Object(items)) => items
            .iter()
            .filter_map(|(slot, id)| id.as_str().map(|id| (slot.clone(), id.into())))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_object)
            .flat_map(|item| item.iter())
            .filter_map(|(slot, id)| id.as_str().map(|id| (slot.clone(), id.into())))
            .collect(),
        _ => Vec::new(),
    }
}

/// HullVariantSpec retains the first slot position and the last assignment.
/// Physical references remain available to file rename and version tracking.
pub fn active_modules(value: Option<&Value>) -> Vec<(String, String)> {
    let Some(Value::Array(items)) = value else {
        return module_entries(value);
    };
    let mut order = Vec::new();
    let mut slots = BTreeMap::new();
    for (slot, id) in items
        .iter()
        .filter_map(Value::as_object)
        .filter_map(|item| item.iter().next())
    {
        if let Some(id) = id.as_str()
            && slots.insert(slot, id).is_none()
        {
            order.push(slot);
        }
    }
    order
        .into_iter()
        .map(|slot| (slot.clone(), slots[slot].to_owned()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn active_slots_retain_order_and_physical_references() {
        let data = json!([{"B":"first"},{"A":"second"},{"B":"last"}]);
        assert_eq!(
            active_modules(Some(&data)),
            [("B".into(), "last".into()), ("A".into(), "second".into())]
        );
        assert_eq!(module_entries(Some(&data)).len(), 3);
        let map = json!({"B":"first","A":"second"});
        assert_eq!(active_modules(Some(&map)), module_entries(Some(&map)));
    }
}
