"""轉錄服務價格表（#238）：web/shared/asr-prices.js 是估算費用的唯一來源，改價格只改它、不用改程式。

這裡檢查四件事：
- 每一家、每種用法都有價格，數字合理。
- 查核日期與來源都有填。
- docs/pricing.md 的查核紀錄有記到最新的查核日期。
- 頁面裡沒有另外寫死的價格。"""
import json
import re
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import server  # noqa: E402
PRICES = ROOT / "web" / "shared" / "asr-prices.js"

# 頁面會用到的每一種「引擎:用法」：少了任何一項，那一種轉錄結束後就沒有金額
NEEDED = {"soniox": ["live", "file"], "azure": ["live", "live_diarization"], "gemini": ["live", "file"], "groq": ["file"], "openai": ["file"]}


def load_prices():
    src = PRICES.read_text(encoding="utf-8")
    start = src.index("window.AsrPrices = Object.freeze(") + len("window.AsrPrices = Object.freeze(")
    return json.loads(src[start:src.rindex("})") + 1])


class AsrPricesTest(unittest.TestCase):
    def setUp(self):
        self.p = load_prices()

    def test_every_engine_and_mode_has_a_sane_price(self):
        self.assertTrue(20 <= self.p["usd_twd"] <= 50, "匯率")
        for engine, modes in NEEDED.items():
            e = self.p["engines"][engine]
            self.assertTrue(e.get("label"), engine)
            for mode in modes:
                x = e[mode]
                where = f"{engine}.{mode}"
                self.assertIsInstance(x["usd_per_hour"], (int, float), where)
                self.assertTrue(0 < x["usd_per_hour"] < 10, f"{where} 每小時價格不合理")
                self.assertTrue(x.get("model"), where)
                self.assertRegex(x["checked"], r"^\d{4}-\d{2}-\d{2}$", where)
                date.fromisoformat(x["checked"])
                self.assertRegex(x["source"], r"^https://", where)
                if "tokens" in x:
                    for k in ("audio_in", "text_out"):
                        self.assertTrue(0 < x["tokens"][k] < 100, f"{where} 每 100 萬 token 的 {k} 不合理")

    def test_the_log_records_the_latest_check(self):
        doc = (ROOT / "docs" / "pricing.md").read_text(encoding="utf-8")
        log = doc[doc.index("## 查核紀錄"):]
        for engine, e in self.p["engines"].items():
            latest = max(x["checked"] for k, x in e.items() if isinstance(x, dict) and "checked" in x)
            self.assertRegex(log, rf"\| {re.escape(latest)} \| {re.escape(e['label'])} \|",
                             f"{engine} 的價格查核日期 {latest} 要在 docs/pricing.md 的查核紀錄裡")

    def test_the_page_has_no_hard_coded_prices(self):
        page = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn('<script src="/shared/asr-prices.js"></script>', page)
        self.assertEqual(re.findall(r"\w*USD_PER_HOUR\s*=", page), [], "價格只放 web/shared/asr-prices.js")
        self.assertEqual(re.findall(r".{20}US\$\d.{10}", page), [], "畫面上的價格要從價格表來，不要寫死在字串裡")


class DraftSpendTest(unittest.TestCase):
    """各家用量跟著暫存（#238 review）：接回這場、再接續錄時，前面那段的費用才不會不見。"""
    BASE = {"title": "t", "place": "", "engine": "soniox", "state": "done", "started_at": 1, "duration_ms": 60000}

    def test_spend_and_tokens_round_trip(self):
        m = server.parse_draft_meta({**self.BASE, "asr_spend": {"soniox:live": 3600000, "azure:live_diarization": 5}, "asr_tokens": {"audio_in": 3000, "text_out": 200}})
        self.assertEqual(m["asr_spend"], {"soniox:live": 3600000, "azure:live_diarization": 5})
        self.assertEqual(m["asr_tokens"], {"audio_in": 3000, "text_out": 200})
        old = server.parse_draft_meta(self.BASE)
        self.assertNotIn("asr_spend", old, "舊暫存沒有")
        self.assertNotIn("asr_tokens", old)

    def test_bad_values_are_refused(self):
        for bad in ({"asr_spend": []}, {"asr_spend": {"Soniox:live": 1}}, {"asr_spend": {"soniox": 1}}, {"asr_spend": {"soniox:live": -1}},
                    {"asr_spend": {"soniox:live": True}}, {"asr_spend": {"soniox:live": 1.5}}, {"asr_spend": {"soniox:live": 49 * 3600000}},
                    {"asr_spend": {f"ab{chr(97 + i)}:live": 1 for i in range(13)}}, {"asr_tokens": {"audio_in": 1}},
                    {"asr_tokens": {"audio_in": 1, "text_out": -1}}, {"asr_tokens": {"audio_in": 1, "text_out": 2, "x": 3}}):
            with self.assertRaises(ValueError, msg=bad):
                server.parse_draft_meta({**self.BASE, **bad})


if __name__ == "__main__":
    unittest.main()
