//! Receiver-aware call resolution.
//!
//! A call `recv.name()` is linked only when the receiver's type is known: `self`/`this`, a typed parameter or local,
//! a constructed local (`x = Foo()`), a member field with a known type (`self.x = Foo()`, `Foo* f;`), a class name
//! (static call), an imported module alias (`mod.f()`, Go `pkg.F()`), or a chain of those. A receiver that resolves to
//! a type outside the repository (`self.logger` -> `logging.Logger`, `Object.create`, `json.NewEncoder`) is external
//! and never linked. A receiver whose type is unknown only produces a low-confidence guess (`weak`), hidden by default
//! and shown when the user asks for guesses or a runtime trace confirms it.
//! Plain calls `name()` resolve to free functions in scope (same file, explicitly imported names, imported files,
//! same package), to the caller's own class for languages with an implicit `this`, or to constructors.
//! Calls from library code never resolve into tests/examples/docs/vendor folders unless `ScanOpts::resolve_aux`.
use super::*;

pub struct Resolved { pub calls: Vec<Call>, pub weak: Vec<Call>, pub unresolved: u32, pub ambiguous: u32 }

const SELF_NAMES: &[&str] = &["self", "this", "cls", "Self", "me", "$this"];
/// Receivers that are runtime/stdlib namespaces when they are not a local, field, class or import alias in the repo.
const BUILTIN_RECV: &[&str] = &[
    "Object", "Math", "JSON", "console", "Array", "Promise", "String", "Number", "Boolean", "Reflect", "Date", "Symbol", "Map", "Set",
    "WeakMap", "Error", "RegExp", "Intl", "process", "Buffer", "window", "document", "navigator", "globalThis", "module", "exports",
    "os", "sys", "re", "json", "logging", "time", "datetime", "typing", "functools", "itertools", "collections", "subprocess", "shutil",
    "pathlib", "asyncio", "threading", "inspect", "warnings", "importlib", "contextlib", "dataclasses", "enum", "abc", "copy", "math",
    "random", "string", "struct", "types", "weakref", "operator", "traceback", "tempfile", "unittest", "pytest", "mock", "click", "werkzeug",
    "std", "fmt", "strings", "strconv", "errors", "bytes", "io", "ioutil", "http", "url", "sort", "sync", "atomic", "reflect", "context",
    "filepath", "unsafe", "rand", "log", "slices", "maps", "utf8", "unicode", "binary", "base64", "hex", "sha256", "tls", "net", "assert",
    "require", "System", "Console", "Arrays", "Collections", "Objects", "Integer", "Long", "Double", "Float", "Character", "Thread",
    "Files", "Paths", "Stream", "Collectors", "Task", "Enumerable", "Debug", "Trace", "Environment", "GC", "Interlocked", "Volatile",
    "Kotlin", "kotlin", "Vec", "Box", "Rc", "Arc", "Option", "Result", "HashMap", "HashSet", "BTreeMap", "mem", "ptr", "thread",
    "env", "fs", "cmp", "iter", "Assert", "Assertions", "Mockito", "Truth", "assertThat",
];
const AUX_DIRS: &[&str] = &[
    "test", "tests", "testing", "__tests__", "spec", "specs", "example", "examples", "sample", "samples", "demo", "demos", "doc", "docs",
    "bench", "benches", "benchmark", "benchmarks", "vendor", "third_party", "thirdparty", "external", "fixtures", "testdata", "e2e",
];

/// Folder that groups an auxiliary file (`examples/mvc/...` -> `examples/mvc`, `pkg/x_test.go` -> `pkg/#test`), None for library code.
pub(super) fn aux_root(path: &str) -> Option<String> {
    let segs: Vec<&str> = path.split('/').collect();
    let n = segs.len();
    for (i, s) in segs[..n.saturating_sub(1)].iter().enumerate() {
        if AUX_DIRS.contains(&s.to_ascii_lowercase().as_str()) { return Some(segs[..=(i + 1).min(n - 2)].join("/")); }
    }
    let f = segs[n - 1];
    let fl = f.to_ascii_lowercase();
    let stem = f.rsplit_once('.').map(|x| x.0).unwrap_or(f);
    let test_file = fl.ends_with("_test.go") || (fl.starts_with("test_") && fl.ends_with(".py")) || fl.ends_with("_test.py") || fl == "conftest.py"
        || fl.contains(".test.") || fl.contains(".spec.") || stem.ends_with("Test") || stem.ends_with("Tests") || stem.ends_with("Spec")
        || fl.ends_with("_test.rs") || fl.ends_with("_test.cpp") || fl.ends_with("_test.cc") || fl.ends_with("_unittest.cc");
    if test_file { return Some(format!("{}/#test", segs[..n - 1].join("/"))); }
    None
}

