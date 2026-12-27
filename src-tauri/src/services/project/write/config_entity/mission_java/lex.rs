use super::unresolved;
use crate::errors::AppResult;
use std::ops::Range;

fn name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}

pub(super) fn identifier(word: &str) -> bool {
    word.starts_with(|c: char| name_char(c) && !c.is_numeric()) && word.chars().all(name_char)
}

fn literal(source: &str, offset: usize) -> AppResult<usize> {
    let rest = &source[offset..];
    let delimiter = if rest.starts_with("\"\"\"") {
        "\"\"\""
    } else {
        &rest[..1]
    };
    let mut chars = rest[delimiter.len()..].char_indices();
    while let Some((index, ch)) = chars.next() {
        let index = delimiter.len() + index;
        if ch == '\\' {
            chars.next();
        } else if rest[index..].starts_with(delimiter) {
            return Ok(index + delimiter.len());
        } else if delimiter.len() == 1 && matches!(ch, '\r' | '\n') {
            break;
        }
    }
    Err(unresolved(source, offset, "Java 字面量没有结束"))
}

fn check_literal_escapes(source: &str, start: usize, length: usize) -> AppResult<()> {
    // Java resolves Unicode escapes before tokenization. Preserve literal content while
    // refusing escapes that can create quotes, comment delimiters or line breaks.
    for (index, _) in source[start..start + length].match_indices("\\u") {
        let offset = start + index;
        let preceding = source.as_bytes()[start..offset]
            .iter()
            .rev()
            .take_while(|c| **c == b'\\')
            .count();
        if !preceding.is_multiple_of(2) {
            continue;
        }
        let code = source[offset + 1..]
            .trim_start_matches('u')
            .get(..4)
            .and_then(|s| u16::from_str_radix(s, 16).ok());
        if matches!(
            code,
            None | Some(0x0a | 0x0d | 0x1a | 0x22 | 0x27 | 0x2a | 0x2f | 0x5c)
        ) {
            return Err(unresolved(
                source,
                offset,
                "请先核对可能改变 Java 词法结构的 Unicode 转义",
            ));
        }
    }
    Ok(())
}

pub(super) fn tokens(source: &str) -> AppResult<Vec<Range<usize>>> {
    let mut spans = Vec::new();
    let mut offset = 0;
    while offset < source.len() {
        let rest = &source[offset..];
        let first = rest.chars().next().expect("remaining Java source");
        if first.is_whitespace() || offset == 0 && first == '\u{feff}' {
            offset += first.len_utf8();
            continue;
        }
        if rest.starts_with("\\u") {
            return Err(unresolved(
                source,
                offset,
                "请先核对 Java 标识符中的 Unicode 转义",
            ));
        }
        let comment = if rest.starts_with("//") {
            Some(rest.find(['\r', '\n']).unwrap_or(rest.len()))
        } else if let Some(comment) = rest.strip_prefix("/*") {
            Some(
                comment
                    .find("*/")
                    .ok_or_else(|| unresolved(source, offset, "Java 注释没有结束"))?
                    + 4,
            )
        } else {
            None
        };
        if let Some(length) = comment {
            check_literal_escapes(source, offset, length)?;
            offset += length;
            continue;
        }
        let length = if matches!(first, '"' | '\'') {
            let length = literal(source, offset)?;
            check_literal_escapes(source, offset, length)?;
            length
        } else if name_char(first) {
            rest.find(|ch: char| !name_char(ch)).unwrap_or(rest.len())
        } else {
            first.len_utf8()
        };
        spans.push(offset..offset + length);
        offset += length;
    }
    Ok(spans)
}
