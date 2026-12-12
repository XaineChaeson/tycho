# 在同一台机器复测控制台和工具目录

[读路径改动 #90](https://github.com/XaineChaeson/tycho/pull/90) 用任务详情、分段查询等局部指标衡量十倍目标。[控制台重建 #91](https://github.com/XaineChaeson/tycho/pull/91) 另测了会话切换。下面用同一套操作比较读路径改动前的 `bcdde1d`、界面重建前的 `181bdfa`、本次优化前的 `347f138` 和本次提交。工具按项目能力挂载之前的基线取 [#166](https://github.com/XaineChaeson/tycho/pull/166) 的第一父提交 `900b706`。

## 复跑

在干净的当前检出根目录运行。使用满足项目要求的 Node、本机已安装的 Edge 和各版控制台锁文件。先装依赖并完成所有构建。选择机器空闲时段，串行测量。开始和结束的负载均在结果里。若中途有其他重负载，保留原记录并分开重测，避免跨负载计算倍数。

```sh
set -eu
out=$(mktemp -d)
echo "$out"
npm ci
npm --prefix console ci
npm run build:console
for rev in bcdde1d 181bdfa 347f138 900b706; do
  mkdir "$out/$rev"
  git archive "$rev" | tar -x -C "$out/$rev"
  if [ "$rev" != 900b706 ]; then
    (cd "$out/$rev" && npm --prefix console ci && npm run build:console)
  fi
done

probe=console/e2e/measure-history.mjs
TYCHO_MEASURE=catalog node "$probe" "$out/900b706" 20 > "$out/catalog-900b706.json"
for rev in bcdde1d 181bdfa 347f138; do
  node "$probe" "$out/$rev" 20 > "$out/$rev.json"
done
node "$probe" . 20 "$out" > "$out/current.json"
node console/e2e/measure-size.mjs bcdde1d 181bdfa 347f138 HEAD > "$out/size.json"
```

脚本从对应版本加载测试服务，每次新建临时账本、假执行器、回环随机端口和一次测试登录。只传入可信源码目录。不需要生产数据或供应商调用。可设 `TYCHO_MEASURE=http` 单独重复读接口。回退验证可在临时的 `347f138` 源码目录中只替换 `service/http-task-views.ts`，分别在替换前、替换后和还原后执行同一命令。没有持久格式变化。

## 怎么读结果

- 两个项目各 120 轮合成问答。研发项目有 256 项挂起工作及 16 个子任务，另有 1,200 项已结束工作，其中 12 项完成、6 项有会话，其余已放弃。意在放大历史积压，不能外推到全部工作都在运行或有很深轮次历史的项目。列表应含 270 个根项、16 个子项，结束总数为 1,200。记录首次完整列表对单项和批量续接方法的调用数，批量方法内部按 400 个编号分块。
- 每版丢弃一次预热，之后每轮新建 1440 × 900 中文浏览器上下文。冷开从已登录导航到第一条派发任务，主机和浏览器进程已热。通过相同地址进入研发聊天、切到日程、切回研发、返回派发列表、滚到底部并等虚拟行更换。每次等对应内容布局完成并跨两次动画帧回调。SSE 从本地修订可见任务标题到收到 changed 事件并显示新标题。计时含自动化开销，不等同于真实用户 INP，也不复刻 #91 的悬停预取。
- HTTP 从回环请求到解析完 JSON，分别读完整顶层列表、有 16 个孩子的详情、分段消息 50 条。`segment` 单测账本读取 50 条。各列单位毫秒，按排序后第 ⌈p × n⌉ 项计算 p50、p95。用旧值除以新值，达到 10 才说明这一项达到十倍。
- 工具目录按日程、研发排列。日程不绑定登录、仓库或分管，研发使用测试登录、示例仓库、机器派生权限、交付授权和一个活跃分管。两者共用隔离主机的测试机器。逐次改任务标题，逐字节比较总控 `tools.list` 的 JSON 与初始值。只量 MCP 工具前缀，未包含原生工具、系统提示和对话。日常回合前缀 99.9% 不变的目标无法由这组固定能力样本证明。真实缓存读占比需要同一项目、时段和执行器的用量记录，按缓存读除以新增输入、缓存写入和缓存读之和，缺数据或分母为零时留空。
- 规模只看 Git 中 JS、TS 及其 JSX、模块变体与 CSS 的非空行（含注释）和原始字节。业务取 console/src 和 service、runner、adapters、node、channels、cli、shared。测试含 tests、console/e2e、console/src/test、`__tests__` 和 test/spec 文件。tests/fixtures 只计字节，其他源码另列。锁文件、翻译 JSON、文档、桌面壳和未跟踪的构建输出不计入业务。代码缩减十倍的阈值取基线的 10%。
