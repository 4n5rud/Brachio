// Drives the child web view spike (Windows). See docs/browser-tab-spike.md.
//   node child_webview_spike.mjs <spike exe> <empty work folder> [checks|memory]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [exe, work, mode = "checks"] = process.argv.slice(2);
if (!exe || !work) throw new Error("usage: node child_webview_spike.mjs <exe> <work folder> [checks|memory]");
mkdirSync(work, { recursive: true });
const here = fileURLToPath(new URL(".", import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const powershell = (script, args) =>
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args], { encoding: "utf8" }).trim();
const probe = (...args) => powershell(join(here, "child_webview_spike.ps1"), args);

async function start(name, hostCdp) {
  const data = resolve(work, name);
  rmSync(data, { recursive: true, force: true });
  const env = { ...process.env, SPIKE_DATA_DIR: data };
  if (hostCdp) env.SPIKE_HOST_CDP = String(hostCdp);
  const app = spawn(exe, [], { env, stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((done, fail) => {
    app.stdout.on("data", (chunk) => {
      const found = /PORT (\d+)/.exec(chunk);
      if (found) done(Number(found[1]));
    });
    app.on("exit", (code) => fail(new Error(`spike exited with ${code}`)));
  });
  const command = async (verb, query = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/cmd/${verb}?${new URLSearchParams(query)}`);
    const body = await response.text();
    if (!response.ok) throw new Error(`${verb}: ${body}`);
    return body;
  };
  const add = (label, dir, rect, extra = {}) =>
    command("add", { label, dir, url: `http://127.0.0.1:${port}/${label}`, ...rect, ...extra });
  const stop = async () => {
    const gone = new Promise((done) => app.on("exit", done));
    await command("exit").catch(() => {});
    const timer = setTimeout(() => app.kill(), 5000);
    await gone;
    clearTimeout(timer);
  };
  return { app, port, data, command, add, stop };
}

/** A DevTools protocol session with the page whose URL contains `match`. */
async function page(cdp, match) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const targets = await fetch(`http://127.0.0.1:${cdp}/json/list`).then((r) => r.json()).catch(() => []);
    const target = targets.find((t) => t.type === "page" && t.url.includes(match));
    if (target) {
      const socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((done) => (socket.onopen = done));
      const waiting = new Map();
      let id = 0;
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        waiting.get(message.id)?.(message);
      };
      const send = (method, params = {}) =>
        new Promise((done) => {
          waiting.set(++id, done);
          socket.send(JSON.stringify({ id, method, params }));
        });
      const js = async (expression) => {
        const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        return reply.result?.result?.value ?? reply.result?.exceptionDetails?.exception?.description;
      };
      return { send, js, close: () => socket.close() };
    }
    await sleep(100);
  }
  throw new Error(`no page matching ${match} on port ${cdp}`);
}

const invoke = (name, args = "{}") =>
  `window.__TAURI_INTERNALS__ ? __TAURI_INTERNALS__.invoke('${name}', ${args})` +
  `.then(v => 'ALLOWED ' + JSON.stringify(v), e => 'DENIED ' + e) : 'no IPC object'`;

