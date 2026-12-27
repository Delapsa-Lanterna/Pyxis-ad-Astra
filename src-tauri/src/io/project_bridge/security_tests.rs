use super::*;
use crate::test_support::TestWorkspace;
use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_PIPE_BUSY};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetKernelObjectSecurity, GetSecurityDescriptorDacl,
};
use windows_sys::Win32::Storage::FileSystem::FILE_CREATE_PIPE_INSTANCE;
use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;

#[test]
fn listener_limits_the_dacl_to_this_logon_and_excludes_a_second_server() {
    let work = TestWorkspace::new("project_bridge_acl");
    let owner = io::try_claim_project(&work).unwrap().unwrap();
    let name = owner.pipe_name();
    let server = listener(&name).unwrap();
    let mut login = Account::read(unsafe { GetCurrentProcess() }).unwrap().logon;
    // A self-relative descriptor containing a single allowed ACE and a SID fits here.
    let mut descriptor = [0usize; 128];
    let mut size = 0;
    let mut present = 0;
    let mut defaulted = 0;
    let mut acl = ptr::null_mut();
    let mut entry = ptr::null_mut();
    unsafe {
        checked(GetKernelObjectSecurity(
            server.as_raw_handle(),
            DACL_SECURITY_INFORMATION,
            descriptor.as_mut_ptr().cast(),
            size_of_val(&descriptor) as u32,
            &mut size,
        ))
        .unwrap();
        checked(GetSecurityDescriptorDacl(
            descriptor.as_mut_ptr().cast(),
            &mut present,
            &mut acl,
            &mut defaulted,
        ))
        .unwrap();
        assert!(present != 0 && !acl.is_null());
        assert_eq!((*acl).AceCount, 1);
        checked(GetAce(acl, 0, &mut entry)).unwrap();
        let ace = entry.cast::<ACCESS_ALLOWED_ACE>();
        assert_eq!(u32::from((*ace).Header.AceType), ACCESS_ALLOWED_ACE_TYPE);
        assert_eq!((*ace).Mask, CLIENT_ACCESS);
        assert_eq!((*ace).Mask & FILE_CREATE_PIPE_INSTANCE, 0);
        assert_ne!(
            EqualSid(
                ptr::addr_of_mut!((*ace).SidStart).cast(),
                login.as_mut_ptr()
            ),
            0
        );
    }
    // Exercise the server API without the voluntary FIRST_PIPE_INSTANCE check.
    let duplicate = unsafe {
        CreateNamedPipeW(
            wide(&name).as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
            PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65_536,
            65_536,
            0,
            ptr::null(),
        )
    };
    if duplicate != INVALID_HANDLE_VALUE {
        drop(unsafe { OwnedHandle::from_raw_handle(duplicate) });
        panic!("A second server was able to claim the active project pipe");
    }
    assert!(matches!(
        Error::last_os_error()
            .raw_os_error()
            .map(|code| code as u32),
        Some(ERROR_ACCESS_DENIED | ERROR_PIPE_BUSY)
    ));
    drop(server);
    drop(owner);
    work.close().unwrap();
}
