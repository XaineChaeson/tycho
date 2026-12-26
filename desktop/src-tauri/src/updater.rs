use reqwest::blocking::Client;
use reqwest::redirect::Policy as RedirectPolicy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_GITHUB_REPO: &str = "XaineChaeson/tycho";
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const GITHUB_RELEASES_PER_PAGE: usize = 50;
const GITHUB_RELEASES_MAX_PAGES: usize = 3;
const ENV_UPDATE_WAIT_PID: &str = "TYCHO_DESKTOP_UPDATE_WAIT_PID";
const ENV_UPDATE_CLEANUP_OLD: &str = "TYCHO_DESKTOP_UPDATE_CLEANUP_OLD";
const ENV_UPDATED_FROM: &str = "TYCHO_DESKTOP_UPDATED_FROM";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopUpdateInfo {
    pub version: String,
    pub download_url: String,
    pub sha256: String,
    pub filename: String,
    pub source: String,
    pub installer_url: Option<String>,
    pub installer_sha256: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct HostArtifact {
    pub filename: String,
    pub sha256: String,
    pub url: String,
    #[serde(default)]
    pub installer_url: Option<String>,
    #[serde(default)]
    pub installer_sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct HostLatestManifest {
    pub version: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub artifact: Option<HostArtifact>,
    #[serde(default)]
    pub platforms: HashMap<String, HostArtifact>,
}

#[derive(Debug, Deserialize)]
pub struct GithubAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Deserialize)]
pub struct GithubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub assets: Vec<GithubAsset>,
}

pub fn platform_query_parts() -> (&'static str, &'static str, &'static str) {
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        ("windows", "arm64", "windows-arm64")
    }
    #[cfg(all(target_os = "windows", not(target_arch = "aarch64")))]
    {
        ("windows", "x64", "windows-x64")
    }
    #[cfg(target_os = "macos")]
    {
        ("macos", "universal", "macos-universal")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        ("linux", "aarch64", "linux-aarch64")
    }
    #[cfg(all(target_os = "linux", not(target_arch = "aarch64")))]
    {
        ("linux", "x86_64", "linux-x86_64")
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        ("unknown", "unknown", "unknown")
    }
}

pub fn github_repo_slug() -> String {
    if let Ok(custom) = std::env::var("TYCHO_GITHUB_REPO") {
        let trimmed = custom.trim().trim_matches('/');
        if is_valid_github_slug(trimmed) {
            return trimmed.to_string();
        }
    }
    if let Some(slug) = env!("CARGO_PKG_REPOSITORY")
        .strip_prefix("https://github.com/")
        .map(|s| s.trim_end_matches(".git").trim_matches('/'))
        .filter(|s| is_valid_github_slug(s))
    {
        return slug.to_string();
    }
    DEFAULT_GITHUB_REPO.to_string()
}

