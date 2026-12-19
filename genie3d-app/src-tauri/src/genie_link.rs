use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{
    body::Incoming,
    header::{self, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use qrcode::{render::svg, QrCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Mutex},
};

const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_PENDING_IMAGES: usize = 20;
const MAX_IMAGE_PIXELS: u64 = 32_000_000;
const MAX_IMAGE_EDGE: u32 = 12_000;

const INDEX_HTML: &str = include_str!("../link-web/index.html");
const APP_CSS: &str = include_str!("../link-web/app.css");
const APP_JS: &str = include_str!("../link-web/app.js");
const MANIFEST: &str = include_str!("../link-web/manifest.webmanifest");
const SERVICE_WORKER: &str = include_str!("../link-web/sw.js");
const ICON_SVG: &str = include_str!("../link-web/icon.svg");

#[derive(Default)]
pub struct GenieLinkState {
    session: Mutex<Option<RunningSession>>,
    pending: Arc<Mutex<HashMap<String, PendingImage>>>,
}

struct RunningSession {
    info: GenieLinkSession,
    stop: Option<oneshot::Sender<()>>,
    enabled: Arc<AtomicBool>,
    stopped: Option<oneshot::Receiver<()>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenieLinkSession {
    url: String,
    qr_svg: String,
    port: u16,
}

struct PendingImage {
    remote: bool,
    name: String,
    mime_type: String,
    bytes: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageReadyEvent {
    transfer_id: String,
    name: String,
    size: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedImage {
    name: String,
    mime_type: String,
    data_base64: String,
}

#[derive(Clone)]
struct ServerContext {
    token: String,
    origin: String,
    enabled: Arc<AtomicBool>,
    pending: Arc<Mutex<HashMap<String, PendingImage>>>,
    app: AppHandle,
}

type HttpBody = Full<Bytes>;

#[derive(Serialize, Deserialize)]
struct SavedPairing {
    token: String,
    port: u16,
}

fn pairing_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("link-pairing.json"))
}

fn read_pairing(path: &std::path::Path) -> Result<Option<SavedPairing>, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Could not read remembered pairing: {error}")),
    };
    let saved: SavedPairing = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if saved.port == 0
        || saved.token.len() != 64
        || !saved.token.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err("Remembered pairing is invalid. Forget the phone and pair again.".into());
    }
    Ok(Some(saved))
}

fn random_hex(byte_count: usize) -> Result<String, String> {
    let mut bytes = vec![0u8; byte_count];
    getrandom::fill(&mut bytes)
        .map_err(|error| format!("Secure random generator failed: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn local_lan_ip() -> Result<Ipv4Addr, String> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .map_err(|error| format!("Could not inspect the local network: {error}"))?;
    socket
        .connect((Ipv4Addr::new(192, 0, 2, 1), 80))
        .map_err(|error| format!("Connect this computer to Wi-Fi or Ethernet: {error}"))?;
    match socket.local_addr().map_err(|error| error.to_string())?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Ok(ip),
        _ => Err("No reachable local-network address was found.".into()),
    }
}

fn constant_time_equal(left: &str, right: &str) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.as_bytes()
        .iter()
        .zip(right.as_bytes())
        .fold(0u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}

fn response(
    status: StatusCode,
    content_type: &'static str,
    body: impl Into<Bytes>,
) -> Response<HttpBody> {
    let mut response = Response::new(Full::new(body.into()));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"),
    );
    response
}

fn json_response(status: StatusCode, value: serde_json::Value) -> Response<HttpBody> {
    response(status, "application/json; charset=utf-8", value.to_string())
}

fn authorized(request: &Request<Incoming>, token: &str) -> bool {
    request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|candidate| constant_time_equal(candidate, token))
}

