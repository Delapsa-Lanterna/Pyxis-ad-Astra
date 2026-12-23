use crate::domain::schema;
use crate::domain::schema::validate_field;
#[cfg(test)]
use crate::domain::{entity_construction, joint_hull, value_catalogs};
use crate::errors::AppResult;
#[cfg(test)]
use crate::models::{AssociatedSpecCreateParams, CsvTableKey, WeaponSpecClass};
use crate::parsers::bundled_schema;
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::{Value, json};
#[cfg(test)]
use std::path::Path;
#[cfg(test)]
use std::sync::Barrier;
#[cfg(test)]
use std::{fs, thread};

fn validate_document(id: &str, data: &Value) -> AppResult<()> {
    schema::validate_document(bundled_schema(id), data)
}

#[test]
fn bundled_assets_parse_and_build_once_across_concurrent_consumers() {
    let schemas = include!(concat!(env!("OUT_DIR"), "/config_schemas.rs"));
    let barrier = Barrier::new(8);
    thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                barrier.wait();
                for _ in 0..2 {
                    for (id, _) in &schemas {
                        assert_eq!(bundled_schema(id)["id"], *id);
                    }
                    joint_hull::skin_hull_fields();
                    entity_construction::create_associated_spec(
                        &AssociatedSpecCreateParams::Ship {
                            id: "asset-sample".into(),
                            hull_name: "Asset sample".into(),
                        },
                    );
                    entity_construction::validate_weapon_spec_class(
                        &json!({"specClass":"beam"}),
                        Path::new("sample.wpn"),
                        bundled_schema("spec-weapon"),
                    )
                    .unwrap();
                    assert!(
                        value_catalogs::csv_value_catalog(CsvTableKey::Weapons, "hints").is_some()
                    );
                }
            });
        }
    });
    for (id, _) in &schemas {
        assert_eq!(work_counts::count("schema-parse", Path::new(id)), 1, "{id}");
    }
    for name in ["spec-defaults", "skin-hull-fields", "value-catalogs"] {
        assert_eq!(
            work_counts::count("asset-parse", Path::new(name)),
            1,
            "{name}"
        );
    }
    assert_eq!(
        work_counts::count("asset-build", Path::new("value-catalogs")),
        1
    );
}

#[test]
fn variant_weapon_group_limit() {
    for count in [0, 6, 7, 8] {
        let data = json!({"variantId":"fixture","hullId":"base","weaponGroups":vec![json!({"mode":"LINKED","weapons":{}}); count]});
        let result = validate_document("variant", &data);
        if count <= 7 {
            result.unwrap();
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.code(), "config.shape_invalid");
            assert_eq!(error.field_problems()[0].path, "weaponGroups");
            assert!(error.to_string().contains("weaponGroups"));
        }
    }
}

#[test]
fn closed_objects_ignore_unknowns() {
    for allowed in [None, Some(false), Some(true)] {
        let mut field = json!({
            "type":"object", "nested":[{"key":"known","type":"integer"}],
            "valueSchema":{"type":"integer"}
        });
        if let Some(allowed) = allowed {
            field["allowExtraFields"] = json!(allowed);
        }
        let data = json!({"known":4,"custom":{"untouched":null}});
        let before = data.clone();
        assert_eq!(
            validate_field(&field, &data, "file", true).is_ok(),
            allowed != Some(true)
        );
        assert_eq!(data, before);
        assert!(validate_field(&field, &json!({"known":"invalid"}), "file", true).is_err());
    }
}

#[test]
fn open_parents_keep_items_closed() {
    let field = json!({
        "type":"object", "allowExtraFields":true,
        "valueSchema":{"type":"array","item":{
            "type":"object","nested":[{"key":"known","type":"integer"}],
            "valueSchema":{"type":"integer"}
        }}
    });
    let data = json!({"sample":[{"known":1,"custom":{"keep":true}}]});
    let before = data.clone();
    validate_field(&field, &data, "file", true).unwrap();
    assert_eq!(data, before);
}

