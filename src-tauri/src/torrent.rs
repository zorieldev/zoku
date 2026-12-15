use regex::Regex;
use rss::Channel;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct TorrentItem {
    pub title: String,
    pub view_url: String,
    pub download_url: String,
    pub magnet: String,
    pub size: String,
    pub date: String,
    pub seeders: u32,
    pub leechers: u32,
    pub downloads: u32,
    pub fansub: String,
    pub resolution: String,
    pub is_hevc: bool,
    pub category: String,
    pub info_hash: String,
}

fn fansub_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\[([^\]]+)\]").unwrap())
}

fn resolution_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b(2160p|1080p|720p|480p|360p)\b").unwrap())
}

fn extract_fansub(title: &str) -> String {
    fansub_re()
        .captures(title)
        .and_then(|captures| captures.get(1))
        .map(|match_group| match_group.as_str().to_string())
        .unwrap_or_else(|| "Unknown".to_string())
}

fn extract_resolution(title: &str) -> String {
    resolution_re()
        .find(title)
        .map(|match_group| match_group.as_str().to_string())
        .unwrap_or_else(|| "Unknown".to_string())
}

fn check_hevc(title: &str) -> bool {
    let lower = title.to_lowercase();
    lower.contains("hevc") || lower.contains("x265")
}

fn get_extension_value(item: &rss::Item, namespace: &str, field: &str) -> String {
    item.extensions()
        .get(namespace)
        .and_then(|extension| extension.get(field))
        .and_then(|values| values.first())
        .and_then(|value| value.value())
        .unwrap_or("")
        .to_string()
}

fn build_magnet(info_hash: &str, title: &str) -> String {
    if info_hash.is_empty() {
        return String::new();
    }

    format!(
        "magnet:?xt=urn:btih:{}&dn={}",
        info_hash,
        urlencoding::encode(title)
    )
}

fn looks_like_html_or_block_page(bytes: &[u8]) -> bool {
    let prefix_len = bytes.len().min(512);
    let head = String::from_utf8_lossy(&bytes[..prefix_len]).to_ascii_lowercase();
    let trimmed = head.trim_start();
    trimmed.starts_with("<!doctype html")
        || trimmed.starts_with("<html")
        || head.contains("<html")
        || head.contains("cloudflare")
        || head.contains("attention required")
        || head.contains("access denied")
        || head.contains("just a moment")
}

fn parse_nyaa_rss_bytes(bytes: &[u8]) -> Result<Vec<TorrentItem>, String> {
    let channel = Channel::read_from(bytes).map_err(|_| {
        if looks_like_html_or_block_page(bytes) {
            "NYAA_BLOCKED_OR_HTML: Nyaa devolvio una pagina HTML en lugar de RSS (posible bloqueo o proteccion activa).".to_string()
        } else {
            "NYAA_INVALID_RSS: La respuesta de Nyaa no es un feed RSS valido.".to_string()
        }
    })?;

    let items: Vec<TorrentItem> = channel
        .items()
        .iter()
        .map(|item| {
            let title = item.title().unwrap_or("").to_string();
            let download_url = item.link().unwrap_or("").to_string();
            let view_url = item
                .guid()
                .map(|guid| guid.value().to_string())
                .unwrap_or_else(|| download_url.clone());
            let date = item.pub_date().unwrap_or("").to_string();

            let namespace = "nyaa";
            let info_hash = get_extension_value(item, namespace, "infoHash");
            let size = get_extension_value(item, namespace, "size");
            let seeders = get_extension_value(item, namespace, "seeders")
                .parse::<u32>()
                .unwrap_or(0);
            let leechers = get_extension_value(item, namespace, "leechers")
                .parse::<u32>()
                .unwrap_or(0);
            let downloads = get_extension_value(item, namespace, "downloads")
                .parse::<u32>()
                .unwrap_or(0);
            let category = get_extension_value(item, namespace, "category");

            let magnet = build_magnet(&info_hash, &title);
            let fansub = extract_fansub(&title);
            let resolution = extract_resolution(&title);
            let is_hevc = check_hevc(&title);

            TorrentItem {
                title,
                view_url,
                download_url,
                magnet,
                size,
                date,
                seeders,
                leechers,
                downloads,
                fansub,
                resolution,
                is_hevc,
                category,
                info_hash,
            }
        })
        .collect();

    Ok(items)
}

