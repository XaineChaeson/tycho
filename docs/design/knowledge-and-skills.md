# 知识与技能：经验进入下一次工作

读者：主人和实现者。状态：**已落地（账本 v66）**。知识只有一个存放处——主机数据目录里的 Git Markdown Wiki（默认 `<dataDir>/wiki/`，零配置）；技能是与它正交的技能目录加账本绑定。按终态写，不做过渡兼容。

## 结论

1. **知识只有一个存放处：主机数据目录里的 Git Markdown Wiki。** 默认 `<dataDir>/wiki/`，零配置：`service/wiki.ts` 的 `ensureDefaultVault` 在没有库时建库（默认名「本地 Wiki」，分支 `main`，`default_access: all_projects`，目录前缀 `global/`、`projects/{project_slug}/` 和 `index.md`、`SCHEMA.md`），写好骨架后提交；目录里已经有别的东西就报错，不覆盖。库可以绑一个远端仓库（`remote_url` 规范化后 clone）：配了远端的库，每次提交后自动推送（**非强制**），推送后读远端 ref 证明它真的持有这次提交；没配远端的库只在本地提交，并如实标成「仅本地」。
2. **页面就是 Git 里的 Markdown 文件。** 文首 frontmatter 写 `title`、`summary`、`owner`、`scope`、`status`、`review_after`、`superseded_by`、`loading`、`projects`、`machines`；`## My Notes` 和 `<!-- tycho:human-locked -->` 区块是主人手写、自动写入碰不得的人类锁定区（`shared/wiki.ts` 的 `extractHumanLockedSections`、`findViolatedHumanLockedSection`）。一次写入过四道硬护栏（§2），按页 CAS。
3. **写入只有单轨：校验通过就直接提交。** 没有提案队列、没有审批、没有按目录的写策略，也没有旧的写策略列与自动推送开关。`service/wiki.ts` 的 `submitUpdate` 是唯一写入口，过四道硬护栏后成为一次 Git 提交，控制台在**变更记录（Audit Feed）**里一键 `revert`（`revertCommit` 走 `git revert`，永不重写历史）。
4. **对外只有四个统一工具。** `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`，一份实现（`service/library.ts`）；Router、项目总控和 Worker 的 MCP 说的是同一套（`tycho wiki-mcp`，服务名 `tycho-wiki`）。读和写是两种授权（`shared/wiki.ts` 的 `WIKI_GRANTS`），复核轮只给 `read`（`service/http.ts` 的 `runKnowledgeMcpSpec`）。工具对着调用方绑定的项目授权，参数放不宽（`service/library.ts` 顶部）。
5. **技能与知识正交。** 正本是主机目录 `<dataDir>/skills/<slug>/SKILL.md`（`service/skill-catalog.ts` 的 `scanSkillDirectory`）；账本里只有绑定——是否启用、加载方式、项目范围、机器范围（`shared/skill-catalog.ts` 的 `SkillRegistryBinding`），写口只有 `PUT /api/skills/registry/:slug`。Git 技能源是另一个对象 `skill_source`（`shared/skill-sources.ts`），按间隔同步进本机技能目录；执行器自己装在机器上的技能按机器各算一条，不属账本。
6. **出口按作用域和加载方式选。** 派给 Worker 的一轮用快照：常驻页正文进 brief，按需页只给目录，正文在没有 Wiki MCP 时才作为快照文件送达，技能按适用集合给（§4.1）。总控每开一个新执行器上下文拿一次常驻正文和其余页的目录（§4.2）；tycho 之外的会话经 `tycho-wiki` MCP 读（§4.3）。

任务页的「任务反馈」是线索：值得复用、太慢、结论错误，连同任务及来源轮次的修订进既有变更记录，总控用 `get_task` 读回。反馈本身不进 Wiki；要留下经验，就用 `write_wiki` 写成或改一篇页面，校验通过即提交（§2）。

账本 v61 把页面作用域（`loading` / `projects` / `machines`）和默认库标记（`is_default`）写成 `wiki_vault` / `wiki_page` 的列。账本 v66 退役了旧的 propose 审批流：旧的提案表及其索引、库上的写策略与自动推送开关、授权上的提议权与跨房间只读开关全部删除；授权改用 `write_path_prefixes_json` 表达写权，新增提交账 `wiki_commit`（§6）。元数据与操作约定见[领域 Wiki 指南](../guide/knowledge-and-skills.md)。

## 1. 对象

| 对象 | 是什么 | 存在哪 |
|---|---|---|
| 库（vault） | 一个 Git Markdown 仓库加一条发布分支 | `wiki_vault`：`repo_path`、`remote_url`、`branch`、`default_access`、`default_path_prefixes_json`、`is_default` |
| 页面（page） | 库里一篇 Markdown，编号在库内唯一 | `wiki_page`：`path`、`title`、`summary`、`body`、`owner`、`scope`、`status`、`review_after`、`superseded_by`、`content_sha256`、`commit_sha`、`mutation_version`、`loading`、`projects_json`、`machines_json` |
| 授权（grant） | 一个项目对一份库的读范围与写权 | `wiki_grant`：`pinned_commit`、`path_prefixes`（读范围）、`write_path_prefixes_json`（写权） |
| 提交（commit） | 一次已经落地的写入，Audit Feed 的一行 | `wiki_commit`：`commit_sha`、`parent_sha`、`at`、`actor_ref`、`origin`、`operation_key`、`reverts_sha`、`summary`、`paths_json` |
| 技能（skill） | 主机技能目录里一份 `SKILL.md` 加一条绑定 | 磁盘 `<dataDir>/skills/<slug>/SKILL.md`，绑定在设置项 `skill_registry` |
| Git 技能源（skill_source） | 从远端 Git 仓库同步技能目录 | `skill_source`：仓库、分支、子路径、间隔、包含的 slug、同步结果 |

页面的字段由 frontmatter 决定（`shared/wiki.ts` 的 `parseWikiMarkdown`）：

- **编号**：frontmatter 的 `id`，没写就用路径去掉 `.md`（`defaultPageIdFromPath`）。改动页面必须保留编号，编号也不能已经属于另一条路径。
- **加载方式** `loading`：`resident` 或 `on_demand`（`WIKI_LOADINGS`）。常驻页只要适用，正文随每一轮送达；按需页只给标题和摘要，正文另取。
- **作用域** `projects`：frontmatter 没写、写 `['*']`、或写一组项目编号，由 `wikiProjectMatches` 判定；`machines` 同理，不写就是不限机器。
- **状态** `status`：`draft` / `active` / `disputed` / `deprecated`（`WIKI_PAGE_STATUSES`）；`review_after` 是复核期限，`superseded_by` 指向替代页。
- **正文与锁定区**：正文是 Markdown；`## My Notes` 整段和 `<!-- tycho:human-locked -->…<!-- /tycho:human-locked -->` 区块是主人手写的，写入不许改也不许删。
- **页级 CAS 的两把锁**：`content_sha256` 是页面内容的摘要，`mutation_version` 只在内容变时加一（`syncVault`）。`read_wiki` 把这一页的这两把锁和提交一起给出，写入带上它们，对不上就报 `stale_snapshot`。

