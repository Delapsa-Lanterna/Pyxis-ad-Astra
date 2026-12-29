#[cfg(test)]
use crate::errors::AppResult;
#[cfg(test)]
use crate::models::ResourceSource;
use crate::services::project::sources::documents::LoadedSpecRecord;
#[cfg(test)]
use crate::services::project::sources::{SourceReader, documents};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
#[cfg(test)]
use std::path::Path;

pub(in crate::services::project) fn faction_blueprint_tags(
    files: &BTreeMap<String, LoadedSpecRecord>,
) -> HashMap<String, String> {
    let mut tags_by_faction = HashMap::new();
    for (id, record) in files {
        let obj = &record.data;
        for section in ["knownShips", "knownWeapons", "knownFighters"] {
            if let Some(tags) = obj
                .get(section)
                .and_then(|value| value.get("tags"))
                .and_then(Value::as_array)
            {
                for tag in tags.iter().filter_map(Value::as_str) {
                    if is_owned_faction_blueprint_tag(tag, id) {
                        tags_by_faction.insert(tag.to_string(), id.clone());
                    }
                }
            }
        }
    }
    tags_by_faction
}

#[cfg(test)]
pub(in crate::services::project) fn load_faction_files(
    mod_root: &Path,
) -> AppResult<BTreeMap<String, LoadedSpecRecord>> {
    documents::load_faction_files_from(&mut SourceReader::new(mod_root)?, ResourceSource::Mod)
}

