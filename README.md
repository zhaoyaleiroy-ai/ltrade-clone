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
- 已实现页面：`#/` 首页（落地页 + 模拟账本 + 最新公开信号）、`#/overview` 总览、`#/leaders` 带单员广场（搜索 / 持仓方向筛选 / **4 维度交互式排序**：近 30、90 天收益率与近 30、90 天盈亏，升降序、名次、停用/资料不足置底、30·90 天背离提示、卡片 / 对比表双视图、偏好记忆；DC 模式为所选全局账户 × 频道的长桥模拟盘真实订单绩效，跟随账户下拉变化；LTrade 公开数据源仍为单维度近 30 天收益率排序）、`#/signals` 即时信号（DC 模式按所选长桥模拟盘账户展示各频道真实成交订单，实时信号页按频道筛选 / 30s 自动刷新）、`#/analysis` 带单员分析（DC 模式为「账户 × 频道」长桥模拟盘真实订单分析：核心绩效 / 权益曲线 / 真实持仓 / 已实现损益 / 真实成交 / 开加减平统计；LTrade 公开数据源仍为原公开带单员口径）、`#/records` 频道开仓记录（长桥模拟盘真实订单，频道筛选 / 全局账户维度 / 主动刷新 / Excel 8 列表格 + 盈亏比例，盈利红 / 亏损绿）、`#/plans` 方案、`#/faq` 常见问题。
- 未实现页面（目标站需登录，不在公开只读参照范围）：我的跟单、我的带单员、管理总览、会员管理、跟单监控。若要实现先问用户。

### DC 频道数据源（每频道 = 一位带单员）

- **同步脚本**：`scripts/dc_forward_sync.py` 只读 `dc-forwarder` 的 `config.json` 与 `data/archive.db`，按频道独立回放近 N 天（默认 30）消息并跑 `copy_engine.Account` 模拟（与 `intel.simulate` 同口径：$4000 初始、每笔 $1000、滑点 2%、`reject_syms` 生效），输出单个 JSON 数据集；不写入 `dc-forwarder` 任何文件。
  ```bash
  python3 scripts/dc_forward_sync.py --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/dc-leads.json --days 30
  ```
- **数据集内容**：频道元信息（名称、服务器 guild、启用状态）、近窗口信号事件（开仓/卖方开仓/加仓/减仓/平仓/行情更新）、持仓、成交明细、已平仓回合、已实现损益、按 UTC 日历日的收益率曲线（含最大回撤）、开加减平统计。
- **数据源降级**：服务优先读 `DC_DATA_FILE`（默认 `/opt/ltrade-clone/shared/dc-leads.json`），不存在/不可解析时回退仓库内样本 `data/dc/leads.json`；响应头 `X-Data-Source: dc-live | dc-sample`。前端状态标签同步显示「DC 频道」或「样本资料」。
- **定时刷新**：服务器 crontab 每 10 分钟执行 `dc_forward_sync.py` 原子替换 `shared/dc-leads.json`（脚本先写 `.tmp` 再 `os.replace`）；Node 侧按文件 mtime 缓存，无需重启服务。
- **DC 接口（与目标站 `/api/*` 同构，字段语义见 `server.mjs`）**：

| 接口 | 内容 |
| --- | --- |
| `/api/dc/meta` | 生成时间、窗口天数、频道总数/活跃数、信号数 |
| `/api/dc/snapshot` | `leads[]`（每个频道一个带单员，附 `holdings`、`recent` 最近 60 条信号、`recentRealized`） |
| `/api/dc/signals` | 全部信号事件（按时间倒序） |
| `/api/dc/lead-performance?lead=<频道id>` | `{data:{roi,pnl,winRate,drawdown,points}}` |
| `/api/dc/lead-trades?lead=<频道id>&days=30` | `{ready,rows,rounds,more}`（`rows` 含 `opened` 回合首次开仓时间，`rounds` 含 `opened`/`closed`；`days` 按生成时间裁剪） |
| `/api/dc/lead-activity?lead=<频道id>` | 核心统计、`points`、`actions`、曲线 |

- **校验**：`lead` 必须为 1–25 位数字（否则 400）、`days` 必须为 1–365 整数（否则 400）、未知频道 404、未知 `/api/dc/*` 一律 404 `endpoint not allowed`；接口只读且不回传任何凭据。

