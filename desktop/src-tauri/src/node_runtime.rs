use crate::device::{
    build_strict_host_client, canonical_origin, current_device_label, current_platform_arch,
    desktop_node_data_dir, download_runtime_package, ensure_owner_only_dir, fetch_runtime_info,
    is_valid_hex, machine_scope_dir, random_hex, read_managed_node_record, sanitize_device_label,
    write_managed_node_record, write_owner_only_atomic, DeviceIdentity, HostApiError,
};
use crate::updater::{download_and_verify, parse_sha256sums};
use reqwest::blocking::Client;
use reqwest::redirect::Policy as RedirectPolicy;
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const NODE_PROTOCOL: u32 = 7;
const DEFAULT_NODE_DIST_URL: &str = "https://nodejs.org/dist/latest-v24.x";
const DEFAULT_NODE_SUMS_URL: &str = "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt";
const PENDING_JOIN_TTL_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeJoinOutcome {
    Approved {
        node_id: String,
        token: String,
        machine_id: String,
        managed_data_dir: PathBuf,
    },
    Rejected,
    Cancelled,
}

#[derive(Debug, Serialize, Deserialize)]
struct PendingJoinFile {
    secret: String,
    code: String,
    origin: String,
    at: u64,
}

#[derive(Debug, Deserialize)]
struct NodeJoinResponse {
    state: Option<String>,
    code: Option<String>,
    secret: Option<String>,
    expires_at: Option<String>,
    token: Option<String>,
    machine_id: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LockPidFile {
    pid: Option<u32>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn hidden_command(program: &OsStr) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn node_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "node.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "node"
    }
}

pub fn system_tar_path() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        let root = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("SYSTEMROOT"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let tar = root.join("System32").join("tar.exe");
        if tar.is_file() {
            Ok(tar)
        } else {
            Err("未找到系统自带 tar.exe，需要 Windows 10 (1803) 及以上版本".to_string())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(PathBuf::from("tar"))
    }
}

pub fn parse_semver_triplet(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let trimmed = trimmed.strip_prefix(">=").unwrap_or(trimmed).trim();
    let trimmed = trimmed.strip_prefix('v').unwrap_or(trimmed).trim();
    if trimmed.is_empty() || trimmed.len() > 48 {
        return None;
    }
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts
        .next()
        .map(|p| p.parse::<u64>().ok())
        .unwrap_or(Some(0))?;
    let patch = parts
        .next()
        .map(|p| p.parse::<u64>().ok())
        .unwrap_or(Some(0))?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn parse_required_node_from_package_json(json_text: &str) -> Option<(u64, u64, u64)> {
    let val: serde_json::Value = serde_json::from_str(json_text).ok()?;
    let range = val.get("engines")?.get("node")?.as_str()?.trim();
    if !range.starts_with(">=") {
        return None;
    }
    parse_semver_triplet(range)
}

/// Validates tar archive entries before unpacking (exact parity with `install/install.ps1`).
/// Rejects absolute paths, Windows drive letters, backslashes, `..` traversal, and non-file/dir entries.
pub fn validate_tar_listing(names: &[String], verbose_lines: &[String]) -> Result<(), String> {
    if names.is_empty() {
        return Err("发布包为空或无法读取目录结构".to_string());
    }
    for raw in names {
        let name = raw.trim_end_matches('\r');
        if name.is_empty() {
            continue;
        }
        if name.starts_with('/') || name.contains('\\') {
            return Err(format!("发布包包含不安全路径（{name}），已中止安装"));
        }
        let bytes = name.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Err(format!("发布包包含绝对盘符路径（{name}），已中止安装"));
        }
        if name.split('/').any(|seg| seg == "..") {
            return Err(format!("发布包包含目录穿越路径（{name}），已中止安装"));
        }
    }
    for raw in verbose_lines {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let first = line.chars().next().unwrap_or('?');
        if first != '-' && first != 'd' {
            return Err(format!("发布包含非普通文件或链接条目（{line}），已中止安装"));
        }
    }
    Ok(())
}

pub fn select_node_shasum_entry(
    shasums_txt: &str,
    platform: &str,
    arch: &str,
) -> Option<(String, String)> {
    let suffix = match (platform, arch) {
        ("win32", "x64") => "-win-x64.zip",
        ("win32", "arm64") => "-win-arm64.zip",
        ("darwin", "arm64") => "-darwin-arm64.tar.gz",
        ("darwin", "x64") => "-darwin-x64.tar.gz",
        ("linux", "x64") => "-linux-x64.tar.xz",
        ("linux", "arm64") => "-linux-arm64.tar.xz",
        _ => return None,
    };
    let sums = parse_sha256sums(shasums_txt);
    for (name, sha) in sums {
        if !name.starts_with("node-v") || !name.ends_with(suffix) {
            continue;
        }
        if name.contains("..")
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        {
            continue;
        }
        return Some((sha, name));
    }
    None
}

pub fn is_valid_release_version(ver: &str) -> bool {
    let mut chars = ver.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'))
}

pub fn installed_tycho_entry(prefix: &Path) -> Option<PathBuf> {
    let current = fs::read_to_string(prefix.join("current")).ok()?;
    let ver = current.trim();
    if !is_valid_release_version(ver) {
        return None;
    }
    let root = prefix.join("versions").join(ver);
    let entry = root.join("cli").join("main.ts");
    let pkg = root.join("package.json");
    if entry.is_file() && pkg.is_file() {
        Some(entry)
    } else {
        None
    }
}

