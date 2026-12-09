# Connect the gateway to Claude

The gateway speaks **Streamable HTTP** (`POST /mcp`), the remote transport MCP clients use.
Two headers are required on every request:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <token>` |
| `Mcp-Param` | `project=<project name>` |

## Claude Code (works today)

```bash
claude mcp add --transport http rigby2d https://<service>.onrender.com/mcp \
  --header "Authorization: Bearer <token>" \
  --header "Mcp-Param: project=hero"
claude mcp list          # rigby2d … connected
```

Then: *"List the tools you got from rigby2d"* → 61 tools, then
*"Inspect project.rigby and tell me which images are missing"*.

## Claude Desktop (remote servers)

Claude Desktop builds that support remote MCP take the same `type: "http"` entry as
`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "rigby2d": {
      "type": "http",
      "url": "https://<service>.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>",
        "Mcp-Param": "project=hero"
      }
    }
  }
}
```

## Claude Desktop / any stdio-only client: bridge through `mcp-remote`

```json
{
  "mcpServers": {
    "rigby2d": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote", "https://<service>.onrender.com/mcp",
        "--header", "Authorization: Bearer <token>",
        "--header", "Mcp-Param: project=hero"
      ]
    }
  }
}
```

`mcp-remote` starts a local stdio server and proxies it to the remote HTTP endpoint (it also keeps a
token quiet and re-initialises the session after a Render cold start).

## Other clients

- **Cline / Continue / Zed / custom**: point the HTTP MCP transport at `/mcp` and add the two headers.
- **curl** (what the smoke test does):

```bash
curl -s https://<service>.onrender.com/mcp \
  -H "Authorization: Bearer <token>" -H "Mcp-Param: project=hero" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}' -D -
# -> 200 + Mcp-Session-Id header; send it back on the next calls
```

## Projects and files

- `GET /api/projects` — what the agent can see.
- `GET /files/upload` — send the `.rigby` your editor saved.
- `GET /files/download` — take the agent's work back into <https://rigby2d.com/editor/>.
- Without `Mcp-Param`, `/mcp?project=hero` also works (older clients).

## Cold starts

Render free sleeps after ~15 minutes idle. The first call can take 30–60 s; clients time out and
retry once (the gateway answers 404 "Session not found: re-initialize" so the client re-initialises
instead of failing). Nothing is lost: projects live on disk, sessions are cheap to recreate.
