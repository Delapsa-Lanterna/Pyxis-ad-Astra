use super::SaveWindow;
use crate::errors::AppResult;
use crate::models::performance_monitor::PerformanceSample;
use crate::models::{CommittedWriteEvent, ProjectSyncDelivery};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Instant;
use tauri::ipc::InvokeResponseBody;

// A subscriber may join or change while serialization is interrupted. Prepare both views before
// taking the shared queue lock, then select the view for each subscriber present at publication.
pub(super) struct PreparedDelivery {
    shared: Vec<u8>,
    with_text: Option<Vec<u8>>,
    timing: Option<DeliveryTiming>,
}

#[derive(Clone, Copy)]
pub(super) struct DeliveryObserver {
    pub now: fn() -> f64,
    pub record: fn(String, PerformanceSample),
}

pub(super) fn prepare_frames<T: Serialize>(
    request_id: &str,
    event: CommittedWriteEvent<'_, T>,
    measure: bool,
) -> AppResult<PreparedDelivery> {
    let started = measure.then(Instant::now);
    let result = event.result;
    let has_text = event.result.changes.iter().any(|change| {
        change.after_text.is_some()
            || change
                .after_files
                .iter()
                .any(|file| !file.is_directory() && file.text.is_some())
    });
    let mut message = ProjectSyncDelivery::Saved {
        request_id: request_id.into(),
        event: serde_json::to_value(event)?,
    };
    let with_text = if has_text {
        let bytes = serde_json::to_vec(&message)?;
        let ProjectSyncDelivery::Saved { event, .. } = &mut message else {
            unreachable!()
        };
        let result = &mut event["result"];
        result["fileTextOmitted"] = Value::Bool(true);
        for change in result["changes"]
            .as_array_mut()
            .expect("serialized change list")
        {
            change["afterText"] = Value::Null;
            for file in change["afterFiles"]
                .as_array_mut()
                .expect("serialized directory entries")
            {
                file["text"] = Value::Null;
            }
        }
        Some(bytes)
    } else {
        None
    };
    let shared = serde_json::to_vec(&message)?;
    let timing = started.map(|started| DeliveryTiming {
        encode_ms: elapsed_ms(started),
        body_bytes: result
            .changes
            .iter()
            .map(|change| {
                change.after_text.as_ref().map_or(0, String::len)
                    + change
                        .after_files
                        .iter()
                        .filter_map(|file| file.text.as_ref())
                        .map(String::len)
                        .sum::<usize>()
            })
            .sum(),
        sent: Vec::new(),
    });
    Ok(PreparedDelivery {
        shared,
        with_text,
        timing,
    })
}

struct DeliveryTiming {
    encode_ms: f64,
    body_bytes: usize,
    sent: Vec<WindowSend>,
}
struct WindowSend {
    label: String,
    bytes: usize,
    text: bool,
    accepted: bool,
    started: Instant,
    duration: f64,
}

