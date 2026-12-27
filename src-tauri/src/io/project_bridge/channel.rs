//! A cancelled transfer always retires its OVERLAPPED before the buffers leave scope.
use super::security::CLIENT_ACCESS;
use super::wide;
use std::io::{Error, ErrorKind, Result as IoResult};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr;
use std::sync::Arc;
use std::time::Instant;
use windows_sys::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
    ERROR_PIPE_NOT_CONNECTED, ERROR_SEM_TIMEOUT, HANDLE, INVALID_HANDLE_VALUE, WAIT_FAILED,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, ReadFile, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT, WriteFile,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, DisconnectNamedPipe, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{
    CreateEventW, INFINITE, ResetEvent, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
};

pub(super) fn event() -> IoResult<OwnedHandle> {
    let raw = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    if raw.is_null() {
        return Err(Error::last_os_error());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(super) fn signal(event: &OwnedHandle) -> IoResult<()> {
    if unsafe { SetEvent(event.as_raw_handle()) } == 0 {
        return Err(Error::last_os_error());
    }
    Ok(())
}

fn remaining(end: Instant) -> IoResult<u32> {
    let duration = end.saturating_duration_since(Instant::now());
    if duration.is_zero() {
        return Err(ErrorKind::TimedOut.into());
    }
    // All caller deadlines are already capped at one minute. A zero wait
    // selects the pipe's default timeout rather than an immediate deadline.
    Ok(duration.as_millis().max(1) as u32)
}

pub(super) fn open(name: &str, end: Instant) -> IoResult<Option<OwnedHandle>> {
    let name = wide(name);
    loop {
        remaining(end)?;
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                CLIENT_ACCESS,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                ptr::null_mut(),
            )
        };
        if raw != INVALID_HANDLE_VALUE {
            return Ok(Some(unsafe { OwnedHandle::from_raw_handle(raw) }));
        }
        let error = Error::last_os_error();
        match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_FILE_NOT_FOUND) => return Ok(None),
            Some(ERROR_PIPE_BUSY) => {}
            _ => return Err(error),
        }
        // Contenders can win a newly available instance. Waiting here is safe
        // only before opening a handle and before sending any user data.
        if unsafe { WaitNamedPipeW(name.as_ptr(), remaining(end)?) } == 0 {
            let error = Error::last_os_error();
            return match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_FILE_NOT_FOUND) => Ok(None),
                Some(ERROR_SEM_TIMEOUT) => Err(Error::new(ErrorKind::TimedOut, error)),
                _ => Err(error),
            };
        }
    }
}

pub(super) struct Channel {
    pub pipe: OwnedHandle,
    stop: Option<Arc<OwnedHandle>>,
    completed: OwnedHandle,
}

impl Channel {
    pub fn new(pipe: OwnedHandle, stop: Option<Arc<OwnedHandle>>) -> IoResult<Self> {
        Ok(Self {
            pipe,
            stop,
            completed: event()?,
        })
    }

    pub fn active(&self) -> IoResult<()> {
        if let Some(stop) = &self.stop {
            match unsafe { WaitForSingleObject(stop.as_raw_handle(), 0) } {
                WAIT_TIMEOUT => {}
                WAIT_OBJECT_0 => return Err(ErrorKind::Interrupted.into()),
                _ => return Err(Error::last_os_error()),
            }
        }
        Ok(())
    }

    // The listener owns all pipe I/O. Its worker may wake this wait once to request
    // publication. Shutdown takes priority over both worker events.
    pub fn wait_for(
        &self,
        handle: HANDLE,
        confirmation: Option<&OwnedHandle>,
        end: Option<Instant>,
    ) -> IoResult<bool> {
        let millis = end.map(remaining).transpose()?.unwrap_or(INFINITE);
        let (result, completed) = if let Some(stop) = &self.stop {
            let handles = [
                stop.as_raw_handle(),
                handle,
                confirmation.map_or(ptr::null_mut(), AsRawHandle::as_raw_handle),
            ];
            let count = if confirmation.is_some() { 3 } else { 2 };
            (
                unsafe { WaitForMultipleObjects(count, handles.as_ptr(), 0, millis) },
                WAIT_OBJECT_0 + 1,
            )
        } else {
            (
                unsafe { WaitForSingleObject(handle, millis) },
                WAIT_OBJECT_0,
            )
        };
        if result == completed {
            return Ok(false);
        }
        if confirmation.is_some() && result == completed + 1 {
            return Ok(true);
        }
        Err(match result {
            WAIT_TIMEOUT => ErrorKind::TimedOut.into(),
            WAIT_FAILED => Error::last_os_error(),
            _ => ErrorKind::Interrupted.into(),
        })
    }

    fn transfer(
        &self,
        end: Option<Instant>,
        start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32,
    ) -> IoResult<usize> {
        self.active()?;
        if let Some(end) = end {
            remaining(end)?;
        }
        let pipe = self.pipe.as_raw_handle();
        let event = self.completed.as_raw_handle();
        let mut operation = OVERLAPPED {
            hEvent: event,
            ..Default::default()
        };
        let operation = ptr::from_mut(&mut operation);
        if unsafe { ResetEvent(event) } == 0 {
            return Err(Error::last_os_error());
        }
        let mut count = 0;
        if start(pipe, operation) == 0 {
            let error = Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
            if let Err(error) = self.wait_for(event, None, end) {
                // Cancellation may lose the race to normal completion. In both cases
                // the kernel must finish using this exact OVERLAPPED and buffer.
                unsafe {
                    CancelIoEx(pipe, operation);
                    GetOverlappedResult(pipe, operation, &mut count, 1);
                }
                return Err(error);
            }
        }
        if unsafe { GetOverlappedResult(pipe, operation, &mut count, 0) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(count as usize)
    }

    pub fn accept(&self) -> IoResult<()> {
        match self.transfer(None, |pipe, op| unsafe { ConnectNamedPipe(pipe, op) }) {
            Ok(_) => Ok(()),
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub fn disconnect(&self) -> IoResult<()> {
        if unsafe { DisconnectNamedPipe(self.pipe.as_raw_handle()) } == 0 {
            let error = Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_PIPE_NOT_CONNECTED as i32) {
                return Err(error);
            }
        }
        Ok(())
    }

    pub fn read(&self, mut bytes: &mut [u8], end: Instant) -> IoResult<()> {
        while !bytes.is_empty() {
            let count = self.transfer(Some(end), |pipe, op| unsafe {
                ReadFile(
                    pipe,
                    bytes.as_mut_ptr(),
                    bytes.len().min(65_536) as u32,
                    ptr::null_mut(),
                    op,
                )
            })?;
            if count == 0 {
                return Err(ErrorKind::UnexpectedEof.into());
            }
            bytes = &mut bytes[count..];
        }
        Ok(())
    }

    pub fn write(&self, mut bytes: &[u8], end: Instant) -> IoResult<()> {
        while !bytes.is_empty() {
            let count = self.transfer(Some(end), |pipe, op| unsafe {
                WriteFile(
                    pipe,
                    bytes.as_ptr(),
                    bytes.len().min(65_536) as u32,
                    ptr::null_mut(),
                    op,
                )
            })?;
            if count == 0 {
                return Err(ErrorKind::WriteZero.into());
            }
            bytes = &bytes[count..];
        }
        Ok(())
    }
}
