use crate::domain::misc_config::MISC_CONFIG_FILES;
use crate::domain::{json_composition, misc_config as definition, save_edits, schema};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary};
use crate::models::file_content::JsonFileContent;
use crate::models::{
    FileVersion, JsonComposition, JsonDocumentOrigin, MiscConfigEntry, MiscConfigFile,
    MiscConfigFileKind, MiscConfigKind, MiscConfigRead, MiscConfigState, MiscConfigWrite, SaveEdit,
    WriteContentTarget, WriteResult,
};
use crate::parsers;
use crate::services::{
    document_page, page_session_scope, project, query_json_composition, stage_replace_paths,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Configuration operations address registered JSON documents by their serialized names.
pub(crate) fn configuration_kinds() -> &'static [MiscConfigKind] {
    MISC_CONFIG_FILES
}

fn target(root: &str, kind: MiscConfigKind) -> AppResult<PathBuf> {
    FsRootBoundary::new(Path::new(root), "config root")?
        .resolve_relative_target(definition::misc_config_path(kind), "config file")
}
fn require_version(path: &Path, versions: &[FileVersion]) -> AppResult<()> {
    if versions
        .iter()
        .any(|version| io::same_physical_path(Path::new(&version.path), path))
    {
        return Ok(());
    }
    Err(AppError::message(
        "write.version_scope_missing",
        "无法确认配置文件是否有变化，请重新加载后再保存",
    )
    .at_path(path))
}
fn config_schema(kind: MiscConfigKind) -> &'static Value {
    &parsers::bundled_schema(definition::misc_config_schema_id(kind))["root"]
}
pub(crate) fn validate_misc_config(kind: MiscConfigKind, data: &Value) -> AppResult<()> {
    definition::validate_misc_config(kind, data, config_schema(kind), false)
}
pub fn query_misc_config_files(root: &str) -> AppResult<Vec<MiscConfigEntry>> {
    let _lease = io::acquire_root_write_lock(Path::new(root))?;
    let boundary = FsRootBoundary::new(Path::new(root), "config root")?;
    configuration_kinds()
        .iter()
        .copied()
        .map(MiscConfigFileKind::Json)
        .chain([MiscConfigFileKind::CorvusSpawnpoints])
        .map(|kind| {
            let relative = definition::config_file_path(kind);
            let requested = boundary.root().join(relative);
            let resolved = boundary.resolve_relative_target(relative, "config file");
            let path = resolved.as_ref().unwrap_or(&requested).clone();
            let state = resolved.and_then(|path| {
                path.try_exists()
                    .map(|exists| {
                        if exists {
                            MiscConfigState::Present
                        } else {
                            MiscConfigState::Missing
                        }
                    })
                    .map_err(AppError::from)
            });
            let (state, error) = match state {
                Ok(state) => (state, None),
                Err(error) => (
                    MiscConfigState::Error,
                    Some(error.at_path(&path).diagnostic()),
                ),
            };
            Ok(MiscConfigEntry {
                kind,
                path: path.to_string_lossy().into_owned(),
                rel_path: relative.into(),
                state,
                error,
            })
        })
        .collect()
}
pub fn query_misc_config_file(
    root: &str,
    kind: MiscConfigKind,
) -> AppResult<Option<MiscConfigFile>> {
    let _lease = io::acquire_root_write_lock(Path::new(root))?;
    let path = target(root, kind)?;
    if !path.try_exists()? {
        return Ok(None);
    }
    let (version, source) = io::read_versioned_json(&path)?;
    let data = source.content.to_json()?;
    Ok(Some(MiscConfigFile {
        composition: Default::default(),
        kind,
        path: path.to_string_lossy().into_owned(),
        rel_path: definition::misc_config_path(kind).into(),
        data,
        document: JsonFileContent::from(&source),
        base_versions: vec![version],
    }))
}
pub fn query_project_misc_config(input: &MiscConfigRead) -> AppResult<Option<MiscConfigFile>> {
    let mut file = query_misc_config_file(&input.mod_root, input.kind)?;
    if let Some(file) = &mut file {
        file.composition = query_json_composition(&input.session_id, &file.rel_path)?;
        let effective = json_composition::compose_game_json(&file.composition, &file.data)?;
        validate_misc_config(input.kind, &effective).map_err(|error| error.at_path(&file.path))?;
    }
    Ok(file)
}
pub fn prepare_misc_save(input: &mut MiscConfigWrite, edits: &[SaveEdit]) -> AppResult<()> {
    if edits.is_empty() {
        return Ok(());
    }
    let path = target(&input.mod_root, input.kind)?;
    if !path.is_file() {
        return Ok(());
    }
    let (version, source) = io::read_versioned_json(&path)?;
    input.document =
        save_edits::prepare_json_write(Arc::new(source), edits, input.document.layout)?;
    input.base_versions = vec![version];
    Ok(())
}
pub fn write_misc_request(input: &MiscConfigWrite) -> AppResult<WriteResult<Value>> {
    save_misc_config(input, None)
}
pub fn save_misc_config(
    input: &MiscConfigWrite,
    _core: Option<&Path>,
) -> AppResult<WriteResult<Value>> {
    let path = target(&input.mod_root, input.kind)?;
    require_version(&path, &input.base_versions)?;
    let source = if path.is_file() {
        Some(io::read_json_file(&path)?)
    } else {
        None
    };
    let data = input.document.content.to_json()?;
    // Composition requires an object root; local member constraints belong to the merged value.
    if !data.is_object() {
        validate_misc_config(input.kind, &data).map_err(|error| error.at_path(&path))?;
    }
    let relative = definition::misc_config_path(input.kind);
    let mut layers = query_json_composition(&input.session_id, relative)?;
    layers.replace |= input.json_write.replaces(relative);
    let effective = json_composition::compose_game_json(&layers, &data)?;
    definition::validate_misc_config_save(
        input.kind,
        &effective,
        config_schema(input.kind),
        &layers,
    )
    .map_err(|error| error.at_path(&path))?;
    let mut builder = FileChangeSetBuilder::new(Path::new(&input.mod_root))?;
    let actual = io::stage_json_document(&mut builder, relative, source.as_ref(), &input.document)?;
    stage_replace_paths(&mut builder, &input.json_write)?;
    let target = WriteContentTarget::Json {
        origin: JsonDocumentOrigin::MiscConfig { file: input.kind },
    };
    let content = serde_json::to_value(JsonFileContent::from(&actual))?;
    Ok(WriteResult::from_content(builder.apply()?, target, content))
}
pub fn delete_misc_config(
    root: &str,
    kind: MiscConfigFileKind,
    versions: &[FileVersion],
) -> AppResult<WriteResult> {
    let relative = definition::config_file_path(kind);
    let path = FsRootBoundary::new(Path::new(root), "config root")?
        .resolve_relative_target(relative, "config file")?;
    require_version(&path, versions)?;
    let mut builder = FileChangeSetBuilder::new(Path::new(root))?;
    builder.text_file(relative, None)?;
    Ok(WriteResult::from_changes(builder.apply()?))
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Configuration {
    ModInfo,
    #[serde(untagged)]
    Config(MiscConfigKind),
}

impl Configuration {
    fn path(self) -> &'static str {
        match self {
            Self::ModInfo => "mod_info.json",
            Self::Config(kind) => definition::misc_config_path(kind),
        }
    }

    fn describe(self, mod_id: Option<&str>, exists: bool) -> Value {
        let target = match self {
            Self::ModInfo => json!({"kind":"modInfo","id":mod_id}),
            Self::Config(kind) => json!({"kind":"config","id":kind}),
        };
        json!({"kind":self,"path":self.path(),"target":target,"exists":exists})
    }
}

