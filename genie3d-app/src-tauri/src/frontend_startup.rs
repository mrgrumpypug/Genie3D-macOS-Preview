//! A directly launched development executable does not start Vite.
//! Check before creating any WebView/backend so failure remains recoverable.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

fn probe(url: &tauri::Url) -> Result<(), String> {
    if url.scheme() != "http" {
        return Err("The development readiness check requires an HTTP URL.".into());
    }
    let host = url.host_str().ok_or("Development URL has no host")?;
    let port = url.port_or_known_default().ok_or("Development URL has no port")?;
    let addresses = (host, port).to_socket_addrs().map_err(|e| e.to_string())?;
    let mut last_error = "No development server address resolved".to_string();
    for address in addresses {
        let result = (|| -> Result<(), String> {
            let timeout = Duration::from_millis(500);
            let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|e| e.to_string())?;
            stream.set_read_timeout(Some(timeout)).map_err(|e| e.to_string())?;
            stream.set_write_timeout(Some(timeout)).map_err(|e| e.to_string())?;
            let path = match url.query() {
                Some(query) => format!("{}?{}", url.path(), query),
                None => url.path().to_string(),
            };
            write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n")
                .map_err(|e| e.to_string())?;
            let mut status = String::new();
            BufReader::new(stream.take(1024)).read_line(&mut status).map_err(|e| e.to_string())?;
            let mut parts = status.split_whitespace();
            let protocol = parts.next().unwrap_or_default();
            let code = parts.next().and_then(|value| value.parse::<u16>().ok()).unwrap_or(0);
            if protocol.starts_with("HTTP/1.") && (200..300).contains(&code) {
                Ok(())
            } else {
                Err(format!("Development server did not return a successful HTTP response (status {code})."))
            }
        })();
        match result {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

fn wait_until_ready(url: &tauri::Url, budget: Duration) -> Result<(), String> {
    let started = Instant::now();
    loop {
        match probe(url) {
            Ok(()) => return Ok(()),
            Err(error) if started.elapsed() >= budget => return Err(error),
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

pub fn ensure_frontend(dev: bool, url: Option<&tauri::Url>) -> bool {
    // Bundled builds use their embedded assets, even when devUrl is configured.
    if !dev { return true; }
    let Some(url) = url else { return true; };
    loop {
        match wait_until_ready(url, Duration::from_secs(3)) {
            Ok(()) => return true,
            Err(error) => {
                let answer = rfd::MessageDialog::new()
                    .set_title("Genie 3D — development server unavailable")
                    .set_level(rfd::MessageLevel::Warning)
                    .set_description(format!(
                        "The development interface at {url} is unavailable.\n\nFor normal use, close this dialog and run launch.ps1, which opens the bundled app.\n\nFor development, start start_services.ps1 from the workspace, then choose Retry; or close this dialog and use launch.ps1 -Dev.\n\n{error}"
                    ))
                    .set_buttons(rfd::MessageButtons::OkCancelCustom("Retry".into(), "Close".into()))
                    .show();
                if answer != rfd::MessageDialogResult::Custom("Retry".into()) { return false; }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn server(response: &'static str) -> (tauri::Url, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = tauri::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut reader = BufReader::new(&mut stream);
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" { break; }
            }
            stream.write_all(response.as_bytes()).unwrap();
        });
        (url, thread)
    }

    #[test]
    fn accepts_ready_frontend() {
        let (url, thread) = server("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        assert_eq!(probe(&url), Ok(()));
        thread.join().unwrap();
    }

    #[test]
    fn rejects_unhealthy_listener() {
        let (url, thread) = server("HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n");
        assert!(probe(&url).is_err());
        thread.join().unwrap();
    }

    #[test]
    fn missing_server_fails_and_bundled_build_ignores_dev_url() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = tauri::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        assert!(wait_until_ready(&url, Duration::ZERO).is_err());
        assert!(ensure_frontend(false, Some(&url)));
        assert!(ensure_frontend(true, None));
    }
}
