use super::{Access, Options, Runtime, capabilities, entry, execute, output, scope_error};
use crate::errors::AppError;
use crate::models::{InvalidatedResourceScope, ResourceSource};
use crate::services::project;
use crate::services::project::test_support::project_workspace;
use crate::test_support::{isolated_test, work_counts};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::{fs, slice};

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
fn reference_pages_and_impact_share_only_the_current_project_index() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("reference_grant");
    let owner = work.join("owner");
    let peer = work.join("peer");
    let core = work.join("starsector-core");
    let table = "data/hulls/wing_data.csv";
    for path in [&owner, &peer, &core] {
        fs::create_dir_all(path.join("data/hulls")).unwrap();
    }
    fs::create_dir_all(owner.join("data/variants")).unwrap();
    fs::write(
        owner.join("data/variants/v.variant"),
        r#"{"variantId":"v","hullId":"h"}"#,
    )
    .unwrap();
    fs::write(owner.join(table), "id,variant\none,v\ntwo,v\n").unwrap();
    fs::write(peer.join("mod_info.json"), r#"{"id":"peer"}"#).unwrap();
    fs::create_dir_all(peer.join("data/variants")).unwrap();
    fs::write(
        peer.join("data/variants/follower.variant"),
        r#"{"variantId":"follower","hullId":"h"}"#,
    )
    .unwrap();
    fs::write(peer.join(table), "id,variant\nthree,v\n").unwrap();
    fs::write(core.join(table), "id,variant\nfour,v\n").unwrap();

    let mut runtime = Runtime::new(Options::default(), false);
    let session = project::open_reader_session(&owner, Some(&work)).unwrap();
    let id = session.session_id.clone();
    runtime.sessions.push(session);
    let tools = capabilities(&runtime.options, true);
    let call = |runtime: &mut Runtime, name: &str, input: &Value| {
        let tool = tools.iter().find(|tool| tool.name == name).unwrap();
        execute(runtime, tool, input).unwrap_or_else(|error| error.0)
    };
    let find = "references_find";
    let impact = "references_impact";
    let mut page = json!({"kind":"variant","id":"v","limit":1,"direction":"incoming"});
    let first = call(&mut runtime, find, &page);
    assert_eq!(first["total"], 2, "{first}");
    assert_eq!(first["incoming"][0]["author"]["id"], "one");
    page["cursor"] = first["nextCursor"].clone();
    let second = call(&mut runtime, find, &page);
    assert_eq!(second["incoming"][0]["author"]["id"], "two");
    let target = json!({"kind":"variant","id":"v"});
    assert_eq!(call(&mut runtime, impact, &target)["total"], 2);
    let wing = json!({"kind":"wing","id":"four","source":"core"});
    assert_eq!(
        call(&mut runtime, find, &wing)["outgoing"][0]["missing"],
        true
    );
    let initial = work_counts::count("reference-index", &owner);

    fs::write(owner.join(table), "id,variant\none,other\ntwo,v\n").unwrap();
    project::refresh_project_sources(
        &id,
        vec![InvalidatedResourceScope {
            source: ResourceSource::Mod,
            rel_path: table.into(),
        }],
    )
    .unwrap();
    assert_eq!(
        call(&mut runtime, find, &page)["code"],
        "entity.stale_cursor"
    );
    let changed = call(&mut runtime, impact, &target);
    assert_eq!(changed["total"], 1);
    assert_eq!(changed["affected"][0]["record"]["id"], "two");
    let local = work_counts::count("reference-index", &owner);

    let reference = project::open_reader_session(&peer, None).unwrap();
    let peer_id = reference.session_id.clone();
    runtime.sessions.push(reference);
    project::set_reference_sources(slice::from_ref(&peer_id)).unwrap();
    let from_peer = json!({"kind":"wing","id":"three","source":"reference:peer"});
    assert_eq!(
        call(&mut runtime, find, &from_peer)["records"][0]["source"]["modId"],
        "peer"
    );
    let follower = json!({"kind":"variant","id":"follower"});
    assert_eq!(
        call(&mut runtime, find, &follower)["records"][0]["source"]["compositionScope"],
        "preceding"
    );
    project::set_reference_order(vec![id, peer_id]).unwrap();
    assert_eq!(
        call(&mut runtime, find, &follower)["records"][0]["source"]["compositionScope"],
        "following"
    );
    project::set_reference_sources(&[]).unwrap();
    assert_eq!(
        call(&mut runtime, find, &from_peer)["code"],
        "entity.source_unavailable"
    );
    assert_eq!(call(&mut runtime, impact, &target), changed);

    fs::write(core.join(table), "id,variant\nfive,v\n").unwrap();
    project::invalidate_core_cache(&work.to_string_lossy()).unwrap();
    assert_eq!(call(&mut runtime, find, &wing)["code"], "entity.not_found");
    let added = json!({"kind":"wing","id":"five","source":"core"});
    assert_eq!(call(&mut runtime, find, &added)["records"][0]["id"], "five");
    let complete = work_counts::count("reference-index", &owner);
    runtime.close().unwrap();
    work.close().unwrap();
    assert_eq!((initial, local, complete), (1, 2, 6));
}

