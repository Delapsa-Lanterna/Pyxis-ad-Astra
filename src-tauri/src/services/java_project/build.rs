use super::inputs::{manual_classpath, source_files};
use super::process::JAVA_ENCODING;
use super::tasks::Task;
use super::{gradle, tasks, unavailable};
use crate::diagnostics;
use crate::errors::{AppError, AppResult};
use crate::io;
use crate::models::java_project::{JavaArtifact, JavaBuildResult, JavaProjectSnapshot};
use crate::models::{FileVersion, windows_path_key};
use pyxis_java_analysis::java_path;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

pub(super) fn stamp(
    snapshot: &JavaProjectSnapshot,
    libraries: &[String],
) -> AppResult<Vec<FileVersion>> {
    snapshot
        .sources
        .iter()
        .map(PathBuf::from)
        .chain(snapshot.build_files.iter().map(PathBuf::from))
        .chain(libraries.iter().map(PathBuf::from))
        .map(|path| io::file_version(&path))
        .collect()
}
pub(super) fn run(
    control: Task<'_>,
    snapshot: &JavaProjectSnapshot,
    requested: &[String],
    arguments: &[String],
    online: bool,
) -> AppResult<(JavaBuildResult, Vec<FileVersion>)> {
    control.check()?;
    let entry = control.entry;
    let started = Instant::now();
    let current_classpath = || {
        if snapshot.mode == "gradle" {
            Ok(snapshot.libraries.clone())
        } else {
            manual_classpath(&entry.session, snapshot)
        }
    };
    let classpath = current_classpath()?;
    let before = stamp(snapshot, &classpath)?;
    let files = source_files(&snapshot.sources)?;
    let id = entry
        .state
        .lock()
        .map_err(unavailable)?
        .snapshot
        .task_result
        .task_id
        .clone()
        .expect("running build owns an identity");
    let jar_bytes = classpath
        .iter()
        .map(|path| fs::metadata(path).map(|metadata| metadata.len()))
        .sum::<Result<u64, _>>()?;
    diagnostics::debug("java_project.build_inputs", || {
        json!({"sessionId":entry.session,"taskId":id,"sources":files.len(),"sourceRoots":snapshot.sources.len(),"jars":classpath.len(),"jarBytes":jar_bytes,"milliseconds":started.elapsed().as_secs_f64()*1000.}).to_string()
    });
    let directory = entry
        .file
        .parent()
        .expect("project configuration directory")
        .join(format!("build-{id}"));
    fs::create_dir_all(&directory)?;
    let log = tasks::log(entry)?;
    let result = (|| {
        let (task, paths, inputs_changed, extra_inputs) = if snapshot.mode == "gradle" {
            let task = requested
                .iter()
                .chain(arguments)
                .cloned()
                .collect::<Vec<_>>()
                .join(" ");
            tasks::stage(entry, &task)?;
            let model = gradle::run_task(control, snapshot, online, requested, arguments)?;
            (
                task,
                model.outputs,
                model.inputs_changed,
                model
                    .input_files
                    .into_iter()
                    .chain(
                        model
                            .projects
                            .into_iter()
                            .flat_map(|project| project.resources),
                    )
                    .collect::<Vec<_>>(),
            )
        } else {
            tasks::stage(entry, "javac + jar")?;
            (
                "javac + jar".into(),
                vec![manual(
                    control, snapshot, &directory, &log, &classpath, &files,
                )?],
                false,
                Vec::new(),
            )
        };
        control.check()?;
        let artifacts = paths
            .into_iter()
            .enumerate()
            .map(|(index, path)| {
                let bytes = fs::metadata(&path)?.len();
                let version = io::file_version(Path::new(&path))?;
                Ok(JavaArtifact {
                    id: format!("{id}:{index}"),
                    path,
                    bytes,
                    fingerprint: version.fingerprint.expect("existing artifact"),
                })
            })
            .collect::<AppResult<Vec<_>>>()?;
        let mut after = stamp(snapshot, &current_classpath()?)?;
        let changed = inputs_changed || before != after;
        for path in extra_inputs {
            let canonical = io::canonical_path(Path::new(&path), "Gradle input")?;
            if !snapshot
                .sources
                .iter()
                .any(|root| canonical.starts_with(Path::new(root)))
                && !after
                    .iter()
                    .any(|version| windows_path_key(&version.path) == windows_path_key(&path))
            {
                after.push(io::file_version(&canonical)?);
            }
        }
        Ok((
            JavaBuildResult {
                mode: snapshot.settings.build_mode,
                id,
                task,
                artifacts,
                inputs_changed: changed,
                milliseconds: started.elapsed().as_secs_f64() * 1000.,
            },
            after,
        ))
    })();
    if result.is_err() || snapshot.mode == "gradle" {
        fs::remove_dir_all(&directory)?;
    }
    result
}
pub(super) fn manual(
    control: Task<'_>,
    snapshot: &JavaProjectSnapshot,
    directory: &Path,
    log: &Path,
    classpath: &[String],
    files: &[PathBuf],
) -> AppResult<String> {
    let java = snapshot.java_path.as_ref().ok_or_else(|| {
        AppError::message(
            "java_project.jdk",
            "手动编译需要完整 JDK。请在设置的 \"Java 分析\" 中选择 JDK 17 或更高版本的 java.exe",
        )
    })?;
    let java = java_path(&io::canonical_path(Path::new(java), "Build Java")?);
    let bin = java.parent().expect("Java bin");
    let javac = bin.join("javac.exe");
    let jar = bin.join("jar.exe");
    if !javac.is_file() || !jar.is_file() {
        return Err(AppError::message(
            "java_project.jdk",
            "找不到 javac.exe 或 jar.exe。请在设置的 \"Java 分析\" 中选择完整 JDK 的 java.exe (JDK 17 或更高版本)",
        ));
    }
    if files.is_empty() {
        return Err(AppError::message(
            "java_project.source",
            "找不到 Java 源文件，请检查工程配置中的源码目录",
        ));
    }
    let target = snapshot
        .primary_jar
        .as_ref()
        .ok_or_else(|| AppError::message("java_project.jar", "请先设置主 JAR 路径"))?;
    let primary = Path::new(&snapshot.mod_root).join(target);
    let classes = directory.join("classes");
    fs::create_dir(&classes)?;
    // JDK 17 on Windows can lose characters before parsing even the @file name.
    // Keep launcher arguments ASCII and let javac read every input path as UTF-8.
    let arguments = directory.join("sources.args");
    let mut inputs = format!(
        "-classpath \"{}\"\n",
        classpath.join(";").replace('\\', "/")
    );
    for path in files {
        inputs.push_str(&format!(
            "\"{}\"\n",
            io::forward_slash_path(&java_path(path))
        ));
    }
    io::write_utf8_no_bom(&arguments, &inputs)?;
    tasks::run_process(
        control,
        Command::new(&javac)
            .current_dir(directory)
            .args(JAVA_ENCODING.map(|option| format!("-J{option}")))
            .args([
                "--release",
                &snapshot.target,
                "-encoding",
                "UTF-8",
                "-proc:none",
                "-implicit:none",
                "-d",
                "classes",
                "@sources.args",
            ]),
        log,
    )?;
    let output = directory.join(primary.file_name().expect("JAR filename"));
    tasks::run_process(
        control,
        Command::new(&jar)
            .current_dir(directory)
            .args(JAVA_ENCODING.map(|option| format!("-J{option}")))
            .args(["--create", "--file", "artifact.tmp", "-C", "classes", "."]),
        log,
    )?;
    fs::rename(directory.join("artifact.tmp"), &output)?;
    fs::remove_dir_all(classes)?;
    fs::remove_file(arguments)?;
    Ok(io::forward_slash_path(&output))
}
