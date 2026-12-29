use crate::errors::{AppError, AppResult, CommittedStage, ErrorDiagnostic};
use crate::io::RootWriteLock;
use crate::models::java_project::JavaProjectChange;
use crate::models::performance_monitor::PerformanceSample;
use crate::models::write_recovery::WriteOperation;
use crate::models::{
    CommittedSessionUpdate, CommittedWriteEvent, EntityIdentityChange, FileVersion,
    ProjectSyncDelivery, ReferenceSources, SourceSyncState, WriteResult, windows_path_key,
};
use crate::services::clear_session_media;
#[cfg(test)]
use crate::services::source_watch::SourceChangeBatch;
use crate::services::{file_history, java_analysis, java_project, project, windows};
#[cfg(test)]
use crate::test_support::TestWorkspace;
use crate::{diagnostics, io};
use delivery::{DeliveryObserver, PreparedDelivery};
use serde::Serialize;
use serde_json::{Value, json};
#[cfg(windows)]
pub(crate) use source_changes::DesktopRequest;
pub(crate) use source_changes::open_external_session;
#[cfg(test)]
use source_changes::{SOURCE_WATCHES, consume_core_batch, consume_source_batch};
#[cfg(test)]
use source_changes::{begin_source_watch, retain_source_watch};
pub use source_changes::{
    configure_source_watch, open_project_session, retry_source_watch, set_window_core_subscription,
};
use source_changes::{publish_source_status, release_source_watch};
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::time::Instant;
use tauri::ipc::{Channel, IpcResponse};

mod delivery;

#[derive(Default)]
struct Progress {
    identities: Vec<EntityIdentityChange>,
    versions: Vec<FileVersion>,
    blocked: Option<ErrorDiagnostic>,
    abandoned: bool,
    confirmation: Option<SourceConfirmation>,
}
struct SourceConfirmation {
    paths: Vec<String>,
    accepted: Option<bool>,
    responder: Option<String>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum TaskKind {
    Save,
    Source,
    Reviewed,
}
pub struct SaveTask {
    id: String,
    owner: String,
    root: String,
    submitted_root: String,
    kind: TaskKind,
    session_id: Option<String>,
}
struct QueuedSave {
    task: Arc<SaveTask>,
    progress: Progress,
}
#[derive(Clone)]
struct SaveWindow {
    root: Option<String>,
    core_root: Option<String>,
    file_text: bool,
    channel: Channel,
}
impl SaveWindow {
    fn send(&self, delivery: ProjectSyncDelivery) -> AppResult<()> {
        self.channel.send(delivery.body()?)?;
        Ok(())
    }
    fn belongs_to(&self, root: &str) -> bool {
        self.root
            .as_ref()
            .is_none_or(|owned| windows_path_key(owned) == windows_path_key(root))
    }

    fn receives_commit(&self, root_key: &str, updates: &[CommittedSessionUpdate]) -> bool {
        self.root.as_ref().is_none_or(|owned| {
            let key = windows_path_key(owned);
            key == root_key
                || io::relative_path_contains(&key, root_key)
                    && updates
                        .iter()
                        .any(|update| windows_path_key(&update.mod_root) == key)
        })
    }
}
#[derive(Default)]
struct ProjectSaves {
    observer: Option<DeliveryObserver>,
    source_states: BTreeMap<String, ProjectSyncDelivery>,
    references: ReferenceSources,
    windows: BTreeMap<String, SaveWindow>,
    roots: BTreeMap<String, VecDeque<QueuedSave>>,
}
impl ProjectSaves {
    fn notify_references(
        &mut self,
        snapshot: ReferenceSources,
        event: &Value,
        publisher: Option<&str>,
    ) -> AppResult<()> {
        if snapshot.revision < self.references.revision {
            return Ok(());
        }
        let mut status = Ok(());
        for (label, window) in &self.windows {
            if let Err(error) = window.send(ProjectSyncDelivery::References {
                snapshot: snapshot.clone(),
                event: Some(event.clone()),
            }) {
                // A publishing window waits for its own delivery. A failed subscriber must not interrupt other windows or writes.
                if publisher == Some(label.as_str()) {
                    status = Err(error);
                } else {
                    diagnostics::failure(
                        "references.notification_failed",
                        error,
                        json!({"revision":snapshot.revision,"window":label}),
                    );
                }
            }
        }
        self.references = snapshot;
        status
    }

    fn registered_root(&self, root: &str) -> String {
        let requested = windows_path_key(root);
        self.roots
            .iter()
            .find(|(key, queue)| {
                **key == requested
                    || queue
                        .iter()
                        .any(|entry| entry.task.submitted_root == requested)
            })
            .map(|(key, _)| key.clone())
            .unwrap_or(requested)
    }
    fn offer_confirmation(&mut self, task: &SaveTask) -> AppResult<()> {
        let Some(confirmation) = self.progress(task).confirmation.as_ref() else {
            return Ok(());
        };
        if confirmation.accepted.is_some() || confirmation.responder.is_some() {
            return Ok(());
        }
        let paths = confirmation.paths.clone();
        let selected = self
            .windows
            .get_key_value(&task.owner)
            .or_else(|| {
                self.windows
                    .iter()
                    .find(|(_, window)| window.belongs_to(&task.root))
            })
            .map(|(label, window)| (label.clone(), window.clone()));
        if let Some((label, window)) = selected {
            window.send(ProjectSyncDelivery::Missing {
                request_id: task.id.clone(),
                paths,
            })?;
            self.progress(task)
                .confirmation
                .as_mut()
                .expect("current save holds its confirmation")
                .responder = Some(label);
        }
        Ok(())
    }
    fn progress(&mut self, task: &SaveTask) -> &mut Progress {
        &mut self
            .roots
            .get_mut(&task.root)
            .expect("active save owns its root queue")
            .iter_mut()
            .find(|entry| entry.task.id == task.id)
            .expect("active save is queued")
            .progress
    }
    fn finish(&mut self, root: &str) {
        let queue = self
            .roots
            .get_mut(root)
            .expect("completed save owns its queue");
        queue.pop_front();
        if queue.is_empty() {
            self.roots.remove(root);
            self.notify(root, false);
        }
        SAVES.1.notify_all();
    }
    fn notify(&self, root: &str, waiting: bool) {
        for window in self
            .windows
            .values()
            .filter(|window| window.belongs_to(root))
        {
            if let Err(error) = window.send(ProjectSyncDelivery::Waiting {
                mod_root: root.to_string(),
                waiting,
            }) {
                diagnostics::failure(
                    "save.queue_notification_failed",
                    error,
                    json!({"modRoot":root,"waiting":waiting}),
                );
            }
        }
    }
    fn block(&mut self, task: &SaveTask, diagnostic: ErrorDiagnostic) {
        for window in self
            .windows
            .values()
            .filter(|window| window.belongs_to(&task.root))
        {
            if let Err(error) = window.send(ProjectSyncDelivery::Blocked {
                request_id: task.id.clone(),
                mod_root: task.root.clone(),
                session_id: task.session_id.clone(),
                diagnostic: diagnostic.clone(),
            }) {
                diagnostics::failure(
                    "save.blocked_notification_failed",
                    error,
                    json!({"requestId":task.id,"modRoot":task.root,"sessionId":task.session_id,"blockedCode":diagnostic.code}),
                );
            }
        }
        self.progress(task).blocked = Some(diagnostic);
        SAVES.1.notify_all();
    }
}
mod source_changes;

static SAVES: LazyLock<(Mutex<ProjectSaves>, Condvar)> = LazyLock::new(Default::default);
fn saves() -> AppResult<MutexGuard<'static, ProjectSaves>> {
    SAVES
        .0
        .lock()
        .map_err(|_| AppError::message("write.queue_poisoned", "暂时无法处理保存请求"))
}
fn wait_changed(
    guard: MutexGuard<'static, ProjectSaves>,
) -> AppResult<MutexGuard<'static, ProjectSaves>> {
    SAVES
        .1
        .wait(guard)
        .map_err(|_| AppError::message("write.queue_poisoned", "暂时无法处理保存请求"))
}
fn root_key(root: &str) -> AppResult<String> {
    Ok(windows_path_key(
        &io::canonical_path(Path::new(root), "save root")?.to_string_lossy(),
    ))
}
fn task(id: &str) -> AppResult<Arc<SaveTask>> {
    saves()?
        .roots
        .values()
        .flatten()
        .find(|entry| entry.task.id == id)
        .map(|entry| entry.task.clone())
        .ok_or_else(|| AppError::message("write.request_unknown", "保存请求已结束"))
}
pub fn observe_deliveries(
    now: fn() -> f64,
    record: fn(String, PerformanceSample),
) -> AppResult<()> {
    saves()?.observer = Some(DeliveryObserver { now, record });
    Ok(())
}
pub fn register(
    label: &str,
    root: Option<String>,
    file_text: bool,
    channel: Channel,
) -> AppResult<()> {
    let mut saves = saves()?;
    let window = SaveWindow {
        root,
        core_root: None,
        file_text,
        channel,
    };
    window.send(ProjectSyncDelivery::References {
        snapshot: saves.references.clone(),
        event: None,
    })?;
    for (root, delivery) in &saves.source_states {
        if window.belongs_to(root) {
            window.send(delivery.clone())?;
        }
    }
    for (root, queue) in saves
        .roots
        .iter()
        .filter(|(root, _)| window.belongs_to(root))
    {
        window.send(ProjectSyncDelivery::Waiting {
            mod_root: root.clone(),
            waiting: true,
        })?;
        if let Some(entry) = queue.front()
            && let Some(diagnostic) = &entry.progress.blocked
        {
            window.send(ProjectSyncDelivery::Blocked {
                request_id: entry.task.id.clone(),
                mod_root: root.clone(),
                session_id: entry.task.session_id.clone(),
                diagnostic: diagnostic.clone(),
            })?;
        }
    }
    saves.windows.insert(label.to_string(), window);
    let confirmations = saves
        .roots
        .values()
        .flatten()
        .filter(|entry| entry.progress.confirmation.is_some())
        .map(|entry| entry.task.clone())
        .collect::<Vec<_>>();
    for task in confirmations {
        saves.offer_confirmation(&task)?;
    }
    Ok(())
}
#[cfg(test)]
fn enqueue(
    label: &str,
    request_id: String,
    root: &str,
    session_id: Option<&str>,
) -> AppResult<Arc<SaveTask>> {
    enqueue_save(label, request_id, root, session_id, None)
}

