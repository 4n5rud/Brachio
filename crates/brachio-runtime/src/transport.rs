//! The local endpoint of a runtime: an owner-only named pipe on Windows, a private socket file elsewhere.

use std::io;

use interprocess::local_socket::tokio::prelude::*;
use interprocess::local_socket::tokio::{Listener, Stream};

/// Connect to the runtime that owns this endpoint.
///
/// # Errors
/// Fails when no runtime accepts the connection.
pub async fn connect(endpoint: &str) -> io::Result<Stream> {
    let primary = Stream::connect(name(endpoint)?).await;
    match primary {
        Ok(stream) => Ok(stream),
        // A runtime started by an earlier version may still hold a socket at an older place.
        Err(error) => platform::connect_older(endpoint).await.ok_or(error),
    }
}

/// Start listening, failing when another runtime already holds the endpoint, including one that
/// an earlier version started at an older socket place.
///
/// # Errors
/// Fails when the endpoint is taken or cannot be created.
pub fn listen(endpoint: &str) -> io::Result<Listener> {
    platform::listen(endpoint)
}

/// Start listening on an endpoint that an earlier process of the same app may have left behind.
///
/// A leftover socket that refuses connections belongs to a dead process and is replaced. One
/// that accepts a connection has a live owner and stays untouched, and this fails with
/// [`io::ErrorKind::AddrInUse`]. The check, the removal and the bind happen under a lock, so
/// two processes starting together cannot both take the endpoint.
///
/// # Errors
/// Fails when another process owns the endpoint, when the owner cannot be told, or when the
/// endpoint cannot be created.
pub async fn take(endpoint: &str) -> io::Result<Listener> {
    let _lock = platform::lock(endpoint).await?;
    let first = match listen(endpoint) {
        Ok(listener) => return Ok(listener),
        Err(error) => error,
    };
    let probe = connect(endpoint).await;
    match crate::endpoint::classify(&probe) {
        crate::endpoint::Liveness::Serving => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "another process already serves this endpoint",
        )),
        crate::endpoint::Liveness::Unknown => Err(first),
        crate::endpoint::Liveness::Dead => {
            reclaim(endpoint)?;
            listen(endpoint)
        }
    }
}

/// Remove the leftover of a runtime that has been shown to be dead.
///
/// # Errors
/// Fails when the leftover cannot be removed.
pub fn reclaim(endpoint: &str) -> io::Result<()> {
    platform::reclaim(endpoint)
}

#[cfg(windows)]
fn name(endpoint: &str) -> io::Result<interprocess::local_socket::Name<'static>> {
    use interprocess::local_socket::GenericNamespaced;
    endpoint.to_owned().to_ns_name::<GenericNamespaced>()
}

#[cfg(unix)]
fn name(endpoint: &str) -> io::Result<interprocess::local_socket::Name<'static>> {
    use interprocess::local_socket::GenericFilePath;
    platform::socket_path(endpoint)?.to_fs_name::<GenericFilePath>()
}

#[cfg(windows)]
mod platform {
    use std::io;

    use interprocess::local_socket::tokio::Listener;
    use interprocess::local_socket::ListenerOptions;
    use interprocess::os::windows::local_socket::ListenerOptionsExt;
    use interprocess::os::windows::security_descriptor::SecurityDescriptor;
    use widestring::U16CString;

    pub(super) fn listen(endpoint: &str) -> io::Result<Listener> {
        let descriptor = U16CString::from_str("D:P(A;;GA;;;OW)").map_err(io::Error::other)?;
        let descriptor = SecurityDescriptor::deserialize(&descriptor)?;
        ListenerOptions::new()
            .name(super::name(endpoint)?)
            .security_descriptor(descriptor)
            .create_tokio()
    }

    /// A pipe name is created or refused atomically, so no lock is needed.
    /// Held while a pipe is taken. A pipe name cannot be left behind, so there is nothing to lock.
    pub(super) struct Lock;

    pub(super) async fn lock(_endpoint: &str) -> io::Result<Lock> {
        Ok(Lock)
    }

    /// Pipe names never moved, so there is no older place to look at.
    pub(super) async fn connect_older(_endpoint: &str) -> Option<super::Stream> {
        None
    }

