use super::*;
use crate::models::{CloseDecision, ClosePhase, TextWindowLocation};
use crate::services::app_lifecycle::{self, with_external_write_guard};
use crate::services::project::PerformanceTrace;
use crate::services::project::test_support::project_workspace;
use crate::services::project_sync::release_project_session;
use crate::test_support;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{Listener, test};

#[test]
fn external_session_holds_allow_independent_projects_in_the_same_main_window() {
    if test_support::isolated_test() {
        return;
    }
    let reserve = |id, name: &str| {
        let scope = CloseScope::Sessions {
            session_ids: vec![name.into()],
        };
        hold_close(id, "main", &scope, None, Some(name)).unwrap()
    };
    reserve(71, "first").unwrap();
    let second = reserve(72, "second");
    let duplicate = reserve(73, "first");
    let close = hold_close(74, "main", &CloseScope::Application, None, None).unwrap();
    release_close(71).unwrap();
    if second.is_ok() {
        release_close(72).unwrap();
    }
    assert_eq!(second.unwrap(), ["main"]);
    assert_eq!(duplicate.unwrap_err(), 71);
    assert_eq!(close.unwrap_err(), 71);
}

#[test]
fn external_session_siblings_share_a_parent_editor_but_not_a_write_root() {
    if test_support::isolated_test() {
        return;
    }
    let reserve = |id, root: &str| {
        let scope = CloseScope::Sessions {
            session_ids: vec![root.into(), "D:/parent".into()],
        };
        hold_close(id, "main", &scope, None, Some(root)).unwrap()
    };
    reserve(71, "D:/parent/nest").unwrap();
    let sibling = reserve(72, "D:/parent/nested");
    let parent = reserve(73, "D:/parent");
    let close = hold_close(74, "main", &CloseScope::Application, None, None).unwrap();
    release_close(71).unwrap();
    if sibling.is_ok() {
        release_close(72).unwrap();
    }
    assert_eq!(sibling.unwrap(), ["main"]);
    assert_eq!(parent.unwrap_err(), 71);
    assert_eq!(close.unwrap_err(), 71);
}

