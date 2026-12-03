//! Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0). Read-only tools; logs go to stderr.
use crate::{ailog, api, inherit, scan, settings, trace};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

struct Repo { m: scan::Model, inh: inherit::Inheritance }

pub fn tools() -> Value {
    let s = |props: Value, req: &[&str]| json!({"type": "object", "properties": props, "required": req});
    let path = json!({"type": "string", "description": "Repository folder (absolute). Optional when the server was started with a folder."});
    json!([
        {"name": "scan_repo", "description": "Scan (or rescan) a repository and return its overview: languages, build systems, counts, entry points, modules.", "inputSchema": s(json!({"path": path, "refresh": {"type": "boolean"}}), &[])},
        {"name": "get_overview", "description": "Overview of the repository (cached scan).", "inputSchema": s(json!({"path": path}), &[])},
        {"name": "get_structure", "description": "List classes or functions with file/line and stable ids. Paginated.", "inputSchema": s(json!({"path": path, "kind": {"type": "string", "enum": ["classes", "functions"]}, "filter": {"type": "string", "description": "substring of the name"}, "file": {"type": "string", "description": "path prefix"}, "offset": {"type": "integer"}, "limit": {"type": "integer"}}), &[])},
        {"name": "get_inheritance", "description": "Inheritance / interface graph (extends, implements, virtual, embeds) with overrides. Give `focus` (class name or id) for its ancestors and descendants.", "inputSchema": s(json!({"path": path, "focus": {"type": "string"}, "depth": {"type": "integer"}, "limit": {"type": "integer"}}), &[])},
        {"name": "get_call_graph", "description": "Call graph around a function (name, Class.method or id): callers, callees or both. Receiver-aware static analysis; each edge has evidence static | runtime-verified | runtime-only | guess (runtime evidence comes from traces recorded with `changeviewer trace`).", "inputSchema": s(json!({"path": path, "symbol": {"type": "string"}, "direction": {"type": "string", "enum": ["callers", "callees", "both"]}, "depth": {"type": "integer"}, "limit": {"type": "integer"}, "include_guesses": {"type": "boolean", "description": "also return low-confidence name-only guesses that no trace confirmed"}}), &["symbol"])},
        {"name": "get_dependencies", "description": "Module-level or file-level import dependencies, plus external packages.", "inputSchema": s(json!({"path": path, "level": {"type": "string", "enum": ["modules", "files"]}, "file": {"type": "string"}, "limit": {"type": "integer"}}), &[])},
        {"name": "get_changes", "description": "Uncommitted git changes: files, changed functions/classes and their impact (callers, subclasses).", "inputSchema": s(json!({"path": path, "depth": {"type": "integer"}}), &[])},
        {"name": "get_diff", "description": "Diff of one file (working tree vs HEAD, or one commit) with coding-rule issues on added lines.", "inputSchema": s(json!({"path": path, "file": {"type": "string"}, "commit": {"type": "string"}}), &["file"])},
        {"name": "find_symbol", "description": "Find classes, functions and files by name.", "inputSchema": s(json!({"path": path, "query": {"type": "string"}, "limit": {"type": "integer"}}), &["query"])},
        {"name": "get_runtime_trace", "description": "Recorded runtime traces (from `changeviewer trace`) and the hottest call edges of one trace.", "inputSchema": s(json!({"path": path, "id": {"type": "string"}, "limit": {"type": "integer"}}), &[])},
        {"name": "get_line_provenance", "description": "Per-line origin of a file: git blame, plus AI-assistant attribution when the user enabled it in ChangeViewer settings.", "inputSchema": s(json!({"path": path, "file": {"type": "string"}}), &["file"])}
    ])
}

/// Run one tool against an already scanned repository (shared by MCP, the CLI and GET /api/query/<tool>).
pub fn dispatch(name: &str, a: &Value, c: &api::Ctx) -> Result<Value, String> {
    let st = |k: &str| a.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let num = |k: &str, d: usize| a.get(k).and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).map(|v| v as usize).unwrap_or(d);
    Ok(match name {
        "scan_repo" | "get_overview" => api::overview(c),
        "get_structure" => api::structure(c, if st("kind") == "functions" { "functions" } else { "classes" }, &st("filter"), &st("file"), num("offset", 0), num("limit", 100).min(1000)),
        "get_inheritance" => api::inheritance(c, &st("focus"), num("depth", 4), num("limit", 200).min(5000))?,
        "get_call_graph" => { let d = st("direction"); let g = a.get("include_guesses").or_else(|| a.get("guesses")).map(|v| v.as_bool().unwrap_or_else(|| matches!(v.as_str(), Some("true" | "1" | "yes")))).unwrap_or(false);
            api::callgraph(c, &st("symbol"), if d.is_empty() { "both" } else { &d }, num("depth", 2), num("limit", 150).min(2000), g)? }
        "get_dependencies" => api::deps(c, if st("level") == "files" { "files" } else { "modules" }, &st("file"), num("limit", 300).min(5000)),
        "get_changes" => api::changes(c, num("depth", 2) as u32),
        "get_diff" => api::diff(c, &st("file"), &st("commit"))?,
        "find_symbol" => api::symbol(c, &st("query"), num("limit", 30).min(500)),
        "get_runtime_trace" => api::trace_summary(c, &st("id"), num("limit", 50).min(1000)),
        "get_line_provenance" => {
            let edits = if settings::load().ai_attribution { let mut ix = ailog::Index::new(c.root); ix.refresh(); Some(ix.edits()) } else { None };
            api::provenance(c, &st("file"), edits.as_deref())?
        }
        _ => return Err(format!("unknown tool {name}")),
    })
}

