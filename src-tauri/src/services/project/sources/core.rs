use super::documents::{LoadedSpecRecord, load_faction_files_from, load_spec_records_from};
use super::json_documents::{load_skin_files_from, load_variant_files_from};
use crate::errors::{AppError, AppResult, ErrorLocation};
use crate::io::{FsRootBoundary, forward_slash_relative_path};
use crate::models::{
    self, CsvTable, DiscoveredField, DiscoveredFieldType, EntityFileLocation, FileVersion,
    InvalidatedResourceScope, JsonSourceLayer, ResourceSource, SkinFile, VariantFile,
};
use crate::services::project::sources::{SourceReadBatch, SourceReader, source_in_scope};
#[cfg(test)]
use crate::test_support::work_counts;
use crate::{diagnostics, io};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, Weak};

const WEAPON_SOURCE_DIRS: &[&str] = &["data/weapons", "data/shipsystems/wpn"];
const PROJECTILE_SOURCE_DIRS: &[&str] = &["data/weapons/proj", "data/shipsystems/proj"];

#[derive(Clone, Copy)]
pub(in crate::services::project) struct CoreSourceRequirements {
    pub ships: bool,
    pub weapons: bool,
    pub variants: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct CoreCache {
    pub csv_tables: BTreeMap<String, Option<Arc<CsvTable>>>,
    pub fields: Option<Arc<BTreeMap<String, Vec<DiscoveredField>>>>,
    pub graphics: Option<Arc<Vec<String>>>,
    pub ship_files: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
    pub faction_files: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
    pub variant_files: Option<Arc<Vec<VariantFile>>>,
    pub skin_files: Option<Arc<Vec<SkinFile>>>,
    pub weapon_specs: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
    pub projectile_specs: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
    pub system_files: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
    pub skill_files: Option<Arc<BTreeMap<String, LoadedSpecRecord>>>,
}

impl CoreCache {
    fn empty() -> Self {
        Self {
            csv_tables: BTreeMap::new(),
            fields: None,
            graphics: None,
            ship_files: None,
            faction_files: None,
            variant_files: None,
            skin_files: None,
            weapon_specs: None,
            projectile_specs: None,
            system_files: None,
            skill_files: None,
        }
    }
}

#[derive(Clone, Default)]
pub(in crate::services::project) struct CoreSourceData {
    pub ship_files: Arc<BTreeMap<String, LoadedSpecRecord>>,
    pub variant_files: Arc<Vec<VariantFile>>,
    pub weapon_specs: Arc<BTreeMap<String, LoadedSpecRecord>>,
}

struct CoreCacheEntry {
    directory: [u8; 24],
    data: CoreCache,
    dirty: bool,
    sources: SourceReader,
    failed_products: BTreeSet<&'static str>,
}

// Products are immutable once loaded. Invalidating a root installs a new
// cache entry, including when a previously missing file becomes available.
pub(in crate::services::project) struct CatalogGeneration(Weak<Mutex<CoreCacheEntry>>);

impl PartialEq for CatalogGeneration {
    fn eq(&self, other: &Self) -> bool {
        self.0.ptr_eq(&other.0)
    }
}

pub(in crate::services::project) fn catalog_generation(game: &str) -> AppResult<CatalogGeneration> {
    Ok(CatalogGeneration(Arc::downgrade(&core_cache_handle(game)?)))
}

static CORE_CACHES: LazyLock<Mutex<BTreeMap<String, Arc<Mutex<CoreCacheEntry>>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
static CORE_FLIGHTS: LazyLock<Mutex<BTreeMap<String, Arc<CoreFlight>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

#[cfg(test)]
pub(in crate::services::project) fn release_test_roots(root: &Path) -> Vec<String> {
    let mut errors = Vec::new();
    let root = models::windows_path_key(&root.to_string_lossy());
    match CORE_CACHES.lock() {
        Ok(mut caches) => {
            caches.retain(|path, _| !Path::new(&models::windows_path_key(path)).starts_with(&root))
        }
        Err(error) => errors.push(format!("release test Core cache {root}: {error}")),
    }
    match CORE_FLIGHTS.lock() {
        Ok(flights) => {
            for path in flights
                .keys()
                .filter(|path| Path::new(&models::windows_path_key(path)).starts_with(&root))
            {
                errors.push(format!("unfinished Core read: {path}"));
            }
        }
        Err(error) => errors.push(format!("inspect test Core reads {root}: {error}")),
    }
    errors
}

struct CoreFlight {
    product: &'static str,
    result: Mutex<Option<Result<(), SharedCoreError>>>,
    ready: Condvar,
}

#[derive(Clone)]
struct SharedCoreError {
    code: &'static str,
    message: String,
    location: Option<ErrorLocation>,
}

impl SharedCoreError {
    fn from_error(error: &AppError) -> Self {
        Self {
            code: error.code(),
            message: error.to_string(),
            location: error.location().cloned(),
        }
    }

    fn into_error(self) -> AppError {
        let base = AppError::message(self.code, self.message);
        match self.location {
            Some(location) => AppError::Located {
                location,
                source: Box::new(base),
            },
            None => base,
        }
    }
}

/// Lock the core-cache registry; poison maps to the shared AppError form.
fn lock_core_caches() -> AppResult<MutexGuard<'static, BTreeMap<String, Arc<Mutex<CoreCacheEntry>>>>>
{
    CORE_CACHES
        .lock()
        .map_err(|_| AppError::message("cache.lock_poisoned", "core cache lock poisoned"))
}

pub(in crate::services::project) fn invalidate_core_cache(starsector_root: &str) -> AppResult<()> {
    let cache_key = core_cache_key(starsector_root)?;
    // Persist what was built in memory before dropping, so the next open
    // reuses it (the content fingerprint still guards against stale sources).
    if let Err(error) = flush_core_cache(starsector_root) {
        diagnostics::failure(
            "cache.core_save_failed",
            error,
            json!({"root":starsector_root}),
        );
    }
    lock_core_caches()?.remove(&cache_key);
    Ok(())
}

/// Persists the in-memory core cache once, and only when something loaded
/// since the last flush; a save failure is recorded and never propagated.
pub(crate) fn flush_core_cache(starsector_root: &str) -> AppResult<()> {
    let cache_key = core_cache_key(starsector_root)?;
    let Some(cache) = lock_core_caches()?.get(&cache_key).cloned() else {
        return Ok(());
    };
    let mut entry = lock_core_cache(&cache)?;
    if entry.dirty {
        let directory = core_dir(starsector_root)?;
        if !directory.try_exists()?
            || io::project_directory_identity(&directory)? != entry.directory
        {
            return Ok(());
        }
        entry.sources.flush();
        entry.dirty = false;
    }
    Ok(())
}

fn current_core_cache(
    key: &str,
    directory: [u8; 24],
) -> AppResult<Option<Arc<Mutex<CoreCacheEntry>>>> {
    let cache = lock_core_caches()?.get(key).cloned();
    if let Some(cache) = &cache
        && lock_core_cache(cache)?.directory != directory
    {
        return Ok(None);
    }
    Ok(cache)
}

fn core_cache_handle(starsector_root: &str) -> AppResult<Arc<Mutex<CoreCacheEntry>>> {
    let cache_key = core_cache_key(starsector_root)?;
    let root = core_dir(starsector_root)?;
    let flight_key = format!("root:{cache_key}");
    loop {
        let directory = io::project_directory_identity(&root)?;
        if let Some(cache) = current_core_cache(&cache_key, directory)? {
            return Ok(cache);
        }
        let (flight, leader) = begin_core_flight(flight_key.clone(), "root")?;
        if !leader {
            wait_core_flight(&flight)?;
            continue;
        }
        let result = (|| {
            if let Some(cache) = current_core_cache(&cache_key, directory)? {
                return Ok(cache);
            }
            #[cfg(test)]
            work_counts::record("core-create", Path::new(starsector_root));
            let cache = Arc::new(Mutex::new(CoreCacheEntry {
                directory,
                data: CoreCache::empty(),
                dirty: false,
                sources: SourceReader::new(&root)?,
                failed_products: BTreeSet::new(),
            }));
            lock_core_caches()?.insert(cache_key.clone(), cache.clone());
            Ok(cache)
        })();
        finish_core_flight(
            &flight_key,
            &flight,
            result
                .as_ref()
                .map(|_| ())
                .map_err(SharedCoreError::from_error),
        );
        return result;
    }
}

/// Returns only the accepted versions used by the caller's Core products. Never
/// reopen source files to construct a continuation for a previously read page.
pub(in crate::services::project) fn accepted_core_versions(
    game: &str,
    paths: &BTreeSet<String>,
) -> AppResult<Vec<FileVersion>> {
    let changed = || AppError::message("reference.changed", "读取期间原版来源已变化，请重新查询");
    let key = core_cache_key(game)?;
    let directory = io::project_directory_identity(&core_dir(game)?)?;
    let handle = current_core_cache(&key, directory)?.ok_or_else(changed)?;
    let entry = lock_core_cache(&handle)?;
    paths
        .iter()
        .map(|path| {
            entry
                .sources
                .versions
                .get(path)
                .cloned()
                .ok_or_else(changed)
        })
        .collect()
}

/// Compare accepted products with the exact bytes bound to the plan. A delayed
/// watcher must not combine an earlier parsed catalog with a newer digest.
pub(in crate::services::project) fn verified_data_version(
    game: &str,
    directory: [u8; 24],
    data: &Path,
) -> AppResult<FileVersion> {
    let snapshot = io::file_version_snapshot(data)?;
    let key = core_cache_key(game)?;
    let Some(handle) = current_core_cache(&key, directory)? else {
        return Ok(snapshot.version);
    };
    let entry = lock_core_cache(&handle)?;
    let sources = &entry.sources;
    let prefix =
        forward_slash_relative_path(sources.root(), Path::new(&snapshot.version.path)) + "/";
    let current = snapshot
        .members
        .iter()
        .filter(|(_, hash)| !hash.is_empty())
        .map(|(relative, hash)| (format!("{prefix}{relative}"), hash.as_str()))
        .collect::<BTreeMap<_, _>>();
    let changed = sources.versions.iter().find_map(|(path, previous)| {
        (path.starts_with(&prefix)
            && (previous.fingerprint.is_none()
                || sources.loaded.contains(path)
                || sources.tables.contains_key(path)
                || sources.csv_sources.contains_key(path))
            && previous.fingerprint.as_deref() != current.get(path).copied())
        .then_some(path)
    });
    let added = || {
        // A formerly absent file can be created with a different spelling.
        // The physical key wins once the new version has been accepted.
        let missing = sources
            .versions
            .iter()
            .filter(|(_, version)| cfg!(windows) && version.fingerprint.is_none())
            .map(|(path, _)| models::windows_path_key(path))
            .collect::<BTreeSet<_>>();
        current.keys().find(|path| {
            !sources.versions.contains_key(*path)
                && (sources.tracks(path)
                    || !missing.is_empty() && missing.contains(&models::windows_path_key(path)))
        })
    };
    if let Some(relative) = changed.or_else(added) {
        let path = sources.root().join(relative);
        return Err(AppError::message(
            "write.version_conflict",
            format!("原版来源已变化，请刷新后重试：{}", path.display()),
        )
        .at_path(&path));
    }
    Ok(snapshot.version)
}

fn lock_core_cache(handle: &Mutex<CoreCacheEntry>) -> AppResult<MutexGuard<'_, CoreCacheEntry>> {
    handle
        .lock()
        .map_err(|_| AppError::message("cache.lock_poisoned", "core cache lock poisoned"))
}

