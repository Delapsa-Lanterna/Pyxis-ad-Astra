use super::super::session::{lock_ready_session, session_handle};
use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::{FileDirectory, FileEntry, FileKind, FileSearch, FileTextTarget};
use crate::parsers::game::text;
use jiff::Timestamp;
use std::collections::BTreeMap;
use std::fs;
use std::io::Error;
use std::path::Path;
#[cfg(windows)]
use walkdir::os::windows::MetadataExt;
use walkdir::{Metadata, WalkDir, symlink_metadata};

fn boundary(session: &str) -> AppResult<FsRootBoundary> {
    let handle = session_handle(session)?;
    let session = lock_ready_session(&handle)?;
    FsRootBoundary::new(Path::new(&session.manifest.mod_root), "file browser root")
}
#[cfg(windows)]
fn link(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn link(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink()
}
fn entry(root: &FsRootBoundary, path: &Path, metadata: &Metadata) -> FileEntry {
    let kind = if link(metadata) {
        FileKind::Restricted
    } else if metadata.is_dir() {
        FileKind::Directory
    } else if metadata.is_file() {
        FileKind::File
    } else {
        FileKind::Restricted
    };
    FileEntry {
        name: path
            .file_name()
            .expect("directory child name")
            .to_string_lossy()
            .into_owned(),
        rel_path: io::forward_slash_relative_path(root.root(), path),
        kind,
        size_bytes: (kind == FileKind::File).then_some(metadata.len()),
        modified_at: metadata
            .modified()
            .ok()
            .and_then(|time| Timestamp::try_from(time).ok())
            .map(Timestamp::as_millisecond),
    }
}
fn read_directory(root: &FsRootBoundary, directory: Option<&str>) -> AppResult<FileDirectory> {
    let path = directory
        .map(|directory| root.resolve_relative(directory, "browser directory"))
        .transpose()?
        .unwrap_or_else(|| root.root().to_path_buf());
    let entries = WalkDir::new(&path)
        .min_depth(1)
        .max_depth(1)
        .follow_root_links(false)
        .follow_links(false)
        .into_iter()
        .map(|child| {
            let child = child.map_err(|error| AppError::from(Error::from(error)).at_path(&path))?;
            let metadata = child
                .metadata()
                .map_err(|error| AppError::from(Error::from(error)).at_path(child.path()))?;
            Ok(entry(root, child.path(), &metadata))
        })
        .collect::<AppResult<_>>()?;
    Ok(FileDirectory {
        directory: directory.map(str::to_owned),
        entries,
    })
}
pub fn query_file_directory(session: &str, directory: Option<&str>) -> AppResult<FileDirectory> {
    read_directory(&boundary(session)?, directory)
}
fn search_files(
    root: &FsRootBoundary,
    query: &str,
    directory: Option<&str>,
) -> AppResult<FileSearch> {
    let query = query.trim().to_owned();
    let needle = query.to_lowercase();
    let scope = directory
        .map(|path| root.resolve_relative(path, "search directory"))
        .transpose()?
        .unwrap_or_else(|| root.root().to_path_buf());
    let mut walker = WalkDir::new(&scope)
        .min_depth(1)
        .follow_root_links(false)
        .follow_links(false)
        .into_iter();
    // WalkDir visits parents first. Keep only unmatched ancestors of the current branch.
    let mut parents = Vec::new();
    for parent in scope
        .ancestors()
        .take_while(|parent| *parent != root.root())
    {
        let metadata =
            symlink_metadata(parent).map_err(|error| AppError::from(error).at_path(parent))?;
        parents.push((0, entry(root, parent, &metadata)));
    }
    let mut result = BTreeMap::new();
    let mut matches = Vec::new();
    while let Some(item) = walker.next() {
        let item = item.map_err(|error| AppError::message("io.walk_failed", error.to_string()))?;
        let matched = item
            .file_name()
            .to_string_lossy()
            .to_lowercase()
            .contains(&needle);
        if !matched && !item.file_type().is_dir() {
            continue;
        }
        let depth = item.depth();
        while parents.last().is_some_and(|(level, _)| *level >= depth) {
            parents.pop();
        }
        // With link following disabled, Windows entries carry the enumeration metadata.
        let metadata = item.metadata().map_err(|error| {
            AppError::message("io.walk_failed", error.to_string()).at_path(item.path())
        })?;
        let file = entry(root, item.path(), &metadata);
        if file.kind == FileKind::Restricted && item.file_type().is_dir() {
            walker.skip_current_dir();
        }
        if matched {
            for (_, parent) in parents.drain(..) {
                result.insert(parent.rel_path.clone(), parent);
            }
            matches.push(file.rel_path.clone());
            result.insert(file.rel_path.clone(), file);
        } else if file.kind == FileKind::Directory {
            parents.push((depth, file));
        }
    }
    Ok(FileSearch {
        query,
        entries: result.into_values().collect(),
        matched_paths: matches,
    })
}
pub(crate) fn query_root_files(root: &FsRootBoundary) -> AppResult<Vec<FileEntry>> {
    Ok(search_files(root, "", None)?
        .entries
        .into_iter()
        .filter(|entry| entry.kind == FileKind::File)
        .collect())
}

pub fn query_file_search(
    session: &str,
    query: &str,
    directory: Option<&str>,
) -> AppResult<FileSearch> {
    search_files(&boundary(session)?, query, directory)
}
fn is_text_file(path: &Path) -> AppResult<bool> {
    let bytes = fs::read(path).map_err(|error| AppError::from(error).at_path(path))?;
    if text::binary(&bytes) {
        return Ok(false);
    }
    text::plain_utf8(&bytes).map_err(|error| AppError::from(error).at_path(path))?;
    Ok(true)
}
pub fn query_file_text_target(session: &str, relative: &str) -> AppResult<Option<FileTextTarget>> {
    let root = boundary(session)?;
    let path = root.resolve_relative(relative, "text target")?;
    if !is_text_file(&path)? {
        return Ok(None);
    }
    Ok(Some(FileTextTarget {
        session_id: session.into(),
        mod_root: io::forward_slash_path(root.root()),
        path: io::forward_slash_path(&path),
    }))
}

#[cfg(test)]
mod tests {
    use crate::services::project_sync::release_project_session;

    use super::*;
    use crate::io::forward_slash_path;
    use crate::parsers::game::text::binary as binary_content;
    #[cfg(test)]
    use crate::services::project::performance::PerformanceTrace;
    #[cfg(test)]
    use crate::services::project::session;
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::services::text_file_editing;
    use crate::test_support::TestWorkspace;
    #[cfg(test)]
    use encoding_rs::GB18030;

    #[test]
    fn lists_direct_children_hidden_files_and_empty_directories() {
        let root = project_workspace("file_browser_list");
        fs::create_dir_all(root.join("data/nested")).unwrap();
        fs::write(root.join(".hidden"), b"hidden").unwrap();
        fs::write(root.join("data/deep.txt"), b"text").unwrap();
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        let list = read_directory(&boundary, None).unwrap();
        assert_eq!(list.entries.len(), 2);
        assert!(
            list.entries
                .iter()
                .any(|entry| entry.name == ".hidden" && entry.kind == FileKind::File)
        );
        assert!(
            list.entries
                .iter()
                .any(|entry| entry.rel_path == "data" && entry.kind == FileKind::Directory)
        );
        assert!(
            read_directory(&boundary, Some("data/nested"))
                .unwrap()
                .entries
                .is_empty()
        );
        assert!(read_directory(&boundary, Some("../outside")).is_err());
        root.close().unwrap();
    }
    #[test]
    fn searches_only_the_authorized_directory_and_returns_its_ancestors() {
        let root = project_workspace("scoped_file_search");
        fs::create_dir_all(root.join("src/pkg")).unwrap();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::write(root.join("src/pkg/Match.java"), "class Match {}").unwrap();
        fs::write(root.join("assets/Match.txt"), "outside source").unwrap();
        let boundary = FsRootBoundary::new(&root, "search root").unwrap();
        let result = search_files(&boundary, "Match", Some("src")).unwrap();
        assert_eq!(result.matched_paths, ["src/pkg/Match.java"]);
        assert_eq!(
            result
                .entries
                .iter()
                .map(|entry| entry.rel_path.as_str())
                .collect::<Vec<_>>(),
            ["src", "src/pkg", "src/pkg/Match.java"]
        );
        assert!(search_files(&boundary, "Match", Some("../external")).is_err());
        root.close().unwrap();
    }
    #[test]
    fn content_detection_preserves_text_formats_and_reports_actual_encoding_path() {
        let root = project_workspace("file_browser_content");
        for (name, bytes) in [
            ("README", b"hello".as_slice()),
            ("empty", b"".as_slice()),
            ("bitmap-notes", b"BMP conversion notes".as_slice()),
            ("music-notes", b"ID3 tags and metadata".as_slice()),
            ("custom.ext", "中文\n\t".as_bytes()),
            ("bom", b"\xef\xbb\xbftext".as_slice()),
        ] {
            let path = root.join(name);
            fs::write(&path, bytes).unwrap();
            assert!(is_text_file(&path).unwrap());
        }
        for bytes in [
            b"ID3\x04\0\0\0\0\0\0".as_slice(),
            b"PK\x03\x04archive".as_slice(),
            b"MZ\x90\0".as_slice(),
            b"abc\0def".as_slice(),
            b"abc\x1bdef".as_slice(),
            b"abc\x7fdef".as_slice(),
        ] {
            let path = root.join("renamed.txt");
            fs::write(&path, bytes).unwrap();
            assert!(!is_text_file(&path).unwrap());
        }
        let path = root.join("gbk.txt");
        let (encoded, _, _) = GB18030.encode("中文");
        fs::write(&path, encoded).unwrap();
        let error = is_text_file(&path).unwrap_err();
        assert_eq!(error.code(), "text.invalid_utf8");
        assert_eq!(
            error.location().unwrap().path.as_deref(),
            Some(path.to_str().unwrap())
        );
        root.close().unwrap();
    }
    #[test]
    fn exposes_links_as_restricted_without_following_them() {
        let (root, _outside, link) =
            TestWorkspace::directory_link("mod_browser_link", "linked").unwrap();
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        let list = read_directory(&boundary, None).unwrap();
        assert!(
            list.entries
                .iter()
                .any(|entry| entry.name == "linked" && entry.kind == FileKind::Restricted)
        );
        assert!(read_directory(&boundary, Some("linked")).is_err());
        assert!(
            boundary
                .resolve_relative("linked/file.txt", "mod file")
                .is_err()
        );
        let _ = link;
        root.close().unwrap();
    }
    #[test]
    fn every_registered_binary_header_is_classified_before_decoding() {
        for bytes in [
            b"\x89PNG\r\n\x1a\n".as_slice(),
            b"\xff\xd8\xff",
            b"GIF89a\0",
            b"BM\0",
            b"DDS \0",
            b"RIFF\0",
            b"OggS\0",
            b"fLaC\0",
            b"ID3\0",
            b"PK\x03\x04",
            b"\x1f\x8b",
            b"7z\xbc\xaf\x27\x1c",
            b"Rar!\x1a\x07",
            b"MZ\0",
            b"\xca\xfe\xba\xbe",
            b"\xff\xfb",
        ] {
            assert!(binary_content(bytes));
        }
    }

    #[test]
    fn public_queries_bind_targets_to_session_and_reject_released_or_external_paths() {
        let root = project_workspace("mod_browser_session");
        fs::write(root.join("README"), "中文").unwrap();
        fs::write(root.join("archive.jar"), b"PK\x03\x04").unwrap();
        let mut trace = PerformanceTrace::new("project.openSession");
        let manifest = session::open_project_session_traced(&root, None, &mut trace).unwrap();
        let entries = query_file_directory(&manifest.session_id, None).unwrap();
        assert_eq!(entries.entries.len(), 2);
        let target = query_file_text_target(&manifest.session_id, "README")
            .unwrap()
            .unwrap();
        assert_eq!(target.session_id, manifest.session_id);
        assert_eq!(
            target.mod_root,
            forward_slash_path(FsRootBoundary::new(&root, "mod root").unwrap().root())
        );
        let loaded = text_file_editing::load_project_text_file(
            Some(&target.session_id),
            &target.mod_root,
            &target.path,
        )
        .unwrap();
        assert_eq!(loaded.text, "中文");
        assert!(
            query_file_text_target(&manifest.session_id, "archive.jar")
                .unwrap()
                .is_none()
        );
        assert!(query_file_text_target(&manifest.session_id, "../external.txt").is_err());
        assert!(query_file_directory(&manifest.session_id, Some("../external")).is_err());
        release_project_session(&manifest.session_id).unwrap();
        assert_eq!(
            query_file_directory(&manifest.session_id, None)
                .unwrap_err()
                .code(),
            "session.unknown"
        );
        assert_eq!(
            query_file_text_target(&manifest.session_id, "README")
                .unwrap_err()
                .code(),
            "session.unknown"
        );
        root.close().unwrap();
    }

    #[test]
    fn scoped_search_keeps_each_matching_branch_and_its_ancestors_once() {
        let root = project_workspace("search_sibling_directories");
        for folder in [
            "data/source/empty/deeper",
            "data/source/hit-group",
            "data/source/other/deep",
            "data/source/nested",
            "data/elsewhere",
        ] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        for path in [
            "data/source/hit-group/first.hit",
            "data/source/other/deep/second.HIT",
            "data/source/other/deep/third.hit",
            "data/source/nested/hit",
            "data/elsewhere/hit",
        ] {
            fs::write(root.join(path), "text").unwrap();
        }
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        let result = search_files(&boundary, "hit", Some("data/source")).unwrap();
        assert_eq!(result.matched_paths.len(), 5);
        assert_eq!(
            result
                .entries
                .iter()
                .map(|item| item.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec![
                "data",
                "data/source",
                "data/source/hit-group",
                "data/source/hit-group/first.hit",
                "data/source/nested",
                "data/source/nested/hit",
                "data/source/other",
                "data/source/other/deep",
                "data/source/other/deep/second.HIT",
                "data/source/other/deep/third.hit"
            ]
        );
        let listing = read_directory(&boundary, Some("data/source/other/deep")).unwrap();
        for item in listing.entries {
            let found = result
                .entries
                .iter()
                .find(|matched| matched.rel_path == item.rel_path)
                .unwrap();
            assert_eq!(found.kind, item.kind);
            assert_eq!(found.modified_at, item.modified_at);
            assert_eq!(found.size_bytes, item.size_bytes);
        }
        assert!(
            search_files(&boundary, "elsewhere", Some("data/source"))
                .unwrap()
                .entries
                .is_empty()
        );
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn listing_and_recursive_search_show_the_junction_itself_as_restricted() {
        let (root, outside, link) = TestWorkspace::junction("browser_junction", "data/linked");
        fs::write(outside.join("external.txt"), "external").unwrap();
        fs::write(root.join("data/local.txt"), "local").unwrap();
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        let listing = read_directory(&boundary, Some("data")).unwrap();
        let linked = listing
            .entries
            .iter()
            .find(|item| item.name == "linked")
            .unwrap();
        assert_eq!(linked.kind, FileKind::Restricted);
        assert_eq!(linked.size_bytes, None);
        assert!(read_directory(&boundary, Some("data/linked")).is_err());
        assert!(search_files(&boundary, "external", Some("data/linked")).is_err());
        assert!(
            search_files(&boundary, "external", None)
                .unwrap()
                .entries
                .is_empty()
        );
        assert_eq!(
            search_files(&boundary, "txt", None).unwrap().matched_paths,
            vec!["data/local.txt"]
        );
        let match_link = search_files(&boundary, "linked", None).unwrap();
        assert_eq!(
            match_link.entries.last().unwrap().kind,
            FileKind::Restricted
        );
        assert_eq!(match_link.matched_paths, vec!["data/linked"]);
        fs::remove_dir(link).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn search_returns_unopened_matches_with_ancestors_and_metadata() {
        let root = project_workspace("file_search_metadata");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(root.join("匹配目录")).unwrap();
        fs::write(root.join("data/hulls/测试.SHIP"), "中文").unwrap();
        fs::write(root.join("data/hulls/skip.txt"), "skip").unwrap();
        fs::write(root.join("empty.txt"), []).unwrap();
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        let result = search_files(&boundary, "  测试  ", None).unwrap();
        assert_eq!(result.query, "测试");
        assert_eq!(result.matched_paths, vec!["data/hulls/测试.SHIP"]);
        assert_eq!(
            result
                .entries
                .iter()
                .map(|entry| entry.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["data", "data/hulls", "data/hulls/测试.SHIP"]
        );
        assert_eq!(result.entries[2].size_bytes, Some("中文".len() as u64));
        assert!(result.entries[2].modified_at.is_some());
        assert_eq!(result.entries[0].size_bytes, None);
        assert_eq!(
            search_files(&boundary, "ship", None).unwrap().matched_paths,
            vec!["data/hulls/测试.SHIP"]
        );
        assert_eq!(
            search_files(&boundary, "匹配", None).unwrap().matched_paths,
            vec!["匹配目录"]
        );
        assert!(
            search_files(&boundary, "unknown", None)
                .unwrap()
                .entries
                .is_empty()
        );
        let list = read_directory(&boundary, None).unwrap();
        assert_eq!(
            list.entries
                .iter()
                .find(|entry| entry.name == "empty.txt")
                .unwrap()
                .size_bytes,
            Some(0)
        );
        root.close().unwrap();
    }
    #[test]
    fn recursive_search_displays_links_and_keeps_their_targets_outside_its_traversal() {
        let (root, outside, _link) =
            TestWorkspace::directory_link("mod_search_links", "linked").unwrap();
        fs::write(outside.join("secret.txt"), "secret").unwrap();
        let boundary = FsRootBoundary::new(&root, "mod root").unwrap();
        assert!(
            search_files(&boundary, "secret", None)
                .unwrap()
                .entries
                .is_empty()
        );
        assert_eq!(
            search_files(&boundary, "linked", None).unwrap().entries[0].kind,
            FileKind::Restricted
        );
        root.close().unwrap();
    }
}
