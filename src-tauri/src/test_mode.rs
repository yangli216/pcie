use serde::Serialize;
use std::{env, fs, path::PathBuf};
use tauri::{AppHandle, Manager};

pub fn test_mode_enabled() -> bool {
    enabled_for(env::var("PCIE_TEST_MODE").ok().as_deref())
}

fn enabled_for(raw: Option<&str>) -> bool {
    raw == Some("1")
}

fn nonempty_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

pub(crate) fn driver_token_for(mode: bool, raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|value| mode && !value.is_empty())
}

pub(crate) fn driver_token() -> Option<String> {
    driver_token_for(
        test_mode_enabled(),
        env::var("PCIE_TEST_DRIVER_TOKEN").ok().as_deref(),
    )
    .map(str::to_owned)
}

fn test_data_dir() -> Result<Option<PathBuf>, String> {
    if !test_mode_enabled() {
        return Ok(None);
    }
    nonempty_env("PCIE_TEST_DATA_DIR")
        .map(|dir| {
            fs::create_dir_all(&dir)
                .and_then(|_| fs::canonicalize(dir))
                .map_err(|e| e.to_string())
        })
        .transpose()
}

pub fn resolve_app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match test_data_dir()? {
        Some(path) => Ok(path),
        None => app.path().app_data_dir().map_err(|e| e.to_string()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TestModeConfig {
    enabled: bool,
    bridge_port: u16,
    data_dir: Option<PathBuf>,
    regional_base_url: Option<String>,
    regional_org_code: Option<String>,
    mock_audio_capture: bool,
    driver_bridge_enabled: bool,
}

#[tauri::command]
pub(crate) fn get_test_mode_config() -> Result<Option<TestModeConfig>, String> {
    if !test_mode_enabled() {
        return Ok(None);
    }
    Ok(Some(TestModeConfig {
        enabled: true,
        bridge_port: crate::http_server::bridge_port(),
        data_dir: test_data_dir()?,
        regional_base_url: nonempty_env("PCIE_REGIONAL_BASE_URL"),
        regional_org_code: nonempty_env("PCIE_REGIONAL_ORG_CODE"),
        mock_audio_capture: env::var("PCIE_TEST_MOCK_AUDIO").as_deref() != Ok("0"),
        driver_bridge_enabled: driver_token().is_some(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_server::resolve_bridge_port;

    #[test]
    fn mode_requires_exact_opt_in_and_only_test_mode_uses_custom_port() {
        for raw in [None, Some(""), Some("0"), Some("true"), Some(" 1")] {
            assert!(!enabled_for(raw));
            assert_eq!(resolve_bridge_port(enabled_for(raw), Some("49152")), 8081);
        }
        assert!(enabled_for(Some("1")));
        for raw in [
            None,
            Some(""),
            Some("-3"),
            Some("x"),
            Some("0"),
            Some("65536"),
        ] {
            assert_eq!(resolve_bridge_port(true, raw), 8081);
        }
        for port in [1, 49152, 65535] {
            assert_eq!(resolve_bridge_port(true, Some(&port.to_string())), port);
        }
    }
}
