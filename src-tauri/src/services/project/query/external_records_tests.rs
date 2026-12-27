use super::page;
use super::{compare_records, csv_kind, file_kind, get_records, record_kinds, search_records};
use crate::domain::entity_definitions::ENTITY_SPEC_DEFINITIONS;
use crate::errors::AppResult;
use crate::models::{InvalidatedResourceScope, ResourceSource};
use crate::services::project::model::{self, MISSION_LIST_REL_PATH};
use crate::services::project::query::csv_validation::records;
use crate::services::project::query::relations::ReferenceIndex;
use crate::services::project::query::{relations, variant_evaluation};
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::sources::core;
use crate::services::project::test_support::project_workspace;
use crate::services::project::{self, PerformanceTrace};
use crate::services::project_sync::release_project_session;
use crate::test_support::{self, work_counts};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::slice;
use std::thread;

const WEAPONS: &str = "data/weapons/weapon_data.csv";

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn open(root: &Path, game: Option<&Path>) -> String {
    project::open_project_session_traced(root, game, &mut PerformanceTrace::new("external.query"))
        .unwrap()
        .session_id
}

#[test]
fn field_identity_is_the_original_csv_id() {
    let work = project_workspace("external_raw_identity");
    write(&work, WEAPONS, "name,id,OPs\nA,probe,4\nB, probe ,9\n");
    let session = open(&work, None);
    let result = get_records(
        &session,
        &json!({"kind":"weapon","ids":[" probe "],"fields":["OPs"]}),
    );
    release_project_session(&session).unwrap();
    let records = result.unwrap()["records"].clone();
    assert_eq!(records[0]["id"], " probe ");
    assert_eq!(records[0]["fields"]["OPs"], "9");
    work.close().unwrap();
}

#[test]
fn advertised_kinds_distinguish_registrations_from_their_specs() {
    assert_eq!(
        record_kinds()
            .filter(|name| file_kind(name).is_some())
            .count(),
        9
    );
    assert_eq!(
        record_kinds()
            .filter(|name| csv_kind(name).is_some())
            .count(),
        15
    );
    let kinds = record_kinds().collect::<Vec<_>>();
    assert_eq!(
        kinds,
        [
            "ship",
            "weapon",
            "wing",
            "hullmod",
            "system",
            "industry",
            "skill",
            "ability",
            "commodity",
            "specialItem",
            "submarket",
            "marketCondition",
            "corvusSpawnpoint",
            "simOpponent",
            "description",
            "shipSpec",
            "weaponSpec",
            "systemSpec",
            "skillSpec",
            "projectile",
            "variant",
            "skin",
            "faction",
            "mission"
        ]
    );
}

