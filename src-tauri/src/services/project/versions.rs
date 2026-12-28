use super::model::{self, MISSION_LIST_REL_PATH, ProjectSession};
use super::session::csv_tables;
use super::sources::SourceReader;
use crate::domain::entity_definitions::{ENTITY_SPEC_DEFINITIONS, FACTION_SPEC_DEFINITION};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::FileVersion;
use std::collections::BTreeSet;
use std::fs::{self, DirEntry};
use std::path::{Path, PathBuf};

const FACTION_INDEX: &str = "data/world/factions/factions.csv";
pub(super) const MISSIONS: &str = "data/missions";

pub(super) fn project_paths() -> impl Iterator<Item = &'static str> {
    ["mod_info.json", FACTION_INDEX, MISSION_LIST_REL_PATH]
        .into_iter()
        .chain(model::csv_table_specs().iter().map(|spec| spec.rel_path))
}

// A removed index row may leave its file on disk and in the watch list.
// Only resolve the retained index for projects with out-of-directory factions.
fn indexed_factions(
    session: &ProjectSession,
    boundary: &FsRootBoundary,
) -> AppResult<BTreeSet<String>> {
    if session
        .source_versions
        .get(FACTION_INDEX)
        .is_some_and(|version| version.fingerprint.is_none())
        || !session.documents.keys().any(|relative| {
            Path::new(relative).extension().is_some_and(|extension| {
                extension.eq_ignore_ascii_case(FACTION_SPEC_DEFINITION.extension_without_dot())
            }) && !FACTION_SPEC_DEFINITION.path_matches(relative)
        })
    {
        return Ok(BTreeSet::new());
    }
    let table = csv_tables::read_retained_csv(session, FACTION_INDEX)?;
    Ok(io::faction_index_entries(boundary, &table)?
        .into_iter()
        .map(|entry| io::forward_slash_relative_path(boundary.root(), &entry.path))
        .collect())
}

/// Capture immediate members, including empty mission directories.
pub(super) fn mission_entries(reader: &SourceReader) -> AppResult<Vec<DirEntry>> {
    let missions = reader.path(MISSIONS)?;
    if !missions.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&missions)? {
        let entry = entry?;
        io::validate_walk_entry(&entry.path(), "mission directory")?;
        entries.push(entry);
    }
    Ok(entries)
}

fn new_source(session: &ProjectSession, boundary: &FsRootBoundary) -> AppResult<Option<PathBuf>> {
    let mut reader = SourceReader::for_session(boundary.root())?;
    if let Some(path) = reader.new_document(&session.source_scopes, &session.source_versions)? {
        return Ok(Some(path));
    }
    // Existing mission directory versions already bind every nested member.
    Ok(mission_entries(&reader)?
        .into_iter()
        .map(|entry| entry.path())
        .find(|path| !session.source_versions.contains_key(&reader.key(path))))
}

/// Check every accepted version, including saved text and deleted files. For
/// cross-process identity, retain only the sources loaded on project open.
pub(super) fn verified_project_versions(
    session: &ProjectSession,
    boundary: &FsRootBoundary,
) -> AppResult<Vec<FileVersion>> {
    let versions = session
        .source_versions
        .values()
        .cloned()
        .collect::<Vec<_>>();
    io::verify_versions(&session.manifest.mod_root, &versions)?;
    if let Some(path) = new_source(session, boundary)? {
        return Err(AppError::message(
            "write.version_conflict",
            format!("发现新增的文件或文件夹，请刷新后重试：{}", path.display()),
        )
        .at_path(&path));
    }
    let indexed = indexed_factions(session, boundary)?;
    let loaded = |path: &str| {
        // Each immediate mission directory version includes its complete tree.
        path.rsplit_once('/')
            .is_some_and(|(parent, _)| parent.eq_ignore_ascii_case(MISSIONS))
            || indexed.contains(path)
            || session.documents.contains_key(path)
                && ENTITY_SPEC_DEFINITIONS.iter().any(|spec| {
                    path.ends_with(spec.extension) && spec.path_matches(&path.to_ascii_lowercase())
                })
            || project_paths().any(|registered| path.eq_ignore_ascii_case(registered))
    };
    Ok(session
        .source_versions
        .keys()
        .zip(versions)
        .filter_map(|(path, version)| {
            (version.fingerprint.is_some() && loaded(path)).then_some(version)
        })
        .collect())
}

pub(super) fn version_for_path(session: &ProjectSession, path: &str) -> FileVersion {
    session
        .source_versions
        .get(path)
        .cloned()
        .unwrap_or_else(|| FileVersion {
            path: Path::new(&session.manifest.mod_root)
                .join(path)
                .to_string_lossy()
                .to_string(),
            fingerprint: None,
        })
}

#[cfg(test)]
mod tests {
    use crate::services::project_sync::release_project_session;

    use crate::models::EntityKind;
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::services::project::{PerformanceTrace, open_project_session_traced};
    #[cfg(test)]
    use crate::{io, services};
    #[cfg(test)]
    use std::fs;
    use std::path::Path;

    #[test]
    fn session_versions_cover_mission_directory_and_skin_resource_override() {
        let root = project_workspace("versioned_mission_skin");
        fs::create_dir_all(root.join("data/hulls/skins")).unwrap();
        fs::write(
            root.join("data/hulls/base.ship"),
            r#"{"hullId":"base","spriteName":"graphics/base.png"}"#,
        )
        .unwrap();
        fs::write(
            root.join("data/hulls/skins/skin.skin"),
            r#"{"skinHullId":"skin","baseHullId":"base","spriteName":"graphics/skin.png"}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("data/missions/demo")).unwrap();
        fs::write(
            root.join("data/missions/mission_list.csv"),
            "mission\ndemo\n",
        )
        .unwrap();
        fs::write(
            root.join("data/missions/demo/descriptor.json"),
            "{\"title\":\"demo\"}",
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let skin = services::query_entity(&manifest.session_id, EntityKind::Skin, "skin")
            .unwrap()
            .unwrap();
        assert_eq!(skin.resource_refs["sprite"].rel_path, "graphics/skin.png");
        assert_eq!(skin.base_versions.len(), 1);
        assert!(skin.base_versions[0].fingerprint.is_some());
        let mission =
            services::query_entity_edit_target(&manifest.session_id, EntityKind::Mission, "demo")
                .unwrap()
                .base_versions;
        assert_eq!(mission.len(), 4);
        for relative in [
            "data/missions/demo",
            "data/missions/demo/descriptor.json",
            "data/missions/mission_list.csv",
        ] {
            assert!(
                mission
                    .iter()
                    .any(|version| Path::new(&version.path).ends_with(relative)
                        && version.fingerprint.is_some())
            );
        }
        assert!(mission.iter().any(|version| {
            Path::new(&version.path).ends_with("data/missions/demo/mission_text.txt")
                && version.fingerprint.is_none()
        }));
        io::verify_versions(&manifest.mod_root, &mission).unwrap();
        fs::write(root.join("data/missions/demo/new.txt"), "external").unwrap();
        assert!(io::verify_versions(&manifest.mod_root, &mission).is_err());
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
