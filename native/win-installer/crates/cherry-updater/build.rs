fn main() {
    #[cfg(windows)]
    {
        let icon = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../build/icon.ico");
        println!("cargo:rerun-if-changed={}", icon.display());
        let mut res = winresource::WindowsResource::new();
        if icon.is_file() {
            res.set_icon_with_id(&icon.to_string_lossy(), "1");
        }
        res.set("ProductName", "Cherry Studio");
        res.set("FileDescription", "Cherry Studio Installer & Updater");
        res.set("CompanyName", "CherryHQ");
        res.compile()
            .expect("failed to compile Windows icon resource for cherry-updater");
    }
}
