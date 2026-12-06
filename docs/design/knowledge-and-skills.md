# 知识与技能：经验进入下一次工作

读者：主人和实现者。状态：**已落地（账本 v61）**。知识只有一个存放处——主机数据目录里的 Git Markdown Wiki（默认 `<dataDir>/wiki/`，零配置）；技能是与它正交的技能目录加账本绑定。按终态写，不做过渡兼容。

## 结论

1. **知识只有一个存放处：主机数据目录里的 Git Markdown Wiki。** 默认 `<dataDir>/wiki/`，零配置：`service/wiki.ts` 的 `ensureDefaultVault` 在没有库时建库（默认名「本地 Wiki」，分支 `main`，`default_access: all_projects`，目录前缀 `global/`、`projects/{project_slug}/` 和 `index.md`、`SCHEMA.md`），写好骨架后提交；目录里已经有别的东西就报错，不覆盖。库可以绑一个远端仓库（`remote_url` 规范化后 clone，`auto_push` 决定提交后是否推送）。
2. **页面就是 Git 里的 Markdown 文件。** 文首 frontmatter 写 `title`、`summary`、`owner`、`scope`、`status`、`review_after`、`superseded_by`、`loading`、`projects`、`machines`；`## My Notes` 和 `<!-- tycho:human-locked -->` 区块是主人手写、自动写入碰不得的人类锁定区（`shared/wiki.ts` 的 `extractHumanLockedSections`、`findViolatedHumanLockedSection`）。一次写入过四道门禁（§2），按页 CAS。
3. **写策略按目录前缀决定，默认即时提交。** 新库的默认策略是 `auto_commit`（`service/wiki.ts` 的 `createVault` 在建库时给 `parsePolicy` 的 base 值，不是账本列的 `DEFAULT`——列默认值仍是 `propose`，只为不静默改写已有库）；`propose` 等主人审批，`auto_commit` 即时提交，最长前缀胜（`pathPolicy`）。命中 `auto_commit` 的写入立刻成为一次 Git 提交，控制台一键 `Revert`（`revertCommit` 走 `git revert`）。全局常驻页和已有页面的盲写一律 `propose`。
4. **对外只有四个统一工具。** `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`，一份实现（`service/library.ts`）；Router、项目总控和 Worker 的 MCP 说的是同一套（`tycho wiki-mcp`，服务名 `tycho-wiki`）。读和写是两种授权（`shared/wiki.ts` 的 `WIKI_GRANTS`），复核轮只给 `read`（`service/http.ts` 的 `runKnowledgeMcpSpec`）。工具对着调用方绑定的项目授权，参数放不宽（`service/library.ts` 顶部）。
5. **技能与知识正交。** 正本是主机目录 `<dataDir>/skills/<slug>/SKILL.md`（`service/skill-catalog.ts` 的 `scanSkillDirectory`）；账本里只有绑定——是否启用、加载方式、项目范围、角色、机器范围（`shared/skill-catalog.ts` 的 `SkillRegistryBinding`），写口只有 `PUT /api/skills/registry/:slug`。Git 技能源是另一个对象 `skill_source`（`shared/skill-sources.ts`），按间隔同步进本机技能目录；执行器自己装在机器上的技能按机器各算一条，不属账本。
6. **出口按作用域和加载方式选。** 派给 Worker 的一轮用快照：常驻页正文进 brief，按需页只给目录，正文在没有 Wiki MCP 时才作为快照文件送达，技能按适用集合给（§4.1）。总控每开一个新执行器上下文拿一次常驻正文和其余页的目录（§4.2）；tycho 之外的会话经 `tycho-wiki` MCP 读（§4.3）。

任务页的「任务反馈」是线索：值得复用、太慢、结论错误，连同任务及来源轮次的修订进既有变更记录，总控用 `get_task` 读回。反馈本身不进 Wiki；要留下经验，就按写策略用 `write_wiki` 写成或改一篇页面，即时提交或入审批队列（§2）。

账本 v61 把页面作用域（`loading` / `projects` / `machines`）写成 `wiki_page` 的列，把写策略（`default_write_policy` / `write_rules_json`）和默认库标记（`is_default`）写成 `wiki_vault` 的列。元数据与操作约定见[领域 Wiki 指南](../guide/knowledge-and-skills.md)。