async function checks() {
  const [hostCdp, cdpA, cdpB] = [9333, 9334, 9335];
  const log = join(work, "foreground.txt");
  const watcher = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    join(here, "child_webview_spike.ps1"), "-Mode", "watch", "-LogPath", log],
    { stdio: "ignore" });
  await sleep(4000);
  const spike = await start("checks", hostCdp);
  const say = (name, value) => console.log(`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const children = () => probe("-Mode", "windows", "-TargetId", String(spike.app.pid));
  const capture = (name) => probe("-Mode", "capture", "-TargetId", String(spike.app.pid), "-LogPath", resolve(work, `${name}.png`));
  try {
    await sleep(3000);
    const scale = Number(await spike.command("scale"));
    say("scale factor", String(scale));

    const rect = { x: 200, y: 100, w: 600, h: 400 };
    say("create ms (first view of a data folder)", await spike.add("a", "project-a", rect, { cdp: cdpA }));
    await sleep(2000);
    const a = await page(cdpA, "/a");
    say("placement asked (physical)", [rect.x, rect.y, rect.w, rect.h].map((n) => Math.round(n * scale)).join(","));
    say("placement got (physical)", await spike.command("getbounds", { label: "a" }));
    say("page viewport (CSS px, ratio)", await a.js("[innerWidth, innerHeight, devicePixelRatio]"));
    say("child windows, topmost first", `\n${children()}`);
    await sleep(500);
    capture("1-overlay-vs-child");

    await spike.command("winsize", { w: 1200, h: 800 });
    await sleep(800);
    say("after window resize, child unchanged", await spike.command("getbounds", { label: "a" }));
    await spike.command("bounds", { label: "a", x: 250, y: 120, w: 800, h: 500 });
    await sleep(800);
    say("after set_bounds 800x500", await spike.command("getbounds", { label: "a" }));
    say("page viewport", await a.js("[innerWidth, innerHeight]"));
    let started = performance.now();
    for (let i = 0; i < 100; i++) await spike.command("bounds", { label: "a", ...rect, w: 600 + i });
    say("100 set_bounds round trips ms", String(Math.round(performance.now() - started)));

    // Overlay rules: shrink the view clear of the overlay, then hide it.
    await spike.command("bounds", { label: "a", x: 460, y: 100, w: 340, h: 400 });
    await sleep(800);
    capture("2-child-shrunk");
    await spike.command("bounds", { label: "a", ...rect });
    await a.js("document.getElementById('field').value = 'typed before hide'");
    const before = await a.js("({ instance, ticks, state: document.visibilityState })");
    await spike.command("hide", { label: "a" });
    await sleep(500);
    capture("3-child-hidden");
    const hidden = await a.js("({ ticks, state: document.visibilityState })");
    await sleep(3000);
    const later = await a.js("({ ticks, state: document.visibilityState })");
    await spike.command("show", { label: "a" });
    await sleep(500);
    say("before hide", before);
    say("hidden, then 3 s later", [hidden, later]);
    say("after show", await a.js("({ instance, value: document.getElementById('field').value, state: document.visibilityState })"));
    started = performance.now();
    for (let i = 0; i < 20; i++) {
      await spike.command("hide", { label: "a" });
      await spike.command("show", { label: "a" });
    }
    say("20 hide+show round trips ms", String(Math.round(performance.now() - started)));

    // Keys injected through the DevTools protocol; real keyboard focus is not exercised.
    const host = await page(hostCdp, "/host");
    await a.js("document.getElementById('field').focus(); 0");
    for (const [key, code, modifiers] of [["x", 88, 0], ["k", 75, 2]]) {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await a.send("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode: code, modifiers });
      }
    }
    say("keys seen by child", await a.js("keys"));
    say("keys seen by host page", await host.js("keys"));

    // IPC and data separation.
    say("host page (remote origin) app command", await host.js(invoke("spike_ping")));
    say("child remote origin: IPC object", await a.js("typeof window.__TAURI_INTERNALS__"));
    say("child remote origin: app command", await a.js(invoke("spike_ping")));
    say("child remote origin: core command", await a.js(invoke("plugin:window|scale_factor", "{ label: 'main' }")));
    const navigate = async (session, url) => {
      await session.send("Page.navigate", { url });
      await sleep(1500);
      say("  now at", await session.js("location.href"));
    };
    for (const url of ["http://tauri.localhost/index.html", `http://localhost:${spike.port}/dev`]) {
      say("unguarded child navigates to app origin", url.replace(String(spike.port), "<dev port>"));
      await navigate(a, url);
      say("  app command", await a.js(invoke("spike_ping")));
      say("  core command", await a.js(invoke("plugin:window|scale_factor", "{ label: 'main' }")));
    }
    await a.send("Page.navigate", { url: `http://127.0.0.1:${spike.port}/a` });
    await sleep(1000);

    say("create ms (second view, same data folder)", await spike.add("a2", "project-a", rect, { cdp: cdpA }));
    say("create ms (guarded view, new data folder)", await spike.add("b", "project-b", rect, { cdp: cdpB, guard: 1 }));
    await sleep(2000);
    const b = await page(cdpB, "/b");
    say("guarded child tries app origin", "http://tauri.localhost/index.html");
    await navigate(b, "http://tauri.localhost/index.html");
    const a2 = await page(cdpA, "/a2");
    for (const session of [a, a2, b, host]) await session.js("location.hostname");
    // Same origin for all, so only the data folder can separate them.
    const origin = `http://127.0.0.1:${spike.port}`;
    await a.js("document.cookie = 'spike=1; max-age=600'; localStorage.spike = '1'; 0");
    const read = "({ cookie: document.cookie, storage: localStorage.spike ?? null })";
    say(`storage at ${origin.replace(String(spike.port), "<port>")}: same folder`, await a2.js(read));
    say("storage: other project folder", await b.js(read));
    say("storage: host folder", await host.js(read));
    say("data folders", readdirSync(spike.data));
    say("child windows with three views, topmost first", `\n${children()}`);

    for (const session of [a, a2, b]) session.close();
    for (const label of ["a2", "b", "a"]) await spike.command("close", { label });
    await sleep(3000);
    say("webviews after close", await spike.command("list"));
    say("child windows after close", `\n${children()}`);
    for (const [name, cdp] of [["project-a", cdpA], ["project-b", cdpB]]) {
      say(`${name} browser still answering`, await fetch(`http://127.0.0.1:${cdp}/json/version`).then(() => "yes", () => "no"));
    }
    try {
      rmSync(join(spike.data, "project-b"), { recursive: true });
      say("delete project-b data folder while the app runs", "ok");
    } catch (error) {
      say("delete project-b data folder while the app runs", error.code);
    }
    host.close();
  } finally {
    say("foreground watch", readFileSync(log, "utf8").trim());
    await spike.stop();
    watcher.kill();
  }
}

