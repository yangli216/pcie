use crate::{http_server, test_mode, ConsultationResult, SharedAppState};
use actix_web::{
    body::{EitherBody, MessageBody},
    dev::{ServiceRequest, ServiceResponse},
    http::StatusCode,
    middleware::{from_fn, Next},
    web, HttpRequest, HttpResponse,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Default)]
pub(crate) struct TestDriverState {
    pending_commands: Mutex<HashMap<String, oneshot::Sender<Value>>>,
}

struct DriverToken([u8; 32]);

fn authorize_test_driver(req: &HttpRequest) -> Result<(), HttpResponse> {
    if let (Some(token), Some(provided)) = (
        req.app_data::<web::Data<DriverToken>>(),
        req.headers().get("x-flowbench-token"),
    ) {
        let digest: [u8; 32] = Sha256::digest(provided.as_bytes()).into();
        if bool::from(token.0.ct_eq(&digest)) {
            return Ok(());
        }
    }
    Err(HttpResponse::Forbidden().json(json!({
        "status": "error", "code": "FORBIDDEN", "message": "测试桥鉴权失败"
    })))
}

async fn authenticate<B: MessageBody>(
    req: ServiceRequest,
    next: Next<B>,
) -> actix_web::Result<ServiceResponse<EitherBody<B>>> {
    if let Err(response) = authorize_test_driver(req.request()) {
        return Ok(req.into_response(response).map_into_right_body());
    }
    Ok(next.call(req).await?.map_into_left_body())
}

pub(crate) fn configure_test_driver_routes(cfg: &mut web::ServiceConfig) {
    mount_routes(cfg, test_mode::driver_token().as_deref());
}

fn mount_routes(cfg: &mut web::ServiceConfig, token: Option<&str>) {
    let Some(secret) = token else {
        return;
    };
    cfg.service(
        web::scope("/__flowbench/test")
            .app_data(web::Data::new(DriverToken(
                Sha256::digest(secret.as_bytes()).into(),
            )))
            .app_data(web::JsonConfig::default().error_handler(|err, _| {
                let response = failure(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "请求体必须是有效的 JSON",
                );
                actix_web::error::InternalError::from_response(err, response).into()
            }))
            .wrap(from_fn(authenticate))
            .route("/status", web::get().to(status))
            .route("/window", web::post().to(window_action))
            .route("/events", web::get().to(events))
            .route(
                "/{command:session|drain|perform}",
                web::post().to(window_command),
            ),
    );
}

fn failure(code: StatusCode, reason: &str, message: &str) -> HttpResponse {
    HttpResponse::build(code).json(json!({
        "ok": false, "status": if code.is_client_error() { "blocked" } else { "unknown" },
        "error": reason, "message": message
    }))
}

fn window_unavailable() -> HttpResponse {
    failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "window_unavailable",
        "无法读取测试主窗口",
    )
}

fn state_unavailable() -> HttpResponse {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "state_unavailable",
        "无法读取测试状态",
    )
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, HttpResponse> {
    app.get_webview_window("main")
        .ok_or_else(window_unavailable)
}

fn bounds(window: &WebviewWindow) -> Result<Value, HttpResponse> {
    let p = window.outer_position().map_err(|_| window_unavailable())?;
    let s = window.outer_size().map_err(|_| window_unavailable())?;
    Ok(json!({ "x": p.x, "y": p.y, "width": s.width, "height": s.height }))
}

fn test_sleep_duration(enabled: bool, ms: u64) -> Result<Duration, String> {
    if !enabled {
        return Err("测试桥未启用".into());
    }
    Ok(Duration::from_millis(ms.min(2000)))
}

#[tauri::command]
pub(crate) async fn flowbench_test_sleep(ms: u64) -> Result<(), String> {
    let delay = test_sleep_duration(test_mode::test_mode_enabled(), ms)?;
    tokio::time::sleep(delay).await;
    Ok(())
}

