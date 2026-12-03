//! Runtime tracing through launch wrappers only (no injection, no hooking of other processes):
//! Python: sys.monitoring / sys.setprofile wrapper script. Node.js: the built-in `--cpu-prof` profiler.
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const PY_WRAPPER: &str = include_str!("trace_py.py");

pub fn data_dir() -> PathBuf {
    if let Ok(h) = std::env::var("CV_HOME") { if !h.trim().is_empty() { return PathBuf::from(h); } }
    if cfg!(windows) {
        if let Ok(l) = std::env::var("LOCALAPPDATA") { return PathBuf::from(l).join("ChangeViewer"); }
    }
    if let Ok(x) = std::env::var("XDG_DATA_HOME") { return PathBuf::from(x).join("changeviewer"); }
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".local/share/changeviewer")
}

fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() { h ^= b as u64; h = h.wrapping_mul(0x100000001b3); }
    h
}

pub fn canonical(p: &Path) -> PathBuf {
    let c = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let s = c.to_string_lossy().to_string();
    match s.strip_prefix(r"\\?\") { Some(r) if !r.starts_with("UNC") => PathBuf::from(r), _ => c }
}

pub fn traces_dir(root: &Path) -> PathBuf {
    let c = canonical(root);
    let key = c.to_string_lossy().to_lowercase();
    let name: String = c.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        .chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' { ch } else { '_' }).take(40).collect();
    data_dir().join("traces").join(format!("{}-{:012x}", name, fnv(&key) & 0xffff_ffff_ffff))
}

/// Per-repository graph layout (node positions, line bends). Kept in the app data folder, never in the repository.
pub fn layout_path(root: &Path) -> PathBuf {
    let t = traces_dir(root);
    data_dir().join("layouts").join(format!("{}.json", t.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()))
}

fn now_ms() -> u128 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) }

/// `changeviewer trace [--repo DIR] -- <python|node> args...`
pub fn run(repo: &Path, cmd: &[String]) -> i32 {
    if cmd.is_empty() { eprintln!("usage: changeviewer trace [--repo DIR] -- python app.py | node app.js"); return 2; }
    let repo = canonical(repo);
    let dir = traces_dir(&repo);
    if let Err(e) = std::fs::create_dir_all(&dir) { eprintln!("cannot create {}: {e}", dir.display()); return 2; }
    let exe = Path::new(&cmd[0]).file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
    let first = cmd[0].to_lowercase();
    let (kind, program, rest): (&str, String, Vec<String>) = if exe.starts_with("python") || exe == "py" {
        ("python", cmd[0].clone(), cmd[1..].to_vec())
    } else if exe == "node" {
        ("node", cmd[0].clone(), cmd[1..].to_vec())
    } else if first.ends_with(".py") {
        ("python", if cfg!(windows) { "python".into() } else { "python3".into() }, cmd.to_vec())
    } else if first.ends_with(".js") || first.ends_with(".mjs") || first.ends_with(".cjs") {
        ("node", "node".into(), cmd.to_vec())
    } else {
        eprintln!("trace supports Python and Node.js programs for now (got `{}`). See README roadmap.", cmd[0]);
        return 2;
    };
    let stamp = now_ms();
    let out = dir.join(format!("trace-{stamp}-{kind}.json"));
    println!("ChangeViewer trace: {kind} in {}", repo.display());
    let status = if kind == "python" {
        let wrapper = data_dir().join("cv_trace.py");
        if std::fs::read_to_string(&wrapper).ok().as_deref() != Some(PY_WRAPPER) {
            if let Err(e) = std::fs::write(&wrapper, PY_WRAPPER) { eprintln!("cannot write {}: {e}", wrapper.display()); return 2; }
        }
        Command::new(&program).arg(&wrapper).arg(&out).arg(&repo).arg("--").args(&rest).current_dir(std::env::current_dir().unwrap_or(repo.clone())).status()
    } else {
        let prof_dir = dir.join(format!("cpuprof-{stamp}"));
        let _ = std::fs::create_dir_all(&prof_dir);
        let st = Command::new(&program).arg("--cpu-prof").arg(format!("--cpu-prof-dir={}", prof_dir.display())).args(&rest).status();
        let started = stamp;
        let mut converted = false;
        if let Ok(rd) = std::fs::read_dir(&prof_dir) {
            for e in rd.flatten() {
                if e.path().extension().map(|x| x == "cpuprofile").unwrap_or(false) {
                    if let Some(v) = std::fs::read_to_string(e.path()).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
                        let data = convert_cpuprofile(&v, &repo, &rest.join(" "), started);
                        converted = std::fs::write(&out, serde_json::to_string(&data).unwrap_or_default()).is_ok();
                    }
                }
            }
        }
        let _ = std::fs::remove_dir_all(&prof_dir);
        if !converted && st.is_ok() { eprintln!("no CPU profile was written (did the program exit normally?)"); }
        st
    };
    match status {
        Ok(s) => {
            if out.exists() { println!("trace saved: {}\nOpen the repository in ChangeViewer and see the Runtime tab.", out.display()); }
            s.code().unwrap_or(1)
        }
        Err(e) => { eprintln!("could not start `{program}`: {e}"); 127 }
    }
}

