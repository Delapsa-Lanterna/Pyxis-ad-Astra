use crate::domain::schema;
use crate::errors::{AppError, AppResult};
use crate::models::{AssociatedSpecCreateParams, WeaponSpecClass};
#[cfg(test)]
use crate::test_support::work_counts;
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::LazyLock;

static SPEC_DEFAULTS: LazyLock<Value> = LazyLock::new(|| {
    #[cfg(test)]
    work_counts::record("asset-parse", Path::new("spec-defaults"));
    let defaults: Value = serde_json::from_str(include_str!("../../../schemas/spec-defaults.json"))
        .expect("embedded spec defaults must parse");
    assert_eq!(
        defaults["$schema"], "pyxis-ad-astra/spec-defaults/v1",
        "embedded spec defaults must declare the formal format"
    );
    defaults
});

pub(crate) fn infer_weapon_spec_class(row: &Map<String, Value>) -> WeaponSpecClass {
    let score = |kind: &str| {
        SPEC_DEFAULTS["weaponScoreFields"][kind]
            .as_array()
            .expect("weapon branch field names")
            .iter()
            .filter(|field| {
                row.get(field.as_str().expect("weapon CSV column"))
                    .and_then(Value::as_str)
                    .is_some_and(|cell| !cell.trim().is_empty())
            })
            .count()
    };
    if score("beam") > score("projectile") {
        WeaponSpecClass::Beam
    } else {
        WeaponSpecClass::Projectile
    }
}

pub fn create_associated_spec(params: &AssociatedSpecCreateParams) -> Value {
    let (template, id_field) = match params {
        AssociatedSpecCreateParams::Ship { .. } => (&SPEC_DEFAULTS["ship"], "hullId"),
        AssociatedSpecCreateParams::Weapon { spec_class, .. } => (
            &SPEC_DEFAULTS["weapon"][match spec_class {
                WeaponSpecClass::Projectile => "projectile",
                WeaponSpecClass::Beam => "beam",
            }],
            "id",
        ),
        AssociatedSpecCreateParams::System { .. } => (&SPEC_DEFAULTS["system"], "id"),
        AssociatedSpecCreateParams::Skill { .. } => (&SPEC_DEFAULTS["skill"], "id"),
    };
    let mut content = template.clone();
    let fields = content
        .as_object_mut()
        .expect("embedded spec template must be an object");
    fields.insert(id_field.to_string(), Value::String(params.id().to_string()));
    if let AssociatedSpecCreateParams::Ship { hull_name, .. } = params {
        fields.insert("hullName".to_string(), Value::String(hull_name.clone()));
    }
    content
}

