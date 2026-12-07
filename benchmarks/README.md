# Server performance

Run from the repository root with Node.js and Git. The benchmark uses only built-in Node modules.

```sh
node benchmarks/performance.js
BENCH_DIRS=64 BENCH_ROUNDS=2 node benchmarks/performance.js
```

The script snapshots the server runtime files from the selected revision (HEAD by default) and the working tree at the start of the run. Set `BENCH_BASELINE` to compare a different commit or pass `--baseline-only` to run the Git revision by itself. It creates synthetic files and a fresh home directory for each server process, binds to loopback and disables tunneling and shell tools. The same fixture stays on disk across rounds, and baseline and working tree alternate order. Both servers use the same Streamable HTTP protocol version, a complete session handshake, unique request IDs and reused HTTP connections. Remote tunnel and browser latency are outside this measurement.

Startup starts before spawning the server and ends when the first MCP session becomes ready. The readiness loop polls every 5 ms, and the fixture and OS caches may already be warm. Warm handshake measures a new MCP session on an existing HTTP connection. Persistent HTTP ping includes routing, authorization, session and JSON processing, loopback transfer, and client decoding. Tool latencies include execution and response decoding too. The script warms up each workload, computes nearest-rank percentiles in milliseconds and reports throughput as requests divided by elapsed wall time. An instrumented Node preload samples server user and system CPU time over each workload sweep and process peak RSS through the end of that sweep. Startup percentiles have few samples, so those tails are directional.

The default fixture contains two search subtrees of 512 files each, with 16 KiB per text file. The common-query search reaches the 200-hit cap in its second file. The no-hit scan must visit the full subtree and confirms binary and oversized files are skipped. The harness compares SHA-256 digests of decoded responses across builds. It also checks that 32 edits to one file submitted concurrently all survive and are visible to a subsequent read.

## What changed and what still limits throughput

- Search discovers files as needed and stops at the 200th result. A file that contains no match can be discarded before allocating its array of lines. Uncapped searches still visit every eligible file. The recursion guard stops descending when depth exceeds 12 or the traversal has already found more than 5,000 files. A directory already being traversed can still contribute entries beyond 5,000.
- Search gives other requests a turn at checkpoints after roughly 2 ms of work. It keeps the starting project and jail settings, aborts if either changes across a yield, and revalidates directories when it resumes. Individual filesystem calls still run synchronously. Read-modify-write edits remain serialized.
- The tool catalog is built once, with a jailed view and a full view. Dispatch indexes tools by name. Discovery still serializes the catalog for each request.

## Historical measurements on Apple Silicon

These measurements predate publication of this repository. A fresh clone compares its checked-in implementation against the working tree.

The following runs used Node v26.8.2 on macOS arm64. Each pair uses the same workload and machine. The launcher benchmark neutralizes the original process-kill commands and update check to protect other running applications. Across 12 launches per build the median time to a listening server was 536.2 ms before and 50.9 ms after, with maxima of 606.4 and 54.5 ms.

In Chrome, 20 navigations per build on loopback took 25.3 / 74.0 ms before and 44.0 / 46.6 ms after at p50 / p95 from navigation to data availability plus two animation frames. Refreshing an unchanged dashboard took 3.3 / 5.5 ms before and 2.3 / 2.8 ms after. These include browser scheduling and are sensitive to other machine activity. Run `node benchmarks/browser.cjs` after installing the dev dependencies.

### Default server workload
2c94bed8be2594b0759e9bee04b62b205c564fe4 | Node v26.8.2 | darwin arm64 | 5 rounds | 512 text files per search subtree

| Build | Workload | Requests | p50 ms | p95 ms | p99 ms | Requests/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| baseline | Spawn to first session ready | 5 | 66.14 | 96.54 | 96.54 | — |
| baseline | Warm MCP session handshake | 120 | 0.41 | 0.97 | 1.18 | — |
| baseline | ping (persistent HTTP) | 800 | 0.15 | 0.25 | 0.35 | 6176 |
| baseline | tools/list | 800 | 0.15 | 0.27 | 0.46 | 5822 |
| baseline | read_file (128 KiB) | 320 | 0.84 | 1.28 | 1.89 | 1114 |
| baseline | read_files (64 files) | 320 | 6.29 | 9.30 | 11.58 | 148 |
| baseline | write_file (128 KiB) | 320 | 0.65 | 1.18 | 2.51 | 1362 |
| baseline | list_directory (32 entries) | 480 | 0.31 | 0.47 | 0.75 | 3006 |
| baseline | search_files (first 200 hits) | 240 | 19.06 | 34.10 | 44.35 | 47 |
| baseline | search_files (no hits) | 240 | 17.97 | 25.52 | 35.45 | 52 |
| baseline | search_files (8 in flight) | 240 | 132.63 | 317.44 | 529.23 | 44 |
| baseline | Ping queued with 7 scans | 120 | 134.99 | 225.80 | 498.43 | — |
| working tree | Spawn to first session ready | 5 | 66.99 | 172.35 | 172.35 | — |
| working tree | Warm MCP session handshake | 120 | 0.38 | 0.74 | 1.06 | — |
| working tree | ping (persistent HTTP) | 800 | 0.14 | 0.24 | 0.46 | 6271 |
| working tree | tools/list | 800 | 0.15 | 0.57 | 2.44 | 3492 |
| working tree | read_file (128 KiB) | 320 | 0.75 | 1.22 | 2.46 | 1182 |
| working tree | read_files (64 files) | 320 | 6.82 | 11.79 | 18.39 | 131 |
| working tree | write_file (128 KiB) | 320 | 0.65 | 0.97 | 1.50 | 1442 |
| working tree | list_directory (32 entries) | 480 | 0.30 | 0.44 | 0.59 | 3097 |
| working tree | search_files (first 200 hits) | 240 | 0.86 | 1.15 | 1.63 | 1113 |
| working tree | search_files (no hits) | 240 | 19.22 | 24.32 | 30.19 | 50 |
| working tree | search_files (8 in flight) | 240 | 153.82 | 195.19 | 414.34 | 49 |
| working tree | Ping queued with 7 scans | 120 | 18.35 | 21.49 | 30.11 | — |

