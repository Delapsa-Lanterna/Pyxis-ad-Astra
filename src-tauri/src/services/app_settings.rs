use crate::errors::{AppError, AppResult};
use crate::io::{
    FsRootBoundary, publish_config_file, read_utf8_no_bom, validate_safe_absolute_path,
};
use crate::models::{AppSettings, CacheLimits, SettingsSnapshot};
#[cfg(test)]
use crate::services::app_lifecycle::resolve_existing_log_directory;
use crate::{app_data_dir, diagnostics, parsers};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Result};

const SETTINGS_FILE: &str = "settings.json";
mod system_fonts;
pub use system_fonts::query_system_fonts;
static ALLOW_CORE_EDITING: AtomicBool = AtomicBool::new(false);
static SETTINGS_REVISION: AtomicU64 = AtomicU64::new(0);
static SETTINGS_WRITE_LOCK: Mutex<()> = Mutex::new(());
static SETTINGS_SNAPSHOT: LazyLock<Mutex<Option<SettingsSnapshot>>> =
    LazyLock::new(|| Mutex::new(None));

fn snapshot_state() -> AppResult<MutexGuard<'static, Option<SettingsSnapshot>>> {
    SETTINGS_SNAPSHOT.lock().map_err(|_| {
        AppError::message(
            "settings.snapshot_poisoned",
            "settings snapshot unavailable",
        )
    })
}

pub fn starsector_root() -> AppResult<Option<String>> {
    Ok(snapshot_state()?
        .as_ref()
        .and_then(|snapshot| snapshot.value.starsector_root.clone()))
}

pub fn java_executable() -> AppResult<Option<String>> {
    Ok(snapshot_state()?
        .as_ref()
        .and_then(|snapshot| snapshot.value.java_executable.clone()))
}

pub fn read_settings(
    app: &AppHandle,
    resolve_log_directory: impl FnOnce(&Path, &str) -> AppResult<PathBuf>,
    apply_runtime: impl FnOnce(&AppSettings) -> AppResult<bool>,
) -> AppResult<SettingsSnapshot> {
    read_settings_with(
        || {
            Ok(load_settings_report(
                &app_data_dir::data_directory(app)?,
                resolve_log_directory,
            ))
        },
        apply_runtime,
        |snapshot| app.emit("app-settings-changed", snapshot),
    )
}

fn read_settings_with(
    load: impl FnOnce() -> AppResult<(AppSettings, Vec<String>)>,
    apply_runtime: impl FnOnce(&AppSettings) -> AppResult<bool>,
    notify: impl FnOnce(&SettingsSnapshot) -> Result<()>,
) -> AppResult<SettingsSnapshot> {
    let _guard = SETTINGS_WRITE_LOCK
        .lock()
        .map_err(|_| AppError::message("settings.lock_poisoned", "settings write lock poisoned"))?;
    if let Some(snapshot) = snapshot_state()?.clone() {
        return Ok(snapshot);
    }
    let (value, diagnostics) = load()?;
    let snapshot = commit_snapshot(value, apply_runtime, notify)?;
    drop(_guard);
    diagnostics.into_iter().for_each(|message| {
        diagnostics::failure(
            "settings.recovered",
            AppError::message("settings.recovered", message),
            json!({"phase":"read"}),
        )
    });
    Ok(snapshot)
}

fn commit_snapshot(
    value: AppSettings,
    apply_runtime: impl FnOnce(&AppSettings) -> AppResult<bool>,
    notify: impl FnOnce(&SettingsSnapshot) -> Result<()>,
) -> AppResult<SettingsSnapshot> {
    ALLOW_CORE_EDITING.store(value.allow_core_editing, Ordering::Release);
    let performance_monitor_active = apply_runtime(&value)?;
    let snapshot = SettingsSnapshot {
        performance_monitor_active,
        revision: SETTINGS_REVISION.fetch_add(1, Ordering::Relaxed) + 1,
        value,
    };
    *snapshot_state()? = Some(snapshot.clone());
    if let Err(error) = notify(&snapshot) {
        diagnostics::failure(
            "settings.notification_failed",
            error,
            json!({"revision":snapshot.revision}),
        );
    }
    Ok(snapshot)
}
pub fn save_settings_snapshot(
    app: &AppHandle,
    window: &str,
    settings: AppSettings,
    prepare_directory: impl FnOnce(&Path, &str) -> AppResult<PathBuf>,
    apply_runtime: impl FnOnce(&AppSettings) -> AppResult<bool>,
) -> AppResult<SettingsSnapshot> {
    save_settings_with(
        window,
        || app_data_dir::data_directory(app),
        settings,
        prepare_directory,
        apply_runtime,
        |snapshot| app.emit("app-settings-changed", snapshot),
    )
}