fn safe_filename(request: &Request<Incoming>, mime_type: &str) -> String {
    let extension = match mime_type {
        "image/png" => "png",
        "image/webp" => "webp",
        _ => "jpg",
    };
    let value = request
        .headers()
        .get("x-genie-filename")
        .and_then(|header| header.to_str().ok())
        .unwrap_or("phone-photo")
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
        })
        .take(80)
        .collect::<String>();
    if value.is_empty() {
        format!("phone-photo.{extension}")
    } else {
        value
    }
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    Some((
        u32::from_be_bytes(bytes[16..20].try_into().ok()?),
        u32::from_be_bytes(bytes[20..24].try_into().ok()?),
    ))
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0..3] != [0xff, 0xd8, 0xff] {
        return None;
    }
    let mut cursor = 2usize;
    while cursor + 4 <= bytes.len() {
        if bytes[cursor] != 0xff {
            cursor += 1;
            continue;
        }
        while cursor < bytes.len() && bytes[cursor] == 0xff {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }
        let marker = bytes[cursor];
        cursor += 1;
        if marker == 0xd8 || marker == 0xd9 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if cursor + 2 > bytes.len() {
            break;
        }
        let length = u16::from_be_bytes([bytes[cursor], bytes[cursor + 1]]) as usize;
        if length < 2 || cursor + length > bytes.len() {
            break;
        }
        if matches!(
            marker,
            0xc0 | 0xc1
                | 0xc2
                | 0xc3
                | 0xc5
                | 0xc6
                | 0xc7
                | 0xc9
                | 0xca
                | 0xcb
                | 0xcd
                | 0xce
                | 0xcf
        ) && length >= 7
        {
            let height = u16::from_be_bytes([bytes[cursor + 3], bytes[cursor + 4]]) as u32;
            let width = u16::from_be_bytes([bytes[cursor + 5], bytes[cursor + 6]]) as u32;
            return Some((width, height));
        }
        cursor += length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" => {
            let width = 1
                + u32::from(bytes[24])
                + (u32::from(bytes[25]) << 8)
                + (u32::from(bytes[26]) << 16);
            let height = 1
                + u32::from(bytes[27])
                + (u32::from(bytes[28]) << 8)
                + (u32::from(bytes[29]) << 16);
            Some((width, height))
        }
        b"VP8L" if bytes[20] == 0x2f => {
            let b0 = u32::from(bytes[21]);
            let b1 = u32::from(bytes[22]);
            let b2 = u32::from(bytes[23]);
            let b3 = u32::from(bytes[24]);
            Some((
                1 + b0 + ((b1 & 0x3f) << 8),
                1 + (b1 >> 6) + (b2 << 2) + ((b3 & 0x0f) << 10),
            ))
        }
        b"VP8 " if &bytes[23..26] == b"\x9d\x01\x2a" => Some((
            u16::from_le_bytes([bytes[26], bytes[27]]) as u32 & 0x3fff,
            u16::from_le_bytes([bytes[28], bytes[29]]) as u32 & 0x3fff,
        )),
        _ => None,
    }
}

