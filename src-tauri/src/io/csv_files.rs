use super::read_versioned_bytes;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::FileVersion;
use crate::models::file_content::CsvSource;
use crate::parsers::game;
#[cfg(test)]
use crate::test_support::work_counts;
#[cfg(test)]
use std::cell::Cell;
use std::path::Path;
use std::sync::Arc;

#[cfg(test)]
thread_local! { static CSV_WORK: Cell<(usize,usize,usize)> = const { Cell::new((0,0,0)) }; }
#[cfg(test)]
pub(crate) fn take_csv_work() -> (usize, usize, usize) {
    CSV_WORK.with(|work| work.replace((0, 0, 0)))
}
#[cfg(test)]
pub(crate) fn record_csv_row_copies(count: usize) {
    CSV_WORK.with(|work| {
        let (reads, parses, copies) = work.get();
        work.set((reads, parses, copies + count));
    });
}
#[cfg(test)]
pub(crate) fn record_csv_disk_read(path: &Path) {
    work_counts::record("read", path);
    if path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("csv"))
    {
        CSV_WORK.with(|work| {
            let (reads, parses, copies) = work.get();
            work.set((reads + 1, parses, copies));
        });
    }
}
pub fn read_csv_data(path: &Path) -> AppResult<CsvSource> {
    read_versioned_csv(path).map(|(_, source)| Arc::unwrap_or_clone(source))
}
/// Reads the bytes and returns the immutable document bound to their exact file version.
pub fn read_versioned_csv(path: &Path) -> AppResult<(FileVersion, Arc<CsvSource>)> {
    let (version, bytes) = read_versioned_bytes(path)?;
    let source = parse_csv_data(&version, &bytes)?;
    Ok((version, source))
}
pub(crate) fn parse_csv_data(version: &FileVersion, bytes: &[u8]) -> AppResult<Arc<CsvSource>> {
    if let Some(source) = io::captured_csv(version) {
        return Ok(source);
    }
    let path = &version.path;
    #[cfg(test)]
    record_csv_parse(Path::new(path));
    let source = Arc::new(game::read_csv(bytes).map_err(|error| {
        AppError::context(format!("读取 CSV 失败：{path}"), AppError::from(error)).at_path(path)
    })?);
    io::capture_csv(version, source.clone());
    Ok(source)
}
#[cfg(test)]
pub(crate) fn record_csv_parse(path: &Path) {
    CSV_WORK.with(|work| {
        let (reads, parses, copies) = work.get();
        work.set((reads, parses + 1, copies));
    });
    work_counts::record("parse", path);
}
#[cfg(test)]
pub fn parse_csv_text(path: &str, text: &str) -> AppResult<Arc<CsvSource>> {
    let bytes = text.as_bytes();
    parse_csv_data(
        &FileVersion {
            path: path.to_owned(),
            fingerprint: Some(io::fingerprint(bytes)),
        },
        bytes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(test)]
    use crate::test_support::TestWorkspace;
    use std::fs;

    #[test]
    fn write_capture_shares_one_document_per_observed_csv_version() {
        let root = TestWorkspace::new("csv_write_capture");
        let path = root.join("table.csv");
        fs::write(&path, "id,name\nunit,First\n").unwrap();
        let saved = {
            let _lease = io::acquire_root_write_lock(&root).unwrap();
            let (version, first) = read_versioned_csv(&path).unwrap();
            let (same, second) = read_versioned_csv(&path).unwrap();
            assert_eq!(same, version);
            assert!(Arc::ptr_eq(&first, &second));
            assert_eq!(work_counts::count("read", &path), 1);
            assert_eq!(work_counts::count("parse", &path), 1);
            fs::write(&path, "id,name\nunit,Later\n").unwrap();
            io::reset_write_reads(&root.to_string_lossy());
            let (changed, next) = read_versioned_csv(&path).unwrap();
            assert_ne!(version, changed);
            assert!(!Arc::ptr_eq(&first, &next));
            assert_eq!(first.document.content.records[0].cells[1], "First");
            assert_eq!(next.document.content.records[0].cells[1], "Later");
            assert!(Arc::ptr_eq(&next, &read_versioned_csv(&path).unwrap().1));
            assert_eq!(work_counts::count("read", &path), 2);
            assert_eq!(work_counts::count("parse", &path), 2);
            next
        };
        let (_, fresh) = read_versioned_csv(&path).unwrap();
        assert!(!Arc::ptr_eq(&saved, &fresh));
        assert_eq!(saved.document.content, fresh.document.content);
        assert_eq!(work_counts::count("read", &path), 3);
        assert_eq!(work_counts::count("parse", &path), 3);
        root.close().unwrap();
    }

    #[test]
    fn malformed_csv_keeps_the_source_path_and_accepts_a_corrected_file() {
        let root = TestWorkspace::new("csv_parse_error");
        let path = root.join("table.csv");
        fs::write(&path, "id,name\nunit,\"broken").unwrap();
        let failure = read_versioned_csv(&path).unwrap_err();
        assert_eq!(failure.code(), "parse.csv_unterminated_quote");
        let location = failure.location().unwrap();
        assert_eq!(
            location.path.as_deref(),
            path.canonicalize().unwrap().to_str()
        );
        assert_eq!(location.line, Some(2));
        assert_eq!(location.column, Some(6));
        fs::write(&path, "id,name\nunit,Ready").unwrap();
        let (version, actual) = read_versioned_csv(&path).unwrap();
        assert_eq!(location.path.as_ref(), Some(&version.path));
        assert_eq!(actual.document.content.records[0].cells[1], "Ready");
        assert_eq!(work_counts::count("parse", &path), 2);
        root.close().unwrap();
    }

    #[test]
    fn read_csv_data_reports_missing_file() {
        let root = TestWorkspace::new("missing_csv");
        assert!(read_csv_data(&root.join("missing/table.csv")).is_err());
        root.close().unwrap();
    }

    #[test]
    fn parse_csv_text_reads_headers_and_rows_like_the_game_parser() {
        let text = "id,name\nxy,Ruler\n";
        let table = parse_csv_text("test.csv", text).expect("parsed");
        assert_eq!(
            table.document.content.header,
            vec!["id".to_string(), "name".to_string()]
        );
        assert_eq!(table.document.content.records.len(), 1);
        assert_eq!(table.document.content.records[0].cells[1], "Ruler");
    }
}
