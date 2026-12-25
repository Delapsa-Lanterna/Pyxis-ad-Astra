use super::*;
#[cfg(test)]
use crate::test_support::TestWorkspace;
#[cfg(test)]
use std::fs;
#[cfg(test)]
use std::path::Path;

fn sample(duration: f64) -> PerformanceSample {
    PerformanceSample {
        name: "sample".into(),
        category: "ipc".into(),
        started_at: 10.0,
        duration,
        fields: BTreeMap::new(),
    }
}

fn batch(instance: &str, caches: &Value) -> PerformanceBatch {
    serde_json::from_value(json!({"samples":[],"overwritten":0,"environment":{"instance":instance,"version":env!("CARGO_PKG_VERSION"),"width":1280,"height":720,"dpr":1.5,"supported":["event","longtask"],"caches":caches,"payload":"private"}})).unwrap()
}
#[test]
fn save_delivery_report_correlates_decode_and_publication_without_payloads() {
    let mut monitor = Monitor::default();
    for (label, category, name) in [
        ("editor", "delivery", "save.send"),
        ("editor", "stage", "save.decode"),
        ("project", "delivery", "save.publish"),
    ] {
        let mut item = sample(2.0);
        item.name = name.into();
        item.category = category.into();
        item.fields = BTreeMap::from([
            ("request".into(), "r1".into()),
            ("bytes".into(), 810.into()),
            ("text".into(), "private".into()),
            ("fileText".into(), 1.into()),
            ("status".into(), "ok".into()),
        ]);
        monitor.push(label.into(), item);
    }
    monitor.push("main".into(), sample(3.0));
    let report = monitor.export();
    let outcomes = report["saveDeliveries"].as_array().unwrap();
    assert_eq!(outcomes.len(), 3);
    assert_eq!(outcomes[0]["window"], "editor");
    assert_eq!(outcomes[1]["name"], "save.decode");
    assert_eq!(outcomes[2]["window"], "project");
    for item in outcomes {
        assert_eq!(item["ms"], 2.0);
        assert_eq!(
            item["fields"],
            json!({"request":"r1","bytes":810,"fileText":1,"status":"ok"})
        );
    }
    assert!(!report.to_string().contains("private"));
    monitor.reset(12.0);
    assert_eq!(monitor.export()["saveDeliveries"], json!([]));
}

#[test]
fn window_counters_are_numeric_and_distinct_from_intervals() {
    let mut monitor = Monitor::default();
    let initial = json!({"media-data":{"activeBytes":400,"idleBytes":200,"pending":1}});
    monitor.deliver("main", batch("first", &initial), 2.0);
    monitor.deliver("main", batch("first", &initial), 3.0);
    let later = json!({"media-data":{"activeBytes":40,"idleBytes":210,"pending":0}});
    monitor.deliver("main", batch("first", &later), 4.0);
    monitor.deliver(
        "editor",
        batch("another", &json!({"media-data":{"activeBytes":3000}})),
        5.0,
    );
    let report = monitor.export();
    assert_eq!(report["windows"]["main"]["environment"]["caches"], later);
    assert_eq!(
        report["windows"]["main"]["cachePeaks"]["media-data"],
        json!({"activeBytes":400,"idleBytes":210,"pending":1})
    );
    assert_eq!(
        report["windows"]["editor"]["cachePeaks"]["media-data"]["activeBytes"],
        3000
    );
    assert_eq!(report["statistics"], json!([]));
    assert!(!report.to_string().contains("private"));
    let counters = report["traceEvents"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["ph"] == "C")
        .collect::<Vec<_>>();
    assert_eq!(counters.len(), 3);
    assert_eq!(counters[1]["ts"], 4000.0);
    assert_ne!(counters[0]["id"], counters[2]["id"]);
    monitor.deliver("main", batch("first", &json!({})), 6.0);
    let released = monitor.export();
    assert_eq!(
        released["traceEvents"].as_array().unwrap().last().unwrap()["args"],
        json!({"activeBytes":0,"idleBytes":0,"pending":0})
    );
    monitor.deliver(
        "main",
        batch("new", &json!({"media-data":{"activeBytes":1}})),
        7.0,
    );
    assert_eq!(
        monitor.export()["windows"]["main"]["cachePeaks"],
        json!({"media-data":{"activeBytes":1}})
    );
}
#[test]
fn cross_window_media_deduplicates_per_window_and_drops_closed_measurements() {
    let mut monitor = Monitor::default();
    for (window, n) in [("main", 2), ("first", 1), ("second", 1)] {
        let mut sample = batch(
            window,
            &json!({"media-data":{"activeBytes":n*30,"idleBytes":2},"decoded-images":{"activeBytes":64}}),
        );
        sample.media = Some(BTreeMap::from([
            (
                "media-data".into(),
                vec![("private-fingerprint".into(), 30); n],
            ),
            (
                "decoded-images".into(),
                vec![(
                    if window == "second" {
                        "other"
                    } else {
                        "private-fingerprint"
                    }
                    .into(),
                    64,
                )],
            ),
        ]));
        monitor.deliver(window, sample, 10.0);
    }
    let report = monitor.export();
    assert!(!report.to_string().contains("private-fingerprint"));
    assert_eq!(
        report["windowCaches"],
        json!({
         "activeBytes":312,"idleBytes":6,"bytesAtClose":{},
         "crossWindowDuplicates":{"media-data":{"copies":2,"bytes":60},"decoded-images":{"copies":1,"bytes":64}}
        })
    );
    monitor.deliver(
        "first",
        batch(
            "first",
            &json!({"media-data":{"idleBytes":30},"decoded-images":{"activeBytes":64}}),
        ),
        12.0,
    );
    assert_eq!(
        monitor.cache_totals()["crossWindowDuplicates"]["media-data"]["bytes"],
        60
    );
    monitor.release_window("first", 15.0);
    let closed = monitor.cache_totals();
    assert_eq!(closed["activeBytes"], 218);
    assert_eq!(closed["bytesAtClose"]["first"], 94);
    assert_eq!(closed["crossWindowDuplicates"]["media-data"]["bytes"], 30);
    assert_eq!(
        closed["crossWindowDuplicates"]["decoded-images"]["bytes"],
        0
    );
    monitor.reset(18.0);
    assert!(monitor.records.is_empty());
    assert_eq!(monitor.cache_totals()["bytesAtClose"], json!({}));
    assert_eq!(monitor.cache_totals()["activeBytes"], 218);
    let mut changed = batch("main", &json!({}));
    changed.media = Some(BTreeMap::new());
    monitor.deliver("main", changed, 20.0);
    assert_eq!(
        monitor.cache_totals()["crossWindowDuplicates"]["media-data"]["copies"],
        0
    );
}