/// Registration fixes receive order before blocking workers start.
pub fn enqueue_save(
    label: &str,
    request_id: String,
    root: &str,
    session_id: Option<&str>,
    close_operation_id: Option<u64>,
) -> AppResult<Arc<SaveTask>> {
    if !windows::accepts_save_request(label, session_id, close_operation_id)? {
        return Err(AppError::message(
            "write.scope_closing",
            "这个窗口或项目正在关闭",
        ));
    }
    register_task(label, request_id, root, session_id, TaskKind::Save)
}

/// A non-interactive owner cannot answer a desktop recovery or a missing-source prompt.
/// The desktop reserves the session scope before admission and checks editors at commit.
pub(crate) fn enqueue_reviewed(
    request_id: String,
    root: &str,
    session_id: &str,
) -> AppResult<Arc<SaveTask>> {
    register_task(
        "external",
        request_id,
        root,
        Some(session_id),
        TaskKind::Reviewed,
    )
}

fn register_task(
    label: &str,
    request_id: String,
    root: &str,
    session_id: Option<&str>,
    kind: TaskKind,
) -> AppResult<Arc<SaveTask>> {
    let task = Arc::new(SaveTask {
        kind,
        id: request_id,
        owner: label.to_string(),
        root: root_key(root)?,
        submitted_root: windows_path_key(root),
        session_id: session_id.map(str::to_string),
    });
    let mut saves = saves()?;
    let queue = saves.roots.entry(task.root.clone()).or_default();
    let progress = Progress::default();
    let first = queue.is_empty();
    // Source refreshes never wait for desktop input. A reviewed write can safely follow
    // its own watcher notification, but must still rebuild the plan in queue order.
    if kind == TaskKind::Reviewed
        && queue
            .iter()
            .any(|entry| entry.task.kind != TaskKind::Source)
    {
        return Err(AppError::message(
            "project.busy",
            "项目已有写入任务，请稍后再试",
        ));
    }
    queue.push_back(QueuedSave {
        task: task.clone(),
        progress,
    });
    if first {
        saves.notify(&task.root, true);
    }
    Ok(task)
}
/// The project queue owns execution; subscribers receive results without holding the queue.
pub fn execute_queued<T: Serialize>(
    task: &Arc<SaveTask>,
    event_root: &str,
    session_id: Option<&str>,
    reason: &str,
    mut action: impl FnMut(&[EntityIdentityChange], &[FileVersion]) -> AppResult<WriteResult<T>>,
) -> AppResult<WriteResult<T>> {
    let queued = Instant::now();
    let (identities, versions, observer) = {
        let mut saves = saves()?;
        while saves.roots[&task.root]
            .front()
            .expect("queued save is registered")
            .task
            .id
            != task.id
        {
            saves = wait_changed(saves)?;
        }
        if saves.progress(task).abandoned {
            saves.finish(&task.root);
            return Err(AppError::message(
                "write.abandoned",
                "这个项目的保存操作已结束",
            ));
        }
        let progress = saves.progress(task);
        (
            progress.identities.clone(),
            progress.versions.clone(),
            saves.observer,
        )
    };
    let started = Instant::now();
    let mut execute = || {
        let mut written = loop {
            match action(&identities, &versions) {
                Err(AppError::SaveSourcesMissing { paths }) if task.kind == TaskKind::Save => {
                    confirm_sources(task, paths.clone())?;
                    io::accept_source_recreation(&task.root, paths)?;
                }
                result => break result?,
            }
        };
        if task.kind == TaskKind::Reviewed && written.changes.is_empty() {
            return Ok((written, None));
        }
        match java_project::invalidate(event_root, &written.invalidation.paths) {
            Ok(change) => written.java_project_change = change,
            Err(error) => diagnostics::failure(
                "java_project.invalidation_failed",
                error,
                json!({"modRoot": event_root}),
            ),
        }
        // A watcher may observe our own write. Keep its queue position and versions, but there is no window event.
        if reason == "refresh" && written.session_updates.is_empty() {
            return Ok((written, None));
        }
        // Serializing a receipt can block. Keep the root lease, never the shared queue lock.
        let serialize = || {
            delivery::prepare_frames(
                &task.id,
                CommittedWriteEvent {
                    origin_window_label: &task.owner,
                    mod_root: event_root,
                    session_id,
                    reason,
                    result: &written,
                },
                observer.is_some(),
            )
        };
        let event = if reason == "refresh" {
            io::retry_write(&task.root, serialize)?
        } else {
            io::retry_committed(&task.root, CommittedStage::Delivery, serialize)?
        };
        Ok((written, Some(event)))
    };
    let run = || {
        let operation = match reason {
            "refresh" => return execute(),
            "undo" => WriteOperation::Undo,
            "redo" => WriteOperation::Redo,
            _ => WriteOperation::Write,
        };
        io::with_project_publication(event_root, operation, execute)
    };
    let result = if task.kind == TaskKind::Save {
        let recovery = task.clone();
        io::with_write_retry(
            Path::new(event_root),
            move |error| wait_retry(&recovery, error),
            run,
        )
    } else {
        io::acquire_root_write_lock(Path::new(event_root)).and_then(|_lease| run())
    };
    diagnostics::debug("project.queue_read", || {
        format!(
            "requestId={} waitMs={} runMs={}",
            task.id,
            started.duration_since(queued).as_millis(),
            started.elapsed().as_millis()
        )
    });
    let mut saves = saves()?;
    let (result, mut event) = match result {
        Ok(result) => result,
        Err(error) => {
            saves.finish(&task.root);
            return Err(error);
        }
    };
    let locked = event.as_ref().and_then(PreparedDelivery::lock_start);
    for entry in saves
        .roots
        .get_mut(&task.root)
        .expect("written save remains queued")
    {
        entry
            .progress
            .identities
            .extend(result.identity_changes.iter().cloned());
        for version in &result.base_versions {
            entry
                .progress
                .versions
                .retain(|old| windows_path_key(&old.path) != windows_path_key(&version.path));
            entry.progress.versions.push(version.clone());
        }
    }
    if let Some(frame) = &mut event {
        for (label, window) in saves
            .windows
            .iter()
            .filter(|(_, window)| window.receives_commit(&task.root, &result.session_updates))
        {
            if let Err(error) = frame.send(label, window) {
                diagnostics::failure(
                    "save.result_delivery_failed",
                    error,
                    json!({"requestId":task.id,"modRoot":task.root,"sessionId":task.session_id}),
                );
            }
        }
    }
    saves.finish(&task.root);
    drop(saves);
    if let Some(frame) = event {
        frame.record(&task.id, locked, observer);
    }
    Ok(result)
}

pub fn publish_references(
    snapshot: ReferenceSources,
    updates: Vec<CommittedSessionUpdate>,
) -> AppResult<()> {
    deliver_references(
        snapshot,
        updates,
        Some(JavaProjectChange {
            configuration: true,
            ..Default::default()
        }),
        Some("main"),
    )
}

pub(crate) fn publish_reference_changes<T>(
    session: Option<&str>,
    result: &WriteResult<T>,
) -> AppResult<()> {
    if let Some(snapshot) = project::reference_sources_changed(session)? {
        deliver_references(
            snapshot,
            project::reference_updates()?,
            result.java_project_change.clone(),
            None,
        )?;
    }
    Ok(())
}

fn deliver_references(
    snapshot: ReferenceSources,
    updates: Vec<CommittedSessionUpdate>,
    change: Option<JavaProjectChange>,
    publisher: Option<&str>,
) -> AppResult<()> {
    let analysis = if change.as_ref().is_some_and(|change| change.configuration) {
        java_analysis::refresh_registered_references()
    } else {
        Ok(())
    };
    let mut result = WriteResult::<()>::from_changes(Vec::new());
    result.java_project_change = change;
    result.session_updates = updates;
    let event = serde_json::to_value(CommittedWriteEvent {
        origin_window_label: "main",
        mod_root: "",
        session_id: None,
        reason: "refresh",
        result: &result,
    })?;
    saves()?.notify_references(snapshot, &event, publisher)?;
    analysis
}

fn wait_retry(task: &SaveTask, error: &AppError) -> AppResult<()> {
    let mut saves = saves()?;
    saves.block(task, error.diagnostic());
    while saves.progress(task).blocked.is_some() && !saves.progress(task).abandoned {
        saves = wait_changed(saves)?;
    }
    if saves.progress(task).abandoned {
        let abandoned = AppError::message("write.recovery_abandoned", "已停止处理上次未完成的保存");
        return Err(match error.committed_stage() {
            Some(stage) => AppError::Committed {
                stage,
                source: Box::new(abandoned),
            },
            None => abandoned,
        });
    }
    Ok(())
}
pub fn prepare_versions(
    root: &str,
    captured: &mut [FileVersion],
    versions: &[FileVersion],
    identities: &[EntityIdentityChange],
) -> AppResult<RootWriteLock> {
    let lease = io::acquire_root_write_lock(Path::new(root))?;
    for identity in identities {
        for version in captured.iter_mut() {
            if windows_path_key(&version.path) == windows_path_key(&identity.before.write.path) {
                version.path.clone_from(&identity.after.write.path);
            }
        }
    }
    for captured in captured.iter_mut() {
        if let Some(current) = versions
            .iter()
            .find(|version| windows_path_key(&version.path) == windows_path_key(&captured.path))
        {
            *captured = current.clone();
        }
    }
    let mut missing = Vec::new();
    for version in captured.iter_mut() {
        let path = Path::new(&version.path);
        if version.fingerprint.is_some()
            && !path
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(path))?
            && !io::source_recreation_allowed(root, &version.path)
        {
            missing.push(version.path.clone());
        }
    }
    if !missing.is_empty() {
        return Err(AppError::SaveSourcesMissing { paths: missing });
    }
    io::verify_versions(root, captured)?;
    Ok(lease)
}

fn confirm_sources(task: &SaveTask, paths: Vec<String>) -> AppResult<()> {
    let mut saves = saves()?;
    saves.progress(task).confirmation = Some(SourceConfirmation {
        paths,
        accepted: None,
        responder: None,
    });
    saves.offer_confirmation(task)?;
    loop {
        if saves.progress(task).abandoned {
            return Err(AppError::message(
                "write.abandoned",
                "这个项目的保存操作已结束",
            ));
        }
        if let Some(accepted) = saves
            .progress(task)
            .confirmation
            .as_ref()
            .and_then(|confirmation| confirmation.accepted)
        {
            saves.progress(task).confirmation = None;
            return if accepted {
                Ok(())
            } else {
                Err(AppError::message(
                    "write.cancelled",
                    "已取消重新创建缺失的文件",
                ))
            };
        }
        saves = wait_changed(saves)?;
    }
}

