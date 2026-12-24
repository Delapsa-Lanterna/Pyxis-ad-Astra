use super::super::resources::SpriteReadBatch;
use super::super::resources::entity_references::{
    faction_resource_refs, mission_resource_refs, projectile_resource_refs, ship_resource_refs,
    weapon_animation_resource_refs, weapon_resource_refs,
};
use super::super::session::{lock_ready_session, session_handle};
use crate::domain::json_composition as domain_json_composition;
use crate::errors::AppResult;
use crate::models::{
    DraftResourceEntityKind, EngineRenderAssets, EntityKind, ResourceDataUrlBatchEntry,
    ResourceDataUrlBatchResult, ResourceOwnerKind, ResourceRef, ResourceSource,
};
use crate::services::project::query::json_layers::json_composition;
use crate::services::project::resources;
use crate::services::project::resources::entity_references::apply_resource_origins;
use crate::services::project::resources::resource_ref;
use crate::services::project::sources::engine_styles;
use crate::services::project::sources::engine_styles::ENGINE_STYLES_PATH;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::iter;
use std::path::Path;

pub fn query_engine_render_assets(
    session_id: &str,
    inline_styles: &[Value],
) -> AppResult<EngineRenderAssets> {
    let handle = session_handle(session_id)?;
    let mut result = EngineRenderAssets {
        styles: BTreeMap::new(),
        versions: Vec::new(),
        resources: BTreeMap::new(),
    };
    let session = lock_ready_session(&handle)?;
    let composition = json_composition(&session, ENGINE_STYLES_PATH)?;
    let (local, version) =
        engine_styles::read_engine_styles(Path::new(&session.manifest.mod_root))?;
    let effective =
        domain_json_composition::compose_game_json(&composition, &serde_json::to_value(local)?)?;
    result.styles = serde_json::from_value(effective)?;
    result.versions = composition
        .layers
        .into_iter()
        .map(|layer| layer.version)
        .chain(iter::once(version))
        .collect();
    drop(session);
    let mut paths = BTreeSet::new();
    for style in result.styles.values().chain(inline_styles) {
        for field in ["glowSprite", "glowOutline"] {
            if let Some(path) = style
                .get(field)
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
            {
                paths.insert(path.to_string());
            }
        }
    }
    for (_, path) in [
        ("engineGlow", "graphics/fx/engineglow32.png"),
        ("engineFlame", "graphics/fx/engineflame32.png"),
        ("engineHitGlow", "graphics/fx/hit_glow.png"),
    ] {
        paths.insert(path.into());
    }
    for path in paths {
        result.resources.insert(
            path.clone(),
            resource_ref(
                ResourceSource::Mod,
                &path,
                ResourceOwnerKind::Ship,
                "engines",
                &path,
            ),
        );
    }
    drop(lock_ready_session(&handle)?);
    Ok(result)
}

pub fn query_resource_data_urls(
    session_id: &str,
    resources: Vec<ResourceRef>,
) -> AppResult<ResourceDataUrlBatchResult> {
    let mut batch = SpriteReadBatch::new(session_id)?;
    let mut entries = Vec::with_capacity(resources.len());
    let mut outcomes = BTreeMap::new();
    for resource in resources {
        let key = resources::media_resource_key(batch.revision, &resource);
        let (data_url, resolved_path, media_fingerprint, error) = outcomes
            .entry(key)
            .or_insert_with_key(|key| match batch.data_url(&resource, key) {
                Ok(Some(data)) => (
                    Some(data.url),
                    Some(data.path.to_string_lossy().into_owned()),
                    data.fingerprint,
                    None,
                ),
                Ok(None) => (None, None, None, None),
                Err(error) => (None, None, None, Some(error.diagnostic())),
            })
            .clone();
        entries.push(ResourceDataUrlBatchEntry {
            reference: resource.reference,
            key: resource.key,
            source: resource.source,
            rel_path: resource.rel_path,
            owner_kind: resource.owner_kind,
            owner_id: resource.owner_id,
            data_url,
            media_fingerprint,
            resolved_path,
            error,
        });
    }
    Ok(ResourceDataUrlBatchResult { entries })
}

