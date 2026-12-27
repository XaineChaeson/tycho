use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::io::Read;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const IDENTITY_VERSION: u32 = 3;

/// RFC 8410 ASN.1 DER SubjectPublicKeyInfo (SPKI) prefix for Ed25519 (OID 1.3.101.112).
/// Concatenating this 12-byte header with a 32-byte raw Ed25519 public key yields valid SPKI DER
/// accepted directly by Node's `crypto.createPublicKey({ format: 'der', type: 'spki' })` and PEM.
pub const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

pub const HEADER_DESKTOP_ID: &str = "X-Tycho-Desktop-Id";
pub const HEADER_DESKTOP_TS: &str = "X-Tycho-Desktop-Ts";
pub const HEADER_DESKTOP_SIG: &str = "X-Tycho-Desktop-Sig";

/// Persistent per-Host-origin Ed25519 installation identity.
/// `private_seed` stays strictly inside Rust memory (DPAPI-protected on Windows, `0o600` on Unix)
/// and is NEVER serialized to the WebView or logged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopIdentity {
    pub version: u32,
    pub origin: String,
    pub install_id: String,
    private_seed: [u8; 32],
    pub public_key_pem: String,
    pub created_at_ms: u64,
    pub bound: bool,
    pub node_id: Option<String>,
    pub execution_opt_in: bool,
}

impl DesktopIdentity {
    pub fn signing_key(&self) -> SigningKey {
        SigningKey::from_bytes(&self.private_seed)
    }

    pub fn verifying_key(&self) -> VerifyingKey {
        self.signing_key().verifying_key()
    }

    pub fn spki_der(&self) -> Vec<u8> {
        encode_ed25519_spki_der(&self.verifying_key().to_bytes())
    }

    pub fn public_key_base64_spki(&self) -> String {
        BASE64.encode(self.spki_der())
    }

    /// Signs a request using Tycho 3.0's exact canonical message format:
    /// `${installId}\n${ts}\n${METHOD}\n${pathname}` (matching `src/host/desktop-bridge.ts`).
    pub fn sign_origin_request(
        &self,
        method: &str,
        path: &str,
        ts_ms: u64,
    ) -> Result<SignedOriginPayload, String> {
        let message = canonical_sign_message(&self.install_id, ts_ms, method, path)?;
        let sig: Signature = self.signing_key().sign(message.as_bytes());
        let signature_b64 = BASE64.encode(sig.to_bytes());
        let ts_str = ts_ms.to_string();
        let mut headers = BTreeMap::new();
        headers.insert(HEADER_DESKTOP_ID.to_string(), self.install_id.clone());
        headers.insert(HEADER_DESKTOP_TS.to_string(), ts_str);
        headers.insert(HEADER_DESKTOP_SIG.to_string(), signature_b64.clone());
        Ok(SignedOriginPayload {
            install_id: self.install_id.clone(),
            ts: ts_ms,
            signature: signature_b64,
            headers,
        })
    }
}

/// Sanitized public identity summary safe to expose to the configured Host WebView.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeInfo {
    pub install_id: String,
    pub public_key: String,
    pub name: String,
    pub platform: String,
    pub version: String,
    pub machine_uid: String,
    pub bound: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub execution_opt_in: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignedOriginPayload {
    pub install_id: String,
    pub ts: u64,
    pub signature: String,
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredIdentityFile {
    version: u32,
    origin: String,
    install_id: String,
    #[serde(default)]
    private_seed_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_seed_dpapi: Option<String>,
    public_key_pem: String,
    created_at_ms: u64,
    #[serde(default)]
    bound: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    node_id: Option<String>,
    #[serde(default)]
    execution_opt_in: bool,
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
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
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0]).ok_or_else(|| "十六进制字符无效".to_string())?;
        let lo = hex_nibble(pair[1]).ok_or_else(|| "十六进制字符无效".to_string())?;
        out.push((hi << 4) | lo);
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
    encode_hex(&Sha256::digest(bytes))
}