fn classify_nyaa_response(
    status: reqwest::StatusCode,
    bytes: &[u8],
) -> Result<Vec<TorrentItem>, String> {
    if !status.is_success() {
        if looks_like_html_or_block_page(bytes) {
            return Err("NYAA_BLOCKED_OR_HTML: Nyaa devolvio una pagina HTML en lugar de RSS (posible bloqueo o proteccion activa).".to_string());
        }
        return Err(format!("Nyaa devolvio un estado invalido: HTTP {status}"));
    }

    parse_nyaa_rss_bytes(bytes)
}

async fn fetch_nyaa_inner(
    client: &reqwest::Client,
    query: String,
    fansub: String,
    category: String,
) -> Result<Vec<TorrentItem>, String> {
    let mut params = vec![
        "page=rss".to_string(),
        format!("c={}", category),
        "f=0".to_string(),
    ];

    let full_query = if !fansub.is_empty() {
        if query.is_empty() {
            format!("[{}]", fansub)
        } else {
            format!("[{}] {}", fansub, query)
        }
    } else {
        query.clone()
    };

    if !full_query.is_empty() {
        params.push(format!("q={}", urlencoding::encode(&full_query)));
    }

    let url = format!("https://nyaa.si/?{}", params.join("&"));

    let response = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|error| format!("Error de conexion con Nyaa: {error}"))?;
    let status = response.status();
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Error leyendo respuesta de Nyaa: {error}"))?;

    classify_nyaa_response(status, &bytes[..])
}

#[tauri::command]
pub async fn fetch_nyaa(
    client: tauri::State<'_, reqwest::Client>,
    query: String,
    fansub: String,
    category: Option<String>,
) -> Result<Vec<TorrentItem>, String> {
    // Categoría 1_2 (English-translated) por defecto.
    let cat = category.unwrap_or_else(|| "1_2".to_string());
    fetch_nyaa_inner(&client, query, fansub, cat).await
}

#[tauri::command]
pub async fn query_anilist(
    client: tauri::State<'_, reqwest::Client>,
    query: String,
    variables: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let response = client
        .post("https://graphql.anilist.co/")
        .timeout(std::time::Duration::from_secs(12))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "query": query,
            "variables": variables
        }))
        .send()
        .await
        .map_err(|error| error.to_string())?;

    let status = response.status();
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(60);

    let body = response.text().await.map_err(|error| error.to_string())?;

    if status.as_u16() == 429 {
        return Err(format!("AniList HTTP 429: Rate limited. Retry-After: {}", retry_after));
    }

    if !status.is_success() {
        return Err(format!("AniList HTTP {}: {}", status.as_u16(), body));
    }

    let json: serde_json::Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;

    if let Some(errors) = json.get("errors") {
        let message = errors
            .as_array()
            .and_then(|entries| entries.first())
            .and_then(|entry| entry.get("message"))
            .and_then(|message| message.as_str())
            .unwrap_or("AniList devolvio un error GraphQL.");
        return Err(message.to_string());
    }

    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::{classify_nyaa_response, parse_nyaa_rss_bytes};
    use reqwest::StatusCode;

    #[test]
    fn valid_empty_rss_returns_empty_vec() {
        let rss = br#"<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Nyaa</title></channel></rss>"#;
        let items = parse_nyaa_rss_bytes(rss).unwrap();
        assert!(items.is_empty());
    }

    #[test]
    fn html_block_response_returns_blocked_error() {
        let html = b"<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Cloudflare</body></html>";
        let err = parse_nyaa_rss_bytes(html).unwrap_err();
        assert!(err.contains("NYAA_BLOCKED_OR_HTML"));
    }

    #[test]
    fn http_403_and_503_block_pages_return_blocked_error() {
        let cloudflare_403 = b"<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Access denied</body></html>";
        let err_403 = classify_nyaa_response(StatusCode::FORBIDDEN, cloudflare_403).unwrap_err();
        assert!(err_403.contains("NYAA_BLOCKED_OR_HTML"));

        let challenge_503 = b"<html><head><title>Just a moment...</title></head></html>";
        let err_503 = classify_nyaa_response(StatusCode::SERVICE_UNAVAILABLE, challenge_503).unwrap_err();
        assert!(err_503.contains("NYAA_BLOCKED_OR_HTML"));

        let plain_500 = b"Internal Server Error";
        let err_500 = classify_nyaa_response(StatusCode::INTERNAL_SERVER_ERROR, plain_500).unwrap_err();
        assert!(err_500.contains("500"));
        assert!(!err_500.contains("NYAA_BLOCKED_OR_HTML"));
    }

    #[test]
    fn invalid_non_rss_payload_returns_invalid_rss_error() {
        let garbage = b"not xml or rss at all";
        let err = parse_nyaa_rss_bytes(garbage).unwrap_err();
        assert!(err.contains("NYAA_INVALID_RSS"));
    }
}
