"""Exercise a freshly built image using temporary containers and synthetic data."""
import http.cookiejar
import io
import zipfile
import json
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from decimal import Decimal
from pathlib import Path


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


@contextmanager
def container(image, *args):
    cid = docker("run", "-d", "--cap-drop=ALL", "-p", "127.0.0.1::8080", *args, image)
    try:
        port = docker("port", cid, "8080/tcp").rsplit(":", 1)[1]
        base = f"http://127.0.0.1:{port}"
        for _ in range(90):
            try:
                with urllib.request.urlopen(base + "/health/", timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                pass
            time.sleep(1)
        else:
            raise RuntimeError(docker("logs", cid))
        docker("exec", cid, "backend-rust-health", "--port", "8080")
        yield cid, base
    finally:
        docker("rm", "-f", "-v", cid)


def check(base, mode, credentials):
    client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def request(path, data=None, token=None, expected=(200,), method=None):
        headers = {"Origin": base, "Content-Type": "application/json"}
        if token:
            headers["X-CSRFToken"] = token
        if path == "/api/transactions/" and data is None:
            headers["Prefer"] = 'include="actions"'
        body = json.dumps(data).encode() if data is not None else None
        try:
            response = client.open(urllib.request.Request(base + path, body, headers, method=method), timeout=20)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            payload = response.read()
            assert response.status in expected, (path, response.status, payload[:200])
            return response.headers, payload

    headers, html = request("/")
    assert b"<title>Cents</title>" in html and "frame-ancestors" in headers["Content-Security-Policy"]
    headers, manifest = request("/manifest.webmanifest")
    assert headers.get_content_type() == "application/manifest+json"
    assert len(json.loads(manifest)["shortcuts"]) == 3
    worker_headers, worker = request("/sw.js")
    assert "no-cache" in worker_headers["Cache-Control"]
    assert b"__CENTS_BUILD__" not in worker and b"CACHE_NAME" in worker
    request("/admin/", expected=(404,))
    for path in ("/api/recovery/restore/", "/api/recovery/restore/preview/", "/api/settings/automation/"):
        headers, body = request(path, expected=(404,))
        assert headers.get_content_type() == "application/json" and "detail" in json.loads(body)
    for path in ("/api/accounts/", "/api/transactions/", "/api/statistics/", "/api/recovery/",
                 "/api/bootstrap/", "/api/auth/passkeys/", "/api/mcp/summary/", "/api/mcp/export/", "/exportar/excel/"):
        denied = 403 if mode == "demo" and path == "/api/mcp/summary/" else 401
        headers, _ = request(path, expected=(denied,))
        assert "no-store" in headers["Cache-Control"]
    download = "/api/recovery/download/"
    request(download, {}, expected=(401, 403))
    downloaded = None
    if mode == "first":
        forwarded = urllib.request.Request(base + "/api/auth/session/", headers={"X-Forwarded-For": "192.0.2.1"})
        with urllib.request.urlopen(forwarded, timeout=5) as response:
            assert not json.load(response)["setup_required"]
    headers, payload = request("/api/auth/session/")
    assert "no-store" in headers["Cache-Control"]
    session = json.loads(payload)
    assert session["setup_required"] == (mode == "first"), session
    assert session["demo_mode"] == (mode == "demo")
    action = "setup" if mode == "first" else "login"
    request(f"/api/auth/{action}/", credentials, expected=(403,))
    token = session["csrf_token"]
    fields = dict(credentials, account_name="Daily", opening_balance="100") if mode == "first" else credentials
    session = json.loads(request(f"/api/auth/{action}/", fields, token, (200, 201))[1])
    assert session["authenticated"]
    request("/api/auth/setup/", credentials, session["csrf_token"], (403, 404, 409))
    accounts = request("/api/accounts/")[1]
    assert (b"Everyday" in accounts) == (mode == "demo")
    request("/api/bootstrap/")
    request("/exportar/excel/?account=1", expected=(400,))
    if mode == "demo":
        status = json.loads(request("/api/recovery/")[1])
        assert status["demo_mode"] and not status["can_download"]
        request(download, {}, session["csrf_token"], (403,))
        request("/api/recovery/", {}, session["csrf_token"], (403,))
    if mode == "restored":
        row, = json.loads(request("/api/transactions/")[1])["results"]
        assert row["notes"] == "Saved"
        assert Decimal(str(json.loads(accounts)["accounts"][0]["balance"])) == Decimal("97.20")
    if mode in ("first", "restart"):
        # Exercise the authenticated adapters, including a retry after the container restarts.
        account = json.loads(accounts)["accounts"][0]["id"]
        token = session["csrf_token"]
        path = "/api/transactions/"
        coffee = dict(account=account, date="2026-03-20", kind="expense", amount="2.80", description="Coffee")
        assert json.loads(request(path, coffee, token, (409,))[1])["code"] == "write_upgrade"
        coffee["idempotency_key"] = "14221f77-5aea-44f9-8aa3-000000000001"
        request(path, coffee, token, (201,))
        request(path, coffee, token, (201,))
        row, = json.loads(request(path)[1])["results"]
        assert Decimal(str(json.loads(request("/api/accounts/")[1])["accounts"][0]["balance"])) == Decimal("97.20")
        if mode == "first":
            target = f"{path}{row['id']}/"
            edit = dict(notes="Saved", expected_revision=row["edit_revision"], idempotency_key=secrets.token_hex(16))
            request(target, edit, token, method="PATCH")
            request(target, edit, token, method="PATCH")
            stale = dict(edit, notes="Old draft", idempotency_key=secrets.token_hex(16))
            result = json.loads(request(target, stale, token, (409,), method="PATCH")[1])
            assert result["code"] == "write_stale" and result["current"]["notes"] == "Saved"
        else:
            assert row["notes"] == "Saved"
    if mode == "first":
        status = json.loads(request("/api/recovery/")[1])
        assert not status["restore"]["available"] and status["can_download"]
        request(download, {}, expected=(403,))
        headers, downloaded = request(download, {}, session["csrf_token"])
        assert headers.get_content_type() == "application/zip"
        assert headers.get_content_disposition() == "attachment"
        assert headers.get_filename().endswith(".zip") and "no-store" in headers["Cache-Control"]
        backup = request("/api/recovery/", {}, session["csrf_token"], (200, 201))
        assert not json.loads(backup[1])["restore"]["available"]
    request("/api/auth/logout/", {}, session["csrf_token"])
    request("/api/accounts/", expected=(401,))
    print(mode, "OK")
    return downloaded


def check_encrypted_zip(archive):
    with zipfile.ZipFile(io.BytesIO(archive)) as backup:
        assert set(backup.namelist()) == {"db.sqlite3", "manifest.json"}
        assert json.loads(backup.read("manifest.json"))["encrypted"] is True
        database = backup.read("db.sqlite3")
        assert database and not database.startswith(b"SQLite format")


def verify_download(image, cid, archive, credentials):
    # Only the explicit save on server should have created a persistent manual ZIP.
    manual = subprocess.check_output(
        ["docker", "exec", cid, "sh", "-ec",
         'set -- /app/state/backups/manual/*.zip; test "$#" -eq 1; cat "$1"'])
    check_encrypted_zip(manual)
    check_encrypted_zip(archive)
    key = subprocess.check_output(["docker", "exec", cid, "cat", "/app/keys/storage.key"])
    assert len(key) == 64 and key not in archive
    state = docker("volume", "create")
    keys = docker("volume", "create")
    try:
        def offline(command, data, success):
            result = subprocess.run(
                ["docker", "run", "--rm", "-i", "--network", "none", "-v", state + ":/app/state",
                 "-v", keys + ":/app/keys", image, command], input=data, capture_output=True, timeout=30)
            assert (result.returncode == 0) == success, (command, result.returncode, result.stderr[:200])

        offline("restore-backup", archive, False)
        offline("restore-key", key[:-1], False)
        offline("restore-key", secrets.token_bytes(64), True)
        offline("restore-backup", archive, False)
        docker("volume", "rm", keys)
        keys = docker("volume", "create")
        offline("restore-key", key, True)
        offline("restore-key", secrets.token_bytes(64), False)
        offline("restore-backup", archive[:100], False)
        offline("restore-backup", archive, True)
        offline("restore-backup", archive, False)
        docker("run", "--rm", "--network", "none", "-v", state + ":/app/state",
               "-v", keys + ":/app/keys:ro", image, "audit_finances",
               "--database", "/app/state/data/db.sqlite3", "--all-history", "--fail-on-drift")
        with container(image, "-e", "APP_SETUP_ENABLED=false", "-e", "APP_INTERNAL_WORKERS=false",
                       "-v", state + ":/app/state", "-v", keys + ":/app/keys") as (_, restored):
            check(restored, "restored", credentials)
    finally:
        docker("volume", "rm", state, keys)


def check_examples(image, language, samples):
    """Use the same profile, stage, review and confirm steps as the application."""
    with container(image, "-e", "APP_SETUP_ENABLED=loopback", "-e", "APP_INTERNAL_WORKERS=false") as (_, base):
        client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        token = ""

        def send(path, data=None, content="application/json"):
            headers = {"Origin": base, "X-CSRFToken": token, "Content-Type": content}
            if isinstance(data, dict):
                data = json.dumps(data).encode()
            request = urllib.request.Request(base + path, data=data, headers=headers)
            with client.open(request, timeout=20) as response:
                return json.load(response, parse_float=Decimal)

        token = send("/api/auth/session/")["csrf_token"]
        setup = send("/api/auth/setup/", {
            "username": "sample", "password": "Ax3!" + secrets.token_urlsafe(24),
            "language": language, "time_zone": "America/New_York", "account_name": "Example",
        })
        token = setup["csrf_token"]
        assert setup["time_zone"] == "America/New_York"
        imports = send("/api/imports/")
        account = imports["accounts"][0]["id"]
        profile = imports["profiles"][0]["id"]
        assert imports["default_profile_id"] == profile
        for index, name in enumerate(samples):
            sample = Path(__file__).resolve().parents[1] / "examples" / "csv" / name
            boundary = secrets.token_hex(18)
            data = (f'--{boundary}\r\nContent-Disposition: form-data; name="account"\r\n\r\n{account}\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="profile"\r\n\r\n{profile}\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                    'Content-Type: text/csv\r\n\r\n').encode() + sample.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
            result = send("/api/imports/upload/", data, f"multipart/form-data; boundary={boundary}")
            path = "/api/imports/{}/".format(result["batch"]["id"])
            rows = send(path + "rows/")["results"]
            assert sum(bool(row["possible_duplicate"]) for row in rows) == index
            assert send(path + "confirm/", {})["imported"] == (4, 2)[index]
        assert Decimal(send("/api/accounts/")["accounts"][0]["balance"]) == Decimal("962.56")
        print(language, "sample imports OK")


def run(image):
    credentials = {"username": "sample", "password": "Ax3!" + secrets.token_urlsafe(24)}
    volume = docker("volume", "create")
    keys = docker("volume", "create")
    try:
        for mode in ("first", "restart"):
            with container(image, "-e", "APP_SETUP_ENABLED=loopback", "-v", volume + ":/app/state",
                           "-v", keys + ":/app/keys") as (cid, base):
                downloaded = check(base, mode, credentials)
                docker("exec", cid, "sh", "-ec",
                       'test "$(stat -c %a /app/keys/storage.key)" = 600 && '
                       'test "$(stat -c %s /app/keys/storage.key)" = 64 && '
                       '! grep -aq "^SQLite format" /app/state/data/db.sqlite3')
                key = "/app/state/data/.secret_key"
                assert docker("exec", cid, "stat", "-c", "%a", key) == "600"
                digest = docker("exec", cid, "sha256sum", key)
                if mode == "first":
                    original = digest
                    verify_download(image, cid, downloaded, credentials)
                else:
                    assert original == digest
                assert ".zip" in docker("exec", cid, "ls", "/app/state/backups/manual")
        missing_key = subprocess.run(
            ["docker", "run", "--rm", "--network", "none", "-v", volume + ":/app/state", image, "prepare"],
            capture_output=True, timeout=30)
        assert missing_key.returncode and b"Storage initialization failed" in missing_key.stderr
    finally:
        docker("volume", "rm", volume, keys)
    check_examples(image, "es", ("01-enero.csv", "02-solapamiento-febrero.csv"))
    check_examples(image, "en", ("01-january.csv", "02-february-overlap.csv"))
    with container(image, "--read-only", "--tmpfs", "/tmp:mode=1777,size=256m",
                   "-e", "DEMO_MODE=true") as (_, base):
        check(base, "demo", {"username": "demo", "password": "Cents-Demo-2026!"})


if __name__ == "__main__":
    run(sys.argv[1])
