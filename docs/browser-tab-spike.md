# Spike: a native child web view for the browser tab

Status: **spike only, nothing ships** (#564). The app does not have a browser tab. The code is an example behind the `webview-spike` feature, which is off by default.

## Decision

**No decision yet.** Nothing measured on either system rules out the child web view, but the Windows memory cost, real keyboard focus on both systems, a live scale change, and the rendered picture on macOS are still unchecked.

On both systems the view places and resizes exactly, keeps its page across hide and show, keeps a separate store when asked, and is released when closed. It would be a **go with these conditions**, each of which the browser tab (#574) has to build:

1. **Refuse the app's own origins in the child.** Without this, a child that navigates to the app origin, or to the dev URL in a development build, can call app commands. This holds on Windows and macOS. See [IPC](#ipc-and-data).
2. **Hide the view under overlays.** No in-page element can be drawn over it.
3. **Drive its bounds from the app.** It follows neither the page layout nor the window size.
4. **Decide how app shortcuts work while the page has focus.** This probably needs native code, and the workspace forbids `unsafe`.
5. **Give each project its own store on macOS.** WKWebView ignores the data folder. Without a store identifier the page shares cookies and local storage with the app's own UI. Store identifiers need macOS 14; the app sets no minimum macOS version, so on older systems the tab has to use a non-persistent store or not be offered. See [macOS](#results-on-macos).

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

## Memory on Windows

**The cost of an extra web view is not measured on Windows.** The `memory` mode of the example follows [the memory benchmark method](memory-benchmark.md) (fresh instance, 30 s warm-up, 60 s capture, three runs) for 0, 1 and 3 views, and for 3 views hidden and closed. No attempt finished: twice the machine went into standby during the run, and the third was stopped because the machine was running low on memory.

Only two complete captures exist, both of the host window alone with no child view:

| State | Median private bytes | Highest sample | Processes |
| --- | --- | --- | --- |
| No child view, first capture | 136.0 MiB | 138.6 MiB | 7 |
| No child view, second capture | 143.3 MiB | 146.2 MiB | 7 |

These are a debug build of the example, not the app, and they say nothing about the cost of a view. The browser tab budget in the memory page stays open. A run needs a machine that stays awake and has memory to spare, for about half an hour. Its pages are tiny local ones, so real sites will cost more.

## Results on macOS

Mac with Apple M2, 16 GB RAM, macOS 26.6 (25G72), Tauri 2.12 with the `unstable` feature, debug build, scale 1. Other work was running on the Mac (load average 10 to 14 on 8 cores).

WKWebView has no DevTools protocol, so a second driver reads the page differently: the example runs a script in the view with `eval`, and the page sends the value back to the example's server. App commands record which web view called them. Nothing was captured as an image: the terminal had no screen recording permission.

```sh
cargo build -p brachio-app --example child_webview_spike --features webview-spike
node src-tauri/examples/child_webview_spike_macos.mjs target/debug/examples/child_webview_spike "$TMPDIR/webview-spike" checks
node src-tauri/examples/child_webview_spike_macos.mjs target/debug/examples/child_webview_spike "$TMPDIR/webview-spike" memory
```

### Placement and resize

A view asked at (200, 100), 600x400 reported those bounds, and the page saw a 600x400 viewport at device pixel ratio 1. Resizing the window left the child where it was. After `set_bounds` to 800x500 the page saw 800x500. 100 `set_bounds` calls took 64 ms; creating a view took 27 to 62 ms. Only scale 1 was tried.

### Hide and show

The same page instance came back with the typed field value: no reload. While hidden the page reported `visibilityState` `hidden` and kept running with throttled timers (a 100 ms timer fired 3 times in 3 s, against about 10 a second while shown). 20 hide and show pairs took 25 ms.

### IPC

As on Windows, the page in the child has the `__TAURI_INTERNALS__` object, and the origin check is what protects the app:

| Page in the child | App command | Core window command (`set_size`, in the app's capability) |
| --- | --- | --- |
| Remote page (`http://127.0.0.1:<port>`) | denied | denied |
| Same child after navigating to `tauri://localhost/` | **allowed** | **allowed** |
| Same child after navigating to the run's dev URL (`http://localhost:<port>`) | **allowed** | **allowed** |

The guard from the Windows run (web schemes only, no `*.localhost` host) kept a child on its page when it was sent to `tauri://localhost`. It let the child go to the dev URL, because that host is `localhost` itself. The browser tab's guard has to refuse `localhost` and the dev URL in development builds, on both systems.

### Storage

WKWebView ignores `data_directory`. It separates storage by a store identifier instead (`WebviewBuilder::data_store_identifier`, macOS 14 and later):

| Cookie and local storage set in | Read by | Seen |
| --- | --- | --- |
| a view with store `project-a` | a second view with store `project-a` | yes |
| a view with store `project-a` | a view with store `project-b` | no |
| a view with store `project-a` | a view with no store identifier | no |
| a view with store `project-a` | the host page | no |
| a view with no store identifier | the host page | **yes** |

A view without an identifier uses the default store, which is the app UI's own. The browser tab has to pass an identifier per project. On macOS 13 and earlier it can only choose between that shared store and a non-persistent one (`incognito`). Clearing a project's browsing data maps to `AppHandle::remove_data_store`, which was not tried.

### Close

Closing the views removed them from Tauri's list, and the WebKit web content processes they had started were gone within 3 s; the GPU and networking processes and the host's web content process stayed. WebKit starts extra web content processes while pages navigate between sites, so the count during a run (11 for 4 views) is not one per view.

### Memory on macOS

The `memory` mode follows [the memory benchmark method](memory-benchmark.md) with `scripts/measure-memory-macos.sh`: a fresh instance per state, 30 s warm-up, 60 samples, three runs. Views 2 and 3 share view 1's store unless the state says otherwise. Each figure is the median of the three run medians, with the range of the run medians.

| State | Footprint, total | App process | WebKit helpers | Helper processes |
| --- | --- | --- | --- | --- |
| No child view | 59.6 MiB (56.7 to 61.7) | 26.8 MiB | 33.0 MiB | 3 |
| 1 view | 74.2 MiB (73.9 to 74.3) | 27.4 MiB | 46.6 MiB | 4 |
| 3 views, one store | 99.8 MiB (99.5 to 99.9) | 27.6 MiB | 72.2 MiB | 6 |
| 3 views, three stores | 101.3 MiB (100.8 to 101.3) | 27.7 MiB | 73.4 MiB | 6 |
| 3 views, hidden | 97.0 MiB (93.3 to 100.5) | 28.1 MiB | 72.3 MiB | 6 |
| 3 views, closed | 61.7 MiB (60.9 to 62.0) | 28.2 MiB | 33.5 MiB | 3 |

- Each view adds about 13 to 14 MiB, almost all of it in its own web content process. A separate store per view adds about 0.5 MiB more per view here; no extra networking process appeared.
- Hiding gives back almost nothing. Closing gives back all of it, so a tab hidden for a long time should close its view and restore it by address, as #574 plans.
- The highest sample of any run was 107.5 MiB, with 3 views.
- These are tiny local pages in a debug build of the example, not the app. Real sites will cost more. RSS varied widely between runs (78 to 286 MiB) because macOS compresses idle pages; use the footprint.

## Unverified

- **Memory per extra view on Windows**, shared or separate data folders, and what hiding or closing gives back.
- **macOS**: rendered placement and z-order (needs a screen capture), real focus, input methods, a live scale change, and removing a store.
- Real keyboard and mouse input: focus in and out, shortcuts, input methods, and dragging the split divider across the view.
- A live scale change and moving between monitors. Smoothness while the window or divider is being dragged.
- The view inside the real task tab, with the Brachio UI, the content host and a release build.
- A visible, focused window. All checks used an off-screen one with occlusion detection turned off.
- Minimized or parked windows, a crashed page process, downloads, permission prompts, new windows.
- Redirects and frames that point at app origins.
