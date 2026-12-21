use tauri::Url;

pub const DEFAULT_URL: &str = "http://127.0.0.1:8080/";
pub const TITLE: &str = "Cinder";
pub const MIN_WIDTH: f64 = 960.0;
pub const MIN_HEIGHT: f64 = 600.0;
pub const INNER_WIDTH: f64 = 1280.0;
pub const INNER_HEIGHT: f64 = 800.0;

pub fn resolve() -> Result<Url, String> {
    let raw = std::env::var("CINDER_HOME_SERVER_URL").unwrap_or_default();
    let raw = raw.trim();
    if raw.is_empty() {
        parse(DEFAULT_URL)
    } else {
        parse(raw)
    }
}

pub fn parse(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|err| format!("invalid home server URL {raw:?}: {err}"))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        scheme => Err(format!(
            "home server URL must use http or https, not {scheme}"
        )),
    }
}
