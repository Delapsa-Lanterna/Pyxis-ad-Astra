use super::{
    core_root, documents, enqueue_in, finish, lanes, location, publish, release_window, sources,
};
use crate::errors::AppError;
use crate::models::code_editor::{
    CodeDestination, CodeDocument, CodeEditorDelivery, CodeEditorOpen, CodeEditorResult,
    CodeScriptRequest,
};
use crate::models::{MiscConfigKind, TextFileOpen, WindowIdentity};
use crate::services::project::PerformanceTrace;
use crate::services::{java_project, project, project_sync, query_root_files};
use crate::test_support::{self, TestWorkspace};
use std::fs;
use std::io::Error as IoError;
use std::sync::Arc;
use std::thread;
use tauri::Error as TauriError;
use tauri::ipc::Channel;

#[test]
fn project_sources_describe_ready_references_without_starting_java() {
    if test_support::isolated_test() {
        return;
    }
    let work = TestWorkspace::new("code_project_sources");
    java_project::initialize(&work.join("configuration")).unwrap();
    let previous = project::reference_sources().unwrap();
    let mut sessions = Vec::new();
    let game = work.join("game");
    fs::create_dir_all(game.join("starsector-core")).unwrap();
    fs::write(game.join("starsector-core/config.txt"), b"Core").unwrap();
    for name in ["sample", "library", "config"] {
        let path = work.join(name);
        fs::create_dir_all(if name == "config" {
            path.clone()
        } else {
            path.join("src")
        })
        .unwrap();
        fs::write(
            path.join("mod_info.json"),
            format!("{{\"id\":\"{name}\",\"name\":\"{name}\"}}"),
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("code.sources");
        let manifest =
            project::open_project_session_traced(&path, Some(&game), &mut trace).unwrap();
        sessions.push(manifest);
    }
    let library_dir = work.join("library");
    fs::write(library_dir.join("fake.png"), "\u{feff}星\r\n").unwrap();
    fs::write(library_dir.join("fake.java"), b"PK\x03\x04").unwrap();
    fs::write(library_dir.join("bad"), [0x80]).unwrap();
    fs::write(library_dir.join("large"), vec![b'x'; 4 * 1024 * 1024 + 1]).unwrap();
    fs::write(library_dir.join("limit"), vec![b'x'; 4 * 1024 * 1024]).unwrap();
    project::set_reference_sources(&[
        sessions[1].session_id.clone(),
        sessions[2].session_id.clone(),
    ])
    .unwrap();
    let identity = || WindowIdentity::CodeEditor {
        session_id: sessions[0].session_id.clone(),
        mod_root: sessions[0].mod_root.clone(),
    };
    project::set_reference_order(vec![
        sessions[1].session_id.clone(),
        sessions[0].session_id.clone(),
        sessions[2].session_id.clone(),
    ])
    .unwrap();
    let snapshot = sources(identity()).unwrap();
    assert_eq!(
        snapshot.composition_roots,
        [
            snapshot.file_roots[3].mod_root.clone(),
            snapshot.file_roots[1].mod_root.clone()
        ]
    );
    project::set_reference_order(Vec::new()).unwrap();
    assert_eq!(sources(identity()).unwrap().composition_roots.len(), 3);
    project::set_reference_order(previous.order).unwrap();
    assert_eq!(snapshot.tables.len(), sessions[0].table_summaries.len());
    for (key, path) in &snapshot.tables {
        assert_eq!(*path, sessions[0].table_summaries[key].path);
    }
    assert_eq!(snapshot.sources.len(), 2);
    assert!(!snapshot.sources[0].read_only);
    assert!(snapshot.sources[1].read_only);
    assert_eq!(snapshot.sources[1].directory.as_deref(), Some("src"));
    assert_eq!(snapshot.analysis_roots.len(), 2);
    assert_eq!(snapshot.file_roots.len(), 4);
    assert!(!snapshot.file_roots[0].read_only);
    assert_eq!(snapshot.file_roots[2].label, "config");
    assert_eq!(snapshot.file_roots[3].session_id, None);
    assert_eq!(
        snapshot.core_root.as_ref(),
        Some(&snapshot.file_roots[3].mod_root)
    );
    assert!(snapshot.file_roots[1..].iter().all(|root| root.read_only));
    let library = Some(sessions[1].session_id.as_str());
    let docs = |source: Option<&str>, paths: &[&str]| {
        documents(
            identity(),
            source,
            &paths.iter().map(|p| (*p).into()).collect::<Vec<_>>(),
        )
    };
    let files = query_root_files(&core_root(identity()).unwrap()).unwrap();
    assert!(files.iter().any(|file| file.rel_path == "config.txt"));
    assert!(
        matches!(&docs(None, &["config.txt"]).unwrap()[0], CodeDocument::Text { text } if text == "Core")
    );
    assert!(docs(library, &["a"; 33]).is_err());
    assert!(docs(Some("not-published"), &["mod_info.json"]).is_err());
    let data = docs(
        library,
        &[
            "fake.png",
            "fake.java",
            "large",
            "bad",
            "../sample/mod_info.json",
            "absent",
        ],
    )
    .unwrap();
    assert!(matches!(&data[0], CodeDocument::Text { text } if text == "\u{feff}星\r\n"));
    assert!(matches!(data[1], CodeDocument::Binary));
    assert!(matches!(data[2], CodeDocument::Large));
    assert!(
        matches!(&data[3], CodeDocument::Problem { diagnostic } if diagnostic.code == "text.invalid_utf8")
    );
    assert!(
        matches!(&data[4], CodeDocument::Problem { diagnostic } if diagnostic.code.starts_with("path."))
    );
    assert!(
        matches!(&data[5], CodeDocument::Problem { diagnostic } if diagnostic.location.is_some() && diagnostic.code == "text.missing")
    );
    assert!(
        matches!(&docs(None, &["data/absent/Type.java"]).unwrap()[0], CodeDocument::Problem { diagnostic } if diagnostic.code == "text.missing")
    );
    let nested = library_dir.join("src/search");
    fs::create_dir_all(&nested).unwrap();
    fs::write(nested.join("B.java"), b"second").unwrap();
    let siblings = [
        "src/search/A.java",
        "src/search/B.java",
        "src/search/A.java",
    ];
    for content in ["first", "changed"] {
        fs::write(nested.join("A.java"), content).unwrap();
        let result = docs(library, &siblings).unwrap();
        assert_eq!(result.len(), siblings.len());
        for (item, expected) in result.iter().zip([content, "second", content]) {
            assert!(matches!(item, CodeDocument::Text { text } if text == expected));
        }
    }
    let batch = docs(library, &["limit", "fake.png"]).unwrap();
    assert_eq!(batch.len(), 1);
    assert!(matches!(&batch[0], CodeDocument::Text { text } if text.len() == 4 * 1024 * 1024));
    assert!(
        matches!(&docs(Some(&sessions[0].session_id), &["mod_info.json"]).unwrap()[0], CodeDocument::Text { text } if text.contains("sample"))
    );
    let locate = |source| {
        location(
            identity(),
            source,
            CodeDestination::MiscConfig {
                file: MiscConfigKind::Settings,
            },
            Some("plugins".into()),
        )
    };
    for target in [
        serde_json::json!({"kind":"miscConfig","file":"engineStyles"}),
        serde_json::json!({"kind":"mission","id":"demo"}),
        serde_json::json!({"kind":"modInfo"}),
    ] {
        let decoded: CodeDestination = serde_json::from_value(target.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), target);
    }
    assert!(
        serde_json::from_value::<CodeDestination>(
            serde_json::json!({"kind":"miscConfig","file":"other"})
        )
        .is_err()
    );
    let core = locate(None).unwrap();
    assert!(core.core);
    assert_eq!(core.session_id, sessions[0].session_id);
    let other = locate(library).unwrap();
    assert!(!other.core);
    assert_eq!(other.session_id, sessions[1].session_id);
    assert_eq!(other.mod_root, sessions[1].mod_root);
    assert_eq!(other.field.as_deref(), Some("plugins"));
    assert_eq!(
        locate(Some("not-published")).unwrap_err().code(),
        "code_editor.source"
    );
    project::set_reference_sources(&Vec::new()).unwrap();
    assert_eq!(locate(library).unwrap_err().code(), "code_editor.source");
    assert_eq!(
        docs(library, &["fake.png"]).unwrap_err().code(),
        "code_editor.source"
    );
    assert_eq!(sources(identity()).unwrap().sources.len(), 1);
    for manifest in sessions {
        project_sync::release_project_session(&manifest.session_id).unwrap();
    }
    let previous_ids = previous
        .sources
        .into_iter()
        .map(|source| source.session_id)
        .collect::<Vec<_>>();
    project::set_reference_sources(&previous_ids).unwrap();
    work.close().unwrap();
}

