use std::env;
use std::fs;
use std::path::PathBuf;

use nsh_core::element::Registry;
use nsh_core::element::description::SetDescription;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let ui_dir = manifest_dir.join("ui");
    let entry = ui_dir.join("App.tsx");

    println!("cargo:rerun-if-changed={}", ui_dir.display());
    for file in [
        "App.tsx",
        "brand.tsx",
        "i18n.ts",
        "iconData.ts",
        "nsh.json",
        "theme.json",
    ] {
        println!("cargo:rerun-if-changed={}", ui_dir.join(file).display());
    }

    let registries: Vec<Registry> = vec![nsh_base::registry(), nsh_shadcn::registry()];
    let sets: Vec<SetDescription> = registries
        .iter()
        .flat_map(Registry::sets)
        .map(SetDescription::from)
        .collect();

    let bundled = nsh_bundler::bundle(&nsh_bundler::BundleOptions {
        entry,
        minify: true,
        split: false,
        ui_sets: sets,
        development: false,
        validate_output: true,
        ..Default::default()
    })
    .expect("nsh_bundler failed to compile installer-ui TSX app");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    fs::write(out_dir.join("bundle.js"), bundled.code)
        .expect("failed to write compiled installer-ui bundle.js");
}