fn invalid_request(message: impl Into<String>) -> AppError {
    AppError::message("config.invalid_request", message)
}

fn config_catalog(root: &str, info: Option<&Value>) -> AppResult<Value> {
    let id = info.and_then(|info| info["id"].as_str());
    let mut files = vec![Configuration::ModInfo.describe(id, info.is_some())];
    for file in query_misc_config_files(root)? {
        if let MiscConfigFileKind::Json(kind) = file.kind {
            let mut entry =
                Configuration::Config(kind).describe(id, file.state == MiscConfigState::Present);
            if let Some(error) = file.error {
                entry["error"] = json!({"code":error.code});
            }
            files.push(entry);
        }
    }
    Ok(json!({"files":files,"examples":[
        {"kind":"modInfo","pointer":"/name"},
        {"kind":"settings","pointer":"/designTypeColors"},
        {"kind":"strings","pointer":"/group/text"}
    ]}))
}

fn config_layers(
    composition: &JsonComposition,
    local: Option<&Value>,
    local_source: Value,
    pointer: Option<&str>,
    keys: &[String],
    origin: Option<&(usize, Vec<String>)>,
) -> AppResult<Vec<Value>> {
    let mut layers = Vec::new();
    let mut push = |source: Value, data: &Value, replace: bool| {
        let selected = origin.filter(|(owner, _)| *owner == layers.len());
        let mut layer = json!({"source":source,"replace":replace,"selected":selected.is_some()});
        if let Some(pointer) = pointer {
            let (path, value) = match selected {
                Some((_, path)) => (path.as_slice(), schema::value_at(data, path)),
                None => (keys, data.pointer(pointer)),
            };
            layer["physicalPath"] = json!(path);
            layer["present"] = json!(value.is_some());
            layer["value"] = json!(value);
        }
        layers.push(layer);
    };
    for layer in &composition.layers {
        let source = if let Some(reference) = &layer.source.reference {
            let manifest = project::current_project_manifest(&reference.session_id)?;
            let id = manifest
                .mod_info
                .as_ref()
                .and_then(|info| info["id"].as_str());
            json!({"kind":"reference","modId":id,"path":layer.source.rel_path,"compositionScope":"preceding"})
        } else {
            json!({"kind":"core","modId":null,"path":layer.source.rel_path})
        };
        push(source, &layer.data, layer.replace);
    }
    if let Some(local) = local {
        push(local_source, local, composition.replace);
    }
    Ok(layers)
}

