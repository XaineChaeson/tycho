pub mod identity;
pub mod local_runtime;
pub mod updater;

use identity::{
    build_bridge_info, canonical_origin, current_platform, load_or_create_identity, now_epoch_ms,
    reset_identity, tycho_home_dir, update_identity_binding, DesktopBridgeInfo, DesktopIdentity,
    SignedOriginPayload,
};
use local_runtime::{
    execute_tycho_cli, inspect_local_runtime, inspect_node_status, probe_host_health,
    resolve_local_host_url, CliActionResult, DesktopNodeStatus, LocalRuntimeSummary, TychoCliAction,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use updater::{
    apply_update_and_prepare_exit, check_for_update, prepare_startup_after_update,
    DesktopUpdateInfo, CURRENT_VERSION,
};
use url::Url;

const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "tycho-tray";
const MAX_RECENT_URLS: usize = 8;
const MIN_WINDOW_WIDTH: u32 = 900;
const MIN_WINDOW_HEIGHT: u32 = 600;
const MAX_WINDOW_WIDTH: u32 = 3840;
const MAX_WINDOW_HEIGHT: u32 = 2160;

/// Injected into the configured Tycho 3.0 Host WebView before page scripts execute.
/// Exposes `window.__TYCHO_DESKTOP__` matching `TychoDesktopGlobal` in `src/web/desktop.ts`
/// and Tycho 3.0's Ed25519 `/api/desktop/*` contract in `src/host/desktop-bridge.ts`.
const DESKTOP_BRIDGE_SCRIPT_TEMPLATE: &str = r#"(() => {
  const host = window.location.hostname;
  if (window.location.protocol === 'tauri:' || host === 'tauri.localhost') return;
  if (window.__TYCHO_DESKTOP__ && typeof window.__TYCHO_DESKTOP__ === 'object') return;

  const invoke = (cmd, args) => {
    const fn = (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)
      || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
    if (typeof fn !== 'function') return Promise.reject(new Error('Tauri IPC unavailable'));
    return fn(cmd, args || {});
  };

  let infoCache = null;
  let boundState = false;
  let revokedState = false;
  let bindInFlight = null;

  const UNSIGNED_PATHS = new Set([
    '/api/login',
    '/api/admissions',
    '/api/admissions/claim',
    '/api/health',
    '/api/desktop/bind',
  ]);

  const loadInfo = async (force = false) => {
    if (!force && infoCache) return infoCache;
    infoCache = await invoke('desktop_bridge_info');
    if (infoCache) {
      bridge.installId = infoCache.installId || '';
      boundState = Boolean(infoCache.bound);
    }
    return infoCache;
  };

  const bindDesktop = async (opts = {}) => {
    const info = await loadInfo();
    if (!info || !info.installId || !info.publicKey) return null;
    const payload = {
      installId: info.installId,
      name: opts.name || info.name || 'Tycho Desktop',
      platform: info.platform || '__PLATFORM__',
      publicKey: info.publicKey,
      executionOptIn: opts.executionOptIn !== undefined ? Boolean(opts.executionOptIn) : Boolean(info.executionOptIn),
      machineUid: info.machineUid,
      ...(opts.nodeId || info.nodeId ? { nodeId: opts.nodeId || info.nodeId } : {}),
    };
    const res = await fetch('/api/desktop/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tycho': '1' },
      body: JSON.stringify(payload),
    });
    if (res.status === 409) {
      revokedState = true;
      boundState = false;
      void invoke('desktop_mark_bound', { bound: false }).catch(() => {});
      return null;
    }
    if (!res.ok) return null;
    const record = await res.json().catch(() => null);
    boundState = true;
    revokedState = false;
    void invoke('desktop_mark_bound', {
      bound: true,
      nodeId: record && record.nodeId ? record.nodeId : null,
      executionOptIn: record ? Boolean(record.executionOptIn) : null,
    }).catch(() => {});
    return record;
  };

  const ensureBound = async () => {
    if (boundState) return true;
    if (revokedState) return false;
    if (!bindInFlight) {
      bindInFlight = bindDesktop().finally(() => { bindInFlight = null; });
    }
    const rec = await bindInFlight;
    return Boolean(rec);
  };

  const bridge = {
    installId: '',
    platform: '__PLATFORM__',
    version: '__CURRENT_VERSION__',

    async originHeaders(method, path) {
      const cleanPath = String(path || '/').split('?')[0].split('#')[0];
      if (UNSIGNED_PATHS.has(cleanPath)) return {};
      if (!(await ensureBound())) return {};
      try {
        const signed = await invoke('desktop_sign_origin', {
          method: String(method || 'GET').toUpperCase(),
          path: cleanPath,
        });
        if (signed && signed.installId) bridge.installId = signed.installId;
        return (signed && signed.headers) || {};
      } catch {
        return {};
      }
    },

    async signOrigin(input) {
      const method = String((input && input.method) || 'GET').toUpperCase();
      const path = String((input && input.path) || '/').split('?')[0].split('#')[0];
      const ts = input && typeof input.ts === 'number' ? Math.floor(input.ts) : Date.now();
      const signed = await invoke('desktop_sign_origin', { method, path, ts });
      if (signed && signed.installId) bridge.installId = signed.installId;
      return signed ? signed.signature : '';
    },

    notify(title, body = '') {
      return invoke('desktop_notify', { title: String(title || 'Tycho'), body: String(body || '') });
    },

    setBadge(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      return invoke('desktop_set_badge', { count: n });
    },

    nodeStatus() {
      return invoke('desktop_node_status');
    },

    openExternal(url) {
      return invoke('desktop_open_external', { url: String(url || '') });
    },

    checkUpdate() {
      return invoke('desktop_check_update');
    },

    applyUpdate() {
      return invoke('desktop_apply_update');
    },

    installUpdate() {
      return invoke('desktop_apply_update');
    },

    bindDesktop,

    async pingDesktop() {
      const headers = Object.assign(
        { 'Content-Type': 'application/json', 'X-Tycho': '1' },
        await bridge.originHeaders('POST', '/api/desktop/ping'),
      );
      const res = await fetch('/api/desktop/ping', { method: 'POST', headers, body: '{}' });
      if (res.status === 403) {
        const err = await res.json().catch(() => null);
        if (err && err.code === 'DESKTOP_CLIENT_REVOKED') {
          revokedState = true;
          boundState = false;
        }
      }
      return res.json().catch(() => null);
    },

    async verifyOrigin() {
      const headers = Object.assign(
        { 'Content-Type': 'application/json', 'X-Tycho': '1' },
        await bridge.originHeaders('POST', '/api/desktop/verify-origin'),
      );
      const res = await fetch('/api/desktop/verify-origin', { method: 'POST', headers, body: '{}' });
      return res.json().catch(() => null);
    },

    async desktopStatus() {
      const res = await fetch('/api/desktop/status', { cache: 'no-store' });
      return res.json().catch(() => null);
    },

    async desktopClients() {
      const res = await fetch('/api/desktop/clients', { cache: 'no-store' });
      return res.json().catch(() => null);
    },

    async revokeClient(installId, reason) {
      const res = await fetch('/api/desktop/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tycho': '1' },
        body: JSON.stringify({ installId, ...(reason ? { reason } : {}) }),
      });
      return res.json().catch(() => null);
    },

    async updateNodeBinding(opts = {}) {
      const info = await loadInfo();
      const res = await fetch('/api/desktop/node', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tycho': '1' },
        body: JSON.stringify({
          installId: info.installId,
          executionOptIn: Boolean(opts.executionOptIn),
          machineUid: info.machineUid,
          ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
        }),
      });
      return res.json().catch(() => null);
    },

    async resetIdentity() {
      infoCache = await invoke('desktop_reset_identity');
      boundState = false;
      revokedState = false;
      if (infoCache) bridge.installId = infoCache.installId || '';
      return infoCache;
    },

    localCli(action, from) {
      return invoke('desktop_local_cli', { action: String(action || ''), from: from || null });
    },
  };

  window.__TYCHO_DESKTOP__ = bridge;
  window.__TYCHO_DESKTOP_VERSION__ = '__CURRENT_VERSION__';
  window.__TYCHO_DESKTOP_SYNC__ = (next) => {
    if (!next || typeof next !== 'object') return;
    infoCache = next;
    bridge.installId = next.installId || bridge.installId;
    if (typeof next.bound === 'boolean') boundState = next.bound;
  };
  void loadInfo().catch(() => {});

  const externalHref = (raw) => {
    try {
      const value = raw instanceof URL ? raw.href : typeof raw === 'string' ? raw : '';
      if (!value) return null;
      const parsed = new URL(value, window.location.href);
      if (parsed.protocol === 'mailto:') return parsed.href;
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed.origin !== window.location.origin ? parsed.href : null;
    } catch {
      return null;
    }
  };
  const origOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
  window.open = function(url, target, features) {
    const ext = externalHref(url);
    if (ext) {
      void bridge.openExternal(ext).catch(() => window.location.assign(ext));
      return null;
    }
    return origOpen ? origOpen(url, target, features) : null;
  };
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target && typeof event.target.closest === 'function' ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const ext = externalHref(anchor.getAttribute('href'));
    if (!ext) return;
    event.preventDefault();
    void bridge.openExternal(ext).catch(() => window.location.assign(ext));
  }, true);

  let dismissedVersion = null;
  window.__TYCHO_DESKTOP_SET_UPDATE__ = (state) => {
    window.__TYCHO_DESKTOP_UPDATE_STATE__ = state || null;
    try { window.dispatchEvent(new CustomEvent('tycho-desktop-update', { detail: state || null })); } catch {}
    const mount = () => {
      const existing = document.getElementById('tycho-desktop-update-bar');
      if (!state || !state.version || (state.status === 'available' && dismissedVersion === state.version)) {
        if (existing) existing.remove();
        return;
      }
      const bar = existing || document.createElement('div');
      bar.id = 'tycho-desktop-update-bar';
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;top:10px;right:14px;z-index:2147483647;display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:10px;border:1px solid rgba(59,130,246,0.35);background:rgba(15,23,42,0.95);color:#f8fafc;font:12.5px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.28);max-width:440px;';
      bar.textContent = '';

      const text = document.createElement('span');
      text.style.cssText = 'flex:1;min-width:0;';
      text.textContent = state.status === 'installing'
        ? `正在下载并校验桌面端 v${state.version}…`
        : state.status === 'opened'
          ? '安装包已打开，请拖入应用完成安装'
          : state.status === 'error'
            ? `桌面端更新失败：${state.message || '请稍后重试'}`
            : `发现 Tycho 桌面端更新（v${state.version}，当前 v${bridge.version}）`;
      bar.appendChild(text);

      if (state.status === 'available' || state.status === 'error') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = state.status === 'error' ? '重试更新' : '一键更新';
        btn.style.cssText = 'cursor:pointer;border:none;border-radius:7px;padding:4px 10px;background:#2563eb;color:#fff;font-weight:600;font-size:12px;white-space:nowrap;';
        btn.onclick = () => { void bridge.applyUpdate(); };
        bar.appendChild(btn);

        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '稍后';
        close.style.cssText = 'cursor:pointer;border:1px solid rgba(148,163,184,0.35);border-radius:7px;padding:4px 8px;background:transparent;color:#cbd5e1;font-size:12px;white-space:nowrap;';
        close.onclick = () => { dismissedVersion = state.version; bar.remove(); };
        bar.appendChild(close);
      }
      if (!existing && document.body) document.body.appendChild(bar);
    };
    if (document.body) mount();
    else window.addEventListener('DOMContentLoaded', mount, { once: true });
  };
})();"#;

