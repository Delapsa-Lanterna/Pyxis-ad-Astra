use crate::models::file_value::Error;
use encoding_rs::Encoding;
use std::borrow::Cow;
use std::str;

pub(crate) fn binary(bytes: &[u8]) -> bool {
    const SIGNATURES: &[&[u8]] = &[
        b"\x89PNG\r\n\x1a\n",
        b"\xff\xd8\xff",
        b"GIF87a",
        b"GIF89a",
        b"BM",
        b"DDS ",
        b"RIFF",
        b"OggS",
        b"fLaC",
        b"ID3",
        b"PK\x03\x04",
        b"PK\x05\x06",
        b"PK\x07\x08",
        b"\x1f\x8b",
        b"7z\xbc\xaf\x27\x1c",
        b"Rar!\x1a\x07",
        b"MZ",
        b"\xca\xfe\xba\xbe",
    ];
    bytes
        .iter()
        .any(|byte| *byte == 0x7f || *byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r' | 0x0c))
        || ((SIGNATURES
            .iter()
            .any(|signature| bytes.starts_with(signature))
            || bytes.starts_with(&[0xff]) && bytes.get(1).is_some_and(|byte| byte & 0xe0 == 0xe0))
            && str::from_utf8(bytes).is_err())
}

fn invalid_utf8(bytes: &[u8], error: str::Utf8Error) -> Error {
    let prefix = str::from_utf8(&bytes[..error.valid_up_to()]).expect("validated UTF-8 prefix");
    Error::at(
        "text.invalid_utf8",
        format!("invalid UTF-8 byte {}", error.valid_up_to()),
        prefix,
        prefix.len(),
    )
}

pub(crate) fn plain_utf8(bytes: &[u8]) -> Result<&str, Error> {
    str::from_utf8(bytes).map_err(|error| invalid_utf8(bytes, error))
}

pub(crate) fn into_plain_utf8(bytes: Vec<u8>) -> Result<String, Error> {
    String::from_utf8(bytes).map_err(|error| invalid_utf8(error.as_bytes(), error.utf8_error()))
}

pub fn decode_plain(bytes: &[u8], encoding: &str) -> Result<String, Error> {
    if encoding.eq_ignore_ascii_case("utf-8") {
        return plain_utf8(bytes).map(str::to_owned);
    }
    let encoding = Encoding::for_label(encoding.as_bytes())
        .ok_or_else(|| Error::output("unknown source encoding"))?;
    let (text, failed) = encoding.decode_without_bom_handling(bytes);
    if failed {
        return Err(Error::output(
            "source encoding cannot decode the complete input",
        ));
    }
    Ok(text.into_owned())
}

pub fn decode_game(bytes: &[u8]) -> Cow<'_, str> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    if let Ok(text) = str::from_utf8(bytes) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(bytes.len());
    let mut remaining = bytes;
    while !remaining.is_empty() {
        match str::from_utf8(remaining) {
            Ok(s) => {
                out.push_str(s);
                break;
            }
            Err(e) => {
                out.push_str(
                    str::from_utf8(&remaining[..e.valid_up_to()]).expect("validated prefix"),
                );
                remaining = &remaining[e.valid_up_to()..];
                // Java consumes a surrogate prefix, including a truncated two-byte prefix.
                let n = if remaining.len() >= 2
                    && remaining[0] == 0xed
                    && (0xa0..=0xbf).contains(&remaining[1])
                {
                    if remaining.get(2).is_some_and(|b| (0x80..=0xbf).contains(b)) {
                        3
                    } else {
                        2
                    }
                } else {
                    e.error_len().unwrap_or(remaining.len())
                };
                out.push('\u{fffd}');
                remaining = &remaining[n..];
            }
        }
    }
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_checks_borrow_and_opening_adopts_the_read_buffer() {
        let bytes = "\u{feff}text\r\n中文\n".as_bytes().to_vec();
        let pointer = bytes.as_ptr();
        assert_eq!(plain_utf8(&bytes).unwrap().as_ptr(), pointer);
        let text = into_plain_utf8(bytes).unwrap();
        assert_eq!(text.as_ptr(), pointer);
        assert_eq!(text, "\u{feff}text\r\n中文\n");
    }
    #[test]
    fn text_checks_and_opening_report_the_same_utf16_source_position() {
        let mut bytes = "line\r\n\u{1f680}中".as_bytes().to_vec();
        let offset = bytes.len();
        bytes.extend([0xe1, 0x80]);
        let expected = plain_utf8(&bytes).unwrap_err();
        let actual = into_plain_utf8(bytes).unwrap_err();
        for error in [expected, actual] {
            assert_eq!(error.code, "text.invalid_utf8");
            assert_eq!(error.offset, offset);
            assert_eq!((error.line, error.column), (2, 4));
        }
    }
}
