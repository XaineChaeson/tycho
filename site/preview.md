# 双语出版预览

在仓库根目录使用 Node 24 和 npm。先安装两套构建依赖，再生成独立的静态站点。

```sh
npm ci --prefix console
npm ci --prefix site
npm --prefix site run build
npm --prefix site run preview
```

打开终端显示的地址，在端口后加 `/tycho/zh/` 或 `/tycho/en/`。真实 Console 只在访客选择演示链接后加载。构建在临时目录中使用测试登录、模拟节点与独立账本；浏览器操作只影响当前页面的示例数据。

`npm --prefix site run check` 在回环地址的随机端口检查旧书签、两种语言的成品、源码参考、Pagefind 搜索和 Demo，并在一次性副本中验证四种坏产物会被拒绝。macOS 默认用已安装的 Edge；Linux CI 在 site 目录执行 `npx --no-install playwright install --with-deps chromium`。用 `TYCHO_DOCS_BROWSER=msedge` 可指定本机 Edge，`TYCHO_DOCS_SHOTS` 可指定截图目录。

首页与正文在 `src/` 中编辑。CLI、HTTP 设置和 Wiki 工具参考在构建时由 `scripts/reference.mjs` 生成。兼容清单 `legacy-bookmarks.json` 源自 v1.2.0 的 30 页与 283 个站内链接片段；尚待迁移的正文先链接到预览包内保留原锚点的旧文章。正式 Pages 使用现有工作流。PR 的 **Docs preview** 工作流只提供 `tycho-docs-preview` 静态附件；将其解压到本地静态服务器的 `tycho/` 子目录即可离线查看。
