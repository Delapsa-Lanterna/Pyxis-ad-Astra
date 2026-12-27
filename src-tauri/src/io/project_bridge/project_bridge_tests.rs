use super::try_claim_project;
use crate::io::{self, ProjectBridge};
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use std::{env, process, thread};
use windows_sys::Win32::Storage::FileSystem::{FILE_READ_DATA, FILE_WRITE_DATA, SYNCHRONIZE};
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;

const PROBE_ROOT: &str = "PYXIS_TEST_PROJECT_BRIDGE_ROOT";
const PROBE_PIPE: &str = "PYXIS_TEST_PROJECT_BRIDGE_PIPE";
const WAIT: Duration = Duration::from_secs(10);

fn child(exe: &Path, root: &Path, pipe: &str) -> String {
    let output = Command::new(exe)
        .args(["--exact", thread::current().name().unwrap(), "--nocapture"])
        .env(PROBE_ROOT, root)
        .env(PROBE_PIPE, pipe)
        .output()
        .unwrap();
    let log = String::from_utf8(output.stderr).unwrap();
    assert!(output.status.success(), "{log}");
    log
}

#[test]
fn another_process_can_reach_the_desktop_owning_the_physical_project() {
    if let Some(root) = env::var_os(PROBE_ROOT) {
        assert!(try_claim_project(Path::new(&root)).unwrap().is_none());
        let pipe = OpenOptions::new()
            .access_mode(FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE)
            .open(env::var_os(PROBE_PIPE).unwrap())
            .expect("connect to the desktop owning the project");
        let mut pid = 0;
        assert_ne!(
            unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) },
            0
        );
        eprintln!("DESKTOP_PID={pid}");
        drop(pipe);
        let request = json!({"text":"星界🚀".repeat(32_768)});
        let result = io::call_project_bridge(Path::new(&root), &request, WAIT)
            .unwrap()
            .unwrap();
        assert_eq!(result["client"], process::id());
        assert_eq!(result["server"], pid);
        assert_eq!(result["payload"], request);
        return;
    }
    let work = TestWorkspace::new("project_bridge");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = format!(
        r"\\.\pipe\PyxisAdAstra.Project.{:016x}.{:032x}",
        owner.id.volume, owner.id.file
    );
    let (reported, calls) = mpsc::channel();
    let bridge: ProjectBridge = io::start_project_bridge(&owner, move |pid, input| {
        reported.send(pid).unwrap();
        json!({"client":pid,"server":process::id(),"payload":input})
    })
    .unwrap();
    let log = child(&env::current_exe().unwrap(), &work, &endpoint);
    assert!(
        log.lines()
            .any(|line| line == format!("DESKTOP_PID={}", process::id()))
    );
    assert_ne!(calls.try_recv().unwrap(), process::id());
    assert!(calls.try_recv().is_err());
    drop(bridge);
    assert!(
        io::call_project_bridge(&work, &Value::Null, WAIT)
            .unwrap()
            .is_none()
    );
    drop(owner);
    work.close().unwrap();
}

#[test]
fn concurrent_calls_follow_a_renamed_directory_and_release_the_single_listener() {
    let (work, outside, alias) = TestWorkspace::junction("project_bridge_alias", "alias");
    let original = outside.join("项目");
    fs::create_dir(&original).unwrap();
    let owner = try_claim_project(&original).unwrap().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let calls = Arc::clone(&count);
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        calls.fetch_add(1, Ordering::SeqCst);
        input
    })
    .unwrap();
    let duplicate = io::start_project_bridge(&owner, |_, value| value);
    assert_eq!(duplicate.unwrap_err().code(), "bridge.in_use");
    let root = outside.join("Renamed");
    fs::rename(&original, &root).unwrap();
    fs::create_dir(&original).unwrap();
    assert!(
        io::call_project_bridge(&original, &Value::Null, WAIT)
            .unwrap()
            .is_none()
    );
    let paths = [
        root.clone(),
        alias.join("RENAMED"),
        alias.join("Renamed"),
        root.clone(),
    ];
    thread::scope(|scope| {
        for (index, path) in paths.into_iter().enumerate() {
            scope.spawn(move || {
                assert_eq!(
                    io::call_project_bridge(&path, &json!(index), WAIT)
                        .unwrap()
                        .unwrap(),
                    index
                );
            });
        }
    });
    assert_eq!(count.load(Ordering::SeqCst), 4);
    drop(bridge);
    let next = io::start_project_bridge(&owner, |_, _| json!("new")).unwrap();
    assert_eq!(
        io::call_project_bridge(&root, &Value::Null, WAIT)
            .unwrap()
            .unwrap(),
        "new"
    );
    drop(next);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn a_request_timeout_is_uncertain_and_never_replays_or_blocks_listener_release() {
    let work = TestWorkspace::new("project_bridge_timeout");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let (started, calls) = mpsc::channel();
    let (finished, completed) = mpsc::channel();
    let (gate, ready) = mpsc::channel();
    let ready = Mutex::new(ready);
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        started.send(input).unwrap();
        ready.lock().unwrap().recv_timeout(WAIT).unwrap();
        finished.send(()).unwrap();
        Value::Null
    })
    .unwrap();
    let request = json!({"id":123});
    thread::scope(|scope| {
        let result =
            scope.spawn(|| io::call_project_bridge(&work, &request, Duration::from_millis(750)));
        assert_eq!(calls.recv_timeout(WAIT).unwrap(), request);
        assert_eq!(
            result.join().unwrap().unwrap_err().code(),
            "bridge.uncertain"
        );
    });
    let start = Instant::now();
    drop(bridge);
    assert!(start.elapsed() < Duration::from_secs(3));
    gate.send(()).unwrap();
    completed.recv_timeout(WAIT).unwrap();
    assert!(calls.try_recv().is_err());
    drop(owner);
    work.close().unwrap();
}

