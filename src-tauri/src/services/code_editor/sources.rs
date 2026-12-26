use crate::errors::{AppError, AppResult};
use crate::io::{self, FsRootBoundary};
use crate::models::code_editor::{CodeEditorSource, CodeEditorSources, CodeFileRoot};
use crate::models::{ProjectManifest, WindowIdentity, windows_path_key};
use crate::services::{java_project, project};
use std::path::Path;

pub(super) fn owner_session(identity: WindowIdentity) -> AppResult<String> {
    let WindowIdentity::CodeEditor {
        session_id,
        mod_root,
    } = identity
    else {
        return Err(AppError::message(
            "code_editor.window_identity",
            "Code editor window required",
        ));
    };
    project::ensure_project_session_mod_root(&session_id, &mod_root)?;
    Ok(session_id)
}

pub(super) fn core_boundary(manifest: &ProjectManifest) -> AppResult<Option<FsRootBoundary>> {
    if !manifest.core_available {
        return Ok(None);
    }
    let root = project::core_dir(
        manifest
            .starsector_root
            .as_deref()
            .expect("available Core root"),
    )?;
    Ok(Some(FsRootBoundary::new(&root, "Core")?))
}

pub fn sources(identity: WindowIdentity) -> AppResult<CodeEditorSources> {
    let session_id = owner_session(identity)?;
    let references = project::reference_sources()?;
    let precedes = references.preceding_filter(&session_id);
    let mut sessions = vec![session_id.clone()];
    sessions.extend(
        references
            .sources
            .into_iter()
            .map(|source| source.session_id)
            .filter(|id| id != &session_id),
    );
    let mut result = CodeEditorSources {
        revision: references.revision,
        sources: Vec::new(),
        analysis_roots: Vec::new(),
        file_roots: Vec::new(),
        core_root: None,
        composition_roots: Vec::new(),
        tables: Vec::new(),
    };
    let mut core = None;
    for id in sessions {
        let manifest = project::current_project_manifest(&id)?;
        let boundary = FsRootBoundary::new(Path::new(&manifest.mod_root), "Code project")?;
        let roots = java_project::configured_inputs(&manifest)?.0;
        let read_only = id != session_id;
        result.analysis_roots.extend(roots.clone());
        if !read_only {
            result.tables = manifest
                .table_summaries
                .iter()
                .map(|(key, summary)| (*key, summary.path.clone()))
                .collect();
            core = core_boundary(&manifest)?;
            if let Some(root) = &core {
                let path = io::forward_slash_path(root.root());
                if windows_path_key(&path) != windows_path_key(&manifest.mod_root) {
                    result.composition_roots.push(path);
                }
            }
        } else if precedes(&id) {
            let path = io::forward_slash_path(boundary.root());
            if !result
                .composition_roots
                .iter()
                .any(|root| windows_path_key(root) == windows_path_key(&path))
            {
                result.composition_roots.push(path);
            }
        }
        let label = manifest
            .mod_info
            .as_ref()
            .and_then(|info| info.get("name"))
            .and_then(|name| name.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if boundary
                    .root()
                    .file_name()
                    .is_some_and(|name| name == "starsector-core")
                {
                    return "Core".into();
                }
                boundary
                    .root()
                    .file_name()
                    .expect("project root name")
                    .to_string_lossy()
                    .into_owned()
            });
        result.file_roots.push(CodeFileRoot {
            session_id: Some(id.clone()),
            mod_root: io::forward_slash_path(boundary.root()),
            label: label.clone(),
            read_only,
        });
        for directory in if read_only {
            roots
                .iter()
                .map(|root| -> AppResult<Option<String>> {
                    Ok(Some(
                        io::canonical_path(Path::new(root), "Reference source root")?
                            .strip_prefix(boundary.root())
                            .map(io::forward_slash_path)
                            .map_err(|error| {
                                AppError::message("code_editor.source_root", error.to_string())
                            })?,
                    ))
                })
                .collect::<AppResult<Vec<_>>>()?
        } else {
            vec![None]
        } {
            result.sources.push(CodeEditorSource {
                session_id: id.clone(),
                mod_root: io::forward_slash_path(boundary.root()),
                label: if read_only && roots.len() > 1 {
                    format!(
                        "{label} / {}",
                        directory.as_deref().expect("reference directory")
                    )
                } else {
                    label.clone()
                },
                directory,
                read_only,
            });
        }
    }
    if let Some(core) = core {
        let mod_root = io::forward_slash_path(core.root());
        result.core_root = Some(mod_root.clone());
        let key = windows_path_key(&mod_root);
        if !result
            .file_roots
            .iter()
            .any(|root| windows_path_key(&root.mod_root) == key)
        {
            result.file_roots.push(CodeFileRoot {
                session_id: None,
                mod_root,
                label: "Core".into(),
                read_only: true,
            });
        }
    }
    Ok(result)
}
