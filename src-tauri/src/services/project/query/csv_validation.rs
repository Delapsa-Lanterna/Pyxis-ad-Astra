use super::source_catalog::values;
use super::{entities, external_records};
use crate::domain::entity_definitions;
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::{CsvTableKey, CsvValidationContext, CsvValidationEntity, EntityKind};
use crate::services::project::model::{self, ProjectSession};
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core;
use crate::services::project::sources::project_csv;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

mod context;
pub(crate) mod records;
#[cfg(test)]
mod records_tests;
mod relations;
mod table;

// These ID sets must include the entire staged table and only external saved rows.
const SELF_REFERENCES: [(CsvTableKey, &str); 2] = [
    (CsvTableKey::Industries, "csv:industries.id"),
    (CsvTableKey::Commodities, "csv:commodities.id"),
];

/// Uses the literal game identity for both checking and selecting a record to edit.
pub(in crate::services::project) fn business_id(
    table: CsvTableKey,
    comment: bool,
    cells: &Map<String, Value>,
) -> Option<&str> {
    if comment {
        return None;
    }
    let id = cells
        .get(model::csv_table_spec(table).entity_id_field)?
        .as_str()?;
    let active = match table {
        CsvTableKey::Skills => entity_definitions::csv_id_active(EntityKind::Skill, id),
        _ => !id.is_empty(),
    };
    active.then_some(id)
}

fn entity_key(kind: EntityKind, id: &str) -> String {
    let name = serde_json::to_value(kind).expect("serializable entity kind");
    format!("{}:{id}", name.as_str().expect("entity kind is a string"))
}

fn dependent_specs<'a>(
    kind: EntityKind,
    data: &'a Value,
    mut include: impl FnMut(EntityKind, &'a str),
) {
    match kind {
        EntityKind::Weapon => {
            if let Some(projectile) = data.get("projectileSpecId").and_then(Value::as_str) {
                include(EntityKind::Projectile, projectile);
            }
        }
        EntityKind::Variant => {
            if let Some(hull) = data.get("hullId").and_then(Value::as_str) {
                include(EntityKind::Ship, hull);
                include(EntityKind::Skin, hull);
            }
        }
        EntityKind::Skin => {
            if let Some(base) = data.get("baseHullId").and_then(Value::as_str) {
                include(EntityKind::Ship, base);
            }
        }
        _ => {}
    }
}

fn reference_scopes(session: &ProjectSession) -> AppResult<Vec<(String, bool)>> {
    let preceding = session
        .preceding_references()?
        .map(|source| &source.identity.session_id)
        .collect::<BTreeSet<_>>();
    Ok(session
        .references
        .iter()
        .enumerate()
        .map(|(index, source)| {
            let label = external_records::mod_id(&source.session)
                .unwrap_or_else(|| format!("#{}", index + 1));
            (label, preceding.contains(&source.identity.session_id))
        })
        .collect())
}

