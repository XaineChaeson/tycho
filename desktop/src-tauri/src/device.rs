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
    #[serde(default)]
    pub registered: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredDeviceIdentity {
    version: u32,
    origin: String,
    install_id: String,
    #[serde(default)]
    install_secret: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    install_secret_dpapi: Option<String>,
    created_at_epoch_s: u64,
    #[serde(default)]
    registered: bool,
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

/// Internal representation of an existing local node on this machine (either Desktop-managed
/// under `<baseDataDir>/desktop-nodes/<hostHash>` or an external standalone CLI node).
/// Never serialized into WebView state or logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalExistingNode {
    pub node_id: String,
    pub node_token: String,
    pub origin: String,
    pub identity_dir: PathBuf,
    pub data_dir: PathBuf,
    pub is_external_cli: bool,
}

/// Persistent ownership marker inside `<baseDataDir>/desktop-nodes/<hostHash>/managed-node.json`.
/// Ensures Desktop NEVER overwrites or stops unrelated CLI nodes or another Host's node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManagedNodeRecord {
    pub origin: String,
    pub node_id: String,
    #[serde(default)]
    pub reuse_external: bool,
}

/// Structured Host API error preserving HTTP status and machine-readable `error_code`
/// (e.g., `403 DEVICE_REVOKED`) so Rust handles one-way revocation and auth failures precisely.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostApiError {
    pub status: u16,
    pub error_code: Option<String>,
    pub message: String,
}

impl HostApiError {
    pub fn local(message: impl Into<String>) -> Self {
        Self {
            status: 0,
            error_code: None,
            message: message.into(),
        }
    }

    pub fn is_device_revoked(&self) -> bool {
        self.status == 403 && self.error_code.as_deref() == Some("DEVICE_REVOKED")
    }

    pub fn is_auth_rejected(&self) -> bool {
        self.status == 401 || self.status == 403
    }
}

impl std::fmt::Display for HostApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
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
    #[serde(default)]
    pub candidate_state: Option<String>,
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
    error_code: Option<String>,
}

pub fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn decode_hex(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    if trimmed.len() % 2 != 0 {
        return Err("十六进制长度无效".to_string());
    }
    let bytes = trimmed.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0usize;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i]).ok_or_else(|| "十六进制字符无效".to_string())?;
        let lo = hex_nibble(bytes[i + 1]).ok_or_else(|| "十六进制字符无效".to_string())?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    encode_hex(&digest)
}

/// Pure-Rust RFC 2104 HMAC-SHA256 using `sha2::Sha256` (zero extra Cargo dependencies).
pub fn hmac_sha256_hex(key: &[u8], msg: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..digest.len()].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let mac = outer.finalize();
    encode_hex(&mac)
}

