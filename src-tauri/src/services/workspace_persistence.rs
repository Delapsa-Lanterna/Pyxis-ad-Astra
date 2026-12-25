use crate::errors::{AppError, AppResult};
use crate::io::{FsRootBoundary, publish_config_file, read_utf8_no_bom};
use crate::models::PersistedWorkspace;
use crate::{app_data_dir, parsers};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

const WORKSPACE_FILE: &str = "workspace.json";

/// Captures the existing physical roots recorded in the persisted workspace.
pub fn load_persisted_workspace_roots(app_data_dir: &Path) -> AppResult<Vec<PathBuf>> {
    let workspace = load_workspace(app_data_dir)?;
    workspace
        .mods
        .iter()
        .map(|entry| entry.mod_root.as_str())
        .chain(workspace.starsector_root.iter().map(String::as_str))
        .map(Path::new)
        .filter(|root| root.is_dir())
        .map(|root| {
            FsRootBoundary::new(root, "workspace directory")
                .map(|boundary| boundary.root().to_path_buf())
        })
        .collect()
}

pub fn load_app_workspace(app_handle: &AppHandle) -> AppResult<PersistedWorkspace> {
    let app_data = app_data_dir::data_directory(app_handle)?;
    load_workspace(&app_data)
}

pub fn save_app_workspace(app_handle: &AppHandle, state: &PersistedWorkspace) -> AppResult<()> {
    let app_data = app_data_dir::data_directory(app_handle)?;
    save_workspace(&app_data, state)
}

pub fn load_workspace(app_data_dir: &Path) -> AppResult<PersistedWorkspace> {
    let path = app_data_dir.join(WORKSPACE_FILE);
    if !path.exists() {
        return Ok(PersistedWorkspace::default());
    }
    let text = read_utf8_no_bom(&path)?;
    parsers::parse_persisted_json::<PersistedWorkspace>(&text).map_err(|error| {
        AppError::context(
            format!("解析工作区状态文件失败 ({})", path.display()),
            error,
        )
        .at_path(&path)
    })
}

