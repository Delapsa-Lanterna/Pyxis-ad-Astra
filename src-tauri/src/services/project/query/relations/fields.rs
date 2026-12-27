use super::super::entity_records::{Collection, PhysicalRecord};
use super::super::external_records::KINDS;
use crate::domain::{csv_column_order, schema};
use crate::models::{CsvTableKey, EntityKind};
use crate::parsers;
use crate::services::project::model;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Clone)]
pub(super) enum Selection {
    Physical,
    Active(Vec<String>),
    Overridden,
}

#[derive(Clone)]
pub(super) struct Usage {
    pub kind: Collection,
    pub id: String,
    pub field: String,
    pub ordinal: Option<usize>,
    pub selection: Selection,
}

impl Usage {
    pub(super) fn describe(&self, mut edge: Value) -> Value {
        match &self.selection {
            Selection::Physical => {}
            Selection::Active(path) => {
                edge["active"] = json!(true);
                edge["effectivePath"] = json!(path);
            }
            Selection::Overridden => edge["active"] = json!(false),
        }
        edge
    }
}

fn target(field: &Value) -> Option<Collection> {
    let source = field.get("source")?.as_str()?;
    match source {
        "csv:variants.variantId" => Some(Collection::File(EntityKind::Variant)),
        "csv:factions.id" => Some(Collection::File(EntityKind::Faction)),
        "csv:projectiles.id" => Some(Collection::File(EntityKind::Projectile)),
        _ => {
            let (name, column) = source.strip_prefix("csv:")?.split_once('.')?;
            let table = CsvTableKey::from_key(name)?;
            (column == model::csv_table_spec(table).entity_id_field)
                .then_some(Collection::Table(table))
        }
    }
}

fn image(field: &Value) -> bool {
    field["type"] == "path-image" || field["control"] == "path-image"
}

fn contains(field: &Value, predicate: fn(&Value) -> bool) -> bool {
    predicate(field)
        || ["nested", "variants"].iter().any(|key| {
            field[*key]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| contains(item, predicate)))
        })
        || ["item", "keySchema", "valueSchema"].iter().any(|key| {
            field
                .get(*key)
                .is_some_and(|item| contains(item, predicate))
        })
}

fn selected(field: &Value) -> bool {
    contains(field, |item| target(item).is_some() || image(item))
}

pub(super) fn has_images(kind: Collection) -> bool {
    FIELDS[&kind].iter().any(|field| contains(field, image))
}

fn declarations(collection: Collection) -> Vec<&'static Value> {
    match collection {
        Collection::Missions => Vec::new(),
        Collection::Table(table) => csv_column_order::csv_schema(table)["columns"]
            .as_array()
            .expect("registered CSV columns")
            .iter()
            .filter(|field| selected(field))
            .collect(),
        Collection::File(kind) => {
            let root = parsers::bundled_schema(schema::entity_schema_id(kind));
            let mut fields = root["sections"]
                .as_array()
                .expect("registered entity sections")
                .iter()
                .flat_map(|section| section["fields"].as_array().expect("registered fields"))
                .filter(|field| selected(field))
                .collect::<Vec<_>>();
            if kind == EntityKind::Ship {
                let defs = &root["definitions"];
                fields.extend([&defs["builtInMods"], &defs["builtInWings"]]);
            }
            fields
        }
    }
}

// Keep a projection of the registered schemas. Tags, free text and scripts are not ID uses.
static FIELDS: LazyLock<BTreeMap<Collection, Vec<&Value>>> = LazyLock::new(|| {
    KINDS
        .iter()
        .map(|&(_, kind)| (kind, declarations(kind)))
        .collect()
});

fn variant(field: &Value, value: &Value) -> bool {
    match field["type"].as_str() {
        Some("json") => true,
        Some("array" | "string-array" | "tag-select" | "color-rgb" | "color-rgba") => {
            value.is_array()
        }
        Some("object") => {
            value.is_object() || field["format"] == "array-of-entries" && value.is_array()
        }
        Some("integer" | "float") => value.is_number(),
        Some("boolean") => value.is_boolean(),
        _ => value.is_string(),
    }
}

fn inspect(field: &Value, value: &Value, path: &str, visit: &mut impl FnMut(&Value, &str, &str)) {
    if value.is_null() {
        return;
    }
    let field = if let Some(variants) = field["variants"].as_array() {
        let Some(rule) = variants.iter().find(|rule| variant(rule, value)) else {
            return;
        };
        rule
    } else {
        field
    };
    if target(field).is_some() || image(field) {
        if let Some(text) = value.as_str() {
            visit(field, text, path);
        } else if let Some(items) = value.as_array() {
            for (index, item) in items.iter().enumerate() {
                if let Some(text) = item.as_str() {
                    visit(field, text, &format!("{path}[{index}]"));
                }
            }
        }
        return;
    }
    if let Some(items) = value.as_array() {
        for (index, item) in items.iter().enumerate() {
            if let Some(rule) = field.get("item") {
                inspect(rule, item, &format!("{path}[{index}]"), visit);
            } else if field["format"] == "array-of-entries" && item.is_object() {
                inspect(field, item, &format!("{path}[{index}]"), visit);
            }
        }
    } else if let Some(object) = value.as_object() {
        for (key, entry) in object {
            let at = format!("{path}[{}]", json!(key));
            if let Some(child) = field["nested"]
                .as_array()
                .and_then(|fields| fields.iter().find(|item| item["key"] == key.as_str()))
            {
                inspect(child, entry, &at, visit);
            } else if !field["reservedKeys"]
                .as_array()
                .is_some_and(|keys| keys.iter().any(|item| item == key.as_str()))
            {
                if let Some(rule) = field.get("keySchema") {
                    visit(rule, key, &at);
                }
                if let Some(rule) = field.get("valueSchema") {
                    inspect(rule, entry, &at, visit);
                }
            }
        }
    }
}

