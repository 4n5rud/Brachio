//! Generates the Tauri context (config, icons, permissions) at build time.

fn main() {
    // On Windows this also embeds the app manifest in every target, unit-test executables included:
    // Tauri's menu code needs the Common Controls v6 named there to load.
    tauri_build::build();
}
