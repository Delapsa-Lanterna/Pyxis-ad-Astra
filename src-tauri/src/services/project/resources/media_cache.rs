use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::models::{CacheLimits, CacheSize, windows_path_key};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::SystemTime;

#[cfg(test)]
pub(in crate::services::project) fn media_capacity_for_test() -> usize {
    CacheLimits::default().backend_media.entries as usize
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::services::project) struct SpriteData {
    pub url: Arc<String>,
    pub path: PathBuf,
    pub fingerprint: Option<String>,
}

#[derive(Clone)]
struct CachedSpriteMedia {
    accessed: u64,
    modified: SystemTime,
    length: u64,
    data: SpriteData,
}

struct SpriteMediaCacheState {
    limits: CacheSize,
    entries: HashMap<(String, String), CachedSpriteMedia>,
    order: BTreeMap<u64, (String, String)>,
    clock: u64,
    bytes: usize,
}

impl SpriteMediaCacheState {
    fn configure(&mut self, limits: &CacheSize) {
        self.limits = limits.clone();
        self.trim();
    }

    fn touch(&mut self, key: &(String, String)) {
        let entry = self
            .entries
            .get_mut(key)
            .expect("only resident entries are touched");
        let key = self
            .order
            .remove(&entry.accessed)
            .expect("each entry owns one LRU position");
        self.clock += 1;
        entry.accessed = self.clock;
        self.order.insert(self.clock, key);
    }

    fn remove(&mut self, key: &(String, String)) {
        if let Some(entry) = self.entries.remove(key) {
            self.bytes -= entry.data.url.len();
            self.order.remove(&entry.accessed);
        }
    }

    fn insert(&mut self, key: (String, String), mut entry: CachedSpriteMedia) {
        self.remove(&key);
        self.clock += 1;
        entry.accessed = self.clock;
        self.bytes += entry.data.url.len();
        self.order.insert(self.clock, key.clone());
        self.entries.insert(key, entry);
        self.trim();
    }

    fn accept_lookup(
        &mut self,
        key: &(String, String),
        captured: &CachedSpriteMedia,
        current: bool,
    ) -> bool {
        // Only the exact allocation inspected outside the lock may be promoted or removed.
        if !self
            .entries
            .get(key)
            .is_some_and(|entry| Arc::ptr_eq(&captured.data.url, &entry.data.url))
        {
            return false;
        }
        if current {
            self.touch(key);
        } else {
            self.remove(key);
        }
        current
    }

    fn trim(&mut self) {
        while self.entries.len() > self.limits.entries as usize
            || self.bytes > self.limits.mib as usize * 1024 * 1024
        {
            let oldest = self
                .order
                .first_key_value()
                .expect("an over-budget cache has entries")
                .1
                .clone();
            self.remove(&oldest);
            diagnostics::debug("cache.backend_evicted", || {
                format!(
                    "cache=media session={} resource={} remaining={} bytes={}",
                    oldest.0,
                    oldest.1,
                    self.entries.len(),
                    self.bytes
                )
            });
        }
    }
}

fn sprite_media_cache() -> &'static Mutex<SpriteMediaCacheState> {
    static CACHE: LazyLock<Mutex<SpriteMediaCacheState>> = LazyLock::new(|| {
        Mutex::new(SpriteMediaCacheState {
            limits: CacheLimits::default().backend_media,
            entries: HashMap::new(),
            order: BTreeMap::new(),
            clock: 0,
            bytes: 0,
        })
    });
    &CACHE
}

pub(crate) fn media_cache_usage() -> AppResult<(usize, usize)> {
    let cache = sprite_media_cache()
        .lock()
        .map_err(|_| AppError::message("resource.media_lock", "媒体缓存不可用"))?;
    Ok((cache.entries.len(), cache.bytes))
}

