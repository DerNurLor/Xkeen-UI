use axum::body::Body;
use axum::http::{Uri, header};
use axum::response::Response;
use rust_embed::Embed;

// rust-embed expands the whole directory in a proc macro, but Cargo does not
// reliably notice an already-built bundle changing inside that directory.
// Vite rewrites index.html on every bundle change, so tracking this file with
// include_bytes! guarantees that the backend is rebuilt with the current UI.
const FRONTEND_BUILD_TRIGGER: &[u8] = include_bytes!("../dist/index.html");

#[derive(Embed)]
#[folder = "dist"]
struct StaticFiles;

pub async fn serve(uri: Uri) -> Response {
    let _ = FRONTEND_BUILD_TRIGGER;
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    StaticFiles::get(&format!("{path}.gz"))
        .map(|f| build_res(path, f.data, true))
        .or_else(|| StaticFiles::get(path).map(|f| build_res(path, f.data, false)))
        .unwrap_or_else(|| Response::builder().status(404).body(Body::empty()).unwrap())
}

fn build_res(path: &str, data: impl Into<Body>, is_gz: bool) -> Response {
    let mut res = Response::builder()
        .header(
            header::CONTENT_TYPE,
            mime_guess::from_path(path).first_or_octet_stream().as_ref(),
        )
        .header(
            header::CACHE_CONTROL,
            if path == "index.html" {
                "no-store"
            } else {
                "public, max-age=31536000, immutable"
            },
        );

    if is_gz {
        res = res.header(header::CONTENT_ENCODING, "gzip");
    }

    res.body(data.into()).unwrap()
}