fn file(path: &str) -> TextFileOpen {
    TextFileOpen {
        path: path.into(),
        line: None,
        column: None,
    }
}
#[test]
fn code_editor_queue_keeps_fifo_receipts_and_releases_pending_files() {
    let label = "code-editor-fifo-fixture";
    let first = enqueue_in(
        lanes().unwrap().entry(label.into()).or_default(),
        CodeEditorDelivery {
            key: "first".into(),
            files: vec![file("A.java")],
            configuration: None,
            script: None,
            java_type: None,
        },
    )
    .unwrap();
    let second = enqueue_in(
        lanes().unwrap().entry(label.into()).or_default(),
        CodeEditorDelivery {
            key: "second".into(),
            files: vec![file("B.java")],
            configuration: None,
            script: None,
            java_type: None,
        },
    )
    .unwrap();
    assert!(finish(label, "second", Ok(vec![])).is_err());
    let waiter = Arc::clone(&first);
    let waiting = thread::spawn(move || waiter.wait().unwrap());
    finish(
        label,
        "first",
        Ok(vec![CodeEditorResult {
            java_type: None,
            path: "A.java".into(),
            diagnostic: None,
        }]),
    )
    .unwrap();
    assert_eq!(waiting.join().unwrap()[0].path, "A.java");
    assert_eq!(
        lanes().unwrap()[label].tasks.front().unwrap().delivery.key,
        "second"
    );
    release_window(label).unwrap();
    let receipt = second.wait().unwrap();
    assert_eq!(receipt[0].path, "B.java");
    assert_eq!(
        receipt[0].diagnostic.as_ref().unwrap().code,
        "code_editor.released"
    );
    assert!(!lanes().unwrap().contains_key(label));
}