fn validated_image_type(
    declared: &str,
    bytes: &[u8],
) -> Result<(&'static str, u32, u32), &'static str> {
    let detected = if let Some(dimensions) = png_dimensions(bytes) {
        Some(("image/png", dimensions))
    } else if let Some(dimensions) = jpeg_dimensions(bytes) {
        Some(("image/jpeg", dimensions))
    } else if let Some(dimensions) = webp_dimensions(bytes) {
        Some(("image/webp", dimensions))
    } else {
        None
    };
    let (mime_type, (width, height)) =
        detected.ok_or("The file is not a valid PNG, JPEG, or WebP image.")?;
    if declared != mime_type && !(declared == "image/jpg" && mime_type == "image/jpeg") {
        return Err("The image type does not match its contents.");
    }
    if width == 0
        || height == 0
        || width > MAX_IMAGE_EDGE
        || height > MAX_IMAGE_EDGE
        || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS
    {
        return Err("The image dimensions are too large.");
    }
    Ok((mime_type, width, height))
}

async fn serve_request(
    request: Request<Incoming>,
    context: ServerContext,
) -> Result<Response<HttpBody>, Infallible> {
    let method = request.method().clone();
    let path = request.uri().path();
    let static_response = match (method.clone(), path) {
        (Method::GET, "/") => Some(response(
            StatusCode::OK,
            "text/html; charset=utf-8",
            INDEX_HTML,
        )),
        (Method::GET, "/app.css") => {
            Some(response(StatusCode::OK, "text/css; charset=utf-8", APP_CSS))
        }
        (Method::GET, "/app.js") => Some(response(
            StatusCode::OK,
            "text/javascript; charset=utf-8",
            APP_JS,
        )),
        (Method::GET, "/manifest.webmanifest") => Some(response(
            StatusCode::OK,
            "application/manifest+json; charset=utf-8",
            MANIFEST,
        )),
        (Method::GET, "/sw.js") => Some(response(
            StatusCode::OK,
            "text/javascript; charset=utf-8",
            SERVICE_WORKER,
        )),
        (Method::GET, "/icon.svg") => Some(response(
            StatusCode::OK,
            "image/svg+xml; charset=utf-8",
            ICON_SVG,
        )),
        _ => None,
    };
    if let Some(mut response) = static_response {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok(response);
    }

    let heartbeat = method == Method::GET && path == "/api/status";
    if !heartbeat && (method != Method::POST || path != "/api/images") {
        return Ok(json_response(
            StatusCode::NOT_FOUND,
            serde_json::json!({"error": "Not found"}),
        ));
    }
    if !context.enabled.load(Ordering::Acquire) {
        return Ok(json_response(
            StatusCode::GONE,
            serde_json::json!({"error": "This phone has been forgotten. Pair again."}),
        ));
    }
    if !authorized(&request, &context.token) {
        return Ok(json_response(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({"error": "Pairing code is invalid."}),
        ));
    }
    if request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|origin| origin != context.origin)
    {
        return Ok(json_response(
            StatusCode::FORBIDDEN,
            serde_json::json!({"error": "Upload origin was rejected."}),
        ));
    }
    if heartbeat {
        let _ = context.app.emit("genie-link:client-connected", ());
        let mut result = json_response(StatusCode::OK, serde_json::json!({"connected": true}));
        result
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok(result);
    }
    let declared_length = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared_length.is_none() {
        return Ok(json_response(
            StatusCode::LENGTH_REQUIRED,
            serde_json::json!({"error": "Image size is required."}),
        ));
    }
    if declared_length == Some(0) || declared_length.is_some_and(|length| length > MAX_IMAGE_BYTES)
    {
        return Ok(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            serde_json::json!({"error": "Each image must be smaller than 32 MiB."}),
        ));
    }
    let declared_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let filename = safe_filename(&request, &declared_type);
    let bytes = match request.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => {
            return Ok(json_response(
                StatusCode::BAD_REQUEST,
                serde_json::json!({"error": "Upload could not be read."}),
            ))
        }
    };
    if bytes.len() != declared_length.unwrap_or(0) || bytes.len() > MAX_IMAGE_BYTES {
        return Ok(json_response(
            StatusCode::BAD_REQUEST,
            serde_json::json!({"error": "Upload size did not match its declaration."}),
        ));
    }
    let (mime_type, width, height) = match validated_image_type(&declared_type, &bytes) {
        Ok(value) => value,
        Err(message) => {
            return Ok(json_response(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                serde_json::json!({"error": message}),
            ))
        }
    };
    let transfer_id = match random_hex(12) {
        Ok(value) => value,
        Err(message) => {
            return Ok(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::json!({"error": message}),
            ))
        }
    };
    {
        let mut pending = context.pending.lock().await;
        // Recheck after receiving the body: Forget may have revoked an in-flight upload.
        if !context.enabled.load(Ordering::Acquire) {
            return Ok(json_response(
                StatusCode::UNAUTHORIZED,
                serde_json::json!({"error": "Phone pairing was removed."}),
            ));
        }
        if pending.len() >= MAX_PENDING_IMAGES {
            return Ok(json_response(
                StatusCode::TOO_MANY_REQUESTS,
                serde_json::json!({"error": "The desktop intake is full. Review the received images first."}),
            ));
        }
        pending.insert(
            transfer_id.clone(),
            PendingImage {
                remote: false,
                name: filename.clone(),
                mime_type: mime_type.to_string(),
                bytes: bytes.to_vec(),
            },
        );
    }
    let _ = context.app.emit(
        "genie-link:image-ready",
        ImageReadyEvent {
            transfer_id: transfer_id.clone(),
            name: filename,
            size: bytes.len(),
        },
    );
    Ok(json_response(
        StatusCode::CREATED,
        serde_json::json!({
            "transferId": transfer_id,
            "width": width,
            "height": height
        }),
    ))
}