运行状态不进 Wiki：实例地址、待合分支、账号歇到几点这类内容，从现有对象里查。技能是 Markdown 说明，不是插件，不带 hooks、权限或后台执行；需要脚本时，引用项目仓库里随代码一起管理的脚本。

### 1.1 组织：库、目录与页面作用域

| 属性 | 回答什么 | 取值 | 谁用它 |
|---|---|---|---|
| 库 | 哪个仓库、推到哪 | 一个 Git 仓库、一条发布分支、一个远端 | 同步、推送、备份 |
| 目录前缀 | 谁读得到、谁能写哪一段 | 授权前缀；`{project_slug}` 按项目展开 | 授权范围与写入归属 |
| 页面作用域 | 哪些项目、哪些机器该用它 | `projects` / `machines` | 派发与检索时挑页面 |
| 加载方式 | 什么时候进上下文 | 常驻 / 按需 | 生成快照与总控材料 |

不建层级，也不设"领域"这一类对象：

- **会出问题的是每一轮带了多少，不是库里有多少。** 同时生效的指令越多越容易被漏掉，和目标主题相近的干扰内容最伤（附录）。所以要管住的是"常驻"那部分；"一组项目"让只适用于两三个项目的页面不必升成全局；"按需"让参考类的内容不占常驻。
- **页面就是路径，深度不表达语义。** `global/`、`projects/<项目>/`、`env/`、`playbooks/` 只是前缀，可见由库的 `default_path_prefixes` 加上项目授权的 `path_prefixes` 决定。真要跨页面归纳，可以另加一个能随时重建的摘要索引，不改正本的组织。
- **项目在自己的房间里写。** `all_projects` 的库给每个项目开 `projects/{project_slug}/`：读走默认访问，写只落在本项目房间或授权里显式写权的前缀（§2）。**读与上下文分家。** 授权的目录前缀决定这个项目的默认上下文（常驻注入、默认目录、默认 `search_wiki`）与可写范围；调用方**自己点名**一个位置时——`list_wiki` 的 `path_prefix`、`search_wiki` 的 `include_other_rooms`、`read_wiki` 的引用——常规回合按需读所在库整库。判定只有 `shared/wiki.ts` 的 `wikiProjectReachesPath`（`readScope`）与 `wikiPageReadableByProject` 一处：`readScope === 'vault'` 是常规回合的按需读整库，`'project'` 是默认范围与外部入站回合的收窄（授权前缀 + 本项目房间，再按页面自己的 `projects` 判可见）。`wikiPageVisibleToProject` 保持严格语义，默认注入与默认检索一个字都不变。真正的硬边界是**物理分仓**：没被本项目挂载的另一台 Wiki 仓库（`granted_only` 且没有授权）读不到、列不出、检索不到、也写不进去；`write_wiki` 从不参与 `readScope`，`projects/<别的项目>/` 一律硬拒。
- **库级的默认访问是"frontmatter 没写时"的答案。** 页面没写 `projects` 时，它算不算全局由库的 `default_access` 和 `default_path_prefixes` 决定（`isGlobalWikiPage`）；写了就按页面自己的来。

### 1.2 外部维护的知识和技能

执行者实际读到的东西，不只来自 tycho 的 Wiki 和技能目录。归属只分两种：**tycho 接受正文修改的**，和**外部维护的**。后者 tycho 不建立第二份可编辑的正本，也不认任何具体的分发渠道；快照里的不可变留档不算第二份正本。

外部维护的内容怎样到达一轮，常见的有下面几种（举例，不是穷尽）：

| 到达方式 | 例子 | tycho 做什么 |
|---|---|---|
| 随项目代码到达 | 仓库里的指令文件、技能目录、文档 | 什么都不做：由执行器按自己的规则加载。快照里的代码提交号记下了被提交、被打包的那部分；仓库外的链接目标、外部引用、运行时生成的内容不在其中 |
| 机器上的执行器环境 | 用户级技能、插件、执行器自己的配置，不论从哪里装来 | 不管理、不屏蔽，也不据此派发：照常生效。机器上报执行器时按适配器声明的问法问它的配置（`shared/machine-inputs.ts` 的 `CONFIG_KINDS`：全局指令、MCP、随登录来的远端连接器、技能、插件），派发时记进快照的 `machine_inputs.config`，只报名字或"问不出来"的原因（`runner/snapshot.ts` 的 `configOf`）；适配器声明不问的（`unasked`，例如 Claude 的 `mcp list` 会把服务器起起来做检查）写未知。报告不了的就是未知，不把"没报告"当成"没有" |
| tycho 平台自带 | 给执行者的交付约定：产物放哪、派生的机器怎么报告销毁 | 随发布包走，由快照生成器按条件写进 brief（`runner/conventions.ts`）；它是平台协议的一部分，跟着代码版本变，不经主人批准 |

- 同一份内容的两种身份不冲突：正文在哪改，就归谁。主机技能目录里的 `SKILL.md` 是技能的正本；改成在别处维护，它才是外部的。
- 想改一份技能，改主机的 `<dataDir>/skills/<slug>/SKILL.md`，或者改它的绑定（`PUT /api/skills/registry/:slug`）。Git 技能源同步来的技能，正本在源仓库；本机目录里的是同步出来的内容，本地同名真实目录不会被覆盖，而是列为跳过并写明原因（`service/skill-sources.ts` 的 `projectSkills`）。
- 不按"机器上装了什么技能"挑机器：可见的技能还取决于账号、工作目录、插件启用和会话状态，名字在不同执行器之间也不是同一个身份。真有任务离不开某个外部技能时，再看它要的是一份技能文档（那就随任务提供）、一个工具依赖、还是一项机器能力。

### 1.3 记忆

"记忆"在 agent 的文献和产品里指几件不同的事，tycho 不为它另设对象，而是逐一落到已有的归属：

| 说的是 | 在 tycho 里 |
|---|---|
| 这一轮的上下文（工作记忆） | 归执行器，tycho 不自研 |
| 发生过什么（情景记忆） | 账本：Run、回执、时间线、日志，本来就是正本，也是写 Wiki 页面时要引的证据 |
| 学到了什么、怎么做（语义与程序性记忆） | 知识是 Wiki 页面，技能是技能目录加绑定 |
| 主人的偏好和交互约定（用户画像） | 主人写进全局常驻页的知识 |
| 同一件事做到一半（接续） | 执行器会话续接，加上任务修订、历史与回执进下一轮 brief |
| 将来要做什么 | 任务、预约、待送达的插话 |

保存了经历不等于能跨任务回忆起它。以后真出现"找上次类似的事"这类需求，先给现有的 Run、任务和证据加查询入口，再看检索够不够，不为此另建记忆对象。

**执行器自带的持久记忆**（执行器自己写、下次启动自己读的笔记）归执行器，和机器上它的其余配置一样透传：

- **照常读写。** 快照的 `machine_inputs.memory` 按适配器声明的范围写：无、只在任务内、跨任务、还是说不清（`runner/snapshot.ts` 的 `memoryOf`；范围由 `adapters/types.ts` 的 `memory` 声明）。tycho 不再为某一轮把它关掉。
- **它不是 tycho 的知识。** tycho 不读它、不迁它、不担保它对不对。跨任务的经验要成为 tycho 的知识，只有写成一页 Wiki 这一条路；`write_wiki` 校验通过即提交（§2）。
- **tycho 之外的会话**：执行器自己的笔记归执行器管，tycho 不承诺它是会话私有的；只有写进 Wiki 页面的内容才是 tycho 的知识。

