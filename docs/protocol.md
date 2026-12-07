# MCP over HTTP

Fast MCP serves its tool catalog and tool calls over three protocol paths.

| Client protocol | Endpoint | Lifecycle |
| --- | --- | --- |
| `2026-07-28` Streamable HTTP | `POST /mcp` | Each request carries its own protocol metadata. `server/discover` advertises the supported revision and tool capability. |
| `2025-03-26`, `2025-06-18`, `2025-11-25` Streamable HTTP | `POST /mcp` and `DELETE /mcp` | `initialize` negotiates a version and issues a session ID. Send `notifications/initialized` before operational requests. Send `Mcp-Session-Id` and the negotiated `MCP-Protocol-Version` on subsequent requests. |
| `2024-11-05` HTTP+SSE | `GET /sse`, then POST to the URL in its `endpoint` event | The open stream carries JSON-RPC replies. The versionless `GET /mcp` with `Accept: text/event-stream` also opens this transport for older clients. |

See the official [2026-07-28 Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [2025-11-25 transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), and [2025-11-25 lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle).

For the stateless path, send the `MCP-Protocol-Version` and `Mcp-Method` headers and include `Mcp-Name` on named methods such as `tools/call`. These headers must match the JSON-RPC request. Include the protocol version and client capabilities in `params._meta`. Successful results carry `resultType: "complete"` and identify Fast MCP in their metadata.

Handshake sessions are held in memory for up to one hour of inactivity and end on server restart or client DELETE. A client that receives HTTP 404 for an expired or closed session should initialize again. The server supports up to 1,024 simultaneous Streamable HTTP sessions and 1,024 legacy SSE connections. JSON-RPC batching remains available for `2025-03-26` sessions.

Streamable HTTP RPC replies use JSON. A standalone GET with an existing session returns HTTP 405. Ordinary authenticated GET probes on `/mcp` receive service status. This tool server offers no SSE resumption, server-initiated requests, subscriptions, or optional MCP extensions.

All transports require authentication, and each legacy SSE connection mints a credential scoped to that stream's POST URL. For MCP routes, a supplied `Origin` must match the server's loopback origin, its configured public origin, or an explicitly allowed browser origin. Set `EASY_MCP_ALLOWED_ORIGINS` to a comma-separated list of exact browser origins when using a cross-origin browser-based client through a tunnel.

## Verification

Run the transport regression tests with Node's built-in runner.

```sh
node --test test/protocol.test.js
```

The SDK interoperability test is opt-in. The following commands install the official TypeScript SDKs outside the repository and enable the test.

```sh
sdk_dir="$(mktemp -d)"
npm install --prefix "$sdk_dir" @modelcontextprotocol/sdk@1.32.2 @modelcontextprotocol/client@2.4.0
EASY_MCP_TEST_SDK_DIR="$sdk_dir" node --test test/protocol.test.js
```

All eight tests, including OAuth pairing and the optional SDK test, passed on Node v26.8.2. The original four dependency-free protocol cases also ran on Node 18. The SDK test connected with the v1 Streamable HTTP client, v1 legacy SSE client, and v2 client in automatic negotiation mode. Each listed tools and read a local fixture. The v1 HTTP client also terminated its session, and the v2 client confirmed it negotiated `2026-07-28`. Tests used a temporary home, a loopback listener, and disabled tunnels. Browser-based connectors, externally hosted clients, and the OAuth login flow were outside this verification.

Handshake clients can cancel an in-flight direct shell command with a cancellation notification. The stateless HTTP path propagates client disconnects to cancellable work, including an ongoing HTTPS fetch. Synchronous filesystem operations finish their current operation before cancellation can take effect. Background jobs continue until explicitly stopped or until shutdown.
