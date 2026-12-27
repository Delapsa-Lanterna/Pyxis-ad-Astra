//! Continuations bind the operation, canonical arguments, accepted sources and exact position.
use super::super::entity_records::{Collection, PhysicalRecord};
use super::{Origin, invalid, mod_id};
use crate::errors::{AppError, AppResult};
use crate::models::FileVersion;
use crate::services::project::model::{self, MISSION_LIST_REL_PATH, ProjectSession};
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core;
use hex::encode;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::{iter, mem};

const MAX_BYTES: usize = 256 * 1024;

fn stale() -> AppError {
    AppError::message("entity.stale_cursor", "The query or its sources changed")
}

pub(crate) fn session_scope(session_id: &str) -> AppResult<String> {
    let handle = session_handle(session_id)?;
    let session = lock_ready_session(&handle)?;
    scope(&session, None)
}

// Hold the accepted version maps until pagination is known. A small single page
// needs neither a full map scan nor a second serialization of Core records.
pub(in crate::services::project::query) struct Version {
    digest: Sha256,
    table: Option<&'static str>,
    layers: Vec<Arc<BTreeMap<String, FileVersion>>>,
    game: Option<String>,
    core: BTreeSet<String>,
}

impl Version {
    fn capture(
        session: &ProjectSession,
        collection: Option<Collection>,
        mut digest: Sha256,
        core: BTreeSet<String>,
    ) -> AppResult<Self> {
        let table = match collection {
            Some(Collection::Table(table)) => Some(model::csv_table_spec(table).rel_path),
            Some(Collection::Missions) => Some(MISSION_LIST_REL_PATH),
            _ => None,
        };
        // CLI continuations reopen the project. Keep the project position and ordered
        // roots, excluding transient session IDs and row keys.
        digest.update(serde_json::to_vec(&(
            session.reference_revision,
            &session.manifest.starsector_root,
            session
                .preceding_references()?
                .map(|reference| &reference.identity.mod_root)
                .collect::<Vec<_>>(),
        ))?);
        let mut layers = Vec::new();
        for layer in iter::once(session).chain(session.references.iter().map(|view| &view.session))
        {
            digest.update(serde_json::to_vec(&(
                &layer.manifest.mod_root,
                mod_id(layer),
            ))?);
            layers.push(layer.source_versions.clone());
        }
        Ok(Self {
            digest,
            table,
            layers,
            game: session.manifest.starsector_root.clone(),
            core,
        })
    }

    pub fn bind(&mut self, value: impl Serialize) -> AppResult<()> {
        self.digest.update(serde_json::to_vec(&value)?);
        Ok(())
    }

    fn digest(&self) -> AppResult<Sha256> {
        let mut version = self.digest.clone();
        for layer in &self.layers {
            if let Some(path) = self.table {
                version.update(serde_json::to_vec(&layer.get(path))?);
            } else {
                for (name, file) in layer.iter() {
                    version.update(serde_json::to_vec(&(name, &file.fingerprint))?);
                }
            }
        }
        if !self.core.is_empty() {
            let game = self.game.as_deref().expect("Core records have a game root");
            for file in core::accepted_core_versions(game, &self.core)? {
                version.update(serde_json::to_vec(&file)?);
            }
        }
        Ok(version)
    }
}

pub(in crate::services::project::query) fn scope(
    session: &ProjectSession,
    selection: Option<(Collection, BTreeSet<String>)>,
) -> AppResult<String> {
    let (collection, core) = selection.unzip();
    let version = Version::capture(session, collection, Sha256::new(), core.unwrap_or_default())?;
    Ok(encode(version.digest()?.finalize()))
}

pub(in crate::services::project::query) fn record_core_path(
    paths: &mut BTreeSet<String>,
    origin: Origin<'_>,
    row: &PhysicalRecord<'_>,
) {
    if origin.kind == "core" && !paths.contains(row.path) {
        paths.insert(row.path.to_owned());
    }
}

pub(in crate::services::project::query) fn version(
    session: &ProjectSession,
    collection: Option<Collection>,
    input: &Value,
    operation: &str,
    core: BTreeSet<String>,
) -> AppResult<Version> {
    Version::capture(session, collection, tag(operation, input, ())?, core)
}

fn tag(operation: &str, input: &Value, scope: impl Serialize) -> AppResult<Sha256> {
    let mut query = input.clone();
    query
        .as_object_mut()
        .expect("decoded object")
        .remove("cursor");
    query.sort_all_objects();
    Ok(Sha256::new().chain_update(serde_json::to_vec(&(operation, query, scope))?))
}

