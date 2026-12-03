//! ChangeViewer: open any local repository and see its structure, flow and changes.
mod ailog;
mod api;
mod buildcheck;
mod events;
mod git;
mod inherit;
mod mcp;
mod rules;
mod scan;
mod server;
mod settings;
mod stash;
mod trace;

use std::path::PathBuf;
use std::time::Instant;

const HELP: &str = "ChangeViewer — see the structure, call flow and changes of any local repository.

USAGE:
  changeviewer [FOLDER] [--port N] [--no-browser]   start the local viewer (default port 8765)
  changeviewer scan FOLDER [--json] [--out FILE]   scan once; summary (or JSON overview); --out writes the full model
  changeviewer trace [--repo DIR] -- CMD ARGS...   run a Python or Node.js program and record runtime calls
  changeviewer mcp [FOLDER]                        Model Context Protocol server on stdio (for AI assistants)

QUERIES (JSON on stdout, schema \"changeviewer/1\"; pretty by default, --json = one compact line):
  changeviewer overview FOLDER
  changeviewer structure FOLDER [--kind classes|functions] [--filter TEXT] [--file PREFIX] [--offset N] [--limit N]
  changeviewer inheritance FOLDER [--focus CLASS] [--depth N] [--limit N]
  changeviewer callgraph FOLDER SYMBOL [--direction callers|callees|both] [--depth N] [--limit N] [--guesses true]
  changeviewer deps FOLDER [--level modules|files] [--file PREFIX] [--limit N]
  changeviewer changes FOLDER [--depth N]
  changeviewer diff FOLDER FILE [--commit ID]
  changeviewer symbol FOLDER QUERY [--limit N]
  changeviewer blame FOLDER FILE
  changeviewer traces FOLDER [--id ID]
Exit codes: 0 ok, 1 error, 2 usage, 3 symbol/class not found.
  changeviewer --version | --help

Everything stays on this computer: the viewer listens on 127.0.0.1 only.";

fn peak_memory_bytes() -> Option<u64> {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct Pmc { cb: u32, page_faults: u32, peak_ws: usize, ws: usize, qpp: usize, qp: usize, qpnp: usize, qnp: usize, pf: usize, peak_pf: usize }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> isize;
            fn K32GetProcessMemoryInfo(process: isize, counters: *mut Pmc, cb: u32) -> i32;
        }
        let mut c = Pmc { cb: std::mem::size_of::<Pmc>() as u32, page_faults: 0, peak_ws: 0, ws: 0, qpp: 0, qp: 0, qpnp: 0, qnp: 0, pf: 0, peak_pf: 0 };
        let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) };
        if ok != 0 { return Some(c.peak_ws as u64); }
        None
    }
    #[cfg(not(windows))]
    {
        let s = std::fs::read_to_string("/proc/self/status").ok()?;
        let l = s.lines().find(|l| l.starts_with("VmHWM:"))?;
        l.split_whitespace().nth(1)?.parse::<u64>().ok().map(|k| k * 1024)
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let max_files: usize = std::env::var("CV_MAX_FILES").ok().and_then(|v| v.parse().ok()).unwrap_or(20000);
    // everything after `trace [--repo DIR] [--]` belongs to the traced program
    let own: &[String] = if args.first().map(|a| a == "trace").unwrap_or(false) { &args[..args.len().min(2)] } else { &args };
    if own.iter().any(|a| a == "--help" || a == "-h" || a == "/?") { println!("{HELP}"); return; }
    if own.iter().any(|a| a == "--version" || a == "-V") { println!("changeviewer {}", env!("CARGO_PKG_VERSION")); return; }

    match args.first().map(|s| s.as_str()) {
        Some("scan") => {
            let Some(dir) = args.get(1).filter(|a| !a.starts_with("--")) else { eprintln!("usage: changeviewer scan FOLDER [--json] [--out FILE]"); std::process::exit(2) };
            let t = Instant::now();
            let m = scan::scan(&PathBuf::from(dir), max_files);
            let ms = t.elapsed().as_millis();
            if let Some(i) = args.iter().position(|a| a == "--out") {
                let Some(out) = args.get(i + 1) else { eprintln!("--out needs a file"); std::process::exit(2) };
                if let Err(e) = std::fs::write(out, serde_json::to_string(&m).unwrap_or_default()) { eprintln!("cannot write {out}: {e}"); std::process::exit(1); }
            }
            if args.iter().any(|a| a == "--json") {
                let inh = inherit::build(&m);
                let root = PathBuf::from(&m.root);
                let mut v = api::overview(&api::Ctx { root: &root, m: &m, inh: &inh });
                v["stats"]["wall_ms"] = serde_json::json!(ms);
                println!("{}", serde_json::to_string(&v).unwrap_or_default());
                return;
            }
            let langs: Vec<String> = m.languages.iter().map(|(l, n)| format!("{l}:{n}")).collect();
            println!("folder      {}", m.root);
            println!("languages   {}", langs.join(" "));
            println!("build       {}", m.build.iter().map(|b| b.tool.clone()).collect::<Vec<_>>().join(", "));
            println!("files       {} ({} lines, {} skipped{})", m.stats.files, m.stats.lines, m.stats.skipped_files, if m.truncated { ", truncated" } else { "" });
            println!("modules     {}", m.modules.len());
            println!("classes     {}", m.stats.classes);
            println!("functions   {}", m.stats.functions);
            println!("imports     {} file edges, {} external packages", m.stats.file_edges, m.externals.len());
            println!("calls       {} resolved edges ({} unresolved/external, {} ambiguous skipped)", m.stats.calls, m.stats.unresolved_calls, m.stats.ambiguous_calls);
            println!("entries     {}", m.entries.iter().take(8).map(|e| { let f = &m.funcs[e.func]; format!("{}:{} {}", m.files[f.file].path, f.line, f.qual) }).collect::<Vec<_>>().join(" | "));
            println!("time        {ms} ms (parse {} ms)", m.stats.parse_ms);
            if let Some(b) = peak_memory_bytes() { println!("peak memory {:.1} MB", b as f64 / 1048576.0); }
        }
        Some("mcp") => {
            let dir = args.get(1).filter(|a| !a.starts_with("--")).map(PathBuf::from);
            std::process::exit(mcp::run(dir.as_deref(), max_files));
        }
        Some(cmd @ ("overview" | "structure" | "inheritance" | "callgraph" | "deps" | "changes" | "diff" | "symbol" | "blame" | "traces")) => {
            std::process::exit(query(cmd, &args[1..], max_files));
        }
        Some("trace") => {
            // PowerShell drops a bare `--`, so the separator is optional
            let mut i = 1;
            let mut repo = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            while i < args.len() {
                match args[i].as_str() {
                    "--" => { i += 1; break; }
                    "--repo" => { if let Some(r) = args.get(i + 1) { repo = PathBuf::from(r); } i += 2; }
                    _ => break,
                }
            }
            std::process::exit(trace::run(&repo, &args[i.min(args.len())..]));
        }
        _ => {
            let mut port = 8765u16;
            let mut browser = true;
            let mut folder = None;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--port" => { port = args.get(i + 1).and_then(|p| p.parse().ok()).unwrap_or(port); i += 1; }
                    "--no-browser" => browser = false,
                    a if !a.starts_with("--") => folder = Some(PathBuf::from(a)),
                    a => { eprintln!("unknown option {a}\n\n{HELP}"); std::process::exit(2); }
                }
                i += 1;
            }
            std::process::exit(server::App::start(folder, port, browser, max_files));
        }
    }
}