#[test]
fn asset_discovery_and_version_types() {
    for entry in fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../schemas")).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        if let Some(id) = name.strip_suffix(".schema.json") {
            assert_eq!(bundled_schema(id)["id"], id);
        }
    }
    for version in [json!("2.4a"), json!({"major":2,"minor":"4a","patch":1})] {
        let value = json!({"id":"fixture","name":"Fixture","version":version,"gameVersion":version,"dependencies":[{"id":"sample-library","version":version}],"utility":"true","totalConversion":"false"});
        let before = value.clone();
        validate_document("mod-info", &value).unwrap();
        assert_eq!(value, before);
    }
}

#[test]
fn object_shapes_and_open_content() {
    for (id, value) in [
        ("mod-info", json!({"dependencies":[{}]})),
        ("mod-info", json!({"dependencies":[{"id":""}]})),
        ("mod-info", json!({"version":{"minor":2}})),
        ("variant", json!({"weaponGroups":[{}]})),
        ("variant", json!({"weaponGroups":[{"mode":"LINKED"}]})),
        ("skin", json!({"engineSlotChanges":{"word":{"angle":1}}})),
        ("skin", json!({"engineSlotChanges":{"-1":{}}})),
        ("faction", json!({"shipRoles":{"sample":{"fallback":{}}}})),
        (
            "faction",
            json!({"shipRoles":{"sample":{"fallback2":{"first":1,"second":1}}}}),
        ),
    ] {
        let value = complete_fixture(id, &value);
        assert_eq!(
            validate_document(id, &value).unwrap_err().code(),
            "config.shape_invalid",
            "{id}: {value}"
        );
    }
    for (id, value) in [
        ("mod-info", json!({"dependencies":[{"id":"sample"}]})),
        (
            "variant",
            json!({"weaponGroups":[{"mode":"LINKED","weapons":{}}],"quality":4,"doctrine":{"unknown":[true,null]}}),
        ),
        ("variant", json!({"modules":[{"slot":"sample-module"}]})),
        (
            "skin",
            json!({"maxSpeed":37.5,"engineSlotChanges":{"+01":{"width":2.5}}}),
        ),
        (
            "faction",
            json!({"music":{"custom.scene":"sample"},"shipRoles":{"sample":{"fallback":{"alternate":0.5}}}}),
        ),
        (
            "strings",
            json!({"direct":"001","group":{"line":"123\n $sample \"line\" "}}),
        ),
        (
            "game-settings",
            json!({"plugins":{"sample":"example.Sample"},"graphics":{"sample":{"single":"graphics/sample.png","multiple":["graphics/other.png"]}}}),
        ),
        (
            "hull-styles",
            json!({"sounds":{},"DEFAULT":{},"FIGHTER":{},"FRIGATE":{},"DESTROYER":{},"CRUISER":{},"CAPITAL_SHIP":{}}),
        ),
    ] {
        let value = complete_fixture(id, &value);
        validate_document(id, &value).unwrap();
    }
}

fn complete_fixture(id: &str, value: &Value) -> Value {
    let mut base = match id {
        "mod-info" => json!({"id":"fixture","name":"Fixture","version":"1","gameVersion":"1"}),
        "variant" => json!({"variantId":"fixture","hullId":"base","weaponGroups":[]}),
        "skin" => json!({"skinHullId":"fixture","baseHullId":"base"}),
        "faction" => json!({
            "id":"fixture","displayName":"Fixture","displayNameWithArticle":"a Fixture",
            "logo":"graphics/logo.png","crest":"graphics/crest.png","color":[255,255,255,255],
            "knownShips":{},"knownFighters":{},"knownWeapons":{},"names":{},"portraits":{},
            "factionDoctrine":{"warships":1,"carriers":1,"phaseShips":1,"officerQuality":1,
                "shipQuality":1,"numShips":1,"shipSize":1,"aggression":1}
        }),
        _ => json!({}),
    };
    base.as_object_mut()
        .unwrap()
        .extend(value.as_object().unwrap().clone());
    base
}

