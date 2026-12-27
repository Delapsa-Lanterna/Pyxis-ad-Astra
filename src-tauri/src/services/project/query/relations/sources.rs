use super::super::entity_records::Collection;
use super::super::external_records::page::{self, Page};
use super::super::{entity_presentation, entity_targets, external_records};
use super::{missing, name};
use crate::domain::json_composition;
use crate::domain::schema::{field_path, value_at};
use crate::errors::{AppError, AppResult};
use crate::models::{FileVersion, ResourceSource};
use crate::services::project::model::ProjectSession;
use crate::services::project::session::{lock_ready_session, session_handle};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

struct Layer {
    source: Value,
    data: Value,
    replace: bool,
}

fn compose(
    session: &mut ProjectSession,
    collection: Collection,
    id: &str,
    local: Layer,
    keys: &[String],
) -> AppResult<(Value, Vec<FileVersion>)> {
    let Collection::File(kind) = collection else {
        unreachable!("only entity files compose")
    };
    let target = entity_targets::describe_entity_target(session, kind, id)?;
    let composition = entity_presentation::entity_composition(session, &target.target, &mut None)?
        .ok_or_else(|| AppError::message("reference.changed", "The local entity file changed"))?;
    if composition
        .layers
        .iter()
        .any(|layer| !layer.data.is_object())
    {
        return Err(AppError::message(
            "json.merge_type",
            "Expected object sources for this entity",
        ));
    }
    let effective = json_composition::compose_game_json(&composition, &local.data)?;
    let origin = json_composition::physical_origin(&composition, &local.data, &effective, keys);
    let mut layers = Vec::with_capacity(composition.layers.len() + 1);
    let mut versions = Vec::with_capacity(composition.layers.len());
    for layer in composition.layers {
        versions.push(layer.version);
        let source = if layer.source.source == ResourceSource::Core {
            json!({"kind":"core","modId":null,"path":layer.source.rel_path})
        } else {
            let reference = session
                .references
                .iter()
                .find(|reference| Some(&reference.identity) == layer.source.reference.as_deref())
                .ok_or_else(|| AppError::message("reference.changed", "Unavailable JSON layer"))?;
            json!({"kind":"reference","modId":external_records::mod_id(&reference.session),"path":layer.source.rel_path,"compositionScope":"preceding"})
        };
        layers.push(Layer {
            source,
            data: layer.data,
            replace: layer.replace,
        });
    }
    layers.push(Layer {
        replace: composition.replace,
        ..local
    });
    let value = value_at(&effective, keys);
    let rows=layers.iter().enumerate().map(|(index,layer)|{
        let selected=origin.as_ref().filter(|(owner,_)|index==*owner);
        let path=selected.map_or(keys,|(_,path)|path.as_slice());
        let value=value_at(&layer.data,path);
        json!({"source":layer.source,"replace":layer.replace,"selected":selected.is_some(),"physicalPath":path,"present":value.is_some(),"value":value})
    }).collect::<Vec<_>>();
    Ok((
        json!({"mode":"jsonComposition","source":origin.as_ref().map(|(owner,_)|&layers[*owner].source),
        "physicalPath":origin.map(|(_,path)|path),"present":value.is_some(),"value":value,"layers":rows,"ambiguous":false}),
        versions,
    ))
}

pub(super) fn explain(
    session_id: &str,
    collection: Collection,
    id: &str,
    field: &str,
    input: &Value,
    page: &Page<'_>,
) -> AppResult<Value> {
    if field.trim().is_empty() {
        return Err(external_records::invalid("Expected a field name"));
    }
    let file = matches!(collection, Collection::File(_));
    let keys = if file {
        field_path(field).ok_or_else(|| {
            external_records::invalid("Expected a field, [index] or a JSON-quoted key")
        })?
    } else {
        vec![field.to_owned()]
    };
    let mut rows = Vec::new();
    let mut winner = None;
    let mut count = 0;
    let mut local = None;
    let mut core = BTreeSet::new();
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    external_records::visit(
        &mut session,
        collection,
        if file { "effective" } else { "all" },
        Some(&HashSet::from([id])),
        |origin, row| {
            page::record_core_path(&mut core, origin, &row);
            let source = origin.source(&row);
            let selected = *winner.get_or_insert(origin.index) == origin.index;
            count += usize::from(selected);
            let value = row
                .data
                .get(&keys[0])
                .and_then(|value| value_at(value, &keys[1..]));
            rows.push(json!({"source":source,"selected":selected,"present":value.is_some(),"value":value}));
            if file && origin.index == 0 && count == 1 {
                local = Some(Layer {
                    source,
                    data: Value::Object(row.data.clone()),
                    replace: false,
                });
            }
        },
    )?;
    if rows.is_empty() {
        return Err(missing(collection, id));
    }
    let (mut result, layer_versions) = if let Some(local) = local.filter(|_| count == 1) {
        compose(&mut session, collection, id, local, &keys)?
    } else {
        let unique = (count == 1).then(|| &rows[0]);
        (
            json!({"mode":if file{"physicalFile"}else{"wholeRow"},"layers":rows,"ambiguous":count>1,
            "source":unique.map(|row|&row["source"]),"physicalPath":keys,"present":unique.map(|row|&row["present"]),"value":unique.map(|row|&row["value"])}),
            Vec::new(),
        )
    };
    result["kind"] = json!(name(collection));
    result["id"] = json!(id);
    result["field"] = json!(field);
    page.document(
        "source_explain",
        input,
        || {
            Ok((
                page::scope(&session, Some((collection, core)))?,
                layer_versions,
            ))
        },
        result,
    )
}
