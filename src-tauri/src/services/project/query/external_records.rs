use super::super::model::{self, MISSION_LIST_REL_PATH, ProjectSession};
use super::super::session::{lock_ready_session, session_handle};
use super::entity_records::{Collection, PhysicalRecord, RecordSource};
use crate::domain::entity_definitions;
use crate::errors::{AppError, AppResult};
use crate::models::{CsvTableKey, EntityKind};
use hex::encode;
use numeric::{Stats, number};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::iter;

mod numeric;
#[cfg(test)]
#[path = "external_records_tests.rs"]
mod tests;

// External names distinguish a physical registration from its associated file.
pub(super) const KINDS: &[(&str, Collection)] = &[
    ("ship", Collection::Table(CsvTableKey::Ships)),
    ("weapon", Collection::Table(CsvTableKey::Weapons)),
    ("wing", Collection::Table(CsvTableKey::Wings)),
    ("hullmod", Collection::Table(CsvTableKey::Hullmods)),
    ("system", Collection::Table(CsvTableKey::ShipSystems)),
    ("industry", Collection::Table(CsvTableKey::Industries)),
    ("skill", Collection::Table(CsvTableKey::Skills)),
    ("ability", Collection::Table(CsvTableKey::Abilities)),
    ("commodity", Collection::Table(CsvTableKey::Commodities)),
    ("specialItem", Collection::Table(CsvTableKey::SpecialItems)),
    ("submarket", Collection::Table(CsvTableKey::Submarkets)),
    (
        "marketCondition",
        Collection::Table(CsvTableKey::MarketConditions),
    ),
    (
        "corvusSpawnpoint",
        Collection::Table(CsvTableKey::CorvusSpawnpoints),
    ),
    ("simOpponent", Collection::Table(CsvTableKey::SimOpponents)),
    ("description", Collection::Table(CsvTableKey::Descriptions)),
    ("shipSpec", Collection::File(EntityKind::Ship)),
    ("weaponSpec", Collection::File(EntityKind::Weapon)),
    ("systemSpec", Collection::File(EntityKind::System)),
    ("skillSpec", Collection::File(EntityKind::Skill)),
    ("projectile", Collection::File(EntityKind::Projectile)),
    ("variant", Collection::File(EntityKind::Variant)),
    ("skin", Collection::File(EntityKind::Skin)),
    ("faction", Collection::File(EntityKind::Faction)),
    ("mission", Collection::Missions),
];

pub(in crate::services) fn csv_kind(name: &str) -> Option<CsvTableKey> {
    KINDS
        .iter()
        .find_map(|(kind, collection)| match collection {
            Collection::Table(table) if *kind == name => Some(*table),
            _ => None,
        })
}

pub(in crate::services) fn file_kind(name: &str) -> Option<EntityKind> {
    KINDS
        .iter()
        .find_map(|(kind, collection)| match collection {
            Collection::File(entity) if *kind == name => Some(*entity),
            Collection::Missions if *kind == name => Some(EntityKind::Mission),
            _ => None,
        })
}

/// Returns the physical record names accepted by all three query operations.
pub(crate) fn record_kinds() -> impl Iterator<Item = &'static str> {
    KINDS.iter().map(|(name, _)| *name)
}

/// The physical storage determines the available field and identity operations.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecordStorage {
    Table,
    LinkedTable,
    File,
    IndexedFile,
    Mission,
}

pub(crate) fn records_in(storage: &[RecordStorage]) -> impl Iterator<Item = &'static str> {
    KINDS.iter().filter_map(move |&(name, collection)| {
        let target = match collection {
            Collection::Table(key)
                if entity_definitions::associated_spec_definition(key).is_some() =>
            {
                RecordStorage::LinkedTable
            }
            Collection::Table(_) => RecordStorage::Table,
            Collection::File(EntityKind::Faction) => RecordStorage::IndexedFile,
            Collection::File(_) => RecordStorage::File,
            Collection::Missions => RecordStorage::Mission,
        };
        storage.contains(&target).then_some(name)
    })
}

#[derive(Clone, Copy, Deserialize)]
#[serde(try_from = "String")]
pub(super) struct Kind(pub Collection);

