use super::{compare_records, csv_kind, file_kind, get_records, record_kinds, search_records};
use crate::domain::entity_definitions::ENTITY_SPEC_DEFINITIONS;
use crate::models::{InvalidatedResourceScope, ResourceSource};
use crate::services::project::model::{self, MISSION_LIST_REL_PATH};
use crate::services::project::test_support::project_workspace;
use crate::services::project::{self, PerformanceTrace};
use crate::services::project_sync::release_project_session;
use crate::test_support::{self, work_counts};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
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
