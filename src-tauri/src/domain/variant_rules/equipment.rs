use super::{Graph, Issues, numbers};
use crate::domain::schema::csv;
use crate::domain::variant_modules;
use crate::models::{CsvTableKey, EntityKind, JointHull};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::iter;

fn rank(value: &Value) -> Option<u8> {
    match value.as_str()? {
        "SMALL" => Some(1),
        "MEDIUM" => Some(2),
        "LARGE" => Some(3),
        _ => None,
    }
}

fn mount_types(slot: &str) -> &'static [&'static str] {
    match slot {
        "BALLISTIC" => &["BALLISTIC", "HYBRID", "COMPOSITE", "UNIVERSAL"],
        "ENERGY" => &["ENERGY", "HYBRID", "SYNERGY", "UNIVERSAL"],
        "MISSILE" => &["MISSILE", "COMPOSITE", "SYNERGY", "UNIVERSAL"],
        "HYBRID" => &["HYBRID", "BALLISTIC", "ENERGY", "UNIVERSAL"],
        "COMPOSITE" => &["COMPOSITE", "BALLISTIC", "MISSILE", "UNIVERSAL"],
        "SYNERGY" => &["SYNERGY", "ENERGY", "MISSILE", "UNIVERSAL"],
        "UNIVERSAL" => &[
            "UNIVERSAL",
            "BALLISTIC",
            "ENERGY",
            "MISSILE",
            "HYBRID",
            "COMPOSITE",
            "SYNERGY",
        ],
        _ => &[],
    }
}

/// Keep each stable API reason beside its explanation for the refit report.
pub(super) fn weapon_compatibility(
    slot: &Value,
    row: &Value,
    spec: &Value,
) -> Vec<(&'static str, &'static str)> {
    let kind = slot["type"].as_str().unwrap_or_default();
    let weapon = spec["mountTypeOverride"]
        .as_str()
        .filter(|value| !value.is_empty())
        .or_else(|| spec["type"].as_str())
        .unwrap_or_default();
    let system = kind == "SYSTEM";
    let same = kind == weapon;
    let ai_system = strings(&spec["aiHints"]).any(|hint| hint == "SYSTEM");
    let allowed = mount_types(kind).contains(&weapon)
        && (same || spec["restrictToSpecifiedMountType"] != true)
        && !ai_system;
    let mut reasons = Vec::new();
    if !system {
        if ai_system
            || csv::list(row["hints"].as_str().unwrap_or_default()).any(|tag| tag == "SYSTEM")
        {
            reasons.push(("system_weapon", "这件武器带有 SYSTEM 标记"));
        }
        if !allowed {
            reasons.push(("mount_type", "挂载类型不兼容"));
        }
    }
    let weapon_size = rank(&spec["size"]).unwrap_or(u8::MAX);
    let slot_size = rank(&slot["size"]).unwrap_or(0);
    if weapon_size > slot_size {
        reasons.push(("weapon_size", "武器尺寸超过槽位"));
    } else if !system && same && slot_size - weapon_size > 1 {
        reasons.push(("size_gap", "同类型武器只能缩小一级挂载"));
    } else if allowed && !same && slot_size != weapon_size {
        reasons.push(("mixed_mount_size", "混合挂载要求武器与槽位尺寸一致"));
    }
    reasons
}

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

pub(super) struct Equipment {
    pub weapons: Vec<Value>,
    pub wings: Vec<Value>,
    pub hullmods: Vec<Value>,
    pub bay_count: usize,
    pub weapon_op: Option<i64>,
    pub wing_op: Option<i64>,
    pub hullmod_op: Option<i64>,
    pub equipment_op: Option<i32>,
}