### 频道开仓记录看板与「账户 × 频道」真实订单分析（长桥模拟盘）

- **全局账户维度（最外层）**：右上角「DC 频道 / LTrade 公开」数据源切换的左侧新增**账户下拉框**（`#global-account`），DC 模式下可见；账户来自长桥订单同步数据集 `lb-records.json` 的 `accounts`（目前为 M2 / M14 / M21 三个模拟盘，按 `member_id` 升序），后续在 dc-forwarder 新增/启用模拟盘会员会自动出现并纳入同步，无需改前端。LTrade 公开数据源下隐藏。选择会保存到 `localStorage`（`ltrade.account`）并贯穿「带单员广场」「带单员分析」「开仓记录」「即时信号」四页，深链支持 `?account=M14`。**只纳入模拟盘（paper）凭据**，实盘账户按既有安全口径（`longbridge_records_sync.py` 跳过非 paper token）不进入该数据集。
- **页面**：`#/records`（导航「开仓记录」），按「全局账户 × 频道」展示真实开仓明细；表头与「期权跟单频道开仓明细」Excel 完全一致（行按 `交易日(ET)` 倒序、同日内按开仓时间倒序，最新在最上）：`交易日(ET)`、`开了哪些仓`、`开仓时间(ET)`、`开仓张数（单张价 × 张数）`、`开仓金额`、`平均平仓价`、`平仓时间(ET) · 张数 @ 成交价`、`盈亏金额`，并额外展示计算列 `盈亏比例`（`pnlPct` = 已实现盈亏 ÷ 已平仓部分对应的开仓成本 × 100，未平仓显示 `—`）；盈亏配色按国内习惯「盈利红 `+$` / 亏损绿 `-$`」（`.mkt-up` / `.mkt-down`，与全站 `.gain` / `.loss` 同色）；支持频道下拉、全局账户下拉与「主动刷新」按钮，深链支持 `#/records?lead=<频道id>&account=M14`。
- **带单员分析（`#/analysis`，DC 模式）**：以「全局账户 × 频道」为维度，**全部数据基于长桥模拟盘真实订单与真实持仓**（不再使用归档信号回放数据集）：
  - 持仓：当前持仓数量来自长桥 `stock_positions()` 真实持仓，按「同账户 + 同合约」订单 FIFO 归属到频道；标记价优先平台行情最新价（`config.multi_tenant.quote`），失败回退最新成交价。
  - 成交 / 已实现损益：全部 `Filled` 订单按真实成交价 FIFO 配对（卖出订单缺账本归属时也能归到被平仓的频道）；期权到期（到期日早于当日 ET）按权利金归零确认损失并计入已实现。
  - 绩效口径：收益率 = 盈亏（已实现 + 持仓浮盈）÷ 累计开仓成本；胜率 = 已平仓回合中盈利回合占比；最大回撤按净值曲线（1 + 收益率）峰谷计算；权益走势为各交易日末 `累计盈亏 ÷ 累计开仓成本`；未扣手续费。