pub fn is_valid_install_id(id: &str) -> bool {
    (8..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub fn encode_ed25519_spki_der(raw_pub_32: &[u8; 32]) -> Vec<u8> {
    let mut der = Vec::with_capacity(ED25519_SPKI_PREFIX.len() + 32);
    der.extend_from_slice(&ED25519_SPKI_PREFIX);
    der.extend_from_slice(raw_pub_32);
    der
}

pub fn encode_ed25519_spki_pem(raw_pub_32: &[u8; 32]) -> String {
    let b64 = BASE64.encode(encode_ed25519_spki_der(raw_pub_32));
    format!("-----BEGIN PUBLIC KEY-----\n{b64}\n-----END PUBLIC KEY-----\n")
}

/// Normalizes request path for Ed25519 signing: strips query/fragment and rejects control chars.
pub fn normalize_sign_pathname(raw_path: &str) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(|c| c.is_control()) {
        return Err("签名路径格式无效".to_string());
    }
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let path_only = without_frag.split('?').next().unwrap_or(without_frag);
    if !path_only.starts_with('/') {
        return Err("签名路径必须以 / 开头".to_string());
    }
    Ok(path_only.to_string())
}

/// Builds the exact signing string checked by `verifyDesktopRequestHeaders` in `src/host/desktop-bridge.ts`:
/// `${installId}\n${ts}\n${METHOD}\n${pathname}`.
pub fn canonical_sign_message(
    install_id: &str,
    ts_ms: u64,
    method: &str,
    path: &str,
) -> Result<String, String> {
    if !is_valid_install_id(install_id) {
        return Err("桌面端标识格式无效".to_string());
    }
    let clean_method = method.trim();
    let upper_method = if clean_method.is_empty() {
        "GET".to_string()
    } else if clean_method.len() <= 16 && clean_method.bytes().all(|b| b.is_ascii_alphabetic()) {
        clean_method.to_ascii_uppercase()
    } else {
        return Err("HTTP 方法格式无效".to_string());
    };
    let pathname = normalize_sign_pathname(path)?;
    Ok(format!("{install_id}\n{ts_ms}\n{upper_method}\n{pathname}"))
}

pub fn verify_origin_signature_local(
    verifying_key: &VerifyingKey,
    install_id: &str,
    ts_ms: u64,
    method: &str,
    path: &str,
    signature_b64: &str,
) -> bool {
    let Ok(message) = canonical_sign_message(install_id, ts_ms, method, path) else {
        return false;
    };
    let Ok(raw) = BASE64.decode(signature_b64.trim()) else {
        return false;
    };
    let Ok(sig_bytes) = <[u8; 64]>::try_from(raw.as_slice()) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_bytes);
    verifying_key.verify(message.as_bytes(), &sig).is_ok()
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

pub fn tycho_home_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("TYCHO_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    if let Some(custom) = std::env::var_os("TYCHO_DESKTOP_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".tycho")
}

pub fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

pub fn sanitize_device_name(raw: &str) -> String {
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
        trimmed.chars().take(120).collect()
    }
}

pub fn current_device_name() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(name) = std::env::var(var) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return sanitize_device_name(trimmed);
            }
        }
    }
    if let Ok(contents) = fs::read_to_string("/etc/hostname") {
        let trimmed = contents.trim();
        if !trimmed.is_empty() {
            return sanitize_device_name(trimmed);
        }
    }
    if let Ok(output) = hidden_command("hostname").output() {
        if output.status.success() {
            if let Ok(text) = String::from_utf8(output.stdout) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return sanitize_device_name(trimmed);
                }
            }
        }
    }
    "Tycho Desktop".to_string()
}

pub fn machine_uid() -> String {
    let raw = probe_os_machine_id().unwrap_or_else(current_device_name);
    let digest = sha256_hex(format!("tycho-machine-uid-v3:{raw}").as_bytes());
    format!("m_{}", &digest[..24])
}

fn probe_os_machine_id() -> Option<String> {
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
        if let Ok(output) = hidden_command("/usr/sbin/ioreg")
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
        let prog = if reg.is_file() {
            reg.to_string_lossy().to_string()
        } else {
            "reg.exe".to_string()
        };
        if let Ok(output) = hidden_command(&prog)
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

pub fn hidden_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        let mut file =
            File::open("/dev/urandom").map_err(|e| format!("无法打开系统随机源: {e}"))?;
        file.read_exact(buf)
            .map_err(|e| format!("读取系统随机字节失败: {e}"))
    }
    #[cfg(target_os = "windows")]
    {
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
}