#[tauri::command]
pub(crate) fn flowbench_test_command_result(
    webview: WebviewWindow,
    command_id: String,
    result: Value,
) -> Result<(), String> {
    if webview.label() != "main" || test_mode::driver_token().is_none() {
        return Err("测试桥未启用".into());
    }
    let state = webview.state::<TestDriverState>();
    let tx = state
        .pending_commands
        .lock()
        .map_err(|_| "测试桥不可用")?
        .remove(&command_id)
        .ok_or("指令已失效")?;
    tx.send(result).map_err(|_| "指令已失效".into())
}

// A disconnected HTTP client, a failed emit and a timeout all release the sender.
struct PendingCommand<'a> {
    state: &'a TestDriverState,
    id: String,
}

impl Drop for PendingCommand<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.state.pending_commands.lock() {
            pending.remove(&self.id);
        }
    }
}

async fn dispatch(
    window: &WebviewWindow,
    action: &str,
    payload: Value,
    wait_ms: u64,
) -> Result<Value, HttpResponse> {
    let state = window.state::<TestDriverState>();
    let command = PendingCommand {
        state: &state,
        id: Uuid::new_v4().to_string(),
    };
    let (tx, rx) = oneshot::channel();
    state
        .pending_commands
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(command.id.clone(), tx);
    window
        .emit_to(
            EventTarget::webview_window("main"),
            "flowbench-test-command",
            json!({
                "commandId": command.id, "action": action, "payload": payload,
                "expiresAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default().as_millis() as u64 + wait_ms
            }),
        )
        .map_err(|_| window_unavailable())?;

    tokio::time::timeout(Duration::from_millis(wait_ms), rx)
        .await
        .map_err(|_| {
            failure(
                StatusCode::GATEWAY_TIMEOUT,
                "bridge_timeout",
                "主窗口未在限时内确认指令",
            )
        })?
        .map_err(|_| window_unavailable())
}

fn event_summary(result: &ConsultationResult) -> Value {
    let payload = &result.record;
    let empty = serde_json::Map::new();
    let state = http_server::derive_result_state(result, payload.as_object().unwrap_or(&empty));
    let result_type = payload["resultType"].as_str().filter(|s| !s.is_empty());
    let reference_status = payload["referenceStatus"].as_str();
    let terminal =
        http_server::is_terminal_result(result_type.unwrap_or_default(), reference_status, state);
    // HIS can put arbitrary clinical text in its free-form feedback message.
    let message = payload["referenceMessage"]
        .as_str()
        .filter(|m| !m.is_empty())
        .map(|_| match reference_status {
            Some("success") => "回写成功",
            Some("failed") => "回写失败",
            Some("cancelled") => "回写已取消",
            Some("pending") => "等待回写",
            _ => "已收到回执消息",
        });
    json!({
        "id": http_server::current_event_id(result), "consultationId": result.consultation_id,
        "requestId": payload["requestId"].as_str().filter(|s| !s.is_empty()),
        "resultType": result_type, "emrType": payload["emrType"].as_str(),
        "referenceType": payload["referenceType"].as_str(), "action": payload["action"].as_str(),
        "referenceStatus": reference_status, "referenceMessage": message,
        "terminal": terminal, "timestamp": result.timestamp,
    })
}

async fn events(state: web::Data<SharedAppState>) -> HttpResponse {
    match state.event_queue.lock() {
        Ok(queue) => HttpResponse::Ok().json(
            json!({ "ok": true, "events": queue.iter().map(event_summary).collect::<Vec<_>>() }),
        ),
        Err(_) => state_unavailable(),
    }
}

