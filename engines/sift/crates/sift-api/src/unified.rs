//! Stable integration contract. Served behind the existing control API auth.
//! Capabilities describe API availability, not resolver health or readiness.
pub const CAPABILITIES: &str = r#"{"contract_version":1,"engine":"sift","capabilities":["doh","filtering","rewrites","clients","dns-settings","fencing-v1"]}"#;

use axum::{
    Json,
    extract::Request,
    http::{Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::sync::atomic::{AtomicU64, Ordering};

/// Per-process incarnation plus monotonic ownership generation. Shared by all
/// listeners through AppState, never touched on the DNS query path.
pub struct Fence {
    boot_id: String,
    epoch: AtomicU64,
    gate: tokio::sync::Mutex<()>,
}

impl Default for Fence {
    fn default() -> Self {
        Self {
            boot_id: format!("{:032x}", rand::random::<u128>()),
            epoch: AtomicU64::new(0),
            gate: tokio::sync::Mutex::new(()),
        }
    }
}

impl Fence {
    pub fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({"fencing_version":1,"bootId":self.boot_id,"epoch":self.epoch.load(Ordering::SeqCst)})
    }
}

/// Auth MUST run before this gate. Holding the guard through the handler makes
/// advancing an epoch a drain barrier for already-running control mutations.
pub async fn fenced(fence: &Fence, req: Request, next: Next) -> Response {
    const EPOCH: &str = "x-unified-epoch";
    const BOOT: &str = "x-unified-boot-id";
    let advance = req.uri().path() == "/unified/fence/claim" && req.method() == Method::POST;
    let tagged = req.headers().contains_key(EPOCH) || req.headers().contains_key(BOOT);
    let mutation = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    if !tagged && !advance {
        if mutation {
            let _guard = fence.gate.lock().await;
            return next.run(req).await;
        }
        return next.run(req).await;
    }
    let headers = req.headers();
    let epoch = headers
        .get(EPOCH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            if v.starts_with('0') || !v.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            v.parse::<u64>()
                .ok()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        });
    let Some(epoch) = epoch else {
        return (StatusCode::BAD_REQUEST, "fence_headers").into_response();
    };
    if headers.get_all(EPOCH).iter().count() != 1 || headers.get_all(BOOT).iter().count() != 1 {
        return (StatusCode::BAD_REQUEST, "fence_headers").into_response();
    }
    if headers.get(BOOT).and_then(|v| v.to_str().ok()) != Some(fence.boot_id.as_str()) {
        return (StatusCode::CONFLICT, "fence_boot_changed").into_response();
    }
    let _guard = fence.gate.lock().await;
    let current = fence.epoch.load(Ordering::SeqCst);
    if epoch < current || (!advance && epoch != current) {
        return (StatusCode::CONFLICT, "fence_stale").into_response();
    }
    if advance {
        fence.epoch.store(epoch, Ordering::SeqCst);
    }
    next.run(req).await
}

pub async fn fence_status(
    axum::extract::State(s): axum::extract::State<crate::state::Shared>,
) -> impl IntoResponse {
    (
        [("cache-control", "no-store")],
        Json(s.unified_fence.snapshot()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, body::Body, extract::State, middleware, routing::post};
    use std::sync::Arc;
    use tower::ServiceExt as _;

    fn request(path: &str, fence: &Fence, epoch: &str) -> Request {
        Request::builder()
            .method("POST")
            .uri(path)
            .header("x-unified-epoch", epoch)
            .header("x-unified-boot-id", &fence.boot_id)
            .body(Body::empty())
            .unwrap()
    }
    fn app(fence: Arc<Fence>, writes: Arc<AtomicU64>) -> Router {
        Router::new().route("/unified/fence/claim",post(||async{StatusCode::OK}))
            .route("/write",post(move||{let writes=writes.clone();async move{writes.fetch_add(1,Ordering::SeqCst);StatusCode::OK}}))
            .layer(middleware::from_fn_with_state(fence,|State(f):State<Arc<Fence>>,r:Request,n:Next|async move{fenced(&f,r,n).await}))
    }

    #[tokio::test]
    async fn stale_unclaimed_and_previous_boot_requests_cannot_mutate() {
        let f = Arc::new(Fence::default());
        let writes = Arc::new(AtomicU64::new(0));
        let a = app(f.clone(), writes.clone());
        assert_eq!(
            a.clone()
                .oneshot(request("/write", &f, "10"))
                .await
                .unwrap()
                .status(),
            409
        );
        assert_eq!(
            a.clone()
                .oneshot(request("/unified/fence/claim", &f, "10"))
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            a.clone()
                .oneshot(request("/write", &f, "10"))
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            a.clone()
                .oneshot(request("/unified/fence/claim", &f, "11"))
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            a.clone()
                .oneshot(request("/write", &f, "10"))
                .await
                .unwrap()
                .status(),
            409
        );
        assert_eq!(
            a.clone()
                .oneshot(request("/unified/fence/claim", &f, "10"))
                .await
                .unwrap()
                .status(),
            409
        );
        for bad in ["", "0", "01", "-1", "+1", "1.0", " 11", "9007199254740992"] {
            assert_eq!(
                a.clone()
                    .oneshot(request("/unified/fence/claim", &f, bad))
                    .await
                    .unwrap()
                    .status(),
                400
            );
        }
        let restarted = Arc::new(Fence::default());
        let b = app(restarted, writes.clone());
        assert_eq!(
            b.oneshot(request("/write", &f, "11"))
                .await
                .unwrap()
                .status(),
            409
        );
        assert_eq!(writes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn epoch_advance_drains_inflight_mutation_before_acknowledgement() {
        use tokio::sync::Notify;
        let f = Arc::new(Fence::default());
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let entered = started.clone();
        let finish = release.clone();
        let a =
            Router::new()
                .route("/unified/fence/claim", post(|| async { StatusCode::OK }))
                .route(
                    "/write",
                    post(move || {
                        let entered = entered.clone();
                        let finish = finish.clone();
                        async move {
                            entered.notify_one();
                            finish.notified().await;
                            StatusCode::OK
                        }
                    }),
                )
                .layer(middleware::from_fn_with_state(
                    f.clone(),
                    |State(f): State<Arc<Fence>>, r: Request, n: Next| async move {
                        fenced(&f, r, n).await
                    },
                ));
        a.clone()
            .oneshot(request("/unified/fence/claim", &f, "10"))
            .await
            .unwrap();
        let old = tokio::spawn(a.clone().oneshot(request("/write", &f, "10")));
        started.notified().await;
        let mut advance =
            tokio::spawn(a.clone().oneshot(request("/unified/fence/claim", &f, "11")));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), &mut advance)
                .await
                .is_err()
        );
        release.notify_one();
        assert_eq!(old.await.unwrap().unwrap().status(), 200);
        assert_eq!(advance.await.unwrap().unwrap().status(), 200);
        assert_eq!(
            a.oneshot(request("/write", &f, "10"))
                .await
                .unwrap()
                .status(),
            409
        );
    }
    #[test]
    fn contract_is_versioned_and_does_not_claim_health() {
        assert!(CAPABILITIES.contains("\"contract_version\":1"));
        assert!(CAPABILITIES.contains("\"engine\":\"sift\""));
        assert!(!CAPABILITIES.contains("ready"));
        assert!(!CAPABILITIES.contains("password"));
    }
}
