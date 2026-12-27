use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::FileSnapshot;
use crate::models::file_value::text_position;
use crate::parsers::game::text;
use encoding_rs::GBK;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::HashSet;
use std::ops::Range;
use std::path::Path;

mod lex;

fn unresolved(source: &str, offset: usize, reason: &str) -> AppError {
    let (line, column) = text_position(&source[..offset]);
    AppError::message("config.mission_java_unresolved", reason).at_position(line, Some(column))
}

fn check_name(next: &str) -> AppResult<()> {
    const RESERVED: &str = "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null _";
    if !lex::identifier(next) || RESERVED.split_whitespace().any(|word| word == next) {
        return Err(AppError::message(
            "config.id_invalid",
            format!("含 Java 脚本的战役 ID 必须是有效包名：{next}"),
        ));
    }
    Ok(())
}

#[derive(Default)]
struct Declarations {
    packages: HashSet<String>,
    types: HashSet<String>,
    destinations: HashSet<String>,
}

struct Source {
    index: usize,
    package: String,
    source: String,
    spans: Vec<Range<usize>>,
    gbk: bool,
}

impl Source {
    fn open(index: usize, file: &FileSnapshot) -> AppResult<Self> {
        let source = if let Some(text) = &file.text {
            text.clone()
        } else {
            let bytes = io::snapshot_bytes(None, file.data_base64.as_deref())?;
            let invalid = || {
                unresolved(
                    "",
                    0,
                    "战役 Java 源码需要有效的 UTF-8 或可无损保留的 GBK 编码",
                )
            };
            if text::binary(&bytes) {
                return Err(invalid());
            }
            let decoded = text::decode_plain(&bytes, "gbk").map_err(|_| invalid())?;
            let (encoded, _, failed) = GBK.encode(&decoded);
            if failed || encoded != bytes {
                return Err(invalid());
            }
            decoded
        };
        let spans = lex::tokens(&source)?;
        Ok(Self {
            index,
            package: String::new(),
            source,
            spans,
            gbk: file.text.is_none(),
        })
    }

    fn words(&self) -> Vec<&str> {
        self.spans
            .iter()
            .map(|span| &self.source[span.clone()])
            .collect()
    }

    fn issue(&self, index: usize, reason: &str) -> AppError {
        unresolved(&self.source, self.spans[index].start, reason)
    }

    fn declare(&mut self, known: &mut Declarations, previous: &str, next: &str) -> AppResult<()> {
        let words = self.words();
        let mut package = String::new();
        let mut destination = None;
        let mut depth = 0usize;
        for (i, word) in words.iter().enumerate() {
            match *word {
                "package" => {
                    let parts = &words[i + 1..];
                    let end = parts.iter().position(|part| *part == ";");
                    let invalid = || self.issue(i, "无法确定 Java 包声明");
                    let name = &parts[..end.ok_or_else(invalid)?];
                    if depth != 0
                        || !package.is_empty()
                        || name.len().is_multiple_of(2)
                        || name.iter().enumerate().any(|(i, part)| {
                            if i % 2 == 0 {
                                !lex::identifier(part)
                            } else {
                                *part != "."
                            }
                        })
                    {
                        return Err(invalid());
                    }
                    package = name.concat();
                    let origin = format!("data.missions.{previous}");
                    if let Some(rest) = package.strip_prefix(&origin)
                        && (rest.is_empty() || rest.starts_with('.'))
                    {
                        if !lex::identifier(previous) {
                            return Err(self.issue(i, "无法将原战役 ID 对应到单个 Java 包名"));
                        }
                        destination = Some(format!("data.missions.{next}{rest}"));
                    }
                    known.packages.insert(package.clone());
                }
                "{" => depth += 1,
                "}" => {
                    depth = depth
                        .checked_sub(1)
                        .ok_or_else(|| self.issue(i, "Java 源码中存在多余的右大括号"))?
                }
                "class" | "interface" | "enum" | "record"
                    if depth == 0 && !words[..i].ends_with(&["."]) =>
                {
                    if let Some(name) = words.get(i + 1).filter(|name| lex::identifier(name)) {
                        let target = destination.as_ref().unwrap_or(&package);
                        if !known.destinations.insert(format!("{target}.{name}")) {
                            return Err(self.issue(i, "改名后的 Java 包存在重名类型"));
                        }
                        known.types.insert(format!("{package}.{name}"));
                    }
                }
                _ => {}
            }
        }
        if depth != 0 {
            return Err(unresolved(
                &self.source,
                self.source.len(),
                "Java 源码缺少右大括号",
            ));
        }
        self.package = package;
        Ok(())
    }

