use std::collections::HashMap;

use axum::{
    extract::{Query, State},
    http::HeaderMap,
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    auth::{FriendScope, friend_scope},
    db::StoreResult,
    documents::{self, Document, DocumentFilter},
    http::{ApiJson, ApiResult, App, require_device},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchQuery {
    q: Option<String>,
    doc_type: Option<String>,
    tag: Option<String>,
    limit: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct SearchResponse {
    query: String,
    results: Vec<SearchResult>,
}

#[derive(Serialize)]
struct SearchResult {
    document: Document,
    snippet: String,
    rank: f64,
}

pub(crate) async fn search(
    State(app): State<App>,
    Query(input): Query<SearchQuery>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<SearchResponse>> {
    let device = require_device(&app, &headers).await?;
    let query = input.q.unwrap_or_default();
    let limit = input
        .limit
        .as_deref()
        .and_then(|raw| raw.parse::<f64>().ok())
        .filter(|number| !number.is_nan() && *number != 0.)
        .unwrap_or(30.)
        .clamp(1., 100.)
        .floor() as usize;
    let full = app
        .db
        .read(move |conn| {
            let scope = friend_scope(conn, &device)?;
            let results = if let Some(fts) = safe_query(&query) {
                search_fts(conn, &fts, input.doc_type, input.tag, scope.as_ref(), limit)?
            } else {
                let mut filter = DocumentFilter::default();
                filter.doc_type = input.doc_type;
                filter.tag = input.tag;
                documents::list_documents(conn, &filter, scope.as_ref())?
                    .into_iter()
                    .take(limit)
                    .map(|document| SearchResult {
                        snippet: document.summary.clone(),
                        document,
                        rank: 0.,
                    })
                    .collect()
            };
            Ok(SearchResponse { query, results })
        })
        .await?;
    Ok(ApiJson(full))
}

fn safe_query(query: &str) -> Option<String> {
    let cleaned: String = query
        .chars()
        .map(|ch| {
            if matches!(
                ch,
                '"' | '\'' | '`' | '*' | '(' | ')' | ':' | '^' | '~' | '\\'
            ) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    let terms = cleaned
        .split_whitespace()
        .take(12)
        .map(|term| format!("\"{term}\"*"))
        .collect::<Vec<_>>();
    (!terms.is_empty()).then(|| terms.join(" AND "))
}

fn search_fts(
    conn: &Connection,
    query: &str,
    doc_type: Option<String>,
    tag: Option<String>,
    scope: Option<&FriendScope>,
    limit: usize,
) -> StoreResult<Vec<SearchResult>> {
    let clean_tag = tag
        .map(|value| normalize_tag(&value))
        .filter(|tag| !tag.is_empty());
    let (documents_ids, folder_ids) = scope_filter(scope);
    let mut stmt = conn.prepare_cached(
        "SELECT f.document_id,
          snippet(documents_fts,4,'<mark>','</mark>','…',20),
          snippet(documents_fts,1,'<mark>','</mark>','…',10),bm25(documents_fts) AS score
         FROM documents_fts f JOIN documents d ON d.id=f.document_id
         WHERE documents_fts MATCH ?1 AND d.trashed_at IS NULL
           AND (?2 IS NULL OR d.doc_type=?2)
           AND (?3 IS NULL OR EXISTS (
             SELECT 1 FROM document_tags dt JOIN tags t ON t.id=dt.tag_id
             WHERE dt.document_id=d.id AND t.name=?3))
           AND (?4 OR d.id IN (SELECT value FROM json_each(?5))
                OR d.folder_id IN (SELECT value FROM json_each(?6)))
         ORDER BY score ASC LIMIT ?7",
    )?;
    let mut rows = stmt.query(params![
        query,
        doc_type,
        clean_tag,
        scope.is_none(),
        documents_ids,
        folder_ids,
        limit
    ])?;
    let mut results = Vec::with_capacity(limit);
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let Some(document) = documents::document(conn, &id)? else {
            continue;
        };
        let content: String = row.get(1)?;
        let title: String = row.get(2)?;
        let snippet = if content.contains("<mark>") {
            content
        } else if !title.is_empty() {
            title
        } else if !content.is_empty() {
            content
        } else {
            document.summary.clone()
        };
        results.push(SearchResult {
            document,
            snippet,
            rank: row.get(3)?,
        });
    }
    Ok(results)
}

fn normalize_tag(tag: &str) -> String {
    tag.strip_prefix('#').unwrap_or(tag).to_lowercase()
}

fn scope_filter(scope: Option<&FriendScope>) -> (String, String) {
    scope.map_or_else(
        || ("[]".to_owned(), "[]".to_owned()),
        |scope| {
            (
                json!(scope.documents).to_string(),
                json!(scope.folders).to_string(),
            )
        },
    )
}

pub(crate) async fn list_tags(
    State(app): State<App>,
    headers: HeaderMap,
) -> ApiResult<ApiJson<Value>> {
    let device = require_device(&app, &headers).await?;
    let tags = app
        .db
        .read(move |conn| {
            let scope = friend_scope(conn, &device)?;
            match scope.as_ref() {
                Some(scope) => friend_tags(conn, scope),
                None => owner_tags(conn),
            }
        })
        .await?;
    Ok(ApiJson(json!({"tags": tags})))
}

fn owner_tags(conn: &Connection) -> StoreResult<Vec<Value>> {
    let mut stmt = conn.prepare_cached(
        "SELECT t.id,t.name,t.color,t.auto_suggested,
         COUNT(DISTINCT CASE WHEN d.trashed_at IS NULL THEN dt.document_id END) AS cnt
         FROM tags t LEFT JOIN document_tags dt ON dt.tag_id=t.id
         LEFT JOIN documents d ON d.id=dt.document_id GROUP BY t.id
         HAVING cnt>0 ORDER BY cnt DESC,t.name ASC",
    )?;
    Ok(stmt
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
                "color": row.get::<_, String>(2)?, "autoSuggested": row.get::<_, bool>(3)?,
                "count": row.get::<_, u64>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

#[derive(Serialize)]
struct FriendTag {
    name: String,
    color: String,
    count: u64,
}

fn friend_tags(conn: &Connection, scope: &FriendScope) -> StoreResult<Vec<Value>> {
    let (docs, folders) = scope_filter(Some(scope));
    let mut stmt = conn.prepare_cached(
        "SELECT t.name,t.color FROM document_tags x JOIN tags t ON t.id=x.tag_id
         JOIN documents d ON d.id=x.document_id WHERE d.trashed_at IS NULL
         AND (d.id IN (SELECT value FROM json_each(?1)) OR d.folder_id IN (SELECT value FROM json_each(?2)))
         ORDER BY d.updated_at DESC,d.rowid ASC,t.name ASC",
    )?;
    let mut rows = stmt.query(params![docs, folders])?;
    let mut indexes: HashMap<String, usize> = HashMap::new();
    let mut tags: Vec<FriendTag> = vec![];
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        if let Some(index) = indexes.get(&name) {
            tags[*index].count += 1;
        } else {
            indexes.insert(name.clone(), tags.len());
            tags.push(FriendTag {
                name,
                color: row.get(1)?,
                count: 1,
            });
        }
    }
    Ok(tags.into_iter().map(|tag| json!(tag)).collect())
}