## 1. 对象

| 对象 | 是什么 | 存在哪 |
|---|---|---|
| 库（vault） | 一个 Git Markdown 仓库加一条发布分支 | `wiki_vault`：`repo_path`、`remote_url`、`branch`、`auto_push`、`default_access`、`default_path_prefixes_json`、`is_default`、`default_write_policy`、`write_rules_json` |
| 页面（page） | 库里一篇 Markdown，编号在库内唯一 | `wiki_page`：`path`、`title`、`summary`、`body`、`owner`、`scope`、`status`、`review_after`、`superseded_by`、`content_sha256`、`commit_sha`、`mutation_version`、`loading`、`projects_json`、`machines_json` |
| 授权（grant） | 一个项目对一份库的读范围与写权 | `wiki_grant`：`pinned_commit`、`can_propose`、`path_prefixes` |
| 提议（proposal） | 一次还没落地的写入 | `wiki_proposal`：`base_commit`、`base_mutation_version`、`path`、`new_content`、`rationale`、`status`、`applied_commit` |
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
| 目录前缀 | 这条路径按哪条写策略走、谁读得到 | 最长前缀胜；`{project_slug}` 按项目展开 | 写策略与授权范围 |
| 页面作用域 | 哪些项目、哪些机器该用它 | `projects` / `machines` | 派发与检索时挑页面 |
| 加载方式 | 什么时候进上下文 | 常驻 / 按需 | 生成快照与总控材料 |

不建层级，也不设"领域"这一类对象：

- **会出问题的是每一轮带了多少，不是库里有多少。** 同时生效的指令越多越容易被漏掉，和目标主题相近的干扰内容最伤（附录）。所以要管住的是"常驻"那部分；"一组项目"让只适用于两三个项目的页面不必升成全局；"按需"让参考类的内容不占常驻。
- **页面就是路径，深度不表达语义。** `global/`、`projects/<项目>/`、`env/`、`playbooks/` 只是前缀，可见与可写由库的 `default_path_prefixes` 加上项目授权的 `path_prefixes` 决定。真要跨页面归纳，可以另加一个能随时重建的摘要索引，不改正本的组织。
- **项目在自己的房间里写。** `all_projects` 的库给每个项目开 `projects/{project_slug}/`：读走默认访问，写按这个前缀自己的规则（`effectiveProjectAccess`、`createVault` 的 P0-1）。**读与上下文分家。** 授权的目录前缀决定这个项目的默认上下文（常驻注入、默认目录、默认 `search_wiki`）与可写范围；调用方**自己点名**一个位置时——`list_wiki` 的 `path_prefix`、`search_wiki` 的 `include_other_rooms`、`read_wiki` 的引用——常规回合按需读所在库整库。判定只有 `shared/wiki.ts` 的 `wikiProjectReachesPath`（`readScope`）与 `wikiPageReadableByProject` 一处：`readScope === 'vault'` 是常规回合的按需读整库，`'project'` 是默认范围与外部入站回合的收窄（授权前缀 + 本项目房间，再按页面自己的 `projects` 判可见）。`wikiPageVisibleToProject` 保持严格语义，默认注入与默认检索一个字都不变。真正的硬边界是**物理分仓**：没被本项目挂载的另一台 Wiki 仓库（`granted_only` 且没有授权）读不到、列不出、检索不到、也提议不进去；`write_wiki` 从不参与 `readScope`，`projects/<别的项目>/` 一律硬拒。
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
- **它不是 tycho 的知识。** tycho 不读它、不迁它、不担保它对不对。跨任务的经验要成为 tycho 的知识，只有写成一页 Wiki 这一条路；`write_wiki` 按写策略即时提交或入审批队列（§2）。
- **tycho 之外的会话**：执行器自己的笔记归执行器管，tycho 不承诺它是会话私有的；只有写进 Wiki 页面的内容才是 tycho 的知识。

