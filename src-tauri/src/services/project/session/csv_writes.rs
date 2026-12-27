use super::super::model::{ProjectSession, SessionCsvRow, SessionCsvTable};
#[cfg(test)]
use super::super::sources::project_csv;
use super::super::sources::project_csv_row;
use super::csv_tables;
use crate::errors::{AppError, AppResult};
#[cfg(test)]
use crate::io::csv_files;
use crate::models::CsvTableKey;
use crate::models::file_content::{CsvContent, Record, RecordKind};
use crate::models::file_content::{CsvSource, CsvWrite, SaveLayout};
use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::mem;
#[cfg(test)]
use std::path::Path;
use std::sync::Arc;
#[cfg(test)]
use std::{cell::RefCell, collections::BTreeMap};
#[cfg(test)]
thread_local! { static RENDERS: RefCell<BTreeMap<CsvTableKey,usize>> = const { RefCell::new(BTreeMap::new()) }; }
#[cfg(test)]
pub(crate) fn take_render_counts() -> BTreeMap<CsvTableKey, usize> {
    RENDERS.with(|counts| mem::take(&mut *counts.borrow_mut()))
}

#[derive(Clone)]
pub(in crate::services::project) struct CsvTableDraft {
    pub header: Vec<String>,
    pub rows: Vec<SessionCsvRow>,
    pub original_rows: Arc<Vec<SessionCsvRow>>,
    pub next_row_seq: u64,
    pub source: Arc<CsvSource>,
    pub key: String,
    pub path: String,
}
impl CsvTableDraft {
    pub fn read(session: &ProjectSession, table: CsvTableKey) -> AppResult<Self> {
        Self::read_named(session, table.as_str())
    }
    pub fn read_named(session: &ProjectSession, key: &str) -> AppResult<Self> {
        let state = csv_tables::session_table(session, key)?;
        let original_rows = csv_tables::loaded_csv_row_storage(state, key)?.clone();
        let rows = original_rows.as_ref().clone();
        #[cfg(test)]
        csv_files::record_csv_row_copies(rows.len());
        let source = match &state.source {
            Some(source) => source.clone(),
            None => csv_tables::empty_csv_source(&state.header)?,
        };
        Ok(Self {
            header: state.header.clone(),
            rows,
            original_rows,
            next_row_seq: state.next_row_seq,
            source,
            key: key.into(),
            path: state.path.clone(),
        })
    }
    pub fn request(&self, layout: SaveLayout) -> AppResult<CsvWrite> {
        let previous = &self.source.document.content;
        let mut source_columns = HashMap::<&str, Vec<usize>>::new();
        for (index, key) in previous.header.iter().enumerate() {
            source_columns.entry(key).or_default().push(index);
        }
        let mut occurrences = HashMap::<&str, usize>::new();
        let columns = self
            .header
            .iter()
            .map(|column| {
                let occurrence = occurrences.entry(column).or_default();
                let source = source_columns
                    .get(column.as_str())
                    .and_then(|indices| indices.get(*occurrence))
                    .copied();
                *occurrence += 1;
                source
            })
            .collect::<Vec<_>>();
        // Write right to left: changing a later field can extend a short row across a duplicate column.
        let fields = |header: &[String]| {
            let mut seen = HashSet::new();
            header
                .iter()
                .enumerate()
                .rev()
                .filter_map(|(i, key)| seen.insert(key).then_some(i))
                .collect::<Vec<_>>()
        };
        let targets = fields(&self.header);
        let comments = fields(&previous.header);
        let header_changed = self.header != previous.header;
        let mut records = Vec::with_capacity(self.rows.len());
        for row in &self.rows {
            let before = row.source_row.map(|index| &previous.records[index]);
            // A moved row still points at its original physical record, including short and duplicate cells.
            if !header_changed
                && let Some(index) = row.source_row
                && row.is_comment == self.original_rows[index].is_comment
                && Arc::ptr_eq(&row.data, &self.original_rows[index].data)
            {
                records.push(previous.records[index].clone());
                continue;
            }
            if before.is_some_and(|record| record.kind == RecordKind::Blank) && row.data.is_empty()
            {
                records.push(Record {
                    kind: RecordKind::Blank,
                    cells: Vec::new(),
                });
                continue;
            }
            // Comment records keep their physical columns when the data header moves.
            let fixed_comment =
                row.is_comment && before.is_some_and(|record| record.kind == RecordKind::Comment);
            let (header, fields) = if fixed_comment {
                (&previous.header, &comments)
            } else {
                (&self.header, &targets)
            };
            let mut cells = if header_changed && !fixed_comment {
                let mut reordered = columns
                    .iter()
                    .map(|index| {
                        index
                            .and_then(|index| before.and_then(|row| row.cells.get(index)))
                            .cloned()
                            .unwrap_or_default()
                    })
                    .collect::<Vec<_>>();
                if let Some(before) = before {
                    reordered.extend(before.cells.iter().skip(previous.header.len()).cloned());
                }
                reordered
            } else if let Some(before) = before {
                before.cells.clone()
            } else {
                vec![String::new(); self.header.len()]
            };
            for &index in fields {
                let key = &header[index];
                if let Some(value) = row.data.get(key) {
                    let value = value.as_str().ok_or_else(|| {
                        AppError::message(
                            "csv.cell_requires_text",
                            format!("CSV 字段 {key} 必须交付目标文字"),
                        )
                    })?;
                    // The game only overwrites a duplicate key for cells physically present in this record.
                    let index = if index < cells.len() {
                        index
                    } else {
                        header[..cells.len()]
                            .iter()
                            .rposition(|column| column == key)
                            .unwrap_or(index)
                    };
                    if cells.get(index).map(String::as_str) != Some(value) {
                        cells.resize(cells.len().max(index + 1), String::new());
                        cells[index] = value.into();
                    }
                }
            }
            let kind = if row.is_comment {
                RecordKind::Comment
            } else {
                RecordKind::Data
            };
            records.push(Record { kind, cells });
        }
        Ok(CsvWrite {
            content: CsvContent {
                header: self.header.clone(),
                records,
            },
            origins: self.rows.iter().map(|row| row.source_row).collect(),
            columns,
            layout,
        })
    }
    pub fn output(&self, layout: SaveLayout) -> AppResult<Arc<CsvSource>> {
        #[cfg(test)]
        if let Some(table) = CsvTableKey::from_key(&self.key) {
            RENDERS.with(|counts| *counts.borrow_mut().entry(table).or_default() += 1);
        }
        self.source
            .write(&self.request(layout)?)
            .map(Arc::new)
            .map_err(Into::into)
    }
    /// Match the rendered cells to the draft identities without publishing them to the session.
    pub fn prepare(self, actual: Arc<CsvSource>) -> PreparedCsvTable {
        let content = &actual.document.content;
        let previous = &self.source.document.content;
        let same_header = previous.header == content.header;
        let rows = content
            .records
            .iter()
            .zip(self.rows)
            .enumerate()
            .map(|(index, (record, identity))| {
                let data = match identity.source_row {
                    Some(origin) if same_header && previous.records[origin] == *record => {
                        self.original_rows[origin].data.clone()
                    }
                    _ => project_csv_row(&content.header, record).data.into(),
                };
                SessionCsvRow {
                    row_key: identity.row_key,
                    data,
                    is_comment: record.kind == RecordKind::Comment,
                    source_row: Some(index),
                }
            })
            .collect();
        PreparedCsvTable {
            key: self.key,
            path: self.path,
            rows,
            next_row_seq: self.next_row_seq,
            source: actual,
        }
    }
}