- **带单员广场（`#/leaders`，DC 模式）**：以「全局账户 × 频道」的长桥模拟盘真实订单绩效为唯一数据源（不再使用 `dc-leads.json` 的频道模拟回放口径），切换 M2 / M14 / M21 时排名与卡片数字随之变化：
  - **排序与视图（用户 2026-12-25 确认方案）**：页头与筛选栏之间新增吸顶排序栏（沿用站内筛选 pill 与 `source-switch` 样式），维度四选一：近 30 天收益率 / 近 90 天收益率 / 近 30 天盈亏 / 近 90 天盈亏；右侧「↓ 从高到低 ⇄ ↑ 从低到高」切换方向，默认仍为近 30 天收益率降序；再次点击当前维度也会切换升降序（对比表表头同样可点）。前端并行请求 `/api/dc/account-leaders?account=…&days=30` 与 `days=90`（同一接口同一算法，仅窗口不同），`mergeLeaderWindows` 合并为 30 天原字段 + `roi90 / pnl90 / invested90 / trades90 / rounds90 / winRate90`；纯函数在 `leader-sort.mjs`（`sortLeadersByMetric` / `leaderMetricOf` / `isLeaderDivergent` / `mergeLeaderWindows`）。
  - **置底与名次**：停用频道（`enabled=false`）与所选窗口资料不足（该窗口 `roi=null`，即无开仓成本 / 无成交）不参与排序，固定成组列于组末（分隔线「停用 / 资料不足 · 不参与排序」；升序也不会翻到顶部），组内保持接口原顺序；有效组按所选维度与方向排序并生成名次（`#1 #2 #3` 用 accent 色，对比表首列同步显示）。同值保持原顺序（稳定排序）。
  - **当前排序指标强调**：只把原版 `dl` 中对应指标标题（`dt`）标为 accent 色并追加 `↓/↑` 箭头，不改原版结构、字号；卡片左侧 accent 色条仍按原版规则（近 30 天收益率 > 0）。`30/90 天背离` warn chip：近 30 天与近 90 天收益率一正一负时，在状态 chip 同行提示。
  - **卡片 / 对比表双视图**：卡片沿用原版 `lead-card`（指标区共 5 项：近 30 天收益率、近 30 天盈亏、近 90 天收益率、近 90 天盈亏、持仓损益；权益曲线宽度 `8.5rem → 7rem`，使 4 个窗口指标在原版 `dl` 内两两并排）；对比表用原版 `table` 放入 `panel`，列为名次、频道、4 个窗口指标、最大回撤（90 天窗口）、胜率（近 30 天）、成交（近 30 天）、持仓、操作。
  - **偏好记忆**：排序维度、升降序、视图写入 `localStorage`（`ltrade.leadersSort`），刷新后沿用；「清除筛选」只重置搜索与持仓方向标签，不改排序偏好。
  - **LTrade 公开数据源不开放 4 维度**：2026-12-25 实测目标站 `/api/lead-performance?lead=<id>&days=30` 与 `days=90` 返回同一份 `roi/pnl/points`（上游忽略 `days`），无法得到真实的 90 天窗口指标，因此公开数据源保持原有「近 30 天收益率由高到低」单维度排序，不伪造 90 天数据。
  - 近 30 天收益率：`近 30 天盈亏 ÷ 近 30 天开仓成本`（`generatedAt − 30 天` 窗口，基于与带单员分析同一份真实成交/持仓明细重算）；近 90 天收益率同算法、窗口为 `generatedAt − 90 天`：
    - 近 30 天盈亏 = 窗口内已实现盈亏（`trades` 中减仓 / 平仓 / 到期动作的 `realized`）+ 窗口内开仓（`holding.opened ≥ 截止`）的当前持仓浮盈（真实持仓按平台实时行情标记价估算）；
    - 近 30 天开仓成本 = 窗口内开仓 / 加仓动作的 `price × qty × 乘数`（期权 ×100、正股 ×1）；
    - 不扣手续费；窗口内无开仓成本（无成交或仅有平仓）视为资料不足，收益率置空列于组末。
  - 卡片字段：持仓损益（全部当前真实持仓）、近 30 天收益率、近 30 天盈亏、近 90 天收益率、近 90 天盈亏、近 30 天开仓成本、近 30 天胜率（窗口内已平仓回合盈利占比）、最大回撤（90 天历史窗口）、成交笔数（近 30 天）、已平仓回合（近 30 天）、最新成交时间、当前持仓（真实持仓，可点选按持仓方向筛选）、历史权益曲线（90 天累计收益率，颜色按近 90 天收益率正负红盈绿亏）；与带单员分析同一套 FIFO / 到期归零口径。
  - 页面标题区明确标注「账户 X · 长桥模拟盘真实订单（与带单员分析 / 开仓记录同源）」，响应头 `X-Data-Source` 跟随 `lb-records.json` 来源。