pub fn resolve_sources(
    label: &str,
    request_id: &str,
    paths: &[String],
    accepted: bool,
) -> AppResult<()> {
    let task = task(request_id)?;
    let mut saves = saves()?;
    if let Some(confirmation) = &mut saves.progress(&task).confirmation
        && confirmation.paths == paths
    {
        if confirmation.responder.as_deref() != Some(label) {
            return Err(AppError::message(
                "write.confirmation_owner",
                "请在发起保存的窗口中确认是否重新创建文件",
            ));
        }
        confirmation.accepted = Some(accepted);
    }
    SAVES.1.notify_all();
    Ok(())
}
pub fn retry(request_id: &str) -> AppResult<()> {
    let task = task(request_id)?;
    let mut saves = saves()?;
    saves.progress(&task).blocked = None;
    saves.notify(&task.root, true);
    SAVES.1.notify_all();
    Ok(())
}

pub fn abandon(roots: &[String]) -> AppResult<()> {
    let mut saves = saves()?;
    let keys = roots
        .iter()
        .map(|root| saves.registered_root(root))
        .collect::<Vec<_>>();
    for (root, queue) in &mut saves.roots {
        if keys.contains(root) {
            for entry in queue {
                entry.progress.abandoned = true;
            }
        }
    }
    SAVES.1.notify_all();
    Ok(())
}
pub fn wait_projects(roots: &[String]) -> Result<(), ErrorDiagnostic> {
    let mut saves = saves().map_err(|error| error.diagnostic())?;
    let roots = roots
        .iter()
        .map(|root| saves.registered_root(root))
        .collect::<Vec<_>>();
    loop {
        let matching = saves
            .roots
            .iter()
            .filter(|(root, _)| roots.contains(root))
            .collect::<Vec<_>>();
        if matching.is_empty() {
            return Ok(());
        }
        for (_, queue) in matching {
            if let Some(entry) = queue.front()
                && !entry.progress.abandoned
                && let Some(error) = entry.progress.blocked.as_ref()
            {
                return Err(error.clone());
            }
        }
        saves = wait_changed(saves).map_err(|error| error.diagnostic())?;
    }
}
pub fn release_window(label: &str) -> AppResult<()> {
    release_source_watch(&format!("core-window:{label}"))?;
    let mut saves = saves()?;
    saves.windows.remove(label);
    let mut confirmations = Vec::new();
    for entry in saves.roots.values_mut().flatten() {
        if let Some(confirmation) = &mut entry.progress.confirmation
            && confirmation.responder.as_deref() == Some(label)
        {
            confirmation.responder = None;
            confirmations.push(entry.task.clone());
        }
    }
    for task in confirmations {
        saves.offer_confirmation(&task)?;
    }
    SAVES.1.notify_all();
    Ok(())
}

#[cfg(test)]
fn execute<T: Serialize>(
    label: &str,
    request_id: String,
    root: &str,
    session_id: Option<&str>,
    reason: &str,
    action: impl FnMut(&[EntityIdentityChange], &[FileVersion]) -> AppResult<WriteResult<T>>,
) -> AppResult<WriteResult<T>> {
    execute_queued(
        &enqueue(label, request_id, root, session_id)?,
        root,
        session_id,
        reason,
        action,
    )
}

pub fn release_project_session(session_id: &str) -> AppResult<()> {
    java_project::release_session(session_id)?;
    java_analysis::close_registered_session(session_id)?;
    release_source_watch(&format!("core:{session_id}"))?;
    release_source_watch(session_id)?;
    let revision = project::reference_revision(None)?;
    if let Some(root) = project::unregister_project_session(session_id)? {
        publish_source_status(&root, SourceSyncState::Released, None)?;
        file_history::release_root_history(&root)?;
    }
    clear_session_media(session_id);
    project::reference_sources_changed(Some(session_id))?;
    if revision != project::reference_revision(None)? {
        let delivery = project::reference_sources()
            .and_then(|snapshot| publish_references(snapshot, project::reference_updates()?));
        if let Err(error) = delivery {
            diagnostics::failure(
                "references.close_notification_failed",
                error,
                json!({"sessionId":session_id,"previousRevision":revision}),
            );
        }
    }
    windows::release_session(session_id)
}

#[cfg(test)]
mod tests {
    use crate::test_support::file_formats;

    use crate::services::file_history::query_file_history;
    use crate::services::project_sync::release_project_session;

    use super::*;
    #[cfg(test)]
    use crate::models::*;
    #[cfg(test)]
    use crate::models::{EntityKind, JointEditSnapshot, SaveAction, TextSave};
    #[cfg(test)]
    use crate::services::project::PerformanceTrace;
    use crate::services::project::test_support::{project_workspace, release_workspace};
    #[cfg(test)]
    use crate::services::{
        file_history, project, project_save, text_file_editing, write_transactions,
    };
    use crate::test_support::work_counts;
    use crate::test_support::{self, SOURCE_WATCH_TEST_QUEUE as TEST_QUEUE};
    #[cfg(test)]
    use crate::{io, services};
    use serde::{Serializer, ser::Error as _};
    use serde_json::Value;
    #[cfg(test)]
    use std::cell::Cell;
    #[cfg(test)]
    use std::collections::BTreeSet;
    use std::fs;
    use std::io::ErrorKind;
    use std::sync::mpsc;
    use std::sync::mpsc::Receiver;
    use std::time::Duration;
    #[cfg(test)]
    use std::{slice, thread};
    use tauri::Error;
    use tauri::ipc::InvokeResponseBody;

    #[test]
    fn external_session_unchanged_publication_preserves_reference_revision() {
        if test_support::isolated_test() {
            return;
        }
        let root = project_workspace("unchanged_reference");
        let manifest = project::open_reader_session(&root, None).unwrap();
        let id = &manifest.session_id;
        project::set_reference_sources(slice::from_ref(id)).unwrap();
        let before = project::reference_revision(None).unwrap();
        let report = project_save::publish_reviewed(&manifest, || {
            Ok((WriteResult::from_changes(Vec::new()), "unchanged"))
        })
        .unwrap();
        let after = project::reference_revision(None).unwrap();
        release_project_session(id).unwrap();
        root.close().unwrap();
        assert_eq!(report, "unchanged");
        assert_eq!(after, before);
    }

