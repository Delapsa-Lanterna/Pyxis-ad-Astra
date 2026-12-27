//! Only the same signed-in account running this executable may exchange project data.
use super::wide;
use crate::io;
use std::ffi::OsString;
use std::io::{Error, ErrorKind, Result as IoResult};
use std::mem::size_of_val;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::ptr;
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAce, CopySid, GetTokenInformation,
    InitializeAcl, InitializeSecurityDescriptor, PSID, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
    SECURITY_MAX_SID_SIZE, SetSecurityDescriptorDacl, TOKEN_GROUPS, TOKEN_INFORMATION_CLASS,
    TOKEN_QUERY, TOKEN_USER, TokenLogonSid, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES, FILE_READ_DATA,
    FILE_WRITE_DATA, PIPE_ACCESS_DUPLEX, SYNCHRONIZE,
};
use windows_sys::Win32::System::Pipes::{
    CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
    PIPE_REJECT_REMOTE_CLIENTS,
};
use windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetProcessId, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW, WaitForSingleObject,
};

// GENERIC_WRITE also authorizes creating server instances. Grant only the data
// and attribute rights needed to exchange frames and identify the server.
pub(super) const CLIENT_ACCESS: u32 =
    FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;

fn checked(result: i32) -> IoResult<()> {
    if result == 0 {
        Err(Error::last_os_error())
    } else {
        Ok(())
    }
}

fn denied(message: &'static str) -> Error {
    Error::new(ErrorKind::PermissionDenied, message)
}

#[derive(PartialEq, Eq)]
struct Sid([u32; SECURITY_MAX_SID_SIZE as usize / 4]);

impl Sid {
    fn as_mut_ptr(&mut self) -> PSID {
        self.0.as_mut_ptr().cast()
    }

    fn read(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> IoResult<Self> {
        // The two token classes have a fixed header and exactly one inline SID.
        // Use pointer-aligned backing storage and copy before any backing data moves.
        const SIZE: usize = size_of::<TOKEN_GROUPS>() + SECURITY_MAX_SID_SIZE as usize;
        let mut data = [0usize; SIZE.div_ceil(size_of::<usize>())];
        let mut length = 0;
        let mut sid = Self([0; SECURITY_MAX_SID_SIZE as usize / 4]);
        unsafe {
            checked(GetTokenInformation(
                token,
                class,
                data.as_mut_ptr().cast(),
                size_of_val(&data) as u32,
                &mut length,
            ))?;
            let source = if class == TokenUser {
                (*data.as_ptr().cast::<TOKEN_USER>()).User.Sid
            } else {
                let group = &*data.as_ptr().cast::<TOKEN_GROUPS>();
                if group.GroupCount != 1 {
                    return Err(denied("Missing logon SID"));
                }
                group.Groups[0].Sid
            };
            checked(CopySid(SECURITY_MAX_SID_SIZE, sid.as_mut_ptr(), source))?;
        }
        Ok(sid)
    }
}

#[derive(PartialEq, Eq)]
struct Account {
    user: Sid,
    logon: Sid,
}

impl Account {
    fn read(process: HANDLE) -> IoResult<Self> {
        let mut raw = ptr::null_mut();
        // Successful OpenProcessToken returns one owned, non-inheritable handle.
        let token = unsafe {
            checked(OpenProcessToken(process, TOKEN_QUERY, &mut raw))?;
            OwnedHandle::from_raw_handle(raw)
        };
        Ok(Self {
            user: Sid::read(token.as_raw_handle(), TokenUser)?,
            logon: Sid::read(token.as_raw_handle(), TokenLogonSid)?,
        })
    }
}

pub(super) fn listener(name: &str) -> IoResult<OwnedHandle> {
    let name = wide(name);
    const SIZE: usize =
        size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() + SECURITY_MAX_SID_SIZE as usize;
    let mut account = Account::read(unsafe { GetCurrentProcess() })?;
    let mut storage = [0u32; SIZE.div_ceil(4)];
    let acl = storage.as_mut_ptr().cast();
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: ptr::from_mut(&mut descriptor).cast(),
        bInheritHandle: 0,
    };
    // Keep the absolute descriptor, the DACL and its SID alive through creation.
    // A single server instance stays open across all clients, excluding name reuse.
    unsafe {
        checked(InitializeAcl(
            acl,
            size_of_val(&storage) as u32,
            ACL_REVISION,
        ))?;
        checked(AddAccessAllowedAce(
            acl,
            ACL_REVISION,
            CLIENT_ACCESS,
            account.logon.as_mut_ptr(),
        ))?;
        checked(InitializeSecurityDescriptor(
            security.lpSecurityDescriptor,
            SECURITY_DESCRIPTOR_REVISION,
        ))?;
        checked(SetSecurityDescriptorDacl(
            security.lpSecurityDescriptor,
            1,
            acl,
            0,
        ))?;
        let raw = CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65_536,
            65_536,
            0,
            &security,
        );
        if raw == INVALID_HANDLE_VALUE {
            return Err(Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(raw))
    }
}

fn executable(process: HANDLE) -> IoResult<PathBuf> {
    let mut path = vec![0u16; 32_768];
    let mut len = path.len() as u32;
    checked(unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len) })?;
    Ok(OsString::from_wide(&path[..len as usize]).into())
}

pub(super) struct Peer {
    process: OwnedHandle,
    pub pid: u32,
}

impl Peer {
    pub fn server(pipe: &OwnedHandle) -> IoResult<Self> {
        let mut pid = 0;
        checked(unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) })?;
        Self::verify(pid)
    }

    pub fn client(pipe: &OwnedHandle) -> IoResult<Self> {
        let mut pid = 0;
        checked(unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid) })?;
        Self::verify(pid)
    }

    fn verify(pid: u32) -> IoResult<Self> {
        // Hold the queried process object throughout this exchange. A claimed
        // PID or an executable basename supplied by the peer is never authority.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
        if raw.is_null() {
            return Err(Error::last_os_error());
        }
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };
        let local = unsafe { GetCurrentProcess() };
        if unsafe { GetProcessId(raw) } != pid
            || Account::read(local)? != Account::read(raw)?
            || !io::same_physical_path(&executable(local)?, &executable(raw)?)
        {
            return Err(denied(
                "The pipe peer does not match the application and login",
            ));
        }
        let peer = Self { process, pid };
        peer.check(pid)?;
        Ok(peer)
    }

    pub fn check(&self, claimed: u32) -> IoResult<()> {
        if claimed != self.pid
            || unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } != WAIT_TIMEOUT
        {
            return Err(denied("The pipe peer exited or its PID changed"));
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "security_tests.rs"]
mod security_tests;