#[tauri::command]
pub async fn genie_link_start(
    state: State<'_, GenieLinkState>,
    app: AppHandle,
) -> Result<GenieLinkSession, String> {
    let mut session = state.session.lock().await;
    if let Some(active) = session.as_ref() {
        return Ok(active.info.clone());
    }
    state.pending.lock().await.retain(|_, image| image.remote);
    let path = pairing_path(&app)?;
    let saved = read_pairing(&path)?;
    let ip = local_lan_ip()?;
    // Keep the browser origin stable; never silently fall back to a different port.
    let requested_port = saved.as_ref().map_or(0, |saved| saved.port);
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, requested_port)))
        .await
        .map_err(|error| format!("Could not open the remembered Genie3D Link port: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let token = match saved.as_ref() {
        Some(saved) => saved.token.clone(),
        None => random_hex(32)?,
    };
    if saved.is_none() {
        std::fs::create_dir_all(path.parent().ok_or("Pairing directory missing")?)
            .map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(&SavedPairing {
            token: token.clone(),
            port,
        })
        .map_err(|e| e.to_string())?;
        std::fs::write(&path, bytes).map_err(|e| format!("Could not remember pairing: {e}"))?;
    }
    let origin = format!("http://{ip}:{port}");
    let url = format!("{origin}/#token={token}");
    let qr_svg = QrCode::new(url.as_bytes())
        .map_err(|error| format!("Could not create the pairing QR code: {error}"))?
        .render::<svg::Color>()
        .min_dimensions(256, 256)
        .dark_color(svg::Color("#ffffff"))
        .light_color(svg::Color("transparent"))
        .build();
    let enabled = Arc::new(AtomicBool::new(true));
    let info = GenieLinkSession { url, qr_svg, port };
    let context = ServerContext {
        token,
        origin,
        enabled: enabled.clone(),
        pending: state.pending.clone(),
        app,
    };
    let (stop_sender, mut stop_receiver) = oneshot::channel();
    let (stopped_sender, stopped_receiver) = oneshot::channel();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_receiver => break,
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else { break; };
                    let connection_context = context.clone();
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let service = service_fn(move |request| serve_request(request, connection_context.clone()));
                        let _ = http1::Builder::new()
                            .timer(TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10))
                            .serve_connection(io, service)
                            .await;
                    });
                }
            }
        }
        drop(listener);
        let _ = stopped_sender.send(());
    });
    *session = Some(RunningSession {
        info: info.clone(),
        stop: Some(stop_sender),
        stopped: Some(stopped_receiver),
        enabled: enabled.clone(),
    });
    Ok(info)
}

#[tauri::command]
pub async fn genie_link_resume(
    state: State<'_, GenieLinkState>,
    app: AppHandle,
) -> Result<Option<GenieLinkSession>, String> {
    // Photos received while home intake was unmounted remain bounded and are delivered on return.
    let pending = state.pending.lock().await;
    for (id, image) in pending.iter() {
        let _ = app.emit(
            "genie-link:image-ready",
            ImageReadyEvent {
                transfer_id: id.clone(),
                name: image.name.clone(),
                size: image.bytes.len(),
            },
        );
    }
    drop(pending);
    if pairing_path(&app)?.exists() {
        Ok(Some(genie_link_start(state.clone(), app.clone()).await?))
    } else { Ok(None) }
}

