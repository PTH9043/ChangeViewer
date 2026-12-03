//! Local web server: 127.0.0.1 only, per-run token, UI assets embedded in the binary.
use crate::{git, scan, trace};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tiny_http::{Header, Method, Request, Response, Server};

const INDEX: &str = include_str!("../ui/index.html");
const APP_JS: &str = include_str!("../ui/app.js");
const APP_CSS: &str = include_str!("../ui/app.css");
const HLJS: &str = include_str!("../ui/hljs.min.js");
const HLJS_CSS: &str = include_str!("../ui/hljs.css");
const FAVICON: &str = include_str!("../ui/favicon.svg");

#[derive(Default)]
struct State {
    root: Option<PathBuf>,
    model: Option<Arc<scan::Model>>,
    model_json: Option<Arc<String>>,
    scanning: bool,
    error: Option<String>,
    generation: u64,
}

pub struct App { token: String, port: u16, state: Mutex<State>, max_files: usize }

fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut s = String::new();
    for i in 0..2u64 {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        s.push_str(&format!("{:016x}", h.finish()));
    }
    s
}

fn header(k: &str, v: &str) -> Header { Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap() }

fn send(req: Request, status: u16, ctype: &str, body: String) {
    let resp = Response::from_string(body).with_status_code(status)
        .with_header(header("Content-Type", ctype))
        .with_header(header("Cache-Control", "no-store"))
        .with_header(header("X-Content-Type-Options", "nosniff"))
        .with_header(header("Referrer-Policy", "no-referrer"));
    let _ = req.respond(resp);
}

fn send_json(req: Request, status: u16, v: &Value) { send(req, status, "application/json; charset=utf-8", v.to_string()) }
fn err(req: Request, status: u16, msg: &str) { send_json(req, status, &json!({"error": msg})) }

