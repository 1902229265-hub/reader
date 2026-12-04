use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::{oneshot, Mutex};
use url::{Host, Url};

const DNS_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(60);
const PRECANCEL_TTL: Duration = Duration::from_secs(60);

const MAX_REQUEST_ID_LEN: usize = 128;
const MAX_API_KEY_LEN: usize = 512;
const MAX_REQUEST_BODY_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_MODEL_LEN: usize = 128;
const MAX_MESSAGES_COUNT: usize = 20;
const MAX_SINGLE_MESSAGE_CHARS: usize = 32_000;
const MAX_TOTAL_MESSAGE_CHARS: usize = 120_000;

enum RequestEntry {
    Active(oneshot::Sender<()>),
    PreCanceled(Instant),
}

#[derive(Default)]
struct AiProxyState {
    requests: Mutex<HashMap<String, RequestEntry>>,
}

#[derive(Serialize)]
struct AiProxyResponse {
    status: u16,
    body: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum AiRole {
    System,
    User,
    Assistant,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AiMessage {
    role: AiRole,
    content: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum AiResponseFormatType {
    JsonObject,
    Text,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AiResponseFormat {
    #[serde(rename = "type")]
    kind: AiResponseFormatType,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AiChatBody {
    model: String,
    messages: Vec<AiMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<AiResponseFormat>,
}

fn prune_stale_precanceled(map: &mut HashMap<String, RequestEntry>) {
    map.retain(|_, entry| match entry {
        RequestEntry::Active(_) => true,
        RequestEntry::PreCanceled(ts) => ts.elapsed() < PRECANCEL_TTL,
    });
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // 显式兼容例外：198.18.0.0/15 常用于本地代理软件的 Fake-IP 池；
    // 注意：开启系统代理且由代理远程解析 DNS 时，本机无法约束代理远端的目标 IP 解析边界。
    if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
        return false;
    }
    if ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast() {
        return true;
    }
    // 0.0.0.0/8 未指定网段
    if o[0] == 0 {
        return true;
    }
    // 100.64.0.0/10 共享地址空间（CGNAT）
    if o[0] == 100 && (o[1] & 0b1100_0000) == 64 {
        return true;
    }
    false
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    let segs = ip.segments();
    // fc00::/7 唯一本地地址（ULA）
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // fe80::/10 链路本地地址
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    false
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

fn validate_endpoint_url(raw_url: &str) -> Result<(Url, String, u16, Option<IpAddr>), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("INVALID_URL".to_string());
    }
    let lower_raw = trimmed.to_ascii_lowercase();
    if lower_raw.contains("%2e") || lower_raw.contains("%2f") || lower_raw.contains('\\') {
        return Err("INVALID_PATH".to_string());
    }

    let parsed = Url::parse(trimmed).map_err(|_| "INVALID_URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("HTTPS_REQUIRED".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL_CREDENTIALS_FORBIDDEN".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("URL_QUERY_OR_FRAGMENT_FORBIDDEN".to_string());
    }

    let segments = parsed
        .path_segments()
        .ok_or_else(|| "INVALID_PATH".to_string())?;
    for seg in segments {
        if seg == ".." || seg == "." {
            return Err("PATH_TRAVERSAL_FORBIDDEN".to_string());
        }
    }
    let normalized_path = parsed.path().trim_end_matches('/');
    if !normalized_path.ends_with("/chat/completions") {
        return Err("INVALID_ENDPOINT_PATH".to_string());
    }

    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "INVALID_PORT".to_string())?;

    match parsed.host() {
        Some(Host::Ipv4(v4)) => {
            if is_blocked_ipv4(v4) {
                return Err("BLOCKED_HOST_IP".to_string());
            }
            Ok((parsed, v4.to_string(), port, Some(IpAddr::V4(v4))))
        }
        Some(Host::Ipv6(v6)) => {
            if is_blocked_ipv6(v6) {
                return Err("BLOCKED_HOST_IP".to_string());
            }
            Ok((parsed, v6.to_string(), port, Some(IpAddr::V6(v6))))
        }
        Some(Host::Domain(domain)) => {
            let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty()
                || host == "localhost"
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || host.ends_with(".internal")
            {
                return Err("BLOCKED_HOST_DOMAIN".to_string());
            }
            Ok((parsed, host, port, None))
        }
        None => Err("INVALID_HOST".to_string()),
    }
}

fn validate_api_key(api_key: &str) -> Result<String, String> {
    let trimmed = api_key.trim();
    if trimmed.len() > MAX_API_KEY_LEN {
        return Err("INVALID_API_KEY".to_string());
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("INVALID_API_KEY".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_and_reserialize_body(raw_body: &str) -> Result<String, String> {
    if raw_body.len() > MAX_REQUEST_BODY_BYTES {
        return Err("REQUEST_BODY_TOO_LARGE".to_string());
    }

    let parsed: AiChatBody =
        serde_json::from_str(raw_body).map_err(|_| "INVALID_REQUEST_BODY".to_string())?;

    let model_trimmed = parsed.model.trim();
    if model_trimmed.is_empty() || model_trimmed.len() > MAX_MODEL_LEN {
        return Err("INVALID_MODEL".to_string());
    }
    if parsed.stream == Some(true) {
        return Err("STREAM_NOT_ALLOWED".to_string());
    }
    if let Some(t) = parsed.temperature {
        if !t.is_finite() || !(0.0..=2.0).contains(&t) {
            return Err("INVALID_TEMPERATURE".to_string());
        }
    }
    if let Some(p) = parsed.top_p {
        if !p.is_finite() || !(0.0..=1.0).contains(&p) {
            return Err("INVALID_TOP_P".to_string());
        }
    }
    if parsed.messages.is_empty() || parsed.messages.len() > MAX_MESSAGES_COUNT {
        return Err("INVALID_MESSAGES".to_string());
    }

    let mut total_chars: usize = 0;
    for msg in &parsed.messages {
        let len = msg.content.chars().count();
        if len > MAX_SINGLE_MESSAGE_CHARS {
            return Err("MESSAGE_TOO_LARGE".to_string());
        }
        total_chars = total_chars.saturating_add(len);
        if total_chars > MAX_TOTAL_MESSAGE_CHARS {
            return Err("MESSAGES_TOTAL_TOO_LARGE".to_string());
        }
    }

    serde_json::to_string(&parsed).map_err(|_| "SERIALIZE_FAILED".to_string())
}

async fn execute_ai_proxy(
    raw_url: String,
    raw_api_key: String,
    raw_body: String,
) -> Result<AiProxyResponse, String> {
    let (parsed_url, host, port, literal_ip) = validate_endpoint_url(&raw_url)?;
    let api_key = validate_api_key(&raw_api_key)?;
    let clean_body = validate_and_reserialize_body(&raw_body)?;

    let mut client_builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT);

    if literal_ip.is_none() {
        let resolved_iter = tokio::time::timeout(
            DNS_TIMEOUT,
            tokio::net::lookup_host((host.as_str(), port)),
        )
        .await
        .map_err(|_| "DNS_TIMEOUT".to_string())?
        .map_err(|_| "DNS_LOOKUP_FAILED".to_string())?;

        let mut validated_addrs: Vec<SocketAddr> = Vec::new();
        for addr in resolved_iter {
            if is_blocked_ip(addr.ip()) {
                return Err("BLOCKED_RESOLVED_IP".to_string());
            }
            validated_addrs.push(addr);
        }
        if validated_addrs.is_empty() {
            return Err("DNS_NO_RECORDS".to_string());
        }
        // 锁定连接至刚校验通过的 IP 列表，保留原域名用于 Host、TLS SNI 与证书校验
        client_builder = client_builder.resolve_to_addrs(&host, &validated_addrs);
    }

    let client = client_builder
        .build()
        .map_err(|_| "CLIENT_BUILD_FAILED".to_string())?;

    let mut req = client
        .post(parsed_url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(clean_body);

    if !api_key.is_empty() {
        req = req.bearer_auth(&api_key);
    }

    let mut resp = req.send().await.map_err(|err| {
        if err.is_timeout() {
            "REQUEST_TIMEOUT".to_string()
        } else if err.is_connect() {
            "CONNECT_FAILED".to_string()
        } else {
            "NETWORK_ERROR".to_string()
        }
    })?;

    let status = resp.status();
    if !status.is_success() {
        // 非 2xx 不透传上游原始报错正文，避免敏感信息或不可控内容外泄
        return Ok(AiProxyResponse {
            status: status.as_u16(),
            body: String::new(),
        });
    }

    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|err| {
        if err.is_timeout() {
            "REQUEST_TIMEOUT".to_string()
        } else {
            "RESPONSE_READ_ERROR".to_string()
        }
    })? {
        if buf.len().saturating_add(chunk.len()) > MAX_RESPONSE_BODY_BYTES {
            return Err("RESPONSE_BODY_TOO_LARGE".to_string());
        }
        buf.extend_from_slice(&chunk);
    }

    let body = String::from_utf8(buf).map_err(|_| "INVALID_RESPONSE_ENCODING".to_string())?;
    Ok(AiProxyResponse {
        status: status.as_u16(),
        body,
    })
}

#[tauri::command]
async fn ai_chat_proxy(
    request_id: String,
    url: String,
    api_key: String,
    body: String,
    state: State<'_, AiProxyState>,
) -> Result<AiProxyResponse, String> {
    if request_id.is_empty() || request_id.len() > MAX_REQUEST_ID_LEN {
        return Err("INVALID_REQUEST_ID".to_string());
    }

    let (tx, mut rx) = oneshot::channel::<()>();
    {
        let mut map = state.requests.lock().await;
        prune_stale_precanceled(&mut map);
        match map.get(&request_id) {
            Some(RequestEntry::PreCanceled(_)) => {
                map.remove(&request_id);
                return Err("REQUEST_CANCELED".to_string());
            }
            Some(RequestEntry::Active(_)) => {
                return Err("DUPLICATE_REQUEST_ID".to_string());
            }
            None => {
                map.insert(request_id.clone(), RequestEntry::Active(tx));
            }
        }
    }

    let result = tokio::select! {
        _ = &mut rx => Err("REQUEST_CANCELED".to_string()),
        res = execute_ai_proxy(url, api_key, body) => res,
    };

    {
        let mut map = state.requests.lock().await;
        map.remove(&request_id);
    }

    result
}

#[tauri::command]
async fn ai_chat_cancel(
    request_id: String,
    state: State<'_, AiProxyState>,
) -> Result<(), String> {
    if request_id.is_empty() || request_id.len() > MAX_REQUEST_ID_LEN {
        return Ok(());
    }

    let mut map = state.requests.lock().await;
    prune_stale_precanceled(&mut map);
    match map.remove(&request_id) {
        Some(RequestEntry::Active(tx)) => {
            let _ = tx.send(());
        }
        Some(RequestEntry::PreCanceled(ts)) => {
            map.insert(request_id, RequestEntry::PreCanceled(ts));
        }
        None => {
            map.insert(request_id, RequestEntry::PreCanceled(Instant::now()));
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AiProxyState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![ai_chat_proxy, ai_chat_cancel])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