/// JSON query subcommands (same results as the MCP tools and the HTTP API).
fn query(cmd: &str, rest: &[String], max_files: usize) -> i32 {
    let mut pos: Vec<&str> = vec![];
    let mut opts: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    let mut compact = false;
    let mut i = 0;
    while i < rest.len() {
        let a = rest[i].as_str();
        if a == "--json" { compact = true; }
        else if let Some(k) = a.strip_prefix("--") { match rest.get(i + 1) { Some(v) => { opts.insert(k, v.as_str()); i += 1; } None => { eprintln!("--{k} needs a value"); return 2; } } }
        else { pos.push(a); }
        i += 1;
    }
    let need = match cmd { "callgraph" | "diff" | "symbol" | "blame" => 2, _ => 1 };
    if pos.len() < need { eprintln!("usage: see changeviewer --help ({cmd} needs {})", if need == 2 { "FOLDER and one more argument" } else { "FOLDER" }); return 2; }
    let root = PathBuf::from(pos[0]);
    if !root.is_dir() { eprintln!("not a folder: {}", pos[0]); return 2; }
    let mut args = serde_json::Map::new();
    args.insert("path".into(), serde_json::json!(trace::canonical(&root).to_string_lossy()));
    for (k, v) in &opts { args.insert((*k).into(), v.parse::<u64>().map(|n| serde_json::json!(n)).unwrap_or(serde_json::json!(v))); }
    let tool = match cmd {
        "overview" => "get_overview", "structure" => "get_structure", "inheritance" => "get_inheritance", "deps" => "get_dependencies", "changes" => "get_changes", "traces" => "get_runtime_trace",
        "callgraph" => { args.insert("symbol".into(), serde_json::json!(pos[1])); "get_call_graph" }
        "diff" => { args.insert("file".into(), serde_json::json!(pos[1])); "get_diff" }
        "symbol" => { args.insert("query".into(), serde_json::json!(pos[1])); "find_symbol" }
        "blame" => { args.insert("file".into(), serde_json::json!(pos[1])); "get_line_provenance" }
        _ => unreachable!(),
    };
    let mut srv = mcp::Server::new(None, max_files);
    match srv.call(tool, &serde_json::Value::Object(args)) {
        Ok(v) => { println!("{}", if compact { serde_json::to_string(&v) } else { serde_json::to_string_pretty(&v) }.unwrap_or_default()); 0 }
        Err(e) => { eprintln!("{}", serde_json::json!({"error": e})); if e.contains("not found") { 3 } else { 1 } }
    }
}
