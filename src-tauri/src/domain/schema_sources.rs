#[cfg(test)]
use crate::test_support::work_counts;
use serde::Deserialize;
use std::collections::BTreeMap;
#[cfg(test)]
use std::path::Path;
use std::sync::LazyLock;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigFieldSource<'a> {
    pub path: &'a str,
    pub section: Option<&'a str>,
}

/// Browser and native lookups share the same path and optional object section.
pub static CONFIG_FIELD_SOURCES: LazyLock<BTreeMap<&str, ConfigFieldSource<'static>>> =
    LazyLock::new(|| {
        #[cfg(test)]
        work_counts::record("asset-parse", Path::new("config-field-sources"));
        serde_json::from_slice(include_bytes!("../../../schemas/config-field-sources.json"))
            .expect("bundled configuration field sources")
    });

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::work_counts;
    use std::path::Path;
    use std::thread;

    #[test]
    fn field_sources_share_one_declaration_across_queries() {
        thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..2 {
                        assert_eq!(CONFIG_FIELD_SOURCES.len(), 5);
                        let design = &CONFIG_FIELD_SOURCES["config:designTypes"];
                        assert_eq!(design.path, "data/config/settings.json");
                        assert_eq!(design.section, Some("designTypeColors"));
                        assert_eq!(CONFIG_FIELD_SOURCES["config:sounds"].section, None);
                        assert!(!CONFIG_FIELD_SOURCES.contains_key("config:missing"));
                    }
                });
            }
        });
        assert_eq!(
            work_counts::count("asset-parse", Path::new("config-field-sources")),
            1
        );
    }
}