pub fn desktop_init_script() -> String {
    DESKTOP_BRIDGE_SCRIPT_TEMPLATE
        .replace("__CURRENT_VERSION__", CURRENT_VERSION)
        .replace("__PLATFORM__", current_platform())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct DesktopConfig {
    pub server_url: Option<String>,
    #[serde(default)]
    pub recent_urls: Vec<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

impl DesktopConfig {
    pub fn record_connection(&mut self, normalized_url: &str) {
        let persisted = Url::parse(normalized_url)
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
            .map(|u| server_origin_url(&u))
            .unwrap_or_else(|| normalized_url.to_string());
        self.server_url = Some(persisted.clone());
        self.recent_urls.retain(|u| u != &persisted);
        self.recent_urls.insert(0, persisted);
        self.recent_urls.truncate(MAX_RECENT_URLS);
    }

    pub fn remove_recent(&mut self, url: &str) {
        self.recent_urls.retain(|u| u != url);
    }

    pub fn sanitized_dimensions(&self) -> Option<(u32, u32)> {
        match (self.width, self.height) {
            (Some(w), Some(h)) => Some((
                w.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH),
                h.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT),
            )),
            _ => None,
        }
    }
}

#[derive(Default)]
struct UpdateSession {
    host: Option<String>,
    generation: u64,
    candidate: Option<DesktopUpdateInfo>,
    installing: bool,
    opened: bool,
}

