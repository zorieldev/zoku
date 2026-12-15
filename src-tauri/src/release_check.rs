use std::time::Duration;

use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/Zorieldev/zoku/releases/latest";
const GITHUB_RELEASES_FALLBACK_URL: &str = "https://github.com/Zorieldev/zoku/releases";
const GITHUB_RELEASES_ALLOWED_PREFIX: &str = "https://github.com/zorieldev/zoku/releases/";
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const MAX_NOTES_CHARS: usize = 4000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseUpdateInfo {
    pub version: String,
    pub current_version: String,
    pub release_url: String,
    pub body: String,
    pub published_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitHubLatestRelease {
    tag_name: String,
    html_url: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

fn strip_v_prefix(raw: &str) -> &str {
    raw.trim().trim_start_matches(['v', 'V'])
}

pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = strip_v_prefix(raw);
    let without_build = trimmed.split('+').next()?.trim();
    if without_build.is_empty() {
        return None;
    }
    let (core, has_prerelease) = match without_build.split_once('-') {
        Some((c, pre)) => (c, !pre.trim().is_empty()),
        None => (without_build, false),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, has_prerelease))
}

pub(crate) fn is_newer_version(current: &str, candidate: &str) -> bool {
    let Some((cur_maj, cur_min, cur_pat, cur_pre)) = parse_semver(current) else {
        return false;
    };
    let Some((cand_maj, cand_min, cand_pat, cand_pre)) = parse_semver(candidate) else {
        return false;
    };

    let cur_core = (cur_maj, cur_min, cur_pat);
    let cand_core = (cand_maj, cand_min, cand_pat);

    if cand_core > cur_core {
        return true;
    }
    if cand_core == cur_core && cur_pre && !cand_pre {
        return true;
    }
    false
}

pub(crate) fn sanitize_release_url(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some(url)
            if url
                .get(..GITHUB_RELEASES_ALLOWED_PREFIX.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(GITHUB_RELEASES_ALLOWED_PREFIX)) =>
        {
            url.to_string()
        }
        _ => GITHUB_RELEASES_FALLBACK_URL.to_string(),
    }
}

fn truncate_notes(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or_default().trim();
    if trimmed.chars().count() <= MAX_NOTES_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX_NOTES_CHARS).collect();
    out.push('…');
    out
}

#[tauri::command]
pub(crate) async fn check_latest_release(
    app: AppHandle,
    client: State<'_, reqwest::Client>,
) -> Result<Option<ReleaseUpdateInfo>, String> {
    let current_version = app.package_info().version.to_string();

    let mut response = client
        .get(GITHUB_LATEST_RELEASE_API)
        .timeout(REQUEST_TIMEOUT)
        .header("User-Agent", format!("Zoku/{current_version}"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| format!("GitHub request failed: {error}"))?;

    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(format!("GitHub API HTTP {}", status.as_u16()));
    }

    if response
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return Err("GitHub release payload too large".to_string());
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Failed reading release payload: {error}"))?
    {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("GitHub release payload too large".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }

    let release: GitHubLatestRelease = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid release JSON: {error}"))?;

    if release.draft || release.prerelease {
        return Ok(None);
    }

    if !is_newer_version(&current_version, &release.tag_name) {
        return Ok(None);
    }

    Ok(Some(ReleaseUpdateInfo {
        version: strip_v_prefix(&release.tag_name).to_string(),
        current_version,
        release_url: sanitize_release_url(release.html_url.as_deref()),
        body: truncate_notes(release.body.as_deref()),
        published_at: release.published_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions_correctly() {
        assert!(is_newer_version("1.0.0", "v1.0.1"));
        assert!(is_newer_version("1.0.0", "1.1.0"));
        assert!(is_newer_version("1.0.0", "V2.0.0"));
        assert!(is_newer_version("1.0.0-beta", "v1.0.0"));
        assert!(!is_newer_version("1.0.0", "v1.0.0"));
        assert!(!is_newer_version("1.0.1", "v1.0.0"));
        assert!(!is_newer_version("1.0.0", "v1.0.0-rc.1"));
        assert!(is_newer_version("1.0.0", "v1.0.1-rc.1"));
        assert!(!is_newer_version("1.0.0", "invalid-tag"));
    }

    #[test]
    fn sanitizes_release_urls_strictly() {
        assert_eq!(
            sanitize_release_url(Some("https://github.com/Zorieldev/zoku/releases/tag/v1.0.1")),
            "https://github.com/Zorieldev/zoku/releases/tag/v1.0.1"
        );
        assert_eq!(
            sanitize_release_url(Some("https://github.com/zorieldev/zoku/releases/tag/v1.2.0")),
            "https://github.com/zorieldev/zoku/releases/tag/v1.2.0"
        );
        assert_eq!(
            sanitize_release_url(Some("https://evil.example.com/payload.exe")),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(
            sanitize_release_url(Some("http://github.com/Zorieldev/zoku/releases/tag/v1.0.1")),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(sanitize_release_url(None), GITHUB_RELEASES_FALLBACK_URL);
    }
}