| Build | Server CPU per sweep, p50 ms | Peak RSS, p50 MiB |
| --- | ---: | ---: |
| baseline | 7205.58 | 160.61 |
| working tree | 6173.91 | 177.88 |

Response digests and concurrent edit checks passed.

### Larger project

2c94bed8be2594b0759e9bee04b62b205c564fe4 | Node v26.8.2 | darwin arm64 | 2 rounds | 2048 text files per search subtree

| Build | Workload | Requests | p50 ms | p95 ms | p99 ms | Requests/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| baseline | Spawn to first session ready | 2 | 56.62 | 57.33 | 57.33 | — |
| baseline | Warm MCP session handshake | 48 | 0.41 | 0.88 | 0.92 | — |
| baseline | ping (persistent HTTP) | 320 | 0.14 | 0.21 | 0.27 | 6742 |
| baseline | tools/list | 320 | 0.14 | 0.17 | 0.21 | 6856 |
| baseline | read_file (128 KiB) | 128 | 0.66 | 0.78 | 0.82 | 1516 |
| baseline | read_files (64 files) | 128 | 5.70 | 7.00 | 9.05 | 173 |
| baseline | write_file (128 KiB) | 128 | 0.55 | 0.88 | 1.28 | 1710 |
| baseline | list_directory (32 entries) | 192 | 0.27 | 0.35 | 0.50 | 3590 |
| baseline | search_files (first 200 hits) | 96 | 62.88 | 76.37 | 86.04 | 16 |
| baseline | search_files (no hits) | 96 | 65.35 | 101.88 | 181.11 | 14 |
| baseline | search_files (8 in flight) | 96 | 467.34 | 939.81 | 1478.63 | 14 |
| baseline | Ping queued with 7 scans | 48 | 466.28 | 778.23 | 1125.68 | — |
| working tree | Spawn to first session ready | 2 | 63.36 | 66.31 | 66.31 | — |
| working tree | Warm MCP session handshake | 48 | 0.33 | 0.61 | 0.77 | — |
| working tree | ping (persistent HTTP) | 320 | 0.14 | 0.19 | 0.26 | 7103 |
| working tree | tools/list | 320 | 0.13 | 0.18 | 0.20 | 7203 |
| working tree | read_file (128 KiB) | 128 | 0.71 | 0.91 | 1.11 | 1365 |
| working tree | read_files (64 files) | 128 | 5.95 | 7.51 | 8.23 | 163 |
| working tree | write_file (128 KiB) | 128 | 0.62 | 1.34 | 1.78 | 1414 |
| working tree | list_directory (32 entries) | 192 | 0.29 | 0.42 | 0.51 | 3221 |
| working tree | search_files (first 200 hits) | 96 | 0.87 | 1.23 | 1.43 | 1125 |
| working tree | search_files (no hits) | 96 | 73.73 | 92.78 | 101.33 | 13 |
| working tree | search_files (8 in flight) | 96 | 539.01 | 627.50 | 649.15 | 15 |
| working tree | Ping queued with 7 scans | 48 | 17.73 | 20.11 | 26.36 | — |

| Build | Server CPU per sweep, p50 ms | Peak RSS, p50 MiB |
| --- | ---: | ---: |
| baseline | 23595.68 | 208.45 |
| working tree | 19574.96 | 174.55 |

Response digests and concurrent edit checks passed.

### Official MCP Inspector CLI

Three trials per route and operation on Node 26.8.2 with Inspector 2.18.0. Each trial spawns a server and an Inspector process, establishes a connection, then lists tools or reads a fixture. This measures CLI startup and client behavior as well as server time. These small samples varied substantially with host load.

| Route | Operation | Median elapsed, ms | Range, ms |
| --- | --- | ---: | ---: |
| baselineLegacy | list | 571.3 | 319.7–1642.7 |
| baselineLegacy | read | 1200.1 | 435.6–1535.7 |
| currentLegacy | list | 753.3 | 353.6–5071 |
| currentLegacy | read | 1498.4 | 376.2–2169.7 |
| currentModern | list | 400.8 | 375.1–646.5 |
| currentModern | read | 454.7 | 425.1–697.3 |

Install `@modelcontextprotocol/inspector@2.18.0` into a temporary npm prefix, then run `node benchmarks/inspector.js /path/to/prefix/node_modules/.bin/mcp-inspector HEAD 3`.