**人格不另设对象。** 长期陪伴型 agent 常有一份"语气、立场、身份"文件，而且 agent 能自己改它。tycho 不需要：执行者一轮就结束，按 brief 用原生工具工作；总控需要的是稳定的交互约定（用什么语言、先给结论、什么时候打扰主人、怎么报告不确定），这些是主人写进全局常驻页的知识；名字之类的展示属于设置。

## 2. 写入：四道门禁与写策略

写入口只有两个，说的是同一套判定：Worker 和总控的 `write_wiki`（`service/library.ts`），以及控制台的 `POST /api/wiki/proposals`。参数是 `vault_id`（不填就用默认或唯一可写的那份，`writableVaultFor`）、`path`、`content`、`rationale`、`base_content_sha256`、`base_mutation_version`；废弃时用 `action: deprecate` 加 `superseded_by`。

`read_wiki` 从获准的 Git 版本返回标准元数据与 `raw_frontmatter`。读取 Git blob 后、返回正文和元数据前，服务按当时的授权复核。原始 YAML 保留解析字段之外的扩展键和写法。更新和审批在 `checkUpdate` 继承省略的顶层字段原文，然后用合并后的元数据检查页面编号、写策略和访问范围。显式提交的字段覆盖旧值，可选字段按各自语义接受 `[]` 或 `null`。

项目房间的空 `owner` 优先沿用旧值，其次取可信提交者，空 `scope` 取房间编号。共享页的有效 `owner` 和 `scope` 受清空保护。缺少 `scope` 时可从非空 `projects` 推导。仍有缺项时返回结构化 `warnings`，其中 `missing_fields` 标出缺项。同步外部 Git 只更新索引和报告。

写入依序过四道门禁（`service/wiki.ts` 的 `checkUpdate`）：

1. **目录写权限。** 项目的授权要么 `can_propose` 且 `path_prefixes` 覆盖这条路径，要么写它自己的房间 `projects/<项目>/`（`writeAccess`、`effectiveProjectAccess`）。两条路都要先过房间归属：`projects/<别的项目>/` 是别人的房间，整库授权也写不进去（`wikiProjectReachesPath` 的默认 `readScope: 'project'`，§4.1）。
2. **凭据扫描与大小。** `assertNoWikiSecrets` 查提交的原文、归一化结果和说明。正文不能为空，最大 256 KiB。
3. **人类锁定区。** 原来有的 `## My Notes` 或 `<!-- tycho:human-locked -->` 区块被改掉或删掉就拒收（`findViolatedHumanLockedSection`）。
4. **页级 CAS。** 提交时核对请求给出的 `base_content_sha256` / `base_mutation_version`，以及基准提交（`base_commit`，默认当前 `published_commit`）中目标路径的 Git blob。同步与审批以该基准 blob 比较最新提交的同一路径。不同路径的提交可连续批准。同路径内容变化、删除或抢先创建时，提议过期，需要重读后提交。

**写策略**由库的 `default_write_policy` 加 `write_rules_json` 决定：规则是 `{prefix, policy}` 列表，最长匹配前缀胜，`{project_slug}` 按项目展开（`pathPolicy`）。建库时默认 `auto_commit`，`propose` 等主人审批。两种一律 `propose`：全局常驻页（`loading: resident` 且 `isGlobalWikiPage`），和没有带任何基准的盲写。

控制台「修订提案」把待审批与历史提交分成两段，待审批多于一条时一次请求逐条走同一套页级 CAS（`approveProposals`，`POST /api/wiki/vaults/:id/proposals/approve`），每条各自报 `approved` / `stale` / `failed`：一条过期不影响其余路径的提议。

`write_wiki` 的返回说明走了哪条路：`mode: committed` 带提交号和 `revertable: true`；`mode: proposed` 带提议编号和基准摘要。

废弃不删页：`deprecatePage` 把 `status: deprecated` 和可选的 `superseded_by` 合进现有 frontmatter，正文其余部分原样不动（`withFrontmatter`），所以四道门禁原样适用。

## 3. 审批、提交与回退

提议有四个状态（`shared/wiki.ts` 的 `WIKI_PROPOSAL_STATUSES`）：`pending` / `applied` / `rejected` / `stale`。

