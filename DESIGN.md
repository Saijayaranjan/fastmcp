# Fast MCP dashboard

Fast MCP is a private local workbench for people connecting web AI clients to a project folder. The dashboard’s main job is to make the connection URL easy to copy and the access it grants easy to inspect. It uses the existing Node server, a standalone HTML file, native controls, and the current local admin API.

## Direction

| Concept | Anchor | Signature | Originality / fit / feasibility / portability (lower is better) |
| --- | --- | --- | --- |
| Patch bay | Two tunnel providers lead to one credentialed MCP endpoint | A dedicated endpoint strip with local-to-client context | 4 / 5 / 5 / 2 |
| Folder ledger | Folder selection changes the root of tool access | Current path and recents on a continuous ruled ledger | 3 / 4 / 5 / 3 |
| Permission desk | Three switches describe distinct access boundaries | Read, execution, and filesystem scope as a lined register | 4 / 4 / 5 / 3 |

The patch bay leads because connecting the client is the first task and permissions remain legible alongside it. Its signature is the endpoint readout and the compact path from this folder through the tunnel to the client. A warm paper palette and a compact serif workspace name give the workbench a recognizable silhouette.

## System

- The light palette uses paper `#f2f0e9`, surface `#fbfaf4`, ink `#222923`, muted ink `#505c51`, rules `#b6bcaf`, and green `#28573d`. Dark mode uses corresponding high-contrast roles.
- Georgia gives the title its voice. System UI is the operating face, with the system monospace stack reserved for machine values. These local faces release the app from network font requests.
- The desktop grid pairs the connection/workspace column with the permissions column. Section headers, captions, and rules follow the same alignment. Activity and its tool inspector sit below permissions. Background jobs use a full-width register. Phone layouts stack those regions and preserve direct access to the endpoint.
- Controls have square corners with a small radius where grip or selection benefits from one. The surface stays still at idle. Controls briefly press inward on activation, with reduced-motion preferences respected.
- Existing connector destinations, tunnel methods, settings, workspace controls, and jobs remain available. Setup help is available on demand. Counts and activity use server data.
- Endpoint credentials are masked by default. Reveal is explicit and clears when the URL changes or the document becomes hidden. Copy uses the complete endpoint.
- Public and loopback views share the credential readout. First-time OAuth pairing codes go directly to the clipboard. Available tools and recent calls are expandable.
- The tool inspector searches names and descriptions. Press / to move focus to it and expand an input schema when you need the full shape of a call.

The linked mark identifies Fast MCP. The project name takes the largest type because it tells the operator which folder the next tool call will affect. The connection strip uses the accent color for the route and leaves credentials masked.
