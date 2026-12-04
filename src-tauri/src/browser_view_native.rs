//! The browser tab's child web view, for builds with the `browser-tab` feature.

use std::time::Duration;

use serde::Serialize;
use tauri::webview::{
    DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder,
};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewUrl};

use super::{BrowserError, BrowserResult, BrowserSupport, ViewBounds};
use crate::browser_guard::{may_load, may_navigate};

/// Every browser view's label starts with this, followed by its tab id.
const LABEL_PREFIX: &str = "browser-";
/// The window the views are placed in, and the only one told about them.
const MAIN: &str = "main";
const PAGE_EVENT: &str = "browser-page";
const REFUSED_EVENT: &str = "browser-refused";
/// How long clearing browsing data waits for closed views to let go of their storage.
const CLEAR_ATTEMPTS: u32 = 10;
const CLEAR_PAUSE: Duration = Duration::from_millis(500);

/// What the page in a view did: moved to an address, started or finished loading, or changed its title.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageEvent {
    tab_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    loading: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

/// Something the view refused: an `address` outside the web, a `download`, a `permission`
/// prompt, or a new `window` to an address it may not load.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    tab_id: String,
    reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

pub(super) fn support() -> BrowserSupport {
    BrowserSupport {
        available: true,
        persistent: persistent_store(),
    }
}

#[cfg(target_os = "macos")]
fn persistent_store() -> bool {
    sysinfo::System::os_version()
        .is_ok_and(|version| crate::browser_guard::has_store_identifiers(&version))
}

#[cfg(not(target_os = "macos"))]
fn persistent_store() -> bool {
    true
}

fn label(tab_id: &str) -> Result<String, BrowserError> {
    uuid::Uuid::parse_str(tab_id)
        .map_err(|error| BrowserError::failed("a browser tab id is not a UUID", error))?;
    Ok(format!("{LABEL_PREFIX}{tab_id}"))
}

fn view(app: &AppHandle, tab_id: &str) -> Result<Option<Webview>, BrowserError> {
    Ok(app.get_webview(&label(tab_id)?))
}

/// The address the interface is served from in a development build, which a view never loads.
fn dev_url(app: &AppHandle) -> Option<Url> {
    if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    }
}

fn web_url(app: &AppHandle, text: &str) -> Result<Url, BrowserError> {
    Url::parse(text)
        .ok()
        .filter(|url| may_load(url, dev_url(app).as_ref()))
        .ok_or(BrowserError::Refused)
}

fn rect(bounds: ViewBounds) -> tauri::Rect {
    tauri::Rect {
        position: LogicalPosition::new(bounds.x, bounds.y).into(),
        size: LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0)).into(),
    }
}

pub(super) fn show(
    app: &AppHandle,
    project_id: &str,
    tab_id: &str,
    url: &str,
    bounds: ViewBounds,
) -> BrowserResult {
    if let Some(view) = view(app, tab_id)? {
        view.set_bounds(rect(bounds))
            .map_err(|error| BrowserError::failed("could not place a browser view", error))?;
        return view
            .show()
            .map_err(|error| BrowserError::failed("could not show a browser view", error));
    }
    let url = web_url(app, url)?;
    let window = app
        .get_window(MAIN)
        .ok_or_else(|| BrowserError::failed("could not open a browser view", "no main window"))?;
    let builder = storage(app, builder(app, tab_id, url)?, project_id)?;
    let area = rect(bounds);
    window
        .add_child(builder, area.position, area.size)
        .map(|_| ())
        .map_err(|error| BrowserError::failed("could not open a browser view", error))
}

/// A view on `url` that loads only web addresses and refuses downloads, permission prompts and
/// new windows, reporting each to the interface.
fn builder(
    app: &AppHandle,
    tab_id: &str,
    url: Url,
) -> Result<WebviewBuilder<tauri::Wry>, BrowserError> {
    let label = label(tab_id)?;
    let dev = dev_url(app);
    let on_navigation = {
        let (app, tab_id, dev) = (app.clone(), tab_id.to_owned(), dev.clone());
        // Runs for the main frame and, on macOS, for every frame and redirect.
        move |url: &Url| {
            let allowed = may_navigate(url, dev.as_ref());
            if !allowed {
                refuse(&app, &tab_id, "address", Some(url.as_str()));
            }
            allowed
        }
    };
    let on_new_window = {
        let (app, tab_id, label) = (app.clone(), tab_id.to_owned(), label.clone());
        move |url: Url, _features: tauri::webview::NewWindowFeatures| {
            // A link meant for a new window opens in the same tab instead.
            if may_load(&url, dev.as_ref()) {
                if let Some(view) = app.get_webview(&label) {
                    let _ = view.navigate(url);
                }
            } else {
                refuse(&app, &tab_id, "window", Some(url.as_str()));
            }
            NewWindowResponse::Deny
        }
    };
    let on_download = {
        let (app, tab_id) = (app.clone(), tab_id.to_owned());
        move |_view: Webview, event: DownloadEvent<'_>| {
            if let DownloadEvent::Requested { url, .. } = event {
                refuse(&app, &tab_id, "download", Some(url.as_str()));
            }
            false
        }
    };
    let on_permission = {
        let (app, tab_id) = (app.clone(), tab_id.to_owned());
        move |_view: Webview, _kind: tauri::webview::PermissionKind| {
            refuse(&app, &tab_id, "permission", None);
            PermissionResponse::Deny
        }
    };
    let on_page_load = {
        let (app, tab_id) = (app.clone(), tab_id.to_owned());
        move |_view: Webview, payload: tauri::webview::PageLoadPayload<'_>| {
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            report(
                &app,
                PageEvent {
                    tab_id: tab_id.clone(),
                    url: Some(payload.url().to_string()),
                    loading: Some(loading),
                    title: None,
                },
            );
        }
    };
    let on_title = {
        let (app, tab_id) = (app.clone(), tab_id.to_owned());
        move |_view: Webview, title: String| {
            report(
                &app,
                PageEvent {
                    tab_id: tab_id.clone(),
                    url: None,
                    loading: None,
                    title: Some(title),
                },
            );
        }
    };
    Ok(WebviewBuilder::new(label, WebviewUrl::External(url))
        .on_navigation(on_navigation)
        .on_new_window(on_new_window)
        .on_download(on_download)
        .on_permission_request(on_permission)
        .on_page_load(on_page_load)
        .on_document_title_changed(on_title))
}

