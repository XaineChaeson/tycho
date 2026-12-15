# 双语文档的构建与发布

在仓库根目录使用 Node 24 和 npm。先安装两套构建依赖，再生成独立的静态站点。

```sh
npm ci --prefix console
npm ci --prefix site
npm --prefix site run build
npm --prefix site run preview
```

打开终端显示的地址，在端口后加 `/tycho/zh/` 或 `/tycho/en/`。真实 Console 只在访客选择演示链接后加载。构建在临时目录中使用测试登录、模拟节点与独立账本；浏览器操作只影响当前页面的示例数据。

## 本机验收和隔离 CI

本机网页操作和视觉验收按 agent-computer-use 使用 Ego Lite 的任务独立空间，只关闭自己创建的页面。仅原生窗口或网页接口办不到的步骤用 CUA Driver。遇到钥匙串、凭据或授权提示立即停下，不点击、不重试。缺工具如实记录未测项，不下载浏览器、不借用个人配置。仅用户当次点名才做对应浏览器兼容性测试。使用上面的预览地址实拍并逐图复核，分别记录本机结果、CI 检出提交与树、未测项。Ego Lite 不是 Playwright 通道。

以下约定适用于含 `scripts/browser-preflight.ts` 的源码。旧检出可能默认启动 Edge，先核对入口。本机可运行 `DOCS_PR_BASE=origin/main npm run docs:check` 检查源码和文档一致性。它不启动浏览器，也不覆盖页面交互。默认运行控制台 `e2e` 或站点 `check` 会在本机报错退出，不能算通过。请在 PR 的 CI 里查看完整结果。

隔离 Linux CI 单独准备 Playwright Chromium。浏览器步骤通过 `ci-loopback.sh --browser` 在临时主目录和仅回环网络中运行。控制台保留各组端到端用例。站点 `npm --prefix site run check` 检查旧书签、双语成品、源码参考、Pagefind 搜索和 Demo，并在一次性副本中验证四种坏产物会被拒绝。`TYCHO_DOCS_SHOTS` 可指定截图目录。

仅限当次点名的兼容性复核，可在 `node site/scripts/check.mjs`、`node site/scripts/capture.mjs matrix site/dist 输出目录` 或 `node console/e2e/registry-browser.mjs` 末尾加一个 `--compat-browser=名称`。名称限 `chromium`、`chrome` 或 `msedge`，须已有对应依赖、浏览器与构建产物。使用临时配置，失败即停。清除旧的 `TYCHO_DOCS_BROWSER` 和远程连接设置。这些单项复核不代替整套 CI。

## 编写与发布

首页与正文在 `src/` 中编辑。CLI、全量配置和两类 MCP 工具参考在构建时由 `scripts/reference.mjs` 生成。兼容清单 `legacy-bookmarks.json` 源自 v1.2.0 的 30 页与 283 个站内链接片段。每个旧入口转到相应操作步骤、参考组或明确标注的历史资料。

PR 的出版检查在 `site/dist/` 成品上验证两种语言、旧锚点、Pagefind、Demo、坏样本，再上传 `tycho-docs-preview`。本地查看附件时解压到静态服务器的 `tycho/` 子目录。主线 Pages 复用同一工作流，将已检查的目录直接交给部署作业。需恢复旧站时从上一个发布提交重跑其 Docs Pages，或在主线上回退切换 PR。
