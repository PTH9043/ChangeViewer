//! Local web server: 127.0.0.1 only, per-run token, UI assets embedded in the binary.
use crate::{ailog, api, buildcheck, events::{Gens, HUB}, git, inherit, mcp, rules, scan, settings, stash, trace};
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
const OPENAPI: &str = include_str!("openapi.json");

struct Cached { model: Arc<scan::Model>, json: Arc<String>, inh: Arc<inherit::Inheritance> }

#[derive(Default)]
struct State {
    root: Option<PathBuf>,
    model: Option<Arc<scan::Model>>,
    model_json: Option<Arc<String>>,
    inh: Option<Arc<inherit::Inheritance>>,
    cache: Vec<(PathBuf, Cached)>,
    ai: Option<(PathBuf, Arc<Mutex<ailog::Index>>)>,
    build: Option<Arc<buildcheck::Runner>>,
    build_seq: u64,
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
        // change archive: snapshot uncommitted work a few seconds after files stop changing
        let a2 = app.clone();
        std::thread::spawn(move || {
            let mut seen = HUB.get();
            loop {
                let g = HUB.wait(seen, std::time::Duration::from_secs(3600));
                if g.tree == seen.tree { seen = g; continue; }
                // debounce: wait until 3 s pass without new file events
                let mut cur = g;
                loop { let n = HUB.wait(cur, std::time::Duration::from_secs(3)); if n.tree == cur.tree { break; } cur = n; }
                seen = HUB.get();
                if let Some(r) = a2.state.lock().unwrap().root.clone() { if stash::snapshot(&r, "auto").is_some() { HUB.bump(|g| g.stash += 1); } }
            }
        });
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
        let hit = {
            let st = self.state.lock().unwrap();
            st.cache.iter().find(|(r, _)| *r == canon).map(|(_, c)| (c.model.clone(), c.json.clone(), c.inh.clone()))
        };
        let generation_id = {
            let mut st = self.state.lock().unwrap();
            st.root = Some(canon.clone());
            st.error = None;
            st.generation += 1;
            st.ai = None;
            match &hit {
                Some((m, j, i)) => { st.model = Some(m.clone()); st.model_json = Some(j.clone()); st.inh = Some(i.clone()); st.scanning = false; }
                None => { st.model = None; st.model_json = None; st.inh = None; st.scanning = true; }
            }
            st.generation
        };
        save_recent(&canon.to_string_lossy());
        self.rewatch(&canon);
        if hit.is_some() { return Ok(canon.to_string_lossy().to_string()); }
        self.rescan_in_background(canon.clone(), generation_id);
        Ok(canon.to_string_lossy().to_string())
    }

    fn rescan_in_background(self: &Arc<Self>, root: PathBuf, generation_id: u64) {
        let app = self.clone();
        std::thread::spawn(move || {
            let model = scan::scan(&root, app.max_files);
            let inh = Arc::new(inherit::build(&model));
            let js = Arc::new(serde_json::to_string(&model).unwrap_or_else(|_| "{}".into()));
            let model = Arc::new(model);
            let mut st = app.state.lock().unwrap();
            st.cache.retain(|(r, _)| *r != root);
            st.cache.push((root.clone(), Cached { model: model.clone(), json: js.clone(), inh: inh.clone() }));
            if st.cache.len() > 4 { st.cache.remove(0); }
            if st.generation == generation_id {
                st.model = Some(model);
                st.model_json = Some(js);
                st.inh = Some(inh);
                st.scanning = false;
            }
        });
    }

    fn rewatch(&self, root: &Path) {
        let ai_dirs = if settings::load().ai_attribution { ailog::sources().into_iter().map(|(_, d)| d).collect() } else { vec![] };
        HUB.watch(root, ai_dirs);
    }

    fn ai_index(&self, root: &Path) -> Arc<Mutex<ailog::Index>> {
        let mut st = self.state.lock().unwrap();
        if let Some((r, ix)) = &st.ai { if r == root { return ix.clone(); } }
        let ix = Arc::new(Mutex::new(ailog::Index::new(root)));
        st.ai = Some((root.to_path_buf(), ix.clone()));
        ix
    }

    fn ai_edits(&self, root: &Path) -> Option<Vec<ailog::Edit>> {
        if !settings::load().ai_attribution { return None; }
        let ix = self.ai_index(root);
        let mut ix = ix.lock().unwrap();
        ix.refresh();
        Some(ix.edits())
    }

    fn snapshot(&self) -> (Option<PathBuf>, Option<Arc<scan::Model>>) {
        let st = self.state.lock().unwrap();
        (st.root.clone(), st.model.clone())
    }
    fn inh(&self) -> Option<Arc<inherit::Inheritance>> { self.state.lock().unwrap().inh.clone() }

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
                "/openapi.json" => send(req, 200, "application/json; charset=utf-8", OPENAPI.to_string()),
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
                let funcs = model.map(|m| api::changed_functions(&m, &changed, &files)).unwrap_or_default();
                send_json(req, 200, &json!({"available": true, "branch": repo.branch(), "head": repo.head(), "files": files, "changed_funcs": funcs}))
            }
            "/api/git/diff" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return err(req, 404, "not a git repository") };
                let p = q.get("path").cloned().unwrap_or_default();
                if p.contains("..") { return err(req, 400, "bad path"); }
                let d = match q.get("commit").filter(|c| !c.is_empty()) { Some(c) => repo.diff_commit(c, &p), None => Some(repo.diff_worktree(&r, &p)) };
                match d {
                    Some(d) => {
                        let mut v = serde_json::to_value(&d).unwrap();
                        if q.get("commit").map(|c| c.is_empty()).unwrap_or(true) {
                            let (rl, custom) = rules::load(&r);
                            let added: Vec<u32> = d.hunks.iter().flat_map(|h| h.lines.iter().filter(|l| l.o == '+').filter_map(|l| l.new)).collect();
                            let text = std::fs::read(r.join(&p)).map(|b| String::from_utf8_lossy(&b).to_string()).unwrap_or_default();
                            v["issues"] = json!(rules::check(&rl, &p, &text, &added));
                            v["rules"] = json!(if custom { ".changeviewer/rules.json" } else { "defaults" });
                        }
                        send_json(req, 200, &v)
                    }
                    None => err(req, 404, "commit not found"),
                }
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
            "/api/events" => {
                let n = |k: &str| q.get(k).and_then(|v| v.parse().ok()).unwrap_or(0u64);
                let seen = Gens { tree: n("tree"), ai: n("ai"), build: n("build"), stash: n("stash") };
                let g = HUB.wait(seen, std::time::Duration::from_secs(25));
                send_json(req, 200, &json!(g))
            }
            "/api/inheritance" => {
                let (Some(m), Some(inh)) = (model, self.inh()) else { return err(req, 409, "scan not ready") };
                let _ = m;
                send_json(req, 200, &json!({"nodes": inh.nodes, "edges": inh.edges, "external_bases": inh.external_bases, "ambiguous": inh.ambiguous}))
            }
            "/api/impact" => {
                let (Some(r), Some(m), Some(inh)) = (root, model, self.inh()) else { return err(req, 409, "scan not ready") };
                let depth = q.get("depth").and_then(|v| v.parse().ok()).unwrap_or(2u32).min(6);
                let Some(repo) = git::Repo::open(&r) else { return send_json(req, 200, &json!({"available": false})) };
                let files = repo.status();
                let lines = repo.changed_lines(&r, &files);
                let funcs = api::changed_functions(&m, &lines, &files);
                let imp = inherit::impact(&m, &inh, &funcs, &lines, depth);
                send_json(req, 200, &json!({"available": true, "impact": imp, "changed_lines": lines}))
            }
            "/api/provenance" => {
                let (Some(r), Some(m), Some(inh)) = (root, model, self.inh()) else { return err(req, 409, "scan not ready") };
                let edits = self.ai_edits(&r);
                match api::provenance(&api::Ctx { root: &r, m: &m, inh: &inh }, q.get("path").map(|s| s.as_str()).unwrap_or(""), edits.as_deref()) {
                    Ok(v) => send_json(req, 200, &v), Err(e) => err(req, 400, &e),
                }
            }
            "/api/ai" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let enabled = settings::load().ai_attribution;
                let sources = ailog::source_info();
                if !enabled { return send_json(req, 200, &json!({"enabled": false, "sources": sources, "edits": []})); }
                let edits = self.ai_edits(&r).unwrap_or_default();
                let list: Vec<Value> = edits.iter().rev().take(500).map(|e| json!({"tool": e.tool, "session": e.session, "time": e.time, "prompt": e.prompt, "file": e.file, "kind": e.kind, "added": e.added.len(), "removed": e.removed})).collect();
                send_json(req, 200, &json!({"enabled": true, "sources": sources, "total": edits.len(), "edits": list}))
            }
            "/api/settings" => {
                if body.is_null() { return send_json(req, 200, &json!(settings::load())); }
                let mut cur = settings::load();
                if let Some(b) = body["ai_attribution"].as_bool() { cur.ai_attribution = b; }
                if let Some(e) = body["editor"].as_str() { cur.editor = e.to_string(); }
                if let Some(e) = body["editor_command"].as_str() { cur.editor_command = e.to_string(); }
                if settings::save(&cur).is_err() { return err(req, 500, "could not save settings"); }
                if let Some(r) = &root { self.state.lock().unwrap().ai = None; self.rewatch(r); }
                send_json(req, 200, &json!(cur))
            }
            "/api/open-editor" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let rel = body["path"].as_str().unwrap_or("");
                if rel.is_empty() || rel.contains("..") { return err(req, 400, "bad path"); }
                let full = r.join(rel);
                if !full.is_file() { return err(req, 404, "file not found"); }
                let line = body["line"].as_u64().unwrap_or(1) as u32;
                let file = full.to_string_lossy().trim_start_matches(r"\\?\").to_string();
                match settings::editor_argv(&settings::load(), &file, line).and_then(|argv| settings::open_editor(&argv).map(|_| argv)) {
                    Ok(argv) => send_json(req, 200, &json!({"ok": true, "program": argv[0]})),
                    Err(e) => err(req, 500, &e),
                }
            }
            "/api/build/plan" => {
                let (Some(r), Some(m)) = (root, model) else { return err(req, 409, "scan not ready") };
                send_json(req, 200, &json!({"plans": buildcheck::plan(&r, &m), "detected": m.build.iter().map(|b| json!({"tool": b.tool, "file": b.file})).collect::<Vec<_>>()}))
            }
            "/api/build/run" => {
                let (Some(r), Some(m)) = (root, model) else { return err(req, 409, "scan not ready") };
                if body["confirm"] != json!(true) { return err(req, 400, "confirm must be true (the user has to approve running a build)"); }
                let plans = buildcheck::plan(&r, &m);
                let Some(plan) = plans.get(body["index"].as_u64().unwrap_or(0) as usize).cloned() else { return err(req, 400, "no runnable build system found"); };
                let timeout = std::time::Duration::from_secs(body["timeout_s"].as_u64().unwrap_or(600).clamp(10, 3600));
                let mut st = self.state.lock().unwrap();
                if let Some(b) = &st.build { if matches!(b.job.lock().unwrap().state.as_str(), "copying" | "running") { return err(req, 409, "a build is already running"); } }
                st.build_seq += 1;
                let id = st.build_seq;
                st.build = Some(buildcheck::start(r, plan, timeout, id, || HUB.bump(|g| g.build += 1)));
                drop(st);
                send_json(req, 200, &json!({"ok": true, "id": id}))
            }
            "/api/build/status" => {
                let from = q.get("from").and_then(|v| v.parse().ok()).unwrap_or(0usize);
                let b = self.state.lock().unwrap().build.clone();
                match b {
                    Some(b) => { let j = b.job.lock().unwrap(); let mut v = json!(&*j); v["output"] = json!(j.output.iter().skip(from).collect::<Vec<_>>()); v["lines"] = json!(j.output.len()); send_json(req, 200, &v) }
                    None => send_json(req, 200, &json!({"state": "none"})),
                }
            }
            "/api/build/cancel" => {
                if let Some(b) = self.state.lock().unwrap().build.clone() { *b.cancel.lock().unwrap() = true; }
                send_json(req, 200, &json!({"ok": true}))
            }
            "/api/rules" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let (rl, custom) = rules::load(&r);
                send_json(req, 200, &json!({"rules": rl, "file": if custom { Some(".changeviewer/rules.json") } else { None }}))
            }
            "/api/stash" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                if *req.method() == Method::Post {
                    let snap = stash::snapshot(&r, "manual");
                    if snap.is_some() { HUB.bump(|g| g.stash += 1); }
                    return send_json(req, 200, &json!({"ok": true, "created": snap.is_some()}));
                }
                send_json(req, 200, &json!({"snapshots": stash::list(&r, 500), "git": git::Repo::open(&r).is_some()}))
            }
            "/api/stash/file" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let p = q.get("path").cloned().unwrap_or_default();
                if p.contains("..") { return err(req, 400, "bad path"); }
                let Some(new) = stash::read_object(&r, q.get("oid").map(|s| s.as_str()).unwrap_or("")) else { return err(req, 404, "snapshot object not found") };
                let old = git::Repo::open(&r).and_then(|g| g.head_blob(&p)).unwrap_or_default();
                let d = git::make_diff(&p, &old, &new);
                send_json(req, 200, &json!({"text": String::from_utf8_lossy(&new), "diff_vs_head": d}))
            }
            "/api/baseline" => {
                let Some(r) = root else { return err(req, 400, "no folder open") };
                let Some(repo) = git::Repo::open(&r) else { return err(req, 404, "not a git repository") };
                let files = repo.status();
                if body["confirm"] != json!(true) { return send_json(req, 200, &json!({"preview": true, "files": files, "branch": repo.branch()})); }
                let msg = body["message"].as_str().unwrap_or("").trim();
                if msg.is_empty() { return err(req, 400, "enter a commit message"); }
                match repo.baseline_commit(msg) {
                    Ok(id) => { HUB.bump(|g| g.tree += 1); send_json(req, 200, &json!({"ok": true, "commit": id, "files": files.len(), "pushed": false})) }
                    Err(e) => err(req, 400, &e),
                }
            }
            p if p.starts_with("/api/query/") => {
                let (Some(r), Some(m), Some(inh)) = (root, model, self.inh()) else { return err(req, 409, "scan not ready") };
                let tool = &p["/api/query/".len()..];
                let args = Value::Object(q.iter().map(|(k, v)| (k.clone(), json!(v))).collect());
                let ctx = api::Ctx { root: &r, m: &m, inh: &inh };
                let tool_name = if tool.starts_with("get_") || tool == "find_symbol" || tool == "scan_repo" { tool.to_string() } else { format!("get_{tool}") };
                match mcp::dispatch(&tool_name, &args, &ctx) {
                    Ok(v) => send_json(req, 200, &v),
                    Err(e) => err(req, if e.contains("not found") || e.starts_with("unknown tool") { 404 } else { 400 }, &e),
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
