use super::super::external_records::page::{self, Page};
use super::super::external_records::{self, KINDS};
use super::{fields, name, source_index};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::{self, ResourceOwnerKind, ResourceRef, ResourceSource};
use crate::services::project::model::ProjectSession;
use crate::services::project::resources::{self, SpriteReadBatch, resource_identity, sprites};
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use image::{ImageFormat, ImageReader};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Cursor, ErrorKind};
use std::path::{Path, PathBuf};

const CONTENT_LIMIT: usize = 1024 * 1024;

fn image_path(input: &str) -> AppResult<(String, &'static str)> {
    let path = input.replace('\\', "/");
    io::validate_safe_relative_path(Path::new(&path), "image")?;
    if path.split('/').any(io::invalid_windows_name) {
        return Err(external_records::invalid("Expected a relative image path"));
    }
    let mime = Path::new(&path)
        .extension()
        .and_then(|ext| ext.to_str())
        .and_then(sprites::image_mime_type)
        .ok_or_else(|| external_records::invalid("Expected a supported image extension"))?;
    Ok((path, mime))
}

struct Candidate {
    layer: usize,
    absolute: PathBuf,
    source: Value,
    resource: ResourceRef,
}

fn candidate(session: &ProjectSession, index: usize, path: &str) -> AppResult<Option<Candidate>> {
    let (root, origin, kind, mod_id) = match index {
        0 => (
            PathBuf::from(&session.manifest.mod_root),
            ResourceSource::Mod,
            "local",
            external_records::mod_id(session),
        ),
        usize::MAX => {
            let game = session
                .manifest
                .starsector_root
                .as_deref()
                .expect("registered Core source");
            (core::core_dir(game)?, ResourceSource::Core, "core", None)
        }
        _ => {
            let view = &session.references[index - 1];
            (
                PathBuf::from(&view.identity.mod_root),
                ResourceSource::Reference,
                "reference",
                external_records::mod_id(&view.session),
            )
        }
    };
    let boundary = FsRootBoundary::new(&root, "image source")?;
    let absolute = boundary.resolve_relative(path, "image")?;
    match fs::metadata(&absolute) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => {
            return Err(
                AppError::message("resource.not_file", "Expected an image file").at_path(&absolute),
            );
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(AppError::from(error).at_path(&absolute)),
    }
    let relative = io::forward_slash_relative_path(boundary.root(), &absolute);
    let mut resource = resources::resource_ref(
        origin,
        &relative,
        ResourceOwnerKind::Texture,
        &relative,
        "texture",
    );
    if origin == ResourceSource::Reference {
        resource_identity::apply_reference_origin(
            &mut resource,
            &session.references[index - 1].identity,
        );
    }
    Ok(Some(Candidate {
        layer: index,
        absolute,
        source: json!({"kind":kind,"modId":mod_id,"path":relative}),
        resource,
    }))
}

fn indices(session: &ProjectSession) -> impl Iterator<Item = usize> {
    (0..=session.references.len()).chain(session.manifest.core_available.then_some(usize::MAX))
}

fn absent(path: &str) -> Value {
    json!({"path":path,"found":false,"source":null,"diagnostic":{"code":"resource.missing","path":path}})
}

fn dimensions(bytes: &[u8], mime: &str) -> Result<(u32, u32), String> {
    let format = ImageFormat::from_mime_type(mime).expect("supported sprite type");
    if format == ImageFormat::Gif {
        // Both GIF versions store the canvas size in the logical screen
        // descriptor following the six-byte signature and version.
        if bytes.len() < 13 || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
            return Err("Invalid GIF logical screen descriptor".into());
        }
        let width = u16::from_le_bytes([bytes[6], bytes[7]]);
        let height = u16::from_le_bytes([bytes[8], bytes[9]]);
        if width == 0 || height == 0 {
            return Err("Empty GIF canvas".into());
        }
        return Ok((width.into(), height.into()));
    }
    ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|error| error.to_string())
}

