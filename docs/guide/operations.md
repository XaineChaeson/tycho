# 生产运维手册

本文覆盖长期自托管运行 Tycho 所需的全部日常运维：开机自启、备份与恢复、安全升级回退、卸载以及同一台电脑上的双实例隔离。

## 一、开机自启（后台常驻）

### 主机服务

```bash
tycho service install
```

| 操作系统 | 安装形态 | 日志查看方式 |
| --- | --- | --- |
| **Linux** | systemd 用户服务（默认随登录启动；要退出登录不中断，额外执行一次 `loginctl enable-linger`） | `journalctl --user -u tycho`（或按 `tycho service status` 输出的实际单元名） |
| **Windows** | 计划任务（Windows 10 1809+ 经 `conhost.exe --headless` 无窗口后台运行） | `<TYCHO_DATA>\service.log` |
| **macOS** | LaunchAgent | `<TYCHO_DATA>/service.log` |

常用管理命令：

```bash
tycho status              # 查看运行状态、已装版本、运行版本与自启定义
tycho open                # 为后台服务生成一次性登录链接并打开浏览器
tycho stop                # 干净停止（不会触发自动重启）
tycho service start       # 重新拉起后台服务
tycho service uninstall   # 仅卸载自启定义，不删程序与数据
```

### 执行节点客户端

机器用 `tycho node join` 接入主机后，在同一台机器运行：

```bash
tycho node service install
```

节点服务与主机服务完全独立，同一台电脑可以同时安装主机自启与节点自启。查看节点状态用 `tycho node status` 与 `tycho node service status`。

---

## 二、自动备份与灾难恢复

### 开启自动备份
打开控制台 **「设置 › 备份」**，填入一个**已经存在的目录**（建议在另一块磁盘或网盘同步目录），保存后立即备份一次，之后每天按设定时刻（默认 `03:30`）自动备份并默认保留 14 天。

> 备份包含 `ledger.db`、`backup.json` 与 `.tycho-backup` 标识；**不包含** `secrets/` 中的凭据与通道密钥。迁移到新机器后需在控制台重新填入托管凭据与企微 Secret。

### 从备份恢复

```bash
tycho stop
tycho restore --from <备份文件或某一天的备份目录>
tycho service start   # 或 tycho run --open
```

恢复后 Tycho 会进入保守清点模式（暂停派发、留存旧账本副本、列出备份时仍在排队的任务），防止重复执行有副作用的任务。在控制台逐项点击 **「继续」** 或 **「放弃」**，确认清点完成后点击 **「恢复派发」** 即可。

---

## 三、安全升级与回退

### v59 升到 v60

升级前保留并验证 v59 账本备份。迁移将旧档位和复核意愿归并到现行任务及派发配置，历史 Run 快照保留原文。在账号和池中核对 `light`、`standard` 的有效值，在变更记录中查 `migration.tier_entries_discarded` 可定位未采用的旧键。损坏的复核绑定会让未结束任务停下来核对。回退 v59 须配套恢复升级前账本。节点跟随主机更新，升级期间只向已上报复核能力的节点派独立复核。

### 控制台自动检测与安全一键升级（推荐）

主机默认每 6 小时自动向 GitHub Releases 检查最新的统一发行版（仅提示与校验，绝不会未经确认擅自升级；可在 **「设置 › 上线 › 主机自动检查更新的间隔」** 调整或填 `0` 关闭）。

随时点击控制台侧栏左上角版本号徽标（有新版本时会高亮显示 `↑ v0.2.xx`），或在 **设置** 页右上角点 **「版本与更新」**，即可一屏打开 **「版本与更新中心」** 查看主机、全部执行节点同步状态与桌面薄壳状态，并直接触发 **「检查更新」** 或 **「安全一键升级」**：

1. **统一主线发布、精准取包**：主线 `v<major>.<minor>.<patch>` 发布同时承载服务端包 `tycho.tar.gz` 与全平台桌面薄壳（桌面代码未改动时由 CI 经 SHA-256 校验自动携带）；主机升级严格过滤稳定 `v*` 标签与 `tycho.tar.gz`，自动跳过草稿与预发行版。
2. **SHA-256 强制校验**：下载后校验摘要并与包内 `package.json` / `VERSION` 一致；摘要缺失或不匹配即中止。
3. **账本迁移显式二次确认**：若目标版本推进了账本 Schema（如 `v59 → v60`），控制台会弹出红色二次确认提示变更说明；确认后才会携带 `--allow-ledger-migration` 继续。
4. **强制升级前备份**：停服切换前自动触发一次已配置备份（未配置自动备份目录时，自动在 `<TYCHO_DATA>/host-updates/backups/` 生成经校验的 SQLite 快照并保留最近 3 份）。
5. **跨 cgroup 切换、健康检查与自动回滚**：主机经独立升级单元完成优雅收尾、原子切换 `current` 与 10 秒健康观察；核实候选失败且账本版本兼容时可自动回退，成功后全部在线执行节点自动追随升级。

> 控制台安全一键升级要求主机已通过 `tycho service install` 托管给系统自启（以便切版后自动拉起并核对健康）。若以源码目录或前台终端运行，请使用下方命令行升级。

### 命令行一键升级（公开仓库免登录）

```bash
tycho update                # 升级到最新稳定服务端发行版
tycho update --to 0.2.62    # 明确指定某个版本或预发行版（不带 v 前缀）
```

### 离线包升级

```bash
tycho update --from tycho.tar.gz
```

**升级安全机制**：
1. 校验发布包文件大小、SHA256 摘要与账本 schema 兼容性。
2. 等待正在进行的项目总控回合自然收尾，再停止旧服务并原子切换 `current`。
3. 拉起新版本并执行完整自检（进程、账本读写、真实登录换会话、核心 API、10 秒稳定观察）。
4. 若新版本健康检查失败且账本版本未升，自动回退到上一版本。
5. 主机升级完成后，所有在线的执行节点会在空闲时自动拉取同版本并平滑更新。

> 涉及账本 schema 升级的版本会在切换前保留升级前账本副本；如需人工回退，请先 `tycho stop`，恢复旧账本副本后再执行 `tycho update --from <旧版发布包>`。

---

## 在用量页检查耗时

打开「用量 → 耗时诊断」，选最近 7、30 或 90 天，可限定单个项目。刷新会以主人会话读取 `GET /api/usage/performance?from=…&to=…`，可加 `project_id`。服务在只读账本快照中聚合 UTC 半开区间。先看每个根任务拆出多少任务和轮次，再查执行、复核、挂起与等人各占多少时间。并行任务的阶段用时会相加，不能直接当成需求墙钟。P50/P90 只计已开工并在窗口内结束的轮次；样本不足、未知池和采集缺口单列。详见[诊断口径](../design/usage.md)。

## 四、同机多实例隔离（如办公 + 家庭两套环境）

同一系统用户可通过指定不同的 `TYCHO_PREFIX` 与 `TYCHO_DATA` 并行运行多套互不干扰的 Tycho 实例：

```bash
TYCHO_PREFIX="$HOME/.tycho/home/app" bash install.sh --from tycho.tar.gz
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" run --port 8788 --open
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" service install
```

每套安装会自动使用带稳定后缀的独立自启定义名称，互不覆盖。

---

## 五、卸载

```bash
tycho uninstall
```

该命令会停止服务、移除开机自启、撤销安装器对 PATH 的修改并删除程序目录。**不会删除数据目录**（`~/.tycho/host`）；如确认不再需要历史账本，手动删除该目录即可。
