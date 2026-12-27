use crate::identity::{
    canonical_origin, hidden_command, machine_uid, now_epoch_ms, DesktopIdentity,
    HEADER_DESKTOP_ID, HEADER_DESKTOP_SIG, HEADER_DESKTOP_TS,
};
use reqwest::blocking::Client;
use reqwest::redirect::Policy as RedirectPolicy;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub const DEFAULT_LOCAL_HOST_PORT: u16 = 38167;
pub const DEFAULT_LOCAL_HOST_URL: &str = "http://127.0.0.1:38167";

pub const EP_HEALTH: &str = "/api/health";
pub const EP_DESKTOP_STATUS: &str = "/api/desktop/status";
pub const EP_DESKTOP_BIND: &str = "/api/desktop/bind";
pub const EP_DESKTOP_CLIENTS: &str = "/api/desktop/clients";
pub const EP_DESKTOP_REVOKE: &str = "/api/desktop/revoke";
pub const EP_DESKTOP_NODE: &str = "/api/desktop/node";
pub const EP_DESKTOP_VERIFY_ORIGIN: &str = "/api/desktop/verify-origin";
pub const EP_DESKTOP_PING: &str = "/api/desktop/ping";

/// Mirrors `DesktopNodeStatus` in `src/web/desktop.ts` exactly (camelCase JSON).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNodeStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_uid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_opt_in: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeSummary {
    pub home_dir: String,
    pub host_url: String,
    pub host_configured: bool,
    pub host_running: bool,
    pub host_reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_version: Option<String>,
    pub node_configured: bool,
    pub node_running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_pid: Option<u32>,
    pub cli_available: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PidLockFile {
    pub pid: u32,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostConfigFile {
    #[serde(default)]
    port: Option<u16>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeConfigFile {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseStateFile {
    #[serde(default)]
    current: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub protocol_version: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatusResponse {
    pub host_id: String,
    pub version: String,
    pub protocol_version: u32,
    pub active_clients: u64,
    pub revoked_clients: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopClientRecord {
    pub install_id: String,
    pub name: String,
    pub platform: String,
    pub public_key: String,
    pub host_id: String,
    pub execution_opt_in: bool,
    #[serde(default)]
    pub machine_uid: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
    pub bound_at: u64,
    #[serde(default)]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub revoked_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliActionResult {
    pub ok: bool,
    pub action: String,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TychoCliAction {
    Status,
    HostStart,
    HostStop,
    NodeStart,
    NodeStop,
    Update { from: String },
    Rollback,
}

impl TychoCliAction {
    pub fn parse(action: &str, from: Option<String>) -> Result<Self, String> {
        match action.trim() {
            "status" => Ok(Self::Status),
            "host_start" | "run" => Ok(Self::HostStart),
            "host_stop" | "stop" => Ok(Self::HostStop),
            "node_start" | "node" => Ok(Self::NodeStart),
            "node_stop" => Ok(Self::NodeStop),
            "update" => {
                let src = from
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && !s.chars().any(|c| c.is_control()))
                    .ok_or_else(|| "update 操作需要提供合法的发布源路径 (--from)".to_string())?;
                Ok(Self::Update { from: src })
            }
            "rollback" => Ok(Self::Rollback),
            other => Err(format!("不支持的本地 CLI 操作: {other}")),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::HostStart => "run",
            Self::HostStop => "stop",
            Self::NodeStart => "node",
            Self::NodeStop => "node_stop",
            Self::Update { .. } => "update",
            Self::Rollback => "rollback",
        }
    }

    pub fn to_args(&self, tycho_home: &Path) -> Vec<String> {
        let dir = tycho_home.to_string_lossy().to_string();
        let app_root = tycho_home.join("app").to_string_lossy().to_string();
        match self {
            Self::Status => vec!["status".into(), dir, "--json".into()],
            Self::HostStart => vec!["run".into(), dir],
            Self::HostStop => vec!["stop".into(), dir],
            Self::NodeStart => vec![
                "node".into(),
                tycho_home.join("node.json").to_string_lossy().to_string(),
            ],
            Self::NodeStop => vec!["stop".into(), dir, "--node".into()],
            Self::Update { from } => vec![
                "update".into(),
                "--from".into(),
                from.clone(),
                "--app-root".into(),
                app_root,
            ],
            Self::Rollback => vec!["rollback".into(), "--app-root".into(), app_root],
        }
    }
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        // SAFETY: kill(pid, 0) checks process existence without sending a signal.
        unsafe { kill(pid as i32, 0) == 0 }
    }
    #[cfg(target_os = "windows")]
    {
        type Handle = *mut core::ffi::c_void;
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;
        extern "system" {
            fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
            fn GetExitCodeProcess(handle: Handle, exit_code: *mut u32) -> i32;
            fn CloseHandle(handle: Handle) -> i32;
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(h, &mut code);
            let _ = CloseHandle(h);
            ok != 0 && code == STILL_ACTIVE
        }
    }
}

pub fn read_pid_lock(tycho_home: &Path, role: &str) -> Option<(PidLockFile, bool)> {
    let raw = fs::read_to_string(tycho_home.join(format!("{role}.pid.json"))).ok()?;
    let lock: PidLockFile = serde_json::from_str(&raw).ok()?;
    let alive = is_pid_alive(lock.pid);
    Some((lock, alive))
}

pub fn resolve_local_host_url(tycho_home: &Path) -> String {
    if let Some((lock, alive)) = read_pid_lock(tycho_home, "host") {
        if alive {
            if let Some(url) = lock.url.as_deref().and_then(|u| canonical_origin(u).ok()) {
                return url;
            }
            if let Some(port) = lock.port {
                return format!("http://127.0.0.1:{port}");
            }
        }
    }
    if let Ok(raw) = fs::read_to_string(tycho_home.join("host.json")) {
        if let Ok(cfg) = serde_json::from_str::<HostConfigFile>(&raw) {
            if let Some(port) = cfg.port {
                return format!("http://127.0.0.1:{port}");
            }
        }
    }
    DEFAULT_LOCAL_HOST_URL.to_string()
}

pub fn node_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    }
}

pub fn resolve_node_binary(tycho_home: &Path) -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("TYCHO_NODE_BIN").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
    }
    let app_node = tycho_home.join("app").join("node");
    for candidate in [
        app_node.join("bin").join(node_binary_name()),
        app_node.join(node_binary_name()),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let from_path = PathBuf::from(node_binary_name());
    let ok = hidden_command(&from_path.to_string_lossy())
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if ok {
        Some(from_path)
    } else {
        None
    }
}

/// Resolves the Tycho 3.0 CLI entrypoint (`src/cli/main.ts` preferred for full subcommand support).
pub fn resolve_tycho_cli_entry(tycho_home: &Path) -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("TYCHO_CLI_ENTRY").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
    }
    let current = tycho_home.join("app").join("current");
    for rel in [
        PathBuf::from("src").join("cli").join("main.ts"),
        PathBuf::from("dist").join("cli.js"),
        PathBuf::from("main.ts"),
    ] {
        let candidate = current.join(rel);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn build_tycho_command(
    tycho_home: &Path,
    action: &TychoCliAction,
) -> Result<Command, String> {
    let args = action.to_args(tycho_home);
    if let Some(entry) = resolve_tycho_cli_entry(tycho_home) {
        let node = resolve_node_binary(tycho_home)
            .ok_or_else(|| "未找到可用的 Node.js 运行时（需要 Node >= 24.12）".to_string())?;
        let mut cmd = hidden_command(&node.to_string_lossy());
        cmd.arg(&entry).args(&args);
        return Ok(cmd);
    }
    let bin = if cfg!(target_os = "windows") {
        "tycho.cmd"
    } else {
        "tycho"
    };
    let mut cmd = hidden_command(bin);
    cmd.args(&args);
    Ok(cmd)
}

pub fn execute_tycho_cli(
    tycho_home: &Path,
    action: &TychoCliAction,
) -> Result<CliActionResult, String> {
    let mut cmd = build_tycho_command(tycho_home, action)?;
    cmd.stdin(Stdio::null());
    match action {
        TychoCliAction::HostStart | TychoCliAction::NodeStart => {
            let child = cmd
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("启动 Tycho 本地进程 ({}) 失败: {e}", action.label()))?;
            Ok(CliActionResult {
                ok: true,
                action: action.label().to_string(),
                stdout: String::new(),
                stderr: String::new(),
                pid: Some(child.id()),
            })
        }
        _ => {
            let out = cmd
                .output()
                .map_err(|e| format!("执行 tycho {} 失败: {e}", action.label()))?;
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if !out.status.success() {
                let detail = if !stderr.is_empty() { &stderr } else { &stdout };
                return Err(format!("tycho {} 返回错误: {detail}", action.label()));
            }
            Ok(CliActionResult {
                ok: true,
                action: action.label().to_string(),
                stdout,
                stderr,
                pid: None,
            })
        }
    }
}