fn is_owned_faction_blueprint_tag(tag: &str, faction_id: &str) -> bool {
    let faction_id = faction_id.trim().to_ascii_lowercase();
    if faction_id.is_empty() {
        return false;
    }
    let tag = tag.trim().to_ascii_lowercase();
    tag == format!("{faction_id}_bp")
        || (tag.starts_with(&format!("{faction_id}_")) && tag.ends_with("_bp"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::write_utf8_no_bom;
    use crate::services::project::test_support::project_workspace;
    use serde_json::json;
    use std::fs;

    #[test]
    fn accepts_only_blueprint_tags_derived_from_current_faction_id() {
        assert!(is_owned_faction_blueprint_tag("demo_bp", "demo"));
        assert!(is_owned_faction_blueprint_tag("demo_aux_bp", "demo"));
        assert!(!is_owned_faction_blueprint_tag("base_bp", "demo"));
        assert!(!is_owned_faction_blueprint_tag("custom_bp", "demo"));
        assert!(!is_owned_faction_blueprint_tag("demo_bp_extra", "demo"));
    }

    #[test]
    fn faction_blueprint_tags_preserve_owned_tags() {
        let root = project_workspace("faction_foreign_blueprint_tags");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(
            &dir.join("factions.csv"),
            "id,file\r\ndemo,demo.faction\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &dir.join("demo.faction"),
            r#"{"id":"demo","displayName":"Demo","knownShips":{"tags":["demo_bp","custom_bp","base_bp"]}}"#,
        )
        .unwrap();

        let faction_blueprint_tags = faction_blueprint_tags(&load_faction_files(&root).unwrap());

        assert_eq!(
            faction_blueprint_tags.get("demo_bp"),
            Some(&"demo".to_string())
        );
        assert!(!faction_blueprint_tags.contains_key("custom_bp"));
        assert!(!faction_blueprint_tags.contains_key("base_bp"));
        root.close().unwrap();
    }

    #[test]
    fn loads_factions_from_faction_path_csv() {
        let root = project_workspace("faction_path_csv");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(
            &dir.join("factions.csv"),
            "faction\r\ndata/world/factions/plsp.faction\r\ndata/world/factions/celestite.faction\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &dir.join("plsp.faction"),
            &json!({"id":"plsp","displayName":"Polaris","color":[1,2,3,255]}).to_string(),
        )
        .unwrap();
        write_utf8_no_bom(
            &dir.join("celestite.faction"),
            &json!({"id":"celestite","displayName":"Celestite","color":[4,5,6,255]}).to_string(),
        )
        .unwrap();
        write_utf8_no_bom(
            &dir.join("mercenary.faction"),
            &json!({"id":"mercenary","displayName":"Mercenary"}).to_string(),
        )
        .unwrap();

        let files = load_faction_files(&root).unwrap();

        assert!(files.contains_key("plsp"));
        assert!(files.contains_key("celestite"));
        assert!(files.contains_key("mercenary"));
        assert_eq!(files["plsp"].data["displayName"], "Polaris");
        root.close().unwrap();
    }

    #[test]
    fn reports_faction_index_csv_path() {
        let root = project_workspace("faction_bad_csv");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        // Short rows are tolerated now; a real defect must still surface the CSV path.
        write_utf8_no_bom(&dir.join("factions.csv"), "id,file\r\n\"bad\r\n").unwrap();

        let error = load_faction_files(&root).unwrap_err().to_string();

        assert!(error.contains("读取 CSV 失败"));
        assert!(error.contains("factions.csv"));
        root.close().unwrap();
    }

    #[test]
    fn faction_index_reports_non_comment_row_without_id() {
        let root = project_workspace("faction_missing_id");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(
            &dir.join("factions.csv"),
            "id,file\r\n,demo.faction\r\n#comment,\r\n",
        )
        .unwrap();
        write_utf8_no_bom(
            &dir.join("demo.faction"),
            &json!({"id":"demo","displayName":"Demo"}).to_string(),
        )
        .unwrap();

        let error = load_faction_files(&root).unwrap_err();
        let diagnostic = error.diagnostic();

        assert_eq!(diagnostic.code, "faction.id_missing");
        assert!(diagnostic.message.contains("factions.csv"));
        assert!(diagnostic.message.contains("第 2 行"));
        assert!(diagnostic.message.contains("missing faction id"));
        let at = diagnostic.location.unwrap();
        assert!(
            Path::new(at.path.as_deref().unwrap()).ends_with("data/world/factions/factions.csv")
        );
        assert_eq!(at.field.as_deref(), Some("id"));
        assert_eq!((at.line, at.column), (Some(2), Some(1)));
        root.close().unwrap();
    }

    #[test]
    fn missing_faction_id_locates_the_actual_cell_after_multiline_records() {
        let root = project_workspace("faction_physical_location");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        // Quoted extra columns are absent from the projected row but still advance the editor's line count.
        let source = "file,factionId\r\n#note,\r\na.faction,a,\"1\r\n2\"\r\n\r\n星🚀.faction, \r\n";
        let path = dir.join("factions.csv");
        write_utf8_no_bom(&path, source).unwrap();
        let error = load_faction_files(&root).unwrap_err();
        let at = error.location().unwrap();
        assert_eq!(error.code(), "faction.id_missing");
        assert!(error.to_string().contains("第 6 行"));
        assert_eq!(at.field.as_deref(), Some("factionId"));
        assert_eq!(at.line, Some(6));
        assert_eq!(at.column, Some("星🚀.faction,".encode_utf16().count() + 1));
        assert_eq!(fs::read(&path).unwrap(), source.as_bytes());
        root.close().unwrap();
    }

    #[test]
    fn missing_faction_id_handles_short_rows_and_repeated_column_names() {
        let root = project_workspace("faction_missing_cell");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("factions.csv");
        for (header, row, at) in [
            ("file,id", "demo.faction", 1),
            (
                "id,file,id",
                "demo,demo.faction,",
                "demo,demo.faction,".len() + 1,
            ),
        ] {
            write_utf8_no_bom(&path, &format!("{header}\n{row}\n")).unwrap();
            let error = load_faction_files(&root).unwrap_err();
            let location = error.location().unwrap();
            assert_eq!(error.code(), "faction.id_missing");
            assert_eq!(location.field.as_deref(), Some("id"));
            assert_eq!((location.line, location.column), (Some(2), Some(at)));
        }
        // A short row uses the last column actually present, not a nonexistent duplicate.
        write_utf8_no_bom(&path, "id,file,id\ndemo,demo.faction\n").unwrap();
        load_faction_files(&root).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn indexed_faction_file_parse_errors_are_not_hidden() {
        let root = project_workspace("faction_bad_file");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(
            &dir.join("factions.csv"),
            "id,file\r\ndemo,demo.faction\r\n",
        )
        .unwrap();
        write_utf8_no_bom(&dir.join("demo.faction"), "{").unwrap();

        let load_error = load_faction_files(&root).unwrap_err().to_string();

        assert!(load_error.contains("demo.faction"));
        root.close().unwrap();
    }

    #[test]
    fn indexed_faction_file_must_be_object() {
        let root = project_workspace("faction_non_object_file");
        let dir = root.join("data/world/factions");
        fs::create_dir_all(&dir).unwrap();
        write_utf8_no_bom(
            &dir.join("factions.csv"),
            "id,file\r\ndemo,demo.faction\r\n",
        )
        .unwrap();
        write_utf8_no_bom(&dir.join("demo.faction"), "[]").unwrap();

        let load_error = load_faction_files(&root).unwrap_err().to_string();

        // A non-object root is rejected by the parser per the game's
        // new JSONObject; read_json_file adds the file path.
        assert!(load_error.contains("demo.faction"));
        assert!(load_error.contains("must begin with '{'"));
        root.close().unwrap();
    }
}
