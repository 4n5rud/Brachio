//! Throwaway spike for #564: can a native child web view live inside a task tab?
//!
//! Run: `cargo run -p brachio-app --example child_webview_spike --features webview-spike`
//! The window is created unfocused and far off-screen so it never takes the desktop.
#![allow(missing_docs, clippy::print_stdout, clippy::unwrap_used)]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use sysinfo::{Pid, ProcessesToUpdate, System};
use tauri::webview::WebviewBuilder;
use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

type Events = Arc<Mutex<Vec<(Instant, String, String, String)>>>;

const PAGE: &str = r#"<!doctype html><title>child</title><body style="background:#246">child
<script>
const id = Math.random().toString(36).slice(2);
const rep = (k, v) => fetch('/r?k=' + k + '&id=' + id + '&v=' + encodeURIComponent(v), { mode: 'no-cors' });
rep('loaded', location.href);
addEventListener('focus', () => rep('focus', '1'));
addEventListener('blur', () => rep('blur', '1'));
document.addEventListener('visibilitychange', () => rep('vis', document.visibilityState));
setInterval(() => rep('tick', document.visibilityState + ',' + document.hasFocus() + ',' + innerWidth + 'x' + innerHeight), 400);
rep('ipc-global', typeof window.__TAURI_INTERNALS__);
try {
  window.__TAURI_INTERNALS__.invoke('plugin:webview|webview_close', { label: 'main' })
    .then(r => rep('ipc-call', 'ALLOWED ' + JSON.stringify(r)), e => rep('ipc-call', 'DENIED ' + e));
} catch (e) { rep('ipc-call', 'THROW ' + e); }
</script>"#;