pub fn random_hex(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    fill_os_random(&mut buf)?;
    Ok(encode_hex(&buf))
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
            cb_data: u32::try_from(entropy_buf.len())
                .map_err(|_| "熵值长度超出范围".to_string())?,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        // SAFETY: Standard Win32 DPAPI call; output buffer is freed via LocalFree.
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
            return Err("使用 Windows DPAPI 保护桌面私钥失败".to_string());
        }
        let out = unsafe {
            std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec()
        };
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
            cb_data: u32::try_from(entropy_buf.len())
                .map_err(|_| "熵值长度超出范围".to_string())?,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        // SAFETY: Standard Win32 DPAPI call; output buffer is freed via LocalFree.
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
            return Err("Windows DPAPI 解密桌面私钥失败，可能属于其他系统用户或文件已损坏".to_string());
        }
        let out = unsafe {
            std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec()
        };
        unsafe {
            LocalFree(data_out.pb_data as *mut core::ffi::c_void);
        }
        Ok(out)
    }
}

pub fn identity_path_for(home_dir: &Path, canonical: &str) -> PathBuf {
    let key = sha256_hex(canonical.as_bytes());
    home_dir.join("desktop-identities").join(format!("{key}.json"))
}

fn generate_new_identity(origin: String) -> Result<DesktopIdentity, String> {
    let mut seed = [0u8; 32];
    fill_os_random(&mut seed)?;
    let signing = SigningKey::from_bytes(&seed);
    let public_key_pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
    let install_id = format!("desk_{}", random_hex(16)?);
    Ok(DesktopIdentity {
        version: IDENTITY_VERSION,
        origin,
        install_id,
        private_seed: seed,
        public_key_pem,
        created_at_ms: now_epoch_ms(),
        bound: false,
        node_id: None,
        execution_opt_in: false,
    })
}

pub fn save_identity(path: &Path, identity: &DesktopIdentity) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let stored = {
        let entropy = format!("tycho-desktop-ed25519-v3:{}", identity.origin);
        let protected = win_dpapi::protect(&identity.private_seed, entropy.as_bytes())?;
        StoredIdentityFile {
            version: identity.version,
            origin: identity.origin.clone(),
            install_id: identity.install_id.clone(),
            private_seed_hex: String::new(),
            private_seed_dpapi: Some(encode_hex(&protected)),
            public_key_pem: identity.public_key_pem.clone(),
            created_at_ms: identity.created_at_ms,
            bound: identity.bound,
            node_id: identity.node_id.clone(),
            execution_opt_in: identity.execution_opt_in,
        }
    };
    #[cfg(not(target_os = "windows"))]
    let stored = StoredIdentityFile {
        version: identity.version,
        origin: identity.origin.clone(),
        install_id: identity.install_id.clone(),
        private_seed_hex: encode_hex(&identity.private_seed),
        private_seed_dpapi: None,
        public_key_pem: identity.public_key_pem.clone(),
        created_at_ms: identity.created_at_ms,
        bound: identity.bound,
        node_id: identity.node_id.clone(),
        execution_opt_in: identity.execution_opt_in,
    };
    let json =
        serde_json::to_vec_pretty(&stored).map_err(|e| format!("序列化桌面身份失败: {e}"))?;
    write_owner_only_atomic(path, &json)
}

