use super::{Access, CONTINUATION_BYTES, Capability, Operation};
use crate::services;
use crate::services::{RecordStorage, misc_config};
use serde_json::{Value, json};

pub(super) fn object(properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({"type":"object","required":required,"additionalProperties":false});
    schema["properties"] = properties;
    schema
}

fn kinds(storage: &[RecordStorage]) -> Value {
    json!({"type":"string","enum":services::records_in(storage).collect::<Vec<_>>()})
}

fn nonempty() -> Value {
    json!({"type":"string","minLength":1})
}

fn nonblank() -> Value {
    json!({"type":"string","pattern":r"\S"})
}

fn trimmed() -> Value {
    json!({"type":"string","pattern":r"^\S(?:[\s\S]*\S)?$"})
}

fn filters() -> Value {
    let filter = |operators: &[&str], value: Value| {
        object(
            json!({"field":nonblank(),"operator":{"type":"string","enum":operators},"value":value}),
            &["field", "operator", "value"],
        )
    };
    let number = json!({"type":["number","string"],"pattern":r"^\s*[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xX](?:[a-fA-F0-9]+(?:\.[a-fA-F0-9]*)?|\.[a-fA-F0-9]+)[pP][+-]?[0-9]+)[fFdD]?\s*$"});
    json!({"oneOf":[
        filter(&["eq","ne"],json!({})),
        filter(&["contains"],json!({"type":"string"})),
        filter(&["gt","gte","lt","lte"],number)
    ]})
}

fn variant_input() -> Value {
    let map = json!({"type":"object","additionalProperties":{"type":"string"}});
    let group = json!({"type":"object","properties":{"weapons":map},"required":["weapons"]});
    let mut fields = json!({
        "variantId":nonblank(),"hullId":nonblank(),
        "modules":{"oneOf":[map,{"type":"array","items":{"type":"object","minProperties":1,"maxProperties":1,"additionalProperties":{"type":"string"}}}]},
        "weaponGroups":{"type":"array","items":group}
    });
    for key in ["wings", "hullMods", "permaMods", "sMods", "sModdedBuiltIns"] {
        fields[key] = json!({"type":"array","items":{"type":"string"}});
    }
    let variant = json!({"type":"object","properties":fields,"required":["variantId","hullId"]});
    object(json!({"id":nonblank(),"variant":variant}), &["id"])
}

fn pointer() -> Value {
    json!({"type":"string","pattern":r"^(?:/(?:[^~/]|~[01])*)+$","description":"Non-root JSON Pointer"})
}

fn field_operations(config: &Value, scalar: &Value) -> Vec<Value> {
    let required = ["operation", "kind", "id", "field", "value"];
    let operation = json!({"type":"string","const":"set_field"});
    let csv = object(
        json!({
            "operation":operation,"kind":kinds(&[RecordStorage::Table,RecordStorage::LinkedTable]),"id":nonempty(),
            "field":{"type":"string","minLength":1,"description":"CSV column name"},
            "expected":scalar,"value":scalar
        }),
        &["operation", "kind", "id", "field", "value", "expected"],
    );
    let json_field = |kind: Value, id: &Value, field: &Value| {
        let mut edit = object(
            json!({
                "operation":operation,"kind":kind,"id":id,"field":field,
                "expected":{},"value":{},"expectedMissing":{"type":"boolean"},"allowReplace":{"type":"boolean"}
            }),
            &required,
        );
        // null is an existing value. A missing key requires a separate, explicit assertion.
        edit["oneOf"] = json!([
            {"required":["expected"]},
            {"required":["expectedMissing"],"properties":{"expectedMissing":{"const":true}}}
        ]);
        edit
    };
    let pointer = pointer();
    let mission =
        json!({"type":"string","pattern":r"^/(?:descriptor(?:/(?:[^~/]|~[01])*)+|text/content)$"});
    let mut info = pointer.clone();
    info["not"] = json!({"pattern":"^/(?:id|replace)(?:/|$)"});
    vec![
        csv,
        json_field(
            kinds(&[RecordStorage::File, RecordStorage::IndexedFile]),
            &trimmed(),
            &pointer,
        ),
        json_field(kinds(&[RecordStorage::Mission]), &trimmed(), &mission),
        json_field(
            json!({"const":"modInfo","type":"string"}),
            &trimmed(),
            &info,
        ),
        json_field(json!({"const":"config","type":"string"}), config, &pointer),
    ]
}