    fn replacements(&self, previous: &str, known: &Declarations) -> AppResult<Vec<usize>> {
        let words = self.words();
        let shadowed_type = known.types.contains(&format!("{}.data", self.package))
            || words
                .windows(2)
                .any(|pair| matches!(pair, ["class" | "interface" | "enum" | "record", "data"]))
            || words
                .windows(3)
                .any(|group| matches!(group, ["<" | ",", "data", ">" | "," | "extends"]))
            || words.split(|part| *part == ";").any(|parts| {
                parts.starts_with(&["import"])
                    && (parts.ends_with(&[".", "data"]) || parts.ends_with(&[".", "*"]))
            });
        // A superclass or interface can supply a field even if this file never declares it.
        let shadowed = words.iter().enumerate().any(|(i, word)| {
            matches!(*word, "extends" | "implements")
                || *word == "data"
                    && words.get(i + 1) != Some(&".")
                    && !words[..i].ends_with(&["."])
        });
        let mut result = Vec::new();
        for (i, prefix) in words.windows(5).enumerate() {
            let before = &words[..i];
            if prefix != ["data", ".", "missions", ".", previous] || before.ends_with(&["."]) {
                continue;
            }
            let import = before.ends_with(&["import"]) || before.ends_with(&["import", "static"]);
            if before.ends_with(&["package"]) {
                result.push(self.spans[i + 4].start);
                continue;
            }
            // A package cannot be the last component of a Java expression.
            let mut end = i + 5;
            if !import && words.get(end) != Some(&".") {
                continue;
            }
            let mut name = prefix.concat();
            let mut resolves = false;
            while words.get(end) == Some(&".") {
                let Some(part) = words.get(end + 1) else {
                    break;
                };
                if *part == "*" && import {
                    resolves |= known.packages.contains(&name);
                    break;
                }
                if *part == "class" || !lex::identifier(part) {
                    break;
                }
                name.push('.');
                name.push_str(part);
                resolves |= known.types.contains(&name);
                end += 2;
            }
            let type_site = import
                || words[end..].starts_with(&[".", "class"])
                || words.get(end).is_some_and(|word| lex::identifier(word))
                || matches!(
                    before.last(),
                    Some(
                        &("new"
                            | "extends"
                            | "implements"
                            | "throws"
                            | "instanceof"
                            | "permits"
                            | "@")
                    )
                );
            if !resolves || shadowed && !type_site || shadowed_type && !import {
                return Err(self.issue(i, "无法区分战役包引用与同名成员，请先核对 Java 源码"));
            }
            result.push(self.spans[i + 4].start);
        }
        Ok(result)
    }

    fn encode<'a>(&self, text: &'a str) -> Cow<'a, [u8]> {
        if self.gbk {
            GBK.encode(text).0
        } else {
            Cow::Borrowed(text.as_bytes())
        }
    }

    fn rewrite(
        &self,
        file: &mut FileSnapshot,
        starts: &[usize],
        previous: &str,
        next: &str,
        edits: &mut Vec<Value>,
    ) {
        // Review offsets always refer to the original bytes, including GBK and earlier edits.
        let mut output = Vec::new();
        let mut cursor = 0;
        let mut end = 0;
        for &offset in starts {
            let unmodified = self.encode(&self.source[cursor..offset]);
            let start = end + unmodified.len();
            end = start + previous.len();
            edits.push(json!({
                "member":file.rel_path, "encoding":if self.gbk {"gbk"}else{"utf-8"},
                "startByte":start, "endByte":end, "before":previous, "after":next
            }));
            output.extend_from_slice(&unmodified);
            output.extend_from_slice(next.as_bytes());
            cursor = offset + previous.len();
        }
        output.extend_from_slice(&self.encode(&self.source[cursor..]));
        (file.text, file.data_base64) = io::snapshot_content(output);
    }
}

pub(super) fn rename(
    files: &mut [FileSnapshot],
    directory: &str,
    previous: &str,
    next: &str,
) -> AppResult<Vec<Value>> {
    let mut known = Declarations::default();
    let mut sources = Vec::new();
    for (index, file) in files.iter().enumerate() {
        if file.is_directory()
            || !Path::new(&file.rel_path)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("java"))
        {
            continue;
        }
        let path = format!("{directory}/{}", file.rel_path);
        let mut source = Source::open(index, file).map_err(|error| error.at_path(&path))?;
        source
            .declare(&mut known, previous, next)
            .map_err(|error| error.at_path(&path))?;
        sources.push(source);
    }
    let mut edits = Vec::new();
    for source in sources {
        let file = &mut files[source.index];
        let starts = source
            .replacements(previous, &known)
            .map_err(|error| error.at_path(format!("{directory}/{}", file.rel_path)))?;
        if !starts.is_empty() {
            if edits.is_empty() {
                check_name(next)?;
            }
            source.rewrite(file, &starts, previous, next, &mut edits);
        }
    }
    Ok(edits)
}
