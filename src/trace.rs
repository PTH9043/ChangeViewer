//! Runtime tracing through launch wrappers only (no injection, no hooking of other processes):
//! Python: sys.monitoring / sys.setprofile wrapper script. Node.js: the built-in `--cpu-prof` profiler.
use serde::{Deserialize, Serialize};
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
        // one .cpuprofile per Node process (child processes and workers write their own): merge them all
        let mut acc = CpuAcc::default();
        let mut n_prof = 0;
        if let Ok(rd) = std::fs::read_dir(&prof_dir) {
            let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|x| x == "cpuprofile").unwrap_or(false)).collect();
            paths.sort();
            for p in paths {
                let tc = std::time::Instant::now();
                let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                let parsed = std::fs::read(&p).ok().and_then(|b| serde_json::from_slice::<CpuProfile>(&b).ok());
                if let Some(prof) = parsed { acc.add(&prof, &repo); n_prof += 1; }
                if std::env::var_os("CV_PROFILE").is_some() { eprintln!("[profile] cpuprofile {size} bytes -> converted in {}ms", tc.elapsed().as_millis()); }
            }
        }
        let converted = n_prof > 0 && std::fs::write(&out, serde_json::to_string(&acc.finish(&rest.join(" "), started, n_prof)).unwrap_or_default()).is_ok();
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

/// Typed view of a V8 `.cpuprofile`; `samples`/`timeDeltas` (the largest arrays) are skipped without being materialised.
#[derive(Deserialize)]
struct CpuProfile {
    #[serde(default)] nodes: Vec<CpuNode>,
    #[serde(default, rename = "startTime")] start_time: f64,
    #[serde(default, rename = "endTime")] end_time: f64,
}
#[derive(Deserialize)]
struct CpuNode {
    id: u64,
    #[serde(rename = "callFrame")] call_frame: CallFrame,
    #[serde(default, rename = "hitCount")] hit_count: u64,
    #[serde(default)] children: Vec<u64>,
}
#[derive(Deserialize)]
struct CallFrame {
    #[serde(default, rename = "functionName")] function_name: String,
    #[serde(default)] url: String,
    #[serde(default = "minus_one", rename = "lineNumber")] line_number: i64,
}
fn minus_one() -> i64 { -1 }

#[derive(Serialize, Hash, PartialEq, Eq, Clone)]
struct TraceFn { file: String, name: String, line: u64 }

/// Accumulates caller->callee counts (nearest in-repository ancestor) over one or more CPU profiles.
#[derive(Default)]
struct CpuAcc { edges: HashMap<(TraceFn, TraceFn), u64>, funcs: HashMap<TraceFn, u64>, duration_us: f64 }

