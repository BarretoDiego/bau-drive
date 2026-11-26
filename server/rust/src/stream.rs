use std::io::SeekFrom;

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::{
    documents::VersionBlob,
    http::{ApiError, ApiResult},
};

const FILE_NAME_ENCODING: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

#[derive(Debug, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
}

impl ByteRange {
    fn length(&self) -> u64 {
        self.end - self.start + 1
    }
}

fn parse_range(value: &str, total: u64) -> Option<ByteRange> {
    let (unit, size) = value.trim().split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || total == 0 {
        return None;
    }
    let (from, to) = size.split_once('-')?;
    let parse = |digits: &str| -> Option<u64> {
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        digits.parse().ok()
    };
    if from.is_empty() {
        let suffix = parse(to)?;
        return (suffix > 0).then_some(ByteRange {
            start: total.saturating_sub(suffix),
            end: total - 1,
        });
    }
    let start = parse(from)?;
    let end = if to.is_empty() {
        total - 1
    } else {
        parse(to)?.min(total - 1)
    };
    (start <= end && start < total).then_some(ByteRange { start, end })
}

pub(crate) fn range_is_valid(raw: Option<&HeaderValue>, size: u64) -> bool {
    raw.is_none_or(|value| {
        value
            .to_str()
            .ok()
            .and_then(|text| parse_range(text, size))
            .is_some()
    })
}

pub(crate) async fn serve_blob(
    blob: VersionBlob,
    headers: &HeaderMap,
    download: bool,
) -> ApiResult<Response> {
    let range = if let Some(raw) = headers.get(header::RANGE) {
        match raw
            .to_str()
            .ok()
            .and_then(|value| parse_range(value, blob.size))
        {
            Some(range) => Some(range),
            None => {
                let mut response =
                    ApiError::new(StatusCode::RANGE_NOT_SATISFIABLE, "range_not_satisfiable")
                        .into_response();
                response.headers_mut().insert(
                    header::CONTENT_RANGE,
                    header_value(&format!("bytes */{}", blob.size))?,
                );
                return Ok(response);
            }
        }
    } else {
        None
    };
    let mut file = tokio::fs::File::open(&blob.path)
        .await
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::NotFound => ApiError::not_found("blob_not_found"),
            _ => ApiError::internal(err),
        })?;

    let inline_safe = matches!(
        blob.mime
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "application/pdf"
            | "text/plain"
            | "text/markdown"
            | "text/csv"
            | "image/jpeg"
            | "image/png"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/bmp"
    );
    let disposition = if download || !inline_safe {
        "attachment"
    } else {
        "inline"
    };
    let encoded = utf8_percent_encode(&blob.file_name, FILE_NAME_ENCODING);
    let length = range.as_ref().map_or(blob.size, ByteRange::length);
    let mut response_headers = HeaderMap::from_iter([
        (header::CONTENT_TYPE, header_value(&blob.mime)?),
        (header::CONTENT_LENGTH, header_value(&length.to_string())?),
        (header::ACCEPT_RANGES, HeaderValue::from_static("bytes")),
        (header::ETAG, header_value(&format!("\"{}\"", blob.digest))?),
        (
            header::CONTENT_DISPOSITION,
            header_value(&format!("{disposition}; filename*=UTF-8''{encoded}"))?,
        ),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
        (
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ),
        (
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        ),
    ]);
    let status = if let Some(range) = range {
        file.seek(SeekFrom::Start(range.start))
            .await
            .map_err(ApiError::internal)?;
        response_headers.insert(
            header::CONTENT_RANGE,
            header_value(&format!(
                "bytes {}-{}/{}",
                range.start, range.end, blob.size
            ))?,
        );
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let bytes = ReaderStream::with_capacity(file.take(length), 64 * 1024);
    Ok((status, response_headers, Body::from_stream(bytes)).into_response())
}

fn header_value(value: &str) -> ApiResult<HeaderValue> {
    HeaderValue::from_str(value).map_err(ApiError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_one_range_and_clamps_the_end() {
        assert_eq!(
            parse_range(" bytes=2-100 ", 7),
            Some(ByteRange { start: 2, end: 6 })
        );
        assert_eq!(
            parse_range("BYTES=-3", 7),
            Some(ByteRange { start: 4, end: 6 })
        );
        assert_eq!(parse_range("bytes=7-", 7), None);
        assert_eq!(parse_range("bytes=+5-", 7), None);
        assert_eq!(parse_range("bytes=2-3,5-6", 7), None);
    }
}
