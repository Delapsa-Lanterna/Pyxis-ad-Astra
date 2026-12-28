//! Send an authorized project request to its desktop session.
use super::{Capability, Failure, Runtime, VERSION, argument};
use crate::errors::AppError;
use serde_json::{Value, json};

pub(super) fn forward(
    runtime: &mut Runtime,
    tool: &Capability,
    input: &Value,
) -> Result<Value, Failure> {
    let options = &runtime.options;
    let path = options
        .project
        .as_deref()
        .ok_or_else(|| argument("--project is required"))?;
    let body = json!({"version":VERSION,"access":options.access.name(),"name":tool.name,"input":input,"delete":options.delete,"replace":options.replace});
    let response = runtime.desktop_project.request(
        path,
        body,
        tool.operation.is_recovery(),
        &runtime.cancelled,
    )?;
    if let Some(value) = response.get("result") {
        return Ok(value.clone());
    }
    if let Some(value) = response
        .get("error")
        .filter(|error| error["code"].is_string())
    {
        return Err(Failure(value.clone()));
    }
    Err(AppError::message(
        "bridge.uncertain",
        "Invalid desktop response. Check the files before submitting another write.",
    )
    .into())
}

#[cfg(test)]
mod tests {
    use crate::external::{Options, Runtime, capabilities, execute};
    use crate::io;
    use crate::test_support::TestWorkspace;
    use serde_json::json;
    use std::fs;
    use std::sync::mpsc;

    #[test]
    fn a_desktop_grant_follows_reopened_editors_but_never_a_replacement_project() {
        let work = TestWorkspace::new("desktop_grant");
        let root = work.join("测试 Mod");
        let moved = work.join("moved");
        let replaced = work.join("replaced");
        let create = || {
            fs::create_dir(&root).unwrap();
            fs::write(root.join("mod_info.json"), r#"{"id":"same"}"#).unwrap();
        };
        let launch = || {
            Runtime::new(
                Options {
                    desktop: true,
                    project: Some(root.to_string_lossy().into_owned()),
                    ..Options::default()
                },
                true,
            )
        };
        let (sent, received) = mpsc::channel();
        let listen = |marker: &'static str| {
            let owner = io::try_claim_project(&root).unwrap().unwrap();
            let sent = sent.clone();
            io::start_project_bridge(&owner, move |_, request, _| {
                sent.send((marker, request)).unwrap();
                json!({"result":{"marker":marker}})
            })
            .unwrap()
        };
        create();
        let mut runtime = launch();
        let inspect = capabilities(&runtime.options, true)
            .into_iter()
            .find(|tool| tool.name == "project_inspect")
            .unwrap();
        let read =
            |runtime: &mut Runtime| execute(runtime, &inspect, &json!({})).map_err(|error| error.0);
        let first = listen("first");
        assert_eq!(read(&mut runtime).unwrap()["marker"], "first");
        assert_eq!(received.try_recv().unwrap().0, "first");
        drop(first);
        assert_eq!(read(&mut runtime).unwrap_err()["code"], "bridge.not_open");
        let reopened = listen("reopened");
        assert_eq!(read(&mut runtime).unwrap()["marker"], "reopened");
        assert_eq!(received.try_recv().unwrap().0, "reopened");
        drop(reopened);
        fs::rename(&root, &moved).unwrap();
        create();
        let successor = listen("replacement");
        assert_eq!(
            read(&mut runtime).unwrap_err()["code"],
            "session.root_changed"
        );
        assert!(received.try_recv().is_err());
        assert_eq!(read(&mut launch()).unwrap()["marker"], "replacement");
        assert_eq!(received.try_recv().unwrap().0, "replacement");
        drop(successor);
        fs::rename(&root, &replaced).unwrap();
        fs::rename(&moved, &root).unwrap();
        let restored = listen("restored");
        assert_eq!(
            read(&mut runtime).unwrap_err()["code"],
            "session.root_changed"
        );
        assert!(received.try_recv().is_err());
        drop(restored);
        work.close().unwrap();
    }
}
