use super::{Access, Options, capabilities, scope_error};
use serde_json::json;
use std::collections::HashSet;

#[test]
fn proposed_access_is_fixed_by_the_launcher() {
    let input = |args: &[&str]| Options::parse(args.iter().map(|arg| (*arg).to_owned()));
    let settings = input(&["--project", "D:/示例 Mod"]).unwrap();
    assert_eq!(settings.access, Access::Propose);
    assert!(input(&["--project", "first", "--project", "second"]).is_err());
    assert!(input(&["--access", "apply", "--access", "read"]).is_err());
    assert!(input(&["--access", "force"]).is_err());
    assert!(input(&["--project"]).is_err());
    assert!(input(&["--project", "--access", "apply"]).is_err());
    assert!(input(&["--stdin", "--input", "{}"]).is_err());
    assert!(input(&["--bogus"]).is_err());
}

#[test]
fn every_tool_has_one_cli_route_and_a_closed_argument_object() {
    let all = capabilities(
        &Options {
            access: Access::Apply,
            build: true,
            deploy: true,
            ..Options::default()
        },
        false,
    );
    let mut names = HashSet::new();
    for tool in &all {
        assert!(names.insert(tool.name));
        assert!(
            tool.name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c == '_')
        );
        assert_eq!(tool.schema["type"], "object");
        assert_eq!(tool.schema["additionalProperties"], false);
        assert!(tool.schema["properties"].is_object());
        assert_eq!(
            tool.command()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join("_"),
            tool.name
        );
    }
    let read = capabilities(
        &Options {
            access: Access::Read,
            ..Options::default()
        },
        false,
    );
    assert!(read.iter().any(|tool| tool.name == "entity_search"));
    assert!(read.iter().all(|tool| tool.access == Access::Read));
    assert!(read.iter().all(|tool| tool.name != "change_apply"));
    let search = read
        .iter()
        .find(|tool| tool.name == "entity_search")
        .unwrap();
    assert_eq!(search.schema["required"], json!(["kind", "fields"]));
    assert!(
        search.schema["properties"]["kind"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("weapon"))
    );
}

#[test]
fn scope_labels_protect_paths_without_rewriting_codes_or_punctuation() {
    let mut value = json!({"code":"path.invalid_absolute","message":r"at C:\Space Dir\file.json and C:/Space Dir/other.","location":{"path":r"\\?\C:\Space Dir\file.json"}});
    scope_error(
        &mut value,
        &[
            (String::from("C:/Space Dir"), "<project>"),
            (String::from("."), "<project>"),
            (String::from("a"), "<project>"),
        ],
    );
    assert_eq!(value["code"], "path.invalid_absolute");
    assert_eq!(
        value["message"],
        r"at <project>\file.json and <project>/other."
    );
    assert_eq!(value["location"]["path"], r"<project>\file.json");
}