#[test]
fn a_nested_project_write_checks_parent_code_editors_but_skips_sibling_projects() {
    if test_support::isolated_test() {
        return;
    }
    let workspace = project_workspace("guard_nested");
    let open = |name: &str| {
        let root = workspace.join(name);
        fs::create_dir(&root).unwrap();
        fs::write(root.join("mod_info.json"), "{}").unwrap();
        project::open_project_session_traced(&root, None, &mut PerformanceTrace::new("fixture"))
            .unwrap()
    };
    let parent = open("project");
    let sibling = open("project/nest");
    let child = open("project/nested");
    let change = io::build_text_change(
        &workspace.join("project/nested/notes.txt"),
        Some("saved".into()),
    )
    .unwrap();
    let parent_id = parent.session_id.clone();
    let code = |session_id: String, mod_root: String| {
        registry().unwrap().register(
            WindowIdentity::CodeEditor {
                session_id,
                mod_root,
            },
            "code".into(),
            ManagedWindowInput::CodeEditor,
        )
    };
    let editor = code(parent.session_id, parent.mod_root);
    let other = code(sibling.session_id.clone(), sibling.mod_root);
    let app = test::mock_app();
    let sessions = [child.session_id];
    let dirty = Arc::new(AtomicUsize::new(1));
    for label in ["main", editor.as_str()] {
        let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::default())
            .build()
            .unwrap();
        if label != "main" {
            registry()
                .unwrap()
                .instances
                .get_mut(label)
                .unwrap()
                .creating = false;
        }
        app_lifecycle::ready(label).unwrap();
        let label = label.to_owned();
        let parent_id = parent_id.clone();
        let child_id = sessions[0].clone();
        let path = change.after_path.clone();
        let dirty = dirty.clone();
        window.listen("window-lifecycle-close-requested", move |event| {
            let message: Value = serde_json::from_str(event.payload()).unwrap();
            if message["phase"] == "releaseWrite" {
                return;
            }
            assert_eq!(message["writePaths"], serde_json::json!([path]));
            let ids = message["scope"]["sessionIds"].as_array().unwrap();
            assert_eq!(ids[0], child_id);
            let accepts = label == "main"
                || dirty.load(Ordering::SeqCst) == 0
                || !ids.iter().any(|id| id == &parent_id);
            app_lifecycle::reply(
                &label,
                message["operationId"].as_u64().unwrap(),
                ClosePhase::GuardWrite,
                accepts,
                (!accepts).then(|| AppError::message("bridge.unsaved", "dirty").diagnostic()),
                accepts.then_some(CloseDecision::Guarded),
            )
            .unwrap();
        });
    }
    let result = with_external_write_guard(app.handle(), &sessions, |guard| {
        assert!(accepts_save("main", Some(&sibling.session_id)).unwrap());
        guard.confirm(slice::from_ref(&change), || Ok(()))
    });
    dirty.store(0, Ordering::SeqCst);
    fs::write(workspace.join("mod_info.json"), "{}").unwrap();
    let opened = with_external_write_guard(app.handle(), &sessions, |guard| {
        guard.confirm(slice::from_ref(&change), || {
            project::open_project_session_traced(
                &workspace,
                None,
                &mut PerformanceTrace::new("late"),
            )?;
            Ok(())
        })
    });
    let clean = with_external_write_guard(app.handle(), &sessions, |guard| {
        guard.confirm(slice::from_ref(&change), || Ok(()))
    });
    let replaced = with_external_write_guard(app.handle(), &sessions, |guard| {
        guard.confirm(slice::from_ref(&change), || {
            fs::rename(workspace.join("project"), workspace.join("previous"))?;
            fs::create_dir(workspace.join("project"))?;
            fs::write(workspace.join("project/mod_info.json"), "{}")?;
            fs::rename(
                workspace.join("previous/nested"),
                workspace.join("project/nested"),
            )?;
            Ok(())
        })
    });
    project::current_project_manifest(&sessions[0]).unwrap();
    for label in ["main", editor.as_str()] {
        app_lifecycle::loading(label).unwrap();
    }
    release_window(&editor).unwrap();
    release_window(&other).unwrap();
    workspace.close().unwrap();
    assert_eq!(result.unwrap_err().code(), "bridge.unsaved");
    assert_eq!(opened.unwrap_err().code(), "bridge.busy");
    clean.unwrap();
    assert_eq!(replaced.unwrap_err().code(), "session.root_changed");
}