pub(crate) fn configure_media_cache(limits: &CacheSize) -> AppResult<()> {
    let mut cache = sprite_media_cache()
        .lock()
        .map_err(|_| AppError::message("settings.lock_poisoned", "media cache lock poisoned"))?;
    cache.configure(limits);
    Ok(())
}

fn lookup_cache(
    session_id: &str,
    resource_key: &str,
) -> Option<MutexGuard<'static, SpriteMediaCacheState>> {
    match sprite_media_cache().lock() {
        Ok(cache) => Some(cache),
        Err(_) => {
            diagnostics::failure(
                "cache.media_lookup_failed",
                AppError::message("cache.lock_poisoned", "sprite media cache lock poisoned"),
                json!({"sessionId":session_id,"resource":resource_key}),
            );
            None
        }
    }
}

/// Returns the data URL and its resolved path while both the file and the captured cache entry are current.
pub(in crate::services::project) fn lookup_data_url(
    session_id: &str,
    resource_key: &str,
) -> Option<SpriteData> {
    let cache_key = (session_id.to_string(), resource_key.to_string());
    let entry = lookup_cache(session_id, resource_key)?
        .entries
        .get(&cache_key)?
        .clone();
    let current = fs::metadata(&entry.data.path).ok().is_some_and(|metadata| {
        metadata.modified().ok() == Some(entry.modified) && metadata.len() == entry.length
    });
    if !lookup_cache(session_id, resource_key)?.accept_lookup(&cache_key, &entry, current) {
        return None;
    }
    Some(entry.data)
}

pub(in crate::services::project) fn insert_entry(
    session_id: &str,
    resource_key: &str,
    modified: SystemTime,
    length: u64,
    data: SpriteData,
) {
    let Ok(mut cache) = sprite_media_cache().lock() else {
        diagnostics::failure(
            "cache.media_insert_failed",
            AppError::message("cache.lock_poisoned", "sprite media cache lock poisoned"),
            json!({"sessionId":session_id,"resource":resource_key,"path":data.path}),
        );
        return;
    };
    let cache_key = (session_id.to_string(), resource_key.to_string());
    cache.insert(
        cache_key,
        CachedSpriteMedia {
            accessed: 0,
            modified,
            length,
            data,
        },
    );
}

pub(crate) fn invalidate_source_media(root: &str, paths: &[String]) -> AppResult<()> {
    let scopes = paths
        .iter()
        .map(|path| windows_path_key(&Path::new(root).join(path).to_string_lossy()))
        .collect::<Vec<_>>();
    let mut cache = sprite_media_cache()
        .lock()
        .map_err(|_| AppError::message("resource.media_lock", "媒体缓存不可用"))?;
    let keys = cache
        .entries
        .iter()
        .filter(|(_, entry)| {
            let path = windows_path_key(&entry.data.path.to_string_lossy());
            scopes
                .iter()
                .any(|scope| Path::new(&path).starts_with(scope))
        })
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    for key in keys {
        cache.remove(&key);
    }
    Ok(())
}
pub(crate) fn clear_session_media(session_id: &str) {
    let Ok(mut cache) = sprite_media_cache().lock() else {
        diagnostics::failure(
            "cache.media_release_failed",
            AppError::message("cache.lock_poisoned", "sprite media cache lock poisoned"),
            json!({"sessionId":session_id}),
        );
        return;
    };
    let keys = cache
        .entries
        .keys()
        .filter(|key| key.0 == session_id)
        .cloned()
        .collect::<Vec<_>>();
    for key in keys {
        cache.remove(&key);
    }
}

