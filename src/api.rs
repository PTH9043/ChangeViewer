//! One query layer shared by the HTTP API, the JSON CLI and the MCP server. Outputs are compact JSON with stable ids:
//!   function  f:<path>#<Class.method | function>[@line]      class  c:<path>#<Name>[@line]      external base  x:<Name>
use crate::inherit::{self, class_id, func_id, Inheritance};
use crate::scan::Model;
use crate::{git, rules, trace};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

pub const SCHEMA: &str = "changeviewer/1";

pub struct Ctx<'a> { pub root: &'a Path, pub m: &'a Model, pub inh: &'a Inheritance }

fn fref(m: &Model, i: usize) -> Value {
    let f = &m.funcs[i];
    json!({"id": func_id(m, i), "name": f.qual, "kind": f.kind, "file": m.files[f.file].path, "line": f.line, "end": f.end})
}
fn cref(m: &Model, ci: usize) -> Value {
    let c = &m.classes[ci];
    json!({"id": class_id(m, ci), "name": c.name, "kind": c.kind, "file": m.files[c.file].path, "line": c.line, "end": c.end})
}
fn page(total: usize, offset: usize, limit: usize) -> Value { json!({"total": total, "offset": offset, "limit": limit, "next_offset": if offset + limit < total { Some(offset + limit) } else { None }}) }

pub fn overview(c: &Ctx) -> Value {
    let m = c.m;
    json!({"schema": SCHEMA, "root": m.root, "name": m.name,
        "languages": m.languages.iter().map(|(l, n)| json!({"lang": l, "files": n})).collect::<Vec<_>>(),
        "build": m.build.iter().map(|b| json!({"tool": b.tool, "file": b.file, "commands": b.commands})).collect::<Vec<_>>(),
        "stats": {"files": m.stats.files, "lines": m.stats.lines, "classes": m.stats.classes, "functions": m.stats.functions,
            "file_imports": m.stats.file_edges, "call_edges": m.stats.calls, "guessed_calls_hidden": m.stats.weak_calls, "ambiguous_calls": m.stats.ambiguous_calls,
            "inheritance_edges": c.inh.edges.len(), "scan_ms": m.stats.parse_ms},
        "entries": m.entries.iter().take(20).map(|e| { let mut v = fref(m, e.func); v["reason"] = json!(e.reason); v }).collect::<Vec<_>>(),
        "modules": m.modules.iter().map(|d| json!({"name": d.name, "files": d.files, "lines": d.lines, "classes": d.classes, "functions": d.funcs})).collect::<Vec<_>>(),
        "external_packages": m.externals.iter().take(40).map(|(n, k)| json!([n, k])).collect::<Vec<_>>(),
        "truncated": m.truncated})
}

pub fn structure(c: &Ctx, kind: &str, filter: &str, file: &str, offset: usize, limit: usize) -> Value {
    let m = c.m;
    let f = filter.to_lowercase();
    if kind == "functions" {
        let items: Vec<usize> = (0..m.funcs.len()).filter(|&i| m.funcs[i].kind != "module" && (f.is_empty() || m.funcs[i].qual.to_lowercase().contains(&f)) && (file.is_empty() || m.files[m.funcs[i].file].path.starts_with(file))).collect();
        let mut callers: HashMap<usize, usize> = HashMap::new(); let mut callees: HashMap<usize, usize> = HashMap::new();
        for e in &m.calls { *callers.entry(e.to).or_default() += 1; *callees.entry(e.from).or_default() += 1; }
        let out: Vec<Value> = items.iter().skip(offset).take(limit).map(|&i| { let mut v = fref(m, i); v["callers"] = json!(callers.get(&i).copied().unwrap_or(0)); v["callees"] = json!(callees.get(&i).copied().unwrap_or(0)); v }).collect();
        return json!({"schema": SCHEMA, "kind": "functions", "items": out, "page": page(items.len(), offset, limit)});
    }
    let items: Vec<usize> = (0..m.classes.len()).filter(|&i| (f.is_empty() || m.classes[i].name.to_lowercase().contains(&f)) && (file.is_empty() || m.files[m.classes[i].file].path.starts_with(file))).collect();
    let out: Vec<Value> = items.iter().skip(offset).take(limit).map(|&i| { let mut v = cref(m, i); v["bases"] = json!(m.classes[i].bases); v["methods"] = json!(m.classes[i].methods); v }).collect();
    json!({"schema": SCHEMA, "kind": "classes", "items": out, "page": page(items.len(), offset, limit)})
}