pub fn inspect_node_status(
    tycho_home: &Path,
    connected_origin: Option<&str>,
    identity: Option<&DesktopIdentity>,
    fallback_version: &str,
) -> DesktopNodeStatus {
    let lock = read_pid_lock(tycho_home, "node");
    let cfg = fs::read_to_string(tycho_home.join("node.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<NodeConfigFile>(&s).ok());
    let release_ver = fs::read_to_string(tycho_home.join("app").join("release-state.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<ReleaseStateFile>(&s).ok())
        .and_then(|r| r.current);

    let (lock_alive, lock_node_id, lock_url, lock_ver) = match lock {
        Some((l, alive)) => (alive, l.node_id, l.url, l.version),
        None => (false, None, None, None),
    };
    let node_origin = lock_url
        .as_deref()
        .or_else(|| cfg.as_ref().and_then(|c| c.url.as_deref()))
        .and_then(|u| canonical_origin(u).ok());
    let origin_matches = match (connected_origin.and_then(|u| canonical_origin(u).ok()), node_origin) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    };
    let running = lock_alive && origin_matches;
    let node_id = lock_node_id
        .or_else(|| cfg.and_then(|c| c.id))
        .or_else(|| identity.and_then(|i| i.node_id.clone()));
    let version = lock_ver
        .or(release_ver)
        .unwrap_or_else(|| fallback_version.to_string());
    let execution_opt_in = running || identity.is_some_and(|i| i.execution_opt_in);

    DesktopNodeStatus {
        running,
        node_id,
        machine_uid: Some(machine_uid()),
        version: Some(version),
        execution_opt_in: Some(execution_opt_in),
    }
}

pub fn inspect_local_runtime(tycho_home: &Path, app_version: &str) -> LocalRuntimeSummary {
    let host_lock = read_pid_lock(tycho_home, "host");
    let node_lock = read_pid_lock(tycho_home, "node");
    let host_configured = tycho_home.join("host.json").is_file();
    let node_configured = tycho_home.join("node.json").is_file();
    let host_url = resolve_local_host_url(tycho_home);
    let health = probe_host_health(&host_url, app_version).ok();

    LocalRuntimeSummary {
        home_dir: tycho_home.to_string_lossy().to_string(),
        host_url,
        host_configured,
        host_running: host_lock.as_ref().is_some_and(|(_, alive)| *alive),
        host_reachable: health.as_ref().is_some_and(|h| h.ok),
        host_pid: host_lock.as_ref().filter(|(_, a)| *a).map(|(l, _)| l.pid),
        host_version: health
            .and_then(|h| h.version)
            .or_else(|| host_lock.and_then(|(l, _)| l.version)),
        node_configured,
        node_running: node_lock.as_ref().is_some_and(|(_, alive)| *alive),
        node_id: node_lock.as_ref().and_then(|(l, _)| l.node_id.clone()),
        node_pid: node_lock.as_ref().filter(|(_, a)| *a).map(|(l, _)| l.pid),
        cli_available: resolve_tycho_cli_entry(tycho_home).is_some(),
    }
}

pub fn build_strict_client(timeout_secs: u64, app_version: &str) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(RedirectPolicy::none())
        .user_agent(format!("tycho-desktop/{app_version}"))
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))
}