fn url_to_rel(url: &str, root: &Path) -> Option<String> {
    let path = url.strip_prefix("file://")?;
    let path = if cfg!(windows) { path.trim_start_matches('/') } else { path };
    let mut decoded = String::new();
    let bytes = path.as_bytes();
    let mut i = 0;
    let mut buf = vec![];
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&path[i + 1..i + 3], 16) { buf.push(b); i += 3; continue; }
        }
        buf.push(bytes[i]); i += 1;
    }
    decoded.push_str(&String::from_utf8_lossy(&buf));
    let p = PathBuf::from(decoded.replace('/', std::path::MAIN_SEPARATOR_STR));
    let root_s = root.to_string_lossy().to_lowercase();
    let p_s = p.to_string_lossy().to_string();
    if cfg!(windows) {
        if !p_s.to_lowercase().starts_with(&root_s) { return None; }
        Some(p_s[root_s.len()..].trim_start_matches(['\\', '/']).replace('\\', "/"))
    } else {
        p.strip_prefix(root).ok().map(|r| r.to_string_lossy().to_string())
    }
}

fn convert_cpuprofile(v: &Value, root: &Path, command: &str, started: u128) -> Value {
    let empty = vec![];
    let nodes = v.get("nodes").and_then(|n| n.as_array()).unwrap_or(&empty);
    struct N { file: Option<String>, name: String, line: u64, hits: u64, children: Vec<u64> }
    let mut map: HashMap<u64, N> = HashMap::new();
    for n in nodes {
        let id = n["id"].as_u64().unwrap_or(0);
        let cf = &n["callFrame"];
        let file = cf["url"].as_str().and_then(|u| url_to_rel(u, root));
        let name = cf["functionName"].as_str().unwrap_or("").to_string();
        let line = cf["lineNumber"].as_i64().unwrap_or(-1) + 1;
        let children = n["children"].as_array().map(|c| c.iter().filter_map(|x| x.as_u64()).collect()).unwrap_or_default();
        map.insert(id, N { file, name: if name.is_empty() { "(anonymous)".into() } else { name }, line: line.max(0) as u64, hits: n["hitCount"].as_u64().unwrap_or(0), children });
    }
    let mut parent: HashMap<u64, u64> = HashMap::new();
    for (id, n) in &map { for c in &n.children { parent.insert(*c, *id); } }
    #[derive(Serialize, Hash, PartialEq, Eq, Clone)]
    struct F { file: String, name: String, line: u64 }
    let key = |n: &N| F { file: n.file.clone().unwrap_or_default(), name: n.name.clone(), line: n.line };
    let mut edges: HashMap<(F, F), u64> = HashMap::new();
    let mut funcs: HashMap<F, u64> = HashMap::new();
    for (id, n) in &map {
        if n.file.is_none() { continue; }
        *funcs.entry(key(n)).or_default() += n.hits.max(1);
        // nearest ancestor inside the repository
        let mut cur = parent.get(id).copied();
        let mut hops = 0;
        while let Some(pid) = cur {
            if hops > 200 { break; }
            let pn = &map[&pid];
            if pn.file.is_some() {
                let k = (key(pn), key(n));
                if k.0 != k.1 { *edges.entry(k).or_default() += n.hits.max(1); }
                break;
            }
            cur = parent.get(&pid).copied();
            hops += 1;
        }
    }
    json!({
        "kind": "node", "mode": "--cpu-prof (sampling)", "command": command, "started": started as u64,
        "duration_ms": ((v["endTime"].as_f64().unwrap_or(0.0) - v["startTime"].as_f64().unwrap_or(0.0)) / 1000.0) as u64,
        "edges": edges.into_iter().map(|((a, b), c)| json!({"caller": a, "callee": b, "count": c})).collect::<Vec<_>>(),
        "functions": funcs.into_iter().map(|(f, c)| json!({"file": f.file, "name": f.name, "line": f.line, "count": c})).collect::<Vec<_>>(),
    })
}

pub fn list(root: &Path) -> Vec<Value> {
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(traces_dir(root)) else { return out };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("trace-") || !name.ends_with(".json") { continue; }
        let Some(v) = std::fs::read_to_string(e.path()).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) else { continue };
        out.push(json!({"id": name, "kind": v["kind"], "mode": v["mode"], "command": v["command"], "started": v["started"],
            "duration_ms": v["duration_ms"], "edges": v["edges"].as_array().map(|a| a.len()).unwrap_or(0),
            "functions": v["functions"].as_array().map(|a| a.len()).unwrap_or(0)}));
    }
    out.sort_by(|a, b| b["started"].as_u64().cmp(&a["started"].as_u64()));
    out
}

pub fn load(root: &Path, id: &str) -> Option<Value> {
    if id.contains('/') || id.contains('\\') || id.contains("..") || !id.starts_with("trace-") { return None; }
    std::fs::read_to_string(traces_dir(root).join(id)).ok().and_then(|s| serde_json::from_str(&s).ok())
}
