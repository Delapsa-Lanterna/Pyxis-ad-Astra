//! Validation reads saved and staged rows through the same physical column projection.
use super::context::{References, description_kinds};
use super::{SELF_REFERENCES, entity_key, relations};
use crate::domain::entity_definitions;
use crate::domain::schema::csv::{self, Column};
use crate::errors::AppResult;
use crate::models::file_content::CsvDocument;
use crate::models::{CsvTableKey, CsvValidationContext, EntityKind};
use crate::services::project::model::{self, SessionCsvTable, business_id};
use crate::services::project::session::csv_tables;
use crate::services::project::sources;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
#[cfg(test)]
use std::cell::Cell;
use std::collections::{HashMap, HashSet};

#[cfg(test)]
thread_local! {static PROJECTED: Cell<usize> = const {Cell::new(0)};}
#[cfg(test)]
pub(super) fn take_projected_rows() -> usize {
    PROJECTED.take()
}

pub(super) struct Row<'a> {
    pub index: usize,
    pub source: Option<usize>,
    pub key: Option<&'a str>,
    pub occurrence: usize,
    active: bool,
    identity: &'static str,
    cells: Cow<'a, Map<String, Value>>,
}

impl Row<'_> {
    pub fn number(&self) -> usize {
        // A sparse validation slice has its own indices. Messages and public
        // results always use the record's position in the complete table.
        self.source.unwrap_or(self.index) + 1
    }

    pub fn text(&self, field: &str) -> &str {
        self.cells.get(field).and_then(Value::as_str).unwrap_or("")
    }

    pub fn id(&self) -> &str {
        self.text(self.identity)
    }

    fn matches(&self, ids: Option<&HashSet<&str>>) -> bool {
        self.active && ids.is_none_or(|ids| ids.contains(self.id()))
    }
}

pub(super) struct Table<'a> {
    pub key: CsvTableKey,
    pub rows: Vec<Row<'a>>,
    pub document: Option<&'a CsvDocument>,
    pub own: Option<EntityKind>,
    pub columns: Vec<&'static Column<'static>>,
    header: &'a [String],
    duplicates: Vec<Vec<usize>>,
}

impl<'a> Table<'a> {
    pub fn saved(key: CsvTableKey, saved: &'a SessionCsvTable) -> AppResult<Self> {
        let rows = csv_tables::loaded_csv_rows(saved, key.as_str())?
            .iter()
            .map(|row| {
                (
                    row.source_row,
                    Some(row.row_key.as_str()),
                    row.is_comment,
                    Cow::Borrowed(row.data.as_ref()),
                )
            });
        Ok(Self::new(
            key,
            &saved.header,
            saved.source.as_ref().map(|source| &source.document),
            rows,
        ))
    }

    pub fn staged(key: CsvTableKey, document: &'a CsvDocument) -> Self {
        Self::staged_rows(key, document, 0..document.content.records.len())
    }

    fn staged_rows(
        key: CsvTableKey,
        document: &'a CsvDocument,
        indices: impl Iterator<Item = usize>,
    ) -> Self {
        let header = &document.content.header;
        let rows = indices.map(|index| {
            let record = &document.content.records[index];
            #[cfg(test)]
            PROJECTED.set(PROJECTED.get() + 1);
            let row = sources::project_csv_row(header, record);
            (Some(index), None, row.is_comment, Cow::Owned(row.data))
        });
        Self::new(key, header, Some(document), rows)
    }

    /// Compare the rendered records, including short rows and physical duplicate columns.
    /// Only stable identities make the omitted rows and their duplicate counts invariant.
    /// Self-referencing tables need the complete candidate ID set.
    pub fn field_change(
        key: CsvTableKey,
        before: &'a CsvDocument,
        after: &'a CsvDocument,
    ) -> (Self, Self) {
        let old = &before.content;
        let new = &after.content;
        if !SELF_REFERENCES.iter().any(|(table, _)| *table == key)
            && old.header == new.header
            && old.records.len() == new.records.len()
        {
            let changed = old
                .records
                .iter()
                .zip(&new.records)
                .enumerate()
                .filter_map(|(i, (a, b))| (a != b).then_some(i))
                .collect::<Vec<_>>();
            let mut left = Self::staged_rows(key, before, changed.iter().copied());
            let mut right = Self::staged_rows(key, after, changed.into_iter());
            let stable = left.rows.iter().zip(&right.rows).all(|(a, b)| {
                a.active == b.active
                    && a.id() == b.id()
                    && (key != CsvTableKey::Descriptions || a.text("type") == b.text("type"))
            });
            if stable {
                // Only CSV fields changed. Own-spec errors depend on the ID and
                // immutable document alone, so both sides would cancel. Keep
                // column and relation lookups (e.g. a new wing variant) intact.
                left.own = None;
                right.own = None;
                return (left, right);
            }
        }
        (Self::staged(key, before), Self::staged(key, after))
    }