pub fn probe_host_health_with_timeout(
    raw_origin: &str,
    timeout_secs: u64,
    app_version: &str,
) -> Result<HealthResponse, String> {
    let origin = canonical_origin(raw_origin)?;
    let client = build_strict_client(timeout_secs.max(1), app_version)?;
    let resp = client
        .get(format!("{origin}{EP_HEALTH}"))
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                format!("连接 {origin} 超时，请确认 Tycho Host 已启动且网络可达")
            } else if e.is_connect() {
                format!("无法连接到 {origin}，请确认 Tycho Host 已启动或检查服务器地址")
            } else {
                format!("无法连接主机健康检查（{origin}）: {e}")
            }
        })?;
    let status = resp.status().as_u16();
    if matches!(status, 301 | 302 | 307 | 308) {
        return Err(format!(
            "服务器 {origin} 返回重定向（HTTP {status}），请直接填写最终的 https:// 地址"
        ));
    }
    if !resp.status().is_success() {
        return Err(format!(
            "服务器 {origin} 健康检查返回 HTTP {status}，请确认该地址运行着 Tycho 3.0 Host"
        ));
    }
    let health = resp
        .json::<HealthResponse>()
        .map_err(|_| format!("服务器 {origin} 返回的不是有效的 Tycho 健康检查响应"))?;
    if !health.ok {
        return Err(format!("服务器 {origin} 健康检查未就绪"));
    }
    Ok(health)
}