**人格不另设对象。** 长期陪伴型 agent 常有一份"语气、立场、身份"文件，而且 agent 能自己改它。tycho 不需要：执行者一轮就结束，按 brief 用原生工具工作；总控需要的是稳定的交互约定（用什么语言、先给结论、什么时候打扰主人、怎么报告不确定），这些是主人写进全局常驻页的知识；名字之类的展示属于设置。

## 2. 写入：四道硬护栏与单轨提交

写入口只有一处：`service/wiki.ts` 的 `submitUpdate`（`deprecatePage` 走同一条路）。Worker 和总控经 `write_wiki`（`service/library.ts`）调用它，控制台经页面直写路由调用它，本机 CLI 的 `tycho wiki revert|push` 走同一套 Git 操作。参数是 `vault_id`（不填就用默认或唯一可写的那份，`writableVaultFor`）、`path`、`content`、`base_content_sha256`、`base_mutation_version`（或 `base_commit` / `base_blob`）、`operation_key`；废弃时用 `action: deprecate` 加 `superseded_by`。

`read_wiki` 从获准的 Git 版本返回标准元数据与 `raw_frontmatter`。读取 Git blob 后、返回正文和元数据前，服务按当时的授权复核。原始 YAML 保留解析字段之外的扩展键和写法。写入继承省略的顶层字段原文，再用合并后的元数据检查页面编号、写入归属与访问范围。显式提交的字段覆盖旧值，可选字段按各自语义接受 `[]` 或 `null`。

项目房间的空 `owner` 优先沿用旧值，其次取可信提交者，空 `scope` 取房间编号。共享页的有效 `owner` 和 `scope` 受清空保护。缺少 `scope` 时可从非空 `projects` 推导。仍有缺项时返回结构化 `warnings`，其中 `missing_fields` 标出缺项。同步外部 Git 只更新索引和报告。

每次写入与每次回退都按同一个次序过四道硬护栏（`service/wiki.ts` 的 `checkUpdate`）：

1. **写入归属。** 只写本项目房间 `projects/<本项目>/`，或 `write_path_prefixes_json` 里显式授权的前缀。`projects/<别的项目>/` 是别人的房间，任何授权都写不进去，直接 `InputError` 拒绝，绝不静默收窄成别的路径。
2. **凭据扫描。** `assertNoWikiSecrets` 查提交的原文、归一化结果和说明。正文不能为空，最大 256 KiB。
3. **人类锁定区。** 原来有的 `## My Notes` 或 `<!-- tycho:human-locked -->` 区块被改掉或删掉就拒收（`findViolatedHumanLockedSection`）。
4. **`external` 硬只读。** 来自外部入站批次的回合（`readScope === 'project'`）拒绝一切写入；前三关都通过也一样拒。

页级 CAS 是提交通道的一部分：提交时核对请求给出的 `base_content_sha256` / `base_mutation_version`，以及基准提交（`base_commit`，默认当前 `published_commit`）中目标路径的 Git blob。对不上就抛 `stale_snapshot`，请重读该页再提交。同一个 `operation_key` 重复提交只被认领一次，绝不会成为第二次提交。

废弃不删页：`deprecatePage` 把 `status: deprecated` 和可选的 `superseded_by` 合进现有 frontmatter，正文其余部分原样不动（`withFrontmatter`），所以四道护栏原样适用。

## 3. 提交、Audit Feed 与回退

`submitUpdate` 成功即返回 `{ status: 'applied', commit, page_id, path, title, operation_key, warnings? }`。`write_wiki` 相应地只报 `mode: committed`（带提交号与 `revertable: true`），不再有 `mode: proposed`；`read_wiki` / `list_wiki` 也不再返回旧的写策略字段。

- **提交。** 一次写入在按库串行的队列里成为一次 Git 提交，提交信息记下页面、说明与提交者（trailer `Tycho-Actor` / `Tycho-Project`；`operation_key` 非空时再加一条专用 trailer）。`operation_key` 相同时按标记认领，绝不重复提交。
- **推送。** 配了 `remote_url` 的库在提交后自动推送，**非强制**：远端领先或分叉时暂停推送、保留本地提交并给出明确错误，等主人处理。推送后读远端 ref（`git ls-remote`）证明它确实持有这次提交，再把结果入账。没配远端的库只在本地提交，`pushVault` 返回 `status: 'no_remote'`，控制台据此显示「仅本地」。
- **Audit Feed。** 每次提交写一行 `wiki_commit`（`commit_sha`、`parent_sha`、`at`、`actor_ref`、`origin`、`operation_key`、`reverts_sha`、`summary`、`paths_json`），按 `(vault_id, at, commit_sha)` 分页、可按路径筛选、不输出正文。控制台的变更记录与 CLI 的 `tycho wiki log` 都读它。
- **回退。** `revertCommit` 对某次提交跑 `git revert --no-edit`，**不重写历史**；它对这次提交碰过的每一页重跑四道硬护栏和页级 CAS，过不了就拒绝；成功后在新的 `wiki_commit` 行上记 `reverts_sha` 指向被回退的那次提交，再按同一套推送规则推送并核验远端 ref。
- **控制台 `#/wiki`** 管：库的增删改与默认库、页面读者标记（常驻/按需）、**变更记录（Audit Feed）列表与逐条一键 `revert`**（`POST /api/wiki/vaults/:id/revert`）、**项目可写前缀**（`write_path_prefixes`）、lint/巡检/同步/推送，以及项目读授权的路径前缀与可选 `pinned_commit`。

## 4. 出口

### 4.1 tycho 派出的每一轮