enum T { Classes(Vec<usize>, &'static str), Super(Vec<usize>), Module(Vec<usize>), External, Unknown }

struct R<'a> {
    parsed: &'a [Parsed],
    funcs: &'a [Func],
    func_base: &'a [usize],
    classes: &'a [Class],
    class_by_name: &'a HashMap<String, Vec<usize>>,
    imports_of: &'a [HashSet<usize>],
    opts: ScanOpts,
    func_class: Vec<Option<usize>>,
    methods: HashMap<(usize, &'a str), Vec<usize>>,
    free_by_name: HashMap<&'a str, Vec<usize>>,
    meth_by_name: HashMap<&'a str, Vec<usize>>,
    fields: HashMap<(usize, &'a str), &'a str>,
    locals: HashMap<(usize, &'a str), &'a str>,
    rets: HashMap<usize, &'a str>,
    aliases: Vec<HashMap<String, Vec<usize>>>,
    named: Vec<HashMap<&'a str, &'a str>>,
    aux: Vec<Option<String>>,
    ctors: HashMap<usize, Vec<usize>>,
    children: HashMap<usize, Vec<usize>>,
    /// class itself + bases breadth-first, precomputed so the resolver is read-only (and can run on all cores)
    anc: Vec<Vec<usize>>,
    /// Rust module name (`git` for src/git.rs or src/git/mod.rs) -> files
    rust_mods: HashMap<String, Vec<usize>>,
    /// Kotlin extension function -> receiver type
    ext: HashMap<usize, &'a str>,
}

impl<'a> R<'a> {
    fn aux_ok(&self, from_file: usize, to_file: usize) -> bool {
        if self.opts.resolve_aux { return true; }
        match (&self.aux[from_file], &self.aux[to_file]) {
            (None, Some(_)) => false,
            (Some(a), Some(b)) => a == b || a.starts_with(b.as_str()) || b.starts_with(a.as_str()),
            _ => true,
        }
    }
    fn same_dir(&self, a: usize, b: usize) -> bool { dir_of(&self.parsed[a].path) == dir_of(&self.parsed[b].path) }
    fn same_pkg(&self, a: usize, b: usize) -> bool {
        let (pa, pb) = (&self.parsed[a], &self.parsed[b]);
        match pa.lang {
            Lang::Go => self.same_dir(a, b) && pa.packages == pb.packages,
            Lang::Java | Lang::Kotlin | Lang::CSharp => !pa.packages.is_empty() && pa.packages.iter().any(|x| pb.packages.contains(x)),
            _ => false,
        }
    }
    /// Classes named `name` visible from file `fi`.
    fn pick_class(&self, name: &str, fi: usize) -> Vec<usize> {
        let Some(c) = self.class_by_name.get(name) else { return vec![] };
        let c: Vec<usize> = c.iter().copied().filter(|&ci| self.aux_ok(fi, self.classes[ci].file)).collect();
        if c.len() <= 1 { return c; }
        for f in [
            &|ci: usize| self.classes[ci].file == fi as usize,
            &|ci: usize| self.imports_of[fi].contains(&self.classes[ci].file) as bool,
            &|ci: usize| self.same_pkg(fi, self.classes[ci].file) || self.same_dir(fi, self.classes[ci].file),
            &|ci: usize| self.aux[self.classes[ci].file].is_none(),
        ] as [&dyn Fn(usize) -> bool; 4] {
            let v: Vec<usize> = c.iter().copied().filter(|&x| f(x)).collect();
            if !v.is_empty() && v.len() <= 2 { return v; }
        }
        if c.len() <= 2 { c } else { vec![] }
    }
    /// Class itself first, then its bases breadth-first.
    fn chain(&self, ci: usize) -> &[usize] { &self.anc[ci] }
    fn compute_chain(&self, ci: usize) -> Vec<usize> {
        let mut out = vec![ci];
        let mut i = 0;
        while i < out.len() && out.len() < 16 {
            let c = &self.classes[out[i]];
            for b in &c.bases {
                for bi in self.pick_class(b, c.file).into_iter().take(1) { if !out.contains(&bi) { out.push(bi); } }
            }
            i += 1;
        }
        out
    }
    fn has_external_base(&self, cs: &[usize]) -> bool {
        cs.iter().any(|&c| self.chain(c).iter().any(|&x| self.classes[x].bases.iter().any(|b| self.pick_class(b, self.classes[x].file).is_empty())))
    }
    fn method_in(&self, cs: &[usize], name: &str, skip_self: bool) -> Vec<usize> {
        for &c in cs {
            for (k, &x) in self.chain(c).iter().enumerate() {
                if skip_self && k == 0 { continue; }
                if let Some(v) = self.methods.get(&(x, name)) { return v.clone(); }
            }
        }
        vec![]
    }
    /// `self.step()` in a base class where only subclasses define `step` (template method / abstract method).
    fn method_in_descendants(&self, cs: &[usize], name: &str) -> Vec<usize> {
        let mut out = vec![];
        let mut q: Vec<usize> = cs.to_vec();
        let mut seen: HashSet<usize> = q.iter().copied().collect();
        while let Some(c) = q.pop() {
            for &d in self.children.get(&c).map(|v| v.as_slice()).unwrap_or(&[]) {
                if !seen.insert(d) { continue; }
                if let Some(v) = self.methods.get(&(d, name)) { out.extend(v.iter().copied()); }
                q.push(d);
            }
            if out.len() >= 6 || seen.len() > 200 { break; }
        }
        out.truncate(6);
        out
    }
    fn field_type(&self, cs: &[usize], name: &str) -> Option<(&'a str, usize)> {
        for &c in cs { for &x in self.chain(c) { if let Some(t) = self.fields.get(&(x, name)) { return Some((t, self.classes[x].file)); } } }
        None
    }
    /// A name imported only inside other functions of this file is not in scope for `caller`.
    fn hidden_import(&self, fi: usize, caller: usize, name: &str) -> bool {
        let p = &self.parsed[fi];
        if p.local_imports.is_empty() || !p.local_imports.iter().any(|x| x.1 == name) { return false; }
        let local = caller - self.func_base[fi];
        if p.local_imports.iter().any(|x| x.0 == local && x.1 == name) { return false; }
        // also imported at module level?
        let local_lines: HashSet<u32> = p.local_imports.iter().map(|x| x.2).collect();
        let at_module = p.imports.iter().filter(|i| !local_lines.contains(&i.line))
            .any(|i| i.alias.as_deref() == Some(name) || i.names.iter().any(|n| n.rsplit('=').next() == Some(name)));
        !at_module
    }
    /// Class of the implicit `this`: the method's class, or a Kotlin extension function's receiver type.
    fn this_class(&self, caller: usize, fi: usize) -> Vec<usize> {
        if let Some(c) = self.func_class[caller] { return vec![c]; }
        match self.ext.get(&caller) { Some(t) => self.pick_class(&norm_type(t), fi), None => vec![] }
    }
    fn imported_global(&self, fi: usize, name: &str) -> Option<(&'a str, usize)> {
        let orig = self.named[fi].get(name).copied().unwrap_or(name);
        if let Some(fs) = self.aliases[fi].get(name) {
            if let Some(x) = fs.iter().filter_map(|&f| self.locals.get(&(self.func_base[f], orig)).map(|t| (*t, f))).next() { return Some(x); }
        }
        self.imports_of[fi].iter().filter_map(|&f| self.locals.get(&(self.func_base[f], orig)).map(|t| (*t, f))).min_by_key(|x| x.1)
    }
    fn local_type(&self, caller: usize, name: &str) -> Option<&'a str> {
        let f = &self.funcs[caller];
        self.locals.get(&(caller, name)).copied().or_else(|| self.locals.get(&(self.func_base[f.file], name)).copied())
    }
    fn free_in_scope(&self, name: &str, fi: usize) -> (Vec<usize>, &'static str, bool) {
        let Some(c) = self.free_by_name.get(name) else { return (vec![], "", false) };
        let c: Vec<usize> = c.iter().copied().filter(|&f| self.aux_ok(fi, self.funcs[f].file)).collect();
        if c.is_empty() { return (c, "", false); }
        let lang = self.parsed[fi].lang;
        let same: Vec<usize> = c.iter().copied().filter(|&f| self.funcs[f].file == fi).collect();
        if !same.is_empty() { return (same, "local", true); }
        // Go: names from another package are always qualified (`pkg.F`), so an import never brings a bare name into scope
        let imp: Vec<usize> = if lang == Lang::Go { vec![] } else { c.iter().copied().filter(|&f| self.imports_of[fi].contains(&self.funcs[f].file)).collect() };
        if !imp.is_empty() && imp.len() <= 3 { return (imp, "import", true); }
        // explicitly imported name re-exported by an imported package (`from flask import render_template`)
        if self.named[fi].contains_key(name) || self.named[fi].values().any(|v| *v == name) {
            let hop: Vec<usize> = c.iter().copied().filter(|&f| self.imports_of[fi].iter().any(|&m| self.imports_of[m].contains(&self.funcs[f].file))).collect();
            if !hop.is_empty() && hop.len() <= 3 { return (hop, "import", true); }
        }
        let pkg: Vec<usize> = c.iter().copied().filter(|&f| self.same_pkg(fi, self.funcs[f].file)).collect();
        if !pkg.is_empty() && pkg.len() <= 3 { return (pkg, "package", true); }
        if lang == Lang::Go { return (vec![], "", false); } // Go: unqualified names are always package-local
        if c.len() == 1 {
            // C/C++ link globally (headers), other languages need an import we could not see
            let strong = matches!(lang, Lang::C | Lang::Cpp) && matches!(self.parsed[self.funcs[c[0]].file].lang, Lang::C | Lang::Cpp);
            return (c, if strong { "unique" } else { "guess" }, strong);
        }
        (vec![], "", false)
    }
    fn type_of(&self, t: &str, fi: usize, depth: u32) -> T {
        if depth > 4 { return T::Unknown; }
        if let Some(callee) = t.strip_prefix("=call:") {
            let last = last_segment(callee);
            let cs = self.pick_class(&last, fi);
            if !cs.is_empty() { return T::Classes(cs, "typed"); }
            let (fs, _, _) = self.free_in_scope(&last, fi);
            for f in fs { if let Some(r) = self.rets.get(&f) { return self.type_of(r, self.funcs[f].file, depth + 1); } }
            if let Some(rest) = last.strip_prefix("New").filter(|r| r.len() > 1) { let cs = self.pick_class(rest, fi); if !cs.is_empty() { return T::Classes(cs, "typed"); } }
            let head = callee.split(|c| c == '.' || c == ':').next().unwrap_or("");
            if callee.contains('.') && BUILTIN_RECV.contains(&head) { return T::External; }
            return T::Unknown;
        }
        let n = norm_type(t);
        if n.is_empty() { return T::Unknown; }
        let cs = self.pick_class(&n, fi);
        if !cs.is_empty() { return T::Classes(cs, "typed"); }
        if self.class_by_name.contains_key(&n) { T::Unknown } else { T::External }
    }
    fn recv_type(&self, recv: &str, caller: usize, fi: usize) -> T {
        let r = recv.replace("?.", ".").replace("!!", "").replace("->", ".").replace("::", ".");
        let r = r.trim().trim_start_matches('*').trim_start_matches('&').trim_matches(|c| c == '(' || c == ')');
        let caller_cls: Vec<usize> = self.this_class(caller, fi);
        if matches!(r, "super()" | "super" | "base") { return if caller_cls.is_empty() { T::Unknown } else { T::Super(caller_cls) }; }
        if r.starts_with("super(") { return if caller_cls.is_empty() { T::Unknown } else { T::Super(caller_cls) }; }
        if r.is_empty() || r.contains(|c: char| c == '(' || c == '[' || c == ' ' || c == '"' || c == '\'' || c == '`' || c == '<' || c == '{') { return T::Unknown; }
        let mut segs: Vec<&str> = r.split('.').filter(|s| !s.is_empty()).collect();
        // Rust paths: `crate::a::b`, `self::a`, `super::a` -> resolve from the module name
        if self.parsed[fi].lang == Lang::Rust { while segs.len() > 1 && matches!(segs[0], "crate" | "self" | "super") { segs.remove(0); } }
        if segs.is_empty() { return T::Unknown; }
        let lang = self.parsed[fi].lang;
        let head = segs[0];
        let implicit_this = matches!(lang, Lang::Java | Lang::CSharp | Lang::Cpp | Lang::Kotlin);
        let mut cur = if SELF_NAMES.contains(&head) {
            if caller_cls.is_empty() { T::Unknown } else { T::Classes(caller_cls.clone(), "self") }
        } else if let Some(t) = self.local_type(caller, head) {
            self.type_of(t, fi, 0)
        } else if let Some((t, f)) = if implicit_this { self.field_type(&caller_cls, head) } else { None } {
            self.type_of(t, f, 0)
        } else if self.hidden_import(fi, caller, head) {
            T::Unknown
        } else if let Some(t) = if lang == Lang::Rust || self.named[fi].contains_key(head) || self.aliases[fi].contains_key(head) { self.imported_global(fi, head) } else { None } {
            // `use crate::events::HUB;` + `static HUB: LazyLock<Hub>` in the imported file
            self.type_of(t.0, t.1, 0)
        } else if let Some(files) = self.aliases[fi].get(head) {
            T::Module(files.clone())
        } else if !self.pick_class(head, fi).is_empty() {
            let cs = self.pick_class(head, fi);
            // a JS object that owns methods (`app`, `res`) is matched by name, not by a type: label it as such
            let how = if cs.iter().all(|&c| self.classes[c].kind == "object") { "owner" } else { "static" };
            T::Classes(cs, how)
        } else if let Some(files) = self.rust_mods.get(head).filter(|_| lang == Lang::Rust) {
            // `git::Repo::open`, `rules::check` -> the crate's own module file(s) named `head`
            T::Module(files.clone())
        } else if BUILTIN_RECV.contains(&head) {
            T::External
        } else { T::Unknown };
        // implicit-this languages: an unknown head that is neither a local nor a field is usually a parameter/var of an external type
        for seg in &segs[1..] {
            cur = match cur {
                T::Classes(cs, _) => {
                    if let Some((t, f)) = self.field_type(&cs, seg) { self.type_of(t, f, 0) }
                    else if let Some(m) = self.method_in(&cs, seg, false).into_iter().find(|m| self.rets.contains_key(m)) { self.type_of(self.rets[&m], self.funcs[m].file, 0) }
                    else if self.has_external_base(&cs) { T::External } else { T::Unknown }
                }
                T::Module(files) => {
                    let cs: Vec<usize> = self.class_by_name.get(*seg).map(|v| v.iter().copied().filter(|&c| files.contains(&self.classes[c].file)).collect()).unwrap_or_default();
                    if !cs.is_empty() { T::Classes(cs, "static") }
                    else {
                        // submodule: `pkg.sub.f()`
                        let sub: Vec<usize> = files.iter().flat_map(|&m| self.imports_of[m].iter().copied()).filter(|&f| {
                            let p = &self.parsed[f].path; let stem = p.rsplit('/').next().unwrap_or(p); stem.split('.').next() == Some(*seg) || dir_of(p).ends_with(&format!("/{seg}"))
                        }).collect();
                        if !sub.is_empty() { T::Module(sub) } else { T::Unknown }
                    }
                }
                other => other,
            };
        }
        cur
    }
    fn module_member(&self, files: &[usize], name: &str) -> Vec<usize> {
        let in_files = |fs: &dyn Fn(usize) -> bool| -> Vec<usize> {
            let mut v: Vec<usize> = self.free_by_name.get(name).map(|c| c.iter().copied().filter(|&f| fs(self.funcs[f].file)).collect()).unwrap_or_default();
            if v.is_empty() {
                if let Some(cs) = self.class_by_name.get(name) {
                    for &c in cs { if fs(self.classes[c].file) { v.extend(self.ctors.get(&c).cloned().unwrap_or_default()); } }
                }
            }
            v
        };
        let v = in_files(&|f| files.contains(&f));
        if !v.is_empty() { return v; }
        // CommonJS: `module.exports = app` where `app.handle = function ...` -> methods of an exported object
        let own: Vec<usize> = self.meth_by_name.get(name).map(|v| v.iter().copied().filter(|&m| files.contains(&self.funcs[m].file)
            && self.func_class[m].map(|ci| self.classes[ci].kind == "object").unwrap_or(false)).collect()).unwrap_or_default();
        if !own.is_empty() && own.len() <= 2 { return own; }
        // re-exported from a file the module imports (package __init__, index.js, Go package of several files)
        let hop: HashSet<usize> = files.iter().flat_map(|&m| self.imports_of[m].iter().copied()).collect();
        let v = in_files(&|f| hop.contains(&f));
        if v.len() <= 3 { v } else { vec![] }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve(parsed: &[Parsed], funcs: &[Func], func_base: &[usize], classes: &[Class], class_by_name: &HashMap<String, Vec<usize>>,
    imports_of: &[HashSet<usize>], ix: &Index, opts: ScanOpts) -> Resolved {
    let aux: Vec<Option<String>> = parsed.iter().map(|p| aux_root(&p.path)).collect();
    let mut r = R {
        parsed, funcs, func_base, classes, class_by_name, imports_of, opts, func_class: vec![None; funcs.len()],
        methods: HashMap::new(), free_by_name: HashMap::new(), meth_by_name: HashMap::new(), fields: HashMap::new(), locals: HashMap::new(),
        rets: HashMap::new(), aliases: vec![HashMap::new(); parsed.len()], named: vec![HashMap::new(); parsed.len()], aux,
        ctors: HashMap::new(), children: HashMap::new(), anc: vec![], rust_mods: HashMap::new(), ext: HashMap::new(),
    };
    // class of every method (prefer the class in the same file, then an imported/same-package one)
    for (i, f) in funcs.iter().enumerate() {
        if f.kind == "module" { continue; }
        match &f.class {
            None => r.free_by_name.entry(f.name.as_str()).or_default().push(i),
            Some(c) => {
                r.meth_by_name.entry(f.name.as_str()).or_default().push(i);
                let ci = class_by_name.get(c).and_then(|v| {
                    v.iter().copied().find(|&ci| classes[ci].file == f.file)
                        .or_else(|| v.iter().copied().find(|&ci| imports_of[f.file].contains(&classes[ci].file)))
                        .or_else(|| v.iter().copied().find(|&ci| dir_of(&parsed[classes[ci].file].path) == dir_of(&parsed[f.file].path)))
                        .or_else(|| v.first().copied())
                });
                r.func_class[i] = ci;
                if let Some(ci) = ci { r.methods.entry((ci, f.name.as_str())).or_default().push(i); }
            }
        }
    }
    const CTOR: &[&str] = &["__init__", "constructor", "new", "New", "init", "<init>"];
    for (ci, c) in classes.iter().enumerate() {
        let mut v: Vec<usize> = CTOR.iter().chain(std::iter::once(&c.name.as_str())).filter_map(|n| r.methods.get(&(ci, n))).flatten().copied().collect();
        if v.is_empty() {
            // JS constructor function `function View() {}` + `View.prototype.x = ...`, Go `NewFoo`
            if let Some(fs) = r.free_by_name.get(c.name.as_str()) { v.extend(fs.iter().copied().filter(|&f| funcs[f].file == c.file)); }
        }
        v.sort(); v.dedup();
        if !v.is_empty() { r.ctors.insert(ci, v); }
    }
    for (fi, p) in parsed.iter().enumerate() {
        for (cname, field, ty) in &p.fields {
            if let Some(v) = class_by_name.get(cname) {
                if let Some(ci) = v.iter().copied().find(|&ci| classes[ci].file == fi).or_else(|| v.first().copied()) {
                    r.fields.entry((ci, field.as_str())).or_insert(ty.as_str());
                }
            }
        }
        for (f, var, ty) in &p.binds { r.locals.entry((func_base[fi] + f, var.as_str())).or_insert(ty.as_str()); }
        for (f, ty) in &p.rets { r.rets.insert(func_base[fi] + f, ty.as_str()); }
        for imp in &p.imports {
            let (targets, _) = resolve_import(ix, parsed, fi, imp);
            if let Some(a) = &imp.alias { if !targets.is_empty() { r.aliases[fi].entry(a.clone()).or_default().extend(targets.iter().copied()); } }
            for nm in &imp.names {
                let (orig, local) = nm.split_once('=').unwrap_or((nm.as_str(), nm.as_str()));
                r.named[fi].insert(local, orig);
                // `from pkg import submodule` -> alias
                if p.lang == Lang::Python {
                    let one = RawImport { spec: format!("{}.{}", imp.spec, orig).trim_start_matches('.').to_string(), names: vec![], line: 0, alias: None };
                    let one = if imp.spec.starts_with('.') { RawImport { spec: format!("{}.{}", imp.spec, orig), ..one } } else { one };
                    let (t, _) = resolve_import(ix, parsed, fi, &one);
                    if !t.is_empty() && t.iter().all(|&x| !targets.contains(&x) || imp.names.len() == 1) { r.aliases[fi].entry(local.to_string()).or_default().extend(t); }
                }
            }
        }
    }
    for (fi, p) in parsed.iter().enumerate() { for (f, t) in &p.ext_recv { r.ext.insert(func_base[fi] + f, t.as_str()); } }
    for (fi, p) in parsed.iter().enumerate() {
        if p.lang != Lang::Rust { continue; }
        let stem = p.path.rsplit('/').next().unwrap_or(&p.path).trim_end_matches(".rs");
        let name = if matches!(stem, "mod" | "lib" | "main") { dir_of(&p.path).rsplit('/').next().unwrap_or("").to_string() } else { stem.to_string() };
        if !name.is_empty() { r.rust_mods.entry(name).or_default().push(fi); }
    }
    r.anc = (0..classes.len()).into_par_iter().map(|ci| r.compute_chain(ci)).collect();
    // direct bases only for the descendant index
    for (ci, c) in classes.iter().enumerate() {
        for b in &c.bases { for bi in r.pick_class(b, c.file).into_iter().take(1) { if bi != ci { r.children.entry(bi).or_default().push(ci); } } }
    }

    type EdgeMap = HashMap<(usize, usize), (u32, &'static str, u32)>;
    // every caller belongs to exactly one file, so per-file maps never share keys and can be built in parallel
    let r = &r;
    let per_file: Vec<(EdgeMap, EdgeMap, u32, u32)> = parsed.par_iter().enumerate().map(|(fi, p)| {
        let mut strong: EdgeMap = HashMap::new();
        let mut weak: EdgeMap = HashMap::new();
        let (mut unresolved, mut ambiguous) = (0u32, 0u32);
        let lang = p.lang;
        for c in &p.calls {
            let caller = func_base[fi] + c.caller;
            let name = c.name.strip_prefix('~').unwrap_or(&c.name);
            if name == "super" || name.is_empty() { unresolved += 1; continue; }
            let add = |map: &mut HashMap<(usize, usize), (u32, &'static str, u32)>, ts: &[usize], how: &'static str| {
                for &t in ts.iter().take(3) {
                    if t == caller && funcs[t].kind == "module" { continue; }
                    let e = map.entry((caller, t)).or_insert((c.line, how, 0)); e.2 += 1;
                }
            };
            let (targets, how, is_strong): (Vec<usize>, &'static str, bool) = match c.recv.as_deref() {
                Some(recv) => match r.recv_type(recv, caller, fi) {
                    T::Classes(cs, how0) => {
                        let m = r.method_in(&cs, name, false);
                        if !m.is_empty() { (m, how0, true) }
                        else if how0 == "static" && r.pick_class(name, fi).iter().any(|ci| r.ctors.contains_key(ci)) {
                            // `mod.Class()` / `Outer.Inner()` constructor
                            let ts: Vec<usize> = r.pick_class(name, fi).iter().filter_map(|ci| r.ctors.get(ci)).flatten().copied().collect();
                            (ts, "constructor", true)
                        }
                        else {
                            let d = if how0 == "self" { r.method_in_descendants(&cs, name) } else { vec![] };
                            if !d.is_empty() { (d, "virtual", true) } else { (vec![], "", false) }
                        }
                    }
                    T::Super(cs) => { let m = r.method_in(&cs, name, true); (m, "super", true) }
                    T::Module(files) => { let m = r.module_member(&files, name); (m, "import", true) }
                    T::External => (vec![], "", false),
                    T::Unknown => {
                        if c.scoped {
                            let (v, how, s) = r.free_in_scope(name, fi);
                            (v, how, s)
                        } else if COMMON_METHODS.contains(&name) {
                            (vec![], "", false)
                        } else {
                            // JS object that owns the method under the same name as the receiver (`app.use`, `res.status`)
                            let last = recv.rsplit('.').next().unwrap_or(recv);
                            let own: Vec<usize> = r.meth_by_name.get(name).map(|v| v.iter().copied().filter(|&m| {
                                lang.js_like() && funcs[m].class.as_deref() == Some(last) && r.func_class[m].map(|ci| classes[ci].kind == "object").unwrap_or(false)
                                    && r.aux_ok(fi, funcs[m].file)
                            }).collect()).unwrap_or_default();
                            if !own.is_empty() && own.len() <= 2 { (own, "owner", true) }
                            else {
                                let cands: Vec<usize> = r.meth_by_name.get(name).map(|v| v.iter().copied().filter(|&m| r.aux_ok(fi, funcs[m].file)).collect()).unwrap_or_default();
                                let imp: Vec<usize> = cands.iter().copied().filter(|&m| funcs[m].file == fi || imports_of[fi].contains(&funcs[m].file) || r.same_pkg(fi, funcs[m].file)).collect();
                                if !imp.is_empty() && imp.len() <= 2 { (imp, "guess", false) }
                                else if cands.len() == 1 { (cands, "guess", false) }
                                else { (vec![], "", false) }
                            }
                        }
                    }
                },
                None => {
                    // constructor `Foo()` / `new Foo()`
                    let cls = if c.ctor || !matches!(lang, Lang::C) { r.pick_class(name, fi) } else { vec![] };
                    let ct: Vec<usize> = cls.iter().filter_map(|ci| r.ctors.get(ci)).flatten().copied().collect();
                    if !ct.is_empty() { (ct, "constructor", true) }
                    else if c.ctor { (vec![], "", false) }
                    else {
                        let implicit_this = matches!(lang, Lang::Java | Lang::CSharp | Lang::Cpp | Lang::Kotlin);
                        let own: Vec<usize> = if implicit_this { r.method_in(&r.this_class(caller, fi), name, false) } else { vec![] };
                        if !own.is_empty() { (own, "self", true) } else { r.free_in_scope(name, fi) }
                    }
                }
            };
            if targets.is_empty() {
                if r.free_by_name.get(name).map(|v| v.len() > 1).unwrap_or(false) && c.recv.is_none() { ambiguous += 1; } else { unresolved += 1; }
                continue;
            }
            if is_strong { add(&mut strong, &targets, how); } else { add(&mut weak, &targets, how); }
        }
        (strong, weak, unresolved, ambiguous)
    }).collect();
    let (mut strong, mut weak, mut unresolved, mut ambiguous): (EdgeMap, EdgeMap, u32, u32) = (HashMap::new(), HashMap::new(), 0, 0);
    for (s, w, u, a) in per_file { strong.extend(s); weak.extend(w); unresolved += u; ambiguous += a; }
    for k in strong.keys() { weak.remove(k); }
    let to_vec = |m: HashMap<(usize, usize), (u32, &'static str, u32)>| -> Vec<Call> {
        let mut v: Vec<Call> = m.into_iter().map(|((from, to), (line, how, count))| Call { from, to, line, how, count }).collect();
        v.sort_by_key(|c| (c.from, c.to)); v
    };
    Resolved { calls: to_vec(strong), weak: to_vec(weak), unresolved, ambiguous }
}
