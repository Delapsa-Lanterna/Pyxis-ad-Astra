use super::mission_java;
use super::tests::save_indexed_config_entity;
use crate::errors::AppResult;
use crate::io;
use crate::models::{FileChangeReplayDirection, FileSnapshot, IndexedConfigKind, WriteResult};
use crate::services::project::test_support::project_workspace;
use crate::test_support::TestWorkspace;
use encoding_rs::GBK;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs};

const CONTROL: &str = "package data.missions.old; class MissionDefinition { String str=\"data.missions.old\"; } // data.missions.old";
const FIELDS: &str = "package data.missions.old; class MissionDefinition { static class Missions { int old; } static class Data { Missions missions; } int get(Data data) { return data.missions.old; } }";
const LEGACY: &str = "package data.missions.old; class MissionDefinition { } // 测试注释";
const ESCAPED_TEXT: &str = r#"package data.missions.old; class MissionDefinition { String note = "\u4e00 data.missions.old"; } // \u4e8c"#;
const SHADOWED_TYPE: &str = "package data.missions.old; class MissionDefinition { static class data { static class missions { static class old { static class Target {} } } } data.missions.old.Target value; } class Target {}";
const FILE: &str = "MissionDefinition.java";
const INDEX: &str = "data/missions/mission_list.csv";
const LIST: &str = "mission,name\nold,Mission\n";

fn encoded(source: &str, encoding: &str) -> Vec<u8> {
    if encoding == "GBK" {
        let (bytes, _, errors) = GBK.encode(source);
        assert!(!errors);
        return bytes.into_owned();
    }
    source.as_bytes().to_vec()
}

fn mission(bytes: &[u8]) -> TestWorkspace {
    let root = project_workspace("mission_java_rename");
    let dir = root.join("data/missions/old");
    fs::create_dir_all(&dir).unwrap();
    fs::write(root.join(INDEX), LIST).unwrap();
    fs::write(dir.join("descriptor.json"), "{title:'Original'}").unwrap();
    fs::write(dir.join("mission_text.txt"), "Original").unwrap();
    fs::write(dir.join(FILE), bytes).unwrap();
    root
}

fn rename(root: &Path, next: &str) -> AppResult<WriteResult<Value>> {
    save_indexed_config_entity(
        &root.to_string_lossy(),
        IndexedConfigKind::Mission,
        Some("old"),
        next,
        Map::new(),
        json!({"descriptor":{"title":"Original"},"text":"Original"}),
        true,
    )
}

fn check_replay(bytes: &[u8], expected: &[u8]) {
    let root = mission(bytes);
    let saved = rename(&root, "next").unwrap();
    let check = |folder: &str, other: &str, contents: &[u8]| {
        assert_eq!(
            fs::read(root.join("data/missions").join(folder).join(FILE)).unwrap(),
            contents
        );
        assert!(!root.join("data/missions").join(other).exists());
        assert_eq!(
            fs::read_to_string(root.join(INDEX)).unwrap(),
            LIST.replace("old", folder)
        );
    };
    check("next", "old", expected);
    let lock = io::acquire_root_write_lock(&root).unwrap();
    lock.apply_changes(&saved.changes, FileChangeReplayDirection::Undo)
        .unwrap();
    check("old", "next", bytes);
    lock.apply_changes(&saved.changes, FileChangeReplayDirection::Redo)
        .unwrap();
    check("next", "old", expected);
    drop(lock);
    root.close().unwrap();
}

#[test]
fn mission_java_rename_keeps_fields_strings_comments_and_other_packages() {
    for source in [
        CONTROL,
        FIELDS,
        ESCAPED_TEXT,
        "package data.missions.old; class Original { String marker = \"\u{200b}\"; } // \u{200b}",
        "package data.missions.old;\r\nclass Original { String s=\"\"\"\r\ndata.missions.old\r\n\"\"\"; int value(){ return other.data.missions.old; } }\r\n",
        "package data.missions.old;\nclass Original { int value(int data){ return data /*local*/ .missions.old; } }\n",
        "package data.missions.old;\nclass Original { int value(){ return this.data.missions.old; } }\n",
    ] {
        check_replay(
            source.as_bytes(),
            source
                .replacen("missions.old;", "missions.next;", 1)
                .as_bytes(),
        );
    }
}