/// Challenge-response proof matching `service/desktop-devices.ts:computeHmacProof`.
/// Allows reconnects and privileged endpoints to authenticate without resending plaintext `install_secret`.
pub fn compute_desktop_proof(identity: &DeviceIdentity, action: &str, ticket: &str) -> String {
    let secret_hash = sha256_hex(identity.install_secret.as_bytes());
    let payload = format!("tycho-desktop-v1:{action}:{ticket}:{}", identity.install_id);
    hmac_sha256_hex(secret_hash.as_bytes(), payload.as_bytes())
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

#[cfg(target_os = "windows")]
mod win_dpapi {
    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *mut DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *mut DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *mut DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *mut DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    pub fn protect(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
        let mut data_buf = plaintext.to_vec();
        let mut entropy_buf = entropy.to_vec();
        let mut data_in = DataBlob {
            cb_data: u32::try_from(data_buf.len()).map_err(|_| "密钥长度超出范围".to_string())?,
            pb_data: data_buf.as_mut_ptr(),
        };
        let mut entropy_in = DataBlob {
            cb_data: u32::try_from(entropy_buf.len()).map_err(|_| "熵值长度超出范围".to_string())?,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        // SAFETY: Standard Win32 DPAPI call with stack-owned DATA_BLOB structs; output freed with LocalFree.
        let ok = unsafe {
            CryptProtectData(
                &mut data_in,
                core::ptr::null(),
                &mut entropy_in,
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 || data_out.pb_data.is_null() {
            return Err("使用 Windows DPAPI 保护桌面凭据失败".to_string());
        }
        // SAFETY: CryptProtectData succeeded and allocated `data_out.cb_data` bytes at `data_out.pb_data`.
        let out = unsafe {
            std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec()
        };
        // SAFETY: Buffer allocated by CryptProtectData must be released with LocalFree.
        unsafe {
            LocalFree(data_out.pb_data as *mut core::ffi::c_void);
        }
        Ok(out)
    }

    pub fn unprotect(ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
        let mut data_buf = ciphertext.to_vec();
        let mut entropy_buf = entropy.to_vec();
        let mut data_in = DataBlob {
            cb_data: u32::try_from(data_buf.len()).map_err(|_| "密文长度超出范围".to_string())?,
            pb_data: data_buf.as_mut_ptr(),
        };
        let mut entropy_in = DataBlob {
            cb_data: u32::try_from(entropy_buf.len()).map_err(|_| "熵值长度超出范围".to_string())?,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        // SAFETY: Standard Win32 DPAPI call with stack-owned DATA_BLOB structs; output freed with LocalFree.
        let ok = unsafe {
            CryptUnprotectData(
                &mut data_in,
                core::ptr::null_mut(),
                &mut entropy_in,
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 || data_out.pb_data.is_null() {
            return Err("Windows DPAPI 解密桌面凭据失败，可能属于其他系统用户或文件已损坏".to_string());
        }
        // SAFETY: CryptUnprotectData succeeded and allocated `data_out.cb_data` bytes at `data_out.pb_data`.
        let out = unsafe {
            std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec()
        };
        // SAFETY: Buffer allocated by CryptUnprotectData must be released with LocalFree.
        unsafe {
            LocalFree(data_out.pb_data as *mut core::ffi::c_void);
        }
        Ok(out)
    }
}

pub fn identity_path_for(home_dir: &Path, canonical: &str) -> PathBuf {
    let key = sha256_hex(canonical.as_bytes());
    home_dir.join("desktop-devices").join(format!("{key}.json"))
}

fn save_identity(path: &Path, record: &DeviceIdentity) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let stored = {
        let entropy = format!("tycho-desktop-identity-v1:{}", record.origin);
        let protected = win_dpapi::protect(record.install_secret.as_bytes(), entropy.as_bytes())?;
        StoredDeviceIdentity {
            version: record.version,
            origin: record.origin.clone(),
            install_id: record.install_id.clone(),
            install_secret: String::new(),
            install_secret_dpapi: Some(encode_hex(&protected)),
            created_at_epoch_s: record.created_at_epoch_s,
            registered: record.registered,
        }
    };
    #[cfg(not(target_os = "windows"))]
    let stored = StoredDeviceIdentity {
        version: record.version,
        origin: record.origin.clone(),
        install_id: record.install_id.clone(),
        install_secret: record.install_secret.clone(),
        install_secret_dpapi: None,
        created_at_epoch_s: record.created_at_epoch_s,
        registered: record.registered,
    };
    let json = serde_json::to_vec_pretty(&stored)
        .map_err(|e| format!("序列化桌面身份失败: {e}"))?;
    write_owner_only_atomic(path, &json)
}

/// Loads or creates the persistent installation identity for a specific (OS user, Host origin) pair.
/// On Windows, `install_secret` is encrypted at rest via current-user DPAPI + origin entropy.
/// Corrupt files fail closed so another installation or partial write never silently mints/inherits trust.
pub fn load_or_create_identity(home_dir: &Path, raw_origin: &str) -> Result<DeviceIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    match fs::read(&path) {
        Ok(bytes) => {
            let parsed: StoredDeviceIdentity = serde_json::from_slice(&bytes)
                .map_err(|_| "本机桌面身份文件已损坏，请清理后重新连接".to_string())?;
            if parsed.version != IDENTITY_VERSION
                || parsed.origin != origin
                || !is_valid_hex(&parsed.install_id, 32)
            {
                return Err("本机桌面身份文件与当前主机不匹配或已损坏".to_string());
            }
            #[cfg(target_os = "windows")]
            let (install_secret, upgrade_to_dpapi) =
                if let Some(ref dpapi_hex) = parsed.install_secret_dpapi {
                    let cipher = decode_hex(dpapi_hex).map_err(|_| {
                        "本机桌面身份密文已损坏，请重置本机桌面身份后重新连接".to_string()
                    })?;
                    let entropy = format!("tycho-desktop-identity-v1:{origin}");
                    let plain_bytes = win_dpapi::unprotect(&cipher, entropy.as_bytes())?;
                    let plain = String::from_utf8(plain_bytes)
                        .map_err(|_| "本机桌面身份解密结果无效".to_string())?;
                    (plain, false)
                } else {
                    (parsed.install_secret.clone(), true)
                };
            #[cfg(not(target_os = "windows"))]
            let (install_secret, upgrade_to_dpapi) = {
                if parsed.install_secret_dpapi.is_some() && parsed.install_secret.is_empty() {
                    return Err("本机桌面身份文件受 Windows DPAPI 保护，无法在当前系统解密".to_string());
                }
                (parsed.install_secret.clone(), false)
            };
            if !is_valid_hex(&install_secret, 64) {
                return Err("本机桌面身份文件与当前主机不匹配或已损坏".to_string());
            }
            let identity = DeviceIdentity {
                version: parsed.version,
                origin: parsed.origin,
                install_id: parsed.install_id,
                install_secret,
                created_at_epoch_s: parsed.created_at_epoch_s,
                registered: parsed.registered,
            };
            if upgrade_to_dpapi {
                let _ = save_identity(&path, &identity);
            }
            Ok(identity)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let record = DeviceIdentity {
                version: IDENTITY_VERSION,
                origin,
                install_id: random_hex(16)?,
                install_secret: random_hex(32)?,
                created_at_epoch_s: now_epoch_secs(),
                registered: false,
            };
            save_identity(&path, &record)?;
            Ok(record)
        }
        Err(e) => Err(format!("读取本机桌面身份失败: {e}")),
    }
}

/// Persists `registered = true` after initial bind so subsequent binds authenticate via HMAC proof only.
pub fn mark_identity_registered(home_dir: &Path, raw_origin: &str) -> Result<DeviceIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    let mut identity = load_or_create_identity(home_dir, &origin)?;
    if !identity.registered {
        identity.registered = true;
        save_identity(&path, &identity)?;
    }
    Ok(identity)
}

/// Explicitly deletes ONLY this Host's identity file and mints a fresh `(install_id, install_secret)`
/// so a user can intentionally re-pair as a brand-new installation after `DEVICE_REVOKED`.
pub fn reset_identity(home_dir: &Path, raw_origin: &str) -> Result<DeviceIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    if let Err(e) = fs::remove_file(&path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("清理旧桌面身份失败: {e}"));
        }
    }
    let record = DeviceIdentity {
        version: IDENTITY_VERSION,
        origin,
        install_id: random_hex(16)?,
        install_secret: random_hex(32)?,
        created_at_epoch_s: now_epoch_secs(),
        registered: false,
    };
    save_identity(&path, &record)?;
    Ok(record)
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
        if let Ok(output) = hidden_probe_command("/usr/sbin/ioreg")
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

/// Per-Host isolated data directory owned exclusively by Tycho Desktop.
/// Physically separates Desktop-managed nodes across Hosts AND from standalone CLI nodes (`<base>/nodes/*`).
pub fn desktop_node_data_dir(base_data_dir: &Path, raw_origin: &str) -> Result<PathBuf, String> {
    let origin = canonical_origin(raw_origin)?;
    let key = sha256_hex(origin.as_bytes());
    Ok(base_data_dir.join("desktop-nodes").join(key))
}

pub fn managed_node_record_path(base_data_dir: &Path, raw_origin: &str) -> Result<PathBuf, String> {
    Ok(desktop_node_data_dir(base_data_dir, raw_origin)?.join("managed-node.json"))
}

pub fn read_managed_node_record(base_data_dir: &Path, raw_origin: &str) -> Option<ManagedNodeRecord> {
    let origin = canonical_origin(raw_origin).ok()?;
    let path = managed_node_record_path(base_data_dir, &origin).ok()?;
    let bytes = fs::read(&path).ok()?;
    let parsed: ManagedNodeRecord = serde_json::from_slice(&bytes).ok()?;
    if parsed.origin != origin || !is_valid_hex(&parsed.node_id, 32) {
        return None;
    }
    Some(parsed)
}

pub fn write_managed_node_record(
    base_data_dir: &Path,
    raw_origin: &str,
    node_id: &str,
    reuse_external: bool,
) -> Result<(), String> {
    let origin = canonical_origin(raw_origin)?;
    if !is_valid_hex(node_id, 32) {
        return Err("托管节点标识格式无效".to_string());
    }
    let path = managed_node_record_path(base_data_dir, &origin)?;
    let record = ManagedNodeRecord {
        origin,
        node_id: node_id.to_string(),
        reuse_external,
    };
    let json = serde_json::to_vec_pretty(&record)
        .map_err(|e| format!("序列化托管节点记录失败: {e}"))?;
    write_owner_only_atomic(&path, &json)
}

fn read_valid_node_in_dir(
    dir: &Path,
    expected_name: &str,
    target_origin: &str,
    data_dir: PathBuf,
    is_external_cli: bool,
) -> Option<LocalExistingNode> {
    if !dir.is_dir() || !is_valid_hex(expected_name, 32) || dir.join("left").exists() {
        return None;
    }
    let id_text = fs::read_to_string(dir.join("id")).ok()?.trim().to_string();
    if id_text != expected_name {
        return None;
    }
    let token_text = fs::read_to_string(dir.join("token"))
        .ok()
        .map(|s| s.trim().to_string())?;
    if !is_valid_hex(&token_text, 64) {
        return None;
    }
    let host_text = fs::read_to_string(dir.join("host"))
        .ok()
        .and_then(|s| canonical_origin(s.trim()).ok())?;
    if host_text != target_origin {
        return None;
    }
    Some(LocalExistingNode {
        node_id: expected_name.to_string(),
        node_token: token_text,
        origin: host_text,
        identity_dir: dir.to_path_buf(),
        data_dir,
        is_external_cli,
    })
}

/// Finds ONLY the Desktop-managed node owned by THIS Host inside `<baseDataDir>/desktop-nodes/<hostHash>`.
/// Returns `None` if this Host is reusing an external CLI node (`reuse_external == true`).
pub fn find_managed_local_node(base_data_dir: &Path, raw_origin: &str) -> Option<LocalExistingNode> {
    let target_origin = canonical_origin(raw_origin).ok()?;
    let managed_data_dir = desktop_node_data_dir(base_data_dir, &target_origin).ok()?;
    let scope_dir = machine_scope_dir(&managed_data_dir);
    if let Some(rec) = read_managed_node_record(base_data_dir, &target_origin) {
        if rec.reuse_external {
            return None;
        }
        return read_valid_node_in_dir(
            &scope_dir.join(&rec.node_id),
            &rec.node_id,
            &target_origin,
            managed_data_dir,
            false,
        );
    }
    let entries = fs::read_dir(&scope_dir).ok()?;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if let Some(found) = read_valid_node_in_dir(
            &entry.path(),
            &name,
            &target_origin,
            managed_data_dir.clone(),
            false,
        ) {
            return Some(found);
        }
    }
    None
}

// Keep the old Desktop root for managed nodes. CLI defaults to ~/.tycho/host.
// An explicit data root must never fall through to a different user's default profile.
pub fn discover_local_node(base: &Path, raw: &str) -> Result<Option<LocalExistingNode>, &'static str> {
    let origin = canonical_origin(raw).map_err(|_| "error")?;
    let mut roots = vec![base.to_owned()];
    if base == desktop_home_dir() && std::env::var_os("TYCHO_DATA").filter(|v| !v.is_empty()).is_none() {
        roots.push(base.join("host"));
    }
    discover_in_roots(base, &origin, roots)
}