#[test]
fn code_editor_delivery_failure_completes_waiters_and_allows_resubscription() {
    let label = "code-editor-channel-fixture";
    let task = enqueue_in(
        lanes().unwrap().entry(label.into()).or_default(),
        CodeEditorDelivery {
            key: "pending".into(),
            files: vec![file("Sample.java")],
            configuration: None,
            script: None,
            java_type: None,
        },
    )
    .unwrap();
    {
        let mut lanes = lanes().unwrap();
        let lane = lanes.get_mut(label).unwrap();
        lane.channel = Some(Channel::new(|_| {
            Err(TauriError::Io(IoError::other("sample transport closed")))
        }));
        assert!(publish(lane).is_err());
        assert!(lane.tasks.is_empty());
        assert!(lane.channel.is_none());
    }
    assert_eq!(
        task.wait().unwrap()[0].diagnostic.as_ref().unwrap().code,
        "code_editor.delivery_failed"
    );
    release_window(label).unwrap();
}

#[test]
fn code_editor_type_failures_settle_the_current_request_and_release_later_lookups() {
    let label = "code-editor-type";
    let send = |key: &str| {
        enqueue_in(
            lanes().unwrap().entry(label.into()).or_default(),
            CodeEditorDelivery {
                key: key.into(),
                files: vec![],
                configuration: None,
                script: None,
                java_type: Some("game.星$Nested".into()),
            },
        )
        .unwrap()
    };
    let first = send("a");
    let second = send("b");
    let json = serde_json::to_value(&first.delivery).unwrap();
    assert_eq!(json["javaType"], "game.星$Nested");
    let error = AppError::message("type.missing", "Unavailable")
        .at_position(3, Some(5))
        .diagnostic();
    finish(label, "a", Err(error)).unwrap();
    let received = first.wait().unwrap_err();
    assert_eq!(received.code, "type.missing");
    assert_eq!(received.location.unwrap().line, Some(3));
    release_window(label).unwrap();
    assert_eq!(second.wait().unwrap_err().code, "code_editor.released");
}

#[test]
fn code_editor_script_requests_return_only_their_own_created_type() {
    let label = "code-editor-script";
    let send = |key: &str| {
        enqueue_in(
            lanes().unwrap().entry(label.into()).or_default(),
            CodeEditorDelivery {
                key: key.into(),
                files: vec![],
                java_type: None,
                configuration: None,
                script: Some(CodeScriptRequest {
                    template: "system".into(),
                    field: "statsScript".into(),
                    previous: "demo.Before".into(),
                }),
            },
        )
        .unwrap()
    };
    let first = send("cancel");
    let second = send("create");
    let last = send("release");
    let json = serde_json::to_value(&second.delivery).unwrap();
    assert_eq!(json["script"]["previous"], "demo.Before");
    assert!(json.get("javaType").is_none());
    finish(label, "cancel", Ok(vec![])).unwrap();
    assert!(first.wait().unwrap().is_empty());
    let receipt = serde_json::from_str::<CodeEditorResult>(
        r#"{"path":"src/demo/After.java","diagnostic":null,"javaType":"demo.After"}"#,
    )
    .unwrap();
    finish(label, "create", Ok(vec![receipt])).unwrap();
    let result = serde_json::to_value(second.wait().unwrap()).unwrap();
    assert!(result[0].get("script").is_none());
    assert_eq!(result[0]["javaType"], "demo.After");
    assert_eq!(result[0]["path"], "src/demo/After.java");
    release_window(label).unwrap();
    assert_eq!(last.wait().unwrap_err().code, "code_editor.released");
}

#[test]
fn configuration_requests_retain_read_only_paths_and_physical_fields() {
    let input: CodeEditorOpen = serde_json::from_value(serde_json::json!({
        "sessionId":"s","modRoot":"M:/mod","files":[],
        "configuration":{"path":"M:/core/a.json","field":["ids","1","a.b"],"readOnly":true}
    }))
    .unwrap();
    let label = "code-editor-configuration";
    let task = enqueue_in(
        lanes().unwrap().entry(label.into()).or_default(),
        CodeEditorDelivery {
            key: "source".into(),
            files: input.files,
            java_type: input.java_type,
            script: input.script,
            configuration: input.configuration,
        },
    )
    .unwrap();
    let delivery = serde_json::to_value(&task.delivery).unwrap();
    assert_eq!(
        delivery["configuration"],
        serde_json::json!({"path":"M:/core/a.json","field":["ids","1","a.b"],"readOnly":true})
    );
    assert!(delivery.get("script").is_none());
    release_window(label).unwrap();
    assert_eq!(task.wait().unwrap_err().code, "code_editor.released");
}
