use std::{fs, path::Path};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tower::ServiceExt;

use crate::{db::DB_FILE, http::router};

const OWNER: &str = "fixture-owner-bearer-for-bau-drive";
const FRIEND: &str = "fixture-friend-bearer-for-bau-drive";

fn paired_devices(directory: &Path, owner_included: bool) {
    let mut devices = vec![json!({
        "id": "dev_fixture_friend", "name": "Amiga", "role": "friend", "platform": "android",
        "tokenHash": hex::encode(Sha256::digest(FRIEND.as_bytes())),
        "createdAt": "2026-11-26T00:00:00.000Z", "lastSeenAt": "2026-11-26T00:00:00.000Z",
    })];
    if owner_included {
        devices.insert(
            0,
            json!({
                "id": "dev_fixture_owner", "name": "Dono", "role": "owner", "platform": "web",
                "tokenHash": hex::encode(Sha256::digest(OWNER.as_bytes())),
                "createdAt": "2026-11-26T00:00:00.000Z", "lastSeenAt": "2026-11-26T00:00:00.000Z",
            }),
        );
    }
    let payload =
        json!({"version": 2, "updatedAt": "2026-11-26T00:00:00.000Z", "devices": devices});
    fs::write(directory.join("devices.json"), payload.to_string()).expect("fixture device file");
}

async fn json_call(
    app: &Router,
    method: &str,
    target: &str,
    token: Option<&str>,
    payload: Option<Value>,
    want: StatusCode,
) -> Value {
    let mut req = Request::builder().method(method).uri(target);
    if let Some(token) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if payload.is_some() {
        req = req.header(header::CONTENT_TYPE, "application/json");
    }
    let response = app
        .clone()
        .oneshot(
            req.body(
                payload
                    .map(|value| Body::from(value.to_string()))
                    .unwrap_or_default(),
            )
            .expect("request"),
        )
        .await
        .expect("service");
    let status = response.status();
    let raw = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body");
    assert_eq!(
        status,
        want,
        "{method} {target}: {}",
        String::from_utf8_lossy(&raw)
    );
    serde_json::from_slice(&raw).expect("JSON response")
}

