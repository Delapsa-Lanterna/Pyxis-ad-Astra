//! Static refit evaluation over the same accepted hull and equipment graph as the editor.
use crate::domain::joint_hull::JointHullIndex;
use crate::errors::{AppError, AppResult};
use crate::models::{
    CsvTableKey, EntityKind, JointEditRecord, JointEditSnapshot, JointHull, JointRecordTarget,
    ResourceSource,
};
use equipment::Equipment;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

mod equipment;
mod numbers;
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
}

struct Graph<'a> {
    snapshot: &'a JointEditSnapshot,
    projection: JointHullIndex<'a>,
    records: BTreeMap<&'a str, &'a JointEditRecord>,
    rows: BTreeMap<(CsvTableKey, &'a str), &'a JointEditRecord>,
    mod_ids: &'a BTreeMap<String, String>,
}

impl<'a> Graph<'a> {
    fn new(
        snapshot: &'a JointEditSnapshot,
        mod_ids: &'a BTreeMap<String, String>,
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
        })
    }

    fn source(&self, record: &JointEditRecord) -> Value {
        let Some(file) = &record.source else {
            return Value::Null;
        };
        let kind = if file.source == ResourceSource::Mod {
            "local"
        } else {
            file.source.as_str()
        };
        let mut source =
            json!({"kind":kind,"modId":self.mod_ids.get(&file.root),"path":file.rel_path});
        if let JointRecordTarget::Csv { row_key, .. } = &record.target
            && file.source == ResourceSource::Mod
        {
            source["rowKey"] = json!(row_key);
        }
        source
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

    fn report(&self, hull: &JointHull, preview: bool) -> Value {
        let record = self.records[hull.variant_key.as_str()];
        let variant = self
            .projection
            .value(&record.key)
            .expect("projected variant has content");
        let source = if preview {
            json!({"kind":"preview"})
        } else {
            self.source(record)
        };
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
        // Only the final present binding owns a skin override. A missing CSV record
        // is distinct from an existing row using the game's optional zero default.
        let inputs = &hull.fields["ordnance points"];
        let op_input = inputs
            .iter()
            .rev()
            .find(|input| {
                self.projection
                    .value(&input.record_key)
                    .is_some_and(|row| row.get(&input.path).is_some())
            })
            .unwrap_or(&inputs[0]);
        let op_record = self.records[op_input.record_key.as_str()];
        let op_raw = field("ordnance points");
        let op_total = self.projection.value(&op_record.key).map(|_| {
            op_raw
                .as_ref()
                .and_then(numbers::number_value)
                .unwrap_or(0.0) as i32
        });
        let op_source = json!({"field":op_input.path,"raw":op_raw,"source":self.source(op_record)});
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
        let capacity = caps
            .zip(increment("fluxPerCapacitor", 200.0))
            .map(|(n, step)| numbers::flux(base_capacity, n, step));
        let dissipation = vents
            .zip(increment("dissipationPerVent", 10.0))
            .map(|(n, step)| numbers::flux(base_dissipation, n, step));
        if !capacity.is_some_and(f32::is_finite) || !dissipation.is_some_and(f32::is_finite) {
            issues.add("flux_source", "hullId", "幅能容量或耗散无法计算");
        }
        let shield_flux = if matches!(
            field("shield type").as_ref().and_then(Value::as_str),
            Some("FRONT" | "OMNI")
        ) {
            let upkeep = field("shield upkeep")
                .as_ref()
                .and_then(numbers::number_value)
                .unwrap_or(0.0);
            upkeep as f32 * base_dissipation
        } else {
            0.0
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
                    issues.add(
                        "module_missing",
                        format!("modules[{}]", json!(module.slot_id)),
                        "模块装配或槽位来源缺失",
                    );
                }
                json!({"slot":module.slot_id,"id":id,"available":available})
            })
            .collect::<Vec<_>>();
        let budget = json!({"weapons":items.weapon_op,"wings":items.wing_op,"equipment":items.equipment_op,
            "hullMods":items.hullmod_op,"vents":vents,"capacitors":caps,"overflow":totals.overflow});
        json!({
            "id":variant["variantId"],
            "coverage":{"mode":"static","scripts":false,"combat":false},
            "hullId":variant["hullId"],"hullSize":size,"source":source,
            "opTotal":op_total,"opUsed":totals.used,"opRemaining":totals.remaining,"budget":budget,"opSource":op_source,
            "capacity":capacity,"dissipation":dissipation,"shieldFlux":shield_flux,
            "vents":vents,"capacitors":caps,"fluxLimit":limit,"bayCount":items.bay_count,
            "weapons":items.weapons,"wings":items.wings,"hullMods":items.hullmods,
            "modules":modules,"diagnostics":issues.0,
        })
    }
}

/// Evaluates a captured variant graph without IO. A missing root or unreadable hull
/// fails explicitly, while missing components remain visible in the report.
pub(crate) fn evaluate(
    snapshot: &JointEditSnapshot,
    preview: bool,
    mod_ids: &BTreeMap<String, String>,
) -> AppResult<Value> {
    let graph = Graph::new(snapshot, mod_ids)?;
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
    let mut report = graph.report(hull, preview);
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
                modules.push(graph.report(child, false));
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