impl Equipment {
    pub(super) fn load(
        graph: &Graph<'_>,
        hull: &JointHull,
        variant: &Value,
        size: &str,
        bays: i32,
        issues: &mut Issues,
    ) -> Self {
        let mut items = Self {
            weapons: Vec::new(),
            wings: Vec::new(),
            hullmods: Vec::new(),
            bay_count: bays.max(0) as usize,
            weapon_op: Some(0),
            wing_op: Some(0),
            hullmod_op: Some(0),
            equipment_op: Some(0),
        };
        // The game accumulates every weapon before any non-built-in wing. Component sums
        // stay wide for inspection even if a single-precision intermediate loses low bits.
        items.weapons(graph, hull, variant, issues);
        items.wings(graph, hull, variant, issues);
        items.mods(graph, hull, variant, size, issues);
        items
    }

    fn weapons(
        &mut self,
        graph: &Graph<'_>,
        hull: &JointHull,
        variant: &Value,
        issues: &mut Issues,
    ) {
        let slots = hull
            .slots
            .iter()
            .filter_map(|slot| Some((slot["id"].as_str()?, slot)))
            .collect::<BTreeMap<_, _>>();
        let groups = variant["weaponGroups"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut assigned = Map::new();
        let mut positions = BTreeMap::new();
        for (slot, id) in &hull.built_in_weapons {
            assigned.insert(slot.clone(), Value::String(id.clone()));
        }
        for (index, group) in groups.iter().enumerate() {
            let Some(entries) = group["weapons"].as_object() else {
                continue;
            };
            for (slot, id) in entries {
                let Some(id) = id.as_str() else {
                    continue;
                };
                let path = || format!("weaponGroups[{index}].weapons[{}]", json!(slot));
                if id.is_empty() {
                    issues.add(
                        "weapon_id_empty",
                        path(),
                        format!("槽位 {slot} 的武器 ID 为空"),
                    );
                    self.weapon_op = None;
                    self.equipment_op = None;
                }
                if let Some(fixed) = hull.built_in_weapons.get(slot) {
                    if fixed != id && !id.is_empty() {
                        issues.add(
                            "builtin_weapon_conflict",
                            path(),
                            format!("槽位 {slot} 的内置武器 {fixed} 与装配武器 {id} 冲突"),
                        );
                    } else if fixed == id {
                        positions.insert(slot.as_str(), index);
                    }
                    continue;
                }
                if let Some(earlier) = positions.insert(slot.as_str(), index)
                    && assigned.get(slot).is_some_and(|previous| previous != "")
                {
                    issues.add(
                        "weapon_slot_duplicate",
                        format!("weaponGroups[{earlier}].weapons[{}]", json!(slot)),
                        format!("槽位 {slot} 出现在多个武器组中。原版使用最后一次指定的武器"),
                    );
                }
                assigned.insert(slot.clone(), Value::String(id.to_owned()));
            }
        }
        // Both slot maps follow JSONObject iteration order, including free built-in keys.
        for (slot, id) in variant_modules::active_modules(Some(&Value::Object(assigned))) {
            let mounted = slots.get(slot.as_str()).copied();
            let builtin = hull.built_in_weapons.contains_key(&slot);
            let position = positions.get(slot.as_str()).copied();
            let group = position.map(|index| &groups[index]);
            let group_path = || {
                format!(
                    "weaponGroups[{}].weapons[{}]",
                    position.expect("assigned mount has an owner"),
                    json!(slot)
                )
            };
            let mut path = format!("weaponSlots[{}]", json!(slot));
            let (row, source) = graph.csv(CsvTableKey::Weapons, &id);
            let (spec, spec_source) = graph.spec(EntityKind::Weapon, &id);
            let mut reasons = Vec::new();
            let known = !id.is_empty() && mounted.is_some() && row.is_some() && spec.is_some();
            if !id.is_empty() {
                if mounted.is_none() {
                    path = if builtin {
                        format!("builtInWeapons[{}]", json!(slot))
                    } else {
                        group_path()
                    };
                    reasons.push("slot_missing");
                    issues.add(
                        "weapon_slot_missing",
                        &path,
                        format!("船体缺少槽位 {slot}，请检查武器 {id} 的安装位置"),
                    );
                }
                if row.is_none() || spec.is_none() {
                    reasons.push("weapon_missing");
                    issues.add(
                        "weapon_compatibility",
                        &path,
                        format!("槽位 {slot}：找不到武器 {id} 的表格记录或规格文件"),
                    );
                } else if !builtin
                    && let (Some(mount), Some(data), Some(spec)) = (mounted, row, spec)
                {
                    let failures = weapon_compatibility(mount, data, spec);
                    if !failures.is_empty() {
                        let (codes, explanations): (Vec<_>, Vec<_>) = failures.into_iter().unzip();
                        reasons = codes;
                        let details = explanations.join("；");
                        issues.add(
                            "weapon_compatibility",
                            &path,
                            format!("槽位 {slot} 无法安装武器 {id}：{details}"),
                        );
                    }
                }
                if !builtin && mounted.is_some_and(|mount| mount["type"] == "SYSTEM") {
                    issues.add(
                        "system_slot_equipped",
                        group_path(),
                        format!("SYSTEM 槽位 {slot} 安装了 {id}"),
                    );
                }
            }
            let raw = row.and_then(|data| data.get("OPs"));
            let cost = if builtin {
                Some(0)
            } else if id.is_empty() {
                None
            } else {
                row.map(|data| charge(CsvTableKey::Weapons, "OPs", data, &id, &path, issues))
            };
            self.weapon_op = add_cost(self.weapon_op, cost);
            self.equipment_op = self
                .equipment_op
                .zip(cost)
                .map(|(sum, cost)| numbers::add_equipment(sum, cost));
            self.weapons.push(json!({
                "slot":slot,"id":id,"group":position,"mode":group.and_then(|v|v.get("mode")),
                "autofire":group.map(|v|v.get("autofire").cloned().unwrap_or(json!(false))),"builtin":builtin,
                "replaceable":!builtin && mounted.is_some(),"definitionKnown":row.is_some() && spec.is_some(),
                "cost":cost,"rawCost":raw,"source":source,"specSource":spec_source,
                "slotType":mounted.and_then(|s|s.get("type")),"slotSize":mounted.and_then(|s|s.get("size")),
                "compatibilityKnown":known,"compatible":known&&reasons.is_empty(),"reasons":reasons
            }));
        }
    }

    fn wings(&mut self, graph: &Graph<'_>, hull: &JointHull, variant: &Value, issues: &mut Issues) {
        let fitted = variant["wings"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        // Declared bays can reach i32::MAX. Only stored indices can contain equipment.
        let stored = hull.built_in_wings.len().max(fitted.len());
        self.bay_count = self.bay_count.max(stored);
        for index in 0..stored {
            let fixed = hull.built_in_wings.get(index).filter(|id| !id.is_empty());
            let builtin = fixed.is_some();
            let id = fixed
                .map(String::as_str)
                .or_else(|| fitted.get(index)?.as_str())
                .unwrap_or_default();
            let (row, source) = graph.csv(CsvTableKey::Wings, id);
            let key = if builtin { "builtInWings" } else { "wings" };
            let path = format!("{key}[{index}]");
            let cost = if builtin || id.is_empty() {
                Some(0)
            } else {
                row.map(|data| charge(CsvTableKey::Wings, "op cost", data, id, &path, issues))
            };
            if !id.is_empty() && row.is_none() {
                issues.add("wing_missing", &path, format!("战机联队表中找不到 {id}"));
            }
            if !id.is_empty() && !builtin {
                self.wing_op = add_cost(self.wing_op, cost);
                self.equipment_op = self
                    .equipment_op
                    .zip(cost)
                    .map(|(sum, cost)| numbers::add_equipment(sum, cost));
            }
            self.wings.push(json!({"index":index,"id":id,"builtin":builtin,"cost":cost,"source":source,
                "rawCost":row.and_then(|v|v.get("op cost")),"variantId":row.and_then(|v|v.get("variant"))}));
        }
    }

    fn mods(
        &mut self,
        graph: &Graph<'_>,
        hull: &JointHull,
        variant: &Value,
        size: &str,
        issues: &mut Issues,
    ) {
        let mut paths = BTreeMap::<&str, Vec<(&str, &str, usize)>>::new();
        for key in iter::once(&hull.hull_key).chain(&hull.skin_keys) {
            let Some(data) = graph.projection.value(key) else {
                continue;
            };
            for id in strings(&data["removeBuiltInMods"]) {
                paths.remove(id);
            }
            if let Some(items) = data["builtInMods"].as_array() {
                for (index, id) in items.iter().enumerate() {
                    if let Some(id) = id.as_str() {
                        paths
                            .entry(id)
                            .or_default()
                            .push((key, "builtInMods", index));
                    }
                }
            }
        }
        for name in ["hullMods", "permaMods", "sMods", "sModdedBuiltIns"] {
            for (index, id) in strings(&variant[name]).enumerate() {
                paths
                    .entry(id)
                    .or_default()
                    .push((&hull.variant_key, name, index));
            }
        }
        let mut seen = BTreeSet::new();
        let builtins = hull
            .built_in_mods
            .iter()
            .map(String::as_str)
            .collect::<BTreeSet<_>>();
        let permanent = strings(&variant["permaMods"]).collect::<BTreeSet<_>>();
        let special = strings(&variant["sMods"]).collect::<BTreeSet<_>>();
        let strengthened = strings(&variant["sModdedBuiltIns"]).collect::<BTreeSet<_>>();
        let ids = hull.built_in_mods.iter().map(String::as_str).chain(
            ["hullMods", "permaMods", "sMods"]
                .into_iter()
                .flat_map(|key| strings(&variant[key])),
        );
        for id in ids.filter(|id| seen.insert(*id)) {
            let category = if builtins.contains(id) {
                "builtin"
            } else if special.contains(id) {
                "s"
            } else if permanent.contains(id) {
                "permanent"
            } else {
                "normal"
            };
            let (row, source) = graph.csv(CsvTableKey::Hullmods, id);
            let field = numbers::hullmod_field(size);
            let raw = field.and_then(|name| row?.get(name));
            let cost = if category == "normal" {
                row.and_then(|data| numbers::hullmod_cost(data, size))
            } else {
                Some(0)
            };
            let mut problem = |code: &str, message: String| {
                for &(key, name, index) in &paths[id] {
                    issues.located(
                        code,
                        format!("{name}[{index}]"),
                        &message,
                        graph.location(key, &[name.into(), index.to_string()]),
                    );
                }
            };
            if row.is_none() {
                problem("hullmod_missing", format!("船体插件表中找不到 {id}"));
            } else if category == "normal"
                && (cost.is_none()
                    || field.is_some_and(|name| {
                        numbers::invalid_cost(
                            CsvTableKey::Hullmods,
                            name,
                            raw.and_then(Value::as_str).unwrap_or_default(),
                        )
                    }))
            {
                problem(
                    "hullmod_op_invalid",
                    format!("无法读取插件 {id} 的装配点数，原文为 {}", json!(raw)),
                );
            }
            self.hullmod_op = add_cost(self.hullmod_op, cost);
            self.hullmods.push(
                json!({"id":id,"category":category,"strengthened":strengthened.contains(id),
                "cost":cost,"costField":field,"rawCost":raw,"source":source,
                "script":row.and_then(|data| data.get("script"))}),
            );
        }
    }
}

fn add_cost(total: Option<i64>, cost: Option<i32>) -> Option<i64> {
    Some(total? + i64::from(cost?))
}

fn charge(
    table: CsvTableKey,
    field: &str,
    row: &Value,
    id: &str,
    path: &str,
    issues: &mut Issues,
) -> i32 {
    let raw = row[field].as_str().unwrap_or_default();
    if numbers::invalid_cost(table, field, raw) {
        let code = if table == CsvTableKey::Weapons {
            "weapon_op_invalid"
        } else {
            "wing_op_invalid"
        };
        issues.add(
            code,
            path,
            format!("{id} 的 {field} 原文无效：{}", json!(raw)),
        );
    }
    numbers::equipment_cost(table, raw)
}