pub fn query_draft_resources(
    session_id: &str,
    kind: DraftResourceEntityKind,
    id: &str,
    draft: &Value,
    weapon_animation_frames: bool,
) -> AppResult<BTreeMap<String, ResourceRef>> {
    let handle = session_handle(session_id)?;
    let session = lock_ready_session(&handle)?;
    let mut resources = match kind {
        DraftResourceEntityKind::Ship => ship_resource_refs(id, draft),
        DraftResourceEntityKind::Weapon if weapon_animation_frames => {
            weapon_animation_resource_refs(id, draft)
        }
        DraftResourceEntityKind::Weapon => weapon_resource_refs(id, draft),
        DraftResourceEntityKind::Faction => faction_resource_refs(id, draft),
        DraftResourceEntityKind::Mission => mission_resource_refs(id, draft),
        DraftResourceEntityKind::Projectile => projectile_resource_refs(id, draft),
        DraftResourceEntityKind::System => BTreeMap::new(),
    };
    let entity_kind = match kind {
        DraftResourceEntityKind::Ship => Some(EntityKind::Ship),
        DraftResourceEntityKind::Weapon => Some(EntityKind::Weapon),
        DraftResourceEntityKind::Faction => Some(EntityKind::Faction),
        DraftResourceEntityKind::Projectile => Some(EntityKind::Projectile),
        _ => None,
    };
    if let Some(record) = entity_kind
        .and_then(|kind| session.spec_records(kind))
        .and_then(|records| records.get(id))
    {
        let sources = json_composition(&session, &record.location.rel_path)?;
        let effective = domain_json_composition::compose_game_json(&sources, &record.data)?;
        let mut local = record.data.clone();
        for (key, value) in draft.as_object().expect("resource draft object") {
            if effective.get(key) != Some(value) {
                local[key] = value.clone();
            }
        }
        apply_resource_origins(&mut resources, &local, &sources);
    } else if weapon_animation_frames
        && kind == DraftResourceEntityKind::Weapon
        && let Some(record) = session.reference_spec(EntityKind::Weapon, id)
    {
        for (key, resource) in &mut resources {
            let field = key.split('[').next().expect("weapon sprite field");
            if record.data[field] == draft[field] {
                resource.source = record.location.source;
                resource.reference = record.location.reference.as_deref().cloned();
            }
        }
    }
    Ok(resources)
}

#[cfg(test)]
mod tests {
    use crate::services::project_sync::release_project_session;

    #[cfg(test)]
    use crate::io;
    #[cfg(test)]
    use crate::models::EntityKind;
    #[cfg(test)]
    use crate::services::project::performance::PerformanceTrace;
    #[cfg(test)]
    use crate::services::project::resources::media_cache as media;
    #[cfg(test)]
    use crate::services::project::test_support;
    use base64::Engine as _;
    #[cfg(test)]
    use std::fs;

    use super::super::super::resources::media_resource_key;
    use super::super::super::resources::sprites::sprite_read_count;
    use super::super::super::session::open_project_session_traced;
    use super::*;
    use crate::models::{ResourceOwnerKind, ResourceRef, ResourceSource};
    use crate::services::performance_monitor;
    use crate::services::project::resources::media_cache::cached_sprite_media_contains;
    use crate::services::project::test_support::project_workspace;
    use crate::test_support::{TestWorkspace, isolated_test};
    use base64::engine::general_purpose::STANDARD;
    use std::sync::Arc;

