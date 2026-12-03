//! IPC for the browser tab: a native web view placed over the tab area of the main window.
//!
//! The interface owns the view's place and visibility: it sends the rectangle of the tab area,
//! and hides the view while a dialog, menu or other overlay covers it, because no element of the
//! interface can be drawn over a native view. The view itself reports its address, loading state
//! and title as `browser-page` events, and what it refused as `browser-refused` events.
//!
//! Several web views in one window need Tauri's `unstable` feature, so the view exists only in
//! builds with the `browser-tab` feature. Other builds answer that the tab is not available.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::workspace::Database;

/// Where the view goes, in the window's logical pixels.
#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(not(feature = "browser-tab"), allow(dead_code))]
pub struct ViewBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Whether this build and system can show a browser tab.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSupport {
    available: bool,
    /// Whether cookies and storage are kept between runs. False on macOS 13 and earlier, where a
    /// project cannot get its own store and the page gets a store that lasts only while it is open.
    persistent: bool,
}

#[tauri::command]
pub fn browser_support() -> BrowserSupport {
    native::support()
}

/// Shows the tab's view at `bounds`, creating it on `url` when it does not exist yet.
#[tauri::command]
pub async fn browser_show(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    tab_id: String,
    url: String,
    bounds: ViewBounds,
) -> Result<(), String> {
    let project_id = brachio_store::TaskRecord::get(&*database.lock()?, &task_id)
        .map_err(|error| error.to_string())?
        .repo_id;
    native::show(&app, &project_id, &tab_id, &url, bounds)
}

#[tauri::command]
pub async fn browser_place(
    app: AppHandle,
    tab_id: String,
    bounds: ViewBounds,
) -> Result<(), String> {
    native::place(&app, &tab_id, bounds)
}

#[tauri::command]
pub async fn browser_hide(app: AppHandle, tab_id: String) -> Result<(), String> {
    native::hide(&app, &tab_id)
}

/// Closes the view; its tab keeps the address and opens it again when shown.
#[tauri::command]
pub async fn browser_close(app: AppHandle, tab_id: String) -> Result<(), String> {
    native::close(&app, &tab_id)
}

#[tauri::command]
pub async fn browser_go(app: AppHandle, tab_id: String, url: String) -> Result<(), String> {
    native::go(&app, &tab_id, &url)
}

/// `back`, `forward` or `reload`.
#[tauri::command]
pub async fn browser_step(app: AppHandle, tab_id: String, step: String) -> Result<(), String> {
    native::step(&app, &tab_id, &step)
}

/// Closes every browser view and deletes the cookies and storage of every project.
#[tauri::command]
pub async fn browser_clear_data(app: AppHandle) -> Result<(), String> {
    native::clear_data(&app).await
}

#[cfg(feature = "browser-tab")]
#[path = "browser_view_native.rs"]
mod native;

#[cfg(not(feature = "browser-tab"))]
mod native {
    //! Builds without several web views per window have no browser tab.

    use super::{BrowserSupport, ViewBounds};
    use tauri::AppHandle;

    const UNAVAILABLE: &str = "This build of Brachio has no browser tab.";

    pub(super) fn support() -> BrowserSupport {
        BrowserSupport {
            available: false,
            persistent: false,
        }
    }

    pub(super) fn show(
        _app: &AppHandle,
        _project_id: &str,
        _tab_id: &str,
        _url: &str,
        _bounds: ViewBounds,
    ) -> Result<(), String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub(super) fn place(
        _app: &AppHandle,
        _tab_id: &str,
        _bounds: ViewBounds,
    ) -> Result<(), String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub(super) fn hide(_app: &AppHandle, _tab_id: &str) -> Result<(), String> {
        Ok(())
    }

    pub(super) fn close(_app: &AppHandle, _tab_id: &str) -> Result<(), String> {
        Ok(())
    }

    pub(super) fn go(_app: &AppHandle, _tab_id: &str, _url: &str) -> Result<(), String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub(super) fn step(_app: &AppHandle, _tab_id: &str, _step: &str) -> Result<(), String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub(super) async fn clear_data(_app: &AppHandle) -> Result<(), String> {
        Ok(())
    }
}
