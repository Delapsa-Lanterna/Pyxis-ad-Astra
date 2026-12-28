use crate::domain::schema::{engine_index, removed_engines};
use crate::domain::{joint_hull, json_composition, schema, variant_modules};
use crate::errors::{AppError, AppResult};
use crate::models::file_value::Value as FileValue;
use crate::models::{
    CsvTableKey, EntityKind, JointEditKind, JointEditRecord, JointFieldBinding, JointHull,
    JointModuleBinding, JointRecordTarget, JointValue,
};
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
#[cfg(test)]
use std::path::Path;
use std::sync::LazyLock;

// One immutable projection per captured graph. Documents, versions and unmodified values stay borrowed.
#[derive(Default)]
pub struct JointHullIndex<'a> {
    specs: BTreeMap<(EntityKind, &'a str), &'a JointEditRecord>,
    ships: BTreeMap<&'a str, &'a JointEditRecord>,
    descriptions: BTreeMap<&'a str, &'a str>,
    values: BTreeMap<&'a str, Cow<'a, Value>>,
}
impl<'a> JointHullIndex<'a> {
    /// Borrows one source graph and composes each layered record once, propagating merge errors.
    pub fn new(records: impl IntoIterator<Item = &'a JointEditRecord>) -> AppResult<Self> {
        let mut index = Self::default();
        for record in records {
            match &record.target {
                JointRecordTarget::Spec { target } => {
                    index
                        .specs
                        .insert((target.kind, target.id.as_str()), record);
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    identity,
                    ..
                } => {
                    index.ships.insert(identity["id"].as_str(), record);
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Descriptions,
                    identity,
                    ..
                } if identity["type"] == "SHIP" => {
                    index
                        .descriptions
                        .insert(identity["id"].as_str(), &record.key);
                }
                _ => {}
            }
            if let JointValue::Present(data) = &record.value {
                let value = match &record.composition {
                    Some(layers) if !layers.layers.is_empty() => {
                        #[cfg(test)]
                        work_counts::record("joint-layer", Path::new(&record.target.write().path));
                        Cow::Owned(json_composition::compose_game_json(layers, data)?)
                    }
                    _ => Cow::Borrowed(data),
                };
                index.values.insert(&record.key, value);
            }
        }
        Ok(index)
    }
    pub fn value(&self, key: &str) -> Option<&Value> {
        self.values.get(key).map(Cow::as_ref)
    }
    pub fn spec(&self, kind: EntityKind, id: &str) -> Option<&'a JointEditRecord> {
        self.specs.get(&(kind, id)).copied()
    }
    pub fn variant(&self, variant_key: &str) -> AppResult<Option<JointHull>> {
        let Some(data) = self.value(variant_key) else {
            return Ok(None);
        };
        let Some(hull_id) = data.get("hullId").and_then(Value::as_str) else {
            return Ok(None);
        };
        self.project_hull(variant_key, hull_id, Some(data))
    }
    /// Projects the root and its distinct variants for both queries and accepted writes.
    pub fn project(
        &self,
        kind: JointEditKind,
        id: &str,
        bindings: &BTreeMap<String, String>,
    ) -> AppResult<(Option<JointHull>, BTreeMap<String, JointHull>)> {
        let mut variants = BTreeMap::new();
        for ((entity, _), record) in &self.specs {
            if *entity == EntityKind::Variant
                && let Some(hull) = self.variant(&record.key)?
            {
                variants.insert(record.key.clone(), hull);
            }
        }
        let root = if matches!(kind, JointEditKind::Ship | JointEditKind::Skin) {
            self.project_hull(&bindings["spec"], id, None)?
        } else {
            bindings
                .get("variant")
                .and_then(|key| variants.get(key))
                .cloned()
        };
        Ok((root, variants))
    }
    fn project_hull(
        &self,
        variant_key: &str,
        hull_id: &str,
        variant: Option<&Value>,
    ) -> AppResult<Option<JointHull>> {
        let mut current = hull_id;
        let mut skins = Vec::new();
        let mut seen = BTreeSet::new();
        while let Some(skin) = self.spec(EntityKind::Skin, current) {
            if !seen.insert(current) {
                return Err(AppError::message(
                    "skin.base_cycle",
                    format!("舰船皮肤的 baseHullId 形成循环引用：{hull_id}"),
                ));
            }
            skins.push(skin);
            let Some(base) = self
                .value(&skin.key)
                .and_then(|data| data.get("baseHullId"))
                .and_then(Value::as_str)
            else {
                return Ok(None);
            };
            current = base;
        }
        let Some(hull) = self.spec(EntityKind::Ship, current) else {
            return Ok(None);
        };
        let csv = self.ships[current];
        let mut fields = BTreeMap::new();
        for path in [
            "name",
            "tech/manufacturer",
            "min crew",
            "hitpoints",
            "armor rating",
            "max speed",
            "shield type",
            "defense id",
            "max flux",
            "shield arc",
            "shield efficiency",
            "system id",
            "flux dissipation",
            "shield upkeep",
            "ordnance points",
            "fighter bays",
        ] {
            fields.insert(
                path.into(),
                vec![JointFieldBinding {
                    record_key: csv.key.clone(),
                    path: path.into(),
                }],
            );
        }
        let mut weapons = BTreeMap::new();
        let mut hints: BTreeSet<String> = self
            .value(&csv.key)
            .and_then(|data| data.get("hints"))
            .and_then(Value::as_str)
            .map(|hints| {
                hints
                    .split(',')
                    .map(str::trim)
                    .filter(|hint| !hint.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if let Some(data) = self.value(&csv.key).and_then(Value::as_object) {
            for path in data.keys() {
                fields.entry(path.clone()).or_insert_with(|| {
                    vec![JointFieldBinding {
                        record_key: csv.key.clone(),
                        path: path.clone(),
                    }]
                });
            }
        }
        for (path, paths) in joint_hull::skin_hull_fields() {
            let inputs = fields.entry(path.clone()).or_insert_with(|| {
                vec![JointFieldBinding {
                    record_key: csv.key.clone(),
                    path: path.clone(),
                }]
            });
            for skin in skins.iter().rev() {
                inputs.extend(paths.iter().map(|path| JointFieldBinding {
                    record_key: skin.key.clone(),
                    path: path.clone(),
                }));
            }
        }
        let mut slots = Vec::new();
        let mut mods = BTreeSet::new();
        let mut wings = Vec::new();
        if let Some(data) = self.value(&hull.key) {
            if let Some(items) = data.get("weaponSlots").and_then(Value::as_array) {
                slots.clone_from(items);
            }
            add_weapons(&mut weapons, data);
            add_mods(&mut mods, data);
            if let Some(items) = data.get("builtInWings").and_then(Value::as_array) {
                wings = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
            }
        }
        let mut sprite = hull.resource_refs.get("sprite").cloned();
        let mut effective_spec = self
            .value(&hull.key)
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if !effective_spec.is_object() {
            let source = hull.source.as_ref().unwrap_or(hull.target.write());
            return Err(
                AppError::message("config.shape_invalid", "船体规格必须是对象")
                    .at_path(&source.path),
            );
        }
        if !skins.is_empty() {
            self.apply_engines(hull, &mut effective_spec, &skins)?;
        }
        for skin in skins.iter().rev() {
            let Some(data) = self.value(&skin.key) else {
                continue;
            };
            // ShipHullSpreadsheetLoader supplies base hints; ShipHullSpecLoader applies each Skin.
            if let Some(removed) = data.get("removeHints").and_then(Value::as_array) {
                for hint in removed.iter().filter_map(Value::as_str) {
                    hints.remove(hint);
                }
            }
            if let Some(added) = data.get("addHints").and_then(Value::as_array) {
                hints.extend(added.iter().filter_map(Value::as_str).map(str::to_owned));
            }
            for path in ["spriteName", "coversColor"] {
                if let Some(next) = data.get(path) {
                    effective_spec[path] = next.clone();
                }
            }
            if let Some(resource) = skin.resource_refs.get("sprite") {
                sprite = Some(resource.clone());
            }
            for field in ["removeBuiltInWeapons", "removeWeaponSlots"] {
                if let Some(removed) = data.get(field).and_then(Value::as_array) {
                    for id in removed.iter().filter_map(Value::as_str) {
                        weapons.remove(id);
                        if field == "removeWeaponSlots" {
                            slots.retain(|slot| slot.get("id").and_then(Value::as_str) != Some(id));
                        }
                    }
                }
            }
            add_weapons(&mut weapons, data);
            if let Some(changes) = data.get("weaponSlotChanges").and_then(Value::as_object) {
                for slot in &mut slots {
                    if let Some(change) = slot
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|id| changes.get(id))
                        .and_then(Value::as_object)
                    {
                        slot.as_object_mut()
                            .expect("slot is an object")
                            .extend(change.clone());
                    }
                }
            }
            if let Some(removed) = data.get("removeBuiltInMods").and_then(Value::as_array) {
                for id in removed.iter().filter_map(Value::as_str) {
                    mods.remove(id);
                }
            }
            add_mods(&mut mods, data);
            if let Some(items) = data.get("builtInWings").and_then(Value::as_array) {
                wings = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
            }
        }
        if variant.is_some() {
            // Refit resolves a repeated slot by ID. Keep every physical slot in the ship record.
            let mut positions = BTreeMap::<String, usize>::new();
            let mut mounts = Vec::with_capacity(slots.len());
            for slot in slots {
                if let Some(id) = slot.get("id").and_then(Value::as_str) {
                    if let Some(index) = positions.get(id) {
                        mounts[*index] = slot;
                        continue;
                    }
                    positions.insert(id.into(), mounts.len());
                }
                mounts.push(slot);
            }
            slots = mounts;
        }
        effective_spec["weaponSlots"] = serde_json::json!(slots);
        effective_spec["builtInWeapons"] = serde_json::json!(weapons);
        effective_spec["builtInMods"] = serde_json::json!(mods);
        if let Some(skin) = skins.first()
            && let JointRecordTarget::Spec { target } = &skin.target
        {
            effective_spec["hullId"] = serde_json::json!(target.id);
        }
        let built_in_weapons = weapons.clone();
        if let Some(groups) = variant
            .and_then(|data| data.get("weaponGroups"))
            .and_then(Value::as_array)
            && !groups.is_empty()
        {
            // HullVariantSpec applies the last assignment to each non-built-in mount.
            let editable = slots
                .iter()
                .filter_map(|slot| slot.get("id").and_then(Value::as_str))
                .filter(|slot| !built_in_weapons.contains_key(*slot))
                .collect::<BTreeSet<_>>();
            for group in groups {
                if let Some(items) = group.get("weapons").and_then(Value::as_object) {
                    for (slot, weapon) in items {
                        if editable.contains(slot.as_str())
                            && let Some(id) = weapon.as_str()
                        {
                            weapons.insert(slot.clone(), id.into());
                        }
                    }
                }
            }
        }
        let mut display_bindings = BTreeMap::from([("csv".into(), csv.key.clone())]);
        let owner = skins.first().copied().unwrap_or(hull);
        let JointRecordTarget::Spec { target } = &owner.target else {
            unreachable!("hull description owner is a spec")
        };
        if let Some(id) = description_id(target.kind, &target.id, self.value(&owner.key))
            && let Some(key) = self.descriptions.get(id.as_str())
        {
            display_bindings.insert("description".into(), (*key).into());
        }
        let system = self.field(&fields["system id"]);
        if let Some(id) = system
            .as_ref()
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            && let Some(record) = self.spec(EntityKind::System, id)
        {
            display_bindings.insert("system".into(), record.key.clone());
        }
        // JavaScript numbers alone lose both the .0 tag and the low bits of a Long.
        let flux_numbers = ["fluxVents", "fluxCapacitors"]
            .into_iter()
            .filter_map(|key| {
                let raw = variant?.get(key)?;
                let value = if let Some(number) = raw.as_i64() {
                    if i32::try_from(number).is_ok() {
                        return None;
                    }
                    FileValue::Integer(number)
                } else {
                    let number = raw.as_f64()?;
                    if (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&number) {
                        return None;
                    }
                    FileValue::Float(number)
                };
                Some((key.into(), value))
            })
            .collect();
        Ok(Some(JointHull {
            spec: effective_spec,
            variant_key: variant_key.into(),
            hull_key: hull.key.clone(),
            flux_numbers,
            skin_keys: skins.iter().rev().map(|skin| skin.key.clone()).collect(),
            fields,
            display_bindings,
            weapons,
            sprite,
            slots,
            hints: hints.into_iter().collect(),
            built_in_weapons,
            built_in_mods: mods.into_iter().collect(),
            built_in_wings: wings,
            modules: variant
                .map(|data| {
                    variant_modules::active_modules(data.get("modules"))
                        .into_iter()
                        .map(|(slot_id, id)| JointModuleBinding {
                            slot_id,
                            variant_key: serde_json::to_string(&("spec", EntityKind::Variant, id))
                                .expect("variant key serializes"),
                        })
                        .collect()
                })
                .unwrap_or_default(),
        }))
    }

    fn apply_engines(
        &self,
        hull: &JointEditRecord,
        spec: &mut Value,
        skins: &[&JointEditRecord],
    ) -> AppResult<()> {
        let Some(slots) = spec.get_mut("engineSlots").and_then(Value::as_array_mut) else {
            return Ok(());
        };
        let mut engines = slots.drain(..).enumerate().collect::<Vec<_>>();
        for skin in skins.iter().rev() {
            let Some(data) = self.value(&skin.key) else {
                continue;
            };
            let removed = removed_engines(data, engines.len())
                .map_err(|error| self.slot_error(skin, error))?;
            let mut index = 0;
            engines.retain(|_| {
                let keep = !removed.contains(&index);
                index += 1;
                keep
            });
            if let Some(changes) = data["engineSlotChanges"].as_object() {
                for (key, change) in variant_modules::game_entries(changes) {
                    if let Some(index) = engine_index(key, engines.len())
                        && let Some(change) = change.as_object()
                    {
                        let (position, engine) = &mut engines[index];
                        let engine = engine.as_object_mut().ok_or_else(|| {
                            let error =
                                AppError::message("config.shape_invalid", "引擎槽必须是对象")
                                    .at_field(format!("engineSlots[{position}]"));
                            self.slot_error(hull, error)
                        })?;
                        engine.extend(change.clone());
                    }
                }
            }
        }
        slots.extend(engines.into_iter().map(|(_, engine)| engine));
        Ok(())
    }

    fn slot_error(&self, record: &JointEditRecord, error: AppError) -> AppError {
        let source = record.source.as_ref().unwrap_or(record.target.write());
        if let (Some(layers), JointValue::Present(local)) = (&record.composition, &record.value)
            && let Some(field) = error
                .location()
                .and_then(|location| location.field.as_deref())
            && let Some(keys) = schema::field_path(field)
            && let Some(effective) = self.value(&record.key)
            && let Some((layer, path)) =
                json_composition::physical_origin(layers, local, effective, &keys)
            && let [field, position] = path.as_slice()
        {
            let file = layers
                .layers
                .get(layer)
                .map_or(source, |layer| &layer.source);
            return error
                .at_field(format!("{field}[{position}]"))
                .at_path(&file.path);
        }
        error.at_path(&source.path)
    }

    pub fn field(&self, inputs: &[JointFieldBinding]) -> Option<Value> {
        let mut effective = None;
        for input in inputs {
            let Some(data) = self.value(&input.record_key) else {
                continue;
            };
            let Some(next) = data.get(&input.path) else {
                continue;
            };
            if input.path == "fpMod" && data.get("fleetPoints").is_some() {
                continue;
            }
            let number = |value: &Value| {
                value
                    .as_f64()
                    .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
                    .unwrap_or(f64::NAN)
            };
            effective = Some(match input.path.as_str() {
                "fpMod" => serde_json::json!(effective.as_ref().map_or(0.0, number) + number(next)),
                "baseValueMult" => {
                    serde_json::json!(
                        (effective.as_ref().map_or(0.0, number) * number(next)).trunc()
                    )
                }
                _ => next.clone(),
            });
        }
        effective
    }
}

pub fn description_id(kind: EntityKind, id: &str, data: Option<&Value>) -> Option<String> {
    let description = match kind {
        EntityKind::Weapon => id.to_string(),
        EntityKind::Skin => data
            .and_then(|value| value.get("descriptionId"))
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string(),
        _ => data
            .and_then(|value| value.get("descriptionId"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(id)
            .to_string(),
    };
    (!description.is_empty()).then_some(description)
}

fn add_mods(mods: &mut BTreeSet<String>, data: &Value) {
    if let Some(items) = data.get("builtInMods").and_then(Value::as_array) {
        mods.extend(items.iter().filter_map(Value::as_str).map(str::to_owned));
    }
}

fn add_weapons(weapons: &mut BTreeMap<String, String>, data: &Value) {
    if let Some(items) = data.get("builtInWeapons").and_then(Value::as_object) {
        for (slot, weapon) in items {
            if let Some(id) = weapon.as_str() {
                weapons.insert(slot.clone(), id.into());
            }
        }
    }
}

pub fn skin_hull_fields() -> &'static BTreeMap<String, Vec<String>> {
    static FIELDS: LazyLock<BTreeMap<String, Vec<String>>> = LazyLock::new(|| {
        #[cfg(test)]
        work_counts::record("asset-parse", Path::new("skin-hull-fields"));
        serde_json::from_str(include_str!("../../../schemas/skin-hull-fields.json"))
            .expect("embedded skin hull fields must parse")
    });
    &FIELDS
}
