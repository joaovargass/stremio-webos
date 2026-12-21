#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().skip(1).any(|arg| arg == "--print-config") {
        bombaflix_lib::print_config();
        return;
    }
    bombaflix_lib::run();
}
