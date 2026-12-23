# LTrade Clone

模仿 [LTrade · 合約跟單](https://ltrade.letsacme.net/#/overview) 展示效果的独立项目，基于已公开的数据接口复刻「带单员」体系：带单员广场、即时信号、开仓/加仓/减仓/平仓记录、持仓与绩效分析。

> **Agent 必读约束**：任何 AI 在本仓库开发前必须先读并遵守 [`AGENTS.md`](./AGENTS.md)（`CLAUDE.md` 亦指向它）。
> 核心铁律：以目标 URL 为唯一参照基准，所有页面、路由、视觉、字段与交互都先对照目标站再实现；
> 仅参照公开页面与只读接口，代码独立实现，不自行发明或静默偏离目标站。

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
| `/api/events` | SSE 实时推送 |

## 状态

项目骨架已建立，功能实现待下一步按模仿清单推进。

## 仓库

- 本地：`/Users/roy/office/dc-forwarder/ltrade-clone`
- 远程：`https://github.com/zhaoyaleiroy-ai/ltrade-clone`