pub struct Server { default_root: Option<PathBuf>, cache: HashMap<PathBuf, Repo>, max_files: usize }

impl Server {
    pub fn new(default_root: Option<PathBuf>, max_files: usize) -> Server { Server { default_root, cache: HashMap::new(), max_files } }

    fn repo(&mut self, args: &Value, refresh: bool) -> Result<(PathBuf, &Repo), String> {
        let root = match args.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            Some(p) => PathBuf::from(p),
            None => self.default_root.clone().ok_or("`path` is required (absolute repository folder)")?,
        };
        if !root.is_dir() { return Err(format!("not a folder: {}", root.display())); }
        let root = trace::canonical(&root);
        if refresh || !self.cache.contains_key(&root) {
            let m = scan::scan(&root, self.max_files);
            let inh = inherit::build(&m);
            if self.cache.len() >= 4 { if let Some(k) = self.cache.keys().next().cloned() { self.cache.remove(&k); } }
            self.cache.insert(root.clone(), Repo { m, inh });
        }
        Ok((root.clone(), &self.cache[&root]))
    }

    pub fn call(&mut self, name: &str, a: &Value) -> Result<Value, String> {
        if !tools().as_array().unwrap().iter().any(|t| t["name"] == name) { return Err(format!("unknown tool {name}")); }
        let refresh = name == "scan_repo" && a.get("refresh").and_then(|v| v.as_bool()).unwrap_or(true);
        let (root, r) = self.repo(a, refresh)?;
        dispatch(name, a, &api::Ctx { root: &root, m: &r.m, inh: &r.inh })
    }

    fn handle(&mut self, req: &Value) -> Option<Value> {
        let id = req.get("id").cloned();
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(Value::Null);
        let ok = |result: Value| Some(json!({"jsonrpc": "2.0", "id": id.clone(), "result": result}));
        let err = |code: i64, msg: &str| Some(json!({"jsonrpc": "2.0", "id": id.clone(), "error": {"code": code, "message": msg}}));
        if id.is_none() { return None; } // notification (e.g. notifications/initialized)
        match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("");
                let ver = if ["2025-06-18", "2025-03-26", "2024-11-05"].contains(&asked) { asked } else { "2025-06-18" };
                ok(json!({"protocolVersion": ver, "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": {"name": "changeviewer", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": "Read-only code map of a local repository: overview, classes/functions, inheritance, call graph, dependencies, uncommitted changes with impact, diffs, runtime traces. Pass `path` (absolute repository folder) unless the server was started with one."}))
            }
            "ping" => ok(json!({})),
            "tools/list" => ok(json!({"tools": tools()})),
            "tools/call" => {
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                match self.call(name, &args) {
                    Ok(v) => ok(json!({"content": [{"type": "text", "text": serde_json::to_string(&v).unwrap_or_default()}], "structuredContent": v, "isError": false})),
                    Err(e) => ok(json!({"content": [{"type": "text", "text": e}], "isError": true})),
                }
            }
            "resources/list" => ok(json!({"resources": []})),
            "prompts/list" => ok(json!({"prompts": []})),
            _ => err(-32601, &format!("method not found: {method}")),
        }
    }
}

pub fn run(default_root: Option<&Path>, max_files: usize) -> i32 {
    let mut srv = Server::new(default_root.map(trace::canonical), max_files);
    eprintln!("changeviewer {} MCP server on stdio", env!("CARGO_PKG_VERSION"));
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() { continue; }
        let resp = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Array(batch)) => { let v: Vec<Value> = batch.iter().filter_map(|r| srv.handle(r)).collect(); if v.is_empty() { None } else { Some(Value::Array(v)) } }
            Ok(req) => srv.handle(&req),
            Err(e) => Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": format!("parse error: {e}")}})),
        };
        if let Some(r) = resp { let _ = writeln!(out, "{}", serde_json::to_string(&r).unwrap_or_default()); let _ = out.flush(); }
    }
    0
}