/// Resolve a symbol argument: an id, an exact qualified name, or a plain name.
pub fn find_funcs(m: &Model, s: &str) -> Vec<usize> {
    if let Some(i) = (0..m.funcs.len()).find(|&i| func_id(m, i) == s) { return vec![i]; }
    let s2 = s.strip_prefix("f:").unwrap_or(s);
    let (path, name) = s2.split_once('#').map(|(p, n)| (Some(p), n)).unwrap_or((None, s2));
    let ok_path = |i: usize| path.map(|p| m.files[m.funcs[i].file].path == p).unwrap_or(true);
    let exact: Vec<usize> = (0..m.funcs.len()).filter(|&i| m.funcs[i].qual == name && ok_path(i)).collect();
    if !exact.is_empty() { return exact; }
    (0..m.funcs.len()).filter(|&i| m.funcs[i].name == name && ok_path(i)).collect()
}
pub fn find_classes(c: &Ctx, s: &str) -> Vec<usize> {
    if let Some(i) = c.inh.nodes.iter().position(|n| n.id == s) { return vec![i]; }
    let name = s.rsplit('#').next().unwrap_or(s);
    c.inh.nodes.iter().enumerate().filter(|(_, n)| n.name == name).map(|(i, _)| i).collect()
}

pub fn symbol(c: &Ctx, query: &str, limit: usize) -> Value {
    let m = c.m;
    let q = query.to_lowercase();
    let mut hits: Vec<(u8, Value)> = vec![];
    for (i, cl) in m.classes.iter().enumerate() {
        let n = cl.name.to_lowercase();
        if n.contains(&q) { let mut v = cref(m, i); v["type"] = json!("class"); hits.push((if n == q { 0 } else if n.starts_with(&q) { 1 } else { 2 }, v)); }
    }
    for (i, f) in m.funcs.iter().enumerate() {
        if f.kind == "module" { continue; }
        let n = f.qual.to_lowercase();
        if n.contains(&q) { let mut v = fref(m, i); v["type"] = json!("function"); let short = f.name.to_lowercase(); hits.push((if short == q || n == q { 0 } else if short.starts_with(&q) { 1 } else { 2 }, v)); }
    }
    for f in &m.files { let n = f.path.to_lowercase(); if n.contains(&q) { hits.push((3, json!({"type": "file", "id": format!("p:{}", f.path), "name": f.path, "file": f.path, "line": 1}))); } }
    hits.sort_by_key(|h| h.0);
    let total = hits.len();
    json!({"schema": SCHEMA, "query": query, "matches": hits.into_iter().take(limit).map(|h| h.1).collect::<Vec<_>>(), "total": total})
}

