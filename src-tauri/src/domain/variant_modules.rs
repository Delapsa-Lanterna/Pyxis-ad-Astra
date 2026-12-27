use crate::models::file_value::java_map;
use serde_json::{Map, Value};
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

/// JSONObject.getNames uses HashMap iteration, including early collision resizes.
pub(crate) fn game_entries(items: &Map<String, Value>) -> Vec<(&str, &Value)> {
    let entries = items
        .iter()
        .map(|(slot, id)| (slot.as_str(), id))
        .collect::<Vec<_>>();
    if entries.len() < 2 {
        return entries;
    }
    java_map::order(&entries)
        .into_iter()
        .map(|index| entries[index])
        .collect()
}

/// HullVariantSpec retains the first slot position and the last assignment.
/// Physical references remain available to file rename and version tracking.
pub fn active_modules(value: Option<&Value>) -> Vec<(String, String)> {
    match value {
        Some(Value::Object(items)) => game_entries(items)
            .into_iter()
            .filter_map(|(slot, id)| Some((slot.to_owned(), id.as_str()?.to_owned())))
            .collect(),
        Some(Value::Array(items)) => {
            let mut order = Vec::new();
            let mut slots = BTreeMap::new();
            for item in items.iter().filter_map(Value::as_object) {
                if let Some((slot, id)) = game_entries(item).first().copied()
                    && let Some(id) = id.as_str()
                    && slots.insert(slot, id).is_none()
                {
                    order.push(slot);
                }
            }
            order
                .into_iter()
                .map(|slot| (slot.to_owned(), slots[slot].to_owned()))
                .collect()
        }
        _ => Vec::new(),
    }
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
        assert_eq!(
            module_entries(Some(&map)),
            [("B".into(), "first".into()), ("A".into(), "second".into())]
        );
        assert_eq!(
            active_modules(Some(&map)),
            [("A".into(), "second".into()), ("B".into(), "first".into())]
        );
    }
    #[test]
    fn object_slots_follow_game_buckets_through_resize() {
        for (size, order) in [
            (4, vec![4, 2, 3, 1]),
            (6, vec![6, 4, 5, 2, 3, 1]),
            (13, vec![8, 9, 6, 7, 4, 5, 2, 13, 3, 11, 1, 12, 10]),
        ] {
            let mut data = json!({});
            for i in 1..=size {
                data[format!("WS {i:03}")] = json!(i.to_string());
            }
            let keys = active_modules(Some(&data))
                .into_iter()
                .map(|(_, id)| id.parse::<usize>().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(keys, order);
            assert_eq!(module_entries(Some(&data))[0].0, "WS 001");
        }
    }
}
