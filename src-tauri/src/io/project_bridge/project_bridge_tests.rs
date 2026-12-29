use super::{DirectoryId, try_claim_project};
use crate::errors::AppResult;
use crate::io::{self, ProjectBridge};
use crate::test_support::TestWorkspace;
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{Error, ErrorKind, Read, Result as IoResult, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use std::{env, process, thread};
use windows_sys::Win32::Foundation::{ERROR_SEM_TIMEOUT, ERROR_SHARING_VIOLATION};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    FILE_DISPOSITION_INFO_EX, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_DATA, FILE_SHARE_READ,
    FILE_WRITE_DATA, FileDispositionInfoEx, SYNCHRONIZE, SetFileInformationByHandle,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};

const PROBE_ROOT: &str = "PYXIS_TEST_PROJECT_BRIDGE_ROOT";
const PROBE_PIPE: &str = "PYXIS_TEST_PROJECT_BRIDGE_PIPE";
const WAIT: Duration = Duration::from_secs(10);
static ACTIVE: AtomicBool = AtomicBool::new(false);

fn call(
    root: &Path,
    request: &Value,
    timeout: Duration,
    cancelled: &AtomicBool,
) -> AppResult<Option<Value>> {
    io::call_project_bridge(DirectoryId::resolve(root)?, request, timeout, cancelled)
}

fn open_probe(endpoint: &str, wait: Duration) -> IoResult<File> {
    // EOF can reach the previous probe before the listener posts its next accept.
    // Each fixture has one raw client, so wait for readiness and open exactly once.
    let name: Vec<u16> = endpoint.encode_utf16().chain([0]).collect();
    let millis = u32::try_from(wait.as_millis()).unwrap();
    if unsafe { WaitNamedPipeW(name.as_ptr(), millis) } == 0 {
        return Err(Error::last_os_error());
    }
    OpenOptions::new()
        .access_mode(FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE)
        .open(endpoint)
}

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
        let pipe = open_probe(&env::var(PROBE_PIPE).unwrap(), WAIT)
            .expect("connect to the desktop owning the project");
        let mut pid = 0;
        assert_ne!(
            unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) },
            0
        );
        eprintln!("DESKTOP_PID={pid}");
        drop(pipe);
        let request = json!({"text":"星界🚀".repeat(32_768)});
        let result = call(Path::new(&root), &request, WAIT, &ACTIVE)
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
    let bridge: ProjectBridge = io::start_project_bridge(&owner, move |pid, input, confirm| {
        confirm().unwrap();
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
    assert!(call(&work, &Value::Null, WAIT, &ACTIVE).unwrap().is_none());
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
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        input
    })
    .unwrap();
    let duplicate = io::start_project_bridge(&owner, |_, value, _| value);
    assert_eq!(duplicate.unwrap_err().code(), "bridge.in_use");
    let root = outside.join("Renamed");
    fs::rename(&original, &root).unwrap();
    fs::create_dir(&original).unwrap();
    assert!(
        call(&original, &Value::Null, WAIT, &ACTIVE)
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
                    call(&path, &json!(index), WAIT, &ACTIVE).unwrap().unwrap(),
                    index
                );
            });
        }
    });
    assert_eq!(count.load(Ordering::SeqCst), 4);
    drop(bridge);
    let next = io::start_project_bridge(&owner, |_, _, _| json!("new")).unwrap();
    assert_eq!(
        call(&root, &Value::Null, WAIT, &ACTIVE).unwrap().unwrap(),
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
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
        started.send(input).unwrap();
        ready.lock().unwrap().recv_timeout(WAIT).unwrap();
        finished.send(()).unwrap();
        Value::Null
    })
    .unwrap();
    let request = json!({"id":123});
    thread::scope(|scope| {
        let result = scope.spawn(|| call(&work, &request, Duration::from_millis(750), &ACTIVE));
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
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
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
        call(&work, &large, WAIT, &ACTIVE).unwrap_err().code(),
        "bridge.request_too_large"
    );
    assert_eq!(
        call(&work, &Value::Null, Duration::ZERO, &ACTIVE)
            .unwrap_err()
            .code(),
        "bridge.timeout"
    );
    assert!(calls.try_recv().is_err());
    assert_eq!(
        call(&work, &Value::Null, WAIT, &ACTIVE).unwrap_err().code(),
        "bridge.uncertain"
    );
    assert_eq!(
        call(&work, &json!("next"), WAIT, &ACTIVE).unwrap().unwrap(),
        "ok"
    );
    assert_eq!(calls.try_iter().count(), 2);
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

// The helper has already exited, but a background reader can keep its image open.
// Wait for DELETE access only. POSIX unlink releases our test directory immediately
// while allowing compatible readers to finish using their own handles.
fn retire_probe(image: &Path, mut wait: impl FnMut() -> bool) -> IoResult<()> {
    let mut options = File::options();
    options
        .access_mode(DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let file = loop {
        match options.open(image) {
            Err(error)
                if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) && wait() => {}
            result => break result?,
        }
    };
    let info = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            (&raw const info).cast(),
            size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    } == 0
    {
        return Err(Error::last_os_error());
    }
    Ok(())
}