- **怎么选。** 派发前 `service/dispatcher.ts` 调 `fitWikiForRound`（`service/wiki-brief.ts`），按任务的项目、机器和分管的 `wiki_prefixes` 挑页面：非 `deprecated`、路径在库的生效前缀内、`projects` 匹配项目、机器的轮次只看 `machines` 不限或含自己的页面（`scoped`）。结果冻结进快照：`sections`、`files`、每份库的 `pins`（`runner/snapshot.ts` 的 `RoundWiki`）。项目为空的任务不拟合 Wiki；复核轮走它自己的绑定，也不夹带作者的报告。
- **常驻与按需。** 常驻页正文进 brief 的 `## Wiki` 段；其余页只给一行目录（标题、引用、摘要），页面多到放不下时折成目录计数。这一轮有 Wiki MCP 时正文由工具按需读；没有 MCP 时，按需页正文另存成快照文件 `wiki/<哈希>.md`，目录行注明文件路径（`fitWikiForRound` 的 `hasWikiMcp` 分支）。
- **技能。** Host 用同一条规则授权节点清单与包下载。只有启用、项目范围为全局且机器绑定允许的技能进入共享 HOME。客户端增量拉包，Windows 用 junction，POSIX 用目录软链。镜像摘要记包，按执行器报告的 `native` 记已核实的入口。保留本机同名技能，缺链会在定期扫描时用原包修复。
- **随轮交付。** 项目限定技能只按项目和机器绑定给授权轮次。未确认当前原生版本时，支持本轮读取的 Worker 按目录用 `read_skill` 读取。其余按快照预算送达，正文在 `skills/<slug>/SKILL.md`，引用卡保留相对路径。需要冻结的机器范围随原材料入账。历史轮次继续读取当时冻结的 brief 和技能文件。
- **四个预算。** 都登记成设置项，按 UTF-8 字节或字符算最终生成的输入（`service/wiki-limits.ts` 把三个 KiB 项换成字节）：

  | 设置项 | 默认值 | 管什么 |
  |---|---|---|
  | `wiki.briefLimitKb` | 24 | brief 里的 Wiki 常驻正文与目录，以及技能段（常驻技能正文与按需目录）；两段合起来算一个预算 |
  | `wiki.snapshotLimitKb` | 512 | 快照里的 Wiki 页面文件与技能正文文件合计 |
  | `wiki.entryLimitKb` | 32 | 单篇页面或单份技能在这一轮副本里的正文；写入的硬上限是 256 KiB |
  | `wiki.catalogTriggerMaxChars` | 120 | 目录行里摘要保留的字符数 |

  两段共用一个 `wiki.briefLimitKb`：`service/dispatcher.ts` 先把 Wiki 拟到整个预算，`fitSkillsForRound` 拿到剩下的一段（`taken`），所以两段之和不会超过这个数。超限的次序：Wiki 先把较长的常驻页收进目录或折成目录计数，再截断说明；技能先把较长的常驻技能折成目录行，再把放不下的快照文件省掉（目录行改写「快照体积受限，正文未附带」，绝不指向没写下来的文件）；仍超就截断说明，切口写 `…（Tycho 已截断）`，仍保留引用与提交号继续派发，不整轮撤下（`fitWikiForRound` 的 `render`、`fitSkillsForRound`）。每一步都在 brief 里以 `> 注意：…` 或 Wiki 的 `> Wiki 超出预算…` 说明，降级从不悄悄发生。
- **brief 的顺序**（`runner/snapshot.ts` 的 `renderBrief`）：目标、验收标准、范围、Wiki 与技能材料、协作区（本项目的 `wiki_vaults`）、平台的派生机器约定、来源、项目参考文件、语言、资料、回执。先后不代表后面的覆盖前面的：知识不能悄悄改验收要求，要改就改任务修订。
- **重开会话。** 一轮适用的页面修订集合或加载方式变了，下一轮就重开执行器会话（工作目录保留），这样已经退役的规则不会在旧会话里继续生效。授权技能集合、版本或交付入口变化均重开会话，包括无 Wiki 时移除最后一项。冻结的读取版本与原生入口绑定原登记，不能直接搬到另一台机器续用。
- **续接。** 新轮按当轮授权重新拟合。按冻结的 Wiki、技能和读取能力比对变更，有补充时写入 `followup.md`。没有补充时直接点名新简报与历史。挂载计划看执行器注入能力与外部隔离，节点到启动时才知道实际挂载是否成功。为此，按项目专属页规则预留受限文件回退，共享页面不额外复制。未核实的全局镜像版本保留随轮回退，本机自有同名入口优先。

### 4.2 总控

Host 与节点的恢复材料和随消息另加的目录共用 `router.materialKb`，不限制主人消息。完整、部分、未送、清空分记。按当前项目、负责人、权限域、上下文、登录和会话核对确认摘要。仅成功回执可按原摘要更新开放上下文，迟到确认不覆盖新状态。同包任务原话仅在编号、时间、状态和原文一致且完整依据已预留时用 `text_from` 引用。

Worker 的目录折叠后，项目页路径随 `wiki/index.json` 冻结。索引与正文共同占用快照预算，剩余空间才给技能。历史轮次没有冻结索引时，回放不临时增补文件。

负责人 `list_wiki(catalog_version, offset?)` 按原排序与范围重新核对目录，版本是目录原文的 SHA-256。首读也可用 `current`。返回 `catalog_version`、`text` 和下一段的 `next_offset`（UTF-16 位置，末段为 null），每段正文至多 8192 UTF-8 字节。变更后拒绝拼接旧段。变更提示可列新增行，撤下项不再重述。原生上下文没有可靠的差量解码回执，紧凑提示只确认入口，不确认读全。原查询、检索与正文工具保留。

- **带着什么。** 每个项目有自己的总控（[project-sessions.md](project-sessions.md) §3）。它每开一个新执行器上下文，从 `service/router-material.ts` 的 `routerMaterial` 拿恢复材料：`routerWikiMaterial` 把常驻页全文写进 `[tycho Wiki] 常驻页面`，其余每一页写一行 `[tycho Wiki] 目录（正文用 read_wiki 读，检索用 search_wiki）`；同一份材料（`routerKnowledgeMaterial`）也用于控制台的注入预览。负责人可在控制台「技能」查阅目录。登记的技能按项目和机器范围原生发现或随执行轮次交付。这份材料按「谁读得到这一页」挑页面：库的授权加房间归属（`wikiProjectReachesPath` 的默认范围），再加页面自己 `projects` 的可见范围（`wikiProjectMatches`）——与本项目那一轮的 brief 同一套判定，另一个项目的房间和点名了别的项目的共用页都不进这份材料。分管自己的 `wiki_prefixes` 只把页面排到前面，不决定它读不读得到（`boosted`）。**材料只给目录不等同于读不到**：总控与 Worker 拿到的是同一份严格的默认范围，而它们自己点名时可以用四个工具按需读整库（`WikiReadScope`，§4.1）。
- **集合变了就换。** 每次发消息前核对常驻引用集合（`routerWikiCitations`，只读账本的页面索引，不读页面正文、不等 Git）；集合变了就换上下文或重发材料。目录行的摘要按 `wiki.catalogTriggerMaxChars` 截断，切口写 `…（tycho 截断）`。
- **按需读取。** 用 `read_wiki` / `search_wiki` 读正文与检索；总控手里就是 `service/library.ts` 那一份实现（`service/tools.ts` 的 `wikiTools`），读和写两种授权都有。写要走同一个 `write_wiki`，校验通过即提交。

### 4.3 tycho 之外的会话（Claude、Codex、dsh）

- **一个 stdio MCP。** `tycho wiki-mcp`（`service/knowledge-mcp.ts`，零依赖）：主机本机走对内监听的 `/api/wiki/mcp`（只认回环地址和知识令牌）；接入的机器加 `--node`，走 `/api/node/wiki/mcp`（机器令牌加 `X-Tycho-Wiki-Token`）。服务名是 `tycho-wiki`，工具就是那四个，授权读或读写。
- **令牌是每轮临时的。** 派发一轮时按这一轮的项目和机器签发（`service/http.ts` 的 `runKnowledgeMcpSpec`、`service/run-knowledge-auth.ts`），复核轮只给 `read`；轮次结束或超时立即吊销。派出的轮次零配置挂上同一个 MCP（`node/watch.ts` 的 `prepareKnowledgeMcpInjection`：Claude 用 `--mcp-config`，Codex 用 `-c mcp_servers.tycho_wiki...`），令牌只写进 0o600 的文件，进程结束就删；dsh 和 Gemini 不自动挂，要用手工配置的 stdio 入口。
- **流式也在。** `POST /api/wiki/mcp/stream` 与 `/api/node/wiki/mcp/stream` 直接说 Streamable HTTP MCP。
- **必须如实承认的边界。** tycho 能证明工具返回了什么，但不能保证一个不归它派发的会话一定会去读、会遵守。服务不可用时明确说"知识服务不可用"，没查到时明确说"在这个范围内没找到"（`notFoundInScope` / `serviceUnavailable`），不悄悄退回去读旧的记忆文件。