pub(in crate::services::project) struct PreparedCsvTable {
    pub key: String,
    path: String,
    pub rows: Vec<SessionCsvRow>,
    next_row_seq: u64,
    pub source: Arc<CsvSource>,
}
impl PreparedCsvTable {
    pub fn accept(self, session: &mut ProjectSession) {
        session.csv_tables.insert(
            self.key,
            Arc::new(SessionCsvTable {
                missing_baseline: false,
                path: self.path,
                header: self.source.document.content.header.clone(),
                rows: Some(Arc::new(self.rows)),
                row_index: None,
                next_row_seq: self.next_row_seq,
                source: Some(self.source),
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use crate::test_support::file_formats;

    use super::*;

    use crate::io::FileChangeSetBuilder;
    use crate::io::{read_utf8_no_bom, write_utf8_no_bom};
    use crate::parsers::game;
    use crate::services::project::PerformanceTrace;
    use crate::services::project::session::build_project_session;
    use crate::services::project::session::csv_tables::ensure_registered_table_rows;
    use crate::services::project::test_support::project_workspace;
    use crate::test_support::TestWorkspace;
    use serde_json::json;
    #[cfg(test)]
    use std::collections::BTreeMap;
    use std::fs;
    #[cfg(windows)]
    #[cfg(test)]
    use std::fs::OpenOptions;
    #[cfg(windows)]
    #[cfg(test)]
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn duplicate_fields_follow_the_last_physical_cell_of_each_short_record() {
        let original = "id,field,field,notes\r\none,first\r\ntwo,first,second\r\nthree,first,,end\r\nfour,first,\"\"\r\n#off,original\r\n\r\n,,,\r\n";
        let source = Arc::new(game::read_csv(original.as_bytes()).unwrap());
        let projected = project_csv(&source, Path::new("fixture.csv"));
        assert_eq!(projected.rows[0].data["field"], "first");
        assert_eq!(projected.rows[1].data["field"], "second");
        assert_eq!(projected.rows[2].data["field"], "");
        assert_eq!(projected.rows[3].data["field"], "\"");
        let rows = projected
            .rows
            .into_iter()
            .enumerate()
            .map(|(index, row)| SessionCsvRow {
                row_key: format!("row:{index}"),
                data: row.data.into(),
                is_comment: row.is_comment,
                source_row: Some(index),
            })
            .collect::<Vec<_>>();
        let mut draft = CsvTableDraft {
            header: projected.header,
            original_rows: Arc::new(rows.clone()),
            rows,
            next_row_seq: 7,
            source,
            key: String::new(),
            path: String::new(),
        };
        assert_eq!(
            &*draft
                .output(SaveLayout::PreserveStructure)
                .unwrap()
                .document
                .source,
            original
        );
        draft.rows[1]
            .data_mut()
            .insert("notes".into(), "changed".into());
        assert_eq!(
            &*draft
                .output(SaveLayout::PreserveStructure)
                .unwrap()
                .document
                .source,
            original.replace("two,first,second", "two,first,second,changed")
        );
        draft.rows[0]
            .data_mut()
            .insert("field".into(), "edited".into());
        draft.rows[4]
            .data_mut()
            .insert("field".into(), "comment".into());
        for layout in [SaveLayout::PreserveStructure, SaveLayout::Expanded] {
            let actual = draft.output(layout).unwrap();
            let records = &actual.document.content.records;
            assert_eq!(records[0].cells, ["one", "edited"]);
            assert_eq!(records[4].cells, ["#off", "comment"]);
            assert_eq!(records[4].kind, RecordKind::Comment);
            assert_eq!(records[5].kind, RecordKind::Blank);
            assert_eq!(records[6].cells, ["", "", "", ""]);
        }
        draft.rows[0]
            .data_mut()
            .insert("notes".into(), "end".into());
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        assert_eq!(
            actual.document.content.records[0].cells,
            ["one", "first", "edited", "end"]
        );
        let reopened = project_csv(&actual, Path::new("fixture.csv"));
        assert_eq!(reopened.rows[0].data, *draft.rows[0].data);
    }

    #[test]
    fn duplicate_columns_follow_occurrences_and_keep_extra_cells_across_saves() {
        let source = Arc::new(
            game::read_csv(b"id,value,value\r\nentry,001,1.0,extra\r\n\r\n# fixed\r\n").unwrap(),
        );
        let rows = project_csv(&source, Path::new("fixture.csv"))
            .rows
            .into_iter()
            .enumerate()
            .map(|(index, row)| SessionCsvRow {
                row_key: format!("row:{index}"),
                data: row.data.into(),
                is_comment: row.is_comment,
                source_row: Some(index),
            })
            .collect::<Vec<_>>();
        let mut draft = CsvTableDraft {
            header: vec!["value".into(), "id".into(), "value".into()],
            original_rows: Arc::new(rows.clone()),
            rows,
            next_row_seq: 3,
            source,
            key: String::new(),
            path: String::new(),
        };
        draft.rows[0]
            .data_mut()
            .insert("value".into(), "2.0".into());
        for layout in [SaveLayout::PreserveStructure, SaveLayout::Expanded] {
            let actual = draft.output(layout).unwrap();
            assert_eq!(
                actual.document.content.records[0].cells,
                ["001", "entry", "2.0", "extra"]
            );
            assert_eq!(actual.document.content.records[1].kind, RecordKind::Blank);
            assert_eq!(actual.document.content.records[2].kind, RecordKind::Comment);
        }
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        for (row, actual) in draft
            .rows
            .iter_mut()
            .zip(project_csv(&actual, Path::new("fixture.csv")).rows)
        {
            row.data = actual.data.into();
        }
        draft.source = actual;
        draft.rows[0]
            .data_mut()
            .insert("value".into(), "3.0".into());
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        assert_eq!(
            actual.document.content.records[0].cells,
            ["001", "entry", "3.0", "extra"]
        );
    }

    fn fixture() -> (TestWorkspace, ProjectSession) {
        let root = project_workspace("csv_writes");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        write_utf8_no_bom(
            &root.join("data/hulls/ship_data.csv"),
            "id,name,custom\n#note,Comment,007\nbase,Original,001\n",
        )
        .unwrap();
        let mut trace = PerformanceTrace::new("csv.staging");
        let mut session = build_project_session(&root, None, &mut trace).unwrap();
        ensure_registered_table_rows(&mut session, CsvTableKey::Ships).unwrap();
        (root, session)
    }

    #[test]
    fn drafts_detach_edited_fields_and_share_unchanged_records_after_a_move() {
        let (root, mut session) = fixture();
        let previous = session.csv_tables["ships"].rows.clone().unwrap();
        let mut draft = CsvTableDraft::read(&session, CsvTableKey::Ships).unwrap();
        for (before, row) in previous.iter().zip(&draft.rows) {
            assert!(Arc::ptr_eq(&before.data, &row.data));
        }
        draft.rows.reverse();
        draft.rows[0]
            .data_mut()
            .insert("name".into(), "Changed".into());
        assert!(!Arc::ptr_eq(&previous[1].data, &draft.rows[0].data));
        assert_eq!(previous[1].data["name"], "Original");
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        assert_eq!(
            actual.document.source.as_ref(),
            "id,name,custom\nbase,Changed,001\n#note,Comment,007\n"
        );
        draft.prepare(actual).accept(&mut session);
        let rows = session.csv_tables["ships"].rows.as_ref().unwrap();
        assert_eq!(rows[0].row_key, previous[1].row_key);
        assert_eq!(rows[0].source_row, Some(0));
        assert_eq!(rows[0].data["name"], "Changed");
        assert_eq!(rows[1].source_row, Some(1));
        assert!(Arc::ptr_eq(&previous[0].data, &rows[1].data));
        assert_eq!(previous[1].data["name"], "Original");
        root.close().unwrap();
    }

    #[test]
    fn changed_headers_reproject_fixed_comments_and_reordered_data_from_actual_cells() {
        let (root, mut session) = fixture();
        let previous = session.csv_tables["ships"].rows.clone().unwrap();
        let mut draft = CsvTableDraft::read(&session, CsvTableKey::Ships).unwrap();
        draft.header.swap(1, 2);
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        let projected = project_csv(&actual, Path::new("ships.csv"));
        draft.prepare(actual).accept(&mut session);
        let rows = session.csv_tables["ships"].rows.as_ref().unwrap();
        assert_eq!(rows[0].data["custom"], "Comment");
        assert_eq!(rows[0].data["name"], "007");
        assert_eq!(rows[1].data["custom"], "001");
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(*row.data, projected.rows[index].data);
            assert_eq!(row.is_comment, projected.rows[index].is_comment);
            assert!(!Arc::ptr_eq(&row.data, &previous[index].data));
        }
        root.close().unwrap();
    }

    #[test]
    fn successive_writes_accept_exact_text_and_keep_row_key_sequence() {
        let (root, mut session) = fixture();
        let path = root.join("data/hulls/ship_data.csv");
        for index in 0..2 {
            let before = serde_json::to_value(&session.csv_tables["ships"]).unwrap();
            let original = read_utf8_no_bom(&path).unwrap();
            csv_files::take_csv_work();
            let mut draft = CsvTableDraft::read(&session, CsvTableKey::Ships).unwrap();
            assert_eq!(csv_files::take_csv_work(), (0, 0, draft.rows.len()));
            let next_key = format!("ships:row:{}", draft.next_row_seq);
            draft.rows.push(SessionCsvRow {
                source_row: None,
                row_key: next_key.clone(),
                data: json!({"id":format!("added{index}"),"name":"#Literal","custom":"009"})
                    .as_object()
                    .unwrap()
                    .clone()
                    .into(),
                is_comment: false,
            });
            draft.next_row_seq += 1;
            let mut builder = FileChangeSetBuilder::new(&root).unwrap();
            take_render_counts();
            let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
            builder
                .text_file(
                    "data/hulls/ship_data.csv",
                    Some(actual.document.source.to_string()),
                )
                .unwrap();
            assert_eq!(read_utf8_no_bom(&path).unwrap(), original);
            assert_eq!(
                serde_json::to_value(&session.csv_tables["ships"]).unwrap(),
                before
            );
            let prepared = draft.prepare(actual);
            assert_eq!(prepared.rows.last().unwrap().row_key, next_key);
            assert_eq!(
                serde_json::to_value(&session.csv_tables["ships"]).unwrap(),
                before
            );
            let changes = builder.apply().unwrap();
            assert_eq!(
                serde_json::to_value(&session.csv_tables["ships"]).unwrap(),
                before
            );
            prepared.accept(&mut session);

            let state = &session.csv_tables["ships"];
            let rows = state.rows.as_ref().unwrap();
            assert_eq!(
                state.source.as_ref().unwrap().document.source.as_ref(),
                changes[0].after_text.as_deref().unwrap()
            );
            assert_eq!(
                state.source.as_ref().unwrap().document.source.as_ref(),
                &read_utf8_no_bom(&path).unwrap()
            );
            assert_eq!(state.header, ["id", "name", "custom"]);
            assert!(rows[0].is_comment);
            assert_eq!(rows[0].data["custom"], "007");
            assert_eq!(rows.last().unwrap().row_key, next_key);
            assert_eq!(state.next_row_seq, rows.len() as u64);
            assert_eq!(
                take_render_counts(),
                BTreeMap::from([(CsvTableKey::Ships, 1)])
            );
            let parsed = file_formats::read_csv_table(&path).unwrap();
            assert!(!parsed.rows.last().unwrap().is_comment);
            assert_eq!(parsed.rows.last().unwrap().data["name"], "#Literal");
        }
        root.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn failed_apply_keeps_formal_table_and_original_file() {
        let (root, session) = fixture();
        let path = root.join("data/hulls/ship_data.csv");
        let before = serde_json::to_value(&session.csv_tables["ships"]).unwrap();
        let original = read_utf8_no_bom(&path).unwrap();
        let mut draft = CsvTableDraft::read(&session, CsvTableKey::Ships).unwrap();
        draft.rows[1]
            .data_mut()
            .insert("name".into(), "Changed".into());
        let mut builder = FileChangeSetBuilder::new(&root).unwrap();
        let actual = draft.output(SaveLayout::PreserveStructure).unwrap();
        builder
            .text_file(
                "data/hulls/ship_data.csv",
                Some(actual.document.source.to_string()),
            )
            .unwrap();
        let locked = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let result = builder.apply();
        drop(locked);
        assert!(result.is_err());
        assert_eq!(read_utf8_no_bom(&path).unwrap(), original);
        assert_eq!(
            serde_json::to_value(&session.csv_tables["ships"]).unwrap(),
            before
        );
        drop(actual);
        root.close().unwrap();
    }
}