#[test]
fn a_parent_write_respects_open_child_projects_after_their_descriptor_is_removed() {
    if test_support::isolated_test() {
        return;
    }
    let workspace = project_workspace("lost_descriptor");
    let child = workspace.join("mods/nested");
    fs::create_dir_all(&child).unwrap();
    fs::write(workspace.join("mod_info.json"), "{}").unwrap();
    fs::write(child.join("mod_info.json"), "{}").unwrap();
    fs::write(child.join("notes.txt"), "before").unwrap();
    let open = |path: &Path| {
        project::open_project_session_traced(path, None, &mut PerformanceTrace::new("fixture"))
    };
    let sessions = [open(&workspace).unwrap().session_id];
    let nested = open(&child).unwrap();
    fs::remove_file(child.join("mod_info.json")).unwrap();
    let app = test::mock_app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    app_lifecycle::ready("main").unwrap();
    main.listen("window-lifecycle-close-requested", move |event| {
        let message: Value = serde_json::from_str(event.payload()).unwrap();
        if message["phase"] == "guardWrite" {
            app_lifecycle::reply(
                "main",
                message["operationId"].as_u64().unwrap(),
                ClosePhase::GuardWrite,
                true,
                None,
                Some(CloseDecision::Guarded),
            )
            .unwrap();
        }
    });
    let file = io::build_text_change(&child.join("notes.txt"), Some("after".into())).unwrap();
    let folder = io::build_directory_delete_change(&workspace.join("mods")).unwrap();
    let other =
        io::build_text_change(&workspace.join("mods/notes.txt"), Some("other".into())).unwrap();
    let check = |change| {
        with_external_write_guard(app.handle(), &sessions, |guard| {
            guard.confirm(slice::from_ref(change), || Ok(()))
        })
    };
    let inside = check(&file);
    let enclosing = check(&folder);
    check(&other).unwrap();
    release_project_session(&nested.session_id).unwrap();
    check(&file).unwrap();
    fs::write(child.join("mod_info.json"), "{}").unwrap();
    let late = with_external_write_guard(app.handle(), &sessions, |guard| {
        guard.confirm(slice::from_ref(&other), || open(&child).map(|_| ()))
    });
    app_lifecycle::loading("main").unwrap();
    workspace.close().unwrap();
    assert_eq!(inside.unwrap_err().code(), "project.nested_mod");
    assert_eq!(enclosing.unwrap_err().code(), "project.nested_mod");
    assert_eq!(late.unwrap_err().code(), "bridge.busy");
}

