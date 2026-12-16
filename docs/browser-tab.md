# Browser tab

A browser tab shows a web page inside a task, next to the agent and shell tabs. It is for the person; agents cannot drive it yet.

The page is a native child web view of the main window (WKWebView on macOS, WebView2 on Windows), placed over the tab area. The [spike](browser-tab-spike.md) explains why, and what it measured.

## Build

Several web views in one window need Tauri's `unstable` feature. The browser tab is therefore behind the app's `browser-tab` feature, which is off by default:

```sh
cargo build -p brachio-app --features browser-tab
cargo clippy -p brachio-app --all-targets --features browser-tab --locked -- -D warnings
```

Turning the feature on does not change `Cargo.lock`. Without it, the "+" menu has no Browser entry, a stored browser tab says the build has no browser tab, and a terminal link to one of the task's ports opens in the preview dialog, as before the browser tab existed. The preview dialog goes away once the feature is on in release builds.

## What a person can do

- Open a browser tab from the "+" menu of the tab strip. It asks for an address and offers the task's first registered port.
- Ctrl-click (⌘-click on macOS) a terminal link to one of the task's registered ports. It opens in a browser tab of that task, at `127.0.0.1` (in builds without the feature, in the preview dialog). Links to other ports and sites open in the system browser.
- Use back, forward and reload, type an address, open the page in the system browser, and switch the page size between desktop (the whole tab), tablet (768 x 1024) and phone (390 x 844).
- See the page title and the site icon (`https` sites only) on the tab.
- Clear every project's cookies and site data in Settings, General, "Clear browsing data".

## Rules the view follows

| Rule | Where |
| --- | --- |
| Only `http` and `https` addresses with a host load. `localhost`, `*.localhost` (the app's own origins) and, in a development build, the interface's development address on any loopback host (also `[::]` and IPv4 addresses written as IPv6, such as `[::ffff:127.0.0.1]`) never load. On macOS the check also runs for redirects and frames, where `about:blank` and `about:srcdoc` frames are allowed too. A typed `localhost` opens as `127.0.0.1`. | `src-tauri/src/browser_guard.rs` (`may_load`, `may_navigate`), `ui/src/lib/browser-view.ts` (`normalizeAddress`) |
| Downloads, permission prompts (camera, microphone, location, notifications) and new windows are refused, and the tab shows what it refused. A link meant for a new window opens in the same tab when its address may load. | `src-tauri/src/browser_view_native.rs` |
| Each project has its own cookies and storage, apart from the interface and the system browser: a data store identifier per project on macOS 14 and later, a data folder per project on Windows. macOS 13 and earlier have no store identifiers, so the page gets a store that lasts only while its view is open. | `storage` in `browser_view_native.rs` |
| The interface owns the view's place. It sends the rectangle of the tab area, and the narrow presets inside it, whenever the area moves or resizes. | `ui/src/components/BrowserTab.tsx` |
| The view hides while an overlay covers it, because no element of the interface can be drawn over a native view. A modal dialog hides it wherever it is drawn; menus, popovers, combobox lists, tooltips, toasts and the drop veil hide it only when they overlap it. | `ui/src/lib/native-overlay.ts` |
| A hidden tab hides its view and closes it after 5 minutes. A parked or archived task closes the views of its browser tabs at once. Closing a tab closes its view. A closed view opens again at its last address when its tab is shown. When the interface starts, including after a reload, it closes every view left from before, before it opens any. | `ui/src/lib/browser-view.ts`, `ui/src/components/TaskView.tsx` |

A new overlay component must report itself with `reportOverlay` while it is open, or it will be drawn behind the page.

A failed browser command answers a short code (`unavailable`, `refused`, `not_open` or `failed`) and logs the details. The interface shows the `browser.error.*` message for the code, in the person's language.

## Shortcuts while the page has focus

Keys typed in the page go to the page. The app's shortcuts work again once focus is outside the page, for example after a click in the address bar or the tab strip. Forwarding app shortcuts out of the page needs platform code that the workspace's `unsafe` ban rules out.

## Not verified

The view was built and its unit tests run on macOS only. Nothing below was checked by hand:

- the page on screen inside the real tab area, on either system, including placement at display scales other than 1 and 150%;
- any behaviour on Windows: placement, storage folders, clearing browsing data while WebView2 releases its folder, refused downloads and permission prompts;
- redirects and frames that point at the app's origins on Windows;
- memory with one and with three browser tabs in the app (measure with [the memory benchmark](memory-benchmark.md) and `scripts/measure-memory-macos.sh`).

## Before the feature is turned on in release builds

- Narrow the app's capability from `"windows": ["main"]` to `"webviews": ["main"]`, so a page in a browser view cannot call Tauri's window, dialog or clipboard commands even if the address check misses it. The app's own commands are open to every local origin until they are listed in an app manifest (`tauri_build::AppManifest`), so they need that as well. Test frames on Windows.
- Remove the preview dialog, since terminal links then open in browser tabs.