#[tauri::command]
pub async fn genie_link_stop(
    state: State<'_, GenieLinkState>,
    app: AppHandle,
) -> Result<(), String> {
    let mut guard = state.session.lock().await;
    let path = pairing_path(&app)?;
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Could not forget pairing: {error}")),
    }
    if let Some(mut session) = guard.take() {
        session.enabled.store(false, Ordering::Release);
        if let Some(stop) = session.stop.take() {
            let _ = stop.send(());
        }
        if let Some(stopped) = session.stopped.take() {
            let _ = stopped.await;
        }
    }
    state.pending.lock().await.retain(|_, image| image.remote);
    Ok(())
}

#[tauri::command]
pub async fn genie_link_claim_image(
    transfer_id: String,
    state: State<'_, GenieLinkState>,
) -> Result<ClaimedImage, String> {
    let image = state
        .pending
        .lock()
        .await
        .remove(&transfer_id)
        .ok_or_else(|| "This phone image is no longer available.".to_string())?;
    Ok(ClaimedImage {
        name: image.name,
        mime_type: image.mime_type,
        data_base64: BASE64.encode(image.bytes),
    })
}

// Remote v2 keeps its private identity separate from the existing LAN pairing.
#[tauri::command]
pub fn genie_link_remote_load(app: AppHandle, peer: Option<bool>, direct: Option<bool>) -> Result<Option<String>, String> {
    let path = pairing_path(&app)?.with_file_name(if direct.unwrap_or(false) { "link-direct-v1.json" } else if peer.unwrap_or(false) { "link-peer-v1.json" } else { "link-remote-v2.json" });
    match std::fs::read_to_string(path) {
        Ok(value) if value.len() <= 131072 => Ok(Some(value)),
        Ok(_) => Err("Remote pairing record is too large.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("Could not read remote pairing.".into()),
    }
}

#[tauri::command]
pub fn genie_link_remote_save(app: AppHandle, value: String, peer: Option<bool>, direct: Option<bool>) -> Result<(), String> {
    if value.len() > 131072 || serde_json::from_str::<serde_json::Value>(&value).is_err() {
        return Err("Invalid remote pairing record.".into());
    }
    let path = pairing_path(&app)?.with_file_name(if direct.unwrap_or(false) { "link-direct-v1.json" } else if peer.unwrap_or(false) { "link-peer-v1.json" } else { "link-remote-v2.json" });
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "Could not save remote pairing.".to_string())?;
    }
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, value).map_err(|_| "Could not save remote pairing.".to_string())?;
    std::fs::rename(temporary, path).map_err(|_| "Could not save remote pairing.".to_string())
}

#[tauri::command]
pub fn genie_link_remote_qr(url: String) -> Result<String, String> {
    if url.len() > 2048 { return Err("Pairing URL is too long.".into()); }
    Ok(QrCode::new(url.as_bytes()).map_err(|_| "Could not create pairing QR.".to_string())?
        .render::<svg::Color>().min_dimensions(256, 256)
        .dark_color(svg::Color("#ffffff")).light_color(svg::Color("transparent")).build())
}

#[tauri::command]
pub fn genie_link_remote_validate(mime: String, data_base64: String) -> Result<(), String> {
    decode_remote_image(&mime, &data_base64).map(|_| ())
}

