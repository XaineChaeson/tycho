# Codex CLI 0.172.0 的实录：宿主 `service_tier` 与命令行会话层

2026-12-04 在 Windows 11 控制器工作站上，对 `codex-cli 0.172.0`（npm 装的 `codex`）录制的真实输出，
**零额度、零网络**：只跑本地毫秒级的 `app-server --print-startup-config`、`generate-json-schema --out`，
和一条 `app-server` 的 `config/read` JSON-RPC。不跑 `exec`、不跑任何回合、不发起模型请求。

录制方式：

1. 建一个 `%TEMP%` 下的临时 `CODEX_HOME`，里面只有一份 `config.toml`，内容与机器上主人的交互式配置同形：

   ```toml
   model = "gpt-5.2-codex"
   service_tier = "ultrafast"
   cli_auth_credentials_store = "file"

   [features]
   fast_mode = true
   ultrafast_mode = true

   [desktop]
   service_tier = "keep-nested"
   ```

   目录里**没有** `auth.json`，环境里也清掉了 `CODEX_API_KEY` / `OPENAI_API_KEY`。

2. `ambient/user-layer.json`：起 `codex app-server`，按行收发 JSON-RPC——
   `initialize` → `initialized` → `config/read`（`includeLayers: true`），存下 `config/read` 的
   `result` 整段（`config` 110 个键、`origins`、`layers`）。没有任何 `-c`。
3. `ambient/session-flags.json`：同一份 `CODEX_HOME`、同一条 `config/read`，起 `app-server` 时加
   `-c service_tier="default" -c features.fast_mode=false -c features.ultrafast_mode=false`。
4. `ambient/service-tier-type-error.json`：`codex app-server -c service_tier=0 --print-startup-config`
   的 stdout（退出码 1）。
5. `ambient/unknown-feature-accepted.json`：`codex app-server -c features.no_such_feature_xyz=false --print-startup-config`
   的 stdout（退出码 0）。
6. `ambient/generate-json-schema.json`：`codex app-server generate-json-schema --out <dir>` 生成的
   `codex_app_server_protocol.schemas.json` 里，这条声明所依赖的两个定义**原文**（`definitions.v2`
   下按路径取，未改一个字节）：`TurnStartParams.properties.serviceTierForTurn` 与
   `ConfigLayerSource.oneOf[sessionFlags]`。

这份实录说明四件事：

| 事实 | 出处 |
|---|---|
| 宿主 `config.toml` 的 `service_tier = "ultrafast"` 是 user 层，值就是 `"ultrafast"` | `user-layer.json`：`config.service_tier` 与 `origins.service_tier.name.type === "user"` |
| `-c service_tier="default"` 压过它：值变 `"default"`，来源变会话层 | `session-flags.json`：`config.service_tier === "default"`，`origins.service_tier.name.type === "sessionFlags"` |
| `features.fast_mode` / `features.ultrafast_mode` 同理：`true`（user 层）→ `false`（sessionFlags 层）；`[features]` 小节里的写法与顶层点路径写法都被读 | 两份文件的 `config.features` 与 `origins["features.fast_mode"]` |
| `[desktop]` 小节里的同名 `service_tier = "keep-nested"` 不受影响 | 两份文件的 `config.desktop.service_tier` 都是 `"keep-nested"` |

还有两件是**给 0.172.0 之前版本的安全判断**用的：

- `service-tier-type-error.json`：`-c` 的值按 TOML 解析后再按类型校验——`service_tier=0` 让整个
  配置加载失败（`invalid type: integer \`0\`, expected a string` / `in \`service_tier\``），退出码 1。
  所以给 `service_tier` 的字符串必须带引号写成 `service_tier="default"`，不能写裸词。
- `unknown-feature-accepted.json`：把**未知**特性经 `-c features.<名字>=false` 传进去**不会**让命令失败
  （退出码 0；未知特性只在 `--enable`/`--disable` 这类命令行选项上报错）。这正是 tycho 敢在每一轮都写
  `-c features.fast_mode=false` 的理由：一个还没有这两个特性的旧版本只会把它当成没人读的配置值。

`generate-json-schema.json` 里 `serviceTierForTurn` 的原文写着
`Use "default" for standard speed.`；`ConfigLayerSource` 的 sessionFlags 变体写着
`Session-layer overrides supplied via \`-c\`/\`--config\`.`。两者一起说明：要压过宿主交互式配置而不碰机器上的文件，
唯一的位置就是命令行上的 `-c`。

## 脱敏说明

- 临时 `CODEX_HOME` 的路径替换为 `<codex-home>`（`origins` 与 `layers` 里的 `file` 字段）。除这一处，
  实录原样保留。
- 目录里没有 `auth.json`，环境里没有 API key，因此实录里没有任何凭据、令牌或账号身份。

## 没录到的形状

- 真正的 `codex exec` 回合里 `serviceTierForTurn` 生效后的计费结果（那要联网、要耗额度）。
- Windows 沙箱、`profile` 层与 `project` 层（仓库 `.codex/config.toml`）里同名键的优先级：本机只录了
  user 层与 sessionFlags 层，`project` 层在 user 层之上、sessionFlags 层之下。
- `-c service_tier="fast"` 或其它非 `default` 字符串：CLI 只校验类型不校验取值，本机没有录它的下游行为。
