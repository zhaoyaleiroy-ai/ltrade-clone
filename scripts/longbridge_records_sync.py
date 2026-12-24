#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DC 频道开仓记录看板 · 长桥模拟盘真实订单同步。

只读拉取三个（或任意多个）长桥模拟账户的真实成交订单（长桥「查询订单」：
today_orders + history_orders），用 PG `member_fills.order_id` 与账本对齐归属到
频道，按「同账户 + 同合约」真实成交价 FIFO 配对，输出按频道 × 账户分组的
开平仓明细（与「期权跟单频道开仓明细」Excel 表格 8 列完全同口径）：

  交易日(ET) / 开了哪些仓 / 开仓时间(ET) / 开仓张数（单张价 × 张数） /
  开仓金额 / 平均平仓价 / 平仓时间(ET) · 张数 @ 成交价 / 盈亏金额

约束：
  * 只读：不写 dc-forwarder 任何文件，不下单，不调用任何交易接口；
  * 只允许模拟盘（paper）凭据，实盘 token 直接跳过；
  * 时间口径：长桥订单时间为北京时间（UTC+8），换算美东 ET 并按其日期列示；
  * 盈亏 = (平仓成交价 − 开仓成交价) × FIFO 张数 × 100（期权）/ × 1（正股），未扣手续费；
  * 输出采用临时文件 + os.replace 原子替换，写失败不破坏上一份数据。