pub fn inheritance(c: &Ctx, focus: &str, depth: usize, limit: usize) -> Result<Value, String> {
    let inh = c.inh;
    let mut keep: Vec<usize> = vec![];
    if focus.is_empty() {
        let mut deg: HashMap<usize, usize> = HashMap::new();
        for e in &inh.edges { *deg.entry(e.from).or_default() += 1; *deg.entry(e.to).or_default() += 1; }
        let mut v: Vec<usize> = deg.keys().copied().collect();
        v.sort_by_key(|i| std::cmp::Reverse(deg[i]));
        keep = v.into_iter().take(limit).collect();
    } else {
        let starts = find_classes(c, focus);
        if starts.is_empty() { return Err(format!("class not found: {focus}")); }
        let mut up: HashMap<usize, Vec<usize>> = HashMap::new(); let mut down: HashMap<usize, Vec<usize>> = HashMap::new();
        for e in &inh.edges { up.entry(e.from).or_default().push(e.to); down.entry(e.to).or_default().push(e.from); }
        let mut seen: HashSet<usize> = HashSet::new();
        for (dir, map) in [(0, &up), (1, &down)] {
            let _ = dir;
            let mut q: VecDeque<(usize, usize)> = starts.iter().map(|&s| (s, 0)).collect();
            while let Some((n, d)) = q.pop_front() {
                if seen.len() >= limit && !seen.contains(&n) { break; }
                if !seen.contains(&n) { seen.insert(n); keep.push(n); }
                if d >= depth { continue; }
                for &x in map.get(&n).map(|v| v.as_slice()).unwrap_or(&[]) { q.push_back((x, d + 1)); }
            }
        }
    }
    let set: HashSet<usize> = keep.iter().copied().collect();
    let nodes: Vec<Value> = keep.iter().map(|&i| {
        let n = &inh.nodes[i];
        json!({"id": n.id, "name": n.name, "kind": n.kind, "file": n.file, "line": n.line, "methods": n.methods,
            "overrides": n.overrides.iter().map(|o| json!({"method": o.method, "base": o.base})).collect::<Vec<_>>()})
    }).collect();
    let edges: Vec<Value> = inh.edges.iter().filter(|e| set.contains(&e.from) && set.contains(&e.to))
        .map(|e| { let mut v = json!({"from": inh.nodes[e.from].id, "to": inh.nodes[e.to].id, "rel": e.rel}); if e.ambiguous { v["ambiguous"] = json!(true); } v }).collect();
    Ok(json!({"schema": SCHEMA, "focus": focus, "nodes": nodes, "edges": edges, "total_edges": inh.edges.len(), "external_bases": inh.external_bases}))
}

