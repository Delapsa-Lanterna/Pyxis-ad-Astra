use super::documents::DOCUMENT_BYTES;
use crate::errors::{AppError, AppResult};
use crate::models::code_editor::{CodeCsvRow, CodeFormat, CodeInspection};
use crate::models::file_content::{JsonFileContent, RecordKind};
use crate::parsers::game;

/// A draft has no disk identity. Parsing must neither read a second version nor publish the input.
pub fn inspect(format: CodeFormat, text: &str) -> AppResult<CodeInspection> {
    if text.len() > DOCUMENT_BYTES {
        return Err(AppError::message(
            "code_editor.inspection_size",
            "文件超过 4 MiB，已暂停分析文件结构",
        ));
    }
    let bom = usize::from(text.starts_with('\u{feff}'));
    let result = match format {
        CodeFormat::Json => game::read_json(text.as_bytes()).map(|value| CodeInspection::Json {
            file: JsonFileContent::from(&value),
        }),
        CodeFormat::Csv => game::read_csv(text.as_bytes()).map(|csv| {
            let doc = csv.document;
            // Consume each byte once even for wide rows with embedded CRLF and supplementary characters.
            let mut byte = 0;
            let mut units = bom;
            let mut offset = |end: usize| {
                units += doc.source[byte..end].encode_utf16().count();
                byte = end;
                units
            };
            let rows = doc
                .content
                .records
                .into_iter()
                .zip(doc.records)
                .map(|(record, layout)| CodeCsvRow {
                    start: offset(layout.span.start),
                    ends: layout
                        .cells
                        .into_iter()
                        .map(|cell| offset(cell.end))
                        .collect(),
                    values: record.cells,
                    comment: record.kind == RecordKind::Comment,
                })
                .collect();
            CodeInspection::Csv {
                header: doc.content.header,
                rows,
            }
        }),
    };
    Ok(result.unwrap_or_else(|failure| {
        let offset = bom + failure.text[..failure.error.offset].encode_utf16().count();
        CodeInspection::Problem {
            offset,
            diagnostic: AppError::from(failure.error).diagnostic(),
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::file_value::Value;
    #[test]
    fn inspect_authored_object_keeps_game_comments_types_and_byte_spans() {
        let text = "\u{feff}{# 忽略\r\nscript:'demo.Entry$Nested',count:2,active:false,} trailing";
        let CodeInspection::Json { file } = inspect(CodeFormat::Json, text).unwrap() else {
            panic!("expected JSON")
        };
        assert_eq!(file.source, &text[3..]);
        assert_eq!(file.content.get("count"), Some(&Value::Integer(2)));
        let nodes = &file.original.nodes;
        let span = nodes
            .iter()
            .find(|node| file.source[node.span.clone()].starts_with('\''))
            .unwrap()
            .span
            .clone();
        assert_eq!(&file.source[span], "'demo.Entry$Nested'");
        let CodeInspection::Problem { offset, diagnostic } =
            inspect(CodeFormat::Json, "\u{feff}{\"🚀\":1,\"🚀\":2}").unwrap()
        else {
            panic!("duplicate key")
        };
        assert_eq!(diagnostic.code, "json.duplicate_key");
        assert_eq!(diagnostic.location.unwrap().column, Some(offset));
    }
    #[test]
    fn inspect_csv_preserves_physical_rows_and_positions_in_the_raw_draft() {
        let text = "\u{feff}id,p,p\r\n#hidden,x\r\n\r\n\"#🚀\",\"中文,\r\n行\",end,more\r\nshort";
        let CodeInspection::Csv { header, rows } = inspect(CodeFormat::Csv, text).unwrap() else {
            panic!("expected CSV")
        };
        assert_eq!(header, ["id", "p", "p"]);
        assert_eq!(rows.len(), 4);
        assert!(rows[0].comment);
        assert!(rows[1].values.is_empty());
        let row = &rows[2];
        assert!(!row.comment);
        assert_eq!(row.values, ["#🚀", "中文,\n行", "end", "more"]);
        let units = text.encode_utf16().collect::<Vec<_>>();
        assert_eq!(
            String::from_utf16(&units[row.start..row.ends[0]]).unwrap(),
            "\"#🚀\""
        );
        assert_eq!(
            String::from_utf16(&units[row.ends[0] + 1..row.ends[1]]).unwrap(),
            "\"中文,\r\n行\""
        );
        assert_eq!(rows[3].values, ["short"]);
        let CodeInspection::Problem { offset, diagnostic } =
            inspect(CodeFormat::Csv, "id,p\r\n🚀,\"bad").unwrap()
        else {
            panic!("unfinished cell")
        };
        assert_eq!(offset, 9);
        assert_eq!(diagnostic.code, "parse.csv_unterminated_quote");
    }
    #[test]
    fn inspect_limits_source_bytes_before_game_parsing() {
        let text = "装".repeat(DOCUMENT_BYTES / 3 + 1);
        assert_eq!(
            inspect(CodeFormat::Json, &text)
                .unwrap_err()
                .diagnostic()
                .code,
            "code_editor.inspection_size"
        );
    }
}
