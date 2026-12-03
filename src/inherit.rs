//! Class inheritance / implementation graph and change-impact analysis, built from the scan model.
use crate::scan::Model;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

#[derive(Serialize, Clone)]
pub struct INode {
    pub id: String,
    pub name: String,
    pub kind: String,
    /// index into model.classes, None for an external base (library / not in this folder)
    pub class: Option<usize>,
    pub file: Option<String>,
    pub line: u32,
    pub end: u32,
    pub methods: u32,
    pub overrides: Vec<Override>,
}

#[derive(Serialize, Clone)]
pub struct Override { pub method: String, pub base: String, pub func: Option<usize> }

#[derive(Serialize, Clone)]
pub struct IEdge {
    /// derived node
    pub from: usize,
    /// base node
    pub to: usize,
    /// extends | implements | virtual | embeds | implements (implicit)
    pub rel: String,
    pub ambiguous: bool,
}

#[derive(Serialize, Clone, Default)]
pub struct Inheritance { pub nodes: Vec<INode>, pub edges: Vec<IEdge>, pub external_bases: usize, pub ambiguous: usize }

pub fn class_id(m: &Model, ci: usize) -> String {
    let c = &m.classes[ci];
    let path = &m.files[c.file].path;
    let dup = m.classes.iter().filter(|o| o.file == c.file && o.name == c.name).count() > 1;
    if dup { format!("c:{path}#{}@{}", c.name, c.line) } else { format!("c:{path}#{}", c.name) }
}

pub fn func_id(m: &Model, fi: usize) -> String {
    let f = &m.funcs[fi];
    let path = &m.files[f.file].path;
    if f.kind == "module" { return format!("f:{path}#<module>"); }
    let dup = m.funcs.iter().filter(|o| o.file == f.file && o.qual == f.qual).count() > 1;
    if dup { format!("f:{path}#{}@{}", f.qual, f.line) } else { format!("f:{path}#{}", f.qual) }
}

fn dir_of(p: &str) -> &str { p.rsplit_once('/').map(|x| x.0).unwrap_or("") }

const CTORS: &[&str] = &["__init__", "__new__", "constructor", "init", "new", "New", "<init>", "Main", "main"];

