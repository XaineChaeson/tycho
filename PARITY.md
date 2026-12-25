# 2.9.44 复现核对表

基准取自 ea8758d2 的 [操作清单](https://github.com/XaineChaeson/tycho/blob/ea8758d2/README.zh-CN.md)、[产品约束](https://github.com/XaineChaeson/tycho/blob/ea8758d2/PRODUCT.md)、[原生会话与工作区](https://github.com/XaineChaeson/tycho/blob/ea8758d2/docs/design/terminal-architecture.md)、[部署](https://github.com/XaineChaeson/tycho/blob/ea8758d2/docs/deploy.md)。下表记录重写过程中的差距。链接指向可复查的代码和用例。测试使用隔离环境，真实上线验收另记。

| 用户动作 | 新实现与验证入口 | 仍需补齐或实测 |
| --- | --- | --- |
| 主、子项目同目录并发，多窗口看同一话题、留草稿、重复发送与重连 | [投递](hub.ts)、[节点](node.ts)、[双窗口](tests/browser.test.ts)、[并发](tests/chain.test.ts)、[重启](tests/restart.test.ts) | 两端同时改设置、旧窗口防误投、历史未确认不重放、手机焦点和滚动、英文界面、分组拖动及历史链接 |
| 在当前话题预览并接入原线程，跨工具后接回 | [切换](web/chat.ts)、[工作](work.ts)、[客户端](mcp.ts) | 手填线程号新建话题不能替代预览和原话题换绑。需要保留绑定边界、原始要求、更正、撤回、两端最近答复和未决操作，确认后再交接 |
| Desktop 持有原线程时双向发言，过程实时可见，完成后折叠 | [Codex](drivers/codex.ts)、[真实 app-server 与隔离提供方](tests/codex.test.ts)、[呈现](web/timeline.ts) | 运行中原生队列收讫与结果分开。持有者空闲时须单独核对入队和启动时间，不能把释放后启动算作持有期间执行。需独立验收实际 Desktop 窗口、断连、分段回答、中断和仅有过程的回合 |
| 选择账号、机器、目录、模型、强度、权限，处理一次原生请求 | [登录归组](identity/groups.ts)、[控制项](drivers/codex-controls.ts)、[ACP](tests/acp.test.ts)、[Claude](tests/claude.test.ts)、[DSH](drivers/dsh.ts) | 分开显示实测值和下条选择，原生队列未支持的选项不得声称已应用。实机核对切换、订阅额度、托管账号、自定义网关、登录恢复、Turbo 生命周期及定时隔离 |
| 让客户端接手、修正、归还，收取协作信和批准设置 | [工作与协作 MCP](mcp.ts)、[外部 stdio](tests/mcp.test.ts)、[收件箱](web/modules/index.ts) | 常驻安装、跨项目动态资源发现、凭原投递号回信、分管交付、配置差异审批与安全卡、历史任务验收和恢复 |
| 留在原机借另一台机器执行，查回执、撤销授权 | [机器访问](hub.ts)、[节点查询](inspect.ts) | 项目授权和目录浏览不能代替另一台机器执行。核对双方登记与系统用户、持久操作编号、撤销、断线和未知结果不重发 |
| 换机带走暂存、未暂存、更名删除及勾选的新文件，再带回 | [快照](tests/transfer.test.ts)、[交接](handoff.ts)、[主机测试](tests/handoff.test.ts) | 当前为手动 Git 副本。补自动保存、离线取最后确认版、受保护内容排除、目标复用与回程、MCP 交还及写入互斥，核对登记根、体积和依赖差异 |
| Agent 通过 Git 和 MCP 维护 Wiki，分发个人技能 | [Git 冲突与授权](tests/wiki.test.ts)、[技能源](skills/index.ts)、[技能测试](tests/skills.test.ts) | 存量知识库和授权恢复、固定版本常驻输入和读取回执、技能镜像、同名个人安装保留及更新撤销 |
| 三种定时方式、关闭 Chat 后独立使用 Core | [计时器](work.ts)、[定时测试](tests/schedule.test.ts) | 逐条验证独立执行、跟进工作、接续原线程，含切换目标、过期、主机重启、补跑去重、后台与聊天并发、关闭 Chat 时仍可使用外部入口 |
| 企微报警及引用回复，一个联系人多个项目 | [外部事件](im/index.ts)、[隔离网关](tests/im.test.ts)、[渠道界面](web/modules/connections.ts) | 真实企微私聊和群聊往返、媒体及断线回执。核对签名来源只记录、指定原生队列或外部编排器的投递与查询，其他原有渠道需逐项比对 |
| 全新安装、远程访问、配对、桌面应用与更新 | [启动](main.ts)、[浏览器登录](server.ts)、[构建](package.json) | 安装包、常驻服务、设备放行、远程连接、桌面桥、节点与执行器跟版及回退需端到端验证 |
| 存量升级且独立原生会话持续运行 | [只读导入](legacy.ts)、[重写约束](DESIGN.md) | 在离线副本核对项目、目录、线程、消息、文件、Wiki、技能、凭据、待办、定时和回执。导入缺口须逐项解决，核对增量并演练保留新写入的回退 |

## 启用前的实证

1. 记录同一候选的产品和测试物理行数、构建版本、定向回归和最终集成结果。不能借用旧版或其他候选的通过记录。
2. 在「交接核对」「交接回执」做 CUA。核对原线程号、消息编号、进度、回合结束和回复归属，保留持有中与释放后的独立证据。禁止用业务会话做试投。
3. 在隔离副本完成数据与回退核验。换版仅等待 Tycho 自己承接的在途投递、执行、复制和写入。独立原生客户端和观察进度不参与排空。切换后核实主机、节点和原回执，状态不明时不重放。