/// Reads the same registered configuration and merged fields consumed by field edits.
pub(crate) fn inspect_configuration(session: &str, input: &Value) -> AppResult<Value> {
    let args = input
        .as_object()
        .filter(|args| {
            args.keys()
                .all(|key| matches!(key.as_str(), "kind" | "pointer" | "cursor"))
        })
        .ok_or_else(|| invalid_request("仅可指定配置种类、字段指针和翻页游标"))?;
    let manifest = project::current_project_manifest(session)?;
    let _lease = io::acquire_root_write_lock(Path::new(&manifest.mod_root))?;
    if args.keys().all(|key| key == "cursor") {
        let catalog = config_catalog(&manifest.mod_root, manifest.mod_info.as_ref())?;
        return document_page(
            "config_inspect",
            input,
            || page_session_scope(session),
            catalog,
        );
    }
    let kind = input["kind"]
        .as_str()
        .and_then(|_| Configuration::deserialize(&input["kind"]).ok())
        .ok_or_else(|| invalid_request("请指定目录中的配置种类"))?;
    let pointer = args
        .get("pointer")
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| invalid_request("字段指针必须为字符串"))
        })
        .transpose()?;
    let keys = pointer
        .map(schema::json_pointer)
        .transpose()
        .map_err(invalid_request)?
        .unwrap_or_default();
    let path = kind.path();
    let mod_id = manifest
        .mod_info
        .as_ref()
        .and_then(|info| info["id"].as_str());
    let (local, versions, mut composition, field_schema) = match kind {
        Configuration::ModInfo => (
            manifest.mod_info.clone(),
            manifest.base_versions,
            JsonComposition::default(),
            parsers::bundled_schema("mod-info"),
        ),
        Configuration::Config(config) => {
            let (data, versions) = query_misc_config_file(&manifest.mod_root, config)?
                .map(|file| (Some(file.data), file.base_versions))
                .unwrap_or_default();
            (
                data,
                versions,
                query_json_composition(session, path)?,
                parsers::bundled_schema(definition::misc_config_schema_id(config)),
            )
        }
    };
    // An absent local document contributes no keys and cannot replace inherited data.
    composition.replace &= local.is_some();
    let empty = json!({});
    let physical = local.as_ref().unwrap_or(&empty);
    let effective = (local.is_some() || !composition.layers.is_empty())
        .then(|| json_composition::compose_game_json(&composition, physical))
        .transpose()?;
    let validation = effective.as_ref().map(|value| match kind {
        Configuration::ModInfo => schema::validate_document(field_schema, value),
        Configuration::Config(config) => definition::validate_misc_config_save(
            config,
            value,
            &field_schema["root"],
            &composition,
        ),
    });
    let valid = validation.as_ref().map(Result::is_ok);
    let issues = validation
        .and_then(Result::err)
        .map(|error| error.at_field(path).at_path(path).field_problems())
        .unwrap_or_default();
    let lookup = pointer.unwrap_or_default();
    let local_value = local.as_ref().and_then(|value| value.pointer(lookup));
    let value = effective.as_ref().and_then(|value| value.pointer(lookup));
    let origin = effective
        .as_ref()
        .filter(|_| value.is_some() && pointer.is_some())
        .and_then(|effective| {
            json_composition::physical_origin(&composition, physical, effective, &keys)
        });
    let layers = config_layers(
        &composition,
        local.as_ref(),
        json!({"kind":"local","modId":mod_id,"path":path}),
        pointer,
        &keys,
        origin.as_ref(),
    )?;
    let source = origin.as_ref().map(|(index, _)| &layers[*index]["source"]);
    let mut report = kind.describe(mod_id, local.is_some());
    report["schema"] = field_schema.clone();
    report["pointer"] = json!(pointer);
    report["valid"] = json!(valid);
    report["issues"] = json!(issues);
    report["local"] = json!({"present":local_value.is_some(),"value":local_value});
    report["effective"] = json!({"present":value.is_some(),"value":value,"source":source,"physicalPath":origin.map(|(_,path)|path)});
    report["layers"] = Value::Array(layers);
    let inherited = composition
        .layers
        .iter()
        .map(|layer| &layer.version)
        .collect::<Vec<_>>();
    document_page(
        "config_inspect",
        input,
        || Ok((page_session_scope(session)?, versions, inherited)),
        report,
    )
}

