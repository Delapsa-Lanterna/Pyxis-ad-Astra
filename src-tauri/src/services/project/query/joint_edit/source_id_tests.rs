use super::{query_joint_edit, query_variant_catalog};
use crate::models::{JointEditKind, JointEditRoot, JointVariantCatalogKind};
use crate::services::project;
use crate::services::project::query::variant_evaluation;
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
fn joint_exact_ids_follow_hulls_systems_descriptions_and_wing_variants() {
    let work = project_workspace("joint_exact_ids");
    let files = [
        (
            "data/hulls/base.ship",
            r#"{"hullId":"base","hullName":"Decoy"}"#,
        ),
        (
            "data/hulls/actual.ship",
            r#"{"hullId":" base","hullName":"Actual","descriptionId":" desc"}"#,
        ),
        (
            "data/hulls/ship_data.csv",
            "id,ordnance points,system id,shield type,defense id\nbase,90,sys,PHASE,cloak\n base,30, sys,PHASE, cloak\n",
        ),
        ("data/hulls/wing_data.csv", "id,variant\nwing, pilot\n"),
        (
            "data/hulls/skins/paint.skin",
            r#"{"skinHullId":"paint","baseHullId":" base"}"#,
        ),
        (
            "data/strings/descriptions.csv",
            "id,type,text1\ndesc,SHIP,Decoy\n desc,SHIP,Actual\n",
        ),
        ("data/shipsystems/sys.system", r#"{"id":" sys"}"#),
        ("data/shipsystems/cloak.system", r#"{"id":" cloak"}"#),
        (
            "data/variants/pilot.variant",
            r#"{"variantId":" pilot","hullId":"paint"}"#,
        ),
        (
            "data/variants/decoy.variant",
            r#"{"variantId":"pilot","hullId":"base"}"#,
        ),
        (
            "data/variants/root.variant",
            r#"{"variantId":"root","hullId":" base","wings":["wing"]}"#,
        ),
    ];
    for (name, contents) in files {
        let path = work.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
    let mut root = open(&work);
    for (kind, id, expected_variant) in [
        (JointEditKind::Wing, "wing", " pilot"),
        (JointEditKind::Variant, "root", "root"),
    ] {
        root.kind = kind;
        root.id = id.into();
        let snapshot = query_joint_edit(&root).unwrap();
        let hull = snapshot.hull.unwrap();
        assert_eq!(hull.spec["hullName"], "Actual");
        assert_eq!(
            hull.variant_key,
            json!(["spec", "variant", expected_variant]).to_string()
        );
        assert_eq!(
            hull.display_bindings["system"],
            json!(["spec", "system", " sys"]).to_string()
        );
        assert_eq!(
            snapshot.bindings["defense"],
            json!(["spec", "system", " cloak"]).to_string()
        );
        if kind == JointEditKind::Variant {
            assert_eq!(snapshot.bindings["spec"], snapshot.bindings["variant"]);
            let description = &hull.display_bindings["description"];
            assert!(description.contains(" desc"));
            assert!(
                snapshot
                    .variants
                    .contains_key(&json!(["spec", "variant", " pilot"]).to_string())
            );
            let report =
                variant_evaluation::evaluate_variant(&root.session_id, &json!({"id":"root"}))
                    .unwrap();
            assert_eq!(report["opTotal"], 30);
        }
    }
    let comparison = variant_evaluation::compare_variants(
        &root.session_id,
        &json!({"left":{"id":"pilot"},"right":{"id":" pilot"}}),
    )
    .unwrap();
    assert_eq!(comparison["left"]["opTotal"], 90);
    assert_eq!(comparison["right"]["opTotal"], 30);
    assert_eq!(
        comparison["right"]["source"]["path"],
        "data/variants/pilot.variant"
    );
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
}

#[test]
fn joint_exact_projectile_id_is_shared_by_weapons_and_the_catalog() {
    let work = project_workspace("joint_exact_projectile");
    fs::create_dir_all(work.join("data/weapons/proj")).unwrap();
    fs::write(
        work.join("data/weapons/weapon_data.csv"),
        "id,name\nweapon,Weapon\n",
    )
    .unwrap();
    fs::write(
        work.join("data/weapons/weapon.wpn"),
        r#"{"id":"weapon","projectileSpecId":" shot","renderHints":["RENDER_LOADED_MISSILES"]}"#,
    )
    .unwrap();
    fs::write(
        work.join("data/weapons/proj/actual.proj"),
        r#"{"id":" shot"}"#,
    )
    .unwrap();
    fs::write(
        work.join("data/weapons/proj/decoy.proj"),
        r#"{"id":"shot"}"#,
    )
    .unwrap();
    let mut root = open(&work);
    root.id = "weapon".into();
    root.kind = JointEditKind::Weapon;
    let snapshot = query_joint_edit(&root).unwrap();
    let key = json!(["spec", "projectile", " shot"]).to_string();
    assert_eq!(snapshot.bindings["projectile"], key);
    let shot = snapshot
        .records
        .iter()
        .find(|record| record.key == key)
        .unwrap();
    assert_eq!(
        shot.source.as_ref().unwrap().rel_path,
        "data/weapons/proj/actual.proj"
    );
    assert!(
        shot.referenced_by
            .iter()
            .any(|owner| owner == "Weapon:weapon")
    );
    let catalog = query_variant_catalog(&root, JointVariantCatalogKind::Weapons, None).unwrap();
    assert_eq!(
        catalog.catalog.entries[0].projectile.as_ref().unwrap().id,
        " shot"
    );
    release_project_session(&root.session_id).unwrap();
    work.close().unwrap();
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
        "CON ",
        ".. ",
        "folder/ ",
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
        json!({"hullId":"NUL "}),
        json!({"weaponGroups":[{"weapons":{"A":"COM2 .abc "}}]}),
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