/// Loads or creates the per-origin Ed25519 identity. Fails closed if the persisted file is corrupt
/// or mismatched so partial writes or another host never silently inherit trust.
pub fn load_or_create_identity(home_dir: &Path, raw_origin: &str) -> Result<DesktopIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    match fs::read(&path) {
        Ok(bytes) => {
            let parsed: StoredIdentityFile = serde_json::from_slice(&bytes)
                .map_err(|_| "本机桌面身份文件已损坏，请重置桌面身份后重新绑定".to_string())?;
            if parsed.version != IDENTITY_VERSION
                || parsed.origin != origin
                || !is_valid_install_id(&parsed.install_id)
            {
                return Err("本机桌面身份文件与当前主机不匹配或已损坏".to_string());
            }
            #[cfg(target_os = "windows")]
            let (seed_bytes, upgrade_dpapi) = if let Some(ref dpapi_hex) = parsed.private_seed_dpapi {
                let cipher = decode_hex(dpapi_hex)
                    .map_err(|_| "本机桌面私钥密文损坏，请重置桌面身份".to_string())?;
                let entropy = format!("tycho-desktop-ed25519-v3:{origin}");
                (win_dpapi::unprotect(&cipher, entropy.as_bytes())?, false)
            } else {
                (decode_hex(&parsed.private_seed_hex)?, true)
            };
            #[cfg(not(target_os = "windows"))]
            let (seed_bytes, upgrade_dpapi) = {
                if parsed.private_seed_dpapi.is_some() && parsed.private_seed_hex.is_empty() {
                    return Err("本机桌面身份受 Windows DPAPI 保护，无法在当前系统解密".to_string());
                }
                (decode_hex(&parsed.private_seed_hex)?, false)
            };
            let private_seed = <[u8; 32]>::try_from(seed_bytes.as_slice())
                .map_err(|_| "本机桌面 Ed25519 私钥长度无效".to_string())?;
            let derived_pem =
                encode_ed25519_spki_pem(&SigningKey::from_bytes(&private_seed).verifying_key().to_bytes());
            if derived_pem.trim() != parsed.public_key_pem.trim() {
                return Err("本机桌面公私钥不匹配，文件已损坏".to_string());
            }
            let identity = DesktopIdentity {
                version: parsed.version,
                origin: parsed.origin,
                install_id: parsed.install_id,
                private_seed,
                public_key_pem: derived_pem,
                created_at_ms: parsed.created_at_ms,
                bound: parsed.bound,
                node_id: parsed.node_id,
                execution_opt_in: parsed.execution_opt_in,
            };
            if upgrade_dpapi {
                let _ = save_identity(&path, &identity);
            }
            Ok(identity)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let created = generate_new_identity(origin)?;
            save_identity(&path, &created)?;
            Ok(created)
        }
        Err(e) => Err(format!("读取本机桌面身份失败: {e}")),
    }
}

pub fn update_identity_binding(
    home_dir: &Path,
    raw_origin: &str,
    bound: bool,
    node_id: Option<String>,
    execution_opt_in: Option<bool>,
) -> Result<DesktopIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    let mut identity = load_or_create_identity(home_dir, &origin)?;
    identity.bound = bound;
    if let Some(nid) = node_id {
        let trimmed = nid.trim();
        identity.node_id = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(64).collect())
        };
    }
    if let Some(opt_in) = execution_opt_in {
        identity.execution_opt_in = opt_in;
    }
    save_identity(&path, &identity)?;
    Ok(identity)
}

/// Rotates ONLY this Host origin's Ed25519 identity so a revoked desktop client can intentionally
/// re-register under a brand-new `installId` (respecting Host's immutable revocation tombstone).
pub fn reset_identity(home_dir: &Path, raw_origin: &str) -> Result<DesktopIdentity, String> {
    let origin = canonical_origin(raw_origin)?;
    let path = identity_path_for(home_dir, &origin);
    if let Err(e) = fs::remove_file(&path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("清理旧桌面身份失败: {e}"));
        }
    }
    let created = generate_new_identity(origin)?;
    save_identity(&path, &created)?;
    Ok(created)
}

