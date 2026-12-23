#![cfg(test)]
#[cfg(test)]
use crate::services::project_sync::release_project_session;

use super::query::csv_window::{query_csv_table_index, query_csv_table_rows};
use super::{PerformanceTrace, open_project_session_traced};
#[cfg(test)]
use crate::io;
#[cfg(test)]
use crate::io::csv_files;
#[cfg(test)]
use crate::models::{CsvSave, SaveAction};
use crate::models::{CsvSearchField, CsvTableKey, FileVersion};
use crate::services::project::test_support::project_workspace;
#[cfg(test)]
use crate::services::project_save;
use serde_json::Value;
#[cfg(test)]
use std::path::Path;
use std::time::Instant;
#[cfg(test)]
use std::{fs, iter};

struct ReadIndex {
    total: usize,
    keys: Vec<String>,
    versions: Vec<FileVersion>,
    first_rows: usize,
}

fn summarize(mut values: Vec<f64>) -> Value {
    values.sort_by(f64::total_cmp);
    serde_json::json!({
        "n": values.len(),
        "min": values[0],
        "max": values[values.len() - 1],
        "mean": values.iter().sum::<f64>() / values.len() as f64,
        "median": if values.len().is_multiple_of(2) { (values[values.len() / 2 - 1] + values[values.len() / 2]) / 2.0 } else { values[values.len() / 2] },
        "p95": values[(values.len() * 95).div_ceil(100) - 1],
    })
}

fn read_index(session: &str) -> ReadIndex {
    let index = query_csv_table_index(
        session,
        CsvTableKey::Ships,
        240,
        None,
        CsvSearchField::IdName,
        &[],
    )
    .unwrap();
    ReadIndex {
        total: index.total_rows,
        keys: index.row_keys,
        versions: index.base_versions,
        first_rows: index.rows.len(),
    }
}