#[test]
fn recovery_requires_explicit_write_access_in_both_contexts() {
    let apply = Options {
        access: Access::Apply,
        ..Options::default()
    };
    let acknowledge = capabilities(&apply, false)
        .into_iter()
        .find(|tool| tool.name == "recovery_acknowledge")
        .expect("CLI must publish the acknowledgement route");
    let input = json!({"reviewId":"9".repeat(64),"confirm":true});
    for desktop in [false, true] {
        for persistent in [false, true] {
            for access in [Access::Read, Access::Propose, Access::Apply] {
                let options = Options {
                    desktop,
                    access,
                    ..Options::default()
                };
                let tools = capabilities(&options, persistent);
                let status = tools.iter().find(|t| t.name == "recovery_status").unwrap();
                assert!(status.access == Access::Read);
                assert_eq!(
                    tools.iter().any(|t| t.name == acknowledge.name),
                    access == Access::Apply
                );
                // A retained descriptor from a different client must not grant access.
                let mut runtime = Runtime::new(options, persistent);
                if access != Access::Apply {
                    let error = execute(&mut runtime, &acknowledge, &input).unwrap_err().0;
                    assert_eq!(error["code"], "external.denied");
                } else {
                    let error = execute(
                        &mut runtime,
                        &acknowledge,
                        &json!({"reviewId":input["reviewId"]}),
                    )
                    .unwrap_err()
                    .0;
                    assert_eq!(error["code"], "external.arguments");
                    runtime.cancelled.store(true, Ordering::Release);
                    let error = execute(&mut runtime, &acknowledge, &input).unwrap_err().0;
                    assert_eq!(error["code"], "plan.cancelled");
                }
            }
        }
    }
}

#[test]
fn recovery_inspection_does_not_parse_the_project_or_accept_an_arbitrary_directory() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("recovery_scope");
    let root = work.join("data");
    fs::create_dir(&root).unwrap();
    let options = Options {
        project: Some(root.to_string_lossy().into_owned()),
        ..Options::default()
    };
    let tools = capabilities(&options, true);
    let mut runtime = Runtime::new(options, true);
    let mut read = |name: &str| {
        let tool = tools.iter().find(|tool| tool.name == name).unwrap();
        execute(&mut runtime, tool, &json!({})).map_err(|error| error.0)
    };
    assert_eq!(
        read("recovery_status").unwrap_err()["code"],
        "project.descriptor_missing"
    );
    let file = root.join("mod_info.json");
    fs::write(&file, "{").unwrap();
    assert_eq!(read("recovery_status").unwrap(), json!({"pending":false}));
    assert!(project::registered_session_ids().unwrap().is_empty());
    assert!(read("project_inspect").is_err());
    assert_eq!(read("recovery_status").unwrap(), json!({"pending":false}));
    assert_eq!(fs::read(&file).unwrap(), b"{");
    fs::remove_file(&file).unwrap();
    assert_eq!(
        read("recovery_status").unwrap_err()["code"],
        "project.descriptor_missing"
    );
    runtime.close().unwrap();
    work.close().unwrap();
}

#[test]
fn recovery_and_regular_calls_cannot_switch_to_a_replacement_project() {
    if isolated_test() {
        return;
    }
    let work = project_workspace("recovery_binding");
    let root = work.join("project");
    let moved = work.join("moved");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("mod_info.json"), r#"{"id":"original"}"#).unwrap();
    for (first, second) in [
        ("project_inspect", "recovery_status"),
        ("recovery_status", "project_inspect"),
        ("recovery_status", "recovery_status"),
    ] {
        let options = Options {
            project: Some(root.to_string_lossy().into_owned()),
            ..Options::default()
        };
        let tools = capabilities(&options, true);
        let mut runtime = Runtime::new(options, true);
        let mut read = |name: &str| {
            let tool = tools.iter().find(|tool| tool.name == name).unwrap();
            execute(&mut runtime, tool, &json!({})).map_err(|error| error.0)
        };
        let initial = read(first).unwrap();
        if first == "project_inspect" {
            assert_eq!(initial["modId"], "original");
        } else {
            assert_eq!(initial, json!({"pending":false}));
        }
        fs::rename(&root, &moved).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("mod_info.json"), r#"{"id":"replacement"}"#).unwrap();
        assert_eq!(read(second).unwrap_err()["code"], "session.root_changed");
        fs::rename(&root, work.join(format!("{first}-{second}"))).unwrap();
        fs::rename(&moved, &root).unwrap();
        for command in ["project_inspect", "recovery_status"] {
            assert_eq!(read(command).unwrap_err()["code"], "session.root_changed");
        }
        runtime.close().unwrap();
    }
    work.close().unwrap();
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