pub fn probe_host_health(raw_origin: &str, app_version: &str) -> Result<HealthResponse, String> {
    probe_host_health_with_timeout(raw_origin, 2, app_version)
}

/// Calls a Tycho 3.0 `/api/desktop/*` endpoint with Ed25519 signed headers and optional session cookie.
pub fn call_desktop_api(
    raw_origin: &str,
    method: &str,
    endpoint: &str,
    identity: &DesktopIdentity,
    cookie: Option<&str>,
    body: Option<serde_json::Value>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    let origin = canonical_origin(raw_origin)?;
    let upper = method.trim().to_ascii_uppercase();
    let signed = identity.sign_origin_request(&upper, endpoint, now_epoch_ms())?;
    let client = build_strict_client(10, app_version)?;
    let url = format!("{origin}{endpoint}");
    let mut req = match upper.as_str() {
        "GET" => client.get(&url),
        "POST" => client.post(&url).header("X-Tycho", "1"),
        other => return Err(format!("不支持的请求方法: {other}")),
    };
    if let Some(id) = signed.headers.get(HEADER_DESKTOP_ID) {
        req = req.header(HEADER_DESKTOP_ID, id);
    }
    if let Some(ts) = signed.headers.get(HEADER_DESKTOP_TS) {
        req = req.header(HEADER_DESKTOP_TS, ts);
    }
    if let Some(sig) = signed.headers.get(HEADER_DESKTOP_SIG) {
        req = req.header(HEADER_DESKTOP_SIG, sig);
    }
    if let Some(c) = cookie {
        req = req.header("Cookie", c);
    }
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req.send().map_err(|e| format!("请求 {endpoint} 失败: {e}"))?;
    let status = resp.status().as_u16();
    let val = resp
        .json::<serde_json::Value>()
        .unwrap_or(serde_json::Value::Null);
    Ok((status, val))
}

pub fn post_desktop_ping(
    raw_origin: &str,
    identity: &DesktopIdentity,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    call_desktop_api(
        raw_origin,
        "POST",
        EP_DESKTOP_PING,
        identity,
        cookie,
        Some(serde_json::json!({})),
        app_version,
    )
}

pub fn post_desktop_verify_origin(
    raw_origin: &str,
    identity: &DesktopIdentity,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    call_desktop_api(
        raw_origin,
        "POST",
        EP_DESKTOP_VERIFY_ORIGIN,
        identity,
        cookie,
        Some(serde_json::json!({})),
        app_version,
    )
}