fn elapsed_ms(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

impl PreparedDelivery {
    pub(super) fn lock_start(&self) -> Option<Instant> {
        self.timing.as_ref().map(|_| Instant::now())
    }

    pub(super) fn send(&mut self, label: &str, window: &SaveWindow) -> AppResult<()> {
        let bytes = if window.file_text {
            self.with_text.as_ref().unwrap_or(&self.shared)
        } else {
            &self.shared
        };
        let started = self.timing.as_ref().map(|_| Instant::now());
        let result = window.channel.send(InvokeResponseBody::Raw(bytes.clone()));
        if let Some((timing, started)) = self.timing.as_mut().zip(started) {
            timing.sent.push(WindowSend {
                duration: elapsed_ms(started),
                started,
                label: label.into(),
                bytes: bytes.len(),
                text: window.file_text && self.with_text.is_some(),
                accepted: result.is_ok(),
            });
        }
        result?;
        Ok(())
    }

    pub(super) fn record(
        self,
        request_id: &str,
        locked: Option<Instant>,
        observer: Option<DeliveryObserver>,
    ) {
        let (Some(timing), Some(locked), Some(observer)) = (self.timing, locked, observer) else {
            return;
        };
        let full = self.with_text.as_ref().unwrap_or(&self.shared).len();
        for (label, sample) in timing.samples(request_id, full, locked, (observer.now)()) {
            (observer.record)(label, sample);
        }
    }
}

impl DeliveryTiming {
    // Keep sample assembly and the monitor mutex out of the save queue's critical section.
    fn samples(
        self,
        request_id: &str,
        full: usize,
        locked: Instant,
        now: f64,
    ) -> Vec<(String, PerformanceSample)> {
        let held_ms = elapsed_ms(locked);
        let mut records = Vec::with_capacity(self.sent.len() + 1);
        let (mut bytes, mut copies, mut failed) = (0usize, 0usize, 0usize);
        for send in self.sent {
            if send.accepted {
                bytes += send.bytes;
                copies += usize::from(send.text);
            } else {
                failed += 1;
            }
            records.push((
                send.label,
                PerformanceSample {
                    category: "delivery".into(),
                    name: "save.send".into(),
                    started_at: now - elapsed_ms(send.started),
                    duration: send.duration,
                    fields: BTreeMap::from([
                        ("request".into(), request_id.into()),
                        ("bytes".into(), send.bytes.into()),
                        ("fullBytes".into(), full.into()),
                        ("fileText".into(), usize::from(send.text).into()),
                        (
                            "status".into(),
                            if send.accepted { "ok" } else { "error" }.into(),
                        ),
                    ]),
                },
            ));
        }
        let accepted = records.len() - failed;
        records.push((
            "project".into(),
            PerformanceSample {
                category: "delivery".into(),
                name: "save.publish".into(),
                started_at: now - elapsed_ms(locked),
                duration: held_ms,
                fields: BTreeMap::from([
                    ("request".into(), request_id.into()),
                    ("encodeMs".into(), self.encode_ms.into()),
                    ("bytes".into(), bytes.into()),
                    ("fullBytes".into(), (accepted * full).into()),
                    ("accepted".into(), accepted.into()),
                    ("failed".into(), failed.into()),
                    ("fileTextCopies".into(), copies.into()),
                    (
                        "repeatedTextBytes".into(),
                        (copies.saturating_sub(1) * self.body_bytes).into(),
                    ),
                ]),
            },
        ));
        records
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{FileChangeKind, FileChangeRecord, FileSnapshot, WriteResult};
    use serde_json::json;
    use std::io::ErrorKind;
    use std::sync::mpsc;
    use tauri::Error;
    use tauri::ipc::Channel;

    fn event(result: &WriteResult) -> CommittedWriteEvent<'_, ()> {
        CommittedWriteEvent {
            origin_window_label: "main",
            mod_root: "M:/mod",
            session_id: Some("s1"),
            reason: "save",
            result,
        }
    }

    #[test]
    fn measures_exact_frames_per_window_and_keeps_files_out_of_unrelated_views() {
        let text = "舰船,\"a\"\n".repeat(32768);
        let file = FileChangeRecord {
            kind: FileChangeKind::File,
            before_path: "M:/mod/ships.csv".into(),
            after_path: "M:/mod/ships.csv".into(),
            before_exists: true,
            after_exists: true,
            before_text: Some("private previous".into()),
            before_data_base64: None,
            before_files: Vec::new(),
            after_text: Some(text.clone()),
            after_data_base64: None,
            after_files: Vec::new(),
        };
        let directory = FileChangeRecord {
            kind: FileChangeKind::Directory,
            before_path: "M:/mod/old".into(),
            after_path: "M:/mod/new".into(),
            before_text: None,
            after_text: None,
            after_files: vec![
                FileSnapshot {
                    rel_path: "note.txt".into(),
                    text: Some("说明".into()),
                    data_base64: None,
                },
                FileSnapshot {
                    rel_path: "empty.txt".into(),
                    text: Some(String::new()),
                    data_base64: None,
                },
                FileSnapshot {
                    rel_path: "image.png".into(),
                    text: None,
                    data_base64: Some("private binary".into()),
                },
            ],
            ..file.clone()
        };
        let result = WriteResult::from_changes(vec![file, directory]);
        let plain = prepare_frames("test", event(&result), false).unwrap();
        assert!(plain.lock_start().is_none());
        let full = plain.with_text.as_ref().unwrap();
        let original = serde_json::to_vec(&ProjectSyncDelivery::Saved {
            request_id: "test".into(),
            event: serde_json::to_value(event(&result)).unwrap(),
        })
        .unwrap();
        assert_eq!(full, &original);
        assert!(plain.shared.len() < 2048);
        for count in [1usize, 3, 5, 10] {
            let mut frames = prepare_frames("test", event(&result), true).unwrap();
            let (tx, rx) = mpsc::channel();
            let locked = frames.lock_start().unwrap();
            for i in 0..count {
                let sender = tx.clone();
                let window = SaveWindow {
                    root: None,
                    core_root: None,
                    file_text: matches!(i, 1 | 3),
                    channel: Channel::new(move |body| {
                        let InvokeResponseBody::Raw(bytes) = body else {
                            panic!("expected a saved frame")
                        };
                        sender.send(bytes).unwrap();
                        Ok(())
                    }),
                };
                frames.send(&format!("window-{i}"), &window).unwrap();
            }
            let disconnected = SaveWindow {
                root: None,
                core_root: None,
                file_text: true,
                channel: Channel::new(|_| Err(Error::Io(ErrorKind::BrokenPipe.into()))),
            };
            assert!(frames.send("disconnected", &disconnected).is_err());
            let samples = frames
                .timing
                .unwrap()
                .samples("test", full.len(), locked, 1_000.0);
            assert_eq!(samples.len(), count + 2);
            let mut received = 0;
            for (i, (label, sample)) in samples.iter().take(count).enumerate() {
                let bytes = rx.try_recv().unwrap();
                received += bytes.len();
                assert_eq!(label, &format!("window-{i}"));
                assert_eq!(sample.fields["bytes"], bytes.len());
                assert_eq!(sample.fields["status"], "ok");
                let delivery: Value = serde_json::from_slice(&bytes).unwrap();
                let actual = &delivery["event"]["result"];
                assert_eq!(actual["history"], json!(result.history));
                assert_eq!(actual["invalidation"], json!(result.invalidation));
                assert_eq!(actual["changes"][1]["afterFiles"][2]["binary"], true);
                assert!(!String::from_utf8_lossy(&bytes).contains("private"));
                if matches!(i, 1 | 3) {
                    assert_eq!(&bytes, full);
                    assert_eq!(actual["changes"][0]["afterText"], text);
                    assert_eq!(actual["changes"][1]["afterFiles"][0]["text"], "说明");
                    assert_eq!(actual["changes"][1]["afterFiles"][1]["text"], "");
                } else {
                    assert_eq!(bytes, plain.shared);
                    assert_eq!(actual["fileTextOmitted"], true);
                    assert!(actual["changes"][0]["afterText"].is_null());
                    assert!(actual["changes"][1]["afterFiles"][0]["text"].is_null());
                }
            }
            assert_eq!(samples[count].1.fields["status"], "error");
            let totals = &samples[count + 1].1.fields;
            assert_eq!(totals["accepted"], count);
            assert_eq!(totals["failed"], 1);
            assert_eq!(totals["bytes"], received);
            assert_eq!(totals["fullBytes"], count * original.len());
            assert_eq!(
                totals["fileTextCopies"],
                if count == 1 {
                    0
                } else if count == 3 {
                    1
                } else {
                    2
                }
            );
            assert_eq!(
                totals["repeatedTextBytes"],
                if count > 3 {
                    text.len() + "说明".len()
                } else {
                    0
                }
            );
            println!(
                "save frames {count} {received} {} {}",
                count * original.len(),
                totals["repeatedTextBytes"]
            );
        }
    }

    #[test]
    fn shares_one_frame_when_there_are_no_file_bodies() {
        let result = WriteResult::from_changes(Vec::new());
        let frames = prepare_frames("empty", event(&result), false).unwrap();
        assert!(frames.with_text.is_none());
        let message: Value = serde_json::from_slice(&frames.shared).unwrap();
        assert!(message["event"]["result"].get("fileTextOmitted").is_none());
    }
}
