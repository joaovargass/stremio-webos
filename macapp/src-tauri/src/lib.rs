mod home_url;
mod window;

use home_url::resolve;
use window::open_main_window;

pub fn print_config() {
    match config_json() {
        Ok(text) => print!("{text}"),
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    }
}

pub fn run() {
    if let Err(err) = tauri::Builder::default()
        .setup(|app| {
            open_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
    {
        eprintln!("error while running BombaFlix: {err}");
        std::process::exit(1);
    }
}

fn config_json() -> Result<String, String> {
    let url = resolve()?;
    let value = serde_json::json!({
        "productName": "BombaFlix",
        "title": home_url::TITLE,
        "url": url.as_str(),
        "scheme": url.scheme(),
        "remoteCapabilities": [],
        "minInnerSize": [home_url::MIN_WIDTH, home_url::MIN_HEIGHT],
        "devtoolsRelease": false,
        "signingIdentity": "-"
    });
    let mut text = serde_json::to_string_pretty(&value).map_err(|err| err.to_string())?;
    text.push('\n');
    Ok(text)
}
