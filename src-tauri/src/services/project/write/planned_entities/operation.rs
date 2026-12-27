use super::invalid;
use crate::domain::{entity_definitions, entity_identity};
use crate::errors::AppResult;
use crate::models::{CsvTableKey, EntityKind};
use crate::services::project::model::ProjectSession;
use crate::services::project::query::external_records;
use crate::services::project::write::entity_write::descriptions::DescriptionRename;
use serde_json::{Map, Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Create,
    Rename,
    Delete,
}

pub(super) struct Operation<'a> {
    pub index: usize,
    pub action: Action,
    pub kind: &'a str,
    pub id: &'a str,
    pub next: &'a str,
    pub fields: Option<&'a Map<String, Value>>,
    pub associated: Option<&'a str>,
    pub keep_filename: bool,
    pub delete_target: Option<bool>,
    pub allow_overwrite: bool,
    pub table: Option<CsvTableKey>,
    pub file: Option<EntityKind>,
}

impl<'a> Operation<'a> {
    pub fn parse(index: usize, input: &'a Value) -> AppResult<Self> {
        let map = input
            .as_object()
            .ok_or_else(|| invalid("Expected a named entity operation"))?;
        let text = |field: &str| {
            map.get(field)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && *value == value.trim())
                .ok_or_else(|| invalid(format!("Expected a non-empty {field}")))
        };
        let flag = |field: &str| {
            map.get(field)
                .map(|value| {
                    value
                        .as_bool()
                        .ok_or_else(|| invalid(format!("Expected a boolean for {field}")))
                })
                .transpose()
        };
        let kind = text("kind")?;
        let table = external_records::csv_kind(kind);
        let file = external_records::file_kind(kind);
        if table.is_none() && file.is_none() && kind != "config" {
            return Err(invalid(format!("Unknown entity kind: {kind}")));
        }
        let action = match text("operation")? {
            "create" => Action::Create,
            "rename" if kind != "config" => Action::Rename,
            "delete" if flag("confirmed")? == Some(true) => Action::Delete,
            "delete" => return Err(invalid("Deletion requires confirmed: true")),
            _ => return Err(invalid("Unsupported entity operation")),
        };
        // Existing, unlinked CSV registrations use their exact physical ID. New
        // identities and file operations must still be portable identifiers.
        let id = if table.is_some() && action != Action::Create && !map.contains_key("associated") {
            map.get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| invalid("Expected a non-empty id"))?
        } else {
            text("id")?
        };
        let indexed = matches!(file, Some(EntityKind::Mission | EntityKind::Faction));
        let can_associate = table
            .and_then(entity_definitions::associated_spec_definition)
            .is_some();
        for key in map.keys() {
            let allowed = match key.as_str() {
                "operation" | "kind" | "id" => true,
                "value" => action == Action::Create,
                "nextId" => action == Action::Rename,
                "keepFilename" => {
                    action == Action::Rename && file.is_some() && file != Some(EntityKind::Mission)
                }
                "confirmed" => action == Action::Delete,
                "deleteTarget" => action == Action::Delete && indexed,
                "associated" => can_associate,
                "allowOverwrite" => action != Action::Delete,
                _ => false,
            };
            if !allowed {
                return Err(invalid(format!("Unexpected option: {key}")));
            }
        }
        let delete_target = flag("deleteTarget")?;
        if indexed && action == Action::Delete && delete_target.is_none() {
            return Err(invalid("Choose deleteTarget for indexed entity deletion"));
        }
        let associated = if map.contains_key("associated") {
            let mode = text("associated")?;
            if !matches!(
                (action, mode),
                (Action::Delete, "delete")
                    | (Action::Create | Action::Rename, "read" | "overwrite")
            ) {
                return Err(invalid("Unsupported associated file operation"));
            }
            Some(mode)
        } else {
            None
        };
        let fields = if action == Action::Create {
            Some(
                map.get("value")
                    .and_then(Value::as_object)
                    .ok_or_else(|| invalid("Entity creation requires a value object"))?,
            )
        } else {
            None
        };
        let next = if action == Action::Rename {
            let next = text("nextId")?;
            if next == id {
                return Err(invalid("Unchanged identity"));
            }
            next
        } else {
            id
        };
        if file.is_some() || associated.is_some() {
            entity_identity::validate_entity_id(id, "Invalid entity ID")?;
        }
        if action != Action::Delete && (table.is_some() || file.is_some()) {
            entity_identity::validate_entity_id(next, "Invalid new entity ID")?;
        }
        Ok(Self {
            index,
            action,
            kind,
            id,
            next,
            fields,
            associated,
            table,
            file,
            delete_target,
            keep_filename: flag("keepFilename")?.unwrap_or_default(),
            allow_overwrite: flag("allowOverwrite")?.unwrap_or_default(),
        })
    }

    pub fn review(&self, path: &str, old: &str) -> Value {
        let mut review = json!({
            "operation": match self.action {
                Action::Create => "create",
                Action::Rename => "rename",
                Action::Delete => "delete",
            },
            "kind":self.kind, "id":self.id, "path":path,
            "before": (self.action != Action::Create).then_some(self.id),
            "after": (self.action != Action::Delete).then_some(self.next)
        });
        if self.action == Action::Rename {
            review["oldPath"] = json!(old);
        }
        if let Some(mode) = self.associated {
            review["associated"] = json!(mode);
        }
        if let Some(delete_target) = self.delete_target {
            review["deleteTarget"] = json!(delete_target);
        }
        if self.keep_filename {
            review["keepFilename"] = json!(true);
        }
        review
    }

    pub fn review_sources(
        &self,
        session: &mut ProjectSession,
        review: &mut Value,
        kind: &str,
        description_type: Option<&str>,
    ) -> AppResult<()> {
        let records =
            external_records::overwritten_sources(session, kind, self.next, description_type)?;
        if records.is_empty() {
            return Ok(());
        }
        for record in &records {
            self.overwrite(
                review,
                record["source"]["path"]
                    .as_str()
                    .expect("physical source path"),
            )?;
        }
        review
            .as_object_mut()
            .expect("review")
            .entry("overwrittenRecords")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("overwritten records")
            .extend(records);
        Ok(())
    }

    pub fn review_description(
        &self,
        session: &mut ProjectSession,
        review: &mut Value,
        rename: &DescriptionRename,
    ) -> AppResult<()> {
        self.review_sources(
            session,
            review,
            "description",
            Some(rename.description_type),
        )?;
        review["descriptionRename"] = json!({"type":rename.description_type,"before":rename.previous_id,"after":rename.next_id});
        Ok(())
    }

    pub fn overwrite(&self, review: &mut Value, path: &str) -> AppResult<()> {
        if !self.allow_overwrite {
            return Err(invalid(format!(
                "Overwriting {path} requires allowOverwrite: true"
            )));
        }
        review["allowOverwrite"] = json!(true);
        let paths = review
            .as_object_mut()
            .expect("review")
            .entry("overwrites")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("overwrite paths");
        if !paths.iter().any(|entry| entry == path) {
            paths.push(json!(path));
        }
        Ok(())
    }
}
