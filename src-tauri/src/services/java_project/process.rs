use super::tasks::Task;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::java_project::JavaBuildLocation;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Error, Read, Seek, SeekFrom};
#[cfg(windows)]
use std::mem::offset_of;
#[cfg(windows)]
use std::os::windows::{
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::{ChildExt, CommandExt},
};
use std::path::Path;
#[cfg(windows)]
use std::process::Child;
use std::process::{Command, ExitStatus, Stdio};
use std::ptr;
use std::thread;
use std::time::Duration;
use tauri::Url;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, HANDLE, WAIT_OBJECT_0},
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
        JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    },
    System::Threading::{
        CREATE_NO_WINDOW, CREATE_SUSPENDED, INFINITE, OpenProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, ResumeThread, WaitForSingleObject,
    },
};
pub(super) const JAVA_ENCODING: [&str; 5] = [
    "-Dfile.encoding=UTF-8",
    "-Dstdout.encoding=UTF-8",
    "-Dstderr.encoding=UTF-8",
    "-Dsun.stdout.encoding=UTF-8",
    "-Dsun.stderr.encoding=UTF-8",
];

pub(super) fn run(task: Task<'_>, command: &mut Command, log: &Path) -> AppResult<ExitStatus> {
    let output = OpenOptions::new().create(true).append(true).open(log)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(output.try_clone()?))
        .stderr(Stdio::from(output));
    #[cfg(windows)]
    let job = Job::new()?;
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    task.check()?;
    let mut child = command
        .spawn()
        .map_err(|error| AppError::context("Start project operation", error.into()).at_path(log))?;
    #[cfg(windows)]
    if let Err(error) = task.check().and_then(|()| job.start(&child)) {
        child.kill()?;
        child.wait()?;
        return Err(error);
    }
    let result = loop {
        if task.cancelled() {
            #[cfg(windows)]
            job.finish()?;
            #[cfg(not(windows))]
            child.kill()?;
            break child.wait();
        }
        if let Some(status) = child.try_wait()? {
            #[cfg(windows)]
            job.finish()?;
            break Ok(status);
        }
        thread::sleep(Duration::from_millis(30));
    };
    result.map_err(Into::into)
}

pub(super) fn tail(path: &Path) -> AppResult<String> {
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(8192)))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let start = bytes
        .iter()
        .position(|byte| byte & 0xc0 != 0x80)
        .unwrap_or(bytes.len());
    Ok(String::from_utf8_lossy(&bytes[start..]).into_owned())
}
const MAX_LOCATIONS: usize = 500;
const MAX_LINE: usize = 64 * 1024;

