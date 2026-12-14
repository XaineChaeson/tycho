# 部署与日常使用指南（已拆分为专题文档）

普通重启后，主机可以先响应查询。机器、算力池和负责人分别核实中断的工作。启动没有回执时查看原轮次，避免重复派发。备份恢复仍须完成清点并确认。

写库恢复后，总控和分管各自核对中断消息。若看到「待核实」，先[查原会话的操作记录](guide/operations.md#写库恢复后核对消息)。

同机公网 HTTPS 反代使用回环监听 `http.reverseProxyPort`。先经本机或 SSH 本地转发登录，在「系统 → 连接与渠道 → 远程接入」保存 HTTPS 对外地址和专用端口，重启 Host 后配置 Nginx；在已登录控制台放行新浏览器的六位码。下文的 SSH 门牌使用自己的 `gateway.localPort`。[同机 Nginx 配置与首次登录](guide/remote-access.md)


为了让你能更快找到对应场景的操作步骤，原 `docs/deploy.md` 已按任务阶段拆分为结构化的专题文档：

- **首次安装与 5 分钟跑通首条任务** → [快速上手指南](guide/quickstart.md)
- **公网云服务器（VPS + HTTPS）、Tailscale 与反向隧道门牌** → [部署拓扑与远程访问](guide/remote-access.md)
- **理解主机、节点、账本与安全边界** → [核心架构与安全边界](guide/architecture.md)
- **算力池节点版本**：在「机器 → 算力池」点「需处理」。换版失败时查看节点上报的原因；短命弹性节点可在 `tycho node join` 中开启 `--sync-release-before-join`，启动前凭池令牌只读校验 SHA-256 并一次性对齐主机发布包（不改变运行期零热更新语义），或更新启动镜像后在节点空闲时重启。
- **常驻 Linux 节点交回 systemd 托管**：首次或重新安装自启时若已有空闲手工客户端占锁，可运行 `tycho node service install --takeover` 立即优雅接管；已在线且装好本机 `systemd --user` 节点服务的机器，也可在控制台「机器」详情页点击「交回 systemd 托管」。
- **常驻算力池接入、短命节点更新与版本告警** → [账号池、档位与执行机器](guide/accounts-and-nodes.md)
- 执行器升级队列随账本备份。恢复后先在「系统」核实恢复卡，再让原节点连回。保留节点数据和安装日志。回退旧版 Tycho 前停用自动策略并核清所有在途升级，旧程序不会接手新队列。

- **执行器更新**：在「机器节点」比较版本并更新合格节点上的 CLI。某台机器有待核实轮次时，先核对该机现场。共享旧记录经 Host 核实已在异机结算、节点确认本机无相符进程后，会从待核实计数中移除。dsh 内置更新只适用于已核实的官方 npm 全局安装，桌面版从应用内更新。[执行器更新方式](executor-updaters.md)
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

## 在 v1.6.2 和 v1.6.3 之间换版

1. 停收新工作，等在途回合结束，核实完整备份。若已有升级在进行，先按原尝试核对结果。不要删锁或另开安装器。
2. 先升级主机，再核对节点跟版。用旧版 macOS 控制台升级时，让原服务保持运行，由安装器核实并停服。手动换版时，先停掉相关进程，避免新旧版本同时接管同一把锁。
3. 退回 v1.6.2 前同样要排空和备份。确认新版主机、负责人和相关安装器都已退出，核对安装记录与账本版本 71。保留当前账本、会话和锁旁的 `.reclaim` 文件。旧版缺少并发接管保护，只启动一次，用 `tycho status`、原会话和任务回执核实结果。

## 在 v1.6.1 和 v1.6.2 之间换版

账本沿用 71，节点协议沿用 7，无需迁移。桌面壳沿用 0.2.5。

1. 先停收新任务和输入，让已指定模型、强度或路由的输入处理完，再暂停派发。启动回执不明时，只查原轮次。无法确认是否启动就先别换版，也别另派一轮。
2. 在原项目按总控和分管分别核对「待核实」消息、已提交的操作和现场结果。保留记录，不要批量重发。核实完整备份后，先升级主机，再检查节点跟版。刷新控制台，在任务回执中分别核对请求和执行器确认的设置。
3. 退回 v1.6.1 前也要完成上述清点和备份。确认新版和负责人进程已退出，核对安装记录及账本版本 71，再切回旧程序，保留当前账本和会话。旧版仍可能选错候选或阻塞分管，先暂停受影响的组合，逐个检查分管队列。
4. 如果是为这次换版暂停派发，待主机、节点版本和在途工作核对无误后，到派发页点「恢复全站派发」，再恢复接收新输入。

## 授权发布与生产升级

在受信任部署机的 Tycho 源码检出中，以管理目标 Host 的系统用户运行下面的命令。填入一次授权的版本、完整主线提交、操作范围和目标。仅发布可在固定发布机运行。

```sh
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish --target github
# 发布并升级本机指定的 Host
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish-deploy --target "$ABSOLUTE_HOST_DATA"
```

目标须是已由服务管理器托管的 Host 的真实绝对数据目录。账本版本前进还须在同一次授权加上 `--allow-ledger-migration`。部署机使用已有 GitHub CLI 登录，需能读取 Actions、派发 Server Release 和写入发行版。地址、数据路径和 Host 登录凭据只留在部署机。

程序等待指定主线提交的 CI、Docs Pages 通过，在 Server Release 构建候选包，用上一稳定版和全新安装验证它。它核验桌面资产，将相同字节发布到正式下载地址，再下载复核 SHA-256。部署前验证备份，安装器排空、换版并观察健康，最后核对历史项目、任务、消息和运行回执。终端 JSON 和数据目录下的 `host-updates/promotion/` 记录这次上线。离线、手动跟版及失败节点在结果中单列。

中断后在同一操作机、同一用户下重跑原命令。保留 `~/.tycho-release/`（冻结资产和发布检查点）及 Host 的尝试记录。仅当冻结运行的检查失败且原因已排除时，在该运行重跑失败作业。已回退、同名资产冲突或安装意图缺少对应结果时，按具体错误核对 Host 的 `release.json` 和安装锁。后续授权 `publish-deploy` 需要原操作机、原用户和原检查点，目标主机也须在本机运行。

**发布机和主机分开时**，在发布机完成 `publish`，记下结果中的提交号和 `sha256`。另一台机器没有冻结候选，遇到已有标签或发行版会拒绝继续。在获准升级的主机上，从指定标签下载 `tycho.tar.gz` 和 `SHA256SUMS`，核对标签指向的提交，确认包的摘要与清单、发布结果都一致。核实完整备份，等正在进行的回合结束。确认账本版本相同后，用三段数字版本号和 64 位小写十六进制摘要执行 `tycho update --from ./tycho.tar.gz --expect-version "$VERSION" --expect-sha256 "$SHA256" --automatic`。

核对 `tycho version`、`tycho status`、恢复清点、原有对话、任务回执和节点版本，单独记录安装结果。发布机的检查点只证明 GitHub 发布结果。安装中断时，先核对原尝试，再决定怎么处理。

## 启动时有人正在接管锁

主机和恢复共用数据目录的 `lock`，安装操作用程序目录的 `install.lock`，节点用各自的 `client.lock`。看到正在接管，先用 `tycho status` 和相应机器的进程记录核对。已有实例正常运行就无需重试。接管者中断且已确认退出时，再单独重试原操作。不要只凭等待时间删锁。

进程还在但无法核实启动身份时，Tycho 会保留原锁。Linux 上请核对原机两边能否读到开机编号和进程启动时间。macOS 新锁用 UTC。旧锁只记了本地时间，只要进程号还在使用就会保留，不要靠切换时区重试。旧版省略机器编号仍可核实，机器编号损坏时请保留原文件，到原机核查。无法核实本机接入身份时，按提示用六位码放行。若要接管，先在原机确认原进程确实退出。

锁旁的 `.reclaim` 文件可以一直保留，文件存在本身不能证明有进程在运行。不要删除、替换或随清理脚本轮换它。原锁残缺、归属不明或来自其他机器时，保留现场并在原机核实。只用支持独占创建和 SQLite 文件锁的本地文件系统。手动替换或回退程序前，先确认相关进程都已停止，再单独启动目标版本。

## 从旧版 macOS 控制台升级

照常在控制台发起升级，保留原服务和开机自启配置。安装器接手时核实原服务，等工作收尾后再次核对，再由安装器停服。旧服务可能暂时显示“待核实”，请按原尝试查看结果，不要另开安装器或删除 `install.lock`。若提示原服务已更换，先对照服务状态、安装目录和这次升级记录，确认没有在途安装后再重新发起。无需改时区、改启动命令或手工填写时间。

## 升级中断后怎样核实

先运行 `tycho status`。保留数据目录里的 `release-intent.json` 和 `release.json`，再对照程序目录里的 `current`、`install.json` 和 `install.lock`。按同一个安装目标、轮次和尝试号核对。只看到批准记录，说明接手尚未得到确认。安装器的进程号和启动时间与锁相符时，让它继续。不要因为等得久就删锁、另开安装器或覆盖账本。

主机会在启动和后台巡检时核对交接。原服务已退出且安装器未接手，或安装器已在改动前退出，核实后会留下中断结果。核对通过后可重新发起升级。若已进入健康检查，正在运行的目标版本可重新核对安装记录、包、备份及服务健康并补写成功回执。切换中断、回退未完成或归属证据不全时保留现场，先核对管理器日志、实际服务和账本版本。迁移后回退仍须按备份恢复流程处理。

## 节点何时接新任务

托管节点准备换版时暂停接新任务，已交付的命令和在跑任务仍可回报。兼容节点缺包或下载失败时，可在本次重试等待期内继续接活。校验失败、安装失败、协议不符或缺少兼容证据时继续等待。目标版本报到后恢复正常派发。

macOS 上由本地看守直接启动的常驻客户端，核实两版程序兼容、独立看管进程和 Worker 身份、输出预留及工作区租约后，可保留原任务换版。请保留旧版本目录、Node 解释器和 `watch-pins`。Linux、Windows、由服务管理器托管的节点以及证据不足的轮次仍等空闲。远程负责人、登录及在途命令都要先结束。

## 节点托管工作树续跑

节点跟版后，已有普通检出留在原处。登记分支上提交并推送 HEAD 到远端 PR 分支无需迁移。自动恢复临时分支需要 Git 支持 `update-ref --stdin` 的 `symref-update`。若取源提示证据不足，先确认原进程已退出、没有活跃租约，对照上轮记录、`git worktree list --porcelain`、`git status --ignored` 和两边的提交。保留原分支和文件，归属不明时不要改引用或删登记。旧版缺证或分叉时，由维护者先备份现场，核实归属后处理。回退程序前先排空节点，已恢复的登记分支可照常使用，未恢复的跨分支现场会被旧版拒绝。详见[节点工作区约定](design/nodes.md)。

### 聊天选择的回退

回退到不能识别话题关联和模型选择的版本前，先停收新消息、排空已受理输入，撤销话题关联并清除对话和任务选择，备份账本。旧程序不会解释这些选择。见[话题与交接](design/chat-continuity.md)。

<a id="provider-probe"></a>

## 临时核对托管网关

主机和登记节点都需安装包含 `cli/provider-probe.ts` 的受信任发行版。老版本没有此入口。候选放在单独的操作系统用户和受限网络中，只准访问受信任节点的回环验收端口。隔离环境不可读主机、节点、钱包目录或进程，不可运行受信任端命令。关闭代理、HTTP 调试和请求体日志。仅允许已经核实归属且传输受保护的网关，明文 HTTP 只可在受保护的专网或可信回环内使用。不得让候选占用网关地址。

在安装版本目录中运行下列命令。先在主机用 inspect 核对项目、托管登录、登记 UID、完整地址、协议与两档模型和强度。确认符合项目授权后才可原样使用返回的版本。把批准返回的验收编号交给原登记节点的受信任操作员。节点既有连接地址须为 HTTPS 或本机 IPv4 回环 HTTP。

```sh
node cli/provider-probe.ts inspect "$HOST_DATA" "$PROJECT" "$LOGIN" "$MACHINE_UID"
node cli/provider-probe.ts approve "$HOST_DATA" "$PROJECT" "$LOGIN" "$MACHINE_UID" "$VERSION"
node cli/provider-probe.ts relay "$NODE_DATA" "$PROJECT" "$ID"
node cli/provider-probe.ts cancel "$HOST_DATA" "$ID"
```

最后一行供主机提前撤销。验收器仅可接收 relay 输出的回环地址和两个公开短词。只允许一个只读工具 `mcp__tycho__get_project`。按 `fixture-standard`、`fixture-light` 的顺序各发初始化、短词、复述，使用流式聊天协议。没有经过审阅的验收器时停止。回退时撤销未完成授权、停止 relay、清理隔离环境，按正常流程退回相容发行版。无需修改登录、数据库结构或生产负责人设置。预留后未确认的步骤按结果未知处理。

## Windows 常驻节点首次安装执行器

在「账号与机器 → 机器节点」或受阻任务的「派发诊断」点「重新核对」。已联网的 Windows 常驻节点即使还跑不了任务，也能核对 Codex CLI 和 Antigravity CLI（agy）。只有确实缺少命令时才会提供安装。核对机器和工具名称，确认后由节点运行官方安装器。

节点使用当前 Windows 用户的 PowerShell，无需全局 npm。默认入口为 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` 和 `%LOCALAPPDATA%\agy\bin\agy.exe`。安装器可能修改用户 PATH。节点重新读取环境并核对实际路径和版本。Gemini 使用 `agy`，请勿用 `gemini` 代替。

确认前按 Esc 即可取消。显示旧报告时，先升级节点再核对。命令无法启动、超时或版本核对失败时，检查原安装和权限。禁用或没有受支持的安装路径时，请在原机核对设置。断线后等原节点回传结果，别在别处重复安装。若明确失败，检查网络和写入权限，再重新核对。

## 原机恢复与可选协助

节点按自己的运行用户刷新 PATH。交互终端、ChatGPT Desktop、Codex Desktop 和 Antigravity 桌面版都不能证明命令可用。若默认位置的版本命令明确失败，可单独确认「修复」。主机等原节点核对后按原选择重新判断派发。登录、权限和依赖仍须分别处理。

首选已在线节点的出站通道。无需先派任务、安装 SSH 或开放端口。先点「重新核对」。找到可用命令就继续用。遇到权限不足、缺运行库、超时、版本格式未知或非默认安装，先由原机管理员恢复依赖、权限或原安装。修复会运行供应商当前的官方安装器，可能覆盖版本、更新用户 PATH。它不能保证恢复旧版本。需要退回时，由管理员用已核实的原版本安装包恢复原用户环境，再核对。

负责人用 `propose_config_change` 提交下列参数，再用 `list_config_actions` 传 `{"action_id":"machine.check"}` 查新报告时间。旧时间或离线只能说明上次状态。示例编号只作占位。

```json
{"action_id":"machine.check","params":{"machine_id":"desk"},"reason":"核对原节点命令","idempotency_key":"desk-check-1"}
```

首次安装或修复用 `executor.updates.run`，主人在配置提案中审核差异。示例为直连修复，首次安装改用 `install`，Antigravity CLI 的执行器编号是 `gemini`。每次新决定换一个幂等编号。

```json
{"action_id":"executor.updates.run","params":{"executor":"codex","machine_ids":["desk"],"task_id":"task-id","recovery":"repair"},"reason":"原机版本命令失败","idempotency_key":"desk-repair-1"}
```

只有已配受信 SSH 的项目才用协助。将两台常驻机器明确加入同一项目。Linux 或 macOS 协助机需要可用执行器和系统 OpenSSH。Windows 目标机须能以节点原用户在非交互环境调用同一份 tycho、访问同一节点数据目录。须已有经授权的公钥登录。在协助方节点身份目录中由管理员放置仅该用户可写的 `worker-assist.json`。示例值须换成实际登记、经独立渠道核对的 Ed25519 主机公钥和到期时间。不要在这里放私钥、口令或令牌。

```json
{"project":"project-id","helper":"helper-node-id","target":"target-node-id","executor":"codex","action":"repair","expires":0,"address":"example.invalid","port":22,"user":"nodeuser","hostKey":"BASE64_PUBLIC_KEY"}
```

`helper` 和 `target` 用节点登记编号。公钥仅填公开的 Base64 字段。`expires` 是 Unix 毫秒，0 表示已过期。在提案的 `params` 里同时加 `helper_id`（协助机器编号）、`host_key_sha256`（目标公钥的完整 `SHA256:…` 指纹）和 `expires_at`（ISO 8601，未来十分钟内且不超过本机授权）。仅协助核对时，两端动作都填 `check`。主机不接收地址和登录材料。协助机不读取个人 SSH 配置，使用既有默认密钥或本机代理，不转发。目标机只接收一次性确认。信任、用户、网络或授权不符时停止，绝不改走其他通道。要撤回，移除协助机授权及本机许可。已下发的操作无法撤销。

回执不明时先看原机更新记录。主机只自动追查原尝试两次，之后用「重新核对」再查。未确认安装器退出时保留占用，请管理员检查原机进程和记录，勿删除尝试文件或重复下发。重检只唤醒正常调度，任务已取消、暂停或失去授权时不会启动。