async fn status(app: web::Data<AppHandle>, state: web::Data<SharedAppState>) -> HttpResponse {
    let window = match main_window(&app) {
        Ok(w) => w,
        Err(e) => return e,
    };
    let geometry = match bounds(&window) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let view = dispatch(&window, "status", Value::Null, 400)
        .await
        .unwrap_or(Value::Null);
    let Ok(current) = state.current_consultation.lock() else {
        return state_unavailable();
    };
    let visit = view["visitId"]
        .as_str()
        .or_else(|| current.as_ref()?.id_vis.as_deref());
    let consultation = view["consultationId"]
        .as_str()
        .or(visit)
        .or_else(|| Some(current.as_ref()?.id_pi.as_str()));
    let Ok(last) = state.last_result.lock() else {
        return state_unavailable();
    };
    let request_id = view["requestId"]
        .as_str()
        .or_else(|| {
            current
                .as_ref()?
                .extra
                .get("outpatientEmr")?
                .get("requestId")?
                .as_str()
        })
        .or_else(|| {
            last.as_ref()
                .filter(|r| Some(r.consultation_id.as_str()) == consultation)
                .and_then(|r| r.record["requestId"].as_str())
        });
    let Ok(queue) = state.event_queue.lock() else {
        return state_unavailable();
    };
    HttpResponse::Ok().json(json!({
        "ok": true, "bridgePort": http_server::bridge_port(), "testMode": true,
        "currentView": view["currentView"], "windowBounds": geometry, "activeConsultationId": consultation,
        "activeVisitId": visit, "activeRequestId": request_id, "hasLastResult": last.is_some(),
        "eventCount": queue.len()
    }))
}

