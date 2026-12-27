use super::{SaveTask, enqueue, execute_queued, publish_reference_changes, saves};
use crate::errors::{AppError, AppResult, ErrorDiagnostic};
#[cfg(windows)]
use crate::io::ConfirmPublish;
use crate::io::FsRootBoundary;
use crate::models::{
    CommittedSessionUpdate, EntityIdentityChange, ProjectManifest, ProjectSyncDelivery,
    ResourceSource, SourceSyncState, WriteResult, windows_path_key,
};
use crate::services::project::{PerformanceTrace, SourceReadBatch};
use crate::services::source_watch::{self, SourceChangeBatch, SourceSubscription};
use crate::services::{project, project_session, windows};
use crate::{diagnostics, io, services};
#[cfg(windows)]
use serde_json::Value;
use serde_json::json;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread;
use std::time::Instant;
use tauri::AppHandle;
#[cfg(windows)]
use tauri::Manager;

/// Application assembly supplies the local request handler; session services own only its lifetime.
#[cfg(windows)]
pub(crate) struct DesktopRequest(pub fn(&AppHandle, &str, u32, Value, ConfirmPublish) -> Value);

#[cfg(test)]
#[path = "source_rename_tests.rs"]
mod source_rename_tests;

pub(super) struct RootSubscription {
    watch: SourceSubscription,
    source: ResourceSource,
}
pub(super) static SOURCE_WATCHES: LazyLock<Mutex<BTreeMap<String, RootSubscription>>> =
    LazyLock::new(Default::default);
static SOURCE_REQUEST: AtomicU64 = AtomicU64::new(0);
struct QueuedSource {
    batch: SourceChangeBatch,
    task: Option<Arc<SaveTask>>,
}
type SourceBatches = (Mutex<BTreeMap<String, Option<QueuedSource>>>, Condvar);
static SOURCE_BATCHES: LazyLock<SourceBatches> = LazyLock::new(Default::default);

pub(super) fn enqueue_source_batch(batch: SourceChangeBatch) {
    let root = batch.root.clone();
    let result = (|| -> AppResult<()> {
        let key = windows_path_key(&root);
        let mut lanes = SOURCE_BATCHES
            .0
            .lock()
            .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?;
        if let Some(Some(queued)) = lanes.get_mut(&key) {
            queued.batch.record_creations(batch.created);
            queued.batch.paths.extend(batch.paths);
            queued.batch.modified.extend(batch.modified);
            queued.batch.renames.extend(batch.renames);
            queued.batch.rescan |= batch.rescan;
            if batch.diagnostic.is_some() {
                queued.batch.diagnostic = batch.diagnostic;
            }
            return Ok(());
        }
        let task = project::registered_mod_session(&root)?
            .map(|session_id| {
                enqueue(
                    "source-watch",
                    format!("source:{}", SOURCE_REQUEST.fetch_add(1, Ordering::Relaxed)),
                    &root,
                    Some(&session_id),
                )
            })
            .transpose()?;
        let running = lanes
            .insert(key.clone(), Some(QueuedSource { batch, task }))
            .is_some();
        if running {
            return Ok(());
        }
        drop(lanes);
        thread::spawn(move || {
            loop {
                let mut queued = {
                    let mut lanes = SOURCE_BATCHES
                        .0
                        .lock()
                        .expect("source lanes remain available");
                    match lanes
                        .get_mut(&key)
                        .expect("source worker owns its lane")
                        .take()
                    {
                        Some(queued) => queued,
                        None => {
                            lanes.remove(&key);
                            SOURCE_BATCHES.1.notify_all();
                            return;
                        }
                    }
                };
                queued.batch.collect_modified_files();
                consume_queued_source_batch(&queued.batch, queued.task);
            }
        });
        Ok(())
    })();
    if let Err(error) = result {
        diagnostics::failure("source.enqueue_failed", error, json!({"root":root}));
    }
}