// Keep the display tail small. A finished task can report its first errors far before that tail.
pub(super) fn completed(path: &Path) -> AppResult<(String, Vec<JavaBuildLocation>)> {
    let output = tail(path)?;
    if path.metadata()?.len() <= 8192 {
        let locations = locations(&output);
        return Ok((output, locations));
    }
    let mut input = BufReader::new(File::open(path)?);
    let mut line = Vec::new();
    let mut index = LocationIndex::default();
    while index.items.len() < MAX_LOCATIONS {
        line.clear();
        if input
            .by_ref()
            .take(MAX_LINE as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        if line.len() == MAX_LINE && !line.ends_with(b"\n") {
            input.skip_until(b'\n')?;
        }
        index.push(String::from_utf8_lossy(&line).trim_end());
    }
    Ok((output, index.finish()))
}

pub(super) fn locations(output: &str) -> Vec<JavaBuildLocation> {
    let mut index = LocationIndex::default();
    for line in output.lines() {
        index.push(line.trim_end());
    }
    index.finish()
}

#[derive(Default)]
struct LocationIndex {
    items: Vec<JavaBuildLocation>,
    pending: Option<JavaBuildLocation>,
    source_line: bool,
}
impl LocationIndex {
    fn push(&mut self, line: &str) {
        if self.items.len() == MAX_LOCATIONS {
            return;
        }
        if let Some(location) = parse_location(line.trim_start()) {
            self.flush();
            self.pending = Some(location);
            self.source_line = false;
        } else if let Some(pending) = &mut self.pending {
            if !self.source_line {
                self.source_line = true;
                return;
            }
            // javac copies tabs and pads with one space per other UTF-16 code unit before the caret.
            if pending.column.is_none()
                && let Some(prefix) = line.strip_suffix('^')
                && prefix.bytes().all(|byte| matches!(byte, b' ' | b'\t'))
            {
                pending.column = Some(prefix.len() + 1);
            }
            self.flush();
        }
    }
    fn flush(&mut self) {
        if let Some(item) = self.pending.take()
            && self.items.len() < MAX_LOCATIONS
            && !self.items.iter().any(|other| {
                other.path == item.path && other.line == item.line && other.column == item.column
            })
        {
            self.items.push(item);
        }
    }
    fn finish(mut self) -> Vec<JavaBuildLocation> {
        self.flush();
        self.items
    }
}

fn parse_location(text: &str) -> Option<JavaBuildLocation> {
    let prefix = text
        .strip_prefix("e: ")
        .or_else(|| text.strip_prefix("w: "))
        .unwrap_or(text);
    let (path, position) = prefix
        .strip_prefix("Build file '")
        .or_else(|| prefix.strip_prefix("Settings file '"))
        .and_then(|text| text.split_once("' line: "))
        .or_else(|| {
            [".java:", ".gradle.kts:", ".gradle:", ".kt:"]
                .iter()
                .find_map(|suffix| {
                    let end = prefix.find(suffix)? + suffix.len();
                    Some((&prefix[..end - 1], &prefix[end..]))
                })
        })?;
    let path = if path.starts_with("file:") {
        let file = Url::parse(path).ok()?.to_file_path().ok()?;
        io::forward_slash_path(&file)
    } else {
        path.to_owned()
    };
    if !Path::new(&path).is_absolute() {
        return None;
    }
    let (number, rest) = position.split_once([':', ' ']).unwrap_or((position, ""));
    let line = number.parse().ok().filter(|line: &usize| *line > 0)?;
    let (column, message) = rest
        .split_once(':')
        .and_then(|(number, message)| {
            number
                .trim()
                .parse()
                .ok()
                .filter(|column: &usize| *column > 0)
                .map(|column| (Some(column), message))
        })
        .unwrap_or((None, rest));
    Some(JavaBuildLocation {
        path,
        line,
        column,
        message: message.trim().chars().take(512).collect(),
    })
}
#[cfg(windows)]
struct Job(HANDLE);
#[cfg(windows)]
impl Job {
    fn new() -> AppResult<Self> {
        // The job owns only this invocation's descendants, including disposable Gradle JVMs.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return Err(Error::last_os_error().into());
        }
        let owned = Self(job);
        owned.limits(false)?;
        Ok(owned)
    }
    fn limits(&self, closing: bool) -> AppResult<()> {
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // In a private job a new child needs a live parent. At shutdown, prevent
        // the last worker from forking another process during enumeration.
        if closing {
            limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            limits.BasicLimitInformation.ActiveProcessLimit = 1;
        }
        if unsafe {
            SetInformationJobObject(
                self.0,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(Error::last_os_error().into());
        }
        Ok(())
    }
    fn start(&self, child: &Child) -> AppResult<()> {
        // Assign the suspended launcher before its first instruction. Even a short-lived
        // wrapper cannot start a helper outside the job between spawn and assignment.
        if unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) } == 0
            || unsafe { ResumeThread(child.main_thread_handle().as_raw_handle()) } == u32::MAX
        {
            return Err(Error::last_os_error().into());
        }
        Ok(())
    }
    fn active(&self) -> AppResult<u32> {
        let mut status = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        if unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicAccountingInformation,
                (&raw mut status).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(Error::last_os_error().into());
        }
        Ok(status.ActiveProcesses)
    }
    fn members(&self, capacity: u32) -> AppResult<Vec<OwnedHandle>> {
        // The Windows structure has a trailing array of pointer-sized process ids.
        // Use aligned storage for its header and the complete list in one query.
        const HEADER: usize =
            offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / size_of::<usize>();
        let mut list = vec![0usize; HEADER + capacity as usize];
        let size = size_of_val(list.as_slice()) as u32;
        if unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicProcessIdList,
                list.as_mut_ptr().cast(),
                size,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(Error::last_os_error().into());
        }
        // The nonzero capacity includes the first element declared by the Win32 type.
        let header = unsafe { &*list.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
        if header.NumberOfProcessIdsInList != header.NumberOfAssignedProcesses {
            return Err(Error::other("Incomplete build process list").into());
        }
        let mut members = Vec::new();
        for &id in &list[HEADER..HEADER + header.NumberOfProcessIdsInList as usize] {
            let raw = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    id as u32,
                )
            };
            if raw.is_null() {
                let error = Error::last_os_error();
                // A helper may have exited between enumeration and opening its handle.
                if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                    continue;
                }
                return Err(error.into());
            }
            let owned = unsafe { OwnedHandle::from_raw_handle(raw) };
            let mut member = 0;
            if unsafe { IsProcessInJob(raw, self.0, &mut member) } == 0 {
                return Err(Error::last_os_error().into());
            }
            // Never wait for an unrelated process reusing an old worker's PID.
            if member != 0 {
                members.push(owned);
            }
        }
        Ok(members)
    }
    fn finish(&self) -> AppResult<()> {
        if self.active()? == 0 {
            return Ok(());
        }
        self.limits(true)?;
        let count = self.active()?;
        if count == 0 {
            return Ok(());
        }
        // Job accounting can drop to zero before the workers release their files.
        // Retain the actual processes before termination and wait for every exit signal.
        let members = self.members(count)?;
        if unsafe { TerminateJobObject(self.0, 1) } == 0 {
            return Err(Error::last_os_error().into());
        }
        for process in members {
            if unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
                return Err(Error::last_os_error().into());
            }
        }
        Ok(())
    }
}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