fn is_valid_github_slug(slug: &str) -> bool {
    let mut parts = slug.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let ok = |p: &str| {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    ok(owner) && ok(repo)
}

pub fn is_valid_sha256(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_safe_artifact_filename(name: &str) -> bool {
    if name.is_empty() || name.len() > 160 || name.contains("..") {
        return false;
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".exe")
        || lower.ends_with(".dmg")
        || lower.ends_with(".appimage")
        || lower.ends_with(".deb")
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw
        .trim()
        .strip_prefix("app-v")
        .or_else(|| raw.trim().strip_prefix('v'))
        .unwrap_or(raw.trim());
    if trimmed.is_empty()
        || trimmed.len() > 64
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
    {
        return None;
    }
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn is_newer_version(candidate: &str, current: &str) -> bool {
    matches!((parse_semver(candidate), parse_semver(current)), (Some(c), Some(cur)) if c > cur)
}

pub fn parse_sha256sums(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let mut iter = line.trim().split_whitespace();
        let (Some(hash), Some(name_raw)) = (iter.next(), iter.next()) else {
            continue;
        };
        if !is_valid_sha256(hash) {
            continue;
        }
        let name = name_raw.trim_start_matches('*');
        if !name.is_empty() {
            map.insert(name.to_string(), hash.to_ascii_lowercase());
        }
    }
    map
}

fn resolve_same_origin_url(base: &str, path_or_url: &str) -> Option<String> {
    let base_url = Url::parse(base).ok()?;
    if !matches!(base_url.scheme(), "http" | "https") {
        return None;
    }
    let trimmed = path_or_url.trim();
    if trimmed.is_empty() || trimmed.starts_with("//") {
        return None;
    }
    let resolved = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Url::parse(trimmed).ok()?
    } else {
        base_url.join(trimmed).ok()?
    };
    if !matches!(resolved.scheme(), "http" | "https")
        || resolved.origin() != base_url.origin()
        || !resolved.username().is_empty()
        || resolved.password().is_some()
    {
        return None;
    }
    Some(resolved.to_string())
}

pub fn resolve_host_update(
    manifest: &HostLatestManifest,
    current_version: &str,
    server_url: &str,
    platform_key: &str,
) -> Option<DesktopUpdateInfo> {
    let version = manifest.version.as_deref()?.trim();
    if !is_newer_version(version, current_version) {
        return None;
    }
    let artifact = manifest
        .artifact
        .as_ref()
        .or_else(|| manifest.platforms.get(platform_key))?;
    if !is_safe_artifact_filename(&artifact.filename) || !is_valid_sha256(&artifact.sha256) {
        return None;
    }
    let download_url = resolve_same_origin_url(server_url, &artifact.url)?;
    let (installer_url, installer_sha256) = match (
        artifact.installer_url.as_deref(),
        artifact.installer_sha256.as_deref(),
    ) {
        (Some(raw_url), Some(raw_sha)) if is_valid_sha256(raw_sha) => {
            resolve_same_origin_url(server_url, raw_url)
                .map(|u| (Some(u), Some(raw_sha.to_ascii_lowercase())))
                .unwrap_or((None, None))
        }
        _ => (None, None),
    };
    Some(DesktopUpdateInfo {
        version: version.to_string(),
        download_url,
        sha256: artifact.sha256.to_ascii_lowercase(),
        filename: artifact.filename.clone(),
        source: "host".to_string(),
        installer_url,
        installer_sha256,
        notes: manifest.notes.clone(),
    })
}

fn platform_asset_suffixes(platform_key: &str) -> Option<(&'static str, Option<&'static str>)> {
    match platform_key {
        "windows-x64" => Some(("windows-x64-portable.exe", Some("windows-x64-setup.exe"))),
        "windows-arm64" => Some(("windows-arm64-portable.exe", Some("windows-arm64-setup.exe"))),
        "macos-universal" => Some(("macos-universal.dmg", None)),
        "linux-x86_64" => Some(("linux-x86_64.AppImage", None)),
        "linux-aarch64" => Some(("linux-aarch64.AppImage", None)),
        _ => None,
    }
}

fn extract_desktop_asset_version(asset_name: &str, suffix: &str) -> Option<String> {
    let ver = asset_name
        .strip_prefix("Tycho-")?
        .strip_suffix(&format!("-{suffix}"))?;
    parse_semver(ver)?;
    Some(ver.to_string())
}

pub fn resolve_github_update<F>(
    releases: &[GithubRelease],
    current_version: &str,
    platform_key: &str,
    fetch_sums: F,
) -> Option<DesktopUpdateInfo>
where
    F: Fn(&str) -> Option<String>,
{
    let (primary_suffix, installer_suffix) = platform_asset_suffixes(platform_key)?;
    let mut best: Option<(&GithubRelease, String, bool, Option<&str>)> = None;

    for rel in releases {
        if rel.draft || rel.prerelease {
            continue;
        }
        let server_ver = rel.tag_name.strip_prefix('v');
        let legacy_ver = rel.tag_name.strip_prefix("app-v");
        if server_ver.is_none() && legacy_ver.is_none() {
            continue;
        }
        let Some(primary) = rel
            .assets
            .iter()
            .find(|a| a.name.ends_with(primary_suffix) && is_safe_artifact_filename(&a.name))
        else {
            continue;
        };
        let Some(ver) = extract_desktop_asset_version(&primary.name, primary_suffix)
            .or_else(|| legacy_ver.map(str::to_string))
        else {
            continue;
        };
        if !is_newer_version(&ver, current_version) {
            continue;
        }
        let is_unified = server_ver.is_some();
        let better = match best.as_ref() {
            None => true,
            Some((_, best_ver, best_unified, best_server_ver)) => {
                is_newer_version(&ver, best_ver)
                    || (parse_semver(&ver) == parse_semver(best_ver)
                        && (if is_unified != *best_unified {
                            is_unified
                        } else {
                            matches!((server_ver, *best_server_ver), (Some(sv), Some(bsv)) if is_newer_version(sv, bsv))
                        }))
            }
        };
        if better {
            best = Some((rel, ver, is_unified, server_ver));
        }
    }

    let (release, version, _, _) = best?;
    let sums_asset = release.assets.iter().find(|a| {
        a.name.eq_ignore_ascii_case("SHA256SUMS.txt")
            || a.name.eq_ignore_ascii_case("SHA256SUMS")
    })?;
    let sums = parse_sha256sums(&fetch_sums(&sums_asset.browser_download_url)?);
    let primary = release
        .assets
        .iter()
        .find(|a| a.name.ends_with(primary_suffix) && is_safe_artifact_filename(&a.name))?;
    let sha256 = sums.get(&primary.name)?.clone();
    let installer = installer_suffix.and_then(|suf| {
        let asset = release
            .assets
            .iter()
            .find(|a| a.name.ends_with(suf) && is_safe_artifact_filename(&a.name))?;
        Some((asset.browser_download_url.clone(), sums.get(&asset.name)?.clone()))
    });

    Some(DesktopUpdateInfo {
        version,
        download_url: primary.browser_download_url.clone(),
        sha256,
        filename: primary.name.clone(),
        source: "github".to_string(),
        installer_url: installer.as_ref().map(|(u, _)| u.clone()),
        installer_sha256: installer.map(|(_, h)| h),
        notes: release.body.clone(),
    })
}

fn build_http_client(timeout_secs: u64) -> Result<Client, String> {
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
        .user_agent(format!("tycho-desktop/{CURRENT_VERSION}"))
        .build()
        .map_err(|err| format!("创建网络客户端失败: {err}"))
}

pub fn check_for_update(server_url: Option<&str>) -> Result<Option<DesktopUpdateInfo>, String> {
    let (os, arch, platform_key) = platform_query_parts();
    let client = build_http_client(12)?;
    let mut host_checked_ok = false;

    if let Some(base) = server_url {
        let trimmed = base.trim_end_matches('/');
        let endpoint = format!("{trimmed}/api/desktop/latest?platform={os}&arch={arch}");
        if let Ok(resp) = client.get(&endpoint).send() {
            if resp.status().is_success() {
                if let Ok(manifest) = resp.json::<HostLatestManifest>() {
                    if manifest.version.is_some() {
                        host_checked_ok = true;
                    }
                    if let Some(info) =
                        resolve_host_update(&manifest, CURRENT_VERSION, trimmed, platform_key)
                    {
                        return Ok(Some(info));
                    }
                }
            }
        }
    }

    let slug = github_repo_slug();
    let mut all_releases = Vec::new();
    for page in 1..=GITHUB_RELEASES_MAX_PAGES {
        let url = format!(
            "https://api.github.com/repos/{slug}/releases?per_page={GITHUB_RELEASES_PER_PAGE}&page={page}"
        );
        let resp = match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
        {
            Ok(r) => r,
            Err(err) => {
                return if host_checked_ok {
                    Ok(None)
                } else {
                    Err(format!("检查 GitHub 发布失败: {err}"))
                };
            }
        };
        if !resp.status().is_success() {
            return if host_checked_ok {
                Ok(None)
            } else {
                Err(format!("检查 GitHub 发布失败（HTTP {}）", resp.status().as_u16()))
            };
        }
        let page_items: Vec<GithubRelease> = resp
            .json()
            .map_err(|err| format!("解析发布信息失败: {err}"))?;
        let count = page_items.len();
        let primary_suffix = platform_asset_suffixes(platform_key).map(|(p, _)| p);
        let found = page_items.iter().any(|r| {
            !r.draft
                && !r.prerelease
                && (r.tag_name.starts_with("app-v")
                    || primary_suffix.is_some_and(|suf| {
                        r.tag_name.starts_with('v')
                            && r.assets.iter().any(|a| a.name.ends_with(suf))
                    }))
        });
        all_releases.extend(page_items);
        if found || count < GITHUB_RELEASES_PER_PAGE {
            break;
        }
    }

    Ok(resolve_github_update(
        &all_releases,
        CURRENT_VERSION,
        platform_key,
        |url| {
            client
                .get(url)
                .send()
                .ok()
                .filter(|r| r.status().is_success())
                .and_then(|r| r.text().ok())
        },
    ))
}

pub fn download_and_verify(url: &str, expected_sha256: &str, dest: &Path) -> Result<(), String> {
    if !is_valid_sha256(expected_sha256.trim()) {
        return Err("更新包校验和格式无效".to_string());
    }
    let client = build_http_client(180)?;
    let mut resp = client
        .get(url)
        .send()
        .map_err(|err| format!("下载更新包失败: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载更新包失败（HTTP {}）", resp.status().as_u16()));
    }
    if resp.content_length().is_some_and(|len| len > MAX_DOWNLOAD_BYTES) {
        return Err("更新包体积超出安全上限，已中止下载".to_string());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建临时目录失败: {err}"))?;
    }
    let mut file = File::create(dest).map_err(|err| format!("写入更新包失败: {err}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|err| format!("读取更新包流失败: {err}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_DOWNLOAD_BYTES {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err("更新包体积超出安全上限，已中止下载".to_string());
        }
        file.write_all(&buf[..n])
            .map_err(|err| format!("保存更新包失败: {err}"))?;
        hasher.update(&buf[..n]);
    }
    file.flush().map_err(|err| format!("刷新更新包失败: {err}"))?;
    drop(file);

    let actual = crate::identity::encode_hex(&hasher.finalize());
    if !actual.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = fs::remove_file(dest);
        return Err(format!(
            "更新包 SHA-256 校验失败（期望 {}，实际 {}）",
            expected_sha256.trim(),
            actual
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn unique_nonce() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos:x}", std::process::id())
}

#[cfg(target_os = "windows")]
fn wait_for_pid_exit(pid: u32, timeout_ms: u32) {
    type Handle = *mut core::ffi::c_void;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
        fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
        fn CloseHandle(handle: Handle) -> i32;
    }
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if !handle.is_null() {
            let _ = WaitForSingleObject(handle, timeout_ms);
            let _ = CloseHandle(handle);
        }
    }
    std::thread::sleep(Duration::from_millis(150));
}