pub fn probe_node_version(node_bin: &Path) -> Option<(u64, u64, u64)> {
    let output = hidden_command(node_bin.as_os_str())
        .args(["-p", "process.versions.node"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    parse_semver_triplet(text.trim())
}

pub fn resolve_existing_node(prefix: &Path, min_node: (u64, u64, u64)) -> Option<PathBuf> {
    let root = prefix.join("node");
    // The Unix installer keeps Node under bin, while existing Desktop installs use the root.
    let candidates = [
        #[cfg(unix)]
        root.join("bin").join(node_binary_name()),
        root.join(node_binary_name()),
    ];
    for private in candidates {
        if private.is_file() && probe_node_version(&private).is_some_and(|v| v >= min_node) {
            return Some(private);
        }
    }
    if std::env::var("TYCHO_DESKTOP_IGNORE_PATH_NODE").ok().as_deref() == Some("1") {
        return None;
    }
    let path_bin = PathBuf::from(node_binary_name());
    if probe_node_version(&path_bin).is_some_and(|v| v >= min_node) {
        return Some(path_bin);
    }
    None
}

fn build_download_client(timeout_secs: u64, app_version: &str) -> Result<Client, String> {
    let policy = RedirectPolicy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("重定向次数过多");
        }
        if let Some(prev) = attempt.previous().last() {
            if prev.scheme() == "https" && attempt.url().scheme() != "https" {
                return attempt.error("拒绝从 HTTPS 降级重定向");
            }
        }
        attempt.follow()
    });
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(policy)
        .user_agent(format!("tycho-desktop/{app_version}"))
        .build()
        .map_err(|e| format!("创建下载客户端失败: {e}"))
}

