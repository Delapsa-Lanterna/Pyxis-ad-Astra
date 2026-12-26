use super::files::authorize_change;
use super::preview_files;
use crate::io;
use crate::models::code_editor::CodeFileOperation;
use crate::models::{
    FileChangeReplayDirection, FileReplay, ProjectManifest, SaveAction, WindowIdentity,
};
use crate::services::project::PerformanceTrace;
use crate::services::project::test_support::project_workspace;
use crate::services::{project, project_save, project_sync};
#[cfg(windows)]
use crate::test_support::TestWorkspace;
use std::fs;
use std::path::Path;

fn open(root: &Path) -> ProjectManifest {
    project::open_project_session_traced(root, None, &mut PerformanceTrace::new("code.files"))
        .unwrap()
}

fn identity(manifest: &ProjectManifest) -> WindowIdentity {
    WindowIdentity::CodeEditor {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
    }
}

fn replay(
    manifest: &ProjectManifest,
    direction: FileChangeReplayDirection,
    entry_id: u64,
    revision: u64,
) -> SaveAction {
    SaveAction::ApplyFileChangeSet(FileReplay {
        session_id: manifest.session_id.clone(),
        mod_root: manifest.mod_root.clone(),
        direction,
        entry_id,
        revision,
    })
}

#[test]
fn creates_parents_in_one_replayable_change_and_leaves_an_existing_parent() {
    let root = project_workspace("code_nested_files");
    fs::create_dir(root.join("src")).unwrap();
    let manifest = open(&root);
    let path = "src/test/orbit/Beacon.java";
    let content = "\u{feff}package test.orbit;\r\nclass Beacon {}\n";
    let preview = preview_files(
        identity(&manifest),
        CodeFileOperation::CreateFile {
            target: path.into(),
            text: content.into(),
        },
    )
    .unwrap();
    assert_eq!(preview.files, [path]);
    assert_eq!(preview.directories, ["src/test", "src/test/orbit"]);
    assert_eq!(preview.bytes, content.len());
    assert!(!root.join("src/test").exists());
    let result =
        project_save::execute_save_action(SaveAction::ChangeCodeFiles(preview.request)).unwrap();
    assert_eq!(result.changes.len(), 1);
    assert_eq!(result.history.undo_stack.len(), 1);
    let id = result.history.undo_stack[0].id;
    assert_eq!(fs::read_to_string(root.join(path)).unwrap(), content);
    let previous = project_save::execute_save_action(replay(
        &manifest,
        FileChangeReplayDirection::Undo,
        id,
        result.history.revision,
    ))
    .unwrap();
    assert!(root.join("src").is_dir());
    assert!(!root.join("src/test").exists());
    project_save::execute_save_action(replay(
        &manifest,
        FileChangeReplayDirection::Redo,
        id,
        previous.history.revision,
    ))
    .unwrap();
    assert_eq!(fs::read(root.join(path)).unwrap(), content.as_bytes());
    project_sync::release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn moves_copies_and_deletes_preserve_binary_text_and_empty_directories() {
    let root = project_workspace("code_move");
    fs::create_dir(root.join("source")).unwrap();
    let bytes = [0, 255, 14, 1];
    fs::write(root.join("source/blob"), bytes).unwrap();
    fs::write(root.join("source/note"), "混合\r\n换行\r").unwrap();
    let manifest = open(&root);
    let apply = |operation| {
        project_save::execute_save_action(SaveAction::ChangeCodeFiles(
            preview_files(identity(&manifest), operation)
                .unwrap()
                .request,
        ))
        .unwrap()
    };
    apply(CodeFileOperation::CreateDirectory {
        target: "source/empty".into(),
    });
    apply(CodeFileOperation::Copy {
        source: "source".into(),
        target: "backup".into(),
    });
    let moved = apply(CodeFileOperation::Move {
        source: "source".into(),
        target: "renamed".into(),
    });
    assert!(!root.join("source").exists());
    assert_eq!(
        moved.session_updates[0].content.invalidation.renames,
        Some(vec![(
            moved.changes[0].before_path.clone(),
            moved.changes[0].after_path.clone()
        )])
    );
    apply(CodeFileOperation::Move {
        source: "renamed/blob".into(),
        target: "asset.bin".into(),
    });
    apply(CodeFileOperation::Copy {
        source: "asset.bin".into(),
        target: "renamed/blob".into(),
    });
    assert_eq!(fs::read(root.join("asset.bin")).unwrap(), bytes);
    let removed = preview_files(
        identity(&manifest),
        CodeFileOperation::Delete {
            source: "renamed".into(),
        },
    )
    .unwrap();
    assert_eq!(removed.files, ["renamed/blob", "renamed/note"]);
    assert_eq!(removed.directories, ["renamed", "renamed/empty"]);
    assert_eq!(removed.bytes, bytes.len() + "混合\r\n换行\r".len());
    let result =
        project_save::execute_save_action(SaveAction::ChangeCodeFiles(removed.request)).unwrap();
    assert!(!root.join("renamed").exists());
    let id = result.history.undo_stack.last().unwrap().id;
    project_save::execute_save_action(replay(
        &manifest,
        FileChangeReplayDirection::Undo,
        id,
        result.history.revision,
    ))
    .unwrap();
    for dir in ["renamed", "backup"] {
        let directory = root.join(dir);
        assert!(directory.join("empty").is_dir());
        assert_eq!(fs::read(directory.join("blob")).unwrap(), bytes);
        assert_eq!(
            fs::read_to_string(directory.join("note")).unwrap(),
            "混合\r\n换行\r"
        );
    }
    project_sync::release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn refuses_stale_confirmations_contents_parent_scope_and_operation_changes() {
    let root = project_workspace("code_change_guard");
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/file"), "a").unwrap();
    let manifest = open(&root);
    let review = |op| preview_files(identity(&manifest), op).unwrap().request;
    let mut changed = review(CodeFileOperation::Delete {
        source: "src/file".into(),
    });
    changed.operation = CodeFileOperation::Delete {
        source: "src".into(),
    };
    let delete = review(CodeFileOperation::Delete {
        source: "src".into(),
    });
    let create = review(CodeFileOperation::CreateFile {
        target: "test/sample".into(),
        text: "".into(),
    });
    let copy = review(CodeFileOperation::Copy {
        source: "src/file".into(),
        target: "copy".into(),
    });
    assert!(authorize_change(identity(&manifest), &changed.session_id).is_ok());
    let mut foreign = changed.clone();
    foreign.session_id.push('x');
    assert_eq!(
        authorize_change(identity(&manifest), &foreign.session_id)
            .unwrap_err()
            .code(),
        "code_editor.owner"
    );
    fs::create_dir(root.join("test")).unwrap();
    fs::write(root.join("src/file"), "b").unwrap();
    for input in [create, delete, copy, changed] {
        let error =
            project_save::execute_save_action(SaveAction::ChangeCodeFiles(input)).unwrap_err();
        assert_eq!(error.code(), "write.version_conflict");
    }
    assert_eq!(fs::read_to_string(root.join("src/file")).unwrap(), "b");
    assert!(!root.join("test/sample").exists());
    assert!(!root.join("copy").exists());
    let exact = review(CodeFileOperation::CreateFile {
        target: "copy".into(),
        text: "new".into(),
    });
    fs::write(root.join("copy"), "occupied").unwrap();
    assert_eq!(
        project_save::execute_save_action(SaveAction::ChangeCodeFiles(exact))
            .unwrap_err()
            .code(),
        "code_editor.exists"
    );
    assert_eq!(fs::read_to_string(root.join("copy")).unwrap(), "occupied");
    let valid = review(CodeFileOperation::Delete {
        source: "src/file".into(),
    });
    let saved = project_save::execute_save_action(SaveAction::ChangeCodeFiles(valid)).unwrap();
    assert_eq!(saved.history.undo_stack.len(), 1);
    project_sync::release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[test]
fn rejects_invalid_names_overwrites_recursive_moves_and_partial_snapshots() {
    let root = project_workspace("code_names");
    let directory = root.join("test");
    fs::create_dir(&directory).unwrap();
    fs::write(directory.join("file"), "text").unwrap();
    fs::create_dir(directory.join("sub")).unwrap();
    let manifest = open(&root);
    for path in [
        "",
        "..",
        "/outside",
        "a//b",
        "test/./b",
        "test/../b",
        "test",
        "a/CON.java",
        "Aux",
        "Lpt1.xyz",
        "NUL ",
        "b:other",
        "a/name.",
        "a\\..\\b",
        "a?b",
        "test/file/other",
    ] {
        assert!(
            preview_files(
                identity(&manifest),
                CodeFileOperation::CreateDirectory {
                    target: path.into()
                }
            )
            .is_err(),
            "{path}"
        );
    }
    for target in [
        "test/sub/child",
        "test/new",
        "absent/child",
        "test/file",
        "test",
    ] {
        assert!(
            preview_files(
                identity(&manifest),
                CodeFileOperation::Move {
                    source: "test".into(),
                    target: target.into()
                }
            )
            .is_err(),
            "{target}"
        );
    }
    assert_eq!(
        io::snapshot_insertion(&directory, 3, 2).unwrap_err().code(),
        "write.snapshot_bytes"
    );
    assert_eq!(
        io::snapshot_insertion(&directory, 4, 1).unwrap_err().code(),
        "write.snapshot_entries"
    );
    assert_eq!(io::snapshot_insertion(&directory, 4, 2).unwrap().1, 4);
    assert_eq!(fs::read_to_string(directory.join("file")).unwrap(), "text");
    project_sync::release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[cfg(windows)]
#[test]
fn changes_only_windows_case_and_replays_the_original_spelling() {
    let root = project_workspace("code_names_case");
    fs::write(root.join("Sample.java"), "class Sample{}").unwrap();
    let manifest = open(&root);
    let operation = CodeFileOperation::Move {
        source: "Sample.java".into(),
        target: "SAMPLE.java".into(),
    };
    let change = preview_files(identity(&manifest), operation).unwrap();
    let saved =
        project_save::execute_save_action(SaveAction::ChangeCodeFiles(change.request)).unwrap();
    let path = root.join("Sample.java");
    assert!(path.canonicalize().unwrap().ends_with("SAMPLE.java"));
    let undone = project_save::execute_save_action(replay(
        &manifest,
        FileChangeReplayDirection::Undo,
        saved.history.undo_stack[0].id,
        saved.history.revision,
    ))
    .unwrap();
    assert!(path.canonicalize().unwrap().ends_with("Sample.java"));
    assert_eq!(
        undone.session_updates[0].content.invalidation.renames,
        Some(vec![(
            saved.changes[0].after_path.clone(),
            saved.changes[0].before_path.clone()
        )])
    );
    project_sync::release_project_session(&manifest.session_id).unwrap();
    root.close().unwrap();
}

#[cfg(windows)]
#[test]
fn junctions_in_parent_and_descendant_paths_stop_file_operations() {
    let (root, outside, link) = TestWorkspace::junction("code_junction", "test/link");
    fs::write(outside.join("file"), "original").unwrap();
    let manifest = open(&root);
    for operation in [
        CodeFileOperation::CreateFile {
            target: "test/link/file2".into(),
            text: "new".into(),
        },
        CodeFileOperation::Delete {
            source: "test/link/file".into(),
        },
        CodeFileOperation::Delete {
            source: "test".into(),
        },
    ] {
        assert_eq!(
            preview_files(identity(&manifest), operation)
                .unwrap_err()
                .code(),
            "path.link_rejected"
        );
    }
    assert_eq!(
        fs::read_to_string(outside.join("file")).unwrap(),
        "original"
    );
    assert!(!outside.join("file2").exists());
    project_sync::release_project_session(&manifest.session_id).unwrap();
    fs::remove_dir(link).unwrap();
    root.close().unwrap();
}