pub(super) fn wait_source_batches(root: &str) -> AppResult<()> {
    let mut lanes = SOURCE_BATCHES
        .0
        .lock()
        .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?;
    while lanes.contains_key(&windows_path_key(root)) {
        lanes = SOURCE_BATCHES
            .1
            .wait(lanes)
            .map_err(|_| AppError::message("source.watch_lock", "来源监听等待失败"))?;
    }
    Ok(())
}
#[cfg(test)]
pub(super) fn source_batch_running(root: &str) -> bool {
    SOURCE_BATCHES
        .0
        .lock()
        .unwrap()
        .get(&windows_path_key(root))
        .is_some_and(Option::is_none)
}

/// Applies the saved preference and finishes queued updates before releasing source notices.
pub fn configure_source_watch(enabled: bool) -> AppResult<()> {
    for root in source_watch::configure(enabled)? {
        if !enabled {
            wait_source_batches(&root)?;
            publish_source_status(&root, SourceSyncState::Released, None)?;
        }
    }
    Ok(())
}

pub fn begin_source_watch(root: &Path) -> AppResult<SourceSubscription> {
    source_watch::subscribe(root, enqueue_source_batch)
}
pub fn open_project_session(
    app: &AppHandle,
    mod_root: &str,
    core: Option<&str>,
) -> AppResult<ProjectManifest> {
    let (root, core) = project_session::resolve_project_session_roots(app, mod_root, core)?;
    let manifest = open_session(&root, core.as_deref(), false)?;
    #[cfg(windows)]
    if let Some(handler) = app.try_state::<DesktopRequest>() {
        let execute = handler.0;
        let application = app.clone();
        let root = manifest.mod_root.clone();
        if let Err(error) =
            project::bind_project_bridge(&manifest.session_id, move |pid, request, confirm| {
                execute(&application, &root, pid, request, confirm)
            })
        {
            diagnostics::failure(
                "bridge.start_failed",
                error,
                json!({"project":manifest.mod_root}),
            );
        }
    }
    Ok(manifest)
}

/// A persistent external reader observes the same invalidations as the desktop.
pub(crate) fn open_external_session(
    root: &Path,
    game: Option<&Path>,
    watch: bool,
) -> AppResult<ProjectManifest> {
    if watch {
        open_session(root, game, true)
    } else {
        project::open_reader_session(root, game)
    }
}

