//! The receipt describes observed disk contents. It never carries an edit, authority or replacement data.
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryQuery {
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "page_size")]
    pub limit: usize,
    #[serde(default, deserialize_with = "review_id")]
    pub review_id: Option<String>,
}

fn page_size() -> usize {
    100
}

fn review_id<'de, D: Deserializer<'de>>(value: D) -> Result<Option<String>, D::Error> {
    String::deserialize(value).map(Some)
}

impl Default for RecoveryQuery {
    fn default() -> Self {
        Self {
            offset: 0,
            limit: page_size(),
            review_id: None,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryConfirmation {
    pub review_id: String,
    pub confirm: bool,
}

#[derive(Debug, Copy, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum WriteOperation {
    Write,
    Undo,
    Redo,
}

#[derive(Debug, Copy, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RecoveryState {
    Before,
    After,
    Unchanged,
    Changed,
    Intermediate,
    Unknown,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveryFile {
    pub index: usize,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub directory: bool,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub state: RecoveryState,
    pub actual_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_actual_hash: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoverySummary {
    pub total: usize,
    pub before: usize,
    pub after: usize,
    pub unchanged: usize,
    pub changed: usize,
    pub intermediate: usize,
    pub unknown: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RecoveryOperation {
    Damaged,
    Unsupported,
    #[serde(untagged)]
    Known(WriteOperation),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveryReview {
    pub review_id: String,
    pub transaction_id: Option<String>,
    pub operation: RecoveryOperation,
    pub started_at_ms: Option<u64>,
    pub summary: RecoverySummary,
    pub offset: usize,
    pub next_offset: Option<usize>,
    pub files: Vec<RecoveryFile>,
}

#[derive(Debug, Serialize)]
pub struct RecoveryReport {
    pub(crate) pending: bool,
    #[serde(flatten)]
    pub(crate) review: Option<RecoveryReview>,
}
