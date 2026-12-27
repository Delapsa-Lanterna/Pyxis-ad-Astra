//! One request covers all selected rows, including both sides of a proposed edit.
use super::table::Table;
use super::{dependent_specs, entity_key, query_csv_validation};
use crate::errors::AppResult;
use crate::models::{CsvTableKey, CsvValidationContext, CsvValidationEntity, EntityKind};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};

pub(super) const INDUSTRY_PLUGIN: &str =
    "com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin";
pub(super) const BLUEPRINT_PLUGIN: &str =
    "com.fs.starfarer.api.campaign.impl.items.MultiBlueprintItemPlugin";
pub(super) const BLUEPRINT_TAGS: [&str; 3] =
    ["csv:ships.tags", "csv:weapons.tags", "csv:wings.tags"];

pub(super) fn description_kinds(kind: &str) -> &'static [EntityKind] {
    match kind {
        "SHIP" => &[EntityKind::Ship, EntityKind::Skin],
        "WEAPON" => &[EntityKind::Weapon],
        "SHIP_SYSTEM" => &[EntityKind::System],
        "FACTION" => &[EntityKind::Faction],
        _ => &[],
    }
}

#[derive(Default)]
pub(super) struct Request<'a> {
    entities: BTreeSet<(EntityKind, &'a str)>,
    sources: BTreeSet<&'static str>,
    files: BTreeSet<&'a str>,
    classes: BTreeSet<&'a str>,
}

impl<'a> Request<'a> {
    pub fn include(&mut self, table: &'a Table<'_>, ids: Option<&HashSet<&str>>) {
        for row in table.selected(ids) {
            if let Some(own) = table.own {
                self.entities.insert((own, row.id()));
            }
            for column in &table.columns {
                let value = row.text(column.key);
                if value.is_empty() {
                    continue;
                }
                if let Some(source) = column.reference_source() {
                    self.sources.insert(source);
                }
                if column.control == "path-image" {
                    self.files.insert(value);
                }
                if column.script {
                    self.classes.insert(value);
                }
            }
            let variant = match table.key {
                CsvTableKey::Wings => row.text("variant"),
                CsvTableKey::Ships => row.text("codex variant id"),
                CsvTableKey::SimOpponents if row.id().ends_with("_wing") => {
                    self.sources.insert("csv:wings.id");
                    ""
                }
                CsvTableKey::SimOpponents => row.id(),
                _ => "",
            };
            if !variant.is_empty() {
                self.entities.insert((EntityKind::Variant, variant));
            }
            if table.key == CsvTableKey::Descriptions {
                for &kind in description_kinds(row.text("type")) {
                    self.entities.insert((kind, row.id()));
                }
            }
            if table.key == CsvTableKey::SpecialItems {
                match row.text("plugin") {
                    INDUSTRY_PLUGIN => {
                        self.sources.insert("csv:industries.id");
                    }
                    BLUEPRINT_PLUGIN => self.sources.extend(BLUEPRINT_TAGS),
                    _ => {}
                }
            }
        }
    }

    pub fn include_spec(&mut self, kind: EntityKind, spec: &'a Value) {
        dependent_specs(kind, spec, |dependency, id| {
            self.entities.insert((dependency, id));
        });
    }

    pub fn read(self, session_id: &str) -> AppResult<CsvValidationContext> {
        query_csv_validation(
            session_id,
            self.entities
                .into_iter()
                .map(|(kind, id)| CsvValidationEntity {
                    kind,
                    id: id.into(),
                })
                .collect(),
            self.sources.into_iter().map(str::to_owned).collect(),
            self.files.into_iter().map(str::to_owned).collect(),
            self.classes.into_iter().map(str::to_owned).collect(),
        )
    }
}

pub(super) struct References<'a> {
    pub data: &'a CsvValidationContext,
    values: HashMap<&'a str, HashSet<&'a str>>,
}

impl<'a> References<'a> {
    pub fn new(table: &'a Table<'_>, data: &'a CsvValidationContext) -> Self {
        let mut values = HashMap::new();
        for (source, options) in &data.sources {
            if source.starts_with("external:") || source.starts_with("aptitudeEffect:") {
                continue;
            }
            // Self references follow the candidate's active rows, never the saved local catalog.
            let local = matches!(
                (table.key, source.as_str()),
                (CsvTableKey::Industries, "csv:industries.id")
                    | (CsvTableKey::Commodities, "csv:commodities.id")
            );
            let entries = if local {
                let external = data
                    .sources
                    .get(&format!("external:{source}"))
                    .into_iter()
                    .flatten();
                table
                    .selected(None)
                    .map(|row| row.id())
                    .chain(external.map(String::as_str))
                    .collect()
            } else {
                options.iter().map(String::as_str).collect()
            };
            values.insert(source.as_str(), entries);
        }
        Self { data, values }
    }

    pub fn contains(&self, source: &str, value: &str) -> bool {
        self.values
            .get(source)
            .is_some_and(|values| values.contains(value))
    }

    pub fn entity(&self, kind: EntityKind, id: &str) -> Option<&'a Value> {
        self.data.entities.get(&entity_key(kind, id))
    }
}
