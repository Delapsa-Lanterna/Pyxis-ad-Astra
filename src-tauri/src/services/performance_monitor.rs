use crate::app_data_dir;
use crate::errors::AppResult;
use crate::io::write_utf8_no_bom;
use crate::models::performance_monitor::{
    PerformanceBatch, PerformanceMonitorAction, PerformanceMonitorStatus, PerformanceSample,
    PerformanceWindow,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::collections::{BTreeMap, VecDeque};
use std::env::consts::{ARCH, OS};
use std::fs;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::{AppHandle, Runtime, WebviewWindow};

#[cfg(all(test, feature = "performance-monitor"))]
#[path = "command_timing_tests.rs"]
mod command_tests;
#[cfg(test)]
#[path = "performance_monitor_tests.rs"]
mod tests;
#[cfg(windows)]
mod webview_trace;

const RECORD_LIMIT: usize = 50_000;
static COLLECTOR: OnceLock<Option<Collector>> = OnceLock::new();
struct Collector {
    monitor: Mutex<Monitor>,
    media_usage: fn() -> AppResult<(usize, usize)>,
}
#[derive(Default)]
struct Monitor {
    records: VecDeque<(String, PerformanceSample)>,
    windows: BTreeMap<String, PerformanceWindow>,
    overwritten: u64,
    started_at: f64,
    path: String,
}
pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock after epoch")
        .as_secs_f64()
        * 1000.0
}
pub fn enabled() -> bool {
    COLLECTOR.get().is_some_and(Option::is_some)
}
pub fn initialize(requested: bool, media_usage: fn() -> AppResult<(usize, usize)>) {
    COLLECTOR.get_or_init(|| {
        (requested && cfg!(feature = "performance-monitor")).then(|| Collector {
            monitor: Mutex::new(Monitor {
                started_at: now(),
                ..Default::default()
            }),
            media_usage,
        })
    });
}
fn collector() -> &'static Collector {
    COLLECTOR
        .get()
        .and_then(Option::as_ref)
        .expect("monitor enabled")
}
fn state() -> MutexGuard<'static, Monitor> {
    collector().monitor.lock().expect("monitor state lock")
}
pub fn record(window: String, sample: PerformanceSample) {
    state().push(window, sample);
}
pub fn deliver(window: &str, batch: PerformanceBatch) {
    if !enabled() {
        return;
    }
    state().deliver(window, batch, now());
}
pub fn release_window(window: &str) {
    if enabled() {
        state().release_window(window, now());
    }
}

impl Monitor {
    fn release_window(&mut self, window: &str, time: f64) {
        if let Some(record) = self.windows.get_mut(window) {
            record.closed_at = Some(time);
            record.media.clear();
        }
    }

    fn reset(&mut self, time: f64) {
        self.records.clear();
        self.overwritten = 0;
        self.path.clear();
        self.started_at = time;
        // A quiet window only sends changed cache snapshots. Keep its latest counters across a reset.
        self.windows.retain(|_, window| {
            window.cache_peaks.clone_from(&window.environment.caches);
            window.closed_at.is_none()
        });
    }

