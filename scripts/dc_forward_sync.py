#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DC forward 频道 → 带单员维度数据同步。

只读 dc-forwarder 的配置与归档库（config.json / data/archive.db），
把「每个订阅频道 = 一位带单员」聚合为 ltrade-clone 使用的 JSON 数据集：
  * 频道元信息（名称、服务器、启用状态）
  * 近 N 天信号事件（开仓/卖方开仓/加仓/减仓/平仓/更新）
  * 按频道独立模拟账户（$1000/笔、滑点 2% 与 dc-forwarder intel.simulate 同口径）
    的权益、收益率、胜率、最大回撤、持仓、成交明细、已平仓回合

不写 dc-forwarder 任何文件，也不修改其状态；仅读归档与配置。
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone


def parse_args():
    p = argparse.ArgumentParser(description="DC forward 频道 → 带单员维度数据同步")
    p.add_argument("--dc-root", default=os.environ.get("DC_ROOT", "/opt/dc-forwarder"),
                   help="dc-forwarder 代码目录（需含 intel.py / config.json）")
    p.add_argument("--out", default=os.environ.get("DC_OUT", "/opt/ltrade-clone/shared/dc-leads.json"),
                   help="输出 JSON 路径")
    p.add_argument("--days", type=int, default=30, help="统计窗口天数（默认 30）")
    p.add_argument("--signals-per-lead", type=int, default=500, help="每个频道最多保留信号数（0=不限）")
    p.add_argument("--trades-per-lead", type=int, default=300, help="每个频道最多保留成交记录数（0=不限）")
    p.add_argument("--rounds-per-lead", type=int, default=80, help="每个频道最多保留已平仓回合数（0=不限）")
    p.add_argument("--archive-quiet", type=float, default=25.0,
                   help="归档库 mtime 静默多少秒视为本轮归档完成（默认 25）")
    p.add_argument("--archive-wait", type=float, default=150.0,
                   help="等待归档完成的最长秒数（默认 150；0=不等待）")
    return p.parse_args()


def ts_to_ms(ts):
    if not ts:
        return 0
    try:
        s = str(ts).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def ms_to_day(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


def day_start_ms(day):
    dt = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


ACTION_LABELS = {
    "OPEN": "开仓",
    "SHORT_OPEN": "卖方开仓",
    "ADD": "加仓",
    "TRIM": "减仓",
    "CLOSE": "平仓",
    "UPDATE": "行情更新",
}
CN_ACTION = {"OPEN": "开仓", "SHORT_OPEN": "开仓", "ADD": "加仓", "TRIM": "减仓", "CLOSE": "平仓"}


def contract_label(sig):
    sym = str(sig.get("sym") or "").upper()
    if not sym:
        return ""
    strike = sig.get("strike")
    cp = sig.get("cp") or ""
    expiry = sig.get("expiry") or ""
    if strike is None:
        return sym
    ks = f"{strike:g}" if isinstance(strike, (int, float)) else str(strike)
    parts = [sym]
    if expiry:
        parts.append(str(expiry))
    parts.append(f"{ks}{cp}")
    return " ".join(parts)


_OPT_TAIL_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)([CP])$", re.I)


