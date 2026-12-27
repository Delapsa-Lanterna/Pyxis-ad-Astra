use super::{is_operation, list, read, search, stage};
use crate::io::{self, FileChangeSetBuilder};
use crate::services::project;
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
#[cfg(windows)]
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const TEXT: &str = "\u{feff}舟🌠\r\nfirst\rsecond\nlast";
const PATH: &str = "src/星图.java";

fn open(root: &Path) -> String {
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("mod_info.json"), r#"{"id":"sample"}"#).unwrap();
    fs::write(root.join(PATH), TEXT).unwrap();
    project::open_reader_session(root, None).unwrap().session_id
}

#[test]
fn file_queries_return_original_line_endings_utf16_offsets_and_byte_versions() {
    let work = project_workspace("file_queries");
    let session = open(&work);
    let files = list(&session, &json!({"recursive":true,"limit":2})).unwrap();
    assert_eq!(files["total"], 3, "{files}");
    assert_eq!(files["entries"][0]["path"], "mod_info.json");
    assert_eq!(files["entries"][1]["kind"], "directory");
    assert_eq!(files["nextOffset"], 2);
    let remaining = list(&session, &json!({"recursive":true,"offset":2})).unwrap();
    assert_eq!(remaining["entries"][0]["path"], PATH);
    assert_eq!(remaining["entries"][0]["bytes"], TEXT.len());
    assert!(remaining["nextOffset"].is_null());
    let local = list(&session, &json!({"directory":"src"})).unwrap();
    assert_eq!(local["total"], 1);
    let excerpt = read(&session, &json!({"path":PATH,"startLine":2,"endLine":3})).unwrap();
    assert_eq!(excerpt["text"], "first\rsecond\n");
    assert_eq!(excerpt["version"], io::sha256_digest(TEXT.as_bytes()));
    assert_eq!(excerpt["totalLines"], 4);
    assert_eq!(excerpt["start"], 6);
    assert_eq!(excerpt["end"], 19);
    let matches = search(&session, &json!({"directory":"src","query":"🌠"})).unwrap();
    assert_eq!(matches["total"], 1);
    let first = &matches["matches"][0];
    assert_eq!(first["start"], 2);
    assert_eq!(first["end"], 4);
    assert_eq!(first["line"], 1);
    assert_eq!(first["column"], 3);
    assert_eq!(first["version"], excerpt["version"]);
    let many = search(
        &session,
        &json!({"paths":[PATH],"query":"s","limit":1,"offset":1}),
    )
    .unwrap();
    assert_eq!(many["total"], 3);
    assert_eq!(many["matches"][0]["line"], 3);
    assert_eq!(many["matches"][0]["column"], 1);
    assert_eq!(many["nextOffset"], 2);
    fs::write(work.join(PATH), "entry\r\n").unwrap();
    let empty = read(&session, &json!({"path":PATH,"startLine":2})).unwrap();
    assert_eq!(empty["totalLines"], 2);
    assert_eq!(empty["text"], "");
    assert_ne!(empty["version"], excerpt["version"]);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn structured_files_are_searchable_while_binary_large_and_invalid_sources_are_reported() {
    let work = project_workspace("file_search");
    let session = open(&work);
    for path in [
        "table.csv",
        "hull.ship",
        "item.variant",
        "settings.json",
        "weapon.wpn",
    ] {
        fs::write(work.join(path), "星图").unwrap();
    }
    fs::write(work.join("binary.txt"), b"PK\x03\x04").unwrap();
    fs::write(work.join("legacy.txt"), [0xd6, 0xd0]).unwrap();
    fs::write(work.join("unlisted.exe"), "星图").unwrap();
    fs::write(work.join("large.md"), vec![b'x'; 4 * 1024 * 1024 + 1]).unwrap();
    let matches = search(&session, &json!({"query":"星图"})).unwrap();
    assert_eq!(matches["total"], 5);
    let skipped = matches["skipped"].as_array().unwrap();
    for (path, reason) in [
        ("binary.txt", "text.binary"),
        ("large.md", "text.large"),
        ("legacy.txt", "text.invalid_utf8"),
        ("unlisted.exe", "text.unsupported"),
    ] {
        assert!(
            skipped
                .iter()
                .any(|item| item["path"] == path && item["reason"] == reason),
            "{matches}"
        );
        assert_eq!(
            read(&session, &json!({"path":path})).unwrap_err().code(),
            reason
        );
    }
    let gbk = read(&session, &json!({"path":"legacy.txt","encoding":"gbk"})).unwrap();
    assert_eq!(gbk["text"], "中");
    assert_eq!(gbk["version"], io::sha256_digest(&[0xd6, 0xd0]));
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn a_versioned_batch_stages_edits_moves_creation_deletion_and_transcoding_before_writing() {
    let work = project_workspace("file_batch");
    let session = open(&work);
    for (path, text) in [
        ("old.txt", "moved"),
        ("remove.txt", "delete"),
        ("note.md", "x🌠x\r\n"),
    ] {
        fs::write(work.join(path), text).unwrap();
    }
    fs::write(work.join("legacy.txt"), [0xd6, 0xd0]).unwrap();
    let version = |path: &str| io::sha256_digest(&fs::read(work.join(path)).unwrap());
    let operations = [
        json!({"operation":"text_edit","path":PATH,"version":version(PATH),"edits":[
            {"start":2,"end":4,"expected":"🌠","text":"⭐"},
            {"start":19,"end":23,"expected":"last","text":"尾"}]}),
        json!({"operation":"text_replace","path":"note.md","version":version("note.md"),"find":"x","replace":"星","count":2,"confirm":true}),
        json!({"operation":"file_move","path":"old.txt","version":version("old.txt"),"target":"src/moved.txt","confirm":true}),
        json!({"operation":"file_create","path":"new/note.txt","text":"new\r\n","confirm":true}),
        json!({"operation":"file_delete","path":"remove.txt","version":version("remove.txt"),"confirm":true}),
        json!({"operation":"text_transcode","path":"legacy.txt","version":version("legacy.txt"),"encoding":"gb18030","confirm":true}),
    ];
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let review = stage(&session, &operations, &mut builder).unwrap();
    assert_eq!(review.len(), operations.len());
    for (result, operation) in review.iter().zip(&operations) {
        assert!(is_operation(operation["operation"].as_str().unwrap()));
        assert_eq!(result["operation"], operation["operation"]);
        assert_eq!(result["path"], operation["path"]);
        assert_eq!(result["truncated"], false);
    }
    assert_eq!(
        review[0]["edits"],
        json!([
            {"start":2,"end":4,"before":"🌠","after":"⭐","truncated":false},
            {"start":19,"end":23,"before":"last","after":"尾","truncated":false}
        ])
    );
    assert!(!review[0].to_string().contains("second"));
    assert_eq!(review[1]["count"], 2);
    assert_eq!(review[1]["find"], "x");
    assert_eq!(review[1]["replace"], "星");
    assert_eq!(
        review[1]["matches"],
        json!([{"start":0,"end":1},{"start":3,"end":4}])
    );
    assert_eq!(review[2]["target"], "src/moved.txt");
    assert_eq!(review[3]["preview"], "new\r\n");
    assert_eq!(review[3]["totalLines"], 2);
    assert_eq!(review[4]["totalLines"], 1);
    assert!(review[4].get("preview").is_none());
    assert_eq!(review[5]["preview"], "中");
    assert_eq!(review[5]["sourceEncoding"], "gb18030");
    assert_eq!(review[5]["targetEncoding"], "utf-8");
    assert_eq!(fs::read_to_string(work.join(PATH)).unwrap(), TEXT);
    assert!(!work.join("new").exists());
    assert!(work.join("remove.txt").exists());
    assert_eq!(builder.apply().unwrap().len(), 6);
    assert_eq!(
        fs::read_to_string(work.join(PATH)).unwrap(),
        "\u{feff}舟⭐\r\nfirst\rsecond\n尾"
    );
    assert_eq!(
        fs::read_to_string(work.join("note.md")).unwrap(),
        "星🌠星\r\n"
    );
    assert_eq!(
        fs::read_to_string(work.join("src/moved.txt")).unwrap(),
        "moved"
    );
    assert_eq!(
        fs::read_to_string(work.join("new/note.txt")).unwrap(),
        "new\r\n"
    );
    assert_eq!(fs::read_to_string(work.join("legacy.txt")).unwrap(), "中");
    assert!(!work.join("old.txt").exists());
    assert!(!work.join("remove.txt").exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn review_only_shows_selected_ranges_and_caps_unicode_lines_and_match_counts() {
    let work = project_workspace("file_review_limits");
    let session = open(&work);
    let prefix = format!("{}🌠", "界".repeat(159));
    let long = format!("{prefix}private");
    let source = format!("a\r\n{long}\r\nunselected");
    let end = 3 + long.encode_utf16().count();
    fs::write(work.join(PATH), &source).unwrap();
    let repeated = "🌠x\r\n".repeat(40);
    fs::write(work.join("many.txt"), &repeated).unwrap();
    let legacy = b"one\r\ntwo\rthree\nprivate\xA3";
    fs::write(work.join("legacy.txt"), legacy).unwrap();
    let operations = [
        json!({"operation":"text_edit","path":PATH,"version":io::sha256_digest(source.as_bytes()),"edits":[
            {"start":3,"end":end,"expected":long,"text":"first\r\nsecond\rthird\nprivate"},
            {"start":0,"end":0,"expected":"","text":"插"},
            {"start":1,"end":3,"expected":"\r\n","text":""}]}),
        json!({"operation":"text_replace","path":"many.txt","version":io::sha256_digest(repeated.as_bytes()),
            "find":"x","replace":long,"count":40,"confirm":true}),
        json!({"operation":"file_create","path":"new.txt","text":format!("{}\r\nprivate", "a".repeat(159)),"confirm":true}),
        json!({"operation":"text_transcode","path":"legacy.txt","version":io::sha256_digest(legacy),"encoding":"windows-1252","confirm":true}),
    ];
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let review = stage(&session, &operations, &mut builder).unwrap();
    assert!(review.iter().all(|item| item["truncated"] == true));
    assert_eq!(
        review[0]["edits"],
        json!([
            {"start":0,"end":0,"before":"","after":"插","truncated":false},
            {"start":1,"end":3,"before":"\r\n","after":"","truncated":false},
            {"start":3,"end":end,"before":prefix,"after":"first\r\nsecond\rthird\n","truncated":true}
        ])
    );
    assert_eq!(review[1]["count"], 40);
    assert_eq!(review[1]["replace"], prefix);
    assert_eq!(review[1]["matches"].as_array().unwrap().len(), 32);
    assert_eq!(review[1]["matches"][31], json!({"start":157,"end":158}));
    assert_eq!(review[2]["preview"], "a".repeat(159));
    assert_eq!(review[3]["preview"], "one\r\ntwo\rthree\n");
    assert_eq!(review[3]["totalLines"], 4);
    let printed = serde_json::to_string(&review).unwrap();
    assert!(!printed.contains("private") && !printed.contains("unselected"));
    assert_eq!(fs::read_to_string(work.join(PATH)).unwrap(), source);
    assert_eq!(builder.apply().unwrap().len(), 4);
    assert_eq!(
        fs::read_to_string(work.join("many.txt")).unwrap(),
        repeated.replace('x', &long)
    );
    assert_eq!(
        fs::read_to_string(work.join("legacy.txt")).unwrap(),
        "one\r\ntwo\rthree\nprivate£"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn previews_are_bounded_across_the_whole_batch_even_for_many_short_edits() {
    let work = project_workspace("file_review_budget");
    let session = open(&work);
    let source = "x".repeat(33);
    let version = io::sha256_digest(source.as_bytes());
    let replacement = "m".repeat(160);
    let edits = (0..33)
        .map(|index| {
            json!({
                "start":index, "end":index+1, "expected":"x", "text":replacement
            })
        })
        .collect::<Vec<_>>();
    let mut operations = Vec::new();
    for index in 0..17 {
        let path = format!("{index}.txt");
        fs::write(work.join(&path), &source).unwrap();
        operations
            .push(json!({"operation":"text_edit","path":path,"version":version,"edits":edits}));
    }
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let reviews = stage(&session, &operations, &mut builder).unwrap();
    let mut characters = 0;
    let mut positions = 0;
    for review in &reviews {
        assert_eq!(review["count"], 33);
        assert_eq!(review["truncated"], true);
        let edits = review["edits"].as_array().unwrap();
        assert!(edits.len() <= 32);
        positions += edits.len();
        for item in edits {
            for field in ["before", "after"] {
                characters += item[field].as_str().unwrap().chars().count();
            }
        }
    }
    assert_eq!(positions, 512);
    assert_eq!(characters, 16_384);
    assert_eq!(builder.apply().unwrap().len(), 17);
    assert_eq!(
        fs::read_to_string(work.join("16.txt")).unwrap(),
        replacement.repeat(33)
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn invalid_inputs_conflicts_and_partial_surrogates_leave_the_entire_plan_unstaged() {
    let work = project_workspace("file_plan_failure");
    let session = open(&work);
    let version = io::sha256_digest(TEXT.as_bytes());
    let first = json!({"operation":"file_create","path":"new.txt","text":"ok","confirm":true});
    let existing = json!({"operation":"file_delete","path":PATH,"version":version,"confirm":true});
    let edit =
        |edits: Value| json!({"operation":"text_edit","path":PATH,"version":version,"edits":edits});
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    for invalid in [
        edit(json!([])),
        edit(json!([[2, 4, "🌠", "星"]])),
        edit(json!([{"start":3,"end":4,"expected":"","text":"bad"}])),
        edit(json!([{"start":0,"end":1,"expected":"wrong","text":"bad"}])),
        edit(
            json!([{"start":0,"end":2,"expected":"\u{feff}舟","text":"a"},{"start":1,"end":2,"expected":"舟","text":"b"}]),
        ),
        json!({"operation":"file_create","path":PATH,"text":"overwrite","confirm":true}),
        json!({"operation":"file_create","path":"file.txt","text":"\u{0}","confirm":true}),
        json!({"operation":"file_move","path":PATH,"version":version,"target":"missing/file.java","confirm":true}),
        json!({"operation":"file_delete","path":PATH,"version":version,"confirm":false}),
        json!({"operation":"file_delete","path":PATH,"version":version,"confirm":true,"force":true}),
        json!({"operation":"file_delete","path":PATH,"version":"stale","confirm":true}),
        json!({"operation":"text_replace","path":PATH,"version":version,"find":"s","replace":"S","count":2,"confirm":true}),
        json!({"operation":"text_transcode","path":PATH,"version":version,"encoding":"utf-8","confirm":true}),
        first.clone(),
    ] {
        assert!(
            stage(&session, &[first.clone(), invalid.clone()], &mut builder).is_err(),
            "{invalid}"
        );
        assert!(builder.staged_changes().is_empty());
    }
    fs::write(work.join(PATH), "external").unwrap();
    assert_eq!(
        stage(&session, &[existing], &mut builder)
            .unwrap_err()
            .code(),
        "write.version_conflict"
    );
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    assert!(!work.join("new.txt").exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn transcoding_honors_the_explicit_source_encoding_for_ambiguous_bytes() {
    let work = project_workspace("file_encoding");
    let session = open(&work);
    let path = "currency.txt";
    fs::write(work.join(path), [0xc2, 0xa3, 13, 10]).unwrap();
    let utf8 = read(&session, &json!({"path":path})).unwrap();
    let legacy = read(&session, &json!({"path":path,"encoding":"windows-1252"})).unwrap();
    assert_eq!(utf8["text"], "£\r\n");
    assert_eq!(legacy["text"], "Â£\r\n");
    assert_eq!(legacy["version"], utf8["version"]);
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let request = json!({"operation":"text_transcode","path":path,"version":legacy["version"],
        "encoding":"windows-1252","confirm":true});
    stage(&session, &[request], &mut builder).unwrap();
    assert_eq!(builder.apply().unwrap().len(), 1);
    assert_eq!(fs::read_to_string(work.join(path)).unwrap(), "Â£\r\n");

    let undecodable = [0x81];
    fs::write(work.join(path), undecodable).unwrap();
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let request = json!({"operation":"text_transcode","path":path,"version":io::sha256_digest(&undecodable),
        "encoding":"gb18030","confirm":true});
    assert!(stage(&session, &[request], &mut builder).is_err());
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    assert_eq!(fs::read(work.join(path)).unwrap(), undecodable);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn a_file_changed_after_staging_cancels_publication_of_the_entire_batch() {
    let work = project_workspace("file_plan_stale");
    let session = open(&work);
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let operations = [
        json!({"operation":"file_create","path":"new.txt","text":"new","confirm":true}),
        json!({"operation":"file_delete","path":PATH,"version":io::sha256_digest(TEXT.as_bytes()),"confirm":true}),
    ];
    stage(&session, &operations, &mut builder).unwrap();
    fs::write(work.join(PATH), "updated after review").unwrap();
    assert_eq!(
        builder.apply().unwrap_err().code(),
        "write.version_conflict"
    );
    assert_eq!(
        fs::read_to_string(work.join(PATH)).unwrap(),
        "updated after review"
    );
    assert!(!work.join("new.txt").exists());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn project_text_scope_excludes_structured_writes_links_binary_and_privileged_paths() {
    let work = project_workspace("file_scope");
    let session = open(&work);
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let outside = work.outer().join("outside.txt");
    fs::write(&outside, "keep").unwrap();
    for path in [
        "../outside.txt",
        ".git/config.txt",
        "src/CON.txt",
        "src/a:b.txt",
        "src/name.txt.",
        "src//x.txt",
        outside.to_str().unwrap(),
    ] {
        assert!(read(&session, &json!({"path":path})).is_err());
        assert!(search(&session, &json!({"paths":[path],"query":"entry"})).is_err());
        let create = json!({"operation":"file_create","path":path,"text":"new","confirm":true});
        assert!(stage(&session, &[create], &mut builder).is_err(), "{path}");
    }
    for path in [
        "mod_info.json",
        "ship.ship",
        "table.csv",
        "item.variant",
        "logo.png",
        "run.cmd",
        "plugin.jar",
    ] {
        if path != "mod_info.json" {
            fs::write(work.join(path), "text").unwrap();
        }
        let version = io::sha256_digest(&fs::read(work.join(path)).unwrap());
        let remove =
            json!({"operation":"file_delete","path":path,"version":version,"confirm":true});
        assert!(stage(&session, &[remove], &mut builder).is_err(), "{path}");
    }
    for invalid in [
        json!({"limit":0}),
        json!({"limit":501}),
        json!({"directory":"../"}),
        json!({"unknown":true}),
    ] {
        assert!(list(&session, &invalid).is_err());
    }
    assert!(read(&session, &json!({"path":PATH,"startLine":0})).is_err());
    assert!(read(&session, &json!({"path":PATH,"endLine":9,"startLine":10})).is_err());
    assert!(search(&session, &json!({"query":""})).is_err());
    assert!(
        search(
            &session,
            &json!({"query":"a","paths":[PATH],"directory":"src"})
        )
        .is_err()
    );
    assert!(!is_operation("set_field"));
    assert!(builder.staged_changes().is_empty());
    drop(builder);
    assert_eq!(fs::read_to_string(&outside).unwrap(), "keep");
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn linked_targets_cannot_be_read_or_replaced_by_a_text_change() {
    let (work, outside, link) = TestWorkspace::junction("file_link_scope", "linked");
    let outside = outside.join("link.txt");
    fs::write(&outside, "outside").unwrap();
    let session = open(&work);
    assert_eq!(
        read(&session, &json!({"path":"linked/link.txt"}))
            .unwrap_err()
            .code(),
        "path.link_rejected"
    );
    let mut builder = FileChangeSetBuilder::new(&work).unwrap();
    let remove = json!({"operation":"file_delete","path":"linked/link.txt","version":io::sha256_digest(b"outside"),"confirm":true});
    assert!(stage(&session, &[remove], &mut builder).is_err());
    drop(builder);
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
    release_project_session(&session).unwrap();
    fs::remove_dir(link).unwrap();
    work.close().unwrap();
}