// Observing the directory distinguishes a successful unlink from a pending deletion.
fn probe_listed(image: &Path) -> IoResult<bool> {
    let name = image.file_name().unwrap();
    for entry in fs::read_dir(image.parent().unwrap())? {
        if entry?.file_name() == name {
            return Ok(true);
        }
    }
    Ok(false)
}

#[test]
fn probe_cleanup_waits_for_delete_access_and_reports_a_permanent_observer() {
    let work = TestWorkspace::new("project_bridge_retire");
    let image = work.join("another_program.exe");
    fs::write(&image, b"probe").unwrap();
    let mut observer = Some(
        File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&image)
            .unwrap(),
    );
    let blocked = retire_probe(&image, || false).unwrap_err();
    assert_eq!(blocked.raw_os_error(), Some(ERROR_SHARING_VIOLATION as i32));
    assert_eq!(fs::read(&image).unwrap(), b"probe");
    retire_probe(&image, || {
        assert_eq!(fs::read(&image).unwrap(), b"probe");
        drop(observer.take().expect("release the observer exactly once"));
        true
    })
    .unwrap();
    assert!(observer.is_none());
    assert!(!image.try_exists().unwrap());
    assert_eq!(
        retire_probe(&image, || panic!("not a sharing conflict"))
            .unwrap_err()
            .kind(),
        ErrorKind::NotFound
    );
    work.close().unwrap();
}

#[test]
fn probe_cleanup_accepts_a_reader_that_shares_delete_access() {
    let work = TestWorkspace::new("project_bridge_reader");
    let image = work.join("another_program.exe");
    fs::write(&image, b"probe").unwrap();
    let mut observer = File::open(&image).unwrap();
    assert!(probe_listed(&image).unwrap());
    retire_probe(&image, || panic!("the observer permits deletion")).unwrap();
    let mut bytes = Vec::new();
    observer.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"probe");
    assert!(
        !probe_listed(&image).unwrap(),
        "a cooperative reader must not hold the workspace open"
    );
    drop(observer);
    assert!(!probe_listed(&image).unwrap());
    assert!(!image.try_exists().unwrap());
    work.close().unwrap();
}