pub fn save_workspace(app_data_dir: &Path, state: &PersistedWorkspace) -> AppResult<()> {
    fs::create_dir_all(app_data_dir).map_err(|error| {
        AppError::context(
            format!("创建工作区状态目录失败 ({})", app_data_dir.display()),
            error.into(),
        )
    })?;
    let path = app_data_dir.join(WORKSPACE_FILE);
    let json = serde_json::to_string_pretty(state)?;
    publish_config_file(&path, json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::write_utf8_no_bom;
    use crate::models::PersistedMod;
    #[cfg(windows)]
    use crate::test_support::file_formats;
    use crate::test_support::{TestWorkspace, work_counts};
    use std::collections::BTreeMap;

    #[test]
    fn load_returns_default_when_file_missing() {
        let dir = TestWorkspace::new("ws_missing");
        let result = load_workspace(&dir).unwrap();
        assert!(result.mods.is_empty());
        dir.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn workspace_publish_preserves_last_complete_session() {
        let root = TestWorkspace::new("workspace_publication");
        save_workspace(&root, &PersistedWorkspace::default()).unwrap();
        let next = PersistedWorkspace {
            starsector_root: Some("D:/星区".into()),
            ..Default::default()
        };
        file_formats::check_config_publication(&root.join(WORKSPACE_FILE), || {
            save_workspace(&root, &next)
        });
        assert_eq!(
            load_workspace(&root).unwrap().starsector_root,
            next.starsector_root
        );
        root.close().unwrap();
    }

    #[test]
    fn save_then_load_roundtrips() {
        let dir = TestWorkspace::new("ws_roundtrip");
        let state = PersistedWorkspace {
            mods: [None, Some(false), Some(true)]
                .into_iter()
                .map(|referenceable| PersistedMod {
                    mod_root: "D:/mods/test".to_string(),
                    display_name: "Test Mod".to_string(),
                    version: "1.0".to_string(),
                    referenceable,
                })
                .collect(),
            starsector_root: Some("D:/Starsector".to_string()),
            game_mods: vec![],
            game_warnings: vec![],
            column_widths: BTreeMap::from([(
                "D:/mods/test".to_string(),
                BTreeMap::from([(
                    "ships".to_string(),
                    BTreeMap::from([("id".to_string(), 120.0)]),
                )]),
            )]),
        };
        save_workspace(&dir, &state).unwrap();
        let loaded = load_workspace(&dir).unwrap();
        assert_eq!(loaded.mods.len(), 3);
        assert_eq!(
            loaded
                .mods
                .iter()
                .map(|entry| entry.referenceable)
                .collect::<Vec<_>>(),
            vec![None, Some(false), Some(true)]
        );
        assert_eq!(loaded.mods[0].display_name, "Test Mod");
        assert_eq!(loaded.column_widths["D:/mods/test"]["ships"]["id"], 120.0);
        dir.close().unwrap();
    }

    #[test]
    fn load_ignores_removed_navigation_fields() {
        let dir = TestWorkspace::new("ws_legacy_navigation");
        let workspace_path = dir.join(WORKSPACE_FILE);
        write_utf8_no_bom(
            &workspace_path,
            r#"{
  "mods": [],
  "activeModRoot": "D:/mods/test",
  "currentView": "table",
  "expandedMods": ["D:/mods/test"],
  "starsectorRoot": null,
  "gameMods": [],
  "gameWarnings": [],
  "columnWidths": {}
}"#,
        )
        .unwrap();

        let loaded = load_workspace(&dir).unwrap();
        assert!(loaded.mods.is_empty());
        assert!(loaded.starsector_root.is_none());
        dir.close().unwrap();
    }

    #[test]
    fn load_reports_corrupted_json() {
        let dir = TestWorkspace::new("ws_corrupted");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(&dir.join("workspace.json"), "not valid json{{{").unwrap();
        let result = load_workspace(&dir);
        assert!(result.is_err());
        dir.close().unwrap();
    }

    #[test]
    fn captured_roots_follow_one_persisted_snapshot() {
        let app_data = TestWorkspace::new("persisted_root_capture");
        let mod_root = app_data.outer().join("saved_mod");
        let game_root = app_data.outer().join("saved_game");
        let unsaved_root = app_data.outer().join("unsaved_mod");
        for root in [&mod_root, &game_root, &unsaved_root] {
            fs::create_dir(root).unwrap();
        }
        let state = PersistedWorkspace {
            mods: vec![
                PersistedMod {
                    mod_root: mod_root.to_string_lossy().into_owned(),
                    display_name: "Saved".into(),
                    version: String::new(),
                    referenceable: None,
                },
                PersistedMod {
                    mod_root: app_data
                        .outer()
                        .join("missing")
                        .to_string_lossy()
                        .into_owned(),
                    display_name: "Missing".into(),
                    version: String::new(),
                    referenceable: None,
                },
            ],
            starsector_root: Some(game_root.to_string_lossy().into_owned()),
            ..Default::default()
        };
        save_workspace(&app_data, &state).unwrap();
        let path = app_data.join(WORKSPACE_FILE);
        let before = work_counts::count("read", &path);
        let roots = load_persisted_workspace_roots(&app_data).unwrap();
        assert_eq!(work_counts::count("read", &path) - before, 1);
        assert_eq!(
            roots,
            vec![
                mod_root.canonicalize().unwrap(),
                game_root.canonicalize().unwrap()
            ]
        );
        let mut changed = state;
        changed.mods.clear();
        save_workspace(&app_data, &changed).unwrap();
        assert_eq!(roots.len(), 2);
        assert_eq!(
            load_persisted_workspace_roots(&app_data).unwrap(),
            vec![game_root.canonicalize().unwrap()]
        );
        write_utf8_no_bom(&path, "{").unwrap();
        assert_eq!(
            load_persisted_workspace_roots(&app_data)
                .unwrap_err()
                .code(),
            "parse.json"
        );
        fs::remove_file(path).unwrap();
        assert!(
            load_persisted_workspace_roots(&app_data)
                .unwrap()
                .is_empty()
        );
        app_data.close().unwrap();
    }
}