pub(super) fn inspect(
    session_id: &str,
    input: &str,
    source: Option<&str>,
    include_content: bool,
) -> AppResult<Value> {
    let (path, mime) = image_path(input)?;
    let handle = session_handle(session_id)?;
    let session = lock_ready_session(&handle)?;
    let selected = source_index(&session, source)?;
    let mut found = None;
    for index in indices(&session) {
        if selected.is_none_or(|layer| layer == index)
            && let Some(image) = candidate(&session, index, &path)?
        {
            found = Some(image);
            break;
        }
    }
    let Some(image) = found else {
        return Ok(absent(&path));
    };
    let revision = session.reference_revision;
    drop(session);

    // The media service can fall back when an image vanishes. Never attribute
    // those bytes to a previously selected layer or a superseded reference view.
    let mut batch = SpriteReadBatch::new(session_id)?;
    let changed = || {
        AppError::message(
            "reference.changed",
            "The image source changed during inspection",
        )
    };
    if batch.revision != revision {
        return Err(changed());
    }
    let key = resources::media_resource_key(revision, &image.resource);
    let data = batch.data_url(&image.resource, &key)?.ok_or_else(changed)?;
    if !io::same_physical_path(&data.path, &image.absolute) {
        return Err(changed());
    }
    let (_, encoded) = data
        .url
        .split_once(',')
        .expect("media service Base64 payload");
    let bytes = STANDARD.decode(encoded)?;
    let mut result = json!({"path":image.resource.rel_path,"source":image.source,"found":true,
        "mimeType":mime,"bytes":bytes.len(),"fingerprint":io::fingerprint(&bytes)});
    match dimensions(&bytes, mime) {
        Ok((width, height)) => {
            result["width"] = json!(width);
            result["height"] = json!(height);
            if include_content {
                if bytes.len() <= CONTENT_LIMIT {
                    result["contentBase64"] = json!(encoded);
                } else {
                    result["diagnostic"] = json!({
                        "code":"resource.content_too_large","path":image.resource.rel_path,
                        "message":format!("图片为 {} 字节，内容读取上限为 {CONTENT_LIMIT} 字节。",bytes.len()),
                        "bytes":bytes.len(),"maxBytes":CONTENT_LIMIT
                    });
                }
            }
        }
        Err(message) => {
            result["diagnostic"] = json!({"code":"resource.invalid_image","message":message,"path":image.resource.rel_path});
        }
    }
    Ok(result)
}

pub(super) fn references(
    session_id: &str,
    input: &str,
    source: Option<&str>,
    limit: usize,
    page: &Page<'_>,
    request: &Value,
) -> AppResult<Value> {
    let (path, _) = image_path(input)?;
    let handle = session_handle(session_id)?;
    let mut session = lock_ready_session(&handle)?;
    let selected = page.resolve(source_index(&session, source))?;
    let mut available = Vec::new();
    for index in indices(&session) {
        if let Some(image) = candidate(&session, index, &path)? {
            available.push(image);
        }
    }
    let selected_image = available
        .iter()
        .find(|image| selected.is_none_or(|index| image.layer == index));
    let mut result = if let Some(image) = selected_image {
        json!({"path":image.resource.rel_path,"found":true,"source":image.source})
    } else {
        absent(&path)
    };
    let requested = models::windows_path_case(&path);
    let canonical = selected_image.map(|image| models::windows_path_case(&image.resource.rel_path));
    let mut core = BTreeSet::new();
    let mut total = 0;
    let mut references = Vec::new();
    for &(_, kind) in KINDS {
        if !fields::has_images(kind) {
            continue;
        }
        external_records::visit(&mut session, kind, "all", None, |origin, row| {
            page::record_core_path(&mut core, origin, &row);
            // Core is isolated. Reference-authored images prefer the author's own
            // root before the ordinary local, ordered-reference and Core fallback.
            let resolved = available
                .iter()
                .find(|image| image.layer == origin.index)
                .or_else(|| {
                    if origin.index == usize::MAX {
                        None
                    } else {
                        available.first()
                    }
                });
            if selected_image.map(|image| image.layer) != resolved.map(|image| image.layer)
                || (resolved.is_none() && selected.is_some_and(|index| index != origin.index))
            {
                return;
            }
            fields::image_fields(kind, &row, |field, value| {
                let key = models::windows_path_case(&value.replace('\\', "/"));
                if key != requested && Some(&key) != canonical.as_ref() {
                    return;
                }
                if page.includes(total, limit) {
                    references.push(json!({"author":{"kind":name(kind),"id":row.id,"source":origin.source(&row)},
                        "field":field,"path":value,"missing":resolved.is_none()}));
                }
                total += 1;
            });
        })?;
    }
    result["references"] = Value::Array(references);
    result["total"] = json!(total);
    let mut version = page::version(&session, None, request, "asset_references", core)?;
    drop(session);
    for image in &available {
        version.bind((image.layer, &image.source))?;
    }
    result["coverage"] = json!({"saved":true,"imageFields":true,"java":false,"generatedFrames":false,"missionDescriptors":false});
    page.rows(&version, total, result, &["references"])
}
