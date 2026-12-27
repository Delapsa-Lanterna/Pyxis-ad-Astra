use super::super::entity_records::Collection;
use super::super::{entity_presentation, entity_targets, external_records};
use super::{missing, name};
use crate::domain::json_composition;
use crate::domain::schema::{field_path, value_at};
use crate::errors::{AppError, AppResult};
use crate::models::ResourceSource;
use crate::services::project::model::ProjectSession;
use crate::services::project::session::{lock_ready_session, session_handle};
use serde_json::{Value, json};
use std::collections::HashSet;

struct Layer {
    source: Value,
    data: Value,
    replace: bool,
}

// The first array in a path owns each complete element. Walk the surviving suffix
// backwards from the actual merged length, so clear/color/music resets need no second merge.
fn physical_origin(
    layers: &[Layer],
    effective: &Value,
    keys: &[String],
) -> Option<(usize, Vec<String>)> {
    value_at(effective, keys)?;
    if let Some(index) = layers.iter().rposition(|layer| layer.replace) {
        return Some((index, keys.to_vec()));
    }
    let mut current = effective;
    for (depth, key) in keys.iter().enumerate() {
        if let Some(array) = current.as_array() {
            let wanted = key.parse::<usize>().ok()?;
            let mut end = array.len();
            for (index, layer) in layers.iter().enumerate().rev() {
                let Some(items) = value_at(&layer.data, &keys[..depth]).and_then(Value::as_array)
                else {
                    continue;
                };
                let header = usize::from(
                    index > 0 && items.first().and_then(Value::as_str) == Some("core_clearArray"),
                );
                let start = end.checked_sub(items.len() - header)?;
                if wanted >= start {
                    let mut original = keys.to_vec();
                    original[depth] = (wanted - start + header).to_string();
                    return Some((index, original));
                }
                end = start;
            }
            return None;
        }
        current = current.get(key)?;
    }
    let last = layers
        .iter()
        .rposition(|layer| value_at(&layer.data, keys).is_some())?;
    Some((last, keys.to_vec()))
}

fn compose(
    session: &mut ProjectSession,
    collection: Collection,
    id: &str,
    local: Layer,
    keys: &[String],
) -> AppResult<Value> {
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
    let mut layers = Vec::with_capacity(composition.layers.len() + 1);
    for layer in composition.layers {
        let source = if layer.source.source == ResourceSource::Core {
            json!({"kind":"core","modId":null,"path":layer.source.rel_path})
        } else {
            let reference = session
                .references
                .iter()
                .find(|reference| Some(&reference.identity) == layer.source.reference.as_deref())
                .ok_or_else(|| AppError::message("reference.changed", "Unavailable JSON layer"))?;
            json!({"kind":"reference","modId":external_records::mod_id(&reference.session),"path":layer.source.rel_path})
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
    let origin = physical_origin(&layers, &effective, keys);
    let value = value_at(&effective, keys);
    let rows=layers.iter().enumerate().map(|(index,layer)|{
        let selected=origin.as_ref().filter(|(owner,_)|index==*owner);
        let path=selected.map_or(keys,|(_,path)|path.as_slice());
        let value=value_at(&layer.data,path);
        json!({"source":layer.source,"replace":layer.replace,"selected":selected.is_some(),"physicalPath":path,"present":value.is_some(),"value":value})
    }).collect::<Vec<_>>();
    Ok(
        json!({"mode":"jsonComposition","source":origin.as_ref().map(|(owner,_)|&layers[*owner].source),
        "physicalPath":origin.map(|(_,path)|path),"present":value.is_some(),"value":value,"layers":rows,"ambiguous":false}),
    )
}

pub(super) fn explain(
    session_id: &str,
    collection: Collection,
    id: &str,
    field: &str,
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
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    external_records::visit(
        &mut session,
        collection,
        if file { "effective" } else { "all" },
        Some(&HashSet::from([id])),
        |origin, row| {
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
    let mut result = if let Some(local) = local.filter(|_| count == 1) {
        compose(&mut session, collection, id, local, &keys)?
    } else {
        let unique = (count == 1).then(|| &rows[0]);
        json!({"mode":if file{"physicalFile"}else{"wholeRow"},"layers":rows,"ambiguous":count>1,
            "source":unique.map(|row|&row["source"]),"physicalPath":keys,"present":unique.map(|row|&row["present"]),"value":unique.map(|row|&row["value"])})
    };
    result["kind"] = json!(name(collection));
    result["id"] = json!(id);
    result["field"] = json!(field);
    Ok(result)
}