- **提交。** `proposeUpdate` 在按库串行的队列里建提议，钉住 `base_commit` 和 `base_mutation_version`；策略是 `auto_commit` 就直接提交（`applyChange`），否则等审批。
- **基准变了不发布。** 索引到新提交时，基准页面变了的待批提议自动标 `stale`，写明"基准页面已更新至提交 …"（`syncVault`）。审批时也重跑一遍门禁，过不了就标 `stale`；没有可核实项目写权的提议（不是控制台来的）拒绝审批（`decideProposal`）。
- **审批。** `decideProposal` 只处理 `pending`，拒绝时记录理由和决定人。批准后，`applyChange` 在对应的工作副本里提交页面，异步读取这次提交的变更，再用同一个账本事务把提议标为 `applied` 并更新页面索引。提交信息带页面、理由和 `Tycho-Actor` / `Tycho-Project` / `Tycho-Policy` 三段 trailer。
- **推送。** `auto_push` 的库在提交后异步推 `remote_url`（`schedulePush`、`pushVault`）；失败写 `push_error` 等下次，不影响本地已生效的这一版。
- **回退。** `revertCommit` 对某次提交跑 `git revert --no-edit`，再增量同步、按 `auto_push` 推送；工作副本必须干净且在发布分支上（`requireCleanBranch`）。
- **控制台 `#/wiki`** 管：库的增删改与默认库、页面读者标记（常驻/按需）、目录写策略面板、按页 CAS 的提议列表与审批、最近提交变动流与一键 `Revert`（`POST /api/wiki/vaults/:id/revert`）、lint/巡检/同步/推送，以及项目授权（`can_propose` 加路径前缀、可选 `pinned_commit`）。
- **本机 `tycho wiki`**（`cli/wiki.ts`）办同一批事里的 `list` / `policy` / `proposals` / `approve` / `reject` / `push`：命令自己不碰账本与 Git——一个库是一份工作副本加一个 SQLite 索引、一条推送排期，第二个写者会让三者错位——它经 `127.0.0.1` 用 `service.json` 的令牌（`0600`）调 `service/http.ts` 里那五条路由，路由用 `ifShown` 把没有令牌的请求留给控制台那一行，于是两个入口共用同一个 handler、不可能各写一套门禁；两者只差"谁"：令牌行以 `actor: 'cli'` 记账，控制台行以 `console`。令牌行不带 `outside`，所以门牌与公网都到不了（`requireLocal` 只认回环地址），`external` 入站回合与四个 MCP 工具的授权不受影响。服务没在跑就直说，不绕过它另开一个进程。

## 4. 出口

### 4.1 tycho 派出的每一轮

