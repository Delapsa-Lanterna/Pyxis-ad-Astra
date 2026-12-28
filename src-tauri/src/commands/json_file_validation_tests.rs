#[cfg(test)]
use crate::models::{EntityKind, JsonFileSave, SaveAction};
#[cfg(test)]
use crate::services;
#[cfg(test)]
use crate::services::project::PerformanceTrace;
#[cfg(test)]
use crate::services::project::test_support::project_workspace;
#[cfg(test)]
use crate::services::project_sync::release_project_session;
#[cfg(test)]
use crate::services::{project, project_save};
use crate::test_support::file_formats;
use serde_json::json;
#[cfg(test)]
use std::fs;

#[test]
fn skin_engine_index_save() {
    check_engine_count("[{},{},{}]", "[0]", "1", "0");
    check_engine_count("[{},{},{},{}]", "[]", "3", "0 到 2");
}

#[test]
fn joint_engine_validation_uses_the_same_compaction_as_the_editor() {
    check_engine_count("[{},{},{},{}]", r#"[0.0,"2",0]"#, "1", "0");
}

fn check_engine_count(slots: &str, removals: &str, missing: &str, available: &str) {
    let root = project_workspace("skin_engine_validation");
    fs::create_dir_all(root.join("data/hulls/skins")).unwrap();
    fs::write(
        root.join("data/hulls/base.ship"),
        format!(r#"{{"hullId":"base","engineSlots":{slots}}}"#),
    )
    .unwrap();
    fs::write(
        root.join("data/hulls/skins/middle.skin"),
        format!(r#"{{"skinHullId":"middle","baseHullId":"base","removeEngineSlots":{removals}}}"#),
    )
    .unwrap();
    let manifest = project::open_project_session_traced(
        &root,
        None,
        &mut PerformanceTrace::new("project.openSession"),
    )
    .unwrap();
    let target =
        services::query_entity_edit_target(&manifest.session_id, EntityKind::Skin, "sample")
            .unwrap();
    let write = |index: &str| JsonFileSave {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
        base_versions: target.base_versions.clone(),
        previous_id: None,
        next_id: "sample".into(),
        rel_path: None,
        json_write: Default::default(),
        document: file_formats::json_write(
            &(json!({"skinHullId":"sample","baseHullId":"middle","removeEngineSlots":[0],"engineSlotChanges":{index:{"width":2.5}}})),
        ),
    };
    let invalid = project_save::execute_save_action(SaveAction::CreateSkinEntity(write(missing)))
        .unwrap_err();
    assert_eq!(invalid.code(), "config.shape_invalid");
    assert!(invalid.to_string().contains(&format!("引擎槽 {missing}")));
    assert!(
        invalid
            .to_string()
            .ends_with(&format!("可用编号为 {available}"))
    );
    let path = root.join("data/hulls/skins/sample.skin");
    assert!(!path.exists());
    project_save::execute_save_action(SaveAction::CreateSkinEntity(write("0"))).unwrap();
    assert!(path.exists());
    let saved = services::query_entity(&manifest.session_id, EntityKind::Skin, "sample")
        .unwrap()
        .unwrap();
    assert_eq!(saved.data["engineSlotChanges"]["0"]["width"], 2.5);
    release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}