async fn window_action(app: web::Data<AppHandle>, body: web::Json<Value>) -> HttpResponse {
    let window = match main_window(&app) {
        Ok(w) => w,
        Err(e) => return e,
    };
    let before = match bounds(&window) {
        Ok(s) => s,
        Err(e) => return e,
    };
    match body["action"].as_str() {
        Some("bounds") => HttpResponse::Ok().json(json!({ "ok": true, "windowBounds": before })),
        Some("move") => {
            let coord = |k: &str| body[k].as_i64().and_then(|n| i32::try_from(n).ok());
            let (Some(x), Some(y)) = (coord("x"), coord("y")) else {
                return failure(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "x、y 必须是有符号整数",
                );
            };
            if window
                .set_position(tauri::PhysicalPosition::new(x, y))
                .is_err()
            {
                return window_unavailable();
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
            match bounds(&window) {
                Ok(after) => {
                    HttpResponse::Ok().json(json!({ "ok": true, "before": before, "after": after }))
                }
                Err(e) => e,
            }
        }
        _ => failure(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "窗口操作须为 bounds 或 move",
        ),
    }
}

async fn window_command(
    app: web::Data<AppHandle>,
    command: web::Path<String>,
    body: web::Json<Value>,
) -> HttpResponse {
    let window = match main_window(&app) {
        Ok(w) => w,
        Err(e) => return e,
    };
    let mut payload = body.into_inner();
    if !payload.is_object() {
        return failure(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "指令参数须为对象",
        );
    }
    let wait_ms = if command.as_str() == "perform" {
        let budget = payload["timeoutMs"].as_u64().unwrap_or(8000).min(60000);
        payload["timeoutMs"] = json!(budget);
        budget + 2000
    } else {
        4000
    };
    match dispatch(&window, &command, payload, wait_ms).await {
        Ok(result) if result["ok"] == false => {
            let code = match result["error"].as_str() {
                Some("invalid_request") => StatusCode::BAD_REQUEST,
                Some("unknown") => StatusCode::INTERNAL_SERVER_ERROR,
                Some("bridge_not_ready") => StatusCode::SERVICE_UNAVAILABLE,
                Some("state_mismatch") => StatusCode::BAD_GATEWAY,
                _ => StatusCode::CONFLICT,
            };
            HttpResponse::build(code).json(result)
        }
        Ok(result) => HttpResponse::Ok().json(result),
        Err(error) => error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::{test, App};
    use std::{collections::VecDeque, sync::Arc};

    #[actix_web::test]
    async fn native_sleep_obeys_the_runtime_mode_gate() {
        let result = flowbench_test_sleep(1).await;
        if test_mode::test_mode_enabled() {
            assert_eq!(result, Ok(()));
        } else {
            assert_eq!(result, Err("测试桥未启用".into()));
        }
    }

    #[actix_web::test]
    async fn native_sleep_rejects_disabled_mode_and_caps_each_wait() {
        assert_eq!(
            test_sleep_duration(false, u64::MAX),
            Err("测试桥未启用".into())
        );
        for (ms, expected) in [(0, 0), (16, 16), (45, 45), (2000, 2000), (u64::MAX, 2000)] {
            assert_eq!(
                test_sleep_duration(true, ms),
                Ok(Duration::from_millis(expected))
            );
        }
    }

    #[actix_web::test]
    async fn missing_driver_token_leaves_all_routes_unmounted() {
        for (mode, raw) in [(false, Some("valid")), (true, None), (true, Some("  "))] {
            let token = test_mode::driver_token_for(mode, raw);
            let app =
                test::init_service(App::new().configure(|cfg| mount_routes(cfg, token))).await;
            for (path, method) in [
                ("status", "GET"),
                ("window", "POST"),
                ("events", "GET"),
                ("session", "POST"),
                ("drain", "POST"),
                ("perform", "POST"),
            ] {
                let req = test::TestRequest::default()
                    .method(method.parse().unwrap())
                    .uri(&format!("/__flowbench/test/{path}"))
                    .to_request();
                assert_eq!(
                    test::call_service(&app, req).await.status(),
                    StatusCode::NOT_FOUND
                );
            }
        }
    }

    #[actix_web::test]
    async fn authorization_precedes_body_parsing_and_events_are_read_only_status_summaries() {
        let state = Arc::new(crate::AppState {
            current_consultation: Mutex::new(None),
            last_result: Mutex::new(None),
            event_queue: Mutex::new(VecDeque::new()),
            refill_templates: Default::default(),
            browser_context: Mutex::new(None),
            result_tx: tokio::sync::broadcast::channel(1).0,
        });
        for (i, status) in ["pending", "failed"].into_iter().enumerate() {
            crate::append_consultation_event(&state, ConsultationResult {
                consultation_id: "visit".into(), status: None, timestamp: i as u64 + 1,
                record: json!({"requestId":"request", "resultType":"reference-feedback", "referenceStatus":status,
                    "referenceMessage":"sensitive clinical text", "patientName":"sensitive name", "fieldValues":{"hx":"sensitive history"}}),
            }).unwrap();
        }
        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(state.clone()))
                .configure(|cfg| {
                    mount_routes(
                        cfg,
                        test_mode::driver_token_for(true, Some("  sample-token  ")),
                    )
                }),
        )
        .await;
        for token in [None, Some("wrong")] {
            let mut req = test::TestRequest::post().uri("/__flowbench/test/perform");
            if let Some(t) = token {
                req = req.insert_header(("x-flowbench-token", t));
            }
            let resp = test::call_service(&app, req.to_request()).await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                test::read_body_json::<Value, _>(resp).await,
                json!({"status":"error","code":"FORBIDDEN","message":"测试桥鉴权失败"})
            );
        }
        for _ in 0..2 {
            let req = test::TestRequest::get()
                .uri("/__flowbench/test/events")
                .insert_header(("x-flowbench-token", "sample-token"))
                .to_request();
            let resp = test::call_service(&app, req).await;
            assert_eq!(resp.status(), StatusCode::OK);
            let body: Value = test::read_body_json(resp).await;
            assert_eq!(
                body["events"][0]["id"],
                "visit:request:reference-feedback:1"
            );
            assert_eq!(body["events"][0]["terminal"], false);
            assert_eq!(body["events"][1]["terminal"], true);
            assert_eq!(body["events"][1]["referenceMessage"], "回写失败");
            assert!(!body.to_string().contains("sensitive"));
        }
        assert_eq!(state.event_queue.lock().unwrap().len(), 2);
    }
}