#[test]
fn sizes_are_bounded_on_both_sides_and_invalid_input_never_reaches_the_handler() {
    let work = TestWorkspace::new("project_bridge_max");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        started.send(()).unwrap();
        if input.is_null() {
            Value::String("x".repeat(16 * 1024 * 1024))
        } else {
            json!("ok")
        }
    })
    .unwrap();
    let large = Value::String("x".repeat(8 * 1024 * 1024));
    assert_eq!(
        io::call_project_bridge(&work, &large, WAIT)
            .unwrap_err()
            .code(),
        "bridge.request_too_large"
    );
    assert_eq!(
        io::call_project_bridge(&work, &Value::Null, Duration::ZERO)
            .unwrap_err()
            .code(),
        "bridge.timeout"
    );
    assert!(calls.try_recv().is_err());
    assert_eq!(
        io::call_project_bridge(&work, &Value::Null, WAIT)
            .unwrap_err()
            .code(),
        "bridge.uncertain"
    );
    assert_eq!(
        io::call_project_bridge(&work, &json!("next"), WAIT)
            .unwrap()
            .unwrap(),
        "ok"
    );
    assert_eq!(calls.try_iter().count(), 2);
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn a_different_executable_cannot_read_the_greeting_or_send_a_request() {
    if let Some(root) = env::var_os(PROBE_ROOT) {
        let mut pipe = OpenOptions::new()
            .access_mode(FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE)
            .open(env::var_os(PROBE_PIPE).unwrap())
            .unwrap();
        let mut hello = [0; 1];
        assert!(matches!(pipe.read(&mut hello), Ok(0) | Err(_)));
        drop(pipe);
        let result =
            io::call_project_bridge(Path::new(&root), &json!({"private":"do not send"}), WAIT);
        assert_eq!(result.unwrap_err().code(), "bridge.untrusted_peer");
        eprintln!("UNTRUSTED_PEER_REJECTED");
        return;
    }
    let work = TestWorkspace::new("project_bridge_peer");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        started.send(()).unwrap();
        input
    })
    .unwrap();
    let copy = work.join("another_program.exe");
    fs::copy(env::current_exe().unwrap(), &copy).unwrap();
    let output = child(&copy, &work, &endpoint);
    assert!(output.lines().any(|line| line == "UNTRUSTED_PEER_REJECTED"));
    assert!(calls.try_recv().is_err());
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn an_unfinished_frame_is_cancelled_on_close_without_a_dispatch() {
    let work = TestWorkspace::new("project_bridge_half");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        started.send(()).unwrap();
        input
    })
    .unwrap();
    let mut pipe = OpenOptions::new()
        .access_mode(FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE)
        .open(endpoint)
        .unwrap();
    pipe.read_exact(&mut [0; 1]).unwrap();
    pipe.write_all(&[1, 2]).unwrap();
    let start = Instant::now();
    drop(bridge);
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(calls.try_recv().is_err());
    drop(pipe);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn the_pipe_rejects_forged_malformed_or_oversized_frames() {
    let work = TestWorkspace::new("project_bridge_protocol");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input| {
        started.send(()).unwrap();
        input
    })
    .unwrap();
    let greeting = concat!("PyxisAdAstra/1/", env!("CARGO_PKG_VERSION")).as_bytes();
    for (pid, length, payload) in [
        (process::id().wrapping_add(1), 2u32, "{}"),
        (process::id(), 8 * 1024 * 1024 + 1, ""),
        (process::id(), 1, "["),
    ] {
        let mut pipe = OpenOptions::new()
            .access_mode(FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE)
            .open(&endpoint)
            .unwrap();
        let mut hello = vec![0; greeting.len()];
        pipe.read_exact(&mut hello).unwrap();
        assert_eq!(hello, greeting);
        let mut packet = pid.to_le_bytes().to_vec();
        packet.extend_from_slice(&length.to_le_bytes());
        packet.extend_from_slice(payload.as_bytes());
        pipe.write_all(&packet).unwrap();
        assert!(matches!(pipe.read(&mut [0; 1]), Ok(0) | Err(_)));
        drop(pipe);
        assert!(calls.try_recv().is_err());
    }
    assert_eq!(
        io::call_project_bridge(&work, &json!("accepted"), WAIT)
            .unwrap()
            .unwrap(),
        "accepted"
    );
    assert_eq!(calls.try_iter().count(), 1);
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}