#[test]
fn mission_java_rename_preserves_the_exact_gbk_bytes_in_both_directions() {
    for source in [
        LEGACY,
        "// 测试\r\npackage data /* 目录 */ . missions . old;\r\nclass MissionDefinition { String s = \"中文 data.missions.old\"; }\r\n",
    ] {
        check_replay(
            &encoded(source, "GBK"),
            &encoded(&source.replacen("old;", "next;", 1), "GBK"),
        );
    }
}

#[test]
fn mission_java_rename_follows_declared_types_and_nested_packages() {
    let source = concat!(
        "package data.missions.old;\r\n",
        "import data.missions.old.nested.Helper;\r\n",
        "import static data.missions.old.nested.Helper.VALUE;\r\n",
        "class MissionDefinition {\r\n",
        "  data.missions.old.nested.Helper field = new data.missions.old.nested.Helper();\r\n",
        "  Class<?> type = data.missions.old.MissionDefinition.class;\r\n",
        "  int value = data.missions.old.nested.Helper.VALUE;\r\n",
        "}\r\n",
    );
    let root = mission(source.as_bytes());
    let nested = root.join("data/missions/old/nested");
    fs::create_dir(&nested).unwrap();
    let helper = "package data.missions.old.nested; public class Helper {public static final int VALUE = 3;}";
    fs::write(nested.join("Helper.java"), helper).unwrap();
    rename(&root, "next").unwrap();
    let next = root.join("data/missions/next");
    assert_eq!(
        fs::read_to_string(next.join(FILE)).unwrap(),
        source.replace("missions.old", "missions.next")
    );
    assert_eq!(
        fs::read_to_string(next.join("nested/Helper.java")).unwrap(),
        helper.replace("missions.old", "missions.next")
    );
    root.close().unwrap();
}

#[test]
fn imports_and_local_construction_are_independent_of_inherited_and_ordinary_names() {
    for body in [
        "import data.missions.old.Target; class Base { static class data {} } class MissionDefinition extends Base { Target value = new Target(); }",
        "class MissionDefinition { data.missions.old.Target create() { return new data.missions.old.Target(); } }",
    ] {
        let source = format!("package data.missions.old; {body} class Target {{}}");
        check_replay(
            source.as_bytes(),
            source.replace("missions.old", "missions.next").as_bytes(),
        );
    }
}

#[test]
fn mission_java_rename_stops_before_writing_unresolved_or_malformed_sources() {
    for bytes in [
        b"package data.missions.old; class MissionDefinition { data.missions.old.Missing helper; }"
            .as_slice(),
        b"package data.missions.old; class MissionDefinition { /* unfinished",
        br"package data.missions.\u006fld; class MissionDefinition {}",
        b"package data.missions.old; class MissionDefinition {} // \x81",
        b"package data.missions.old;\0",
        SHADOWED_TYPE.as_bytes(),
        br#"package data.missions.old; class MissionDefinition {} // \u000a data.missions.old"#,
    ] {
        let root = mission(bytes);
        let error = rename(&root, "next").unwrap_err();
        assert_eq!(error.code(), "config.mission_java_unresolved");
        assert!(
            error
                .location()
                .and_then(|item| item.path.as_deref())
                .unwrap()
                .ends_with(FILE)
        );
        assert_eq!(
            fs::read(root.join("data/missions/old").join(FILE)).unwrap(),
            bytes
        );
        assert!(!root.join("data/missions/next").exists());
        assert_eq!(fs::read_to_string(root.join(INDEX)).unwrap(), LIST);
        root.close().unwrap();
    }
}