fn save_settings_with(
    window: &str,
    app_data: impl FnOnce() -> AppResult<PathBuf>,
    mut settings: AppSettings,
    prepare_directory: impl FnOnce(&Path, &str) -> AppResult<PathBuf>,
    apply_runtime: impl FnOnce(&AppSettings) -> AppResult<bool>,
    notify: impl FnOnce(&SettingsSnapshot) -> Result<()>,
) -> AppResult<SettingsSnapshot> {
    if window != "main" {
        return Err(AppError::message(
            "settings.owner_mismatch",
            "设置只允许由主窗口保存",
        ));
    }
    let _guard = SETTINGS_WRITE_LOCK
        .lock()
        .map_err(|_| AppError::message("settings.lock_poisoned", "settings write lock poisoned"))?;
    let app_data = app_data()?;
    if let Some(directory) = settings.log_directory.as_deref() {
        let canonical = prepare_directory(&app_data, directory)?;
        settings.log_directory = Some(canonical.to_string_lossy().into_owned());
    }
    save_settings(&app_data, &settings)?;
    commit_snapshot(settings, apply_runtime, notify)
}
pub fn ensure_core_editing_allowed(mod_root: &str) -> AppResult<()> {
    let boundary = FsRootBoundary::new(Path::new(mod_root), "mod root")?;
    let is_core = boundary.root().ancestors().any(|root| {
        root.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("starsector-core"))
            && root
                .parent()
                .is_some_and(|parent| parent.join("mods").is_dir())
    });
    if is_core && !ALLOW_CORE_EDITING.load(Ordering::Acquire) {
        return Err(AppError::message(
            "core.editing_disabled",
            "原版内容编辑权限已关闭",
        ));
    }
    Ok(())
}

#[cfg(test)]
pub fn load_settings(app_data_dir: &Path) -> AppResult<AppSettings> {
    Ok(load_settings_report(app_data_dir, resolve_existing_log_directory).0)
}

fn load_settings_report(
    app_data_dir: &Path,
    resolve_log_directory: impl FnOnce(&Path, &str) -> AppResult<PathBuf>,
) -> (AppSettings, Vec<String>) {
    let path = settings_path(app_data_dir);
    if !path.exists() {
        return (AppSettings::default(), Vec::new());
    }
    let mut diagnostics = Vec::new();
    let source =
        read_utf8_no_bom(&path).and_then(|text| parsers::parse_persisted_json::<Value>(&text));
    let mut settings = match source {
        Ok(source) => decode_settings(source.clone()).unwrap_or_else(|_| {
            let defaults =
                serde_json::to_value(AppSettings::default()).expect("settings defaults serialize");
            let mut accepted = defaults.clone();
            recover_settings_fields(&source, &defaults, "", &mut accepted, &mut diagnostics);
            decode_settings(accepted).expect("recovered settings contain validated fields")
        }),
        Err(error) => {
            diagnostics.push(error.to_string());
            AppSettings::default()
        }
    };
    if let Some(directory) = &settings.log_directory {
        match resolve_log_directory(app_data_dir, directory) {
            Ok(canonical) => {
                settings.log_directory = Some(canonical.to_string_lossy().into_owned())
            }
            Err(error) => {
                diagnostics.push(format!("/logDirectory: {error}"));
                settings.log_directory = None;
            }
        }
    }
    let diagnostics = diagnostics
        .into_iter()
        .map(|message| format!("settings recovery ({}): {message}", path.display()))
        .collect();
    (settings, diagnostics)
}