#[test]
#[ignore = "explicit production CSV performance run"]
fn retained_csv_performance() {
    for count in [50, 300, 2000] {
        let root = project_workspace(&format!("retained_csv_perf_{count}"));
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let header = iter::once("id".to_string())
            .chain((1..40).map(|column| format!("field_{column}")))
            .collect::<Vec<_>>()
            .join(",");
        let mut text = header + "\n";
        for row in 0..count {
            text.push_str(
                &iter::once(format!("row_{row}"))
                    .chain((1..40).map(|_| row.to_string()))
                    .collect::<Vec<_>>()
                    .join(","),
            );
            text.push('\n');
        }
        let file = root.join("data/hulls/ship_data.csv");
        io::write_utf8_no_bom(&file, &text).unwrap();
        let mut records = text.lines();
        let first = records.next().unwrap();
        let reversed = iter::once(first)
            .chain(records.rev())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let mut cold = Vec::new();
        let mut opening = Vec::new();
        for _ in 0..30 {
            let started = Instant::now();
            let mut trace = PerformanceTrace::new("retained.csv.performance");
            let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
            opening.push(started.elapsed().as_secs_f64() * 1000.0);
            let started = Instant::now();
            let index = read_index(&manifest.session_id);
            cold.push(started.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(index.total, count);
            assert_eq!(index.first_rows, count.min(240));
            release_project_session(&manifest.session_id).unwrap();
        }
        let mut trace = PerformanceTrace::new("retained.csv.performance");
        let manifest = open_project_session_traced(&root, None, &mut trace).unwrap();
        let mut index = read_index(&manifest.session_id);
        let mut warm = Vec::new();
        let mut rows = Vec::new();
        let mut writes = Vec::new();
        let mut search = Vec::new();
        csv_files::take_csv_work();
        for sample in 0..30 {
            let started = Instant::now();
            let current = read_index(&manifest.session_id);
            warm.push(started.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(current.total, count);
            let batch = count.min(160);
            let start = (sample * 617) % (count - batch + 1);
            let started = Instant::now();
            let loaded = query_csv_table_rows(
                &manifest.session_id,
                CsvTableKey::Ships,
                index.keys[start..start + batch].to_vec(),
            )
            .unwrap();
            rows.push(started.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(loaded.rows.len(), batch);
            let started = Instant::now();
            let found = query_csv_table_index(
                &manifest.session_id,
                CsvTableKey::Ships,
                10,
                Some("row_".into()),
                CsvSearchField::IdName,
                &[],
            )
            .unwrap();
            search.push(started.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(found.total_rows, count);
            assert_eq!(found.rows.len(), count.min(10));
        }
        let query_work = csv_files::take_csv_work();
        assert_eq!(
            query_work,
            (0, 0, 30 * (count.min(240) + count.min(160) + count.min(10)))
        );
        for round in 0..30 {
            let started = Instant::now();
            let result = project_save::execute_save_action(SaveAction::SaveCsvPatch(CsvSave {
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                table: CsvTableKey::Ships,
                base_versions: index.versions.clone(),
                patches: vec![],
                associated_specs: vec![],
                json_write: Default::default(),
                row_order: Some(index.keys.iter().rev().cloned().collect()),
            }))
            .unwrap();
            writes.push(started.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(result.changes.len(), 1);
            let expected = if round % 2 == 0 { &reversed } else { &text };
            assert_eq!(fs::read(&file).unwrap(), expected.as_bytes());
            index.keys.reverse();
            index.versions = result.base_versions;
        }
        let save_work = csv_files::take_csv_work();
        assert_eq!(save_work.2, count * 30);
        let mut recovery = Vec::new();
        let original_version = io::fingerprint(text.as_bytes());
        for _ in 0..7 {
            fs::remove_file(&file).unwrap();
            let started = Instant::now();
            let result = io::with_write_retry(
                &root,
                |_| panic!("retained CSV recovery is complete"),
                || {
                    io::accept_source_recreation(
                        &manifest.mod_root,
                        vec![
                            Path::new(&manifest.mod_root)
                                .join("data/hulls/ship_data.csv")
                                .to_string_lossy()
                                .into(),
                        ],
                    )?;
                    project_save::execute_save_action(SaveAction::SaveCsvPatch(CsvSave {
                        session_id: manifest.session_id.clone(),
                        mod_root: manifest.mod_root.clone(),
                        table: CsvTableKey::Ships,
                        base_versions: index.versions.clone(),
                        patches: vec![],
                        associated_specs: vec![],
                        json_write: Default::default(),
                        row_order: None,
                    }))
                },
            )
            .unwrap();
            recovery.push(started.elapsed().as_secs_f64() * 1000.0);
            // Verify the bytes outside timing and independently of the instrumented application reads.
            assert_eq!(fs::read(&file).unwrap(), text.as_bytes());
            assert!(
                result
                    .base_versions
                    .iter()
                    .any(|version| version.fingerprint.as_ref() == Some(&original_version))
            );
            index.versions = result.base_versions;
        }
        let recovery_work = csv_files::take_csv_work();
        assert_eq!(recovery_work.0, 0);
        assert_eq!(recovery_work.1, 7);
        assert_eq!(recovery_work.2, count * 7);
        let recovered = read_index(&manifest.session_id);
        assert_eq!(recovered.keys, index.keys);
        assert_eq!(recovered.versions, index.versions);
        println!(
            "RETAINED_CSV_PERF {}",
            serde_json::json!({"count":count,"columns":40,"bytes":text.len(),"openSession":summarize(opening.clone()),"coldIndex":summarize(cold.clone()),"warmIndex":summarize(warm.clone()),"rows":summarize(rows.clone()),"search":summarize(search.clone()),"saveOrder":summarize(writes.clone()),"recovery":summarize(recovery.clone()),"queryWork":query_work,"saveWork":save_work,"recoveryWork":recovery_work,"samples":{"openSession":opening,"coldIndex":cold,"warmIndex":warm,"rows":rows,"search":search,"saveOrder":writes,"recovery":recovery}})
        );
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