#[test]
fn mission_java_rename_blocks_ambiguous_package_ownership_and_inherited_names() {
    let mut accepted = Vec::new();
    for (previous, source, helper) in [
        (
            "old",
            "package data.missions.old; class Target {} class Old { Object Target; } class Missions { Old old; } class Data { Missions missions; } class MissionDefinition { boolean ok(Data data) { return data.missions.old.Target instanceof Object; } }",
            "",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition extends Base { data.missions.old.Target value; }",
            "package data.missions.old; class Target {} class Base { static class data { static class missions { static class old { static class Target {} } } } }",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition { Object x = new Base() { data.missions.old.Target value; }; }",
            "package data.missions.old; class Target {} class Base { static class data { static class missions { static class old { static class Target {} } } } }",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition { Base x = new Base() { int x=data.missions.old.Target.count; }; }",
            "package data.missions.old; class Base { Data data; } class Data { Missions missions; } class Missions { Old old; } class Old { Target Target; } class Target { int count; }",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition { data.missio\u{200b}ns.old.Target value; } class Target {}",
            "",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition extends Base { int n = data.missions.old.Target.count; }",
            "package data.missions.old; class Base { Data data; } class Data { Missions missions; } class Missions { Old old; } class Old { Target Target; } class Target { int count; }",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition { void log(String data) {} int n = data.missions.old.Unknown.f(); }",
            "",
        ),
        (
            "old",
            "package data.missions.old; class MissionDefinition {}",
            "package data.missions.next; class MissionDefinition {}",
        ),
        (
            "old.unit",
            "package data.missions.old.unit; class MissionDefinition {}",
            "",
        ),
    ] {
        let mut files =
            [(FILE, source), ("Helper.java", helper)].map(|(name, contents)| FileSnapshot {
                rel_path: name.into(),
                text: Some(contents.into()),
                data_base64: None,
            });
        let directory = format!("data/missions/{previous}");
        match mission_java::rename(&mut files, &directory, previous, "next") {
            Ok(_) => accepted.push((source, helper)),
            Err(error) => assert_eq!(error.code(), "config.mission_java_unresolved"),
        }
    }
    assert!(accepted.is_empty(), "{accepted:?}");
}

#[test]
#[ignore = "requires JAVA_PROJECT_TEST_JAVA pointing to a complete JDK"]
fn live_mission_java_rename_compiles_in_the_new_package_with_the_original_encoding() {
    let java = PathBuf::from(env::var_os("JAVA_PROJECT_TEST_JAVA").unwrap());
    let javac = java.with_file_name("javac.exe");
    for (source, encoding) in [
        (CONTROL, "UTF-8"),
        (FIELDS, "UTF-8"),
        (LEGACY, "GBK"),
        (ESCAPED_TEXT, "UTF-8"),
    ] {
        let root = mission(&encoded(source, encoding));
        for (folder, other) in [("old", "next"), ("next", "old")] {
            if folder == "next" {
                rename(&root, "next").unwrap();
            }
            let relative = format!("data/missions/{folder}");
            let classes = root.join(format!("compiled-{folder}"));
            fs::create_dir(&classes).unwrap();
            let output = Command::new(&javac)
                .current_dir(&root)
                .args([
                    "-J-Duser.language=en",
                    "-J-Dfile.encoding=UTF-8",
                    "-proc:none",
                    "-encoding",
                    encoding,
                    "-d",
                ])
                .arg(format!("compiled-{folder}"))
                .arg(format!("{relative}/{FILE}"))
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(
                classes
                    .join(relative)
                    .join("MissionDefinition.class")
                    .is_file(),
                "{encoding} {folder}"
            );
            assert!(!classes.join("data/missions").join(other).exists());
        }
        root.close().unwrap();
    }
}