- **怎么选。** 派发前 `service/dispatcher.ts` 调 `fitWikiForRound`（`service/wiki-brief.ts`），按任务的项目、机器和分管的 `wiki_prefixes` 挑页面：非 `deprecated`、路径在库的生效前缀内、`projects` 匹配项目、机器的轮次只看 `machines` 不限或含自己的页面（`scoped`）。结果冻结进快照：`sections`、`files`、每份库的 `pins`（`runner/snapshot.ts` 的 `RoundWiki`）。项目为空的任务不拟合 Wiki；复核轮走它自己的绑定，也不夹带作者的报告。
- **常驻与按需。** 常驻页正文进 brief 的 `## Wiki` 段；其余页只给一行目录（标题、引用、摘要），页面多到放不下时折成目录计数。这一轮有 Wiki MCP 时正文由工具按需读；没有 MCP 时，按需页正文另存成快照文件 `wiki/<哈希>.md`，目录行注明文件路径（`fitWikiForRound` 的 `hasWikiMcp` 分支）。
- **技能。** Host 用同一条规则授权节点清单与包下载。只有启用、项目范围为全局且机器绑定允许的技能进入共享 HOME。客户端增量拉包，Windows 用 junction，POSIX 用目录软链。镜像摘要记包，按执行器报告的 `native` 记已核实的入口。保留本机同名技能，缺链会在定期扫描时用原包修复。
- **随轮交付。** 项目限定技能只按项目和机器绑定给授权轮次。未确认原生发现的执行器、禁用 HOME 投影的节点及桥接节点也从逐轮快照读取适用技能。全局技能的逐轮回退按需交付。按需项在 brief 给出路径，正文在 `skills/<slug>/SKILL.md`。需要冻结的机器范围随原材料入账。历史轮次继续读取当时冻结的 brief 和技能文件。
- **四个预算。** 都登记成设置项，按 UTF-8 字节或字符算最终生成的输入（`service/wiki-limits.ts` 把三个 KiB 项换成字节）：

  | 设置项 | 默认值 | 管什么 |
  |---|---|---|
  | `wiki.briefLimitKb` | 24 | brief 里的 Wiki 常驻正文与目录，以及技能段（常驻技能正文与按需目录）；两段合起来算一个预算 |
  | `wiki.snapshotLimitKb` | 512 | 快照里的 Wiki 页面文件与技能正文文件合计 |
  | `wiki.entryLimitKb` | 32 | 单篇页面或单份技能在这一轮副本里的正文；写入的硬上限是 256 KiB |
  | `wiki.catalogTriggerMaxChars` | 120 | 目录行里摘要保留的字符数 |

  两段共用一个 `wiki.briefLimitKb`：`service/dispatcher.ts` 先把 Wiki 拟到整个预算，`fitSkillsForRound` 拿到剩下的一段（`taken`），所以两段之和不会超过这个数。超限的次序：Wiki 先把较长的常驻页收进目录或折成目录计数，再截断说明；技能先把较长的常驻技能折成目录行，再把放不下的快照文件省掉（目录行改写「快照体积受限，正文未附带」，绝不指向没写下来的文件）；仍超就截断说明，切口写 `…（Tycho 已截断）`，仍保留引用与提交号继续派发，不整轮撤下（`fitWikiForRound` 的 `render`、`fitSkillsForRound`）。每一步都在 brief 里以 `> 注意：…` 或 Wiki 的 `> Wiki 超出预算…` 说明，降级从不悄悄发生。
- **brief 的顺序**（`runner/snapshot.ts` 的 `renderBrief`）：目标、验收标准、范围、Wiki 与技能材料、协作区（本项目的 `wiki_vaults`）、平台的派生机器约定、来源、项目参考文件、语言、资料、回执。先后不代表后面的覆盖前面的：知识不能悄悄改验收要求，要改就改任务修订。
- **重开会话。** 一轮适用的页面修订集合或加载方式变了，下一轮就重开执行器会话（工作目录保留），这样已经退役的规则不会在旧会话里继续生效。技能到机器走节点侧镜像，执行器自己的技能目录随时更新，不参与这件事。

### 4.2 总控

- **带着什么。** 每个项目有自己的总控（[project-sessions.md](project-sessions.md) §3）。它每开一个新执行器上下文，从 `service/router-material.ts` 的 `routerMaterial` 拿恢复材料：`routerWikiMaterial` 把常驻页全文写进 `[tycho Wiki] 常驻页面`，其余每一页写一行 `[tycho Wiki] 目录（正文用 read_wiki 读，检索用 search_wiki）`；同一份材料（`routerKnowledgeMaterial`）也用于控制台的注入预览。负责人可在控制台「技能」查阅目录。登记的技能按项目和机器范围原生发现或随执行轮次交付。这份材料按「谁读得到这一页」挑页面：库的授权加房间归属（`wikiProjectReachesPath` 的默认范围），再加页面自己 `projects` 的可见范围（`wikiProjectMatches`）——与本项目那一轮的 brief 同一套判定，另一个项目的房间和点名了别的项目的共用页都不进这份材料。分管自己的 `wiki_prefixes` 只把页面排到前面，不决定它读不读得到（`boosted`）。**材料只给目录不等同于读不到**：总控与 Worker 拿到的是同一份严格的默认范围，而它们自己点名时可以用四个工具按需读整库（`WikiReadScope`，§4.1）。
- **集合变了就换。** 每次发消息前核对常驻引用集合（`routerWikiCitations`，只读账本的页面索引，不读页面正文、不等 Git）；集合变了就换上下文或重发材料。目录行的摘要按 `wiki.catalogTriggerMaxChars` 截断，切口写 `…（tycho 截断）`。
- **按需读取。** 用 `read_wiki` / `search_wiki` 读正文与检索；总控手里就是 `service/library.ts` 那一份实现（`service/tools.ts` 的 `wikiTools`），读和写两种授权都有。写要走同一个 `write_wiki`，按写策略即时提交或入审批队列。

