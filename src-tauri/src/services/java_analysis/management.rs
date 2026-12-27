use super::environment::JavaEnvironment;
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use pyxis_java_analysis::transfer::{TransferControl, TransferProgress};
use pyxis_java_analysis::versions::JDT_VERSION;
use pyxis_java_analysis::{AnalysisRuntime, Error as AnalysisError, java_path};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, VecDeque};
use std::mem;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Instant;
use tauri::ipc::Channel;

#[cfg(test)]
#[path = "management_tests.rs"]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ManagementAction {
    Refresh,
    Download,
    Directory { directory: String },
    Probe { java_path: String },
    Test { java_path: String },
    Stop,
    Remove,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagementSnapshot {
    pub revision: u64,
    pub operation_key: Option<String>,
    pub queued: usize,
    pub action: Option<ManagementAction>,
    pub active: bool,
    pub phase: String,
    pub installation: String,
    pub jdt_version: String,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub installation_path: String,
    pub log_path: String,
    pub staged_bytes: u64,
    pub instances: usize,
    pub projects: usize,
    pub progress: Option<TransferProgress>,
    pub environment: Option<JavaEnvironment>,
    pub error: Option<String>,
}

impl ManagementSnapshot {
    fn apply_inspection(&mut self, inspection: AppResult<(String, u64, u64)>) -> bool {
        match inspection {
            Ok((installation, staged_bytes, installed_bytes)) => {
                let changed = self.installation != installation
                    || self.staged_bytes != staged_bytes
                    || self.installed_bytes != installed_bytes;
                self.installation = installation;
                self.staged_bytes = staged_bytes;
                self.installed_bytes = installed_bytes;
                changed
            }
            Err(error) => {
                let message = error.to_string();
                if error.code() == "java_analysis.dependencies_damaged" {
                    self.installation = "damaged".into();
                    self.installation_path.clear();
                } else {
                    self.installation = "unchecked".into();
                }
                diagnostics::fault(
                    "java_analysis.management_inspection",
                    error,
                    json!({"operationKey":self.operation_key}),
                );
                self.staged_bytes = 0;
                self.installed_bytes = 0;
                self.phase = "failed".into();
                self.error = Some(message);
                true
            }
        }
    }
}

#[derive(Clone)]
pub struct ManagementSubmission {
    pub operation_key: String,
    pub snapshot: ManagementSnapshot,
    completion: Arc<ManagementCompletion>,
}

#[derive(Default)]
struct ManagementCompletion {
    result: Mutex<Option<ManagementSnapshot>>,
    changed: Condvar,
}

impl ManagementSubmission {
    pub fn wait(self) -> AppResult<ManagementSnapshot> {
        let mut result = self.completion.result.lock().map_err(|_| {
            AppError::message(
                "java_analysis.management_lock",
                "Java operation receipt unavailable",
            )
        })?;
        while result.is_none() {
            result = self.completion.changed.wait(result).map_err(|_| {
                AppError::message(
                    "java_analysis.management_lock",
                    "Java operation receipt unavailable",
                )
            })?;
        }
        Ok(result
            .as_ref()
            .expect("queue delivered the operation receipt")
            .clone())
    }
}

impl ManagementCompletion {
    fn deliver(&self, snapshot: ManagementSnapshot) {
        match self.result.lock() {
            Ok(mut result) => {
                *result = Some(snapshot);
                self.changed.notify_all();
            }
            Err(error) => diagnostics::fault(
                "java_analysis.receipt",
                AppError::message("java_analysis.management_lock", error.to_string()),
                json!({}),
            ),
        }
    }
}

#[derive(Clone)]
struct ManagementOperation {
    key: String,
    action: ManagementAction,
    control: TransferControl,
    completion: Arc<ManagementCompletion>,
}

struct ManagementState {
    snapshot: ManagementSnapshot,
    current: Option<ManagementOperation>,
    queue: VecDeque<ManagementOperation>,
    worker_running: bool,
    last_progress: Instant,
    closed: bool,
    listeners: BTreeMap<String, (String, Channel<ManagementSnapshot>)>,
}