fn discover_in_roots(base: &Path, origin: &str, roots: Vec<PathBuf>) -> Result<Option<LocalExistingNode>, &'static str> {
    let managed = desktop_node_data_dir(base, origin).map_err(|_| "error")?;
    let mut candidate = None;
    let mut foreign = false;
    let scope = local_machine_scope_name();
    for root in roots.into_iter().chain([managed.clone()]) {
        let external = root != managed;
        let dir = root.join("nodes").join(&scope);
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("error"),
        };
        for entry in entries {
            let entry = entry.map_err(|_| "error")?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !is_valid_hex(&id, 32) { continue; }
            let at = entry.path();
            if !entry.file_type().map_err(|_| "error")?.is_dir() { return Err("error"); }
            if at.join("left").try_exists().map_err(|_| "error")? { continue; }
            if !at.join("host").try_exists().map_err(|_| "error")? {
                if at.join("token").try_exists().map_err(|_| "error")? { return Err("error"); }
                if external && at.join("join.json").try_exists().map_err(|_| "error")? { return Err("pending_cli"); }
                continue;
            }
            let host = fs::read_to_string(at.join("host")).map_err(|_| "error")?;
            if canonical_origin(&host).map_err(|_| "error")? != origin {
                foreign = true;
                continue;
            }
            for file in ["host", "id", "token"] {
                let meta = fs::symlink_metadata(at.join(file)).map_err(|_| "error")?;
                if !meta.is_file() || meta.len() > 4096 { return Err("error"); }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    extern "C" { fn geteuid() -> u32; }
                    // SAFETY: geteuid has no preconditions and returns the effective process owner.
                    if meta.uid() != unsafe { geteuid() } { return Err("error"); }
                }
            }
            let node = read_valid_node_in_dir(&at, &id, origin, root.clone(), external).ok_or("error")?;
            if candidate.replace(node).is_some() { return Err("ambiguous"); }
        }
    }
    if candidate.is_none() && foreign { return Err("other_host"); }
    Ok(candidate)
}

