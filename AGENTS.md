# AGENTS.md

Guidance for AI coding agents working **on** this repository, and for agents that want to **use** ChangeViewer.

## Using ChangeViewer from an agent

- Prefer the MCP server: `changeviewer mcp [FOLDER]` (stdio, newline-delimited JSON-RPC). All tools are read-only.
  `scan_repo` → `get_overview` → `find_symbol` → `get_call_graph` / `get_inheritance` → `get_changes` (impact) → `get_diff` / `get_line_provenance`.
- Without MCP, use the CLI: `changeviewer <overview|structure|inheritance|callgraph|deps|changes|diff|symbol|blame|traces> FOLDER ... --json`.
  Exit codes: 0 ok, 1 error, 2 usage, 3 symbol/class not found.
- Ids are stable across runs as long as paths and names don't change: `f:<path>#<qualified name>[@line]`, `c:<path>#<Name>[@line]`, `x:<Name>`.
- Results are static analysis. Treat call edges marked `how: "unique"` and inheritance edges with `ambiguous: true` as guesses.
- The HTTP API (viewer running) is described at `/openapi.json`; it needs the per-run `X-CV-Token`, which only the local page has. Agents should use MCP or the CLI instead.

## Working on this repository

- Rust 2024 edition, MSRV 1.85. `cargo build --release`, `cargo test`.
- Layout: `src/scan.rs` (tree-sitter parsing, imports, calls), `src/inherit.rs` (inheritance, overrides, impact), `src/api.rs` (shared JSON queries), `src/mcp.rs` (MCP server), `src/server.rs` (local HTTP + UI assets), `src/git.rs` (libgit2), `src/ailog.rs` (AI log attribution), `src/stash.rs` (archive), `src/buildcheck.rs`, `src/rules.rs`, `src/events.rs` (file watcher + long-poll), `ui/` (vanilla JS, no build step, embedded with `include_str!`).
- Constraints: one self-contained executable; no installers or runtimes; nothing injected into other processes; no packing or obfuscation; the server binds to 127.0.0.1 only and checks the token and Host header; nothing is written inside the analysed repository except by the explicit baseline-commit action.
- When you change an HTTP endpoint, update `src/openapi.json` and regenerate `docs/openapi.yaml`.
- Keep UI strings in both `en` and `ko` in `ui/app.js`.

- Call-graph edges carry `how` (self, typed, static, import, package, …) and `evidence` (static, runtime-verified, runtime-only, guess). Name-only guesses are excluded unless you pass `--guesses true` (CLI) or `include_guesses: true` (MCP).