### 4.3 tycho 之外的会话（Claude、Codex、dsh）

- **一个 stdio MCP。** `tycho wiki-mcp`（`service/knowledge-mcp.ts`，零依赖）：主机本机走对内监听的 `/api/wiki/mcp`（只认回环地址和知识令牌）；接入的机器加 `--node`，走 `/api/node/wiki/mcp`（机器令牌加 `X-Tycho-Wiki-Token`）。服务名是 `tycho-wiki`，工具就是那四个，授权读或读写。
- **令牌是每轮临时的。** 派发一轮时按这一轮的项目和机器签发（`service/http.ts` 的 `runKnowledgeMcpSpec`、`service/run-knowledge-auth.ts`），复核轮只给 `read`；轮次结束或超时立即吊销。派出的轮次零配置挂上同一个 MCP（`node/watch.ts` 的 `prepareKnowledgeMcpInjection`：Claude 用 `--mcp-config`，Codex 用 `-c mcp_servers.tycho_wiki...`），令牌只写进 0o600 的文件，进程结束就删；dsh 和 Gemini 不自动挂，要用手工配置的 stdio 入口。
- **流式也在。** `POST /api/wiki/mcp/stream` 与 `/api/node/wiki/mcp/stream` 直接说 Streamable HTTP MCP。
- **必须如实承认的边界。** tycho 能证明工具返回了什么，但不能保证一个不归它派发的会话一定会去读、会遵守。服务不可用时明确说"知识服务不可用"，没查到时明确说"在这个范围内没找到"（`notFoundInScope` / `serviceUnavailable`），不悄悄退回去读旧的记忆文件。

## 5. 维护：lint、巡检、同步与推送

- **lint**（`lintVault`）：逐页查断链（`[[wikilink]]` 没命中任何页面，算 error）、缺 `owner` 或 `scope`、`status: disputed`、超过 `review_after`、`deprecated` 却没写 `superseded_by`；增量时只查改动的页面和指向它的 1 跳反向链接（`syncVault` 之后调 `lintVault(vault.id, changed)`）。
- **巡检**（`patrolVault` / `patrolAll`）：先按需同步远端，再全量 lint，把 `sync_error` / `push_error` 一起算进问题数，写 `last_patrol_at` / `last_patrol_issues` / `last_patrol_summary`。主机后台按 `wiki.patrolIntervalMs`（默认 6 小时，填 0 关闭）对全部库跑，`wiki.patrolSyncRemote`（默认开）决定巡检前拉不拉远端；不绑项目、不耗模型额度。手动入口是 `POST /api/wiki/patrol` 和控制台 `#/wiki`。
- **同步**（`syncVault`）：从上次的 `published_commit` 到目标提交做增量索引（`git diff` 找出改动的 Markdown，逐个读 blob），维护每页的 `content_sha256`、`commit_sha`、`mutation_version`（只有内容变才加一）、`dirty`；远端分叉时报"分叉"，不做强推（`WIKI_FORK_CONFLICT_MARK`）。读历史提交走 `dataDir/wiki-pinned/<库>-<提交>.json` 的固定目录缓存（`pagesAtCommit`），不读脏工作区。
- **推送**（`pushVault`）：把当前分支推到 `remote_url`；没配远端就明说推不了。`auto_push` 的库在提交后和 Host 启动时共用后台推送队列。启动补推跳过已登记推送成功或已由目标远端跟踪分支包含的发布提交，失败写 `push_error`。推送成功入账后，若 `origin` 的拉取地址对应本次推送目标，主机会快进本地 `origin/<branch>` 跟踪引用；与并发同步冲突时保留同步结果。
- **备份**（`service/wiki-backup.ts`）：对每个受管库做 `git bundle`，连同账本引用的提交（`published_commit`、授权的 `pinned_commit`、待批提议的 `base_commit`）一起打包；恢复时先验证每个 bundle 再安装，已有检出原样停到一边。

