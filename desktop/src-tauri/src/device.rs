use reqwest::blocking::Client;
use reqwest::redirect::Policy as RedirectPolicy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

const MAX_RUNTIME_PACKAGE_BYTES: u64 = 256 * 1024 * 1024;
const IDENTITY_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeviceIdentity {
    pub version: u32,
    pub origin: String,
    pub install_id: String,
    pub install_secret: String,
    pub created_at_epoch_s: u64,
}

/// Sanitized bridge payload pushed into the remote Console WebView.
/// NEVER includes `install_secret`, `join_secret`, `node_token`, or raw local filesystem paths.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopBridgeState {
    pub stage: String,
    pub bound: bool,
    pub device_label: String,
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub existing_node_detected: bool,
    pub join_code: Option<String>,
    pub join_machine_name: Option<String>,
    pub join_expires_at: Option<String>,
    pub machine_id: Option<String>,
    pub error: Option<String>,
    pub updated_at: u64,
}

/// Internal representation of an existing manually joined local node on this machine.
/// Never serialized into WebView state or logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalExistingNode {
    pub node_id: String,
    pub node_token: String,
    pub origin: String,
    pub identity_dir: PathBuf,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HostBoundDevice {
    pub install_id: String,
    pub device_label: String,
    #[serde(default)]
    pub execution_opt_in: bool,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub execution_state: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HostBindEnvelope {
    device: HostBoundDevice,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HostRuntimePackageMeta {
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HostRuntimeInfo {
    pub version: String,
    pub min_node: String,
    #[serde(default)]
    pub package: Option<HostRuntimePackageMeta>,
    #[serde(default)]
    pub why: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HostErrorBody {
    error: Option<String>,
}

pub fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn is_valid_hex(raw: &str, expected_len: usize) -> bool {
    raw.len() == expected_len && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn canonical_origin(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "无效的服务器地址".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http 或 https 服务器地址".to_string());
    }
    if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("服务器地址格式无效".to_string());
    }
    Ok(parsed.origin().ascii_serialization())
}

pub fn desktop_home_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("TYCHO_DESKTOP_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".tycho")
}

pub fn default_data_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("TYCHO_DATA").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    desktop_home_dir()
}

pub fn default_prefix_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("TYCHO_PREFIX").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    desktop_home_dir().join("app")
}

pub fn current_platform_arch() -> (&'static str, &'static str) {
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        "unknown"
    };
    (platform, arch)
}

pub fn sanitize_device_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Tycho Desktop".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

pub fn current_device_label() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return sanitize_device_label(trimmed);
        }
    }
    if let Ok(name) = std::env::var("HOSTNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return sanitize_device_label(trimmed);
        }
    }
    if let Ok(contents) = fs::read_to_string("/etc/hostname") {
        let trimmed = contents.trim();
        if !trimmed.is_empty() {
            return sanitize_device_label(trimmed);
        }
    }
    if let Ok(output) = hidden_probe_command("hostname").output() {
        if output.status.success() {
            if let Ok(text) = String::from_utf8(output.stdout) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return sanitize_device_label(trimmed);
                }
            }
        }
    }
    "Tycho Desktop".to_string()
}

fn hidden_probe_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Cryptographically strong random hex bytes using OS CSPRNG without adding external Cargo crates.
pub fn random_hex(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    fill_os_random(&mut buf)?;
    let mut out = String::with_capacity(byte_len * 2);
    for b in buf {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

#[cfg(unix)]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    let mut file = File::open("/dev/urandom").map_err(|e| format!("无法打开系统随机源: {e}"))?;
    file.read_exact(buf)
        .map_err(|e| format!("读取系统随机字节失败: {e}"))
}

#[cfg(target_os = "windows")]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut core::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    let len = u32::try_from(buf.len()).map_err(|_| "随机长度超出范围".to_string())?;
    // SAFETY: Standard Windows CNG API; buffer pointer and length match `buf`.
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            buf.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(format!("系统安全随机数生成失败 (NTSTATUS {status:#x})"));
    }
    Ok(())
}