// Low bits count complete rows. High bits address UTF-8 bytes in a single oversized payload.
// Ordinary row cursors keep the decimal row number as their prefix.
fn token(version: &Sha256, row: usize, byte: usize) -> String {
    let position = ((byte as u128) << 64) | row as u128;
    let digest = version
        .clone()
        .chain_update(position.to_le_bytes())
        .finalize();
    format!("{position}.{}", encode(digest))
}

pub(in crate::services::project::query) struct Page<'a> {
    cursor: Option<&'a str>,
    pub offset: usize,
    byte: usize,
}

impl<'a> Page<'a> {
    pub fn new(cursor: Option<&'a str>) -> AppResult<Self> {
        let (offset, byte) = if let Some(cursor) = cursor {
            let encoded = cursor
                .split_once('.')
                .filter(|(position, hash)| {
                    !position.starts_with('0')
                        && position.bytes().all(|b| b.is_ascii_digit())
                        && hash.len() == 64
                        && hash
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
                .and_then(|(position, _)| position.parse::<u128>().ok())
                .ok_or_else(|| invalid("Malformed cursor"))?;
            let row = usize::try_from(encoded as u64).map_err(|_| invalid("Malformed cursor"))?;
            let byte = usize::try_from(encoded >> 64).map_err(|_| invalid("Malformed cursor"))?;
            (row, byte)
        } else {
            (0, 0)
        };
        Ok(Self {
            cursor,
            offset,
            byte,
        })
    }

    /// Strip only the top-level continuation. Nested requests keep their original schema.
    pub fn request(input: &'a Value) -> AppResult<(Self, Cow<'a, Value>)> {
        let cursor = input
            .get("cursor")
            .map(|v| v.as_str().ok_or_else(|| invalid("Malformed cursor")))
            .transpose()?;
        let page = Self::new(cursor)?;
        let mut body = Cow::Borrowed(input);
        if cursor.is_some() {
            body.to_mut()
                .as_object_mut()
                .expect("named cursor")
                .remove("cursor");
        }
        Ok((page, body))
    }

    pub fn document<T: Serialize>(
        &self,
        operation: &str,
        input: &Value,
        scope: impl FnOnce() -> AppResult<T>,
        result: Value,
    ) -> AppResult<Value> {
        let text = serde_json::to_string(&result)?;
        if self.cursor.is_none() && text.len() <= MAX_BYTES {
            return Ok(result);
        }
        let version = tag(operation, input, scope()?)?.chain_update(text.as_bytes());
        self.verify(&version, 1)?;
        self.chunk(&version, &text, None, result["truncated"] == true)
    }

    /// A continuation cannot resolve its original target if the selected source
    /// disappeared or stopped being unique. Preserve all access and I/O errors.
    pub fn resolve<T>(&self, result: AppResult<T>) -> AppResult<T> {
        match result {
            Err(error)
                if self.cursor.is_some()
                    && matches!(
                        error.code(),
                        "entity.not_found"
                            | "entity.ambiguous_id"
                            | "entity.source_unavailable"
                            | "entity.ambiguous_source"
                            | "variant.not_found"
                    ) =>
            {
                Err(stale())
            }
            other => other,
        }
    }

    pub fn includes(&self, index: usize, limit: usize) -> bool {
        index >= self.offset && index < self.offset.saturating_add(limit)
    }

    fn finish(
        &self,
        version: &Version,
        total: usize,
        count: usize,
        mut result: Value,
    ) -> AppResult<Value> {
        let end = self.offset.saturating_add(count);
        let more = end < total;
        let truncated = result["truncated"] == true || more;
        if more || self.offset != 0 || result.get("total").is_some() {
            result["nextCursor"] = Value::Null;
            result["truncated"] = json!(truncated);
        }
        if !more && self.cursor.is_none() && serde_json::to_vec(&result)?.len() <= MAX_BYTES {
            return Ok(result);
        }
        let version = version.digest()?;
        if self.byte == 0 {
            self.verify(&version, total)?;
        }
        let next = more.then(|| token(&version, end, 0));
        if more {
            result["nextCursor"] = json!(next);
        }
        let text = serde_json::to_string(&result)?;
        if text.len() <= MAX_BYTES {
            return if self.byte == 0 {
                Ok(result)
            } else {
                Err(stale())
            };
        }
        // A partial page must retain exactly the same serialized bytes, even if its
        // physical row keys were regenerated while reopening the project.
        let chunk_version = version.chain_update(text.as_bytes());
        if self.byte != 0 {
            self.verify(&chunk_version, total)?;
        }
        self.chunk(&chunk_version, &text, next, truncated)
    }

    // Reserve the longest possible continuation before adding complete records.
    fn room() -> AppResult<usize> {
        let footer =
            json!({"nextCursor":token(&Sha256::new(),usize::MAX,usize::MAX),"truncated":false});
        Ok(MAX_BYTES - serde_json::to_vec(&footer)?.len())
    }

    /// Arrays belong to one ordered stream. Their candidate windows already start at offset.
    pub fn rows(
        &self,
        version: &Version,
        total: usize,
        mut result: Value,
        keys: &[&str],
    ) -> AppResult<Value> {
        let mut windows = Vec::new();
        for &key in keys {
            let items = result[key].as_array_mut().expect("array projection");
            windows.push((key, mem::take(items)));
        }
        let mut remaining = Self::room()?.saturating_sub(serde_json::to_vec(&result)?.len());
        let mut count = 0;
        'arrays: for (key, items) in windows {
            let output = result[key].as_array_mut().expect("array projection");
            for item in items {
                let bytes = serde_json::to_vec(&item)?.len() + usize::from(!output.is_empty());
                if count > 0 && bytes > remaining {
                    break 'arrays;
                }
                remaining = remaining.saturating_sub(bytes);
                output.push(item);
                count += 1;
            }
        }
        self.finish(version, total, count, result)
    }

    /// Each compared field contributes to both records and may also add a difference.
    pub fn fields(
        &self,
        version: &Version,
        total: usize,
        render: impl Fn(usize) -> Value,
    ) -> AppResult<Value> {
        let room = Self::room()?;
        let mut count = total.saturating_sub(self.offset).min(500);
        loop {
            let result = render(count);
            if count <= 1 || serde_json::to_vec(&result)?.len() <= room {
                return self.finish(version, total, count, result);
            }
            count = count.div_ceil(2);
        }
    }

    fn verify(&self, version: &Sha256, total: usize) -> AppResult<()> {
        if self.cursor.is_some_and(|cursor| {
            self.offset >= total.max(1) || cursor != token(version, self.offset, self.byte)
        }) {
            return Err(stale());
        }
        Ok(())
    }

    fn chunk(
        &self,
        version: &Sha256,
        payload: &str,
        next: Option<String>,
        truncated: bool,
    ) -> AppResult<Value> {
        let remaining = payload
            .get(self.byte..)
            .filter(|s| !s.is_empty())
            .ok_or_else(stale)?;
        let mut response = json!({
            "chunk":{"encoding":"json","offsetBytes":self.byte,"totalBytes":payload.len(),"text":""},
            "message":"按 offsetBytes 顺序拼接 chunk.text，累计至 totalBytes 个 UTF-8 字节后解析为一页 JSON。沿用原请求和 nextCursor 读取后续内容。",
            "truncated":false, "nextCursor":token(version, self.offset, payload.len())
        });
        // JSON already escaped all control characters. Only string delimiters and
        // backslashes need a second escape inside the chunk envelope.
        let mut budget = MAX_BYTES - serde_json::to_vec(&response)?.len();
        let bytes = remaining
            .bytes()
            .take_while(|b| {
                let cost = 1 + usize::from(matches!(b, b'"' | b'\\'));
                if cost > budget {
                    return false;
                }
                budget -= cost;
                true
            })
            .count();
        let bytes = remaining.floor_char_boundary(bytes);
        response["chunk"]["text"] = Value::from(&remaining[..bytes]);
        let more = bytes < remaining.len();
        response["truncated"] = Value::from(more || truncated);
        response["nextCursor"] = if more {
            Value::from(token(version, self.offset, self.byte + bytes))
        } else {
            next.map_or(Value::Null, Value::String)
        };
        Ok(response)
    }
}

/// Keeps a small response unchanged. A single large document can be reconstructed exactly.
pub(crate) fn document<T: Serialize>(
    operation: &str,
    input: &Value,
    scope: impl FnOnce() -> AppResult<T>,
    result: Value,
) -> AppResult<Value> {
    let (page, body) = Page::request(input)?;
    page.document(operation, &body, scope, result)
}
