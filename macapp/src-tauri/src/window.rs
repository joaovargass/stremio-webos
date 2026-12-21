use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use tauri::{App, Url, WebviewUrl, WebviewWindowBuilder};

use crate::home_url::{self, resolve};

const PROBE_MS: u64 = 1500;

pub fn open_main_window(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let url = resolve().map_err(|err| err.to_string())?;
    let reachable = server_reachable(&url);
    let mut builder = WebviewWindowBuilder::new(app, "main", webview_url(&url, reachable))
        .title(home_url::TITLE)
        .inner_size(home_url::INNER_WIDTH, home_url::INNER_HEIGHT)
        .min_inner_size(home_url::MIN_WIDTH, home_url::MIN_HEIGHT)
        .resizable(true)
        .devtools(cfg!(debug_assertions));
    if !reachable {
        builder = builder.initialization_script(&retry_init_script(&url));
    }
    builder.build()?;
    Ok(())
}

fn webview_url(url: &Url, reachable: bool) -> WebviewUrl {
    if reachable {
        WebviewUrl::External(url.clone())
    } else {
        WebviewUrl::App("index.html".into())
    }
}

fn retry_init_script(url: &Url) -> String {
    let encoded = serde_json::to_string(url.as_str()).unwrap_or_else(|_| {
        serde_json::to_string(home_url::DEFAULT_URL).unwrap_or_else(|_| "\"http://127.0.0.1:8080/\"".into())
    });
    format!("window.__CINDER_HOME_SERVER_URL__={encoded};")
}

fn server_reachable(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let Some(port) = url.port_or_known_default() else {
        return false;
    };
    probe_host(host, port)
}

fn probe_host(host: &str, port: u16) -> bool {
    let Ok(mut addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(PROBE_MS)).is_ok()
}
