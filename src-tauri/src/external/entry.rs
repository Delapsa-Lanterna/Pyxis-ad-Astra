//! Select the process mode and bind adapters to the shared runtime.
use super::{Failure, Options, Runtime, VERSION, argument, cli, mcp, output};
use crate::errors::{AppError, AppResult};
use serde_json::json;
use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

#[cfg(windows)]
mod desktop;
#[cfg(windows)]
pub(crate) use desktop::desktop_request;

fn start(protocol: &str) -> Result<(), Failure> {
    let args = env::args_os()
        .skip(2)
        .map(|s| {
            s.into_string()
                .map_err(|_| argument("Invalid Unicode argument"))
        })
        .collect::<AppResult<Vec<_>>>()?;
    let options = Options::parse(args.into_iter())?;
    let persistent = protocol == "mcp";
    if options.version {
        let mut out = io::stdout().lock();
        return if options.json {
            output::send(
                &mut out,
                &json!({"name":"pyxis-ad-astra","version":VERSION}),
                false,
            )
        } else {
            output::text(&mut out, &format!("pyxis-ad-astra {VERSION}"))
        };
    }
    let mut runtime = Runtime::new(options, persistent);
    let outcome = if persistent {
        mcp::run(&mut runtime)
    } else {
        cli::run(&mut runtime)
    };
    let release = runtime.close();
    if let Err(error) = outcome {
        release
            .map_err(|cleanup| AppError::context(format!("{error}; release failed"), cleanup))?;
        return Err(error);
    }
    release.map_err(Failure::from)
}

/// Select the external mode before any single-instance plugin, window or application state exists.
pub(crate) fn dispatch() -> Option<ExitCode> {
    let mode = env::args_os().nth(1)?;
    let protocol = mode.to_str()?;
    if !matches!(protocol, "cli" | "mcp") {
        return None;
    }
    #[cfg(windows)]
    cli::connect_console(protocol == "cli");
    Some(match start(protocol) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(io::stderr().lock(), "{}", json!(error));
            ExitCode::from(match error.0["code"].as_str().unwrap_or_default() {
                "external.arguments" | "external.plan_too_large" => 2,
                "external.denied" => 3,
                "project.busy" => 4,
                _ => 1,
            })
        }
    })
}