    #[test]
    fn media_batch_preserves_successes_and_reports_each_failed_identity() {
        let root = project_workspace("partial_media_batch");
        fs::create_dir_all(root.join("graphics")).unwrap();
        fs::write(root.join("graphics/icon.png"), [1, 2, 3]).unwrap();
        let manifest =
            open_project_session_traced(&root, None, &mut PerformanceTrace::new("media.batch"))
                .unwrap();
        let resources: Vec<_> = (0..10)
            .map(|index| ResourceRef {
                reference: None,
                source: if index == 9 {
                    ResourceSource::Reference
                } else {
                    ResourceSource::Mod
                },
                rel_path: "graphics/icon.png".into(),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: format!("fixture_{index}"),
                key: "icon".into(),
            })
            .collect();
        let result = query_resource_data_urls(&manifest.session_id, resources.clone()).unwrap();
        assert_eq!(result.entries.len(), 10);
        for (index, entry) in result.entries.iter().enumerate() {
            assert_eq!(entry.owner_id, resources[index].owner_id);
            assert_eq!(entry.data_url.is_some(), index != 9);
            assert_eq!(entry.error.is_some(), index == 9);
        }
        assert_eq!(
            result.entries[9].error.as_ref().unwrap().code,
            "reference.unavailable"
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn engine_assets_merge_sources_and_keep_images_independent_of_styles() {
        let root = project_workspace("engine_assets");
        let local = root.join("mod");
        let game = root.join("game");
        let core = game.join("starsector-core");
        for path in [&local, &core] {
            fs::create_dir_all(path.join("data/config")).unwrap();
        }
        let path = local.join("data/config/engine_styles.json");
        fs::write(
            core.join("data/config/engine_styles.json"),
            r#"{"A":{"engineColor":[1,2,3],"glowSizeMult":2,"nested":{"a":1}},"B":{"engineColor":[4,5,6]}}"#,
        )
        .unwrap();
        fs::write(&path, r#"{"A":{"engineColor":[7,8,9],"nested":{"b":2}}}"#).unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&local, Some(&game), &mut trace).unwrap();
        let assets = query_engine_render_assets(
            &manifest.session_id,
            &[serde_json::json!({"glowSprite":"graphics/custom.png"})],
        )
        .unwrap();
        assert_eq!(assets.styles["A"]["glowSizeMult"], 2);
        assert_eq!(
            assets.styles["A"]["nested"],
            serde_json::json!({"a":1,"b":2})
        );
        assert_eq!(
            assets.resources["graphics/custom.png"].rel_path,
            "graphics/custom.png"
        );
        assert_eq!(
            assets.styles["A"]["engineColor"],
            serde_json::json!([1, 2, 3, 7, 8, 9])
        );
        assert_eq!(
            assets.styles["B"]["engineColor"],
            serde_json::json!([4, 5, 6])
        );
        assert_eq!(assets.versions[1], io::file_version(&path).unwrap());
        fs::remove_file(&path).unwrap();
        fs::remove_file(core.join("data/config/engine_styles.json")).unwrap();
        let empty = query_engine_render_assets(&manifest.session_id, &[]).unwrap();
        assert!(empty.styles.is_empty());
        assert_eq!(empty.resources.len(), 3);
        assert!(
            empty
                .resources
                .values()
                .all(|resource| resource.source == ResourceSource::Mod)
        );
        fs::create_dir_all(local.join("graphics/fx")).unwrap();
        fs::write(local.join("graphics/fx/engineglow32.png"), [1, 2, 3]).unwrap();
        assert!(
            query_resource_data_urls(
                &manifest.session_id,
                vec![empty.resources["graphics/fx/engineglow32.png"].clone()]
            )
            .unwrap()
            .entries[0]
                .data_url
                .is_some()
        );
        fs::write(&path, "[]").unwrap();
        assert_eq!(
            query_engine_render_assets(&manifest.session_id, &[])
                .unwrap_err()
                .code(),
            "parse.json_syntax"
        );
        release_project_session(&manifest.session_id).unwrap();
        assert!(query_engine_render_assets(&manifest.session_id, &[]).is_err());
        root.close().unwrap();
    }

    fn general_purpose_base64(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }

    #[test]
    fn batch_resource_query_keeps_order_and_uses_empty_for_missing() {
        let root = project_workspace("batch_resource_query");
        fs::create_dir_all(root.join("graphics/ships")).unwrap();
        fs::write(root.join("graphics/ships/ship.png"), [137, 80, 78, 71]).unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let result = query_resource_data_urls(
            &manifest.session_id,
            vec![
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: "graphics/ships/ship.png".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "ship".to_string(),
                    key: "ship".to_string(),
                },
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: "graphics/ships/missing.png".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "missing".to_string(),
                    key: "missing".to_string(),
                },
            ],
        )
        .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert_eq!(result.entries.len(), 2);
        assert_eq!(result.entries[0].key, "ship");
        assert_eq!(result.entries[0].owner_kind, ResourceOwnerKind::Ship);
        assert_eq!(result.entries[0].owner_id, "ship");
        assert!(result.entries[0].data_url.is_some());
        assert_eq!(result.entries[1].key, "missing");
        assert_eq!(result.entries[1].owner_kind, ResourceOwnerKind::Ship);
        assert_eq!(result.entries[1].owner_id, "missing");
        assert!(result.entries[1].data_url.is_none());
        root.close().unwrap();
    }

    #[test]
    fn batch_resource_query_reads_shared_physical_media_once() {
        if isolated_test() {
            return;
        }
        performance_monitor::initialize(false, media::media_cache_usage);
        check_shared_media(false);
    }

    #[test]
    #[cfg(feature = "performance-monitor")]
    fn batch_resource_query_reports_shared_identity_only_while_monitored() {
        if isolated_test() {
            return;
        }
        performance_monitor::initialize(true, media::media_cache_usage);
        check_shared_media(true);
    }

    fn check_shared_media(monitored: bool) {
        let root = project_workspace("batch_resource_query_physical_key");
        let sprite = root.join("graphics/shared/icon.png");
        fs::create_dir_all(sprite.parent().unwrap()).unwrap();
        fs::write(&sprite, [137, 80, 78, 71]).unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let before = sprite_read_count(&sprite);
        let result = query_resource_data_urls(
            &manifest.session_id,
            vec![
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: " graphics\\shared\\ICON.PNG/ ".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "ship".to_string(),
                    key: "icon".to_string(),
                },
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: "graphics/shared/icon.png".to_string(),
                    owner_kind: ResourceOwnerKind::Weapon,
                    owner_id: "weapon".to_string(),
                    key: "thumbnail".to_string(),
                },
            ],
        )
        .unwrap();