#[test]
fn external_write_requires_all_live_editors_and_releases_them_after_every_outcome() {
    let root = project_workspace("guard_write");
    let manifest =
        project::open_project_session_traced(&root, None, &mut PerformanceTrace::new("fixture"))
            .unwrap();
    let sessions = [manifest.session_id.clone()];
    let child = registry().unwrap().register(
        WindowIdentity::CodeEditor {
            session_id: manifest.session_id.clone(),
            mod_root: manifest.mod_root.clone(),
        },
        "code".into(),
        ManagedWindowInput::CodeEditor,
    );
    let recovery = registry().unwrap().register(
        WindowIdentity::Recovery {
            mod_root: Some(manifest.mod_root),
            path: root.join("mod_info.json").to_string_lossy().into_owned(),
        },
        "recovery".into(),
        ManagedWindowInput::TextEditor {
            location: TextWindowLocation {
                context_label: None,
                context_severity: None,
                message: None,
                line: None,
                column: None,
            },
        },
    );
    let app = test::mock_app();
    let mode = Arc::new(AtomicUsize::new(0));
    let events = Arc::new(Mutex::new(Vec::new()));
    let writes = AtomicUsize::new(0);
    let mut change = io::build_text_change(&root.join("mod_info.json"), Some("{}".into())).unwrap();
    change.after_path = Path::new(&change.before_path)
        .with_file_name("new.json")
        .to_string_lossy()
        .into_owned();
    let write = || {
        with_external_write_guard(app.handle(), &sessions, |guard| {
            guard.confirm(slice::from_ref(&change), || Ok(()))?;
            writes.fetch_add(1, Ordering::SeqCst);
            assert!(!accepts_save("main", Some(&sessions[0])).unwrap());
            assert!(!accepts_save(&child, None).unwrap());
            assert!(!accepts_save(&recovery, None).unwrap());
            assert!(accepts_save("main", Some("other-session")).unwrap());
            assert_eq!(
                with_external_write_guard(app.handle(), &sessions, |_| Ok(()))
                    .unwrap_err()
                    .code(),
                "bridge.busy"
            );
            Ok(55)
        })
    };
    let labels = ["main", child.as_str(), recovery.as_str()];
    for (index, label) in labels.iter().enumerate() {
        let window = WebviewWindowBuilder::new(&app, *label, WebviewUrl::default())
            .build()
            .unwrap();
        if *label != "main" {
            registry()
                .unwrap()
                .instances
                .get_mut(*label)
                .unwrap()
                .creating = false;
        }
        if index != 2 {
            app_lifecycle::ready(label).unwrap();
        }
        let mode = mode.clone();
        let events = events.clone();
        let label = label.to_string();
        let paths = serde_json::json!([change.before_path, change.after_path]);
        window.listen("window-lifecycle-close-requested", move |event| {
            let message: Value = serde_json::from_str(event.payload()).unwrap();
            let phase = message["phase"].as_str().unwrap();
            events.lock().unwrap().push((index, phase.to_string()));
            if phase == "releaseWrite" {
                return;
            }
            assert_eq!(phase, "guardWrite");
            assert_eq!(message["writePaths"], paths);
            let id = message["operationId"].as_u64().unwrap();
            let behavior = mode.load(Ordering::SeqCst);
            if index == 2 && behavior == 1 {
                let error = AppError::message("bridge.unsaved", "fixture");
                app_lifecycle::reply(
                    &label,
                    id,
                    ClosePhase::GuardWrite,
                    false,
                    Some(error.diagnostic()),
                    None,
                )
                .unwrap();
                return;
            }
            if index == 2 && behavior == 2 {
                app_lifecycle::reply(&label, id, ClosePhase::GuardWrite, true, None, None).unwrap();
                return;
            }
            if index == 2 && behavior == 3 {
                app_lifecycle::reply(
                    "other",
                    id,
                    ClosePhase::GuardWrite,
                    true,
                    None,
                    Some(CloseDecision::Guarded),
                )
                .unwrap();
                app_lifecycle::reply(&label, id, ClosePhase::Confirm, true, None, None).unwrap();
                return;
            }
            app_lifecycle::reply(
                &label,
                id,
                ClosePhase::GuardWrite,
                true,
                None,
                Some(CloseDecision::Guarded),
            )
            .unwrap();
            if index == 2 && behavior == 4 {
                app_lifecycle::loading(&label).unwrap();
            }
        });
    }
    assert_eq!(write().unwrap_err().code(), "bridge.window_unavailable");
    for (behavior, code) in [
        (1, "bridge.unsaved"),
        (2, "bridge.window_unavailable"),
        (3, "bridge.window_timeout"),
        (4, "bridge.window_unavailable"),
    ] {
        app_lifecycle::ready(&recovery).unwrap();
        mode.store(behavior, Ordering::SeqCst);
        events.lock().unwrap().clear();
        assert_eq!(write().unwrap_err().code(), code);
        assert_eq!(writes.load(Ordering::SeqCst), 0);
        assert!(accepts_save(&child, None).unwrap());
        for index in 0..3 {
            assert!(
                events
                    .lock()
                    .unwrap()
                    .contains(&(index, "releaseWrite".into()))
            );
        }
    }
    app_lifecycle::ready(&recovery).unwrap();
    mode.store(0, Ordering::SeqCst);
    for invalidate in [app_lifecycle::loading, app_lifecycle::destroyed] {
        let invalidated = with_external_write_guard(app.handle(), &sessions, |guard| {
            guard.confirm(slice::from_ref(&change), || invalidate(&recovery))
        });
        assert_eq!(invalidated.unwrap_err().code(), "bridge.window_unavailable");
        assert!(accepts_save(&child, None).unwrap());
        app_lifecycle::ready(&recovery).unwrap();
    }
    let failure = with_external_write_guard(app.handle(), &sessions, |_| {
        Err::<(), _>(AppError::message("fixture.failed", "failed"))
    });
    assert_eq!(failure.unwrap_err().code(), "fixture.failed");
    assert_eq!(write().unwrap(), 55);
    assert_eq!(writes.load(Ordering::SeqCst), 1);
    for label in labels {
        assert!(app.get_webview_window(label).is_some());
        assert!(accepts_save(label, Some(&sessions[0])).unwrap());
        app_lifecycle::loading(label).unwrap();
        if label != "main" {
            release_window(label).unwrap();
        }
    }
    assert!(project::current_project_manifest(&sessions[0]).is_ok());
    root.close().unwrap();
}
