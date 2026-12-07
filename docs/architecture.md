# Architecture and verification

Fast MCP publishes tools from one local project to remote MCP clients. Its built-in catalog has 18 tools, of which 17 are advertised with the folder jail enabled. External clients own their connector lists. Fast MCP has no upstream MCP server pool, model inference engine or resource catalog to initialize.

## Startup and ownership

The original launcher searched for older processes, attempted to terminate them, slept for 400 ms, spawned another Node runtime, and opened the browser after a second timer. The launcher now imports the HTTP server into its own runtime and opens the local dashboard on the listening event. Existing listeners keep their processes. The release check skips local-only CLI launches.

The dashboard is a standalone HTML asset loaded once per process. It needs no bundler, runtime UI dependencies, online fonts or third-party images. The page receives a per-process secret for local administration. Public MCP credentials stay masked in the UI and out of startup logs. The frontend requests catalog metadata again when its jail setting changes, and uses one periodic refresh at a time. The active project and tool history remain available offline as the last displayed snapshot with disconnected status.

## Transport and execution

Inbound traffic reaches the same loopback HTTP server directly or through a tunnel. Host, Origin, endpoint and credential checks precede request dispatch. Protocol handlers distinguish stateless requests, handshake sessions and legacy event streams. Tool definitions are indexed once. Permission checks run for each tool execution. Search visits directories lazily, uses short cooperative slices and stops after 200 hits. File edits retain synchronous read-modify-write behavior within this process. No tool results are replayed.

The local dashboard owns folder selection, permissions, public endpoint selection and job control. New OAuth grants require a single-use owner pairing code. Existing clients use their stored access and refresh tokens. Profiles keep their original filenames. Replacement writes for the OAuth stores, recent projects and tunnel settings use a temporary file and rename. Terminal output contains the local dashboard address.

Shell commands and background jobs run in child processes. On POSIX, the server owns a process group for each shell invocation. Windows uses taskkill for tree termination. Active jobs have bounded output, and the server retains at most 50 completed jobs. The call history retains up to 100 records in memory. Tailscale commands and cloudflared installation run asynchronously. Cloudflare process exit invalidates its endpoint and exposes a retry action.

## Verification scope

Tests use separate homes, disposable credentials and synthetic project folders. The protocol suite exercises modern and legacy requests, cancellation, byte framing and real SDK clients. The pairing test performs authorization, code exchange and refresh. Chrome interaction tests exercise copying and masking, project changes, switches, jobs and tool inspection; they capture light, dark and phone screenshots and run axe. Search benchmarks check returned data and concurrent edits. Browser benchmark measurements include loopback IO and rendering.

Real hosted Claude, ChatGPT and Gemini accounts, live public tunnels, native folder picker dialogs on all platforms, multi-day operation and actual machine sleep/wake have not been certified. Multi-process updates to a shared profile are unsupported. OS-level file permissions and remote service latency continue to affect tool execution. Synchronous filesystem calls can occupy the event loop, especially on network mounts. Scale measurements vary file count and concurrency; the fixed catalog cannot model thousands of upstream servers.
