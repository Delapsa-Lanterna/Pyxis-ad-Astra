//! Stable source identity across CLI processes. Session IDs and lazy cache state are process-local.
use super::{planned_csv, planned_entities};
use crate::domain::misc_config::{self, MISC_CONFIG_FILES};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary, PathReadBatch};
use crate::models::{EntityIdentityChange, FileVersion};
use crate::services::project;
use crate::services::project::model::ProjectSession;
use crate::services::project::query::external_records;
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core;
use crate::services::project::versions;
use hex::encode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;

fn check(source: &ProjectSession) -> AppResult<([u8; 24], Vec<FileVersion>)> {
    let root = &source.manifest.mod_root;
    io::reset_write_reads(root);
    let boundary = FsRootBoundary::new(Path::new(root), "plan root")?;
    let _paths = PathReadBatch::new(boundary.root());
    let mut versions = versions::verified_project_versions(source, &boundary)?;
    for &kind in MISC_CONFIG_FILES {
        let relative = misc_config::misc_config_path(kind);
        let file = boundary.resolve_relative(relative, "configuration source")?;
        versions.push(io::file_version(&file)?);
    }
    Ok((io::project_directory_identity(boundary.root())?, versions))
}

/// Charge a review to the selected roots, their order, and the records accepted by the project.
pub(in crate::services) fn revision(session_id: &str) -> AppResult<String> {
    let handle = session_handle(session_id)?;
    let current = lock_ready_session(&handle)?.clone();
    let order = project::reference_sources()?;
    let preceding = order.preceding_filter(session_id);
    let mut roots = Vec::new();
    roots.push(json!([current.manifest.mod_root, check(&current)?]));
    for reference in &current.references {
        let source = &reference.session;
        roots.push(json!([
            source.manifest.mod_root,
            preceding(&source.manifest.session_id),
            check(source)?
        ]));
    }
    if let Some(root) = current.manifest.starsector_root.as_deref() {
        let directory = core::core_dir(root)?;
        let data = directory.join("data");
        let identity = io::project_directory_identity(&directory)?;
        roots.push(json!([
            root,
            io::project_directory_identity(Path::new(root))?,
            identity,
            core::verified_data_version(root, identity, &data)?
        ]));
    }
    if current.reference_revision != project::reference_revision(Some(session_id))? {
        return Err(AppError::message(
            "plan.stale",
            "Project references changed during review",
        ));
    }
    Ok(encode(Sha256::digest(serde_json::to_vec(&roots)?)))
}

/// Compose all local edits in one root transaction and preserve their original order in the review.
pub(in crate::services) fn stage(
    session: &str,
    operations: &[Value],
    builder: &mut FileChangeSetBuilder,
) -> AppResult<(Vec<Value>, String, Vec<EntityIdentityChange>)> {
    let mut tables = false;
    let mut files = false;
    let mut structural = false;
    for operation in operations {
        let name = operation["kind"].as_str().unwrap_or("");
        if matches!(
            operation["operation"].as_str(),
            Some("create" | "rename" | "delete")
        ) {
            structural = true;
        } else if external_records::csv_kind(name).is_some() {
            tables = true;
        } else if external_records::file_kind(name).is_some()
            || matches!(name, "modInfo" | "config")
        {
            files = true;
        } else {
            return Err(AppError::message(
                "plan.invalid",
                format!("Unsupported record kind: {name}"),
            ));
        }
    }
    let (changes, identities) = if structural || files {
        // Share a single candidate snapshot across JSON edits, registrations and CSV fields.
        planned_entities::stage(session, operations, builder)?
    } else if tables {
        (
            planned_csv::stage(session, operations, builder)?,
            Vec::new(),
        )
    } else {
        (Vec::new(), Vec::new())
    };
    Ok((changes, revision(session)?, identities))
}

#[cfg(test)]
mod tests {
    use super::{core, revision};
    use crate::domain::entity_definitions::ENTITY_SPEC_DEFINITIONS;
    use crate::io::FileChangeSetBuilder;
    use crate::services::project::test_support::project_workspace;
    use crate::services::{project, project_sync};
    use crate::test_support::{self, work_counts};
    use std::fs::{self, File};
    use std::path::Path;
    use std::slice;

    fn fresh_revision(root: &Path) -> String {
        let session = project::open_reader_session(root, None).unwrap().session_id;
        let result = revision(&session).unwrap();
        project_sync::release_project_session(&session).unwrap();
        result
    }