## 5. 维护：lint、巡检、同步与推送

- **lint**（`lintVault`）：逐页查断链（`[[wikilink]]` 没命中任何页面，算 error）、缺 `owner` 或 `scope`、`status: disputed`、超过 `review_after`、`deprecated` 却没写 `superseded_by`；增量时只查改动的页面和指向它的 1 跳反向链接（`syncVault` 之后调 `lintVault(vault.id, changed)`）。
- **巡检**（`patrolVault` / `patrolAll`）：先按需同步远端，再全量 lint，把 `sync_error` / `push_error` 一起算进问题数，写 `last_patrol_at` / `last_patrol_issues` / `last_patrol_summary`。主机后台按 `wiki.patrolIntervalMs`（默认 6 小时，填 0 关闭）对全部库跑，`wiki.patrolSyncRemote`（默认开）决定巡检前拉不拉远端；不绑项目、不耗模型额度。手动入口是 `POST /api/wiki/patrol` 和控制台 `#/wiki`。
- **同步**（`syncVault`）：从上次的 `published_commit` 到目标提交做增量索引（`git diff` 找出改动的 Markdown，逐个读 blob），维护每页的 `content_sha256`、`commit_sha`、`mutation_version`（只有内容变才加一）、`dirty`；远端分叉时报"分叉"，不做强推（`WIKI_FORK_CONFLICT_MARK`）。读历史提交走 `dataDir/wiki-pinned/<库>-<提交>.json` 的固定目录缓存（`pagesAtCommit`），不读脏工作区。
- **推送**（`pushVault`）：配了 `remote_url` 的库在提交后和 Host 启动时共用后台推送队列，一律**非强制**。没配远端就明说「没有配远端」，不报错。每次推送后读远端 ref 核验它确实持有目标提交，失败写 `push_error` 等下次。启动补推跳过已登记推送成功或已由目标远端跟踪分支包含的发布提交。推送成功入账后，若 `origin` 的拉取地址对应本次推送目标，主机会快进本地 `origin/<branch>` 跟踪引用；与并发同步冲突时保留同步结果。
- **备份**（`service/wiki-backup.ts`）：对每个受管库做 `git bundle`，连同账本钉住的提交（已发布提交 `published_commit`、授权锁定的 `pinned_commit`）一起打包；恢复时先验证每个 bundle 再安装，已有检出原样停到一边。

### 5.1 有证据的自动整理（Wave 2E-9）

各项目将值得保留的证据、复核标准和周期写入自己的 Wiki 房间。主人可在项目「定时」中维护提示与周期，也可在对话中明确提出写入。

全局机械整理默认关闭。主人在记忆库「巡检与远端」打开自动整理设置，启用 `wiki.consolidationEnabled` 后，Host 通过 `service/wiki-consolidation.ts` 把 `service/ledger-consolidation-store.ts`（`ConsolidationStore` / `ConsolidationSourceReader`，保留两阶段 SQL 分页下推，绝不退回全表扫描 `run.snapshot_json`）与 `service/consolidation.ts`（`runConsolidation`）接入实时服务；存储与读取器经 `Db` 句柄按需重绑透明兼容降级恢复（`Db.reopen()`）。既有只读巡检 Worker（`patrolVault` / `patrolAll`）保持只报告、零写入行为不变，沿用已有的整理表。

- **首版结构化提取边界。** 只提取具备明确 claim/正文与可复核出处的结构化结论：主人决策（`approval`，含修订覆盖）、已采纳 Run（含回执提交记录、运行报告与独立通过复核印证，自动剔除未采纳/失败轮次、`run.settle_late` 及 `tellRouter` 生命周期通知回声）与显式任务反馈（`task.feedback` 的 `reuse` → `procedure`、`slow`/`incorrect` → `pitfall`，标记 `incorrect` 的轮次不再产出正向事实）。普通聊天消息首版不单独建页，仅作证据与主人确认原件。普通事实须 ≥2 份不同非外部证据，主人决策须主人原件，外部来源污染的结论须同证据集绑定确认过的主人原件才可放行。
- **三大触发边界与故障隔离。**
  1. **维护时钟（`nightly`）**：`service/main.ts` 按设置项 `wiki.consolidationIntervalMs`（默认 24 小时，填 `0` 关闭）和 `wiki.consolidationBatchLimit`（默认 50）按活跃作用域与可写知识库限量扫描，并在整页结果全部确定后才推进 `consolidation_cursor`。
  2. **上下文重建前（`pre_compact`）**：`service/session-host.ts` 在 Host 可观测的上下文重建边界（不假定可观测所有原生 Harness 内部压缩）调用 `beforeContextRebuild`，仅整理当前分段。
  3. **线程归档前（`pre_archive`）**：`service/ledger.ts` 的 `concludeThread` 在原归档事务内原子落账 `setting['consolidation.intent.pre_archive:<taskId>']` 与 `consolidation.intent` 变更记录，提交后再在事务外异步排空（启动与维护时钟亦会续排未清空意图）。
  单线程 `pre_compact` 与 `pre_archive` 绝不移动 nightly 全局游标；任意整理异常（只读或脏工作区、CAS 冲突、锁定区命中、Git 失败等）只隔离记录并保持游标/意图等待后续重试，绝不阻断或回滚原归档、上下文重建或 Run 结算。
- **事务外 Git 写、崩溃对账与撤回防复活。** 所有写入经由事务外的 `wiki.submitUpdate` 统一执行四道硬护栏（房间边界、凭据扫描、人类锁定区、`external` 只读）、页级 CAS 与同键幂等；并发同 `(vaultId, operationKey)` 在进程内单飞合流。若在 Git 提交或 `wiki_commit` 落账后、`consolidation_attempt`/游标回写前崩溃，恢复时先按 `operation_key` 核对 `wiki_commit` 与 Git `Tycho-Operation-Key` trailer（`wiki.reconcileOperationKey`）认领既有提交；对已标为 `indeterminate` 且核对不到的尝试拒绝盲重试。主人经 `wiki.revertCommit` 回退某次整理提交时，在同一发布事务内关联被撤回提交的 `operation_key` / `consolidation_attempt` 摘要并记入 `setting['consolidation.reverted:<digest>']`，确保后续任意模式、多库或重启后均不会复活已被撤回的内容。

### 5.2 从一次运行回查

账本 v71 沿用追加式 `change`。巡检在 `wiki.patrol` 或 `wiki.patrol_lagging` 中冻结规则版本、同步选择、索引提交和问题分类。机械整理按每个智能体和库记录 `wiki.run`，含模式、房间、线程和批上限。写 Git 前用 `wiki.run.intent` 固定操作键和摘要，确保尝试表尚未回填时撤回也能防复活。发布事务把运行编号写进 `wiki.commit`，`wiki.run.end` 记录每项判定、独立依据数和提交。仅有开始记录时，已落账的提交仍可见，整批结果待核实。两个内置规则版本分别从 1 开始，变更判定时递增相应版本。无对应记录的早期整理仍可在变更审计查已有提交，不从游标推算批次。