    /// A pipe name vanishes with its process, so nothing is left to clean up.
    pub(super) fn reclaim(_endpoint: &str) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use std::fs::{self, DirBuilder, Permissions};
    use std::io;
    use std::os::unix::fs::{
        DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt,
    };
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    use interprocess::local_socket::tokio::Listener;
    use interprocess::local_socket::traits::tokio::Stream as StreamTrait;
    use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName};
    #[cfg(target_os = "linux")]
    use interprocess::os::unix::local_socket::ListenerOptionsExt;

    /// Unix socket paths are short (104 bytes on macOS), so the directory stays flat.
    const LONGEST_PATH: usize = 100;

    /// Where sockets go when the temporary folder is too deep for them. macOS gives each user a
    /// temporary folder such as `/var/folders/xx/<28 characters>/T`, which leaves too little room
    /// for most endpoint names.
    const SHORT_ROOT: &str = "/tmp";

    /// On macOS the socket never depends on `TMPDIR`: an app opened from Finder and one opened
    /// from a terminal get different temporary folders, and would otherwise look for the same
    /// runtime at different files.
    pub(super) fn socket_path(endpoint: &str) -> io::Result<PathBuf> {
        let uid = rustix::process::geteuid().as_raw();
        if cfg!(target_os = "macos") {
            return short_socket_path_in(endpoint, Path::new(SHORT_ROOT), uid);
        }
        socket_path_in(endpoint, &std::env::temp_dir(), Path::new(SHORT_ROOT), uid)
    }

    /// Where earlier versions put the socket on macOS, other than the place used now. Only
    /// places that pass the same owner checks are returned, and nothing is created.
    #[cfg(target_os = "macos")]
    fn older_socket_paths(endpoint: &str) -> Vec<PathBuf> {
        let uid = rustix::process::geteuid().as_raw();
        let current = socket_path(endpoint).ok();
        let temp = std::env::temp_dir();
        let mut paths = Vec::new();
        for base in std::iter::once(temp.as_path()).chain(mac_user_temp_dir()) {
            if let Some(path) = older_socket_path_in(endpoint, base, uid) {
                if Some(&path) != current.as_ref() && !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        paths
    }

    #[cfg(not(target_os = "macos"))]
    fn older_socket_paths(_endpoint: &str) -> Vec<PathBuf> {
        Vec::new()
    }

    /// Finder used the macOS per-user directory even when this launch has a different TMPDIR.
    #[cfg(target_os = "macos")]
    pub(super) fn mac_user_temp_dir() -> Option<&'static Path> {
        static SYSTEM_TEMP: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
        SYSTEM_TEMP
            .get_or_init(|| {
                let result = std::process::Command::new("/usr/bin/getconf")
                    .arg("DARWIN_USER_TEMP_DIR")
                    .output()
                    .ok()?;
                if !result.status.success() {
                    return None;
                }
                let path = PathBuf::from(
                    std::str::from_utf8(&result.stdout)
                        .ok()?
                        .trim_end_matches(['\n', '\r']),
                );
                path.is_absolute().then_some(path)
            })
            .as_deref()
    }

    /// The `brachio-runtime` socket under a temporary folder, when that folder and the socket
    /// folder inside it are the user's own and closed to others.
    #[cfg(any(target_os = "macos", test))]
    fn older_socket_path_in(endpoint: &str, temp_dir: &Path, uid: u32) -> Option<PathBuf> {
        if endpoint.is_empty() || endpoint.contains(['/', '\\']) {
            return None;
        }
        let directory = trusted_temp_directory(temp_dir, uid)
            .ok()?
            .join("brachio-runtime");
        let metadata = fs::symlink_metadata(&directory).ok()?;
        if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
            return None;
        }
        let path = directory.join(format!("{endpoint}.sock"));
        (path.as_os_str().len() <= LONGEST_PATH).then_some(path)
    }

    pub(super) async fn connect_older(endpoint: &str) -> Option<super::Stream> {
        for path in older_socket_paths(endpoint) {
            let Ok(name) = path.to_fs_name::<GenericFilePath>() else {
                continue;
            };
            if let Ok(stream) = <super::Stream as StreamTrait>::connect(name).await {
                return Some(stream);
            }
        }
        None
    }

    /// How long to wait for another process that is taking the same endpoint.
    const LOCK_WAIT: Duration = Duration::from_secs(5);

    /// Holds the lock beside the socket until dropped. The lock file stays, so its inode never
    /// changes under a waiting process.
    pub(super) async fn lock(endpoint: &str) -> io::Result<fs::File> {
        let mut path = socket_path(endpoint)?.into_os_string();
        path.push(".lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(path)?;
        let deadline = tokio::time::Instant::now() + LOCK_WAIT;
        loop {
            match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
                Ok(()) => return Ok(file),
                Err(error)
                    if error == rustix::io::Errno::WOULDBLOCK
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    /// Whether a runtime answers at an older place. Only a connection counts.
    fn older_runtime_answers(endpoint: &str) -> bool {
        older_socket_paths(endpoint)
            .iter()
            .any(|path| std::os::unix::net::UnixStream::connect(path).is_ok())
    }

    /// The socket of an endpoint, chosen only from the endpoint, the folders and the user, so the
    /// app, the runtime and the command line all find the same file without sharing any state.
    /// The `brachio-runtime` folder in the temporary folder is used whenever the path fits, which
    /// keeps the place earlier versions used. Otherwise the socket goes in a private
    /// `brachio-<uid>` folder under the short root.
    fn socket_path_in(
        endpoint: &str,
        temp_dir: &Path,
        short_root: &Path,
        uid: u32,
    ) -> io::Result<PathBuf> {
        let file = socket_file(endpoint)?;
        let parent = trusted_temp_directory(temp_dir, uid)?;
        let directory = parent.join("brachio-runtime");
        let path = directory.join(&file);
        if path.as_os_str().len() <= LONGEST_PATH {
            ensure_private_directory(&directory, uid)?;
            return Ok(path);
        }
        short_socket_path_in(endpoint, short_root, uid)
    }

    fn socket_file(endpoint: &str) -> io::Result<String> {
        if endpoint.is_empty() || endpoint.contains(['/', '\\']) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "endpoint must be a plain name",
            ));
        }
        Ok(format!("{endpoint}.sock"))
    }

    /// The socket in the private `brachio-<uid>` folder under the short root, whatever the
    /// temporary folder is.
    fn short_socket_path_in(endpoint: &str, short_root: &Path, uid: u32) -> io::Result<PathBuf> {
        let file = socket_file(endpoint)?;
        // The root is resolved and checked like the temporary folder; `/tmp` is a link on macOS.
        let root = trusted_temp_directory(short_root, uid)?;
        let directory = root.join(format!("brachio-{uid}"));
        let path = directory.join(&file);
        if path.as_os_str().len() > LONGEST_PATH {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "endpoint path is too long for a Unix socket",
            ));
        }
        ensure_private_directory(&directory, uid)?;
        Ok(path)
    }

    fn trusted_temp_directory(path: &Path, uid: u32) -> io::Result<PathBuf> {
        let resolved = fs::canonicalize(path)?;
        // Check from the root down. A validated parent may permit other users to create files
        // (such as sticky /tmp), but cannot let them replace one of our checked directories.
        let ancestors: Vec<_> = resolved.ancestors().collect();
        for ancestor in ancestors.into_iter().rev() {
            let metadata = fs::symlink_metadata(ancestor)?;
            let mode = metadata.mode();
            if !metadata.is_dir()
                || (metadata.uid() != uid && metadata.uid() != 0)
                || (mode & 0o022 != 0 && mode & 0o1000 == 0)
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "runtime socket parent directory is not protected against replacement",
                ));
            }
        }
        Ok(resolved)
    }

    fn ensure_private_directory(directory: &Path, uid: u32) -> io::Result<()> {
        match DirBuilder::new().mode(0o700).create(directory) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
            _ => {}
        }
        let metadata = fs::symlink_metadata(directory)?;
        if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "runtime socket directory must be a real, owner-only directory owned by this user",
            ));
        }
        Ok(())
    }

    pub(super) fn listen(endpoint: &str) -> io::Result<Listener> {
        let path = socket_path(endpoint)?;
        if older_runtime_answers(endpoint) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "a runtime started by an earlier version already serves this endpoint",
            ));
        }
        let options = ListenerOptions::new().name(path.clone().to_fs_name::<GenericFilePath>()?);
        // Linux supports setting the socket mode before binding. On other Unix targets the
        // private directory already prevents access during the interval before chmod.
        #[cfg(target_os = "linux")]
        let options = options.mode(0o600);
        let listener = options.create_tokio()?;
        fs::set_permissions(&path, Permissions::from_mode(0o600))?;
        Ok(listener)
    }

    pub(super) fn reclaim(endpoint: &str) -> io::Result<()> {
        let path = socket_path(endpoint)?;
        match fs::symlink_metadata(&path) {
            Ok(metadata)
                if metadata.file_type().is_socket()
                    && metadata.uid() == rustix::process::geteuid().as_raw() =>
            {
                match fs::remove_file(path) {
                    Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                    _ => Ok(()),
                }
            }
            Ok(_) => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "runtime endpoint is not a socket owned by this user",
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{
            ensure_private_directory, older_socket_path_in, short_socket_path_in, socket_path_in,
            trusted_temp_directory, LONGEST_PATH, SHORT_ROOT,
        };
        use std::fs::{self, DirBuilder, Permissions};
        use std::io;
        use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};
        use std::os::unix::net::UnixListener;
        use std::path::{Path, PathBuf};

        struct Fixture(PathBuf);

        impl Fixture {
            fn new() -> Self {
                let path =
                    std::env::temp_dir().join(format!("brachio-dir-{}", uuid::Uuid::new_v4()));
                DirBuilder::new()
                    .mode(0o700)
                    .create(&path)
                    .expect("create fixture");
                Self(path)
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        /// A temporary folder as deep as the one macOS gives each user, such as
        /// `/private/var/folders/97/<28 characters>/T` (57 characters once resolved).
        fn deep_temp_directory(fixture: &Fixture) -> PathBuf {
            let mut path = fs::canonicalize(&fixture.0).expect("resolve fixture");
            while path.as_os_str().len() < 57 {
                path = path.join("deep-folder");
                DirBuilder::new()
                    .mode(0o700)
                    .create(&path)
                    .expect("create deep folder");
            }
            path
        }

        fn endpoints_for_a_long_user_name() -> [String; 2] {
            // The longest user part the app keeps, and a unique hash so parallel runs do not
            // share a socket under the short root.
            let user = "abcdefghijklmnop";
            assert_eq!(user.len(), 16);
            let hash = &uuid::Uuid::new_v4().simple().to_string()[..8];
            [
                format!("brachio-{user}-{hash}-g5"),
                format!("brachio-{user}-{hash}-hooks"),
            ]
        }

        #[test]
        fn moves_sockets_of_a_deep_temp_directory_under_the_short_root() {
            let fixture = Fixture::new();
            let temp = deep_temp_directory(&fixture);
            let uid = rustix::process::geteuid().as_raw();
            let root = fs::canonicalize(SHORT_ROOT).expect("resolve short root");
            for endpoint in endpoints_for_a_long_user_name() {
                let file = format!("{endpoint}.sock");
                let original = temp.join("brachio-runtime").join(&file);
                assert!(original.as_os_str().len() > LONGEST_PATH, "{original:?}");

                let path = socket_path_in(&endpoint, &temp, Path::new(SHORT_ROOT), uid)
                    .expect("resolve socket path");
                assert_eq!(path, root.join(format!("brachio-{uid}")).join(&file));
                assert!(path.as_os_str().len() <= LONGEST_PATH, "{path:?}");
                let again = socket_path_in(&endpoint, &temp, Path::new(SHORT_ROOT), uid)
                    .expect("resolve socket path again");
                assert_eq!(path, again);

                let directory = path.parent().expect("socket folder");
                let metadata = fs::symlink_metadata(directory).expect("folder metadata");
                assert_eq!(metadata.permissions().mode() & 0o777, 0o700);
                let _ = fs::remove_file(&path);
                let listener = UnixListener::bind(&path).expect("bind socket");
                drop(listener);
                fs::remove_file(&path).expect("remove socket");
            }
            assert!(!temp.join("brachio-runtime").exists());
        }

        #[test]
        fn keeps_the_original_folder_when_the_path_fits() {
            let uid = rustix::process::geteuid().as_raw();
            let temp = Path::new(SHORT_ROOT);
            let resolved = fs::canonicalize(temp).expect("resolve temp folder");
            for endpoint in endpoints_for_a_long_user_name() {
                let path = socket_path_in(&endpoint, temp, Path::new(SHORT_ROOT), uid)
                    .expect("resolve socket path");
                let file = format!("{endpoint}.sock");
                assert_eq!(path, resolved.join("brachio-runtime").join(&file));
            }
        }

        #[test]
        fn rejects_an_endpoint_too_long_for_both_folders() {
            let fixture = Fixture::new();
            let temp = deep_temp_directory(&fixture);
            let uid = rustix::process::geteuid().as_raw();
            let endpoint = "e".repeat(LONGEST_PATH);
            let error = socket_path_in(&endpoint, &temp, Path::new(SHORT_ROOT), uid)
                .expect_err("reject long endpoint");
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        }

        #[test]
        fn rejects_a_short_root_that_others_can_replace() {
            let fixture = Fixture::new();
            let temp = deep_temp_directory(&fixture);
            let root = fixture.0.join("open");
            DirBuilder::new()
                .mode(0o700)
                .create(&root)
                .expect("create root");
            fs::set_permissions(&root, Permissions::from_mode(0o777)).expect("set writable mode");
            let uid = rustix::process::geteuid().as_raw();
            let [_, endpoint] = endpoints_for_a_long_user_name();
            let error =
                socket_path_in(&endpoint, &temp, &root, uid).expect_err("reject replaceable root");
            assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        }

        #[test]
        fn rejects_preexisting_symlink_and_shared_directory_without_changing_their_modes() {
            let fixture = Fixture::new();
            let uid = rustix::process::geteuid().as_raw();
            let directory = fixture.0.join("shared");
            DirBuilder::new()
                .mode(0o700)
                .create(&directory)
                .expect("create directory");
            fs::set_permissions(&directory, Permissions::from_mode(0o755))
                .expect("set shared mode");
            let private = fixture.0.join("private");
            DirBuilder::new()
                .mode(0o700)
                .create(&private)
                .expect("create private directory");
            let link = fixture.0.join("link");
            symlink(&private, &link).expect("create symbolic link");

            for path in [&link, &directory] {
                let error =
                    ensure_private_directory(path, uid).expect_err("reject insecure directory");
                assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
            }
            assert_eq!(
                fs::metadata(&directory)
                    .expect("metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o755
            );
            assert!(fs::symlink_metadata(&link)
                .expect("link metadata")
                .is_symlink());
        }

        #[test]
        fn rejects_a_directory_owned_by_a_different_uid() {
            let fixture = Fixture::new();
            // Compare against a different UID without needing chown or elevated permissions.
            let other_uid = rustix::process::geteuid().as_raw() ^ 1;
            let error =
                ensure_private_directory(&fixture.0, other_uid).expect_err("reject foreign owner");
            assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        }

        #[test]
        fn the_stable_path_ignores_the_temporary_folder() {
            let uid = rustix::process::geteuid().as_raw();
            let root = fs::canonicalize(SHORT_ROOT).expect("resolve short root");
            let path = short_socket_path_in("bs-stable", Path::new(SHORT_ROOT), uid)
                .expect("resolve stable path");
            assert_eq!(
                path,
                root.join(format!("brachio-{uid}")).join("bs-stable.sock")
            );
            // The folder a client was started with decides the older place, never the new one.
            let other = socket_path_in(
                "bs-stable",
                Path::new(SHORT_ROOT),
                Path::new(SHORT_ROOT),
                uid,
            )
            .expect("resolve path in another folder");
            assert_ne!(path, other);
            if cfg!(target_os = "macos") {
                assert_eq!(super::socket_path("bs-stable").expect("resolve"), path);
            }
        }

        #[test]
        fn an_older_place_must_pass_the_owner_checks() {
            // A short folder, so the socket path fits as it does in a real temporary folder.
            let fixture = Fixture(PathBuf::from(format!(
                "{SHORT_ROOT}/bd-{}",
                &uuid::Uuid::new_v4().simple().to_string()[..8]
            )));
            DirBuilder::new()
                .mode(0o700)
                .create(&fixture.0)
                .expect("create fixture");
            let uid = rustix::process::geteuid().as_raw();
            assert_eq!(older_socket_path_in("bs-old", &fixture.0, uid), None);
            let directory = fs::canonicalize(&fixture.0)
                .expect("resolve fixture")
                .join("brachio-runtime");
            DirBuilder::new()
                .mode(0o755)
                .create(&directory)
                .expect("create open folder");
            assert_eq!(older_socket_path_in("bs-old", &fixture.0, uid), None);
            fs::set_permissions(&directory, Permissions::from_mode(0o700)).expect("close folder");
            assert_eq!(
                older_socket_path_in("bs-old", &fixture.0, uid),
                Some(directory.join("bs-old.sock"))
            );
            assert_eq!(older_socket_path_in("../bs", &fixture.0, uid), None);
        }

        #[test]
        fn rejects_a_nonsticky_writable_parent() {
            let fixture = Fixture::new();
            fs::set_permissions(&fixture.0, Permissions::from_mode(0o777))
                .expect("set writable mode");
            let uid = rustix::process::geteuid().as_raw();
            let error =
                trusted_temp_directory(&fixture.0, uid).expect_err("reject replaceable parent");
            assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};

    use interprocess::local_socket::traits::tokio::Listener as _;

    use super::{connect, listen, platform, reclaim, take};
    use std::io;

    #[test]
    fn rejects_unsafe_unix_endpoint_names() {
        for endpoint in ["", "../escape", "nested/path", r"nested\\path"] {
            assert_eq!(
                listen(endpoint).err().map(|error| error.kind()),
                Some(io::ErrorKind::InvalidInput),
                "endpoint: {endpoint}"
            );
        }
    }

    #[tokio::test]
    async fn unix_socket_smoke_connects_and_reclaims() {
        let endpoint = format!("bs-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let listener = listen(&endpoint).expect("listen on owner-only socket");
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        let metadata = std::fs::symlink_metadata(path).expect("socket metadata");
        assert!(metadata.file_type().is_socket());
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        let client = connect(&endpoint).await.expect("connect to runtime");
        let server = listener.accept().await.expect("accept connection");
        drop(client);
        drop(server);
        drop(listener);
        reclaim(&endpoint).expect("reclaim socket");
    }

    fn unique_endpoint() -> String {
        format!("bt-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
    }

    // Run only in a child so the parent knows that every descriptor owned by that process is
    // closed before testing recovery. Other tests can start subprocesses concurrently.
    #[test]
    fn leave_socket_in_child() {
        if let Some(path) = std::env::var_os("BRACHIO_TEST_DEAD_SOCKET") {
            let _listener = std::os::unix::net::UnixListener::bind(path).expect("bind socket");
        }
    }

    /// Describe the socket at `path` for a failure message: whether the file exists and what it
    /// is, whether a connection is answered, the lock file, this process, and who holds the
    /// socket open. Only call it after a failure, because it starts `lsof`.
    fn socket_diagnostics(path: &std::path::Path) -> String {
        use std::fmt::Write as _;

        let mut text = format!("pid: {}\nsocket: {}\n", std::process::id(), path.display());
        match std::fs::symlink_metadata(path) {
            Ok(metadata) => {
                let modified = metadata.modified().map_or_else(
                    |error| format!("unknown ({error})"),
                    |time| format!("{time:?}"),
                );
                let _ = writeln!(
                    text,
                    "file: socket={} regular={} symlink={} mode={:o} modified={modified}",
                    metadata.file_type().is_socket(),
                    metadata.file_type().is_file(),
                    metadata.file_type().is_symlink(),
                    metadata.permissions().mode() & 0o777,
                );
            }
            Err(error) => {
                let _ = writeln!(text, "file: missing ({:?}: {error})", error.kind());
            }
        }
        match std::os::unix::net::UnixStream::connect(path) {
            Ok(_) => text.push_str("connect: accepted (a listener holds the socket)\n"),
            Err(error) => {
                let _ = writeln!(
                    text,
                    "connect: failed kind={:?} os_error={:?} ({error})",
                    error.kind(),
                    error.raw_os_error()
                );
            }
        }
        let lock = format!("{}.lock", path.display());
        let _ = writeln!(
            text,
            "lock: {lock} exists={}",
            std::path::Path::new(&lock).exists()
        );
        match std::process::Command::new("lsof").arg(path).output() {
            Ok(output) => {
                let listing = String::from_utf8_lossy(&output.stdout);
                let lines: Vec<&str> = listing.lines().take(10).collect();
                if lines.is_empty() {
                    let _ = writeln!(
                        text,
                        "lsof: no process holds the socket ({})",
                        output.status
                    );
                } else {
                    let _ = writeln!(text, "lsof:\n{}", lines.join("\n"));
                }
            }
            Err(error) => {
                let _ = writeln!(text, "lsof: not run ({error})");
            }
        }
        text
    }

    fn leave_dead_socket(path: &std::path::Path) {
        let module = module_path!().split_once("::").expect("test module").1;
        let test = format!("{module}::leave_socket_in_child");
        let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args(["--exact", &test])
            .env("BRACHIO_TEST_DEAD_SOCKET", path)
            .status()
            .expect("start socket owner");
        assert!(status.success(), "socket owner failed: {status}");
        assert!(path.exists(), "socket owner did not leave a socket");
    }

    #[tokio::test]
    async fn take_reuses_the_socket_a_dead_process_left() {
        let endpoint = unique_endpoint();
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        leave_dead_socket(&path);
        let listener = match take(&endpoint).await {
            Ok(listener) => listener,
            Err(error) => panic!(
                "take over the dead socket failed: {error:?}\n{}",
                socket_diagnostics(&path)
            ),
        };
        let client = connect(&endpoint).await.expect("connect to the new owner");
        drop(client);
        drop(listener);
        let _ = reclaim(&endpoint);
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    #[tokio::test]
    async fn take_leaves_the_socket_of_a_live_owner_alone() {
        let endpoint = unique_endpoint();
        let owner = listen(&endpoint).expect("listen as the owner");
        let error = take(&endpoint).await.expect_err("refuse a second owner");
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
        let client = connect(&endpoint).await.expect("the owner still answers");
        let server = owner.accept().await.expect("accept");
        drop((client, server, owner));
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    #[tokio::test]
    async fn diagnostics_name_the_socket_and_the_connect_result_of_a_live_listener() {
        let endpoint = unique_endpoint();
        let owner = listen(&endpoint).expect("listen as the owner");
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        let error = take(&endpoint).await.expect_err("refuse a second owner");
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
        let report = socket_diagnostics(&path);
        assert!(report.contains(&path.display().to_string()), "{report}");
        assert!(report.contains("socket=true"), "{report}");
        assert!(report.contains("connect: accepted"), "{report}");
        assert!(
            report.contains(&format!("pid: {}", std::process::id())),
            "{report}"
        );
        assert!(report.contains("lock: "), "{report}");
        assert!(report.contains("lsof"), "{report}");
        drop(owner);
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    #[tokio::test]
    async fn take_leaves_one_listener_when_two_processes_start_together() {
        let endpoint = unique_endpoint();
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        leave_dead_socket(&path);
        let (first, second) = tokio::join!(take(&endpoint), take(&endpoint));
        let winners = [&first, &second]
            .iter()
            .filter(|result| result.is_ok())
            .count();
        assert_eq!(
            winners,
            1,
            "{first:?} {second:?}\n{}",
            socket_diagnostics(&path)
        );
        let loser = if first.is_ok() { &second } else { &first };
        assert_eq!(
            loser.as_ref().err().map(io::Error::kind),
            Some(io::ErrorKind::AddrInUse),
            "{first:?} {second:?}\n{}",
            socket_diagnostics(&path)
        );
        drop((first, second));
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    #[tokio::test]
    async fn duplicated_listener_keeps_the_original_socket_alive() {
        let endpoint = unique_endpoint();
        let path = platform::socket_path(&endpoint).expect("resolve socket path");
        let owner = std::os::unix::net::UnixListener::bind(&path).expect("bind socket");
        let duplicate = owner.try_clone().expect("duplicate socket descriptor");
        drop(owner);
        let (first, second) = tokio::join!(take(&endpoint), take(&endpoint));
        assert_eq!(
            first.err().map(|error| error.kind()),
            Some(io::ErrorKind::AddrInUse)
        );
        assert_eq!(
            second.err().map(|error| error.kind()),
            Some(io::ErrorKind::AddrInUse)
        );
        drop(duplicate);
        let _ = reclaim(&endpoint);
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    /// A runtime that an earlier version started under `TMPDIR` is still found and still blocks a
    /// second runtime for the same endpoint.
    #[cfg(target_os = "macos")]
    mod older_place {
        use std::os::unix::fs::DirBuilderExt;

        use interprocess::local_socket::tokio::prelude::*;
        use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName};

        use super::super::{connect, listen, platform};

        struct Older {
            endpoint: String,
            listener: Option<interprocess::local_socket::tokio::Listener>,
            path: std::path::PathBuf,
        }

        impl Older {
            fn start() -> Self {
                Self::start_in(&std::env::temp_dir())
            }

            fn start_in(folder: &std::path::Path) -> Self {
                let endpoint = format!("bo-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                let directory = std::fs::canonicalize(folder)
                    .expect("resolve temp folder")
                    .join("brachio-runtime");
                let _ = std::fs::DirBuilder::new().mode(0o700).create(&directory);
                let path = directory.join(format!("{endpoint}.sock"));
                let listener = ListenerOptions::new()
                    .name(path.clone().to_fs_name::<GenericFilePath>().expect("name"))
                    .create_tokio()
                    .expect("listen at the older place");
                Self {
                    endpoint,
                    listener: Some(listener),
                    path,
                }
            }
        }

        impl Drop for Older {
            fn drop(&mut self) {
                self.listener = None;
                let _ = std::fs::remove_file(&self.path);
            }
        }

        #[tokio::test]
        async fn a_client_reaches_a_runtime_at_the_older_place() {
            let older = Older::start();
            let current = platform::socket_path(&older.endpoint).expect("resolve");
            assert_ne!(current, older.path);
            let client = connect(&older.endpoint)
                .await
                .expect("connect to older runtime");
            let server = older
                .listener
                .as_ref()
                .expect("listener")
                .accept()
                .await
                .expect("accept");
            drop((client, server));
        }

        #[tokio::test]
        async fn changed_tmpdir_still_reaches_a_finder_runtime() {
            const TARGET: &str = "BRACHIO_TEST_FINDER_ENDPOINT";
            if let Ok(endpoint) = std::env::var(TARGET) {
                assert_ne!(
                    std::fs::canonicalize(std::env::temp_dir()).expect("test TMPDIR"),
                    std::fs::canonicalize(
                        platform::mac_user_temp_dir().expect("Finder temp directory")
                    )
                    .expect("Finder temp directory exists"),
                );
                connect(&endpoint)
                    .await
                    .expect("connect with different TMPDIR");
                return;
            }
            let older =
                Older::start_in(platform::mac_user_temp_dir().expect("Finder temp directory"));
            let module = module_path!().split_once("::").expect("test module").1;
            let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
                .args([
                    "--exact",
                    &format!("{module}::changed_tmpdir_still_reaches_a_finder_runtime"),
                ])
                .env("TMPDIR", "/tmp")
                .env(TARGET, &older.endpoint)
                .status()
                .expect("run test client");
            assert!(status.success());
        }

        #[tokio::test]
        async fn the_path_and_the_lock_work_while_an_older_runtime_serves() {
            let older = Older::start();
            let path = platform::socket_path(&older.endpoint).expect("resolve path");
            let lock = platform::lock(&older.endpoint)
                .await
                .expect("take the lock");
            drop(lock);
            let _ = std::fs::remove_file(format!("{}.lock", path.display()));
        }

        #[tokio::test]
        async fn a_new_runtime_is_refused_while_one_serves_the_older_place() {
            let older = Older::start();
            let error = listen(&older.endpoint).expect_err("refuse a second runtime");
            assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
            assert!(!platform::socket_path(&older.endpoint)
                .expect("resolve")
                .exists());
        }

        #[tokio::test]
        async fn a_dead_socket_at_the_older_place_does_not_block_a_new_runtime() {
            let older = Older::start();
            let path = older.path.clone();
            let endpoint = older.endpoint.clone();
            drop(older);
            super::leave_dead_socket(&path);
            let listener = match listen(&endpoint) {
                Ok(listener) => listener,
                Err(error) => panic!(
                    "listen despite the dead leftover failed: {error:?}\n{}",
                    super::socket_diagnostics(&path)
                ),
            };
            drop(listener);
            let _ = super::super::reclaim(&endpoint);
            let _ = std::fs::remove_file(&path);
        }
    }
}