impl UpdateSession {
    fn change_host(&mut self, host: Option<String>) {
        self.generation += 1;
        self.host = host;
        self.candidate = None;
        self.opened = false;
    }

    fn begin_check(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    fn accepts(&self, generation: u64) -> bool {
        self.generation == generation && !self.installing
    }
}

pub struct AppState {
    config: Mutex<DesktopConfig>,
    config_path: PathBuf,
    home_dir: PathBuf,
    last_title: Mutex<String>,
    badge_count: Mutex<u32>,
    launcher_base_url: Mutex<String>,
    updates: Mutex<UpdateSession>,
    identity_cache: Mutex<Option<DesktopIdentity>>,
    config_error: Option<String>,
    update_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

impl AppState {
    fn new(config_path: PathBuf, home_dir: PathBuf) -> Self {
        let (config, config_error) = match load_config_from(&config_path) {
            Ok(config) => (config, None),
            Err(err) => (DesktopConfig::default(), Some(err)),
        };
        let updates = UpdateSession {
            host: config.server_url.clone(),
            ..Default::default()
        };
        Self {
            config: Mutex::new(config),
            config_path,
            home_dir,
            last_title: Mutex::new(String::new()),
            badge_count: Mutex::new(0),
            launcher_base_url: Mutex::new(default_launcher_base_url().to_string()),
            updates: Mutex::new(updates),
            identity_cache: Mutex::new(None),
            config_error,
            update_menu_item: Mutex::new(None),
        }
    }

    fn current_config(&self) -> DesktopConfig {
        self.config.lock().map(|g| g.clone()).unwrap_or_default()
    }

    fn check_config(&self) -> Result<(), String> {
        self.config_error.as_ref().map_or(Ok(()), |e| Err(e.clone()))
    }

    fn save_current_config(&self) -> Result<(), String> {
        self.check_config()?;
        let cfg = self.config.lock().map_err(|_| "配置暂不可读")?;
        save_config_to(&self.config_path, &cfg)
    }

    fn update_window_dimensions(&self, width: u32, height: u32) {
        if width < MIN_WINDOW_WIDTH || height < MIN_WINDOW_HEIGHT {
            return;
        }
        if let Ok(mut guard) = self.config.lock() {
            guard.width = Some(width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH));
            guard.height = Some(height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT));
        }
    }

    fn identity_for_origin(&self, raw_origin: &str) -> Result<DesktopIdentity, String> {
        let origin = canonical_origin(raw_origin)?;
        if let Ok(guard) = self.identity_cache.lock() {
            if let Some(ref cached) = *guard {
                if cached.origin == origin {
                    return Ok(cached.clone());
                }
            }
        }
        let loaded = load_or_create_identity(&self.home_dir, &origin)?;
        if let Ok(mut guard) = self.identity_cache.lock() {
            *guard = Some(loaded.clone());
        }
        Ok(loaded)
    }

    fn clear_identity_cache(&self) {
        if let Ok(mut guard) = self.identity_cache.lock() {
            *guard = None;
        }
    }
}

pub fn default_config_path() -> PathBuf {
    tycho_home_dir().join("desktop.json")
}

pub fn load_config_from(path: &Path) -> Result<DesktopConfig, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("配置文件 {} 损坏，修复后请重新打开桌面端：{e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(DesktopConfig::default()),
        Err(e) => Err(format!("读取配置文件 {} 失败：{e}", path.display())),
    }
}

pub fn save_config_to(path: &Path, config: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("无法创建配置目录 {}: {err}", parent.display()))?;
    }
    let json =
        serde_json::to_string_pretty(config).map_err(|err| format!("序列化配置失败: {err}"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap_or(Path::new(".")))
        .map_err(|e| format!("创建临时配置文件失败：{e}"))?;
    tmp.write_all(json.as_bytes())
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| format!("写入临时配置文件失败：{e}"))?;
    tmp.persist(path)
        .map(|_| ())
        .map_err(|e| format!("保存配置文件失败：{e}"))
}

pub fn server_origin_url(url: &Url) -> String {
    url.origin().ascii_serialization()
}

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入服务器地址".to_string());
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if trimmed.starts_with("localhost")
        || trimmed.starts_with("127.0.0.1")
        || trimmed.starts_with("[::1]")
    {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&candidate).map_err(|_| "服务器地址格式无效，请检查后重试".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http:// 或 https:// 协议地址".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("服务器地址不允许包含用户名或密码".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("服务器地址缺少主机名".to_string());
    }
    let mut normalized = parsed.to_string();
    if parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none() {
        while normalized.ends_with('/') {
            normalized.pop();
        }
    }
    Ok(normalized)
}