"""
import argparse
import json
import os
import re
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
BJ = ZoneInfo("Asia/Shanghai")
OPT_RE = re.compile(r"^[A-Z0-9.]{1,6}\d{6}[CP]\d{4,7}\.US$", re.I)

# 与 Excel「期权跟单频道开仓明细」完全一致的 8 列（前端表头同此，缺一不可）
EXCEL_COLUMNS = [
    "交易日(ET)", "开了哪些仓", "开仓时间(ET)", "开仓张数（单张价 × 张数）",
    "开仓金额", "平均平仓价", "平仓时间(ET) · 张数 @ 成交价", "盈亏金额",
]


def parse_args():
    p = argparse.ArgumentParser(description="长桥模拟盘真实订单 → 频道开仓记录看板数据")
    p.add_argument("--dc-root", default=os.environ.get("DC_ROOT", "/opt/dc-forwarder"),
                   help="dc-forwarder 代码目录（需含 store.py / token_guard.py / config.json）")
    p.add_argument("--out", default=os.environ.get("LB_RECORDS_OUT",
                                                   "/opt/ltrade-clone/shared/lb-records.json"),
                   help="输出 JSON 路径")
    p.add_argument("--days", type=int, default=90, help="向长桥拉取的历史订单天数（默认 90）")
    p.add_argument("--self-test", action="store_true", help="离线自检（不联网、不连库）")
    return p.parse_args()


# ---------------------------------------------------------------- 时间与合约工具

def parse_order_time(s):
    """解析长桥订单时间字符串为带时区 datetime（无时区按北京时间 UTC+8，实测口径）。"""
    if s is None:
        return None
    if isinstance(s, datetime):
        return s if s.tzinfo else s.replace(tzinfo=BJ)
    txt = str(s).strip()
    if not txt:
        return None
    txt = txt.replace("T", " ")
    # 去掉小数秒与尾部 Z
    txt = re.sub(r"\.\d+", "", txt).replace("Z", "+00:00")
    for fmt in ("%Y-%m-%d %H:%M:%S%z", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            dt = datetime.strptime(txt, fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=BJ)
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(txt)
        return dt if dt.tzinfo else dt.replace(tzinfo=BJ)
    except ValueError:
        return None


def is_option_symbol(symbol):
    return bool(OPT_RE.match(str(symbol or "")))


def normalize_order(o):
    """把长桥 SDK 订单对象转成可序列化 dict（字段与历史导出脚本一致）。"""
    submitted = getattr(o, "submitted_at", "") or getattr(o, "updated_at", "")
    return {
        "order_id": str(getattr(o, "order_id", "") or ""),
        "symbol": str(getattr(o, "symbol", "") or ""),
        "side": str(getattr(o, "side", "") or "").split(".")[-1],
        "qty": int(getattr(o, "quantity", 0) or 0),
        "exec_qty": int(getattr(o, "executed_quantity", 0) or 0),
        "price": float(getattr(o, "price", 0) or 0) if getattr(o, "price", None) is not None else None,
        "exec_price": float(o.executed_price) if getattr(o, "executed_price", None) else None,
        "status": str(getattr(o, "status", "") or "").split(".")[-1],
        "remark": str(getattr(o, "remark", "") or ""),
        "msg_time": str(submitted),
    }


# ---------------------------------------------------------------- 核心：FIFO 配对与明细组装

def build_rows(orders, fills, channel_names, accounts=None):
    """从真实订单 + 账本归属构造按「频道 → 账户 → 明细行」的数据。

    orders: normalize_order() 列表（全部账户）
    fills: {order_id: {"member_id", "channel_id", "action", "contract"}}
    channel_names: {channel_id: 频道名}（config.json 的 signal_copy.channels）
    accounts: 可选账户标签集合（如 {"M2","M14","M21"}）；None = 不过滤
    返回 (rows_by_channel, stats)
    """
    filled = [o for o in orders
              if o.get("status") == "Filled" and (o.get("exec_qty") or 0) > 0 and o.get("exec_price")]
    # 排序键：解析后的真实时间，其次订单号（同秒稳定）
    def sort_key(o):
        dt = parse_order_time(o.get("msg_time"))
        return (dt.timestamp() if dt else 0.0, str(o.get("order_id") or ""))
    filled.sort(key=sort_key)

    # FIFO：同账户 + 同合约，买单入队，卖单按时间顺序冲抵最早的买单
    queues = defaultdict(list)
    closes = defaultdict(list)   # open_order_id -> [(close_dt_et, qty, price)]
    for o in filled:
        mid = o.get("member_id")
        q = queues[(mid, o.get("symbol"))]
        qty, px = float(o["exec_qty"]), float(o["exec_price"])
        if o["side"] == "Buy":
            q.append({"id": o["order_id"], "qty": qty, "px": px})
        elif o["side"] == "Sell":
            rem = qty
            while rem > 1e-9 and q:
                lot = q[0]
                take = min(rem, lot["qty"])
                cdt = parse_order_time(o.get("msg_time"))
                closes[lot["id"]].append((cdt.astimezone(ET) if cdt else None, take, px))
                lot["qty"] -= take
                rem -= take
                if lot["qty"] <= 1e-9:
                    q.pop(0)

    rows = []
    skipped_no_fill = 0
    for o in filled:
        if o["side"] != "Buy":
            continue
        f = fills.get(str(o.get("order_id") or ""))
        if not f or f.get("action") != "OPEN":
            skipped_no_fill += 1
            continue
        acct = "M" + str(o.get("member_id"))
        if accounts is not None and acct not in accounts:
            continue
        cid = str(f.get("channel_id") or "")
        if not cid or cid not in channel_names:
            continue
        is_opt = is_option_symbol(o.get("symbol"))
        opt = o.get("open_time_dt") or parse_order_time(o.get("msg_time"))
        if opt is None:
            continue
        dt = opt.astimezone(ET)
        qty, px = float(o["exec_qty"]), float(o["exec_price"])
        cl = [c for c in closes.get(o["order_id"], []) if c[0] is not None]
        mult = 100.0 if is_opt else 1.0
        closed_qty = sum(c[1] for c in cl)
        pnl = sum((c[2] - px) * c[1] * mult for c in cl)
        avg_cl = sum(c[1] * c[2] for c in cl) / closed_qty if closed_qty else None
        detail = []
        for cdt, cq, cpx in cl:
            prefix = f"{cdt.strftime('%m-%d')} " if cdt.date() != dt.date() else ""
            detail.append(f"{prefix}{cdt.strftime('%H:%M:%S')} {cq:g}张@${cpx:.2f}")
        unit = "张" if is_opt else "股"
        open_amount = round(qty * px * mult, 2)
        # 盈亏率(%)：已实现盈亏 / 已平仓部分对应的开仓成本；未平仓为 None
        closed_cost = open_amount * (closed_qty / qty) if qty > 0 else 0.0
        pnl_pct = round(pnl / closed_cost * 100.0, 2) if cl and closed_cost > 0 else None
        rows.append({
            "channelId": cid,
            "channelName": channel_names.get(cid) or cid,
            "account": acct,
            "date": dt.strftime("%Y-%m-%d"),
            "contract": f.get("contract") or o.get("symbol"),
            "symbol": o.get("symbol"),
            "openTime": dt.strftime("%H:%M:%S"),
            "qty": qty,
            "openPx": round(px, 4),
            "qtyText": f"${px:.2f} × {qty:g}{unit}",
            "openAmount": open_amount,
            "avgClosePx": round(avg_cl, 4) if avg_cl is not None else None,
            "closeDetail": " / ".join(detail),
            "closedQty": closed_qty,
            "pnl": round(pnl, 2) if cl else 0.0,
            "pnlPct": pnl_pct,
            "status": "已平" if cl and closed_qty >= qty - 1e-9 else ("部分平仓" if cl else "未平仓"),
            "orderId": o["order_id"],
        })

    rows.sort(key=lambda r: (r["date"], r["openTime"], r["contract"], r["account"]))
    # 看板按交易日(ET)倒序展示：最新交易日在前，同一交易日内按开仓时间倒序（稳定排序保留同时间的 contract/account 升序）
    rows.sort(key=lambda r: (r["date"], r["openTime"]), reverse=True)
    by_channel = {}
    for r in rows:
        by_channel.setdefault(r["channelId"], {}).setdefault(r["account"], []).append(r)
    stats = {
        "orders": len(orders),
        "filled": len(filled),
        "matchedOpen": len(rows),
        "skippedNoFill": skipped_no_fill,
    }
    return by_channel, stats


def dataset_from_accounts(orders_by_account, fills, channel_names, accounts, days):
    """合并各账户订单并构造完整输出数据集（纯函数，便于离线自测）。"""
    all_orders = []
    for acct_rows in orders_by_account.values():
        all_orders.extend(acct_rows)
    labels = {"M" + str(a["memberId"]) for a in accounts} if accounts else None
    by_channel, stats = build_rows(all_orders, fills, channel_names, accounts=labels)
    return {
        "generatedAt": int(time.time() * 1000),
        "generatedAtIso": datetime.now(timezone.utc).isoformat(),
        "historyDays": days,
        "source": "longbridge",
        "accounts": accounts,
        "channels": [{"id": str(cid), "name": name} for cid, name in channel_names.items()],
        "rows": by_channel,
        "errors": [],
        "stats": stats,
    }


# ---------------------------------------------------------------- 线上：读取账本 / 拉长桥订单

def load_context(dc_root):
    sys.path.insert(0, dc_root)
    os.environ.setdefault("DCF_DB_BACKEND", "pg")
    import db_backend          # noqa: E402
    import store               # noqa: E402
    import token_guard         # noqa: E402
    import psycopg2            # noqa: E402
    return db_backend, store, token_guard, psycopg2


def load_channel_names(dc_root):
    cfg = json.load(open(os.path.join(dc_root, "config.json"), encoding="utf-8"))
    chs = (cfg.get("signal_copy") or {}).get("channels") or []
    out = {}
    for c in chs:
        cid = str(c.get("channel_id") or "")
        if not cid:
            continue
        out[cid] = str(c.get("name") or c.get("id") or cid).strip() or cid
    return out


def fetch_broker_accounts(db_backend, store, token_guard, psycopg2):
    """返回可用的模拟盘账户列表（跳过实盘/失效凭据）。"""
    conn = psycopg2.connect(db_backend._pg_dsn())
    cur = conn.cursor()
    cur.execute("""
        select mb.member_id, mb.app_key_enc, mb.app_secret_enc, mb.access_token_enc
        from member_brokers mb
        join members m on m.id = mb.member_id
        where mb.vendor='longport' and mb.access_token_enc <> '' and m.status = 'active'
        order by mb.member_id
    """)
    out = []
    for mid, ak_enc, as_enc, tok_enc in cur.fetchall():
        try:
            d = store._decrypt_broker_row({
                "app_key_enc": ak_enc, "app_secret_enc": as_enc,
                "access_token_enc": tok_enc, "config_json": "{}"})
            tok = d.get("paper_access_token") or ""
            info = token_guard.describe(tok)
        except Exception as e:                       # 单账户凭据异常不影响其他账户
            out.append({"memberId": mid, "ok": False, "error": f"凭据解析失败: {e}"})
            continue
        if info.get("kind") != "paper":
            out.append({"memberId": mid, "ok": False, "skipped": True,
                        "error": f"非模拟盘凭据（{info.get('kind')}），跳过"})
            continue
        out.append({
            "memberId": mid, "ok": True, "kind": "paper",
            "id": f"M{mid}", "label": f"M{mid}", "aaid": info.get("account_id") or "",
            "app_key": d.get("app_key"), "app_secret": d.get("app_secret"), "token": tok,
        })
    return out


def fetch_account_orders(token_guard, acct, days):
    ctx = token_guard.make_trade_context(
        acct["app_key"], acct["app_secret"], acct["token"],
        purpose="query", where="LTrade 频道开仓记录看板")
    today, hist, errs = [], [], []
    try:
        today = [normalize_order(o) for o in ctx.today_orders()]
    except Exception as e:
        errs.append(f"today_orders 失败: {str(e)[:120]}")
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=days)
    try:
        try:
            raw = ctx.history_orders(start_at=start, end_at=end)
        except TypeError:
            raw = ctx.history_orders(start, end)
        hist = [normalize_order(o) for o in raw]
    except Exception as e:
        errs.append(f"history_orders 失败: {str(e)[:120]}")
    seen = {r["order_id"] for r in today}
    orders = today + [r for r in hist if r["order_id"] not in seen]
    for r in orders:
        r["member_id"] = acct["memberId"]
        r["broker_account_id"] = acct["aaid"]
    return orders, errs


def fetch_fills(psycopg2, dsn, member_ids):
    conn = psycopg2.connect(dsn)
    cur = conn.cursor()
    cur.execute("""
        select distinct on (order_id) order_id, member_id, channel_id, action, contract
        from member_fills
        where order_id <> '' and member_id = any(%s)
        order by order_id, ts asc
    """, (list(member_ids),))
    out = {}
    for order_id, mid, cid, action, contract in cur.fetchall():
        out[str(order_id)] = {
            "member_id": mid, "channel_id": str(cid or ""),
            "action": str(action or "").upper(), "contract": contract or "",
        }
    return out


def main():
    args = parse_args()
    if args.self_test:
        return run_self_test()
    if not os.path.isdir(args.dc_root):
        print(f"ERROR: dc-forwarder 目录不存在: {args.dc_root}", file=sys.stderr)
        return 2
    db_backend, store, token_guard, psycopg2 = load_context(args.dc_root)
    channel_names = load_channel_names(args.dc_root)
    acct_infos = fetch_broker_accounts(db_backend, store, token_guard, psycopg2)
    errors = []
    accounts = []
    orders_by_account = {}
    for a in acct_infos:
        if not a.get("ok"):
            if a.get("skipped"):
                continue
            errors.append({"account": f"M{a.get('memberId')}", "error": a.get("error") or "不可用"})
            continue
        orders, errs = fetch_account_orders(token_guard, a, args.days)
        if errs and not orders:
            errors.append({"account": a["label"], "error": "；".join(errs)})
            continue
        for e in errs:
            errors.append({"account": a["label"], "error": e})
        accounts.append({"id": a["id"], "label": a["label"], "memberId": a["memberId"], "aaid": a["aaid"]})
        orders_by_account[a["id"]] = orders
    if not accounts:
        print("ERROR: 没有任何可用的模拟盘账户", file=sys.stderr)
        return 3
    fills = fetch_fills(psycopg2, db_backend._pg_dsn(), [a["memberId"] for a in accounts])
    # build_rows 期望订单带 member_id；accounts 顺序即前端下拉顺序（按 member_id 升序）
    accounts.sort(key=lambda x: x["memberId"])
    ds = dataset_from_accounts(orders_by_account, fills, channel_names, accounts, args.days)
    ds["errors"] = errors
    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    tmp = args.out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(ds, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, args.out)
    row_total = sum(len(v) for ch in ds["rows"].values() for v in ch.values())
    print(f"[lb-records] accounts={len(accounts)} channels={len(ds['rows'])} rows={row_total} "
          f"orders={ds['stats']['orders']} errors={len(errors)} -> {args.out}")
    for e in errors:
        print("  WARN", e.get("account"), e.get("error"))
    return 0


# ---------------------------------------------------------------- 离线自检（--self-test）

def run_self_test():
    """不依赖网络/数据库，校验 FIFO 配对、金额口径、状态与格式。"""
    ch = {"111": "测试频道"}
    fills = {
        "o1": {"member_id": 14, "channel_id": "111", "action": "OPEN", "contract": "SPY 12/4 741C"},
        "o8": {"member_id": 14, "channel_id": "111", "action": "OPEN", "contract": "MSFT 11/20 505P"},
        "o9": {"member_id": 14, "channel_id": "111", "action": "OPEN", "contract": "AMZN 11/20 255P"},
        "o10": {"member_id": 14, "channel_id": "111", "action": "OPEN", "contract": "JUNS"},
    }
    def od(oid, sym, side, qty, px, t, mid=14, status="Filled"):
        return {"order_id": oid, "symbol": sym, "side": side, "qty": qty, "exec_qty": qty,
                "exec_price": px, "status": status, "msg_time": t, "member_id": mid}
    orders = [
        # 12-03 09:54:47 ET（北京 22:54:47）开 8 张 @1.19；同日 5 笔卖出合计 8 张
        od("o1", "SPY261204C741000.US", "Buy", 8, 1.19, "2026-12-03 22:54:47"),
        od("s1", "SPY261204C741000.US", "Sell", 2, 1.35, "2026-12-03 22:55:42"),
        od("s2", "SPY261204C741000.US", "Sell", 2, 1.32, "2026-12-03 22:55:45"),
        od("s3", "SPY261204C741000.US", "Sell", 1, 1.28, "2026-12-03 22:56:16"),
        od("s4", "SPY261204C741000.US", "Sell", 1, 1.37, "2026-12-03 22:57:54"),
        od("s5", "SPY261204C741000.US", "Sell", 2, 2.29, "2026-12-04 00:09:39"),
        # 跨日平仓 + 次日开仓：开 MSFT 2 张 @7.34，次日卖出 2 张 @7.50
        od("o8", "MSFT261120P505000.US", "Buy", 2, 7.34, "2026-11-17 23:22:29"),
        od("s8", "MSFT261120P505000.US", "Sell", 2, 7.50, "2026-11-18 23:26:43"),
        # 部分平仓：开 4 张 @2.00，卖 2 张 @2.50
        od("o9", "AMZN261120P255000.US", "Buy", 4, 2.00, "2026-11-20 23:45:18"),
        od("s9", "AMZN261120P255000.US", "Sell", 2, 2.50, "2026-11-20 23:46:49"),
        # 正股：乘数 1、单位「股」
        od("o10", "JUNS.US", "Buy", 100, 2.00, "2026-12-18 15:53:53"),
        od("s10", "JUNS.US", "Sell", 100, 2.50, "2026-12-18 16:00:00"),
        # 未归属订单（无账本）不应进入结果
        od("o99", "SPY261204C745000.US", "Buy", 1, 1.00, "2026-12-03 22:50:00"),
    ]
    by_ch, stats = build_rows(orders, fills, ch, accounts={"M14"})
    rows = by_ch["111"]["M14"]
    idx = {r["contract"]: r for r in rows}
    checks = []
    def ck(name, cond):
        checks.append((name, bool(cond)))
        if not cond:
            print(f"FAIL {name}")
    r1 = idx["SPY 12/4 741C"]
    ck("开仓时间按 ET 显示", r1["openTime"] == "09:54:47" and r1["date"] == "2026-12-03")
    ck("开仓张数文本", r1["qtyText"] == "$1.19 × 8张")
    ck("开仓金额=价×张×100", abs(r1["openAmount"] - 952.0) < 0.01)
    ck("FIFO 平均平仓价", abs(r1["avgClosePx"] - 1.5713) < 0.0002)
    ck("平仓明细格式", r1["closeDetail"].startswith("09:55:42 2张@$1.35 / ") and r1["closeDetail"].endswith("11:09:39 2张@$2.29"))
    ck("盈亏=305", abs(r1["pnl"] - 305.0) < 0.01 and r1["status"] == "已平")
    r2 = idx["MSFT 11/20 505P"]
    ck("跨日平仓带日期前缀", r2["closeDetail"].startswith("11-18 10:26:43 2张@$7.50"))
    ck("跨日盈亏=32", abs(r2["pnl"] - 32.0) < 0.01)
    r3 = idx["AMZN 11/20 255P"]
    ck("部分平仓状态", r3["status"] == "部分平仓" and r3["closedQty"] == 2.0 and abs(r3["pnl"] - 100.0) < 0.01)
    r4 = idx["JUNS"]
    ck("正股乘数 1 与单位股", r4["qtyText"] == "$2.00 × 100股" and abs(r4["openAmount"] - 200.0) < 0.01
       and abs(r4["pnl"] - 50.0) < 0.01)
    ck("未归属买单被排除", len([o for o in orders if o["order_id"] == "o99"]) == 1 and "o99" not in {r["orderId"] for r in rows})
    ck("统计 matchedOpen", stats["matchedOpen"] == 4)
    order = [(r["date"], r["openTime"]) for r in rows]
    ck("按交易日(ET)倒序", order == sorted(order, reverse=True) and rows[0]["contract"] == "JUNS"
       and rows[-1]["contract"] == "MSFT 11/20 505P")
    # 未平仓
    by2, _ = build_rows([od("o20", "SPY261204C741000.US", "Buy", 1, 0.5, "2026-12-04 22:00:00")],
                        {"o20": {"member_id": 14, "channel_id": "111", "action": "OPEN", "contract": "SPY 12/4 741C"}},
                        ch)
    rz = by2["111"]["M14"][0]
    ck("未平仓状态与零盈亏", rz["status"] == "未平仓" and rz["pnl"] == 0.0 and rz["avgClosePx"] is None and rz["closeDetail"] == "")
    ck("盈亏率=盈亏/已平仓成本", abs(r1["pnlPct"] - 32.04) < 0.005 and abs(r2["pnlPct"] - 2.18) < 0.005
       and abs(r3["pnlPct"] - 25.0) < 0.005 and abs(r4["pnlPct"] - 25.0) < 0.005 and rz["pnlPct"] is None)
    passed = sum(1 for _, ok in checks if ok)
    print(f"[self-test] {passed}/{len(checks)} passed")
    return 0 if passed == len(checks) else 1


if __name__ == "__main__":
    sys.exit(main())