fn serve(events: Events) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let events = events.clone();
            thread::spawn(move || {
                let mut stream = stream;
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let body = if let Some(q) = path.strip_prefix("/r?") {
                    let mut m: HashMap<&str, &str> = HashMap::new();
                    for kv in q.split('&') {
                        if let Some((k, v)) = kv.split_once('=') {
                            m.insert(k, v);
                        }
                    }
                    events.lock().unwrap().push((
                        Instant::now(),
                        m.get("k").unwrap_or(&"").to_string(),
                        m.get("id").unwrap_or(&"").to_string(),
                        m.get("v").unwrap_or(&"").to_string(),
                    ));
                    String::new()
                } else {
                    PAGE.to_string()
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    port
}

fn memory(label: &str) -> u64 {
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let me = Pid::from_u32(std::process::id());
    let mut owned = vec![me];
    loop {
        let before = owned.len();
        for (pid, p) in sys.processes() {
            if let Some(parent) = p.parent() {
                if owned.contains(&parent) && !owned.contains(pid) {
                    owned.push(*pid);
                }
            }
        }
        if owned.len() == before {
            break;
        }
    }
    let mut total = 0;
    let mut by_name: HashMap<String, (usize, u64)> = HashMap::new();
    for pid in &owned {
        if let Some(p) = sys.process(*pid) {
            total += p.memory();
            let e = by_name
                .entry(p.name().to_string_lossy().to_string())
                .or_default();
            e.0 += 1;
            e.1 += p.memory();
        }
    }
    let mut names: Vec<_> = by_name.into_iter().collect();
    names.sort();
    let detail: Vec<String> = names
        .iter()
        .map(|(n, (c, m))| format!("{n}x{c}={}MB", m / 1_048_576))
        .collect();
    println!(
        "MEM {label}: total {} MB, {} processes [{}]",
        total / 1_048_576,
        owned.len(),
        detail.join(", ")
    );
    total
}

fn count(events: &Events, kind: &str, since: usize) -> usize {
    let all = events.lock().unwrap();
    all[since.min(all.len())..]
        .iter()
        .filter(|e| e.1 == kind)
        .count()
}

fn last(events: &Events, kind: &str) -> String {
    events
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e.1 == kind)
        .map(|e| e.3.clone())
        .unwrap_or_else(|| "<none>".into())
}

fn len(events: &Events) -> usize {
    events.lock().unwrap().len()
}

fn pause(ms: u64) {
    thread::sleep(Duration::from_millis(ms));
}

fn main() {
    let events: Events = Arc::default();
    let port = serve(events.clone());
    let url = format!("http://127.0.0.1:{port}/page");
    let data_root = std::env::temp_dir().join("brachio-webview-spike");
    let _ = std::fs::remove_dir_all(&data_root);

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default().build(context).unwrap();
    let handle = app.handle().clone();

    thread::spawn(move || {
        let win = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("index.html".into()))
            .inner_size(1000.0, 700.0)
            .position(-32000.0, -32000.0)
            .focused(false)
            .build()
            .unwrap();
        pause(3000);
        let scale = win.scale_factor().unwrap();
        println!("INFO scale factor {scale}");
        let base = memory("host only");

        // 1. placement and bounds
        let window = win.as_ref().window();
        let child = window
            .add_child(
                WebviewBuilder::new("browser-1", WebviewUrl::External(url.parse().unwrap()))
                    .data_directory(data_root.join("a")),
                LogicalPosition::new(200.0, 100.0),
                LogicalSize::new(600.0, 400.0),
            )
            .unwrap();
        pause(3000);
        let b = child.bounds().unwrap();
        let (p, s) = (
            b.position.to_physical::<i32>(scale),
            b.size.to_physical::<u32>(scale),
        );
        println!(
            "RESULT placement: asked logical (200,100) 600x400 -> got physical ({},{}) {}x{} (expect {},{} {}x{})",
            p.x,
            p.y,
            s.width,
            s.height,
            (200.0 * scale) as i32,
            (100.0 * scale) as i32,
            (600.0 * scale) as u32,
            (400.0 * scale) as u32
        );
        println!(
            "RESULT page: loaded={} tick={}",
            last(&events, "loaded"),
            last(&events, "tick")
        );
        println!(
            "RESULT ipc: __TAURI_INTERNALS__ is {}; invoke of a core command -> {}",
            last(&events, "ipc-global"),
            last(&events, "ipc-call")
        );
        println!(
            "RESULT data dir: {} (exists={})",
            data_root.join("a").display(),
            data_root.join("a").exists()
        );
        let one = memory("host + 1 child (own data dir)");

        // 2. resize: window and child bounds
        let _ = win.set_size(LogicalSize::new(1200.0, 800.0));
        pause(500);
        let _ = child.set_bounds(tauri::Rect {
            position: LogicalPosition::new(250.0, 120.0).into(),
            size: LogicalSize::new(800.0, 500.0).into(),
        });
        pause(1200);
        let b = child.bounds().unwrap();
        let s = b.size.to_physical::<u32>(scale);
        println!(
            "RESULT resize: child now {}x{} physical (expect {}x{}); page inner size {}",
            s.width,
            s.height,
            (800.0 * scale) as u32,
            (500.0 * scale) as u32,
            last(&events, "tick")
        );

        // 3. hide / show without reload
        let id_before = events
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.1 == "loaded")
            .map(|e| e.2.clone())
            .unwrap();
        let mark = len(&events);
        child.hide().unwrap();
        pause(2000);
        let ticks_hidden = count(&events, "tick", mark);
        let vis_hidden = last(&events, "vis");
        let mem_hidden = memory("child hidden");
        let mark2 = len(&events);
        child.show().unwrap();
        pause(2000);
        let ticks_shown = count(&events, "tick", mark2);
        let loads = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.1 == "loaded")
            .count();
        let id_after = events
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|e| e.1 == "tick")
            .map(|e| e.2.clone())
            .unwrap_or_default();
        println!(
            "RESULT hide/show: ticks while hidden {ticks_hidden}, after show {ticks_shown}; last visibility event '{vis_hidden}'; page loads total {loads}; same page instance after show: {}; hidden mem {} MB vs shown {} MB",
            id_before == id_after,
            mem_hidden / 1_048_576,
            one / 1_048_576
        );

        let t = Instant::now();
        for i in 0..100 {
            let w = 700.0 + f64::from(i);
            let _ = child.set_bounds(tauri::Rect {
                position: LogicalPosition::new(250.0, 120.0).into(),
                size: LogicalSize::new(w, 500.0).into(),
            });
        }
        let bounds_ms = t.elapsed().as_millis();
        let t = Instant::now();
        for _ in 0..20 {
            child.hide().unwrap();
            child.show().unwrap();
        }
        let toggle_ms = t.elapsed().as_millis();
        println!("RESULT timing: 100 set_bounds calls {bounds_ms} ms; 20 hide+show round trips {toggle_ms} ms");

        // 4. focus in and out
        let mark = len(&events);
        let _ = child.set_focus();
        pause(1000);
        let f_in = count(&events, "focus", mark);
        let tick_in = last(&events, "tick");
        let _ = win.as_ref().set_focus();
        pause(1000);
        let f_out = count(&events, "blur", mark);
        println!(
            "RESULT focus: after child.set_focus -> focus events {f_in}, tick '{tick_in}'; after host.set_focus -> blur events {f_out}"
        );

        // 5. memory per extra view: same data dir vs separate data dir
        let c2 = window
            .add_child(
                WebviewBuilder::new("browser-2", WebviewUrl::External(url.parse().unwrap()))
                    .data_directory(data_root.join("a")),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(300.0, 300.0),
            )
            .unwrap();
        pause(3000);
        let two_shared = memory("host + 2 children (shared data dir)");
        let c3 = window
            .add_child(
                WebviewBuilder::new("browser-3", WebviewUrl::External(url.parse().unwrap()))
                    .data_directory(data_root.join("b")),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(300.0, 300.0),
            )
            .unwrap();
        pause(4000);
        let three = memory("host + 3 children (third has its own data dir)");
        println!(
            "RESULT memory: host {} MB; +1 child {} MB; +2nd (same data dir) {} MB; +3rd (separate data dir) {} MB",
            base / 1_048_576,
            (one - base.min(one)) / 1_048_576,
            (two_shared - one.min(two_shared)) / 1_048_576,
            (three - two_shared.min(three)) / 1_048_576
        );

        let t = Instant::now();
        let loads_before = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.1 == "loaded")
            .count();
        let c4 = window
            .add_child(
                WebviewBuilder::new("browser-4", WebviewUrl::External(url.parse().unwrap()))
                    .data_directory(data_root.join("a")),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(300.0, 300.0),
            )
            .unwrap();
        while events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.1 == "loaded")
            .count()
            == loads_before
            && t.elapsed() < Duration::from_secs(20)
        {
            pause(20);
        }
        println!(
            "RESULT recreate: new child on an already-running data dir shows its page after {} ms",
            t.elapsed().as_millis()
        );
        let _ = c4.close();

        // 6. close releases the view
        let _ = c3.close();
        pause(3000);
        let after3 = memory("after closing the separate-data-dir child");
        let _ = c2.close();
        let _ = child.close();
        pause(3000);
        let after_all = memory("after closing all children");
        println!(
            "RESULT close: webviews left {:?}; mem after closing 3rd {} MB, after all {} MB (host-only was {} MB)",
            handle.webviews().keys().collect::<Vec<_>>(),
            after3 / 1_048_576,
            after_all / 1_048_576,
            base / 1_048_576
        );
        println!(
            "RESULT data dir contents after run: a={:?} b={:?}",
            std::fs::read_dir(data_root.join("a")).map(|d| d.count()),
            std::fs::read_dir(data_root.join("b")).map(|d| d.count())
        );
        handle.exit(0);
    });

    app.run(|_, _| {});
}
