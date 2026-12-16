---
title: 参与贡献
description: 准备一次改动，找到对应的测试并提交拉取请求。
---

先从仓库的贡献指南安装开发依赖。项目根目录负责服务端与命令行，控制台在独立的 console 工程。只改文档时，找到读者真正使用的入口，并核对同一内容的两种语言。

Linux 备份轮换测试需要 Python 3 和完整 Git 历史。CI 在独立的回环网络和进程空间里核对文件占用，再用本地检出的 v1.7.0 程序恢复合成副本。缺少原版源码会使检查失败，测试不会联网补取。

<span id="step-prepare"></span>

## 准备拉取请求

修 bug 先写能重现问题的测试。改动涉及用户操作时，在同一个拉取请求里同步对应说明。运行相关测试、类型检查和文档核验；在拉取请求中写明你验证了什么、如何复验。

```sh
npm test
npm run typecheck
npm run docs:check
```

[开发环境与完整检查清单（英文）](https://github.com/XaineChaeson/tycho/blob/v1.3.0/CONTRIBUTING.md) · [仓库维护约定（中文）](https://github.com/XaineChaeson/tycho/blob/v1.3.0/AGENTS.md)

[Tycho v1.3.0 发布和校验清单](https://github.com/XaineChaeson/tycho/releases/tag/v1.3.0)
