//! Throwaway spike for #564: a native child web view inside a window. Not part of the app.
//!
//! Driven by `child_webview_spike.mjs`; see `docs/browser-tab-spike.md`.
//! The window is off-screen, unfocused and not focusable, and nothing here asks for focus.
#![allow(missing_docs, clippy::print_stdout)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

type Query = HashMap<String, String>;
/// Values pages send back with `/report?key=...&value=...`; WKWebView has no DevTools protocol.
type Reports = Arc<Mutex<HashMap<String, String>>>;
type Reply = Result<String, Box<dyn std::error::Error>>;

// The red box stands for an app overlay drawn over the tab's content rect.
const HOST_PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>host</title>
<body style="margin:0;background:#fff">
<div style="position:fixed;left:150px;top:150px;width:300px;height:200px;background:#e00;z-index:9999">overlay</div>
<script>window.keys = []; addEventListener('keydown', e => keys.push(e.key));</script>"#;

const CHILD_PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>child</title>
<body style="margin:0;background:#00c;color:#fff;font:16px sans-serif"><input id="field"><p>child page</p>
<script>
window.instance = Math.random().toString(36).slice(2); window.ticks = 0; window.keys = [];
setInterval(() => ticks++, 100);
addEventListener('keydown', e => keys.push((e.ctrlKey ? 'Ctrl+' : '') + e.key));
</script>"#;

// Flags wry passes by default (custom arguments replace them), plus no occlusion
// throttling, because the window is off-screen.
const BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion";

/// Labels of the web views whose `spike_ping` reached the app, so a check can see IPC without
/// reading the page.
static PINGED: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[tauri::command]
fn spike_ping(webview: tauri::Webview) -> &'static str {
    PINGED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(webview.label().to_string());
    "pong"
}

fn browser_args(cdp: Option<&String>) -> String {
    match cdp {
        Some(port) => format!("{BROWSER_ARGS} --remote-debugging-port={port}"),
        None => BROWSER_ARGS.to_string(),
    }
}

fn number(query: &Query, key: &str) -> Result<f64, Box<dyn std::error::Error>> {
    Ok(text(query, key)?.parse()?)
}

fn text<'a>(query: &'a Query, key: &str) -> Result<&'a str, String> {
    query
        .get(key)
        .map(String::as_str)
        .ok_or(format!("missing {key}"))
}

fn child(app: &AppHandle, query: &Query) -> Result<tauri::Webview, String> {
    let label = text(query, "label")?;
    app.get_webview(label).ok_or(format!("no webview {label}"))
}

fn rect(
    query: &Query,
) -> Result<(LogicalPosition<f64>, LogicalSize<f64>), Box<dyn std::error::Error>> {
    Ok((
        LogicalPosition::new(number(query, "x")?, number(query, "y")?),
        LogicalSize::new(number(query, "w")?, number(query, "h")?),
    ))
}

fn run(app: &AppHandle, data: &Path, command: &str, query: &Query) -> Reply {
    let window = app.get_window("main").ok_or("no host window")?;
    match command {
        "add" => {
            let mut builder = WebviewBuilder::new(
                text(query, "label")?,
                WebviewUrl::External(text(query, "url")?.parse()?),
            )
            .focused(false)
            .data_directory(data.join(text(query, "dir")?))
            .additional_browser_args(&browser_args(query.get("cdp")));
            // macOS ignores the data directory; WKWebView separates storage by store identifier.
            #[cfg(target_os = "macos")]
            if let Some(store) = query.get("store") {
                builder = builder.data_store_identifier(store_id(store));
            }
            if query.contains_key("guard") {
                // The rule a browser tab needs: web schemes only, never the app's own origin.
                builder = builder.on_navigation(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.host_str().is_none_or(|h| !h.ends_with(".localhost"))
                });
            }
            let (position, size) = rect(query)?;
            let started = Instant::now();
            window.add_child(builder, position, size)?;
            return Ok(started.elapsed().as_millis().to_string());
        }
        "bounds" => {
            let (position, size) = rect(query)?;
            child(app, query)?.set_bounds(tauri::Rect {
                position: position.into(),
                size: size.into(),
            })?;
        }
        "getbounds" => {
            let scale = window.scale_factor()?;
            let bounds = child(app, query)?.bounds()?;
            let at = bounds.position.to_physical::<i32>(scale);
            let size = bounds.size.to_physical::<u32>(scale);
            return Ok(format!("{},{},{},{}", at.x, at.y, size.width, size.height));
        }
        "scale" => return Ok(window.scale_factor()?.to_string()),
        "getwinsize" => {
            let size = window
                .inner_size()?
                .to_logical::<u32>(window.scale_factor()?);
            return Ok(format!("{}x{}", size.width, size.height));
        }
        "pinged" => {
            let mut pinged = PINGED.lock().unwrap_or_else(|e| e.into_inner());
            return Ok(std::mem::take(&mut *pinged).join(","));
        }
        "winsize" => window.set_size(LogicalSize::new(number(query, "w")?, number(query, "h")?))?,
        "eval" => child(app, query)?.eval(text(query, "js")?)?,
        "navigate" => child(app, query)?.navigate(text(query, "url")?.parse()?)?,
        "hide" => child(app, query)?.hide()?,
        "show" => child(app, query)?.show()?,
        "close" => child(app, query)?.close()?,
        "list" => {
            let mut labels: Vec<String> = app.webviews().into_keys().collect();
            labels.sort();
            return Ok(labels.join(","));
        }
        "exit" => app.exit(0),
        _ => return Err(format!("unknown command {command}").into()),
    }
    Ok(String::new())
}

