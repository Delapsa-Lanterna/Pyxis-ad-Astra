use super::entity_records::Collection;
use super::external_records::page::Page;
use super::external_records::{self, KINDS, Kind};
use crate::errors::{AppError, AppResult};
use crate::services::project::model::ProjectSession;
use graph::Indexed;
use serde::Deserialize;
use serde_json::Value;

mod assets;
mod fields;
mod graph;
mod sources;
#[cfg(test)]
#[path = "relations_tests.rs"]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceRequest {
    kind: Kind,
    id: String,
    field: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Incoming,
    Outgoing,
    #[default]
    Both,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct References {
    kind: Kind,
    id: String,
    source: Option<String>,
    #[serde(default)]
    direction: Direction,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Impact {
    kind: Kind,
    id: String,
    source: Option<String>,
    #[serde(default = "default_depth")]
    depth: usize,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Image {
    path: String,
    source: Option<String>,
    #[serde(default)]
    include_content: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImageUses {
    path: String,
    source: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

fn default_depth() -> usize {
    2
}

fn page_limit(limit: Option<usize>) -> AppResult<usize> {
    let limit = limit.unwrap_or(100);
    if !(1..=500).contains(&limit) {
        return Err(external_records::invalid(
            "Expected a limit between 1 and 500",
        ));
    }
    Ok(limit)
}

fn name(collection: Collection) -> &'static str {
    KINDS
        .iter()
        .find(|(_, kind)| *kind == collection)
        .expect("registered physical kind")
        .0
}

fn entity_id(id: &str) -> AppResult<&str> {
    if id.is_empty() {
        return Err(external_records::invalid("Expected a non-empty ID"));
    }
    Ok(id)
}

fn missing(collection: Collection, id: &str) -> AppError {
    AppError::message(
        "entity.not_found",
        format!("Unknown {} ID: {id}", name(collection)),
    )
}

fn source_index(session: &ProjectSession, source: Option<&str>) -> AppResult<Option<usize>> {
    if matches!(source, Some("" | "all")) {
        return Err(external_records::invalid(
            "Expected a single source or effective",
        ));
    }
    external_records::source_index(session, source.unwrap_or("effective"))
}

/// Explains a saved CSV cell or a composed JSON field, retaining missing values and duplicate owners.
pub(crate) fn explain_source(session_id: &str, input: &Value) -> AppResult<Value> {
    let (page, body) = Page::request(input)?;
    let request: SourceRequest = external_records::decode(&body)?;
    page.resolve(sources::explain(
        session_id,
        request.kind.0,
        entity_id(&request.id)?,
        &request.field,
        &body,
        &page,
    ))
}

/// One caller owns one replaceable index of the current saved project.
#[derive(Default)]
pub(crate) struct ReferenceIndex(Option<Indexed>);

impl ReferenceIndex {
    /// Resolves incoming physical uses and outgoing dependencies for a record and its paired definition.
    pub(crate) fn find(&mut self, session_id: &str, input: &Value) -> AppResult<Value> {
        let query: References = external_records::decode(input)?;
        let limit = page_limit(query.limit)?;
        let page = Page::new(query.cursor.as_deref())?;
        let (graph, version) = page.resolve(self.read(
            session_id,
            query.kind.0,
            entity_id(&query.id)?,
            query.source.as_deref(),
            input,
            "references_find",
        ))?;
        graph.find(&query.direction, limit, &page, &version)
    }

    /// Follows reverse dependencies by shortest distance, bounding results and reporting omissions.
    pub(crate) fn impact(&mut self, session_id: &str, input: &Value) -> AppResult<Value> {
        let query: Impact = external_records::decode(input)?;
        let limit = page_limit(query.limit)?;
        if !(1..=8).contains(&query.depth) {
            return Err(external_records::invalid(
                "Expected a depth between 1 and 8",
            ));
        }
        let page = Page::new(query.cursor.as_deref())?;
        let (graph, version) = page.resolve(self.read(
            session_id,
            query.kind.0,
            entity_id(&query.id)?,
            query.source.as_deref(),
            input,
            "references_impact",
        ))?;
        graph.impact(query.depth, limit, &page, &version)
    }
}

/// Reads image metadata and optional bounded content through the authorized session.
pub(crate) fn inspect_asset(session_id: &str, input: &Value) -> AppResult<Value> {
    let request: Image = external_records::decode(input)?;
    assets::inspect(
        session_id,
        &request.path,
        request.source.as_deref(),
        request.include_content,
    )
}

/// Lists saved image fields resolving to the requested source or still missing at that relative path.
pub(crate) fn asset_references(session_id: &str, input: &Value) -> AppResult<Value> {
    let query: ImageUses = external_records::decode(input)?;
    assets::references(
        session_id,
        &query.path,
        query.source.as_deref(),
        page_limit(query.limit)?,
        &Page::new(query.cursor.as_deref())?,
        input,
    )
}