/// Call graph around a symbol. Static edges are labelled `evidence: "static"`; when a runtime trace of this folder exists
/// (`changeviewer trace`), edges seen at runtime become `"runtime-verified"`, calls only seen at runtime are added as
/// `"runtime-only"`, low-confidence name guesses are kept only when the trace confirms them, and guesses from a
/// function that ran without making that call are dropped. `include_guesses` also returns unconfirmed guesses.
pub fn callgraph(c: &Ctx, symbol: &str, direction: &str, depth: usize, limit: usize, include_guesses: bool) -> Result<Value, String> {
    let m = c.m;
    let starts = find_funcs(m, symbol);
    if starts.is_empty() { return Err(format!("function not found: {symbol}")); }
    let ev = trace::evidence(c.root, m);
    let mut out_e: HashMap<usize, Vec<usize>> = HashMap::new(); let mut in_e: HashMap<usize, Vec<usize>> = HashMap::new();
    // (how, evidence)
    let mut how: HashMap<(usize, usize), (&str, &str)> = HashMap::new();
    let mut add = |a: usize, b: usize, h: &'static str, e: &'static str, how: &mut HashMap<(usize, usize), (&'static str, &'static str)>| {
        if how.contains_key(&(a, b)) { return; }
        out_e.entry(a).or_default().push(b); in_e.entry(b).or_default().push(a); how.insert((a, b), (h, e));
    };
    let (mut guesses_dropped, mut guesses_confirmed) = (0usize, 0usize);
    for e in &m.calls { add(e.from, e.to, e.how, if ev.edges.contains_key(&(e.from, e.to)) { "runtime-verified" } else { "static" }, &mut how); }
    for e in &m.weak_calls {
        if ev.edges.contains_key(&(e.from, e.to)) { guesses_confirmed += 1; add(e.from, e.to, e.how, "runtime-verified", &mut how); }
        else if ev.ran.contains(&e.from) { guesses_dropped += 1; }
        else if include_guesses { add(e.from, e.to, e.how, "guess", &mut how); }
    }
    let mut runtime_only = 0usize;
    for &(a, b) in ev.edges.keys() { if !how.contains_key(&(a, b)) { runtime_only += 1; add(a, b, "runtime", "runtime-only", &mut how); } }
    let mut seen: HashSet<usize> = starts.iter().copied().collect();
    let mut order: Vec<usize> = starts.clone();
    let mut edges: HashSet<(usize, usize)> = HashSet::new();
    let mut truncated = false;
    for (map, fwd) in [(&out_e, true), (&in_e, false)] {
        if (fwd && direction == "callers") || (!fwd && direction == "callees") { continue; }
        let mut q: VecDeque<(usize, usize)> = starts.iter().map(|&s| (s, 0)).collect();
        while let Some((n, d)) = q.pop_front() {
            if d >= depth { continue; }
            let mut next: Vec<usize> = map.get(&n).cloned().unwrap_or_default();
            next.sort(); next.dedup();
            for x in next {
                edges.insert(if fwd { (n, x) } else { (x, n) });
                if seen.insert(x) { if order.len() >= limit { truncated = true; continue; } order.push(x); q.push_back((x, d + 1)); }
            }
        }
    }
    let set: HashSet<usize> = order.iter().copied().collect();
    let mut ev_list: Vec<(usize, usize)> = edges.into_iter().filter(|(a, b)| set.contains(a) && set.contains(b)).collect();
    ev_list.sort();
    Ok(json!({"schema": SCHEMA, "roots": starts.iter().map(|&s| func_id(m, s)).collect::<Vec<_>>(), "direction": direction, "depth": depth,
        "nodes": order.iter().map(|&i| fref(m, i)).collect::<Vec<_>>(),
        "edges": ev_list.iter().map(|(a, b)| { let (h, e) = how.get(&(*a, *b)).copied().unwrap_or(("", "static"));
            let mut v = json!({"from": func_id(m, *a), "to": func_id(m, *b), "how": h, "evidence": e});
            if e.starts_with("runtime") { v["verified"] = json!(true); v["runtime_count"] = json!(ev.edges.get(&(*a, *b)).copied().unwrap_or(0)); }
            v }).collect::<Vec<_>>(),
        "truncated": truncated,
        "runtime": {"traces": ev.traces, "runtime_only_edges": runtime_only, "guesses_confirmed": guesses_confirmed, "guesses_dropped": guesses_dropped},
        "note": if ev.traces > 0 { "static analysis merged with recorded runtime traces (evidence: static | runtime-verified | runtime-only | guess)" }
                else { "static analysis only (no runtime trace recorded); dynamic dispatch, reflection and callbacks may be missing. Record one with `changeviewer trace`." }}))
}

pub fn deps(c: &Ctx, level: &str, file: &str, limit: usize) -> Value {
    let m = c.m;
    if level == "files" {
        let edges: Vec<Value> = m.file_edges.iter().filter(|e| file.is_empty() || m.files[e.from].path.starts_with(file) || m.files[e.to].path.starts_with(file)).take(limit)
            .map(|e| json!({"from": m.files[e.from].path, "to": m.files[e.to].path, "import": e.spec})).collect();
        return json!({"schema": SCHEMA, "level": "files", "edges": edges, "total": m.file_edges.len()});
    }
    json!({"schema": SCHEMA, "level": "modules",
        "modules": m.modules.iter().map(|d| json!({"name": d.name, "files": d.files})).collect::<Vec<_>>(),
        "edges": m.module_edges.iter().map(|e| json!({"from": m.modules[e.from].name, "to": m.modules[e.to].name, "imports": e.weight})).collect::<Vec<_>>(),
        "external_packages": m.externals.iter().take(limit).map(|(n, k)| json!([n, k])).collect::<Vec<_>>()})
}