    #[test]
    fn external_session_unchanged_publication_has_no_saved_event() {
        let root = project_workspace("unchanged_publication");
        let path = root.to_string_lossy();
        let label = "no-op-review";
        let receiver = window(label);
        let task = enqueue_reviewed(label.into(), &path, label).unwrap();
        execute_queued(&task, &path, Some(label), "save", |_, _| {
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
        let saved = receiver
            .try_iter()
            .any(|delivery| delivery["kind"] == "saved" && delivery["requestId"] == label);
        release_window(label).unwrap();
        root.close().unwrap();
        assert!(!saved);
    }

    #[test]
    fn external_session_queues_a_single_watch_event_during_a_desktop_publication() {
        if test_support::isolated_test() {
            return;
        }
        let root = project_workspace("watch_during_publication");
        let path = root.join("mod_info.json");
        fs::write(&path, r#"{"id":"initial"}"#).unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("watch.publication"),
        )
        .unwrap();
        let id = &manifest.session_id;
        let scope = CloseScope::Sessions {
            session_ids: vec![id.clone()],
        };
        windows::hold_close(71, "main", &scope, None, Some(&manifest.mod_root))
            .unwrap()
            .unwrap();
        let task = enqueue_reviewed("publish".into(), &manifest.mod_root, id).unwrap();
        execute_queued(&task, &manifest.mod_root, Some(id), "save", |_, _| {
            fs::write(&path, r#"{"id":"updated"}"#)?;
            source_changes::enqueue_source_batch(SourceChangeBatch {
                root: manifest.mod_root.clone(),
                paths: [path.clone()].into(),
                ..Default::default()
            });
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
        windows::release_close(71).unwrap();
        source_changes::wait_source_batches(&manifest.mod_root).unwrap();
        let accepted = project::current_project_manifest(id)
            .unwrap()
            .mod_info
            .unwrap();
        release_project_session(id).unwrap();
        root.close().unwrap();
        assert_eq!(accepted["id"], "updated");
    }

    #[test]
    fn external_session_orders_reviewed_writes_behind_a_source_refresh() {
        let root = project_workspace("watch_before_publication");
        let manifest = project::open_reader_session(&root, None).unwrap();
        let id = &manifest.session_id;
        let lease = io::acquire_root_write_lock(&root).unwrap();
        let path = root.join("mod_info.json");
        fs::write(&path, r#"{"id":"fresh"}"#).unwrap();
        source_changes::enqueue_source_batch(SourceChangeBatch {
            root: manifest.mod_root.clone(),
            paths: [path].into(),
            ..Default::default()
        });
        let queued = enqueue_reviewed("after-watch".into(), &manifest.mod_root, id);
        drop(lease);
        let mut accepted = None;
        if let Ok(task) = &queued {
            execute_queued(task, &manifest.mod_root, Some(id), "save", |_, _| {
                accepted = project::current_project_manifest(id)?.mod_info;
                Ok(WriteResult::<()>::from_changes(Vec::new()))
            })
            .unwrap();
        }
        source_changes::wait_source_batches(&manifest.mod_root).unwrap();
        release_project_session(id).unwrap();
        root.close().unwrap();
        assert_eq!(queued.err().map(|e| e.code()), None);
        assert_eq!(accepted.unwrap()["id"], "fresh");
    }

    #[test]
    fn reviewed_write_must_never_wait_behind_a_save_that_needs_user_input() {
        let root = project_workspace("plan_must_decline_queue");
        let path = root.to_string_lossy();
        let first = enqueue("main", "active".into(), &path, None).unwrap();
        let external = enqueue_reviewed("reviewed".into(), &path, "external-session");
        execute_queued(&first, &path, None, "refresh", |_, _| {
            Ok(WriteResult::from_changes(Vec::new()))
        })
        .unwrap();
        if let Ok(task) = &external {
            execute_queued(task, &path, None, "refresh", |_, _| {
                Ok(WriteResult::from_changes(Vec::new()))
            })
            .unwrap();
        }
        root.close().unwrap();
        assert_eq!(
            external.err().map(|error| error.code()),
            Some("project.busy")
        );
    }

    #[test]
    fn source_watch_status_publishes_changes_and_replays_the_current_snapshot() {
        let serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("source_status_changes");
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("source.status"),
        )
        .unwrap();
        let first = window("source-status-first");
        publish_source_status(&manifest.mod_root, SourceSyncState::Watching, None).unwrap();
        publish_source_status(&manifest.mod_root, SourceSyncState::Watching, None).unwrap();
        let owned = |delivery: &Value| {
            delivery["kind"] == "sourceStatus" && delivery["root"] == manifest.mod_root
        };
        assert_eq!(first.try_iter().filter(owned).count(), 1);
        let second = window("source-status-second");
        assert_eq!(second.try_iter().filter(owned).count(), 1);
        publish_source_status(
            &manifest.mod_root,
            SourceSyncState::Failed,
            Some(AppError::message("source.failure", "actual failure").diagnostic()),
        )
        .unwrap();
        publish_source_status(&manifest.mod_root, SourceSyncState::Watching, None).unwrap();
        assert_eq!(first.try_iter().filter(owned).count(), 2);
        publish_source_status(&manifest.mod_root, SourceSyncState::Released, None).unwrap();
        release_window("source-status-first").unwrap();
        release_window("source-status-second").unwrap();
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
        drop(serial);
    }

    #[test]
    fn source_watch_following_batch_enters_the_root_queue_while_current_batch_waits() {
        let serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("review_following_batch");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let path = root.join("data/hulls/ship_data.csv");
        fs::write(&path, "id,name\nreview,Initial\n").unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("review.queue"),
        )
        .unwrap();
        let blocker = enqueue(
            "review-queue",
            "review-blocker".into(),
            &manifest.mod_root,
            Some(&manifest.session_id),
        )
        .unwrap();
        fs::write(&path, "id,name\nreview,First\n").unwrap();
        source_changes::enqueue_source_batch(SourceChangeBatch {
            root: manifest.mod_root.clone(),
            paths: [path.clone()].into(),
            ..Default::default()
        });
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(5) {
            if saves().unwrap().roots[&blocker.root].len() >= 2
                && source_changes::source_batch_running(&manifest.mod_root)
            {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        fs::write(&path, "id,name\nreview,Following\n").unwrap();
        source_changes::enqueue_source_batch(SourceChangeBatch {
            root: manifest.mod_root.clone(),
            paths: [path].into(),
            ..Default::default()
        });
        let queued = saves().unwrap().roots[&blocker.root].len();
        execute_queued(
            &blocker,
            &manifest.mod_root,
            Some(&manifest.session_id),
            "save",
            |_, _| Ok(WriteResult::<()>::from_changes(Vec::new())),
        )
        .unwrap();
        source_changes::wait_source_batches(&manifest.mod_root).unwrap();
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
        drop(serial);
        assert_eq!(
            queued, 3,
            "save, executing source batch and merged following batch are queued"
        );
    }

    #[test]
    fn source_watch_review_core_subscription_replays_its_existing_failure_to_a_scoped_window() {
        if test_support::isolated_test() {
            return;
        }
        let serial = TEST_QUEUE.lock().unwrap();
        configure_source_watch(true).unwrap();
        let root = project_workspace("review_core_status_replay");
        let core = root.join("starsector-core");
        fs::create_dir_all(&core).unwrap();
        let subscription = begin_source_watch(&core).unwrap();
        let actual_root = subscription.root().to_string();
        retain_source_watch(
            "review-core-existing".into(),
            subscription,
            ResourceSource::Core,
        )
        .unwrap();
        let receiver = window("review-core-replay");
        saves()
            .unwrap()
            .windows
            .get_mut("review-core-replay")
            .unwrap()
            .root = Some(root.join("mod").to_string_lossy().into_owned());
        publish_source_status(
            &actual_root,
            SourceSyncState::Failed,
            Some(AppError::message("source.watch_failed", "review existing failure").diagnostic()),
        )
        .unwrap();
        set_window_core_subscription("review-core-replay", Some(&root.to_string_lossy())).unwrap();
        let failures = receiver
            .try_iter()
            .filter(|delivery| {
                delivery["kind"] == "sourceStatus"
                    && delivery["state"] == "failed"
                    && windows_path_key(delivery["root"].as_str().unwrap())
                        == windows_path_key(&actual_root)
            })
            .count();
        release_window("review-core-replay").unwrap();
        release_source_watch("review-core-existing").unwrap();
        root.close().unwrap();
        drop(serial);
        assert_eq!(failures, 1);
    }

    #[test]
    fn source_watch_review_source_kind_follows_registered_root_role() {
        let serial = TEST_QUEUE.lock().unwrap();
        let work = project_workspace("review_source_role");
        let root = work.join("starsector-core");
        fs::create_dir_all(&root).unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("review.role"),
        )
        .unwrap();
        let receiver = window("review-source-role");
        publish_source_status(
            &manifest.mod_root,
            SourceSyncState::Failed,
            Some(AppError::message("source.watch_failed", "review role failure").diagnostic()),
        )
        .unwrap();
        let source = receiver
            .try_iter()
            .find(|delivery| {
                delivery["kind"] == "sourceStatus"
                    && windows_path_key(delivery["root"].as_str().unwrap())
                        == windows_path_key(&manifest.mod_root)
            })
            .unwrap()["source"]
            .clone();
        release_project_session(&manifest.session_id).unwrap();
        release_window("review-source-role").unwrap();
        work.close().unwrap();
        drop(serial);
        assert_eq!(source, "mod");
    }

    #[test]
    fn source_watch_review_manual_refresh_updates_every_same_root_session() {
        let serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("review_manual_sessions");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let path = root.join("data/hulls/ship_data.csv");
        fs::write(&path, "id,name\nreview,Original\n").unwrap();
        let first = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("review.first"),
        )
        .unwrap();
        let second = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("review.second"),
        )
        .unwrap();
        for manifest in [&first, &second] {
            services::query_csv_table_index(
                &manifest.session_id,
                CsvTableKey::Ships,
                1,
                None,
                CsvSearchField::IdName,
                &[],
            )
            .unwrap();
        }
        fs::write(&path, "id,name\nreview,Updated\n").unwrap();
        let result = project_save::execute_typed_save::<Value>(SaveAction::RefreshProjectSources(
            SourceRefresh {
                session_id: first.session_id.clone(),
                sources: vec![InvalidatedResourceScope {
                    source: ResourceSource::Mod,
                    rel_path: "data/hulls/ship_data.csv".into(),
                }],
            },
        ))
        .unwrap();
        let names = [&first, &second].map(|manifest| {
            services::query_csv_table_index(
                &manifest.session_id,
                CsvTableKey::Ships,
                1,
                None,
                CsvSearchField::IdName,
                &[],
            )
            .unwrap()
            .rows[0]
                .data["name"]
                .clone()
        });
        release_project_session(&first.session_id).unwrap();
        release_project_session(&second.session_id).unwrap();
        root.close().unwrap();
        drop(serial);
        assert_eq!(
            (result.session_updates.len(), names),
            (2, [json!("Updated"), json!("Updated")])
        );
    }

    #[test]
    fn source_watch_review_core_listener_failure_remains_failed_after_content_delivery() {
        let serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("review_core_status");
        let path = root.join("starsector-core/graphics/review.png");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "image").unwrap();
        let receiver = window("review-core-status");
        saves()
            .unwrap()
            .windows
            .get_mut("review-core-status")
            .unwrap()
            .core_root = Some(root.to_string_lossy().into_owned());
        consume_source_batch(&SourceChangeBatch {
            root: root.join("starsector-core").to_string_lossy().into_owned(),
            paths: [path].into(),
            diagnostic: Some(
                AppError::message("source.watch_failed", "review listener failure").diagnostic(),
            ),
            ..Default::default()
        });
        let deliveries = receiver
            .try_iter()
            .filter(|delivery| {
                delivery["kind"] == "sourceStatus"
                    && windows_path_key(delivery["root"].as_str().unwrap())
                        == windows_path_key(&root.join("starsector-core").to_string_lossy())
            })
            .collect::<Vec<_>>();
        let final_state = deliveries.last().unwrap()["state"].clone();
        release_window("review-core-status").unwrap();
        root.close().unwrap();
        drop(serial);
        assert_eq!(final_state, "failed");
    }

    #[test]
    fn source_watch_review_failed_core_receiver_preserves_other_window_delivery() {
        let serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("review_core_receivers");
        let path = root.join("starsector-core/graphics/review.png");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "image").unwrap();
        drop(window("review-core-a-broken"));
        let receiver = window("review-core-b-live");
        for label in ["review-core-a-broken", "review-core-b-live"] {
            saves().unwrap().windows.get_mut(label).unwrap().core_root =
                Some(root.to_string_lossy().into_owned());
        }
        let result = consume_core_batch(&SourceChangeBatch {
            root: root.join("starsector-core").to_string_lossy().into_owned(),
            paths: [path].into(),
            ..Default::default()
        });
        let delivered = receiver
            .try_iter()
            .filter(|delivery| delivery["kind"] == "coreChanged")
            .count();
        release_window("review-core-a-broken").unwrap();
        release_window("review-core-b-live").unwrap();
        root.close().unwrap();
        drop(serial);
        assert_eq!((result.is_ok(), delivered), (true, 1));
    }

    #[test]
    fn source_watch_core_mods_progress_independently_and_keep_mod_priority() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        let work = project_workspace("core_mod_fanout").with_cleanup(release_watched_workspace);
        let game = work.join("game");
        let core = game.join("starsector-core");
        let path = core.join("data/weapons/proj/shared.proj");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"shared","damage":1}"#).unwrap();
        let mut manifests = Vec::new();
        for index in 0..2 {
            let root = game.join(format!("mods/sample{index}"));
            fs::create_dir_all(root.join("data/weapons/proj")).unwrap();
            if index == 0 {
                fs::write(
                    root.join("data/weapons/proj/shared.proj"),
                    r#"{"id":"shared","damage":3}"#,
                )
                .unwrap();
            }
            let subscription = begin_source_watch(&core).unwrap();
            let manifest = project::open_project_session_traced(
                &root,
                Some(&game),
                &mut PerformanceTrace::new("core.fanout"),
            )
            .unwrap();
            retain_source_watch(
                format!("core:{}", manifest.session_id),
                subscription,
                ResourceSource::Core,
            )
            .unwrap();
            manifests.push(manifest);
        }
        let receiver = window("core-watch-first");
        configure_source_watch(true).unwrap();
        wait_source_roots(&receiver, &[&core.to_string_lossy()]);
        let lease = io::acquire_root_write_lock(Path::new(&manifests[0].mod_root)).unwrap();
        fs::write(&path, r#"{"id":"shared","damage":2}"#).unwrap();
        // Independent progress is established while the first root remains leased.
        source_delivery(&receiver, |delivery| {
            delivery["kind"] == "saved"
                && delivery["event"]["sessionId"] == manifests[1].session_id
                && services::query_entity(
                    &manifests[1].session_id,
                    EntityKind::Projectile,
                    "shared",
                )
                .unwrap()
                .unwrap()
                .data["damage"]
                    == 2
        });
        drop(lease);
        source_delivery(&receiver, |delivery| {
            delivery["kind"] == "saved"
                && delivery["event"]["sessionId"] == manifests[0].session_id
                && services::query_entity(
                    &manifests[0].session_id,
                    EntityKind::Projectile,
                    "shared",
                )
                .unwrap()
                .unwrap()
                .data["damage"]
                    == 3
        });
        for manifest in manifests {
            release_project_session(&manifest.session_id).unwrap();
        }
        release_window("core-watch-first").unwrap();
        work.close().unwrap();
    }

