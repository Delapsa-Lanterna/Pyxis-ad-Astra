use super::{ComponentManagement, ManagementAction, ManagementOperation};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::io::canonical_path;
use crate::services::java_analysis::environment::probe_java;
use crate::services::java_analysis::sessions::stop_owned_analysis;
use pyxis_java_analysis::protocol::AnalysisResult;
use pyxis_java_analysis::versions::DEFAULT_LANGUAGE;
use pyxis_java_analysis::{AnalysisRequest, Error as AnalysisError, java_path};
use serde_json::json;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::Instant;

fn dependency_status(error: &AnalysisError) -> Option<&'static str> {
    match error {
        AnalysisError::DependenciesMissing { .. } => Some("missing"),
        AnalysisError::DependenciesMismatch { .. } => Some("incompatible"),
        AnalysisError::DependenciesDamaged { .. } => Some("damaged"),
        _ => None,
    }
}

fn directory_size(path: &Path) -> AppResult<u64> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(AppError::from(error).at_path(path)),
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(AppError::message(
                "java_analysis.staging_link",
                "Dependency directory links are unsupported",
            )
            .at_path(path));
        }
        Ok(_) => {}
    }
    let mut bytes = 0;
    for entry in fs::read_dir(path).map_err(|error| AppError::from(error).at_path(path))? {
        let entry = entry?;
        let kind = entry.file_type()?;
        bytes += if kind.is_dir() || kind.is_symlink() {
            directory_size(&entry.path())?
        } else {
            entry.metadata()?.len()
        };
    }
    Ok(bytes)
}

impl ComponentManagement {
    pub(in crate::services::java_analysis) fn inspect(&self) -> AppResult<(String, u64, u64)> {
        let installation = match self.runtime.verify_dependencies() {
            Ok(()) => "installed",
            Err(error) => dependency_status(&error).ok_or(error)?,
        };
        self.inventory(installation)
    }
    fn inventory(&self, installation: &str) -> AppResult<(String, u64, u64)> {
        let root = self.runtime.dependency_directory()?;
        let stage = root.join(format!("{}.staging", self.runtime.package().version));
        Ok((
            installation.into(),
            directory_size(&stage)?,
            directory_size(&root.join(&self.runtime.package().version))?,
        ))
    }
    // Startup has already verified the locked files. Publish that observation to
    // current and future settings subscribers without starting a second operation.
    pub(crate) fn start_instance(&self, java: &Path) -> AppResult<String> {
        let result = self.runtime.start(java);
        let status = match &result {
            Ok(_) | Err(AnalysisError::JavaStart { .. }) => Some("installed"),
            Err(error) => dependency_status(error),
        };
        if let Some(status) = status {
            let inspection = self.inventory(status);
            match self.state() {
                Ok(mut state) => {
                    if !state.closed && state.snapshot.apply_inspection(inspection) {
                        Self::publish(&mut state);
                    }
                }
                Err(error) => {
                    diagnostics::fault("java_analysis.management_inspection", error, json!({}))
                }
            }
        }
        result.map_err(Into::into)
    }
    pub(super) fn perform(&self, operation: &ManagementOperation) -> AppResult<()> {
        let action = &operation.action;
        let control = &operation.control;
        control.check()?;
        match action {
            ManagementAction::Refresh => {}
            ManagementAction::Directory { directory } => {
                self.require_idle_runtime()?;
                let directory = canonical_path(Path::new(directory), "Java dependency directory")?;
                self.runtime.set_dependency_directory(&directory)?;
                let mut state = self.state()?;
                state.snapshot.installation_path =
                    java_path(&directory.join(&self.runtime.package().version))
                        .to_string_lossy()
                        .into_owned();
                state.snapshot.environment = None;
            }
            ManagementAction::Download => {
                self.require_idle_runtime()?;
                self.runtime.install_with_control(control)?;
            }
            ManagementAction::Probe { java_path } | ManagementAction::Test { java_path } => {
                let started = Instant::now();
                let mut environment = probe_java(Path::new(java_path), control)?;
                if matches!(action, ManagementAction::Test { .. }) {
                    let instance = self.start_instance(Path::new(java_path))?;
                    let result = (|| -> AppResult<()> {
                        control.check()?;
                        let response = self.runtime.request(
                            &instance,
                            &AnalysisRequest::Parse {
                                id: json!("environment-test"),
                                source: "record Satellite(int radius) {}".into(),
                                version: 1,
                                language: Some(DEFAULT_LANGUAGE.into()),
                            },
                        )?;
                        if !matches!(response.result,Some(AnalysisResult::Syntax(ref syntax)) if syntax.errors==0)
                        {
                            return Err(AppError::message(
                                "java_analysis.self_check",
                                "Java AST self-check failed",
                            ));
                        }
                        Ok(())
                    })();
                    let release = self.runtime.close(&instance);
                    result?;
                    release?;
                    environment.log_path = Some(
                        self.runtime
                            .paths()
                            .logs
                            .join(format!("{instance}.log"))
                            .to_string_lossy()
                            .into_owned(),
                    );
                    control.check()?;
                }
                environment.milliseconds = started.elapsed().as_secs_f64() * 1000.0;
                let mut state = self.state()?;
                if state
                    .current
                    .as_ref()
                    .is_some_and(|active| active.key == operation.key)
                {
                    state.snapshot.environment = Some(environment);
                    Self::publish(&mut state);
                }
            }
            ManagementAction::Stop => stop_owned_analysis(&self.runtime)?,
            ManagementAction::Remove => {
                self.require_idle_runtime()?;
                self.runtime.remove_dependencies()?;
            }
        }
        Ok(())
    }
    fn require_idle_runtime(&self) -> AppResult<()> {
        if self.runtime.instance_count()? > 0 {
            return Err(AppError::message(
                "java_analysis.in_use",
                "Stop Java analysis before changing dependencies",
            ));
        }
        Ok(())
    }
}