pub struct ComponentManagement {
    runtime: Arc<AnalysisRuntime>,
    state: Mutex<ManagementState>,
    gate: Mutex<()>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl ComponentManagement {
    pub fn new(runtime: Arc<AnalysisRuntime>) -> Arc<Self> {
        let package = runtime.package();
        let version = JDT_VERSION.to_string();
        let mut snapshot = ManagementSnapshot {
            revision: 0,
            operation_key: None,
            queued: 0,
            action: None,
            active: false,
            phase: "idle".into(),
            installation: "unchecked".into(),
            jdt_version: version,
            download_bytes: package.artifacts.iter().map(|file| file.bytes).sum(),
            installed_bytes: 0,
            installation_path: java_path(&runtime.paths().dependencies.join(&package.version))
                .to_string_lossy()
                .into_owned(),
            log_path: java_path(&runtime.paths().logs)
                .to_string_lossy()
                .into_owned(),
            staged_bytes: 0,
            instances: 0,
            projects: 0,
            progress: None,
            environment: None,
            error: None,
        };
        if let Err(error) = runtime.dependency_directory() {
            snapshot.apply_inspection(Err(error.into()));
        }
        Arc::new(Self {
            runtime,
            state: Mutex::new(ManagementState {
                snapshot,
                current: None,
                queue: VecDeque::new(),
                worker_running: false,
                last_progress: Instant::now(),
                closed: false,
                listeners: BTreeMap::new(),
            }),
            gate: Mutex::new(()),
            worker: Mutex::new(None),
        })
    }
    fn state(&self) -> AppResult<MutexGuard<'_, ManagementState>> {
        self.state.lock().map_err(|_| {
            AppError::message(
                "java_analysis.management_lock",
                "Java component state unavailable",
            )
        })
    }
    pub fn snapshot(&self) -> AppResult<ManagementSnapshot> {
        let mut state = self.state()?;
        let (instances, projects) = self.runtime.managed_counts()?;
        state.snapshot.instances = instances;
        state.snapshot.projects = projects;
        Ok(state.snapshot.clone())
    }
    pub fn subscribe(
        &self,
        window: String,
        subscription_key: String,
        channel: Channel<ManagementSnapshot>,
    ) -> AppResult<()> {
        let mut state = self.state()?;
        let (instances, projects) = self.runtime.managed_counts()?;
        state.snapshot.instances = instances;
        state.snapshot.projects = projects;
        channel.send(state.snapshot.clone())?;
        state.listeners.insert(subscription_key, (window, channel));
        Ok(())
    }
    pub fn unsubscribe(&self, window: &str, subscription_key: &str) -> AppResult<()> {
        let mut state = self.state()?;
        if state
            .listeners
            .get(subscription_key)
            .is_some_and(|(owner, _)| owner == window)
        {
            state.listeners.remove(subscription_key);
        }
        Ok(())
    }
    pub fn analysis_guard(&self) -> AppResult<MutexGuard<'_, ()>> {
        let gate = self.gate.lock().map_err(|_| {
            AppError::message(
                "java_analysis.management_lock",
                "Java component operation unavailable",
            )
        })?;
        let state = self.state()?;
        if state.closed || state.snapshot.active || !state.queue.is_empty() {
            return Err(AppError::message(
                "java_analysis.operation_busy",
                "A Java component operation is active",
            ));
        }
        Ok(gate)
    }
    pub fn publish_counts(&self) -> AppResult<()> {
        let mut state = self.state()?;
        if state.closed {
            return Ok(());
        }
        let (instances, projects) = self.runtime.managed_counts()?;
        if state.snapshot.instances == instances && state.snapshot.projects == projects {
            return Ok(());
        }
        state.snapshot.instances = instances;
        state.snapshot.projects = projects;
        Self::publish(&mut state);
        Ok(())
    }
    pub fn cancel(&self, operation_key: &str) -> AppResult<ManagementSnapshot> {
        let mut state = self.state()?;
        if let Some(operation) = state
            .current
            .as_ref()
            .filter(|entry| entry.key == operation_key)
        {
            operation.control.cancel();
            state.snapshot.phase = "cancelling".into();
            return Ok(Self::publish(&mut state));
        }
        if let Some(index) = state
            .queue
            .iter()
            .position(|entry| entry.key == operation_key)
        {
            let operation = state
                .queue
                .remove(index)
                .expect("queued cancellation target");
            state.snapshot.queued = state.queue.len();
            Self::cancel_pending(&operation, &state.snapshot);
            return Ok(Self::publish(&mut state));
        }
        Ok(state.snapshot.clone())
    }
    pub fn begin(
        self: &Arc<Self>,
        action: ManagementAction,
        operation_key: String,
    ) -> AppResult<ManagementSubmission> {
        let _gate = self.gate.lock().map_err(|_| {
            AppError::message(
                "java_analysis.management_lock",
                "Java component operation unavailable",
            )
        })?;
        let key_for_progress = operation_key.clone();
        let weak = Arc::downgrade(self);
        let control = TransferControl::new(Arc::new(move |progress| {
            if let Some(owner) = weak.upgrade() {
                let publish = owner.state().is_ok_and(|state| {
                    state
                        .current
                        .as_ref()
                        .is_some_and(|operation| operation.key == key_for_progress)
                        && (state.last_progress.elapsed().as_millis() >= 100
                            || state.snapshot.phase != progress.phase)
                });
                if publish && let Err(error) = owner.publish_progress(&key_for_progress, progress) {
                    diagnostics::failure("java_analysis.progress", error, json!({}));
                }
            }
        }));
        let operation = ManagementOperation {
            key: operation_key,
            action,
            control,
            completion: Arc::new(ManagementCompletion::default()),
        };
        let mut state = self.state()?;
        if state.closed {
            return Err(AppError::message(
                "java_analysis.management_closed",
                "Java component management is closing",
            ));
        }
        if let Some(existing) = state
            .current
            .iter()
            .chain(state.queue.iter())
            .find(|entry| entry.action == operation.action)
        {
            return Ok(ManagementSubmission {
                operation_key: existing.key.clone(),
                snapshot: state.snapshot.clone(),
                completion: Arc::clone(&existing.completion),
            });
        }
        state.queue.push_back(operation.clone());
        state.snapshot.queued = state.queue.len();
        let start_worker = !state.worker_running;
        if start_worker {
            state.worker_running = true;
            Self::activate_next(&mut state);
        }
        let snapshot = Self::publish(&mut state);
        drop(state);
        if start_worker {
            self.join_worker()?;
            let owner = Arc::clone(self);
            *self.worker.lock().map_err(|_| {
                AppError::message(
                    "java_analysis.management_lock",
                    "Java component worker unavailable",
                )
            })? = Some(thread::spawn(move || owner.run_queue()));
        }
        Ok(ManagementSubmission {
            operation_key: operation.key,
            snapshot,
            completion: operation.completion,
        })
    }
    fn cancel_pending(operation: &ManagementOperation, snapshot: &ManagementSnapshot) {
        operation.control.cancel();
        let mut receipt = snapshot.clone();
        receipt.operation_key = Some(operation.key.clone());
        receipt.action = Some(operation.action.clone());
        receipt.active = false;
        receipt.phase = "cancelled".into();
        receipt.error = None;
        operation.completion.deliver(receipt);
    }
    fn activate_next(state: &mut ManagementState) {
        state.current = state.queue.pop_front();
        state.snapshot.queued = state.queue.len();
        if let Some(operation) = &state.current {
            state.snapshot.operation_key = Some(operation.key.clone());
            state.snapshot.action = Some(operation.action.clone());
            state.snapshot.active = true;
            state.snapshot.phase = match &operation.action {
                ManagementAction::Stop => "stopping",
                ManagementAction::Remove => "removing",
                ManagementAction::Test { .. } => "testing",
                _ => "checking",
            }
            .into();
            state.snapshot.error = None;
            state.snapshot.progress = None;
        }
    }
    fn publish(state: &mut ManagementState) -> ManagementSnapshot {
        state.snapshot.revision += 1;
        let snapshot = state.snapshot.clone();
        state
            .listeners
            .retain(|_, (_, channel)| channel.send(snapshot.clone()).is_ok());
        snapshot
    }
    fn publish_progress(&self, operation_key: &str, progress: TransferProgress) -> AppResult<()> {
        let mut state = self.state()?;
        if !state
            .current
            .as_ref()
            .is_some_and(|operation| operation.key == operation_key)
        {
            return Ok(());
        }
        state.last_progress = Instant::now();
        if state.snapshot.phase != "cancelling" {
            state.snapshot.phase = progress.phase.into();
        }
        state.snapshot.progress = Some(progress);
        Self::publish(&mut state);
        Ok(())
    }
    fn run_queue(self: Arc<Self>) {
        loop {
            let operation = match self.state() {
                Ok(state) => state.current.clone(),
                Err(error) => {
                    diagnostics::fault("java_analysis.management", error, json!({}));
                    return;
                }
            };
            let Some(operation) = operation else {
                return;
            };
            let started = Instant::now();
            diagnostics::debug("java_analysis.management_started", || {
                json!({"operationKey":operation.key,"action":operation.action}).to_string()
            });
            let result = self.perform(&operation);
            let cancelled = matches!(
                &result,
                Err(AppError::JavaAnalysis(AnalysisError::Cancelled))
            );
            let failed = result.is_err();
            let error_message = result.as_ref().err().map(|error| {
                let diagnostic = error.diagnostic();
                diagnostic
                    .location
                    .and_then(|location| location.path)
                    .map_or_else(|| error.to_string(), |path| format!("{path}: {error}"))
            });
            let inspection = matches!(
                operation.action,
                ManagementAction::Refresh
                    | ManagementAction::Download
                    | ManagementAction::Directory { .. }
                    | ManagementAction::Remove
            )
            .then(|| self.inspect());
            if let Err(error) = result
                && !cancelled
            {
                diagnostics::fault(
                    "java_analysis.management",
                    error,
                    json!({"action":operation.action}),
                );
            }
            let mut state = match self.state() {
                Ok(state) => state,
                Err(error) => {
                    diagnostics::fault("java_analysis.management", error, json!({}));
                    return;
                }
            };
            if !state
                .current
                .as_ref()
                .is_some_and(|active| active.key == operation.key)
            {
                continue;
            }
            let counts = self.runtime.managed_counts();
            state.snapshot.active = false;
            state.snapshot.phase = if cancelled {
                "cancelled"
            } else if failed {
                "failed"
            } else {
                "succeeded"
            }
            .into();
            state.snapshot.error = if cancelled { None } else { error_message };
            if let Some(inspection) = inspection {
                state.snapshot.apply_inspection(inspection);
            }
            match counts {
                Ok((instances, projects)) => {
                    state.snapshot.instances = instances;
                    state.snapshot.projects = projects;
                }
                Err(error) => {
                    state.snapshot.phase = "failed".into();
                    state.snapshot.error = Some(error.to_string());
                }
            }
            state.current = None;
            Self::publish(&mut state);
            operation.completion.deliver(state.snapshot.clone());
            diagnostics::info("java_analysis.management_completed", &json!({"operationKey":operation.key,"action":operation.action,"phase":state.snapshot.phase,"milliseconds":started.elapsed().as_secs_f64()*1000.0,"instances":state.snapshot.instances,"projects":state.snapshot.projects,"stagedBytes":state.snapshot.staged_bytes}).to_string());
            if state.closed {
                for pending in mem::take(&mut state.queue) {
                    Self::cancel_pending(&pending, &state.snapshot);
                }
                state.snapshot.queued = 0;
                state.worker_running = false;
                return;
            }
            if state.queue.is_empty() {
                state.worker_running = false;
                return;
            }
            Self::activate_next(&mut state);
            Self::publish(&mut state);
        }
    }
    fn join_worker(&self) -> AppResult<()> {
        if let Some(worker) = self
            .worker
            .lock()
            .map_err(|_| {
                AppError::message(
                    "java_analysis.management_lock",
                    "Java component worker unavailable",
                )
            })?
            .take()
        {
            worker.join().map_err(|_| {
                AppError::message(
                    "java_analysis.worker_failed",
                    "Java component worker panicked",
                )
            })?;
        }
        Ok(())
    }
    pub fn shutdown(&self) -> AppResult<()> {
        let _gate = self.gate.lock().map_err(|_| {
            AppError::message(
                "java_analysis.management_lock",
                "Java component operation unavailable",
            )
        })?;
        {
            let mut state = self.state()?;
            state.closed = true;
            for pending in mem::take(&mut state.queue) {
                Self::cancel_pending(&pending, &state.snapshot);
            }
            state.snapshot.queued = 0;
            if let Some(operation) = &state.current {
                operation.control.cancel();
                state.snapshot.phase = "cancelling".into();
            }
        }
        self.join_worker()
    }
}

#[path = "component_operations.rs"]
mod operations;