#[test]
fn a_different_executable_cannot_read_the_greeting_or_send_a_request() {
    if let Some(root) = env::var_os(PROBE_ROOT) {
        let mut pipe = open_probe(&env::var(PROBE_PIPE).unwrap(), WAIT).unwrap();
        let mut hello = [0; 1];
        assert!(matches!(pipe.read(&mut hello), Ok(0) | Err(_)));
        drop(pipe);
        let result = call(
            Path::new(&root),
            &json!({"private":"do not send"}),
            WAIT,
            &ACTIVE,
        );
        assert_eq!(result.unwrap_err().code(), "bridge.untrusted_peer");
        eprintln!("UNTRUSTED_PEER_REJECTED");
        return;
    }
    let work = TestWorkspace::new("project_bridge_peer");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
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
    let deadline = Instant::now() + Duration::from_secs(60);
    retire_probe(&copy, || {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
        true
    })
    .unwrap();
    assert!(!probe_listed(&copy).unwrap());
    work.close().unwrap();
}

#[test]
fn an_unfinished_frame_is_cancelled_on_close_without_a_dispatch() {
    let work = TestWorkspace::new("project_bridge_half");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (started, calls) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
        started.send(()).unwrap();
        input
    })
    .unwrap();
    let mut pipe = open_probe(&endpoint, WAIT).unwrap();
    pipe.read_exact(&mut [0; 1]).unwrap();
    pipe.write_all(&[1, 2]).unwrap();
    // A half-frame keeps the only instance busy until the listener is closed.
    let blocked = open_probe(&endpoint, Duration::from_millis(50)).unwrap_err();
    assert_eq!(blocked.raw_os_error(), Some(ERROR_SEM_TIMEOUT as i32));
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
    let bridge = io::start_project_bridge(&owner, move |_, input, _| {
        started.send(()).unwrap();
        input
    })
    .unwrap();
    let greeting = concat!("PyxisAdAstra/2/", env!("CARGO_PKG_VERSION")).as_bytes();
    for (pid, length, payload) in [
        (process::id().wrapping_add(1), 2u32, "{}"),
        (process::id(), 8 * 1024 * 1024 + 1, ""),
        (process::id(), 1, "["),
    ] {
        let mut pipe = open_probe(&endpoint, WAIT).unwrap();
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
        call(&work, &json!("accepted"), WAIT, &ACTIVE)
            .unwrap()
            .unwrap(),
        "accepted"
    );
    assert_eq!(calls.try_iter().count(), 1);
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn a_disconnected_caller_cannot_publish_after_desktop_preparation() {
    let work = TestWorkspace::new("project_bridge_publish");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let (prepared, waiting) = mpsc::channel();
    let (release, prepare) = mpsc::channel();
    let prepare = Mutex::new(prepare);
    let (finished, observed) = mpsc::channel();
    let file = work.join("published");
    let bridge = io::start_project_bridge(&owner, move |_, _, confirm| {
        prepared.send(()).unwrap();
        prepare.lock().unwrap().recv_timeout(WAIT).unwrap();
        let outcome = confirm().map(|()| fs::write(&file, "committed").unwrap());
        finished
            .send(outcome.err().map(|error| error.code()))
            .unwrap();
        Value::Null
    })
    .unwrap();
    thread::scope(|scope| {
        let client =
            scope.spawn(|| call(&work, &json!("write"), Duration::from_millis(750), &ACTIVE));
        waiting.recv_timeout(WAIT).unwrap();
        assert_eq!(
            client.join().unwrap().unwrap_err().code(),
            "bridge.uncertain"
        );
    });
    release.send(()).unwrap();
    let failure = observed.recv_timeout(WAIT).unwrap();
    assert!(
        !work.join("published").exists(),
        "Caller left before publication"
    );
    assert_eq!(failure, Some("bridge.cancelled"));
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

#[test]
fn cancellation_is_sampled_at_publication_and_cannot_revoke_a_committed_write() {
    let work = TestWorkspace::new("project_bridge_cancel");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let (reached, stage) = mpsc::channel();
    let (advance, resume) = mpsc::channel();
    let resume = Mutex::new(resume);
    let count = Arc::new(AtomicUsize::new(0));
    let writes = Arc::clone(&count);
    let bridge = io::start_project_bridge(&owner, move |_, request, confirm| {
        if request == "read" {
            return json!(true);
        }
        reached.send("prepared").unwrap();
        resume.lock().unwrap().recv_timeout(WAIT).unwrap();
        if let Err(error) = confirm() {
            return json!(error.code());
        }
        writes.fetch_add(1, Ordering::SeqCst);
        reached.send("committed").unwrap();
        resume.lock().unwrap().recv_timeout(WAIT).unwrap();
        json!("committed")
    })
    .unwrap();
    for cancel_before in [true, false] {
        let cancelled = AtomicBool::new(false);
        thread::scope(|scope| {
            let client = scope.spawn(|| call(&work, &json!("write"), WAIT, &cancelled));
            assert_eq!(stage.recv_timeout(WAIT).unwrap(), "prepared");
            if !cancel_before {
                advance.send(()).unwrap();
                assert_eq!(stage.recv_timeout(WAIT).unwrap(), "committed");
            }
            cancelled.store(true, Ordering::Release);
            advance.send(()).unwrap();
            let result = client.join().unwrap().unwrap().unwrap();
            assert_eq!(
                result,
                if cancel_before {
                    "plan.cancelled"
                } else {
                    "committed"
                }
            );
        });
        assert_eq!(count.load(Ordering::SeqCst), usize::from(!cancel_before));
        assert_eq!(
            call(&work, &json!("read"), WAIT, &cancelled).unwrap(),
            Some(json!(true))
        );
    }
    drop(bridge);
    drop(owner);
    work.close().unwrap();
}

fn request_publication(endpoint: &str) -> File {
    let mut pipe = open_probe(endpoint, WAIT).unwrap();
    let greeting = concat!("PyxisAdAstra/2/", env!("CARGO_PKG_VERSION")).as_bytes();
    let mut hello = vec![0; greeting.len()];
    pipe.read_exact(&mut hello).unwrap();
    assert_eq!(hello, greeting);
    let mut packet = process::id().to_le_bytes().to_vec();
    packet.extend_from_slice(&2u32.to_le_bytes());
    packet.extend_from_slice(b"{}");
    pipe.write_all(&packet).unwrap();
    let mut check = [0; 8];
    pipe.read_exact(&mut check).unwrap();
    assert_eq!(check[..4], process::id().to_le_bytes());
    assert_eq!(check[4..], 0u32.to_le_bytes());
    pipe
}

#[test]
fn invalid_or_missing_decisions_cannot_authorize_publication_or_block_shutdown() {
    let work = TestWorkspace::new("project_bridge_decision");
    let owner = try_claim_project(&work).unwrap().unwrap();
    let endpoint = owner.pipe_name();
    let (finished, outcomes) = mpsc::channel();
    let bridge = io::start_project_bridge(&owner, move |_, _, confirm| {
        let result = confirm();
        finished.send(result.is_ok()).unwrap();
        Value::Null
    })
    .unwrap();
    for (pid, data) in [
        (process::id().wrapping_add(1), "true"),
        (process::id(), ""),
        (process::id(), "null"),
        (process::id(), "true  "),
    ] {
        let mut pipe = request_publication(&endpoint);
        let mut packet = pid.to_le_bytes().to_vec();
        packet.extend_from_slice(&(data.len() as u32).to_le_bytes());
        packet.extend_from_slice(data.as_bytes());
        pipe.write_all(&packet).unwrap();
        assert!(matches!(pipe.read(&mut [0; 1]), Ok(0) | Err(_)));
        assert!(!outcomes.recv_timeout(WAIT).unwrap());
    }
    let mut stalled = request_publication(&endpoint);
    assert!(!outcomes.recv_timeout(WAIT).unwrap());
    assert!(matches!(stalled.read(&mut [0; 1]), Ok(0) | Err(_)));
    drop(stalled);
    let interrupted = request_publication(&endpoint);
    let start = Instant::now();
    drop(bridge);
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(!outcomes.recv_timeout(WAIT).unwrap());
    drop(interrupted);
    drop(owner);
    work.close().unwrap();
}
