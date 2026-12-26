use super::{location, read, save};
use crate::models::WindowIdentity;
use crate::models::code_editor::CodeLayout;
use crate::services::project::test_support::project_workspace;
use crate::services::project::{self, PerformanceTrace};
use crate::services::project_sync;
use crate::test_support::TestWorkspace;
use serde_json::{Value, from_value, json, to_value};
use std::fs;
use std::path::Path;

fn open(root: &Path) -> WindowIdentity {
    let manifest =
        project::open_project_session_traced(root, None, &mut PerformanceTrace::new("code.layout"))
            .unwrap();
    WindowIdentity::CodeEditor {
        session_id: manifest.session_id,
        mod_root: manifest.mod_root,
    }
}
fn fixture() -> Value {
    let position =
        json!({"line":15,"column":8,"anchorLine":13,"anchorColumn":5,"top":100,"left":8});
    json!({
     "tree":true,"treeWidth":245,"outline":false,"outlineWidth":200,
     "panel":"log","panelHeight":210,"side":"files","overview":false,"follow":false,
     "view":{"size":15,"space":true,"guides":true,"wrap":false,"indent":-1},
     "treeTop":45,"overviewTop":700,"outlineTop":0,"panelTop":23,
     "branches":[{"reference":null,"directory":null,"opened":true,"expanded":["src","src/海图"],"selected":"src/海图/Entry.java"}],
     "tabs":[{"reference":null,"path":"src/海图/Entry.java","pinned":true,"position":position}],
     "active":0,"split":{"tab":0,"ratio":0.42,"vertical":false,"position":position}
    })
}
#[test]
fn only_the_active_code_window_can_access_its_own_layout_across_sessions() {
    let work = project_workspace("code_layouts");
    let app = work.join("app");
    let first = work.join("first");
    let second = work.join("second");
    for root in [&first, &second] {
        fs::create_dir(root).unwrap();
        fs::write(
            root.join("mod_info.json"),
            r#"{"id":"sample","name":"Sample"}"#,
        )
        .unwrap();
    }
    let a = open(&first);
    let b = open(&second);
    let file = location(&app, a.clone()).unwrap();
    assert!(read(&file).unwrap().is_none());
    assert!(!app.exists());
    let WindowIdentity::CodeEditor {
        session_id,
        mod_root,
    } = a.clone()
    else {
        unreachable!()
    };
    assert!(
        location(
            &app,
            WindowIdentity::TextEditor {
                session_id: session_id.clone(),
                mod_root,
                path: "Entry.java".into()
            }
        )
        .is_err()
    );
    assert!(
        location(
            &app,
            WindowIdentity::CodeEditor {
                session_id: session_id.clone(),
                mod_root: second.to_string_lossy().into_owned()
            }
        )
        .is_err()
    );
    let mut layout: CodeLayout = from_value(fixture()).unwrap();
    save(&file, &layout).unwrap();
    assert!(read(&location(&app, b).unwrap()).unwrap().is_none());
    assert_eq!(to_value(read(&file).unwrap().unwrap()).unwrap(), fixture());
    layout.view.size = 17;
    layout.tabs[0].position.top_line = Some(4400);
    layout.split.as_mut().unwrap().position.top_line = Some(1053);
    save(&file, &layout).unwrap();
    project_sync::release_project_session(&session_id).unwrap();
    assert!(location(&app, a).is_err());
    let reopened = location(&app, open(&first)).unwrap();
    assert_eq!(reopened, file);
    let saved = read(&reopened).unwrap().unwrap();
    assert_eq!(saved.view.size, 17);
    assert_eq!(saved.tabs[0].position.top_line, Some(4400));
    assert_eq!(saved.split.unwrap().position.top_line, Some(1053));
    assert_eq!(fs::read_dir(app.join("code-editor")).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&first).unwrap().count(), 1);
    work.close().unwrap();
}
#[test]
fn invalid_paths_ranges_and_unexpected_drafts_cannot_replace_a_valid_layout() {
    let work = TestWorkspace::new("code_layout_data");
    let file = work.join("layout.json");
    save(&file, &from_value(fixture()).unwrap()).unwrap();
    let before = fs::read(&file).unwrap();
    for (field, value) in [
        ("/tabs/0/path", json!("../other.java")),
        ("/branches/0/expanded/0", json!("/outside")),
        ("/active", json!(1)),
        ("/view/size", json!(8)),
        ("/view/indent", json!(12)),
        ("/split/tab", json!(1)),
        ("/split/ratio", json!(0.0)),
    ] {
        let mut data = fixture();
        *data.pointer_mut(field).unwrap() = value;
        assert!(save(&file, &from_value(data).unwrap()).is_err());
        assert_eq!(fs::read(&file).unwrap(), before);
    }
    let mut data = fixture();
    data["tabs"][0]["text"] = json!("private draft");
    assert!(from_value::<CodeLayout>(data).is_err());
    fs::write(&file, b"{").unwrap();
    assert!(read(&file).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"{");
    work.close().unwrap();
}