def prod_sig_to_sync(x):
    """把生产解析结果映射回本脚本模拟层字段。

    生产解析（dc-forwarder signal_copier.parse_signal / 频道独立解析器 / 上下文补全）
    产出 `contract` 字符串（`SPY 12/23 729P`、`SPX 0DTE 7300P`、正股 `STOCK:RETO`）
    与 `underlying`，本脚本模拟层（copy_engine.Account）则按 sym/strike/cp/expiry
    分字段定位持仓。这里把 contract 还原成结构化字段，键与 copy_engine._key 同源。
    """
    action = str(x.get("action") or "IGNORE").upper()
    contract = str(x.get("contract") or "").strip()
    kind = str(x.get("kind") or "").strip().lower()
    sym = str(x.get("underlying") or x.get("sym") or "").strip().upper()
    strike = x.get("strike")
    cp = x.get("cp")
    expiry = x.get("expiry")

    if kind == "stock" or contract.upper().startswith("STOCK:"):
        kind = "stock"
        if not sym and ":" in contract:
            sym = contract.split(":", 1)[1].strip().upper()
        strike, cp, expiry = None, None, None
    elif contract:
        parts = contract.split()
        if parts and not sym:
            sym = parts[0].upper()
        if len(parts) >= 3:
            exp, tail = parts[1], parts[-1]
            if exp and exp.upper() != "NA":
                expiry = exp
            m = _OPT_TAIL_RE.match(tail)
            if m:
                strike, cp = float(m.group(1)), m.group(2).upper()
        elif len(parts) == 2:
            m = _OPT_TAIL_RE.match(parts[-1])
            if m:
                strike, cp = float(m.group(1)), m.group(2).upper()

    if expiry is not None and str(expiry).strip().upper() in ("", "NA"):
        expiry = None
    if isinstance(strike, str):
        try:
            strike = float(strike)
        except ValueError:
            strike = None
    # 生产解析里卖方开仓是 action=OPEN + kind=option_short，模拟层/展示层分开记
    if action == "OPEN" and kind == "option_short":
        action = "SHORT_OPEN"
    out = {
        "action": action,
        "kind": kind or "option",
        "sym": sym,
        "strike": strike,
        "cp": str(cp).upper() if cp else None,
        "expiry": expiry,
        "price": x.get("price"),
        "entry": x.get("entry"),
        "profit_pct": x.get("profit_pct"),
        "raw": x.get("raw") or "",
        "note": x.get("note") or "",
        "confidence": x.get("confidence"),
        "qty_hint": x.get("qty_hint"),
        "from_context": bool(x.get("from_context")),
    }
    frac = x.get("frac") or x.get("trim_frac")
    if frac:
        out["frac"] = frac
    return out


class _ReplayClock:
    """回放时钟：让 dc-forwarder 的频道上下文 TTL 按消息时间而不是墙钟计算。"""

    def __init__(self):
        self.now = 0.0

    def time(self):
        return self.now


def enable_replay_context(signal_context):
    """把 dc-forwarder 的频道上下文记忆切成纯内存回放（保持只读 dc-forwarder）。

    signal_context.post_process 在线上会把「最近一次合约」落盘到
    dc-forwarder/data/channel_context.json；本同步脚本不得写上游任何文件，
    这里把落盘函数替换成只更新内存，并把时间源换成回放时钟，保证：
      * 不读线上上下文（从空状态按时间顺序重建），
      * 不写磁盘，
      * TTL 按消息 epoch 计算（30 天回放不会把几天前的合约当作上文）。
    """
    clock = _ReplayClock()
    signal_context.time = clock
    signal_context._CACHE = {"channels": {}}

    def _mem_save(data):
        signal_context._CACHE = data

    signal_context._save = _mem_save
    return clock


def _archive_unit_active(unit="dc-forwarder-intel-archive.service"):
    """归档服务是否在跑（只读查询；环境无 systemctl 时按未运行处理）。"""
    try:
        r = subprocess.run(["systemctl", "is-active", unit],
                           capture_output=True, text=True, timeout=5)
        return (r.stdout or "").strip() in ("active", "activating", "deactivating")
    except Exception:
        return False


def wait_archive_quiet(db_path, quiet_sec=25.0, max_wait=150.0, poll=5.0,
                       active_fn=None):
    """等归档任务这一轮写完再读库（服务未运行且 mtime 静默 quiet_sec 才放行）。

    归档（dc-forwarder-intel-archive.service）每 10 分钟跑一轮、耗时约 2–4 分钟；
    本同步 cron 已错峰到 :05/:15/…，但归档若变慢（或比预定晚启动，定时器带
    随机延迟）仍可能撞上。只靠 mtime 不可靠（归档多在收尾才落盘），因此同时
    查询服务状态；最多等 max_wait 秒，返回实际等待秒数。
    """
    t0 = time.time()
    while time.time() - t0 < max_wait:
        running = False
        if active_fn is not None:
            try:
                running = bool(active_fn())
            except Exception:
                running = False
        try:
            age = time.time() - os.path.getmtime(db_path)
        except OSError:
            if not running:
                return round(time.time() - t0, 1)
            age = 0.0
        if not running and age >= quiet_sec:
            break
        time.sleep(poll)
    return round(time.time() - t0, 1)


