# 部署与日常使用指南（已拆分为专题文档）

同机公网 HTTPS 反代使用回环监听 `http.reverseProxyPort`。先经本机或 SSH 本地转发登录，在「系统 → 连接与渠道 → 远程接入」保存 HTTPS 对外地址和专用端口，重启 Host 后配置 Nginx；在已登录控制台放行新浏览器的六位码。下文的 SSH 门牌使用自己的 `gateway.localPort`。[同机 Nginx 配置与首次登录](guide/remote-access.md)


为了让你能更快找到对应场景的操作步骤，原 `docs/deploy.md` 已按任务阶段拆分为结构化的专题文档：

- **首次安装与 5 分钟跑通首条任务** → [快速上手指南](guide/quickstart.md)
- **公网云服务器（VPS + HTTPS）、Tailscale 与反向隧道门牌** → [部署拓扑与远程访问](guide/remote-access.md)
- **理解主机、节点、账本与安全边界** → [核心架构与安全边界](guide/architecture.md)
- **算力池节点版本**：在「机器 → 算力池」点「需处理」。换版失败时查看节点上报的原因；短命弹性节点可在 `tycho node join` 中开启 `--sync-release-before-join`，启动前凭池令牌只读校验 SHA-256 并一次性对齐主机发布包（不改变运行期零热更新语义），或更新启动镜像后在节点空闲时重启。
- **常驻 Linux 节点交回 systemd 托管**：首次或重新安装自启时若已有空闲手工客户端占锁，可运行 `tycho node service install --takeover` 立即优雅接管；已在线且装好本机 `systemd --user` 节点服务的机器，也可在控制台「机器」详情页点击「交回 systemd 托管」。
- **常驻算力池接入、短命节点更新与版本告警** → [账号池、档位与执行机器](guide/accounts-and-nodes.md)
- 节点因输出容量为零停止接活时，查看「机器节点」的原因和节点 `node.log` 中的 `node_output phase=inventory`。普通 Finder 和 Windows 桌面元数据会自动跳过。
- Windows 计划任务由节点直接写 UTF-8 日志。新建的 `node.log` 带编码标记；读取既有日志可用 `Get-Content -Encoding UTF8`。
- **升级后核对运行状态**：用 `tycho status --json` 检查本机主机与节点的系统服务，在「机器」页查看节点仍在等哪些工作结束后才能切换版本。[生产运维手册](guide/operations.md)
- **负责人聊天额度切流**。先升级 Host，再让托管节点跟版。为继承登录配置同档候补；遇到待核实的回合时，在原聊天查看已执行操作和本轮输入。[账号切流说明](guide/accounts-and-nodes.md#聊天途中用完额度)
- **多端桌面客户端与手机全屏 PWA** → [客户端分发与使用指南](clients.md)
- **企微、个人微信、飞书、Cron、内部事件与 Webhook 触发器** → [IM 通道与事件触发器](guide/channels-and-triggers.md)
- **自定义 IM 桥接、HMAC Webhook、本机额度插件与热插拔主题包** → [扩展与插件开发指南](guide/extensibility.md)
- **常驻节点技能**：授权的全局技能默认投影到原生目录。共享 HOME 可关闭投影，项目限定技能始终随授权轮次交付。
- **知识只剩一台 Git Markdown Wiki（默认 `<dataDir>/wiki/`，零配置；可绑定远端）、节点技能分发与 Wiki MCP** → [知识库、技能分发与 MCP](guide/knowledge-and-skills.md)
- **开机自启、账本与 Wiki `git bundle` 备份恢复、v60 知识离线导出、`v60 → v61`、`v65 → v66`、`v66 → v67`、`v67 → v68` 与 `v68 → v71` 升级回退、双实例隔离** → [生产运维手册](guide/operations.md)（POSIX 的日备份与迁移前账本副本权限为 `0600`；升级至账本 v68 会留存 `ledger.before-v68.db`——从 v66 跨级升级时留存 `ledger.before-v67.db`——并在同一升级事务内安装 `compute_instance`、`compute_operation` 及 `node_pool.provider_binding_json`；`v68 → v71` 升级前留存 `ledger.before-v69.db`；生产放行前对独立脱机副本运行 `node scripts/rehearse-ledger-v71.ts --source <副本> --workdir <空隔离目录>` 核验 v68–v71 的 GO 判据，v66/v67 副本用 `node scripts/rehearse-ledger-v67.ts`；`tycho wiki migrate-v66` 在 v66 及之后的账本上都会核实并收敛页面索引与发布指针，拒绝未知未来版本（`v72+`），收尾被中断可重跑补齐）
- 绑定远端的 Wiki 在主机启动后，会在后台补推升级导出或上次停机前积压的提交（提交后自动非强制推送并核验远端 ref）；远端分叉或连接失败时，可在控制台 Wiki 页查看推送错误。
- **v60 知识离线迁移与 v61 升级的两条硬约束**：运行离线迁移脚本前先 `tycho stop`，或改用 SQLite 一致性快照当输入；系统 `/usr/bin/node` 低于 24 时，显式使用 Tycho 托管的 `~/.tycho/app/node/bin/node`（Node >= 24.3.0）。
- **全量命令与配置项速查** → [CLI 命令参考](reference/cli.md) · [全量配置项参考](reference/settings.md)
- **按症状排错与 `tycho doctor`** → [故障排查手册](reference/troubleshooting.md)

完整目录请访问 **[Tycho 文档中心](README.md)**。

## 反向代理的上传上限

用 Nginx 代理 Tycho 时，在转发到 Tycho 的 `location` 中设置 `client_max_body_size 0;`。如果需要保留代理层上限，请设为至少 `16m`。其他代理也应允许至少 16 MiB 的请求体。Nginx 默认的 `1m` 会在请求到达 Tycho 前拒绝大于 1 MiB 的截图并返回 413。[Nginx 指令参考](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)

Tycho Host 限制常规 API 请求体为 1 MiB、单张图片为 10 MiB、单个文件为 15 MiB。以 JSON 上传项目文件时，包含文件内容和元数据的请求体最多 16 MiB。完整配置见 [部署拓扑与远程访问](guide/remote-access.md)。