pub fn query_csv_validation(
    session_id: &str,
    requested_entities: Vec<CsvValidationEntity>,
    sources: Vec<String>,
    files: Vec<String>,
    classes: Vec<String>,
) -> AppResult<CsvValidationContext> {
    let handle = session_handle(session_id)?;
    let (mut roots, core_root, following) = {
        let session = lock_ready_session(&handle)?;
        let mut roots = vec![(
            session.manifest.mod_root.clone(),
            session.manifest.mod_info.clone(),
        )];
        roots.extend(session.references.iter().map(|view| {
            (
                view.identity.mod_root.clone(),
                view.session.manifest.mod_info.clone(),
            )
        }));
        let core_path = session
            .manifest
            .starsector_root
            .as_ref()
            .map(|root| core::core_dir(root))
            .transpose()?;
        let following = reference_scopes(&session)?
            .into_iter()
            .zip(&session.references)
            .filter(|((_, preceding), _)| !preceding)
            .map(|((name, _), source)| (name, source.clone()))
            .collect::<Vec<_>>();
        (roots, core_path, following)
    };
    let mut result = CsvValidationContext {
        complete: core_root.is_some(),
        ..Default::default()
    };
    if let Some(root) = core_root {
        roots.push((root.to_string_lossy().into_owned(), None));
    }
    let read_aptitudes = requested_entities
        .iter()
        .any(|entity| entity.kind == EntityKind::Skill);
    let mut pending: Vec<_> = requested_entities
        .into_iter()
        .map(|entity| (entity.kind, entity.id))
        .collect();
    let mut seen = BTreeSet::new();
    while !pending.is_empty() {
        let mut batches = BTreeMap::<_, Vec<_>>::new();
        for (kind, id) in pending.drain(..) {
            if seen.insert((kind, id.clone())) {
                batches.entry(kind).or_default().push(id);
            }
        }
        for (kind, ids) in batches {
            let records = entities::query_entity_specs(session_id, kind, &ids)?;
            if !following.is_empty() {
                let missing = ids
                    .iter()
                    .zip(&records)
                    .filter_map(|(id, data)| data.is_none().then_some(id.as_str()))
                    .collect::<BTreeSet<_>>();
                if !missing.is_empty() {
                    for (name, source) in &following {
                        entities::visit_local_specs(&source.session, kind, |id, _, _| {
                            if missing.contains(id) {
                                result
                                    .excluded_specs
                                    .entry(entity_key(kind, id))
                                    .or_default()
                                    .push(name.clone());
                            }
                        });
                    }
                }
            }
            for (id, entity) in ids.into_iter().zip(records) {
                if let Some(data) = entity {
                    dependent_specs(kind, &data, |dependency, id| {
                        pending.push((dependency, id.into()));
                    });
                    result.entities.insert(entity_key(kind, &id), data);
                }
            }
        }
    }
    for source in sources {
        let groups = values::query_source_option_catalog(session_id, &source)?;
        if let Some((table, _)) = SELF_REFERENCES
            .into_iter()
            .find(|(_, name)| *name == source)
        {
            let session = lock_ready_session(&handle)?;
            let mut external = BTreeSet::new();
            for view in &session.references {
                external.extend(
                    view.table(table)?
                        .iter()
                        .filter(|row| !row.is_comment)
                        .filter_map(|row| {
                            row.data
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        }),
                );
            }
            if let Some(root) = &session.manifest.starsector_root
                && let Some(csv) =
                    core::load_core_csv_table(root, model::csv_table_spec(table).rel_path)?
            {
                external.extend(
                    csv.rows
                        .iter()
                        .filter(|row| !row.is_comment)
                        .filter_map(|row| {
                            row.data
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        }),
                );
            }
            result
                .sources
                .insert(format!("external:{source}"), external.into_iter().collect());
        }
        result.sources.insert(
            source,
            groups
                .into_iter()
                .flat_map(|group| group.options.into_iter().map(|option| option.value))
                .collect(),
        );
    }
    let boundaries = roots
        .iter()
        .map(|(root, _)| FsRootBoundary::new(Path::new(root), "CSV validation source"))
        .collect::<AppResult<Vec<_>>>()?;
    if read_aptitudes {
        for boundary in &boundaries {
            let path = boundary.resolve_relative(
                "data/characters/skills/aptitude_data.csv",
                "CSV aptitude source",
            )?;
            if !path.exists() {
                continue;
            }
            for row in project_csv(&io::read_csv_data(&path)?, &path)
                .rows
                .into_iter()
                .filter(|row| !row.is_comment)
            {
                if let (Some(id), Some(effect)) = (
                    row.data.get("id").and_then(Value::as_str),
                    row.data.get("effect_skill_id").and_then(Value::as_str),
                ) {
                    result
                        .sources
                        .entry(format!("aptitudeEffect:{id}"))
                        .or_insert_with(|| vec![effect.into()]);
                }
            }
        }
    }
    for relative in files {
        let found = boundaries
            .iter()
            .map(|boundary| {
                boundary
                    .resolve_relative(&relative, "CSV image")
                    .map(|path| path.is_file())
            })
            .collect::<AppResult<Vec<_>>>()?
            .into_iter()
            .any(|found| found);
        result.files.insert(relative, found);
    }
    if !classes.is_empty() {
        let mut archives = Vec::new();
        for ((_, info), boundary) in roots.iter().zip(&boundaries) {
            let declared = info
                .as_ref()
                .and_then(|info| info.get("jars"))
                .and_then(Value::as_array);
            let jars = declared
                .map(|jars| jars.iter().filter_map(Value::as_str).collect::<Vec<_>>())
                .unwrap_or_else(|| {
                    if info.is_none() {
                        vec![
                            "starfarer.api.jar",
                            "starfarer_obf.jar",
                            "fs.common_obf.jar",
                        ]
                    } else {
                        Vec::new()
                    }
                });
            for jar in jars {
                let path = boundary.resolve_relative(jar, "CSV script archive")?;
                if path.is_file() {
                    archives.push(
                        archive_classes(&io::read_versioned_bytes(&path)?.1)
                            .map_err(|error| error.at_path(&path))?,
                    );
                }
            }
        }
        for class in classes {
            let name = class.replace('.', "/");
            let source_name = name.split('$').next().expect("class source name");
            let paths = [
                format!("{source_name}.java"),
                format!("{name}.class"),
                format!("src/{source_name}.java"),
            ];
            let mut found = false;
            for boundary in &boundaries {
                for relative in &paths {
                    found |= boundary
                        .resolve_relative(relative, "CSV script source")?
                        .is_file();
                }
            }
            let entry = format!("{name}.class");
            found |= archives
                .iter()
                .any(|entries| entries.contains(entry.as_bytes()));
            result.classes.insert(class, found);
        }
    }
    drop(lock_ready_session(&handle)?);
    Ok(result)
}