    fn deliver(&mut self, window: &str, batch: PerformanceBatch, delivered_at: f64) {
        self.overwritten += batch.overwritten;
        for sample in batch.samples {
            self.push(window.into(), sample);
        }
        let environment = batch.environment;
        let previous = self.windows.remove(window);
        let mut cache_peaks = BTreeMap::new();
        let mut previous_caches = BTreeMap::new();
        let mut media = batch.media;
        if let Some(last) = previous
            && last.environment.instance == environment.instance
        {
            media = media.or(Some(last.media));
            cache_peaks = last.cache_peaks;
            previous_caches = last.environment.caches;
        }
        // Counter events share the bounded timeline, while the window retains its latest usage and sampled peaks.
        for (name, fields) in &environment.caches {
            let previous = previous_caches.remove(name);
            if previous.as_ref() == Some(fields) {
                continue;
            }
            let peaks = cache_peaks.entry(name.clone()).or_default();
            for (metric, value) in fields {
                let peak = peaks.entry(metric.clone()).or_default();
                *peak = (*peak).max(*value);
            }
            self.push(
                window.into(),
                PerformanceSample {
                    name: name.clone(),
                    category: "cache".into(),
                    started_at: delivered_at,
                    duration: 0.0,
                    fields: fields
                        .iter()
                        .map(|(metric, value)| (metric.clone(), Value::from(*value)))
                        .collect(),
                },
            );
        }
        for (name, fields) in previous_caches {
            self.push(
                window.into(),
                PerformanceSample {
                    name,
                    category: "cache".into(),
                    started_at: delivered_at,
                    duration: 0.0,
                    fields: fields
                        .into_keys()
                        .map(|metric| (metric, Value::from(0)))
                        .collect(),
                },
            );
        }
        self.windows.insert(
            window.into(),
            PerformanceWindow {
                closed_at: None,
                media: media.unwrap_or_default(),
                environment,
                delivered_at,
                cache_peaks,
            },
        );
    }
    fn push(&mut self, window: String, mut sample: PerformanceSample) {
        if sample.started_at < self.started_at {
            return;
        }
        sample.fields.retain(|key, value| {
            value.is_number()
                || matches!(
                    key.as_str(),
                    "request" | "status" | "queryKind" | "cache" | "table"
                )
        });
        if self.records.len() == RECORD_LIMIT {
            self.records.pop_front();
            self.overwritten += 1;
        }
        self.records.push_back((window, sample));
    }
    fn cache_totals(&self) -> Value {
        let mut active = 0;
        let mut idle = 0;
        let mut closed = BTreeMap::new();
        let mut copies = BTreeMap::new();
        let mut duplicates = BTreeMap::<&str, (usize, u64)>::new();
        for (name, window) in &self.windows {
            let mut released = 0;
            for fields in window.environment.caches.values() {
                let used = fields.get("activeBytes").copied().unwrap_or(0);
                let retained = fields.get("idleBytes").copied().unwrap_or(0);
                if window.closed_at.is_some() {
                    released += used + retained;
                } else {
                    active += used;
                    idle += retained;
                }
            }
            if window.closed_at.is_some() {
                closed.insert(name, released);
                continue;
            }
            // Count a content allocation at most once per window and product kind.
            for (kind, assets) in &window.media {
                let total = duplicates.entry(kind).or_default();
                for (identity, bytes) in assets {
                    if let Some(other) = copies.insert((kind, identity), name)
                        && other != name
                    {
                        total.0 += 1;
                        total.1 += bytes;
                    }
                }
            }
        }
        let media = duplicates
            .into_iter()
            .map(|(name, (copies, bytes))| (name, json!({"copies":copies,"bytes":bytes})))
            .collect::<BTreeMap<_, _>>();
        json!({"activeBytes":active,"idleBytes":idle,"crossWindowDuplicates":media,"bytesAtClose":closed})
    }
    fn export(&self) -> Value {
        let threads = self
            .records
            .iter()
            .map(|(window, _)| window)
            .chain(self.windows.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .enumerate()
            .map(|(index, name)| (name, index))
            .collect::<BTreeMap<_, _>>();
        let mut groups = BTreeMap::<(&str, &str), Vec<f64>>::new();
        let mut outcomes = BTreeMap::new();
        let mut deliveries = Vec::new();
        let mut events = threads.iter().map(|(name,index)| json!({"name":"thread_name","ph":"M","pid":1,"tid":index,"args":{"name":name}})).collect::<Vec<_>>();
        for (window, sample) in &self.records {
            if sample.category == "cache" {
                events.push(json!({"name":sample.name,"cat":sample.category,"ph":"C","ts":sample.started_at*1000.0,"pid":1,
                    "tid":threads[window],"id":threads[window],"args":sample.fields}));
                continue;
            }
            if sample.category == "delivery"
                || (sample.category == "stage" && sample.name == "save.decode")
            {
                deliveries.push(json!({"window":window,"name":sample.name,"ms":sample.duration,"fields":sample.fields}));
            }
            if sample.category == "query"
                && let Some(cache) = sample.fields.get("cache").and_then(Value::as_str)
                && let Some(status) = sample.fields.get("status").and_then(Value::as_str)
            {
                let entry = outcomes
                    .entry((window, &sample.name, cache, status))
                    .or_insert((0usize, 0.0));
                entry.0 += 1;
                entry.1 += sample.duration;
            }
            groups
                .entry((&sample.category, &sample.name))
                .or_default()
                .push(sample.duration);
            events.push(json!({"name":sample.name,"cat":sample.category,"ph":"X","ts":sample.started_at*1000.0,"dur":sample.duration*1000.0,
                "pid":1,"tid":threads[window],"args":sample.fields}));
        }
        let statistics = groups.into_iter().map(|((category,name),mut values)| {
            values.sort_by(f64::total_cmp);let n=values.len();
            json!({"category":category,"name":name,"n":n,"min":values[0],"max":values[n-1],"mean":values.iter().sum::<f64>()/n as f64,
                "median":(values[(n-1)/2]+values[n/2])/2.0,"p95":values[(n*95).div_ceil(100)-1]})
        }).collect::<Vec<_>>();
        let query_outcomes=outcomes.into_iter().map(|((window,name,cache,status),(n,total_ms))|json!({
             "window":window,"name":name,"cache":cache,"status":status,"n":n,"totalMs":total_ms
        })).collect::<Vec<_>>();
        json!({"traceEvents":events,"displayTimeUnit":"ms","statistics":statistics,"queryOutcomes":query_outcomes,"saveDeliveries":deliveries,"windows":self.windows,"windowCaches":self.cache_totals(),"startedAt":self.started_at,
            "overwritten":self.overwritten,"version":env!("CARGO_PKG_VERSION"),"platform":OS,"architecture":ARCH})
    }
}
pub fn report(
    app: AppHandle,
    window: &WebviewWindow,
    action: PerformanceMonitorAction,
    seconds: Option<u8>,
) -> AppResult<PerformanceMonitorStatus> {
    let mut result = PerformanceMonitorStatus {
        enabled: enabled(),
        records: 0,
        overwritten: 0,
        started_at: 0.0,
        path: String::new(),
        trace_available: cfg!(windows),
        trace_state: "idle".into(),
        trace_seconds: 15,
        trace_started_at: 0.0,
        trace_error: String::new(),
    };
    if !enabled() {
        result.trace_available = false;
        return Ok(result);
    }
    match action {
        PerformanceMonitorAction::Status => {}
        PerformanceMonitorAction::Reset => {
            #[cfg(windows)]
            webview_trace::reset()?;
            state().reset(now());
        }
        PerformanceMonitorAction::Export => {
            #[cfg(windows)]
            webview_trace::require_idle()?;
            let folder = app_data_dir::data_directory(&app)?.join("performance-monitor");
            fs::create_dir_all(&folder)?;
            let timestamp = now() as u64;
            let path = folder.join(format!("{timestamp}.json"));
            let (entries, bytes) = (collector().media_usage)()?;
            let mut report = state().export();
            report["backendMedia"] = json!({"entries":entries,"bytes":bytes});
            write_utf8_no_bom(&path, &serde_json::to_string(&report)?)?;
            state().path = path.to_string_lossy().into_owned();
            #[cfg(windows)]
            if let Some(source) = webview_trace::snapshot().path {
                fs::copy(
                    source,
                    folder.join(format!("{timestamp}-webview-trace.json")),
                )?;
            }
        }
        PerformanceMonitorAction::TraceStart => {
            #[cfg(windows)]
            webview_trace::start(app, window, seconds.unwrap_or(15))?;
        }
        PerformanceMonitorAction::TraceStop => {
            #[cfg(windows)]
            webview_trace::stop(window)?;
        }
    }
    let monitor = state();
    result.records = monitor.records.len();
    result.overwritten = monitor.overwritten;
    result.started_at = monitor.started_at;
    result.path.clone_from(&monitor.path);
    #[cfg(windows)]
    {
        let trace = webview_trace::snapshot();
        result.trace_state = trace.state;
        result.trace_seconds = trace.seconds;
        result.trace_started_at = trace.started_at;
        result.trace_error = trace.error;
    }
    Ok(result)
}
pub fn shutdown() {
    #[cfg(windows)]
    webview_trace::shutdown();
}
pub struct CommandTiming(Option<(Instant, String, PerformanceSample)>);
impl CommandTiming {
    fn start(active: bool, command: &str, window: &str, request: Option<&str>) -> Self {
        if !active || command.starts_with("performance_monitor_") || command.contains("app_log") {
            return Self(None);
        }
        Self(Some((
            Instant::now(),
            window.into(),
            PerformanceSample {
                name: command.into(),
                category: "backend".into(),
                started_at: now(),
                duration: 0.0,
                fields: BTreeMap::from([(
                    "request".into(),
                    request.map(Value::from).unwrap_or(Value::Null),
                )]),
            },
        )))
    }
}
impl<'de, R: Runtime> CommandArg<'de, R> for CommandTiming {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(Self::start(
            enabled(),
            command.message.command(),
            command.message.webview_ref().label(),
            command
                .message
                .headers()
                .get("x-performance-request")
                .and_then(|value| value.to_str().ok()),
        ))
    }
}
impl Drop for CommandTiming {
    fn drop(&mut self) {
        if let Some((started, window, mut sample)) = self.0.take() {
            sample.duration = started.elapsed().as_secs_f64() * 1000.0;
            record(window, sample);
        }
    }
}
