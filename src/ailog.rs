//! AI edit attribution: read the local session logs of Claude Code, Codex CLI and Gemini CLI and keep only the
//! edits whose file paths fall inside the opened folder. Nothing is sent anywhere; reading is opt-in from the UI.
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
pub struct Edit {
    pub tool: &'static str,
    pub session: String,
    pub time: String,
    pub prompt: String,
    pub file: String,
    pub kind: &'static str,
    pub added: Vec<String>,
    pub removed: u32,
}

#[derive(Serialize, Clone)]
pub struct Source { pub tool: &'static str, pub dir: String, pub exists: bool }

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

/// Standard per-user log locations (plus CV_AI_LOG_DIRS="claude=DIR;codex=DIR;gemini=DIR" for extra or test folders).
pub fn sources() -> Vec<(&'static str, PathBuf)> {
    let mut v: Vec<(&'static str, PathBuf)> = vec![];
    if let Ok(extra) = std::env::var("CV_AI_LOG_DIRS") {
        for part in extra.split(if cfg!(windows) { ';' } else { ':' }) {
            if let Some((t, d)) = part.split_once('=') {
                let tool = match t.trim() { "claude" => "claude", "codex" => "codex", "gemini" => "gemini", _ => continue };
                v.push((tool, PathBuf::from(d.trim())));
            }
        }
        if std::env::var("CV_AI_LOG_ONLY").is_ok() { return v; }
    }
    if let Some(d) = std::env::var_os("CLAUDE_CONFIG_DIR") { v.push(("claude", PathBuf::from(d).join("projects"))); }
    if let Some(d) = std::env::var_os("CODEX_HOME") { v.push(("codex", PathBuf::from(d).join("sessions"))); }
    if let Some(h) = home() {
        v.push(("claude", h.join(".claude").join("projects")));
        v.push(("claude", h.join(".config").join("claude").join("projects")));
        v.push(("codex", h.join(".codex").join("sessions")));
        v.push(("gemini", h.join(".gemini").join("tmp")));
    }
    v.dedup_by(|a, b| a.1 == b.1);
    v
}

pub fn source_info() -> Vec<Source> {
    sources().into_iter().map(|(t, d)| Source { tool: t, exists: d.is_dir(), dir: tilde(&d) }).collect()
}

/// Show `~` instead of the home folder so the UI never prints the user's profile path.
pub fn tilde(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if let Some(h) = home() { let hs = h.to_string_lossy().to_string(); if !hs.is_empty() && s.starts_with(&hs) { return format!("~{}", &s[hs.len()..]); } }
    s
}

fn norm(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.strip_prefix("//?/").unwrap_or(&s).to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
}

/// `abs` (or `rel` against `cwd`) -> path relative to `root`, if inside.
fn inside(root_norm: &str, path: &str, cwd: Option<&str>) -> Option<String> {
    let p = path.replace('\\', "/");
    let is_abs = p.starts_with('/') || p.get(1..2) == Some(":");
    let full = if is_abs { p } else { match cwd { Some(c) => format!("{}/{}", c.replace('\\', "/").trim_end_matches('/'), p.trim_start_matches("./")), None => return None } };
    // collapse ./ and ../
    let mut parts: Vec<&str> = vec![];
    for seg in full.split('/') { match seg { "." | "" if !parts.is_empty() => {}, ".." => { parts.pop(); }, s => parts.push(s) } }
    let full = parts.join("/");
    let n = norm(&full);
    let r = root_norm.trim_end_matches('/');
    if n.len() > r.len() + 1 && n.starts_with(r) && n.as_bytes()[r.len()] == b'/' { Some(full[r.len() + 1..].to_string()) } else { None }
}

fn trunc(s: &str, n: usize) -> String { let t: String = s.chars().take(n).collect(); if s.chars().count() > n { format!("{t}…") } else { t } }
fn lines_of(s: &str) -> Vec<String> { s.lines().map(|l| l.to_string()).collect() }

#[derive(Default)]
struct FileState { offset: u64, len: u64, mtime: u128, edits: Vec<Edit>, prompts: HashMap<String, String>, cwd: Option<String>, session: String }

/// Incremental index: JSONL logs are append-only, so only new bytes are parsed on refresh.
#[derive(Default)]
pub struct Index { root_norm: String, files: HashMap<PathBuf, FileState>, pub scanned_files: usize }

impl Index {
    pub fn new(root: &Path) -> Index { Index { root_norm: norm(&root.to_string_lossy()), ..Default::default() } }

    pub fn refresh(&mut self) {
        let mut found = vec![];
        for (tool, dir) in sources() {
            if !dir.is_dir() { continue; }
            let mut stack = vec![(dir, 0)];
            while let Some((d, depth)) = stack.pop() {
                let Ok(rd) = std::fs::read_dir(&d) else { continue };
                for e in rd.flatten() {
                    let p = e.path();
                    let Ok(ft) = e.file_type() else { continue };
                    if ft.is_dir() { if depth < 6 { stack.push((p, depth + 1)); } continue; }
                    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    let ok = match tool { "gemini" => name.ends_with(".json") || name.ends_with(".jsonl"), _ => name.ends_with(".jsonl") };
                    if ok { found.push((tool, p)); }
                }
            }
        }
        self.scanned_files = found.len();
        for (tool, p) in found {
            let Ok(meta) = std::fs::metadata(&p) else { continue };
            let len = meta.len();
            let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
            let st = self.files.entry(p.clone()).or_default();
            if st.len == len && st.mtime == mtime { continue; }
            let whole_json = tool == "gemini" && p.extension().map(|e| e == "json").unwrap_or(false);
            if whole_json || len < st.offset { *st = FileState::default(); }
            if st.session.is_empty() { st.session = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(); }
            let Ok(mut f) = std::fs::File::open(&p) else { continue };
            if len > 512 * 1024 * 1024 { continue; }
            let _ = f.seek(SeekFrom::Start(st.offset));
            let mut buf = Vec::new();
            if f.read_to_end(&mut buf).is_err() { continue; }
            let root = self.root_norm.clone();
            if whole_json {
                if let Ok(v) = serde_json::from_slice::<Value>(&buf) { gemini_walk(&v, &root, st, &mut String::new(), &mut String::new()); }
                st.offset = len;
            } else {
                // only complete lines; keep a partial last line for next time
                let end = buf.iter().rposition(|&b| b == b'\n').map(|i| i + 1).unwrap_or(0);
                for line in buf[..end].split(|&b| b == b'\n') {
                    if line.is_empty() { continue; }
                    let Ok(v) = serde_json::from_slice::<Value>(line) else { continue };
                    match tool { "claude" => claude_line(&v, &root, st), "codex" => codex_line(&v, &root, st), _ => gemini_walk(&v, &root, st, &mut String::new(), &mut String::new()) }
                }
                st.offset += end as u64;
            }
            st.len = len; st.mtime = mtime;
        }
    }

    pub fn edits(&self) -> Vec<Edit> {
        let mut v: Vec<Edit> = self.files.values().flat_map(|s| s.edits.iter().cloned()).collect();
        v.sort_by(|a, b| a.time.cmp(&b.time));
        v
    }
}

fn claude_line(v: &Value, root: &str, st: &mut FileState) {
    let session = v["sessionId"].as_str().unwrap_or("").to_string();
    let time = v["timestamp"].as_str().unwrap_or("").to_string();
    let cwd = v["cwd"].as_str().map(|s| s.to_string());
    match v["type"].as_str() {
        Some("user") => {
            let c = &v["message"]["content"];
            let text = if let Some(s) = c.as_str() { Some(s.to_string()) } else {
                c.as_array().and_then(|a| a.iter().find(|x| x["type"] == "text").and_then(|x| x["text"].as_str().map(|s| s.to_string())))
            };
            if let Some(t) = text { if !t.starts_with('<') { st.prompts.insert(session, trunc(t.trim(), 300)); } }
        }
        Some("assistant") => {
            let Some(items) = v["message"]["content"].as_array() else { return };
            for it in items {
                if it["type"] != "tool_use" { continue; }
                let inp = &it["input"];
                let Some(fp) = inp["file_path"].as_str().or(inp["notebook_path"].as_str()) else { continue };
                let Some(rel) = inside(root, fp, cwd.as_deref()) else { continue };
                let prompt = st.prompts.get(&session).cloned().unwrap_or_default();
                let mut push = |kind: &'static str, added: Vec<String>, removed: u32| st.edits.push(Edit { tool: "claude", session: session.clone(), time: time.clone(), prompt: prompt.clone(), file: rel.clone(), kind, added, removed });
                match it["name"].as_str().unwrap_or("") {
                    "Edit" => push("edit", lines_of(inp["new_string"].as_str().unwrap_or("")), inp["old_string"].as_str().map(|s| s.lines().count() as u32).unwrap_or(0)),
                    "MultiEdit" => {
                        let mut a = vec![]; let mut r = 0;
                        for e in inp["edits"].as_array().cloned().unwrap_or_default() { a.extend(lines_of(e["new_string"].as_str().unwrap_or(""))); r += e["old_string"].as_str().map(|s| s.lines().count() as u32).unwrap_or(0); }
                        push("edit", a, r)
                    }
                    "Write" => push("write", lines_of(inp["content"].as_str().unwrap_or("")), 0),
                    "NotebookEdit" => push("edit", lines_of(inp["new_source"].as_str().unwrap_or("")), 0),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn find_patch(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            if !s.contains("*** Begin Patch") { return None; }
            let t = s.trim_start();
            if t.starts_with('{') || t.starts_with('[') { if let Ok(inner) = serde_json::from_str::<Value>(t) { if let Some(p) = find_patch(&inner) { return Some(p); } } }
            Some(s.clone())
        }
        Value::Array(a) => a.iter().find_map(find_patch),
        Value::Object(o) => o.values().find_map(find_patch),
        _ => None,
    }
}

fn codex_line(v: &Value, root: &str, st: &mut FileState) {
    let time = v["timestamp"].as_str().unwrap_or("").to_string();
    let p = &v["payload"];
    match (v["type"].as_str(), p["type"].as_str()) {
        (Some("session_meta"), _) => {
            if let Some(c) = p["cwd"].as_str() { st.cwd = Some(c.to_string()); }
            if let Some(id) = p["id"].as_str() { st.session = id.to_string(); }
        }
        (Some("turn_context"), _) => { if let Some(c) = p["cwd"].as_str() { st.cwd = Some(c.to_string()); } }
        (_, Some("message")) if p["role"] == "user" => {
            let t = p["content"].as_array().and_then(|a| a.iter().find_map(|x| x["text"].as_str())).unwrap_or("");
            if !t.is_empty() && !t.starts_with('<') { let s = st.session.clone(); st.prompts.insert(s, trunc(t.trim(), 300)); }
        }
        (Some("event_msg"), Some("user_message")) => {
            if let Some(t) = p["message"].as_str() { if !t.starts_with('<') { let s = st.session.clone(); st.prompts.insert(s, trunc(t.trim(), 300)); } }
        }
        (_, Some("function_call" | "custom_tool_call" | "local_shell_call")) => {
            let Some(patch) = find_patch(p) else { return };
            let session = st.session.clone();
            let prompt = st.prompts.get(&session).cloned().unwrap_or_default();
            let cwd = st.cwd.clone();
            let mut cur: Option<(String, &'static str, Vec<String>, u32)> = None;
            let flush = |c: Option<(String, &'static str, Vec<String>, u32)>, st: &mut FileState| {
                if let Some((f, k, a, r)) = c {
                    if let Some(rel) = inside(root, &f, cwd.as_deref()) { st.edits.push(Edit { tool: "codex", session: session.clone(), time: time.clone(), prompt: prompt.clone(), file: rel, kind: k, added: a, removed: r }); }
                }
            };
            for l in patch.lines() {
                if let Some(f) = l.strip_prefix("*** Update File: ") { flush(cur.take(), st); cur = Some((f.trim().to_string(), "patch", vec![], 0)); }
                else if let Some(f) = l.strip_prefix("*** Add File: ") { flush(cur.take(), st); cur = Some((f.trim().to_string(), "write", vec![], 0)); }
                else if l.starts_with("*** ") { flush(cur.take(), st); }
                else if let Some(c) = cur.as_mut() {
                    if let Some(a) = l.strip_prefix('+') { c.2.push(a.to_string()); } else if l.starts_with('-') { c.3 += 1; }
                }
            }
            flush(cur.take(), st);
        }
        _ => {}
    }
}

fn gemini_walk(v: &Value, root: &str, st: &mut FileState, prompt: &mut String, time: &mut String) {
    match v {
        Value::Object(o) => {
            if let Some(t) = o.get("timestamp").and_then(|t| t.as_str()) { *time = t.to_string(); }
            if let Some(sid) = o.get("sessionId").and_then(|t| t.as_str()) { st.session = sid.to_string(); }
            if o.get("type").and_then(|t| t.as_str()) == Some("user") {
                let t = o.get("content").and_then(|c| c.as_str()).or_else(|| o.get("message").and_then(|c| c.as_str()));
                if let Some(t) = t { *prompt = trunc(t.trim(), 300); }
            }
            let name = o.get("name").and_then(|n| n.as_str()).unwrap_or("");
            if matches!(name, "replace" | "write_file" | "edit" | "edit_file" | "smart_edit") {
                let args = o.get("args").or_else(|| o.get("input")).cloned().unwrap_or(Value::Null);
                if let Some(fp) = args["file_path"].as_str().or(args["absolute_path"].as_str()).or(args["path"].as_str()) {
                    if let Some(rel) = inside(root, fp, None) {
                        let (kind, text, removed) = if name == "write_file" { ("write", args["content"].as_str().unwrap_or(""), 0) }
                            else { ("edit", args["new_string"].as_str().unwrap_or(""), args["old_string"].as_str().map(|s| s.lines().count() as u32).unwrap_or(0)) };
                        st.edits.push(Edit { tool: "gemini", session: st.session.clone(), time: time.clone(), prompt: prompt.clone(), file: rel, kind, added: lines_of(text), removed });
                    }
                }
            }
            for (_, x) in o { gemini_walk(x, root, st, prompt, time); }
        }
        Value::Array(a) => for x in a { gemini_walk(x, root, st, prompt, time); },
        _ => {}
    }
}

/// Which AI edit last wrote each line of `text` (exact match of distinctive lines; lines like `}` are ignored).
pub fn attribute(edits: &[Edit], file: &str, text: &str) -> Vec<Option<usize>> {
    let lines: Vec<&str> = text.lines().collect();
    let mut idx: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, l) in lines.iter().enumerate() { let t = l.trim(); if distinctive(t) { idx.entry(t).or_default().push(i); } }
    let mut out = vec![None; lines.len()];
    for (ei, e) in edits.iter().enumerate() {
        let same = if cfg!(windows) { e.file.eq_ignore_ascii_case(file) } else { e.file == file };
        if !same { continue; }
        for a in &e.added { if let Some(v) = idx.get(a.trim()) { for &i in v { out[i] = Some(ei); } } }
    }
    out
}

fn distinctive(t: &str) -> bool { t.chars().filter(|c| c.is_alphanumeric()).count() >= 4 }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inside_paths() {
        assert_eq!(inside("/w/repo", "/w/repo/src/a.py", None).as_deref(), Some("src/a.py"));
        assert_eq!(inside("/w/repo", "src/a.py", Some("/w/repo")).as_deref(), Some("src/a.py"));
        assert_eq!(inside("/w/repo", "/w/repo2/a.py", None), None);
        assert_eq!(inside("/w/repo", "../x.py", Some("/w/repo/sub")).as_deref(), Some("x.py"));
        assert_eq!(inside("/w/repo", "./b/../c.py", Some("/w/repo")).as_deref(), Some("c.py"));
    }
}