#[test]
fn weapon_sprites_require_keys_and_allow_empty_paths() {
    let schema = bundled_schema("spec-weapon");
    for spec_class in [WeaponSpecClass::Beam, WeaponSpecClass::Projectile] {
        let mut weapon =
            entity_construction::create_associated_spec(&AssociatedSpecCreateParams::Weapon {
                id: "fixture".into(),
                spec_class,
            });
        if weapon["specClass"] == "projectile" {
            weapon["projectileSpecId"] = json!("shot");
        }
        schema::validate_document(schema, &weapon).unwrap();
        for key in ["turretSprite", "hardpointSprite"] {
            assert_eq!(weapon[key], "");
            let mut edited = weapon.clone();
            edited[key] = json!("graphics/weapons/sample.png");
            schema::validate_document(schema, &edited).unwrap();
            for value in [Value::Null, json!(false), json!(1)] {
                edited[key] = value;
                let problems = schema::document_issues(schema, &edited, true);
                assert_eq!(problems.len(), 1);
                assert_eq!(problems[0].path, key);
            }
            edited.as_object_mut().unwrap().remove(key);
            let problems = schema::document_issues(schema, &edited, true);
            assert_eq!(problems.len(), 1);
            assert_eq!(problems[0].path, key);
            schema::validate_partial_document(schema, &edited).unwrap();
        }
    }
}

#[test]
fn required_particle_conditions() {
    let field = &bundled_schema("spec-weapon")["definitions"]["muzzleFlashSpec"];
    for count in [-1, 0, 1, 2] {
        assert_eq!(
            validate_field(
                field,
                &json!({"particleCount":count}),
                "muzzleFlashSpec",
                true
            )
            .is_ok(),
            count <= 0
        );
    }
    assert!(validate_field(field, &json!({}), "muzzleFlashSpec", true).is_err());
    let custom = &bundled_schema("spec-ship")["definitions"]["customEngine"];
    assert!(validate_field(custom, &json!({}), "engine", true).is_err());
    validate_field(custom, &json!({"styleId":"sample-style"}), "engine", true).unwrap();
}

#[test]
fn partial_and_complete_branches() {
    let field = &bundled_schema("engine-styles")["root"];
    let partial = json!({"SAMPLE":{"contrailMaxSpeedMult":"0.5f","mode":"QUAD_STRIP"}});
    validate_field(field, &partial, "file", false).unwrap();
    assert!(validate_field(field, &partial, "file", true).is_err());
    let mut complete = bundled_schema("engine-styles")["root"]["valueSchema"]["default"].clone();
    complete["mode"] = json!("QUAD_STRIP");
    assert!(validate_document("engine-styles", &json!({"SAMPLE":complete})).is_err());
    complete["contrailWidthMult"] = json!(2);
    complete["contrailDuration"] = json!(3);
    validate_document("engine-styles", &json!({"SAMPLE":complete})).unwrap();
    for track in [
        json!({"source":"sounds/music","file":"sample.ogg"}),
        json!({"source":"sounds/music","files":["sample.ogg"]}),
    ] {
        validate_document("sounds", &json!({"music":{"sample":[track]}})).unwrap();
    }
    for track in [
        json!({"source":"sounds/music","file":"sample.ogg","files":["other.ogg"]}),
        json!({"source":"sounds/music"}),
    ] {
        assert!(validate_document("sounds", &json!({"music":{"sample":[track]}})).is_err());
    }
}

#[test]
fn game_integer_fields_keep_signed_32_bit_bounds() {
    for (id, key) in [
        ("skin", "parts/dmod"),
        ("skin", "salary"),
        ("faction", "file.secondarySegments"),
    ] {
        let field = bundled_schema(id)["sections"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|section| section["fields"].as_array().unwrap())
            .find(|field| field["key"] == key)
            .unwrap();
        for value in [i32::MIN as i64, 0, i32::MAX as i64] {
            validate_field(field, &json!(value), key, true).unwrap();
            validate_field(field, &json!(value.to_string()), key, true).unwrap();
        }
        for value in [i32::MIN as i64 - 1, i32::MAX as i64 + 1] {
            assert!(validate_field(field, &json!(value), key, true).is_err());
            assert!(validate_field(field, &json!(value.to_string()), key, true).is_err());
        }
        assert!(validate_field(field, &json!(1.5), key, true).is_err());
        assert!(validate_field(field, &json!("1.5"), key, true).is_err());
        schema::validate_partial_document(bundled_schema(id), &json!({})).unwrap();
    }
}