fn open_session(root: &Path, core: Option<&Path>, reader: bool) -> AppResult<ProjectManifest> {
    let subscription = begin_source_watch(root);
    let core_subscription = core.map(|root| {
        project::core_dir(&root.to_string_lossy()).and_then(|root| begin_source_watch(&root))
    });
    let manifest = if reader {
        project::open_reader_session(root, core)?
    } else {
        project::open_project_session_traced(
            root,
            core,
            &mut PerformanceTrace::new("project.openSession"),
        )?
    };
    if let Err(error) = subscription.and_then(|subscription| {
        retain_source_watch(
            manifest.session_id.clone(),
            subscription,
            ResourceSource::Mod,
        )
    }) {
        diagnostics::failure(
            "source.watch_registration_failed",
            error,
            json!({"root":manifest.mod_root,"sessionId":manifest.session_id}),
        );
    }
    if let Some(subscription) = core_subscription
        && let Err(error) = subscription.and_then(|subscription| {
            retain_source_watch(
                format!("core:{}", manifest.session_id),
                subscription,
                ResourceSource::Core,
            )
        })
    {
        diagnostics::failure(
            "source.watch_registration_failed",
            error,
            json!({"root":manifest.starsector_root}),
        );
    }
    Ok(manifest)
}
pub fn set_window_core_subscription(label: &str, game: Option<&str>) -> AppResult<()> {
    let canonical = game
        .map(|game| {
            FsRootBoundary::new(Path::new(game), "starsector root")
                .map(|boundary| boundary.root().to_string_lossy().into_owned())
        })
        .transpose()?;
    let game = canonical.as_deref();
    let subscription = game
        .map(|game| project::core_dir(game).and_then(|root| begin_source_watch(&root)))
        .transpose()?;
    let mut state = saves()?;
    state
        .windows
        .get_mut(label)
        .ok_or_else(|| AppError::message("source.watch_closed", "来源窗口已释放"))?
        .core_root = game.map(str::to_string);
    if let Some(subscription) = &subscription
        && let Some(delivery) = state
            .source_states
            .get(&windows_path_key(subscription.root()))
    {
        state.windows[label].send(delivery.clone())?;
    }
    drop(state);
    let owner = format!("core-window:{label}");
    match subscription {
        Some(subscription) => retain_source_watch(owner, subscription, ResourceSource::Core),
        None => release_source_watch(&owner),
    }
}
pub fn retain_source_watch(
    owner: String,
    mut subscription: SourceSubscription,
    source: ResourceSource,
) -> AppResult<()> {
    let mut watched = SOURCE_WATCHES
        .lock()
        .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?;
    subscription.activate()?;
    let previous = watched.insert(
        owner,
        RootSubscription {
            watch: subscription,
            source,
        },
    );
    drop(watched);
    finish_source_release(previous)
}
pub fn retry_source_watch(label: &str, root: &str) -> AppResult<()> {
    let path = io::canonical_path(Path::new(root), "watch root")?;
    let root = &*path.to_string_lossy();
    if !saves()?.windows.get(label).is_some_and(|window| {
        window.belongs_to(root)
            || window.core_root.as_ref().is_some_and(|game| {
                windows_path_key(&Path::new(game).join("starsector-core").to_string_lossy())
                    == windows_path_key(root)
            })
    }) {
        return Err(AppError::message(
            "source.watch_scope",
            "来源监听不属于当前窗口",
        ));
    }
    publish_source_status(root, SourceSyncState::Scanning, None)?;
    let result = (|| {
        let watched = SOURCE_WATCHES
            .lock()
            .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?;
        watched
            .values()
            .find(|subscription| {
                windows_path_key(subscription.watch.root()) == windows_path_key(root)
            })
            .ok_or_else(|| AppError::message("source.watch_closed", "来源监听已释放"))?
            .watch
            .retry()
    })();
    if let Err(error) = &result {
        if error.code() == "source.watch_disabled" {
            publish_source_status(root, SourceSyncState::Released, None)?;
        } else {
            publish_source_status(root, SourceSyncState::Failed, Some(error.diagnostic()))?;
        }
    }
    result
}
pub(super) fn release_source_watch(owner: &str) -> AppResult<()> {
    let subscription = SOURCE_WATCHES
        .lock()
        .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?
        .remove(owner);
    finish_source_release(subscription)
}
fn finish_source_release(subscription: Option<RootSubscription>) -> AppResult<()> {
    let root = subscription
        .as_ref()
        .map(|subscription| subscription.watch.root().to_string());
    drop(subscription);
    if let Some(root) = root {
        let watched = SOURCE_WATCHES
            .lock()
            .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?;
        let retained = watched.values().any(|subscription| {
            windows_path_key(subscription.watch.root()) == windows_path_key(&root)
        });
        drop(watched);
        if !retained {
            wait_source_batches(&root)?;
            publish_source_status(&root, SourceSyncState::Released, None)?;
        }
    }
    Ok(())
}
pub(super) fn publish_source_status(
    root: &str,
    state: SourceSyncState,
    diagnostic: Option<ErrorDiagnostic>,
) -> AppResult<()> {
    let registered_source = SOURCE_WATCHES
        .lock()
        .map_err(|_| AppError::message("source.watch_lock", "来源监听状态不可用"))?
        .values()
        .find(|subscription| windows_path_key(subscription.watch.root()) == windows_path_key(root))
        .map(|subscription| subscription.source);
    let source = match registered_source {
        Some(source) => source,
        None if project::registered_mod_session(root)?.is_some() => ResourceSource::Mod,
        None => ResourceSource::Core,
    };
    let mut saves = saves()?;
    if matches!(state, SourceSyncState::Watching)
        && diagnostic.is_none()
        && matches!(saves.source_states.get(&windows_path_key(root)),Some(ProjectSyncDelivery::SourceStatus{source:prior,state:SourceSyncState::Watching,diagnostic:None,..}) if *prior==source)
    {
        return Ok(());
    }
    let delivery = ProjectSyncDelivery::SourceStatus {
        root: root.into(),
        source,
        state,
        diagnostic,
    };
    if matches!(state, SourceSyncState::Released) {
        saves.source_states.remove(&windows_path_key(root));
    } else {
        saves
            .source_states
            .insert(windows_path_key(root), delivery.clone());
    }
    for window in saves.windows.values().filter(|window| {
        window.belongs_to(root)
            || window.core_root.as_ref().is_some_and(|game| {
                windows_path_key(&Path::new(game).join("starsector-core").to_string_lossy())
                    == windows_path_key(root)
            })
    }) {
        if let Err(error) = window.send(delivery.clone()) {
            diagnostics::failure("source.status_delivery_failed", error, json!({"root":root}));
        }
    }
    Ok(())
}
#[cfg(test)]
pub(super) fn consume_source_batch(batch: &SourceChangeBatch) {
    consume_queued_source_batch(batch, None);
}
// Consumers receive final destinations, including files nested below renamed directories.
fn resolved_renames(
    batch: &SourceChangeBatch,
    required: &[String],
) -> AppResult<Vec<(String, String)>> {
    if batch.renames.is_empty() {
        return Ok(Vec::new());
    }
    let boundary = FsRootBoundary::new(Path::new(&batch.root), "rename source")?;
    let candidates = required
        .iter()
        .map(PathBuf::from)
        .chain(batch.renames.iter().map(|(before, _)| before.clone()));
    let mut seen = BTreeSet::new();
    let mut results = Vec::new();
    for original in candidates {
        if !seen.insert(windows_path_key(&original.to_string_lossy())) {
            continue;
        }
        let mut destinations = Vec::new();
        for (before, after) in &batch.renames {
            let current = destinations.last().unwrap_or(&original);
            let current_key = windows_path_key(&current.to_string_lossy());
            let before_key = windows_path_key(&before.to_string_lossy());
            let suffix = if current_key == before_key {
                0
            } else if let Some(suffix) = current_key.strip_prefix(&(before_key + "/")) {
                suffix.split('/').count()
            } else {
                continue;
            };
            let remaining: PathBuf = current
                .components()
                .skip(current.components().count() - suffix)
                .collect();
            destinations.push(if suffix == 0 {
                after.clone()
            } else {
                after.join(remaining)
            });
        }
        // Atomic replacement can move the previous bytes to a transient name. Follow the last
        // surviving destination, including a real rename followed by a replacement in the same batch.
        for current in destinations.iter().rev() {
            if current == &original {
                break;
            }
            let target = boundary.resolve_absolute_target(current, "renamed source")?;
            if target
                .try_exists()
                .map_err(|error| AppError::from(error).at_path(&target))?
            {
                results.push((
                    original.to_string_lossy().into_owned(),
                    target.to_string_lossy().into_owned(),
                ));
                break;
            }
        }
    }
    results.sort_by_key(|(before, _)| Reverse(Path::new(before).components().count()));
    Ok(results)
}
fn consume_queued_source_batch(batch: &SourceChangeBatch, queued: Option<Arc<SaveTask>>) {
    let root = batch.root.clone();
    let started = Instant::now();
    let result = (|| -> AppResult<()> {
        if let Some(diagnostic) = &batch.diagnostic {
            publish_source_status(&root, SourceSyncState::Failed, Some(diagnostic.clone()))?;
        }
        let reads = SourceReadBatch::with_creations(&batch.created);
        let core_result = consume_core_source(batch, &reads);
        let mut manifests = Vec::new();
        for manifest in project::registered_manifests(&root, ResourceSource::Mod)? {
            if windows::accepts_save("source-watch", Some(&manifest.session_id))? {
                manifests.push(manifest);
            }
        }
        let Some(first) = manifests.first() else {
            if let Some(task) = &queued {
                execute_queued(
                    task,
                    &root,
                    task.session_id.as_deref(),
                    "refresh",
                    |_, _| Ok(WriteResult::<()>::from_changes(Vec::new())),
                )?;
            }
            return core_result;
        };
        let task = match queued {
            Some(task) => task,
            None => enqueue(
                "source-watch",
                format!("source:{}", SOURCE_REQUEST.fetch_add(1, Ordering::Relaxed)),
                &root,
                Some(&first.session_id),
            )?,
        };
        let paths = batch
            .paths
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        let result = execute_queued(&task, &root, Some(&first.session_id), "refresh", |_, _| {
            let mut targets = Vec::new();
            let mut required = Vec::new();
            for manifest in &manifests {
                required.extend(windows::project_source_paths(&manifest.session_id)?);
                targets.extend(
                    project::loaded_source_targets(&manifest.session_id)?
                        .into_iter()
                        .map(|target| (manifest.session_id.clone(), target)),
                );
            }
            let ids = manifests
                .iter()
                .map(|manifest| manifest.session_id.clone())
                .collect::<Vec<_>>();
            required.extend(targets.iter().map(|(_, target)| target.write.path.clone()));
            let mut result = project::refresh_mod_root_batch(
                &root,
                &ids,
                &paths,
                batch.rescan,
                &required,
                &reads,
            )?;
            let renames = resolved_renames(batch, &required)?;
            if !renames.is_empty() {
                for update in &mut result.session_updates {
                    Arc::make_mut(&mut update.content).invalidation.renames = Some(renames.clone());
                }
            }
            for (session_id, before) in targets {
                let key = windows_path_key(&before.write.path);
                let renamed = renames.iter().find_map(|(old, new)| {
                    Path::new(&key)
                        .strip_prefix(windows_path_key(old))
                        .ok()
                        .map(|suffix| {
                            if suffix.as_os_str().is_empty() {
                                Path::new(new).to_path_buf()
                            } else {
                                Path::new(new).join(suffix)
                            }
                        })
                });
                let affected = result
                    .invalidation
                    .paths
                    .iter()
                    .any(|path| io::relative_path_contains(&windows_path_key(path), &key));
                if let Some(after_path) = renamed
                    .or_else(|| affected.then(|| Path::new(&before.write.path).to_path_buf()))
                    && let Some(after) = services::query_file_entity_target(
                        &session_id,
                        &after_path.to_string_lossy(),
                    )?
                    && before.kind == after.target.kind
                    && (before.id != after.target.id
                        || windows_path_key(&before.write.path)
                            != windows_path_key(&after.target.write.path))
                    && !result
                        .identity_changes
                        .iter()
                        .any(|change| change.before == before && change.after == after.target)
                {
                    result.identity_changes.push(EntityIdentityChange {
                        before,
                        after: after.target,
                    });
                }
            }
            services::invalidate_source_media(
                &root,
                &result
                    .invalidation
                    .resources
                    .iter()
                    .map(|scope| scope.rel_path.clone())
                    .collect::<Vec<_>>(),
            )?;
            Ok(result)
        })?;
        for update in &result.session_updates {
            publish_reference_changes(Some(&update.session_id), &result)?;
        }
        core_result?;
        publish_source_status(
            &root,
            if batch.diagnostic.is_some() {
                SourceSyncState::Failed
            } else {
                SourceSyncState::Watching
            },
            batch.diagnostic.clone(),
        )
    })();
    diagnostics::debug("source.batch", || {
        json!({"root":root,"paths":batch.paths,"renames":batch.renames,
            "rescan":batch.rescan,"elapsedMs":started.elapsed().as_millis(),
            "success":result.is_ok()})
        .to_string()
    });
    if let Err(error) = result {
        if let Err(delivery) =
            publish_source_status(&root, SourceSyncState::Failed, Some(error.diagnostic()))
        {
            diagnostics::failure(
                "source.status_delivery_failed",
                delivery,
                json!({"root":root}),
            );
        }
        diagnostics::failure("source.refresh_failed", error, json!({"root":root}));
    }
}
#[cfg(test)]
pub(super) fn consume_core_batch(batch: &SourceChangeBatch) -> AppResult<()> {
    consume_core_source(batch, &SourceReadBatch::default())
}
fn consume_core_source(batch: &SourceChangeBatch, reads: &SourceReadBatch) -> AppResult<()> {
    let manifests = project::registered_manifests(&batch.root, ResourceSource::Core)?;
    let watched = saves()?;
    let game = manifests
        .first()
        .and_then(|manifest| manifest.starsector_root.clone())
        .or_else(|| {
            watched
                .windows
                .values()
                .filter_map(|window| window.core_root.as_ref())
                .find(|game| {
                    windows_path_key(&Path::new(game).join("starsector-core").to_string_lossy())
                        == windows_path_key(&batch.root)
                })
                .cloned()
        });
    drop(watched);
    let Some(game) = game else {
        return Ok(());
    };
    let sources = {
        let _lease = io::acquire_root_write_lock(Path::new(&batch.root))?;
        let boundary = FsRootBoundary::new(Path::new(&batch.root), "core root")?;
        let paths = if batch.rescan {
            vec!["data".into(), "graphics".into()]
        } else {
            batch
                .paths
                .iter()
                .map(|path| {
                    boundary
                        .resolve_changed_path_to_relative(&path.to_string_lossy(), "core source")
                })
                .collect::<AppResult<Vec<_>>>()?
                .into_iter()
                .flatten()
                .collect()
        };
        project::prepare_core_source_batch(&game, &paths, batch.rescan, reads)?
    };
    if sources.is_empty() {
        return publish_source_status(
            &batch.root,
            if batch.diagnostic.is_some() {
                SourceSyncState::Failed
            } else {
                SourceSyncState::Watching
            },
            batch.diagnostic.clone(),
        );
    }
    services::invalidate_source_media(
        &batch.root,
        &sources
            .iter()
            .map(|scope| scope.rel_path.clone())
            .collect::<Vec<_>>(),
    )?;
    for window in saves()?.windows.values().filter(|window| {
        window
            .core_root
            .as_ref()
            .is_some_and(|root| windows_path_key(root) == windows_path_key(&game))
    }) {
        if let Err(error) = window.send(ProjectSyncDelivery::CoreChanged {
            root: game.clone(),
            sources: sources.clone(),
        }) {
            diagnostics::failure("source.core_delivery_failed", error, json!({"root":game}));
        }
    }
    thread::scope(|scope| {
        #[expect(
            clippy::needless_collect,
            reason = "Start every refresh worker before waiting for its result."
        )]
        let jobs = manifests
            .into_iter()
            // Same-root content belongs to the already queued source batch.
            .filter(|manifest| {
                windows_path_key(&manifest.mod_root) != windows_path_key(&batch.root)
            })
            .map(|manifest| {
                let sources = &sources;
                scope.spawn(move || -> AppResult<()> {
                    if !windows::accepts_save("source-watch", Some(&manifest.session_id))? {
                        return Ok(());
                    }
                    let request =
                        format!("source:{}", SOURCE_REQUEST.fetch_add(1, Ordering::Relaxed));
                    let task = enqueue(
                        "source-watch",
                        request,
                        &manifest.mod_root,
                        Some(&manifest.session_id),
                    )?;
                    execute_queued(
                        &task,
                        &manifest.mod_root,
                        Some(&manifest.session_id),
                        "refresh",
                        |_, _| {
                            let update =
                                project::refresh_core_session(&manifest.session_id, sources)?;
                            let mut result = WriteResult::<()>::from_changes(Vec::new());
                            result.session_updates.push(CommittedSessionUpdate {
                                session_id: manifest.session_id.clone(),
                                mod_root: manifest.mod_root.clone(),
                                content: Arc::new(update),
                            });
                            Ok(result)
                        },
                    )?;
                    Ok(())
                })
            })
            .collect::<Vec<_>>();
        jobs.into_iter()
            .map(|job| {
                job.join().map_err(|_| {
                    AppError::message("source.refresh_failed", "原版来源更新任务失败")
                })?
            })
            .collect::<AppResult<Vec<_>>>()
    })?;
    publish_source_status(
        &batch.root,
        if batch.diagnostic.is_some() {
            SourceSyncState::Failed
        } else {
            SourceSyncState::Watching
        },
        batch.diagnostic.clone(),
    )
}
