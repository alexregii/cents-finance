"""Contract checks with the official SDK client over a real stdio pipe."""
import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import Client, StdioServerParameters
from cents_mcp import prepare, load, live_reader

HERE = Path(__file__).parent.resolve()
EXAMPLE = HERE / "example.json"


class SummaryTests(unittest.TestCase):
    def test_projection(self):
        row = dict(month="2026-03", activity_status="recorded", date_from="2026-03-01",
                   date_to="2026-03-18", is_partial=True, income=123.45, net_expense=-6.55,
                   analytical_result=130, description="sensitive", detail_url="sensitive")
        report = {"scope": {"basis": "analytics"}, "categories": ["sensitive"],
                  "monthly_series": [row, {"activity_status": "unknown"}]}
        result = prepare(json.dumps(report))
        self.assertNotIn("sensitive", result.model_dump_json())
        self.assertEqual(len(result.months), 1)
        self.assertEqual(result.months[0].income, 12345)
        self.assertEqual(result.months[0].net_expense, -655)
        for key, bad in [("month", "sensitive"), ("date_to", "2026-04-01"),
                         ("income", 0.001), ("income", True), ("is_partial", False)]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                prepare(json.dumps({**report, "monthly_series": [{**row, key: bad}]}))

    def test_exact_cents_before_decimal_rounding(self):
        raw = json.dumps({"scope": {"basis": "analytics"}, "monthly_series": [{
            "month": "2026-03", "date_from": "2026-03-01", "date_to": "2026-03-10",
            "is_partial": True, "activity_status": "recorded", "income": 0,
            "analytical_result": 0, "net_expense": "amount",
        }]})
        for token in ("1.00000000000000000000000000001", "-1.234e-50", "1e-9999"):
            with self.subTest(token=token), self.assertRaises(ValueError):
                prepare(raw.replace('"amount"', token))
        exact = prepare(raw.replace('"amount"', '1.23000000000000000000000000000'))
        self.assertEqual(exact.months[0].net_expense, 123)

    def test_reject_raw_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "summary.json"
            data = json.loads(EXAMPLE.read_text())
            data["months"][0]["description"] = "sensitive"
            path.write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                load(path)

    def test_direct_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cents-summary.json"
            report = {"scope": {"basis": "analytics"}, "monthly_series": []}
            path.write_text(json.dumps(report))
            self.assertEqual(load(path).months, [])
            report["monthly_series"].append(dict(
                month="2026-03", activity_status="recorded", date_from="2026-03-01",
                date_to="2026-03-18", is_partial=True, income=0, net_expense=25.75,
                analytical_result=-25.75))
            path.write_text(json.dumps(report))
            self.assertEqual(load(path).months[0].net_expense, 2575)

    def test_live_reader_refuses_insecure_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "token"
            for origin in ("http://example.org", "https://user@example.org", "https://example.org/path",
                           "http://127.0.0.1?query", "https://example.org/#fragment",
                           "https://example.org:", "https://example.org:invalid",
                           "https://example.org:65536", "http://localhost:0"):
                with self.subTest(origin=origin), self.assertRaises(ValueError):
                    live_reader(origin, path)
            path.write_text("invalid")
            path.chmod(0o600)
            with self.assertRaises(ValueError):
                live_reader("http://127.0.0.1", path)()
            if sys.platform != "win32":
                path.write_text("cents_" + "x" * 48)
                path.chmod(0o644)
                with self.assertRaises(ValueError):
                    live_reader("http://127.0.0.1", path)()

    @unittest.skipIf(sys.platform == "win32", "POSIX file permissions")
    def test_no_symlinks_for_private_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "report.json"
            report.write_text(json.dumps({"scope": {"basis": "analytics"}, "monthly_series": []}))
            report.chmod(0o600)
            link = Path(tmp) / "alias"
            link.symlink_to(report)
            output = Path(tmp) / "out.json"
            result = subprocess.run([sys.executable, HERE / "cents_mcp.py", output,
                                     "--prepare", link], capture_output=True, timeout=15)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())
            with self.assertRaises(ValueError):
                load(link)
            report.write_text("cents_" + "x" * 48)
            with self.assertRaisesRegex(ValueError, "private token file"):
                live_reader("http://127.0.0.1", link)()

    def test_protocol(self):
        asyncio.run(self.protocol())

    async def protocol(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "snapshot.json"
            path.write_bytes(EXAMPLE.read_bytes())
            cmd = StdioServerParameters(command=sys.executable,
                                        args=[str(HERE / "cents_mcp.py"), str(path)])
            async with Client(cmd, read_timeout_seconds=12) as client:
                tools = (await client.list_tools()).tools
                self.assertEqual({t.name for t in tools}, {"list_months", "monthly_summary", "compare_months"})
                self.assertTrue(all(t.annotations.read_only_hint for t in tools))
                async def call(name, **args):
                    result = await client.call_tool(name, args)
                    self.assertFalse(result.is_error, result.content)
                    return result.structured_content
                periods = await call("list_months")
                self.assertEqual(len(periods["months"]), 3)
                self.assertNotIn("income", str(periods))
                dec = await call("monthly_summary", month="2026-12")
                self.assertTrue(dec["is_partial"])
                self.assertEqual(dec["net_expense"], 128985)
                diff = await call("compare_months", earlier="2026-01", later="2026-02")
                self.assertEqual(diff["net_expense_delta"], -1916)
                for name, args in [("compare_months", dict(earlier="2026-01", later="2026-12")),
                                   ("monthly_summary", {"month": "../other"}),
                                   ("monthly_summary", {"month": "2026-06"}),
                                   ("create_transaction", {})]:
                    self.assertTrue((await client.call_tool(name, args)).is_error)
                path.unlink()
                self.assertTrue((await client.call_tool("list_months", {})).is_error)


if __name__ == "__main__":
    unittest.main()