def simulate_channel(intel, signal_copier, signal_context, clock, copy_engine,
                     msgs, cid, name, cfg):
    """按 dc-forwarder intel.simulate 同口径逐条处理消息，并保留信号与账户流水。

    解析主体改用与线上跟单完全一致的 signal_copier.parse_signal（频道独立解析器
    + 频道上下文补合约 + 止损挂载），而不是通用模板层 signal_formats.parse_message：
    线上能识别的口语平仓/上下文补合约喊话，这里同样能识别并落账。
    """
    acc = copy_engine.Account(
        cid, name,
        initial_cash=cfg["initial_cash"],
        allocation=cfg["allocation"],
        slippage_pct=cfg["slippage_pct"],
        trim_ratio=cfg["trim_ratio"],
        position_pct=cfg["position_pct"],
        max_positions=cfg["max_positions"],
    )
    reject = {str(s).upper() for s in cfg["reject_syms"]}
    recent = []
    signals = []
    signal_side = {}
    equity_samples = []
    MAX_MARK_RATIO = 10.0

    def safe_mark(pos):
        """标记价护栏：上游解析偶尔把到期年份/标的价当权利金（如 GM 2027），
        偏离成本超过 10 倍时回退成本价，避免污染权益曲线（与 copy_engine 离场护栏同口径）。"""
        avg = float(pos.get("avg") or 0)
        px = acc._mark_of(pos)
        if not isinstance(px, (int, float)) or px <= 0:
            return avg
        if avg > 0 and (px > avg * MAX_MARK_RATIO or px < avg / MAX_MARK_RATIO):
            return avg
        return px

    def safe_equity():
        val = acc.cash
        for p in acc.positions.values():
            px = safe_mark(p)
            qty = p.get("qty") or 0
            if p.get("kind") == "option_short":
                val -= px * qty * 100
            else:
                val += px * qty * (100 if p.get("kind") == "option" else 1)
        return round(val, 2)
    cur_day = None
    n_ignored = 0
    n_ocr_skipped = 0
    n_parse_err = 0
    n_context = 0

    for m in msgs:
        day = (m.get("timestamp") or "")[:10]
        if cur_day and day and day != cur_day:
            acc.rollover(day)
        cur_day = day or cur_day
        ep = m.get("_epoch") or 0.0
        texts = intel.embed_texts(m)
        content = m.get("content") or ""
        if not any((t or "").strip() for t in texts) and not content.strip():
            # 图片消息未接 OCR：保持与文本解析一致的可解释降级
            n_ocr_skipped += 1
            if ep:
                equity_samples.append((int(ep * 1000), safe_equity()))
            continue
        # 回放时钟对齐本条消息时间：上下文记忆的 180 分钟 TTL 按消息 epoch 算
        clock.now = ep or (ts_to_ms(m.get("timestamp")) / 1000.0)
        parse_texts = ([content] if content.strip() else []) + list(texts)
        try:
            parsed = signal_copier.parse_signal(parse_texts, has_image=False,
                                                channel_id=cid, ctx_key=cid)
        except Exception as e:      # 单条解析异常不拖垮整轮同步，计数写日志
            n_parse_err += 1
            if n_parse_err <= 3:
                print(f"[dc-sync] 解析异常 {cid} {m.get('id')}: {e}", file=sys.stderr)
            parsed = []
        items = parsed if isinstance(parsed, list) else [parsed]
        for prod in items:
            if not isinstance(prod, dict):
                continue
            action = str(prod.get("action") or "IGNORE").upper()
            if action == "IGNORE":
                n_ignored += 1
                continue
            sig = prod_sig_to_sync(prod)
            if sig.get("from_context") or prod.get("from_context"):
                n_context += 1
            key = (action, sig.get("sym"), round(sig.get("price") or -1, 2))
            if any(kk == key and 0 <= ep - t <= 30 for t, kk in recent):
                continue
            recent.append((ep, key))
            recent = recent[-200:]
            contract = contract_label(sig)
            price = sig.get("price")
            if price is None:
                price = sig.get("entry")
            if action == "SHORT_OPEN" or sig.get("kind") == "option_short":
                pside = "SHORT"
            elif action == "OPEN":
                pside = "LONG"
            else:
                pside = signal_side.get(contract or str(sig.get("sym") or "").upper(), "LONG")
            if action in ("OPEN", "SHORT_OPEN") and contract:
                signal_side[contract] = pside
            signals.append({
                "time": int(ep * 1000) if ep else ts_to_ms(m.get("timestamp")),
                "ts": m.get("timestamp") or "",
                "leadId": cid,
                "leadName": name,
                "msgId": str(m.get("id") or ""),
                "action": action,
                "actionLabel": ACTION_LABELS.get(action, action),
                "side": "BUY" if action in ("OPEN", "ADD") else "SELL",
                "positionSide": pside,
                "symbol": contract or str(sig.get("sym") or "").upper(),
                "baseSymbol": str(sig.get("sym") or "").upper(),
                "contract": contract,
                "strike": sig.get("strike"),
                "cp": sig.get("cp"),
                "expiry": sig.get("expiry"),
                "price": price,
                "raw": (sig.get("raw") or "")[:160],
            })
            if action in ("OPEN", "SHORT_OPEN") and str(sig.get("sym") or "").upper() in reject:
                acc.stats["skipped"] += 1
                continue
            if sig.get("price") and sig.get("sym"):
                acc.mark(sig)
            if action == "OPEN":
                acc.open(sig, m.get("timestamp"))
            elif action == "SHORT_OPEN":
                acc.short_open(sig, m.get("timestamp"))
            elif action == "TRIM":
                acc.trim(sig, m.get("timestamp"), close_all=False)
            elif action == "CLOSE":
                acc.trim(sig, m.get("timestamp"), close_all=True)
        # 每条消息处理完都采样一次权益（含 rollover/标记价更新），保证日末权益准确
        if ep:
            equity_samples.append((int(ep * 1000), safe_equity()))

    summary = acc.summary()
    final_equity = safe_equity()

    # ---- 记录归一化（成交、回合、持仓、已实现） ----
    records = list(acc.records)
    side_by_contract = {}
    for r in records:
        if r.get("action") == "OPEN":
            unit = r.get("unit") or ""
            note = r.get("note") or ""
            side_by_contract[r.get("contract") or r.get("sym") or ""] = (
                "SHORT" if ("卖" in unit or "卖方" in note) else "LONG")

    def rec_side(r):
        c = r.get("contract") or r.get("sym") or ""
        return side_by_contract.get(c, "SHORT" if "卖" in (r.get("unit") or "") else "LONG")

    trades = []
    realized = []
    for r in records:
        raw_action = r.get("action")
        if raw_action not in ("OPEN", "TRIM", "CLOSE"):
            continue
        t_ms = ts_to_ms(r.get("ts"))
        side = rec_side(r)
        contract = r.get("contract") or r.get("sym") or ""
        pnl = r.get("pnl")
        row = {
            "time": t_ms,
            "symbol": contract or r.get("sym") or "",
            "contract": contract,
            "baseSymbol": r.get("sym") or "",
            "side": side,
            "action": CN_ACTION.get(raw_action, raw_action),
            "actionRaw": raw_action,
            "source": r.get("price_source") or "signal",
            "price": r.get("price"),
            "qty": r.get("qty"),
            "entry": r.get("signal_price"),
            "realized": round(pnl, 2) if isinstance(pnl, (int, float)) else 0,
            "cost": r.get("cost"),
            "note": r.get("note") or "",
            "raw": r.get("raw") or "",
        }
        trades.append(row)
        if raw_action in ("TRIM", "CLOSE") and isinstance(pnl, (int, float)):
            realized.append({
                "time": t_ms,
                "symbol": contract or r.get("sym") or "",
                "positionSide": side,
                "action": CN_ACTION.get(raw_action, raw_action),
                "pnl": round(pnl, 2),
            })
    trades.sort(key=lambda x: x["time"], reverse=True)
    realized.sort(key=lambda x: x["time"], reverse=True)

    rounds = []
    by_contract = defaultdict(list)
    for r in records:
        if r.get("action") in ("OPEN", "TRIM", "CLOSE"):
            by_contract[r.get("contract") or r.get("sym") or ""].append(r)
    for contract, rs in by_contract.items():
        closes = [r for r in rs if r.get("action") in ("TRIM", "CLOSE")]
        if not closes:
            continue
        opens = [r for r in rs if r.get("action") == "OPEN"]
        if not opens:
            continue
        oqty = sum((o.get("qty") or 0) for o in opens)
        ocost = sum(((o.get("price") or 0) * (o.get("qty") or 0)) for o in opens)
        entry = round(ocost / oqty, 4) if oqty else (opens[-1].get("price") or 0)
        last_close = max(closes, key=lambda r: ts_to_ms(r.get("ts")))
        rounds.append({
            "time": ts_to_ms(last_close.get("ts")),
            "symbol": contract,
            "side": rec_side(opens[0]),
            "entry": entry,
            "exit": last_close.get("price") or 0,
            "cost": round(abs(sum((o.get("cost") or 0) for o in opens)), 2),
            "realized": round(sum((r.get("pnl") or 0) for r in closes), 2),
        })
    rounds.sort(key=lambda x: x["time"], reverse=True)

    holdings = []
    for key, pos in acc.positions.items():
        mark = safe_mark(pos) or pos.get("avg") or 0
        kind = pos.get("kind") or "option"
        mult = 100 if kind in ("option", "option_short") else 1
        entry = pos.get("avg") or 0
        qty = pos.get("qty") or 0
        upside = 1 if kind != "option_short" else -1
        holdings.append({
            "symbol": pos.get("sym") or "",
            "contract": key,
            "side": "SHORT" if kind == "option_short" else "LONG",
            "qty": qty,
            "entry": round(entry, 4),
            "mark": round(mark, 4),
            "kind": kind,
            "strike": pos.get("strike"),
            "cp": pos.get("cp"),
            "expiry": pos.get("expiry"),
            "openedAt": pos.get("opened_at") or "",
            "pnl": round((mark - entry) * qty * mult * upside, 2),
        })
    holdings.sort(key=lambda h: h["pnl"], reverse=True)

    # ---- 权益曲线（按 UTC 日历日填充，收益率 = (equity-initial)/initial） ----
    day_equity = {}
    for ms, eq in equity_samples:
        d = ms_to_day(ms)
        day_equity[d] = eq  # 顺序遍历，保留当日最后一次
    end_day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    start_day = datetime.now(timezone.utc).date() - timedelta(days=1)
    if equity_samples:
        start_day = datetime.fromtimestamp(equity_samples[0][0] / 1000, tz=timezone.utc).date()
    # 起始点取窗口开始前一日，保证图上有基准
    cur = start_day - timedelta(days=1)
    end = datetime.strptime(end_day, "%Y-%m-%d").date()
    last_eq = acc.initial_cash
    points = []
    peak = acc.initial_cash
    max_dd = 0.0
    while cur <= end:
        d = cur.strftime("%Y-%m-%d")
        if d in day_equity:
            last_eq = day_equity[d]
        peak = max(peak, last_eq)
        if peak > 0:
            max_dd = min(max_dd, (last_eq - peak) / peak)
        points.append([day_start_ms(d), round((last_eq - acc.initial_cash) / acc.initial_cash, 6)])
        cur += timedelta(days=1)
    if len(points) < 2:
        points = [[day_start_ms(end_day) - 86400000, 0], [day_start_ms(end_day), round((last_eq - acc.initial_cash) / acc.initial_cash, 6)]]

    # 胜率口径：已平仓回合中盈利回合占比（与页面「已平仓回合」明细自洽；
    # copy_engine 的 stats["wins"] 会把部分减仓/分批离场混在一起，与明细对不上）
    round_wins = sum(1 for r in rounds if (r.get("realized") or 0) > 0)
    win_rate = round(round_wins / len(rounds), 4) if rounds else None
    pnl_total = round(final_equity - acc.initial_cash, 2)
    roi = round(pnl_total / acc.initial_cash, 6) if acc.initial_cash else 0.0
    gross_win = sum(r.get("pnl") or 0 for r in realized if (r.get("pnl") or 0) > 0)
    gross_loss = abs(sum(r.get("pnl") or 0 for r in realized if (r.get("pnl") or 0) < 0))
    profit_factor = round(gross_win / gross_loss, 4) if gross_loss else None

    return {
        "signals": signals,
        "trades": trades,
        "rounds": rounds,
        "holdings": holdings,
        "recentRealized": realized,
        "points": points,
        "summary": {
            "id": cid,
            "name": name,
            "initialCash": acc.initial_cash,
            "balance": round(final_equity, 2),
            "cash": round(summary["cash"], 2),
            "pnl": pnl_total,
            "roi": roi,
            "winRate": win_rate,
            "drawdown": round(max_dd, 6),
            "signalsCount": len(signals),
            "msgsCount": len(msgs),
            "tradesCount": summary["closed_trades"],
            "openPositions": summary["open_positions"],
            "openTrades": summary["open_trades"],
            "ignoredCount": n_ignored,
            "ocrSkipped": n_ocr_skipped,
            "parseErrors": n_parse_err,
            "contextSignals": n_context,
            "up": max((s["time"] for s in signals), default=0),
        },
        "activity": {
            "core": {
                "count": summary["closed_trades"],
                "pnl": round(summary["realized_pnl"], 2),
                "winRate": win_rate,
                "profitFactor": profit_factor,
            },
            "actions": {
                "open": summary["coverage"]["opens"],
                "trim": sum(1 for t in trades if t["action"] == "减仓"),
                "close": sum(1 for t in trades if t["action"] == "平仓"),
            },
        },
    }


