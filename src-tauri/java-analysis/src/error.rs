use reqwest::Error as HttpError;
use serde_json::Error as JsonError;
use std::io::Error as IoError;
use std::path::PathBuf;
use std::result::Result as StdResult;
use zip::result::ZipError;
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Start Java {java} in {directory}: {source}")]
    JavaStart {
        java: PathBuf,
        directory: PathBuf,
        #[source]
        source: IoError,
    },
    #[error("Java analysis dependencies are missing at {path}")]
    DependenciesMissing { path: PathBuf },
    #[error(
        "Java analysis dependency inventory differs from the required set at {path} (found {found})"
    )]
    DependenciesMismatch { path: PathBuf, found: String },
    #[error("Incomplete or damaged Java analysis dependencies at {path}: {source}")]
    DependenciesDamaged {
        path: PathBuf,
        #[source]
        source: Box<Error>,
    },
    #[error("Java component operation cancelled")]
    Cancelled,
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Io(#[from] IoError),
    #[error(transparent)]
    Json(#[from] JsonError),
    #[error(transparent)]
    Http(#[from] HttpError),
    #[error(transparent)]
    Zip(#[from] ZipError),
}
pub type Result<T> = StdResult<T, Error>;