pub fn build_bridge_info(identity: &DesktopIdentity, app_version: &str) -> DesktopBridgeInfo {
    DesktopBridgeInfo {
        install_id: identity.install_id.clone(),
        public_key: identity.public_key_pem.clone(),
        name: current_device_name(),
        platform: current_platform().to_string(),
        version: app_version.to_string(),
        machine_uid: machine_uid(),
        bound: identity.bound,
        node_id: identity.node_id.clone(),
        execution_opt_in: identity.execution_opt_in,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ed25519_identity_persists_per_origin_and_signs_canonical_headers() {
        let home = tempfile::tempdir().unwrap();
        let a1 = load_or_create_identity(home.path(), "https://host-a.example:8443/chat").unwrap();
        let a2 = load_or_create_identity(home.path(), "https://host-a.example:8443").unwrap();
        assert_eq!(a1, a2);
        assert!(is_valid_install_id(&a1.install_id));
        assert!(a1.public_key_pem.starts_with("-----BEGIN PUBLIC KEY-----\n"));
        assert_eq!(a1.spki_der().len(), 44);
        assert_eq!(&a1.spki_der()[..12], &ED25519_SPKI_PREFIX);

        let b = load_or_create_identity(home.path(), "https://host-b.example:8443").unwrap();
        assert_ne!(a1.install_id, b.install_id);
        assert_ne!(a1.public_key_pem, b.public_key_pem);

        let ts = 1_766_724_954_123u64;
        let signed = a1
            .sign_origin_request("post", "/api/send?topic=t1#frag", ts)
            .unwrap();
        assert_eq!(
            signed.headers.get(HEADER_DESKTOP_ID).map(String::as_str),
            Some(a1.install_id.as_str())
        );
        assert_eq!(
            signed.headers.get(HEADER_DESKTOP_TS).map(String::as_str),
            Some("1766724954123")
        );
        let sig_b64 = signed.headers.get(HEADER_DESKTOP_SIG).unwrap();
        assert_eq!(BASE64.decode(sig_b64).unwrap().len(), 64);
        assert!(verify_origin_signature_local(
            &a1.verifying_key(),
            &a1.install_id,
            ts,
            "POST",
            "/api/send",
            sig_b64
        ));
        assert!(!verify_origin_signature_local(
            &a1.verifying_key(),
            &a1.install_id,
            ts,
            "GET",
            "/api/send",
            sig_b64
        ));
        assert!(!verify_origin_signature_local(
            &b.verifying_key(),
            &a1.install_id,
            ts,
            "POST",
            "/api/send",
            sig_b64
        ));
    }

    #[test]
    fn corrupt_identity_fails_closed_and_reset_isolates_other_hosts() {
        let home = tempfile::tempdir().unwrap();
        let origin_a = "http://127.0.0.1:38167";
        let origin_b = "https://remote.example:8443";
        let id_a = load_or_create_identity(home.path(), origin_a).unwrap();
        let id_b = load_or_create_identity(home.path(), origin_b).unwrap();

        let reset_a = reset_identity(home.path(), origin_a).unwrap();
        assert_ne!(reset_a.install_id, id_a.install_id);
        assert_ne!(reset_a.public_key_pem, id_a.public_key_pem);
        assert!(!reset_a.bound);
        assert_eq!(load_or_create_identity(home.path(), origin_b).unwrap(), id_b);

        let path_a = identity_path_for(home.path(), origin_a);
        fs::write(&path_a, b"{broken").unwrap();
        assert!(load_or_create_identity(home.path(), origin_a).is_err());
        assert_eq!(fs::read(&path_a).unwrap(), b"{broken");
    }

    #[test]
    fn canonical_sign_message_rejects_injection_and_normalizes_method_and_query() {
        let msg = canonical_sign_message("desk_0123456789abcdef", 12345, "post", "/api/desktop/ping?x=1")
            .unwrap();
        assert_eq!(msg, "desk_0123456789abcdef\n12345\nPOST\n/api/desktop/ping");
        assert!(canonical_sign_message("bad", 1, "GET", "/api/state").is_err());
        assert!(canonical_sign_message("desk_0123456789abcdef", 1, "GET\nPOST", "/api/state").is_err());
        assert!(canonical_sign_message("desk_0123456789abcdef", 1, "GET", "/api/state\nfoo").is_err());
        assert!(canonical_sign_message("desk_0123456789abcdef", 1, "GET", "relative/path").is_err());
    }

    #[test]
    fn bridge_info_never_serializes_private_key() {
        let home = tempfile::tempdir().unwrap();
        let id = load_or_create_identity(home.path(), "http://127.0.0.1:38167").unwrap();
        let info = build_bridge_info(&id, "3.0.0");
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains(&id.install_id));
        assert!(json.contains("BEGIN PUBLIC KEY"));
        assert!(!json.contains("private_seed"));
        assert!(!json.contains(&encode_hex(&id.private_seed)));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_dpapi_protects_ed25519_private_seed_at_rest() {
        let home = tempfile::tempdir().unwrap();
        let origin = "https://dpapi-v3.example:8443";
        let created = load_or_create_identity(home.path(), origin).unwrap();
        let raw = fs::read_to_string(identity_path_for(home.path(), origin)).unwrap();
        assert!(!raw.contains(&encode_hex(&created.private_seed)));
        assert!(raw.contains("private_seed_dpapi"));
        let reloaded = load_or_create_identity(home.path(), origin).unwrap();
        assert_eq!(reloaded, created);
    }
}