fn archive_classes(bytes: &[u8]) -> AppResult<BTreeSet<Vec<u8>>> {
    let invalid =
        || AppError::message("csv.script_archive_invalid", "脚本 JAR 的 ZIP 目录无法解析");
    // Central entry names allow one metadata-only pass without inflating class bytecode.
    let tail = bytes.len().saturating_sub(65557);
    let end = tail
        + bytes[tail..]
            .windows(4)
            .rposition(|window| window == b"PK\x05\x06")
            .ok_or_else(invalid)?;
    let mut offset = u32::from_le_bytes(
        bytes
            .get(end + 16..end + 20)
            .ok_or_else(invalid)?
            .try_into()
            .expect("four bytes"),
    ) as usize;
    let mut entries = BTreeSet::new();
    while bytes.get(offset..offset + 4) == Some(b"PK\x01\x02") {
        let header = bytes.get(offset..offset + 46).ok_or_else(invalid)?;
        let name = u16::from_le_bytes([header[28], header[29]]) as usize;
        let extra = u16::from_le_bytes([header[30], header[31]]) as usize;
        let comment = u16::from_le_bytes([header[32], header[33]]) as usize;
        let value = bytes
            .get(offset + 46..offset + 46 + name)
            .ok_or_else(invalid)?;
        if value.ends_with(b".class") {
            entries.insert(value.to_vec());
        }
        offset += 46 + name + extra + comment;
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::entity_definitions::ENTITY_SPEC_DEFINITIONS;
    use crate::services::project;
    use crate::services::project::test_support::project_workspace;
    use crate::services::project::{PerformanceTrace, open_project_session_traced};
    use crate::services::project_sync::release_project_session;
    use crate::test_support::{self, work_counts};
    use serde_json::json;
    use std::fs;
    use std::slice::from_ref;

    #[test]
    fn validation_uses_physical_specs_from_all_sources_and_composes_content() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("validation_entities");
        let core = work.join("starsector-core");
        let reference = work.join("mods/reference");
        let local = work.join("mods/local");
        for (root, owner) in [
            (&core, "core"),
            (&reference, "reference"),
            (&local, "local"),
        ] {
            fs::create_dir_all(root).unwrap();
            let replace = match owner {
                "local" => vec!["data/shipsystems/shared.system", "data/hulls/core.ship"],
                "reference" => vec!["data/characters/skills/shared.skill"],
                _ => vec![],
            };
            io::write_utf8_no_bom(
                &root.join("mod_info.json"),
                &json!({"id":owner,"replace":replace}).to_string(),
            )
            .unwrap();
            for definition in ENTITY_SPEC_DEFINITIONS {
                for id in [owner, "shared"] {
                    let path = root.join(definition.default_rel_path(id));
                    fs::create_dir_all(path.parent().unwrap()).unwrap();
                    let mut data = json!({"hullId":"core","baseHullId":"core","projectileSpecId":"core","owner":owner,"items":[owner]});
                    data[definition.id_field] = json!(id);
                    if owner == "local"
                        && id == "shared"
                        && definition.entity_kind == EntityKind::Ship
                    {
                        data.as_object_mut().unwrap().remove("hullId");
                    }
                    io::write_utf8_no_bom(&path, &data.to_string()).unwrap();
                }
            }
        }
        for relative in [
            "data/weapons/weapon_data.csv",
            "data/characters/skills/skill_data.csv",
        ] {
            io::write_utf8_no_bom(&local.join(relative), "id,name\nregistered,Registered\n")
                .unwrap();
        }
        let reference = open_project_session_traced(
            &reference,
            Some(&work),
            &mut PerformanceTrace::new("validation.reference"),
        )
        .unwrap();
        let local = open_project_session_traced(
            &local,
            Some(&work),
            &mut PerformanceTrace::new("validation.local"),
        )
        .unwrap();
        project::set_reference_order(vec![reference.session_id.clone(), local.session_id.clone()])
            .unwrap();
        project::set_reference_sources(from_ref(&reference.session_id)).unwrap();
        let requests = ENTITY_SPEC_DEFINITIONS
            .iter()
            .flat_map(|definition| {
                ["core", "reference", "local", "shared", "registered"].map(|id| {
                    CsvValidationEntity {
                        kind: definition.entity_kind,
                        id: id.into(),
                    }
                })
            })
            .collect::<Vec<_>>();
        for _ in 0..2 {
            let result = query_csv_validation(
                &local.session_id,
                requests
                    .iter()
                    .map(|request| CsvValidationEntity {
                        kind: request.kind,
                        id: request.id.clone(),
                    })
                    .collect(),
                vec![],
                vec![],
                vec![],
            )
            .unwrap();
            for definition in ENTITY_SPEC_DEFINITIONS {
                let kind = serde_json::to_value(definition.entity_kind).unwrap();
                let kind = kind.as_str().unwrap();
                for owner in ["core", "reference", "local"] {
                    assert_eq!(result.entities[&format!("{kind}:{owner}")]["owner"], owner);
                }
                assert_eq!(
                    result.entities[&format!("{kind}:shared")]["owner"],
                    if definition.entity_kind == EntityKind::Skill {
                        "reference"
                    } else {
                        "local"
                    }
                );
                let expected = match definition.entity_kind {
                    EntityKind::System => json!(["local"]),
                    EntityKind::Skill => json!(["reference"]),
                    _ => json!(["core", "reference", "local"]),
                };
                assert_eq!(
                    result.entities[&format!("{kind}:shared")]["items"],
                    expected
                );
                assert!(!result.entities.contains_key(&format!("{kind}:registered")));
            }
        }
        for definition in ENTITY_SPEC_DEFINITIONS {
            let path = core.join(definition.default_rel_path("core"));
            assert_eq!(work_counts::count("read", &path), 1);
            assert_eq!(work_counts::count("parse", &path), 1);
        }
        project::set_reference_sources(&[]).unwrap();
        project::set_reference_order(vec![]).unwrap();
        release_project_session(&local.session_id).unwrap();
        release_project_session(&reference.session_id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn batch_validation_checks_each_missing_layer_directory_once() {
        let work = project_workspace("validation_layer_batch");
        let root = work.join("mods/local");
        let core = work.join("starsector-core");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(&core).unwrap();
        let mut ids = Vec::new();
        for index in 0..64 {
            let id = format!("sample_{index}");
            fs::write(
                root.join(format!("data/hulls/{id}.ship")),
                json!({"hullId":id,"width":index}).to_string(),
            )
            .unwrap();
            ids.push(id);
        }
        let manifest = open_project_session_traced(
            &root,
            Some(&work),
            &mut PerformanceTrace::new("validation.layers"),
        )
        .unwrap();
        let read = || {
            query_csv_validation(
                &manifest.session_id,
                ids.iter()
                    .map(|id| CsvValidationEntity {
                        kind: EntityKind::Ship,
                        id: id.clone(),
                    })
                    .collect(),
                vec![],
                vec![],
                vec![],
            )
            .unwrap()
        };
        let directory = core.join("data/hulls");
        let before = work_counts::count("layer-directory", &directory);
        let result = read();
        assert_eq!(result.entities.len(), 64);
        assert_eq!(result.entities["ship:sample_63"]["width"], 63);
        assert_eq!(
            work_counts::count("layer-directory", &directory) - before,
            1
        );
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join("sample_0.ship"),
            r#"{hullId:"sample_0",inherited:true}"#,
        )
        .unwrap();
        let next = read();
        assert_eq!(next.entities["ship:sample_0"]["inherited"], true);
        assert_eq!(next.entities["ship:sample_0"]["width"], 0);
        assert_eq!(
            work_counts::count("layer-directory", &directory) - before,
            2
        );
        release_project_session(&manifest.session_id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn csv_validation_resolves_specs_images_sources_and_script_entries() {
        let root = project_workspace("csv_validation_sources");
        for directory in ["graphics/icons", "data/hulls", "data/scripts"] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        io::write_utf8_no_bom(
            &root.join("mod_info.json"),
            r#"{"id":"sample","jars":["sample.jar"]}"#,
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hulls/ship_data.csv"),
            "id,name,mass,shield type\nentry,Sample,100,NONE\n",
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/hulls/entry.ship"),
            r#"{"hullId":"entry","hullSize":"FRIGATE"}"#,
        )
        .unwrap();
        io::write_utf8_no_bom(
            &root.join("data/scripts/Sample.java"),
            "package data.scripts; class Sample {}",
        )
        .unwrap();
        fs::write(root.join("graphics/icons/a.png"), [1]).unwrap();
        let entry = b"sample/Archived.class";
        let mut archive = vec![0; 46];
        archive[..4].copy_from_slice(b"PK\x01\x02");
        archive[28..30].copy_from_slice(&(entry.len() as u16).to_le_bytes());
        archive.extend(entry);
        let mut end = vec![0; 22];
        end[..4].copy_from_slice(b"PK\x05\x06");
        archive.extend(end);
        fs::write(root.join("sample.jar"), archive).unwrap();
        let manifest =
            open_project_session_traced(&root, None, &mut PerformanceTrace::new("validation.test"))
                .unwrap();
        let request = || {
            query_csv_validation(
                &manifest.session_id,
                vec![
                    CsvValidationEntity {
                        kind: EntityKind::Ship,
                        id: "entry".into(),
                    },
                    CsvValidationEntity {
                        kind: EntityKind::Ship,
                        id: "entry".into(),
                    },
                    CsvValidationEntity {
                        kind: EntityKind::Ship,
                        id: "missing".into(),
                    },
                ],
                vec!["csv:ships.id".into()],
                vec![
                    "graphics/icons/a.png".into(),
                    "graphics/icons/missing.png".into(),
                ],
                vec![
                    "data.scripts.Sample".into(),
                    "sample.Archived".into(),
                    "sample.Missing".into(),
                ],
            )
        };
        for _ in 0..2 {
            let result = request().unwrap();
            assert_eq!(result.entities.len(), 1);
            assert_eq!(result.entities["ship:entry"]["hullSize"], "FRIGATE");
            assert!(result.sources["csv:ships.id"].contains(&"entry".to_string()));
            assert!(result.files["graphics/icons/a.png"]);
            assert!(!result.files["graphics/icons/missing.png"]);
            assert!(result.classes["data.scripts.Sample"]);
            assert!(result.classes["sample.Archived"]);
            assert!(!result.classes["sample.Missing"]);
        }
        let spec_path = root.join("data/hulls/entry.ship");
        assert_eq!(work_counts::count("read", &spec_path), 1);
        assert_eq!(work_counts::count("parse", &spec_path), 1);
        assert_eq!(work_counts::count("read", &root.join("sample.jar")), 2);
        assert!(
            query_csv_validation(
                &manifest.session_id,
                Vec::new(),
                Vec::new(),
                vec!["../outside.png".into()],
                Vec::new()
            )
            .is_err()
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