    #[test]
    fn review_refuses_a_stale_core_product_until_the_changed_source_is_accepted() {
        let work = project_workspace("review_core_product");
        let local = work.join("local");
        let game = work.to_string_lossy();
        let directory = work.join("starsector-core/data/weapons");
        fs::create_dir_all(&directory).unwrap();
        fs::create_dir(&local).unwrap();
        fs::write(directory.join("sample.wpn"), "{id:'sample',power:1}").unwrap();
        let id = project::open_reader_session(&local, Some(&work))
            .unwrap()
            .session_id;
        let mut results = Vec::new();
        for (name, text) in [
            ("sample.wpn", Some("{id:'sample',power:2}")),
            ("new.wpn", Some("{id:'new'}")),
            ("sample.wpn", None),
            ("sample.wpn", Some("{id:'sample',power:3}")),
        ] {
            core::load_core_weapon_specs(&game).unwrap();
            let before = revision(&id).unwrap();
            let path = directory.join(name);
            if let Some(text) = text {
                fs::write(&path, text).unwrap();
            } else {
                fs::remove_file(&path).unwrap();
            }
            results.push(revision(&id));
            core::prepare_core_source_refresh(&game, &[format!("data/weapons/{name}")], false)
                .unwrap();
            core::load_core_weapon_specs(&game).unwrap();
            assert_ne!(revision(&id).unwrap(), before);
        }
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
        for result in results {
            assert_eq!(result.unwrap_err().code(), "write.version_conflict");
        }
    }

    #[test]
    #[cfg(windows)]
    fn review_checks_new_core_documents_in_a_directory_with_different_casing() {
        let work = project_workspace("review_case_alias");
        let local = work.join("local");
        let game = work.to_string_lossy();
        let directory = work.join("starsector-core/Data/Weapons");
        fs::create_dir_all(&directory).unwrap();
        fs::create_dir(&local).unwrap();
        fs::write(directory.join("base.wpn"), "{id:'base'}").unwrap();
        let id = project::open_reader_session(&local, Some(&work))
            .unwrap()
            .session_id;
        assert!(
            core::load_core_weapon_specs(&game)
                .unwrap()
                .contains_key("base")
        );
        let initial = revision(&id).unwrap();
        fs::write(directory.join("new.wpn"), "{id:'new'}").unwrap();
        let stale = revision(&id);
        core::prepare_core_source_refresh(&game, &["Data/Weapons/new.wpn".into()], false).unwrap();
        let updated = core::load_core_weapon_specs(&game).unwrap();
        let fresh = revision(&id);
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
        assert_eq!(stale.unwrap_err().code(), "write.version_conflict");
        assert!(updated.contains_key("new"));
        assert_ne!(fresh.unwrap(), initial);
    }

    #[test]
    #[cfg(windows)]
    fn review_checks_core_tables_created_with_a_new_directory_spelling() {
        let work = project_workspace("review_case_table");
        let local = work.join("local");
        let game = work.to_string_lossy();
        let data = work.join("starsector-core/data");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir(&local).unwrap();
        let id = project::open_reader_session(&local, Some(&work))
            .unwrap()
            .session_id;
        let table = || core::load_core_csv_table(&game, "data/weapons/weapon_data.csv").unwrap();
        assert!(table().is_none());
        let initial = revision(&id).unwrap();
        fs::create_dir(data.join("Weapons")).unwrap();
        fs::write(data.join("Weapons/Weapon_Data.csv"), "id,name\none,One\n").unwrap();
        let stale = revision(&id);
        core::prepare_core_source_refresh(&game, &["data/Weapons/Weapon_Data.csv".into()], false)
            .unwrap();
        let accepted = table();
        let fresh = revision(&id);
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
        assert_eq!(stale.unwrap_err().code(), "write.version_conflict");
        assert_eq!(accepted.unwrap().rows[0].data["id"], "one");
        assert_ne!(fresh.unwrap(), initial);
    }

    #[test]
    fn review_rechecks_new_spec_and_mission_sources_before_the_watcher_runs() {
        if test_support::isolated_test() {
            return;
        }
        let work = project_workspace("review_new_sources");
        let local = work.join("local");
        let upstream = work.join("upstream");
        let open = |root: &Path| {
            fs::create_dir_all(root.join("data/weapons")).unwrap();
            fs::write(root.join("data/weapons/base.wpn"), "{id:'base',power:1}").unwrap();
            project::open_reader_session(root, None).unwrap().session_id
        };
        let id = open(&local);
        let reference = open(&upstream);
        project::set_reference_sources(slice::from_ref(&reference)).unwrap();
        let before = revision(&id).unwrap();
        let mut results = Vec::new();
        for root in [&local, &upstream] {
            let existing = root.join("data/weapons/base.wpn");
            fs::write(&existing, "{id:'base',power:2}").unwrap();
            results.push(revision(&id));
            fs::remove_file(&existing).unwrap();
            results.push(revision(&id));
            fs::write(&existing, "{id:'base',power:1}").unwrap();
            let specs = ENTITY_SPEC_DEFINITIONS.iter().flat_map(|spec| {
                spec.source_dirs()
                    .iter()
                    .map(move |directory| format!("{directory}/new{}", spec.extension))
            });
            for path in specs.chain(["data/missions/new".into(), "data/missions/extra.txt".into()])
            {
                let target = root.join(path);
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                if target.extension().is_some() {
                    fs::write(&target, "{id:'new'}").unwrap();
                    results.push(revision(&id));
                    fs::remove_file(target).unwrap();
                } else {
                    fs::create_dir(&target).unwrap();
                    results.push(revision(&id));
                    fs::remove_dir(target).unwrap();
                }
                assert_eq!(revision(&id).unwrap(), before);
            }
        }
        project::set_reference_sources(&[]).unwrap();
        project_sync::release_project_session(&id).unwrap();
        project_sync::release_project_session(&reference).unwrap();
        work.close().unwrap();
        for result in results {
            assert_eq!(result.unwrap_err().code(), "write.version_conflict");
        }
    }