项目自行维护沉淀标准。按同项目 `trigger_fire.revision` 和消息查 `router_call`，覆盖共用输入，按 `change.tool_call_id` 查直写提交、跳过与拒绝。拒绝只记原因类别。无调用证据只说明未记录，不能证明没有副作用。记录不展示提示、参数、工具返回或原始报错。后续独立任务不按时间归入定时回合。

主人登录后经 `GET /api/wiki/vaults/:id/runs` 每次读十条，或经 `GET /api/projects/:id/wiki-runs/:fire` 查单次触发。`GET /api/wiki/vaults/:id/run-diff` 只读登记提交和父提交的单页内容，检查凭据。项目视图另按当前授权、路径及两版页面白名单核验，钉版授权不跨版本比较。撤回沿用原接口，按同库 `reverts_sha` 追查反向提交。完整提交号的回滚被校验拒绝时只记原因类别。只回退程序时旧读者忽略新审计字段，Git 历史保留。

## 6. 迁移（一次性，显式操作）

### v61：把结构化知识并成一台 Git Wiki（历史）

账本升到 v61 时，`service/migrate-v61.ts` 的 `migrateTo61` 在一个迁移事务里跑完，顺序固定：

1. **库和页面加列**（`widenVault` / `widenPage`）：`wiki_vault` 加 `is_default` 与当时的两列写策略（v66 已删，见下节），`wiki_page` 加 `loading`、`projects_json`、`machines_json`。v60 用"最早的一个"回答默认库，v61 写下来。
2. **页面作用域回填**（`backfillPageScope`）：用一次 `git cat-file --batch` 按 `commit:path` 读出每个索引页的 frontmatter，把 `loading` / `projects` / `machines` 写成列；读不出来的页面（blob 没了、仓库不在）按"没有项目可见"写（`projects_json = '[]'`），审计进 `migration.wiki_page_scope_unverified`——只能收窄，不会放宽。顺手收下每个页面 `migrated_from` 里的条目编号与它的路径，第 6 步按它映射分管的读范围。
3. **写策略搬进库列**（`moveGovernance`）：v60 的按库写策略设置项搬进库的两列后删掉。
4. **内嵌兜底导出**（`exportUndelivered`）：离线脚本没带走的活跃条目在这里导出——知识进默认库的页面，技能进技能目录；写失败就抛错，整个迁移回滚，表不动。
5. **给共享库开项目房间**（`openOwnRooms`）："所有项目可读"或"已有迁入页面"的库，补上 `projects/{project_slug}/` 目录前缀（本项目房间默认可写）。
6. **分管的读范围改名**（`mapLeadPrefixes`）：`project_lead.knowledge_prefixes_json` 改名 `wiki_prefixes_json`，按内容映射到页面路径前缀；条目到路径的映射合并两个来源——页面上验证过的 `migrated_from`（第 2 步收下的，离线导出提前填过库的账本靠它）和本次兜底导出的审计 `migration.wiki_export`——所以先离线导出再升级（路径 A）与直接升级（路径 B）产出的前缀完全一致；映射不出来就保留原值——只收窄，不放宽。
7. **退役系统任务**（`retireKnowledgeTasks` / `archiveFinishedKnowledgeTasks`）：v60 知识任务没结束的，有在跑轮次的记 `held`，其余 `abandoned`；已 `done` 的写 `thread_archived_at`。
8. **如实记下没结转的**（`recordUncarried`）：旧裁定和还在等主人的旧提议，原貌留在升级前的 `ledger.before-v61.db`，这里写审计（`migration.legacy_decisions_uncarried`、`migration.knowledge_proposals_uncarried`）。
9. **删表和删列**（`dropKnowledge` / `dropTaskKnowledge`）：v60 的知识表整体删掉，任务上的知识列连同它的索引删掉。
10. **清理设置**（`cleanSettings`）：删 `knowledge_entry_machines`、`legacy_decisions`；四个预算改名到 `wiki.*`（`wiki.briefLimitKb`、`wiki.snapshotLimitKb`、`wiki.entryLimitKb`、`wiki.catalogTriggerMaxChars`）；其余 `knowledge.*` 一律删。
11. **自检**（`assertHealthy`）：`PRAGMA foreign_key_check` 与 `integrity_check` 不过就抛错，整个事务回滚。

主人的个人文件、会话笔记这类来源不走自动迁移；要显式导出时用离线脚本 `scripts/migrate-knowledge-to-wiki.ts`：

- `--db <v60 账本> --wiki-repo <目标 Wiki 仓库> --skills-dir <技能目录>`；`--dry-run` 只演练并 lint，不写仓库和技能目录。脚本只读 `schema_version` 为 60 的账本。
- 每个活跃条目落在自己的页面上：只归一个项目的进 `projects/<项目>/<编号>.md`，全局或归多个项目的进 `global/<编号>.md`；技能写进 `<slug>/SKILL.md` 并补 `skill_registry` 绑定。
- 想落到既有页面用 `--map <条目>=<页面>`（只更新 `loading` / `projects` / `machines` / `migrated_from`）或 `--merge <条目>=<页面>`（把正文写进那页）；两者都只改这四个自己所有的字段，frontmatter 其余部分和人类锁定区逐字节保留。
- 迁移走单独的迁移分支（默认 `migrate/v61-wiki-unification`，拒绝 `main` / `master` / `HEAD`）：先在临时 Git 索引里写出整棵树，用 `service/wiki.ts` 的 lint 校验（有 error 就停），核对数量与活跃条目数一致，再用 bundle 快进到目标仓库，最后才写技能目录。已经迁过的页面靠 frontmatter 的 `migrated_from` 认出来，再跑一次是幂等的。

### v65 → v66：单轨直写与提交账（当前）

v65 账本第一次被打开时，`service/db.ts` 的 `MIGRATIONS[65]` 在同一次升级里跑完 v66：先留一份 `<dataDir>/ledger.before-v66.db`，再在一个 SQLite 事务里安装新表、回填提交账、迁移授权、记审计、删掉旧的提案表与旧列，最后自检。整个迁移**无损且崩溃可恢复（RPO 0）**：任何一行旧数据要么被推出成 Git 提交，要么留在受保护的 journal 或脱敏档案里，绝不静默丢弃；写失败就回滚，账本停在 v65，下次重跑接着做。空账本、内存账本和历史 fixture 若没有待处理行，安静地从 v65 升到 v66。

**离线预检（可选，推荐在大账本上升级前做）。** `tycho wiki migrate-v66 [--dry-run] [--json]` 不依赖服务进程，直接读数据目录里的账本与 Git：`--dry-run` 按 `(vault_id, path, created_at, id)` 枚举全部旧提案，打印一份脱敏清单，不碰账本也不碰 Git；去掉 `--dry-run` 就执行同一套迁移并输出 JSON 报告。退出码遵循 CLI 约定：`--help` 退出 `0`，参数用法错误退出 `2`，请求失败或状态待核实退出 `1`。

