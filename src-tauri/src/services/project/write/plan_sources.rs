//! Stable source identity across CLI processes. Session IDs and lazy cache state are process-local.
use super::{planned_csv, planned_entities};
use crate::domain::misc_config::{self, MISC_CONFIG_FILES};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FileChangeSetBuilder, FsRootBoundary};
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
    let mut versions = versions::verified_project_versions(source, &boundary)?;
    for &kind in MISC_CONFIG_FILES {
        let relative = misc_config::misc_config_path(kind);
        let file = boundary.resolve_relative(relative, "configuration source")?;
        versions.push(io::file_version(&file)?);
    }
    Ok((io::project_directory_identity(boundary.root())?, versions))
}

/// Charge a review to the selected roots, their order, and the records accepted by the project.
fn revision(session_id: &str) -> AppResult<String> {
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
        roots.push(json!([
            root,
            io::project_directory_identity(Path::new(root))?,
            io::project_directory_identity(&directory)?,
            io::file_version(&data)?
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
    use super::revision;
    use crate::io::FileChangeSetBuilder;
    use crate::services::project::test_support::project_workspace;
    use crate::services::{project, project_sync};
    use std::fs;
    use std::path::Path;

    fn fresh_revision(root: &Path) -> String {
        let session = project::open_reader_session(root, None).unwrap().session_id;
        let result = revision(&session).unwrap();
        project_sync::release_project_session(&session).unwrap();
        result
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