    fn new(
        key: CsvTableKey,
        header: &'a [String],
        document: Option<&'a CsvDocument>,
        data: impl Iterator<
            Item = (
                Option<usize>,
                Option<&'a str>,
                bool,
                Cow<'a, Map<String, Value>>,
            ),
        >,
    ) -> Self {
        let identity = model::csv_table_spec(key).entity_id_field;
        let own = entity_definitions::associated_spec_definition(key).map(|s| s.entity_kind);
        let mut rows: Vec<_> = data
            .enumerate()
            .map(|(index, (source, row_key, comment, cells))| {
                let active = business_id(key, comment, &cells).is_some();
                Row {
                    index,
                    key: row_key,
                    source,
                    active,
                    identity,
                    occurrence: 0,
                    cells,
                }
            })
            .collect();

        // Occurrences distinguish repeated simulator entries and pre-existing invalid duplicates.
        let mut positions = HashMap::<_, Vec<usize>>::new();
        for row in rows.iter().filter(|row| row.active) {
            let kind = (key == CsvTableKey::Descriptions).then(|| row.text("type"));
            positions
                .entry((row.id(), kind))
                .or_default()
                .push(row.index);
        }
        let mut duplicates = positions
            .into_values()
            .filter(|group| group.len() > 1)
            .collect::<Vec<_>>();
        duplicates.sort_by_key(|group| group[0]);
        for group in &duplicates {
            for (occurrence, &index) in group.iter().enumerate() {
                rows[index].occurrence = occurrence;
            }
        }
        let columns = csv::columns(key)
            .iter()
            .filter(|column| column.required || header.iter().any(|key| key == column.key))
            .collect();
        Self {
            key,
            rows,
            document,
            own,
            columns,
            header,
            duplicates,
        }
    }

    pub fn selected<'b>(
        &'b self,
        ids: Option<&HashSet<&str>>,
    ) -> impl Iterator<Item = &'b Row<'a>> {
        self.rows.iter().filter(move |row| row.matches(ids))
    }

    pub fn problems(
        &self,
        context: &CsvValidationContext,
        ids: Option<&HashSet<&str>>,
    ) -> Vec<Problem> {
        let mut issues = Vec::new();
        if self.selected(ids).next().is_none() {
            return issues;
        }
        if self.key != CsvTableKey::SimOpponents {
            for group in &self.duplicates {
                let first = &self.rows[group[0]];
                if !first.matches(ids) {
                    continue;
                }
                let (label, id) = if self.key == CsvTableKey::Descriptions {
                    ("id + type", json!([first.id(), first.text("type")]))
                } else {
                    (first.identity, json!([first.id()]))
                };
                let positions = group
                    .iter()
                    .map(|index| self.rows[*index].number().to_string())
                    .collect::<Vec<_>>()
                    .join("、");
                issues.push(Problem {
                    index: Some(first.index),
                    field: first.identity,
                    severity: "error",
                    code: "csv.identity_duplicate".into(),
                    message: format!(
                        "{label} {id} 重复，共 {} 行，行号：{positions}。",
                        group.len()
                    ),
                    excluded_sources: Vec::new(),
                    related_id: None,
                    count: group.len(),
                });
            }
        }
        for column in csv::columns(self.key) {
            if (column.required_column || column.required)
                && !self.header.iter().any(|key| key == column.key)
            {
                issues.push(Problem {
                    index: None,
                    field: column.key,
                    severity: "error",
                    code: "csv.column_missing".into(),
                    message: format!("表头缺少游戏需要的列 {}。", column.key),
                    related_id: None,
                    count: 1,
                    excluded_sources: Vec::new(),
                });
            }
        }
        let references = References::new(self, context);
        let has_name = self.header.iter().any(|key| key == "name");
        for row in self.selected(ids) {
            let mut checks = Checks {
                row,
                references: &references,
                issues: &mut issues,
            };
            for column in &self.columns {
                checks.column(column);
            }
            if row.text("id").trim() != row.text("id") {
                checks.warning(
                    "id",
                    "identity_whitespace",
                    "ID 开头或结尾有空白。游戏会把这些空白算进 ID。",
                );
            }
            if has_name
                && row.text("name").is_empty()
                && (self.key != CsvTableKey::Ships || row.text("designation").is_empty())
            {
                let message = if self.key == CsvTableKey::Ships {
                    "名称与定位均为空，请确认显示效果。"
                } else {
                    "名称为空，请确认显示效果。"
                };
                checks.warning("name", "name_empty", message);
            }
            let spec = self.own.and_then(|kind| references.entity(kind, row.id()));
            if let Some(kind) = self.own
                && spec.is_none()
            {
                let skill = self.key == CsvTableKey::Skills;
                let explanation = if skill {
                    "保存时请创建或导入关联规格，或检查引用的 Mod。"
                } else {
                    "游戏会警告并跳过此行。补上规格后，这一行才能生效。"
                };
                checks.missing_entity(
                    "id",
                    "spec_missing",
                    skill && context.complete,
                    kind,
                    row.id(),
                    &format!(
                        "规格 {} 在已加载的文件中找不到。{explanation}",
                        json!(row.id())
                    ),
                );
            }
            if self.key == CsvTableKey::Descriptions {
                let kinds = description_kinds(row.text("type"));
                if !kinds.is_empty()
                    && !kinds
                        .iter()
                        .any(|kind| references.entity(*kind, row.id()).is_some())
                {
                    checks.warning(
                        "id",
                        "description_reference",
                        "找不到类型和 ID 都匹配的内容。请检查是否通过 descriptionId 或脚本使用这条描述。",
                    );
                }
            }
            relations::check(self.key, &mut checks, spec);
        }
        issues
    }
}