pub fn changed_functions(m: &Model, changed: &std::collections::BTreeMap<String, Vec<u32>>, files: &[git::FileStatus]) -> Vec<usize> {
    let file_idx: HashMap<&str, usize> = m.files.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let mut by_file: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, f) in m.funcs.iter().enumerate() { if f.kind != "module" { by_file.entry(f.file).or_default().push(i); } }
    let mut out = std::collections::BTreeSet::new();
    for st in files {
        let Some(&fi) = file_idx.get(st.path.as_str()) else { continue };
        let Some(fs) = by_file.get(&fi) else { continue };
        if st.status == "untracked" || st.status == "added" { out.extend(fs.iter().copied()); continue; }
        for &l in changed.get(&st.path).map(|v| v.as_slice()).unwrap_or(&[]) {
            if let Some(&best) = fs.iter().filter(|&&i| m.funcs[i].line <= l && l <= m.funcs[i].end).min_by_key(|&&i| m.funcs[i].end - m.funcs[i].line) { out.insert(best); }
        }
    }
    out.into_iter().collect()
}

pub fn changes(c: &Ctx, depth: u32) -> Value {
    let m = c.m;
    let Some(repo) = git::Repo::open(c.root) else { return json!({"schema": SCHEMA, "git": false}) };
    let files = repo.status();
    let lines = repo.changed_lines(c.root, &files);
    let funcs = changed_functions(m, &lines, &files);
    let imp = inherit::impact(m, c.inh, &funcs, &lines, depth);
    json!({"schema": SCHEMA, "git": true, "branch": repo.branch(), "head": repo.head(),
        "files": files.iter().map(|f| json!({"path": f.path, "status": f.status, "changed_lines": lines.get(&f.path).map(|v| v.len()).unwrap_or(0)})).collect::<Vec<_>>(),
        "changed_functions": imp.changed_funcs.iter().map(|&i| fref(m, i)).collect::<Vec<_>>(),
        "changed_classes": imp.changed_classes.iter().map(|&i| cref(m, i)).collect::<Vec<_>>(),
        "impact": {"callers": imp.callers.iter().map(|(i, d)| { let mut v = fref(m, *i); v["distance"] = json!(d); v }).collect::<Vec<_>>(),
                   "subclasses": imp.subclasses.iter().filter(|(i, _)| *i < m.classes.len()).map(|(i, d)| { let mut v = cref(m, *i); v["distance"] = json!(d); v }).collect::<Vec<_>>()}})
}

pub fn diff(c: &Ctx, path: &str, commit: &str) -> Result<Value, String> {
    if path.contains("..") { return Err("bad path".into()); }
    let repo = git::Repo::open(c.root).ok_or("not a git repository")?;
    let d = if commit.is_empty() { repo.diff_worktree(c.root, path) } else { repo.diff_commit(commit, path).ok_or("commit not found")? };
    let mut v = serde_json::to_value(&d).unwrap_or(Value::Null);
    if commit.is_empty() {
        let (r, custom) = rules::load(c.root);
        let added: Vec<u32> = d.hunks.iter().flat_map(|h| h.lines.iter().filter(|l| l.o == '+').filter_map(|l| l.new)).collect();
        let text = std::fs::read(c.root.join(path)).map(|b| String::from_utf8_lossy(&b).to_string()).unwrap_or_default();
        v["issues"] = json!(rules::check(&r, path, &text, &added));
        v["rules"] = json!(if custom { ".changeviewer/rules.json" } else { "defaults" });
    }
    v["schema"] = json!(SCHEMA);
    Ok(v)
}

