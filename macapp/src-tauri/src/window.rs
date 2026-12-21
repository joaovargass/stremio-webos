use std::net::{SocketAddr, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{
    webview::NewWindowResponse, App, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::home_url::{self, resolve};

const PROBE_MS: u64 = 1500;
const OFFLINE_RETRY_URL: &str = "tauri://localhost/index.html?state=offline";
const RETRY_REQUEST: &str = "tauri://localhost/index.html?state=retry";

#[derive(Default)]
struct ProbeState {
    stopped: bool,
    requested: bool,
    home_loaded: bool,
}

type ProbeSignal = Arc<(Mutex<ProbeState>, Condvar)>;

pub fn open_main_window(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let url = resolve().map_err(|err| err.to_string())?;
    let allowed_url = url.clone();
    let signal = Arc::new((Mutex::new(ProbeState::default()), Condvar::new()));
    let navigation_signal = Arc::clone(&signal);
    let load_signal = Arc::clone(&signal);
    let home_url = url.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(home_url::TITLE)
        .inner_size(home_url::INNER_WIDTH, home_url::INNER_HEIGHT)
        .min_inner_size(home_url::MIN_WIDTH, home_url::MIN_HEIGHT)
        .resizable(true)
        .devtools(cfg!(debug_assertions))
        .on_navigation(move |candidate| {
            if candidate.as_str() == RETRY_REQUEST {
                request_probe(&navigation_signal);
                false
            } else if is_retry_page(candidate) {
                // A home commit can win the race with a queued offline navigation.
                navigation_signal.0.lock().is_ok_and(|s| !s.home_loaded && !s.stopped)
            } else {
                same_origin(candidate, &allowed_url)
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |_, payload| {
            // WKWebView reports Started at didCommitNavigation. A slow subresource
            // must never cause a committed home document to be replaced.
            if same_origin(payload.url(), &home_url) {
                mark_home_loaded(&load_signal);
            }
        })
        .build()?;
    start_connectivity_probe(window, url, signal)?;
    Ok(())
}

fn start_connectivity_probe(
    window: WebviewWindow,
    url: Url,
    signal: ProbeSignal,
) -> Result<(), std::io::Error> {
    let event_signal = Arc::clone(&signal);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            stop_probe(&event_signal);
        }
    });

    thread::Builder::new()
        .name("bomba-connectivity-probe".into())
        .spawn(move || probe_until_loaded(window, url, signal))?;
    Ok(())
}

fn probe_until_loaded(window: WebviewWindow, url: Url, signal: ProbeSignal) {
    let Ok(offline_url) = Url::parse(OFFLINE_RETRY_URL) else {
        return;
    };
    let mut offline_shown = false;
    let initial_wait = Duration::from_millis(PROBE_MS * 10);
    let mut commit_wait = initial_wait;
    loop {
        if !begin_probe(&signal) {
            return;
        }
        if server_reachable(&url) && window.navigate(url.clone()).is_ok() {
            offline_shown = false;
            if wait_for_home_load(&signal, commit_wait) {
                return;
            }
            // WKWebView may never report a provisional failure. Allow more
            // time for slow servers on every subsequent attempt.
            commit_wait = commit_wait.saturating_add(initial_wait);
        }
        if !offline_shown && window.navigate(offline_url.clone()).is_ok() {
            offline_shown = true;
        }
        if !wait_for_next_probe(&signal, Duration::from_millis(PROBE_MS)) {
            return;
        }
    }
}

fn request_probe(signal: &ProbeSignal) {
    let (state, changed) = &**signal;
    if let Ok(mut state) = state.lock() {
        if !state.stopped && !state.home_loaded {
            state.requested = true;
            changed.notify_one();
        }
    }
}

fn stop_probe(signal: &ProbeSignal) {
    let (state, changed) = &**signal;
    if let Ok(mut state) = state.lock() {
        state.stopped = true;
        changed.notify_all();
    }
}

fn mark_home_loaded(signal: &ProbeSignal) {
    let (state, changed) = &**signal;
    if let Ok(mut state) = state.lock() {
        state.home_loaded = true;
        changed.notify_all();
    }
}

fn begin_probe(signal: &ProbeSignal) -> bool {
    let (state, _) = &**signal;
    let Ok(mut state) = state.lock() else {
        return false;
    };
    if state.stopped || state.home_loaded {
        return false;
    }
    state.requested = false;
    true
}

fn wait_for_home_load(signal: &ProbeSignal, timeout: Duration) -> bool {
    let (state, changed) = &**signal;
    let Ok(state) = state.lock() else {
        return false;
    };
    let Ok((state, _)) = changed.wait_timeout_while(state, timeout, |state| {
        !state.stopped && !state.home_loaded && !state.requested
    }) else {
        return false;
    };
    state.home_loaded
}

fn wait_for_next_probe(signal: &ProbeSignal, timeout: Duration) -> bool {
    let (state, changed) = &**signal;
    let Ok(state) = state.lock() else {
        return false;
    };
    let Ok((state, _)) = changed.wait_timeout_while(state, timeout, |state| {
        !state.stopped && !state.home_loaded && !state.requested
    }) else {
        return false;
    };
    !state.stopped && !state.home_loaded
}

fn is_retry_page(url: &Url) -> bool {
    url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && matches!(url.path(), "/" | "/index.html")
        && url.query().map_or(true, |query| query == "state=offline")
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn same_origin(candidate: &Url, home: &Url) -> bool {
    candidate.username().is_empty()
        && candidate.password().is_none()
        && candidate.origin() == home.origin()
}

fn server_reachable(url: &Url) -> bool {
    let Ok(addrs) = url.socket_addrs(|| None) else {
        return false;
    };
    probe_addrs(addrs)
}

fn probe_addrs(addrs: impl IntoIterator<Item = SocketAddr>) -> bool {
    let deadline = Instant::now() + Duration::from_millis(PROBE_MS);
    for addr in addrs {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        if TcpStream::connect_timeout(&addr, remaining).is_ok() {
            return true;
        }
    }
    false
}