/** The method of docs/memory-benchmark.md: fresh instance, 30 s warm-up, 60 s capture, three runs. */
async function memory() {
  const script = resolve(here, "..", "..", "scripts", "measure-memory.ps1");
  const states = [["0 views", 0], ["1 view", 1], ["3 views", 3], ["3 views hidden", 3, "hide"], ["3 views closed", 3, "close"]];
  const medians = {};
  const median = (values) => values.toSorted((x, y) => x - y)[Math.floor(values.length / 2)];
  for (let run = 1; run <= 3; run++) {
    for (const [name, count, after] of states) {
      const spike = await start("memory-data");
      try {
        await sleep(3000);
        for (let i = 1; i <= count; i++) await spike.add(`v${i}`, "project-a", { x: 200, y: 100, w: 600, h: 400 });
        if (after) {
          await sleep(3000);
          for (let i = 1; i <= count; i++) await spike.command(after, { label: `v${i}` });
        }
        await sleep(30000);
        const out = resolve(work, `memory-${run}-${name.replaceAll(" ", "-")}`);
        rmSync(out, { recursive: true, force: true });
        powershell(script, ["-AppPid", String(spike.app.pid), "-DurationSeconds", "60", "-IntervalSeconds", "1", "-OutputDirectory", out]);
        const [header, ...rows] = readFileSync(join(out, "samples.csv"), "utf8").trim().split(/\r?\n/)
          .map((line) => line.split(",").map((cell) => cell.replaceAll('"', "")));
        const column = (title) => rows.map((row) => Number(row[header.indexOf(title)]));
        const mib = median(column("TotalPrivateBytes")) / 1048576;
        const peak = Math.max(...column("TotalPrivateBytes")) / 1048576;
        (medians[name] ??= []).push(mib);
        const incomplete = rows.filter((row) => row[header.indexOf("ExpectedProcesses")] !== row[header.indexOf("MeasuredProcesses")]).length;
        console.log(`run ${run} ${name}: median ${mib.toFixed(1)} MiB, peak ${peak.toFixed(1)}, processes ${median(column("MeasuredProcesses"))}, incomplete samples ${incomplete}`);
      } finally {
        await spike.stop();
        await sleep(2000);
      }
    }
  }
  for (const [name, values] of Object.entries(medians)) {
    console.log(`${name}: ${median(values).toFixed(1)} MiB (runs ${Math.min(...values).toFixed(1)} to ${Math.max(...values).toFixed(1)})`);
  }
}

await (mode === "memory" ? memory() : checks());