#[cfg(unix)]
fn wait_for_pid_exit(pid: u32, timeout_ms: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms as u64);
    while std::time::Instant::now() < deadline {
        if unsafe { kill(pid as i32, 0) } != 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    std::thread::sleep(Duration::from_millis(150));
}

fn remove_file_with_retry(path: &Path, attempts: usize, delay: Duration) {
    for _ in 0..attempts {
        if !path.exists() || fs::remove_file(path).is_ok() {
            return;
        }
        std::thread::sleep(delay);
    }
}

pub fn sweep_stale_update_artifacts(current_exe: &Path) {
    let (Some(exe_dir), Some(exe_name)) = (
        current_exe.parent(),
        current_exe.file_name().and_then(|s| s.to_str()),
    ) else {
        return;
    };
    let Ok(entries) = fs::read_dir(exe_dir) else {
        return;
    };
    let prefix = format!("{exe_name}.");
    for entry in entries.flatten() {
        let path = entry.path();
        if path == current_exe {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with(&prefix) && (name.ends_with(".old") || name.ends_with(".new")) {
            let _ = fs::remove_file(&path);
        } else if name.starts_with(".tycho-update-") && path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

pub fn prepare_startup_after_update() -> Option<String> {
    let wait_pid = std::env::var(ENV_UPDATE_WAIT_PID)
        .ok()
        .and_then(|raw| raw.trim().parse::<u32>().ok());
    let cleanup_old = std::env::var_os(ENV_UPDATE_CLEANUP_OLD).map(PathBuf::from);
    let updated_from = std::env::var(ENV_UPDATED_FROM)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    std::env::remove_var(ENV_UPDATE_WAIT_PID);
    std::env::remove_var(ENV_UPDATE_CLEANUP_OLD);
    std::env::remove_var(ENV_UPDATED_FROM);

    if let Some(pid) = wait_pid.filter(|&p| p > 0 && p != std::process::id()) {
        wait_for_pid_exit(pid, 15_000);
    }
    if let Some(old_path) = cleanup_old {
        remove_file_with_retry(&old_path, 25, Duration::from_millis(150));
    }
    if let Ok(current_exe) = std::env::current_exe() {
        sweep_stale_update_artifacts(&current_exe);
    }
    updated_from
}

#[cfg(target_os = "windows")]
fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".tycho-update-probe-{}", unique_nonce()));
    if File::create(&probe).is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

#[cfg(target_os = "windows")]
fn rename_with_retry(from: &Path, to: &Path, attempts: usize, delay: Duration) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..attempts {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt + 1 < attempts {
                    std::thread::sleep(delay);
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

#[cfg(target_os = "windows")]
fn swap_and_relaunch_windows(
    current_exe: &Path,
    staged: &Path,
    nonce: &str,
    extra_args: &[&str],
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "无法解析程序所在目录".to_string())?;
    let exe_name = current_exe
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("tycho-desktop.exe");
    let backup = exe_dir.join(format!("{exe_name}.{nonce}.old"));

    rename_with_retry(current_exe, &backup, 4, Duration::from_millis(150))
        .map_err(|err| format!("备份旧版程序失败: {err}"))?;
    if let Err(err) = rename_with_retry(staged, current_exe, 4, Duration::from_millis(150)) {
        let _ = rename_with_retry(&backup, current_exe, 4, Duration::from_millis(150));
        let _ = fs::remove_file(staged);
        return Err(format!("替换新版程序失败，已自动回滚: {err}"));
    }

    let mut cmd = Command::new(current_exe);
    if !extra_args.is_empty() {
        cmd.args(extra_args);
    }
    cmd.env(ENV_UPDATE_WAIT_PID, std::process::id().to_string())
        .env(ENV_UPDATE_CLEANUP_OLD, &backup)
        .env(ENV_UPDATED_FROM, CURRENT_VERSION)
        .creation_flags(CREATE_NEW_PROCESS_GROUP);

    if let Err(err) = cmd.spawn() {
        let _ = fs::rename(current_exe, staged);
        let _ = fs::rename(&backup, current_exe);
        let _ = fs::remove_file(staged);
        return Err(format!("启动新版程序失败，已自动回滚: {err}"));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn apply_update_and_prepare_exit(info: &DesktopUpdateInfo) -> Result<bool, String> {
    let current_exe =
        std::env::current_exe().map_err(|err| format!("无法定位当前程序路径: {err}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "无法解析程序所在目录".to_string())?;
    let exe_name = current_exe
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("tycho-desktop.exe");
    let nonce = unique_nonce();

    if is_dir_writable(exe_dir) {
        let staged = exe_dir.join(format!("{exe_name}.{nonce}.new"));
        download_and_verify(&info.download_url, &info.sha256, &staged)?;
        swap_and_relaunch_windows(&current_exe, &staged, &nonce, &[])?;
        return Ok(true);
    }
    if let (Some(inst_url), Some(inst_sha)) = (&info.installer_url, &info.installer_sha256) {
        let installer_path = std::env::temp_dir()
            .join(format!("tycho-update-{nonce}"))
            .join("tycho-setup.exe");
        download_and_verify(inst_url, inst_sha, &installer_path)?;
        Command::new(&installer_path)
            .arg("/S")
            .spawn()
            .map_err(|err| format!("启动静默安装程序失败: {err}"))?;
        return Ok(true);
    }
    Err(format!(
        "当前安装目录不可写（{}），请手动下载新版覆盖安装",
        exe_dir.display()
    ))
}

#[cfg(target_os = "linux")]
pub fn acknowledge_appimage_start() -> std::io::Result<()> {
    if let Some(path) = std::env::var_os("TYCHO_DESKTOP_HEALTH_FILE") {
        std::env::remove_var("TYCHO_DESKTOP_HEALTH_FILE");
        File::create_new(path)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn launch_appimage_monitor(
    target: &Path,
    stage: tempfile::TempDir,
    old_pid: u32,
    ticks: u32,
) -> Result<std::process::Child, String> {
    use std::os::unix::fs::PermissionsExt;
    let staged = stage.path().join("candidate");
    let previous = stage.path().join("previous");
    let io = |e: std::io::Error| format!("准备 AppImage 回滚副本失败：{e}");
    fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).map_err(io)?;
    fs::hard_link(target, &previous).map_err(io)?;
    fs::hard_link(&staged, stage.path().join("installed")).map_err(io)?;
    fs::rename(&staged, target).map_err(io)?;
    let dir = stage.keep();
    match Command::new("/bin/sh")
        .args(["-c", include_str!("appimage-monitor.sh"), "tycho-appimage"])
        .arg(target)
        .arg(&dir)
        .arg(old_pid.to_string())
        .arg(ticks.to_string())
        .arg(CURRENT_VERSION)
        .spawn()
    {
        Ok(child) => Ok(child),
        Err(err) => {
            let _ = fs::rename(&previous, target);
            let _ = fs::remove_dir_all(dir);
            Err(format!("启动更新监控失败，已自动回滚：{err}"))
        }
    }
}

#[cfg(target_os = "linux")]
pub fn apply_update_and_prepare_exit(info: &DesktopUpdateInfo) -> Result<bool, String> {
    let target = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .ok_or_else(|| "当前不是 AppImage 运行模式，请通过包管理器升级".to_string())?;
    let parent = target
        .parent()
        .ok_or_else(|| "无法解析 AppImage 目录".to_string())?;
    let stage = tempfile::Builder::new()
        .prefix(".tycho-appimage-")
        .tempdir_in(parent)
        .map_err(|e| format!("无法创建更新目录：{e}"))?;
    download_and_verify(&info.download_url, &info.sha256, &stage.path().join("candidate"))?;
    launch_appimage_monitor(&target, stage, std::process::id(), 600)?;
    Ok(true)
}

#[cfg(target_os = "macos")]
pub fn apply_update_and_prepare_exit(info: &DesktopUpdateInfo) -> Result<bool, String> {
    let dest = std::env::temp_dir()
        .join(format!("tycho-update-{}", unique_nonce()))
        .join("Tycho-update.dmg");
    download_and_verify(&info.download_url, &info.sha256, &dest)?;
    let opened = Command::new("open")
        .arg(&dest)
        .status()
        .map_err(|err| format!("打开更新镜像失败: {err}"))?;
    if !opened.success() {
        return Err(format!("打开更新镜像失败：{opened}"));
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_and_filename_validation_block_traversal() {
        assert!(is_newer_version("3.0.1", "3.0.0"));
        assert!(is_newer_version("v3.1.0", "3.0.9"));
        assert!(!is_newer_version("3.0.0", "3.0.0"));
        assert!(!is_newer_version("3.0.1-../../evil", "3.0.0"));
        assert!(is_safe_artifact_filename("Tycho-3.0.1-windows-x64-portable.exe"));
        assert!(!is_safe_artifact_filename("../evil.exe"));
        assert!(!is_safe_artifact_filename("evil.sh"));
    }

    #[test]
    fn host_and_github_update_resolvers_enforce_origin_and_sha256() {
        let h1 = "a".repeat(64);
        let mut platforms = HashMap::new();
        platforms.insert(
            "windows-x64".to_string(),
            HostArtifact {
                filename: "Tycho-3.0.2-windows-x64-portable.exe".to_string(),
                sha256: h1.clone(),
                url: "/api/desktop/download/Tycho-3.0.2-windows-x64-portable.exe".to_string(),
                installer_url: None,
                installer_sha256: None,
            },
        );
        let manifest = HostLatestManifest {
            version: Some("3.0.2".to_string()),
            notes: Some("Security fix".to_string()),
            artifact: None,
            platforms,
        };
        let found =
            resolve_host_update(&manifest, "3.0.0", "https://tycho.example.com", "windows-x64")
                .unwrap();
        assert_eq!(found.version, "3.0.2");
        assert_eq!(found.sha256, h1);
        assert!(resolve_same_origin_url("https://tycho.example.com", "https://evil.test/x.exe").is_none());

        let releases = vec![GithubRelease {
            tag_name: "v3.1.0".to_string(),
            draft: false,
            prerelease: false,
            body: Some("Unified release".to_string()),
            assets: vec![
                GithubAsset {
                    name: "Tycho-3.1.0-windows-x64-portable.exe".to_string(),
                    browser_download_url: "https://gh/v3.1.0/portable.exe".to_string(),
                },
                GithubAsset {
                    name: "SHA256SUMS".to_string(),
                    browser_download_url: "https://gh/v3.1.0/SHA256SUMS".to_string(),
                },
            ],
        }];
        let sums = format!("{h1}  Tycho-3.1.0-windows-x64-portable.exe\n");
        let gh = resolve_github_update(&releases, "3.0.0", "windows-x64", |_| Some(sums.clone()))
            .unwrap();
        assert_eq!(gh.version, "3.1.0");
        assert!(resolve_github_update(&releases, "3.1.0", "windows-x64", |_| Some(sums.clone())).is_none());
    }

    #[test]
    fn sweep_stale_artifacts_cleans_only_own_files() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("Tycho.exe");
        let old = dir.path().join("Tycho.exe.1.old");
        let new_f = dir.path().join("Tycho.exe.1.new");
        let other = dir.path().join("keep.txt");
        fs::write(&live, b"live").unwrap();
        fs::write(&old, b"old").unwrap();
        fs::write(&new_f, b"new").unwrap();
        fs::write(&other, b"keep").unwrap();
        sweep_stale_update_artifacts(&live);
        assert!(live.exists() && other.exists());
        assert!(!old.exists() && !new_f.exists());
    }
}