    #[test]
    fn review_checks_core_bytes_after_timestamp_restoration_and_directory_changes() {
        let work = project_workspace("review_core_tree");
        let local = work.join("local");
        let data = work.join("starsector-core/data");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir(&local).unwrap();
        let target = data.join("payload");
        for index in 0..96 {
            fs::write(data.join(format!("item-{index}")), [index]).unwrap();
        }
        fs::write(&target, "alpha").unwrap();
        let initial_time = fs::metadata(&target).unwrap().modified().unwrap();
        let id = project::open_reader_session(&local, Some(&work))
            .unwrap()
            .session_id;
        let initial = revision(&id).unwrap();
        assert_eq!(revision(&id).unwrap(), initial);
        fs::write(&target, "omega").unwrap();
        File::options()
            .write(true)
            .open(&target)
            .unwrap()
            .set_modified(initial_time)
            .unwrap();
        assert_ne!(revision(&id).unwrap(), initial);
        fs::remove_file(&target).unwrap();
        assert_ne!(revision(&id).unwrap(), initial);
        fs::write(&target, "alpha").unwrap();
        fs::create_dir(data.join("empty")).unwrap();
        assert_ne!(revision(&id).unwrap(), initial);
        fs::remove_dir(data.join("empty")).unwrap();
        assert_eq!(revision(&id).unwrap(), initial);
        assert_eq!(work_counts::count("read", &target), 5);
        for index in 0..96 {
            assert_eq!(
                work_counts::count("read", &data.join(format!("item-{index}"))),
                6
            );
        }
        project_sync::release_project_session(&id).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn review_rejects_replaced_core_with_identical_bytes_after_reopen() {
        let work = project_workspace("plan_core_identity");
        let root = work.join("project");
        let core = work.join("starsector-core");
        fs::create_dir(&root).unwrap();
        let install = || {
            fs::create_dir_all(core.join("data/config")).unwrap();
            fs::write(core.join("data/config/settings.json"), "{}").unwrap();
        };
        let read = || {
            let id = project::open_reader_session(&root, Some(&work))
                .unwrap()
                .session_id;
            let result = revision(&id).unwrap();
            project_sync::release_project_session(&id).unwrap();
            result
        };
        install();
        let initial = read();
        assert_eq!(read(), initial);
        fs::rename(&core, work.join("previous")).unwrap();
        install();
        assert_ne!(read(), initial);
        work.close().unwrap();
    }

    #[test]
    fn review_after_saves_matches_reopen_and_checks_retained_versions() {
        let root = project_workspace("plan_source_scope");
        fs::create_dir_all(root.join("data/config")).unwrap();
        fs::create_dir_all(root.join("data/custom")).unwrap();
        fs::create_dir_all(root.join("data/weapons")).unwrap();
        fs::create_dir_all(root.join("data/world/factions")).unwrap();
        fs::create_dir_all(root.join("data/missions/demo")).unwrap();
        #[cfg(windows)]
        fs::create_dir_all(root.join("data/ShipSystems/wpn")).unwrap();
        fs::write(root.join("data/weapons/old.wpn"), "{id:'old'}").unwrap();
        let session = project::open_reader_session(&root, None)
            .unwrap()
            .session_id;
        let mut before = revision(&session).unwrap();
        for (path, content, changes_review) in [
            ("notes.txt", Some("saved"), false),
            ("data/config/settings.json", Some("{}"), true),
            ("data/missions/demo/notes.txt", Some("body"), true),
            (
                "data/weapons/weapon_data.csv",
                Some("id,name\nold,Old\n"),
                true,
            ),
            ("data/weapons/old.wpn", None, true),
            (
                "data/world/factions/factions.csv",
                Some("id,file\ndemo,data/custom/demo.faction\n"),
                true,
            ),
            ("data/custom/demo.faction", Some("{id:'demo'}"), true),
            ("data/world/factions/factions.csv", Some("id,file\n"), true),
            ("data/custom/unused.wpn", Some("{id:'unused'}"), false),
            #[cfg(windows)]
            ("data/ShipSystems/wpn/alias.wpn", Some("{id:'alias'}"), true),
        ] {
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            builder.text_file(path, content.map(String::from)).unwrap();
            project::invalidate_project_session(&session, &builder.apply().unwrap()).unwrap();
            let after = revision(&session).unwrap();
            assert_eq!(after, fresh_revision(&root), "{path}: {content:?}");
            assert_eq!(after != before, changes_review, "{path}: {content:?}");
            before = after;
        }
        fs::write(root.join("notes.txt"), "external").unwrap();
        assert_eq!(
            revision(&session).unwrap_err().code(),
            "write.version_conflict"
        );
        project_sync::release_project_session(&session).unwrap();
        root.close().unwrap();
    }
}