pub fn resolve_server_target(raw: &str) -> Result<(Url, String), String> {
    let normalized = normalize_server_url(raw)?;
    let parsed = Url::parse(&normalized).map_err(|err| format!("无法解析服务器地址: {err}"))?;
    let origin = server_origin_url(&parsed);
    Ok((parsed, origin))
}

pub fn is_launcher_url(url: &Url) -> bool {
    if url.scheme() == "tauri" || url.scheme() == "about" {
        return true;
    }
    matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
}

pub fn is_same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

pub fn is_configured_server_origin(target: &Url, configured_server_url: Option<&str>) -> bool {
    if !matches!(target.scheme(), "http" | "https") {
        return false;
    }
    let Some(server_str) = configured_server_url else {
        return false;
    };
    Url::parse(server_str)
        .ok()
        .is_some_and(|server_url| is_same_origin(target, &server_url))
}

pub fn is_allowed_in_app_url(target: &Url, configured_server_url: Option<&str>) -> bool {
    is_launcher_url(target) || is_configured_server_origin(target, configured_server_url)
}

pub fn is_external_openable_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

pub fn format_tray_tooltip(
    server_url: Option<&str>,
    page_title: Option<&str>,
    badge_count: u32,
) -> String {
    let host_label = server_url
        .and_then(|s| Url::parse(s).ok())
        .and_then(|u| match (u.host_str(), u.port()) {
            (Some(host), Some(port)) => Some(format!("{host}:{port}")),
            (Some(host), None) => Some(host.to_string()),
            _ => None,
        });
    let clean_title = page_title
        .map(str::trim)
        .filter(|t| !t.is_empty() && *t != "Tycho" && *t != "Tycho Desktop");
    let prefix = if badge_count > 0 {
        format!("({badge_count}) ")
    } else {
        String::new()
    };
    match (host_label, clean_title) {
        (Some(host), Some(title)) => format!("{prefix}Tycho ({host}) — {title}"),
        (Some(host), None) => format!("{prefix}Tycho — {host}"),
        (None, Some(title)) => format!("{prefix}Tycho — {title}"),
        (None, None) => format!("{prefix}Tycho"),
    }
}

pub fn should_notify_for_title_change(prev_title: &str, next_title: &str) -> bool {
    let next = next_title.trim();
    if next.is_empty()
        || next == prev_title.trim()
        || matches!(next, "Tycho" | "Tycho Desktop" | "about:blank")
    {
        return false;
    }
    if next.starts_with('(')
        || next.starts_with('[')
        || next.starts_with('●')
        || next.starts_with('🔔')
    {
        return true;
    }
    let lower = next.to_lowercase();
    [
        "等待审批",
        "待审批",
        "需要确认",
        "任务失败",
        "执行失败",
        "已完成",
        "approval",
        "attention",
        "failed",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn default_launcher_base_url() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "http://tauri.localhost/"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "tauri://localhost/"
    }
}

fn build_switcher_url(base: &str) -> Result<Url, String> {
    let mut url = Url::parse(base)
        .or_else(|_| Url::parse(default_launcher_base_url()))
        .map_err(|err| format!("构造切换页地址失败: {err}"))?;
    url.set_path("/index.html");
    url.set_query(Some("switch=1"));
    url.set_fragment(None);
    Ok(url)
}

fn show_and_focus_window(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

fn toggle_window_from_hotkey(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            let _ = window.hide();
        } else {
            show_and_focus_window(&window);
        }
    }
}

fn toggle_window_from_tray(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
        } else {
            show_and_focus_window(&window);
        }
    }
}

fn refresh_tray_tooltip(app: &AppHandle) {
    let state = app.state::<AppState>();
    let server_url = state.current_config().server_url;
    let title = state.last_title.lock().map(|t| t.clone()).unwrap_or_default();
    let badge = state.badge_count.lock().map(|b| *b).unwrap_or(0);
    let tooltip = format_tray_tooltip(server_url.as_deref(), Some(&title), badge);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(&tooltip));
    }
}

fn open_external_url(app: &AppHandle, url: &Url) {
    if !is_external_openable_url(url) {
        return;
    }
    let handle = app.clone();
    let target = url.as_str().to_string();
    std::thread::spawn(move || {
        if let Err(err) = handle.opener().open_url(&target, None::<&str>) {
            eprintln!("[tycho-desktop] Warning: failed to open external URL {target}: {err}");
        }
    });
}

fn ensure_launcher_origin(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证当前页面来源".to_string())?;
    if is_launcher_url(&url) {
        Ok(())
    } else {
        Err("仅启动器页面可调用此操作".to_string())
    }
}

fn ensure_configured_host_origin(
    window: &WebviewWindow,
    state: &AppState,
) -> Result<String, String> {
    let url = window.url().map_err(|_| "无法验证当前页面来源".to_string())?;
    let server_url = state.current_config().server_url;
    if !is_configured_server_origin(&url, server_url.as_deref()) {
        return Err("拒绝未授权来源调用桌面桥接接口".to_string());
    }
    Ok(server_origin_url(&url))
}

#[tauri::command]
fn get_config(window: WebviewWindow, state: State<'_, AppState>) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    state.check_config()?;
    Ok(state.current_config())
}