#[test]
fn query_outcomes_keep_their_window_and_cache_status() {
    let mut monitor = Monitor::default();
    for (window, cache, status, duration) in [
        ("main", "hit", "ok", 0.5),
        ("main", "hit", "ok", 0.25),
        ("main", "shared", "invalidated", 0.1),
        ("child", "load", "error", 3.0),
        ("child", "live", "ok", 1.0),
    ] {
        let mut row = sample(duration);
        row.category = "query".into();
        row.fields = BTreeMap::from([
            ("cache".into(), json!(cache)),
            ("status".into(), json!(status)),
            ("sessionId".into(), json!("not-exported")),
        ]);
        monitor.push(window.into(), row);
    }
    let report = monitor.export();
    assert_eq!(report["statistics"][0]["n"], 5);
    let groups = report["queryOutcomes"].as_array().unwrap();
    assert_eq!(groups.len(), 4);
    assert!(groups.contains(
        &json!({"window":"main","name":"sample","cache":"hit","status":"ok","n":2,"totalMs":0.75})
    ));
    assert!(groups.contains(&json!({"window":"main","name":"sample","cache":"shared","status":"invalidated","n":1,"totalMs":0.1})));
    assert!(!report.to_string().contains("not-exported"));
}
#[test]
fn ring_capacity_and_restart_boundary() {
    let mut monitor = Monitor {
        started_at: 10.0,
        ..Monitor::default()
    };
    let mut stale = sample(1.0);
    stale.started_at = 9.0;
    monitor.push("main".into(), stale);
    assert!(monitor.records.is_empty());
    for index in 0..50_002 {
        monitor.push("main".into(), sample(index as f64));
    }
    assert_eq!(monitor.records.len(), 50_000);
    assert_eq!(monitor.overwritten, 2);
    assert_eq!(monitor.records.front().unwrap().1.duration, 2.0);
}

#[test]
#[ignore = "explicit monitor report artifact"]
fn monitor_report_example() {
    let mut monitor = Monitor::default();
    monitor.deliver(
        "main",
        batch(
            "fixture",
            &json!({"decoded-images":{"activeBytes":4096,"pending":1}}),
        ),
        10.0,
    );
    for (category, name, duration) in [
        ("ipc", "fixture.query", 1.125),
        ("backend", "fixture.query", 0.5),
        ("query", "fixture.query", 2.0),
        ("action", "fixture.edit", 0.125),
    ] {
        let mut row = sample(duration);
        row.name = name.into();
        row.category = category.into();
        row.fields.insert("request".into(), json!("main:1"));
        monitor.push("main".into(), row);
    }
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/performance-monitor");
    fs::create_dir_all(&directory).unwrap();
    let path = directory.join("report-example.json");
    write_utf8_no_bom(
        &path,
        &serde_json::to_string_pretty(&monitor.export()).unwrap(),
    )
    .unwrap();
    println!("{}", path.display());
}

#[test]
fn export_stats_and_payload_filter() {
    let mut monitor = Monitor::default();
    for duration in [1.125, 4.0, 2.0, 3.0] {
        let mut row = sample(duration);
        row.fields = BTreeMap::from([
            ("request".into(), json!("request-1")),
            ("payload".into(), json!({"secret":"private"})),
            ("modRoot".into(), json!("M:/private")),
            ("rows".into(), json!(40)),
        ]);
        monitor.push("main".into(), row);
    }
    let mut other = sample(12.0);
    other.category = "backend".into();
    monitor.push("child".into(), other);
    let value = monitor.export();
    let summary = value["statistics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["category"] == "ipc")
        .unwrap();
    assert_eq!(
        summary,
        &json!({"category":"ipc","name":"sample","n":4,"min":1.125,"max":4.0,"mean":2.53125,"median":2.5,"p95":4.0})
    );
    let events: Vec<_> = value["traceEvents"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["ph"] == "X")
        .collect();
    assert_eq!(events.len(), 5);
    assert_eq!(events[0]["dur"], 1125.0);
    assert_eq!(events[0]["ts"], 10000.0);
    assert_ne!(events[0]["tid"], events[4]["tid"]);
    assert_eq!(events[0]["args"], json!({"request":"request-1","rows":40}));
    let directory = TestWorkspace::new("monitor_export");
    let path = directory.join("trace.json");
    write_utf8_no_bom(&path, &serde_json::to_string(&value).unwrap()).unwrap();
    let bytes = fs::read(&path).unwrap();
    assert!(!bytes.starts_with(&[0xef, 0xbb, 0xbf]));
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), value);
    directory.close().unwrap();
}