## 6. 迁移（一次性，显式操作）

账本升到 v61 时，`service/migrate-v61.ts` 的 `migrateTo61` 在一个迁移事务里跑完，顺序固定：

1. **库和页面加列**（`widenVault` / `widenPage`）：`wiki_vault` 加 `is_default`、`default_write_policy`、`write_rules_json`；`wiki_page` 加 `loading`、`projects_json`、`machines_json`。v60 用"最早的一个"回答默认库，v61 写下来。
2. **页面作用域回填**（`backfillPageScope`）：用一次 `git cat-file --batch` 按 `commit:path` 读出每个索引页的 frontmatter，把 `loading` / `projects` / `machines` 写成列；读不出来的页面（blob 没了、仓库不在）按"没有项目可见"写（`projects_json = '[]'`），审计进 `migration.wiki_page_scope_unverified`——只能收窄，不会放宽。顺手收下每个页面 `migrated_from` 里的条目编号与它的路径，第 6 步按它映射分管的读范围。
3. **写策略搬进库列**（`moveGovernance`）：v60 的 `wiki.writePolicy.<库编号>` 设置项搬进库的 `default_write_policy` / `write_rules_json` 后删掉。
4. **内嵌兜底导出**（`exportUndelivered`）：离线脚本没带走的活跃条目在这里导出——知识进默认库的页面，技能进技能目录；写失败就抛错，整个迁移回滚，表不动。
5. **给共享库开项目房间**（`openOwnRooms`）："所有项目可读"或"已有迁入页面"的库，补上 `projects/{project_slug}/` 目录前缀和它自己的写规则。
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

## 7. 演示数据

在线演示（`scripts/gen-demo-bundle.ts` 生成到 `docs-site/demo/`）用的是真实账本加真实 HTTP。种子在建库时登记一份真实的 Git Wiki 库：`createDemoWikiRepo` 建出 `global/`、`domains/`、`raw/` 等页面，`createVault` 登记成「Acme Domain Wiki」并给演示项目授权，再用 `proposeUpdate` 提一份页面修订提议、跑一次 `patrolAll`。技能目录也种两份 `<dataDir>/skills/<slug>/SKILL.md`，一份全局、一份绑到演示项目，绑定就是 `PUT /api/skills/registry/:slug` 写下的那一行。

演示里的知识只有这一份 Wiki：页面正文、常驻/按需标记、目录写策略、提议审批、lint 与巡检都在 `#/wiki` 上真做。

## 8. 落地现状

单轨 Git Wiki 已经整条落地（账本 v61）：

1. **对象与账本：** `wiki_vault` / `wiki_page` / `wiki_grant` / `wiki_proposal`，页面作用域和写策略都是列（§1、第 1 步落地）。
2. **写入与审批：** 四道门禁、目录写策略、提议状态与一键 `Revert`（§2、§3）。
3. **四个统一工具：** `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`，一份实现，MCP 服务名 `tycho-wiki`（§4）。
4. **技能：** 主机技能目录加 `skill_registry` 绑定，Git 技能源 `skill_source`（第 3 步落地）。
5. **维护：** lint、巡检、同步、推送与备份（§5）。
6. **迁移：** v61 自动迁移加离线导出脚本（§6）。

## 第 1 步落地：Wiki 的形状

账本 v61 的对象就是 §1 那六个：`wiki_vault` / `wiki_page` / `wiki_grant` / `wiki_proposal` / `skill_source`，加上技能目录与 `skill_registry` 绑定。库的默认库标记、写策略和页面的作用域都是列；历史任务的 `skills_json` 保留原文；`project_lead` 的读范围列叫 `wiki_prefixes_json`。审计动作是 `wiki.vault_create` / `wiki.vault_update` / `wiki.vault_delete`、`wiki.grant_set` / `wiki.grant_revoke`、`wiki.sync` / `wiki.push` / `wiki.patrol`、`wiki.propose` / `wiki.proposal_apply` / `wiki.proposal_reject`。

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
