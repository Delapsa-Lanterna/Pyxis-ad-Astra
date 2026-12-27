use super::query_joint_edit;
use crate::models::{JointEditKind, JointEditRoot};
use crate::services::project;
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
use crate::test_support::work_counts;
use serde_json::json;
use std::fs;
use std::path::Path;

fn open(root: &Path) -> JointEditRoot {
    let manifest = project::open_reader_session(root, None).unwrap();
    JointEditRoot {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
        kind: JointEditKind::Variant,
        id: "root".into(),
    }
}

#[test]
fn joint_ids_never_select_files_by_path() {
    let work = project_workspace("joint_identity_boundary");
    let nested = work.join("data/variants/nested");
    fs::create_dir_all(&nested).unwrap();
    let path = nested.join("decoy.variant");
    fs::write(&path, r#"{"variantId":"real","hullId":"base"}"#).unwrap();
    let mut root = open(&work);
    let before = work_counts::count("read", &path);
    for id in [
        "nested/decoy",
        r"nested\decoy",
        "../neighbor",
        "item:stream",
        "bad\0name",
        "CON",
        "lpt1.txt",
    ] {
        root.id = id.to_owned();
        assert_eq!(
            query_joint_edit(&root).unwrap_err().code(),
            "joint.invalid_source_id",
            "{id}"
        );
    }
    assert_eq!(work_counts::count("read", &path), before);
    root.id = "real".into();
    assert!(query_joint_edit(&root).unwrap().hull.is_some());
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn recursive_joint_references_validate_resolved_ids_and_keep_missing_mount_diagnostics() {
    let work = project_workspace("joint_references");
    fs::create_dir_all(work.join("data/variants")).unwrap();
    let path = work.join("data/variants/root.variant");
    for extra in [
        json!({"hullId":"nested/base"}),
        json!({"modules":[{"PORT":"folder/module"}]}),
        json!({"weaponGroups":[{"weapons":{"A":"nested/weapon"}}]}),
    ] {
        let mut data = json!({"variantId":"root","hullId":"base"});
        data.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        fs::write(&path, data.to_string()).unwrap();
        let root = open(&work);
        assert_eq!(
            query_joint_edit(&root).unwrap_err().code(),
            "joint.invalid_source_id"
        );
        release_project_session(&root.session_id).unwrap();
    }
    fs::write(
        &path,
        r#"{"variantId":"root","hullId":"base","weaponGroups":[{"weapons":{"A":"","B":"炮 02"}}]}"#,
    )
    .unwrap();
    let root = open(&work);
    let snapshot = query_joint_edit(&root).unwrap();
    assert!(snapshot.hull.is_some());
    assert!(
        snapshot
            .records
            .iter()
            .any(|record| record.key.contains("炮 02"))
    );
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}