pub fn bootstrap_private_node(
    prefix: &Path,
    min_node: (u64, u64, u64),
    sums_url: &str,
    dist_url: &str,
    app_version: &str,
) -> Result<PathBuf, String> {
    let (platform, arch) = current_platform_arch();
    let client = build_download_client(30, app_version)?;
    let sums_resp = client
        .get(sums_url)
        .send()
        .map_err(|e| format!("获取 Node 校验清单失败: {e}"))?;
    if !sums_resp.status().is_success() {
        return Err(format!(
            "获取 Node 校验清单失败（HTTP {}）",
            sums_resp.status().as_u16()
        ));
    }
    let sums_text = sums_resp
        .text()
        .map_err(|e| format!("读取 Node 校验清单失败: {e}"))?;
    let (expected_sha, archive_name) = select_node_shasum_entry(&sums_text, platform, arch)
        .ok_or_else(|| format!("未找到适用于 {platform}-{arch} 的官方 Node 运行时包"))?;

    let nonce = random_hex(4)?;
    let scratch = prefix.join(format!(".node-download-{nonce}"));
    ensure_owner_only_dir(&scratch)?;
    let cleanup = || {
        let _ = fs::remove_dir_all(&scratch);
    };

    let archive_path = scratch.join(&archive_name);
    let download_url = format!("{}/{archive_name}", dist_url.trim_end_matches('/'));
    if let Err(err) = download_and_verify(&download_url, &expected_sha, &archive_path) {
        cleanup();
        return Err(format!("下载或校验私有 Node 运行时失败：{err}"));
    }

    let tar = match system_tar_path() {
        Ok(p) => p,
        Err(err) => {
            cleanup();
            return Err(err);
        }
    };
    let folder = archive_name
        .strip_suffix(".zip")
        .or_else(|| archive_name.strip_suffix(".tar.gz"))
        .or_else(|| archive_name.strip_suffix(".tar.xz"))
        .unwrap_or(&archive_name);
    let member = if platform == "win32" {
        format!("{folder}/node.exe")
    } else {
        format!("{folder}/bin/node")
    };
    let status = hidden_command(tar.as_os_str())
        .current_dir(&scratch)
        .args(["-xf", &archive_name, &member])
        .stdin(Stdio::null())
        .output();
    match status {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            cleanup();
            let detail = String::from_utf8_lossy(&out.stderr);
            return Err(format!("解压私有 Node 运行时失败：{}", detail.trim()));
        }
        Err(err) => {
            cleanup();
            return Err(format!("调用 tar 解压 Node 运行时失败: {err}"));
        }
    }

    let extracted = if platform == "win32" {
        scratch.join(folder).join("node.exe")
    } else {
        scratch.join(folder).join("bin").join("node")
    };
    if !probe_node_version(&extracted).is_some_and(|v| v >= min_node) {
        cleanup();
        return Err(format!(
            "下载的 Node 版本低于所需最低版本 {}.{}.{} 或无法在本机运行",
            min_node.0, min_node.1, min_node.2
        ));
    }

    let node_dir = prefix.join("node");
    if let Err(err) = ensure_owner_only_dir(&node_dir) {
        cleanup();
        return Err(err);
    }
    let dest = node_dir.join(node_binary_name());
    if dest.exists() {
        let _ = fs::remove_file(&dest);
    }
    if let Err(err) = fs::rename(&extracted, &dest).or_else(|_| fs::copy(&extracted, &dest).map(|_| ())) {
        cleanup();
        return Err(format!("安装私有 Node 运行时失败: {err}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
    }
    cleanup();
    Ok(dest)
}

pub fn install_tycho_tarball(
    prefix: &Path,
    node_bin: &Path,
    tarball_path: &Path,
) -> Result<PathBuf, String> {
    let tar = system_tar_path()?;
    let versions_dir = prefix.join("versions");
    ensure_owner_only_dir(&versions_dir)?;
    let nonce = random_hex(4)?;
    let stage_name = format!(".staging-{}-{nonce}", std::process::id());
    let stage_dir = versions_dir.join(&stage_name);
    let archive_name = format!("{stage_name}.tar.gz");
    let staged_archive = versions_dir.join(&archive_name);

    fs::create_dir_all(&stage_dir).map_err(|e| format!("创建临时解包目录失败: {e}"))?;
    fs::copy(tarball_path, &staged_archive).map_err(|e| format!("复制运行时包失败: {e}"))?;
    let cleanup = || {
        let _ = fs::remove_dir_all(&stage_dir);
        let _ = fs::remove_file(&staged_archive);
    };

    let list_out = hidden_command(tar.as_os_str())
        .current_dir(&versions_dir)
        .args(["-tzf", &archive_name])
        .stdin(Stdio::null())
        .output();
    let names = match list_out {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>(),
        _ => {
            cleanup();
            return Err("无法读取 Tycho 运行时发布包目录，可能已损坏".to_string());
        }
    };
    let verbose_out = hidden_command(tar.as_os_str())
        .current_dir(&versions_dir)
        .args(["-tzvf", &archive_name])
        .stdin(Stdio::null())
        .output();
    let verbose = match verbose_out {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>(),
        _ => {
            cleanup();
            return Err("无法核验 Tycho 运行时发布包条目类型".to_string());
        }
    };
    if let Err(err) = validate_tar_listing(&names, &verbose) {
        cleanup();
        return Err(err);
    }

    let unpack = hidden_command(tar.as_os_str())
        .current_dir(&versions_dir)
        .args(["-xzf", &archive_name, "-C", &stage_name])
        .stdin(Stdio::null())
        .output();
    if !matches!(unpack, Ok(ref out) if out.status.success()) {
        cleanup();
        return Err("解压 Tycho 运行时发布包失败".to_string());
    }

    let stage_entry = stage_dir.join("cli").join("main.ts");
    let stage_pkg = stage_dir.join("package.json");
    if !stage_entry.is_file() || !stage_pkg.is_file() {
        cleanup();
        return Err("下载的发布包结构无效，缺少 cli/main.ts 或 package.json".to_string());
    }
    let pkg_text = fs::read_to_string(&stage_pkg).map_err(|e| {
        cleanup();
        format!("读取发布包 package.json 失败: {e}")
    })?;
    let required = parse_required_node_from_package_json(&pkg_text).ok_or_else(|| {
        cleanup();
        "发布包 package.json 缺少有效的 engines.node 声明".to_string()
    })?;
    if !probe_node_version(node_bin).is_some_and(|v| v >= required) {
        cleanup();
        return Err(format!(
            "当前 Node 版本低于发布包要求的 {}.{}.{}",
            required.0, required.1, required.2
        ));
    }

    let install_out = hidden_command(node_bin.as_os_str())
        .arg(&stage_entry)
        .args(["install-self", "--prefix"])
        .arg(prefix)
        .arg("--node")
        .arg(node_bin)
        .env("TYCHO_NO_MODIFY_PATH", "1")
        .stdin(Stdio::null())
        .output();
    cleanup();
    match install_out {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            let err_text = String::from_utf8_lossy(&out.stderr);
            let out_text = String::from_utf8_lossy(&out.stdout);
            let detail = if !err_text.trim().is_empty() {
                err_text.trim().to_string()
            } else {
                out_text.trim().to_string()
            };
            return Err(format!("安装 Tycho 私有运行时失败：{detail}"));
        }
        Err(err) => return Err(format!("启动私有运行时安装器失败: {err}")),
    }

    installed_tycho_entry(prefix)
        .ok_or_else(|| "运行时安装已完成，但未找到可用的版本入口".to_string())
}

