use crate::errors::{AppError, AppResult};
use std::env;
use std::path::PathBuf;

/// Returns the exact executable for the MCP client, failing if it cannot be represented in JSON.
pub fn query_mcp_executable() -> AppResult<String> {
    let path = env::current_exe()
        .map_err(|error| AppError::context("获取当前程序路径失败", error.into()))?;
    executable_text(path)
}

fn executable_text(path: PathBuf) -> AppResult<String> {
    // A lossy replacement could point the client at a different executable.
    path.into_os_string().into_string().map_err(|path| {
        AppError::message(
            "path.invalid_absolute",
            format!("当前程序路径包含无效的 Unicode 字符 ({path:?})"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::ffi::OsString;
    #[cfg(windows)]
    use std::os::windows::ffi::OsStringExt;

    #[test]
    fn returns_the_running_program_without_rewriting_its_path() {
        let path = PathBuf::from(query_mcp_executable().unwrap());
        assert!(path.is_absolute());
        assert_eq!(path, env::current_exe().unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_an_unpaired_surrogate_instead_of_copying_a_different_path() {
        let path = PathBuf::from(OsString::from_wide(&[0xd800]));
        assert_eq!(
            executable_text(path).unwrap_err().code(),
            "path.invalid_absolute"
        );
    }
}