    #[test]
    fn source_watch_shared_core_root_rescans_updates_and_releases() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        let work = project_workspace("shared_core_queue").with_cleanup(release_watched_workspace);
        let game = work.join("game");
        let core = game.join("starsector-core");
        let mod_root = game.join("mods/sample");
        let path = core.join("data/weapons/proj/shared.proj");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::create_dir_all(&mod_root).unwrap();
        fs::write(&path, r#"{"id":"shared","damage":1}"#).unwrap();
        let mut manifests = Vec::new();
        for root in [&core, &core, &mod_root] {
            let subscription = begin_source_watch(root).unwrap();
            let core_subscription = begin_source_watch(&core).unwrap();
            let manifest = project::open_project_session_traced(
                root,
                Some(&game),
                &mut PerformanceTrace::new("source.sharedCore"),
            )
            .unwrap();
            retain_source_watch(
                manifest.session_id.clone(),
                subscription,
                ResourceSource::Mod,
            )
            .unwrap();
            retain_source_watch(
                format!("core:{}", manifest.session_id),
                core_subscription,
                ResourceSource::Core,
            )
            .unwrap();
            manifests.push(manifest);
        }
        let owner = format!("watch:{}", windows_path_key(&work.to_string_lossy()));
        let receiver = window(&owner);
        configure_source_watch(true).unwrap();
        wait_source_roots(
            &receiver,
            &[&core.to_string_lossy(), &manifests[2].mod_root],
        );
        for manifest in &manifests {
            assert_eq!(
                services::query_entity(&manifest.session_id, EntityKind::Projectile, "shared")
                    .unwrap()
                    .unwrap()
                    .data["damage"],
                1
            );
        }
        for damage in [2, 3] {
            // A queued earlier delivery must not count as acceptance of the next file version.
            saves().unwrap().windows[&owner]
                .send(ProjectSyncDelivery::Saved {
                    request_id: "earlier-source".into(),
                    event: json!({"result":{"sessionUpdates":manifests.iter().map(|manifest|
                    json!({"sessionId":manifest.session_id})).collect::<Vec<_>>()}}),
                })
                .unwrap();
            let reads = work_counts::count("read", &path);
            fs::write(&path, format!(r#"{{"id":"shared","damage":{damage}}}"#)).unwrap();
            let mut updated = BTreeSet::new();
            source_delivery(&receiver, |delivery| {
                if delivery["kind"] == "saved" {
                    for update in delivery["event"]["result"]["sessionUpdates"]
                        .as_array()
                        .unwrap()
                    {
                        let id = update["sessionId"].as_str().unwrap();
                        if manifests.iter().any(|manifest| manifest.session_id == id)
                            && services::query_entity(id, EntityKind::Projectile, "shared")
                                .unwrap()
                                .unwrap()
                                .data["damage"]
                                == damage
                        {
                            updated.insert(id.to_string());
                        }
                    }
                }
                updated.len() == manifests.len()
            });
            source_changes::wait_source_batches(&manifests[0].mod_root).unwrap();
            assert_eq!(work_counts::count("read", &path) - reads, 1);
            for manifest in &manifests {
                assert_eq!(
                    services::query_entity(&manifest.session_id, EntityKind::Projectile, "shared")
                        .unwrap()
                        .unwrap()
                        .data["damage"],
                    damage
                );
                assert_project_idle(&manifest.mod_root);
            }
            wait_projects(
                &manifests
                    .iter()
                    .map(|manifest| manifest.mod_root.clone())
                    .collect::<Vec<_>>(),
            )
            .unwrap();
        }
        configure_source_watch(false).unwrap();
        for manifest in manifests {
            release_project_session(&manifest.session_id).unwrap();
        }
        release_window(&owner).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn source_watch_failed_core_batch_releases_its_queued_task() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let work = project_workspace("failed_core_queue").with_cleanup(release_watched_workspace);
        let core = work.join("starsector-core");
        fs::create_dir_all(&core).unwrap();
        let manifest = project::open_project_session_traced(
            &core,
            Some(&work),
            &mut PerformanceTrace::new("source.failedCore"),
        )
        .unwrap();
        let owner = format!("watch:{}", windows_path_key(&work.to_string_lossy()));
        let receiver = window(&owner);
        let lease = io::acquire_root_write_lock(Path::new(&manifest.mod_root)).unwrap();
        source_changes::enqueue_source_batch(SourceChangeBatch {
            root: manifest.mod_root.clone(),
            rescan: true,
            ..Default::default()
        });
        fs::rename(&core, work.join("moved-core")).unwrap();
        drop(lease);
        source_delivery(&receiver, |delivery| {
            delivery["kind"] == "sourceStatus"
                && delivery["state"] == "failed"
                && windows_path_key(delivery["root"].as_str().unwrap())
                    == windows_path_key(&manifest.mod_root)
        });
        source_changes::wait_source_batches(&manifest.mod_root).unwrap();
        wait_projects(slice::from_ref(&manifest.mod_root)).unwrap();
        assert_project_idle(&manifest.mod_root);
        release_project_session(&manifest.session_id).unwrap();
        release_window(&owner).unwrap();
        work.close().unwrap();
    }

    fn release_watched_workspace(root: &Path) -> Vec<String> {
        let mut errors = release_workspace(root);
        for label in ["core-watch-first", "core-watch-second"] {
            if let Err(error) = release_window(label) {
                errors.push(error.to_string());
            }
        }
        if let Err(error) = release_window(&format!(
            "watch:{}",
            windows_path_key(&root.to_string_lossy())
        )) {
            errors.push(error.to_string());
        }
        errors
    }
    #[test]
    fn source_watch_core_notifies_windows_without_mods_and_releases_each_subscription() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        configure_source_watch(true).unwrap();
        let root = project_workspace("core_windows").with_cleanup(release_watched_workspace);
        let graphics = root.join("starsector-core/graphics");
        fs::create_dir_all(&graphics).unwrap();
        let game = io::canonical_path(&root, "starsector root").unwrap();
        fs::write(graphics.join("before.png"), "first").unwrap();
        let first = window("core-watch-first");
        let second = window("core-watch-second");
        set_window_core_subscription("core-watch-first", Some(&root.to_string_lossy())).unwrap();
        set_window_core_subscription("core-watch-second", Some(&root.to_string_lossy())).unwrap();
        assert_eq!(
            services::scan_core_graphics(&root.to_string_lossy()).unwrap(),
            vec!["graphics/before.png"]
        );
        fs::remove_file(graphics.join("before.png")).unwrap();
        fs::write(graphics.join("after.png"), "second").unwrap();
        for receiver in [&first, &second] {
            source_delivery(receiver, |delivery| {
                delivery["kind"] == "coreChanged"
                    && delivery["root"] == game.to_string_lossy().as_ref()
                    && services::scan_core_graphics(&root.to_string_lossy()).unwrap()
                        == vec!["graphics/after.png"]
            });
        }
        assert_eq!(
            services::scan_core_graphics(&root.to_string_lossy()).unwrap(),
            vec!["graphics/after.png"]
        );
        source_changes::wait_source_batches(&game.join("starsector-core").to_string_lossy())
            .unwrap();
        second.try_iter().for_each(drop);
        retry_source_watch(
            "core-watch-first",
            &root.join("starsector-core").to_string_lossy(),
        )
        .unwrap();
        source_delivery(&second, |delivery| {
            delivery["kind"] == "sourceStatus"
                && delivery["state"] == "scanning"
                && windows_path_key(delivery["root"].as_str().unwrap())
                    == windows_path_key(&game.join("starsector-core").to_string_lossy())
        });
        source_delivery(&second, |delivery| {
            assert_ne!(
                delivery["kind"], "coreChanged",
                "unchanged rescan retains completed Core products: {delivery}"
            );
            delivery["kind"] == "sourceStatus"
                && delivery["state"] == "watching"
                && windows_path_key(delivery["root"].as_str().unwrap())
                    == windows_path_key(&game.join("starsector-core").to_string_lossy())
        });
        release_window("core-watch-first").unwrap();
        assert!(
            !SOURCE_WATCHES
                .lock()
                .unwrap()
                .contains_key("core-window:core-watch-first")
        );
        assert!(
            SOURCE_WATCHES
                .lock()
                .unwrap()
                .contains_key("core-window:core-watch-second")
        );
        release_window("core-watch-second").unwrap();
        assert!(
            !SOURCE_WATCHES
                .lock()
                .unwrap()
                .contains_key("core-window:core-watch-second")
        );
        root.close().unwrap();
    }
    #[test]
    fn source_watch_reopens_existing_mods_and_catches_up_after_settings_enable() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("source_watch_settings_catchup")
            .with_cleanup(release_watched_workspace);
        let path = root.join("data/hulls/ship_data.csv");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "id,name\nsample,Before\n").unwrap();
        let subscription = begin_source_watch(&root).unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("source.settings"),
        )
        .unwrap();
        retain_source_watch(
            manifest.session_id.clone(),
            subscription,
            ResourceSource::Mod,
        )
        .unwrap();
        let owner = format!("watch:{}", windows_path_key(&root.to_string_lossy()));
        let receiver = window(&owner);
        services::query_csv_table_index(
            &manifest.session_id,
            CsvTableKey::Ships,
            1,
            None,
            CsvSearchField::IdName,
            &[],
        )
        .unwrap();
        configure_source_watch(true).unwrap();
        wait_source_roots(&receiver, &[&manifest.mod_root]);

        configure_source_watch(false).unwrap();
        assert!(
            SOURCE_WATCHES
                .lock()
                .unwrap()
                .contains_key(&manifest.session_id)
        );
        assert_eq!(
            retry_source_watch(&owner, &manifest.mod_root)
                .unwrap_err()
                .code(),
            "source.watch_disabled"
        );
        fs::write(&path, "id,name\nsample,After\n").unwrap();
        thread::sleep(Duration::from_millis(100));
        let disabled = receiver.try_iter().collect::<Vec<_>>();
        assert!(disabled.iter().all(|delivery| delivery["kind"] != "saved"));
        assert_eq!(
            disabled
                .iter()
                .filter(|delivery| delivery["state"] == "released")
                .count(),
            2
        );

        configure_source_watch(true).unwrap();
        let delivery = source_delivery(&receiver, |delivery| {
            delivery["kind"] == "saved"
                && delivery["event"]["sessionId"] == manifest.session_id
                && delivery["event"]["reason"] == "refresh"
                && services::query_csv_table_index(
                    &manifest.session_id,
                    CsvTableKey::Ships,
                    1,
                    None,
                    CsvSearchField::IdName,
                    &[],
                )
                .unwrap()
                .rows[0]
                    .data["name"]
                    == "After"
        });
        let event = &delivery["event"];
        assert_eq!(
            event["result"]["sessionUpdates"].as_array().unwrap().len(),
            1
        );

        release_project_session(&manifest.session_id).unwrap();
        release_window(&owner).unwrap();
        configure_source_watch(false).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn source_watch_reports_failure_and_explicit_retry_progress() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        configure_source_watch(true).unwrap();
        let root = project_workspace("source_retry_status").with_cleanup(release_watched_workspace);
        let path = root.join("mod_info.json");
        fs::write(&path, r#"{"id":"sample","name":"Sample"}"#).unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("source.retry"),
        )
        .unwrap();
        let owner = format!("watch:{}", windows_path_key(&root.to_string_lossy()));
        let receive = window(&owner);
        fs::write(&path, "{").unwrap();
        consume_source_batch(&SourceChangeBatch {
            root: manifest.mod_root.clone(),
            paths: [path.clone()].into(),
            ..Default::default()
        });
        assert!(
            receive
                .try_iter()
                .any(|delivery| delivery["state"] == "failed")
        );
        fs::write(&path, r#"{"id":"sample","name":"Recovered"}"#).unwrap();
        let subscription = begin_source_watch(&root).unwrap();
        retain_source_watch(
            manifest.session_id.clone(),
            subscription,
            ResourceSource::Mod,
        )
        .unwrap();
        retry_source_watch(&owner, &manifest.mod_root).unwrap();
        source_delivery(&receive, |delivery| {
            delivery["kind"] == "sourceStatus"
                && delivery["state"] == "scanning"
                && delivery["root"] == manifest.mod_root
        });
        source_delivery(&receive, |delivery| {
            delivery["kind"] == "sourceStatus"
                && delivery["state"] == "watching"
                && delivery["root"] == manifest.mod_root
                && project::current_project_manifest(&manifest.session_id)
                    .unwrap()
                    .mod_info
                    .unwrap()["name"]
                    == "Recovered"
        });
        assert_eq!(
            project::current_project_manifest(&manifest.session_id)
                .unwrap()
                .mod_info
                .unwrap()["name"],
            "Recovered"
        );
        release_project_session(&manifest.session_id).unwrap();
        release_window(&owner).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn source_watch_updates_same_root_sessions_once_and_deduplicates_accepted_bytes() {
        if test_support::isolated_test() {
            return;
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("watched_sessions").with_cleanup(release_watched_workspace);
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        let path = root.join("data/hulls/ship_data.csv");
        fs::write(&path, "id,name\nsample,Initial\n").unwrap();
        let first_watch = begin_source_watch(&root).unwrap();
        let first = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("watch.first"),
        )
        .unwrap();
        retain_source_watch(first.session_id.clone(), first_watch, ResourceSource::Mod).unwrap();
        let second_watch = begin_source_watch(&root).unwrap();
        let second = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("watch.second"),
        )
        .unwrap();
        retain_source_watch(second.session_id.clone(), second_watch, ResourceSource::Mod).unwrap();
        let owner = format!("watch:{}", windows_path_key(&root.to_string_lossy()));
        let receive = window(&owner);
        configure_source_watch(true).unwrap();
        wait_source_roots(&receive, &[&first.mod_root]);
        fs::write(&path, "id,name\nsample,Updated\n").unwrap();
        let delivery = source_delivery(&receive, |delivery| {
            assert!(delivery["kind"] != "sourceStatus" || delivery["state"] != "scanning");
            delivery["kind"] == "saved"
                && delivery["event"]["modRoot"] == first.mod_root
                && [&first, &second].iter().all(|manifest| {
                    services::query_csv_table_index(
                        &manifest.session_id,
                        CsvTableKey::Ships,
                        2,
                        None,
                        CsvSearchField::IdName,
                        &[],
                    )
                    .unwrap()
                    .rows[0]
                        .data["name"]
                        == "Updated"
                })
        });
        let event = &delivery["event"];
        assert_eq!(event["reason"], "refresh");
        assert_eq!(
            event["result"]["sessionUpdates"].as_array().unwrap().len(),
            2
        );
        assert_eq!(event["result"]["changes"].as_array().unwrap().len(), 0);
        for manifest in [&first, &second] {
            let index = services::query_csv_table_index(
                &manifest.session_id,
                CsvTableKey::Ships,
                2,
                None,
                CsvSearchField::IdName,
                &[],
            )
            .unwrap();
            assert_eq!(index.rows[0].data["name"], "Updated");
            assert_eq!(
                query_file_history(&manifest.session_id, &manifest.mod_root)
                    .unwrap()
                    .undo_stack
                    .len(),
                0
            );
        }
        consume_source_batch(&SourceChangeBatch {
            root: first.mod_root.clone(),
            paths: [path].into(),
            ..Default::default()
        });
        assert!(
            receive
                .try_iter()
                .all(|delivery| delivery["kind"] != "saved"
                    || delivery["event"]["modRoot"] != first.mod_root)
        );
        release_project_session(&first.session_id).unwrap();
        release_project_session(&second.session_id).unwrap();
        release_window(&owner).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn release_existing_and_removed_roots_cleans_session_and_history() {
        let _serial = TEST_QUEUE.lock().unwrap();
        for remove_root in [false, true] {
            let root = project_workspace("release_removed_project");
            fs::write(root.join("notes.txt"), "before").unwrap();
            let manifest = project::open_project_session_traced(
                &root,
                None,
                &mut PerformanceTrace::new("release.removed"),
            )
            .unwrap();
            let sibling = project::open_project_session_traced(
                &root,
                None,
                &mut PerformanceTrace::new("release.same-root"),
            )
            .unwrap();
            let transaction = write_transactions::begin(
                &TextSave {
                    session_id: Some(manifest.session_id.clone()),
                    mod_root: manifest.mod_root.clone(),
                    path: root.join("notes.txt").to_string_lossy().into(),
                    text: "after".into(),
                    base_versions: vec![],
                },
                &[],
            )
            .unwrap();
            let result = text_file_editing::save_text_file(
                &manifest.mod_root,
                &root.join("notes.txt").to_string_lossy(),
                "after".into(),
            )
            .unwrap();
            let saved = transaction.commit(result, "saved").unwrap();
            assert_eq!(saved.history.undo_stack.len(), 1);
            if remove_root {
                fs::remove_dir_all(root.as_ref()).unwrap();
            }
            release_project_session(&manifest.session_id).unwrap();
            assert_eq!(
                file_history::snapshot_for_root(&manifest.mod_root)
                    .unwrap()
                    .undo_stack
                    .len(),
                1
            );
            release_project_session(&sibling.session_id).unwrap();
            assert!(
                !project::registered_session_ids()
                    .unwrap()
                    .contains(&manifest.session_id)
            );
            assert!(
                file_history::snapshot_for_root(&manifest.mod_root)
                    .unwrap()
                    .undo_stack
                    .is_empty()
            );
            assert_eq!(
                services::query_entity_list(&manifest.session_id, EntityKind::Ship)
                    .unwrap_err()
                    .code(),
                "session.unknown"
            );
            root.close().unwrap();
        }
    }

    fn window(label: &str) -> Receiver<Value> {
        subscribe(label, None, true)
    }
    fn subscribe(label: &str, root: Option<String>, file_text: bool) -> Receiver<Value> {
        let (send, receive) = mpsc::channel();
        register(
            label,
            root,
            file_text,
            Channel::new(move |body| {
                let value = match body {
                    InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
                    InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes).unwrap(),
                };
                send.send(value)
                    .map_err(|_| Error::Io(ErrorKind::BrokenPipe.into()))?;
                Ok(())
            }),
        )
        .unwrap();
        receive
    }

    fn source_delivery(receive: &Receiver<Value>, mut accept: impl FnMut(&Value) -> bool) -> Value {
        // One functional deadline covers earlier deliveries and the requested source completion.
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let delivery = receive
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("source completion arrives before its deadline");
            if accept(&delivery) {
                return delivery;
            }
        }
    }

    fn wait_source_roots(receive: &Receiver<Value>, roots: &[&str]) {
        let roots = roots
            .iter()
            .map(|root| {
                io::canonical_path(Path::new(root), "watch root")
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect::<Vec<_>>();
        let mut pending = roots
            .iter()
            .map(|root| windows_path_key(root))
            .collect::<BTreeSet<_>>();
        source_delivery(receive, |delivery| {
            if delivery["kind"] == "sourceStatus" && delivery["state"] == "watching" {
                pending.remove(&windows_path_key(delivery["root"].as_str().unwrap()));
            }
            pending.is_empty()
        });
        for root in roots {
            source_changes::wait_source_batches(&root).unwrap();
        }
        receive.try_iter().for_each(drop);
    }

    fn delivery_for_request(receive: &Receiver<Value>, kind: &str, request_id: &str) -> Value {
        loop {
            // The functional deadline allows file-backed saves to complete under concurrent CI load.
            let delivery = receive
                .recv_timeout(Duration::from_secs(15))
                .unwrap_or_else(|error| panic!("{request_id}: waiting for {kind}: {error}"));
            if delivery["kind"] == kind && delivery["requestId"] == request_id {
                return delivery;
            }
        }
    }

    fn assert_project_idle(root: &str) {
        let saves = saves().unwrap();
        assert!(!saves.roots.contains_key(&saves.registered_root(root)));
    }

    fn save_empty(owner: &str, id: &str, root: &str) {
        execute(owner, id.into(), root, None, "save", |_, _| {
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
    }

    #[test]
    fn unchanged_refresh_skips_encoding_and_leaves_the_following_write_visible() {
        struct Observe<'a>(&'a Cell<bool>);
        impl Serialize for Observe<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                self.0.set(true);
                serializer.serialize_unit()
            }
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        let owner = "refresh-observer";
        let root = project_workspace("unchanged_refresh");
        let path = root.to_string_lossy();
        let global = window(owner);
        let scoped = "refresh-project-observer";
        let receive = subscribe(scoped, Some(root_key(&path).unwrap()), true);
        let other = project_workspace("unrelated_save");
        let refresh = enqueue(owner, "refresh-unchanged".into(), &path, None).unwrap();
        let save = enqueue(owner, "save-after-refresh".into(), &path, None).unwrap();
        let encoded = Cell::new(false);
        execute_queued(&refresh, &path, None, "refresh", |_, _| {
            Ok(WriteResult::from_changes(Vec::new()).with_content(
                WriteContentTarget::Csv {
                    table: CsvTableKey::Ships,
                },
                Observe(&encoded),
            ))
        })
        .unwrap();
        assert!(!encoded.get());
        // The main window can receive a different project's save between these two requests.
        save_empty(owner, "unrelated-save", &other.to_string_lossy());
        let saved = global
            .try_iter()
            .filter(|event| event["kind"] == "saved")
            .collect::<Vec<_>>();
        assert!(
            saved
                .iter()
                .any(|event| event["requestId"] == "unrelated-save")
        );
        assert!(saved.iter().all(|event| event["requestId"] != refresh.id));
        assert!(receive.try_iter().all(|event| event["kind"] != "saved"));
        execute_queued(&save, &path, None, "save", |_, _| {
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
        for observer in [&global, &receive] {
            let delivery = delivery_for_request(observer, "saved", &save.id);
            assert_eq!(delivery["event"]["reason"], "save");
            assert_eq!(delivery["event"]["modRoot"], path.as_ref());
        }
        assert_project_idle(&path);
        release_window(scoped).unwrap();
        release_window(owner).unwrap();
        other.close().unwrap();
        root.close().unwrap();
    }

    #[test]
    fn serialization_recovery_reaches_new_subscribers_and_unblocks_the_queue() {
        struct Interrupted(Cell<bool>);
        impl Serialize for Interrupted {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                if self.0.replace(false) {
                    return Err(S::Error::custom("blocked receipt"));
                }
                serializer.serialize_str("complete")
            }
        }
        let _serial = TEST_QUEUE.lock().unwrap();
        for end in [false, true] {
            let root = project_workspace("resume_delivery");
            let text = root.to_string_lossy().into_owned();
            let first = window("delivery-first");
            let queued = enqueue("delivery-first", "interrupted".into(), &text, None).unwrap();
            let next = enqueue("delivery-first", "next".into(), &text, None).unwrap();
            let writing = text.clone();
            let worker = thread::spawn(move || {
                let mut writes = 0;
                let result = execute_queued(&queued, &writing, None, "save", |_, _| {
                    writes += 1;
                    assert_eq!(writes, 1);
                    let actual = text_file_editing::save_text_file(
                        &writing,
                        &Path::new(&writing).join("file.txt").to_string_lossy(),
                        "one write".into(),
                    )?;
                    Ok(actual.with_content(
                        WriteContentTarget::Csv {
                            table: CsvTableKey::Ships,
                        },
                        Interrupted(Cell::new(true)),
                    ))
                });
                assert_eq!(writes, 1);
                result.map(|_| ())
            });
            let failed = delivery_for_request(&first, "blocked", "interrupted");
            assert_eq!(failed["diagnostic"]["committedStage"], "delivery");
            assert_eq!(failed["diagnostic"]["message"], "blocked receipt");
            assert_eq!(fs::read(root.join("file.txt")).unwrap(), b"one write");
            release_window("delivery-first").unwrap();
            let second = window("delivery-second");
            assert_eq!(
                delivery_for_request(&second, "blocked", "interrupted"),
                failed
            );
            assert_eq!(
                wait_projects(slice::from_ref(&text))
                    .unwrap_err()
                    .committed_stage,
                Some(CommittedStage::Delivery)
            );
            if end {
                abandon(slice::from_ref(&text)).unwrap();
                let error = worker.join().unwrap().unwrap_err();
                assert_eq!(error.committed_stage(), Some(CommittedStage::Delivery));
                assert_eq!(error.code(), "write.recovery_abandoned");
            } else {
                retry("interrupted").unwrap();
                worker.join().unwrap().unwrap();
                let saved = delivery_for_request(&second, "saved", "interrupted");
                assert_eq!(saved["event"]["result"]["content"]["value"], "complete");
            }
            let following = execute_queued(&next, &text, None, "save", |_, _| {
                Ok(WriteResult::from_changes(Vec::new()))
            });
            assert_eq!(following.is_err(), end);
            assert_project_idle(&text);
            assert_eq!(fs::read(root.join("file.txt")).unwrap(), b"one write");
            assert!(
                second
                    .try_iter()
                    .all(|event| event["requestId"] != "interrupted")
            );
            release_window("delivery-second").unwrap();
            root.close().unwrap();
        }
    }

    #[test]
    fn reference_publisher_gets_delivery_errors_without_stopping_subscribers() {
        let mut saves = ProjectSaves::default();
        let (send, receive) = mpsc::channel();
        let main = SaveWindow {
            root: None,
            core_root: None,
            file_text: false,
            channel: Channel::new(|_| Err(Error::Io(ErrorKind::BrokenPipe.into()))),
        };
        saves.windows.insert("main".into(), main.clone());
        saves.windows.insert(
            "other".into(),
            SaveWindow {
                channel: Channel::new(move |_| {
                    send.send(()).unwrap();
                    Ok(())
                }),
                ..main
            },
        );
        let snapshot = ReferenceSources {
            revision: 4,
            ..Default::default()
        };
        assert!(
            saves
                .notify_references(snapshot.clone(), &json!({}), Some("main"))
                .is_err()
        );
        assert_eq!(saves.references.revision, 4);
        receive.try_recv().unwrap();
        // Ordinary source changes do not wait for a publisher's receipt.
        saves.notify_references(snapshot, &json!({}), None).unwrap();
        receive.try_recv().unwrap();
        saves
            .notify_references(ReferenceSources::default(), &json!({}), Some("main"))
            .unwrap();
        assert_eq!(saves.references.revision, 4);
        assert!(receive.try_recv().is_err());
    }

    #[test]
    fn project_completion_is_independent_of_subscriber_failure_and_release() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_subscribers");
        let receiver = window("observer");
        save_empty("observer", "first", &root.to_string_lossy());
        assert_eq!(
            delivery_for_request(&receiver, "saved", "first")["requestId"],
            "first"
        );
        assert!(task("first").is_err());
        drop(receiver);
        save_empty("observer", "broken-channel", &root.to_string_lossy());
        release_window("observer").unwrap();
        save_empty("observer", "released", &root.to_string_lossy());
        assert_project_idle(&root.to_string_lossy());
        root.close().unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn replaced_root_rejects_writing_and_releases_project_waiting() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let (fixture, outside, link) = TestWorkspace::junction("save_replaced_root", "linked");
        let project = fixture.join("project");
        fs::create_dir(&project).unwrap();
        let text = project.to_string_lossy().to_string();
        let queued = enqueue("replaced-root", "replaced-root".into(), &text, None).unwrap();
        fs::remove_dir(&project).unwrap();
        fs::rename(link, &project).unwrap();
        let error = execute_queued::<()>(&queued, &text, None, "save", |_, _| {
            panic!("replacement root is rejected before writing")
        })
        .unwrap_err();
        assert_eq!(error.code(), "path.link_rejected");
        wait_projects(&[text]).unwrap();
        assert!(!outside.join("saved.txt").exists());
        fs::remove_dir(project).unwrap();
        fixture.close().unwrap();
    }

    #[test]
    fn queued_failure_releases_its_position_and_missing_root_can_be_closed() {
        let _serial = TEST_QUEUE.lock().unwrap();
        for remove_before_enqueue in [false, true] {
            let root = project_workspace("save_missing_root");
            let text = root.to_string_lossy().to_string();
            if remove_before_enqueue {
                fs::remove_dir_all(&root).unwrap();
            }
            let first = enqueue("detached", "failed".into(), &text, None).unwrap();
            let second = enqueue("detached", "next".into(), &text, None).unwrap();
            if !remove_before_enqueue {
                fs::remove_dir_all(&root).unwrap();
            }
            let calls = Cell::new(0);
            assert!(
                execute_queued(&first, &text, None, "save", |_, _| {
                    calls.set(calls.get() + 1);
                    Ok(WriteResult::<()>::from_changes(Vec::new()))
                })
                .is_err()
            );
            assert_eq!(calls.get(), 0);
            fs::create_dir(&root).unwrap();
            execute_queued(&second, &text, None, "save", |_, _| {
                Ok(WriteResult::<()>::from_changes(Vec::new()))
            })
            .unwrap();
            fs::remove_dir_all(&root).unwrap();
            wait_projects(&[text]).unwrap();
            assert_project_idle(&root.to_string_lossy());
        }
    }

    #[test]
    fn receive_order_is_fixed_before_workers_start() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_receive_order");
        let text = root.to_string_lossy().to_string();
        let first = enqueue("ordered", "earlier".into(), &text, None).unwrap();
        let second = enqueue("ordered", "later".into(), &text, None).unwrap();
        let (send, receive) = mpsc::channel();
        let next_root = text.clone();
        let worker = thread::spawn(move || {
            execute_queued(&second, &next_root, None, "save", |_, _| {
                send.send(()).unwrap();
                Ok(WriteResult::<()>::from_changes(Vec::new()))
            })
            .unwrap()
        });
        execute_queued(&first, &text, None, "save", |_, _| {
            assert!(receive.try_recv().is_err());
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
        worker.join().unwrap();
        receive.recv().unwrap();
        assert_project_idle(&root.to_string_lossy());
        root.close().unwrap();
    }

    #[test]
    fn recovery_keeps_one_project_and_survives_all_subscribers_releasing() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_project_recovery");
        let other = project_workspace("save_project_unblocked");
        let text = root.to_string_lossy().to_string();
        let receiver = window("recovery-owner");
        let queued = enqueue("recovery-owner", "recover".into(), &text, None).unwrap();
        let following = enqueue("recovery-owner", "following".into(), &text, None).unwrap();
        let next_root = text.clone();
        let worker = thread::spawn(move || {
            execute_queued(&queued, &next_root, None, "save", |_, _| {
                io::retry_write(&next_root, || {
                    fs::read_to_string(Path::new(&next_root).join("available.txt"))?;
                    Ok(())
                })?;
                Ok(WriteResult::<()>::from_changes(Vec::new()))
            })
            .unwrap()
        });
        delivery_for_request(&receiver, "blocked", "recover");
        assert!(wait_projects(slice::from_ref(&text)).is_err());
        save_empty("other", "independent", &other.to_string_lossy());
        assert_project_idle(&other.to_string_lossy());
        assert_eq!(saves().unwrap().roots[&following.root].len(), 2);
        release_window("recovery-owner").unwrap();
        fs::write(root.join("available.txt"), "ready").unwrap();
        retry("recover").unwrap();
        worker.join().unwrap();
        execute_queued(&following, &text, None, "save", |_, _| {
            Ok(WriteResult::<()>::from_changes(Vec::new()))
        })
        .unwrap();
        assert_project_idle(&root.to_string_lossy());
        assert_project_idle(&other.to_string_lossy());
        root.close().unwrap();
        other.close().unwrap();
    }

    #[test]
    fn source_confirmation_cancellation_and_reappearing_files_end_without_writes() {
        let _serial = TEST_QUEUE.lock().unwrap();
        for reappeared in [false, true] {
            let root = project_workspace("missing_source_answer");
            let path = root.join("notes.txt");
            fs::write(&path, "before").unwrap();
            let captured = io::file_version(&path).unwrap();
            fs::remove_file(&path).unwrap();
            let owner = if reappeared {
                "reappeared"
            } else {
                "cancelled"
            };
            let receive = window(owner);
            let next_root = root.to_string_lossy().to_string();
            let worker = thread::spawn(move || {
                execute(
                    owner,
                    owner.into(),
                    &next_root,
                    None,
                    "save",
                    |identities, versions| {
                        let mut expected = vec![captured.clone()];
                        let _lease =
                            prepare_versions(&next_root, &mut expected, versions, identities)?;
                        fs::write(&expected[0].path, "saved")?;
                        Ok(WriteResult::<()>::from_changes(Vec::new()))
                    },
                )
                .unwrap_err()
                .code()
            });
            let delivery = delivery_for_request(&receive, "missing", owner);
            let paths: Vec<String> = serde_json::from_value(delivery["paths"].clone()).unwrap();
            if reappeared {
                fs::write(&path, "external").unwrap();
            }
            resolve_sources(owner, owner, &paths, reappeared).unwrap();
            assert_eq!(
                worker.join().unwrap(),
                if reappeared {
                    "write.version_conflict"
                } else {
                    "write.cancelled"
                }
            );
            if reappeared {
                assert_eq!(fs::read_to_string(&path).unwrap(), "external");
            } else {
                assert!(!path.exists());
            }
            assert_project_idle(&root.to_string_lossy());
            release_window(owner).unwrap();
            root.close().unwrap();
        }
    }

    #[test]
    fn missing_source_confirmation_follows_the_project_after_subscriber_release() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_confirmation_handoff");
        let text = root.to_string_lossy().to_string();
        let source = window("confirmation-source");
        let next_root = text;
        let worker = thread::spawn(move || {
            execute(
                "confirmation-source",
                "confirmation".into(),
                &next_root,
                None,
                "save",
                |_, _| {
                    if !io::source_recreation_allowed(
                        &next_root,
                        &Path::new(&next_root).join("notes.txt").to_string_lossy(),
                    ) {
                        return Err(AppError::SaveSourcesMissing {
                            paths: vec![
                                Path::new(&next_root)
                                    .join("notes.txt")
                                    .to_string_lossy()
                                    .into(),
                            ],
                        });
                    }
                    Ok(WriteResult::<()>::from_changes(Vec::new()))
                },
            )
            .unwrap()
        });
        let delivery = delivery_for_request(&source, "missing", "confirmation");
        let paths = serde_json::from_value::<Vec<String>>(delivery["paths"].clone()).unwrap();
        release_window("confirmation-source").unwrap();
        assert!(task("confirmation").is_ok());
        let receiver = window("confirmation-receiver");
        delivery_for_request(&receiver, "missing", "confirmation");
        assert_eq!(
            resolve_sources("confirmation-source", "confirmation", &paths, true)
                .unwrap_err()
                .code(),
            "write.confirmation_owner"
        );
        resolve_sources("confirmation-receiver", "confirmation", &paths, true).unwrap();
        assert_eq!(
            delivery_for_request(&receiver, "saved", "confirmation")["requestId"],
            "confirmation"
        );
        worker.join().unwrap();
        assert!(task("confirmation").is_err());
        release_window("confirmation-receiver").unwrap();
        root.close().unwrap();
    }

    #[test]
    fn explicit_abandon_ends_recovery_and_following_requests() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_abandon");
        let text = root.to_string_lossy().to_string();
        let receive = window("abandon-owner");
        let first = enqueue("abandon-owner", "blocked".into(), &text, None).unwrap();
        let following = enqueue("abandon-owner", "following".into(), &text, None).unwrap();
        let next_root = text.clone();
        let worker = thread::spawn(move || {
            execute_queued(&first, &next_root, None, "save", |_, _| {
                io::retry_write(&next_root, || {
                    Err::<(), _>(AppError::message("io.unexpected", "restore unavailable"))
                })?;
                Ok(WriteResult::<()>::from_changes(Vec::new()))
            })
            .unwrap_err()
            .code()
        });
        delivery_for_request(&receive, "blocked", "blocked");
        abandon(slice::from_ref(&text)).unwrap();
        assert_eq!(worker.join().unwrap(), "write.recovery_abandoned");
        assert_eq!(
            execute_queued(&following, &text, None, "save", |_, _| Ok(
                WriteResult::<()>::from_changes(Vec::new())
            ))
            .unwrap_err()
            .code(),
            "write.abandoned"
        );
        wait_projects(&[text]).unwrap();
        assert_project_idle(&root.to_string_lossy());
        release_window("abandon-owner").unwrap();
        root.close().unwrap();
    }
    #[test]
    fn one_multifile_save_delivers_one_event_and_one_history_entry_to_each_window() {
        let _serial = TEST_QUEUE.lock().unwrap();
        let root = project_workspace("save_queue_multifile");
        fs::create_dir_all(root.join("data/hulls")).unwrap();
        fs::create_dir_all(root.join("data/variants")).unwrap();
        fs::write(
            root.join("data/hulls/ship_data.csv"),
            "id,name,hitpoints\ndemo,Demo,100\n",
        )
        .unwrap();
        fs::write(
            root.join("data/hulls/demo.ship"),
            r#"{"hullId":"demo","hullName":"Demo","width":10}"#,
        )
        .unwrap();
        fs::write(
            root.join("data/variants/demo.variant"),
            r#"{"variantId":"demo","hullId":"demo","fluxVents":1,"weaponGroups":[]}"#,
        )
        .unwrap();
        let manifest = project::open_project_session_traced(
            &root,
            None,
            &mut PerformanceTrace::new("save.queue.test"),
        )
        .unwrap();
        let snapshot = services::query_joint_edit_request(&JointEditQuery {
            replace_paths: Vec::new(),
            root: JointEditRoot {
                session_id: manifest.session_id.clone(),
                mod_root: manifest.mod_root.clone(),
                kind: JointEditKind::Variant,
                id: "demo".into(),
            },
            row_key: None,
            values: None,
            new_sources: vec![],
            catalog: None,
            catalog_source: None,
        })
        .unwrap();
        let mut values = BTreeMap::new();
        for record in &snapshot.records {
            let mut value = record.value.clone();
            let JointValue::Present(data) = &mut value else {
                continue;
            };
            match &record.target {
                JointRecordTarget::Spec { target } if target.kind == EntityKind::Variant => {
                    data["fluxVents"] = serde_json::json!(2)
                }
                JointRecordTarget::Spec { target } if target.kind == EntityKind::Ship => {
                    data["width"] = serde_json::json!(20)
                }
                JointRecordTarget::Csv {
                    table: CsvTableKey::Ships,
                    ..
                } => data["hitpoints"] = serde_json::json!("200"),
                _ => continue,
            }
            values.insert(record.key.clone(), value);
        }
        assert_eq!(values.len(), 3);
        let payload = file_formats::joint_submission(JointEditSubmission {
            documents: Default::default(),
            csv_columns: Default::default(),
            base_versions: snapshot.base_versions.clone(),
            snapshot,
            values,
            json_write: Default::default(),
            create_overrides: vec![],
        });
        let first = window("multifile-first");
        let second = window("multifile-second");
        let broken = root.join("data/variants/broken.variant");
        fs::write(&broken, "{").unwrap();
        let scope = manifest.clone();
        let worker = thread::spawn(move || {
            execute(
                "multifile-first",
                "multifile".into(),
                &scope.mod_root,
                Some(&scope.session_id),
                "save",
                |_, _| {
                    project_save::execute_typed_save::<JointEditSnapshot>(
                        SaveAction::SaveJointEdit(Box::new(payload.clone())),
                    )
                },
            )
            .unwrap()
        });
        for receiver in [&first, &second] {
            delivery_for_request(receiver, "blocked", "multifile");
        }
        assert_eq!(
            query_file_history(&manifest.session_id, &manifest.mod_root)
                .unwrap()
                .undo_stack
                .len(),
            1
        );
        let unrelated = project_workspace("save_unrelated_delivery");
        save_empty("unrelated-owner", "unrelated", &unrelated.to_string_lossy());
        let summary = subscribe("multifile-model", Some(manifest.mod_root.clone()), false);
        delivery_for_request(&summary, "blocked", "multifile");
        fs::remove_file(broken).unwrap();
        retry("multifile").unwrap();
        let result = worker.join().unwrap();
        assert_eq!(result.changes.len(), 3);
        let paths = result
            .changes
            .iter()
            .map(|change| &change.after_path)
            .collect::<BTreeSet<_>>();
        assert_eq!(paths.len(), 3);
        assert_eq!(result.history.undo_stack.len(), 1);
        let a = delivery_for_request(&first, "saved", "multifile");
        let b = delivery_for_request(&second, "saved", "multifile");
        assert_eq!(a["event"], b["event"]);
        assert_eq!(a["event"]["result"]["changes"].as_array().unwrap().len(), 3);
        let model = delivery_for_request(&summary, "saved", "multifile");
        let value = &model["event"]["result"];
        assert_eq!(value["fileTextOmitted"], true);
        assert!(!result.base_versions.is_empty());
        assert_eq!(value["baseVersions"], json!(result.base_versions));
        assert_eq!(value["history"], json!(result.history));
        assert_eq!(value["sessionUpdates"], json!(result.session_updates));
        assert_eq!(value["content"], a["event"]["result"]["content"]);
        for (i, change) in result.changes.iter().enumerate() {
            assert!(change.after_text.is_some());
            assert_eq!(
                a["event"]["result"]["changes"][i]["afterText"],
                json!(change.after_text)
            );
            assert!(value["changes"][i]["afterText"].is_null());
        }
        release_window("multifile-model").unwrap();
        assert_project_idle(&root.to_string_lossy());
        release_window("multifile-first").unwrap();
        release_window("multifile-second").unwrap();
        unrelated.close().unwrap();
        release_project_session(&manifest.session_id).unwrap();
        root.close().unwrap();
    }
}