#[tauri::command]
fn get_local_runtime_summary(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<LocalRuntimeSummary, String> {
    ensure_launcher_origin(&window)?;
    Ok(inspect_local_runtime(&state.home_dir, CURRENT_VERSION))
}

#[tauri::command]
fn start_local_host(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<LocalRuntimeSummary, String> {
    ensure_launcher_origin(&window)?;
    let home = state.home_dir.clone();
    let summary = inspect_local_runtime(&home, CURRENT_VERSION);
    if !summary.host_reachable {
        let _ = execute_tycho_cli(&home, &TychoCliAction::HostStart)?;
        let url = resolve_local_host_url(&home);
        for _ in 0..25 {
            if probe_host_health(&url, CURRENT_VERSION).is_ok_and(|h| h.ok) {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    Ok(inspect_local_runtime(&home, CURRENT_VERSION))
}

#[tauri::command]
fn connect_server(
    url: String,
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    let (parsed, origin) = resolve_server_target(&url)?;
    state.check_config()?;
    let updated = {
        let mut session = state.updates.lock().map_err(|_| "更新状态暂不可读")?;
        if session.installing {
            return Err("正在安装桌面更新，完成后可切换服务器".into());
        }
        let mut config = state.config.lock().map_err(|_| "配置暂不可读")?;
        let mut updated = config.clone();
        updated.record_connection(&origin);
        save_config_to(&state.config_path, &updated)?;
        *config = updated.clone();
        session.change_host(Some(origin));
        updated
    };
    state.clear_identity_cache();
    if let Ok(mut b) = state.badge_count.lock() {
        *b = 0;
    }
    set_update_menu_label(&app, &format!("检查桌面端更新 (v{CURRENT_VERSION})…"));
    push_update_ui(&app, serde_json::Value::Null);
    refresh_tray_tooltip(&app);

    window
        .navigate(parsed)
        .map_err(|err| format!("页面跳转失败: {err}"))?;
    trigger_check_update(&app, false);
    Ok(updated)
}

#[tauri::command]
fn remove_recent_url(
    url: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    state.check_config()?;
    let mut guard = state.config.lock().map_err(|_| "配置暂不可读")?;
    let mut updated = guard.clone();
    updated.remove_recent(&url);
    save_config_to(&state.config_path, &updated)?;
    *guard = updated.clone();
    Ok(updated)
}

#[tauri::command]
fn desktop_bridge_info(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopBridgeInfo, String> {
    let origin = ensure_configured_host_origin(&window, &state)?;
    let id = state.identity_for_origin(&origin)?;
    Ok(build_bridge_info(&id, CURRENT_VERSION))
}

#[tauri::command]
fn desktop_sign_origin(
    method: String,
    path: String,
    ts: Option<u64>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SignedOriginPayload, String> {
    let origin = ensure_configured_host_origin(&window, &state)?;
    let id = state.identity_for_origin(&origin)?;
    id.sign_origin_request(&method, &path, ts.unwrap_or_else(now_epoch_ms))
}

#[tauri::command]
fn desktop_mark_bound(
    bound: bool,
    node_id: Option<String>,
    execution_opt_in: Option<bool>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopBridgeInfo, String> {
    let origin = ensure_configured_host_origin(&window, &state)?;
    let updated = update_identity_binding(&state.home_dir, &origin, bound, node_id, execution_opt_in)?;
    if let Ok(mut guard) = state.identity_cache.lock() {
        *guard = Some(updated.clone());
    }
    Ok(build_bridge_info(&updated, CURRENT_VERSION))
}

#[tauri::command]
fn desktop_reset_identity(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopBridgeInfo, String> {
    let origin = ensure_configured_host_origin(&window, &state)?;
    let fresh = reset_identity(&state.home_dir, &origin)?;
    if let Ok(mut guard) = state.identity_cache.lock() {
        *guard = Some(fresh.clone());
    }
    Ok(build_bridge_info(&fresh, CURRENT_VERSION))
}

#[tauri::command]
fn desktop_notify(
    title: String,
    body: Option<String>,
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    let clean_title: String = title
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    let clean_body: String = body
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(500)
        .collect();
    let t = if clean_title.trim().is_empty() {
        "Tycho"
    } else {
        clean_title.trim()
    };
    let mut builder = app.notification().builder().title(t);
    if !clean_body.trim().is_empty() {
        builder = builder.body(clean_body.trim());
    }
    let _ = builder.show();
    Ok(())
}

#[tauri::command]
fn desktop_set_badge(
    count: u32,
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    let clamped = count.min(9999);
    if let Ok(mut guard) = state.badge_count.lock() {
        *guard = clamped;
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let _ = window.set_badge_count(if clamped > 0 { Some(clamped as i64) } else { None });
    }
    refresh_tray_tooltip(&app);
    Ok(())
}

#[tauri::command]
fn desktop_node_status(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopNodeStatus, String> {
    let origin = ensure_configured_host_origin(&window, &state)?;
    let id = state.identity_for_origin(&origin).ok();
    Ok(inspect_node_status(
        &state.home_dir,
        Some(&origin),
        id.as_ref(),
        CURRENT_VERSION,
    ))
}

#[tauri::command]
fn desktop_open_external(
    url: String,
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    let parsed = Url::parse(url.trim()).map_err(|_| "无效的外部链接地址".to_string())?;
    if !is_external_openable_url(&parsed) {
        return Err("仅允许打开 http://、https:// 或 mailto: 外链".to_string());
    }
    open_external_url(&app, &parsed);
    Ok(())
}

#[tauri::command]
fn desktop_check_update(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    trigger_check_update(&app, true);
    let candidate = state
        .updates
        .lock()
        .ok()
        .and_then(|s| s.candidate.clone());
    Ok(match candidate {
        Some(info) => serde_json::json!({
            "status": "available",
            "currentVersion": CURRENT_VERSION,
            "version": info.version,
            "source": info.source,
        }),
        None => serde_json::json!({
            "status": "checking",
            "currentVersion": CURRENT_VERSION,
        }),
    })
}

#[tauri::command]
fn desktop_apply_update(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    trigger_install_update(&app);
    Ok(serde_json::json!({ "started": true, "currentVersion": CURRENT_VERSION }))
}

#[tauri::command]
fn desktop_local_cli(
    action: String,
    from: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<CliActionResult, String> {
    let _ = ensure_configured_host_origin(&window, &state)?;
    let parsed = TychoCliAction::parse(&action, from)?;
    execute_tycho_cli(&state.home_dir, &parsed)
}

fn set_update_menu_label(app: &AppHandle, label: &str) {
    if let Ok(guard) = app.state::<AppState>().update_menu_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(label);
        }
    }
}

fn push_update_ui(app: &AppHandle, payload: serde_json::Value) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Ok(json) = serde_json::to_string(&payload) {
            let script = format!(
                "window.__TYCHO_DESKTOP_SET_UPDATE__ && window.__TYCHO_DESKTOP_SET_UPDATE__({json});"
            );
            let _ = window.eval(&script);
        }
    }
}

fn push_bridge_sync(app: &AppHandle, info: &DesktopBridgeInfo) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Ok(json) = serde_json::to_string(info) {
            let script = format!(
                "window.__TYCHO_DESKTOP_SYNC__ && window.__TYCHO_DESKTOP_SYNC__({json});"
            );
            let _ = window.eval(&script);
        }
    }
}

fn notify_user(app: &AppHandle, body: &str) {
    let _ = app.notification().builder().title("Tycho").body(body).show();
}

fn trigger_check_update(app: &AppHandle, manual: bool) {
    let handle = app.clone();
    let (host, generation) = {
        let state = app.state::<AppState>();
        let Ok(mut session) = state.updates.lock() else {
            return;
        };
        if session.installing {
            return;
        }
        (session.host.clone(), session.begin_check())
    };
    std::thread::spawn(move || {
        let found = check_for_update(host.as_deref());
        let ui = handle.clone();
        let _ = ui.run_on_main_thread(move || {
            let state = handle.state::<AppState>();
            let Ok(mut session) = state.updates.lock() else {
                return;
            };
            if !session.accepts(generation) {
                return;
            }
            match found {
                Ok(Some(info)) => {
                    session.candidate = Some(info.clone());
                    session.opened = false;
                    drop(session);
                    set_update_menu_label(&handle, &format!("立即更新桌面端到 v{}", info.version));
                    push_update_ui(
                        &handle,
                        serde_json::json!({
                            "status": "available",
                            "version": info.version,
                            "source": info.source,
                        }),
                    );
                    notify_user(
                        &handle,
                        &format!(
                            "发现 Tycho 桌面端新版本 v{}，可在托盘菜单或右上角提示栏一键更新",
                            info.version
                        ),
                    );
                }
                Ok(None) => {
                    session.candidate = None;
                    drop(session);
                    set_update_menu_label(&handle, &format!("检查桌面端更新 (v{CURRENT_VERSION})…"));
                    push_update_ui(&handle, serde_json::Value::Null);
                    if manual {
                        notify_user(&handle, &format!("Tycho 桌面端 v{CURRENT_VERSION} 已是最新版本"));
                    }
                }
                Err(err) => {
                    if manual {
                        notify_user(&handle, &format!("检查桌面端更新失败：{err}"));
                    }
                }
            }
        });
    });
}

fn trigger_install_update(app: &AppHandle) {
    let state = app.state::<AppState>();
    let info = {
        let Ok(mut session) = state.updates.lock() else {
            return;
        };
        if session.installing {
            return;
        }
        let Some(info) = session.candidate.clone() else {
            drop(session);
            trigger_check_update(app, true);
            return;
        };
        session.generation += 1;
        session.installing = true;
        session.opened = false;
        info
    };

    set_update_menu_label(app, &format!("正在更新到 v{}…", info.version));
    push_update_ui(
        app,
        serde_json::json!({ "status": "installing", "version": info.version }),
    );

    let handle = app.clone();
    std::thread::spawn(move || match apply_update_and_prepare_exit(&info) {
        Ok(true) => {
            let _ = handle.state::<AppState>().save_current_config();
            if let Some(win) = handle.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = win.destroy();
            }
            handle.exit(0);
            std::thread::sleep(Duration::from_secs(2));
            std::process::exit(0);
        }
        Ok(false) => {
            set_update_menu_label(&handle, &format!("立即更新桌面端到 v{}", info.version));
            push_update_ui(
                &handle,
                serde_json::json!({ "status": "opened", "version": info.version }),
            );
            notify_user(&handle, "安装包已打开，请拖入应用完成安装");
            if let Ok(mut session) = handle.state::<AppState>().updates.lock() {
                session.opened = true;
                session.installing = false;
            }
        }
        Err(err) => {
            set_update_menu_label(&handle, &format!("立即更新桌面端到 v{}", info.version));
            push_update_ui(
                &handle,
                serde_json::json!({
                    "status": "error",
                    "version": info.version,
                    "message": err,
                }),
            );
            notify_user(&handle, &format!("桌面端更新失败：{err}"));
            if let Ok(mut session) = handle.state::<AppState>().updates.lock() {
                session.installing = false;
            }
        }
    });
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "打开 Tycho", true, None::<&str>)?;
    let switch_item = MenuItem::with_id(app, "switch", "切换服务器地址…", true, None::<&str>)?;
    let reload_item = MenuItem::with_id(app, "reload", "重新加载", true, None::<&str>)?;
    let update_item = MenuItem::with_id(
        app,
        "check_update",
        format!("检查桌面端更新 (v{CURRENT_VERSION})…"),
        true,
        None::<&str>,
    )?;
    if let Ok(mut guard) = app.state::<AppState>().update_menu_item.lock() {
        *guard = Some(update_item.clone());
    }
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 Tycho", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &switch_item,
            &reload_item,
            &update_item,
            &separator,
            &quit_item,
        ],
    )?;

    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png")).or_else(|_| {
        app.default_window_icon()
            .cloned()
            .ok_or_else(|| tauri::Error::AssetNotFound("default tray icon".into()))
    })?;

    let state = app.state::<AppState>();
    let initial_tooltip = format_tray_tooltip(state.current_config().server_url.as_deref(), None, 0);

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_icon)
        .tooltip(&initial_tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    show_and_focus_window(&window);
                }
            }
            "switch" => {
                if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let base = app
                        .state::<AppState>()
                        .launcher_base_url
                        .lock()
                        .map(|s| s.clone())
                        .unwrap_or_else(|_| default_launcher_base_url().to_string());
                    if let Ok(switcher_url) = build_switcher_url(&base) {
                        let _ = window.navigate(switcher_url);
                    }
                    show_and_focus_window(&window);
                }
            }
            "reload" => {
                if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = window.reload();
                }
            }
            "check_update" => {
                let has_update = app
                    .state::<AppState>()
                    .updates
                    .lock()
                    .ok()
                    .and_then(|g| g.candidate.clone())
                    .is_some();
                if has_update {
                    trigger_install_update(app);
                } else {
                    trigger_check_update(app, true);
                }
            }
            "quit" => {
                let _ = app.state::<AppState>().save_current_config();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window_from_tray(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

fn setup_global_shortcut(app: &AppHandle) {
    let shortcut = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyT);
    if let Err(err) = app
        .global_shortcut()
        .on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_window_from_hotkey(app);
            }
        })
    {
        eprintln!("[tycho-desktop] Warning: failed to register Alt+Shift+T shortcut: {err}");
    }
}

