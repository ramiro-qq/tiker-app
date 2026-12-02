fn main() {
    println!(
        "cargo:rustc-env=TIKER_RUNTIME_TARGET={}",
        std::env::var("TARGET").unwrap()
    );
    tauri_build::build()
}
