mod auth;
mod blobs;
mod classifier;
mod db;
mod demo;
mod document_management;
mod document_write;
mod documents;
mod folders;
mod http;
mod ocr;
mod ocr_extract;
mod pairing;
mod pairing_http;
mod preview;
mod redundancy;
mod resume_http;
mod search;
mod shares;
mod stream;
mod upload_http;
mod uploads;
mod web;

use std::{env, error::Error, path::PathBuf};

use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let root =
        env::var_os("ARQUIVOTECA_DATA_DIR").map_or_else(|| PathBuf::from("data"), PathBuf::from);
    let root = std::path::absolute(root)?;
    let host = env::var("ARQUIVOTECA_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("ARQUIVOTECA_PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(4520);
    let router = http::router(&root).await?;
    let listener = TcpListener::bind((host.as_str(), port)).await?;
    eprintln!(
        "Baú Rust candidate listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut terminated) =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = terminated.recv() => {},
            _ = tokio::signal::ctrl_c() => {},
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod compatibility_tests;