#[cfg(target_os = "macos")]
fn store_id(name: &str) -> [u8; 16] {
    let mut id = [0u8; 16];
    for (slot, byte) in id.iter_mut().zip(name.bytes()) {
        *slot = byte;
    }
    id
}

fn decode(value: &str) -> String {
    let mut out = Vec::new();
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hex: String = bytes.by_ref().take(2).map(char::from).collect();
            out.push(u8::from_str_radix(&hex, 16).unwrap_or(b'?'));
        } else {
            out.push(byte);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Serves the two test pages and the `/cmd/<name>?key=value` control requests.
fn serve(listener: TcpListener, app: AppHandle, data: PathBuf) {
    let reports = Reports::default();
    for mut stream in listener.incoming().flatten() {
        let app = app.clone();
        let data = data.clone();
        let reports = reports.clone();
        thread::spawn(move || {
            let mut head = String::new();
            let mut reader = BufReader::new(&stream);
            if reader.read_line(&mut head).is_err() {
                return;
            }
            let mut line = String::new();
            while reader.read_line(&mut line).is_ok_and(|n| n > 2) {
                line.clear();
            }
            let target = head.split_whitespace().nth(1).unwrap_or("/");
            if std::env::var_os("SPIKE_TRACE").is_some() {
                eprintln!("request {target}");
            }
            let (path, rest) = target.split_once('?').unwrap_or((target, ""));
            let query: Query = rest
                .split('&')
                .filter_map(|pair| pair.split_once('='))
                .map(|(k, v)| (k.to_string(), decode(v)))
                .collect();
            let (status, body) = match path.strip_prefix("/cmd/") {
                Some("report") => {
                    let mut reports = reports.lock().unwrap_or_else(|e| e.into_inner());
                    let value = query.get("key").and_then(|key| reports.remove(key));
                    ("200 OK", value.unwrap_or_default())
                }
                Some(command) => match run(&app, &data, command, &query) {
                    Ok(body) => ("200 OK", body),
                    Err(error) => ("500 Error", error.to_string()),
                },
                None if path == "/report" => {
                    if let (Some(key), Some(value)) = (query.get("key"), query.get("value")) {
                        reports
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(key.clone(), value.clone());
                    }
                    ("200 OK", String::new())
                }
                None if path == "/host" => ("200 OK", HOST_PAGE.to_string()),
                None => ("200 OK", CHILD_PAGE.to_string()),
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        });
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data = PathBuf::from(std::env::var("SPIKE_DATA_DIR")?);
    let host_cdp = std::env::var("SPIKE_HOST_CDP").ok();
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();

    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.app.windows.clear();
    config.identifier = "dev.brachio.webview-spike".into();
    // A second origin on the same server stands for the dev server of this run.
    config.build.dev_url = Some(format!("http://localhost:{port}").parse()?);

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![spike_ping])
        .setup(move |app| {
            let url = format!("http://127.0.0.1:{port}/host").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("child web view spike")
                .inner_size(1000.0, 700.0)
                .position(-32000.0, -32000.0)
                .focused(false)
                .focusable(false)
                .skip_taskbar(true)
                .data_directory(data.join("host"))
                .additional_browser_args(&browser_args(host_cdp.as_ref()))
                .build()?;
            let handle = app.handle().clone();
            thread::spawn(move || serve(listener, handle, data));
            println!("PORT {port}");
            Ok(())
        })
        .build(context)?;
    app.run(|_, _| {});
    Ok(())
}