pub fn trace_summary(c: &Ctx, id: &str, limit: usize) -> Value {
    let list = trace::list(c.root);
    let pick = if id.is_empty() { list.first().cloned() } else { list.iter().find(|t| t["id"].as_str() == Some(id)).cloned() };
    let Some(meta) = pick else { return json!({"schema": SCHEMA, "traces": list, "trace": null}) };
    let Some(t) = trace::load(c.root, meta["id"].as_str().unwrap_or("")) else { return json!({"schema": SCHEMA, "traces": list, "trace": null}) };
    let mut edges: Vec<&Value> = t["edges"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    edges.sort_by_key(|e| std::cmp::Reverse(e["count"].as_u64().unwrap_or(0)));
    let name = |f: &Value| format!("{}:{} {}", f["file"].as_str().unwrap_or("?"), f["line"], f["name"].as_str().unwrap_or("?"));
    json!({"schema": SCHEMA, "traces": list.iter().take(20).collect::<Vec<_>>(), "trace": {"id": meta["id"], "kind": t["kind"], "mode": t["mode"], "command": t["command"],
        "edges": edges.iter().take(limit).map(|e| json!({"caller": name(&e["caller"]), "callee": name(&e["callee"]), "count": e["count"]})).collect::<Vec<_>>(), "total_edges": edges.len()}})
}

/// Per-line provenance: git blame for the working-tree file, plus AI attribution when provided.
pub fn provenance(c: &Ctx, path: &str, ai: Option<&[crate::ailog::Edit]>) -> Result<Value, String> {
    if path.contains("..") { return Err("bad path".into()); }
    let text = std::fs::read(c.root.join(path)).map(|b| String::from_utf8_lossy(&b).to_string()).map_err(|_| "file not readable".to_string())?;
    let blame = git::Repo::open(c.root).and_then(|r| r.blame(c.root, path)).unwrap_or_default();
    let (attr, edits): (Vec<Option<usize>>, Vec<&crate::ailog::Edit>) = match ai {
        Some(e) => { let a = crate::ailog::attribute(e, path, &text); let used: Vec<&crate::ailog::Edit> = e.iter().collect(); (a, used) }
        None => (vec![], vec![]),
    };
    // an AI edit only explains a line that is uncommitted or was committed after the edit (context lines repeat old code)
    let attr: Vec<Option<usize>> = attr.iter().enumerate().map(|(i, a)| a.filter(|&k| match blame.get(i) {
        Some(b) if b.commit.is_some() => iso_secs(&edits[k].time).map(|t| b.time + 120 >= t).unwrap_or(false),
        _ => true,
    })).collect();
    let mut used_idx: Vec<usize> = attr.iter().flatten().copied().collect();
    used_idx.sort(); used_idx.dedup();
    let remap: HashMap<usize, usize> = used_idx.iter().enumerate().map(|(k, &i)| (i, k)).collect();
    let lines: Vec<Value> = text.lines().enumerate().map(|(i, _)| {
        let b = blame.get(i);
        json!({"line": i + 1, "commit": b.and_then(|b| b.commit.clone()), "author": b.map(|b| b.author.clone()).unwrap_or_default(), "time": b.map(|b| b.time).unwrap_or(0),
            "ai": attr.get(i).copied().flatten().and_then(|k| remap.get(&k).copied())})
    }).collect();
    let mut commits: HashMap<String, String> = HashMap::new();
    for b in &blame { if let Some(cm) = &b.commit { commits.entry(cm.clone()).or_insert_with(|| b.summary.clone()); } }
    Ok(json!({"schema": SCHEMA, "path": path, "lines": lines, "commits": commits,
        "ai_edits": used_idx.iter().map(|&i| { let e = edits[i]; json!({"tool": e.tool, "session": e.session, "time": e.time, "prompt": e.prompt, "kind": e.kind}) }).collect::<Vec<_>>(),
        "ai_enabled": ai.is_some()}))
}

/// "2026-12-03T13:00:05.123Z" / "+09:00" -> unix seconds
pub fn iso_secs(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 { return None; }
    let n = |a: usize, l: usize| s.get(a..a + l)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 2)?, n(8, 2)?, n(11, 2)?, n(14, 2)?, n(17, 2)?);
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400); let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1; let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut t = days * 86400 + h * 3600 + mi * 60 + se;
    let rest = &s[19..];
    let rest = rest.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    if let Some(off) = rest.strip_prefix('+').or_else(|| rest.strip_prefix('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        let oh: i64 = off.get(0..2)?.parse().ok()?; let om: i64 = off.get(3..5).and_then(|x| x.parse().ok()).unwrap_or(0);
        t -= sign * (oh * 3600 + om * 60);
    }
    Some(t)
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso() {
        assert_eq!(super::iso_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(super::iso_secs("2026-12-03T13:00:05.120Z"), Some(1796302805));
        assert_eq!(super::iso_secs("2026-12-03T22:00:05+09:00"), Some(1796302805));
    }
}
