use std::path::Path;
use std::{env, fs};

fn main() {
    println!("cargo:rerun-if-changed=dist");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rustc-env=BUILD_TARGET={}", env::var("TARGET").unwrap());

    if matches!(env::var("CARGO_CFG_TARGET_ARCH").as_deref(), Ok("mips" | "aarch64")) {
        // Cross mounts the backend directory, so CI provides a staged copy.
        let frontend_generator = Path::new("../frontend/src/lib/generator.js");
        let staged_generator = Path::new("generator.js");
        println!("cargo:rerun-if-changed={}", frontend_generator.display());
        println!("cargo:rerun-if-changed={}", staged_generator.display());
        let source = if frontend_generator.is_file() {
            frontend_generator
        } else {
            staged_generator
        };
        let output = Path::new(&env::var_os("OUT_DIR").unwrap()).join("xray_generator.js");
        fs::copy(source, output).expect("Stage the Xray generator from frontend/src/lib/generator.js");
    }
}
