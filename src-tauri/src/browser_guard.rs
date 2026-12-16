//! Which addresses a browser tab's web view may load, and where each project keeps its pages'
//! cookies and storage.
//!
//! The web view of a browser tab is a child of the main window, so a page loaded from the app's
//! own origin there could call app commands. The guard below is what keeps it on the web.

use std::net::IpAddr;

use tauri::Url;

/// Whether the web view of a browser tab may load `url`.
///
/// Only `http` and `https` addresses with a host load. The app's own origins never do: any
/// `localhost` or `*.localhost` host (the app is served from `tauri://localhost` on macOS and
/// `http://tauri.localhost` on Windows), and in a development build the address the interface is
/// served from, on any loopback host. A task's local server is reached at `127.0.0.1` instead.
pub(crate) fn may_load(url: &Url, dev_url: Option<&Url>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") {
        return false;
    }
    !dev_url.is_some_and(|dev| serves_interface(url, &host, dev))
}

/// Whether a page already open in a browser tab may move to `url`, in its main frame or in a
/// frame. On top of what [`may_load`] allows, frames may be `about:blank` and `about:srcdoc`:
/// many pages build frames that way, and Tauri never treats them as the app's origin.
#[cfg_attr(not(feature = "browser-tab"), allow(dead_code))]
pub(crate) fn may_navigate(url: &Url, dev_url: Option<&Url>) -> bool {
    if url.scheme() == "about" {
        return matches!(url.path(), "blank" | "srcdoc");
    }
    may_load(url, dev_url)
}

/// Whether `url` reaches the development server of the interface: the same port on the same
/// host, or on any loopback host when the development server runs on one.
fn serves_interface(url: &Url, host: &str, dev: &Url) -> bool {
    if url.port_or_known_default() != dev.port_or_known_default() {
        return false;
    }
    let dev_host = dev
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    host == dev_host || (is_loopback(&dev_host) && is_loopback(host))
}

/// Whether `host`, as [`Url::host_str`] writes it, reaches this machine: a `localhost` name, or a
/// loopback or unspecified address, also when IPv6 wraps an IPv4 one (`[::ffff:127.0.0.1]`).
fn is_loopback(host: &str) -> bool {
    let address = host.trim_start_matches('[').trim_end_matches(']');
    match address.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(ip) => ip.is_loopback() || ip.is_unspecified(),
        Err(_) => host == "localhost" || host.ends_with(".localhost"),
    }
}

/// The 16 bytes that name a project's browser storage: the start of the SHA-256 of its id. On
/// macOS they are the web view's data store identifier; elsewhere their hex names its folder.
pub(crate) fn store_id(project_id: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(project_id.as_bytes());
    let mut id = [0_u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

/// The folder name of a project's browser storage on systems that keep it in a folder.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) fn store_folder(project_id: &str) -> String {
    crate::sha256::hex(&store_id(project_id))
}

/// Whether macOS keeps a separate store per identifier: macOS 14 and later. `version` is the
/// system's version text, such as `14.5` or `26.6`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn has_store_identifiers(version: &str) -> bool {
    version
        .split('.')
        .next()
        .and_then(|major| major.trim().parse::<u32>().ok())
        .is_some_and(|major| major >= 14)
}

#[cfg(test)]
mod tests {
    use super::{has_store_identifiers, may_load, may_navigate, store_folder, store_id, Url};

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test address parses")
    }

    #[test]
    fn web_pages_and_task_servers_load() {
        for allowed in [
            "https://example.com/a?b=1",
            "http://127.0.0.1:3000/",
            "http://[::1]:8080/",
            "http://192.168.0.10:5173/",
        ] {
            assert!(may_load(&url(allowed), None), "{allowed} must load");
        }
    }

    #[test]
    fn the_app_origins_never_load() {
        for refused in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://ipc.localhost/plugin",
            "http://localhost:3000/",
            "http://LOCALHOST./",
            "asset://localhost/x",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
        ] {
            assert!(!may_load(&url(refused), None), "{refused} must be refused");
        }
    }

    #[test]
    fn open_pages_may_build_blank_frames() {
        for allowed in [
            "about:blank",
            "about:srcdoc",
            "about:blank#top",
            "https://example.com/",
        ] {
            assert!(may_navigate(&url(allowed), None), "{allowed} must load");
        }
        for refused in [
            "about:config",
            "tauri://localhost/",
            "http://localhost:3000/",
            "data:text/html,hi",
        ] {
            assert!(
                !may_navigate(&url(refused), None),
                "{refused} must be refused"
            );
        }
    }

    #[test]
    fn the_development_interface_never_loads() {
        let dev = url("http://localhost:5173");
        assert!(!may_load(&url("http://127.0.0.1:5173/"), Some(&dev)));
        assert!(!may_load(&url("http://[::1]:5173/#/x"), Some(&dev)));
        assert!(!may_load(
            &url("http://[::ffff:127.0.0.1]:5173/"),
            Some(&dev)
        ));
        assert!(!may_load(&url("http://[::]:5173/"), Some(&dev)));
        assert!(!may_load(&url("http://[::ffff:0.0.0.0]:5173/"), Some(&dev)));
        assert!(may_load(&url("http://[2001:db8::1]:5173/"), Some(&dev)));
        assert!(may_load(&url("http://127.0.0.1:5174/"), Some(&dev)));
        assert!(may_load(&url("https://example.com:5173/"), Some(&dev)));

        let remote_dev = url("http://192.168.0.2:1420");
        assert!(!may_load(
            &url("http://192.168.0.2:1420/"),
            Some(&remote_dev)
        ));
        assert!(may_load(&url("http://127.0.0.1:1420/"), Some(&remote_dev)));
    }

    #[test]
    fn each_project_has_its_own_store() {
        assert_eq!(store_id("project-a"), store_id("project-a"));
        assert_ne!(store_id("project-a"), store_id("project-b"));
        assert_eq!(store_folder("project-a").len(), 32);
    }

    #[test]
    fn store_identifiers_need_macos_14() {
        assert!(has_store_identifiers("14.0"));
        assert!(has_store_identifiers("26.6"));
        assert!(!has_store_identifiers("13.6.1"));
        assert!(!has_store_identifiers(""));
    }
}