pub fn ensure_owner_only_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("无法创建目录: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn write_owner_only_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    ensure_owner_only_dir(parent)?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("创建临时文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tmp
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600));
    }
    tmp.write_all(bytes)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| format!("写入文件失败: {e}"))?;
    tmp.persist(path)
        .map(|_| ())
        .map_err(|e| format!("保存文件失败: {e}"))
}

pub fn identity_path_for(home_dir: &Path, canonical: &str) -> PathBuf {
    let key = sha256_hex(canonical.as_bytes());
    home_dir.join("desktop-devices").join(format!("{key}.json"))
}

/// Loads or creates the persistent installation identity for a specific (OS user, Host origin) pair.
/// Corrupt files fail closed so another installation or partial write never silently mints/inherits trust.
pub fn load_or_create_identity(home_dir: &Path, raw_origin: &str) -> Result<DeviceIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    match fs::read(&path) {
        Ok(bytes) => {
            let parsed: DeviceIdentity = serde_json::from_slice(&bytes)
                .map_err(|_| "本机桌面身份文件已损坏，请清理后重新连接".to_string())?;
            if parsed.version != IDENTITY_VERSION
                || parsed.origin != origin
                || !is_valid_hex(&parsed.install_id, 32)
                || !is_valid_hex(&parsed.install_secret, 64)
            {
                return Err("本机桌面身份文件与当前主机不匹配或已损坏".to_string());
            }
            Ok(parsed)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let record = DeviceIdentity {
                version: IDENTITY_VERSION,
                origin,
                install_id: random_hex(16)?,
                install_secret: random_hex(32)?,
                created_at_epoch_s: now_epoch_secs(),
            };
            let json = serde_json::to_vec_pretty(&record)
                .map_err(|e| format!("序列化桌面身份失败: {e}"))?;
            write_owner_only_atomic(&path, &json)?;
            Ok(record)
        }
        Err(e) => Err(format!("读取本机桌面身份失败: {e}")),
    }
}

/// Mirrors `service/lock.ts` `machineId()` + `node/runbox.ts` `machineScope()` so Desktop finds
/// ONLY this machine's own node directory even when a data directory is shared across machines.
pub fn local_machine_scope_name() -> String {
    let raw = probe_machine_id().unwrap_or_else(current_device_label);
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "unnamed".to_string()
    } else {
        sanitized
    }
}