#[test]
fn each_physical_kind_uses_the_registered_path_and_identity() {
    let work = project_workspace("external_all_kinds");
    let tables = [
        "ship",
        "weapon",
        "wing",
        "hullmod",
        "system",
        "industry",
        "skill",
        "ability",
        "commodity",
        "specialItem",
        "submarket",
        "marketCondition",
        "corvusSpawnpoint",
        "simOpponent",
        "description",
    ];
    let files = [
        "shipSpec",
        "weaponSpec",
        "projectile",
        "systemSpec",
        "skillSpec",
        "faction",
        "variant",
        "skin",
    ];
    assert_eq!(tables.len(), model::csv_table_specs().len());
    assert_eq!(files.len(), ENTITY_SPEC_DEFINITIONS.len());
    let mut cases = vec![("mission", MISSION_LIST_REL_PATH.to_string())];
    write(
        &work,
        MISSION_LIST_REL_PATH,
        "mission,name\n#skip,Skip\nunit,Sample\n",
    );
    for (kind, table) in tables.into_iter().zip(model::csv_table_specs()) {
        let header = table.entity_id_field;
        write(
            &work,
            table.rel_path,
            &format!("{header},name\nunit,Sample\n"),
        );
        cases.push((kind, table.rel_path.into()));
    }
    for (kind, spec) in files.into_iter().zip(ENTITY_SPEC_DEFINITIONS) {
        let mut data = json!({"hullId":"unit","name":"Sample"});
        data[spec.id_field] = json!("unit");
        let path = spec.default_rel_path("unit");
        write(&work, &path, &data.to_string());
        cases.push((kind, path));
    }
    let session = open(&work, None);
    for (kind, path) in cases {
        let input = json!({"kind":kind,"fields":["id","name"],"source":"local","ids":["unit"]});
        let result = get_records(&session, &input).unwrap();
        assert_eq!(result["records"][0]["source"]["path"], path, "{kind}");
        assert_eq!(
            result["records"][0]["fields"],
            json!({"id":"unit","name":"Sample"}),
            "{kind}"
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn requests_reject_unknown_fields_and_invalid_bounds_before_access() {
    assert_eq!(
        search_records("unknown", &json!(["weapon"]))
            .unwrap_err()
            .code(),
        "entity.invalid_request"
    );
    let base = json!({"kind":"weapon","fields":["id"]});
    for options in [
        json!({"kind":"arbitrary"}),
        json!({"path":"../outside"}),
        json!({"fields":[]}),
        json!({"fields":["id","id"]}),
        json!({"fields":[" "]}),
        json!({"source":null}),
        json!({"limit":null}),
        json!({"limit":0}),
        json!({"limit":501}),
        json!({"cursor":null}),
        json!({"cursor":"invalid"}),
        json!({"stats":[]}),
        json!({"stats":["id","id"]}),
        json!({"sort":{"field":"id","direction":"sideways"}}),
        json!({"sort":["id","asc"]}),
        json!({"sort":{"field":"id","direction":"asc","extra":1}}),
        json!({"filter":{"field":"name","operator":"contains","value":4}}),
        json!({"filter":{"field":"name","operator":"like","value":"x"}}),
        json!({"filter":{"field":"id","operator":"eq","value":"x","extra":1}}),
    ] {
        let mut request = base.clone();
        request
            .as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        assert_eq!(
            search_records("unknown", &request).unwrap_err().code(),
            "entity.invalid_request",
            "{request}"
        );
    }
    for ids in [json!([]), json!([""]), json!(["x", "x"]), json!([false])] {
        let input = json!({"kind":"weapon","fields":["id"],"ids":ids});
        assert_eq!(
            get_records("unknown", &input).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    for left in [json!({"id":"x","extra":1}), json!({"id":"x","source":null})] {
        let input = json!({"kind":"weapon","fields":["id"],"left":left,"right":{"id":"y"}});
        assert_eq!(
            compare_records("unknown", &input).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    let ids = (0..501).map(|n| n.to_string()).collect::<Vec<_>>();
    let input = json!({"kind":"weapon","fields":["id"],"ids":ids});
    assert_eq!(
        get_records("unknown", &input).unwrap_err().code(),
        "entity.invalid_request"
    );
}

#[test]
fn default_and_maximum_pages_preserve_source_order_and_validate_offsets() {
    let work = project_workspace("external_limits");
    let mut csv = String::from("id,name\n");
    for index in 0..501 {
        csv.push_str(&format!("unit_{index},Sample\n"));
    }
    write(&work, WEAPONS, &csv);
    let session = open(&work, None);
    let mut input = json!({"kind":"weapon","fields":["id"]});
    let first = search_records(&session, &input).unwrap();
    assert_eq!(first["rows"].as_array().unwrap().len(), 50);
    assert_eq!(first["total"], 501);
    input["limit"] = json!(500);
    let page = search_records(&session, &input).unwrap();
    assert_eq!(page["rows"].as_array().unwrap().len(), 500);
    let mut continuation =
        json!({"limit":500,"fields":["id"],"kind":"weapon","cursor":page["nextCursor"]});
    let end = search_records(&session, &continuation).unwrap();
    assert_eq!(end["rows"], json!([["unit_500"]]));
    let cursor = page["nextCursor"].as_str().unwrap();
    continuation["cursor"] = json!(cursor.replacen("500.", "499.", 1));
    assert_eq!(
        search_records(&session, &continuation).unwrap_err().code(),
        "entity.stale_cursor"
    );
    input["source"] = json!("core");
    assert_eq!(
        search_records(&session, &input).unwrap_err().code(),
        "entity.source_unavailable"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn search_orders_numeric_cells_and_binds_pages_to_the_snapshot() {
    let work = project_workspace("external_pages");
    let csv = "id,name,range,OPs\n#ignored,Skip,1600,12\nshort,No\nempty,Empty,,\nedge,Near,750,4\na,远程,900,5\nb,远程,1200,10\nc,近程,900,6\n";
    write(&work, WEAPONS, csv);
    let session = open(&work, None);
    let input = json!({"kind":"weapon","fields":["id","range"],"limit":2,
        "filter":{"field":"range","operator":"gt","value":750},
        "sort":{"field":"range","direction":"desc"},"stats":["OPs","unknown"]});
    let page = search_records(&session, &input).unwrap();
    assert_eq!(page["columns"], json!(["id", "range"]));
    assert_eq!(page["rows"], json!([["b", "1200"], ["a", "900"]]));
    assert_eq!(page["total"], 3);
    assert_eq!(page["truncated"], true);
    assert_eq!(
        page["stats"]["OPs"],
        json!({"count":3,"min":5.0,"max":10.0,"sum":21.0})
    );
    assert_eq!(
        page["stats"]["unknown"],
        json!({"count":0,"min":null,"max":null,"sum":0.0})
    );
    let mut continuation = input.clone();
    continuation["cursor"] = page["nextCursor"].clone();
    assert!(continuation["cursor"].is_string());
    let next = search_records(&session, &continuation).unwrap();
    assert_eq!(next["rows"], json!([["c", "900"]]));
    assert_eq!(next["truncated"], false);
    assert_eq!(next.get("nextCursor"), Some(&Value::Null));
    let mut changed = continuation.clone();
    changed["sort"]["direction"] = json!("asc");
    assert_eq!(
        search_records(&session, &changed).unwrap_err().code(),
        "entity.stale_cursor"
    );
    release_project_session(&session).unwrap();
    let session = open(&work, None);
    assert_eq!(search_records(&session, &continuation).unwrap(), next);
    write(&work, WEAPONS, &csv.replace("近程", "改名"));
    project::refresh_project_sources(
        &session,
        vec![InvalidatedResourceScope {
            source: ResourceSource::Mod,
            rel_path: WEAPONS.into(),
        }],
    )
    .unwrap();
    assert_eq!(
        search_records(&session, &continuation).unwrap_err().code(),
        "entity.stale_cursor"
    );
    let before = work_counts::count("read", &work.join(WEAPONS));
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| assert_eq!(search_records(&session, &input).unwrap()["total"], 3));
        }
    });
    assert_eq!(work_counts::count("read", &work.join(WEAPONS)), before);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn sorted_pages_keep_ties_in_source_order_across_batches_and_missing_values_last() {
    let work = project_workspace("external_sorted_pages");
    write(
        &work,
        WEAPONS,
        "id,range\na,8\nb,1\nc\nd,3\ne,9\nf,3\ng,x\nh,3\ni,2\nj,10\nk,3\nl,abc\nm,1\nn\no,11\np,3\n",
    );
    let session = open(&work, None);
    for (direction, expected) in [
        (
            "asc",
            [
                "b", "m", "i", "d", "f", "h", "k", "p", "a", "e", "j", "o", "l", "g", "c", "n",
            ],
        ),
        (
            "desc",
            [
                "g", "l", "o", "j", "e", "a", "d", "f", "h", "k", "p", "i", "b", "m", "c", "n",
            ],
        ),
    ] {
        let mut request = json!({"kind":"weapon","fields":["id"],"sort":{"field":"range","direction":direction},"limit":2,"stats":["range"]});
        for ids in expected.as_chunks::<2>().0 {
            let page = search_records(&session, &request).unwrap();
            assert_eq!(page["rows"], json!([[ids[0]], [ids[1]]]));
            assert_eq!(page["stats"]["range"]["count"], 12);
            request["cursor"] = page["nextCursor"].clone();
        }
        assert!(request["cursor"].is_null());
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn filtering_and_get_preserve_sparse_cells_and_duplicate_ids() {
    let work = project_workspace("external_cells");
    write(
        &work,
        WEAPONS,
        "name,id,range,OPs,OPs\n#注释,x,990,6,3\n短行,\" a \"\n空格,b,,\n远航,c,1200,8,9\n近程,c,600,4\n",
    );
    let session = open(&work, None);
    for (operator, value, expected) in [
        ("eq", json!(600), json!([["c", "600"]])),
        ("ne", json!(""), json!([["c", "1200"], ["c", "600"]])),
        ("gte", json!(600), json!([["c", "1200"], ["c", "600"]])),
        ("lt", json!(700), json!([["c", "600"]])),
        ("lte", json!(600), json!([["c", "600"]])),
        ("contains", json!("20"), json!([["c", "1200"]])),
    ] {
        let input = json!({"kind":"weapon","fields":["id","range"],"filter":{"field":"range","operator":operator,"value":value}});
        assert_eq!(search_records(&session, &input).unwrap()["rows"], expected);
    }
    let mistaken = json!({"kind":"weapon","ids":["a"],"fields":["id"]});
    assert_eq!(
        get_records(&session, &mistaken).unwrap()["missingIds"],
        json!(["a"])
    );
    let identity = json!({"kind":"weapon","ids":[" a "],"fields":["id"]});
    let result = get_records(&session, &identity).unwrap();
    assert_eq!(result["records"][0]["id"], " a ");
    assert_eq!(result["records"][0]["fields"]["id"], " a ");
    let request = json!({"kind":"weapon","ids":[" a ","b","c","absent"],"fields":["range","OPs"]});
    let result = get_records(&session, &request).unwrap();
    assert_eq!(result["missingIds"], json!(["absent"]));
    let rows = result["records"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0]["fields"], json!({}));
    assert_eq!(rows[1]["fields"], json!({"range":"","OPs":""}));
    assert_eq!(rows[2]["fields"], json!({"range":"1200","OPs":"9"}));
    assert_eq!(rows[3]["fields"]["OPs"], "4");
    assert_ne!(rows[2]["source"]["rowKey"], rows[3]["source"]["rowKey"]);
    let mut compare =
        json!({"kind":"weapon","fields":["range"],"left":{"id":" a "},"right":{"id":"b"}});
    let result = compare_records(&session, &compare).unwrap();
    assert_eq!(
        result["differences"],
        json!([{"field":"range","left":null,"right":"","leftPresent":false,"rightPresent":true}])
    );
    for (id, code) in [("c", "entity.ambiguous_id"), ("absent", "entity.not_found")] {
        compare["right"]["id"] = json!(id);
        assert_eq!(
            compare_records(&session, &compare).unwrap_err().code(),
            code
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn source_priority_and_reference_revision_are_observable_without_absolute_paths() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("external_layers");
    for (dir, id, rows) in [
        ("local", "owner", "own,1\n"),
        ("first", "alpha", "own,2\nshared,3\n"),
        ("second", "beta", "shared,4\n"),
        ("game/starsector-core", "base", "shared,5\nother,6\n"),
    ] {
        let root = work.join(dir);
        write(&root, "mod_info.json", &json!({"id":id}).to_string());
        write(&root, WEAPONS, &format!("id,range\n{rows}"));
    }
    let session = open(&work.join("local"), Some(&work.join("game")));
    let first = open(&work.join("first"), None);
    let second = open(&work.join("second"), None);
    project::set_reference_sources(&[first.clone(), second.clone()]).unwrap();
    let core_file = work.join("game/starsector-core").join(WEAPONS);
    let reference_file = work.join("first").join(WEAPONS);
    let before = work_counts::count("read", &reference_file);
    let local = json!({"kind":"weapon","fields":["range"],"ids":["own"]});
    assert_eq!(
        get_records(&session, &local).unwrap()["records"][0]["fields"]["range"],
        "1"
    );
    assert_eq!(work_counts::count("read", &reference_file), before);
    assert_eq!(work_counts::count("read", &core_file), 0);
    let mut input = json!({"kind":"weapon","fields":["id","range"],"limit":2});
    let page = search_records(&session, &input).unwrap();
    assert_eq!(page["rows"], json!([["own", "1"], ["shared", "3"]]));
    assert_eq!(page["total"], 3);
    let all = json!({"kind":"weapon","fields":["range"],"source":"all"});
    assert_eq!(
        search_records(&session, &all).unwrap()["rows"],
        json!([["1"], ["2"], ["3"], ["4"], ["5"], ["6"]])
    );
    let visible = json!({"kind":"weapon","fields":["id"],"filter":{"field":"range","operator":"gt","value":3}});
    assert_eq!(
        search_records(&session, &visible).unwrap()["rows"],
        json!([["other"]])
    );
    let compare = json!({"kind":"weapon","fields":["range"],"left":{"id":"shared","source":"beta"},"right":{"id":"shared","source":"core"}});
    let result = compare_records(&session, &compare).unwrap();
    assert_eq!(result["left"]["source"]["kind"], "reference");
    assert_eq!(result["left"]["source"]["modId"], "beta");
    assert_eq!(result["left"]["source"]["path"], WEAPONS);
    assert_eq!(result["right"]["source"]["kind"], "core");
    assert_eq!(result["differences"][0]["left"], "4");
    assert_eq!(result["differences"][0]["right"], "5");
    assert!(!result.to_string().contains("external_layers"));
    assert_eq!(work_counts::count("read", &core_file), 1);
    let named = json!({"kind":"weapon","source":"reference:alpha","fields":["id","range"]});
    assert_eq!(
        search_records(&session, &named).unwrap()["rows"],
        json!([["own", "2"], ["shared", "3"]])
    );
    input["cursor"] = page["nextCursor"].clone();
    project::set_reference_sources(&[second.clone(), first.clone()]).unwrap();
    assert_eq!(
        search_records(&session, &input).unwrap_err().code(),
        "entity.stale_cursor"
    );
    let input = json!({"kind":"weapon","fields":["id"],"source":"unpublished"});
    assert_eq!(
        search_records(&session, &input).unwrap_err().code(),
        "entity.source_unavailable"
    );
    write(
        &work.join("duplicate"),
        "mod_info.json",
        r#"{"id":"alpha"}"#,
    );
    let duplicate = open(&work.join("duplicate"), None);
    project::set_reference_sources(&[first.clone(), duplicate.clone()]).unwrap();
    assert_eq!(
        search_records(&session, &named).unwrap_err().code(),
        "entity.ambiguous_source"
    );
    project::set_reference_sources(&[]).unwrap();
    for id in [first, second, duplicate, session] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
}

#[test]
fn file_fields_keep_null_and_nested_values_without_resource_or_target_loading() {
    let work = project_workspace("external_specs");
    let path = "data/weapons/a.wpn";
    write(
        &work,
        path,
        r#"{"id":"a","detail":null,"points":[1,2],"turretSprite":"graphics/missing.png"}"#,
    );
    write(&work, "data/weapons/b.wpn", r#"{"id":"b","points":[1,2]}"#);
    let session = open(&work, None);
    let before = work_counts::count("read", &work.join(path));
    let query = json!({"kind":"weaponSpec","fields":["points","detail"],"left":{"id":"a"},"right":{"id":"b"}});
    let result = compare_records(&session, &query).unwrap();
    assert_eq!(result["left"]["source"]["path"], path);
    assert_eq!(result["left"]["fields"]["points"], json!([1, 2]));
    assert_eq!(
        result["differences"],
        json!([{"field":"detail","left":null,"right":null,"leftPresent":true,"rightPresent":false}])
    );
    assert_eq!(work_counts::count("read", &work.join(path)), before);
    let selection = json!({"kind":"weaponSpec","fields":["id"],"filter":{"field":"detail","operator":"eq","value":null}});
    assert_eq!(
        search_records(&session, &selection).unwrap()["rows"],
        json!([["a"]])
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn numeric_filters_stats_and_sort_recognize_game_literals_without_rewriting_cells() {
    let work = project_workspace("external_literals");
    write(
        &work,
        WEAPONS,
        "id,OPs\na,2D\nb,2f\nc,0x1p1\nd,2\ne,10\nf,-0X1.8p+1F\ng,2ff\nh,NaN\ni,Infinity\n",
    );
    let session = open(&work, None);
    let mut request = json!({"kind":"weapon","fields":["OPs"],"stats":["OPs"],
        "filter":{"field":"OPs","operator":"eq","value":2}});
    let equal = search_records(&session, &request).unwrap();
    assert_eq!(equal["rows"], json!([["2D"], ["2f"], ["0x1p1"], ["2"]]));
    assert_eq!(
        equal["stats"]["OPs"],
        json!({"count":4,"min":2.0,"max":2.0,"sum":8.0})
    );
    request["filter"]["value"] = json!("2D");
    assert_eq!(
        search_records(&session, &request).unwrap()["rows"],
        json!([["2D"]])
    );
    request["filter"] = json!({"field":"OPs","operator":"lte","value":"0x1p1D"});
    request["sort"] = json!({"field":"OPs","direction":"asc"});
    let sorted = search_records(&session, &request).unwrap();
    assert_eq!(
        sorted["rows"],
        json!([["-0X1.8p+1F"], ["2D"], ["2f"], ["0x1p1"], ["2"]])
    );
    assert_eq!(
        sorted["stats"]["OPs"],
        json!({"count":5,"min":-3.0,"max":2.0,"sum":5.0})
    );
    request.as_object_mut().unwrap().remove("filter");
    assert_eq!(
        search_records(&session, &request).unwrap()["stats"]["OPs"]["count"],
        6
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn numeric_identity_keeps_signed_longs_distinct_in_filters_and_pages() {
    let work = project_workspace("external_long_identity");
    for (id, value) in [
        ("a", 9_007_199_254_740_993_i64),
        ("b", 9_007_199_254_740_992),
        ("c", -9_007_199_254_740_992),
        ("d", -9_007_199_254_740_993),
    ] {
        write(
            &work,
            &format!("data/weapons/{id}.wpn"),
            &json!({"id":id,"width":value}).to_string(),
        );
    }
    let session = open(&work, None);
    let mut input = json!({"kind":"weaponSpec","fields":["id"],"filter":{"field":"width"}});
    for (op, operand, ids) in [
        ("eq", json!(9_007_199_254_740_993_i64), json!([["a"]])),
        (
            "ne",
            json!(9_007_199_254_740_993_i64),
            json!([["b"], ["c"], ["d"]]),
        ),
        ("gt", json!(9_007_199_254_740_992.0), json!([["a"]])),
        ("lt", json!(-9_007_199_254_740_992.0), json!([["d"]])),
        ("eq", json!(-9_007_199_254_740_993_i64), json!([["d"]])),
        ("lte", json!("-9007199254740993"), json!([["d"]])),
    ] {
        input["filter"]["operator"] = json!(op);
        input["filter"]["value"] = operand;
        assert_eq!(
            search_records(&session, &input).unwrap()["rows"],
            ids,
            "{input}"
        );
    }
    let mut sort = json!({"kind":"weaponSpec","fields":["id"],"limit":2,"stats":["width"],
        "sort":{"field":"width","direction":"asc"}});
    let page = search_records(&session, &sort).unwrap();
    assert_eq!(page["rows"], json!([["d"], ["c"]]));
    assert_eq!(
        page["stats"]["width"],
        json!({"count":4,"min":-9_007_199_254_740_993_i64,
        "max":9_007_199_254_740_993_i64,"sum":0.0})
    );
    sort["cursor"] = page["nextCursor"].clone();
    assert_eq!(
        search_records(&session, &sort).unwrap()["rows"],
        json!([["b"], ["a"]])
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn numeric_statistics_preserve_exact_integer_sums_and_report_overflow() {
    let work = project_workspace("external_exact_sum");
    write(
        &work,
        WEAPONS,
        "id,exact,tooLarge,nonFinite,small\na,9007199254740992,18446744073709551615,1e308,-1.25\nb,1,1,1e308,-1\n",
    );
    let session = open(&work, None);
    let mut input = json!({"kind":"weapon","fields":["id"],"stats":["exact"]});
    let stats = &search_records(&session, &input).unwrap()["stats"]["exact"];
    assert_eq!(stats["sum"], 9_007_199_254_740_993_i64);
    for key in ["tooLarge", "nonFinite"] {
        input["stats"] = json!([key]);
        assert_eq!(
            search_records(&session, &input).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    let query = json!({"kind":"weapon","fields":["id"],"filter":{"field":"small","operator":"gt","value":-1.25}});
    assert_eq!(
        search_records(&session, &query).unwrap()["rows"],
        json!([["b"]])
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn physical_compare_reports_filename_identity_separately_from_an_explicit_field() {
    let work = project_workspace("external_inferred");
    let path = "data/weapons/w.wpn";
    write(&work.join("local"), path, r#"{"width":7}"#);
    write(
        &work.join("game/starsector-core"),
        path,
        r#"{"id":"w","width":7}"#,
    );
    let session = open(&work.join("local"), Some(&work.join("game")));
    let result = compare_records(
        &session,
        &json!({"kind":"weaponSpec","fields":["id","width"],
        "left":{"source":"local","id":"w"},"right":{"source":"core","id":"w"}}),
    )
    .unwrap();
    assert_eq!(result["left"]["fields"], json!({"id":"w","width":7}));
    assert_eq!(result["left"]["source"]["path"], path);
    assert_eq!(result["left"]["inferredFields"], json!(["id"]));
    assert_eq!(result["right"]["inferredFields"], json!([]));
    assert_eq!(
        result["differences"],
        json!([{"field":"id","left":"w","right":"w",
        "leftPresent":false,"rightPresent":true,"leftInferred":true,"rightInferred":false}])
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn physical_csv_identity_can_be_whitespace() {
    let work = project_workspace("external_exact_blank");
    write(
        &work,
        WEAPONS,
        "name,id,range\nA,gun,10\nB, gun ,20\nC,   ,30\n",
    );
    let session = open(&work, None);
    let ids = json!(["gun", " gun ", "   "]);
    let result = get_records(
        &session,
        &json!({"kind":"weapon","ids":ids,"fields":["id","range"]}),
    )
    .unwrap();
    assert_eq!(result["missingIds"], json!([]));
    assert_eq!(
        result["records"][2]["fields"],
        json!({"id":"   ","range":"30"})
    );
    let compared = compare_records(
        &session,
        &json!({"kind":"weapon","fields":["range"],
        "left":{"id":"   "},"right":{"id":" gun "}}),
    )
    .unwrap();
    assert_eq!(compared["differences"][0]["right"], "20");
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

fn read_pages(mut input: Value, read: impl Fn(&Value) -> Value) -> Vec<Value> {
    let mut pages = Vec::new();
    let mut pending = String::new();
    for _ in 0..128 {
        let response = read(&input);
        let bytes = serde_json::to_vec(&response).unwrap().len();
        assert!(bytes <= 256 * 1024, "Oversized page: {bytes}");
        if let Some(chunk) = response.get("chunk") {
            assert_eq!(chunk["encoding"], "json");
            assert_eq!(chunk["offsetBytes"], pending.len());
            assert!(response["message"].is_string());
            let part = chunk["text"].as_str().unwrap();
            assert!(!part.is_empty());
            pending.push_str(part);
            if chunk["totalBytes"] == pending.len() {
                let decoded: Value = serde_json::from_str(&pending).unwrap();
                assert_eq!(response["nextCursor"], decoded["nextCursor"]);
                assert_eq!(response["truncated"] == true, decoded["truncated"] == true);
                pages.push(decoded);
                pending.clear();
            }
        } else {
            assert!(pending.is_empty());
            pages.push(response.clone());
        }
        if response["nextCursor"].is_null() {
            assert!(pending.is_empty());
            assert_ne!(response["truncated"], true);
            return pages;
        }
        assert_eq!(response["truncated"], true);
        assert_ne!(input["cursor"], response["nextCursor"]);
        input["cursor"] = response["nextCursor"].clone();
    }
    panic!("Cursor did not terminate");
}

#[test]
fn byte_pages_search_large_sorted_rows_without_skipping_or_recounting() {
    let work = project_workspace("query_pages_sorted");
    let label = "航".repeat(4096);
    let mut csv = String::from("id,name,range\n");
    for index in 0..52 {
        csv.push_str(&format!("w{index},{label}{index},7\n"));
    }
    write(&work, WEAPONS, &csv);
    let session = open(&work, None);
    let input = json!({"kind":"weapon","fields":["id","name"],"limit":500,
        "sort":{"field":"range","direction":"desc"},"stats":["range"]});
    let pages = read_pages(input, |args| search_records(&session, args).unwrap());
    assert!(pages.len() > 1);
    let mut total = 0;
    for page in pages {
        assert_eq!(page["total"], 52);
        assert_eq!(page["stats"]["range"]["sum"], 364.0);
        for row in page["rows"].as_array().unwrap() {
            assert_eq!(row[0], format!("w{total}"));
            assert_eq!(row[1], format!("{label}{total}"));
            total += 1;
        }
    }
    assert_eq!(total, 52);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

fn large_records(root: &Path) -> String {
    let text = "舰🪐\\x".repeat(36_000);
    write(
        root,
        WEAPONS,
        &format!("id,name,range\ns,first,1\nbig,{text},2\nt,last,3\n"),
    );
    text
}

#[test]
fn byte_pages_search_continues_after_a_single_oversized_row() {
    let work = project_workspace("query_pages_search");
    let text = large_records(&work);
    let session = open(&work, None);
    let args = json!({"kind":"weapon","fields":["name"]});
    let pages = read_pages(args, |args| search_records(&session, args).unwrap());
    assert_eq!(pages.len(), 3);
    for (payload, field) in pages.iter().zip(["first", &text, "last"]) {
        assert_eq!(payload["rows"], json!([[field]]));
        assert_eq!(payload["columns"], json!(["name"]));
        assert_eq!(payload["total"], 3);
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_get_retains_missing_ids_and_rejects_reused_field_chunks() {
    let work = project_workspace("query_pages_get");
    let text = large_records(&work);
    let session = open(&work, None);
    let args = json!({"kind":"weapon","ids":["s","big","no","t"],"fields":["name"]});
    let pages = read_pages(args, |args| get_records(&session, args).unwrap());
    let values = |key: &str| {
        pages
            .iter()
            .flat_map(|p| p[key].as_array().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(values("missingIds"), vec!["no"]);
    let records = values("records");
    assert_eq!(records.len(), 3);
    assert_eq!(records[0]["fields"]["name"], "first");
    assert_eq!(records[1]["fields"]["name"], text);
    assert_eq!(records[2]["fields"]["name"], "last");
    let mut field = json!({"kind":"weapon","ids":["big"],"fields":["name"]});
    let first = get_records(&session, &field).unwrap();
    assert!(first["chunk"].is_object());
    field["cursor"] = first["nextCursor"].clone();
    let mut changed = field.clone();
    changed["fields"] = json!(["range"]);
    assert_eq!(
        get_records(&session, &changed).unwrap_err().code(),
        "entity.stale_cursor"
    );
    release_project_session(&session).unwrap();
    write(&work, WEAPONS, "id,name\nbig,short\n");
    let session = open(&work, None);
    assert_eq!(
        get_records(&session, &field).unwrap_err().code(),
        "entity.stale_cursor"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_compare_preserves_field_values_and_physical_presence() {
    let work = project_workspace("query_pages_compare");
    let text = large_records(&work);
    let session = open(&work, None);
    let args = json!({"kind":"weapon","left":{"id":"big"},"right":{"id":"s"},
        "fields":["id","name","range","absent"]});
    let pages = read_pages(args, |args| compare_records(&session, args).unwrap());
    let differences = pages
        .iter()
        .flat_map(|p| p["differences"].as_array().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        differences
            .iter()
            .map(|d| d["field"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["id", "name", "range"]
    );
    assert_eq!(differences[1]["left"], text);
    assert_eq!(differences[1]["leftPresent"], true);
    assert_eq!(differences[1]["right"], "first");
    assert!(pages.iter().any(|p| p["left"]["fields"]["name"] == text));
    assert!(pages.iter().any(|p| p["right"]["fields"]["range"] == "1"));
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_explain_reassembles_a_complete_field_and_its_layers() {
    let work = project_workspace("query_pages_explain");
    let text = large_records(&work);
    let session = open(&work, None);
    let args = json!({"kind":"weapon","id":"big","field":"name"});
    let pages = read_pages(args, |args| {
        relations::explain_source(&session, args).unwrap()
    });
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["value"], text);
    assert_eq!(pages[0]["layers"][0]["value"], text);
    assert_eq!(pages[0]["source"]["path"], WEAPONS);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_oversized_columns_survive_an_empty_result() {
    let work = project_workspace("query_pages_empty");
    write(&work, WEAPONS, "id,name\nw,test\n");
    let session = open(&work, None);
    let name = "\"\\🪐".repeat(40_000);
    let input = json!({"kind":"weapon","fields":[name],"filter":{"field":"id","operator":"eq","value":"missing"}});
    let pages = read_pages(input, |args| search_records(&session, args).unwrap());
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["total"], 0);
    assert_eq!(pages[0]["rows"], json!([]));
    assert!(pages[0]["columns"][0] == name);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_get_preserves_duplicate_rows_before_missing_ids() {
    let work = project_workspace("query_pages_duplicates");
    let mut data = String::from("id,range\n");
    for n in 0..501 {
        data.push_str(&format!("gun,{n}\n"));
    }
    write(&work, WEAPONS, &data);
    let session = open(&work, None);
    let input = json!({"kind":"weapon","ids":["absent","gun"],"fields":["range"]});
    let pages = read_pages(input, |args| get_records(&session, args).unwrap());
    assert_eq!(pages.len(), 2);
    assert_eq!(pages[0]["records"].as_array().unwrap().len(), 500);
    assert_eq!(pages[0]["missingIds"], json!([]));
    assert_eq!(pages[1]["records"].as_array().unwrap().len(), 1);
    assert_eq!(pages[1]["missingIds"], json!(["absent"]));
    for (i, record) in pages
        .iter()
        .flat_map(|page| page["records"].as_array().unwrap())
        .enumerate()
    {
        assert_eq!(record["fields"]["range"], i.to_string());
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_validation_returns_all_saved_diagnostics() {
    let work = project_workspace("query_pages_issues");
    let mut data = String::from("id,name\n");
    for n in 0..900 {
        data.push_str(&format!("unknown{n},Unknown\n"));
    }
    write(&work, WEAPONS, &data);
    let session = open(&work, None);
    let pages = read_pages(json!({"kind":"weapon"}), |args| {
        records::validate_records(&session, args).unwrap()
    });
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["checkedCount"], 900);
    let issues = pages[0]["issues"].as_array().unwrap();
    let missing = issues
        .iter()
        .filter(|problem| problem["code"] == "csv.spec_missing")
        .collect::<Vec<_>>();
    assert_eq!(missing.len(), 900);
    for (index, issue) in missing.into_iter().enumerate() {
        assert_eq!(issue["id"], format!("unknown{index}"));
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

fn variant_report(root: &Path) -> Value {
    write(
        root,
        "data/hulls/ship_data.csv",
        "id,ordnance points,max flux,flux dissipation\nbase,55,500,40\n",
    );
    write(
        root,
        "data/hulls/base.ship",
        r#"{"hullId":"base","hullSize":"CRUISER","weaponSlots":[]}"#,
    );
    write(root, WEAPONS, "id,OPs\ngun,3\n");
    write(
        root,
        "data/weapons/gun.wpn",
        r#"{"id":"gun","type":"ENERGY","size":"SMALL"}"#,
    );
    let mut weapons = json!({});
    for i in 0..250 {
        weapons[format!("S{i}_{}", "槽".repeat(140))] = json!("gun");
    }
    json!({"id":"large","variant":{"variantId":"large","hullId":"base","weaponGroups":[{"weapons":weapons}]}})
}

#[test]
fn byte_pages_variant_evaluation_returns_the_whole_loadout() {
    let work = project_workspace("query_pages_loadout");
    let input = variant_report(&work);
    let session = open(&work, None);
    let pages = read_pages(input, |args| {
        variant_evaluation::evaluate_variant(&session, args).unwrap()
    });
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["opUsed"], 750);
    assert_eq!(pages[0]["weapons"].as_array().unwrap().len(), 250);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_variant_comparison_preserves_both_reports() {
    let work = project_workspace("query_pages_loadouts");
    let side = variant_report(&work);
    let session = open(&work, None);
    let input = json!({"left":side,"right":side});
    let pages = read_pages(input, |args| {
        variant_evaluation::compare_variants(&session, args).unwrap()
    });
    assert_eq!(pages.len(), 1);
    assert!(pages[0]["left"] == pages[0]["right"]);
    assert_eq!(pages[0]["left"]["weapons"].as_array().unwrap().len(), 250);
    assert_eq!(pages[0]["delta"]["opUsed"], 0);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_reject_a_changed_local_position_at_equal_reference_revision() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("query_pages_position");
    let local = work.join("local");
    let upstream = work.join("upstream");
    write(&local, "mod_info.json", r#"{"id":"owner"}"#);
    write(&upstream, "mod_info.json", r#"{"id":"peer"}"#);
    let session = open(&local, None);
    let reference = open(&upstream, None);
    let mut tags = Vec::new();
    for order in [
        vec![session.clone(), reference.clone()],
        vec![reference.clone(), session.clone()],
    ] {
        project::set_reference_order(order).unwrap();
        project::set_reference_sources(slice::from_ref(&reference)).unwrap();
        let handle = session_handle(&session).unwrap();
        let mut snapshot = lock_ready_session(&handle).unwrap().clone();
        // Separate CLI processes can publish the same revision number with different orders.
        snapshot.reference_revision = 1;
        tags.push(page::scope(&snapshot, None).unwrap());
    }
    project::set_reference_sources(&[]).unwrap();
    project::set_reference_order(vec![]).unwrap();
    release_project_session(&session).unwrap();
    release_project_session(&reference).unwrap();
    work.close().unwrap();
    assert_ne!(tags[0], tags[1]);
}

#[test]
fn byte_pages_core_cursor_tracks_the_physical_file_even_for_identical_rows() {
    let work = project_workspace("query_pages_core");
    let local = work.join("local");
    let game = work.join("game");
    let root = game.join("starsector-core");
    write(&local, "mod_info.json", r#"{"id":"owner"}"#);
    let csv = "id,name\none,First\ntwo,Second\n#note,Before\n";
    write(&root, WEAPONS, csv);
    let session = open(&local, Some(&game));
    let mut args = json!({"kind":"weapon","fields":["id"],"source":"core","limit":1});
    let first = search_records(&session, &args).unwrap();
    assert_eq!(first["total"], 2);
    args["cursor"] = first["nextCursor"].clone();
    assert_eq!(
        search_records(&session, &args).unwrap()["rows"],
        json!([["two"]])
    );
    assert_eq!(work_counts::count("read", &root.join(WEAPONS)), 1);
    release_project_session(&session).unwrap();
    core::invalidate_core_cache(&game.to_string_lossy()).unwrap();
    write(&root, WEAPONS, &csv.replace("Before", "After"));
    let session = open(&local, Some(&game));
    let resumed = search_records(&session, &args);
    release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(resumed.unwrap_err().code(), "entity.stale_cursor");
}

#[test]
fn byte_pages_explanations_track_core_physical_and_inherited_versions() {
    let work = project_workspace("query_pages_core_explanations");
    let local = work.join("local");
    let game = work.join("game");
    let root = game.join("starsector-core");
    let spec = "data/weapons/gun.wpn";
    let standalone = "data/weapons/solo.wpn";
    write(&local, "mod_info.json", r#"{"id":"owner"}"#);
    write(&local, spec, r#"{"id":"gun"}"#);
    let text = "星".repeat(50_000);
    let csv = format!("id,name\ngun,{text}\n");
    let inherited = json!({"id":"gun","description":text}).to_string();
    let physical = json!({"id":"solo","description":text}).to_string();
    let files = [(WEAPONS, csv), (spec, inherited), (standalone, physical)];
    for (path, contents) in &files {
        write(&root, path, contents);
    }
    let session = open(&local, Some(&game));
    let mut queries = [
        json!({"kind":"weapon","id":"gun","field":"name"}),
        json!({"kind":"weaponSpec","id":"gun","field":"description"}),
        json!({"kind":"weaponSpec","id":"solo","field":"description"}),
    ];
    for args in &mut queries {
        let first = relations::explain_source(&session, args).unwrap();
        assert!(first["chunk"].is_object());
        args["cursor"] = first["nextCursor"].clone();
        assert!(relations::explain_source(&session, args).unwrap()["nextCursor"].is_null());
    }
    release_project_session(&session).unwrap();
    core::invalidate_core_cache(&game.to_string_lossy()).unwrap();
    for (path, contents) in files {
        write(&root, path, &format!("{contents}\n"));
    }
    let session = open(&local, Some(&game));
    let errors = queries.map(|args| {
        relations::explain_source(&session, &args)
            .err()
            .map(|error| error.code())
    });
    release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(errors, [Some("entity.stale_cursor"); 3]);
}

#[test]
fn byte_pages_lookup_preserves_direct_errors_and_rejects_lost_continuation_targets() {
    let work = project_workspace("query_pages_lost");
    let report = variant_report(&work);
    let text = "🛰".repeat(70_000);
    write(&work, WEAPONS, &format!("id,name\ngun,{text}\nx,b\nx,c\n"));
    write(
        &work,
        "data/hullmods/hull_mods.csv",
        "id,sprite\na,g.png\nb,g.png\n",
    );
    for id in ["a", "b"] {
        write(
            &work,
            &format!("data/variants/{id}.variant"),
            &format!(
                r#"{{variantId:"{id}",hullId:"base",weaponGroups:[{{weapons:{{A:"gun"}}}}]}}"#
            ),
        );
    }
    let session = open(&work, None);
    let mut results = Vec::new();
    let mut check = |query: fn(&str, &Value) -> AppResult<Value>,
                     args: Value,
                     mut changed: Value,
                     expected: &str| {
        let next = query(&session, &args).unwrap()["nextCursor"].clone();
        assert!(next.is_string(), "{args}");
        assert_eq!(
            query(&session, &changed).unwrap_err().code(),
            expected,
            "{changed}"
        );
        changed["cursor"] = next;
        results.push(query(&session, &changed).unwrap_err().code());
    };
    let target = json!({"kind":"weapon","id":"gun","limit":1});
    type Query = fn(&str, &Value) -> AppResult<Value>;
    let queries: [Query; 2] = [
        |id, input| ReferenceIndex::default().find(id, input),
        |id, input| ReferenceIndex::default().impact(id, input),
    ];
    for call in queries {
        check(
            call,
            target.clone(),
            json!({"kind":"weapon","id":"absent","limit":1}),
            "entity.not_found",
        );
        check(
            call,
            target.clone(),
            json!({"kind":"weapon","id":"gun","source":"gone","limit":1}),
            "entity.source_unavailable",
        );
    }
    check(
        relations::asset_references,
        json!({"path":"g.png","limit":1}),
        json!({"path":"g.png","source":"gone","limit":1}),
        "entity.source_unavailable",
    );
    check(
        relations::explain_source,
        json!({"kind":"weapon","id":"gun","field":"name"}),
        json!({"kind":"weapon","id":"absent","field":"name"}),
        "entity.not_found",
    );
    let get = json!({"kind":"weapon","fields":["name"],"ids":["gun"]});
    let search = json!({"kind":"weapon","fields":["id"],"limit":1});
    for (query, args) in [
        (get_records as fn(&str, &Value) -> AppResult<Value>, get),
        (search_records, search),
    ] {
        let mut changed = args.clone();
        changed["source"] = json!("gone");
        check(query, args, changed, "entity.source_unavailable");
    }
    let compare =
        json!({"kind":"weapon","fields":["name"],"left":{"id":"gun"},"right":{"id":"gun"}});
    for (right, code) in [
        (json!({"id":"absent"}), "entity.not_found"),
        (json!({"id":"x"}), "entity.ambiguous_id"),
        (
            json!({"id":"gun","source":"gone"}),
            "entity.source_unavailable",
        ),
    ] {
        let mut changed = compare.clone();
        changed["right"] = right;
        check(compare_records, compare.clone(), changed, code);
    }
    let missing = json!({"id":"missing"});
    check(
        variant_evaluation::evaluate_variant,
        report.clone(),
        missing.clone(),
        "variant.not_found",
    );
    check(
        variant_evaluation::compare_variants,
        json!({"left":report,"right":report}),
        json!({"left":report,"right":missing}),
        "variant.not_found",
    );
    // An inaccessible resource remains an actionable error with or without a cursor.
    let mut image = json!({"path":"g.png","limit":1});
    let next = relations::asset_references(&session, &image).unwrap()["nextCursor"].clone();
    fs::create_dir(work.join("g.png")).unwrap();
    assert_eq!(
        relations::asset_references(&session, &image)
            .unwrap_err()
            .code(),
        "resource.not_file"
    );
    image["cursor"] = next;
    assert_eq!(
        relations::asset_references(&session, &image)
            .unwrap_err()
            .code(),
        "resource.not_file"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
    assert_eq!(results, ["entity.stale_cursor"; 13]);
}

#[test]
fn byte_pages_lookup_disambiguates_source_loss_from_unavailable_references() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("query_pages_source_loss");
    let open_mod = |name: &str, id: &str| {
        let root = work.join(name);
        write(&root, "mod_info.json", &json!({"id":id}).to_string());
        write(&root, WEAPONS, "id,name\none,A\ntwo,B\n");
        open(&root, None)
    };
    let session = open_mod("local", "local");
    let first = open_mod("first", "alpha");
    let duplicate = open_mod("duplicate", "alpha");
    project::set_reference_sources(slice::from_ref(&first)).unwrap();
    let args = json!({"kind":"weapon","fields":["id"],"source":"reference:alpha","limit":1});
    let mut next = args.clone();
    next["cursor"] = search_records(&session, &args).unwrap()["nextCursor"].clone();
    let mut codes = Vec::new();
    for (ids, code) in [
        (
            vec![first.clone(), duplicate.clone()],
            "entity.ambiguous_source",
        ),
        (vec![], "entity.source_unavailable"),
    ] {
        project::set_reference_sources(&ids).unwrap();
        assert_eq!(search_records(&session, &args).unwrap_err().code(), code);
        codes.push(search_records(&session, &next).unwrap_err().code());
    }
    for id in [session, first, duplicate] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
    assert_eq!(codes, ["entity.stale_cursor"; 2]);
}