fn setup_main_window(app: &AppHandle) -> tauri::Result<()> {
    let win_cfg = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| tauri::Error::InvalidWebviewUrl("missing main window config"))?;
    let saved_dims = app.state::<AppState>().current_config().sanitized_dimensions();

    let nav_app = app.clone();
    let new_win_app = app.clone();
    let title_app = app.clone();
    let load_app = app.clone();

    let mut builder = WebviewWindowBuilder::from_config(app, &win_cfg)?
        .initialization_script(&desktop_init_script())
        .on_navigation(move |target_url| {
            let server_url = nav_app.state::<AppState>().current_config().server_url;
            if is_allowed_in_app_url(target_url, server_url.as_deref()) {
                return true;
            }
            open_external_url(&nav_app, target_url);
            false
        })
        .on_page_load(move |_window, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let state = load_app.state::<AppState>();
            let server_url = state.current_config().server_url;
            if is_configured_server_origin(payload.url(), server_url.as_deref()) {
                let origin = server_origin_url(payload.url());
                if let Ok(id) = state.identity_for_origin(&origin) {
                    push_bridge_sync(&load_app, &build_bridge_info(&id, CURRENT_VERSION));
                }
            }
            let current = state.updates.lock().ok().and_then(|s| {
                let status = if s.installing {
                    "installing"
                } else if s.opened {
                    "opened"
                } else {
                    "available"
                };
                s.candidate.clone().map(|info| (info, status))
            });
            if let Some((info, status)) = current {
                push_update_ui(
                    &load_app,
                    serde_json::json!({
                        "status": status,
                        "version": info.version,
                        "source": info.source,
                    }),
                );
            }
        })
        .on_new_window(move |target_url, _features| {
            let server_url = new_win_app.state::<AppState>().current_config().server_url;
            if is_allowed_in_app_url(&target_url, server_url.as_deref()) {
                if let Some(window) = new_win_app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = window.navigate(target_url);
                }
            } else {
                open_external_url(&new_win_app, &target_url);
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |window, next_title| {
            let trimmed = next_title.trim();
            let _ = window.set_title(if trimmed.is_empty() { "Tycho" } else { trimmed });
            let prev_title = {
                let state = title_app.state::<AppState>();
                let Ok(mut guard) = state.last_title.lock() else {
                    return;
                };
                let prev = guard.clone();
                *guard = trimmed.to_string();
                prev
            };
            refresh_tray_tooltip(&title_app);

            let is_visible = window.is_visible().unwrap_or(false);
            let is_focused = window.is_focused().unwrap_or(false);
            if (!is_visible || !is_focused) && should_notify_for_title_change(&prev_title, trimmed)
            {
                let _ = title_app
                    .notification()
                    .builder()
                    .title("Tycho")
                    .body(trimmed)
                    .show();
            }
        });

    if let Some((width, height)) = saved_dims {
        builder = builder.inner_size(width as f64, height as f64);
    }

    let window = builder.build()?;
    if let Ok(initial_url) = window.url() {
        if is_launcher_url(&initial_url) {
            if let Ok(mut guard) = app.state::<AppState>().launcher_base_url.lock() {
                *guard = initial_url.to_string();
            }
        }
    }

    let event_window = window.clone();
    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(physical_size) => {
            if event_window.is_minimized().unwrap_or(false) {
                return;
            }
            let scale = event_window.scale_factor().unwrap_or(1.0);
            let logical = physical_size.to_logical::<u32>(scale);
            event_app
                .state::<AppState>()
                .update_window_dimensions(logical.width, logical.height);
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = event_app.state::<AppState>().save_current_config();
            let _ = event_window.hide();
        }
        _ => {}
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let updated_from = prepare_startup_after_update();
    let app_state = AppState::new(default_config_path(), tycho_home_dir());

    tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                show_and_focus_window(&window);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_config,
            get_local_runtime_summary,
            start_local_host,
            connect_server,
            remove_recent_url,
            desktop_bridge_info,
            desktop_sign_origin,
            desktop_mark_bound,
            desktop_reset_identity,
            desktop_notify,
            desktop_set_badge,
            desktop_node_status,
            desktop_open_external,
            desktop_check_update,
            desktop_apply_update,
            desktop_local_cli,
        ])
        .setup(move |app| {
            let handle = app.handle();
            setup_tray(handle)?;
            setup_main_window(handle)?;
            setup_global_shortcut(handle);
            #[cfg(target_os = "linux")]
            updater::acknowledge_appimage_start()?;
            if let Some(prev_version) = updated_from.clone() {
                notify_user(
                    handle,
                    &format!("Tycho 桌面端已从 v{prev_version} 自动更新到 v{CURRENT_VERSION}"),
                );
            }
            let startup_handle = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(4));
                trigger_check_update(&startup_handle, false);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Tycho desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_and_resolve_server_urls_preserve_origin_and_strip_secrets() {
        assert_eq!(
            normalize_server_url("127.0.0.1:38167").unwrap(),
            "http://127.0.0.1:38167"
        );
        assert_eq!(
            normalize_server_url("tycho.example.com").unwrap(),
            "https://tycho.example.com"
        );
        assert!(normalize_server_url("javascript:alert(1)").is_err());
        assert!(normalize_server_url("https://user:pass@tycho.example.com").is_err());

        let (nav, origin) =
            resolve_server_target("https://tycho.example.com:8443/login?token=secret123").unwrap();
        assert_eq!(
            nav.as_str(),
            "https://tycho.example.com:8443/login?token=secret123"
        );
        assert_eq!(origin, "https://tycho.example.com:8443");

        let mut cfg = DesktopConfig::default();
        cfg.record_connection(nav.as_str());
        assert_eq!(cfg.server_url.as_deref(), Some("https://tycho.example.com:8443"));
        assert_eq!(cfg.recent_urls, vec!["https://tycho.example.com:8443"]);
    }

    #[test]
    fn origin_matching_and_config_roundtrip_enforced() {
        let server = Some("https://tycho.example.com:8443");
        assert!(is_allowed_in_app_url(
            &Url::parse("http://tauri.localhost/index.html?switch=1").unwrap(),
            server
        ));
        assert!(is_configured_server_origin(
            &Url::parse("https://tycho.example.com:8443/api/state").unwrap(),
            server
        ));
        assert!(!is_configured_server_origin(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            server
        ));
        assert!(!is_allowed_in_app_url(
            &Url::parse("https://github.com/XaineChaeson/tycho").unwrap(),
            server
        ));

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("desktop.json");
        let cfg = DesktopConfig {
            server_url: Some("http://127.0.0.1:38167".into()),
            recent_urls: vec!["http://127.0.0.1:38167".into()],
            width: Some(1440),
            height: Some(900),
        };
        save_config_to(&path, &cfg).unwrap();
        assert_eq!(load_config_from(&path).unwrap(), cfg);

        fs::write(&path, b"{").unwrap();
        let state = AppState::new(path.clone(), dir.path().to_path_buf());
        assert!(state.save_current_config().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{");
    }

    #[test]
    fn tooltip_notifications_and_bridge_script_match_tycho_3_contract() {
        assert_eq!(
            format_tray_tooltip(Some("http://127.0.0.1:38167"), None, 0),
            "Tycho — 127.0.0.1:38167"
        );
        assert_eq!(
            format_tray_tooltip(Some("https://tycho.example.com"), Some("待审批"), 3),
            "(3) Tycho (tycho.example.com) — 待审批"
        );
        assert!(should_notify_for_title_change("Tycho", "(1) Tycho"));
        assert!(!should_notify_for_title_change("Tycho", "Tycho"));

        let script = desktop_init_script();
        for symbol in [
            "__TYCHO_DESKTOP__",
            "originHeaders",
            "signOrigin",
            "notify",
            "setBadge",
            "nodeStatus",
            "openExternal",
            "checkUpdate",
            "applyUpdate",
            "/api/desktop/bind",
            "/api/desktop/ping",
            "/api/desktop/verify-origin",
            "/api/desktop/status",
            "/api/desktop/clients",
            "/api/desktop/revoke",
            "/api/desktop/node",
            "desktop_sign_origin",
            CURRENT_VERSION,
        ] {
            assert!(script.contains(symbol), "init script missing {symbol}");
        }
        assert!(!script.contains("private_seed"));
        assert!(!script.contains("install_secret"));
    }

    #[test]
    fn tauri_acl_separates_local_launcher_and_remote_bridge_commands() {
        let mut ctx: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let auth = ctx.runtime_authority_mut();
        let local_host = tauri::ipc::Origin::Remote {
            url: Url::parse("http://127.0.0.1:38167/").unwrap(),
        };
        let remote_https = tauri::ipc::Origin::Remote {
            url: Url::parse("https://tycho.example.com:8443/chat").unwrap(),
        };

        // Launcher commands allowed ONLY on Origin::Local, never on remote origins
        for cmd in ["get_config", "connect_server", "remove_recent_url", "start_local_host"] {
            assert!(
                auth.resolve_access(cmd, MAIN_WINDOW_LABEL, MAIN_WINDOW_LABEL, &tauri::ipc::Origin::Local)
                    .is_some(),
                "local launcher must be allowed to invoke {cmd}"
            );
            assert!(
                auth.resolve_access(cmd, MAIN_WINDOW_LABEL, MAIN_WINDOW_LABEL, &local_host)
                    .is_none(),
                "remote origin must NOT invoke launcher command {cmd}"
            );
        }

        // Guarded bridge commands allowed on both loopback HTTP and HTTPS Host origins
        for cmd in [
            "desktop_bridge_info",
            "desktop_sign_origin",
            "desktop_notify",
            "desktop_set_badge",
            "desktop_node_status",
            "desktop_open_external",
            "desktop_check_update",
            "desktop_apply_update",
            "desktop_local_cli",
        ] {
            assert!(
                auth.resolve_access(cmd, MAIN_WINDOW_LABEL, MAIN_WINDOW_LABEL, &local_host)
                    .is_some(),
                "loopback host must be allowed to invoke {cmd}"
            );
            assert!(
                auth.resolve_access(cmd, MAIN_WINDOW_LABEL, MAIN_WINDOW_LABEL, &remote_https)
                    .is_some(),
                "https host must be allowed to invoke {cmd}"
            );
        }
    }
}