- **即时信号（`#/signals`，DC 模式）**：展示所选长桥模拟盘账户在各频道的真实成交订单（开仓 / 加仓 / 减仓 / 平仓 / 到期，按成交时间倒序），支持频道筛选，与开仓记录/分析同源。
- **同步脚本**：`scripts/longbridge_records_sync.py`（只读）：用 dc-forwarder 的模拟盘凭据调长桥「查询订单」接口（`today_orders` + `history_orders`，默认近 90 天）与真实持仓 `stock_positions()`，与 PG `member_fills.order_id` 精确对齐归属频道，按「同账户 + 同合约」真实成交价 FIFO 配对计算平仓均价、平仓明细、盈亏与账户分析（持仓、成交、已实现、已平、动作、权益曲线与核心绩效）；跳过实盘凭据与非 active 会员，单账户失败不影响其他账户（错误写入 `errors`）。输出原子替换到 `/opt/ltrade-clone/shared/lb-records.json`（含 `rows` 与 `analysis[account][channel]`）。
  ```bash
  DCF_DB_BACKEND=pg /opt/dc-forwarder/.venv/bin/python /opt/ltrade-clone/current/scripts/longbridge_records_sync.py \
    --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/lb-records.json --days 90
  ```
  离线自检（不联网不连库）：`python3 scripts/longbridge_records_sync.py --self-test`（FIFO / 跨日前缀 / 部分平仓 / 正股乘数 / 未平仓 / 未归属排除 / 交易日倒序 / 盈亏比例 / 账户分析口径，24 项）。
- **接口**：
  | 接口 | 内容 |
  | --- | --- |
  | `GET /api/dc/accounts` | 长桥模拟盘账户列表 `accounts[]`（id/label/memberId/aaid）、`channels[]`、`generatedAt`、`historyDays`；无可用模拟盘账户时 503 |
  | `GET /api/dc/account-analysis?lead=<频道id>&account=<M2\|M14\|M21>` | 账户 × 频道分析：`summary`（realized/unrealized/pnl/roi/winRate/drawdown/invested/trades/rounds/wins/openPositions）、`points`（`[ms, 收益率小数]`）、`holdings`、`realized`、`trades`、`rounds`、`actions`；`lead` 非数字/账户不在列表 400，未知频道 404；无成交的频道 × 账户返回零值空结构 |
  | `GET /api/dc/account-trades?account=<M2\|M14\|M21>&lead=<可选频道id>` | 该账户在各频道的真实成交订单（按时间倒序），支持 `lead` 过滤；账户非法 400，未知频道 404 |
  | `GET /api/dc/account-leaders?account=<M2\|M14\|M21>&days=<1..365，默认 30>` | 带单员广场（DC 模式）：所选账户 × 全部频道近 `days` 天窗口的真实订单绩效 `channels[]`（id/name/guild/enabled/roi=近 days 天盈亏 ÷ 近 days 天开仓成本、roiAll=全窗口 roi 对照、pnl/realized/unrealized（窗口口径）、winRate（窗口已平仓回合）、invested（窗口开仓成本）、trades/rounds/wins（窗口）、drawdown（历史窗口）、holdings=当前全部真实持仓、points=历史累计收益率曲线、historyDays、updatedAt）；无开仓成本或停用频道 `roi=null`；账户非法 / days 非 1..365 整数 400 |
  | `GET /api/dc/channel-records?lead=<频道id>&account=<M2\|M14\|M21>` | 该频道 × 账户的开仓明细 `rows`（按 `交易日(ET)` 倒序；每行含 `pnlPct` 盈亏率，旧数据文件缺该字段时服务端按 盈亏 ÷ 已平仓部分开仓成本 补齐）、`summary`（笔数 / 已平 / 已实现盈亏）、可选账户 `accounts`、`generatedAt`；`lead` 非数字或账户不在列表 400，未知频道 404 |
  | `POST /api/dc/records-refresh` | 主动刷新：同步执行 `longbridge_records_sync.py` 后重读数据文件；单飞防并发（进行中 409）、成功后 10s 冷却（`throttled:true`）、脚本失败 502；仅允许 POST（GET 405） |
