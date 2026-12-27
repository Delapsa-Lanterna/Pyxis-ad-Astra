use super::{
    Capability, ENVIRONMENT, Failure, MAX_REQUEST, Runtime, VERSION, argument, capabilities,
    execute, output,
};
use crate::errors::AppResult;
use serde_json::{Value, json};
use std::io::{self, Read};
#[cfg(windows)]
use windows_sys::Win32::System::Console::{
    ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
};

#[cfg(windows)]
pub(super) fn connect_console(interactive: bool) {
    // A GUI-subsystem executable has no console by default. Preserve every pipe supplied by the harness.
    if interactive
        && unsafe {
            GetStdHandle(STD_OUTPUT_HANDLE).is_null() && GetStdHandle(STD_ERROR_HANDLE).is_null()
        }
    {
        unsafe {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

fn arguments(runtime: &Runtime) -> AppResult<Value> {
    let options = &runtime.options;
    let bytes = if options.stdin {
        let mut body = Vec::new();
        io::stdin()
            .lock()
            .take(MAX_REQUEST + 1)
            .read_to_end(&mut body)?;
        body
    } else if let Some(body) = &options.input {
        body.as_bytes().to_vec()
    } else {
        return Ok(json!({}));
    };
    if bytes.len() as u64 > MAX_REQUEST {
        return Err(argument("Input exceeds 8 MiB"));
    }
    serde_json::from_slice(&bytes).map_err(|e| argument(format!("Invalid UTF-8 JSON input: {e}")))
}

fn describe(tool: &Capability) -> Value {
    json!({"name":tool.name,"command":tool.command(),"description":tool.description,"access":tool.access.name(),"inputSchema":tool.schema})
}

pub(super) fn run(runtime: &mut Runtime) -> Result<(), Failure> {
    let tools = capabilities(&runtime.options, runtime.persistent);
    let route = runtime.options.words.join(" ");
    let mut out = io::stdout().lock();
    if route.is_empty() && runtime.options.help {
        if runtime.options.json {
            let catalog = json!({"version":VERSION,"access":runtime.options.access.name(),
                "context":if runtime.options.desktop{"desktop"}else{"standalone"},
                "tools":tools.iter().map(describe).collect::<Vec<_>>()});
            return output::send(&mut out, &catalog, false);
        }
        let mut help = format!(
            "pyxis-ad-astra.exe cli <command> --project DIR [--json] [--stdin | --input JSON]\n{ENVIRONMENT}\n  --json              Compact machine-readable result\n  --stdin             One UTF-8 JSON argument object (up to 8 MiB)\n  --input JSON        Inline argument object\n  --help              Show commands or the selected command's argument schema\n  --version           Show the program version\n\nCommands:"
        );
        for tool in tools {
            help.push_str(&format!("\n  {:22} {}", tool.command(), tool.description));
        }
        help.push_str("\n\nCheck each tool's schema before use. Only listed commands can validate or change files.");
        return output::text(&mut out, &help);
    }
    let tool = tools
        .iter()
        .find(|tool| tool.command() == route)
        .ok_or_else(|| {
            argument(format!(
                "Unknown or unavailable command '{route}'. See cli --help"
            ))
        })?;
    if runtime.options.help {
        if runtime.options.json {
            return output::send(&mut out, &describe(tool), false);
        }
        return output::text(
            &mut out,
            &format!(
                "{}\n{}",
                tool.description,
                serde_json::to_string_pretty(&tool.schema)?
            ),
        );
    }
    let input = arguments(runtime)?;
    let result = execute(runtime, tool, &input)?;
    output::send(&mut out, &result, !runtime.options.json)
}
