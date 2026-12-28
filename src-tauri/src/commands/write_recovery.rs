use crate::errors::AppError;
use crate::models::write_recovery::{RecoveryConfirmation, RecoveryQuery, RecoveryReport};
use crate::services::write_recovery::{self, RecoveryRoot};
use tauri::AppHandle;

#[command_macros::command(async)]
pub fn recovery_status(mod_root: String, input: RecoveryQuery) -> Result<RecoveryReport, AppError> {
    RecoveryRoot::desktop(&mod_root)?.status(&input)
}

#[command_macros::command(async)]
pub fn recovery_acknowledge(
    app_handle: AppHandle,
    mod_root: String,
    input: RecoveryConfirmation,
) -> Result<RecoveryReport, AppError> {
    let review_id = input.review_id.clone();
    let result = RecoveryRoot::desktop(&mod_root)?.acknowledge(input, || Ok(()))?;
    write_recovery::notify_acknowledged(&app_handle, &review_id);
    Ok(result)
}
