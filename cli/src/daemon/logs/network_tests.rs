use super::{spawn_network_listener, DaemonLogs, RequestMethods, MAX_BUFFER_SIZE};
use crate::daemon::handlers::{har::handle_har_export, inspect::handle_network};
use axum::{http::Method, response::Redirect, routing::any, Router};
use chromiumoxide::browser::{Browser, BrowserConfig};
use chromiumoxide::cdp::browser_protocol::network::{Headers, RequestId};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

#[test]
fn parallel_requests_and_redirects_use_their_own_latest_method() {
    let mut methods = RequestMethods::default();
    let first = RequestId::new("1");
    let second = RequestId::new("2");
    methods.record(first.clone(), "POST".into());
    methods.record(second.clone(), "PATCH".into());
    methods.record(first.clone(), "GET".into()); // POST followed by 303

    assert_eq!(methods.resolve(&second, None), "PATCH");
    assert_eq!(methods.resolve(&first, None), "GET");
    // loadingFailed can follow responseReceived for the same ID.
    assert_eq!(methods.resolve(&second, None), "PATCH");
}

#[test]
fn missing_request_uses_only_observed_headers() {
    let methods = RequestMethods::default();
    let id = RequestId::new("missing");
    assert_eq!(methods.resolve(&id, None), "");
    let headers = Headers::new(json!({":method": "DELETE"}));
    assert_eq!(methods.resolve(&id, Some(&headers)), "DELETE");
}

#[test]
fn methods_are_bounded_and_eviction_does_not_invent_a_get() {
    let mut methods = RequestMethods::default();
    for i in 0..=MAX_BUFFER_SIZE {
        methods.record(RequestId::new(i.to_string()), "POST".into());
    }
    assert_eq!(methods.resolve(&RequestId::new("0"), None), "");
    assert_eq!(methods.resolve(&RequestId::new("1"), None), "POST");
}

// Exercise the real CDP events. The HTTP/1 server echoes the method it actually received.
// cargo test network_methods_match_server -- --ignored
#[tokio::test]
#[ignore = "requires Chrome or Chromium"]
async fn network_methods_match_server() {
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let app =
        Router::new()
            .route("/rewrite", any(|| async { Redirect::to("/after-303") }))
            .route(
                "/preserve",
                any(|| async { Redirect::temporary("/after-307") }),
            )
            .route(
                "/error",
                any(|method: Method| async move {
                    (axum::http::StatusCode::CONFLICT, method.to_string())
                }),
            )
            .fallback(|method: Method| async move { method.to_string() });
    let server = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });

    let tmp = tempfile::tempdir().unwrap();
    let config = BrowserConfig::builder()
        .chrome_executable(gsd_browser_common::chrome::find_chrome(None).unwrap())
        .user_data_dir(tmp.path().join("profile"))
        .new_headless_mode()
        .build()
        .unwrap();
    let (mut browser, mut handler) = Browser::launch(config).await.unwrap();
    let driver = tokio::spawn(async move { while let Some(Ok(_)) = handler.next().await {} });
    let page = browser.new_page("about:blank").await.unwrap();
    let logs = DaemonLogs::new();
    spawn_network_listener(
        &page,
        logs.network.clone(),
        logs.current_recording_seq.clone(),
    )
    .await;
    page.goto(origin.as_str()).await.unwrap();
    let methods = page
        .evaluate_expression(
            r#"
        Promise.all([
            fetch('/read').then(r => r.text()),
            fetch('/write', { method: 'POST' }).then(r => r.text()),
            new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                xhr.open('POST', '/xhr');
                xhr.onload = () => resolve(xhr.responseText);
                xhr.onerror = reject;
                xhr.send();
            }),
            fetch('/rewrite', { method: 'POST' }).then(r => r.text()),
            fetch('/preserve', { method: 'PUT' }).then(r => r.text()),
            fetch('/error', { method: 'PATCH' }).then(r => r.text())
        ])
    "#,
        )
        .await
        .unwrap()
        .into_value::<Vec<String>>()
        .unwrap();

    let paths = [
        "/read",
        "/write",
        "/xhr",
        "/after-303",
        "/after-307",
        "/error",
    ];
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let entries = logs.network.snapshot();
            if paths
                .iter()
                .all(|p| entries.iter().any(|e| e.url.ends_with(p)))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    browser.close().await.unwrap();
    browser.wait().await.unwrap();
    driver.abort();
    server.abort();

    let network = handle_network(&logs, &json!({"filter":"fetch-xhr"})).unwrap();
    let file = tmp.path().join("output.har");
    handle_har_export(&logs, &json!({"filename": file})).unwrap();
    let har: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();

    assert_eq!(methods, ["GET", "POST", "POST", "GET", "PUT", "PATCH"]);
    for (path, method) in paths.iter().zip(methods) {
        let url = format!("{origin}{path}");
        let entry = network["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["url"] == url)
            .unwrap();
        assert_eq!(entry["method"], method, "network {path}");
        assert_eq!(entry["failed"], *path == "/error");
        let exported = har["log"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["request"]["url"] == url)
            .unwrap();
        assert_eq!(exported["request"]["method"], method, "HAR {path}");
    }
}