pub fn ensure_runtime_ready<F>(
    raw_origin: &str,
    bootstrap_ticket: Option<&str>,
    identity: &DeviceIdentity,
    prefix: &Path,
    app_version: &str,
    mut on_stage: F,
) -> Result<(PathBuf, PathBuf), HostApiError>
where
    F: FnMut(&str),
{
    on_stage("checking_runtime");
    // Fast path: reuse already installed private runtime + Node when both satisfy engines.node.
    if let Some(entry) = installed_tycho_entry(prefix) {
        if let Some(root) = entry.parent().and_then(Path::parent) {
            if let Ok(pkg_text) = fs::read_to_string(root.join("package.json")) {
                if let Some(req) = parse_required_node_from_package_json(&pkg_text) {
                    if let Some(node_bin) = resolve_existing_node(prefix, req) {
                        return Ok((node_bin, entry));
                    }
                }
            }
        }
    }

    let ticket = bootstrap_ticket
        .filter(|t| is_valid_hex(t, 64))
        .ok_or_else(|| HostApiError::local("缺少运行时下载凭证，请重新检测本机节点"))?;
    let info = fetch_runtime_info(raw_origin, ticket, identity, app_version)?;
    let min_node = parse_semver_triplet(&info.min_node)
        .ok_or_else(|| HostApiError::local(format!("主机声明的最低 Node 版本无效：{}", info.min_node)))?;

    let node_bin = if let Some(existing) = resolve_existing_node(prefix, min_node) {
        existing
    } else {
        on_stage("preparing_node");
        let sums_url = std::env::var("TYCHO_NODE_SUMS_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_NODE_SUMS_URL.to_string());
        let dist_url = std::env::var("TYCHO_NODE_DIST_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_NODE_DIST_URL.to_string());
        bootstrap_private_node(prefix, min_node, &sums_url, &dist_url, app_version)
            .map_err(HostApiError::local)?
    };

    if let Some(entry) = installed_tycho_entry(prefix) {
        return Ok((node_bin, entry));
    }

    on_stage("preparing_runtime");
    ensure_owner_only_dir(prefix).map_err(HostApiError::local)?;
    let nonce = random_hex(4).map_err(HostApiError::local)?;
    let tarball = prefix.join(format!(".runtime-{nonce}.tar.gz"));
    if let Some(pkg) = info.package {
        if let Err(err) =
            download_runtime_package(raw_origin, ticket, identity, &pkg.sha256, &tarball, app_version)
        {
            let _ = fs::remove_file(&tarball);
            return Err(err);
        }
    } else if let (Ok(custom_url), Ok(custom_sha)) = (
        std::env::var("TYCHO_RELEASE_URL"),
        std::env::var("TYCHO_RELEASE_SHA256"),
    ) {
        if let Err(err) = download_and_verify(custom_url.trim(), custom_sha.trim(), &tarball) {
            let _ = fs::remove_file(&tarball);
            return Err(HostApiError::local(err));
        }
    } else {
        let why = info
            .why
            .unwrap_or_else(|| "主机未提供内置运行时安装包".to_string());
        return Err(HostApiError::local(format!("无法自动准备 Tycho 本地运行时：{why}")));
    }

    let entry = install_tycho_tarball(prefix, &node_bin, &tarball).map_err(HostApiError::local);
    let _ = fs::remove_file(&tarball);
    Ok((node_bin, entry?))
}

/// Reuses or creates Desktop's isolated per-Host node identity directory under
/// `<baseDataDir>/desktop-nodes/<sha256(origin)>/nodes/<machineScope>/<nodeId>`.
/// Never touches standalone CLI nodes (`<baseDataDir>/nodes/*`) or any other Host's directory.
pub fn ensure_managed_node_identity(
    base_data_dir: &Path,
    raw_origin: &str,
) -> Result<(String, PathBuf, PathBuf), String> {
    let origin = canonical_origin(raw_origin)?;
    let managed_data_dir = desktop_node_data_dir(base_data_dir, &origin)?;
    let scope = machine_scope_dir(&managed_data_dir);
    if let Some(rec) = read_managed_node_record(base_data_dir, &origin) {
        if !rec.reuse_external {
            let dir = scope.join(&rec.node_id);
            if dir.join("id").is_file() && !dir.join("left").exists() {
                return Ok((rec.node_id, dir, managed_data_dir));
            }
        }
    }
    if let Ok(entries) = fs::read_dir(&scope) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() || dir.join("left").exists() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if is_valid_hex(&name, 32) && dir.join("id").is_file() {
                write_managed_node_record(base_data_dir, &origin, &name, false)?;
                return Ok((name, dir, managed_data_dir));
            }
        }
    }
    let node_id = random_hex(16)?;
    let dir = scope.join(&node_id);
    ensure_owner_only_dir(&dir)?;
    write_owner_only_atomic(&dir.join("id"), format!("{node_id}\n").as_bytes())?;
    write_managed_node_record(base_data_dir, &origin, &node_id, false)?;
    Ok((node_id, dir, managed_data_dir))
}

fn read_pending_join(identity_dir: &Path, origin: &str) -> Option<PendingJoinFile> {
    let bytes = fs::read(identity_dir.join("join.json")).ok()?;
    let parsed: PendingJoinFile = serde_json::from_slice(&bytes).ok()?;
    if parsed.origin != origin || parsed.secret.is_empty() {
        return None;
    }
    if now_epoch_ms().saturating_sub(parsed.at) > PENDING_JOIN_TTL_MS {
        return None;
    }
    Some(parsed)
}

