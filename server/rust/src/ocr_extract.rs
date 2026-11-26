use std::{
    io::{self, Read},
    path::Path,
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};

use flate2::read::ZlibDecoder;
use regex::Regex;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

use crate::classifier::{collapse, truncate};

const TEXT_LIMIT: usize = 500_000;
const TOOL_LIMIT: u64 = 10 * 1024 * 1024;
const PDF_LIMIT: u64 = 128 * 1024 * 1024;

pub(crate) struct Extraction {
    pub(crate) text: String,
    pub(crate) engine: String,
    pub(crate) warning: Option<&'static str>,
}

fn extraction(text: &str, engine: impl Into<String>, warning: Option<&'static str>) -> Extraction {
    Extraction {
        text: truncate(text, TEXT_LIMIT).to_owned(),
        engine: engine.into(),
        warning,
    }
}

pub(crate) async fn extract(
    path: &Path,
    name: &str,
    mime: &str,
    lang: &str,
) -> io::Result<Extraction> {
    static HTML_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
    let mime = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("text/") || matches!(mime.as_str(), "application/json" | "application/xml")
    {
        let raw = read_limited(path, TOOL_LIMIT).await?;
        let text = String::from_utf8_lossy(&raw);
        if mime == "text/html" {
            return Ok(extraction(
                &collapse(&HTML_TAG.replace_all(&text, " ")),
                "native-text",
                None,
            ));
        }
        return Ok(extraction(&text, "native-text", None));
    }
    if mime == "application/pdf"
        || Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        if let Some(text) = run_tool(
            Command::new("pdftotext")
                .args(["-enc", "UTF-8"])
                .arg(path)
                .arg("-"),
            20,
        )
        .await
        .filter(|text| !text.is_empty())
        {
            return Ok(extraction(&text, "pdftotext", None));
        }
        let pdf = read_limited(path, PDF_LIMIT).await?;
        let text = tokio::task::spawn_blocking(move || native_pdf(&pdf))
            .await
            .map_err(io::Error::other)?;
        if !text.is_empty() {
            return Ok(extraction(&text, "native-pdf-parser", None));
        }
        return Ok(extraction(
            "",
            "pdf-no-text-layer",
            Some("PDF sem camada de texto extraível (ou pdftotext indisponível)."),
        ));
    }
    if mime.starts_with("image/") {
        for candidate in [lang, "eng"] {
            if let Some(text) = run_tool(
                Command::new("tesseract")
                    .arg(path)
                    .args(["stdout", "-l", candidate, "--psm", "3"]),
                30,
            )
            .await
            {
                return Ok(extraction(&text, format!("tesseract({lang})"), None));
            }
        }
        return Ok(extraction(
            "",
            "fallback-metadata",
            Some("Tesseract indisponível no host; documento indexado apenas por metadados."),
        ));
    }
    Ok(extraction("", "metadata-only", None))
}

async fn read_limited(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(limit)
        .read_to_end(&mut bytes)
        .await?;
    Ok(bytes)
}

async fn run_tool(command: &mut Command, seconds: u64) -> Option<String> {
    let mut child = command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?.take(TOOL_LIMIT + 1);
    let mut bytes = Vec::new();
    let valid = timeout(Duration::from_secs(seconds), async {
        stdout.read_to_end(&mut bytes).await.ok()?;
        drop(stdout);
        child.wait().await.ok().map(|status| status.success())
    })
    .await
    .ok()??;
    (valid && bytes.len() as u64 <= TOOL_LIMIT)
        .then(|| String::from_utf8_lossy(&bytes).trim().to_owned())
}

fn native_pdf(bytes: &[u8]) -> String {
    fn latin1(bytes: &[u8]) -> String {
        bytes.iter().copied().map(char::from).collect()
    }
    let mut chunks = Vec::new();
    extract_literals(&latin1(bytes), &mut chunks);
    let mut rest = bytes;
    while let Some(start) = rest.windows(6).position(|window| window == b"stream") {
        let stream = &rest[start + 6..];
        let stream = stream
            .strip_prefix(b"\r\n")
            .or_else(|| stream.strip_prefix(b"\n"))
            .unwrap_or(stream);
        let Some(end) = stream.windows(9).position(|window| window == b"endstream") else {
            break;
        };
        let mut inflated = Vec::new();
        if ZlibDecoder::new(&stream[..end])
            .take(TOOL_LIMIT)
            .read_to_end(&mut inflated)
            .is_ok()
        {
            extract_literals(&latin1(&inflated), &mut chunks);
        }
        if chunks.iter().map(String::len).sum::<usize>() > TOOL_LIMIT as usize {
            break;
        }
        rest = &stream[end + 9..];
    }
    collapse(&chunks.join(" "))
}

fn extract_literals(content: &str, chunks: &mut Vec<String>) {
    static TEXT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj").unwrap());
    static TEXT_ARRAY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)\[(.*?)\]\s*TJ").unwrap());
    static LITERAL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\(([^()\\]*(?:\\.[^()\\]*)*)\)").unwrap());
    fn unescape(text: &str) -> String {
        text.replace(r"\n", "\n")
            .replace(r"\r", "\r")
            .replace(r"\t", "\t")
            .replace(r"\(", "(")
            .replace(r"\)", ")")
            .replace(r"\\", "\\")
    }
    chunks.extend(
        TEXT.captures_iter(content)
            .map(|m| unescape(&m[1]))
            .filter(|text| !text.trim().is_empty()),
    );
    for array in TEXT_ARRAY.captures_iter(content) {
        let parts: String = LITERAL
            .captures_iter(&array[1])
            .map(|m| unescape(&m[1]))
            .collect();
        if !parts.is_empty() {
            chunks.push(parts);
        }
    }
}
