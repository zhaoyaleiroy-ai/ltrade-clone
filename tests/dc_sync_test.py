#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dc_forward_sync.py 纯函数 / 回放上下文单测（由 tests/dc-sync.test.mjs 调起）。

不依赖 dc-forwarder 仓库与网络：只测字段映射、只读上下文安装、归档静默等待。
"""
import importlib.util
import os
import sys
import tempfile
import time
import types
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_sync():
    path = os.path.join(ROOT, "scripts", "dc_forward_sync.py")
    spec = importlib.util.spec_from_file_location("dc_forward_sync", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestProdSigMapping(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_sync()

    def test_option_contract_split(self):
        o = self.m.prod_sig_to_sync({
            "action": "OPEN", "contract": "SPY 12/23 729P", "underlying": "SPY", "price": 1.0})
        self.assertEqual(o["sym"], "SPY")
        self.assertEqual(o["expiry"], "12/23")
        self.assertEqual(o["strike"], 729.0)
        self.assertEqual(o["cp"], "P")
        self.assertEqual(self.m.contract_label(o), "SPY 12/23 729P")

    def test_0dte_contract(self):
        o = self.m.prod_sig_to_sync({
            "action": "CLOSE", "contract": "SPX 0DTE 7300P", "underlying": "SPX"})
        self.assertEqual(o["expiry"], "0DTE")
        self.assertEqual(o["strike"], 7300.0)
        self.assertEqual(self.m.contract_label(o), "SPX 0DTE 7300P")

    def test_na_expiry_becomes_none(self):
        o = self.m.prod_sig_to_sync({"action": "OPEN", "contract": "TSLA NA 250C", "underlying": "TSLA"})
        self.assertIsNone(o["expiry"])
        self.assertEqual(o["strike"], 250.0)

    def test_stock_contract(self):
        o = self.m.prod_sig_to_sync({"action": "OPEN", "contract": "STOCK:RETO", "price": 2.5})
        self.assertEqual(o["kind"], "stock")
        self.assertEqual(o["sym"], "RETO")
        self.assertIsNone(o["strike"])
        self.assertEqual(self.m.contract_label(o), "RETO")

    def test_context_fill_and_trim_frac(self):
        o = self.m.prod_sig_to_sync({
            "action": "TRIM", "contract": "SPY 12/23 729P", "underlying": "SPY",
            "trim_frac": 0.2, "from_context": True})
        self.assertEqual(o["frac"], 0.2)
        self.assertEqual(o["strike"], 729.0)
        self.assertTrue(o["from_context"])

    def test_short_open_keeps_kind(self):
        o = self.m.prod_sig_to_sync({
            "action": "SHORT_OPEN", "kind": "option_short",
            "contract": "NVDA 12/18 150C", "underlying": "NVDA", "price": 3.2})
        self.assertEqual(o["action"], "SHORT_OPEN")
        self.assertEqual(o["kind"], "option_short")
        self.assertEqual(o["cp"], "C")

    def test_underlying_only_exit(self):
        o = self.m.prod_sig_to_sync({"action": "CLOSE", "contract": None, "underlying": "MSTR"})
        self.assertEqual(o["sym"], "MSTR")
        self.assertIsNone(o["strike"])


class TestReplayContext(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_sync()

    def test_readonly_and_clock(self):
        def _deny(data):
            raise AssertionError("不应写 dc-forwarder 上下文文件")

        fake = types.SimpleNamespace(time=time, _CACHE=object(), _save=_deny)
        clock = self.m.enable_replay_context(fake)
        self.assertEqual(fake._CACHE, {"channels": {}})
        clock.now = 1700000000.0
        self.assertEqual(fake.time.time(), 1700000000.0)
        # _save 被替换成只更新内存
        fake._save({"channels": {"c1": {"contract": "SPY 12/23 729P"}}})
        self.assertIn("c1", fake._CACHE["channels"])


class TestArchiveQuiet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_sync()

    def test_old_mtime_returns_immediately(self):
        with tempfile.NamedTemporaryFile() as f:
            old = time.time() - 120
            os.utime(f.name, (old, old))
            waited = self.m.wait_archive_quiet(f.name, quiet_sec=25, max_wait=1, poll=0.05)
            self.assertLess(waited, 0.5)

    def test_fresh_mtime_waits_bounded(self):
        with tempfile.NamedTemporaryFile() as f:
            waited = self.m.wait_archive_quiet(f.name, quiet_sec=25, max_wait=0.2, poll=0.05)
            self.assertGreaterEqual(waited, 0.15)
            self.assertLess(waited, 1.5)

    def test_missing_file_returns_zero(self):
        self.assertEqual(self.m.wait_archive_quiet("/nonexistent/archive.db", max_wait=1), 0.0)

    def test_active_service_blocks_until_done(self):
        calls = {"n": 0}

        def active():
            calls["n"] += 1
            return calls["n"] <= 2

        with tempfile.NamedTemporaryFile() as f:
            old = time.time() - 120
            os.utime(f.name, (old, old))
            waited = self.m.wait_archive_quiet(
                f.name, quiet_sec=25, max_wait=2, poll=0.05, active_fn=active)
            self.assertGreaterEqual(waited, 0.08)
            self.assertGreaterEqual(calls["n"], 3)


class TestSourceInvariants(unittest.TestCase):
    def test_uses_production_parser_and_no_bytecode(self):
        with open(os.path.join(ROOT, "scripts", "dc_forward_sync.py"), encoding="utf-8") as f:
            src = f.read()
        self.assertIn("signal_copier.parse_signal", src)
        self.assertIn("dont_write_bytecode = True", src)
        self.assertIn("enable_replay_context", src)
        self.assertNotIn("signal_formats.parse_message(", src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