impl TryFrom<String> for Kind {
    type Error = String;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        KINDS
            .iter()
            .find(|(name, _)| *name == value)
            .map(|(_, collection)| Self(*collection))
            .ok_or_else(|| format!("Unknown record kind: {value}"))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Operator {
    Eq,
    Ne,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    field: String,
    operator: Operator,
    value: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Direction {
    Asc,
    Desc,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sort {
    field: String,
    direction: Direction,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    kind: Kind,
    source: Option<String>,
    fields: Vec<String>,
    filter: Option<Filter>,
    sort: Option<Sort>,
    #[serde(default)]
    stats: Vec<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Get {
    kind: Kind,
    source: Option<String>,
    fields: Vec<String>,
    ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Side {
    id: String,
    source: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Compare {
    kind: Kind,
    fields: Vec<String>,
    source: Option<String>,
    left: Side,
    right: Side,
}

/// Maps query input failures to the common error code used by both protocols.
pub(super) fn invalid(message: impl Into<String>) -> AppError {
    AppError::message("entity.invalid_request", message)
}

/// Decodes named wire parameters and rejects positional structures and schema violations.
pub(super) fn decode<'a, T: Deserialize<'a>>(input: &'a Value) -> AppResult<T> {
    // Serde also accepts positional arrays for structs. The wire protocol uses named objects.
    if !input.is_object()
        || ["sort", "filter", "left", "right"]
            .iter()
            .any(|name| input.get(name).is_some_and(|value| !value.is_object()))
    {
        return Err(invalid("Expected named query parameters"));
    }
    // Optional parameters can be omitted. An explicit null is only a filter operand.
    if ["source", "limit", "cursor"]
        .iter()
        .any(|name| input.get(name).is_some_and(Value::is_null))
        || ["left", "right"].iter().any(|name| {
            input
                .get(name)
                .and_then(|side| side.get("source"))
                .is_some_and(Value::is_null)
        })
    {
        return Err(invalid("Expected non-null query parameters"));
    }
    T::deserialize(input).map_err(|error| invalid(error.to_string()))
}

fn distinct(values: &[String], label: &str, missing: fn(&str) -> bool) -> AppResult<()> {
    let mut seen = HashSet::new();
    if values.is_empty() || values.iter().any(|v| missing(v) || !seen.insert(v)) {
        return Err(invalid(format!(
            "Expected distinct non-empty names in {label}"
        )));
    }
    Ok(())
}

fn names(values: &[String], label: &str) -> AppResult<()> {
    distinct(values, label, |name| name.trim().is_empty())
}

pub(super) fn ids(values: &[String]) -> AppResult<()> {
    distinct(values, "ids", str::is_empty)
}

/// Returns the nonempty Mod ID declared by this layer, if available.
pub(super) fn mod_id(session: &ProjectSession) -> Option<String> {
    model::string_field(session.manifest.mod_info.as_ref()?, "id")
}

#[derive(Clone, Copy)]
pub(super) struct Origin<'a> {
    pub index: usize,
    pub kind: &'static str,
    pub mod_id: Option<&'a str>,
    composition_scope: Option<&'static str>,
}

impl Origin<'_> {
    /// Describes a physical record relative to its grant without exposing the root.
    pub(super) fn source(&self, row: &PhysicalRecord<'_>) -> Value {
        let mut source = json!({"kind":self.kind,"modId":self.mod_id,"path":row.path});
        if let Some(key) = &row.row_key {
            source["rowKey"] = Value::String(key.as_ref().to_owned());
        }
        if let Some(scope) = self.composition_scope {
            source["compositionScope"] = Value::from(scope);
        }
        source
    }
}

/// Returns the unique authorized layer, or None for a traversal across multiple layers.
pub(super) fn source_index(session: &ProjectSession, source: &str) -> AppResult<Option<usize>> {
    let index = match source {
        "all" | "effective" => return Ok(None),
        "local" => Some(0),
        "core" => (session.manifest.core_available && session.manifest.starsector_root.is_some())
            .then_some(usize::MAX),
        _ => {
            let requested = source.strip_prefix("reference:").unwrap_or(source);
            let mut found = None;
            for (index, reference) in session.references.iter().enumerate() {
                if mod_id(&reference.session).as_deref() != Some(requested) {
                    continue;
                }
                if found.is_some() {
                    return Err(AppError::message(
                        "entity.ambiguous_source",
                        format!("Duplicate reference Mod ID: {requested}"),
                    ));
                }
                found = Some(index + 1);
            }
            found
        }
    };
    if index.is_none() {
        return Err(AppError::message(
            "entity.source_unavailable",
            format!("Unavailable entity source: {source}"),
        ));
    }
    Ok(index)
}

/// Returns each non-local record that a publication would shadow, in source order.
pub(in crate::services::project) fn overwritten_sources(
    session: &mut ProjectSession,
    name: &str,
    id: &str,
    description_type: Option<&str>,
) -> AppResult<Vec<Value>> {
    if session.references.is_empty() && !session.manifest.core_available {
        return Ok(Vec::new());
    }
    let collection = Kind::try_from(name.to_owned()).map_err(invalid)?.0;
    let mut hits = Vec::new();
    visit(session, collection, "all", None, |origin, row| {
        if origin.index == 0
            || row.id != id && !(name == "mission" && row.id.trim() == id)
            || description_type
                .is_some_and(|kind| row.data.get("type").and_then(Value::as_str) != Some(kind))
        {
            return;
        }
        let mut hit = json!({"kind":name,"id":row.id,"source":origin.source(&row)});
        if let Some(kind) = description_type {
            hit["type"] = json!(kind);
        }
        hits.push(hit);
    })?;
    Ok(hits)
}

/// Visits the requested physical layers in priority order. Unavailable or ambiguous exact sources fail.
pub(super) fn visit(
    session: &mut ProjectSession,
    collection: Collection,
    source: &str,
    wanted: Option<&HashSet<&str>>,
    mut consume: impl FnMut(Origin<'_>, PhysicalRecord<'_>),
) -> AppResult<()> {
    let selected = source_index(session, source)?;
    let layered = source == "effective"
        && (!session.references.is_empty() || session.manifest.core_available);
    let mut owners = HashMap::new();
    // Claim before applying a filter. All duplicates in the winning source stay visible.
    let mut layer = |origin: Origin<'_>, mut records: RecordSource<'_>| {
        records.visit(collection, |row| {
            if wanted.is_some_and(|ids| !ids.contains(row.id)) {
                return;
            }
            if !layered || *owners.entry(row.id.to_owned()).or_insert(origin.index) == origin.index
            {
                consume(origin, row);
            }
        })?;
        Ok::<_, AppError>(layered && wanted.is_some_and(|ids| ids.len() == owners.len()))
    };
    if selected.is_none_or(|index| index == 0) {
        let id = mod_id(session);
        let complete = layer(
            Origin {
                index: 0,
                kind: "local",
                mod_id: id.as_deref(),
                composition_scope: None,
            },
            RecordSource::Local(session),
        )?;
        if selected.is_some() || complete {
            return Ok(());
        }
    }
    let preceding = session
        .preceding_references()?
        .map(|view| &view.identity.session_id)
        .collect::<HashSet<_>>();
    for (index, reference) in session.references.iter().enumerate() {
        if selected.is_some_and(|layer| layer != index + 1) {
            continue;
        }
        let id = mod_id(&reference.session);
        let complete = reference.read(|snapshot| {
            layer(
                Origin {
                    index: index + 1,
                    kind: "reference",
                    mod_id: id.as_deref(),
                    composition_scope: matches!(collection, Collection::File(_)).then_some(
                        if preceding.contains(&reference.identity.session_id) {
                            "preceding"
                        } else {
                            "following"
                        },
                    ),
                },
                RecordSource::Local(snapshot),
            )
        })?;
        if selected.is_some() || complete {
            return Ok(());
        }
    }
    if let Some(root) = session
        .manifest
        .starsector_root
        .as_deref()
        .filter(|_| session.manifest.core_available)
    {
        layer(
            Origin {
                index: usize::MAX,
                kind: "core",
                mod_id: None,
                composition_scope: None,
            },
            RecordSource::Core(root),
        )?;
    }
    Ok(())
}

fn field<'a>(row: &PhysicalRecord<'a>, name: &str) -> Option<Cow<'a, Value>> {
    // The logical ID fills in for kinds such as variants that have no physical id field.
    row.data
        .get(name)
        .map(Cow::Borrowed)
        .or_else(|| (name == "id").then(|| Cow::Owned(Value::String(row.id.to_owned()))))
}

impl Filter {
    fn validate(&self) -> AppResult<()> {
        let valid = match self.operator {
            Operator::Eq | Operator::Ne => true,
            Operator::Contains => self.value.is_string(),
            _ => number(&self.value).is_some(),
        };
        if self.field.trim().is_empty() || !valid {
            return Err(invalid("Invalid filter field or operand"));
        }
        Ok(())
    }

    fn matches(&self, row: &PhysicalRecord<'_>) -> bool {
        let Some(value) = field(row, &self.field) else {
            return false;
        };
        match self.operator {
            Operator::Eq | Operator::Ne => {
                let equal = if self.value.is_number() {
                    let operand = number(&self.value).expect("JSON number");
                    number(&value).is_some_and(|actual| actual.compare(operand).is_eq())
                } else {
                    *value == self.value
                };
                equal == matches!(self.operator, Operator::Eq)
            }
            Operator::Contains => value.as_str().is_some_and(|text| {
                text.contains(self.value.as_str().expect("validated substring"))
            }),
            _ => {
                let Some(actual) = number(&value) else {
                    return false;
                };
                let expected = number(&self.value).expect("validated numeric comparison");
                let order = actual.compare(expected);
                match self.operator {
                    Operator::Gt => order.is_gt(),
                    Operator::Gte => order.is_ge(),
                    Operator::Lt => order.is_lt(),
                    Operator::Lte => order.is_le(),
                    _ => unreachable!("numeric operator"),
                }
            }
        }
    }
}

impl Sort {
    fn retain_page_candidates(&self, rows: &mut Vec<(Option<Value>, Vec<Value>)>, end: usize) {
        // Later records cannot move an earlier record forward. Stable ordering keeps
        // ties in encounter order even when the next batch includes an equal key.
        rows.sort_by(|a, b| self.compare(a.0.as_ref(), b.0.as_ref()));
        rows.truncate(end);
    }

    fn compare(&self, left: Option<&Value>, right: Option<&Value>) -> Ordering {
        let (left, right) = match (left, right) {
            (Some(left), Some(right)) => (left, right),
            _ => return right.is_some().cmp(&left.is_some()),
        };
        // Numeric and textual domains have a fixed relative order to keep mixed columns transitive.
        let order = match (number(left), number(right)) {
            (Some(a), Some(b)) => a.compare(b),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => match (left.as_str(), right.as_str()) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => left.to_string().cmp(&right.to_string()),
            },
        };
        match self.direction {
            Direction::Asc => order,
            Direction::Desc => order.reverse(),
        }
    }
}

fn page_offset(cursor: Option<&str>) -> AppResult<usize> {
    let Some(cursor) = cursor else {
        return Ok(0);
    };
    cursor
        .split_once('.')
        .filter(|(_, hash)| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .and_then(|(offset, _)| offset.parse().ok())
        .filter(|offset| *offset > 0)
        .ok_or_else(|| invalid("Malformed cursor"))
}

fn page_cursor(version: &Sha256, offset: usize) -> String {
    let digest = version
        .clone()
        .chain_update(offset.to_le_bytes())
        .finalize();
    format!("{offset}.{}", encode(digest))
}

// A CLI continuation reopens the project, so session IDs and transient row keys
// cannot participate in the tag. Only accepted content and ordered inputs can.
fn version_tag(
    session: &ProjectSession,
    input: &Value,
    collection: Collection,
) -> AppResult<Sha256> {
    let mut query = input.clone();
    query
        .as_object_mut()
        .expect("decoded object")
        .remove("cursor");
    query.sort_all_objects();
    let mut version = Sha256::new();
    version.update(serde_json::to_vec(&(
        &query,
        session.reference_revision,
        &session.manifest.starsector_root,
    ))?);
    for layer in iter::once(session).chain(session.references.iter().map(|view| &view.session)) {
        version.update(serde_json::to_vec(&(
            &layer.manifest.mod_root,
            mod_id(layer),
        ))?);
        match collection {
            Collection::File(_) => {
                for (name, file) in layer.source_versions.iter() {
                    version.update(serde_json::to_vec(&(name, &file.fingerprint))?);
                }
            }
            Collection::Table(_) | Collection::Missions => {
                let path = if let Collection::Table(table) = collection {
                    model::csv_table_spec(table).rel_path
                } else {
                    MISSION_LIST_REL_PATH
                };
                version.update(serde_json::to_vec(&layer.source_versions.get(path))?);
            }
        }
    }
    Ok(version)
}

/// Returns one projected page and full-filter statistics, rejecting stale or malformed continuations.
pub(crate) fn search_records(session_id: &str, input: &Value) -> AppResult<Value> {
    let request: Search = decode(input)?;
    names(&request.fields, "fields")?;
    if input.get("stats").is_some() {
        names(&request.stats, "stats")?;
    }
    if let Some(filter) = &request.filter {
        filter.validate()?;
    }
    if request
        .sort
        .as_ref()
        .is_some_and(|sort| sort.field.trim().is_empty())
    {
        return Err(invalid("Missing sort field"));
    }
    let limit = request.limit.unwrap_or(50);
    if !(1..=500).contains(&limit) {
        return Err(invalid("Expected a page limit between 1 and 500"));
    }
    let offset = page_offset(request.cursor.as_deref())?;
    let end = offset.saturating_add(limit);
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let mut core = Sha256::new();
    let mut stats = request
        .stats
        .iter()
        .map(|key| (key, Stats::default()))
        .collect::<BTreeMap<_, _>>();
    let mut total = 0;
    let mut rows = Vec::new();
    let source = request.source.as_deref().unwrap_or("effective");
    visit(&mut session, request.kind.0, source, None, |origin, row| {
        if origin.kind == "core" {
            core.update(serde_json::to_vec(&(row.path, row.id, row.data)).expect("JSON record"));
        }
        if request
            .filter
            .as_ref()
            .is_some_and(|filter| !filter.matches(&row))
        {
            return;
        }
        for (field_name, values) in &mut stats {
            if let Some(value) = field(&row, field_name).as_deref().and_then(number) {
                values.add(value);
            }
        }
        // Unsorted searches retain at most one page, even for a full-table aggregate.
        if request.sort.is_some() || (total >= offset && rows.len() < limit) {
            let sort = request
                .sort
                .as_ref()
                .and_then(|sort| field(&row, &sort.field))
                .map(Cow::into_owned);
            let cells = request
                .fields
                .iter()
                .map(|key| field(&row, key).map_or(Value::Null, Cow::into_owned))
                .collect::<Vec<_>>();
            rows.push((sort, cells));
            if let Some(sort) = &request.sort
                && rows.len() == end.saturating_mul(2)
            {
                sort.retain_page_candidates(&mut rows, end);
            }
        }
        total += 1;
    })?;
    let next = if request.cursor.is_some() || total > limit {
        let version = version_tag(&session, input, request.kind.0)?.chain_update(core.finalize());
        if request
            .cursor
            .is_some_and(|cursor| cursor != page_cursor(&version, offset) || offset >= total)
        {
            return Err(AppError::message(
                "entity.stale_cursor",
                "The query or its sources changed",
            ));
        }
        (end < total).then(|| page_cursor(&version, end))
    } else {
        None
    };
    drop(session);
    let stats = stats
        .into_iter()
        .map(|(key, values)| Ok((key, values.finish()?)))
        .collect::<AppResult<BTreeMap<_, _>>>()?;
    let skip = if let Some(sort) = &request.sort {
        sort.retain_page_candidates(&mut rows, end);
        offset
    } else {
        0
    };
    let rows = rows
        .into_iter()
        .skip(skip)
        .take(limit)
        .map(|(_, row)| row)
        .collect::<Vec<_>>();
    Ok(
        json!({"columns":request.fields,"rows":rows,"total":total,"truncated":next.is_some(),"nextCursor":next,"stats":stats}),
    )
}

fn lookup(
    session: &mut ProjectSession,
    collection: Collection,
    source: &str,
    fields: &[String],
    wanted: &HashSet<&str>,
) -> AppResult<BTreeMap<String, Vec<Value>>> {
    let mut records = BTreeMap::<String, Vec<Value>>::new();
    visit(session, collection, source, Some(wanted), |origin, row| {
        let mut inferred = Vec::new();
        let projection = fields
            .iter()
            .filter_map(|name| {
                let value = field(&row, name)?;
                if matches!(value, Cow::Owned(_)) {
                    inferred.push(name);
                }
                Some((name.clone(), value.into_owned()))
            })
            .collect::<Map<_, _>>();
        let source = origin.source(&row);
        records.entry(row.id.to_owned()).or_default().push(
            json!({"id":row.id,"fields":projection,"inferredFields":inferred,"source":source}),
        );
    })?;
    Ok(records)
}

/// Returns requested IDs in input order, including duplicate physical records and a missing-ID list.
pub(crate) fn get_records(session_id: &str, input: &Value) -> AppResult<Value> {
    let request: Get = decode(input)?;
    names(&request.fields, "fields")?;
    ids(&request.ids)?;
    if request.ids.len() > 500 {
        return Err(invalid("Expected at most 500 IDs"));
    }
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let mut by_id = lookup(
        &mut session,
        request.kind.0,
        request.source.as_deref().unwrap_or("effective"),
        &request.fields,
        &request.ids.iter().map(String::as_str).collect(),
    )?;
    let mut records = Vec::new();
    let mut missing = Vec::new();
    for id in request.ids {
        match by_id.remove(&id) {
            Some(entries) => records.extend(entries),
            None => missing.push(id),
        }
    }
    Ok(json!({"records":records, "missingIds":missing}))
}

fn unique(records: &BTreeMap<String, Vec<Value>>, id: &str) -> AppResult<Value> {
    match records.get(id).map(Vec::as_slice) {
        Some([record]) => Ok(record.clone()),
        None => Err(AppError::message(
            "entity.not_found",
            format!("Unknown entity ID: {id}"),
        )),
        _ => Err(AppError::message(
            "entity.ambiguous_id",
            format!("Multiple records for ID: {id}"),
        )),
    }
}

/// Compares selected fields on two unambiguous physical records, preserving missing versus explicit null.
pub(crate) fn compare_records(session_id: &str, input: &Value) -> AppResult<Value> {
    let request: Compare = decode(input)?;
    names(&request.fields, "fields")?;
    if request.left.id.is_empty() || request.right.id.is_empty() {
        return Err(invalid("Both comparison IDs must be non-empty"));
    }
    let default = request.source.as_deref().unwrap_or("effective");
    let left_source = request.left.source.as_deref().unwrap_or(default);
    let right_source = request.right.source.as_deref().unwrap_or(default);
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let mut read = |source: &str, ids: &HashSet<&str>| {
        lookup(&mut session, request.kind.0, source, &request.fields, ids)
    };
    let left_id = request.left.id.as_str();
    let right_id = request.right.id.as_str();
    let (left, right) = if left_source == right_source {
        let both = read(left_source, &HashSet::from([left_id, right_id]))?;
        (unique(&both, left_id)?, unique(&both, right_id)?)
    } else {
        (
            unique(&read(left_source, &HashSet::from([left_id]))?, left_id)?,
            unique(&read(right_source, &HashSet::from([right_id]))?, right_id)?,
        )
    };
    let inferred = |side: &Value, field: &str| {
        side["inferredFields"]
            .as_array()
            .is_some_and(|names| names.iter().any(|name| name == field))
    };
    let differences = request.fields.iter().filter_map(|field| {
        let a = left["fields"].get(field);
        let b = right["fields"].get(field);
        let left_inferred = inferred(&left, field);
        let right_inferred = inferred(&right, field);
        if a == b && left_inferred == right_inferred {
            return None;
        }
        let mut difference = json!({"field":field,"left":a,"right":b,
            "leftPresent":a.is_some() && !left_inferred, "rightPresent":b.is_some() && !right_inferred});
        if left_inferred || right_inferred {
            difference["leftInferred"] = json!(left_inferred);
            difference["rightInferred"] = json!(right_inferred);
        }
        Some(difference)
    }).collect::<Vec<_>>();
    Ok(json!({"left":left,"right":right,"differences":differences}))
}