pub(in crate::services::project) struct CoreJsonLayers {
    handle: Arc<Mutex<CoreCacheEntry>>,
    pub root: PathBuf,
}
impl CoreJsonLayers {
    pub fn new(game: &str) -> AppResult<Self> {
        let handle = core_cache_handle(game)?;
        let root = lock_core_cache(&handle)?.sources.root().to_path_buf();
        Ok(Self { handle, root })
    }

    pub fn read(&self, relative: &str) -> AppResult<Option<JsonSourceLayer>> {
        let mut entry = lock_core_cache(&self.handle)?;
        let path = entry.sources.path(relative)?;
        if !path.is_file() {
            return Ok(None);
        }
        let data = entry.sources.json(&path)?;
        let key = entry.sources.key(&path);
        Ok(Some(JsonSourceLayer {
            source: EntityFileLocation {
                reference: None,
                source: ResourceSource::Core,
                root: self.root.to_string_lossy().into(),
                rel_path: relative.into(),
                path: path.to_string_lossy().into(),
            },
            version: entry.sources.versions[&key].clone(),
            data,
            replace: false,
        }))
    }
}

fn begin_core_flight(key: String, product: &'static str) -> AppResult<(Arc<CoreFlight>, bool)> {
    let mut flights = CORE_FLIGHTS
        .lock()
        .map_err(|_| AppError::message("cache.lock_poisoned", "core flight lock poisoned"))?;
    if let Some(flight) = flights.get(&key) {
        return Ok((flight.clone(), false));
    }
    let flight = Arc::new(CoreFlight {
        product,
        result: Mutex::new(None),
        ready: Condvar::new(),
    });
    flights.insert(key, flight.clone());
    Ok((flight, true))
}

fn finish_core_flight(key: &str, flight: &Arc<CoreFlight>, result: Result<(), SharedCoreError>) {
    if let Ok(mut state) = flight.result.lock() {
        *state = Some(result);
        flight.ready.notify_all();
    }
    if let Ok(mut flights) = CORE_FLIGHTS.lock()
        && flights
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, flight))
    {
        flights.remove(key);
    }
}

fn wait_core_flight(flight: &Arc<CoreFlight>) -> AppResult<()> {
    let mut state = flight
        .result
        .lock()
        .map_err(|_| AppError::message("cache.lock_poisoned", "core flight result poisoned"))?;
    while state.is_none() {
        state = flight
            .ready
            .wait(state)
            .map_err(|_| AppError::message("cache.lock_poisoned", "core flight wait poisoned"))?;
    }
    match state.as_ref().expect("completed core flight") {
        Ok(()) => Ok(()),
        Err(error) => Err(error.clone().into_error()),
    }
}

/// Products are shared as Arc or Option<Arc>. A hit clones the handle, including
/// an accepted absence. Only the next flush persists a newly loaded product.
fn get_or_load_core<T, P, G, S, L>(
    starsector_root: &str,
    product: &'static str,
    get: G,
    store: S,
    load: L,
) -> AppResult<P>
where
    P: Clone + From<T>,
    G: Fn(&CoreCache) -> Option<&P>,
    S: Fn(&mut CoreCache, P),
    L: FnOnce(&mut SourceReader) -> AppResult<T>,
{
    let cache = core_cache_handle(starsector_root)?;
    let mut load = Some(load);
    // Source products hand off parsed files before the next product forks them.
    let lane = match product {
        "fields" | "ships" | "factions" | "weapons" | "variants" | "skins" | "csv" => "sources",
        _ => product,
    };
    let flight_key = format!("{:p}:{lane}", Arc::as_ptr(&cache));
    loop {
        if let Some(value) = get(&lock_core_cache(&cache)?.data) {
            return Ok(value.clone());
        }
        let (flight, leader) = begin_core_flight(flight_key.clone(), product)?;
        if !leader {
            let result = wait_core_flight(&flight);
            if flight.product == product {
                result?;
            }
            continue;
        }
        let result = (|| {
            if let Some(value) = get(&lock_core_cache(&cache)?.data) {
                return Ok(value.clone());
            }
            let mut sources = lock_core_cache(&cache)?.sources.fork_loaded();
            #[cfg(test)]
            work_counts::record("core-product", &Path::new(starsector_root).join(product));
            let result = load.take().expect("core loader")(&mut sources);
            let mut entry = lock_core_cache(&cache)?;
            entry.sources.scopes.extend(sources.scopes.clone());
            let value = P::from(result?);
            store(&mut entry.data, value.clone());
            entry.sources.absorb(sources);
            entry.dirty = true;
            Ok(value)
        })();
        match &result {
            Ok(_) => {
                lock_core_cache(&cache)?.failed_products.remove(product);
                finish_core_flight(&flight_key, &flight, Ok(()));
            }
            Err(error) => {
                lock_core_cache(&cache)?.failed_products.insert(product);
                finish_core_flight(
                    &flight_key,
                    &flight,
                    Err(SharedCoreError::from_error(error)),
                );
            }
        }
        return result;
    }
}

