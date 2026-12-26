use super::sources::owner_session;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::code_editor::CodeLayout;
use crate::models::{WindowIdentity, windows_path_key};
use crate::services::project;
use crate::{app_data_dir, parsers};
use hex::encode;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

fn location(directory: &Path, identity: WindowIdentity) -> AppResult<PathBuf> {
    let session = owner_session(identity)?;
    let manifest = project::current_project_manifest(&session)?;
    let key = windows_path_key(&manifest.mod_root);
    let name = format!("{}.json", encode(Sha256::digest(key.as_bytes())));
    io::canonical_path(&directory.join("code-editor").join(name), "Code layout")
}

// The stored reference identifies a source, never an authorization to open that root.
// Restoration selects a published source and uses its normal text or snapshot reader.
fn validate(value: &CodeLayout) -> AppResult<()> {
    if !(9..=36).contains(&value.view.size)
        || !matches!(value.view.indent, -1 | 0 | 2 | 4 | 8)
        || value.active.is_some_and(|index| index >= value.tabs.len())
        || value.split.as_ref().is_some_and(|split| {
            split.tab >= value.tabs.len() || !(0.0 < split.ratio && split.ratio < 1.0)
        })
    {
        return Err(AppError::message(
            "code_editor.layout",
            "代码编辑器布局或文件位置无效",
        ));
    }
    for tab in &value.tabs {
        io::validate_safe_relative_path(Path::new(&tab.path), "Code tab")?;
    }
    for branch in &value.branches {
        for path in branch
            .expanded
            .iter()
            .chain(&branch.directory)
            .chain(&branch.selected)
        {
            io::validate_safe_relative_path(Path::new(path), "Code tree")?;
        }
    }
    Ok(())
}
fn read(file: &Path) -> AppResult<Option<CodeLayout>> {
    if !file.try_exists()? {
        return Ok(None);
    }
    let value = parsers::parse_persisted_json(&io::read_utf8_no_bom(file)?)
        .map_err(|error| AppError::context("读取代码编辑器布局失败", error).at_path(file))?;
    validate(&value).map_err(|error| error.at_path(file))?;
    Ok(Some(value))
}
fn save(file: &Path, value: &CodeLayout) -> AppResult<()> {
    validate(value)?;
    fs::create_dir_all(file.parent().expect("code layout directory"))?;
    io::publish_config_file(file, serde_json::to_string_pretty(value)?)
}
pub fn read_layout(app: &AppHandle, identity: WindowIdentity) -> AppResult<Option<CodeLayout>> {
    read(&location(&app_data_dir::data_directory(app)?, identity)?)
}
pub fn save_layout(app: &AppHandle, identity: WindowIdentity, value: &CodeLayout) -> AppResult<()> {
    save(
        &location(&app_data_dir::data_directory(app)?, identity)?,
        value,
    )
}
#[cfg(test)]
#[path = "reading_tests.rs"]
mod tests;