/// Gives the view the project's own cookies and storage, apart from the interface and the system
/// browser: a store per project on macOS 14 and later, a store that lasts only while the view
/// is open on older macOS, and a folder per project elsewhere.
#[cfg(target_os = "macos")]
fn storage(
    _app: &AppHandle,
    builder: WebviewBuilder<tauri::Wry>,
    project_id: &str,
) -> Result<WebviewBuilder<tauri::Wry>, BrowserError> {
    Ok(if persistent_store() {
        builder.data_store_identifier(crate::browser_guard::store_id(project_id))
    } else {
        builder.incognito(true)
    })
}

#[cfg(not(target_os = "macos"))]
fn storage(
    app: &AppHandle,
    builder: WebviewBuilder<tauri::Wry>,
    project_id: &str,
) -> Result<WebviewBuilder<tauri::Wry>, BrowserError> {
    let folder = browser_folder(app)
        .map_err(|error| BrowserError::failed("could not find the browser folder", error))?
        .join(crate::browser_guard::store_folder(project_id));
    Ok(builder.data_directory(folder))
}

#[cfg(not(target_os = "macos"))]
fn browser_folder(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("browser"))
}

fn report(app: &AppHandle, event: PageEvent) {
    if let Err(error) = app.emit_to(MAIN, PAGE_EVENT, event) {
        tracing::warn!(%error, "could not report a browser page change");
    }
}

fn refuse(app: &AppHandle, tab_id: &str, reason: &'static str, url: Option<&str>) {
    let refusal = Refusal {
        tab_id: tab_id.to_owned(),
        reason,
        url: url.map(str::to_owned),
    };
    if let Err(error) = app.emit_to(MAIN, REFUSED_EVENT, refusal) {
        tracing::warn!(%error, "could not report a refused browser request");
    }
}

pub(super) fn place(app: &AppHandle, tab_id: &str, bounds: ViewBounds) -> BrowserResult {
    match view(app, tab_id)? {
        Some(view) => view
            .set_bounds(rect(bounds))
            .map_err(|error| BrowserError::failed("could not place a browser view", error)),
        None => Ok(()),
    }
}

pub(super) fn hide(app: &AppHandle, tab_id: &str) -> BrowserResult {
    match view(app, tab_id)? {
        Some(view) => view
            .hide()
            .map_err(|error| BrowserError::failed("could not hide a browser view", error)),
        None => Ok(()),
    }
}

pub(super) fn close(app: &AppHandle, tab_id: &str) -> BrowserResult {
    match view(app, tab_id)? {
        Some(view) => close_view(&view),
        None => Ok(()),
    }
}

pub(super) fn close_all(app: &AppHandle) -> BrowserResult {
    app.webviews()
        .into_values()
        .filter(|view| view.label().starts_with(LABEL_PREFIX))
        .try_for_each(|view| close_view(&view))
}

fn close_view(view: &Webview) -> BrowserResult {
    view.close()
        .map_err(|error| BrowserError::failed("could not close a browser view", error))
}

pub(super) fn go(app: &AppHandle, tab_id: &str, url: &str) -> BrowserResult {
    let url = web_url(app, url)?;
    let view = view(app, tab_id)?.ok_or(BrowserError::NotOpen)?;
    view.navigate(url)
        .map_err(|error| BrowserError::failed("could not open a page", error))
}

pub(super) fn step(app: &AppHandle, tab_id: &str, step: &str) -> BrowserResult {
    let view = view(app, tab_id)?.ok_or(BrowserError::NotOpen)?;
    let result = match step {
        "back" => view.eval("history.back()"),
        "forward" => view.eval("history.forward()"),
        "reload" => view.reload(),
        _ => return Err(BrowserError::failed("unknown browser step", step)),
    };
    result.map_err(|error| BrowserError::failed("could not move a page", error))
}

pub(super) async fn clear_data(app: &AppHandle) -> BrowserResult {
    close_all(app)?;
    // A closed view's browser process lets go of its storage a moment later.
    let mut attempt = 1;
    loop {
        match remove_stores(app).await {
            Ok(()) => return Ok(()),
            Err(error) if attempt >= CLEAR_ATTEMPTS => {
                return Err(BrowserError::failed("could not clear browsing data", error))
            }
            Err(_) => {
                attempt += 1;
                tokio::time::sleep(CLEAR_PAUSE).await;
            }
        }
    }
}

#[cfg(target_os = "macos")]
async fn remove_stores(app: &AppHandle) -> Result<(), String> {
    // Older macOS has no named stores, and its pages keep nothing after their view closes.
    if !persistent_store() {
        return Ok(());
    }
    // Every named store of the app belongs to a project's browser tab; the interface uses the default one.
    let stores = app
        .fetch_data_store_identifiers()
        .await
        .map_err(|error| error.to_string())?;
    for store in stores {
        app.remove_data_store(store)
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
async fn remove_stores(app: &AppHandle) -> Result<(), String> {
    let folder = browser_folder(app)?;
    match std::fs::remove_dir_all(&folder) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
