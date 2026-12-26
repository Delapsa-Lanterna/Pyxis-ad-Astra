use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::java_project::{GameLogChunk, GameLogCursor};
use crate::services::project;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::fs::File;
use std::io::{ErrorKind, Read, Result as IoResult, Seek, SeekFrom};
use std::path::Path;

// Bound IO independently of Log4j's rotation threshold. A successful poll retains
// at most one window on the client, even across long pauses and fast writers.
const WINDOW: u64 = 128 * 1024;

/// Reads the default log of the session's own game, never a client-supplied path.
/// A missing file can appear on first launch. Missing game roots and IO failures are errors.
pub fn read(session: &str, cursor: Option<GameLogCursor>) -> AppResult<GameLogChunk> {
    let root = project::current_project_manifest(session)?
        .starsector_root
        .ok_or_else(|| AppError::message("java_project.log_root", "请先为当前项目指定游戏目录"))?;
    tail(Path::new(&root), cursor)
}

fn tail(root: &Path, cursor: Option<GameLogCursor>) -> AppResult<GameLogChunk> {
    // Windows 0.98a starts in starsector-core with paths.logs=.; the file appender
    // uses starsector.log. Resolve afresh after each poll so rotation can move the file.
    let path = FsRootBoundary::new(root, "Game log root")?
        .resolve_relative("starsector-core/starsector.log", "Game log")?;
    let name = path.to_string_lossy().into_owned();
    match File::open(&path) {
        Ok(file) => chunk(file, name, cursor)
            .map_err(|error| AppError::context("Read game log", error.into()).at_path(&path)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(GameLogChunk {
            path: name,
            cursor: None,
            start: 0,
            append: false,
            clipped_line: false,
            bytes_base64: String::new(),
        }),
        Err(error) => Err(AppError::context("Open game log", error.into()).at_path(&path)),
    }
}

fn chunk(mut file: File, path: String, previous: Option<GameLogCursor>) -> IoResult<GameLogChunk> {
    let end = file.metadata()?.len();
    let start = end.saturating_sub(WINDOW);
    // An equal-length replacement or truncate-and-regrow may reuse the timestamp.
    // Verify the entire previous tail from this handle before sending only the suffix.
    let previous = previous.filter(|cursor| (start..=end).contains(&cursor.offset));
    let read_from = previous
        .as_ref()
        .map_or(start, |cursor| cursor.offset.saturating_sub(WINDOW))
        .saturating_sub(1);
    file.seek(SeekFrom::Start(read_from))?;
    let mut bytes = vec![0; (end - read_from) as usize];
    file.read_exact(&mut bytes)?;
    let data = &bytes[(start - read_from) as usize..];
    let cursor = GameLogCursor {
        offset: end,
        fingerprint: io::fingerprint(data),
    };
    let append_from = previous
        .filter(|old| {
            if old.offset == end {
                return old.fingerprint == cursor.fingerprint;
            }
            let from = (old.offset.saturating_sub(WINDOW) - read_from) as usize;
            let until = (old.offset - read_from) as usize;
            old.fingerprint == io::fingerprint(&bytes[from..until])
        })
        .map(|old| old.offset);
    let clipped_line = start > 0 && bytes[(start - read_from - 1) as usize] != b'\n';
    let suffix = append_from.unwrap_or(start) - start;
    Ok(GameLogChunk {
        path,
        cursor: Some(cursor),
        start,
        append: append_from.is_some(),
        clipped_line,
        bytes_base64: STANDARD.encode(&data[suffix as usize..]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestWorkspace;
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    #[test]
    fn missing_active_and_rotated_logs_retain_exact_bytes() {
        let work = TestWorkspace::new("game_log_tail");
        let core = work.join("starsector-core");
        fs::create_dir(&core).unwrap();
        let file = core.join("starsector.log");
        let missing = tail(&work, None).unwrap();
        assert!(missing.cursor.is_none());
        assert_eq!(
            Path::new(&missing.path).file_name().unwrap(),
            "starsector.log"
        );
        let mut writer = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&file)
            .unwrap();
        writer.write_all(&[0xe6, 0xb5]).unwrap();
        let first = tail(&work, None).unwrap();
        assert_eq!(STANDARD.decode(first.bytes_base64).unwrap(), [0xe6, 0xb5]);
        let unchanged = tail(&work, first.cursor).unwrap();
        assert!(unchanged.append && unchanged.bytes_base64.is_empty());
        writer.write_all(&[0x8b, b'\r', b'\n']).unwrap();
        let next = tail(&work, unchanged.cursor).unwrap();
        assert!(next.append);
        assert_eq!(
            STANDARD.decode(next.bytes_base64).unwrap(),
            [0x8b, b'\r', b'\n']
        );
        drop(writer);
        fs::rename(&file, core.join("starsector.log.1")).unwrap();
        fs::write(&file, b"ABC\r\n").unwrap();
        let rotated = tail(&work, next.cursor).unwrap();
        assert!(!rotated.append);
        assert_eq!(STANDARD.decode(rotated.bytes_base64).unwrap(), b"ABC\r\n");
        fs::write(&file, b"longer\n").unwrap();
        let replaced = tail(&work, rotated.cursor).unwrap();
        assert!(!replaced.append);
        assert_eq!(STANDARD.decode(replaced.bytes_base64).unwrap(), b"longer\n");
        fs::write(&file, b"").unwrap();
        let empty = tail(&work, replaced.cursor).unwrap();
        assert!(!empty.append);
        assert_eq!(empty.cursor.as_ref().unwrap().offset, 0);
        fs::remove_file(&file).unwrap();
        assert!(tail(&work, empty.cursor).unwrap().cursor.is_none());
        work.close().unwrap();
    }

    #[test]
    fn large_tail_crosses_the_cutoff_and_recovers_after_a_long_pause() {
        let work = TestWorkspace::new("game_log_bound");
        fs::create_dir(work.join("starsector-core")).unwrap();
        let file = work.join("starsector-core/starsector.log");
        let mut content = vec![b'x'; WINDOW as usize + 7];
        content[6] = b'\n';
        fs::write(&file, &content).unwrap();
        let first = tail(&work, None).unwrap();
        assert!(!first.clipped_line && !first.append);
        assert_eq!(first.start, 7);
        assert_eq!(STANDARD.decode(&first.bytes_base64).unwrap(), content[7..]);
        content.extend_from_slice(b"more");
        fs::write(&file, &content).unwrap();
        let next = tail(&work, first.cursor).unwrap();
        assert!(next.clipped_line && next.append);
        assert_eq!(next.start, 11);
        assert_eq!(STANDARD.decode(next.bytes_base64).unwrap(), b"more");
        content.extend(vec![b'a'; WINDOW as usize + 1]);
        fs::write(&file, &content).unwrap();
        let jump = tail(&work, next.cursor).unwrap();
        assert!(!jump.append);
        assert_eq!(
            STANDARD.decode(jump.bytes_base64).unwrap(),
            vec![b'a'; WINDOW as usize]
        );
        let forged = GameLogCursor {
            offset: u64::MAX,
            fingerprint: String::new(),
        };
        assert!(!tail(&work, Some(forged)).unwrap().append);
        work.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn game_log_refuses_a_redirected_core() {
        let (work, outside, _) = TestWorkspace::junction("game_log_junction", "starsector-core");
        fs::write(outside.join("starsector.log"), "outside").unwrap();
        assert_eq!(tail(&work, None).unwrap_err().code(), "path.link_rejected");
        work.close().unwrap();
    }
}