pub fn post_desktop_bind(
    raw_origin: &str,
    identity: &DesktopIdentity,
    name: &str,
    platform: &str,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    let mut body = serde_json::json!({
        "installId": identity.install_id,
        "name": name,
        "platform": platform,
        "publicKey": identity.public_key_pem,
        "executionOptIn": identity.execution_opt_in,
        "machineUid": machine_uid(),
    });
    if let Some(ref node_id) = identity.node_id {
        body["nodeId"] = serde_json::json!(node_id);
    }
    call_desktop_api(
        raw_origin,
        "POST",
        EP_DESKTOP_BIND,
        identity,
        cookie,
        Some(body),
        app_version,
    )
}

pub fn get_desktop_status(
    raw_origin: &str,
    identity: &DesktopIdentity,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    call_desktop_api(
        raw_origin,
        "GET",
        EP_DESKTOP_STATUS,
        identity,
        cookie,
        None,
        app_version,
    )
}

pub fn get_desktop_clients(
    raw_origin: &str,
    identity: &DesktopIdentity,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    call_desktop_api(
        raw_origin,
        "GET",
        EP_DESKTOP_CLIENTS,
        identity,
        cookie,
        None,
        app_version,
    )
}

pub fn post_desktop_node(
    raw_origin: &str,
    identity: &DesktopIdentity,
    execution_opt_in: bool,
    node_id: Option<&str>,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    let mut body = serde_json::json!({
        "installId": identity.install_id,
        "executionOptIn": execution_opt_in,
        "machineUid": machine_uid(),
    });
    if let Some(nid) = node_id {
        body["nodeId"] = serde_json::json!(nid);
    }
    call_desktop_api(
        raw_origin,
        "POST",
        EP_DESKTOP_NODE,
        identity,
        cookie,
        Some(body),
        app_version,
    )
}