- **降级**：`lb-records.json` 不存在/损坏时回退随仓库样本 `data/dc/records-sample.json`；响应头 `X-Data-Source: longbridge-live | dc-sample`；离线模式（`LTRADE_OFFLINE=1`）下刷新接口返回 502 说明，不拉起长桥脚本。
- **定时刷新（可选）**：服务器 crontab 可加 `*/15 * * * * flock -n /tmp/ltrade-lb-records.lock env DCF_DB_BACKEND=pg /opt/dc-forwarder/.venv/bin/python /opt/ltrade-clone/current/scripts/longbridge_records_sync.py --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/lb-records.json --days 90 >> /opt/ltrade-clone/shared/lb-records-sync.log 2>&1`；不配置时由页面「主动刷新」按需更新。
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
| 盈亏颜色 | `--good:#82d8b8`（盈利/做多绿）、`--bad:#ff9a9e`（亏损/做空红），币安加密市场惯例绿涨红跌 | **全站统一国内习惯「赚钱红 / 亏钱绿」**：盈利/上涨 `#ff7b7b`（`.gain`/`.mkt-up`、做多与买入标签、正收益曲线）、亏损/下跌 `#4fc48a`（`.loss`/`.mkt-down`、做空与卖出标签、负收益曲线），覆盖首页、总览、带单员广场、即时信号、带单员分析、开仓记录（方案/常见问题无盈亏展示）；错误提示与状态色保留 `--bad`/`--good` 语义（非盈亏） | 用户 2026-12-25 明确要求「检查网站所有页面，赚钱的显示为红色，亏钱的显示为绿色，全部分析并修改」，属对目标站配色的显式覆盖；样式变量 `--mkt-up`/`--mkt-down`/`--chart-up`/`--chart-down` 统一维护 |
| 带单员卡片「近 72 小时估算收益率」 | 目标站自研估算 | 以 `recentRealized` 近 72h 已实现 + `holdings` 标记价浮盈 ÷ `balance` 估算 | 仅能使用公开字段，口径为独立近似实现 |
| 带单员广场排序 | 目标站「各组依近 72 小时估算收益率由高到低排序」（卡片同时展示近 30 天收益率），固定单维度 | **DC 模式新增交互式排序**：4 维度（近 30/90 天收益率、近 30/90 天盈亏）+ 升降序 + 名次 + 停用/资料不足始终置底 + 30/90 天背离提示 + 卡片/对比表双视图 + `localStorage` 偏好记忆；默认仍为近 30 天收益率降序。前端并行取 `/api/dc/account-leaders` 的 `days=30` 与 `days=90` 两个窗口（同一算法），纯函数 `leader-sort.mjs`。LTrade 公开数据源保持单维度近 30 天收益率排序（实测上游 `/api/lead-performance?days=30` 与 `days=90` 返回同一份 `roi/pnl`，无法得到真实 90 天窗口，故不开放 4 维度、不伪造数据） | 用户 2026-12-25 提供交互模拟页（沿用原版 UI）确认方案「按这个方案去改」，并明确不包含模拟页底部的说明建议面板；此前用户已要求「近 30 天收益率由高到低」为默认排序，且 DC 模式跟随全局账户、以长桥真实订单统计 |
| 登录/实盘/管理功能 | 需注册登录、绑定 Binance API | 不实现 | 超出公开只读参照边界，按 `AGENTS.md` 铁律 2 禁止绕过鉴权 |
| 文字与字体 | 繁体中文（`lang="zh-Hant-TW"`、`PingFang TC`/`Noto Sans TC`） | 全部中文简体（`lang="zh-Hans-CN"`、`PingFang SC`/`Noto Sans SC`/`Microsoft YaHei`） | 用户明确要求「以后的字体全部使用中文简体」，按 `AGENTS.md` 铁律 5 显式覆盖；外部接口返回的带单员名称原样保留 |
| DC 频道数据源 | 目标站只有币安合约带单员维度，无 Discord 频道 | 右上角新增「DC 频道 / LTrade 公开」数据源切换，把用户自有 `dc-forwarder` 的每个订阅频道映射为一位带单员，复用同一套页面/字段 | 用户明确要求「一个频道即为一个带单员的维度」；默认数据源为 DC 频道，可切回目标站公开数据对照 |
| DC 频道标的与口径 | 币安 USDⓈ-M 永续合约、USDT 保证金、目标站自研绩效口径 | 频道信号为美股/期权（权利金），盈亏与权益单位为 USD；按 `dc-forwarder` 模拟口径回放（$4000 起、每笔 $1000、滑点 2%、减去 `reject_syms`、30 天窗口），卡片与图表标注「频道模拟账户」 | DC 信号本身是期权/美股而非合约，只能按 `dc-forwarder` 现有模拟账本口径聚合；结构字段与目标站保持一致以便复用页面 |
| DC 图片消息 | — | 归档中纯图片无文本消息未接 OCR，只计入 `ocrSkipped` 统计、不产生信号 | 当前归档链路未做 OCR，避免臆测图片内容 |
| 交易行为动作时间列表 | 「交易行为」区块显示动作分布计数与已平仓回合表，逐条 `rows` 无 `opened` 字段 | 新增「成交动作明细 · 最近 20 条」表，展示开仓时间（`trades.opened` / 前端按合约回合推导）与操作时间（开仓行=开仓时间、平仓行=平仓时间、加减仓行=该次操作时间）；`rounds` 同步补 `opened`/`closed` 对齐目标站字段 | 用户明确要求在该区块列表增加开仓时间与操作时间；目标站公开接口 `rounds` 已有 `opened`/`closed`，前端兼容两种数据源 |
| 频道开仓记录看板 | 目标站为币安合约带单员公开数据，无频道维度、无长桥模拟盘订单 | 新增 `#/records` 页面 + `/api/dc/channel-records` + `POST /api/dc/records-refresh`，按频道 × 账户展示长桥模拟盘真实开平仓明细，表头与用户 Excel 表格完全一致 | 用户 2026-12-25 明确要求在该站新增看板页面并按频道/账户筛选、主动刷新、取长桥侧模拟盘真实订单数据；随后要求按 `交易日(ET)` 倒序展示 |
| 全局账户维度与真实订单分析 | 目标站只有币安带单员公开绩效口径，无长桥账户维度 | DC 模式右上角数据源切换左侧新增全局账户下拉（数据来自长桥模拟盘账户，新增模拟盘账户自动出现）；`#/analysis` DC 模式改为「账户 × 频道」长桥真实订单分析（真实持仓、FIFO 已实现、到期归零、真实成交、绩效曲线）；`#/signals` DC 模式改为所选账户真实成交订单；`#/records` 账户改由全局下拉控制；`#/leaders` DC 模式改为所选账户 × 频道的真实订单绩效（替换原 `dc-leads.json` 频道模拟回放口径），标明「账户 X · 长桥模拟盘真实订单」 | 用户 2026-12-25 明确要求「账户维度提到最外层」「带单员分析全部数据以长桥侧真实模拟账户真实订单为依据」「新增账户后自动可查」「带单员广场跟随全局账户、按该口径统计并标明」；实盘账户按既有安全规则（只纳入 paper 凭据）不进入数据集，如需纳入需用户确认 |