pub(super) struct Problem {
    pub index: Option<usize>,
    pub field: &'static str,
    pub severity: &'static str,
    pub code: String,
    pub message: String,
    pub count: usize,
    pub related_id: Option<Box<str>>,
    pub excluded_sources: Vec<String>,
}

pub(super) struct Checks<'a, 'b> {
    pub row: &'a Row<'a>,
    pub references: &'a References<'a>,
    issues: &'b mut Vec<Problem>,
}

impl Checks<'_, '_> {
    pub fn problem(
        &mut self,
        field: &'static str,
        code: &str,
        error: bool,
        message: &str,
    ) -> &mut Problem {
        let value = json!(self.row.text(field));
        self.issues.push_mut(Problem {
            index: Some(self.row.index),
            field,
            code: format!("csv.{code}"),
            severity: if error { "error" } else { "warning" },
            message: format!("第 {} 行 / {field} = {value}：{message}", self.row.number()),
            count: 1,
            related_id: None,
            excluded_sources: Vec::new(),
        })
    }

    pub fn missing_entity(
        &mut self,
        field: &'static str,
        code: &str,
        error: bool,
        kind: EntityKind,
        id: &str,
        message: &str,
    ) {
        let context = self.references.data;
        let excluded = context.excluded_specs.get(&entity_key(kind, id));
        let detail = excluded.map(|sources| {
            format!(
                "规格 {} 只在 {} 中找到。提供规格的 Mod 排在当前 Mod 之后，这份规格在这里无法使用。",
                json!(id),
                sources.join("、")
            )
        });
        let problem = self.problem(field, code, error, detail.as_deref().unwrap_or(message));
        if let Some(sources) = excluded {
            problem.excluded_sources.clone_from(sources);
        }
        problem.related_id = Some(id.into());
    }

    pub fn warning(&mut self, field: &'static str, code: &str, message: &str) {
        self.problem(field, code, false, message);
    }

    pub fn reference(&mut self, field: &'static str, source: &'static str) {
        let value = self.row.text(field);
        if !self.references.contains(source, value) {
            let required = !matches!(
                field,
                "upgrade" | "downgrade" | "faction" | "tech/manufacturer"
            ) && !source.starts_with("config:");
            self.problem(
                field,
                "reference_missing",
                required && self.references.data.complete,
                &format!("引用 {} 在已加载的文件中找不到。", json!(value)),
            );
        }
    }

    fn column(&mut self, column: &'static Column<'static>) {
        let key = column.key;
        let value = self.row.text(key);
        if value.is_empty() && !column.required && column.control != "path-image" {
            return;
        }
        match column.check(value) {
            Err(message) => {
                self.problem(key, "value_invalid", true, &format!("{message}。"));
                return;
            }
            Ok(Some(number))
                if column.warning_min.is_some_and(|min| number < min)
                    || column.warning_max.is_some_and(|max| number > max) =>
            {
                self.warning(
                    key,
                    "number_range",
                    &format!("当前值 {value} 超出常用范围，请检查数值和单位。"),
                );
            }
            _ => {}
        }
        let context = self.references.data;
        if column.script && context.classes.get(value) != Some(&true) {
            self.warning(key, "script_missing", &format!("脚本类 {} 在 Java 源码、class 文件和已声明的 JAR 中都找不到。请检查类名和依赖。", json!(value)));
        }
        if column.control == "path-image" {
            if value.is_empty() {
                self.warning(key, "image_empty", "未指定图标。请检查游戏中的显示效果。");
            } else if context.files.get(value) != Some(&true) {
                self.problem(
                    key,
                    "image_missing",
                    context.complete,
                    &format!("图片 {} 在已加载的文件中找不到。", json!(value)),
                );
            }
        }
        if let Some(source) = column.reference_source() {
            self.reference(key, source);
        }
    }
}