fn entity_operations() -> Vec<Value> {
    let flag = json!({"type":"boolean"});
    let config = json!({"type":"string","enum":misc_config::configuration_kinds()});
    let scalar = json!({"type":["string","number","boolean"]});
    let mut operations = field_operations(&config, &scalar);
    let identifier = json!({"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]*$"});
    let document = json!({"type":"object"});
    let row = json!({"type":"object","additionalProperties":scalar});
    let mission = object(
        json!({
            "list":{"type":"object","additionalProperties":{"type":"string"}},
            "descriptor":document,
            "text":object(json!({"content":{"type":"string"}}),&["content"])
        }),
        &["descriptor", "text"],
    );
    let create = |kind: &Value, id: &Value, value: &Value| {
        object(
            json!({
                "operation":{"type":"string","const":"create"},"kind":kind,"id":id,
                "value":value,"allowOverwrite":flag
            }),
            &["operation", "kind", "id", "value"],
        )
    };
    let delete = |kind: &Value, id: &Value| {
        object(
            json!({
                "operation":{"type":"string","const":"delete"},"kind":kind,"id":id,
                "confirmed":{"type":"boolean","const":true}
            }),
            &["operation", "kind", "id", "confirmed"],
        )
    };
    let config_kind = json!({"type":"string","const":"config"});
    operations.push(create(&config_kind, &config, &document));
    operations.push(delete(&config_kind, &config));
    // Each branch is closed so that options for another storage type cannot leak into it.
    for storage in [
        RecordStorage::Table,
        RecordStorage::LinkedTable,
        RecordStorage::File,
        RecordStorage::IndexedFile,
        RecordStorage::Mission,
    ] {
        let kind = kinds(&[storage]);
        let (value, id) = match storage {
            RecordStorage::Table | RecordStorage::LinkedTable => (&row, nonempty()),
            RecordStorage::Mission => (&mission, identifier.clone()),
            RecordStorage::File | RecordStorage::IndexedFile => (&document, identifier.clone()),
        };
        let mut creation = create(&kind, &identifier, value);
        let mut removal = delete(&kind, &id);
        let mut rename = object(
            json!({
                "operation":{"type":"string","const":"rename"},"kind":kind,"id":id,
                "nextId":identifier,"allowOverwrite":flag
            }),
            &["operation", "kind", "id", "nextId"],
        );
        if storage == RecordStorage::LinkedTable {
            let associated = json!({"type":"string","enum":["read","overwrite"]});
            creation["properties"]["associated"] = associated.clone();
            rename["properties"]["associated"] = associated;
            removal["properties"]["associated"] = json!({"type":"string","const":"delete"});
            for operation in [&mut rename, &mut removal] {
                operation["if"] = json!({"required":["associated"]});
                operation["then"] = json!({"properties":{"id":identifier}});
            }
        }
        if matches!(storage, RecordStorage::File | RecordStorage::IndexedFile) {
            rename["properties"]["keepFilename"] = flag.clone();
        }
        if matches!(storage, RecordStorage::Mission | RecordStorage::IndexedFile) {
            removal["properties"]["deleteTarget"] = flag.clone();
            removal["required"] = json!(["operation", "kind", "id", "confirmed", "deleteTarget"]);
        }
        operations.extend([creation, rename, removal]);
    }
    operations
}