fn recover_settings_fields(
    source: &Value,
    defaults: &Value,
    pointer: &str,
    accepted: &mut Value,
    diagnostics: &mut Vec<String>,
) {
    if let Some(fields) = defaults.as_object()
        && source.is_object()
    {
        for (name, default) in fields {
            recover_settings_fields(
                &source[name],
                default,
                &format!("{pointer}/{name}"),
                accepted,
                diagnostics,
            );
        }
        return;
    }
    let mut candidate = accepted.clone();
    *candidate
        .pointer_mut(pointer)
        .expect("default setting path exists") = source.clone();
    match decode_settings(candidate.clone()) {
        Ok(_) => *accepted = candidate,
        Err(error) => diagnostics.push(format!("{pointer}: {error}")),
    }
}

fn decode_settings(value: Value) -> AppResult<AppSettings> {
    if !value.is_object() {
        return Err(AppError::message(
            "settings.object_required",
            "Settings must be an object",
        ));
    }
    let settings = serde_json::from_value(value)?;
    validate_settings(&settings)?;
    Ok(settings)
}

pub fn save_settings(app_data_dir: &Path, settings: &AppSettings) -> AppResult<()> {
    validate_settings(settings)?;
    fs::create_dir_all(app_data_dir).map_err(|error| {
        AppError::context(
            format!("创建配置目录失败 ({})", app_data_dir.display()),
            error.into(),
        )
    })?;
    let path = settings_path(app_data_dir);
    let text = serde_json::to_string_pretty(settings)
        .map_err(|error| AppError::context("无法将设置转换为配置文件".to_string(), error.into()))?;
    publish_config_file(&path, text)
}

fn validate_settings(settings: &AppSettings) -> AppResult<()> {
    let color = settings.custom_accent.trim();
    if color.len() != 7
        || !color.starts_with('#')
        || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    {
        return Err(AppError::message(
            "settings.color_invalid",
            "Invalid custom accent",
        ));
    }
    for directory in [
        &settings.starsector_root,
        &settings.log_directory,
        &settings.immersive_font_directory,
        &settings.java_executable,
    ]
    .into_iter()
    .flatten()
    {
        validate_safe_absolute_path(Path::new(directory), "settings directory")?;
        if directory.chars().any(char::is_control) {
            return Err(AppError::message(
                "settings.path_invalid",
                "Invalid settings directory",
            ));
        }
    }
    if settings
        .cache_limits
        .queries
        .keys()
        .ne(CacheLimits::default().queries.keys())
    {
        return Err(AppError::message(
            "settings.limit_invalid",
            "Invalid query cache keys",
        ));
    }
    for (name, value, maximum) in settings.cache_limits.values() {
        if value > maximum {
            return Err(AppError::message(
                "settings.limit_invalid",
                format!("Invalid cache limit {name}: {value}; expected 0..={maximum}"),
            ));
        }
    }
    let durations = &settings.toast_durations;
    for value in [
        durations.success,
        durations.info,
        durations.warning,
        durations.error,
    ] {
        if value > 3600 {
            return Err(AppError::message(
                "settings.limit_invalid",
                format!("Invalid toast duration: {value}; expected 0..=3600"),
            ));
        }
    }
    for font in [
        &settings.interface_font,
        &settings.field_font,
        &settings.text_editor_font,
        &settings.canvas_editor_font,
    ]
    .into_iter()
    .flatten()
    {
        if font.trim().is_empty() || font.chars().any(char::is_control) {
            return Err(AppError::message(
                "settings.font_invalid",
                "Invalid font family",
            ));
        }
    }
    for (name, value, maximum) in [
        ("fileHistoryLimit", settings.file_history_limit, 1000),
        ("editHistoryLimit", settings.edit_history_limit, 1000),
        ("logRotationSizeMiB", settings.log_rotation_size_mib, 1024),
        ("logBackupCount", settings.log_backup_count, 20),
    ] {
        if !(1..=maximum).contains(&value) {
            return Err(AppError::message(
                "settings.limit_invalid",
                format!("Invalid {name}: {value}; expected 1..={maximum}"),
            ));
        }
    }
    Ok(())
}