fn decode_remote_image(mime: &str, data_base64: &str) -> Result<Vec<u8>, String> {
    if data_base64.len() > ((MAX_IMAGE_BYTES + 2) / 3) * 4 { return Err("Image exceeds 32 MiB.".into()); }
    let bytes = BASE64.decode(data_base64).map_err(|_| "Invalid image encoding.".to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES { return Err("Invalid image size.".into()); }
    validated_image_type(mime, &bytes).map_err(str::to_string)?;
    Ok(bytes)
}

#[tauri::command]
pub async fn genie_link_remote_receive(app: AppHandle, state: State<'_, GenieLinkState>,
    name: String, mime: String, data_base64: String) -> Result<(), String> {
    let bytes = decode_remote_image(&mime, &data_base64)?;
    let mut pending = state.pending.lock().await;
    let retained: usize = pending.values().map(|image| image.bytes.len()).sum();
    if pending.len() >= MAX_PENDING_IMAGES || retained + bytes.len() > 64 * 1024 * 1024 {
        return Err("Return to the home intake before sending more photos.".into());
    }
    let id = random_hex(16)?;
    let event = ImageReadyEvent { transfer_id: id.clone(), name: name.clone(), size: bytes.len() };
    pending.insert(id, PendingImage { remote: true, name, mime_type: mime, bytes });
    let _ = app.emit("genie-link:image-ready", event);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_survives_restart_and_forget_removes_it() {
        let directory =
            std::env::temp_dir().join(format!("genie-link-test-{}", random_hex(8).unwrap()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("pairing.json");
        assert!(read_pairing(&path).unwrap().is_none());
        let saved = SavedPairing {
            token: random_hex(32).unwrap(),
            port: 48123,
        };
        std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
        let restarted = read_pairing(&path).unwrap().unwrap();
        assert_eq!(restarted.token, saved.token);
        assert_eq!(restarted.port, saved.port);
        std::fs::write(&path, br#"{"token":"bad","port":0}"#).unwrap();
        assert!(read_pairing(&path).is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(read_pairing(&path).unwrap().is_none());
        std::fs::remove_dir(&directory).unwrap();
    }

    #[test]
    fn accepts_png_dimensions_and_rejects_type_spoofing() {
        let mut png = vec![0u8; 24];
        png[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        png[12..16].copy_from_slice(b"IHDR");
        png[16..20].copy_from_slice(&640u32.to_be_bytes());
        png[20..24].copy_from_slice(&480u32.to_be_bytes());
        assert_eq!(
            validated_image_type("image/png", &png),
            Ok(("image/png", 640, 480))
        );
        assert!(validated_image_type("image/jpeg", &png).is_err());
    }

    #[test]
    fn comparison_does_not_accept_prefixes() {
        assert!(constant_time_equal("abc123", "abc123"));
        assert!(!constant_time_equal("abc123", "abc"));
        assert!(!constant_time_equal("abc123", "abc124"));
    }

    #[test]
    fn remote_validation_rejects_encoding_spoofing_and_large_dimensions() {
        assert!(genie_link_remote_validate("image/png".into(), "!bad".into()).is_err());
        let mut png = vec![0u8; 24];
        png[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        png[12..16].copy_from_slice(b"IHDR");
        png[16..20].copy_from_slice(&640u32.to_be_bytes());
        png[20..24].copy_from_slice(&480u32.to_be_bytes());
        assert!(genie_link_remote_validate("image/png".into(), BASE64.encode(&png)).is_ok());
        assert!(genie_link_remote_validate("image/jpeg".into(), BASE64.encode(&png)).is_err());
        png[16..20].copy_from_slice(&13000u32.to_be_bytes());
        assert!(genie_link_remote_validate("image/png".into(), BASE64.encode(&png)).is_err());
        let mut images = HashMap::new();
        images.insert("remote", PendingImage { remote: true, name: "r.png".into(), mime_type: "image/png".into(), bytes: vec![] });
        images.insert("local", PendingImage { remote: false, name: "l.png".into(), mime_type: "image/png".into(), bytes: vec![] });
        images.retain(|_, image| image.remote);
        assert_eq!(images.len(), 1);
        assert!(images.contains_key("remote"));
    }

    #[test]
    fn remote_qr_pairing_link_and_bounds() {
        let preview = std::env::var("GENIE_TEST_QR_URL").ok();
        let url = preview.clone().unwrap_or_else(|| "https://companion.example.com/#code=ABCD-EFGH".into());
        let svg = genie_link_remote_qr(url).unwrap();
        assert!(svg.contains("<svg"));
        assert!(!svg.contains("<script"));
        assert!(genie_link_remote_qr("x".repeat(2049)).is_err());
        // Optional local diagnostic output; never used by the running application.
        if preview.is_some() { println!("GENIE_QR_BEGIN{svg}GENIE_QR_END"); }
    }
}
