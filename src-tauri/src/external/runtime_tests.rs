use super::{Access, Options, capabilities, entry, output, scope_error};
use crate::errors::AppError;
use serde_json::{Value, json};
use std::collections::HashSet;

#[test]
fn a_failed_output_preserves_the_publication_state_without_replaying_it() {
    let plan = json!({"planId":"9".repeat(64),"committed":true,"verified":true,"files":[{"path":"舰🌠.txt"}]});
    let frame = json!({"jsonrpc":"2.0","id":4,"result":{"isError":false,"structuredContent":plan}});
    for (value, pretty) in [(&plan, false), (&plan, true), (&frame, false)] {
        let mut full = Vec::new();
        output::send(&mut full, value, pretty).unwrap_or_else(|error| panic!("{error}"));
        assert_eq!(full.last(), Some(&b'\n'));
        assert_eq!(serde_json::from_slice::<Value>(&full).unwrap(), *value);
        for count in [0, 2, 96, full.len() - 1] {
            let mut sink = vec![0; count];
            let failure = output::send(&mut sink.as_mut_slice(), value, pretty)
                .unwrap_err()
                .0;
            assert_eq!(sink, full[..count]);
            assert_eq!(failure["code"], "external.output_failed");
            assert_eq!(failure["planId"], plan["planId"]);
            assert_eq!(failure["committed"], true);
            assert_eq!(failure["committedStage"], "delivery");
            assert_eq!(failure["verified"], true);
            assert_eq!(failure["recovery"], "change_verify");
        }
    }
    for value in [
        json!({"answer":"read only"}),
        json!({"committed":false,"verified":true,"unchanged":true}),
    ] {
        let failure = output::send(&mut [].as_mut_slice(), &value, false)
            .unwrap_err()
            .0;
        assert_eq!(failure["code"], "external.output_failed");
        assert_ne!(failure["committed"], true);
        assert!(failure.get("committedStage").is_none());
        assert!(failure.get("recovery").is_none());
    }
    let post_commit =
        json!({"committedStage":"history","planId":plan["planId"],"code":"history.failed"});
    let result = output::send(&mut [].as_mut_slice(), &post_commit, false)
        .unwrap_err()
        .0;
    assert_eq!(result["committedStage"], "history");
    assert_eq!(result["committed"], true);
    assert!(result.get("verified").is_none());
}

#[test]
fn cleanup_failure_cannot_replace_committed_delivery_details() {
    let plan = json!({"planId":"4".repeat(64),"committed":true,"verified":true});
    let write = output::send(&mut [].as_mut_slice(), &plan, false);
    let cleanup = || Err(AppError::message("test.cleanup", "Session did not close"));
    let failure = entry::finish(write, cleanup()).unwrap_err().0;
    assert_eq!(failure["code"], "external.output_failed");
    assert_eq!(failure["committed"], true);
    assert_eq!(failure["verified"], true);
    assert_eq!(failure["committedStage"], "delivery");
    assert_eq!(failure["planId"], plan["planId"]);
    assert_eq!(failure["recovery"], "change_verify");
    assert_eq!(failure["releaseError"]["code"], "test.cleanup");
    assert_eq!(failure["releaseError"]["message"], "Session did not close");
    assert_eq!(
        entry::finish(Ok(()), cleanup()).unwrap_err().0["code"],
        "test.cleanup"
    );
}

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