pub fn post_desktop_revoke(
    raw_origin: &str,
    identity: &DesktopIdentity,
    target_install_id: &str,
    reason: Option<&str>,
    cookie: Option<&str>,
    app_version: &str,
) -> Result<(u16, serde_json::Value), String> {
    let mut body = serde_json::json!({ "installId": target_install_id });
    if let Some(r) = reason {
        body["reason"] = serde_json::json!(r);
    }
    call_desktop_api(
        raw_origin,
        "POST",
        EP_DESKTOP_REVOKE,
        identity,
        cookie,
        Some(body),
        app_version,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::load_or_create_identity;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn cli_action_parser_and_args_match_tycho_3_cli_contract() {
        let dir = Path::new("/tmp/tycho-home");
        assert_eq!(
            TychoCliAction::parse("status", None).unwrap().to_args(dir),
            vec!["status", "/tmp/tycho-home", "--json"]
        );
        assert_eq!(
            TychoCliAction::parse("run", None).unwrap().to_args(dir),
            vec!["run", "/tmp/tycho-home"]
        );
        assert_eq!(
            TychoCliAction::parse("stop", None).unwrap().to_args(dir),
            vec!["stop", "/tmp/tycho-home"]
        );
        assert_eq!(
            TychoCliAction::parse("node_stop", None).unwrap().to_args(dir),
            vec!["stop", "/tmp/tycho-home", "--node"]
        );
        assert_eq!(
            TychoCliAction::parse("update", Some("/tmp/rel".into()))
                .unwrap()
                .to_args(dir),
            vec![
                "update",
                "--from",
                "/tmp/rel",
                "--app-root",
                dir.join("app").to_string_lossy().as_ref()
            ]
        );
        assert_eq!(
            TychoCliAction::parse("rollback", None).unwrap().to_args(dir),
            vec!["rollback", "--app-root", dir.join("app").to_string_lossy().as_ref()]
        );
        assert!(TychoCliAction::parse("update", None).is_err());
        assert!(TychoCliAction::parse("exec-shell", None).is_err());
    }

    #[test]
    fn inspect_node_status_reads_tycho_3_lockfile_and_serializes_camel_case() {
        let home = tempfile::tempdir().unwrap();
        let pid = std::process::id();
        fs::write(
            home.path().join("node.pid.json"),
            serde_json::json!({
                "pid": pid,
                "role": "node",
                "version": "3.0.0",
                "url": "http://127.0.0.1:38167",
                "nodeId": "local"
            })
            .to_string(),
        )
        .unwrap();
        let status = inspect_node_status(home.path(), Some("http://127.0.0.1:38167"), None, "3.0.0");
        assert!(status.running);
        assert_eq!(status.node_id.as_deref(), Some("local"));
        assert_eq!(status.execution_opt_in, Some(true));
        let json = serde_json::to_string(&status).unwrap();
        assert!(json.contains("\"nodeId\":\"local\""));
        assert!(json.contains("\"machineUid\":\"m_"));
        assert!(json.contains("\"executionOptIn\":true"));

        // Different connected origin does not falsely claim local node belongs to that Host.
        let other = inspect_node_status(home.path(), Some("https://other.example:8443"), None, "3.0.0");
        assert!(!other.running);
    }

    #[test]
    fn resolve_local_host_url_prefers_live_pid_lock_then_host_json_then_38167() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(resolve_local_host_url(home.path()), DEFAULT_LOCAL_HOST_URL);

        fs::write(home.path().join("host.json"), r#"{"port": 39100}"#).unwrap();
        assert_eq!(resolve_local_host_url(home.path()), "http://127.0.0.1:39100");

        fs::write(
            home.path().join("host.pid.json"),
            serde_json::json!({ "pid": std::process::id(), "url": "http://127.0.0.1:39222" })
                .to_string(),
        )
        .unwrap();
        assert_eq!(resolve_local_host_url(home.path()), "http://127.0.0.1:39222");
    }

    #[test]
    fn signed_desktop_api_sends_exact_ed25519_headers_to_host() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_headers = Vec::new();
            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).unwrap_or(0);
                if n == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
                req_headers.push(line.trim().to_string());
            }
            let body = br#"{"ok":true,"hostId":"host_test"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(body);
            req_headers
        });

        let home = tempfile::tempdir().unwrap();
        let origin = format!("http://127.0.0.1:{port}");
        let identity = load_or_create_identity(home.path(), &origin).unwrap();
        let (status, val) = post_desktop_ping(&origin, &identity, Some("tycho=sess"), "3.0.0").unwrap();
        let headers = server.join().unwrap();

        assert_eq!(status, 200);
        assert_eq!(val["ok"], serde_json::json!(true));
        let joined = headers.join("\n").to_ascii_lowercase();
        assert!(joined.contains("post /api/desktop/ping"));
        assert!(joined.contains("x-tycho: 1"));
        assert!(joined.contains(&format!("x-tycho-desktop-id: {}", identity.install_id)));
        assert!(joined.contains("x-tycho-desktop-ts: "));
        assert!(joined.contains("x-tycho-desktop-sig: "));
    }

    #[test]
    fn probe_host_health_rejects_redirects_and_non_tycho_payloads() {
        for (status_line, body, expected_substr) in [
            ("HTTP/1.1 301 Moved Permanently\r\nLocation: https://example.com/\r\n", "", "重定向"),
            ("HTTP/1.1 502 Bad Gateway\r\n", "bad gateway", "HTTP 502"),
            ("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n", "<html>not tycho</html>", "不是有效的 Tycho"),
            ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n", r#"{"ok":false}"#, "未就绪"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let status_s = status_line.to_string();
            let body_s = body.to_string();
            let server = std::thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 512];
                    let _ = std::io::Read::read(&mut stream, &mut buf);
                    let resp = format!(
                        "{status_s}Content-Length: {}\r\nConnection: close\r\n\r\n{body_s}",
                        body_s.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            });
            let origin = format!("http://127.0.0.1:{port}");
            let err = probe_host_health_with_timeout(&origin, 2, "3.0.0").unwrap_err();
            server.join().unwrap();
            assert!(
                err.contains(expected_substr),
                "expected '{expected_substr}' in error '{err}'"
            );
        }
    }
}
