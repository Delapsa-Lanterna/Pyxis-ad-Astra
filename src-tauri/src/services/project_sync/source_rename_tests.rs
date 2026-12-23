use super::resolved_renames;
use crate::services::project::test_support::project_workspace;
use crate::services::source_watch::SourceChangeBatch;
use std::fs;
use std::path::Path;

#[test]
fn final_source_rename_destinations_cover_chains_and_nested_files() {
    let work = project_workspace("nested_rename_chain");
    let root = work.canonicalize().unwrap();
    fs::create_dir_all(root.join("third")).unwrap();
    for name in ["Final.java", "Other.java"] {
        fs::write(root.join("third").join(name), "source").unwrap();
    }
    let batch = SourceChangeBatch {
        root: root.to_string_lossy().into_owned(),
        renames: vec![
            (root.join("first"), root.join("second")),
            (
                root.join("second/Entry.java"),
                root.join("second/Final.java"),
            ),
            (root.join("second"), root.join("third")),
        ],
        ..Default::default()
    };
    let results = resolved_renames(
        &batch,
        &[
            root.join("first/Entry.java").to_string_lossy().into_owned(),
            root.join("first/Other.java").to_string_lossy().into_owned(),
        ],
    )
    .unwrap();
    let result = |path: &str| {
        results
            .iter()
            .find(|(before, _)| Path::new(before) == root.join(path))
            .map(|(_, after)| {
                Path::new(after)
                    .strip_prefix(&root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .unwrap()
    };
    assert_eq!(result("first/Entry.java"), "third/Final.java");
    assert_eq!(result("first/Other.java"), "third/Other.java");
    assert_eq!(result("first").trim_end_matches('/'), "third");
    work.close().unwrap();
}

#[test]
fn source_replacement_preserves_the_editor_path_across_atomic_rename_sequences() {
    let work = project_workspace("atomic_replace");
    let root = work.canonicalize().unwrap();
    let file = root.join("file.txt");
    let first = root.join("before.txt");
    let temp = root.join("prepared");
    let discarded = root.join("discarded");
    fs::write(&file, "after").unwrap();
    let mut batch = SourceChangeBatch {
        root: root.to_string_lossy().into_owned(),
        renames: vec![
            (file.clone(), discarded.clone()),
            (temp.clone(), file.clone()),
        ],
        ..Default::default()
    };
    let required = [
        file.to_string_lossy().into_owned(),
        first.to_string_lossy().into_owned(),
    ];
    let changes = resolved_renames(&batch, &required).unwrap();
    assert!(
        changes
            .iter()
            .all(|(from, to)| Path::new(from) != file && Path::new(to) != discarded)
    );
    batch.renames.insert(0, (first.clone(), file.clone()));
    let changes = resolved_renames(&batch, &required).unwrap();
    assert!(
        changes
            .iter()
            .any(|(from, to)| Path::new(from) == first && Path::new(to) == file)
    );
    assert!(changes.iter().all(|(from, _)| Path::new(from) != file));
    fs::remove_file(&file).unwrap();
    assert!(resolved_renames(&batch, &required).unwrap().is_empty());
    work.close().unwrap();
}

#[test]
fn source_renames_keep_requested_case_and_reject_destinations_outside_the_root() {
    let work = project_workspace("rename_case");
    let root = work.canonicalize().unwrap();
    let name = root.join("Ship.txt");
    let renamed = root.join("ship.txt");
    fs::write(&renamed, "ship").unwrap();
    let mut batch = SourceChangeBatch {
        root: root.to_string_lossy().into_owned(),
        renames: vec![(name.clone(), renamed.clone())],
        ..Default::default()
    };
    assert_eq!(
        resolved_renames(&batch, &[]).unwrap(),
        [(
            name.to_string_lossy().into_owned(),
            renamed.to_string_lossy().into_owned()
        )]
    );
    batch.renames[0].1 = work.outer().join("external.txt");
    fs::write(&batch.renames[0].1, "outside").unwrap();
    assert_eq!(
        resolved_renames(&batch, &[]).unwrap_err().code(),
        "path.outside_root"
    );
    work.close().unwrap();
}