        assert_eq!(sprite_read_count(&sprite) - before, 1);
        assert_eq!(result.entries.len(), 2);
        assert_eq!(result.entries[0].owner_id, "ship");
        assert_eq!(result.entries[1].owner_id, "weapon");
        assert_eq!(result.entries[0].key, "icon");
        assert_eq!(result.entries[1].key, "thumbnail");
        assert_eq!(result.entries[0].owner_kind, ResourceOwnerKind::Ship);
        assert_eq!(result.entries[1].owner_kind, ResourceOwnerKind::Weapon);
        assert!(result.entries[0].data_url.is_some());
        assert_eq!(result.entries[0].data_url, result.entries[1].data_url);
        let shared = result.entries[0].data_url.as_ref().unwrap();
        assert!(Arc::ptr_eq(
            shared,
            result.entries[1].data_url.as_ref().unwrap()
        ));
        let wire = serde_json::to_value(&result).unwrap();
        if monitored {
            let fingerprint = io::fingerprint(shared.as_bytes());
            assert_eq!(wire["entries"][0]["mediaFingerprint"], fingerprint);
            assert_eq!(wire["entries"][1]["mediaFingerprint"], fingerprint);
        } else {
            assert!(wire["entries"][0].get("mediaFingerprint").is_none());
        }
        assert_eq!(
            wire["entries"][0]["dataUrl"].as_str(),
            Some(shared.as_str())
        );
        let expected_path = sprite
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            result.entries[0].resolved_path.as_ref(),
            Some(&expected_path)
        );
        assert_eq!(
            result.entries[1].resolved_path.as_ref(),
            Some(&expected_path)
        );
        let cached = query_resource_data_urls(
            &manifest.session_id,
            vec![ResourceRef {
                reference: result.entries[1].reference.clone(),
                source: result.entries[1].source,
                rel_path: result.entries[1].rel_path.clone(),
                owner_kind: result.entries[1].owner_kind,
                owner_id: "third-owner".into(),
                key: result.entries[1].key.clone(),
            }],
        )
        .unwrap();
        assert_eq!(cached.entries[0].data_url, result.entries[0].data_url);
        assert_eq!(
            cached.entries[0].media_fingerprint,
            result.entries[0].media_fingerprint
        );
        assert!(Arc::ptr_eq(
            shared,
            cached.entries[0].data_url.as_ref().unwrap()
        ));
        assert_eq!(
            cached.entries[0].resolved_path.as_ref(),
            Some(&expected_path)
        );
        assert_eq!(sprite_read_count(&sprite) - before, 1);

        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn batch_resource_query_keeps_mod_and_core_media_separate() {
        let root = project_workspace("batch_resource_query_source_key");
        let mod_sprite = root.join("mods/demo/graphics/shared/icon.png");
        let core_sprite = root.join("starsector-core/graphics/shared/icon.png");
        fs::create_dir_all(mod_sprite.parent().unwrap()).unwrap();
        fs::create_dir_all(core_sprite.parent().unwrap()).unwrap();
        fs::write(&mod_sprite, [1u8, 2, 3]).unwrap();
        fs::write(&core_sprite, [4u8, 5, 6]).unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest =
            open_project_session_traced(&root.join("mods/demo"), Some(&root), &mut trace).unwrap();
        let result = query_resource_data_urls(
            &manifest.session_id,
            vec![
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: "graphics/shared/icon.png".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "mod".to_string(),
                    key: "icon".to_string(),
                },
                ResourceRef {
                    reference: None,
                    source: ResourceSource::Core,
                    rel_path: "graphics/shared/icon.png".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "core".to_string(),
                    key: "icon".to_string(),
                },
            ],
        )
        .unwrap();

        assert_ne!(result.entries[0].data_url, result.entries[1].data_url);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn core_resource_requires_starsector_root() {
        let root = project_workspace("core_resource_without_root");

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let error = query_resource_data_urls(
            &manifest.session_id,
            vec![ResourceRef {
                reference: None,
                source: ResourceSource::Core,
                rel_path: "graphics/ships/ship.png".to_string(),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: "ship".to_string(),
                key: "ship".to_string(),
            }],
        )
        .unwrap()
        .entries[0]
            .error
            .as_ref()
            .unwrap()
            .message
            .clone();

        let _ = release_project_session(&manifest.session_id);
        assert!(error.contains("core resource requires starsector root"));
        root.close().unwrap();
    }

    #[test]
    fn mod_resource_uses_core_fallback_from_session_root() {
        let root = project_workspace("mod_resource_core_fallback");
        let mod_root = root.join("mods/demo");
        fs::create_dir_all(&mod_root).unwrap();
        fs::create_dir_all(root.join("starsector-core/graphics/ships")).unwrap();
        fs::write(
            root.join("starsector-core/graphics/ships/core_ship.png"),
            [137, 80, 78, 71],
        )
        .unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&mod_root, Some(&root), &mut trace).unwrap();
        let result = query_resource_data_urls(
            &manifest.session_id,
            vec![ResourceRef {
                reference: None,
                source: ResourceSource::Mod,
                rel_path: "graphics/ships/core_ship.png".to_string(),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: "ship".to_string(),
                key: "sprite".to_string(),
            }],
        )
        .unwrap();

        let _ = release_project_session(&manifest.session_id);
        assert!(result.entries[0].data_url.is_some());
        root.close().unwrap();
    }

    #[test]
    fn resource_query_rejects_parent_dir_escape() {
        let root = project_workspace("resource_query_parent_escape");

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let error = query_resource_data_urls(
            &manifest.session_id,
            vec![ResourceRef {
                reference: None,
                source: ResourceSource::Mod,
                rel_path: "../outside.png".to_string(),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: "ship".to_string(),
                key: "sprite".to_string(),
            }],
        )
        .unwrap()
        .entries[0]
            .error
            .as_ref()
            .unwrap()
            .message
            .clone();

        let _ = release_project_session(&manifest.session_id);
        assert!(error.contains("sprite path is outside resource root"));
        root.close().unwrap();
    }

    #[test]
    fn resource_query_rejects_mod_link_parent_escape() {
        let (root, outside, _linked) =
            TestWorkspace::directory_link("resource_query_link_escape", "linked").unwrap();
        assert_restricted_resource(root, &outside);
    }

    #[cfg(windows)]
    #[test]
    fn resource_query_rejects_mod_junction() {
        let (root, outside, _) = TestWorkspace::junction("resource_query_junction", "linked");
        assert_restricted_resource(root, &outside);
    }

    fn assert_restricted_resource(root: TestWorkspace, outside: &Path) {
        let root = root.with_cleanup(test_support::release_workspace);
        fs::write(outside.join("outside.png"), [137, 80, 78, 71]).unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let result = query_resource_data_urls(
            &manifest.session_id,
            vec![ResourceRef {
                reference: None,
                source: ResourceSource::Mod,
                rel_path: "linked/outside.png".to_string(),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: "ship".to_string(),
                key: "sprite".to_string(),
            }],
        );

        let _ = release_project_session(&manifest.session_id);
        assert!(result.unwrap().entries[0].error.is_some());
        root.close().unwrap();
    }

    #[test]
    fn media_cache_refreshes_entry_when_file_content_changes() {
        let root = project_workspace("media_cache_refresh");
        let sprite_dir = root.join("graphics/ships");
        fs::create_dir_all(&sprite_dir).unwrap();
        let sprite = sprite_dir.join("demo.png");
        fs::write(&sprite, [1u8]).unwrap();

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let resource = ResourceRef {
            reference: None,
            source: ResourceSource::Mod,
            rel_path: "graphics/ships/demo.png".to_string(),
            owner_kind: ResourceOwnerKind::Ship,
            owner_id: "ship".to_string(),
            key: "ship".to_string(),
        };

        let session_id = manifest.session_id;
        let before = sprite_read_count(&sprite);
        let first = query_resource_data_urls(&session_id, vec![resource.clone()])
            .unwrap()
            .entries[0]
            .data_url
            .clone()
            .unwrap();

        fs::write(&sprite, [7u8, 7, 7]).unwrap();
        let second = query_resource_data_urls(&session_id, vec![resource])
            .unwrap()
            .entries[0]
            .data_url
            .clone()
            .unwrap();
        assert_eq!(sprite_read_count(&sprite) - before, 2);
        let repeat = ResourceRef {
            reference: None,
            source: ResourceSource::Mod,
            rel_path: "graphics/ships/demo.png".into(),
            owner_kind: ResourceOwnerKind::Ship,
            owner_id: "repeat".into(),
            key: "sprite".into(),
        };
        query_resource_data_urls(&session_id, vec![repeat]).unwrap();
        assert_eq!(sprite_read_count(&sprite) - before, 2);

        release_project_session(&session_id).unwrap();
        assert_ne!(first, second);
        assert!(first.ends_with(&general_purpose_base64(&[1u8])));
        assert!(second.ends_with(&general_purpose_base64(&[7u8, 7, 7])));
        root.close().unwrap();
    }

    #[test]
    fn media_cache_evicts_oldest_beyond_capacity() {
        let root = project_workspace("media_cache_eviction");
        let count = media::media_capacity_for_test() + 3;
        let sprite_dir = root.join("graphics/ships");
        fs::create_dir_all(&sprite_dir).unwrap();
        let mut resources = Vec::new();
        for index in 0..count {
            let name = format!("p{index:04}.png");
            fs::write(sprite_dir.join(&name), [index as u8]).unwrap();
            resources.push(ResourceRef {
                reference: None,
                source: ResourceSource::Mod,
                rel_path: format!("graphics/ships/{name}"),
                owner_kind: ResourceOwnerKind::Ship,
                owner_id: "ship".to_string(),
                key: name.clone(),
            });
        }

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let result = query_resource_data_urls(&manifest.session_id, resources).unwrap();

        let revision = SpriteReadBatch::new(&manifest.session_id).unwrap().revision;
        let oldest_still_cached = cached_sprite_media_contains(
            &manifest.session_id,
            &media_resource_key(
                revision,
                &ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: "graphics/ships/p0000.png".to_string(),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "ship".to_string(),
                    key: "p0000.png".to_string(),
                },
            ),
        );
        let newest_still_cached = cached_sprite_media_contains(
            &manifest.session_id,
            &media_resource_key(
                revision,
                &ResourceRef {
                    reference: None,
                    source: ResourceSource::Mod,
                    rel_path: format!("graphics/ships/p{:04}.png", count - 1),
                    owner_kind: ResourceOwnerKind::Ship,
                    owner_id: "ship".to_string(),
                    key: format!("p{:04}.png", count - 1),
                },
            ),
        );

        assert_eq!(result.entries.len(), count);
        assert!(!oldest_still_cached);
        assert!(newest_still_cached);
        let oldest = ResourceRef {
            reference: None,
            source: ResourceSource::Mod,
            rel_path: "graphics/ships/p0000.png".into(),
            owner_kind: ResourceOwnerKind::Ship,
            owner_id: "ship".into(),
            key: "oldest".into(),
        };
        let path = sprite_dir.join("p0000.png");
        assert_eq!(sprite_read_count(&path), 1);
        query_resource_data_urls(&manifest.session_id, vec![oldest.clone()]).unwrap();
        query_resource_data_urls(&manifest.session_id, vec![oldest]).unwrap();
        assert_eq!(sprite_read_count(&path), 2);
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn closing_session_clears_media_cache() {
        let root = project_workspace("media_cache_close_clears");
        let sprite_dir = root.join("graphics/ships");
        fs::create_dir_all(&sprite_dir).unwrap();
        fs::write(sprite_dir.join("demo.png"), [137, 80, 78, 71]).unwrap();
        let resource = ResourceRef {
            reference: None,
            source: ResourceSource::Mod,
            rel_path: "graphics/ships/demo.png".to_string(),
            owner_kind: ResourceOwnerKind::Ship,
            owner_id: "ship".to_string(),
            key: "ship".to_string(),
        };

        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let session_id = manifest.session_id;
        let revision = SpriteReadBatch::new(&session_id).unwrap().revision;
        let key = media_resource_key(revision, &resource);
        query_resource_data_urls(&session_id, vec![resource.clone()]).unwrap();
        assert!(cached_sprite_media_contains(&session_id, &key));

        let sibling = open_project_session_traced(&root, None, &mut trace).unwrap();
        query_resource_data_urls(&sibling.session_id, vec![resource.clone()]).unwrap();
        release_project_session(&session_id).unwrap();
        assert!(cached_sprite_media_contains(&sibling.session_id, &key));
        query_resource_data_urls(&sibling.session_id, vec![resource.clone()]).unwrap();

        assert!(!cached_sprite_media_contains(&session_id, &key));
        let path = sprite_dir.join("demo.png");
        assert_eq!(sprite_read_count(&path), 2);
        let reopened = open_project_session_traced(&root, None, &mut trace).unwrap();
        query_resource_data_urls(&reopened.session_id, vec![resource.clone()]).unwrap();
        query_resource_data_urls(&reopened.session_id, vec![resource]).unwrap();
        assert_eq!(sprite_read_count(&path), 3);
        release_project_session(&sibling.session_id).unwrap();
        release_project_session(&reopened.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn draft_weapon_resources_are_derived_from_submitted_snapshot() {
        let root = project_workspace("draft_weapon_resources");
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let draft = serde_json::json!({"id":"weapon", "turretSprite":"graphics/draft.png"});
        let resources = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Weapon,
            "weapon",
            &draft,
            false,
        )
        .unwrap();
        assert_eq!(resources["turretSprite"].rel_path, "graphics/draft.png");
        assert_eq!(resources["turretSprite"].owner_id, "weapon");
        assert_eq!(resources["turretSprite"].key, "turretSprite");
        release_project_session(&manifest.session_id).unwrap();
        assert!(
            query_draft_resources(
                "closed",
                DraftResourceEntityKind::Weapon,
                "weapon",
                &draft,
                false
            )
            .is_err()
        );
        root.close().unwrap();
    }

    #[test]
    fn inherited_beam_fields_and_render_keys_resolve_to_the_same_images() {
        let work = project_workspace("inherited_beam_images");
        let local = work.join("mods/sample");
        let core = work.join("starsector-core");
        for folder in [&local, &core] {
            fs::create_dir_all(folder.join("data/weapons")).unwrap();
            fs::create_dir_all(folder.join("graphics")).unwrap();
        }
        let spec = "data/weapons/beam.wpn";
        let images = ["graphics/glow.png", "graphics/line.png"];
        fs::write(
            core.join(spec),
            serde_json::json!({"id":"beam","specClass":"beam","textureType":images}).to_string(),
        )
        .unwrap();
        fs::write(local.join(spec), r#"{"id":"beam","width":20}"#).unwrap();
        for (index, path) in images.iter().enumerate() {
            fs::write(core.join(path), [index as u8]).unwrap();
            fs::write(local.join(path), [9]).unwrap();
        }
        let manifest = open_project_session_traced(
            &local,
            Some(&work),
            &mut PerformanceTrace::new("beam.open"),
        )
        .unwrap();
        let draft =
            serde_json::json!({"id":"beam","specClass":"beam","width":20,"textureType":images});
        let resources = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Weapon,
            "beam",
            &draft,
            false,
        )
        .unwrap();
        for (index, key) in ["fringeTexture", "coreTexture"].into_iter().enumerate() {
            let field = format!("textureType[{index}]");
            let rendered = &resources[key];
            let property = &resources[&field];
            assert_eq!(rendered.source, ResourceSource::Core);
            assert_eq!(rendered.source, property.source);
            assert_eq!(rendered.rel_path, images[index]);
            assert_eq!(property.rel_path, rendered.rel_path);
            let batch = query_resource_data_urls(
                &manifest.session_id,
                vec![property.clone(), rendered.clone()],
            )
            .unwrap();
            let expected = STANDARD.encode([index as u8]);
            for entry in &batch.entries {
                assert!(entry.data_url.as_deref().unwrap().ends_with(&expected));
            }
            assert_eq!(sprite_read_count(&core.join(images[index])), 1);
            assert_eq!(sprite_read_count(&local.join(images[index])), 0);
        }
        let changed=query_draft_resources(&manifest.session_id,DraftResourceEntityKind::Weapon,"beam",&serde_json::json!({"id":"beam","specClass":"beam","textureType":["graphics/local.png","graphics/line.png"]}),false).unwrap();
        for key in [
            "fringeTexture",
            "coreTexture",
            "textureType[0]",
            "textureType[1]",
        ] {
            assert_eq!(changed[key].source, ResourceSource::Mod);
        }
        release_project_session(&manifest.session_id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn weapon_animation_resources_keep_mount_numbering_and_source_layers() {
        let root = project_workspace("weapon_animation_resources");
        let local = root.join("mod");
        let game = root.join("game");
        let core = game.join("starsector-core");
        for folder in [&local, &core] {
            fs::create_dir_all(folder.join("data/weapons")).unwrap();
            fs::create_dir_all(folder.join("graphics")).unwrap();
        }
        fs::write(
            local.join("data/weapons/animation.wpn"),
            r#"{"id":"animation","specClass":"beam","turretSprite":"graphics/turret00.png","numFrames":4}"#,
        ).unwrap();
        fs::write(
            core.join("data/weapons/animation.wpn"),
            r#"{"id":"animation","hardpointSprite":"graphics/hardpoint00.png"}"#,
        )
        .unwrap();
        fs::write(local.join("graphics/turret01.png"), [1, 2, 3]).unwrap();
        fs::write(local.join("graphics/turret03.png"), [4, 5, 6]).unwrap();
        fs::write(core.join("graphics/hardpoint03.png"), [7, 8, 9]).unwrap();
        let manifest = open_project_session_traced(
            &local,
            Some(&game),
            &mut PerformanceTrace::new("animation.open"),
        )
        .unwrap();
        let draft = serde_json::json!({
            "id":"animation", "specClass":"beam", "numFrames":4,
            "turretSprite":"graphics/turret00.png", "hardpointSprite":"graphics/hardpoint00.png"
        });
        let frames = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Weapon,
            "animation",
            &draft,
            true,
        )
        .unwrap();
        assert_eq!(frames.len(), 6);
        assert_eq!(frames["turretSprite[2]"].rel_path, "graphics/turret02.png");
        assert_eq!(frames["turretSprite[1]"].source, ResourceSource::Mod);
        assert_eq!(frames["hardpointSprite[3]"].source, ResourceSource::Core);
        let media = query_resource_data_urls(
            &manifest.session_id,
            [
                "turretSprite[1]",
                "turretSprite[2]",
                "turretSprite[3]",
                "hardpointSprite[3]",
            ]
            .map(|key| frames[key].clone())
            .into(),
        )
        .unwrap();
        assert_eq!(
            media
                .entries
                .iter()
                .map(|entry| entry.data_url.is_some())
                .collect::<Vec<_>>(),
            [true, false, true, true]
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn projectile_draft_resources_keep_both_sprite_fields_and_owner() {
        let root = project_workspace("projectile_draft_resources");
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let draft = serde_json::json!({"sprite":"graphics/missile.png", "bulletSprite":"graphics/shot.png"});
        let resources = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Projectile,
            "shot",
            &draft,
            false,
        )
        .unwrap();
        assert_eq!(resources.len(), 5);
        for (field, path) in [
            ("sprite", "graphics/missile.png"),
            ("bulletSprite", "graphics/shot.png"),
        ] {
            assert_eq!(resources[field].rel_path, path);
            assert_eq!(resources[field].key, field);
            assert_eq!(resources[field].owner_id, "shot");
            assert_eq!(resources[field].owner_kind, EntityKind::Projectile.into());
        }
        release_project_session(&manifest.session_id).unwrap();
        assert!(
            query_draft_resources(
                &manifest.session_id,
                DraftResourceEntityKind::Projectile,
                "shot",
                &draft,
                false,
            )
            .is_err()
        );
        root.close().unwrap();
    }

    #[test]
    fn config_draft_resources_use_the_current_references_and_owner() {
        let root = project_workspace("config_draft_resources");
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let faction = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Faction,
            "faction",
            &serde_json::json!({"logo":"graphics/new.png", "crest":"graphics/crest.png"}),
            false,
        )
        .unwrap();
        assert_eq!(faction["logo"].rel_path, "graphics/new.png");
        assert_eq!(faction["crest"].owner_id, "faction");
        let mission = query_draft_resources(
            &manifest.session_id,
            DraftResourceEntityKind::Mission,
            "mission",
            &serde_json::json!({"descriptor":{"icon":"new.png"}}),
            false,
        )
        .unwrap();
        assert_eq!(mission["icon"].rel_path, "data/missions/mission/new.png");
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
