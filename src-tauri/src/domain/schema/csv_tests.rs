use super::*;
use crate::domain::csv_column_order;
use crate::models::{CsvTableKey, EntityKind};
use crate::parsers;
use crate::test_support::work_counts;
use std::path::Path;
use std::thread;

#[test]
fn csv_schema_columns_preserve_assets_and_share_validation_rules() {
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..2 {
                    for (&table, asset) in csv_column_order::CSV_SCHEMAS.iter() {
                        assert_eq!(asset["table"], table.as_str());
                        let columns = csv::columns(table);
                        let order = csv_column_order::standard_csv_columns(table);
                        assert_eq!(order.len(), columns.len());
                        for (name, column) in order.iter().zip(columns) {
                            assert_eq!(name, column.key);
                        }
                    }
                }
            });
        }
    });
    assert_eq!(csv_column_order::CSV_SCHEMAS.len(), 15);
    for table in csv_column_order::CSV_SCHEMAS.keys() {
        assert_eq!(
            work_counts::count("csv-schema-parse", Path::new(table.as_str())),
            1
        );
    }
    let weapons = csv_column_order::csv_schema(CsvTableKey::Weapons);
    let column = |name: &str| {
        weapons["columns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["key"] == name)
            .unwrap()
    };
    assert_eq!(column("OPs")["valueType"], "integer");
    assert_eq!(column("burst size")["valueType"], "float");
    assert_eq!(column("name")["requiredColumn"], true);
    assert_eq!(column("tech/manufacturer")["source"], "config:designTypes");
    assert_eq!(column("type")["options"][4], "OTHER");
    assert_eq!(column("OPs")["warningMin"], 0);
}

#[test]
fn declared_csv_numbers_use_the_strict_edit_rules() {
    let weapon = |name: &str| {
        csv::columns(CsvTableKey::Weapons)
            .iter()
            .find(|c| c.key == name)
            .unwrap()
    };
    let integer = weapon("OPs");
    for raw in ["2", "2.0", "2e0", "2D", "2f", "0x1p1", " +2 "] {
        assert_eq!(integer.check(raw).unwrap(), Some(2.0), "{raw}");
    }
    for raw in ["", "  "] {
        assert_eq!(integer.check(raw).unwrap(), None);
    }
    for raw in [
        "1.5",
        "2e-1",
        "1.0000000000000001",
        "2147483648",
        "-2147483649",
        "Infinity",
        "NaN",
        "1e400",
        "--0x1p1",
        "2fD",
        "2wrong",
    ] {
        assert!(integer.check(raw).is_err(), "{raw}");
    }
    assert_eq!(weapon("burst size").check("2.625").unwrap(), Some(2.625));
    assert!(weapon("range").check("Infinity").is_err());
    assert!(weapon("noDPSInTooltip").check("tRuE").is_ok());
    assert!(weapon("noDPSInTooltip").check("yes").is_err());
    assert!(weapon("type").check("OTHER").is_ok());
    assert!(weapon("type").check("other").is_err());
    assert!(weapon("hints").check("PD, USE_VS_FRIGATES").is_ok());
    assert!(weapon("hints").check("PD, UNRECOGNIZED").is_err());
    assert!(weapon("tags").check("user_defined_tag").is_ok());
}

#[test]
fn every_file_kind_has_a_resolved_schema() {
    for (kind, id) in [
        (EntityKind::Ship, "spec-ship"),
        (EntityKind::Weapon, "spec-weapon"),
        (EntityKind::Projectile, "spec-projectile"),
        (EntityKind::System, "spec-system"),
        (EntityKind::Skill, "skill"),
        (EntityKind::Faction, "faction"),
        (EntityKind::Skin, "skin"),
        (EntityKind::Variant, "variant"),
        (EntityKind::Mission, "mission"),
    ] {
        assert_eq!(parsers::bundled_schema(entity_schema_id(kind))["id"], id);
    }
}