pub(super) fn entries(persistent: bool) -> Vec<Capability> {
    let text = nonempty();
    let names = json!({"type":"array","items":nonblank(),"uniqueItems":true,"minItems":1});
    let source = json!({"type":"string","minLength":1,"description":"effective (default), local, core, all, or reference:<Mod ID>"});
    let kinds = services::record_kinds().collect::<Vec<_>>();
    let cursor = json!({"type":"string","pattern":"^[1-9][0-9]*[.][a-f0-9]{64}$","description":format!("Pass nextCursor with the same query (at most {CONTINUATION_BYTES} compact UTF-8 bytes without cursor). If a page returns chunk, concatenate chunk.text up to totalBytes before parsing it as JSON.")});
    let base = json!({"kind":{"type":"string","enum":kinds},"fields":names,"source":source,"cursor":cursor});
    let mut search = base.clone();
    search["filter"] = filters();
    search["sort"] = object(
        json!({"field":nonblank(),"direction":{"enum":["asc","desc"]}}),
        &["field", "direction"],
    );
    search["limit"] = json!({"type":"integer","minimum":1,"maximum":500,"default":50});
    search["stats"] = names.clone();
    let mut get = base.clone();
    let ids = json!({"type":"array","items":text,"uniqueItems":true,"minItems":1});
    get["ids"] = ids.clone();
    get["ids"]["maxItems"] = json!(500);
    let mut compare = base;
    let side = object(json!({"id":text,"source":source}), &["id"]);
    compare["left"] = side.clone();
    compare["right"] = side;
    let read = |name, description, operation, schema| Capability {
        name,
        description,
        operation,
        schema,
        access: Access::Read,
    };
    let limit = json!({"type":"integer","minimum":1,"maximum":500,"default":100});
    let location = json!({"type":"string","minLength":1,"not":{"const":"all"},"description":"effective (default), local, core, or reference:<Mod ID>"});
    let kind = json!({"type":"string","enum":kinds});
    let variant = variant_input();
    let mut evaluate = variant.clone();
    evaluate["properties"]["cursor"] = cursor.clone();
    let mut validation = object(json!({"kind":kind,"ids":ids,"cursor":cursor}), &[]);
    validation["if"] = json!({"required":["ids"]});
    validation["then"] = json!({"required":["kind"]});
    let digest = json!({"type":"string","pattern":"^[0-9a-f]{64}$"});
    let confirm = json!({"type":"boolean","const":true});
    let flag = json!({"type":"boolean"});
    let plain = json!({"type":"string"});
    let bound = json!({"type":"integer","minimum":0});
    let line = json!({"type":"integer","minimum":1});
    let encoding = json!({"enum":["utf-8","gbk","gb18030","windows-1252"]});
    let edit = object(
        json!({"start":bound,"end":bound,"expected":plain,"text":plain}),
        &["start", "end", "expected", "text"],
    );
    let mut types = entity_operations();
    types.extend([
        object(json!({"operation":{"const":"text_edit"},"path":text,"version":digest,
            "edits":{"type":"array","minItems":1,"maxItems":2500,"items":edit,"description":"Non-overlapping UTF-16 ranges in the original file, with the exact expected text."}}),&["operation","path","version","edits"]),
        object(json!({"operation":{"const":"text_replace"},"path":text,"version":digest,"find":text,"replace":plain,"count":{"type":"integer","minimum":1,"maximum":2500},"confirm":confirm}),&["operation","path","version","find","replace","count","confirm"]),
        object(json!({"operation":{"const":"text_transcode"},"path":text,"version":digest,"encoding":{"enum":["gbk","gb18030","windows-1252"]},"confirm":confirm}),&["operation","path","version","encoding","confirm"]),
        object(json!({"operation":{"const":"file_create"},"path":text,"text":plain,"confirm":confirm}),&["operation","path","text","confirm"]),
        object(json!({"operation":{"const":"file_move"},"path":text,"target":text,"version":digest,"confirm":confirm}),&["operation","path","target","version","confirm"]),
        object(json!({"operation":{"const":"file_delete"},"path":text,"version":digest,"confirm":confirm}),&["operation","path","version","confirm"]),
    ]);
    let mut operations =
        json!({"type":"array","minItems":1,"maxItems":5000,"items":{"oneOf":types}});
    operations["description"] = json!(format!(
        "At most {CONTINUATION_BYTES} compact UTF-8 bytes including array delimiters. Long file and member paths can reduce the limit. Check budget.maxOperationsBytes on the review."
    ));
    let mut config_kinds = json!(misc_config::configuration_kinds());
    config_kinds
        .as_array_mut()
        .expect("registered configuration kinds")
        .push(json!("modInfo"));
    let mut configuration = object(
        json!({"kind":{"type":"string","enum":config_kinds},"pointer":pointer(),"cursor":cursor}),
        &[],
    );
    configuration["if"] = json!({"required":["pointer"]});
    configuration["then"] = json!({"required":["kind"]});
    let proposal = |fields: Value, required: &[&str]| {
        let mut schema = object(fields, required);
        schema["properties"]["operations"] = operations.clone();
        if !persistent {
            schema["required"]
                .as_array_mut()
                .expect("required names")
                .push(json!("operations"));
        }
        schema
    };
    let hash = json!({"type":["string","null"],"pattern":"^[a-fA-F0-9]{64}$"});
    let files = json!({"type":"array","minItems":1,"maxItems":40000,"items":object(json!({
        "path":text,"oldPath":text,"directory":flag,"beforeHash":hash,"afterHash":hash
    }),&["path","beforeHash","afterHash"])});
    let mut text_search = object(
        json!({"query":text,"directory":text,"paths":names,"offset":bound,"limit":limit}),
        &["query"],
    );
    text_search["not"] = json!({"required":["paths","directory"]});
    let mut recovery = object(
        json!({
            "offset":bound,
            "limit":{"type":"integer","minimum":1,"maximum":200,"default":100},
            "reviewId":digest
        }),
        &[],
    );
    recovery["if"] = json!({"required":["offset"],"properties":{"offset":{"minimum":1}}});
    recovery["then"] = json!({"required":["reviewId"]});
    vec![
        read(
            "file_list",
            "List authorized files and folders in this project.",
            Operation::List,
            object(
                json!({"directory":text,"recursive":flag,"offset":bound,"limit":limit}),
                &[],
            ),
        ),
        read(
            "file_read",
            "Read saved text with a full-file SHA-256 digest, original line endings and UTF-16 offsets.",
            Operation::ReadFile,
            object(
                json!({"path":text,"startLine":line,"endLine":line,"encoding":encoding}),
                &["path"],
            ),
        ),
        read(
            "text_search",
            "Search saved text for a literal. Choose either a directory or an explicit file list.",
            Operation::TextSearch,
            text_search,
        ),
        Capability {
            name: "change_plan",
            description: "Review local changes. Pass expected values for each field. No file is written.",
            operation: Operation::Plan,
            access: Access::Propose,
            schema: object(json!({"operations":operations}), &["operations"]),
        },
        Capability {
            name: "change_inspect",
            description: "Read the original or proposed bytes of a reviewed file before committing. Use files[].path and the original operations outside the same MCP session. For directories, list entries first, then select a member. Continue at nextOffset.",
            operation: Operation::PlanDetail,
            access: Access::Propose,
            schema: proposal(
                json!({"planId":digest,"path":text,"side":{"enum":["before","after"]},"member":text,
                    "offset":{"type":"integer","minimum":0,"description":"Byte offset, or a directory entry index."},
                    "limit":{"type":"integer","minimum":4,"maximum":65536,"description":"Bytes per file page or entries per directory page (capped at 100)."}
                }),
                &["planId", "path", "side"],
            ),
        },
        Capability {
            name: "change_apply",
            description: "Recheck and publish a reviewed plan once. Include the original operations for plans from another process.",
            operation: Operation::Apply,
            access: Access::Apply,
            schema: proposal(json!({"planId":digest}), &["planId"]),
        },
        read(
            "change_verify",
            "Read the reviewed files from disk and check their actual SHA-256 digests.",
            Operation::Verify,
            object(json!({"files":files}), &["files"]),
        ),
        read(
            "recovery_status",
            "Check an interrupted write against current files. If pending, review every page using nextOffset as offset with the same reviewId. Mod-relative originalPath and stagedPath identify retained originals and staged contents. A damaged record requires independent file checks. Unsupported versions require a compatible executable. Use standalone mode if the Mod cannot open.",
            Operation::RecoveryStatus,
            recovery,
        ),
        Capability {
            name: "recovery_acknowledge",
            description: "Acknowledge the reviewed state and allow new writes. Pass the latest reviewId from recovery_status with confirm=true. Only the private interruption record is cleared. Project files and staged contents stay in place. Review any follow-up changes separately.",
            operation: Operation::RecoveryAcknowledge,
            access: Access::Apply,
            schema: object(
                json!({"reviewId":digest,"confirm":confirm}),
                &["reviewId", "confirm"],
            ),
        },
        read(
            "variant_evaluate",
            "Inspect a saved variant or complete preview using static costs. Hull mod scripts can change the in-game cost.",
            Operation::Evaluate,
            evaluate,
        ),
        read(
            "variant_compare",
            "Compare two static loadouts using the same sources. Script effects and combat simulation are excluded.",
            Operation::CompareVariants,
            object(
                json!({"left":variant,"right":variant,"cursor":cursor}),
                &["left", "right"],
            ),
        ),
        read(
            "schema_describe",
            "Inspect real table columns or file fields, types and constraints without opening a Mod.",
            Operation::Schema,
            object(json!({"kind":kind}), &["kind"]),
        ),
        read(
            "validate",
            "Validate local records and composed files using the editor's schema and enabled sources.",
            Operation::Validate,
            validation,
        ),
        read(
            "source_explain",
            "Explain each source of a physical CSV column or composed JSON field.",
            Operation::Source,
            object(
                json!({"kind":kind,"id":text,"field":nonblank(),"cursor":cursor}),
                &["kind", "id", "field"],
            ),
        ),
        read(
            "references_find",
            "Find physical uses and dependencies. Dynamic script references are outside this scan.",
            Operation::References,
            object(
                json!({"kind":kind,"id":text,"source":location,"direction":{"enum":["incoming","outgoing","both"]},"limit":limit,"cursor":cursor}),
                &["kind", "id"],
            ),
        ),
        read(
            "references_impact",
            "Trace reverse dependencies by shortest distance.",
            Operation::Impact,
            object(
                json!({"kind":kind,"id":text,"source":location,"depth":{"type":"integer","minimum":1,"maximum":8},"limit":limit,"cursor":cursor}),
                &["kind", "id"],
            ),
        ),
        read(
            "config_inspect",
            "List registered configuration files or inspect the local and effective values, layers, schema and diagnostics. Use a non-root JSON Pointer to select a field.",
            Operation::Config,
            configuration,
        ),
        read(
            "asset_inspect",
            "Inspect a project-relative image and its source. Set includeContent to request original bytes as base64 (up to 1 MiB).",
            Operation::Asset,
            object(
                json!({"path":text,"source":location,"includeContent":flag}),
                &["path"],
            ),
        ),
        read(
            "asset_references",
            "List authored image references within the granted sources.",
            Operation::AssetReferences,
            object(
                json!({"path":text,"source":location,"limit":limit,"cursor":cursor}),
                &["path"],
            ),
        ),
        read(
            "project_inspect",
            "Inspect the granted Mod, its enabled sources, record kinds and access.",
            Operation::Inspect,
            object(json!({}), &[]),
        ),
        read(
            "entity_search",
            "Filter and page indexed records in source order. CSV strings and duplicate rows are preserved. Each source indexes the first variant or skin per ID.",
            Operation::Search,
            object(search, &["kind", "fields"]),
        ),
        read(
            "entity_get",
            "Read named fields for specific IDs, including physical source paths.",
            Operation::Get,
            object(get, &["kind", "fields", "ids"]),
        ),
        read(
            "entity_compare",
            "Compare selected physical fields across two entities or source layers.",
            Operation::Compare,
            object(compare, &["kind", "fields", "left", "right"]),
        ),
    ]
}