fn write_pending_join(identity_dir: &Path, secret: &str, code: &str, origin: &str) -> Result<(), String> {
    let payload = PendingJoinFile {
        secret: secret.to_string(),
        code: code.to_string(),
        origin: origin.to_string(),
        at: now_epoch_ms(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|e| format!("序列化等待加入记录失败: {e}"))?;
    write_owner_only_atomic(&identity_dir.join("join.json"), &bytes)
}

/// Drives the existing `POST /api/node/join` admission flow without spawning a terminal window.
/// `join_secret` stays strictly on disk (owner-only) and in Rust memory — NEVER pushed to WebView.
pub fn perform_node_join<F>(
    raw_origin: &str,
    data_dir: &Path,
    device_label: &str,
    app_version: &str,
    cancel: &AtomicBool,
    poll_interval: Duration,
    mut on_pending: F,
) -> Result<NodeJoinOutcome, String>
where
    F: FnMut(String, String, Option<String>),
{
    let origin = canonical_origin(raw_origin)?;
    let (node_id, identity_dir, managed_data_dir) = ensure_managed_node_identity(data_dir, &origin)?;
    let machine_name = sanitize_device_label(device_label);
    let (platform, _arch) = current_platform_arch();
    let facts = serde_json::json!({
        "node_id": node_id,
        "name": machine_name,
        "platform": format!("{platform} tycho-desktop/{app_version}"),
        "hostname": current_device_label(),
    });
    let client = build_strict_host_client(30, app_version)?;
    let endpoint = format!("{origin}/api/node/join");

    let mut secret: Option<String> = read_pending_join(&identity_dir, &origin).map(|p| p.secret);
    let mut reported_code: Option<String> = None;

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(NodeJoinOutcome::Cancelled);
        }
        let body = match secret.as_deref() {
            Some(sec) => serde_json::json!({
                "protocol": NODE_PROTOCOL,
                "facts": facts,
                "claim": { "secret": sec },
            }),
            None => serde_json::json!({
                "protocol": NODE_PROTOCOL,
                "facts": facts,
            }),
        };
        let resp = client
            .post(&endpoint)
            .json(&body)
            .send()
            .map_err(|e| format!("请求加入主机失败: {e}"))?;
        let status = resp.status().as_u16();
        let text = resp.text().unwrap_or_default();
        if !(200..300).contains(&status) {
            let msg = serde_json::from_str::<NodeJoinResponse>(&text)
                .ok()
                .and_then(|r| r.error)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("节点加入请求被拒绝（HTTP {status}）"));
            return Err(msg);
        }
        let answer: NodeJoinResponse =
            serde_json::from_str(&text).map_err(|_| "解析节点加入响应失败".to_string())?;
        match answer.state.as_deref() {
            Some("approved") => {
                let token = answer
                    .token
                    .filter(|t| is_valid_hex(t, 64))
                    .ok_or_else(|| "主机返回的节点凭据无效".to_string())?;
                let machine_id = answer
                    .machine_id
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| machine_name.clone());
                write_owner_only_atomic(&identity_dir.join("token"), format!("{token}\n").as_bytes())?;
                write_owner_only_atomic(&identity_dir.join("host"), format!("{origin}\n").as_bytes())?;
                write_managed_node_record(data_dir, &origin, &node_id, false)?;
                let _ = fs::remove_file(identity_dir.join("join.json"));
                let _ = fs::remove_file(identity_dir.join("left"));
                return Ok(NodeJoinOutcome::Approved {
                    node_id,
                    token,
                    machine_id,
                    managed_data_dir,
                });
            }
            Some("rejected") => {
                let _ = fs::remove_file(identity_dir.join("join.json"));
                return Ok(NodeJoinOutcome::Rejected);
            }
            Some("missing") => {
                let _ = fs::remove_file(identity_dir.join("join.json"));
                return Err("放行请求已过期，请重新核对后再接入。".to_string());
            }
            Some("pending") => {
                if secret.is_none() {
                    if let (Some(sec), Some(code)) = (answer.secret.clone(), answer.code.clone()) {
                        write_pending_join(&identity_dir, &sec, &code, &origin)?;
                        secret = Some(sec);
                        reported_code = Some(code.clone());
                        on_pending(code, machine_name.clone(), answer.expires_at.clone());
                    }
                } else if let Some(code) = answer.code.clone() {
                    if reported_code.as_deref() != Some(code.as_str()) {
                        reported_code = Some(code.clone());
                        on_pending(code, machine_name.clone(), answer.expires_at.clone());
                    }
                }
                let step = Duration::from_millis(200);
                let mut slept = Duration::ZERO;
                while slept < poll_interval {
                    if cancel.load(Ordering::Relaxed) {
                        return Ok(NodeJoinOutcome::Cancelled);
                    }
                    let slice = (poll_interval - slept).min(step);
                    std::thread::sleep(slice);
                    slept += slice;
                }
            }
            other => {
                return Err(format!("主机返回了未知加入状态：{other:?}"));
            }
        }
    }
}