## 线上部署

- 访问地址：<https://trade.wangkexin.me/>
  （用户自有域名 `wangkexin.me` 的短子域名 `trade`，A 记录指向服务器 `43.128.156.201`；HTTPS 证书由 acme.sh 通过 webroot `/var/www/ltrade-acme` 签发并自动续期。旧免费通配域名 `https://ltrade-clone.43-128-156-201.sslip.io/` 已配置 301 跳转到新地址）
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
- DC 频道数据刷新：`/opt/ltrade-clone/shared/dc-leads.json` 由服务器 crontab 每 10 分钟执行
  `python3 /opt/ltrade-clone/current/scripts/dc_forward_sync.py --dc-root /opt/dc-forwarder --out /opt/ltrade-clone/shared/dc-leads.json --days 30`
  生成（只读 `dc-forwarder` 归档，不写其任何文件）；Node 服务按 mtime 自动重载，无需重启。
- nginx：`/etc/nginx/sites-available/trade-wangkexin`（主入口）；`/etc/nginx/sites-available/ltrade-clone`（旧域名 301 跳转）；证书：`/etc/nginx/ssl/wangkexin-trade/`（acme.sh，webroot `/var/www/ltrade-acme`）

## 状态

公开页面与展示链路已实现，按目标站页面结构、术语、配色与公开字段口径完成验收，并已部署上线：
<https://trade.wangkexin.me/>

DC 频道（每频道一位带单员）数据源已接入：`/api/dc/*` 接口、前端数据源切换、19 个订阅频道（活跃频道 15 个）的 30 天归档信号与模拟绩效，线上由定时任务刷新 `shared/dc-leads.json`。

## 仓库

- 本地：`/Users/roy/office/dc-forwarder/ltrade-clone`
- 远程：`https://github.com/zhaoyaleiroy-ai/ltrade-clone`