def main():
    args = parse_args()
    if not os.path.isdir(args.dc_root):
        print(f"ERROR: dc-forwarder 目录不存在: {args.dc_root}", file=sys.stderr)
        return 2
    sys.dont_write_bytecode = True      # 不往 dc-forwarder 目录写 __pycache__
    sys.path.insert(0, args.dc_root)
    import intel            # noqa: E402
    import signal_copier    # noqa: E402  线上同源解析入口（频道独立解析器 + 上下文补全）
    import signal_context   # noqa: E402
    import copy_engine      # noqa: E402

    # 把频道上下文切成纯内存回放（不读/不写 dc-forwarder 的 channel_context.json）
    clock = enable_replay_context(signal_context)

    db_path = os.path.join(args.dc_root, "data", "archive.db")
    waited = 0.0
    if args.archive_wait > 0:
        waited = wait_archive_quiet(db_path, quiet_sec=args.archive_quiet,
                                    max_wait=args.archive_wait,
                                    active_fn=_archive_unit_active)
        if waited >= 1:
            print(f"[dc-sync] 等待归档完成 {waited}s")

    config = intel.load_config()
    sc = config.get("signal_copy") or {}
    channels = sc.get("channels") or []
    meta = intel.channel_meta()
    cfg = intel.sim_config()

    now = time.time()
    f_ep = now - args.days * 86400
    channel_ids = [str(c.get("channel_id")) for c in channels if c.get("channel_id")]
    msgs = intel.messages_between(f_ep, now, channel_ids=channel_ids)
    by_channel = defaultdict(list)
    for m in msgs:
        by_channel[str(m.get("_chan") or m.get("channel_id"))].append(m)
    for arr in by_channel.values():
        arr.sort(key=lambda x: x.get("_epoch") or 0)

    leads = []
    holdings = {}
    trades = {}
    rounds = {}
    recent_realized = {}
    points = {}
    activity = {}
    all_signals = []
    failed = 0

    for ch in channels:
        cid = str(ch.get("channel_id") or "")
        if not cid:
            continue
        ch_meta = meta.get(cid) or {}
        name = (ch.get("name") or "").strip() or (ch_meta.get("name") or "").strip() or cid
        ch_msgs = by_channel.get(cid, [])
        try:
            res = simulate_channel(intel, signal_copier, signal_context, clock,
                                   copy_engine, ch_msgs, cid, name, cfg)
        except Exception as e:      # 单频道异常不影响其它频道与旧文件
            failed += 1
            print(f"[dc-sync] 频道 {cid}（{name}）模拟失败: {e}", file=sys.stderr)
            leads.append({
                "id": cid, "name": name, "initialCash": cfg["initial_cash"],
                "balance": cfg["initial_cash"], "cash": cfg["initial_cash"],
                "pnl": 0, "roi": 0, "winRate": None, "drawdown": 0,
                "signalsCount": 0, "msgsCount": len(ch_msgs), "tradesCount": 0,
                "openPositions": 0, "openTrades": 0, "ignoredCount": 0,
                "ocrSkipped": 0, "parseErrors": 0, "contextSignals": 0, "up": 0,
                "error": True, "errorMessage": str(e)[:200],
            })
            continue
        summary = res["summary"]
        summary.update({
            "guild": ch_meta.get("guild") or "",
            "discordName": ch_meta.get("name") or "",
            "enabled": bool(ch.get("enabled", True)),
            "portfolioType": "PUBLIC" if ch.get("enabled", True) else "PRIVATE",
            "error": False,
        })
        leads.append(summary)
        holdings[cid] = res["holdings"]
        recent_realized[cid] = res["recentRealized"][:30]
        trades[cid] = res["trades"][:args.trades_per_lead] if args.trades_per_lead else res["trades"]
        rounds[cid] = res["rounds"][:args.rounds_per_lead] if args.rounds_per_lead else res["rounds"]
        points[cid] = res["points"]
        activity[cid] = res["activity"]
        sigs = res["signals"]
        if args.signals_per_lead:
            sigs = sigs[-args.signals_per_lead:]
        all_signals.extend(sigs)

    all_signals.sort(key=lambda s: (s.get("time") or 0), reverse=True)
    leads.sort(key=lambda x: (-(x.get("signalsCount") or 0), x.get("name") or ""))

    dataset = {
        "generatedAt": int(now * 1000),
        "generatedAtIso": datetime.now(timezone.utc).isoformat(),
        "windowDays": args.days,
        "source": "dc-forwarder",
        "initialCash": cfg["initial_cash"],
        "allocation": cfg["allocation"],
        "slippagePct": cfg["slippage_pct"],
        "channelsTotal": len(leads),
        "activeChannels": sum(1 for l in leads if (l.get("signalsCount") or 0) > 0),
        "leads": leads,
        "holdings": holdings,
        "trades": trades,
        "rounds": rounds,
        "recentRealized": recent_realized,
        "points": points,
        "activity": activity,
        "signals": all_signals,
    }

    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    tmp = args.out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(dataset, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, args.out)
    print(f"[dc-sync] {len(leads)} channels, {len(all_signals)} signals, "
          f"{sum(len(v) for v in trades.values())} trades -> {args.out} "
          f"({os.path.getsize(args.out)} bytes) parseErrors="
          f"{sum((l.get('parseErrors') or 0) for l in leads)} "
          f"contextSignals={sum((l.get('contextSignals') or 0) for l in leads)} "
          f"failed={failed} waited={waited}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