#[cfg(test)]
pub(in crate::services::project) fn cached_sprite_media_contains(
    session_id: &str,
    resource_key: &str,
) -> bool {
    lookup_cache(session_id, resource_key).is_some_and(|cache| {
        cache
            .entries
            .contains_key(&(session_id.to_string(), resource_key.to_string()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::CacheLimits;
    #[cfg(test)]
    use crate::models::CacheSize;

    #[test]
    fn zero_media_limits_keep_returned_content_outside_idle_cache() {
        let mut cache = state();
        cache.limits.entries = 0;
        cache.insert(key(0), entry(1));
        assert!(cache.entries.is_empty());
        cache.limits.entries = 1;
        cache.limits.mib = 0;
        cache.insert(key(0), entry(1));
        assert!(cache.entries.is_empty());
    }

    fn state() -> SpriteMediaCacheState {
        SpriteMediaCacheState {
            limits: CacheLimits::default().backend_media,
            entries: HashMap::new(),
            order: BTreeMap::new(),
            clock: 0,
            bytes: 0,
        }
    }

    fn entry(bytes: usize) -> CachedSpriteMedia {
        CachedSpriteMedia {
            accessed: 0,
            modified: SystemTime::UNIX_EPOCH,
            length: bytes as u64,
            data: SpriteData {
                url: Arc::new("a".repeat(bytes)),
                path: PathBuf::new(),
                fingerprint: None,
            },
        }
    }

    fn key(index: usize) -> (String, String) {
        ("session".to_string(), index.to_string())
    }

    #[test]
    fn media_cache_access_and_replacement_update_lru_order() {
        let mut cache = state();
        let capacity = cache.limits.entries as usize;
        for index in 0..capacity {
            cache.insert(key(index), entry(1));
        }
        cache.touch(&key(0));
        cache.insert(key(capacity), entry(1));
        assert!(cache.entries.contains_key(&key(0)));
        assert!(!cache.entries.contains_key(&key(1)));
        cache.insert(key(2), entry(2));
        assert_eq!(
            cache.order.last_key_value().map(|(_, key)| key),
            Some(&key(2))
        );
        assert_eq!(cache.bytes, capacity + 1);
        let delivered = cache.entries[&key(2)].data.url.clone();
        cache.configure(&CacheSize { entries: 1, mib: 1 });
        assert_eq!(cache.entries.len(), 1);
        assert!(cache.entries.contains_key(&key(2)));
        cache.configure(&CacheSize { entries: 4, mib: 0 });
        assert_eq!(cache.bytes, 0);
        assert!(cache.entries.is_empty());
        assert_eq!(delivered.as_str(), "aa");
    }

    #[test]
    fn late_metadata_results_leave_replaced_and_released_media_untouched() {
        let mut cache = state();
        cache.insert(key(0), entry(1));
        let original = cache.entries[&key(0)].clone();
        cache.insert(key(0), entry(1));
        cache.insert(key(1), entry(2));
        for current in [false, true] {
            assert!(!cache.accept_lookup(&key(0), &original, current));
            assert_eq!(cache.order.last_key_value().unwrap().1, &key(1));
            assert_eq!(cache.bytes, 3);
        }
        let latest = cache.entries[&key(0)].clone();
        assert!(cache.accept_lookup(&key(0), &latest, true));
        assert_eq!(cache.order.last_key_value().unwrap().1, &key(0));
        assert!(!cache.accept_lookup(&key(0), &latest, false));
        assert!(!cache.accept_lookup(&key(0), &latest, true));
        assert_eq!(cache.bytes, 2);
        assert_eq!(cache.order.len(), 1);
    }

    #[test]
    fn media_cache_enforces_byte_budget_and_releases_removals() {
        let mut cache = state();
        let bytes = cache.limits.mib as usize * 1024 * 1024;
        cache.insert(key(0), entry(bytes / 2));
        cache.insert(key(1), entry(bytes / 2));
        cache.touch(&key(0));
        cache.insert(key(2), entry(1));
        assert!(cache.entries.contains_key(&key(0)));
        assert!(!cache.entries.contains_key(&key(1)));
        assert_eq!(cache.bytes, bytes / 2 + 1);
        cache.remove(&key(0));
        assert_eq!(cache.bytes, 1);
        cache.insert(key(3), entry(bytes + 1));
        assert!(cache.entries.is_empty());
        assert_eq!(cache.bytes, 0);
    }
}
