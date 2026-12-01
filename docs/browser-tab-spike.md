# Spike: a native child web view for the browser tab

Status: **spike only, nothing ships** (#564). The app does not have a browser tab. The code is an example behind the `webview-spike` feature, which is off by default.

## Decision

**No decision yet.** On macOS, the basic child-view API has been exercised, but the remaining checks below have not been completed. On Windows, the memory cost of a view is not measured, and real keyboard focus and a live DPI change were not tried.

On Windows, nothing measured rules out the child web view. It places and resizes exactly, keeps its page across hide and show, and keeps its own data. It would be a **go for Windows with these conditions**, each of which the browser tab (#574) has to build:

1. **Refuse the app's own origins in the child.** Without this, a child that navigates to the app origin gets full IPC access. See [IPC](#ipc-and-data).
2. **Hide the view under overlays.** No in-page element can be drawn over it.
3. **Drive its bounds from the app.** It follows neither the page layout nor the window size.
4. **Decide how app shortcuts work while the page has focus.** This probably needs native code, and the workspace forbids `unsafe`.

## How it was checked

Windows 11 (build 26200), AMD Ryzen 5 6600HS (12 logical processors), 13.7 GiB RAM, WebView2 158.0.4370.45, Tauri 2.12 with the `unstable` feature (needed for several web views in one window), debug build, display scale 150%.

The example opens a plain host page with a red box standing for an app overlay, not the Brachio UI. The window is off-screen, unfocused and not focusable, and nothing asks for focus. A watcher took 479 samples of the foreground window during the checks and the spike owned none. State was read through Tauri, the DevTools protocol, Win32 window enumeration and `PrintWindow` captures.

```powershell
cargo build -p brachio-app --example child_webview_spike --features webview-spike
node src-tauri/examples/child_webview_spike.mjs target\debug\examples\child_webview_spike.exe $env:TEMP\webview-spike checks
node src-tauri/examples/child_webview_spike.mjs target\debug\examples\child_webview_spike.exe $env:TEMP\webview-spike memory
```

The build needs `ui/dist` to exist, as any build of the app crate does. The checks use ports 9333 to 9335. The work folder can be deleted afterwards.

With the feature off, `cargo build -p brachio-app --locked` and `cargo clippy --workspace --all-targets --locked -- -D warnings` passed on Windows. `cargo clippy -p brachio-app --all-targets --features webview-spike --locked -- -D warnings` also passed. `Cargo.lock` did not change.

## Results on Windows

### Placement, resize and DPI

- A view asked at logical (200, 100), 600x400 was placed at physical (300, 150), 900x600, exactly 1.5 times. The page saw a 600x400 viewport at device pixel ratio 1.5.
- Resizing the window left the child where it was. After `set_bounds` to 800x500 it was 1200x750 physical and the page saw 800x500.
- 100 `set_bounds` calls took 222 ms in total. The first view of a data folder took 460 to 484 ms to create, a second view in the same folder 118 ms.
- Only 150% was tried. From reading the web view library, bounds are converted with the window's scale at the time of each call and a child is not rescaled by itself, so the app should apply bounds again when the scale changes. This is unverified.

### Overlays

The child is a separate native window above the app's web view. In the capture, the child covered the part of the red box inside its rectangle despite the box's `z-index`. With the child shrunk beside the box, or hidden, the whole box was visible.

Proposed rule for #574:

- While a dialog, menu, popover, combobox list, tooltip, toast or drop veil overlaps the tab's content rectangle, **hide** the view. A modal dialog always hides it. The dialog, menu, popover, combobox and tooltip components each draw through a portal, so they are the places to report from.
- **Shrink** only for things that stay on screen beside the page, such as a split terminal or an address bar: give the view a rectangle that does not include them.
- A hidden view leaves an empty area. Showing a still image of the page there would need a platform capture call, which was not tried.

The shared content host (#565) mounts a tab's view only while its tab is shown. A browser surface can hide the native view when it is released, or close it and restore by address. Its cleanup must do one of the two, because removing the host element does not remove the native view.

### Hide and show

The same page instance came back with the typed field value: no reload. While hidden the page reported `visibilityState` `hidden` and kept running with throttled timers (a 100 ms timer fired 3 times in 3 s). 20 hide and show pairs took 84 ms.

### Keyboard

Keys injected into the child through the DevTools protocol (`x`, `Ctrl+K`) reached the child page and not the host page. The two are separate documents, so the app's key handlers should not be expected to see keys typed in the page. This is not a test of real keyboard input.

Moving focus into and out of the view, Tab order, input methods and the built-in browser shortcuts (reload, find, print) are unverified. Forwarding app shortcuts would likely use WebView2's accelerator key event, reached through `with_webview` and an `unsafe` platform binding. That was not tried.

### IPC and data

The page loaded in the child **has** the `__TAURI_INTERNALS__` object. What protects the app is the origin check:

| Page in the child | App command | Core window command |
| --- | --- | --- |
| Remote page (`http://127.0.0.1:<port>`) | denied | denied |
| Same child after navigating to `http://tauri.localhost/` | **allowed** | **allowed** |
| Same child after navigating to the run's dev URL (`http://localhost:<port>`) | **allowed** | **allowed** |

The app's capability names the window `main`, which covers every web view in that window, and app commands are open to local origins. So a browser tab must:

- refuse navigation to app origins with `on_navigation`. A guard that allows only `http` and `https` and refuses `*.localhost` kept the child on its page. In development builds it must also refuse the dev URL, which that guard does not cover.
- preferably also grant the capability to the `main` web view instead of the `main` window (not tried).

Redirects to an app origin, frames inside a remote page, and new windows opened by a page are unverified.

Each data folder kept its own storage: a cookie and a local storage entry set at one origin were seen by a second view in the same folder, and not by a view in another folder or by the host.

### Close

Closing the three views removed them from Tauri's list and from the window's child windows, and the browser process of each data folder stopped answering within 3 s. A project's data folder could then be deleted while the app kept running. Closing skips any prompt the page might want to show before leaving; that was not tested.

## Memory

**The cost of an extra web view is not measured.** The `memory` mode of the example follows [the memory benchmark method](memory-benchmark.md) (fresh instance, 30 s warm-up, 60 s capture, three runs) for 0, 1 and 3 views, and for 3 views hidden and closed. No attempt finished: twice the machine went into standby during the run, and the third was stopped because the machine was running low on memory.

Only two complete captures exist, both of the host window alone with no child view:

| State | Median private bytes | Highest sample | Processes |
| --- | --- | --- | --- |
| No child view, first capture | 136.0 MiB | 138.6 MiB | 7 |
| No child view, second capture | 143.3 MiB | 146.2 MiB | 7 |

These are a debug build of the example, not the app, and they say nothing about the cost of a view. The browser tab budget in the memory page stays open. A run needs a machine that stays awake and has memory to spare, for about half an hour. Its pages are tiny local ones, so real sites will cost more.

## macOS API check

On macOS 26.6 (25G72), Apple silicon, the example built with `cargo build -p brachio-app --example child_webview_spike --features webview-spike --offline`. The off-screen host reported scale 1. A child at (200, 100), 600×400 reported those bounds; after a bounds update it reported (50, 60), 320×240. The hide and show calls succeeded. The view list contained the host and child, then only the host after close. The process exited successfully. These checks exercise API responses; they do not verify page rendering, focus, data isolation or memory.

## Unverified

- **Memory per extra view**, shared or separate data folders, and what hiding or closing gives back.
- **macOS** (WKWebView): rendered placement, z-order, hide and show, focus, IPC, data separation, resource release and memory.
- Real keyboard and mouse input: focus in and out, shortcuts, input methods, and dragging the split divider across the view.
- A live scale change and moving between monitors. Smoothness while the window or divider is being dragged.
- The view inside the real task tab, with the Brachio UI, the content host and a release build.
- A visible, focused window. All checks used an off-screen one with occlusion detection turned off.
- Minimized or parked windows, a crashed page process, downloads, permission prompts, new windows.
- Redirects and frames that point at app origins.
