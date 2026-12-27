use super::Graph;
use crate::domain::json_composition;
use crate::models::{
    EntityFileLocation, JointEditRecord, JointHull, JointRecordTarget, JointValue, ResourceSource,
};
use serde_json::{Value, json};

impl<'a> Graph<'a> {
    pub(super) fn file_source(&self, file: &EntityFileLocation) -> Value {
        let kind = if file.source == ResourceSource::Mod {
            "local"
        } else {
            file.source.as_str()
        };
        json!({"kind":kind,"modId":self.mod_ids.get(&file.root),"path":file.rel_path})
    }

    pub(super) fn source(&self, record: &JointEditRecord) -> Value {
        if self.preview && self.snapshot.bindings["variant"] == record.key {
            return json!({"kind":"preview"});
        }
        let Some(file) = &record.source else {
            return Value::Null;
        };
        let mut source = self.file_source(file);
        if let JointRecordTarget::Csv { row_key, .. } = &record.target
            && file.source == ResourceSource::Mod
        {
            source["rowKey"] = json!(row_key);
        }
        source
    }

    pub(super) fn location(&self, key: &str, keys: &[String]) -> (Value, Vec<String>) {
        let record = self.records[key];
        if let (Some(layers), JointValue::Present(local), Some(data)) = (
            &record.composition,
            &record.value,
            self.projection.value(key),
        ) && let Some((index, path)) =
            json_composition::physical_origin(layers, local, data, keys)
        {
            let source = layers.layers.get(index).map_or_else(
                || self.source(record),
                |layer| self.file_source(&layer.source),
            );
            return (source, path);
        }
        (self.source(record), keys.to_vec())
    }

    pub(super) fn field_source(&self, key: &str, field: &str) -> Value {
        let raw = self.projection.value(key).and_then(|row| row.get(field));
        let (source, physical) = self.location(key, &[field.into()]);
        json!({"field":field,"raw":raw,"source":source,"physicalPath":raw.map(|_|physical)})
    }

    /// Resolve the winning hull/skin binding before tracing its merged JSON input.
    pub(super) fn hull_field(&self, hull: &JointHull, name: &str) -> (&'a JointEditRecord, Value) {
        let inputs = &hull.fields[name];
        let input = inputs
            .iter()
            .rev()
            .find(|input| {
                self.projection
                    .value(&input.record_key)
                    .is_some_and(|row| row.get(&input.path).is_some())
            })
            .unwrap_or(&inputs[0]);
        (
            self.records[input.record_key.as_str()],
            self.field_source(&input.record_key, &input.path),
        )
    }

    pub(super) fn flux_sources(&self, hull: &JointHull) -> Value {
        let mut inputs = json!({});
        for name in [
            "max flux",
            "flux dissipation",
            "shield type",
            "shield upkeep",
        ] {
            inputs[name] = self.hull_field(hull, name).1;
        }
        for name in ["fluxVents", "fluxCapacitors"] {
            inputs[name] = self.field_source(&hull.variant_key, name);
        }
        let settings = &self.snapshot.reference_settings;
        for name in ["fluxPerCapacitor", "dissipationPerVent"] {
            let raw = settings.values.get(name);
            let source = settings
                .flux_sources
                .get(name)
                .map(|file| self.file_source(file));
            inputs[name] =
                json!({"field":name,"raw":raw,"source":source,"physicalPath":raw.map(|_|[name])});
        }
        inputs
    }
}