pub fn build(m: &Model) -> Inheritance {
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, c) in m.classes.iter().enumerate() { by_name.entry(c.name.as_str()).or_default().push(i); }
    // file -> imported files (for resolving a base name to the right class)
    let mut imports: HashMap<usize, HashSet<usize>> = HashMap::new();
    for e in &m.file_edges { imports.entry(e.from).or_default().insert(e.to); }

    let mut out = Inheritance::default();
    for (ci, c) in m.classes.iter().enumerate() {
        out.nodes.push(INode { id: class_id(m, ci), name: c.name.clone(), kind: c.kind.clone(), class: Some(ci),
            file: Some(m.files[c.file].path.clone()), line: c.line, end: c.end, methods: c.methods, overrides: vec![] });
    }
    let mut external: HashMap<String, usize> = HashMap::new();
    let mut seen: HashSet<(usize, usize)> = HashSet::new();
    for (ci, c) in m.classes.iter().enumerate() {
        let my_path = &m.files[c.file].path;
        for (bi, base) in c.bases.iter().enumerate() {
            if base.is_empty() || *base == c.name && c.bases.len() == 1 && by_name.get(base.as_str()).map(|v| v.len()).unwrap_or(0) < 2 { continue; }
            let rel0 = c.rels.get(bi).cloned().unwrap_or_default();
            let cands: Vec<usize> = by_name.get(base.as_str()).map(|v| v.iter().copied().filter(|&x| x != ci).collect()).unwrap_or_default();
            let pick: Option<(usize, bool)> = if cands.is_empty() { None } else {
                let same_file: Vec<usize> = cands.iter().copied().filter(|&x| m.classes[x].file == c.file).collect();
                let imported: Vec<usize> = cands.iter().copied().filter(|&x| imports.get(&c.file).map(|s| s.contains(&m.classes[x].file)).unwrap_or(false)).collect();
                let same_dir: Vec<usize> = cands.iter().copied().filter(|&x| dir_of(&m.files[m.classes[x].file].path) == dir_of(my_path)).collect();
                // a class that only re-exports/shadows a same-named base (`class Flask(flask.Flask)` in tests) is a poor target
                let shadow = |x: usize| m.classes[x].bases.iter().any(|b| *b == m.classes[x].name);
                let real: Vec<usize> = cands.iter().copied().filter(|&x| !shadow(x)).collect();
                let narrow = |v: Vec<usize>| -> Vec<usize> { if real.is_empty() { v } else { v.into_iter().filter(|&x| !shadow(x)).collect() } };
                let (same_file, imported, same_dir) = (narrow(same_file), narrow(imported), narrow(same_dir));
                let cands = if real.is_empty() { cands } else { real };
                if same_file.len() == 1 { Some((same_file[0], false)) }
                else if imported.len() == 1 { Some((imported[0], false)) }
                else if same_dir.len() == 1 { Some((same_dir[0], false)) }
                else if cands.len() == 1 { Some((cands[0], false)) }
                else { Some((*imported.first().or(same_dir.first()).unwrap_or(&cands[0]), true)) }
            };
            let (to, amb, target_kind) = match pick {
                Some((t, amb)) => (t, amb, m.classes[t].kind.clone()),
                None => {
                    let idx = *external.entry(base.clone()).or_insert_with(|| {
                        out.nodes.push(INode { id: format!("x:{base}"), name: base.clone(), kind: "external".into(), class: None, file: None, line: 0, end: 0, methods: 0, overrides: vec![] });
                        out.nodes.len() - 1
                    });
                    (idx, false, "external".to_string())
                }
            };
            // Kotlin `: Base` without `()` may be an interface or an expect/abstract class: decide by the target
            let rel0 = if rel0 == "implements" && m.files[c.file].lang == "Kotlin" && target_kind != "interface"
                && (target_kind != "external" || base.ends_with("Exception") || base.ends_with("Error") || base.ends_with("Throwable")) { "extends".to_string() } else { rel0 };
            let rel = if !rel0.is_empty() { rel0 } else if target_kind == "interface" && c.kind != "interface" { "implements".into() }
                else if target_kind == "external" && base.len() > 2 && base.starts_with('I') && base.chars().nth(1).map(|ch| ch.is_ascii_uppercase()).unwrap_or(false) { "implements".into() }
                else { "extends".into() };
            if seen.insert((ci, to)) {
                if amb { out.ambiguous += 1; }
                out.edges.push(IEdge { from: ci, to, rel, ambiguous: amb });
            }
        }
    }
    out.external_bases = external.len();

    // methods per class name (C++ out-of-line definitions live in other files, so match by name when unique)
    let mut methods_of: HashMap<usize, BTreeSet<(String, usize)>> = HashMap::new();
    // functions nested inside a method (Python decorators' inner `wrapper`, lambdas) are not methods
    let mut nested: HashSet<usize> = HashSet::new();
    {
        let mut order: Vec<usize> = (0..m.funcs.len()).filter(|&i| m.funcs[i].kind == "method").collect();
        order.sort_by_key(|&i| (m.funcs[i].file, m.funcs[i].line, std::cmp::Reverse(m.funcs[i].end)));
        let mut stack: Vec<usize> = vec![];
        for i in order {
            let f = &m.funcs[i];
            while let Some(&t) = stack.last() { let g = &m.funcs[t]; if g.file == f.file && g.end >= f.end && g.line <= f.line && (g.line, g.end) != (f.line, f.end) { break; } stack.pop(); }
            if stack.last().map(|&t| m.funcs[t].class == f.class).unwrap_or(false) { nested.insert(i); }
            stack.push(i);
        }
    }
    for (fi, f) in m.funcs.iter().enumerate() {
        if nested.contains(&fi) { continue; }
        let Some(cn) = &f.class else { continue };
        if f.kind != "method" { continue; }
        let Some(v) = by_name.get(cn.as_str()) else { continue };
        let ci = if v.len() == 1 { v[0] } else { match v.iter().copied().find(|&x| m.classes[x].file == f.file) { Some(x) => x, None => continue } };
        methods_of.entry(ci).or_default().insert((f.name.clone(), fi));
    }
    // Go: a struct whose methods cover an interface's method set implements it (best effort, same folder or >= 2 methods)
    let ifaces: Vec<usize> = m.classes.iter().enumerate().filter(|(_, c)| c.kind == "interface" && !c.members.is_empty()).map(|(i, _)| i).collect();
    if !ifaces.is_empty() {
        let structs: Vec<usize> = m.classes.iter().enumerate().filter(|(_, c)| c.kind == "struct" && m.files[c.file].lang == "Go").map(|(i, _)| i).collect();
        let mut added = 0;
        'outer: for &s in &structs {
            let names: HashSet<&str> = methods_of.get(&s).map(|v| v.iter().map(|x| x.0.as_str()).collect()).unwrap_or_default();
            if names.is_empty() { continue; }
            for &i in &ifaces {
                let ic = &m.classes[i];
                let near = dir_of(&m.files[ic.file].path) == dir_of(&m.files[m.classes[s].file].path);
                if (ic.members.len() >= 2 || near) && ic.members.iter().all(|mm| names.contains(mm.as_str())) && seen.insert((s, i)) {
                    out.edges.push(IEdge { from: s, to: i, rel: "implements (implicit)".into(), ambiguous: false });
                    added += 1;
                    if added > 5000 { break 'outer; }
                }
            }
        }
    }
    // overrides: a method whose name also exists in a (transitive) base
    let mut bases_of: HashMap<usize, Vec<usize>> = HashMap::new();
    for e in &out.edges { bases_of.entry(e.from).or_default().push(e.to); }
    for ci in 0..m.classes.len() {
        let mut mine: BTreeSet<(String, usize)> = methods_of.get(&ci).cloned().unwrap_or_default();
        for mm in &m.classes[ci].members { if !mine.iter().any(|x| x.0 == *mm) { mine.insert((mm.clone(), usize::MAX)); } }
        if mine.is_empty() || m.classes[ci].kind == "interface" { continue; }
        let mut q: VecDeque<usize> = bases_of.get(&ci).cloned().unwrap_or_default().into();
        let mut visited = HashSet::new();
        let mut ovs = vec![];
        while let Some(b) = q.pop_front() {
            if !visited.insert(b) || visited.len() > 64 { continue; }
            let base_names: HashSet<&str> = if b < m.classes.len() {
                let mut s: HashSet<&str> = methods_of.get(&b).map(|v| v.iter().map(|x| x.0.as_str()).collect()).unwrap_or_default();
                for mm in &m.classes[b].members { s.insert(mm.as_str()); }
                s
            } else { HashSet::new() };
            for (name, fi) in &mine {
                if CTORS.contains(&name.as_str()) || *name == m.classes[ci].name || name.starts_with('~') { continue; }
                if base_names.contains(name.as_str()) && !ovs.iter().any(|o: &Override| o.method == *name) {
                    ovs.push(Override { method: name.clone(), base: out.nodes[b].name.clone(), func: if *fi == usize::MAX { None } else { Some(*fi) } });
                }
            }
            if let Some(more) = bases_of.get(&b) { q.extend(more.iter().copied()); }
        }
        out.nodes[ci].overrides = ovs;
    }
    out
}

