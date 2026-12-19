//! Dedicated Companion endpoint. Never proxies the loopback reconstruction API.
use std::{collections::HashMap, convert::Infallible, net::SocketAddr, sync::Arc, time::{Duration, Instant}};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, server::conn::http1, service::service_fn, Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{net::TcpListener, sync::{Mutex, Semaphore, oneshot}, task::JoinHandle};
use tokio_rustls::{TlsAcceptor, rustls::ServerConfig};

type Replies = Arc<std::sync::Mutex<HashMap<String, oneshot::Sender<serde_json::Value>>>>;
// Connection cancellation drops its capability even before the response timeout.
struct ReplyGuard { id: String, replies: Replies }
impl Drop for ReplyGuard {
    fn drop(&mut self) { self.replies.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id); }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectEndpoint {
    pub address: String,
    pub tls_pin: String,
}

type ActiveGatewayLease = (igd_next::aio::Gateway<igd_next::aio::tokio::Tokio>, crate::companion_network::Lease);

#[derive(Default)]
pub struct DirectState {
    running: Mutex<Option<JoinHandle<()>>>,
    active_lease: Mutex<Option<ActiveGatewayLease>>,
    endpoint: Mutex<Option<DirectEndpoint>>,
    replies: Replies,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config { address: String, bind: SocketAddr, certificate_file: String, private_key_file: String }
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestEvent { id: String, body: serde_json::Value }

fn response(status: StatusCode, body: serde_json::Value) -> Response<Full<Bytes>> {
    Response::builder().status(status)
        .header("Content-Type", "application/json")
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "POST, OPTIONS")
        .header("Access-Control-Allow-Headers", "Content-Type")
        .header("Access-Control-Allow-Private-Network", "true")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from(body.to_string()))).unwrap()
}
async fn request<F, Fut>(req: Request<Incoming>, dispatch: F) -> Result<Response<Full<Bytes>>, Infallible>
where F: FnOnce(serde_json::Value) -> Fut, Fut: std::future::Future<Output = Option<serde_json::Value>> {
    let bad = || response(StatusCode::BAD_REQUEST, serde_json::json!({"error":"Invalid Companion request."}));
    if req.uri().path() != "/companion/v1" || req.uri().query().is_some() { return Ok(response(StatusCode::NOT_FOUND, serde_json::json!({"error":"Not found."}))); }
    if req.method() == Method::OPTIONS { return Ok(response(StatusCode::NO_CONTENT, serde_json::Value::Null)); }
    if req.method() != Method::POST { return Ok(response(StatusCode::METHOD_NOT_ALLOWED, serde_json::Value::Null)); }
    if !req.headers().get("Content-Type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(';').next() == Some("application/json")) { return Ok(bad()); }
    // Bounded even for chunked uploads without Content-Length. Native transfer uses chunks.
    let body = match tokio::time::timeout(Duration::from_secs(10), Limited::new(req.into_body(), 1048576).collect()).await {
        Ok(Ok(body)) => body.to_bytes(), _ => return Ok(bad()),
    };
    let body: serde_json::Value = match serde_json::from_slice(&body) { Ok(value) => value, Err(_) => return Ok(bad()) };
    if !matches!(body.get("op").and_then(|v| v.as_str()), Some("pair" | "status" | "cancel" | "command")) { return Ok(bad()); }
    let result = dispatch(body).await;
    Ok(match result {
        Some(value) => response(if value.get("error").is_some() { StatusCode::BAD_REQUEST } else { StatusCode::OK }, value),
        None => response(StatusCode::SERVICE_UNAVAILABLE, serde_json::json!({"error":"Desktop is unavailable. Keep Genie3D open and retry."})),
    })
}

async fn dispatch(app: AppHandle, replies: Replies, body: serde_json::Value) -> Option<serde_json::Value> {
    let mut random = [0u8; 16];
    if getrandom::fill(&mut random).is_err() { return None; }
    let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let (tx, rx) = oneshot::channel();
    replies.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
    let _guard = ReplyGuard { id: id.clone(), replies: replies.clone() };
    let emitted = app.emit("genie-direct:request", RequestEvent { id: id.clone(), body }).is_ok();
    let result = if emitted { tokio::time::timeout(Duration::from_secs(35), rx).await.ok().and_then(Result::ok) } else { None };
    result
}

#[tauri::command]
pub async fn companion_direct_start(app: AppHandle, state: State<'_, DirectState>) -> Result<DirectEndpoint, String> {
    let mut running = state.running.lock().await;
    if running.is_some() {
        if let Some(existing) = state.endpoint.lock().await.clone() {
            return Ok(existing);
        }
        return Err("Direct listener is already active.".into());
    }
    let config_dir = app.path().app_config_dir().map_err(|_| "Could not find local settings.")?;
    let path = config_dir.join("companion-direct.json");
    let (address, tls_pin, certs, key, listener, renewal_lease) = if path.exists() {
        let bytes = std::fs::read(&path).map_err(|_| "Could not read direct connection settings.")?;
        if bytes.len() > 8192 { return Err("Direct settings are too large.".into()); }
        let config: Config = serde_json::from_slice(&bytes).map_err(|_| "Invalid direct connection settings.")?;
        let url = tauri::Url::parse(&config.address).map_err(|_| "Invalid computer HTTPS address.")?;
        if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || url.path() != "/" || config.bind.port() == 0 {
            return Err("Direct address must be an HTTPS origin and bind port must be fixed.".into());
        }
        let cert_bytes = std::fs::read(&config.certificate_file).map_err(|_| "Could not read direct TLS certificate.")?;
        let key_bytes = std::fs::read(&config.private_key_file).map_err(|_| "Could not read direct TLS key.")?;
        if cert_bytes.len() > 262144 || key_bytes.len() > 65536 { return Err("TLS files are too large.".into()); }
        let certs = rustls_pemfile::certs(&mut cert_bytes.as_slice()).collect::<Result<Vec<_>, _>>().map_err(|_| "Invalid TLS certificate.")?;
        let first_cert = certs.first().ok_or("Missing TLS certificate.")?;
        let tls_pin: String = Sha256::digest(first_cert.as_ref()).iter().map(|b| format!("{b:02x}")).collect();
        let key = rustls_pemfile::private_key(&mut key_bytes.as_slice()).map_err(|_| "Invalid TLS key.")?.ok_or("Missing TLS key.")?;
        let listener = TcpListener::bind(config.bind).await.map_err(|_| "Cannot open direct listener. Check bind address/port.")?;
        (url.origin().ascii_serialization(), tls_pin, certs, key, listener, None)
    } else {
        let identity = crate::companion_identity::TlsIdentity::load_or_create(&config_dir)?;
        let tls_pin = identity.pin()?;
        let certs = rustls_pemfile::certs(&mut identity.certificate_pem.as_bytes()).collect::<Result<Vec<_>, _>>().map_err(|_| "Invalid TLS certificate.")?;
        let key = rustls_pemfile::private_key(&mut identity.private_key_pem.as_bytes()).map_err(|_| "Invalid TLS key.")?.ok_or("Missing TLS key.")?;
        let network = crate::companion_network::discover().await?;
        let listener = match TcpListener::bind(SocketAddr::from((network.local_ip, 5393))).await {
            Ok(bound) => bound,
            Err(_) => TcpListener::bind(SocketAddr::from((network.local_ip, 0))).await.map_err(|_| "Cannot open direct listener.")?,
        };
        let local_addr = listener.local_addr().map_err(|_| "Cannot open direct listener.")?;
        let lease = crate::companion_network::Lease {
            protocol: igd_next::PortMappingProtocol::TCP,
            external_port: local_addr.port(),
            local: local_addr,
            description: format!("Genie3D-Companion-{}", &tls_pin[..12]),
        };
        lease.acquire(&network.gateway).await?;
        let address = format!("https://{}:{}", network.public_ip, local_addr.port());
        (address, tls_pin, certs, key, listener, Some((network.gateway, lease)))
    };

    let provider = tokio_rustls::rustls::crypto::ring::default_provider();
    let mut tls = ServerConfig::builder_with_provider(Arc::new(provider)).with_safe_default_protocol_versions().map_err(|_| "TLS unavailable.")?
        .with_no_client_auth().with_single_cert(certs, key).map_err(|_| "TLS certificate and key do not match.")?;
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    let acceptor = TlsAcceptor::from(Arc::new(tls));
    let replies = state.replies.clone();
    let permits = Arc::new(Semaphore::new(16));
    *state.active_lease.lock().await = renewal_lease.clone();
    let endpoint = DirectEndpoint { address, tls_pin };
    *state.endpoint.lock().await = Some(endpoint.clone());
    // Owned children are canceled with the listener; no port/connection survives stop.
    *running = Some(tokio::spawn(async move {
        let mut children = tokio::task::JoinSet::new();
        let mut rates = HashMap::new();
        let mut renew = tokio::time::interval(Duration::from_secs((crate::companion_network::LEASE_SECONDS / 2) as u64));
        renew.tick().await;
        loop {
            tokio::select! {
                _ = renew.tick(), if renewal_lease.is_some() => {
                    if let Some((ref gateway, ref lease)) = renewal_lease {
                        if lease.acquire(gateway).await.is_err() { break; }
                    }
                }
                Some(_) = children.join_next(), if !children.is_empty() => {},
                result = listener.accept() => {
                    let Ok((stream, peer)) = result else { break };
                    let now = Instant::now();
                    rates.retain(|_, (start, _): &mut (Instant, u32)| now.duration_since(*start) < Duration::from_secs(60));
                    if rates.len() >= 512 && !rates.contains_key(&peer.ip()) { continue; }
                    let rate = rates.entry(peer.ip()).or_insert((now, 0)); rate.1 += 1;
                    if rate.1 > 1200 { continue; }
                    let Ok(permit) = permits.clone().try_acquire_owned() else { continue };
                    let acceptor = acceptor.clone(); let app = app.clone(); let replies = replies.clone();
                    children.spawn(async move {
                        let _permit = permit;
                        let Ok(Ok(tls)) = tokio::time::timeout(Duration::from_secs(5), acceptor.accept(stream)).await else { return };
                        let conn = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(5)).keep_alive(false).max_buf_size(16384)
                            .serve_connection(TokioIo::new(tls), service_fn(move |req| request(req, { let app = app.clone(); let replies = replies.clone(); move |body| dispatch(app, replies, body) })));
                        let _ = tokio::time::timeout(Duration::from_secs(50), conn).await;
                    });
                }
            }
        }
    }));
    Ok(endpoint)
}
#[tauri::command]
pub async fn companion_direct_stop(state: State<'_, DirectState>) -> Result<(), String> {
    if let Some(task) = state.running.lock().await.take() { task.abort(); let _ = task.await; }
    *state.endpoint.lock().await = None;
    state.replies.lock().unwrap_or_else(|e| e.into_inner()).clear();
    if let Some((gateway, lease)) = state.active_lease.lock().await.take() {
        let _ = lease.release(&gateway).await;
    }
    Ok(())
}
#[tauri::command]
pub async fn companion_direct_reply(state: State<'_, DirectState>, id: String, body: serde_json::Value) -> Result<(), String> {
    if body.to_string().len() > 1048576 { return Err("Companion response too large.".into()); }
    if let Some(tx) = state.replies.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) { let _ = tx.send(body); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_rustls::{TlsConnector, rustls::{ClientConfig, RootCertStore, pki_types::{PrivatePkcs8KeyDer, ServerName}}};

    #[tokio::test]
    async fn canceled_connection_releases_its_pending_renderer_reply() {
        let replies = Replies::default();
        let (tx, _rx) = oneshot::channel();
        replies.lock().unwrap().insert("request".into(), tx);
        let guard = ReplyGuard { id: "request".into(), replies: replies.clone() };
        let (ready, waiting) = oneshot::channel();
        let task = tokio::spawn(async move {
            let _guard = guard; let _ = ready.send(());
            std::future::pending::<()>().await;
        });
        waiting.await.unwrap(); assert_eq!(replies.lock().unwrap().len(), 1);
        task.abort(); let _ = task.await;
        assert!(replies.lock().unwrap().is_empty());
    }

    // Real loopback TLS/HTTP with a generated test-only trust root. No insecure TLS bypass.
    async fn exchange(path: &str, body: &[u8]) -> String {
        let generated = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let cert = generated.cert.der().clone();
        let key = PrivatePkcs8KeyDer::from(generated.signing_key.serialize_der());
        let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
        let server = ServerConfig::builder_with_provider(provider.clone()).with_safe_default_protocol_versions().unwrap()
            .with_no_client_auth().with_single_cert(vec![cert.clone()], key.into()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let tls = TlsAcceptor::from(Arc::new(server)).accept(stream).await.unwrap();
            http1::Builder::new().serve_connection(TokioIo::new(tls), service_fn(|req| request(req, |value| async move { Some(serde_json::json!({"seen":value["op"]})) }))).await.unwrap();
        });
        let mut roots = RootCertStore::empty(); roots.add(cert).unwrap();
        let client = ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap().with_root_certificates(roots).with_no_client_auth();
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let mut tls = TlsConnector::from(Arc::new(client)).connect(ServerName::try_from("localhost").unwrap(), stream).await.unwrap();
        tls.write_all(format!("POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await.unwrap();
        // Large payload rejection may close before all bytes are consumed.
        let _ = tls.write_all(body).await;
        let mut response = Vec::new(); let _ = tls.read_to_end(&mut response).await;
        task.await.unwrap();
        String::from_utf8(response).unwrap()
    }
    #[tokio::test]
    async fn direct_tls_endpoint_allows_only_bounded_companion_operations() {
        let valid = exchange("/companion/v1", br#"{"op":"pair"}"#).await;
        assert!(valid.starts_with("HTTP/1.1 200")); assert!(valid.contains("\"seen\":\"pair\""));
        assert!(valid.contains("access-control-allow-origin: *"));
        assert!(exchange("/generate", br#"{"op":"pair"}"#).await.starts_with("HTTP/1.1 404"));
        assert!(exchange("/companion/v1", br#"{"op":"proxy","url":"http://127.0.0.1:8765"}"#).await.starts_with("HTTP/1.1 400"));
        assert!(exchange("/companion/v1", b"not-json").await.starts_with("HTTP/1.1 400"));
        assert!(exchange("/companion/v1", &vec![b'x'; 1048577]).await.starts_with("HTTP/1.1 400"));
    }
}