fn core_cache_key(starsector_root: &str) -> AppResult<String> {
    let root = FsRootBoundary::new(Path::new(starsector_root), "starsector root")?;
    Ok(root
        .root()
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase())
}

pub(crate) fn core_dir(starsector_root: &str) -> AppResult<PathBuf> {
    let root = FsRootBoundary::new(Path::new(starsector_root), "starsector root")?;
    Ok(root.root().join("starsector-core"))
}

pub(crate) fn load_core_fields(
    starsector_root: &str,
) -> AppResult<BTreeMap<String, Vec<DiscoveredField>>> {
    get_or_load_core(
        starsector_root,
        "fields",
        |cache| cache.fields.as_ref(),
        |cache, fields| cache.fields = Some(fields),
        load_core_fields_from,
    )
    .map(|fields| (*fields).clone())
}

fn load_core_fields_from(
    sources: &mut SourceReader,
) -> AppResult<BTreeMap<String, Vec<DiscoveredField>>> {
    let mut result = BTreeMap::new();
    for (key, directories, extension) in [
        ("faction", &["data/world/factions"][..], "faction"),
        ("ship", &["data/hulls"][..], "ship"),
        ("weapon", WEAPON_SOURCE_DIRS, "wpn"),
    ] {
        let mut fields = BTreeMap::<String, DiscoveredFieldType>::new();
        let mut files = Vec::new();
        for directory in directories {
            files.extend(sources.walk(directory, extension)?);
        }
        for (path, value) in files {
            let Value::Object(object) = value else {
                return Err(AppError::message(
                    "schema.field_source_not_object",
                    format!(
                        "core field source must be a JSON object: {}",
                        path.display()
                    ),
                ));
            };
            for (field, value) in &object {
                fields
                    .entry(field.clone())
                    .or_insert_with(|| infer_core_field_type(value));
            }
        }
        if !fields.is_empty() {
            result.insert(
                key.to_string(),
                fields
                    .into_iter()
                    .map(|(key, field_type)| DiscoveredField {
                        key,
                        field_type,
                        origin: ResourceSource::Core,
                    })
                    .collect(),
            );
        }
    }
    Ok(result)
}

fn infer_core_field_type(value: &Value) -> DiscoveredFieldType {
    match value {
        Value::Bool(_) => DiscoveredFieldType::Boolean,
        Value::Number(number) => {
            if number.is_i64() || number.is_u64() {
                DiscoveredFieldType::Integer
            } else {
                DiscoveredFieldType::Float
            }
        }
        Value::String(value) => {
            if value.starts_with("graphics/") {
                DiscoveredFieldType::PathImage
            } else {
                DiscoveredFieldType::String
            }
        }
        Value::Array(values) => {
            if values.is_empty() {
                return DiscoveredFieldType::StringArray;
            }
            if (values.len() == 3 || values.len() == 4)
                && values.iter().all(|value| value.is_i64() || value.is_u64())
                && values.iter().all(|value| {
                    value
                        .as_i64()
                        .is_some_and(|number| (0..=255).contains(&number))
                })
            {
                return DiscoveredFieldType::ColorRgba;
            }
            if values.iter().all(Value::is_string) {
                DiscoveredFieldType::StringArray
            } else if values.iter().all(Value::is_object) {
                DiscoveredFieldType::ArrayOfObject
            } else {
                DiscoveredFieldType::StringArray
            }
        }
        Value::Object(object) => {
            if object.get("tags").is_some_and(Value::is_array) {
                DiscoveredFieldType::TagSelect
            } else {
                DiscoveredFieldType::Object
            }
        }
        Value::Null => DiscoveredFieldType::String,
    }
}

pub(crate) fn load_core_graphics(starsector_root: &str) -> AppResult<Vec<String>> {
    get_or_load_core(
        starsector_root,
        "graphics",
        |cache| cache.graphics.as_ref(),
        |cache, graphics| cache.graphics = Some(graphics),
        load_core_graphics_from,
    )
    .map(|graphics| (*graphics).clone())
}

fn load_core_graphics_from(sources: &mut SourceReader) -> AppResult<Vec<String>> {
    let paths = sources.discover("graphics", &["png", "jpg", "jpeg", "gif"], false)?;
    Ok(paths
        .iter()
        .map(|path| forward_slash_relative_path(sources.root(), path))
        .collect())
}

pub(crate) fn load_core_csv_table(
    starsector_root: &str,
    relative_path: &str,
) -> AppResult<Option<Arc<CsvTable>>> {
    let core_dir = core_dir(starsector_root)?;
    if !core_dir.exists() {
        return Ok(None);
    }
    get_or_load_core(
        starsector_root,
        "csv",
        |cache| cache.csv_tables.get(relative_path),
        |cache, csv| {
            cache.csv_tables.insert(relative_path.to_string(), csv);
        },
        |sources| {
            let path = sources.path(relative_path)?;
            let table = sources.csv(&path)?;
            // Keep the negative version in the reader. A present empty file is
            // still a real source whose columns must be checked.
            Ok(sources.versions[&sources.key(&path)]
                .fingerprint
                .as_ref()
                .map(|_| Arc::new(table)))
        },
    )
}

pub(crate) fn load_core_ship_files(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "ships",
        |cache| cache.ship_files.as_ref(),
        |cache, files| cache.ship_files = Some(files),
        |sources| {
            load_spec_records_from(
                sources,
                &["data/hulls"],
                "ship",
                "hullId",
                ResourceSource::Core,
            )
        },
    )
}

pub(crate) fn load_core_faction_files(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "factions",
        |cache| cache.faction_files.as_ref(),
        |cache, files| cache.faction_files = Some(files),
        |sources| load_faction_files_from(sources, ResourceSource::Core),
    )
}

pub(crate) fn load_core_weapon_specs(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "weapons",
        |cache| cache.weapon_specs.as_ref(),
        |cache, specs| cache.weapon_specs = Some(specs),
        |sources| {
            load_spec_records_from(
                sources,
                WEAPON_SOURCE_DIRS,
                "wpn",
                "id",
                ResourceSource::Core,
            )
        },
    )
}

pub(crate) fn load_core_projectile_specs(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "projectiles",
        |cache| cache.projectile_specs.as_ref(),
        |cache, specs| cache.projectile_specs = Some(specs),
        |sources| {
            load_spec_records_from(
                sources,
                PROJECTILE_SOURCE_DIRS,
                "proj",
                "id",
                ResourceSource::Core,
            )
        },
    )
}

pub(crate) fn load_core_system_files(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "systems",
        |cache| cache.system_files.as_ref(),
        |cache, files| cache.system_files = Some(files),
        |sources| {
            load_spec_records_from(
                sources,
                &["data/shipsystems"],
                "system",
                "id",
                ResourceSource::Core,
            )
        },
    )
}

pub(crate) fn load_core_skill_files(
    starsector_root: &str,
) -> AppResult<Arc<BTreeMap<String, LoadedSpecRecord>>> {
    get_or_load_core(
        starsector_root,
        "skills",
        |cache| cache.skill_files.as_ref(),
        |cache, files| cache.skill_files = Some(files),
        |sources| {
            load_spec_records_from(
                sources,
                &["data/characters/skills"],
                "skill",
                "id",
                ResourceSource::Core,
            )
        },
    )
}

pub(crate) fn load_core_variant_files(starsector_root: &str) -> AppResult<Arc<Vec<VariantFile>>> {
    get_or_load_core(
        starsector_root,
        "variants",
        |cache| cache.variant_files.as_ref(),
        |cache, files| cache.variant_files = Some(files),
        |sources| Ok(load_variant_files_from(sources)?.0),
    )
}

pub(crate) fn load_core_skin_files(starsector_root: &str) -> AppResult<Arc<Vec<SkinFile>>> {
    get_or_load_core(
        starsector_root,
        "skins",
        |cache| cache.skin_files.as_ref(),
        |cache, files| cache.skin_files = Some(files),
        |sources| Ok(load_skin_files_from(sources)?.0),
    )
}