**旧提案的去向。** 只有 `pending` 的旧提案是自动提交候选；`applied` / `rejected` / `stale` 原状态进处置清单（`applied` 顺查 `applied_commit` 可达性）。每条候选用它 `base_commit:path` 的 Git blob 做逐页 CAS：基准页在发布树里已经变了、或连环第二条旧基准冲突，就判冲突。授权按 v65 模型逐条回填成 `write_path_prefixes_json`：原本不能提议的写 `[]`（只读绝不扩成可写），有显式前缀的保留非跨项目前缀并加上本项目房间，旧的整库提议权按 v65 授权模型逐条解析并在报告里明示；**跨项目房间永远不授予**。允许的候选先写一条受保护的 journal 标记（`v65-proposal:<不透明编号>`、基准 SHA/blob、期望摘要），再提交、按库快进推送、读远端 ref 证明它持有这个提交；提交后断电重跑，按 `operation_key`/标记认领，绝不重复提交。

**远端必须核实。** 远端不可达、或推送后核验失败，就**停在 v65、保留 journal，绝不删除旧表**。没有远端的纯本地库，合格候选按预检的显式标志处理，或留在待处置清单里，绝不静默丢弃。冲突、权限不明、对象缺失或违反护栏的行写成 `0600` 权限（父目录 `0700`）的脱敏档案：只有匿名引用、冲突类型、blob 摘要、正文 SHA-256 与封存快照映射，**含凭据风险的正文绝不落明文**。收尾前先对账：`已推送 + 已处理 + 脱敏留证 ===` 原来的旧提案行数，然后才用一笔 SQLite 事务安装 v66。

**回退。** 保留升级前的 `ledger.before-v66.db`。要回退就停服，把这份副本放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开 v66 账本，升级过的账本不是回退路径。

## 7. 演示数据

在线演示（`scripts/gen-demo-bundle.ts` 生成到 `site/dist/demo/`）用的是真实账本加真实 HTTP。种子在建库时登记一份真实的 Git Wiki 库：`createDemoWikiRepo` 建出 `global/`、`domains/`、`raw/` 等页面，`createVault` 登记成「Acme Domain Wiki」并给演示项目授权（读前缀加 `write_path_prefixes`），再用 `submitUpdate` 直接写几页（每页各成一次真实提交），跑一次 `patrolAll`，并快照一份变更记录。技能目录也种两份 `<dataDir>/skills/<slug>/SKILL.md`，一份全局、一份绑到演示项目，绑定就是 `PUT /api/skills/registry/:slug` 写下的那一行。

演示里的知识只有这一份 Wiki：页面正文、常驻/按需标记、变更记录与逐条一键 `revert`、lint 与巡检都在 `#/wiki` 上真做。

## 8. 落地现状

单轨 Git Wiki 已经整条落地（账本 v66）：

1. **对象与账本：** `wiki_vault` / `wiki_page` / `wiki_grant` / `wiki_commit`，页面作用域是列（§1、第 1 步落地）。
2. **写入：** 单轨 `submitUpdate` 加四道硬护栏，一键 `revert` 走变更记录（§2、§3）。
3. **四个统一工具：** `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`，一份实现，MCP 服务名 `tycho-wiki`（§4）。
4. **技能：** 主机技能目录加 `skill_registry` 绑定，Git 技能源 `skill_source`（第 3 步落地）。
5. **维护：** lint、巡检、同步、推送与备份（§5）。
6. **迁移：** v61 知识并轨、v66 直写与提交账，加离线预检 `tycho wiki migrate-v66`（§6）。

## 第 1 步落地：Wiki 的形状

账本 v66 的对象就是 §1 那六个：`wiki_vault` / `wiki_page` / `wiki_grant` / `wiki_commit` / `skill_source`，加上技能目录与 `skill_registry` 绑定。库的默认库标记与页面的作用域都是列；历史任务的 `skills_json` 保留原文；`project_lead` 的读范围列叫 `wiki_prefixes_json`。审计动作是 `wiki.vault_create` / `wiki.vault_update` / `wiki.vault_delete`、`wiki.grant_set` / `wiki.grant_revoke`、`wiki.sync` / `wiki.push` / `wiki.patrol`，加上每次直接提交与回退各记的一条提交审计。

读取只有两条路，说的是同一个索引：`service/library.ts` 的四个工具按库和前缀查 `wiki_page`；`service/wiki.ts` 的 `readPageForSession` / `readPage` 核对授权后读固定提交的 Git blob（`pagesAtCommit` 加 `git cat-file`）。

## 第 2 步落地：执行器自己的配置与记忆

各执行器的事实和实测在 `docs/spike/`，实录在 `tests/fixtures/executor-native-entry/`。tycho 不再改写执行器的配置：不写全局指令入口，也不为某一轮塞排除项或关记忆开关。

- **执行器声明什么**（`adapters/types.ts` 的 `memory`、`config`）：有没有跨任务的记忆、范围多大；每种配置（全局指令、MCP、随登录来的远端连接器、技能、插件）怎么不耗额度地问、怎么读出名字，或者为什么问不了（`unasked`）。
- **快照记什么**（`runner/snapshot.ts` 的 `machineInputsOf`）：`instructions` 写"按执行器原生配置运行"；`memory` 按声明的范围写；`knowledge_mcp` 写"按执行器原生配置运行"；`config` 按机器上报的名字或"问不出来"的原因写，带上机器问的时间（`configOf`）。机器没报告的种类写未知和原因，不写成"没有"。
- **谁报告**（`node/client.ts`）：机器的客户端在上报执行器时问声明了命令的那几种，只把解析出的名字报上来。
- **派出的轮次**：项目的一轮由机器零配置挂上 `tycho-wiki` MCP（`node/watch.ts`）；执行器自己的配置、技能和记忆照常生效，快照照实列出这一轮可能读到什么。

## 第 3 步落地：技能

技能与知识正交：知识在 Git Wiki 的页面里，技能是主机技能目录加账本绑定。

