// Drives the child web view spike on macOS. See docs/browser-tab-spike.md.
//   node child_webview_spike_macos.mjs <spike binary> <empty work folder> [checks|memory]
// WKWebView has no DevTools protocol: pages send values back to the spike's server with
// `/report`, and `spike_ping` records which web view called it.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [exe, work, mode = "checks"] = process.argv.slice(2);
if (!exe || !work) throw new Error("usage: node child_webview_spike_macos.mjs <binary> <work folder> [checks|memory]");
mkdirSync(work, { recursive: true });
const here = fileURLToPath(new URL(".", import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const say = (name, value) => console.log(`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

/** WebKit helper processes launchd started for `pid`, as "name pid" lines. */
function helpers(pid) {
  let text = "";
  try {
    text = execFileSync("launchctl", ["print", `pid/${pid}`], { encoding: "utf8" });
  } catch {
    return [];
  }
  const block = text.split(/\n\tservices = \{\n/)[1]?.split(/\n\t\}/)[0] ?? "";
  return block
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cells) => /^\d+$/.test(cells[0]) && cells[0] !== "0" && cells.at(-1).startsWith("com.apple.WebKit."))
    .map((cells) => `${cells.at(-1).replace("com.apple.WebKit.", "")} ${cells[0]}`)
    .sort();
}

async function start(name) {
  const data = resolve(work, name);
  rmSync(data, { recursive: true, force: true });
  const app = spawn(exe, [], { env: { ...process.env, SPIKE_DATA_DIR: data }, stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((done, fail) => {
    app.stdout.on("data", (chunk) => {
      const found = /PORT (\d+)/.exec(chunk);
      if (found) done(Number(found[1]));
    });
    app.on("exit", (code) => fail(new Error(`spike exited with ${code}`)));
  });
  const command = async (verb, query = {}) => {
    // The spike's server decodes only %XX escapes, not "+" for a space.
    const encoded = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    const response = await fetch(`http://127.0.0.1:${port}/cmd/${verb}?${encoded}`);
    const body = await response.text();
    if (!response.ok) throw new Error(`${verb}: ${body}`);
    return body;
  };
  const add = (label, rect, extra = {}) =>
    command("add", { label, dir: "unused", url: `http://127.0.0.1:${port}/${label}`, ...rect, ...extra });
  let asked = 0;
  /** Evaluates `expression` (may be a promise) in web view `label` and returns its JSON value. */
  const ask = async (label, expression) => {
    const key = `k${++asked}`;
    const js = `(async () => { let v; try { v = await (${expression}); } catch (e) { v = 'ERROR ' + e; }
      new Image().src = 'http://127.0.0.1:${port}/report?key=${key}&value=' + encodeURIComponent(JSON.stringify(v)); })()`;
    await command("eval", { label, js });
    for (let i = 0; i < 50; i++) {
      const value = await command("report", { key });
      if (value) return JSON.parse(value);
      await sleep(100);
    }
    return "no answer within 5 s";
  };
  const stop = async () => {
    const gone = new Promise((done) => app.on("exit", done));
    await command("exit").catch(() => {});
    const timer = setTimeout(() => app.kill(), 5000);
    await gone;
    clearTimeout(timer);
  };
  return { app, port, data, command, add, ask, stop };
}

const invoke = (name, args = "{}") =>
  `window.__TAURI_INTERNALS__ ? __TAURI_INTERNALS__.invoke('${name}', ${args})` +
  `.then(v => 'ALLOWED ' + JSON.stringify(v), e => 'DENIED ' + e) : 'no IPC object'`;

async function checks() {
  const spike = await start("checks");
  const { command, add, ask } = spike;
  try {
    await sleep(2000);
    say("scale factor", await command("scale"));
    say("helpers, host only", helpers(spike.app.pid));

    const rect = { x: 200, y: 100, w: 600, h: 400 };
    say("create ms (first view, store a)", await add("a", rect, { store: "project-a" }));
    await sleep(1500);
    say("placement got", await command("getbounds", { label: "a" }));
    say("page viewport (CSS px, ratio)", await ask("a", "[innerWidth, innerHeight, devicePixelRatio]"));
    await command("winsize", { w: 1200, h: 800 });
    await sleep(500);
    say("after window resize, child", await command("getbounds", { label: "a" }));
    await command("bounds", { label: "a", x: 250, y: 120, w: 800, h: 500 });
    await sleep(500);
    say("after set_bounds 800x500", await command("getbounds", { label: "a" }));
    say("page viewport", await ask("a", "[innerWidth, innerHeight]"));
    let started = performance.now();
    for (let i = 0; i < 100; i++) await command("bounds", { label: "a", ...rect, w: 600 + i });
    say("100 set_bounds round trips ms", String(Math.round(performance.now() - started)));

    await command("bounds", { label: "a", ...rect });
    await ask("a", "document.getElementById('field').value = 'typed before hide'");
    say("before hide", await ask("a", "({ instance, ticks, state: document.visibilityState })"));
    await command("hide", { label: "a" });
    await sleep(500);
    say("hidden", await ask("a", "({ ticks, state: document.visibilityState })"));
    await sleep(3000);
    say("hidden 3 s later", await ask("a", "({ ticks, state: document.visibilityState })"));
    await command("show", { label: "a" });
    await sleep(500);
    say("after show", await ask("a", "({ instance, value: document.getElementById('field').value, state: document.visibilityState })"));
    started = performance.now();
    for (let i = 0; i < 20; i++) {
      await command("hide", { label: "a" });
      await command("show", { label: "a" });
    }
    say("20 hide+show round trips ms", String(Math.round(performance.now() - started)));

    // IPC from the child, at a remote origin and after navigating to app origins.
    say("host page (remote origin) app command", await ask("main", invoke("spike_ping")));
    say("child remote origin: IPC object", await ask("a", "typeof window.__TAURI_INTERNALS__"));
    say("child remote origin: app command", await ask("a", invoke("spike_ping")));
    // set_size is in the app's capability, so a denial comes from the origin check alone.
    const resize = (width) => invoke("plugin:window|set_size", `{ label: 'main', value: { Logical: { width: ${width}, height: 600 } } }`);
    say("child remote origin: core command", await ask("a", resize(901)));
    say("  pinged by", await command("pinged"));
    say("  window size", await command("getwinsize"));
    for (const [url, width] of [["tauri://localhost/index.html", 902], [`http://localhost:${spike.port}/dev`, 903]]) {
      say("unguarded child navigates to app origin", url.replace(String(spike.port), "<dev port>"));
      await command("navigate", { label: "a", url });
      await sleep(1500);
      // The page can no longer report over http from tauri://, so the effects are read from the app.
      await command("eval", { label: "a", js: `${invoke("spike_ping")}; ${resize(width)}` });
      await sleep(1000);
      say("  app command reached the app from", (await command("pinged")) || "nobody");
      say(`  window size (${width}x600 if the core command ran)`, await command("getwinsize"));
    }
    await command("navigate", { label: "a", url: `http://127.0.0.1:${spike.port}/a` });
    await sleep(1000);

    say("create ms (second view, store a)", await add("a2", rect, { store: "project-a" }));
    say("create ms (guarded view, store b)", await add("b", rect, { store: "project-b", guard: 1 }));
    say("create ms (view without a store id)", await add("d", rect));
    await sleep(1500);
    await command("navigate", { label: "b", url: "tauri://localhost/index.html" });
    await sleep(1000);
    say("guarded child after navigating to tauri://localhost", await ask("b", "location.href"));
    await command("navigate", { label: "b", url: `http://localhost:${spike.port}/dev` });
    await sleep(1000);
    say("guarded child after navigating to the dev URL", (await ask("b", "location.href")).replace?.(String(spike.port), "<port>"));

    await ask("a", "(document.cookie = 'spike=1; max-age=600', localStorage.spike = '1', 0)");
    const read = "({ cookie: document.cookie, storage: localStorage.spike ?? null })";
    say("storage: same store id", await ask("a2", read));
    say("storage: other store id", await ask("b", read));
    say("storage: no store id", await ask("d", read));
    say("storage: host", await ask("main", read));
    await ask("d", "(document.cookie = 'nostore=1; max-age=600', localStorage.nostore = '1', 0)");
    const readNoStore = "({ cookie: document.cookie, storage: localStorage.nostore ?? null })";
    say("set in the view without a store id, read by the host", await ask("main", readNoStore));
    say("  read by store a", await ask("a", readNoStore));
    say("helpers with four views", helpers(spike.app.pid));

    for (const label of ["a2", "b", "d", "a"]) await command("close", { label });
    await sleep(3000);
    say("webviews after close", await command("list"));
    say("helpers 3 s after close", helpers(spike.app.pid));
    await sleep(10000);
    say("helpers 13 s after close", helpers(spike.app.pid));
  } finally {
    await spike.stop();
  }
}

/** The method of docs/memory-benchmark.md: fresh instance, 30 s warm-up, 60 samples, three runs. */
async function memory() {
  const script = resolve(here, "..", "..", "scripts", "measure-memory-macos.sh");
  const states = [
    ["0 views", 0], ["1 view", 1], ["3 views", 3], ["3 views, 3 stores", 3, null, true],
    ["3 views hidden", 3, "hide"], ["3 views closed", 3, "close"],
  ];
  const results = {};
  const median = (values) => values.toSorted((x, y) => x - y)[Math.floor(values.length / 2)];
  for (let run = 1; run <= 3; run++) {
    for (const [name, count, after, separate] of states) {
      const spike = await start("memory-data");
      try {
        await sleep(3000);
        for (let i = 1; i <= count; i++) {
          await spike.add(`v${i}`, { x: 200, y: 100, w: 600, h: 400 }, { store: separate ? `project-${i}` : "project-a" });
        }
        if (after) {
          await sleep(3000);
          for (let i = 1; i <= count; i++) await spike.command(after, { label: `v${i}` });
        }
        await sleep(30000);
        const out = execFileSync("sh", [script, String(spike.app.pid), "60", "1"], { encoding: "utf8" });
        const rows = out.trim().split("\n").filter((line) => /^\d/.test(line)).map((line) => line.split(","));
        const header = out.split("\n").find((line) => line.startsWith("elapsed")).split(",");
        const column = (title) => rows.map((row) => Number(row[header.indexOf(title)]));
        const total = column("total_footprint");
        const record = {
          footprint: median(total), peak: Math.max(...total),
          app: median(column("app_footprint")), helpers: median(column("webkit_footprint")),
          rss: median(column("total_rss")), processes: median(column("webkit_processes")),
        };
        (results[name] ??= []).push(record);
        console.log(`run ${run} ${name}: ${JSON.stringify(record)}`);
      } finally {
        await spike.stop();
        await sleep(3000);
      }
    }
  }
  for (const [name, runs] of Object.entries(results)) {
    const pick = (key) => runs.map((r) => r[key]);
    const f = (values) => `${median(values).toFixed(1)} (runs ${Math.min(...values).toFixed(1)} to ${Math.max(...values).toFixed(1)})`;
    console.log(`${name}: footprint ${f(pick("footprint"))}, peak ${Math.max(...pick("peak")).toFixed(1)}, app ${f(pick("app"))}, helpers ${f(pick("helpers"))}, rss ${f(pick("rss"))}, helper processes ${median(pick("processes"))}`);
  }
}

/** Prints the requests the pages make (SPIKE_TRACE) for one load, one eval and one report. */
async function trace() {
  process.env.SPIKE_TRACE = "1";
  const spike = await start("trace");
  try {
    await sleep(2000);
    await spike.add("a", { x: 0, y: 0, w: 300, h: 300 });
    await sleep(2000);
    await spike.command("eval", { label: "a", js: `location.href = '/navigated'` });
    await sleep(1500);
    say("ask main", await spike.ask("main", "1 + 1"));
  } finally {
    await spike.stop();
  }
}

await ({ memory, trace }[mode] ?? checks)();