fn query(url: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    if let Some((_, q)) = url.split_once('?') {
        for kv in q.split('&') {
            let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
            m.insert(decode(k), decode(v));
        }
    }
    m
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if i + 2 < b.len() => {
                match std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or(()) { Ok(v) => { out.push(v); i += 3; } Err(_) => { out.push(b'%'); i += 1; } }
            }
            c => { out.push(c); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn recent_path() -> PathBuf { trace::data_dir().join("recent.json") }

fn load_recent() -> Vec<String> {
    std::fs::read_to_string(recent_path()).ok().and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok()).unwrap_or_default()
        .into_iter().filter(|p| Path::new(p).is_dir()).collect()
}

fn save_recent(path: &str) {
    let mut r = load_recent();
    r.retain(|p| !p.eq_ignore_ascii_case(path));
    r.insert(0, path.to_string());
    r.truncate(12);
    let _ = std::fs::create_dir_all(trace::data_dir());
    let _ = std::fs::write(recent_path(), serde_json::to_string_pretty(&r).unwrap_or_default());
}

impl App {
    pub fn start(initial: Option<PathBuf>, port: u16, open_browser: bool, max_files: usize) -> i32 {
        let mut server = None;
        let mut bound = port;
        for p in port..port.saturating_add(30) {
            if let Ok(s) = Server::http(("127.0.0.1", p)) { server = Some(s); bound = p; break; }
        }
        let Some(server) = server else { eprintln!("Could not open a local port near {port}."); return 1 };
        let app = Arc::new(App { token: token(), port: bound, state: Mutex::new(State::default()), max_files });
        let url = format!("http://127.0.0.1:{bound}/");
        println!("ChangeViewer {}  ->  {url}", env!("CARGO_PKG_VERSION"));
        println!("Runs only on this computer (127.0.0.1). Close this window or press Ctrl+C to quit.");
        if let Some(p) = initial {
            match app.open(&p) { Ok(_) => {}, Err(e) => eprintln!("{e}") }
        }
        if open_browser && webbrowser::open(&url).is_err() { println!("Open {url} in your browser."); }
        for req in server.incoming_requests() {
            let app = app.clone();
            std::thread::spawn(move || app.handle(req));
        }
        0
    }

    fn open(self: &Arc<Self>, path: &Path) -> Result<String, String> {
        let p = path.to_string_lossy().trim().trim_matches('"').to_string();
        if p.is_empty() { return Err("Enter a folder path.".into()); }
        let pb = PathBuf::from(&p);
        if !pb.is_dir() { return Err(format!("Folder not found: {p}")); }
        let canon = trace::canonical(&pb);
        let generation_id = {
            let mut st = self.state.lock().unwrap();
            st.root = Some(canon.clone());
            st.model = None;
            st.model_json = None;
            st.error = None;
            st.scanning = true;
            st.generation += 1;
            st.generation
        };
        save_recent(&canon.to_string_lossy());
        let app = self.clone();
        let root = canon.clone();
        std::thread::spawn(move || {
            let model = scan::scan(&root, app.max_files);
            let js = serde_json::to_string(&model).unwrap_or_else(|_| "{}".into());
            let mut st = app.state.lock().unwrap();
            if st.generation == generation_id {
                st.model = Some(Arc::new(model));
                st.model_json = Some(Arc::new(js));
                st.scanning = false;
            }
        });
        Ok(canon.to_string_lossy().to_string())
    }

    fn snapshot(&self) -> (Option<PathBuf>, Option<Arc<scan::Model>>) {
        let st = self.state.lock().unwrap();
        (st.root.clone(), st.model.clone())
    }

    fn handle(self: Arc<Self>, mut req: Request) {
        let url = req.url().to_string();
        let path = url.split('?').next().unwrap_or("").to_string();
        // DNS-rebinding guard: only our own host names
        let host_ok = req.headers().iter().find(|h| h.field.equiv("Host")).map(|h| {
            let v = h.value.as_str();
            v == format!("127.0.0.1:{}", self.port) || v == format!("localhost:{}", self.port)
        }).unwrap_or(false);
        if !host_ok { return err(req, 403, "bad host"); }
        if !path.starts_with("/api/") {
            return match path.as_str() {
                "/" | "/index.html" => send(req, 200, "text/html; charset=utf-8", INDEX.replace("{{TOKEN}}", &self.token)),
                "/assets/app.js" => send(req, 200, "text/javascript; charset=utf-8", APP_JS.to_string()),
                "/assets/app.css" => send(req, 200, "text/css; charset=utf-8", APP_CSS.to_string()),
                "/assets/hljs.min.js" => send(req, 200, "text/javascript; charset=utf-8", HLJS.to_string()),
                "/assets/hljs.css" => send(req, 200, "text/css; charset=utf-8", HLJS_CSS.to_string()),
                "/favicon.svg" | "/favicon.ico" => send(req, 200, "image/svg+xml", FAVICON.to_string()),
                _ => err(req, 404, "not found"),
            };
        }
        let tok_ok = req.headers().iter().any(|h| h.field.equiv("X-CV-Token") && h.value.as_str() == self.token);
        if !tok_ok { return err(req, 401, "missing token"); }
        let q = query(&url);
        let body: Value = if *req.method() == Method::Post {
            let mut s = String::new();
            let _ = req.as_reader().take(4 * 1024 * 1024).read_to_string(&mut s);
            serde_json::from_str(&s).unwrap_or(Value::Null)
        } else { Value::Null };
        let (root, model) = self.snapshot();
        match path.as_str() {
            "/api/state" => {
                let st = self.state.lock().unwrap();
                let v = json!({"version": env!("CARGO_PKG_VERSION"), "root": st.root.as_ref().map(|p| p.to_string_lossy().to_string()),
                    "scanning": st.scanning, "error": st.error, "recent": load_recent(), "generation": st.generation,
                    "parser": "tree-sitter (built-in)", "platform": std::env::consts::OS});
                drop(st);
                send_json(req, 200, &v)
            }
            "/api/open" => match self.open(Path::new(body["path"].as_str().unwrap_or(""))) {
                Ok(p) => send_json(req, 200, &json!({"root": p})),
                Err(e) => err(req, 400, &e),
            },
            "/api/rescan" => match root { Some(r) => { let _ = self.open(&r); send_json(req, 200, &json!({"ok": true})) } None => err(req, 400, "no folder open") },
            "/api/model" => {
                let js = self.state.lock().unwrap().model_json.clone();
                match js { Some(j) => send(req, 200, "application/json; charset=utf-8", (*j).clone()), None => err(req, 409, "scan not ready") }
            }
            "/api/ls" => send_json(req, 200, &list_dir(q.get("path").map(|s| s.as_str()).unwrap_or(""))),
            "/api/file" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                match read_inside(&r, q.get("path").map(|s| s.as_str()).unwrap_or("")) {
                    Some(t) => send_json(req, 200, &json!({"text": t})),
                    None => err(req, 404, "file not readable"),
                }
            }
            "/api/git/status" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return send_json(req, 200, &json!({"available": false})) };
                let files = repo.status();
                let changed = repo.changed_lines(&r, &files);
                let funcs = model.map(|m| changed_functions(&m, &changed, &files)).unwrap_or_default();
                send_json(req, 200, &json!({"available": true, "branch": repo.branch(), "head": repo.head(), "files": files, "changed_funcs": funcs}))
            }
            "/api/git/diff" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return err(req, 404, "not a git repository") };
                let p = q.get("path").cloned().unwrap_or_default();
                if p.contains("..") { return err(req, 400, "bad path"); }
                let d = match q.get("commit").filter(|c| !c.is_empty()) { Some(c) => repo.diff_commit(c, &p), None => Some(repo.diff_worktree(&r, &p)) };
                match d { Some(d) => send_json(req, 200, &serde_json::to_value(d).unwrap()), None => err(req, 404, "commit not found") }
            }
            "/api/git/log" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return send_json(req, 200, &json!({"available": false, "commits": []})) };
                let limit = q.get("limit").and_then(|l| l.parse().ok()).unwrap_or(200usize).min(2000);
                send_json(req, 200, &json!({"available": true, "commits": repo.log(limit)}))
            }
            "/api/git/commit" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return err(req, 404, "not a git repository") };
                send_json(req, 200, &json!({"files": repo.commit_files(q.get("id").map(|s| s.as_str()).unwrap_or(""))}))
            }
            "/api/layout" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let path = trace::layout_path(&r);
                if body.is_null() {
                    let v: Value = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({"layouts": {}}));
                    send_json(req, 200, &v)
                } else {
                    if !body["layouts"].is_object() { return err(req, 400, "layouts must be an object"); }
                    if let Some(d) = path.parent() { let _ = std::fs::create_dir_all(d); }
                    let tmp = path.with_extension("json.tmp");
                    let ok = std::fs::write(&tmp, serde_json::to_vec(&json!({"layouts": body["layouts"]})).unwrap_or_default()).is_ok() && std::fs::rename(&tmp, &path).is_ok();
                    if ok { send_json(req, 200, &json!({"ok": true})) } else { err(req, 500, "could not save layout") }
                }
            }
            "/api/traces" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                send_json(req, 200, &json!({"traces": trace::list(&r), "dir": trace::traces_dir(&r).to_string_lossy()}))
            }
            "/api/trace" => {
                let (Some(r), Some(m)) = (root, model) else { return err(req, 409, "scan not ready") };
                match trace::load(&r, q.get("id").map(|s| s.as_str()).unwrap_or("")) {
                    Some(t) => send_json(req, 200, &map_trace(&m, &t)),
                    None => err(req, 404, "trace not found"),
                }
            }
            _ => err(req, 404, "unknown api"),
        }
    }
}

