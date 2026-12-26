use crate::errors::ErrorDiagnostic;
use crate::models::file_content::JsonFileContent;
use crate::models::{CsvTableKey, EntityKind, MiscConfigKind, TextFileOpen, project_identity};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CodeDestination {
    Table {
        table: CsvTableKey,
        id: String,
        row_key: String,
    },
    File {
        entity_kind: EntityKind,
        id: String,
        rel_path: String,
    },
    ModInfo,
    MiscConfig {
        file: MiscConfigKind,
    },
    Mission {
        id: String,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeLocation {
    pub session_id: String,
    pub mod_root: String,
    pub core: bool,
    pub target: CodeDestination,
    pub field: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodeScriptRequest {
    pub template: String,
    pub field: String,
    pub previous: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditorResult {
    pub path: String,
    pub diagnostic: Option<ErrorDiagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java_type: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeConfigurationRequest {
    pub path: String,
    pub field: Vec<String>,
    pub read_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditorOpen {
    pub session_id: String,
    pub mod_root: String,
    pub files: Vec<TextFileOpen>,
    pub java_type: Option<String>,
    pub script: Option<CodeScriptRequest>,
    pub configuration: Option<CodeConfigurationRequest>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditorDelivery {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<CodeScriptRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configuration: Option<CodeConfigurationRequest>,
    pub files: Vec<TextFileOpen>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditorSource {
    pub session_id: String,
    pub mod_root: String,
    pub label: String,
    pub directory: Option<String>,
    pub read_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEditorSources {
    pub revision: u64,
    pub sources: Vec<CodeEditorSource>,
    pub analysis_roots: Vec<String>,
    pub file_roots: Vec<CodeFileRoot>,
    pub core_root: Option<String>,
    pub composition_roots: Vec<String>,
    pub tables: Vec<(CsvTableKey, String)>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeFileRoot {
    pub session_id: Option<String>,
    pub mod_root: String,
    pub label: String,
    pub read_only: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CodeDocument {
    Text { text: String },
    Large,
    Binary,
    Problem { diagnostic: ErrorDiagnostic },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CodeFileOperation {
    CreateFile { target: String, text: String },
    CreateDirectory { target: String },
    Move { source: String, target: String },
    Copy { source: String, target: String },
    Delete { source: String },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeFileChange {
    pub session_id: String,
    pub mod_root: String,
    pub operation: CodeFileOperation,
    pub review: String,
}
project_identity::impl_session_mod_scope_required!(CodeFileChange);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeFilePreview {
    pub request: CodeFileChange,
    pub files: Vec<String>,
    pub directories: Vec<String>,
    pub bytes: usize,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CodeFormat {
    Json,
    Csv,
}

#[derive(Debug, Serialize)]
pub struct CodeCsvRow {
    pub start: usize,
    pub ends: Vec<usize>,
    pub values: Vec<String>,
    pub comment: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CodeInspection {
    Json {
        file: JsonFileContent,
    },
    Csv {
        header: Vec<String>,
        rows: Vec<CodeCsvRow>,
    },
    Problem {
        offset: usize,
        diagnostic: ErrorDiagnostic,
    },
}

// Tool-private reading state. Only positions, layout and saved file identities cross this boundary.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeLayout {
    pub tree: bool,
    pub tree_width: u32,
    pub outline: bool,
    pub outline_width: u32,
    pub panel: Option<CodePanel>,
    pub panel_height: u32,
    pub side: CodeSide,
    pub overview: bool,
    pub follow: bool,
    pub view: CodeView,
    pub tree_top: u32,
    pub outline_top: u32,
    pub overview_top: u32,
    pub panel_top: u32,
    pub branches: Vec<CodeBranch>,
    pub tabs: Vec<CodeTab>,
    pub active: Option<usize>,
    pub split: Option<CodeSplit>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CodePanel {
    Diagnostics,
    References,
    Changes,
    Tasks,
    Output,
    Deploy,
    Log,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CodeSide {
    Files,
    Search,
    Api,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeView {
    pub size: u8,
    pub wrap: bool,
    pub space: bool,
    pub guides: bool,
    pub indent: i8,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeBranch {
    pub reference: Option<String>,
    pub directory: Option<String>,
    pub opened: bool,
    pub expanded: Vec<String>,
    pub selected: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeTab {
    pub reference: Option<String>,
    pub path: String,
    pub pinned: bool,
    pub position: CodePosition,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodePosition {
    pub line: u32,
    pub column: u32,
    pub anchor_line: u32,
    pub anchor_column: u32,
    // top is relative to this source line. Layouts without a line use absolute pixels.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_line: Option<u32>,
    pub top: u32,
    pub left: u32,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeSplit {
    pub tab: usize,
    pub vertical: bool,
    pub ratio: f64,
    pub position: CodePosition,
}