#[cfg(test)]
mod inspection_tests {
    use super::*;
    use crate::services::project::test_support::project_workspace;
    use crate::services::project_sync;
    use crate::test_support;
    use crate::test_support::work_counts;
    use std::fs;
    use std::slice;

    #[test]
    fn inspection_reassembles_large_fields_and_rejects_changed_source_pages() {
        let work = project_workspace("config_continuation");
        fs::create_dir_all(work.join("data/strings")).unwrap();
        fs::write(work.join("mod_info.json"), r#"{"id":"paginated"}"#).unwrap();
        let path = work.join("data/strings/strings.json");
        let large = "汉字🌠\\\"".repeat(55_000);
        let original = json!({"pages":{"message":large}});
        fs::write(&path, original.to_string()).unwrap();
        let id = project::open_reader_session(&work, None)
            .unwrap()
            .session_id;
        let mut query = json!({"kind":"strings","pointer":"/pages/message"});
        let mut text = String::new();
        let mut pages = 0;
        loop {
            let page = inspect_configuration(&id, &query).unwrap();
            assert!(page["chunk"].is_object());
            assert!(serde_json::to_vec(&page).unwrap().len() <= 256 * 1024);
            assert_eq!(page["chunk"]["offsetBytes"], text.len());
            text.push_str(page["chunk"]["text"].as_str().unwrap());
            pages += 1;
            if page["nextCursor"].is_null() {
                break;
            }
            query["cursor"] = page["nextCursor"].clone();
        }
        assert!(pages >= 3);
        let decoded = serde_json::from_str::<Value>(&text).unwrap();
        assert_eq!(decoded["effective"]["value"], large);
        assert_eq!(decoded["local"]["value"], large);
        query["pointer"] = json!("/pages");
        assert_eq!(
            inspect_configuration(&id, &query).unwrap_err().code(),
            "entity.stale_cursor"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), original.to_string());
        query["pointer"] = json!("/pages/message");
        fs::write(&path, format!("{}\n", original)).unwrap();
        assert_eq!(
            inspect_configuration(&id, &query).unwrap_err().code(),
            "entity.stale_cursor"
        );
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn configuration_shape_issues_keep_the_physical_field_for_inspection() {
        let error = validate_misc_config(MiscConfigKind::Strings, &json!({"group":{"bad":null}}))
            .unwrap_err();
        assert_eq!(error.code(), "misc_config.shape_invalid");
        assert_eq!(
            error.field_problems()[0].path,
            r#"data/strings/strings.json["group"]["bad"]"#
        );
    }

    #[test]
    fn external_configuration_catalog_covers_every_writable_document() {
        let work = project_workspace("configuration_directory");
        let descriptor = r#"{"id":"catalog","name":"My Mod","version":"1","gameVersion":"0.98a"}"#;
        fs::write(work.join("mod_info.json"), descriptor).unwrap();
        let id = project::open_reader_session(&work, None)
            .unwrap()
            .session_id;
        let catalog = inspect_configuration(&id, &json!({})).unwrap();
        let entries = catalog["files"].as_array().unwrap();
        assert_eq!(entries.len(), configuration_kinds().len() + 1);
        assert_eq!(entries[0]["kind"], "modInfo");
        assert_eq!(entries[0]["path"], "mod_info.json");
        assert_eq!(entries[0]["exists"], true);
        assert_eq!(
            entries[0]["target"],
            json!({"kind":"modInfo","id":"catalog"})
        );
        let info = inspect_configuration(&id, &catalog["examples"][0]).unwrap();
        assert_eq!(info["schema"]["id"], "mod-info");
        assert_eq!(info["effective"]["value"], "My Mod");
        assert_eq!(info["valid"], true);
        for (entry, &kind) in entries[1..].iter().zip(configuration_kinds()) {
            assert_eq!(entry["kind"], json!(kind));
            assert_eq!(entry["path"], definition::misc_config_path(kind));
            assert_eq!(entry["target"], json!({"kind":"config","id":kind}));
            assert_eq!(entry["exists"], false);
            let report = inspect_configuration(&id, &json!({"kind":kind})).unwrap();
            assert_eq!(
                report["schema"]["id"],
                definition::misc_config_schema_id(kind)
            );
            assert_eq!(report["local"]["present"], false);
            assert_eq!(report["effective"]["present"], false);
            assert!(report["valid"].is_null());
        }
        assert!(!catalog.to_string().contains("configuration_directory"));
        assert_eq!(
            fs::read_to_string(work.join("mod_info.json")).unwrap(),
            descriptor
        );
        assert_eq!(fs::read_dir(&work).unwrap().count(), 1);
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn external_configuration_reports_effective_paths_and_validation_without_leaking_roots() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("configuration_layers");
        let owner = work.join("mods/owner");
        let upstream = work.join("mods/upstream");
        let core = work.join("starsector-core");
        for path in [&owner, &upstream, &core] {
            fs::create_dir_all(path.join("data/strings")).unwrap();
            fs::create_dir_all(path.join("data/config")).unwrap();
        }
        fs::write(upstream.join("mod_info.json"), r#"{"id":"reference"}"#).unwrap();
        let strings = "data/strings/strings.json";
        fs::write(
            core.join(strings),
            r#"{"group":{"label":"core","base":"core"}}"#,
        )
        .unwrap();
        fs::write(upstream.join(strings), r#"{"group":{"label":"reference"}}"#).unwrap();
        fs::write(
            owner.join(strings),
            r#"{"group":{"a/b~c":"local","bad":null}}"#,
        )
        .unwrap();
        fs::write(
            core.join("data/config/settings.json"),
            r#"{"nested":[1,2]}"#,
        )
        .unwrap();
        fs::write(
            upstream.join("data/config/settings.json"),
            r#"{"nested":[3]}"#,
        )
        .unwrap();
        let id = project::open_reader_session(&owner, Some(&work))
            .unwrap()
            .session_id;
        let source = project::open_reader_session(&upstream, None)
            .unwrap()
            .session_id;
        project::set_reference_sources(slice::from_ref(&source)).unwrap();
        let read = |pointer: &str| {
            inspect_configuration(&id, &json!({"kind":"strings","pointer":pointer})).unwrap()
        };
        let reads = work_counts::count("read", &owner.join(strings));
        let selected = read("/group/label");
        assert_eq!(work_counts::count("read", &owner.join(strings)), reads + 1);
        assert_eq!(selected["effective"]["value"], "reference");
        assert_eq!(selected["local"]["present"], false);
        assert_eq!(selected["effective"]["source"]["modId"], "reference");
        assert_eq!(selected["layers"][0]["source"]["kind"], "core");
        assert_eq!(selected["layers"][0]["value"], "core");
        assert_eq!(selected["layers"][1]["selected"], true);
        assert!(!selected.to_string().contains("configuration_layers"));
        assert_eq!(read("/group/base")["effective"]["source"]["kind"], "core");
        assert_eq!(read("/group/a~1b~0c")["local"]["value"], "local");
        let invalid = read("/group/bad");
        assert_eq!(invalid["valid"], false);
        assert_eq!(
            invalid["issues"][0]["path"],
            r#"data/strings/strings.json["group"]["bad"]"#
        );
        assert_eq!(invalid["effective"]["present"], true);
        assert!(invalid["effective"]["value"].is_null());
        assert_eq!(read("/group/missing")["effective"]["present"], false);
        let inherited =
            inspect_configuration(&id, &json!({"kind":"settings","pointer":"/nested/2"})).unwrap();
        assert_eq!(inherited["exists"], false);
        assert_eq!(inherited["effective"]["value"], 3);
        assert_eq!(
            inherited["effective"]["physicalPath"],
            json!(["nested", "0"])
        );
        assert_eq!(inherited["layers"][1]["value"], 3);
        assert_eq!(inherited["layers"][1]["source"]["modId"], "reference");
        let complete = inspect_configuration(&id, &json!({"kind":"settings"})).unwrap();
        assert_eq!(complete["effective"]["value"]["nested"], json!([1, 2, 3]));
        assert!(!complete.to_string().contains("configuration_layers"));
        let non_index =
            inspect_configuration(&id, &json!({"kind":"settings","pointer":"/nested/02"})).unwrap();
        assert_eq!(non_index["effective"]["present"], false);
        for session in [id, source] {
            project_sync::release_project_session(&session).unwrap();
        }
        work.close().unwrap();
    }

    #[test]
    fn external_configuration_fails_closed_for_invalid_kinds_pointers_and_paths() {
        let work = project_workspace("configuration_invalid");
        fs::create_dir_all(work.join("data/config")).unwrap();
        fs::write(work.join("data/config/sounds.json"), "[]").unwrap();
        let id = project::open_reader_session(&work, None)
            .unwrap()
            .session_id;
        for input in [
            json!({"kind":"../settings.json"}),
            json!({"pointer":"/name"}),
            json!({"kind":"modInfo","pointer":"name"}),
            json!({"kind":"modInfo","pointer":""}),
            json!({"kind":"settings","pointer":"/~2"}),
            json!({"kind":"strings","path":"outside"}),
            json!({"kind":null}),
            json!({"kind":{"modInfo":null}}),
            json!({"kind":"sounds","pointer":null}),
        ] {
            assert_eq!(
                inspect_configuration(&id, &input).unwrap_err().code(),
                "config.invalid_request"
            );
        }
        assert_eq!(
            inspect_configuration(&id, &json!({"kind":"sounds"}))
                .unwrap_err()
                .code(),
            "parse.json_syntax"
        );
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
    }
}