fn probe_machine_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        for file in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
            if let Ok(text) = fs::read_to_string(file) {
                let id = text.trim();
                if !id.is_empty() {
                    return Some(id.to_string());
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = hidden_probe_command("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
        {
            if output.status.success() {
                if let Ok(text) = String::from_utf8(output.stdout) {
                    for line in text.lines() {
                        if let Some(idx) = line.find("\"IOPlatformUUID\"") {
                            let rest = &line[idx + "\"IOPlatformUUID\"".len()..];
                            if let Some(eq) = rest.find('=') {
                                let val = rest[eq + 1..].trim().trim_matches('"').trim();
                                if !val.is_empty() {
                                    return Some(val.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let root = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("SYSTEMROOT"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let reg = root.join("System32").join("reg.exe");
        let program = if reg.is_file() {
            reg.to_string_lossy().to_string()
        } else {
            "reg.exe".to_string()
        };
        if let Ok(output) = hidden_probe_command(&program)
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with("MachineGuid") {
                        let parts: Vec<&str> = trimmed.split_whitespace().collect();
                        if parts.len() >= 3 && !parts[2].is_empty() {
                            return Some(parts[2].to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

pub fn machine_scope_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("nodes").join(local_machine_scope_name())
}

/// Checks whether this machine already has a joined, non-left Tycho node identity for `origin`.
pub fn find_existing_local_node(data_dir: &Path, raw_origin: &str) -> Option<LocalExistingNode> {
    let target_origin = canonical_origin(raw_origin).ok()?;
    let scope_dir = machine_scope_dir(data_dir);
    let entries = fs::read_dir(&scope_dir).ok()?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !is_valid_hex(&name, 32) {
            continue;
        }
        if dir.join("left").exists() {
            continue;
        }
        let id_text = fs::read_to_string(dir.join("id")).ok()?.trim().to_string();
        if id_text != name {
            continue;
        }
        let token_text = fs::read_to_string(dir.join("token"))
            .ok()
            .map(|s| s.trim().to_string())?;
        if !is_valid_hex(&token_text, 64) {
            continue;
        }
        let host_text = fs::read_to_string(dir.join("host"))
            .ok()
            .and_then(|s| canonical_origin(s.trim()).ok())?;
        if host_text != target_origin {
            continue;
        }
        return Some(LocalExistingNode {
            node_id: name,
            node_token: token_text,
            origin: host_text,
            identity_dir: dir,
        });
    }
    None
}

pub fn build_strict_host_client(timeout_secs: u64, app_version: &str) -> Result<Client, String> {
    // Disallow HTTP redirects so installation secrets or node tokens are never forwarded cross-origin.
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(RedirectPolicy::none())
        .user_agent(format!("tycho-desktop/{app_version}"))
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))
}

fn parse_error_message(status: u16, body: &str, fallback: &str) -> String {
    if let Ok(parsed) = serde_json::from_str::<HostErrorBody>(body) {
        if let Some(msg) = parsed.error.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return msg;
        }
    }
    format!("{fallback}（HTTP {status}）")
}

pub fn complete_session_bind(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    device_label: &str,
    app_version: &str,
) -> Result<HostBoundDevice, String> {
    let origin = canonical_origin(raw_origin)?;
    if !is_valid_hex(ticket, 64) {
        return Err("绑定凭证格式无效".to_string());
    }
    let (platform, arch) = current_platform_arch();
    let client = build_strict_host_client(15, app_version)?;
    let endpoint = format!("{origin}/api/desktop/bind/complete");
    let resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "install_secret": identity.install_secret,
            "device_label": sanitize_device_label(device_label),
            "platform": platform,
            "arch": arch,
            "app_version": app_version,
        }))
        .send()
        .map_err(|e| format!("连接主机完成设备绑定失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if status == 404 {
        return Err("当前主机版本暂不支持桌面端设备绑定".to_string());
    }
    if !(200..300).contains(&status) {
        return Err(parse_error_message(status, &text, "设备绑定失败"));
    }
    let parsed: HostBindEnvelope =
        serde_json::from_str(&text).map_err(|_| "解析主机绑定响应失败".to_string())?;
    Ok(parsed.device)
}

pub fn link_existing_machine(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    node_id: &str,
    node_token: &str,
    app_version: &str,
) -> Result<HostBoundDevice, String> {
    let origin = canonical_origin(raw_origin)?;
    if !is_valid_hex(ticket, 64) {
        return Err("授权操作凭证格式无效".to_string());
    }
    if !is_valid_hex(node_id, 32) || !is_valid_hex(node_token, 64) {
        return Err("本机节点凭据格式无效".to_string());
    }
    let client = build_strict_host_client(15, app_version)?;
    let endpoint = format!("{origin}/api/desktop/device/link-existing");
    let resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "install_secret": identity.install_secret,
            "node_id": node_id,
            "node_token": node_token,
        }))
        .send()
        .map_err(|e| format!("关联本机执行节点失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(parse_error_message(status, &text, "关联本机执行节点失败"));
    }
    let parsed: HostBindEnvelope =
        serde_json::from_str(&text).map_err(|_| "解析关联节点响应失败".to_string())?;
    Ok(parsed.device)
}

pub fn fetch_runtime_info(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    app_version: &str,
) -> Result<HostRuntimeInfo, String> {
    let origin = canonical_origin(raw_origin)?;
    if !is_valid_hex(ticket, 64) {
        return Err("运行时下载凭证格式无效".to_string());
    }
    let client = build_strict_host_client(20, app_version)?;
    let endpoint = format!("{origin}/api/desktop/runtime/info");
    let resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "install_secret": identity.install_secret,
        }))
        .send()
        .map_err(|e| format!("查询主机运行时信息失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(parse_error_message(status, &text, "查询主机运行时信息失败"));
    }
    serde_json::from_str(&text).map_err(|_| "解析主机运行时信息失败".to_string())
}

pub fn download_runtime_package(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    expected_sha256: &str,
    dest: &Path,
    app_version: &str,
) -> Result<String, String> {
    let origin = canonical_origin(raw_origin)?;
    if !is_valid_hex(ticket, 64) || !is_valid_hex(expected_sha256.trim(), 64) {
        return Err("运行时校验参数无效".to_string());
    }
    let client = build_strict_host_client(180, app_version)?;
    let endpoint = format!("{origin}/api/desktop/runtime/package");
    let mut resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "install_secret": identity.install_secret,
        }))
        .send()
        .map_err(|e| format!("下载 Tycho 运行时包失败: {e}"))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        let text = resp.text().unwrap_or_default();
        return Err(parse_error_message(status, &text, "下载 Tycho 运行时包失败"));
    }
    let version = resp
        .headers()
        .get("x-tycho-version")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    if let Some(header_sha) = resp
        .headers()
        .get("x-tycho-sha256")
        .and_then(|v| v.to_str().ok())
    {
        if !header_sha.trim().eq_ignore_ascii_case(expected_sha256.trim()) {
            return Err("主机返回的运行时校验和与清单不一致，已中止下载".to_string());
        }
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_RUNTIME_PACKAGE_BYTES {
            return Err("运行时包体积超出安全上限，已中止下载".to_string());
        }
    }
    if let Some(parent) = dest.parent() {
        ensure_owner_only_dir(parent)?;
    }
    let mut file = File::create(dest).map_err(|e| format!("写入运行时包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("读取运行时包数据流失败: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_RUNTIME_PACKAGE_BYTES {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err("运行时包体积超出安全上限，已中止下载".to_string());
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("保存运行时包失败: {e}"))?;
        hasher.update(&buf[..n]);
    }
    file.flush().map_err(|e| format!("刷新运行时包失败: {e}"))?;
    drop(file);

    let actual_digest = hasher.finalize();
    let mut actual_hex = String::with_capacity(64);
    for b in actual_digest {
        use std::fmt::Write as _;
        let _ = write!(&mut actual_hex, "{b:02x}");
    }
    if !actual_hex.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = fs::remove_file(dest);
        return Err("运行时包 SHA-256 校验失败，未执行安装".to_string());
    }
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[test]
    fn identity_persists_per_origin_and_separates_hosts_and_fresh_installs() {
        let home1 = tempfile::tempdir().unwrap();
        let home2 = tempfile::tempdir().unwrap();

        let id_a1 = load_or_create_identity(home1.path(), "https://host-a.example:8443/chat").unwrap();
        let id_a2 = load_or_create_identity(home1.path(), "https://host-a.example:8443").unwrap();
        assert_eq!(id_a1, id_a2);
        assert!(is_valid_hex(&id_a1.install_id, 32));
        assert!(is_valid_hex(&id_a1.install_secret, 64));

        // Different Host origin MUST produce a separate installation identity + secret.
        let id_b = load_or_create_identity(home1.path(), "https://host-b.example:8443").unwrap();
        assert_ne!(id_a1.install_id, id_b.install_id);
        assert_ne!(id_a1.install_secret, id_b.install_secret);

        // Fresh install / different OS user MUST produce a brand-new identity (zero trust inherited).
        let id_reinstall = load_or_create_identity(home2.path(), "https://host-a.example:8443").unwrap();
        assert_ne!(id_a1.install_id, id_reinstall.install_id);
        assert_ne!(id_a1.install_secret, id_reinstall.install_secret);
    }

    #[test]
    fn corrupt_identity_file_fails_closed() {
        let home = tempfile::tempdir().unwrap();
        let origin = "http://127.0.0.1:8787";
        let path = identity_path_for(home.path(), origin);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{corrupt").unwrap();
        assert!(load_or_create_identity(home.path(), origin).is_err());
        // Must not overwrite the corrupt file.
        assert_eq!(fs::read(&path).unwrap(), b"{corrupt");
    }

    #[test]
    fn find_existing_local_node_matches_origin_and_ignores_left_or_other_host() {
        let data = tempfile::tempdir().unwrap();
        let scope = machine_scope_dir(data.path());
        let node_id = "0123456789abcdef0123456789abcdef";
        let token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let dir = scope.join(node_id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("id"), format!("{node_id}\n")).unwrap();
        fs::write(dir.join("token"), format!("{token}\n")).unwrap();
        fs::write(dir.join("host"), "http://127.0.0.1:8787\n").unwrap();

        let found = find_existing_local_node(data.path(), "http://127.0.0.1:8787/").unwrap();
        assert_eq!(found.node_id, node_id);
        assert_eq!(found.node_token, token);

        // Another Host origin must NOT see this node.
        assert!(find_existing_local_node(data.path(), "http://127.0.0.1:9999").is_none());

        // Marked as `left` -> ignored.
        fs::write(dir.join("left"), "2026-12-14T00:00:00Z\n").unwrap();
        assert!(find_existing_local_node(data.path(), "http://127.0.0.1:8787").is_none());
    }

    #[test]
    fn bridge_state_json_contains_no_secrets_or_paths() {
        let state = DesktopBridgeState {
            stage: "awaiting_confirm".to_string(),
            bound: true,
            device_label: "WIN-DEV-01".to_string(),
            platform: "win32".to_string(),
            arch: "x64".to_string(),
            app_version: "0.2.6".to_string(),
            existing_node_detected: true,
            join_code: Some("123456".to_string()),
            join_machine_name: Some("WIN-DEV-01".to_string()),
            join_expires_at: Some("2026-12-14T15:00:00Z".to_string()),
            machine_id: None,
            error: None,
            updated_at: 1_760_000_000,
        };
        let json = serde_json::to_string(&state).unwrap();
        assert!(!json.contains("install_secret"));
        assert!(!json.contains("node_token"));
        assert!(!json.contains("join_secret"));
        assert!(!json.contains("C:\\"));
        assert!(!json.contains("/Users/"));
    }

    fn spawn_single_http_response(
        status: &str,
        headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let status = status.to_string();
        let extra: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_line = String::new();
            let _ = reader.read_line(&mut req_line);
            let mut content_len: usize = 0;
            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).unwrap_or(0);
                if n == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            let mut req_body = vec![0u8; content_len];
            if content_len > 0 {
                let _ = reader.read_exact(&mut req_body);
            }
            let mut resp = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
            for (k, v) in extra {
                resp.push_str(&format!("{k}: {v}\r\n"));
            }
            resp.push_str("\r\n");
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
            String::from_utf8_lossy(&req_body).to_string()
        });
        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[test]
    fn bind_and_runtime_download_verify_sha256_against_loopback_host() {
        let home = tempfile::tempdir().unwrap();
        let ticket = "1".repeat(64);

        let (origin, server) = spawn_single_http_response(
            "200 OK",
            &[("Content-Type", "application/json")],
            br#"{"device":{"install_id":"0123456789abcdef0123456789abcdef","device_label":"WIN-01","execution_opt_in":false,"execution_state":"console_only"}}"#
                .to_vec(),
        );
        let identity = load_or_create_identity(home.path(), &origin).unwrap();
        let bound = complete_session_bind(&origin, &ticket, &identity, "WIN-01", "0.2.6").unwrap();
        let received = server.join().unwrap();
        assert_eq!(bound.device_label, "WIN-01");
        assert!(!bound.execution_opt_in);
        assert!(received.contains(&identity.install_secret));

        // Download tarball with matching SHA-256 succeeds; tampered SHA-256 fails and deletes file.
        let payload = b"tycho-runtime-tarball-payload".to_vec();
        let sha = sha256_hex(&payload);
        let (pkg_origin, pkg_server) = spawn_single_http_response(
            "200 OK",
            &[
                ("Content-Type", "application/gzip"),
                ("x-tycho-version", "1.6.9"),
                ("x-tycho-sha256", &sha),
            ],
            payload.clone(),
        );
        let dest = home.path().join("pkg.tar.gz");
        let ver = download_runtime_package(&pkg_origin, &ticket, &identity, &sha, &dest, "0.2.6").unwrap();
        let _ = pkg_server.join();
        assert_eq!(ver, "1.6.9");
        assert_eq!(fs::read(&dest).unwrap(), payload);

        let wrong_sha = "f".repeat(64);
        let (bad_origin, bad_server) = spawn_single_http_response(
            "200 OK",
            &[("Content-Type", "application/gzip")],
            b"tampered".to_vec(),
        );
        let bad_dest = home.path().join("bad.tar.gz");
        assert!(download_runtime_package(&bad_origin, &ticket, &identity, &wrong_sha, &bad_dest, "0.2.6").is_err());
        let _ = bad_server.join();
        assert!(!bad_dest.exists());
    }
}
