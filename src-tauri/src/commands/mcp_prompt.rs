use crate::errors::AppError;
use crate::services::mcp_prompt;

/// Returns the running desktop executable or its path lookup error.
#[command_macros::command(async)]
pub fn query_mcp_executable() -> Result<String, AppError> {
    mcp_prompt::query_mcp_executable()
}