pub(crate) fn load_core_source_data(
    starsector_root: &str,
    requirements: CoreSourceRequirements,
) -> AppResult<CoreSourceData> {
    let mut data = CoreSourceData::default();
    if requirements.ships {
        data.ship_files = load_core_ship_files(starsector_root)?;
    }
    if requirements.weapons {
        data.weapon_specs = load_core_weapon_specs(starsector_root)?;
    }
    if requirements.variants {
        data.variant_files = load_core_variant_files(starsector_root)?;
    }
    Ok(data)
}

pub(in crate::services::project) fn invalidate_core_sources(
    root: &str,
    sources: &[InvalidatedResourceScope],
) -> AppResult<()> {
    if !sources
        .iter()
        .any(|source| source.source == ResourceSource::Core)
    {
        return Ok(());
    }
    let key = core_cache_key(root)?;
    let Some(handle) = lock_core_caches()?.get(&key).cloned() else {
        return Ok(());
    };
    let entry = lock_core_cache(&handle)?;
    let directory = entry.directory;
    let mut data = entry.data.clone();
    let mut reader = entry.sources.fork_loaded();
    let failed_products = entry.failed_products.clone();
    drop(entry);
    let versions = reader.versions.clone();
    reader.invalidate_paths(
        &sources
            .iter()
            .filter(|source| source.source == ResourceSource::Core)
            .map(|source| source.rel_path.as_str())
            .collect::<Vec<_>>(),
    );
    reader.versions.extend(versions);
    for source in sources
        .iter()
        .filter(|source| source.source == ResourceSource::Core)
    {
        let matches = |path: &str| {
            source_in_scope(&source.rel_path, path) || source_in_scope(path, &source.rel_path)
        };
        data.csv_tables
            .retain(|relative_path, _| !matches(relative_path));
        if matches("data/world/factions")
            || matches("data/hulls")
            || WEAPON_SOURCE_DIRS
                .iter()
                .any(|directory| matches(directory))
        {
            data.fields = None;
        }
        if matches("data/world/factions")
            || data.faction_files.as_ref().is_some_and(|files| {
                files
                    .values()
                    .any(|record| matches(&record.location.rel_path))
            })
        {
            data.faction_files = None;
        }
        if matches("graphics") {
            data.graphics = None;
        }
        if matches("data/hulls") {
            data.ship_files = None;
        }
        if matches("data/variants") {
            data.variant_files = None;
        }
        if matches("data/shipsystems") {
            data.system_files = None;
        }
        if matches("data/characters/skills") {
            data.skill_files = None;
        }
        if matches("data/hulls/skins") {
            data.skin_files = None;
        }
        if WEAPON_SOURCE_DIRS
            .iter()
            .any(|directory| matches(directory))
        {
            data.weapon_specs = None;
        }
        if PROJECTILE_SOURCE_DIRS
            .iter()
            .any(|directory| matches(directory))
        {
            data.projectile_specs = None;
        }
    }
    let mut caches = lock_core_caches()?;
    if let Some(current) = caches.get_mut(&key)
        && Arc::ptr_eq(current, &handle)
    {
        *current = Arc::new(Mutex::new(CoreCacheEntry {
            directory,
            data,
            dirty: true,
            sources: reader,
            failed_products,
        }));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn prepare_core_source_refresh(
    game: &str,
    paths: &[String],
    rescan: bool,
) -> AppResult<Vec<InvalidatedResourceScope>> {
    prepare_core_source_batch(game, paths, rescan, &SourceReadBatch::default())
}
pub(crate) fn prepare_core_source_batch(
    game: &str,
    paths: &[String],
    rescan: bool,
    batch: &SourceReadBatch,
) -> AppResult<Vec<InvalidatedResourceScope>> {
    let handle = core_cache_handle(game)?;
    let mut entry = lock_core_cache(&handle)?;
    let mut reader = entry.sources.fork_loaded();
    reader.begin_batch();
    reader.use_batch(batch);
    let retry_failed = rescan && !entry.failed_products.is_empty();
    let mut paths = if rescan {
        reader.rescan_paths()?
    } else {
        paths.to_vec()
    };
    if retry_failed {
        paths.extend(reader.versions.keys().cloned());
        paths.sort();
        paths.dedup();
    }
    let versions = reader.versions.clone();
    let mut sources = Vec::new();
    let mut files = BTreeSet::new();
    let mut checked = BTreeMap::new();
    let changed = |key: &str, version: &FileVersion| {
        let known = versions.get(key);
        retry_failed
            || (!rescan && known.is_none())
            || known.and_then(|known| known.fingerprint.as_ref()) != version.fingerprint.as_ref()
    };
    for relative in &paths {
        let path = reader.path(relative)?;
        if !reader.tracks(relative)
            && (rescan && paths.contains(relative) || reader.notice_changed(relative)?)
        {
            sources.push(InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: relative.clone(),
            });
        }
        if path.is_dir() {
            let staged = reader.stage_directory(relative, changed)?;
            files.extend(staged.keys().cloned());
            checked.extend(staged);
        }
        files.extend(
            versions
                .iter()
                .filter(|(key, _)| source_in_scope(relative, key))
                .map(|(_, version)| PathBuf::from(&version.path)),
        );
        if !path.is_dir() && reader.tracks(relative) {
            files.insert(path);
        }
    }
    for path in files {
        let key = reader.key(&path);
        let version = match checked.get(&path) {
            Some(version) => version.clone(),
            None if path.is_dir() => continue,
            None => reader.stage_version(&path)?,
        };
        if changed(&key, &version) {
            if source_in_scope("graphics", &key) {
                reader.discard_staged_bytes(&key);
            }
            sources.push(InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: key,
            });
        } else {
            reader.discard_staged_bytes(&key);
        }
    }
    reader.end_batch();
    entry.sources = reader;
    drop(entry);
    invalidate_core_sources(game, &sources)?;
    Ok(sources)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(test)]
    use crate::models::InvalidatedResourceScope;
    use crate::services::project::model::csv_table_specs;
    #[cfg(test)]
    use crate::services::project::sources;
    use crate::services::project::test_support::project_workspace;
    #[cfg(test)]
    use crate::test_support::work_counts;
    #[cfg(test)]
    use crate::{io, test_support};
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[cfg(test)]
    use std::sync::mpsc;
    use std::sync::{Arc, Barrier};
    use std::time::Duration;
    use std::{fs, slice, thread};

    fn read_product(root: &str, product: &str) -> AppResult<()> {
        match product {
            "fields" => load_core_fields(root).map(|_| ()),
            "graphics" => load_core_graphics(root).map(|_| ()),
            "ships" => load_core_ship_files(root).map(|_| ()),
            "factions" => load_core_faction_files(root).map(|_| ()),
            "weapons" => load_core_weapon_specs(root).map(|_| ()),
            "projectiles" => load_core_projectile_specs(root).map(|_| ()),
            "variants" => load_core_variant_files(root).map(|_| ()),
            "skins" => load_core_skin_files(root).map(|_| ()),
            "systems" => load_core_system_files(root).map(|_| ()),
            "skills" => load_core_skill_files(root).map(|_| ()),
            "csv" => load_core_csv_table(root, "data/hulls/ship_data.csv").map(|_| ()),
            _ => unreachable!(),
        }
    }

    #[test]
    fn missing_core_tables_remain_absent_until_the_added_files_are_accepted() {
        let work = project_workspace("missing_core_tables");
        let game = work.to_string_lossy();
        let root = work.join("starsector-core");
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let key = io::project_directory_identity(&root).unwrap();
        let specs = csv_table_specs();
        for spec in specs {
            assert!(
                load_core_csv_table(&game, spec.rel_path).unwrap().is_none(),
                "{}",
                spec.rel_path
            );
            assert!(load_core_csv_table(&game, spec.rel_path).unwrap().is_none());
        }
        let before = verified_data_version(&game, key, &data).unwrap();
        for spec in specs {
            let path = root.join(spec.rel_path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "id,name\nadded,Added\n").unwrap();
            let conflict = verified_data_version(&game, key, &data).unwrap_err();
            assert_eq!(conflict.code(), "write.version_conflict");
            assert!(load_core_csv_table(&game, spec.rel_path).unwrap().is_none());
            prepare_core_source_refresh(&game, &[spec.rel_path.to_string()], false).unwrap();
            let table = load_core_csv_table(&game, spec.rel_path).unwrap().unwrap();
            assert_eq!(table.rows[0].data["id"], "added");
            assert_ne!(
                verified_data_version(&game, key, &data)
                    .unwrap()
                    .fingerprint,
                before.fingerprint
            );
        }
        invalidate_core_cache(&game).unwrap();
        work.close().unwrap();
    }

    #[test]
    fn system_and_skill_products_share_reads_refresh_and_retry() {
        for (product, directory, extension) in [
            ("systems", "data/shipsystems", "system"),
            ("skills", "data/characters/skills", "skill"),
        ] {
            let work = project_workspace("core_validation_products");
            let relative = format!("{directory}/probe.{extension}");
            let path = work.join("starsector-core").join(&relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            io::write_utf8_no_bom(&path, r#"{"id":"probe","value":1}"#).unwrap();
            let game = work.to_string_lossy();
            thread::scope(|scope| {
                let tasks = (0..4)
                    .map(|_| scope.spawn(|| read_product(&game, product)))
                    .collect::<Vec<_>>();
                for task in tasks {
                    task.join().unwrap().unwrap();
                }
            });
            read_product(&game, product).unwrap();
            assert_eq!(work_counts::count("read", &path), 1);
            assert_eq!(work_counts::count("parse", &path), 1);
            io::write_utf8_no_bom(&path, r#"{"id":"probe","value":2}"#).unwrap();
            prepare_core_source_refresh(&game, slice::from_ref(&relative), false).unwrap();
            read_product(&game, product).unwrap();
            assert_eq!(work_counts::count("read", &path), 2);
            assert_eq!(work_counts::count("parse", &path), 2);
            io::write_utf8_no_bom(&path, "{").unwrap();
            prepare_core_source_refresh(&game, &[relative], false).unwrap();
            assert!(read_product(&game, product).is_err());
            io::write_utf8_no_bom(&path, r#"{"id":"probe","value":3}"#).unwrap();
            prepare_core_source_refresh(&game, &[directory.into()], true).unwrap();
            read_product(&game, product).unwrap();
            let records = if product == "systems" {
                load_core_system_files(&game)
            } else {
                load_core_skill_files(&game)
            }
            .unwrap();
            assert_eq!(records["probe"].data["value"], 3);
            invalidate_core_cache(&game).unwrap();
            work.close().unwrap();
        }
    }

    #[test]
    fn graphics_refresh_accepts_untracked_deletion_and_retains_the_rescan_baseline() {
        for rescan in [false, true] {
            let root = project_workspace("core_graphics_removal");
            let core = root.join("starsector-core");
            fs::create_dir_all(core.join("graphics")).unwrap();
            let image = core.join("graphics/image.png");
            fs::write(&image, b"resource").unwrap();
            let game = root.to_string_lossy();
            assert_eq!(
                load_core_graphics(&game).unwrap(),
                vec!["graphics/image.png"]
            );
            assert_eq!(work_counts::count("read", &image), 0);
            fs::remove_file(&image).unwrap();
            let paths = [if rescan {
                "graphics"
            } else {
                "graphics/image.png"
            }
            .into()];
            let changed = prepare_core_source_refresh(&game, &paths, rescan).unwrap();
            assert_eq!(changed.len(), 1);
            assert!(load_core_graphics(&game).unwrap().is_empty());
            assert!(
                prepare_core_source_refresh(&game, &paths, rescan)
                    .unwrap()
                    .is_empty()
            );
            fs::write(&image, b"recreated").unwrap();
            assert!(
                !prepare_core_source_refresh(&game, &paths, rescan)
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(
                load_core_graphics(&game).unwrap(),
                vec!["graphics/image.png"]
            );
            assert!(
                prepare_core_source_refresh(&game, &paths, rescan)
                    .unwrap()
                    .is_empty()
            );
            invalidate_core_cache(&game).unwrap();
            root.close().unwrap();
        }
    }

    #[test]
    fn source_watch_review_core_rescan_reads_current_bytes_after_an_accepted_batch() {
        let root = project_workspace("review_core_rescan");
        let relative = "data/weapons/proj/review.proj";
        let path = root.join("starsector-core").join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"review","damage":1}"#).unwrap();
        let game = root.to_string_lossy();
        assert_eq!(
            load_core_projectile_specs(&game).unwrap()["review"].data["damage"],
            1
        );
        fs::write(&path, r#"{"id":"review","damage":2}"#).unwrap();
        prepare_core_source_refresh(&game, &[relative.into()], false).unwrap();
        assert_eq!(
            load_core_projectile_specs(&game).unwrap()["review"].data["damage"],
            2
        );
        let reads = work_counts::count("read", &path);
        fs::write(&path, r#"{"id":"review","damage":3}"#).unwrap();
        prepare_core_source_refresh(&game, &["data".into()], true).unwrap();
        let current = load_core_projectile_specs(&game).unwrap();
        let actual = current["review"].data["damage"].clone();
        let read_count = work_counts::count("read", &path) - reads;
        invalidate_core_cache(&game).unwrap();
        root.close().unwrap();
        assert_eq!((actual, read_count), (json!(3), 1));
    }

    #[test]
    fn core_rescan_retains_completed_products_and_retries_unfinished_parsing() {
        let root = project_workspace("core_rescan_products");
        let path = root.join("starsector-core/data/weapons/proj/item.proj");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"item","damage":1}"#).unwrap();
        let game = root.to_string_lossy();
        let before = load_core_projectile_specs(&game).unwrap();
        let parses = work_counts::count("parse", &path);
        assert!(
            prepare_core_source_refresh(&game, &["data".into()], true)
                .unwrap()
                .is_empty()
        );
        assert!(Arc::ptr_eq(
            &before,
            &load_core_projectile_specs(&game).unwrap()
        ));
        assert_eq!(work_counts::count("parse", &path), parses);
        fs::write(&path, "{").unwrap();
        prepare_core_source_refresh(&game, &["data".into()], true).unwrap();
        assert!(load_core_projectile_specs(&game).is_err());
        assert!(
            !prepare_core_source_refresh(&game, &["data".into()], true)
                .unwrap()
                .is_empty()
        );
        assert!(load_core_projectile_specs(&game).is_err());
        fs::write(&path, r#"{"id":"item","damage":2}"#).unwrap();
        prepare_core_source_refresh(&game, &["data".into()], true).unwrap();
        assert_eq!(
            load_core_projectile_specs(&game).unwrap()["item"].data["damage"],
            2
        );
        assert!(
            prepare_core_source_refresh(&game, &["data".into()], true)
                .unwrap()
                .is_empty()
        );
        invalidate_core_cache(&game).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn source_watch_review_core_rescan_accepts_a_repaired_parse_failure() {
        let root = project_workspace("review_core_repair");
        let relative = "data/weapons/proj/review.proj";
        let path = root.join("starsector-core").join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"review","damage":1}"#).unwrap();
        let game = root.to_string_lossy();
        load_core_projectile_specs(&game).unwrap();
        fs::write(&path, "{").unwrap();
        prepare_core_source_refresh(&game, &[relative.into()], false).unwrap();
        assert!(load_core_projectile_specs(&game).is_err());
        fs::write(&path, r#"{"id":"review","damage":2}"#).unwrap();
        prepare_core_source_refresh(&game, &["data".into()], true).unwrap();
        let repaired = load_core_projectile_specs(&game)
            .map(|records| records["review"].data["damage"].clone());
        invalidate_core_cache(&game).unwrap();
        root.close().unwrap();
        assert_eq!(repaired.unwrap(), json!(2));
    }

    #[test]
    fn faction_catalog_reuses_index_reads_and_refreshes_external_index_targets() {
        let root = project_workspace("core_faction_catalog");
        let index = root.join("starsector-core/data/world/factions/factions.csv");
        let path = root.join("starsector-core/data/custom/demo.faction");
        fs::create_dir_all(index.parent().unwrap()).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&index, "faction,file\nalias,data/custom/demo.faction\n").unwrap();
        fs::write(&path, r#"{"id":"demo","displayName":"Before"}"#).unwrap();
        let text = root.to_string_lossy();
        let before = load_core_faction_files(&text).unwrap();
        assert!(Arc::ptr_eq(
            &before,
            &load_core_faction_files(&text).unwrap()
        ));
        assert_eq!(before["demo"].location.source, ResourceSource::Core);
        assert_eq!(work_counts::count("read", &path), 1);
        assert_eq!(work_counts::count("read", &index), 1);
        fs::write(&path, r#"{"id":"demo","displayName":"After"}"#).unwrap();
        invalidate_core_sources(
            &text,
            &[InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: "data/custom".into(),
            }],
        )
        .unwrap();
        let after = load_core_faction_files(&text).unwrap();
        assert_eq!(before["demo"].data["displayName"], "Before");
        assert_eq!(after["demo"].data["displayName"], "After");
        assert_eq!(work_counts::count("read", &path), 2);
        assert_eq!(work_counts::count("parse", &path), 2);
        invalidate_core_cache(&text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn weapon_source_directory_shares_reads_and_refreshes_both_products() {
        let root = project_workspace("core_weapon_source");
        let relative = "data/shipsystems/wpn/source.wpn";
        let path = root.join("starsector-core").join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"source","custom":1}"#).unwrap();
        let text = root.to_string_lossy();
        for _ in 0..2 {
            assert_eq!(
                load_core_weapon_specs(&text).unwrap()["source"]
                    .location
                    .rel_path,
                relative
            );
            assert!(
                load_core_fields(&text).unwrap()["weapon"]
                    .iter()
                    .any(|field| field.key == "custom")
            );
        }
        assert_eq!(work_counts::count("read", &path), 1);
        assert_eq!(work_counts::count("parse", &path), 1);
        fs::write(&path, r#"{"id":"source","refreshed":2}"#).unwrap();
        invalidate_core_sources(
            &text,
            &[InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: relative.into(),
            }],
        )
        .unwrap();
        assert_eq!(
            load_core_weapon_specs(&text).unwrap()["source"].data["refreshed"],
            2
        );
        assert!(
            load_core_fields(&text).unwrap()["weapon"]
                .iter()
                .any(|field| field.key == "refreshed")
        );
        assert_eq!(work_counts::count("read", &path), 2);
        assert_eq!(work_counts::count("parse", &path), 2);
        invalidate_core_cache(&text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn projectile_sources_share_reads_and_refresh_files_and_directories() {
        for directory in PROJECTILE_SOURCE_DIRS {
            let root = project_workspace("core_projectile_sources");
            let relative = format!("{directory}/nested/fixture.proj");
            let path = root.join("starsector-core").join(&relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, r#"{"id":"probe","width":1}"#).unwrap();
            let game = root.to_string_lossy();
            thread::scope(|scope| {
                let tasks = (0..4)
                    .map(|_| scope.spawn(|| load_core_projectile_specs(&game).unwrap()))
                    .collect::<Vec<_>>();
                for task in tasks {
                    assert_eq!(task.join().unwrap()["probe"].location.rel_path, relative);
                }
            });
            load_core_projectile_specs(&game).unwrap();
            for (index, changed) in [relative.as_str(), *directory].into_iter().enumerate() {
                assert_eq!(work_counts::count("read", &path), index + 1);
                assert_eq!(work_counts::count("parse", &path), index + 1);
                fs::write(&path, json!({"id":"probe","width":index + 2}).to_string()).unwrap();
                invalidate_core_sources(
                    &game,
                    &[InvalidatedResourceScope {
                        source: ResourceSource::Core,
                        rel_path: changed.into(),
                    }],
                )
                .unwrap();
                let loaded = load_core_projectile_specs(&game).unwrap();
                assert_eq!(loaded["probe"].data["width"], index + 2);
                assert!(Arc::ptr_eq(
                    &loaded,
                    &load_core_projectile_specs(&game).unwrap()
                ));
                assert_eq!(work_counts::count("read", &path), index + 2);
                assert_eq!(work_counts::count("parse", &path), index + 2);
            }
            invalidate_core_cache(&game).unwrap();
            root.close().unwrap();
        }
    }

    #[test]
    fn real_core_products_construct_and_load_once_per_root_lifetime() {
        for product in [
            "fields",
            "graphics",
            "ships",
            "factions",
            "weapons",
            "projectiles",
            "variants",
            "skins",
            "csv",
        ] {
            let root = project_workspace(&format!("core_product_work_{product}"));
            for (relative, content) in [
                ("data/hulls/sample.ship", r#"{"hullId":"sample"}"#),
                ("data/world/factions/sample.faction", r#"{"id":"sample"}"#),
                ("data/weapons/sample.wpn", r#"{"id":"sample"}"#),
                ("data/weapons/proj/sample.proj", r#"{"id":"sample"}"#),
                (
                    "data/variants/sample.variant",
                    r#"{"variantId":"sample","hullId":"sample"}"#,
                ),
                (
                    "data/hulls/skins/sample.skin",
                    r#"{"skinHullId":"sample","baseHullId":"sample"}"#,
                ),
                ("data/hulls/ship_data.csv", "id,name\nsample,Sample\n"),
                ("graphics/sample.png", "image"),
            ] {
                let path = root.join("starsector-core").join(relative);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, content).unwrap();
            }
            let barrier = Arc::new(Barrier::new(8));
            let text = root.to_string_lossy().to_string();
            let workers: Vec<_> = (0..8)
                .map(|_| {
                    let root = text.clone();
                    let barrier = barrier.clone();
                    thread::spawn(move || {
                        barrier.wait();
                        read_product(&root, product).unwrap();
                    })
                })
                .collect();
            for worker in workers {
                worker.join().unwrap();
            }
            read_product(&text, product).unwrap();
            assert_eq!(work_counts::count("core-create", &root), 1, "{product}");
            assert_eq!(
                work_counts::count("core-product", &root.join(product)),
                1,
                "{product}"
            );
            if product == "ships" {
                load_core_fields(&text).unwrap();
                let path = root.join("starsector-core/data/hulls/sample.ship");
                assert_eq!(work_counts::count("read", &path), 1);
                assert_eq!(work_counts::count("parse", &path), 1);
            }
            invalidate_core_cache(&text).unwrap();
            read_product(&text, product).unwrap();
            read_product(&text, product).unwrap();
            assert_eq!(work_counts::count("core-create", &root), 2, "{product}");
            assert_eq!(
                work_counts::count("core-product", &root.join(product)),
                2,
                "{product}"
            );
            invalidate_core_cache(&text).unwrap();
            root.close().unwrap();
        }
    }

    #[test]
    fn concurrent_fields_and_ship_products_share_file_reads_and_parses() {
        let root = project_workspace("core_cross_product_work");
        let path = root.join("starsector-core/data/hulls/sample.ship");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"hullId":"sample","width":20}"#).unwrap();
        let barrier = Barrier::new(2);
        thread::scope(|scope| {
            let fields = scope.spawn(|| {
                barrier.wait();
                load_core_fields(&root.to_string_lossy()).unwrap();
            });
            let ships = scope.spawn(|| {
                barrier.wait();
                load_core_ship_files(&root.to_string_lossy()).unwrap();
            });
            fields.join().unwrap();
            ships.join().unwrap();
        });
        assert_eq!(work_counts::count("read", &path), 1);
        assert_eq!(work_counts::count("parse", &path), 1);
        assert_eq!(
            work_counts::count("walk", &root.join("starsector-core/data/hulls")),
            1
        );
        let second = root.join("starsector-core/data/hulls/added.ship");
        fs::write(&second, r#"{"hullId":"added"}"#).unwrap();
        invalidate_core_sources(
            &root.to_string_lossy(),
            &[InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: "data/hulls".into(),
            }],
        )
        .unwrap();
        assert_eq!(
            load_core_ship_files(&root.to_string_lossy()).unwrap().len(),
            2
        );
        load_core_fields(&root.to_string_lossy()).unwrap();
        assert_eq!(
            work_counts::count("walk", &root.join("starsector-core/data/hulls")),
            2
        );
        assert_eq!(work_counts::count("read", &second), 1);
        assert_eq!(work_counts::count("parse", &second), 1);
        invalidate_core_cache(&root.to_string_lossy()).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn projectiles_complete_while_fields_wait_and_reuse_cached_access() {
        let root = project_workspace("core_observation");
        let path = root.join("starsector-core/data/weapons/proj/sample.proj");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"id":"sample"}"#).unwrap();
        let game = root.to_string_lossy().into_owned();
        let worker_game = game.clone();
        let (started, ready) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let worker = thread::spawn(move || {
            get_or_load_core(
                &worker_game,
                "fields",
                |cache| cache.fields.as_ref(),
                |cache, fields| cache.fields = Some(fields),
                |_| {
                    started.send(()).unwrap();
                    released.recv_timeout(Duration::from_secs(30)).unwrap();
                    Ok(BTreeMap::new())
                },
            )
        });
        if let Err(error) = ready.recv_timeout(Duration::from_secs(30)) {
            drop(release);
            let result = worker.join();
            panic!("Core leader unavailable: {error}; worker={result:?}");
        }
        let projectile_game = game.clone();
        let (completed, completion) = mpsc::channel();
        let projectiles = thread::spawn(move || {
            completed
                .send(load_core_projectile_specs(&projectile_game))
                .unwrap();
        });
        let result = completion.recv_timeout(Duration::from_secs(5));
        release.send(()).unwrap();
        worker.join().unwrap().unwrap();
        projectiles.join().unwrap();
        let loaded = result.unwrap().unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(Arc::ptr_eq(
            &loaded,
            &load_core_projectile_specs(&game).unwrap()
        ));
        assert_eq!(work_counts::count("read", &path), 1);
        assert_eq!(work_counts::count("parse", &path), 1);
        invalidate_core_cache(&game).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn external_session_reopen_reads_the_replacement_core_directory() {
        let root = project_workspace("replaced_core");
        let core = root.join("starsector-core");
        let game = root.to_string_lossy();
        fs::create_dir_all(core.join("graphics")).unwrap();
        fs::write(core.join("graphics/original.png"), [1]).unwrap();
        assert_eq!(
            load_core_graphics(&game).unwrap(),
            ["graphics/original.png"]
        );
        fs::rename(&core, root.join("previous")).unwrap();
        fs::create_dir_all(core.join("graphics")).unwrap();
        fs::write(core.join("graphics/replacement.png"), [2]).unwrap();
        let fresh = load_core_graphics(&game).unwrap();
        invalidate_core_cache(&game).unwrap();
        root.close().unwrap();
        assert_eq!(fresh, ["graphics/replacement.png"]);
    }

    #[test]
    fn fields_and_graphics_are_cached_with_the_core_root() {
        let root = project_workspace("core_shared_products");
        let core = root.join("starsector-core");
        fs::create_dir_all(core.join("data/hulls")).unwrap();
        fs::create_dir_all(core.join("graphics/ships")).unwrap();
        fs::write(
            core.join("data/hulls/demo.ship"),
            r#"{"hullId":"demo","width":20,"spriteName":"graphics/ships/demo.png"}"#,
        )
        .unwrap();
        fs::write(core.join("graphics/ships/demo.png"), [1u8, 2, 3]).unwrap();

        let fields = load_core_fields(&root.to_string_lossy()).unwrap();
        let graphics = load_core_graphics(&root.to_string_lossy()).unwrap();
        let repeated_fields = load_core_fields(&root.to_string_lossy()).unwrap();
        let repeated_graphics = load_core_graphics(&root.to_string_lossy()).unwrap();
        let handle = core_cache_handle(&root.to_string_lossy()).unwrap();
        let cache = lock_core_cache(&handle).unwrap();

        assert!(fields.contains_key("ship"));
        assert_eq!(
            serde_json::to_string(&fields).unwrap(),
            serde_json::to_string(&repeated_fields).unwrap()
        );
        assert_eq!(graphics, vec!["graphics/ships/demo.png"]);
        assert_eq!(graphics, repeated_graphics);
        assert!(cache.data.fields.is_some());
        assert!(cache.data.graphics.is_some());
        drop(cache);
        invalidate_core_cache(&root.to_string_lossy()).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn refreshed_product_loads_before_the_old_flight_finishes() {
        let root = project_workspace("core_refresh_flight");
        fs::create_dir_all(root.join("starsector-core/graphics")).unwrap();
        let text = root.to_string_lossy().to_string();
        let worker_root = text.clone();
        let (started, ready) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let old = thread::spawn(move || {
            get_or_load_core(
                &worker_root,
                "graphics",
                |cache| cache.graphics.as_ref(),
                |cache, value| cache.graphics = Some(value),
                |_| {
                    started.send(()).unwrap();
                    released.recv_timeout(Duration::from_secs(30)).unwrap();
                    Ok(vec!["graphics/old.png".to_string()])
                },
            )
            .unwrap()
        });
        let started_result = ready.recv_timeout(Duration::from_secs(30));
        if let Err(error) = started_result {
            drop(release);
            let worker_result = old.join();
            panic!("Core loader did not start: {error}; worker={worker_result:?}");
        }
        invalidate_core_sources(
            &text,
            &[InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: "graphics".to_string(),
            }],
        )
        .unwrap();
        fs::write(root.join("starsector-core/graphics/new.png"), [1u8]).unwrap();
        let new_root = text.clone();
        let (completed, completion) = mpsc::channel();
        let current = thread::spawn(move || {
            completed.send(load_core_graphics(&new_root)).unwrap();
        });
        let result = completion.recv_timeout(Duration::from_secs(5));
        release.send(()).unwrap();
        let old_result = old.join();
        let current_result = current.join();
        old_result.unwrap();
        current_result.unwrap();
        assert_eq!(result.unwrap().unwrap(), vec!["graphics/new.png"]);
        assert_eq!(load_core_graphics(&text).unwrap(), vec!["graphics/new.png"]);
        invalidate_core_cache(&text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn concurrent_core_product_loads_share_one_loader() {
        let root = project_workspace("core_single_flight");
        fs::create_dir_all(root.join("starsector-core")).unwrap();
        let root_text = root.to_string_lossy().to_string();
        let barrier = Arc::new(Barrier::new(2));
        let loads = Arc::new(AtomicUsize::new(0));
        let worker = |root_text: String, barrier: Arc<Barrier>, loads: Arc<AtomicUsize>| {
            thread::spawn(move || {
                barrier.wait();
                get_or_load_core(
                    &root_text,
                    "single-flight-test",
                    |cache| cache.graphics.as_ref(),
                    |cache, graphics| cache.graphics = Some(graphics),
                    |_| {
                        loads.fetch_add(1, Ordering::Relaxed);
                        thread::sleep(Duration::from_millis(20));
                        Ok(vec!["graphics/demo.png".to_string()])
                    },
                )
            })
        };
        let first = worker(root_text.clone(), barrier.clone(), loads.clone());
        let second = worker(root_text.clone(), barrier, loads.clone());
        let first_result = first.join();
        let second_result = second.join();
        assert!(first_result.unwrap().is_ok());
        assert!(second_result.unwrap().is_ok());
        assert_eq!(loads.load(Ordering::Relaxed), 1);
        invalidate_core_cache(&root_text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn core_catalogs_share_root_identity_and_reopen_independently() {
        let root = project_workspace("core_catalog_root_identity");
        let first_root = root.join("first");
        let second_root = root.join("second");
        for (game_root, id) in [(&first_root, "first"), (&second_root, "second")] {
            let hull_dir = game_root.join("starsector-core/data/hulls");
            fs::create_dir_all(&hull_dir).unwrap();
            fs::write(
                hull_dir.join("demo.ship"),
                format!(r#"{{"hullId":"{id}"}}"#),
            )
            .unwrap();
        }
        let first = load_core_ship_files(&first_root.to_string_lossy()).unwrap();
        let same = load_core_ship_files(&first_root.join(".").to_string_lossy()).unwrap();
        let second = load_core_ship_files(&second_root.to_string_lossy()).unwrap();
        assert!(Arc::ptr_eq(&first, &same));
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(first.contains_key("first"));
        assert!(second.contains_key("second"));

        invalidate_core_cache(&first_root.to_string_lossy()).unwrap();
        let reopened = load_core_ship_files(&first_root.to_string_lossy()).unwrap();
        let unaffected = load_core_ship_files(&second_root.to_string_lossy()).unwrap();
        assert!(!Arc::ptr_eq(&first, &reopened));
        assert!(reopened.contains_key("first"));
        assert!(Arc::ptr_eq(&second, &unaffected));

        invalidate_core_cache(&first_root.to_string_lossy()).unwrap();
        invalidate_core_cache(&second_root.to_string_lossy()).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn source_invalidation_reloads_affected_catalog_and_preserves_other_types() {
        let root = project_workspace("core_catalog_source_invalidation");
        let hull_dir = root.join("starsector-core/data/hulls");
        let projectile_dir = root.join("starsector-core/data/weapons/proj");
        fs::create_dir_all(&hull_dir).unwrap();
        fs::create_dir_all(&projectile_dir).unwrap();
        let hull_path = hull_dir.join("demo.ship");
        fs::write(&hull_path, r#"{"hullId":"demo","spriteName":"before"}"#).unwrap();
        fs::write(projectile_dir.join("demo.proj"), r#"{"id":"demo"}"#).unwrap();
        let root_text = root.to_string_lossy();
        let ships = load_core_ship_files(&root_text).unwrap();
        let projectiles = load_core_projectile_specs(&root_text).unwrap();
        fs::write(&hull_path, r#"{"hullId":"demo","spriteName":"after"}"#).unwrap();

        invalidate_core_sources(
            &root_text,
            &[InvalidatedResourceScope {
                source: ResourceSource::Core,
                rel_path: "data/hulls/demo.ship".to_string(),
            }],
        )
        .unwrap();
        let refreshed = load_core_ship_files(&root_text).unwrap();
        let unaffected = load_core_projectile_specs(&root_text).unwrap();
        assert!(!Arc::ptr_eq(&ships, &refreshed));
        assert_eq!(ships["demo"].data["spriteName"], "before");
        assert_eq!(refreshed["demo"].data["spriteName"], "after");
        assert!(Arc::ptr_eq(&projectiles, &unaffected));

        invalidate_core_cache(&root_text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn overlapping_family_loads_preserve_each_loaded_catalog() {
        let root = project_workspace("core_overlapping_catalogs");
        let projectile_dir = root.join("starsector-core/data/weapons/proj");
        fs::create_dir_all(&projectile_dir).unwrap();
        fs::write(projectile_dir.join("demo.proj"), r#"{"id":"demo"}"#).unwrap();
        let root_text = root.to_string_lossy();
        let ships = get_or_load_core(
            &root_text,
            "test-ships",
            |cache| cache.ship_files.as_ref(),
            |cache, files| cache.ship_files = Some(files),
            |_| {
                load_core_projectile_specs(&root_text)?;
                Ok(BTreeMap::<String, LoadedSpecRecord>::new())
            },
        )
        .unwrap();
        let handle = core_cache_handle(&root_text).unwrap();
        {
            let snapshot = lock_core_cache(&handle).unwrap();
            assert!(
                snapshot
                    .data
                    .ship_files
                    .as_ref()
                    .is_some_and(|value| Arc::ptr_eq(value, &ships))
            );
            assert!(
                snapshot
                    .data
                    .projectile_specs
                    .as_ref()
                    .is_some_and(|value| value.contains_key("demo"))
            );
        }
        invalidate_core_cache(&root_text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn released_catalog_does_not_publish_into_a_reopened_root() {
        let root = project_workspace("core_released_catalog");
        fs::create_dir_all(root.join("starsector-core")).unwrap();
        let root_text = root.to_string_lossy();
        get_or_load_core(
            &root_text,
            "test-ships",
            |cache| cache.ship_files.as_ref(),
            |cache, files| cache.ship_files = Some(files),
            |_| {
                invalidate_core_cache(&root_text)?;
                load_core_projectile_specs(&root_text)?;
                Ok(BTreeMap::<String, LoadedSpecRecord>::new())
            },
        )
        .unwrap();
        let handle = core_cache_handle(&root_text).unwrap();
        {
            let snapshot = lock_core_cache(&handle).unwrap();
            assert!(snapshot.data.ship_files.is_none());
            assert!(snapshot.data.projectile_specs.is_some());
        }
        invalidate_core_cache(&root_text).unwrap();
        root.close().unwrap();
    }

    #[test]
    fn core_cache_rejects_parent_dir_root() {
        let root = project_workspace("core_cache_parent_dir_root");
        let escaped = root.literal_path("..");

        let error = load_core_ship_files(&escaped.to_string_lossy())
            .unwrap_err()
            .to_string();

        assert!(error.contains("invalid starsector root path"));
        root.close().unwrap();
    }

    #[test]
    fn core_cache_key_normalizes_root_identity() {
        let root = project_workspace("core_cache_key");
        let left = core_cache_key(&root.to_string_lossy()).unwrap();
        let right = core_cache_key(&root.join(".").to_string_lossy()).unwrap();

        assert_eq!(left, right);
        root.close().unwrap();
    }

    #[test]
    fn persistent_core_cache_rejects_changed_source_content() {
        if test_support::isolated_test() {
            return;
        }
        let root = project_workspace("persistent_core_cache");
        let hull_dir = root.join("starsector-core/data/hulls");
        fs::create_dir_all(&hull_dir).unwrap();
        io::write_utf8_no_bom(
            &hull_dir.join("demo.ship"),
            r#"{"hullId":"demo","spriteName":"before"}"#,
        )
        .unwrap();
        sources::configure_persistent_index_cache(&root.outer().join("cache")).unwrap();
        io::write_utf8_no_bom(
            &hull_dir.join("ship_data.csv"),
            "name,id\n#disabled,demo\n\"#quoted\",demo\n #space,space\n",
        )
        .unwrap();

        let loaded = load_core_ship_files(&root.to_string_lossy()).unwrap();
        let table = load_core_csv_table(&root.to_string_lossy(), "data/hulls/ship_data.csv")
            .unwrap()
            .unwrap();
        assert_eq!(
            table
                .rows
                .iter()
                .map(|row| row.is_comment)
                .collect::<Vec<_>>(),
            [true, false, false]
        );
        // Loads only dirty the in-memory cache; the flush (open/close path)
        // is what lands the build on disk.
        flush_core_cache(&root.to_string_lossy()).unwrap();
        invalidate_core_cache(&root.to_string_lossy()).unwrap();
        let stored_table = load_core_csv_table(&root.to_string_lossy(), "data/hulls/ship_data.csv")
            .unwrap()
            .unwrap();
        assert_eq!(stored_table.rows[1].data["name"], "#quoted");
        assert!(!stored_table.rows[1].is_comment);
        invalidate_core_cache(&root.to_string_lossy()).unwrap();
        let restored = load_core_csv_table(&root.to_string_lossy(), "data/hulls/ship_data.csv")
            .unwrap()
            .unwrap();
        assert_eq!(
            restored
                .rows
                .iter()
                .map(|row| row.is_comment)
                .collect::<Vec<_>>(),
            [true, false, false]
        );
        io::write_utf8_no_bom(
            &hull_dir.join("demo.ship"),
            r#"{"hullId":"demo","spriteName":"after"}"#,
        )
        .unwrap();
        invalidate_core_cache(&root.to_string_lossy()).unwrap();
        let changed = load_core_ship_files(&root.to_string_lossy()).unwrap();

        assert_eq!(loaded["demo"].data["spriteName"], "before");
        assert_eq!(changed["demo"].data["spriteName"], "after");
        root.close().unwrap();
    }

    #[test]
    fn core_composition_reads_once_across_calls_threads_and_invalidation() {
        let work = project_workspace("composition_read_counts");
        let path = work.join("starsector-core/data/config/settings.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{sample:1}").unwrap();
        let path = path.canonicalize().unwrap();
        let root = work.to_string_lossy().into_owned();
        for _ in 0..2 {
            CoreJsonLayers::new(&root)
                .unwrap()
                .read("data/config/settings.json")
                .unwrap();
        }
        assert_eq!(work_counts::count("read", &path), 1);
        thread::scope(|scope| {
            let tasks = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        CoreJsonLayers::new(&root)
                            .unwrap()
                            .read("data/config/settings.json")
                            .unwrap()
                    })
                })
                .collect::<Vec<_>>();
            for task in tasks {
                task.join().unwrap();
            }
        });
        assert_eq!(work_counts::count("read", &path), 1);
        fs::write(&path, "{sample:2}").unwrap();
        invalidate_core_cache(&root).unwrap();
        let updated = CoreJsonLayers::new(&root)
            .unwrap()
            .read("data/config/settings.json")
            .unwrap()
            .unwrap();
        assert_eq!(updated.data["sample"], 2);
        assert_eq!(work_counts::count("read", &path), 2);
        work.close().unwrap();
    }
}
