# LTrade Clone

模仿 [LTrade · 合約跟單](https://ltrade.letsacme.net/#/overview) 展示效果的独立项目，基于已公开的数据接口复刻「带单员」体系：带单员广场、即时信号、开仓/加仓/减仓/平仓记录、持仓与绩效分析。
另接入用户自有的 **DC forward 频道数据源**：把 `dc-forwarder` 里每个已订阅的 Discord 信号频道视为一位带单员，用同一套页面与字段展示各频道的归档信号与模拟绩效（右上角可切换「DC 频道 / LTrade 公开」，详见下文）。

> **Agent 必读约束**：任何 AI 在本仓库开发前必须先读并遵守 [`AGENTS.md`](./AGENTS.md)（`CLAUDE.md` 亦指向它）。
> 核心铁律：以目标 URL 为唯一参照基准，所有页面、路由、视觉、字段与交互都先对照目标站再实现；
> 仅参照公开页面与只读接口，代码独立实现，不自行发明或静默偏离目标站。
> 开发流程：每次基于最新 `main` 拉 `dc/<任务名>` 分支开发，改完及时 push 到 GitHub，完成后合入 `main` 并推送。
> 功能开发必须走 **铁律 6 八步流程**：开发 → Review → 单元测试 → 提交并 Push → 发版 → 查线上日志 → 自动化功能验证 → 风险评估。

## 目标站结构

- 主题：深色（`#121511` / `#191e17` / 强调色 `#d2f779`），繁体中文界面，Hash 路由 SPA
- 主要页面：总览、我的跟单、我的带单员、带单员广场、即时信号、带单员分析、方案、常见问题；管理端含管理总览、会员管理、跟单监控

## 公开数据接口（无需登录）

| 接口 | 内容 |
| --- | --- |
| `/api/snapshot` | 带单员列表（id、名称、余额、recent 开仓记录、recentRealized、holdings） |
| `/api/lead-trades?lead=<id>&days=30` | 带单员开/加/减/平仓成交明细 |
| `/api/lead-performance?lead=<id>` | ROI、盈亏、胜率、回撤、收益曲线 |
| `/api/lead-activity?lead=<id>` | 核心统计、回撤、资金曲线 |
| `/api/demo/overview`、`/api/demo/points` | 模拟账本权益与曲线 |
| `/api/events` | SSE 实时推送（2026-12-23 实测免登录返回 401，见下方偏差说明） |

## 本实现（独立代码，零第三方依赖）

- `server.mjs`：Node.js 原生 HTTP 服务，提供静态文件 + 同源公开只读接口代理（白名单、20s 缓存、请求合并、上游失败回退 `data/sample/` 样本数据、不转发任何鉴权头）；并新增 DC 频道数据源接口（读取服务器 `shared/dc-leads.json`，本地回退 `data/dc/leads.json` 样本）。
- `index.html` / `styles.css` / `app.js`：Hash 路由 SPA，独立的深色绿黑主题与页面实现。
- 已实现页面：`#/` 首页（落地页 + 模拟账本 + 最新公开信号）、`#/overview` 总览、`#/leaders` 带单员广场（搜索 / 持仓方向筛选 / 近 30 天收益率降序 / 卡片）、`#/signals` 即时信号（带单员筛选 / 30s 自动刷新）、`#/analysis` 带单员分析（核心绩效 / 权益曲线 / 持仓 / 已实现损益 / 成交明细 / 开加减平统计）、`#/plans` 方案、`#/faq` 常见问题。
- 未实现页面（目标站需登录，不在公开只读参照范围）：我的跟单、我的带单员、管理总览、会员管理、跟单监控。若要实现先问用户。

### DC 频道数据源（每频道 = 一位带单员）

- **同步脚本**：`scripts/dc_forward_sync.py` 只读 `dc-forwarder` 的 `config.json` 与 `data/archive.db`，按频道独立回放近 N 天（默认 30）消息并跑 `copy_engine.Account` 模拟（与 `intel.simulate` 同口径：$4000 初始、每笔 $1000、滑点 2%、`reject_syms` 生效），输出单个 JSON 数据集；不写入 `dc-forwarder` 任何文件。
  - **解析同源线上**（2026-12-24）：逐条调用 `dc-forwarder` 与实盘跟单同一个入口 `signal_copier.parse_signal`（频道独立解析器 + 频道上下文补合约 + 止损挂载），并把生产结果的 `contract` 字符串还原为模拟层字段；不再使用通用模板层 `signal_formats.parse_message`。频道上下文记忆切成**纯内存回放**（不读/不写 `data/channel_context.json`），上下文 180 分钟 TTL 按消息时间（回放时钟）而非墙钟计算。
  - **等待归档完成**：读取前检查 `dc-forwarder-intel-archive.service` 是否仍在运行、以及 `data/archive.db` 的 mtime 是否静默（`--archive-quiet`，默认 25s），未完成时最多等待 `--archive-wait`（默认 150s），避免读到半截快照。
  ```bash
  python3 scripts/dc_forward_sync.py --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/dc-leads.json --days 30
  ```
- **数据集内容**：频道元信息（名称、服务器 guild、启用状态）、近窗口信号事件（开仓/卖方开仓/加仓/减仓/平仓/行情更新）、持仓、成交明细、已平仓回合、已实现损益、按 UTC 日历日的收益率曲线（含最大回撤）、开加减平统计。
- **数据源降级**：服务优先读 `DC_DATA_FILE`（默认 `/opt/ltrade-clone/shared/dc-leads.json`），不存在/不可解析时回退仓库内样本 `data/dc/leads.json`；响应头 `X-Data-Source: dc-live | dc-sample`。前端状态标签同步显示「DC 频道」或「样本资料」。
- **定时刷新**：服务器 crontab 每 10 分钟在 `:05/:15/:25/:35/:45/:55` 执行 `dc_forward_sync.py` 原子替换 `shared/dc-leads.json`（脚本先写 `.tmp` 再 `os.replace`）；错开 `dc-forwarder-intel-archive.timer`（每 10 分钟 `:00/:10/:20/...` 增量归档，约 2–4 分钟）并在读取前等待归档静默。Node 侧按文件 mtime 缓存，无需重启服务。
- **DC 接口（与目标站 `/api/*` 同构，字段语义见 `server.mjs`）**：

| 接口 | 内容 |
| --- | --- |
| `/api/dc/meta` | 生成时间、窗口天数、频道总数/活跃数、信号数 |
| `/api/dc/snapshot` | `leads[]`（每个频道一个带单员，附 `holdings`、`recent` 最近 60 条信号、`recentRealized`） |
| `/api/dc/signals` | 全部信号事件（按时间倒序） |
| `/api/dc/lead-performance?lead=<频道id>` | `{data:{roi,pnl,winRate,drawdown,points}}` |
| `/api/dc/lead-trades?lead=<频道id>&days=30` | `{ready,rows,rounds,more}`（`days` 按生成时间裁剪） |
| `/api/dc/lead-activity?lead=<频道id>` | 核心统计、`points`、`actions`、曲线 |

- **校验**：`lead` 必须为 1–25 位数字（否则 400）、`days` 必须为 1–365 整数（否则 400）、未知频道 404、未知 `/api/dc/*` 一律 404 `endpoint not allowed`；接口只读且不回传任何凭据。
- **口径与已知限制**：
  - 胜率 = 已平仓回合中盈利回合占比（与页面「已平仓回合」明细自洽）；收益率 = `(期末权益 - 初始资金) / 初始资金`，期末权益的持仓标记价带 10 倍偏离护栏（解析异常如把到期年份当权利金时回退成本价）。
  - 统计窗口为近 30 天：仅含窗口内的信号回放，窗口前已开仓、窗口内只减仓/平仓的频道（如 `kk-10k挑战`、`波段量化操作v2`）会显示 0 成交与 $4000 基准权益。
  - `dc-forwarder` 的信号解析对文字较宽松，部分评论里的 `trim`/`加仓` 措辞会被识别为减仓/加仓信号；无持仓时的减仓/平仓在模拟账本中是空操作，不会产生虚假成交。

### 运行

```bash
sh scripts/install_hooks.sh   # 新 clone 先装流程钩子（禁止 main 直接提交 + commit 后自动 push + push 前跑单测）
node server.mjs               # 默认 http://127.0.0.1:4173 ，PORT 可覆盖
```

### 开发流程（铁律 6，强制八步，逐步留证）

| 步骤 | 内容 | 本仓库命令 / 证据 |
| --- | --- | --- |
| 1 | 代码开发 | 基于最新 `main` 拉 `dc/<任务名>` 分支实现 |
| 2 | 代码 Review | 通读 `git diff` 自审，结论写入提交信息 |
| 3 | 代码测试（单元测试） | `sh scripts/test.sh`（`node:test`，离线确定性），全绿才能继续 |
| 4 | 提交并 Push | commit 后 `post-commit` 自动推送分支；`pre-push` 再强制跑单元测试，失败拦截 |
| 5 | 发版 | 部署已推送的任务分支（先备份、记录 SHA，禁止直接改服务器 `main`） |
| 6 | 检查线上日志 | 查服务日志无报错/异常堆栈，进程与端口正常 |
| 7 | 功能验证（自动化 + 手工点测） | `node scripts/verify.mjs <线上地址>`：无头浏览器逐路由查控制台报错、关键元素与接口，并自动点测搜索/筛选/下拉/路由切换等交互；再人工复核核心流程 |
| 8 | 风险评估与优化分析 | 有风险明确告知用户；通过后才合入 `main` 并推送 |

> 任一步失败必须停下修复后重跑；缺失条件（无测试/无部署目标/无法验证）须如实说明并先向用户确认，禁止跳步。
> `LTRADE_OFFLINE=1 node server.mjs` 可离线演示（不请求目标站，直接用 `data/sample/` 样本数据）。

### 与目标站的偏差（显式记录）

| 项 | 目标站如何 | 本实现如何 | 原因 |
| --- | --- | --- | --- |
| 实时推送 | `/api/events` SSE | 30 秒轮询 `/api/snapshot` 聚合 `recent` | 2026-12-23 实测免登录请求 `/api/events` 返回 401，且公开接口无 CORS 头；轮询仅用公开只读接口，避免高频请求 |
| 数据获取 | 前端直连同源接口 | Node 同源代理白名单转发 + 20s 缓存 + 样本回退 | 目标站公开接口无 `Access-Control-Allow-Origin`，浏览器跨域直连会被拦截；代理同时避免压测目标站 |
| 盈亏颜色 | `--good:#82d8b8`（盈利/做多绿）、`--bad:#ff9a9e`（亏损/做空红） | 完全一致 | 目标站为币安 USDⓈ-M 永续合约口径（加密市场惯例），按唯一参照基准对齐 |
| 带单员卡片「近 72 小时估算收益率」 | 目标站自研估算 | 以 `recentRealized` 近 72h 已实现 + `holdings` 标记价浮盈 ÷ `balance` 估算 | 仅能使用公开字段，口径为独立近似实现 |
| 带单员广场排序 | 目标站「各组依近 72 小时估算收益率由高到低排序」（卡片同时展示近 30 天收益率） | `#/leaders` 按近 30 天收益率（`/api/lead-performance` 的 `roi`，DC 频道同步取快照 `roi`）由高到低排序，数据不足者列于组末；纯函数 `leader-sort.mjs` | 用户明确要求「近 30 天收益率 就是按照 30 天收益率从高到低排序」 |
| 登录/实盘/管理功能 | 需注册登录、绑定 Binance API | 不实现 | 超出公开只读参照边界，按 `AGENTS.md` 铁律 2 禁止绕过鉴权 |
| 文字与字体 | 繁体中文（`lang="zh-Hant-TW"`、`PingFang TC`/`Noto Sans TC`） | 全部中文简体（`lang="zh-Hans-CN"`、`PingFang SC`/`Noto Sans SC`/`Microsoft YaHei`） | 用户明确要求「以后的字体全部使用中文简体」，按 `AGENTS.md` 铁律 5 显式覆盖；外部接口返回的带单员名称原样保留 |
| DC 频道数据源 | 目标站只有币安合约带单员维度，无 Discord 频道 | 右上角新增「DC 频道 / LTrade 公开」数据源切换，把用户自有 `dc-forwarder` 的每个订阅频道映射为一位带单员，复用同一套页面/字段 | 用户明确要求「一个频道即为一个带单员的维度」；默认数据源为 DC 频道，可切回目标站公开数据对照 |
| DC 频道标的与口径 | 币安 USDⓈ-M 永续合约、USDT 保证金、目标站自研绩效口径 | 频道信号为美股/期权（权利金），盈亏与权益单位为 USD；按 `dc-forwarder` 模拟口径回放（$4000 起、每笔 $1000、滑点 2%、减去 `reject_syms`、30 天窗口），卡片与图表标注「频道模拟账户」 | DC 信号本身是期权/美股而非合约，只能按 `dc-forwarder` 现有模拟账本口径聚合；结构字段与目标站保持一致以便复用页面 |
| DC 图片消息 | — | 归档中纯图片无文本消息未接 OCR，只计入 `ocrSkipped` 统计、不产生信号 | 当前归档链路未做 OCR，避免臆测图片内容 |

## 线上部署

- 访问地址：<https://ltrade-clone.43-128-156-201.sslip.io/>
  （服务器 `43.128.156.201`；`*.43-128-156-201.sslip.io` 为免费通配域名，无需自建 DNS，HTTPS 证书由 acme.sh 自动续期）
- 架构：nginx（80 → 301 HTTPS；443 反代）→ Node 服务 `127.0.0.1:4190`，systemd 单元 `ltrade-clone`
- 代码目录：`/opt/ltrade-clone/releases/<commit-sha>`，`current` 软链指向当前版本；**禁止在服务器上直接改代码**
- 发版（只部署已推送的提交，见铁律 6 第 5 步）：
  ```bash
  ssh ubuntu@43.128.156.201 "sudo bash /opt/ltrade-clone/deploy.sh <commit-sha>"
  ```
  `deploy_server.sh` 会下载该提交、切换 `current`、重启服务并做健康检查；健康检查失败自动回滚上一版本。
  脚本更新时把 `scripts/deploy_server.sh` 覆盖到 `/opt/ltrade-clone/deploy.sh`。
- 回滚：`ln -sfn /opt/ltrade-clone/releases/<上一版本SHA> /opt/ltrade-clone/current && systemctl restart ltrade-clone`
- 日志：`sudo journalctl -u ltrade-clone -n 100 --no-pager`；`/var/log/nginx/access.log`、`/var/log/nginx/error.log`
- DC 频道数据刷新：`/opt/ltrade-clone/shared/dc-leads.json` 由服务器 crontab 每 10 分钟（`:05/:15/:25/:35/:45/:55`）
  执行 `python3 /opt/ltrade-clone/current/scripts/dc_forward_sync.py --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/dc-leads.json --days 30`
  生成（只读 `dc-forwarder` 归档，不写其任何文件；解析与线上 `signal_copier.parse_signal` 同源）；Node 服务按 mtime 自动重载，无需重启。
- nginx：`/etc/nginx/sites-available/ltrade-clone`；证书：`/etc/nginx/ssl/ltrade-clone/`（acme.sh，webroot `/var/www/ltrade-acme`）

## 状态

公开页面与展示链路已实现，按目标站页面结构、术语、配色与公开字段口径完成验收，并已部署上线：
<https://ltrade-clone.43-128-156-201.sslip.io/>

DC 频道（每频道一位带单员）数据源已接入：`/api/dc/*` 接口、前端数据源切换、19 个订阅频道（活跃频道 15 个）的 30 天归档信号与模拟绩效，线上由定时任务刷新 `shared/dc-leads.json`。

## 仓库

- 本地：`/Users/roy/office/dc-forwarder/ltrade-clone`
- 远程：`https://github.com/zhaoyaleiroy-ai/ltrade-clone`
