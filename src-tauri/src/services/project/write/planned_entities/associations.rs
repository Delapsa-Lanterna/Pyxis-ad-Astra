use super::{Action, Batch, Operation, invalid};
use crate::domain::entity_construction;
use crate::errors::AppResult;
use crate::io;
use crate::models::{
    AssociatedSpecChange, AssociatedSpecCreateParams, AssociatedSpecMode, AssociatedSpecResolution,
    AssociatedSpecWrite, CsvTableKey, EntityTargetState, ResourceSource,
};
use crate::services::project::query::external_records;
use crate::services::project::write::entity_write::associated_spec_preparation;
use serde_json::{Map, Value, json};
use std::path::Path;

pub(super) fn change(
    table: CsvTableKey,
    op: &Operation<'_>,
    row: &Map<String, Value>,
) -> AppResult<AssociatedSpecChange> {
    let id = op.next.to_owned();
    if op.action == Action::Delete {
        return Ok(AssociatedSpecChange::Delete { id });
    }
    let create = match table {
        CsvTableKey::Ships => {
            let hull_name = row
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&id)
                .to_owned();
            AssociatedSpecCreateParams::Ship { id, hull_name }
        }
        CsvTableKey::Weapons => AssociatedSpecCreateParams::Weapon {
            id,
            spec_class: entity_construction::infer_weapon_spec_class(row),
        },
        CsvTableKey::ShipSystems => AssociatedSpecCreateParams::System { id },
        CsvTableKey::Skills => AssociatedSpecCreateParams::Skill { id },
        _ => return Err(invalid("This CSV table has no associated specification")),
    };
    Ok(if op.action == Action::Rename {
        AssociatedSpecChange::Rename {
            previous_id: op.id.into(),
            create,
        }
    } else {
        AssociatedSpecChange::Create { create }
    })
}

impl Batch {
    pub(super) fn prepare_associations(
        &mut self,
        table: CsvTableKey,
        requests: Vec<(&Operation<'_>, AssociatedSpecChange)>,
    ) -> AppResult<Vec<AssociatedSpecWrite>> {
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        let (operations, changes): (Vec<_>, Vec<_>) = requests.into_iter().unzip();
        let sources = associated_spec_preparation::prepare_csv_associated_specs_in(
            &mut self.session,
            table,
            &changes,
        )?;
        let mut result = Vec::with_capacity(sources.len());
        for ((op, change), source) in operations.into_iter().zip(changes).zip(sources) {
            io::verify_versions(&self.session.manifest.mod_root, &source.base_versions)?;
            let target = source.target;
            let kind = target.kind;
            let name = external_records::record_kinds()
                .find(|name| external_records::file_kind(name) == Some(kind))
                .expect("registered file kind");
            if target.state == EntityTargetState::Existing {
                self.targets.get(&mut self.session, name, op.id)?;
            }
            if op.action != Action::Create && target.state == EntityTargetState::Existing {
                let mut review = self.review[op.index].take();
                self.remove_spec(kind, op.id, &mut review)?;
                self.review[op.index] = review;
            }
            if op.action == Action::Delete {
                if target.state != EntityTargetState::Existing {
                    return Err(invalid(
                        "Associated deletion requires a local specification",
                    ));
                }
                self.review[op.index]["associatedPath"] = json!(target.write.rel_path);
                result.push(AssociatedSpecWrite {
                    change,
                    target,
                    resolution: None,
                });
                continue;
            }
            let destination = source.destination;
            let path = &destination.location.rel_path;
            let exists = destination.version.fingerprint.is_some();
            let original = source
                .original
                .as_ref()
                .filter(|file| file.version.fingerprint.is_some());
            let same = original.is_some_and(|file| {
                io::same_physical_path(
                    Path::new(&file.location.path),
                    Path::new(&destination.location.path),
                )
            });
            if original.is_some_and(|file| file.problem.is_some())
                || exists && destination.problem.is_some() && !same
            {
                return Err(invalid(
                    "Associated source is unreadable or has the wrong identity",
                ));
            }
            let read = op.associated == Some("read");
            if read && (!exists || destination.problem.is_some()) {
                return Err(invalid("Reading requires a matching local associated file"));
            }
            if exists && !same && op.action == Action::Rename {
                self.targets.get(&mut self.session, name, op.next)?;
            }
            let inherited = if read {
                None
            } else {
                self.available_path(kind, op.next)?
            };
            let layers = self.targets.composition(&self.session, path)?;
            let review = &mut self.review[op.index];
            review["associatedPath"] = json!(path);
            if let Some(inherited) = inherited {
                op.overwrite(review, &inherited)?;
                op.review_sources(&mut self.session, review, name, None)?;
            }
            if !read && !same && (exists || !layers.layers.is_empty()) {
                op.overwrite(review, path)?;
            }
            if let Some(file) = original {
                review["associatedOriginal"] = json!(file.location.rel_path);
                review["associatedSource"] = json!(file.location.source);
                // Selecting another existing file also removes the previous local file.
                if exists && !same && file.location.source == ResourceSource::Mod {
                    op.overwrite(review, &file.location.rel_path)?;
                }
            } else if read {
                review["associatedSource"] = json!(destination.location.source);
            } else {
                review["associatedSource"] = json!("template");
            }
            result.push(AssociatedSpecWrite {
                change,
                target,
                resolution: Some(AssociatedSpecResolution {
                    mode: if read {
                        AssociatedSpecMode::Read
                    } else {
                        AssociatedSpecMode::Overwrite
                    },
                    original: source.original,
                    destination,
                }),
            });
        }
        Ok(result)
    }
}
