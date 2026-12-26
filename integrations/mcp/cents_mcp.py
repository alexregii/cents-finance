"""Read-only local MCP preview for an explicitly shared Cents summary."""
import argparse
import calendar
import http.client
import re
from urllib.parse import urlsplit
import json
import os
import stat
from datetime import date
from decimal import Decimal
from pathlib import Path

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, model_validator


class Month(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    month: str = Field(pattern=r"^[0-9]{4}-(0[1-9]|1[0-2])$")
    date_from: str
    date_to: str
    is_partial: bool
    income: int
    net_expense: int
    analytical_result: int

    @model_validator(mode="after")
    def check_period(self):
        start, end = date.fromisoformat(self.date_from), date.fromisoformat(self.date_to)
        if not (self.month + "-01" <= start.isoformat() <= end.isoformat()
                and end.isoformat()[:7] == self.month
                and start.isoformat() == self.date_from and end.isoformat() == self.date_to):
            raise ValueError("Invalid period")
        if not self.is_partial and (start.day != 1 or end.day != calendar.monthrange(end.year, end.month)[1]):
            raise ValueError("Incomplete month")
        if max(abs(self.income), abs(self.net_expense), abs(self.analytical_result)) >= 2**52:
            raise ValueError("Amount outside the supported range")
        return self


class Snapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    basis: str = Field(pattern="^(analytics|all)$")
    months: list[Month] = Field(max_length=12)

    @model_validator(mode="after")
    def unique(self):
        if len({m.month for m in self.months}) != len(self.months):
            raise ValueError("Duplicate month")
        return self


def cents(value):
    if type(value) not in (int, Decimal):
        raise ValueError("Invalid amount")
    amount = Decimal(value)
    if not amount.is_finite() or amount.copy_abs() >= 10**14:
        raise ValueError("Invalid amount")
    # Multiplication can round away a fractional cent before we detect it.
    if amount != amount.quantize(Decimal("0.01")):
        raise ValueError("Fractional cent")
    return int(amount * 100)


def prepare(raw):
    report = json.loads(raw, parse_float=Decimal)
    months = []
    for row in report["monthly_series"]:
        # Missing activity must not turn into a month of zero spending.
        if row["activity_status"] == "unknown":
            continue
        if row["activity_status"] != "recorded":
            raise ValueError("Invalid activity")
        months.append(Month(
            month=row["month"], date_from=row["date_from"], date_to=row["date_to"],
            is_partial=row["is_partial"], income=cents(row["income"]),
            net_expense=cents(row["net_expense"]),
            analytical_result=cents(row["analytical_result"]),
        ))
    return Snapshot(basis=report["scope"]["basis"], months=months)


def load(path):
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 16384:
        raise ValueError("Expected a small summary file")
    raw = path.read_bytes()
    payload = json.loads(raw)
    if isinstance(payload, dict) and set(payload) == {"scope", "monthly_series"}:
        return prepare(raw)
    return Snapshot.model_validate_json(raw)


def live_reader(origin, key_file):
    url = urlsplit(origin)
    port = url.port  # Parse and validate the port before reading a token.
    if port == 0 or url.netloc.endswith(":"):
        raise ValueError("Invalid port")
    local = url.hostname in ("localhost", "127.0.0.1", "::1")
    if (url.scheme != "https" and not (local and url.scheme == "http")) or not url.hostname or (
            url.username is not None or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("Expected HTTPS or HTTP on loopback")
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection

    def read():
        info = key_file.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_size > 128 or
                (os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077))):
            raise ValueError("Expected a private token file")
        token = key_file.read_text(encoding="ascii").strip()
        if not re.fullmatch(r"cents_[A-Za-z0-9]{48}", token):
            raise ValueError("Invalid token")
        # No proxy discovery, redirects, cookies or arbitrary paths.
        client = connection(url.hostname, port, timeout=8)
        try:
            client.request("GET", "/api/mcp/summary/", headers={"Authorization": "Bearer " + token})
            response = client.getresponse()
            if response.status != 200 or response.headers.get_content_type() != "application/json":
                raise ValueError("Access denied")
            data = response.read(32769)
            if len(data) > 32768:
                raise ValueError("Unexpected report size")
            return prepare(data)
        finally:
            client.close()
    return read


def serve(path, origin=None):
    original = None if origin else load(path)
    read = live_reader(origin, path) if origin else lambda: load(path)
    server = MCPServer("Cents", instructions=(
        "Monthly aggregates only. Amounts are integer euro cents. "
        "Analytics excludes categories the owner omitted from reports. "
        "Missing months have unknown activity. Do not extrapolate partial months."
    ))
    hints = ToolAnnotations(readOnlyHint=True, destructiveHint=False,
                            idempotentHint=True, openWorldHint=False)

    def available():
        try:
            snapshot = read()
            if original is None or snapshot == original:
                return snapshot.basis, {row.month: row for row in snapshot.months}
        except (ValueError, KeyError, TypeError, ArithmeticError, OSError, http.client.HTTPException):
            pass
        raise ToolError("No accessible report. Check access, activity and source.")

    def lookup(rows, month):
        row = rows.get(month)
        if row is None:
            raise ToolError("Month unavailable. Use list_months.")
        return row

    @server.tool(annotations=hints, structured_output=True)
    def list_months() -> dict[str, object]:
        """List shared periods and completeness, without amounts."""
        basis, rows = available()
        return {"basis": basis, "months": [
            row.model_dump(include={"month", "date_from", "date_to", "is_partial"})
            for row in rows.values()
        ]}

    @server.tool(annotations=hints, structured_output=True)
    def monthly_summary(month: str) -> dict[str, object]:
        """Read a YYYY-MM report in euro cents. Check is_partial and date_to."""
        basis, rows = available()
        return {"unit": "EUR cents", "basis": basis, **lookup(rows, month).model_dump()}

    @server.tool(annotations=hints, structured_output=True)
    def compare_months(earlier: str, later: str) -> dict[str, object]:
        """Return later minus earlier for two complete YYYY-MM periods in euro cents."""
        basis, rows = available()
        a, b = lookup(rows, earlier), lookup(rows, later)
        if earlier >= later or a.is_partial or b.is_partial:
            raise ToolError("Select two complete months in increasing order.")
        return {"unit": "EUR cents", "basis": basis, "earlier": earlier, "later": later,
                "income_delta": b.income - a.income,
                "net_expense_delta": b.net_expense - a.net_expense,
                "analytical_result_delta": b.analytical_result - a.analytical_result}

    server.run(transport="stdio")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("summary", type=Path, help="Summary JSON or private token file in live mode")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--live", metavar="ORIGIN", help="Read current aggregates from this Cents origin")
    mode.add_argument("--prepare", metavar="REPORT", type=Path,
                        help="Write a new summary from a saved Cents statistics response and exit")
    args = parser.parse_args()
    if args.prepare:
        info = args.prepare.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 8_000_000:
            raise ValueError("Invalid report")
        snapshot = prepare(args.prepare.read_bytes())
        fd = os.open(args.summary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(snapshot.model_dump_json(indent=2) + "\n")
    else:
        serve(args.summary, args.live)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, ArithmeticError, OSError):
        raise SystemExit("Cannot read the Cents summary or create a new one. Check file, format and permissions.")
