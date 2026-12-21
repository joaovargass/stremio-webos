use tauri::Url;

pub const DEFAULT_URL: &str = "http://127.0.0.1:8080/";
pub const TITLE: &str = "BombaFlix";
pub const MIN_WIDTH: f64 = 960.0;
pub const MIN_HEIGHT: f64 = 600.0;
pub const INNER_WIDTH: f64 = 1280.0;
pub const INNER_HEIGHT: f64 = 800.0;

pub fn resolve() -> Result<Url, String> {
    let raw = match std::env::var("BOMBAFLIX_HOME_SERVER_URL") {
        Ok(value) => value,
        Err(std::env::VarError::NotPresent) => String::new(),
        Err(std::env::VarError::NotUnicode(_)) => {
            eprintln!("BOMBAFLIX_HOME_SERVER_URL is not valid Unicode, using the default");
            String::new()
        }
    };
    let raw = raw.trim();
    if raw.is_empty() {
        parse(DEFAULT_URL)
    } else {
        parse(raw)
    }
}

pub fn parse(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|err| format!("invalid home server URL: {err}"))?;
    match url.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(format!("home server URL must use http or https, not {scheme}"));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("home server URL must not include username or password".into());
    }
    Ok(url)
}
