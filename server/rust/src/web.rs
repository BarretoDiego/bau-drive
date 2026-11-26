use std::{env, path::PathBuf};

use axum::{Router, extract::Request, http::StatusCode, response::IntoResponse};
use tower_http::services::{ServeDir, ServeFile};

use crate::http::{ApiError, App};

pub(crate) fn mount(router: Router<App>) -> Router<App> {
    let directory = env::var_os("ARQUIVOTECA_WEB_DIST_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .or_else(|| {
            ["web/dist", "../web/dist"]
                .into_iter()
                .map(PathBuf::from)
                .find(|path| path.join("index.html").is_file())
        });
    let Some(directory) = directory else {
        return router;
    };
    let files = ServeDir::new(&directory).fallback(ServeFile::new(directory.join("index.html")));
    router.fallback(move |request: Request| {
        let mut files = files.clone();
        async move {
            let path = request.uri().path();
            if path.starts_with("/v1/") || path.starts_with("/.well-known/") {
                return ApiError::not_found("not_found").into_response();
            }
            match files.try_call(request).await {
                Ok(response) => response.into_response(),
                Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            }
        }
    })
}