impl CpuAcc {
    fn add(&mut self, v: &CpuProfile, root: &Path) {
        self.duration_us += (v.end_time - v.start_time).max(0.0);
        // url -> repo-relative path, computed once per distinct script
        let mut rel: HashMap<&str, Option<String>> = HashMap::new();
        let mut idx: HashMap<u64, usize> = HashMap::with_capacity(v.nodes.len());
        for (i, n) in v.nodes.iter().enumerate() { idx.insert(n.id, i); }
        let keys: Vec<Option<TraceFn>> = v.nodes.iter().map(|n| {
            let cf = &n.call_frame;
            let file = rel.entry(cf.url.as_str()).or_insert_with(|| if cf.url.is_empty() { None } else { url_to_rel(&cf.url, root) }).clone()?;
            let name = if cf.function_name.is_empty() { "(anonymous)".to_string() } else { cf.function_name.clone() };
            Some(TraceFn { file, name, line: (cf.line_number + 1).max(0) as u64 })
        }).collect();
        let mut parent: Vec<Option<usize>> = vec![None; v.nodes.len()];
        for (i, n) in v.nodes.iter().enumerate() { for c in &n.children { if let Some(&ci) = idx.get(c) { parent[ci] = Some(i); } } }
        for (i, n) in v.nodes.iter().enumerate() {
            let Some(k) = &keys[i] else { continue };
            let hits = n.hit_count.max(1);
            *self.funcs.entry(k.clone()).or_default() += hits;
            // nearest ancestor inside the repository
            let mut cur = parent[i];
            let mut hops = 0;
            while let Some(p) = cur {
                if hops > 200 { break; }
                if let Some(pk) = &keys[p] {
                    if pk != k { *self.edges.entry((pk.clone(), k.clone())).or_default() += hits; }
                    break;
                }
                cur = parent[p];
                hops += 1;
            }
        }
    }
    fn finish(self, command: &str, started: u128, profiles: usize) -> Value {
        json!({
            "kind": "node", "mode": "--cpu-prof (sampling)", "command": command, "started": started as u64,
            "duration_ms": (self.duration_us / 1000.0) as u64, "profiles": profiles,
            "edges": self.edges.into_iter().map(|((a, b), c)| json!({"caller": a, "callee": b, "count": c})).collect::<Vec<_>>(),
            "functions": self.funcs.into_iter().map(|(f, c)| json!({"file": f.file, "name": f.name, "line": f.line, "count": c})).collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod cpuprofile_tests {
    use super::*;
    #[test]
    fn nearest_repo_ancestor_and_merge() {
        let root = std::env::temp_dir().join(format!("cv-cpu-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let url = |f: &str| format!("file://{}/{f}", root.display());
        let prof = |a: &str| serde_json::from_value::<CpuProfile>(json!({"startTime": 0, "endTime": 2000, "samples": [1,2,3], "timeDeltas": [1,1,1], "nodes": [
            {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2]},
            {"id": 2, "callFrame": {"functionName": a, "url": url("a.js"), "lineNumber": 0}, "hitCount": 2, "children": [3]},
            {"id": 3, "callFrame": {"functionName": "inner", "url": "node:internal/x", "lineNumber": 4}, "children": [4]},
            {"id": 4, "callFrame": {"functionName": "b", "url": url("b.js"), "lineNumber": 9}, "hitCount": 5}
        ]})).unwrap();
        let mut acc = CpuAcc::default();
        acc.add(&prof("a"), &root);
        acc.add(&prof("a"), &root);
        let v = acc.finish("node a.js", 0, 2);
        let _ = std::fs::remove_dir_all(&root);
        let e = v["edges"].as_array().unwrap();
        assert_eq!(e.len(), 1, "{v}");
        assert_eq!(e[0]["caller"]["name"], "a"); assert_eq!(e[0]["callee"]["name"], "b"); assert_eq!(e[0]["callee"]["line"], 10);
        assert_eq!(e[0]["count"], 10, "merged over both profiles");
        assert_eq!(v["duration_ms"], 4);
    }
    /// `CV_BENCH_PROF=file.cpuprofile cargo test --release bench_cpuprofile -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_cpuprofile() {
        let p = std::env::var("CV_BENCH_PROF").expect("CV_BENCH_PROF");
        let t = std::time::Instant::now();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let dyn_ms = t.elapsed().as_secs_f64() * 1e3;
        let t = std::time::Instant::now();
        let prof: CpuProfile = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
        let mut acc = CpuAcc::default(); acc.add(&prof, Path::new("/tmp/tracebig"));
        let out = acc.finish("x", 0, 1);
        let typed_ms = t.elapsed().as_secs_f64() * 1e3;
        println!("BENCH nodes={} dynamic Value parse only={dyn_ms:.1}ms typed parse+convert={typed_ms:.1}ms edges={}", v["nodes"].as_array().map(|a| a.len()).unwrap_or(0), out["edges"].as_array().unwrap().len());
    }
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

/// Map a recorded function (file, name, line) onto a function index of the scan model.
pub fn finder(m: &crate::scan::Model) -> impl Fn(&Value) -> Option<usize> + '_ {
    let file_idx: HashMap<&str, usize> = m.files.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let mut by_file: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, f) in m.funcs.iter().enumerate() { by_file.entry(f.file).or_default().push(i); }
    move |f: &Value| -> Option<usize> {
        let fi = *file_idx.get(f["file"].as_str()?)?;
        let cands = by_file.get(&fi)?;
        let name = f["name"].as_str().unwrap_or("");
        let line = f["line"].as_u64().unwrap_or(0) as i64;
        if name == "<module>" || ((name == "(anonymous)" || name.is_empty()) && line <= 1) {
            return cands.iter().copied().find(|&i| m.funcs[i].kind == "module");
        }
        let short = name.rsplit('.').next().unwrap_or(name);
        let named: Vec<usize> = cands.iter().copied().filter(|&i| m.funcs[i].name == short && m.funcs[i].kind != "module").collect();
        let pool: Vec<usize> = if named.is_empty() { cands.iter().copied().filter(|&i| m.funcs[i].kind != "module").collect() } else { named };
        let best = pool.into_iter().min_by_key(|&i| (m.funcs[i].line as i64 - line).abs())?;
        if (m.funcs[best].line as i64 - line).abs() <= if m.funcs[best].name == short { 400 } else { 3 } { Some(best) } else { None }
    }
}

/// Runtime evidence from every recorded trace of this folder (newest 20): observed caller->callee pairs with counts,
/// and the set of functions that ran at all (a static guess from a function that ran but never made that call is dropped).
#[derive(Default)]
pub struct Evidence { pub edges: HashMap<(usize, usize), u64>, pub ran: std::collections::HashSet<usize>, pub traces: usize }

pub fn evidence(root: &Path, m: &crate::scan::Model) -> Evidence {
    let mut ev = Evidence::default();
    let find = finder(m);
    for meta in list(root).into_iter().take(20) {
        let Some(t) = load(root, meta["id"].as_str().unwrap_or("")) else { continue };
        ev.traces += 1;
        for e in t["edges"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            if let (Some(a), Some(b)) = (find(&e["caller"]), find(&e["callee"])) {
                *ev.edges.entry((a, b)).or_default() += e["count"].as_u64().unwrap_or(1);
                ev.ran.insert(a); ev.ran.insert(b);
            }
        }
        for f in t["functions"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) { if let Some(i) = find(f) { ev.ran.insert(i); } }
    }
    ev
}
