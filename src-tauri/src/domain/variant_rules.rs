//! Static refit evaluation over the same accepted hull and equipment graph as the editor.
use crate::domain::joint_hull::JointHullIndex;
use crate::domain::variant_modules;
use crate::errors::{AppError, AppResult};
use crate::models::{
    CsvTableKey, EntityKind, JointEditRecord, JointEditSnapshot, JointHull, JointRecordTarget,
};
use equipment::Equipment;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

mod equipment;
mod input;
mod numbers;
mod sources;
pub(crate) use input::validate_equipment;
#[cfg(test)]
#[path = "variant_rules/rules_tests.rs"]
mod tests;

#[derive(Default)]
struct Issues(Vec<Value>);

impl Issues {
    fn add(&mut self, code: &str, path: impl AsRef<str>, message: impl AsRef<str>) {
        let severity = if code == "builtin_weapon_conflict" {
            "error"
        } else {
            "warning"
        };
        self.0
            .push(json!({"code":format!("variant.{code}"),"severity":severity,
            "path":path.as_ref(),"message":message.as_ref()}));
    }

    fn located(
        &mut self,
        code: &str,
        path: impl AsRef<str>,
        message: impl AsRef<str>,
        (source, physical): (Value, Vec<String>),
    ) {
        self.add(code, path, message);
        let issue = self.0.last_mut().expect("added issue");
        issue["source"] = source;
        issue["physicalPath"] = json!(physical);
    }

    fn flux(&mut self, value: Option<f32>, input: &Value) -> Option<f32> {
        if value.is_some_and(f32::is_finite) {
            return value;
        }
        let (code, message) = if value.is_none() {
            ("flux_source", "幅能来源或分配数量无法读取")
        } else {
            ("flux_overflow", "幅能计算结果超出单精度范围")
        };
        self.add(code, input["field"].as_str().expect("flux field"), message);
        let issue = self.0.last_mut().expect("added issue");
        for key in ["raw", "source", "physicalPath"] {
            issue[key] = input[key].clone();
        }
        None
    }
}

struct Graph<'a> {
    snapshot: &'a JointEditSnapshot,
    projection: JointHullIndex<'a>,
    records: BTreeMap<&'a str, &'a JointEditRecord>,
    rows: BTreeMap<(CsvTableKey, &'a str), &'a JointEditRecord>,
    mod_ids: &'a BTreeMap<String, String>,
    preview: bool,
}

impl<'a> Graph<'a> {
    fn new(
        snapshot: &'a JointEditSnapshot,
        mod_ids: &'a BTreeMap<String, String>,
        preview: bool,
    ) -> AppResult<Self> {
        let projection = JointHullIndex::new(&snapshot.records)?;
        let mut records = BTreeMap::new();
        let mut rows = BTreeMap::new();
        for record in &snapshot.records {
            records.insert(record.key.as_str(), record);
            if let JointRecordTarget::Csv {
                table, identity, ..
            } = &record.target
                && let Some(id) = identity.get("id")
            {
                rows.insert((*table, id.as_str()), record);
            }
        }
        Ok(Self {
            snapshot,
            projection,
            records,
            rows,
            mod_ids,
            preview,
        })
    }

    fn csv(&self, table: CsvTableKey, id: &str) -> (Option<&Value>, Value) {
        self.content(self.rows.get(&(table, id)).copied())
    }

    fn spec(&self, kind: EntityKind, id: &str) -> (Option<&Value>, Value) {
        self.content(self.projection.spec(kind, id))
    }

    fn content(&self, record: Option<&JointEditRecord>) -> (Option<&Value>, Value) {
        match record {
            Some(record) => (self.projection.value(&record.key), self.source(record)),
            None => (None, Value::Null),
        }
    }