fn read_inside(root: &Path, rel: &str) -> Option<String> {
    if rel.is_empty() { return None; }
    let p = trace::canonical(&root.join(rel));
    if !p.starts_with(root) { return None; }
    let meta = std::fs::metadata(&p).ok()?;
    if meta.len() > 2 * 1024 * 1024 { return Some("(file too large to preview)".into()); }
    let b = std::fs::read(&p).ok()?;
    Some(String::from_utf8_lossy(&b).to_string())
}

fn list_dir(path: &str) -> Value {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if path.trim().is_empty() {
        let mut roots = vec![];
        if cfg!(windows) {
            for c in b'A'..=b'Z' {
                let d = format!("{}:\\", c as char);
                if Path::new(&d).exists() { roots.push(json!({"name": d.clone(), "path": d, "repo": false})); }
            }
        } else { roots.push(json!({"name": "/", "path": "/", "repo": false})); }
        if !home.is_empty() {
            for sub in ["", "Desktop", "Documents", "source/repos", "projects", "src", "work", "dev"] {
                let p = if sub.is_empty() { PathBuf::from(&home) } else { Path::new(&home).join(sub) };
                if p.is_dir() {
                    let name = if sub.is_empty() { "Home".to_string() } else { sub.to_string() };
                    roots.push(json!({"name": name, "path": p.to_string_lossy(), "repo": p.join(".git").exists()}));
                }
            }
        }
        return json!({"path": "", "parent": null, "entries": roots});
    }
    let p = PathBuf::from(path);
    let mut entries = vec![];
    if let Ok(rd) = std::fs::read_dir(&p) {
        for e in rd.flatten().take(5000) {
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() { continue; }
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name.starts_with('$') { continue; }
            let full = e.path();
            entries.push(json!({"name": name, "path": full.to_string_lossy(), "repo": full.join(".git").exists()}));
        }
    } else {
        return json!({"path": path, "parent": p.parent().map(|x| x.to_string_lossy().to_string()), "entries": [], "error": "Cannot read this folder."});
    }
    entries.sort_by(|a, b| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()));
    let code = std::fs::read_dir(&p).map(|rd| rd.flatten().any(|e| scan::lang_of(&e.file_name().to_string_lossy()).is_some())).unwrap_or(false);
    json!({"path": p.to_string_lossy(), "parent": p.parent().map(|x| x.to_string_lossy().to_string()), "entries": entries,
        "repo": p.join(".git").exists(), "has_code": code})
}