#[tokio::test]
async fn direct_upload_preserves_version_acl_ticket_and_content_addressing() {
    let fixture = tempdir().expect("data");
    paired_devices(fixture.path(), true);
    let app = router(fixture.path()).await.expect("router");

    let first = json_call(
        &app,
        "POST",
        "/v1/documents/upload",
        Some(OWNER),
        Some(
            json!({"fileName":"Ação.txt","contentText":"0123456789","tags":[" #Pesquisa local "]}),
        ),
        StatusCode::CREATED,
    )
    .await;
    let id = first["document"]["id"].as_str().expect("doc id");
    let sha = first["version"]["sha256"].as_str().expect("digest");
    assert_eq!(sha, hex::encode(Sha256::digest(b"0123456789")));
    assert_eq!(first["document"]["tags"][0]["name"], "pesquisa-local");
    assert_eq!(first["version"]["changeNote"], "Upload inicial");
    assert_eq!(first["deduplicated"], false);
    assert_eq!(first["isNewVersion"], false);

    let second = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/documents/upload")
                .header(header::AUTHORIZATION, format!("Bearer {OWNER}"))
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header("X-File-Name", "Conteudo.txt")
                .header("X-Document-Id", id)
                .body(Body::from("0123456789"))
                .expect("request"),
        )
        .await
        .expect("service");
    assert_eq!(second.status(), StatusCode::CREATED);
    let second: Value = serde_json::from_slice(
        &to_bytes(second.into_body(), 64 * 1024)
            .await
            .expect("response"),
    )
    .expect("version metadata");
    assert_eq!(second["deduplicated"], true);
    assert_eq!(second["isNewVersion"], true);
    assert_eq!(second["version"]["versionNumber"], 2);
    assert_eq!(second["document"]["name"], "Ação.txt");
    assert_eq!(second["redundancyJobId"], first["redundancyJobId"]);

    let check = Connection::open(fixture.path().join(DB_FILE)).expect("database");
    let (refs, path): (u64, String) = check
        .query_row(
            "SELECT ref_count, storage_path FROM blobs WHERE sha256=?1",
            [sha],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("blob");
    assert_eq!(refs, 2);
    assert_eq!(
        Path::new(&path),
        fixture
            .path()
            .join("blobs")
            .join(&sha[..2])
            .join(&sha[2..4])
            .join(sha)
    );
    assert_eq!(fs::read(path).expect("blob"), b"0123456789");
    assert_eq!(
        check
            .query_row("SELECT COUNT(*) FROM ocr_jobs", [], |row| row
                .get::<_, u64>(0))
            .expect("queue"),
        2
    );
    assert_eq!(
        check
            .query_row(
                "SELECT COUNT(*) FROM documents_fts WHERE documents_fts MATCH 'pesquisa*'",
                [],
                |row| row.get::<_, u64>(0)
            )
            .expect("FTS"),
        1
    );

    let base = format!("/v1/documents/{id}");
    json_call(
        &app,
        "GET",
        &base,
        Some(FRIEND),
        None,
        StatusCode::FORBIDDEN,
    )
    .await;
    check.execute(
        "INSERT INTO shares(id,target_type,target_id,kind,permission,friend_device_id,created_at)
         VALUES('shr_fixture','document',?1,'tailscale_friend','read','dev_fixture_friend','2026-11-26T00:00:00.000Z')",
        [id],
    ).expect("friend share");
    let result = json_call(&app, "GET", &base, Some(FRIEND), None, StatusCode::OK).await;
    assert_eq!(result["versions"].as_array().expect("versions").len(), 2);

    let issued = json_call(
        &app,
        "POST",
        &format!("{base}/stream-ticket"),
        Some(OWNER),
        Some(json!({"version":1})),
        StatusCode::OK,
    )
    .await;
    let ticket = issued["ticket"].as_str().expect("stream ticket");
    let uri = format!("{}?ticket={ticket}", issued["path"].as_str().expect("path"));
    let transfer = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(&uri)
                .header(header::RANGE, "bytes=2-5")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("service");
    assert_eq!(transfer.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(transfer.headers()[header::CONTENT_RANGE], "bytes 2-5/10");
    assert_eq!(
        transfer.headers()[header::CONTENT_DISPOSITION],
        "inline; filename*=UTF-8''A%C3%A7%C3%A3o.txt"
    );
    assert_eq!(
        &to_bytes(transfer.into_body(), 16).await.expect("range")[..],
        b"2345"
    );

    paired_devices(fixture.path(), false);
    json_call(&app, "GET", &uri, None, None, StatusCode::UNAUTHORIZED).await;
}

#[tokio::test]
async fn permanent_purge_preserves_shared_blobs_until_the_last_version_disappears() {
    let fixture = tempdir().expect("data");
    paired_devices(fixture.path(), true);
    let app = router(fixture.path()).await.expect("router");
    let mut ids = vec![];
    for name in ["Primeiro.md", "Segundo.md"] {
        let saved = json_call(
            &app,
            "POST",
            "/v1/documents/upload",
            Some(OWNER),
            Some(json!({"fileName":name,"contentText":"blob fixture"})),
            StatusCode::CREATED,
        )
        .await;
        ids.push(saved["document"]["id"].as_str().expect("id").to_owned());
    }
    let db = Connection::open(fixture.path().join(DB_FILE)).expect("database");
    let file = db
        .query_row("SELECT storage_path FROM blobs", [], |row| {
            row.get::<_, String>(0)
        })
        .expect("file");
    json_call(
        &app,
        "DELETE",
        &format!("/v1/documents/{}?permanent=1", ids[0]),
        Some(OWNER),
        None,
        StatusCode::OK,
    )
    .await;
    assert!(Path::new(&file).is_file());
    assert_eq!(
        db.query_row("SELECT ref_count FROM blobs", [], |row| row
            .get::<_, u64>(0))
            .expect("retained reference"),
        1
    );
    json_call(
        &app,
        "DELETE",
        &format!("/v1/documents/{}?permanent=1", ids[1]),
        Some(OWNER),
        None,
        StatusCode::OK,
    )
    .await;
    assert!(!Path::new(&file).exists());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM blobs", [], |row| row.get::<_, u64>(0))
            .expect("blob count"),
        0
    );
}