/// What a set of uncommitted changes touches: changed functions/classes, their callers (up to `depth`) and subclasses.
#[derive(Serialize)]
pub struct Impact {
    pub changed_funcs: Vec<usize>,
    pub changed_classes: Vec<usize>,
    pub callers: Vec<(usize, u32)>,
    pub subclasses: Vec<(usize, u32)>,
    pub files: Vec<String>,
}

pub fn impact(m: &Model, inh: &Inheritance, changed_funcs: &[usize], changed_lines: &std::collections::BTreeMap<String, Vec<u32>>, depth: u32) -> Impact {
    let file_idx: HashMap<&str, usize> = m.files.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let mut classes = BTreeSet::new();
    for (path, lines) in changed_lines {
        let Some(&fi) = file_idx.get(path.as_str()) else { continue };
        for &l in lines {
            if let Some(ci) = m.classes.iter().enumerate().filter(|(_, c)| c.file == fi && c.line <= l && l <= c.end).min_by_key(|(_, c)| c.end - c.line).map(|(i, _)| i) { classes.insert(ci); }
        }
    }
    for &f in changed_funcs {
        if let Some(cn) = &m.funcs[f].class {
            if let Some(ci) = m.classes.iter().position(|c| c.name == *cn && c.file == m.funcs[f].file) { classes.insert(ci); }
        }
    }
    let mut callers_of: HashMap<usize, Vec<usize>> = HashMap::new();
    for c in &m.calls { callers_of.entry(c.to).or_default().push(c.from); }
    let mut seen: HashMap<usize, u32> = changed_funcs.iter().map(|&f| (f, 0)).collect();
    let mut frontier: Vec<usize> = changed_funcs.to_vec();
    for d in 1..=depth {
        let mut next = vec![];
        for f in frontier { for &c in callers_of.get(&f).map(|v| v.as_slice()).unwrap_or(&[]) { if !seen.contains_key(&c) && seen.len() < 400 { seen.insert(c, d); next.push(c); } } }
        frontier = next;
    }
    let mut callers: Vec<(usize, u32)> = seen.into_iter().filter(|(_, d)| *d > 0).collect();
    callers.sort();
    let mut derived_of: HashMap<usize, Vec<usize>> = HashMap::new();
    for e in &inh.edges { derived_of.entry(e.to).or_default().push(e.from); }
    let mut sub: HashMap<usize, u32> = HashMap::new();
    let mut fr: Vec<usize> = classes.iter().copied().collect();
    for d in 1..=depth.max(1) + 1 {
        let mut next = vec![];
        for c in fr { for &x in derived_of.get(&c).map(|v| v.as_slice()).unwrap_or(&[]) { if !classes.contains(&x) && !sub.contains_key(&x) && sub.len() < 400 { sub.insert(x, d); next.push(x); } } }
        fr = next;
    }
    let mut subclasses: Vec<(usize, u32)> = sub.into_iter().collect();
    subclasses.sort();
    Impact { changed_funcs: changed_funcs.to_vec(), changed_classes: classes.into_iter().collect(), callers, subclasses, files: changed_lines.keys().cloned().collect() }
}
