# Fast MCP

Connect an MCP client to a folder on your machine. Copy the endpoint from the local dashboard, choose which tools can run, and inspect the calls your client makes. Fast MCP serves file, search, and Git tools with zero runtime package dependencies.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/desktop-dark.png">
  <img alt="Fast MCP desktop console showing a masked local endpoint, workspace route, permission switches, and recent tool calls" src="docs/screenshots/desktop.png">
</picture>

[Light desktop](docs/screenshots/desktop.png) · [Dark desktop](docs/screenshots/desktop-dark.png) · [Mobile view](docs/screenshots/phone.png)

## Start a workspace

With Node.js 18 or later installed, run the following commands from a terminal. Replace `/path/to/project` with the folder you want to share.

```sh
git clone https://github.com/Saijayaranjan/fastmcp.git
cd fastmcp
node fast-mcp.js /path/to/project --no-tunnel
```

The dashboard opens in your browser. Choose **Local → Copy link** and paste the endpoint into a local MCP client. The link contains a credential, so keep it private.

For a web-hosted client, select **Cloudflare** or **Tailscale Funnel** in the dashboard and copy the **Public** endpoint. Cloudflare quick tunnels receive a new address on restart. Funnel uses your signed-in Tailscale CLI. When a client requests OAuth approval, verify its callback destination and copy a pairing code from the dashboard.

## Daily controls

- **Change folders** by entering a path, browsing, or opening a recent workspace.
- **Inspect tools** with **Find tool** or the `/` shortcut. Search by name or description, then expand a tool’s input schema.
- **Review activity** to see tool calls, errors, elapsed times and active sessions. Stop background jobs from the dashboard.
- **Set permissions** independently for file writes, shell commands and folder access. Shell is off by default. Enabling it gives commands the permissions of your OS account, including access outside the selected folder.

## Launcher options

| Option | Effect |
| --- | --- |
| `--no-tunnel` | Run on loopback |
| `--cloudflare` or `--funnel` | Select a public tunnel |
| `--port 9494` | Set the preferred local port |
| `--no-open` | Skip opening the browser |
| `--read-only` | Block edits and writes through the file tools |
| `--enable-shell` | Allow shell commands and background jobs |
| `--dangerously-skip-jail` | Allow file tools outside the workspace |
| `--rotate-token` | Replace the saved endpoint credential |

New installations store credentials and settings under `~/.fast-mcp`. Set `FAST_MCP_HOME` to choose a separate profile. Upgrades reuse a detected existing profile. Stop the server with Ctrl+C. Tailscale background mappings have their own lifecycle.

## Development and verification

```sh
npm test
npm ci
npm run test:ui
npm run bench
npm pack
```

The UI suite uses an installed Google Chrome browser. Tests use temporary workspaces and credentials. For a system-wide command, run `npm link` in this checkout, then `fast-mcp /path/to/project`.

[Design system](DESIGN.md) · [Architecture](docs/architecture.md) · [Transport compatibility](docs/protocol.md) · [Performance measurements](benchmarks/README.md) · [MIT license](LICENSE)