fn visit_fields(
    kind: Collection,
    data: &Map<String, Value>,
    mut visit: impl FnMut(&Value, &str, &str),
) {
    for &field in &FIELDS[&kind] {
        let key = field["key"].as_str().expect("named field");
        let key = if kind == Collection::File(EntityKind::Faction) {
            key.trim_prefix("file.")
        } else {
            key
        };
        if let Some(value) = data.get(key) {
            inspect(field, value, key, &mut visit);
        }
    }
    // These saved fields use the same ID sources as their counterparts in the schema.
    let alias = match kind {
        Collection::File(EntityKind::Ship) => {
            Some((EntityKind::Skin, "descriptionId", "descriptionId"))
        }
        Collection::File(EntityKind::Variant) => {
            Some((EntityKind::Variant, "sMods", "sModdedBuiltIns"))
        }
        _ => None,
    };
    if let Some((owner, key, alias)) = alias
        && let Some(value) = data.get(alias)
    {
        let field = FIELDS[&Collection::File(owner)]
            .iter()
            .find(|field| field["key"] == key)
            .expect("declared reference source");
        inspect(field, value, alias, &mut visit);
    }
    if let Collection::File(entity @ (EntityKind::Ship | EntityKind::Projectile)) = kind
        && let Some(slots) = data.get("engineSlots").and_then(Value::as_array)
    {
        let definitions = &parsers::bundled_schema(schema::entity_schema_id(entity))["definitions"];
        for (index, slot) in slots.iter().enumerate() {
            if slot["style"] == "CUSTOM" {
                inspect(
                    &definitions["customEngine"],
                    slot,
                    &format!("engineSlots[{index}]"),
                    &mut visit,
                );
            }
        }
    }
}

pub(super) fn image_fields(
    kind: Collection,
    row: &PhysicalRecord<'_>,
    mut visit: impl FnMut(&str, &str),
) {
    visit_fields(kind, row.data, |field, text, path| {
        if image(field) && !text.trim().is_empty() {
            visit(path, text.trim());
        }
    });
}

pub(super) fn uses(kind: Collection, identity: &str, data: &Map<String, Value>) -> Vec<Usage> {
    let mut uses = Vec::new();
    let mut add = |kind, id: &str, field: &str, ordinal| {
        if !id.is_empty() {
            uses.push(Usage {
                kind,
                id: id.to_owned(),
                field: field.to_owned(),
                ordinal,
                selection: Selection::Physical,
            });
        }
    };
    visit_fields(kind, data, |field, text, path| {
        if let Some(mut target) = target(field) {
            if kind == Collection::Table(CsvTableKey::SimOpponents) && text.ends_with("_wing") {
                target = Collection::Table(CsvTableKey::Wings);
            }
            add(target, text, path, None);
        }
    });
    match kind {
        Collection::File(EntityKind::Ship) => {
            if let Some(weapons) = data.get("builtInWeapons").and_then(Value::as_object) {
                let defs = &parsers::bundled_schema(schema::entity_schema_id(EntityKind::Ship))["definitions"];
                let weapon = target(&defs["builtInWeapon"]).expect("built-in weapon ID source");
                for (key, entry) in weapons {
                    if let Some(id) = entry.as_str() {
                        add(weapon, id, &format!("builtInWeapons[{}]", json!(key)), None);
                    }
                }
            }
        }
        Collection::Table(CsvTableKey::Descriptions) => {
            let category = match data.get("type").and_then(Value::as_str) {
                Some("SHIP") => Some(Collection::Table(CsvTableKey::Ships)),
                Some("WEAPON") => Some(Collection::Table(CsvTableKey::Weapons)),
                Some("SHIP_SYSTEM") => Some(Collection::Table(CsvTableKey::ShipSystems)),
                Some("FACTION") => Some(Collection::File(EntityKind::Faction)),
                _ => None,
            };
            if let Some(category) = category {
                add(category, identity, "id", None);
            }
        }
        Collection::Table(CsvTableKey::SpecialItems)
            if data.get("plugin").and_then(Value::as_str)
                == Some("com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin") =>
        {
            if let Some(params) = data.get("plugin params").and_then(Value::as_str) {
                for (index, id) in params.split(',').enumerate() {
                    add(
                        Collection::Table(CsvTableKey::Industries),
                        id.trim(),
                        "plugin params",
                        Some(index + 1),
                    );
                }
            }
        }
        _ => {}
    }
    uses
}