pub fn settings_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(SETTINGS_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::write_utf8_no_bom;
    #[cfg(test)]
    use crate::models::{
        AccentPreset, AppLogLevel, AppSettings, AppTheme, EditMode, PersistedWorkspace,
    };
    use crate::services::app_lifecycle::prepare_log_directory;
    #[cfg(test)]
    use crate::services::app_settings::{load_settings, save_settings};
    use crate::services::workspace_persistence::save_workspace;
    #[cfg(test)]
    use crate::test_support;
    use crate::test_support::TestWorkspace;
    #[cfg(windows)]
    use crate::test_support::file_formats;
    #[cfg(test)]
    use crate::test_support::work_counts;
    use serde_json::Value;
    #[cfg(test)]
    use std::sync::Barrier;
    #[cfg(test)]
    use std::sync::atomic::AtomicUsize;
    #[cfg(test)]
    use std::thread;

    #[test]
    fn settings_snapshot_initializes_once_for_concurrent_and_repeated_reads() {
        if test_support::isolated_test() {
            return;
        }

        let dir = TestWorkspace::new("settings_snapshot_work");
        save_settings(&dir, &AppSettings::default()).unwrap();
        save_workspace(&dir, &PersistedWorkspace::default()).unwrap();
        let loads = AtomicUsize::new(0);
        let applies = AtomicUsize::new(0);
        let notifications = AtomicUsize::new(0);
        let read = || {
            read_settings_with(
                || {
                    loads.fetch_add(1, Ordering::Relaxed);
                    Ok(load_settings_report(&dir, resolve_existing_log_directory))
                },
                |_| {
                    applies.fetch_add(1, Ordering::Relaxed);
                    Ok(false)
                },
                |_| {
                    notifications.fetch_add(1, Ordering::Relaxed);
                    Ok(())
                },
            )
            .unwrap()
        };
        let barrier = Barrier::new(8);
        let snapshots = thread::scope(|scope| {
            let workers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        read()
                    })
                })
                .collect();
            workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .collect::<Vec<_>>()
        });
        let repeated = read();
        for snapshot in snapshots {
            assert_eq!(snapshot.revision, repeated.revision);
            assert_eq!(snapshot.value, repeated.value);
        }
        assert_eq!(repeated.revision, 1);
        assert_eq!(loads.load(Ordering::Relaxed), 1);
        assert_eq!(applies.load(Ordering::Relaxed), 1);
        assert_eq!(notifications.load(Ordering::Relaxed), 1);
        assert_eq!(work_counts::count("read", &settings_path(&dir)), 1);
        assert_eq!(work_counts::count("read", &dir.join("workspace.json")), 0);
        dir.close().unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn settings_publish_preserves_last_complete_preferences() {
        let root = TestWorkspace::new("settings_publication");
        let initial = AppSettings::default();
        save_settings(&root, &initial).unwrap();
        let next = AppSettings {
            ignore_editor_warnings: !initial.ignore_editor_warnings,
            ..initial
        };
        file_formats::check_config_publication(&settings_path(&root), || {
            save_settings(&root, &next)
        });
        assert_eq!(load_settings(&root).unwrap(), next);
        root.close().unwrap();
    }

    #[test]
    fn editing_preferences_roundtrip_through_saved_settings() {
        let root = TestWorkspace::new("file_watch_setting");
        assert!(AppSettings::default().watch_file_changes);
        assert!(!AppSettings::default().ignore_editor_warnings);
        let mut missing = serde_json::to_value(AppSettings::default()).unwrap();
        missing.as_object_mut().unwrap().remove("watchFileChanges");
        assert!(
            serde_json::from_value::<AppSettings>(missing)
                .unwrap()
                .watch_file_changes
        );
        for enabled in [false, true] {
            let settings = AppSettings {
                watch_file_changes: enabled,
                ignore_editor_warnings: enabled,
                ..Default::default()
            };
            save_settings(&root, &settings).unwrap();
            let restored = load_settings(&root).unwrap();
            assert_eq!(restored.watch_file_changes, enabled);
            assert_eq!(restored.ignore_editor_warnings, enabled);
        }
        root.close().unwrap();
    }
    #[test]
    fn all_log_levels_roundtrip_through_saved_settings() {
        let dir = TestWorkspace::new("log_level_settings");
        for level in [
            AppLogLevel::Debug,
            AppLogLevel::Info,
            AppLogLevel::Warning,
            AppLogLevel::Error,
        ] {
            let settings = AppSettings {
                log_level: level,
                ..Default::default()
            };
            save_settings(&dir, &settings).unwrap();
            assert_eq!(load_settings(&dir).unwrap().log_level, level);
        }
        dir.close().unwrap();
    }

    #[test]
    fn toast_durations_roundtrip_and_validate_each_level() {
        let dir = TestWorkspace::new("toast_durations");
        let defaults = serde_json::to_value(AppSettings::default()).unwrap();
        assert_eq!(
            defaults["toastDurations"],
            serde_json::json!({"success": 5, "info": 7, "warning": 7, "error": 0})
        );
        for level in ["success", "info", "warning", "error"] {
            for value in [0, 3600] {
                let mut wire = defaults.clone();
                wire["toastDurations"][level] = serde_json::json!(value);
                let settings: AppSettings = serde_json::from_value(wire).unwrap();
                save_settings(&dir, &settings).unwrap();
                assert_eq!(load_settings(&dir).unwrap(), settings);
            }
            for value in [
                serde_json::json!(-1),
                serde_json::json!(1.5),
                serde_json::json!(3601),
            ] {
                let mut wire = defaults.clone();
                wire["toastDurations"][level] = value;
                assert!(decode_settings(wire).is_err());
            }
        }
        dir.close().unwrap();
    }

    #[test]
    fn settings_limits_validate_read_and_write_boundaries() {
        let dir = TestWorkspace::new("settings_limit_boundaries");
        for (field, maximum) in [
            ("fileHistoryLimit", 1000),
            ("editHistoryLimit", 1000),
            ("logRotationSizeMiB", 1024),
            ("logBackupCount", 20),
        ] {
            for value in [1, maximum] {
                let mut wire = serde_json::to_value(AppSettings::default()).unwrap();
                wire[field] = serde_json::json!(value);
                let settings: AppSettings = serde_json::from_value(wire).unwrap();
                save_settings(&dir, &settings).unwrap();
                assert_eq!(load_settings(&dir).unwrap(), settings);
            }
            for value in [
                serde_json::json!(0),
                serde_json::json!(maximum + 1),
                serde_json::json!(-1),
                serde_json::json!(1.5),
            ] {
                let mut wire = serde_json::to_value(AppSettings::default()).unwrap();
                wire[field] = value;
                write_utf8_no_bom(&settings_path(&dir), &wire.to_string()).unwrap();
                assert_eq!(load_settings(&dir).unwrap(), AppSettings::default());
                if let Ok(settings) = serde_json::from_value::<AppSettings>(wire) {
                    assert!(save_settings(&dir, &settings).is_err());
                }
            }
        }
        dir.close().unwrap();
    }

    #[test]
    fn cache_limits_validate_zero_boundaries_and_exact_query_set() {
        let mut settings = AppSettings::default();
        settings.cache_limits.decoded_images.entries = 0;
        settings.cache_limits.thumbnails.mib = 0;
        assert!(validate_settings(&settings).is_ok());
        settings.cache_limits.decoded_images.entries = 65536;
        settings.cache_limits.thumbnails.mib = 4096;
        assert!(validate_settings(&settings).is_ok());
        settings.cache_limits.decoded_images.entries = 65537;
        assert!(validate_settings(&settings).is_err());
        settings.cache_limits.decoded_images.entries = 1024;
        settings.cache_limits.queries.remove("entity-list");
        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn settings_values_roundtrip() {
        let dir = TestWorkspace::new("settings_fonts");
        let settings = AppSettings {
            interface_font: Some("Microsoft YaHei".into()),
            field_font: Some("Consolas".into()),
            text_editor_font: Some("Courier New".into()),
            canvas_editor_font: Some("Arial".into()),
            java_executable: Some(
                dir.join("runtime/bin/java.exe")
                    .to_string_lossy()
                    .into_owned(),
            ),
            immersive_game_font: false,
            immersive_font_directory: Some(
                dir.join("font_directory").to_string_lossy().into_owned(),
            ),
            theme: Some(AppTheme::Dark),
            accent: AccentPreset::Custom,
            custom_accent: "#16a34a".into(),
            file_history_limit: 42,
            edit_history_limit: 350,
            log_rotation_size_mib: 12,
            log_backup_count: 4,
            edit_mode: EditMode::Plain,
            expand_field_descriptions: true,
            ..AppSettings::default()
        };
        save_settings(&dir, &settings).unwrap();
        assert_eq!(load_settings(&dir).unwrap(), settings);
        for name in [
            "interfaceFont",
            "fieldFont",
            "textEditorFont",
            "canvasEditorFont",
        ] {
            for family in ["", " ", "Arial\n"] {
                let mut wire = serde_json::to_value(AppSettings::default()).unwrap();
                wire[name] = json!(family);
                let invalid: AppSettings = serde_json::from_value(wire).unwrap();
                assert_eq!(
                    save_settings(&dir, &invalid).unwrap_err().code(),
                    "settings.font_invalid"
                );
                let text = serde_json::to_string(&invalid).unwrap();
                write_utf8_no_bom(&settings_path(&dir), &text).unwrap();
                assert_eq!(
                    serde_json::to_value(load_settings(&dir).unwrap()).unwrap()[name],
                    json!(null)
                );
            }
        }
        dir.close().unwrap();
    }

    fn setting_paths(value: &Value, pointer: &str) -> Vec<String> {
        let mut paths = vec![pointer.to_string()];
        if let Some(fields) = value.as_object() {
            for (name, child) in fields {
                paths.extend(setting_paths(child, &format!("{pointer}/{name}")));
            }
        }
        paths
    }

    #[test]
    fn every_disk_field_recovers_independently_and_preserves_the_file() {
        let dir = TestWorkspace::new("settings_field_recovery");
        let defaults = serde_json::to_value(AppSettings::default()).unwrap();
        let mut valid = defaults.clone();
        valid["theme"] = serde_json::json!("dark");
        valid["performanceMonitorEnabled"] = serde_json::json!(true);
        valid["editHistoryLimit"] = serde_json::json!(321);
        valid["cacheLimits"]["mediaData"]["entries"] = serde_json::json!(17);
        let paths = setting_paths(&defaults, "");
        assert_eq!(paths.len(), 59);
        for pointer in paths.into_iter().skip(1) {
            for missing in [false, true] {
                let mut source = valid.clone();
                if missing {
                    let (parent, name) = pointer.rsplit_once('/').unwrap();
                    source
                        .pointer_mut(parent)
                        .unwrap()
                        .as_object_mut()
                        .unwrap()
                        .remove(name);
                } else {
                    *source.pointer_mut(&pointer).unwrap() = serde_json::json!([]);
                }
                let mut expected = valid.clone();
                *expected.pointer_mut(&pointer).unwrap() =
                    defaults.pointer(&pointer).unwrap().clone();
                let text = source.to_string();
                write_utf8_no_bom(&settings_path(&dir), &text).unwrap();
                let loaded = load_settings(&dir).unwrap();
                assert_eq!(
                    serde_json::to_value(loaded).unwrap(),
                    expected,
                    "{pointer}: {missing}"
                );
                assert_eq!(read_utf8_no_bom(&settings_path(&dir)).unwrap(), text);
            }
        }
        dir.close().unwrap();
    }

    #[test]
    fn invalid_values_recover_together_and_saving_stays_strict() {
        let dir = TestWorkspace::new("settings_invalid_values");
        let defaults = serde_json::to_value(AppSettings::default()).unwrap();
        let mut source = defaults.clone();
        for pointer in setting_paths(&defaults["cacheLimits"], "/cacheLimits") {
            if defaults.pointer(&pointer).unwrap().is_number() {
                *source.pointer_mut(&pointer).unwrap() = serde_json::json!(65537);
            }
        }
        for (key, value) in [
            ("theme", serde_json::json!("unknown")),
            ("accent", serde_json::json!("unknown")),
            ("editMode", serde_json::json!("unknown")),
            ("customAccent", serde_json::json!("#xyzxyz")),
            ("logLevel", serde_json::json!("invalid")),
            ("interfaceFont", serde_json::json!("A\nB")),
            ("fieldFont", serde_json::json!("A\nB")),
            ("textEditorFont", serde_json::json!("A\nB")),
            ("canvasEditorFont", serde_json::json!("A\nB")),
            ("starsectorRoot", serde_json::json!("relative")),
            ("immersiveFontDirectory", serde_json::json!("relative")),
            ("logDirectory", serde_json::json!("relative")),
            ("allowCoreEditing", serde_json::json!("true")),
            ("immersiveGameFont", serde_json::json!(0)),
            ("preserveStructure", serde_json::json!(null)),
        ] {
            source[key] = value;
        }
        source["fileHistoryLimit"] = serde_json::json!(42);
        write_utf8_no_bom(&settings_path(&dir), &source.to_string()).unwrap();
        let (loaded, diagnostics) = load_settings_report(&dir, resolve_existing_log_directory);
        let expected = AppSettings {
            file_history_limit: 42,
            ..AppSettings::default()
        };
        assert_eq!(loaded, expected);
        assert!(
            diagnostics
                .iter()
                .any(|issue| issue.contains("/cacheLimits/mediaData/entries"))
        );
        for (key, value) in [("customAccent", "invalid"), ("starsectorRoot", "relative")] {
            let mut wire = defaults.clone();
            wire[key] = serde_json::json!(value);
            assert!(save_settings(&dir, &serde_json::from_value(wire).unwrap()).is_err());
        }
        let mut wire = defaults;
        wire["logLevel"] = serde_json::json!("invalid");
        assert!(serde_json::from_value::<AppSettings>(wire).is_err());
        dir.close().unwrap();
    }

    #[test]
    fn broken_files_and_unavailable_log_directories_allow_loading() {
        let dir = TestWorkspace::new("settings_file_recovery");
        assert_eq!(load_settings(&dir).unwrap(), AppSettings::default());
        for text in ["{", "", "null", "[]", "42", "{\"cacheLimits\":null}"] {
            write_utf8_no_bom(&settings_path(&dir), text).unwrap();
            let (settings, diagnostics) =
                load_settings_report(&dir, resolve_existing_log_directory);
            assert_eq!(settings, AppSettings::default());
            assert!(!diagnostics.is_empty());
        }
        fs::write(settings_path(&dir), [0x81]).unwrap();
        assert_eq!(load_settings(&dir).unwrap(), AppSettings::default());
        let wire = serde_json::json!({"logDirectory": dir.join("unavailable").to_string_lossy(), "theme": "dark"});
        write_utf8_no_bom(&settings_path(&dir), &wire.to_string()).unwrap();
        let (settings, diagnostics) = load_settings_report(&dir, resolve_existing_log_directory);
        assert_eq!(settings.theme, Some(AppTheme::Dark));
        assert_eq!(settings.log_directory, None);
        assert!(
            diagnostics
                .iter()
                .any(|issue| issue.contains("/logDirectory"))
        );
        fs::remove_file(settings_path(&dir)).unwrap();
        fs::create_dir(settings_path(&dir)).unwrap();
        assert_eq!(load_settings(&dir).unwrap(), AppSettings::default());
        dir.close().unwrap();
    }

    #[test]
    fn settings_save_workspace_reads_follow_directory_choice() {
        if test_support::isolated_test() {
            return;
        }
        let app_data = TestWorkspace::new("settings_save_directory_reads");
        save_workspace(&app_data, &PersistedWorkspace::default()).unwrap();
        let workspace_path = app_data.join("workspace.json");
        let requested = app_data.outer().join("custom_logs");
        for custom in [false, true, false, true] {
            let before = work_counts::count("read", &workspace_path);
            let snapshot = save_settings_with(
                "main",
                || Ok(app_data.to_path_buf()),
                AppSettings {
                    log_directory: custom.then(|| requested.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                prepare_log_directory,
                |_| Ok(false),
                |_| Ok(()),
            )
            .unwrap();
            assert_eq!(
                work_counts::count("read", &workspace_path) - before,
                usize::from(custom)
            );
            let expected = custom.then(|| {
                requested
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            });
            assert_eq!(snapshot.value.log_directory, expected);
            let saved: AppSettings =
                serde_json::from_str(&fs::read_to_string(settings_path(&app_data)).unwrap())
                    .unwrap();
            assert_eq!(saved.log_directory, expected);
        }
        app_data.close().unwrap();
    }

    #[test]
    fn concurrent_settings_reads_resolve_custom_directory_once() {
        if test_support::isolated_test() {
            return;
        }
        let app_data = TestWorkspace::new("settings_custom_directory_reads");
        save_workspace(&app_data, &PersistedWorkspace::default()).unwrap();
        let requested = app_data.outer().join("custom_logs");
        fs::create_dir(&requested).unwrap();
        save_settings(
            &app_data,
            &AppSettings {
                log_directory: Some(requested.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        let barrier = Barrier::new(8);
        let workspace_path = app_data.join("workspace.json");
        let before = work_counts::count("read", &workspace_path);
        let read = || {
            read_settings_with(
                || {
                    Ok(load_settings_report(
                        &app_data,
                        resolve_existing_log_directory,
                    ))
                },
                |_| Ok(false),
                |_| Ok(()),
            )
            .unwrap()
        };
        let snapshots = thread::scope(|scope| {
            let workers = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        read()
                    })
                })
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .map(|task| task.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(work_counts::count("read", &workspace_path) - before, 1);
        assert_eq!(work_counts::count("read", &settings_path(&app_data)), 1);
        let expected = requested
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        for snapshot in snapshots {
            assert_eq!(
                snapshot.value.log_directory.as_deref(),
                Some(expected.as_str())
            );
        }
        let before = work_counts::count("read", &workspace_path);
        assert_eq!(
            read().value.log_directory.as_deref(),
            Some(expected.as_str())
        );
        assert_eq!(work_counts::count("read", &workspace_path) - before, 0);
        app_data.close().unwrap();
    }

    #[test]
    fn custom_directory_recovery_uses_canonical_result_and_scope_error() {
        let app_data = TestWorkspace::new("settings_directory_recovery_scope");
        let requested = app_data.outer().join("custom_logs");
        fs::create_dir(&requested).unwrap();
        save_workspace(&app_data, &PersistedWorkspace::default()).unwrap();
        let settings = AppSettings {
            log_directory: Some(requested.to_string_lossy().into_owned()),
            theme: Some(AppTheme::Dark),
            ..Default::default()
        };
        save_settings(&app_data, &settings).unwrap();
        let workspace_path = app_data.join("workspace.json");
        let before = work_counts::count("read", &workspace_path);
        let (loaded, diagnostics) = load_settings_report(&app_data, resolve_existing_log_directory);
        assert_eq!(
            loaded.log_directory,
            Some(
                requested
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert!(diagnostics.is_empty());
        assert_eq!(work_counts::count("read", &workspace_path) - before, 1);
        write_utf8_no_bom(&workspace_path, "{").unwrap();
        let before = work_counts::count("read", &workspace_path);
        let (loaded, diagnostics) = load_settings_report(&app_data, resolve_existing_log_directory);
        assert!(loaded.log_directory.is_none());
        assert_eq!(loaded.theme, settings.theme);
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].contains("/logDirectory"));
        assert_eq!(work_counts::count("read", &workspace_path) - before, 1);
        assert_eq!(
            fs::read_to_string(settings_path(&app_data)).unwrap(),
            serde_json::to_string_pretty(&settings).unwrap()
        );
        app_data.close().unwrap();
    }
}