pub fn spawn_managed_node(
    node_bin: &Path,
    entry_ts: &Path,
    raw_origin: &str,
    data_dir: &Path,
    log_path: &Path,
) -> Result<Child, String> {
    let origin = canonical_origin(raw_origin)?;
    if let Some(parent) = log_path.parent() {
        ensure_owner_only_dir(parent)?;
    }
    hidden_command(node_bin.as_os_str())
        .arg(entry_ts)
        .args(["node", "run", "--to", &origin, "--data-dir"])
        .arg(data_dir)
        .arg("--log")
        .arg(log_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动本机执行客户端失败: {e}"))
}

fn write_stop_signal_for_dir(dir: &Path, managed_pid: Option<u32>) {
    if !dir.is_dir() || !dir.join("id").is_file() {
        return;
    }
    let lock_pid = fs::read_to_string(dir.join("client.lock"))
        .ok()
        .and_then(|s| serde_json::from_str::<LockPidFile>(&s).ok())
        .and_then(|f| f.pid);
    if let Some(pid) = lock_pid.or(managed_pid) {
        let _ = fs::write(dir.join("stop"), format!("{pid}\n"));
    }
}

/// Signals ONLY THIS Host's Desktop-managed resident client to exit its poll loop without killing
/// active Watch/Worker rounds (`docs/design/nodes.md §4.2`), and NEVER stops unrelated CLI nodes
/// or another Host's Desktop node.
pub fn request_managed_node_stop(base_data_dir: &Path, raw_origin: &str, managed_pid: Option<u32>) {
    let Ok(origin) = canonical_origin(raw_origin) else {
        return;
    };
    let Ok(managed_data_dir) = desktop_node_data_dir(base_data_dir, &origin) else {
        return;
    };
    let scope = machine_scope_dir(&managed_data_dir);
    if let Some(rec) = read_managed_node_record(base_data_dir, &origin) {
        if rec.reuse_external {
            return;
        }
        write_stop_signal_for_dir(&scope.join(&rec.node_id), managed_pid);
        return;
    }
    let Ok(entries) = fs::read_dir(&scope) else {
        return;
    };
    for entry in entries.flatten() {
        write_stop_signal_for_dir(&entry.path(), managed_pid);
    }
}

/// Clears ONLY THIS Host's Desktop-managed node token after explicit HTTP 401/403 token rejection.
/// Never touches external CLI nodes or another Host's node token.
pub fn clear_managed_node_token_on_auth_failure(base_data_dir: &Path, raw_origin: &str) {
    let Ok(origin) = canonical_origin(raw_origin) else {
        return;
    };
    let Some(rec) = read_managed_node_record(base_data_dir, &origin) else {
        return;
    };
    if rec.reuse_external {
        return;
    }
    let Ok(managed_data_dir) = desktop_node_data_dir(base_data_dir, &origin) else {
        return;
    };
    let token_path = machine_scope_dir(&managed_data_dir)
        .join(&rec.node_id)
        .join("token");
    let _ = fs::remove_file(token_path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::sha256_hex;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[cfg(unix)]
    #[test]
    fn unix_installer_node_is_found_before_path_and_legacy_layout_still_works() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("node");
        let installed = root.join("bin/node");
        let legacy = root.join("node");
        fs::create_dir_all(installed.parent().unwrap()).unwrap();
        for file in [&installed, &legacy] {
            fs::write(file, "#!/bin/sh\necho 24.12.0\n").unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let resolve = || resolve_existing_node(tmp.path(), (24, 3, 0));
        assert_eq!(resolve(), Some(installed.clone()));
        fs::write(installed, "#!/bin/sh\necho 18.0.0\n").unwrap();
        assert_eq!(resolve(), Some(legacy));
    }

    #[test]
    fn parse_required_node_reads_engines_node_single_source() {
        let pkg = r#"{"name":"tycho","engines":{"node":">=24.3.0"}}"#;
        assert_eq!(parse_required_node_from_package_json(pkg), Some((24, 3, 0)));
        assert_eq!(parse_semver_triplet("v24.22.3"), Some((24, 22, 3)));
        assert_eq!(
            parse_required_node_from_package_json(r#"{"engines":{"node":"24.3.0"}}"#),
            None
        );
    }

    #[test]
    fn validate_tar_listing_blocks_traversal_drive_letters_and_symlinks() {
        assert!(validate_tar_listing(
            &["package.json".into(), "cli/main.ts".into()],
            &[
                "-rw-r--r-- 0/0 100 2026-12-14 00:00 package.json".into(),
                "-rw-r--r-- 0/0 200 2026-12-14 00:00 cli/main.ts".into(),
            ]
        )
        .is_ok());
        assert!(validate_tar_listing(&["../evil".into()], &["-rw-r--r-- evil".into()]).is_err());
        assert!(validate_tar_listing(&["C:\\Windows\\x".into()], &["-rw-r--r-- x".into()]).is_err());
        assert!(validate_tar_listing(&["/etc/passwd".into()], &["-rw-r--r-- x".into()]).is_err());
        assert!(validate_tar_listing(
            &["link".into()],
            &["lrwxrwxrwx 0/0 0 link -> /etc/passwd".into()]
        )
        .is_err());
    }

    #[test]
    fn select_node_shasum_entry_picks_platform_archive() {
        let sha_win = "a".repeat(64);
        let sha_mac = "b".repeat(64);
        let sha_lin = "c".repeat(64);
        let text = format!(
            "{sha_win}  node-v24.10.0-win-x64.zip\n\
             {sha_mac}  node-v24.10.0-darwin-arm64.tar.gz\n\
             {sha_lin}  node-v24.10.0-linux-x64.tar.xz\n"
        );
        assert_eq!(
            select_node_shasum_entry(&text, "win32", "x64"),
            Some((sha_win, "node-v24.10.0-win-x64.zip".to_string()))
        );
        assert_eq!(
            select_node_shasum_entry(&text, "darwin", "arm64"),
            Some((sha_mac, "node-v24.10.0-darwin-arm64.tar.gz".to_string()))
        );
        assert_eq!(
            select_node_shasum_entry(&text, "linux", "x64"),
            Some((sha_lin, "node-v24.10.0-linux-x64.tar.xz".to_string()))
        );
    }

    fn spawn_sequence_server(responses: Vec<(String, Vec<u8>)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut bodies = Vec::new();
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                let _ = reader.read_line(&mut line);
                let mut content_len = 0usize;
                loop {
                    line.clear();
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
                let mut buf = vec![0u8; content_len];
                if content_len > 0 {
                    let _ = reader.read_exact(&mut buf);
                }
                bodies.push(String::from_utf8_lossy(&buf).to_string());
                let header = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
            bodies
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn perform_node_join_pending_then_approved_persists_token_and_clears_join_json() {
        let data = tempfile::tempdir().unwrap();
        let join_secret = "9".repeat(64);
        let node_token = "e".repeat(64);
        let (origin, server) = spawn_sequence_server(vec![
            (
                "201 Created".into(),
                serde_json::to_vec(&serde_json::json!({
                    "state": "pending",
                    "code": "482910",
                    "secret": join_secret,
                    "expires_at": "2099-01-01T00:00:00Z"
                }))
                .unwrap(),
            ),
            (
                "200 OK".into(),
                serde_json::to_vec(&serde_json::json!({
                    "state": "approved",
                    "token": node_token,
                    "machine_id": "win-office"
                }))
                .unwrap(),
            ),
        ]);
        let cancel = AtomicBool::new(false);
        let seen_codes = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen_codes.clone();
        let outcome = perform_node_join(
            &origin,
            data.path(),
            "WIN-OFFICE",
            "0.2.6",
            &cancel,
            Duration::from_millis(20),
            move |code, _name, _exp| {
                seen_clone.lock().unwrap().push(code);
            },
        )
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(seen_codes.lock().unwrap().as_slice(), &["482910".to_string()]);
        assert_eq!(requests.len(), 2);
        assert!(requests[1].contains(&join_secret));
        match outcome {
            NodeJoinOutcome::Approved {
                node_id,
                token,
                machine_id,
                managed_data_dir,
            } => {
                assert_eq!(token, node_token);
                assert_eq!(machine_id, "win-office");
                let dir = machine_scope_dir(&managed_data_dir).join(&node_id);
                assert_eq!(fs::read_to_string(dir.join("token")).unwrap().trim(), node_token);
                assert_eq!(fs::read_to_string(dir.join("host")).unwrap().trim(), origin);
                assert!(!dir.join("join.json").exists());
                // Must live under isolated desktop-nodes/<hostHash>, NOT pollute standalone CLI nodes/.
                assert!(!machine_scope_dir(data.path()).join(&node_id).exists());
            }
            other => panic!("expected Approved, got {other:?}"),
        }
    }

    #[test]
    fn expired_claim_never_creates_another_request() {
        let data = tempfile::tempdir().unwrap();
        let (origin, server) = spawn_sequence_server(vec![
            ("200 OK".into(), br#"{"state":"missing"}"#.to_vec()),
        ]);
        let (_, dir, _) = ensure_managed_node_identity(data.path(), &origin).unwrap();
        write_pending_join(&dir, &"8".repeat(64), "111222", &origin).unwrap();
        let outcome = perform_node_join(&origin, data.path(), "test", "0.2.7",
            &AtomicBool::new(false), Duration::ZERO, |_, _, _| {});
        assert_eq!(server.join().unwrap().len(), 1);
        assert!(outcome.unwrap_err().contains("过期"));
    }

    #[test]
    fn perform_node_join_rejected_clears_pending_and_writes_no_token() {
        let data = tempfile::tempdir().unwrap();
        let join_secret = "8".repeat(64);
        let (origin, server) = spawn_sequence_server(vec![
            (
                "201 Created".into(),
                serde_json::to_vec(&serde_json::json!({
                    "state": "pending",
                    "code": "111222",
                    "secret": join_secret,
                    "expires_at": "2099-01-01T00:00:00Z"
                }))
                .unwrap(),
            ),
            (
                "200 OK".into(),
                serde_json::to_vec(&serde_json::json!({ "state": "rejected" })).unwrap(),
            ),
        ]);
        let cancel = AtomicBool::new(false);
        let outcome = perform_node_join(
            &origin,
            data.path(),
            "WIN-OFFICE",
            "0.2.6",
            &cancel,
            Duration::from_millis(20),
            |_code, _name, _exp| {},
        )
        .unwrap();
        let _ = server.join().unwrap();
        assert_eq!(outcome, NodeJoinOutcome::Rejected);
        let (_id, dir, _managed_data_dir) = ensure_managed_node_identity(data.path(), &origin).unwrap();
        assert!(!dir.join("token").exists());
        assert!(!dir.join("join.json").exists());
    }

    #[test]
    fn cross_host_and_cli_node_isolation_never_overwrites_or_stops_unrelated_nodes() {
        let base = tempfile::tempdir().unwrap();

        // 1. Existing standalone CLI node registered against Host A.
        let cli_node_id = "11111111111111111111111111111111";
        let cli_token = "c".repeat(64);
        let cli_dir = machine_scope_dir(base.path()).join(cli_node_id);
        fs::create_dir_all(&cli_dir).unwrap();
        fs::write(cli_dir.join("id"), format!("{cli_node_id}\n")).unwrap();
        fs::write(cli_dir.join("token"), format!("{cli_token}\n")).unwrap();
        fs::write(cli_dir.join("client.lock"), r#"{"pid":4242}"#).unwrap();

        // 2. Join Desktop managed node against Host A and Host B.
        let token_a = "a".repeat(64);
        let token_b = "b".repeat(64);
        let (host_a, srv_a) = spawn_sequence_server(vec![(
            "200 OK".into(),
            serde_json::to_vec(&serde_json::json!({
                "state": "approved",
                "token": token_a,
                "machine_id": "desk-a"
            }))
            .unwrap(),
        )]);
        fs::write(cli_dir.join("host"), format!("{host_a}\n")).unwrap();

        let (host_b, srv_b) = spawn_sequence_server(vec![(
            "200 OK".into(),
            serde_json::to_vec(&serde_json::json!({
                "state": "approved",
                "token": token_b,
                "machine_id": "desk-b"
            }))
            .unwrap(),
        )]);

        let cancel = AtomicBool::new(false);
        let out_a = perform_node_join(
            &host_a,
            base.path(),
            "DESK-A",
            "0.2.6",
            &cancel,
            Duration::from_millis(10),
            |_, _, _| {},
        )
        .unwrap();
        let _ = srv_a.join().unwrap();
        let out_b = perform_node_join(
            &host_b,
            base.path(),
            "DESK-B",
            "0.2.6",
            &cancel,
            Duration::from_millis(10),
            |_, _, _| {},
        )
        .unwrap();
        let _ = srv_b.join().unwrap();

        let (dir_a, dir_b) = match (out_a, out_b) {
            (
                NodeJoinOutcome::Approved {
                    node_id: id_a,
                    managed_data_dir: md_a,
                    ..
                },
                NodeJoinOutcome::Approved {
                    node_id: id_b,
                    managed_data_dir: md_b,
                    ..
                },
            ) => {
                assert_ne!(id_a, cli_node_id);
                assert_ne!(id_b, cli_node_id);
                assert_ne!(md_a, md_b);
                (
                    machine_scope_dir(&md_a).join(&id_a),
                    machine_scope_dir(&md_b).join(&id_b),
                )
            }
            other => panic!("expected both Approved, got {other:?}"),
        };

        // External CLI node credentials MUST remain completely untouched.
        assert_eq!(fs::read_to_string(cli_dir.join("token")).unwrap().trim(), cli_token);
        assert_eq!(fs::read_to_string(cli_dir.join("host")).unwrap().trim(), host_a);

        // 3. Stopping Host B's managed node MUST NOT write `stop` to Host A or external CLI node.
        request_managed_node_stop(base.path(), &host_b, Some(7777));
        assert!(dir_b.join("stop").exists());
        assert!(!dir_a.join("stop").exists());
        assert!(!cli_dir.join("stop").exists());

        // 4. Clearing Host B's token on auth failure MUST NOT touch Host A or external CLI token.
        clear_managed_node_token_on_auth_failure(base.path(), &host_b);
        assert!(!dir_b.join("token").exists());
        assert_eq!(fs::read_to_string(dir_a.join("token")).unwrap().trim(), token_a);
        assert_eq!(fs::read_to_string(cli_dir.join("token")).unwrap().trim(), cli_token);

        // 5. When Host A is configured as `reuse_external`, stop & token-clear MUST NOT touch CLI node.
        write_managed_node_record(base.path(), &host_a, cli_node_id, true).unwrap();
        request_managed_node_stop(base.path(), &host_a, Some(8888));
        clear_managed_node_token_on_auth_failure(base.path(), &host_a);
        assert!(!cli_dir.join("stop").exists());
        assert_eq!(fs::read_to_string(cli_dir.join("token")).unwrap().trim(), cli_token);
    }

    #[test]
    fn bootstrap_private_node_rejects_tampered_sha256_before_unpacking() {
        let prefix = tempfile::tempdir().unwrap();
        let (platform, arch) = current_platform_arch();
        let suffix = match (platform, arch) {
            ("win32", "x64") => "node-v24.99.0-win-x64.zip",
            ("win32", "arm64") => "node-v24.99.0-win-arm64.zip",
            ("darwin", "arm64") => "node-v24.99.0-darwin-arm64.tar.gz",
            ("darwin", "x64") => "node-v24.99.0-darwin-x64.tar.gz",
            ("linux", "x64") => "node-v24.99.0-linux-x64.tar.xz",
            ("linux", "arm64") => "node-v24.99.0-linux-arm64.tar.xz",
            _ => return,
        };
        let expected_sha = sha256_hex(b"legitimate-node-bytes");
        let sums = format!("{expected_sha}  {suffix}\n");
        let (origin, server) = spawn_sequence_server(vec![
            ("200 OK".into(), sums.into_bytes()),
            ("200 OK".into(), b"tampered-node-bytes".to_vec()),
        ]);
        let res = bootstrap_private_node(
            prefix.path(),
            (24, 3, 0),
            &format!("{origin}/SHASUMS256.txt"),
            &origin,
            "0.2.6",
        );
        let _ = server.join().unwrap();
        assert!(res.is_err());
        assert!(!prefix.path().join("node").join(node_binary_name()).exists());
    }
}