fn changed_functions(m: &scan::Model, changed: &std::collections::BTreeMap<String, Vec<u32>>, files: &[git::FileStatus]) -> Vec<usize> {
    let file_idx: HashMap<&str, usize> = m.files.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let mut by_file: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, f) in m.funcs.iter().enumerate() { if f.kind != "module" { by_file.entry(f.file).or_default().push(i); } }
    let mut out = std::collections::BTreeSet::new();
    for st in files {
        let Some(&fi) = file_idx.get(st.path.as_str()) else { continue };
        let Some(fs) = by_file.get(&fi) else { continue };
        if st.status == "untracked" || st.status == "added" { out.extend(fs.iter().copied()); continue; }
        for &l in changed.get(&st.path).map(|v| v.as_slice()).unwrap_or(&[]) {
            if let Some(&best) = fs.iter().filter(|&&i| m.funcs[i].line <= l && l <= m.funcs[i].end).min_by_key(|&&i| m.funcs[i].end - m.funcs[i].line) {
                out.insert(best);
            }
        }
    }
    out.into_iter().collect()
}

fn map_trace(m: &scan::Model, t: &Value) -> Value {
    let file_idx: HashMap<&str, usize> = m.files.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let mut by_file: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, f) in m.funcs.iter().enumerate() { by_file.entry(f.file).or_default().push(i); }
    let find = |f: &Value| -> Option<usize> {
        let fi = *file_idx.get(f["file"].as_str()?)?;
        let cands = by_file.get(&fi)?;
        let name = f["name"].as_str().unwrap_or("");
        let line = f["line"].as_u64().unwrap_or(0) as i64;
        if name == "<module>" || ((name == "(anonymous)" || name.is_empty()) && line <= 1) {
            return cands.iter().copied().find(|&i| m.funcs[i].kind == "module");
        }
        let short = name.rsplit('.').next().unwrap_or(name);
        let named: Vec<usize> = cands.iter().copied().filter(|&i| m.funcs[i].name == short && m.funcs[i].kind != "module").collect();
        let pool = if named.is_empty() { cands.iter().copied().filter(|&i| m.funcs[i].kind != "module").collect() } else { named };
        let best = pool.into_iter().min_by_key(|&i| (m.funcs[i].line as i64 - line).abs())?;
        if (m.funcs[best].line as i64 - line).abs() <= if m.funcs[best].name == short { 400 } else { 3 } { Some(best) } else { None }
    };
    let empty = vec![];
    let edges: Vec<Value> = t["edges"].as_array().unwrap_or(&empty).iter().map(|e| json!({
        "from": find(&e["caller"]), "to": find(&e["callee"]), "count": e["count"], "caller": e["caller"], "callee": e["callee"]})).collect();
    let funcs: Vec<Value> = t["functions"].as_array().unwrap_or(&empty).iter().map(|f| json!({"func": find(f), "count": f["count"], "raw": f})).collect();
    json!({"kind": t["kind"], "mode": t["mode"], "command": t["command"], "started": t["started"], "duration_ms": t["duration_ms"], "edges": edges, "functions": funcs})
}