- **正本与绑定。** `<dataDir>/skills/<slug>/SKILL.md` 是正本（`service/skill-catalog.ts` 的 `scanSkillDirectory`）：目录名就是 slug，`SKILL.md` 的 frontmatter 给 `name` 和 `description`，其余是正文，最大 256 KiB。绑定在设置项 `skill_registry`（`SkillRegistryBinding`）：`enabled`、`loading`（常驻/按需）、`project_ids`（`null` 是全局）、`machine_ids`（`null` 是不限机器，`[]` 是失败关闭）。写口只有 `PUT /api/skills/registry/:slug`（`service/http.ts`、`service/ledger.ts` 的 `putSkillBinding`），读口是 `GET /api/skills`，控制台在 `#/skills`。
- **目录技能与 Git 技能源。** `skill_source` 是另一个对象：远端仓库、分支、子路径、包含的 slug 和自动同步间隔（`shared/skill-sources.ts`）。`syncSource` clone 或拉取到 `<dataDir>/skill-sources/<编号>`，把发现的 `<slug>/SKILL.md` 用软链（Windows 上是目录联接）投进 `<dataDir>/skills/<slug>`；本地已有同名真实目录、或这个 slug 已被别的技能源托管，就列为跳过并写明原因，不覆盖（`service/skill-sources.ts` 的 `projectSkills`）。手动同步、定时轮询和 GitHub push webhook 走同一段（`syncMatchingGithubPush`）。
- **执行器自己装的技能**是机器的本机技能，按机器各算一条，不属账本；控制台的 `@` 菜单按来源分开（`service/composer-refs.ts` 的 `host:` 与 `machine:`）。
- **谁可用。** `applicableDirectorySkills` 按绑定选出项目×机器可用的技能，全局在前、项目在后；`machine_ids` 为空是失败关闭，绑的机器没了就停用，不扩成所有机器（`service/ledger.ts` 的 `putSkillBinding`）。
- **团队技能读取。** 总控、分管与 Worker 由 `service/skill-material.ts` 统一解析。只取显式登记的启用项，按 `skillApplies` 核项目与实际机器。主机本地按自己的登记，未登记只取不限机器项。目录只给选用简介。工具 `read_skill` 只收 `skill_id`（`host:<slug>`）、`version` 和可选 `reference`。版本含项目、机器登记、技能标识、绑定及变更序号、来源、手册及引用卡摘要。身份按当前回合另核，版本号不授予权限。外部来件和跨项目消息不开放工具。
- **会话和轮次。** `service/lead-skills.ts` 从回合核项目、在任、放置、原登记、挂载工具、上下文及引用版本。只读和 controller 使用相同的资料权限。`service/worker-skills.ts` 在既有知识入口按活跃 Run 令牌、任务、节点、原登记和冻结目录追加只读工具。Wiki 四工具授权不变。每次重核正本，改版、撤权不沿用旧上下文，已送达的文字与历史快照保留。
- **交付去重。** `service/worker-material.ts` 对全局候选现算该机授权清单，核实打包手册与获准卡片逐件等于版本原文。只有清单摘要相同、报告无错误、目标执行器和登录支持、已同步且链接为团队版，才按原生入口去重。本机同名项独立列出。节点须支持启动核验，按需入口还要求执行器声明 `workerInject`，实际挂载前核本轮工具清单。项目常驻按原预算进说明，按需项只给目录。无工具能力或目录版本放不下时按原预算拟合快照，手册与获准卡片合计占用快照预算，常驻只另附卡片。需要核对时分看目录、文件、工具响应与节点原生入口。
- **操作卡。** 每次从主机正本核实，先读 SKILL.md，再按正文里的明确引用（例如 `[清单](references/check.md)`）核卡。限 references 直属的 .md 或 .txt，主文件名用字母、数字、下划线、连字符及非首位的点，最长 120 字符。单件 256 KiB，最多 32 个引用，卡共 1 MiB，目录行共 32 KiB。只收 UTF-8 普通文本，禁多硬链、链接与目录联接，技能根仅允许已核实的登记 Git 投影。返回一件原文、摘要与获准卡名，资料不授权任何动作。目录版本与节点整包摘要、Worker 快照修订用途不同。
- **聊天引用。** `/` 菜单列出项目可用的技能，也按来源列出机器自有技能。引用传达主人希望使用的技能和来源，授权和加载由实际范围决定。

## 附：组织的依据

2026-11-09 第三份调研（Codex 联网完成，协调者另行核对了指令数量与上下文长度两条）。

| 判断 | 依据 |
|---|---|
| 要管的是每轮常驻的量 | [IFScale](https://arxiv.org/abs/2507.11538)：要求报告里包含指定关键词，约束到 500 条时最好的模型逐条满足率约 68%，失败主要是遗漏（关键词约束，不能直接换算成工程规则的遵从率）；[When Instructions Multiply](https://arxiv.org/abs/2509.21051)：十条以内已开始下降；[Context Rot](https://trychroma.com/research/context-rot)：输入越长越不稳，主题相近的干扰最伤 |
| 这个规模不需要知识树 | [MemTree](https://arxiv.org/abs/2410.14052)：短对话设置里不如全文（84.8% 对 95.6%），200 轮的设置里胜过全文；[RAPTOR](https://arxiv.org/abs/2401.18059)：建了多层摘要，但检索时把各层摊平统一查询好于逐层走树；[H-MEM](https://aclanthology.org/2026.eacl-long.15.pdf)、[G-Memory](https://arxiv.org/abs/2506.07398) 的层级都服务于对话或协作历史的检索，不是规则的组织 |
| 产品里的层级服务于范围、归属和加载，没有统一的覆盖法则 | [Claude Code memory](https://code.claude.com/docs/en/memory) 与 [skills](https://code.claude.com/docs/en/skills)、[Codex AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)、[Cursor rules](https://cursor.com/docs/rules)、[Copilot 指令](https://docs.github.com/en/copilot/concepts/prompting-and-context/custom-instructions)：各家冲突处理互不相同 |
| 知识是一份 Git 仓库、技能是另一份目录，各用各的合同 | [Agent Skills 规范](https://agentskills.io/specification)（渐进披露）、[Anthropic：Agent Skills](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills)、[CoALA](https://arxiv.org/abs/2309.02427)（情景、语义、程序性记忆的区分） |
| 外部技能会带来供应链风险，钉版本不解决可信 | [Supply-Chain Poisoning Attacks Against LLM Coding Agent Skill Ecosystems](https://arxiv.org/abs/2604.03081)、[Claude Code 插件安全](https://code.claude.com/docs/en/plugins/security) |
| Codex 的全局指令不在 `~/.agents/` | [Codex AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)：默认读 `$CODEX_HOME/AGENTS.md`；本机能读到是因为那里链到了 `~/.agents/AGENTS.md` |

## 项目移交时的知识

项目移交包只装账本自己的行和登记文件（`service/project-home-transfer.ts` 的 `exportBundle`），不带知识。知识是主机数据目录里的 Git Wiki：页面的 `projects` / `machines` / `loading` 是页面自己的 frontmatter，库的发布提交在它自己的 Git 历史里；技能是主机技能目录里的文件加 `skill_registry` 绑定。两者都不随包搬。

- **移交前先解绑。** `requirePortable` 拒绝带着登录、机器或优先登录的任务，也不接受工作绑着本机代码目录这类依赖。
- **接管方按自己的主机选。** 目标服务的知识是它自己的库和授权（`wiki_grant`、库的默认访问与项目自己的房间），技能是它自己技能目录里的文件加绑定；不继承源服务的在途执行权，也不把源项目的页面当作全局现行页面。
- **历史照原样留。** 结束轮次的快照、正式报告和旧绑定随账本行移交，不改写；已经存在的正式报告不能在迁移时丢掉。
- **旧格式的包**（v1）导出仍拒绝快照里带着旧知识或技能材料的轮次；新格式（v2）不再看这些历史字段。
- 文件、任务和交接标记的安装顺序与拒绝边界见[项目知识和文件交接](project-handoff-materials.md)。

### Worker 的派发依据

[派发依据](project-sessions.md#派发依据与方法选择)是任务输入，独立于知识预算。建轮事务复核后将原话、来源、修订与实际附带文件编号写进简报，敏感内容遮蔽，缺证不补猜。快照记录依据区长度、消息编号和补充对应的变更序号。普通续接在后续指令中重现依据，定义变更时直接指向同轮简报。逐件校验与传输按最终文件字节执行，不从旧轮补权限。
