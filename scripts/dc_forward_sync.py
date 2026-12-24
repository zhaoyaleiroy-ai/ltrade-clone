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


def attach_opened_times(records):
    """为每条动作记录标注归属回合的首次开仓时间（毫秒，以 id(record) 为键）。

    口径对齐目标站 rounds.opened：同合约按时间升序回放，OPEN/SHORT_OPEN 开启新回合，
    CLOSE 结束回合；供前端「成交动作明细」展示开仓时间与本条操作时间。
    """
    opened_by_contract = {}
    opened_ms_by_record = {}
    for r in sorted(records, key=lambda x: ts_to_ms(x.get("ts"))):
        raw_action = r.get("action")
        if raw_action not in ("OPEN", "SHORT_OPEN", "TRIM", "CLOSE"):
            continue
        ms = ts_to_ms(r.get("ts"))
        contract = r.get("contract") or r.get("sym") or ""
        if raw_action in ("OPEN", "SHORT_OPEN"):
            opened_by_contract[contract] = ms
            opened_ms_by_record[id(r)] = ms
        else:
            opened_ms_by_record[id(r)] = opened_by_contract.get(contract)
            if raw_action == "CLOSE":
                opened_by_contract.pop(contract, None)
    return opened_ms_by_record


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


def simulate_channel(intel, signal_formats, copy_engine, msgs, cid, name, cfg):
    """按 dc-forwarder intel.simulate 同口径逐条处理消息，并保留信号与账户流水。"""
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

    for m in msgs:
        day = (m.get("timestamp") or "")[:10]
        if cur_day and day and day != cur_day:
            acc.rollover(day)
        cur_day = day or cur_day
        ep = m.get("_epoch") or 0.0
        texts = intel.embed_texts(m)
        if not any((t or "").strip() for t in texts) and not (m.get("content") or "").strip():
            # 图片消息未接 OCR：保持与文本解析一致的可解释降级
            n_ocr_skipped += 1
            if ep:
                equity_samples.append((int(ep * 1000), safe_equity()))
            continue
        for sig in signal_formats.parse_message(texts, m.get("content") or "",
                                                channel_id=cid, cn_map=True):
            action = sig.get("action", "IGNORE")
            if action == "IGNORE":
                n_ignored += 1
                continue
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

    # 逐条动作归属回合的首次开仓时间（opened），与目标站 rounds.opened 口径一致
    opened_ms_by_record = attach_opened_times(records)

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
            "opened": opened_ms_by_record.get(id(r)),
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
        first_open = min(opens, key=lambda r: ts_to_ms(r.get("ts")))
        closed_ms = ts_to_ms(last_close.get("ts"))
        rounds.append({
            "time": closed_ms,
            "opened": ts_to_ms(first_open.get("ts")),
            "closed": closed_ms,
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
    sys.path.insert(0, args.dc_root)
    import intel            # noqa: E402
    import signal_formats   # noqa: E402
    import copy_engine      # noqa: E402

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

    for ch in channels:
        cid = str(ch.get("channel_id") or "")
        if not cid:
            continue
        ch_meta = meta.get(cid) or {}
        name = (ch.get("name") or "").strip() or (ch_meta.get("name") or "").strip() or cid
        ch_msgs = by_channel.get(cid, [])
        res = simulate_channel(intel, signal_formats, copy_engine, ch_msgs, cid, name, cfg)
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
          f"({os.path.getsize(args.out)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