pub fn find_existing_local_node(base: &Path, raw: &str) -> Option<LocalExistingNode> {
    discover_local_node(base, raw).ok().flatten()
}

fn node_proof(token: &str, ticket: &str, install: &str, node: &str, external: bool) -> String {
    let hash = sha256_hex(token.as_bytes());
    let role = if external { "cli" } else { "managed" };
    hmac_sha256_hex(hash.as_bytes(), format!("tycho-{role}-v1:{ticket}:{install}:{node}").as_bytes())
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

fn parse_host_api_error(status: u16, body: &str, fallback: &str) -> HostApiError {
    if let Ok(parsed) = serde_json::from_str::<HostErrorBody>(body) {
        let error_code = parsed
            .error_code
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let message = parsed
            .error
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{fallback}（HTTP {status}）"));
        return HostApiError {
            status,
            error_code,
            message,
        };
    }
    HostApiError {
        status,
        error_code: None,
        message: format!("{fallback}（HTTP {status}）"),
    }
}

pub fn complete_session_bind(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    device_label: &str,
    app_version: &str,
) -> Result<HostBoundDevice, HostApiError> {
    bind_with_candidate(raw_origin, ticket, identity, device_label, app_version, None)
}

pub fn bind_with_candidate(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    device_label: &str,
    app_version: &str,
    candidate: Option<&LocalExistingNode>,
) -> Result<HostBoundDevice, HostApiError> {
    let origin = canonical_origin(raw_origin).map_err(HostApiError::local)?;
    if !is_valid_hex(ticket, 64) {
        return Err(HostApiError::local("绑定凭证格式无效"));
    }
    let (platform, arch) = current_platform_arch();
    let client = build_strict_host_client(15, app_version).map_err(HostApiError::local)?;
    let endpoint = format!("{origin}/api/desktop/bind/complete");
    let proof = compute_desktop_proof(identity, "bind", ticket);
    let mut payload = serde_json::json!({
        "ticket": ticket,
        "install_id": identity.install_id,
        "proof": proof,
        "device_label": sanitize_device_label(device_label),
        "platform": platform,
        "arch": arch,
        "app_version": app_version,
    });
    payload["checked_local"] = serde_json::json!(true);
    if let Some(node) = candidate.filter(|n| n.origin == origin) {
        payload["managed"] = serde_json::json!(!node.is_external_cli);
        payload["node_id"] = serde_json::json!(node.node_id);
        payload["node_proof"] = serde_json::json!(node_proof(&node.node_token, ticket, &identity.install_id, &node.node_id, node.is_external_cli));
    }
    // Send `install_secret` ONLY on initial registration; subsequent binds use HMAC `proof` only.
    if !identity.registered {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "install_secret".to_string(),
                serde_json::Value::String(identity.install_secret.clone()),
            );
        }
    }
    let resp = client
        .post(&endpoint)
        .json(&payload)
        .send()
        .map_err(|e| HostApiError::local(format!("连接主机完成设备绑定失败: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if status == 404 {
        return Err(HostApiError {
            status,
            error_code: None,
            message: "当前主机版本暂不支持桌面端设备绑定".to_string(),
        });
    }
    if !(200..300).contains(&status) {
        return Err(parse_host_api_error(status, &text, "设备绑定失败"));
    }
    let parsed: HostBindEnvelope = serde_json::from_str(&text)
        .map_err(|_| HostApiError::local("解析主机绑定响应失败"))?;
    Ok(parsed.device)
}

pub fn link_existing_machine(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    node_id: &str,
    node_token: &str,
    external: bool,
    app_version: &str,
) -> Result<HostBoundDevice, HostApiError> {
    let origin = canonical_origin(raw_origin).map_err(HostApiError::local)?;
    if !is_valid_hex(ticket, 64) {
        return Err(HostApiError::local("授权操作凭证格式无效"));
    }
    if !is_valid_hex(node_id, 32) || !is_valid_hex(node_token, 64) {
        return Err(HostApiError::local("本机节点凭据格式无效"));
    }
    let client = build_strict_host_client(15, app_version).map_err(HostApiError::local)?;
    let endpoint = format!("{origin}/api/desktop/device/link-existing");
    let proof = compute_desktop_proof(identity, "enable_execution", ticket);
    let mut payload = serde_json::json!({
        "ticket": ticket, "install_id": identity.install_id, "proof": proof, "node_id": node_id,
    });
    if external {
        payload["node_proof"] = serde_json::json!(node_proof(node_token, ticket, &identity.install_id, node_id, true));
    } else {
        payload["node_token"] = serde_json::json!(node_token);
    }
    let resp = client
        .post(&endpoint)
        .json(&payload)
        .send()
        .map_err(|e| HostApiError::local(format!("关联本机执行节点失败: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(parse_host_api_error(status, &text, "关联本机执行节点失败"));
    }
    let parsed: HostBindEnvelope = serde_json::from_str(&text)
        .map_err(|_| HostApiError::local("解析关联节点响应失败"))?;
    Ok(parsed.device)
}

pub fn fetch_runtime_info(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    app_version: &str,
) -> Result<HostRuntimeInfo, HostApiError> {
    let origin = canonical_origin(raw_origin).map_err(HostApiError::local)?;
    if !is_valid_hex(ticket, 64) {
        return Err(HostApiError::local("运行时下载凭证格式无效"));
    }
    let client = build_strict_host_client(20, app_version).map_err(HostApiError::local)?;
    let endpoint = format!("{origin}/api/desktop/runtime/info");
    let proof = compute_desktop_proof(identity, "runtime_bootstrap", ticket);
    let resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "proof": proof,
        }))
        .send()
        .map_err(|e| HostApiError::local(format!("查询主机运行时信息失败: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(parse_host_api_error(status, &text, "查询主机运行时信息失败"));
    }
    serde_json::from_str(&text).map_err(|_| HostApiError::local("解析主机运行时信息失败"))
}

pub fn download_runtime_package(
    raw_origin: &str,
    ticket: &str,
    identity: &DeviceIdentity,
    expected_sha256: &str,
    dest: &Path,
    app_version: &str,
) -> Result<String, HostApiError> {
    let origin = canonical_origin(raw_origin).map_err(HostApiError::local)?;
    if !is_valid_hex(ticket, 64) || !is_valid_hex(expected_sha256.trim(), 64) {
        return Err(HostApiError::local("运行时校验参数无效"));
    }
    let client = build_strict_host_client(180, app_version).map_err(HostApiError::local)?;
    let endpoint = format!("{origin}/api/desktop/runtime/package");
    let proof = compute_desktop_proof(identity, "runtime_bootstrap", ticket);
    let mut resp = client
        .post(&endpoint)
        .json(&serde_json::json!({
            "ticket": ticket,
            "install_id": identity.install_id,
            "proof": proof,
        }))
        .send()
        .map_err(|e| HostApiError::local(format!("下载 Tycho 运行时包失败: {e}")))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        let text = resp.text().unwrap_or_default();
        return Err(parse_host_api_error(status, &text, "下载 Tycho 运行时包失败"));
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
            return Err(HostApiError::local("主机返回的运行时校验和与清单不一致，已中止下载"));
        }
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_RUNTIME_PACKAGE_BYTES {
            return Err(HostApiError::local("运行时包体积超出安全上限，已中止下载"));
        }
    }
    if let Some(parent) = dest.parent() {
        ensure_owner_only_dir(parent).map_err(HostApiError::local)?;
    }
    let mut file =
        File::create(dest).map_err(|e| HostApiError::local(format!("写入运行时包失败: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| HostApiError::local(format!("读取运行时包数据流失败: {e}")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_RUNTIME_PACKAGE_BYTES {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(HostApiError::local("运行时包体积超出安全上限，已中止下载"));
        }
        file.write_all(&buf[..n])
            .map_err(|e| HostApiError::local(format!("保存运行时包失败: {e}")))?;
        hasher.update(&buf[..n]);
    }
    file.flush()
        .map_err(|e| HostApiError::local(format!("刷新运行时包失败: {e}")))?;
    drop(file);

    let actual_digest = hasher.finalize();
    let actual_hex = encode_hex(&actual_digest);
    if !actual_hex.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = fs::remove_file(dest);
        return Err(HostApiError::local("运行时包 SHA-256 校验失败，未执行安装"));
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
    fn cli_default_is_host_subdirectory_and_duplicates_fail_closed() {
        let home = tempfile::tempdir().unwrap();
        let origin = "https://example.test";
        for (index, root) in [home.path().join("host"), home.path().to_owned()].iter().enumerate() {
            let id = format!("{index:032x}");
            let dir = machine_scope_dir(root).join(&id);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("id"), &id).unwrap();
            fs::write(dir.join("token"), "a".repeat(64)).unwrap();
            fs::write(dir.join("host"), "https://EXAMPLE.test:443/").unwrap();
            if index == 0 {
                assert!(discover_in_roots(home.path(), origin, vec![home.path().to_owned(), home.path().join("host")]).unwrap().unwrap().is_external_cli);
            } else {
                assert_eq!(discover_in_roots(home.path(), origin, vec![home.path().to_owned(), home.path().join("host")]).unwrap_err(), "ambiguous");
            }
        }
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
    fn hmac_proof_matches_rfc4231_and_host_protocol_and_reconnect_omits_secret() {
        // RFC 4231 Test Case 2
        assert_eq!(
            hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(decode_hex("deadbeef").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);

        // Cross-language parity with Node `service/desktop-devices.ts:computeHmacProof`
        let fixture = DeviceIdentity {
            version: IDENTITY_VERSION,
            origin: "http://127.0.0.1:8787".to_string(),
            install_id: "0123456789abcdef0123456789abcdef".to_string(),
            install_secret: "a".repeat(64),
            created_at_epoch_s: 1_760_000_000,
            registered: false,
        };
        assert_eq!(
            compute_desktop_proof(&fixture, "bind", &"1".repeat(64)),
            "0ce386801d3eb18da3d914e9bd2e8c5d88a9cbd0ebc8a1117803bc30468fe371"
        );

        let home = tempfile::tempdir().unwrap();
        let ticket = "1".repeat(64);
        let (origin, server) = spawn_single_http_response(
            "200 OK",
            &[("Content-Type", "application/json")],
            br#"{"device":{"install_id":"0123456789abcdef0123456789abcdef","device_label":"WIN-01","execution_opt_in":false,"execution_state":"console_only"}}"#
                .to_vec(),
        );
        let identity = load_or_create_identity(home.path(), &origin).unwrap();
        assert!(!identity.registered);
        let bound = complete_session_bind(&origin, &ticket, &identity, "WIN-01", "0.2.6").unwrap();
        let received = server.join().unwrap();
        assert_eq!(bound.device_label, "WIN-01");
        assert!(!bound.execution_opt_in);
        // Initial bind includes install_secret + proof.
        assert!(received.contains(&identity.install_secret));
        assert!(received.contains(&compute_desktop_proof(&identity, "bind", &ticket)));

        // Reconnect bind after `mark_identity_registered` MUST send proof ONLY (no plaintext install_secret).
        let registered = mark_identity_registered(home.path(), &origin).unwrap();
        assert!(registered.registered);
        let ticket2 = "2".repeat(64);
        let (origin2, server2) = spawn_single_http_response(
            "200 OK",
            &[("Content-Type", "application/json")],
            br#"{"device":{"install_id":"0123456789abcdef0123456789abcdef","device_label":"WIN-01","execution_opt_in":false,"execution_state":"console_only"}}"#
                .to_vec(),
        );
        let _ = complete_session_bind(&origin2, &ticket2, &registered, "WIN-01", "0.2.6").unwrap();
        let reconnect_body = server2.join().unwrap();
        assert!(!reconnect_body.contains(&registered.install_secret));
        assert!(reconnect_body.contains(&compute_desktop_proof(&registered, "bind", &ticket2)));

        // Download tarball uses HMAC proof ONLY (no plaintext install_secret) and verifies SHA-256.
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
        let ver = download_runtime_package(&pkg_origin, &ticket, &registered, &sha, &dest, "0.2.6").unwrap();
        let pkg_req = pkg_server.join().unwrap();
        assert!(!pkg_req.contains(&registered.install_secret));
        assert!(pkg_req.contains(&compute_desktop_proof(&registered, "runtime_bootstrap", &ticket)));
        assert_eq!(ver, "1.6.9");
        assert_eq!(fs::read(&dest).unwrap(), payload);

        let wrong_sha = "f".repeat(64);
        let (bad_origin, bad_server) = spawn_single_http_response(
            "200 OK",
            &[("Content-Type", "application/gzip")],
            b"tampered".to_vec(),
        );
        let bad_dest = home.path().join("bad.tar.gz");
        assert!(download_runtime_package(&bad_origin, &ticket, &registered, &wrong_sha, &bad_dest, "0.2.6").is_err());
        let _ = bad_server.join();
        assert!(!bad_dest.exists());
    }

    #[test]
    fn device_revoked_error_and_explicit_reset_identity_isolate_other_hosts() {
        let home = tempfile::tempdir().unwrap();
        let ticket = "3".repeat(64);
        let (origin_a, server) = spawn_single_http_response(
            "403 Forbidden",
            &[("Content-Type", "application/json")],
            r#"{"error":"该桌面端登记已被撤销","error_code":"DEVICE_REVOKED"}"#.as_bytes().to_vec(),
        );
        let id_a = load_or_create_identity(home.path(), &origin_a).unwrap();
        let id_b = load_or_create_identity(home.path(), "https://host-b.example:8443").unwrap();

        let err = complete_session_bind(&origin_a, &ticket, &id_a, "WIN-01", "0.2.6").unwrap_err();
        let _ = server.join();
        assert!(err.is_device_revoked());
        assert!(err.is_auth_rejected());

        let reset_a = reset_identity(home.path(), &origin_a).unwrap();
        assert_ne!(reset_a.install_id, id_a.install_id);
        assert_ne!(reset_a.install_secret, id_a.install_secret);
        assert!(!reset_a.registered);
        // Resetting Host A MUST NOT touch Host B's identity.
        assert_eq!(
            load_or_create_identity(home.path(), "https://host-b.example:8443").unwrap(),
            id_b
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_dpapi_encrypts_install_secret_at_rest_and_roundtrips() {
        let home = tempfile::tempdir().unwrap();
        let origin = "https://dpapi-host.example:8443";
        let created = load_or_create_identity(home.path(), origin).unwrap();
        let raw_on_disk = fs::read_to_string(identity_path_for(home.path(), origin)).unwrap();
        assert!(
            !raw_on_disk.contains(&created.install_secret),
            "plaintext install_secret MUST NOT appear on disk on Windows"
        );
        assert!(raw_on_disk.contains("install_secret_dpapi"));
        let reloaded = load_or_create_identity(home.path(), origin).unwrap();
        assert_eq!(reloaded, created);
    }
}