fn validate_weapon_rule(content: &Value, path: &Path, rule: &'static Value) -> AppResult<()> {
    let key = rule["key"].as_str().expect("bundled weapon field");
    schema::validate_field(rule, content.get(key).unwrap_or(&Value::Null), key, true).map_err(
        |error| AppError::Validation {
            code: rule["issueCode"]
                .as_str()
                .expect("bundled weapon issue code"),
            issues: error.at_path(path).field_problems(),
        },
    )
}
pub fn validate_weapon_spec_class(
    content: &Value,
    path: &Path,
    schema: &'static Value,
) -> AppResult<()> {
    validate_weapon_rule(content, path, &schema["definitions"]["save"]["nested"][0])
}
pub fn validate_weapon_editor_spec(
    content: &Value,
    path: &Path,
    schema: &'static Value,
) -> AppResult<()> {
    let mut issues = Vec::new();
    let mut code = "config.shape_invalid";
    for rule in schema["definitions"]["save"]["nested"]
        .as_array()
        .expect("bundled weapon rules")
    {
        if let Err(error) = validate_weapon_rule(content, path, rule) {
            if issues.is_empty() {
                code = error.code();
            }
            issues.extend(error.field_problems());
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(AppError::Validation { code, issues })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    static WEAPON_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../schemas/spec-weapon.schema.json")).unwrap()
    });

    #[test]
    fn infers_weapon_branch_from_the_same_filled_csv_fields_as_the_editor() {
        for (row, expected) in [
            (json!({}), "projectile"),
            (
                json!({"damage/second":"1","energy/second":"2","damage/shot":"3"}),
                "beam",
            ),
            (
                json!({"damage/shot":"1","energy/shot":"2","beam speed":"3"}),
                "projectile",
            ),
            (json!({"damage/shot":"1","beam speed":"2"}), "projectile"),
            (json!({"damage/shot":"   ","beam speed":"0"}), "beam"),
            (
                json!({"damage/shot":"0","energy/shot":"0","beam speed":"5"}),
                "projectile",
            ),
        ] {
            let class = infer_weapon_spec_class(row.as_object().unwrap());
            assert_eq!(serde_json::to_value(class).unwrap(), expected, "{row}");
        }
    }

    #[test]
    fn associated_creation_uses_shared_typed_templates_and_explicit_parameters() {
        let ship = create_associated_spec(&AssociatedSpecCreateParams::Ship {
            id: "ship".into(),
            hull_name: "Ship".into(),
        });
        assert_eq!(ship["hullId"], "ship");
        assert_eq!(ship["hullName"], "Ship");
        assert!(ship["width"].is_number());
        assert!(ship["weaponSlots"].is_array());
        assert!(ship["builtInWeapons"].is_object());
        let weapon = create_associated_spec(&AssociatedSpecCreateParams::Weapon {
            id: "beam".into(),
            spec_class: WeaponSpecClass::Beam,
        });
        assert_eq!(weapon["specClass"], "beam");
        assert_eq!(weapon["textureType"], "SMOOTH");
        assert_eq!(weapon["turretOffsets"], json!([10, 0]));
        let projectile = create_associated_spec(&AssociatedSpecCreateParams::Weapon {
            id: "gun".into(),
            spec_class: WeaponSpecClass::Projectile,
        });
        assert_eq!(projectile["barrelMode"], "ALTERNATING");
        assert_eq!(projectile["projectileSpecId"], "");
        let system = create_associated_spec(&AssociatedSpecCreateParams::System {
            id: "system".into(),
        });
        assert_eq!(system["aiType"], "NONE");
        let skill =
            create_associated_spec(&AssociatedSpecCreateParams::Skill { id: "skill".into() });
        assert_eq!(skill["effectGroups"], json!([]));
        assert!(skill["governingAptitude"].is_string());
        assert!(SPEC_DEFAULTS["projectile"]["projectile"]["fadeTime"].is_number());
        assert_eq!(
            SPEC_DEFAULTS["projectile"]["missile"]["engineSpec"],
            json!({"turnAcc":0,"turnRate":0,"acc":0,"dec":0})
        );
    }

    #[test]
    fn template_instances_keep_independent_nested_values() {
        let seed = AssociatedSpecCreateParams::Ship {
            id: "s".into(),
            hull_name: "Ship".into(),
        };
        let mut first = create_associated_spec(&seed);
        first["builtInWeapons"]["_slot"] = json!("w");
        assert_eq!(create_associated_spec(&seed)["builtInWeapons"], json!({}));
    }

    #[test]
    fn structured_weapon_type_error_has_stable_code_and_field_location() {
        let path = Path::new("data/weapons/demo.wpn");
        for spec_class in ["projectile", "beam"] {
            validate_weapon_spec_class(&json!({"specClass":spec_class}), path, &WEAPON_SCHEMA)
                .unwrap();
        }
        let error = validate_weapon_spec_class(&json!({"specClass":"pulse"}), path, &WEAPON_SCHEMA)
            .unwrap_err();
        assert_eq!(error.code(), "spec.weapon_class_unsupported");
        assert!(error.to_string().contains("specClass"));
        assert!(error.to_string().contains("demo.wpn"));
    }

    #[test]
    fn weapon_editor_requires_a_point_for_each_mount_in_both_classes() {
        let path = Path::new("data/weapons/fixture.wpn");
        for spec_class in ["projectile", "beam"] {
            let valid =
                json!({"specClass":spec_class,"turretOffsets":[0,0],"hardpointOffsets":[2,3,4,5]});
            validate_weapon_editor_spec(&valid, path, &WEAPON_SCHEMA).unwrap();
            for (field, code) in [
                ("turretOffsets", "spec.weapon_turret_barrel_required"),
                ("hardpointOffsets", "spec.weapon_hardpoint_barrel_required"),
            ] {
                for invalid in [
                    None,
                    Some(Value::Null),
                    Some(json!("")),
                    Some(json!([])),
                    Some(json!([0])),
                ] {
                    let mut content = valid.clone();
                    content.as_object_mut().unwrap().remove(field);
                    if let Some(value) = invalid {
                        content[field] = value;
                    }
                    let error =
                        validate_weapon_editor_spec(&content, path, &WEAPON_SCHEMA).unwrap_err();
                    assert_eq!(error.code(), code);
                    assert_eq!(error.location().unwrap().path.as_deref(), path.to_str());
                    assert!(error.to_string().contains(field));
                }
            }
        }
    }
}