    fn report(&self, hull: &JointHull) -> AppResult<Value> {
        let record = self.records[hull.variant_key.as_str()];
        let variant = self
            .projection
            .value(&record.key)
            .expect("projected variant has content");
        let source = self.source(record);
        if !self.preview || self.snapshot.bindings["variant"] != record.key {
            validate_equipment(variant, None).map_err(|error| {
                if let Some(file) = &record.source {
                    error.at_path(&file.rel_path)
                } else {
                    error
                }
            })?;
        }
        let size = hull.spec["hullSize"].as_str().unwrap_or_default();
        let mut issues = Issues::default();
        let hull_row = &hull.display_bindings["csv"];
        for key in [&hull.hull_key, hull_row] {
            if self.projection.value(key).is_none() {
                let path = &self.records[key.as_str()].target.write().rel_path;
                issues.add("hull_missing", "hullId", format!("船体来源缺失：{path}"));
            }
        }
        let field = |name: &str| self.projection.field(&hull.fields[name]);
        let (op_record, op_source) = self.hull_field(hull, "ordnance points");
        let op_total = self
            .projection
            .value(&op_record.key)
            .map(|_| numbers::number_value(&op_source["raw"]).unwrap_or(0.0) as i32);
        let flux_sources = self.flux_sources(hull);
        let integer = |key: &str, default: i32| {
            field(key)
                .as_ref()
                .and_then(numbers::number_value)
                .map_or(default, |n| n as i32)
        };
        let items = Equipment::load(
            self,
            hull,
            variant,
            size,
            integer("fighter bays", 0),
            &mut issues,
        );
        let limit = numbers::flux_limit(size);
        let vents = numbers::allocation(&variant["fluxVents"]);
        let caps = numbers::allocation(&variant["fluxCapacitors"]);
        for (key, value) in [("fluxVents", vents), ("fluxCapacitors", caps)] {
            if value.is_none() {
                issues.add("flux_invalid", key, "幅能分配原文无法读取");
            } else if value.is_some_and(|count| count > limit) {
                issues.add(
                    "flux_limit",
                    key,
                    format!("幅能分配超过船体级别基础上限 {limit}"),
                );
            }
        }
        let increment = |key: &str, default: f32| {
            self.snapshot
                .reference_settings
                .values
                .get(key)
                .map_or(Some(default), |value| {
                    numbers::number_value(value).map(|n| n as f32)
                })
        };
        let base_capacity = integer("max flux", 10) as f32;
        let base_dissipation = integer("flux dissipation", 1) as f32;
        let capacity = issues.flux(
            caps.zip(increment("fluxPerCapacitor", 200.0))
                .map(|(n, step)| numbers::flux(base_capacity, n, step)),
            &flux_sources[if caps.is_none() {
                "fluxCapacitors"
            } else {
                "fluxPerCapacitor"
            }],
        );
        let dissipation = issues.flux(
            vents
                .zip(increment("dissipationPerVent", 10.0))
                .map(|(n, step)| numbers::flux(base_dissipation, n, step)),
            &flux_sources[if vents.is_none() {
                "fluxVents"
            } else {
                "dissipationPerVent"
            }],
        );
        let shield_flux = if matches!(
            field("shield type").as_ref().and_then(Value::as_str),
            Some("FRONT" | "OMNI")
        ) {
            let upkeep = field("shield upkeep")
                .as_ref()
                .and_then(numbers::number_value)
                .unwrap_or(0.0);
            issues.flux(
                Some(upkeep as f32 * base_dissipation),
                &flux_sources["shield upkeep"],
            )
        } else {
            Some(0.0)
        };
        let totals = numbers::totals(op_total, items.equipment_op, items.hullmod_op, vents, caps);
        if totals.overflow {
            issues.add(
                "op_overflow",
                "variantId",
                "装配点数超出 32 位有符号整数范围，显示原版回绕结果",
            );
        }
        if totals.remaining.is_some_and(|balance| balance < 0) {
            issues.add(
                "op_budget",
                "variantId",
                "静态装配点数超过基础预算，未计入脚本对费用的调整",
            );
        }
        if totals.remaining.is_none() {
            issues.add(
                "op_source",
                "variantId",
                "装配点数无法计算，请查看船体和装备诊断",
            );
        }
        let slots = hull
            .slots
            .iter()
            .filter_map(|slot| slot["id"].as_str())
            .collect::<BTreeSet<_>>();
        let mut positions = BTreeMap::new();
        if let Some(items) = variant["modules"].as_array() {
            for (index, item) in items.iter().enumerate() {
                let entries =
                    variant_modules::game_entries(item.as_object().expect("validated module"));
                let selected = entries[0].0;
                positions.insert(selected, index);
                for (slot, _) in &entries[1..] {
                    issues.located(
                        "module_ignored",
                        format!("modules[{index}][{}]", json!(slot)),
                        format!("原版按键顺序选用 {selected}，忽略 {slot}"),
                        self.location(
                            &record.key,
                            &["modules".into(), index.to_string(), (*slot).into()],
                        ),
                    );
                }
            }
        }
        let modules = hull
            .modules
            .iter()
            .map(|module| {
                let child = self.records.get(module.variant_key.as_str());
                let id = child.and_then(|record| match &record.target {
                    JointRecordTarget::Spec { target } => Some(&target.id),
                    _ => None,
                });
                let available = slots.contains(module.slot_id.as_str())
                    && self.snapshot.variants.contains_key(&module.variant_key);
                if !available {
                    let mut keys = vec!["modules".into()];
                    let mut path = String::from("modules");
                    if let Some(index) = positions.get(module.slot_id.as_str()) {
                        keys.push(index.to_string());
                        path.push_str(&format!("[{index}]"));
                    }
                    keys.push(module.slot_id.clone());
                    issues.located(
                        "module_missing",
                        format!("{path}[{}]", json!(module.slot_id)),
                        "模块装配或槽位来源缺失",
                        self.location(&record.key, &keys),
                    );
                }
                json!({"slot":module.slot_id,"id":id,"available":available})
            })
            .collect::<Vec<_>>();
        let budget = json!({"weapons":items.weapon_op,"wings":items.wing_op,"equipment":items.equipment_op,
            "hullMods":items.hullmod_op,"vents":vents,"capacitors":caps,"overflow":totals.overflow});
        Ok(json!({
            "id":variant["variantId"],
            "coverage":{"mode":"static","scripts":false,"combat":false},
            "hullId":variant["hullId"],"hullSize":size,"source":source,
            "opTotal":op_total,"opUsed":totals.used,"opRemaining":totals.remaining,"budget":budget,"opSource":op_source,
            "capacity":capacity,"dissipation":dissipation,"shieldFlux":shield_flux,"fluxSources":flux_sources,
            "vents":vents,"capacitors":caps,"fluxLimit":limit,"bayCount":items.bay_count,
            "weapons":items.weapons,"wings":items.wings,"hullMods":items.hullmods,
            "modules":modules,"diagnostics":issues.0,
        }))
    }
}

