# Cents MCP · Read-only access

[Español](README.es.md)

Your MCP client starts a local process over stdio. Share a saved summary or grant
live access to Cents. The three tools expose monthly totals only. They cannot read
individual transactions, names, notes or bank credentials. An AI provider may
receive and retain these totals. Choose a trusted client and review any additional
file access it has.

## Try the connector

From this directory on Linux or macOS with Python 3.12, run

```sh
python3 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements.txt
.venv/bin/python -m unittest -v
```

In a client supporting local stdio servers, replace all three paths below
with absolute paths on the machine running that client. Use the virtual
environment's Python executable. Configuration keys depend on your client.

```json
{
  "mcpServers": {
    "cents": {
      "command": "/path/to/mcp/.venv/bin/python",
      "args": ["/path/to/mcp/cents_mcp.py", "/path/to/mcp/example.json"]
    }
  }
}
```

Ask “How did my net expenses change from January to February 2026?”
The example should show a decrease of €19.16. December is partial and
cannot be used for a full-month comparison.

| Tool | What the client receives |
| --- | --- |
| `list_months()` | Available dates, report basis and partial flags |
| `monthly_summary(month)` | One month in integer euro cents, with its actual date range |
| `compare_months(earlier, later)` | Later minus earlier for two distinct complete months |

Months use YYYY-MM. The analytics basis excludes categories omitted from
reports. Missing months are unknown. All amounts come from Cents reports
in EUR, including its treatment of refunds and transfers.

## Connect your installation

Sign in as the owner and open **Settings → AI assistants · MCP**.
The demo disables this feature.

### Share a file

Select **Download monthly summary**. Keep `cents-summary.json` in a private folder
outside Git. Review the last twelve months and remove any periods you wish to keep
private from `monthly_series`. Replace the path to `example.json` with that file.
The connector checks it on every call. Removing it or changing the summary stops
access. Restart the connector to use a new selection.

### Connect live

1. Select **Manage live access** and give each client a distinct name.
2. Choose one, three, six or twelve months including this month. The window rolls
   forward each month. Set the lifetime to one, seven or thirty days and confirm
   with your Cents password.
3. Copy the key when it appears. In Bash on the client machine, run this block
   and paste it at the prompt. It creates a private file with mode 600.
   Use a separate filename for each client. Keep the key out of chats and JSON.

```bash
mkdir -p "$HOME/.config/cents"
(umask 077; set -C; read -rs -p "Cents token: " key && printf '%s\n' "$key" > "$HOME/.config/cents/assistant.token")
```

Adjust the absolute paths and Cents origin. Use HTTPS for remote servers.
HTTP is allowed on loopback only. The connector uses one read-only endpoint
and rejects redirects.

```json
{
  "mcpServers": {
    "cents": {
      "command": "/home/user/cents-mcp/.venv/bin/python",
      "args": ["/home/user/cents-mcp/cents_mcp.py", "--live", "http://127.0.0.1:8080", "/home/user/.config/cents/assistant.token"]
    }
  }
}
```

Select **Revoke** to block the next call. Changing the owner's password or
restarting Cents also ends access. Grants live in one server process and are
never restored from backups. Delete the key file when disconnecting a client.
Revocation cannot erase previous responses.

Panel exports, permission management and live queries require the owner to
be the only active user. Activating a second user pauses access. Unexpired
permissions can work again once only the original owner is active. Revoke
them before sharing your installation if you want to prevent this.

### Older installations

Save the response from `/api/statistics/` privately. It can contain sensitive
information. Extract a new summary without overwriting existing files, then
remove the original report.

```sh
.venv/bin/python cents_mcp.py /private/summary.json --prepare /private/report.json
```