/// Evaluates a captured variant graph without IO. A missing root or unreadable hull
/// fails explicitly, while missing components remain visible in the report.
pub(crate) fn evaluate(
    snapshot: &JointEditSnapshot,
    preview: bool,
    mod_ids: &BTreeMap<String, String>,
) -> AppResult<Value> {
    let graph = Graph::new(snapshot, mod_ids, preview)?;
    let root = &snapshot.bindings["variant"];
    if graph.projection.value(root).is_none() {
        return Err(AppError::message(
            "variant.not_found",
            format!("Unknown variant: {}", snapshot.root.id),
        ));
    }
    let hull = snapshot.variants.get(root).ok_or_else(|| {
        AppError::message("variant.hull_missing", "Variant has no resolvable hullId")
    })?;
    let mut report = graph.report(hull)?;
    // Follow installed modules only. Fighter preview variants are independent, and
    // a shared module or a cycle must never multiply the parent's equipment bill.
    let mut modules = Vec::new();
    let mut pending = VecDeque::from([hull]);
    let mut seen = BTreeSet::from([root.as_str()]);
    while let Some(parent) = pending.pop_front() {
        for binding in &parent.modules {
            if seen.insert(binding.variant_key.as_str())
                && let Some(child) = snapshot.variants.get(&binding.variant_key)
            {
                modules.push(graph.report(child)?);
                pending.push_back(child);
            }
        }
    }
    report["moduleReports"] = Value::Array(modules);
    Ok(report)
}

fn by_key<'a>(items: &'a Value, key: &str) -> BTreeMap<String, &'a Value> {
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| key != "index" || item["id"] != "")
        .map(|item| {
            let id = match &item[key] {
                Value::String(id) => id.clone(),
                index => index.to_string(),
            };
            (id, item)
        })
        .collect()
}

/// Compares two reports in right-minus-left order. Unknown costs yield null deltas.
pub(crate) fn compare(left: &Value, right: &Value) -> Value {
    let mut delta = Map::new();
    for key in [
        "opTotal",
        "opUsed",
        "opRemaining",
        "vents",
        "capacitors",
        "fluxLimit",
        "bayCount",
        "capacity",
        "dissipation",
        "shieldFlux",
    ] {
        let result = if let (Some(a), Some(b)) = (left[key].as_i64(), right[key].as_i64()) {
            json!(b - a)
        } else {
            json!(
                left[key]
                    .as_f64()
                    .zip(right[key].as_f64())
                    .map(|(a, b)| b - a)
            )
        };
        delta.insert(key.into(), result);
    }
    let mut differences = Vec::new();
    for (kind, items, key) in [
        ("weapon", "weapons", "slot"),
        ("wing", "wings", "index"),
        ("hullMod", "hullMods", "id"),
        ("module", "modules", "slot"),
    ] {
        let a = by_key(&left[items], key);
        let b = by_key(&right[items], key);
        let keys = a.keys().chain(b.keys()).collect::<BTreeSet<_>>();
        for id in keys {
            if a.get(id) != b.get(id) {
                differences.push(json!({"kind":kind,"key":id,"left":a.get(id),"right":b.get(id)}));
            }
        }
    }
    json!({"left":left,"right":right,"delta":delta,"differences":differences})
}
