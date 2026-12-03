//! Repository scan: language detection, tree-sitter parsing, inventory, import graph,
//! static call graph, entry points, module layout and build-system detection.
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tree_sitter::{Node, Parser};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Lang { Python, JavaScript, TypeScript, Tsx, Java, Go, Rust, C, Cpp, CSharp, Kotlin }

impl Lang {
    pub fn label(self) -> &'static str {
        match self {
            Lang::Python => "Python", Lang::JavaScript => "JavaScript", Lang::TypeScript | Lang::Tsx => "TypeScript",
            Lang::Java => "Java", Lang::Go => "Go", Lang::Rust => "Rust", Lang::C => "C", Lang::Cpp => "C++",
            Lang::CSharp => "C#", Lang::Kotlin => "Kotlin",
        }
    }
    fn grammar(self) -> tree_sitter::Language {
        match self {
            Lang::Python => tree_sitter_python::LANGUAGE.into(),
            Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Lang::Java => tree_sitter_java::LANGUAGE.into(),
            Lang::Go => tree_sitter_go::LANGUAGE.into(),
            Lang::Rust => tree_sitter_rust::LANGUAGE.into(),
            Lang::C => tree_sitter_c::LANGUAGE.into(),
            Lang::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Lang::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
            Lang::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
        }
    }
    fn js_like(self) -> bool { matches!(self, Lang::JavaScript | Lang::TypeScript | Lang::Tsx) }
}

pub fn lang_of(path: &str) -> Option<Lang> {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase())?;
    Some(match ext.as_str() {
        "py" | "pyw" => Lang::Python,
        "js" | "mjs" | "cjs" | "jsx" => Lang::JavaScript,
        "ts" | "mts" | "cts" => Lang::TypeScript,
        "tsx" => Lang::Tsx,
        "java" => Lang::Java,
        "go" => Lang::Go,
        "rs" => Lang::Rust,
        "c" => Lang::C,
        "h" | "hh" | "hpp" | "hxx" | "cpp" | "cc" | "cxx" | "inl" | "ipp" => Lang::Cpp,
        "cs" => Lang::CSharp,
        "kt" | "kts" => Lang::Kotlin,
        _ => return None,
    })
}

const EXCLUDED_DIRS: &[&str] = &[
    "node_modules", "bower_components", "vendor", "vendors", "third_party", "thirdparty", "third-party", "external",
    "extern", "dist", "build", "builds", "out", "target", "bin", "obj", "__pycache__", "venv", "site-packages",
    "coverage", "generated", "_deps", "cmake-build-debug", "cmake-build-release", "pods",
];
const GENERATED_SUFFIXES: &[&str] = &[
    ".min.js", ".bundle.js", ".d.ts", ".pb.h", ".pb.cc", ".pb.go", "_pb2.py", "_pb2_grpc.py", ".g.cs",
    ".designer.cs", ".generated.h", ".generated.cpp",
];
const MAX_FILE_BYTES: u64 = 1024 * 1024;

// ------------------------------------------------------------------ output model

#[derive(Serialize, Clone)]
pub struct FileOut {
    pub path: String,
    pub lang: &'static str,
    pub lines: u32,
    pub module: usize,
    pub funcs: u32,
    pub classes: u32,
    pub parse_errors: bool,
}

#[derive(Serialize, Clone)]
pub struct Func {
    pub name: String,
    pub qual: String,
    pub class: Option<String>,
    pub file: usize,
    pub line: u32,
    pub end: u32,
    pub kind: &'static str, // function | method | module
}

#[derive(Serialize, Clone)]
pub struct Class {
    pub name: String,
    pub kind: String,
    pub file: usize,
    pub line: u32,
    pub end: u32,
    pub bases: Vec<String>,
    /// relation per base, same order: extends | implements | virtual | embeds | "" (decided later from the target kind)
    pub rels: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<String>,
    pub methods: u32,
}

#[derive(Serialize, Clone)]
pub struct Call { pub from: usize, pub to: usize, pub line: u32, pub how: &'static str, pub count: u32 }

#[derive(Serialize, Clone)]
pub struct FileEdge { pub from: usize, pub to: usize, pub spec: String }

#[derive(Serialize, Clone)]
pub struct Entry { pub func: usize, pub reason: String }

#[derive(Serialize, Clone, Default)]
pub struct Module {
    pub name: String,
    pub files: u32,
    pub lines: u32,
    pub funcs: u32,
    pub classes: u32,
    pub langs: BTreeMap<String, u32>,
}

#[derive(Serialize, Clone)]
pub struct ModuleEdge { pub from: usize, pub to: usize, pub weight: u32 }

#[derive(Serialize, Clone)]
pub struct BuildSystem { pub tool: String, pub file: String, pub commands: Vec<String> }

#[derive(Serialize, Clone, Default)]
pub struct Stats {
    pub files: u32,
    pub lines: u64,
    pub functions: u32,
    pub classes: u32,
    pub calls: u32,
    pub unresolved_calls: u32,
    pub ambiguous_calls: u32,
    pub file_edges: u32,
    pub skipped_files: u32,
    pub scan_ms: u64,
    pub parse_ms: u64,
}

#[derive(Serialize, Clone)]
pub struct Model {
    pub root: String,
    pub name: String,
    pub languages: Vec<(String, u32)>,
    pub build: Vec<BuildSystem>,
    pub files: Vec<FileOut>,
    pub modules: Vec<Module>,
    pub module_edges: Vec<ModuleEdge>,
    pub file_edges: Vec<FileEdge>,
    pub externals: Vec<(String, u32)>,
    pub funcs: Vec<Func>,
    pub classes: Vec<Class>,
    pub calls: Vec<Call>,
    pub entries: Vec<Entry>,
    pub stats: Stats,
    pub truncated: bool,
}

// ------------------------------------------------------------------ per-file extraction

#[allow(dead_code)]
struct RawImport { spec: String, names: Vec<String>, line: u32 }
struct RawCall { caller: usize, name: String, recv: Option<String>, line: u32, ctor: bool }
struct RawClass { name: String, kind: String, line: u32, end: u32, bases: Vec<(String, &'static str)>, members: Vec<String> }
struct RawFunc { name: String, class: Option<String>, line: u32, end: u32, kind: &'static str }

struct Parsed {
    path: String,
    lang: Lang,
    lines: u32,
    funcs: Vec<RawFunc>, // index 0 = <module>
    classes: Vec<RawClass>,
    imports: Vec<RawImport>,
    calls: Vec<RawCall>,
    impls: Vec<(String, String)>, // (type, trait)
    packages: Vec<String>,
    main_guard: bool,
    errors: bool,
}

fn text<'a>(n: Node, src: &'a [u8]) -> &'a str { n.utf8_text(src).unwrap_or("") }

fn line(n: Node) -> u32 { n.start_position().row as u32 + 1 }
fn end_line(n: Node) -> u32 { n.end_position().row as u32 + 1 }

fn strip_generic(s: &str) -> String {
    let s = s.trim().trim_start_matches('*').trim_start_matches('&').trim();
    let s = s.split('<').next().unwrap_or(s);
    let s = s.split('[').next().unwrap_or(s);
    s.trim().to_string()
}

fn last_segment(s: &str) -> String {
    let s = strip_generic(s);
    s.rsplit(|c| c == '.' || c == ':').next().unwrap_or(&s).to_string()
}

fn unquote(s: &str) -> String {
    s.trim().trim_matches(|c| c == '"' || c == '\'' || c == '`').to_string()
}

fn is_ident_kind(k: &str) -> bool {
    k == "identifier" || k.ends_with("_identifier") || k == "name" || k == "constant" || k == "this"
}

/// Method names so common on builtin/library types that resolving them by name alone would mostly be wrong.
const COMMON_METHODS: &[&str] = &[
    "append", "extend", "insert", "remove", "pop", "push", "clear", "copy", "update", "get", "set", "add", "discard",
    "keys", "values", "items", "setdefault", "sort", "reverse", "index", "count", "join", "split", "strip", "replace",
    "format", "encode", "decode", "startswith", "endswith", "lower", "upper", "read", "write", "close", "open", "flush",
    "map", "filter", "reduce", "forEach", "slice", "splice", "concat", "includes", "indexOf", "then", "catch", "finally",
    "toString", "valueOf", "hasOwnProperty", "length", "size", "len", "begin", "end", "find", "emplace_back", "push_back",
    "emplace", "erase", "at", "data", "c_str", "lock", "unlock", "wait", "notify", "send", "recv", "next", "iter",
    "unwrap", "expect", "clone", "to_string", "into", "as_ref", "equals", "hashCode", "getClass", "Add", "Remove", "Contains",
];

/// Last plain name of a callee expression (`a.b.c()` -> `c`), plus its receiver text when simple.
fn callee(n: Node, src: &[u8], depth: u32) -> Option<(String, Option<String>)> {
    if depth > 6 { return None; }
    let k = n.kind();
    if is_ident_kind(k) && n.named_child_count() == 0 {
        return Some((text(n, src).to_string(), None));
    }
    let field = match k {
        "attribute" => Some("attribute"),
        "member_expression" => Some("property"),
        "selector_expression" => Some("field"),
        "field_expression" => Some("field"),
        "scoped_identifier" | "qualified_identifier" | "member_access_expression" | "template_function"
        | "scoped_type_identifier" => Some("name"),
        "generic_type" | "generic_name" | "generic_function" => None,
        _ => None,
    };
    if let Some(f) = field {
        let target = n.child_by_field_name(f)?;
        let recv = ["object", "operand", "argument", "expression", "path", "scope", "value"].iter()
            .find_map(|o| n.child_by_field_name(o))
            .map(|r| text(r, src).to_string())
            .filter(|r| r.len() <= 40);
        let (name, _) = callee(target, src, depth + 1)?;
        return Some((name, recv));
    }
    match k {
        "generic_type" | "generic_name" | "generic_function" | "type_identifier" | "parenthesized_expression"
        | "non_null_expression" => {
            let c = n.named_child(0)?;
            callee(c, src, depth + 1)
        }
        _ => None,
    }
}

/// Names in an inheritance clause (`class A(B, mod.C)` -> B, C).
fn collect_bases(n: Node, src: &[u8], out: &mut Vec<String>) {
    let k = n.kind();
    if matches!(k, "type_arguments" | "type_argument_list" | "template_argument_list" | "keyword_argument" | "access_specifier" | "comment" | "value_arguments" | "argument_list") { return; }
    if matches!(k, "attribute" | "member_expression" | "scoped_identifier" | "qualified_identifier"
        | "scoped_type_identifier" | "qualified_name" | "nested_type_identifier") {
        let t = last_segment(text(n, src));
        if !t.is_empty() { out.push(t); }
        return;
    }
    if k == "subscript" {
        // Python `Generic[T]`, `Mapping[str, int]`: the base is the subscripted value
        if let Some(c) = n.child_by_field_name("value") { collect_bases(c, src, out); }
        return;
    }
    if matches!(k, "generic_type" | "generic_name" | "template_type") {
        if let Some(c) = n.named_child(0) { collect_bases(c, src, out); }
        return;
    }
    if is_ident_kind(k) && n.named_child_count() == 0 {
        let t = text(n, src);
        if !t.is_empty() && t != "object" { out.push(t.to_string()); }
        return;
    }
    let mut cur = n.walk();
    for c in n.named_children(&mut cur) { collect_bases(c, src, out); }
}

fn typed_bases(n: Node, src: &[u8], rel: &'static str, out: &mut Vec<(String, &'static str)>) {
    let mut v = vec![];
    if n.kind() == "argument_list" {
        // Python `class A(B, C, metaclass=M)`: the list itself is the base clause
        let mut cur = n.walk();
        for c in n.named_children(&mut cur) { collect_bases(c, src, &mut v); }
    } else { collect_bases(n, src, &mut v); }
    for b in v { if !out.iter().any(|(x, _)| *x == b) { out.push((b, rel)); } }
}

/// C++ `: public A, virtual protected B<T>` -> [(A, extends), (B, virtual)]
fn cpp_bases(clause: Node, src: &[u8], out: &mut Vec<(String, &'static str)>) {
    let mut virt = false;
    let mut cur = clause.walk();
    for c in clause.children(&mut cur) {
        match c.kind() {
            "," => virt = false,
            "virtual" => virt = true,
            "access_specifier" | ":" | "comment" => {}
            _ if c.is_named() => typed_bases(c, src, if virt { "virtual" } else { "extends" }, out),
            _ => {}
        }
    }
}

/// Name of a C/C++ function_definition from its declarator chain; returns (class, name).
fn c_function_name(n: Node, src: &[u8]) -> Option<(Option<String>, String)> {
    let mut d = n.child_by_field_name("declarator")?;
    for _ in 0..8 {
        match d.kind() {
            "function_declarator" | "pointer_declarator" | "reference_declarator" | "parenthesized_declarator"
            | "attributed_declarator" => {
                d = d.child_by_field_name("declarator").or_else(|| d.named_child(0))?;
            }
            "qualified_identifier" => {
                let full = text(d, src).replace(' ', "");
                let full = full.split('<').next().unwrap_or(&full).to_string();
                let mut parts: Vec<&str> = full.split("::").filter(|p| !p.is_empty()).collect();
                let name = parts.pop()?.to_string();
                let class = parts.last().map(|s| s.to_string());
                return Some((class, name));
            }
            "identifier" | "field_identifier" | "destructor_name" | "operator_name" => {
                return Some((None, text(d, src).to_string()));
            }
            "template_function" => {
                let nm = d.child_by_field_name("name")?;
                return Some((None, text(nm, src).to_string()));
            }
            _ => return None,
        }
    }
    None
}

/// Name for an anonymous JS function from where it is assigned.
fn js_assigned_name(n: Node, src: &[u8]) -> Option<String> {
    let p = n.parent()?;
    match p.kind() {
        "variable_declarator" => p.child_by_field_name("name").map(|x| text(x, src).to_string()),
        "assignment_expression" => {
            let left = p.child_by_field_name("left")?;
            callee(left, src, 0).map(|x| x.0)
        }
        "pair" => p.child_by_field_name("key").map(|x| unquote(text(x, src))),
        "public_field_definition" | "field_definition" => p.child_by_field_name("name").map(|x| text(x, src).to_string()),
        _ => None,
    }
    .filter(|s| !s.is_empty() && s.len() < 80)
}

#[derive(Clone, Copy)]
struct Ctx { class: Option<usize>, func: usize }

fn parse_file(path: &str, lang: Lang, source: &str, parser: &mut Parser) -> Parsed {
    let src = source.as_bytes();
    let lines = source.lines().count() as u32;
    let mut p = Parsed {
        path: path.to_string(), lang, lines,
        funcs: vec![RawFunc { name: "<module>".into(), class: None, line: 1, end: lines.max(1), kind: "module" }],
        classes: vec![], imports: vec![], calls: vec![], impls: vec![], packages: vec![], main_guard: false, errors: false,
    };
    if parser.set_language(&lang.grammar()).is_err() { p.errors = true; return p; }
    let Some(tree) = parser.parse(src, None) else { p.errors = true; return p; };
    let root = tree.root_node();
    p.errors = root.has_error();
    let mut class_names: Vec<String> = vec![];
    let mut stack: Vec<(Node, Ctx)> = vec![(root, Ctx { class: None, func: 0 })];
    while let Some((n, ctx)) = stack.pop() {
        let k = n.kind();
        let mut child_ctx = ctx;
        let mut skip_children = false;

        // ---- classes / containers
        let mut members: Vec<String> = vec![];
        let class_name: Option<(String, String, Vec<(String, &'static str)>)> = match (lang, k) {
            (Lang::Python, "class_definition") => n.child_by_field_name("name").map(|x| {
                let mut b = vec![];
                if let Some(s) = n.child_by_field_name("superclasses") { typed_bases(s, src, "extends", &mut b); }
                (text(x, src).to_string(), "class".to_string(), b)
            }),
            (l, "class_declaration" | "class" | "abstract_class_declaration" | "interface_declaration")
                if l.js_like() => {
                let name = n.child_by_field_name("name").map(|x| text(x, src).to_string()).or_else(|| js_assigned_name(n, src));
                name.map(|nm| {
                    let mut b = vec![];
                    let mut cur = n.walk();
                    for c in n.named_children(&mut cur) {
                        match c.kind() {
                            "class_heritage" => {
                                let mut c2 = c.walk();
                                let kids: Vec<Node> = c.named_children(&mut c2).collect();
                                let typed = kids.iter().any(|x| matches!(x.kind(), "extends_clause" | "implements_clause"));
                                if typed {
                                    for x in kids {
                                        match x.kind() { "extends_clause" => typed_bases(x, src, "extends", &mut b), "implements_clause" => typed_bases(x, src, "implements", &mut b), _ => {} }
                                    }
                                } else { typed_bases(c, src, "extends", &mut b); }
                            }
                            "extends_type_clause" | "extends_clause" => typed_bases(c, src, "extends", &mut b),
                            "implements_clause" => typed_bases(c, src, "implements", &mut b),
                            _ => {}
                        }
                    }
                    if let Some(body) = n.child_by_field_name("body") {
                        let mut c2 = body.walk();
                        for d in body.named_children(&mut c2) {
                            if matches!(d.kind(), "method_signature" | "abstract_method_signature") {
                                if let Some(x) = d.child_by_field_name("name") { members.push(text(x, src).to_string()); }
                            }
                        }
                    }
                    (nm, if k == "interface_declaration" { "interface" } else if k == "abstract_class_declaration" { "abstract class" } else { "class" }.to_string(), b)
                })
            }
            (Lang::Java, "class_declaration" | "interface_declaration" | "enum_declaration" | "record_declaration")
            | (Lang::CSharp, "class_declaration" | "interface_declaration" | "struct_declaration" | "record_declaration"
                | "enum_declaration") => n.child_by_field_name("name").map(|x| {
                let mut b = vec![];
                let mut cur = n.walk();
                for c in n.named_children(&mut cur) {
                    match c.kind() {
                        "superclass" => typed_bases(c, src, "extends", &mut b),
                        "super_interfaces" => typed_bases(c, src, "implements", &mut b),
                        "extends_interfaces" => typed_bases(c, src, "extends", &mut b),
                        "base_list" => typed_bases(c, src, if k == "struct_declaration" { "implements" } else { "" }, &mut b),
                        _ => {}
                    }
                }
                (text(x, src).to_string(), k.trim_end_matches("_declaration").to_string(), b)
            }),
            (Lang::Kotlin, "class_declaration" | "object_declaration" | "companion_object") => {
                let nm = n.child_by_field_name("name").map(|x| text(x, src).to_string())
                    .or_else(|| if k == "companion_object" { Some("Companion".to_string()) } else { None });
                nm.map(|nm| {
                    let mut b = vec![];
                    let mut kind = if k == "class_declaration" { "class" } else { "object" };
                    let mut cur = n.walk();
                    for c in n.children(&mut cur) {
                        match c.kind() {
                            "interface" => kind = "interface",
                            "modifiers" => { let t = text(c, src); if t.contains("enum") { kind = "enum"; } else if t.contains("abstract") && kind == "class" { kind = "abstract class"; } }
                            "delegation_specifiers" => {
                                let mut c2 = c.walk();
                                for d in c.named_children(&mut c2) {
                                    let inner = d.named_child(0).unwrap_or(d);
                                    let rel = if inner.kind() == "constructor_invocation" { "extends" } else { "implements" };
                                    typed_bases(inner, src, rel, &mut b);
                                }
                            }
                            _ => {}
                        }
                    }
                    (nm, kind.to_string(), b)
                })
            }
            (Lang::Cpp | Lang::C, "class_specifier" | "struct_specifier") if n.child_by_field_name("body").is_some() => {
                n.child_by_field_name("name").map(|x| {
                    let mut b = vec![];
                    let mut cur = n.walk();
                    for c in n.named_children(&mut cur) {
                        if c.kind() == "base_class_clause" { cpp_bases(c, src, &mut b); }
                    }
                    // member function declarations (`virtual void draw() = 0;`) so overrides work for header-only classes
                    if let Some(body) = n.child_by_field_name("body") {
                        let mut c2 = body.walk();
                        for d in body.named_children(&mut c2) {
                            if !matches!(d.kind(), "field_declaration" | "declaration") { continue; }
                            let mut decl = d.child_by_field_name("declarator");
                            while let Some(x) = decl {
                                if x.kind() == "function_declarator" {
                                    if let Some(nm) = x.child_by_field_name("declarator") { let t = last_segment(text(nm, src)); if !t.is_empty() && !members.contains(&t) { members.push(t); } }
                                    break;
                                }
                                decl = x.child_by_field_name("declarator");
                            }
                        }
                    }
                    (last_segment(text(x, src)), k.trim_end_matches("_specifier").to_string(), b)
                })
            }
            (Lang::Go, "type_spec") => {
                let t = n.child_by_field_name("type");
                let tk = t.map(|t| t.kind()).unwrap_or("");
                if tk == "struct_type" || tk == "interface_type" {
                    let t = t.unwrap();
                    let mut b = vec![];
                    let mut stack2 = vec![t];
                    while let Some(x) = stack2.pop() {
                        match x.kind() {
                            "field_declaration" => {
                                if x.child_by_field_name("name").is_none() {
                                    if let Some(ty) = x.child_by_field_name("type") { typed_bases(ty, src, "embeds", &mut b); }
                                }
                            }
                            "type_elem" | "constraint_elem" | "interface_type_name" => typed_bases(x, src, "embeds", &mut b),
                            "method_elem" | "method_spec" => { if let Some(m) = x.child_by_field_name("name") { members.push(text(m, src).to_string()); } }
                            _ => { let mut c2 = x.walk(); for c in x.named_children(&mut c2) { stack2.push(c); } }
                        }
                    }
                    n.child_by_field_name("name").map(|x| (text(x, src).to_string(),
                        if tk == "struct_type" { "struct" } else { "interface" }.to_string(), b))
                } else { None }
            }
            (Lang::Rust, "struct_item" | "enum_item" | "trait_item") => n.child_by_field_name("name").map(|x| {
                let mut b = vec![];
                if k == "trait_item" { if let Some(bb) = n.child_by_field_name("bounds") { typed_bases(bb, src, "extends", &mut b); } }
                (text(x, src).to_string(), k.trim_end_matches("_item").to_string(), b)
            }),
            _ => None,
        };
        if let Some((name, kind, bases)) = class_name {
            p.classes.push(RawClass { name: name.clone(), kind, line: line(n), end: end_line(n), bases, members });
            class_names.push(name);
            child_ctx.class = Some(class_names.len() - 1);
        }
        if lang == Lang::Rust && k == "impl_item" {
            if let Some(t) = n.child_by_field_name("type") {
                let ty = strip_generic(text(t, src));
                if let Some(tr) = n.child_by_field_name("trait") { p.impls.push((ty.clone(), last_segment(text(tr, src)))); }
                class_names.push(ty);
                child_ctx.class = Some(class_names.len() - 1);
            }
        }

        // ---- functions
        let func: Option<(Option<String>, String)> = match (lang, k) {
            (Lang::Python, "function_definition") => n.child_by_field_name("name").map(|x| (None, text(x, src).to_string())),
            (l, "function_declaration" | "generator_function_declaration" | "method_definition") if l.js_like() =>
                n.child_by_field_name("name").map(|x| (None, unquote(text(x, src)))),
            (l, "function_expression" | "arrow_function" | "function") if l.js_like() =>
                n.child_by_field_name("name").map(|x| text(x, src).to_string()).or_else(|| js_assigned_name(n, src)).map(|s| (None, s)),
            (Lang::Java, "method_declaration" | "constructor_declaration")
            | (Lang::CSharp, "method_declaration" | "constructor_declaration" | "local_function_statement") =>
                n.child_by_field_name("name").map(|x| (None, text(x, src).to_string())),
            (Lang::Go, "function_declaration") => n.child_by_field_name("name").map(|x| (None, text(x, src).to_string())),
            (Lang::Go, "method_declaration") => n.child_by_field_name("name").map(|x| {
                let recv = n.child_by_field_name("receiver").and_then(|r| {
                    let t = text(r, src).trim_matches(|c| c == '(' || c == ')').to_string();
                    t.split_whitespace().last().map(strip_generic)
                });
                (recv, text(x, src).to_string())
            }),
            (Lang::Kotlin, "function_declaration") => n.child_by_field_name("name").map(|x| (None, text(x, src).to_string())),
            (Lang::Rust, "function_item") => n.child_by_field_name("name").map(|x| (None, text(x, src).to_string())),
            (Lang::C | Lang::Cpp, "function_definition") => c_function_name(n, src),
            _ => None,
        };
        if let Some((explicit_class, name)) = func {
            let class = explicit_class.or_else(|| child_ctx.class.map(|i| class_names[i].clone()));
            let kind = if class.is_some() { "method" } else { "function" };
            p.funcs.push(RawFunc { name, class, line: line(n), end: end_line(n), kind });
            child_ctx.func = p.funcs.len() - 1;
            // a nested class's methods belong to that class, a function body is not a class scope
            child_ctx.class = None;
            if let Some(c) = &p.funcs.last().unwrap().class {
                class_names.push(c.clone());
                child_ctx.class = Some(class_names.len() - 1);
            }
        }

        // ---- imports
        match (lang, k) {
            (Lang::Python, "import_statement") => {
                let mut cur = n.walk();
                for c in n.named_children(&mut cur) {
                    let t = if c.kind() == "aliased_import" { c.child_by_field_name("name").map(|x| text(x, src)) } else { Some(text(c, src)) };
                    if let Some(t) = t { p.imports.push(RawImport { spec: t.to_string(), names: vec![], line: line(n) }); }
                }
                skip_children = true;
            }
            (Lang::Python, "import_from_statement") => {
                let module = n.child_by_field_name("module_name").map(|x| text(x, src).to_string()).unwrap_or_default();
                let mut names = vec![];
                let mut cur = n.walk();
                for c in n.children_by_field_name("name", &mut cur) {
                    let t = if c.kind() == "aliased_import" { c.child_by_field_name("name").map(|x| text(x, src)) } else { Some(text(c, src)) };
                    if let Some(t) = t { names.push(t.to_string()); }
                }
                p.imports.push(RawImport { spec: module, names, line: line(n) });
                skip_children = true;
            }
            (Lang::Python, "if_statement") => {
                if let Some(c) = n.child_by_field_name("condition") {
                    let t = text(c, src);
                    if t.contains("__name__") && t.contains("__main__") { p.main_guard = true; }
                }
            }
            (l, "import_statement" | "export_statement") if l.js_like() => {
                if let Some(s) = n.child_by_field_name("source") {
                    p.imports.push(RawImport { spec: unquote(text(s, src)), names: vec![], line: line(n) });
                }
            }
            (Lang::Java, "import_declaration") => {
                let t = text(n, src).trim_start_matches("import").trim().trim_start_matches("static").trim().trim_end_matches(';').trim();
                p.imports.push(RawImport { spec: t.to_string(), names: vec![], line: line(n) });
                skip_children = true;
            }
            (Lang::Java, "package_declaration") => {
                let t = text(n, src).trim_start_matches("package").trim().trim_end_matches(';').trim();
                p.packages.push(t.to_string());
                skip_children = true;
            }
            (Lang::Kotlin, "import") => {
                let t = text(n, src).trim_start_matches("import").trim();
                let t = t.split(" as ").next().unwrap_or(t).trim().to_string();
                p.imports.push(RawImport { spec: t, names: vec![], line: line(n) });
                skip_children = true;
            }
            (Lang::Kotlin, "package_header") => {
                if let Some(c) = n.named_child(0) { p.packages.push(text(c, src).to_string()); }
                skip_children = true;
            }
            (Lang::Go, "import_spec") => {
                if let Some(s) = n.child_by_field_name("path") {
                    p.imports.push(RawImport { spec: unquote(text(s, src)), names: vec![], line: line(n) });
                }
                skip_children = true;
            }
            (Lang::Go, "package_clause") => {
                if let Some(c) = n.named_child(0) { p.packages.push(text(c, src).to_string()); }
                skip_children = true;
            }
            (Lang::Rust, "use_declaration") => {
                if let Some(a) = n.child_by_field_name("argument") {
                    p.imports.push(RawImport { spec: text(a, src).replace(char::is_whitespace, ""), names: vec![], line: line(n) });
                }
                skip_children = true;
            }
            (Lang::Rust, "mod_item") if n.child_by_field_name("body").is_none() => {
                if let Some(nm) = n.child_by_field_name("name") {
                    p.imports.push(RawImport { spec: format!("mod:{}", text(nm, src)), names: vec![], line: line(n) });
                }
            }
            (Lang::C | Lang::Cpp, "preproc_include") => {
                if let Some(s) = n.child_by_field_name("path") {
                    if s.kind() == "string_literal" {
                        p.imports.push(RawImport { spec: unquote(text(s, src)), names: vec![], line: line(n) });
                    }
                }
                skip_children = true;
            }
            (Lang::CSharp, "using_directive") => {
                let t = text(n, src).trim_start_matches("global").trim().trim_start_matches("using").trim()
                    .trim_start_matches("static").trim().trim_end_matches(';').trim().to_string();
                let t = t.rsplit('=').next().unwrap_or(&t).trim().to_string();
                p.imports.push(RawImport { spec: t, names: vec![], line: line(n) });
                skip_children = true;
            }
            (Lang::CSharp, "namespace_declaration" | "file_scoped_namespace_declaration") => {
                if let Some(nm) = n.child_by_field_name("name") { p.packages.push(text(nm, src).to_string()); }
            }
            _ => {}
        }

        // ---- calls
        let call: Option<(Node, bool)> = match (lang, k) {
            (Lang::Python, "call") => n.child_by_field_name("function").map(|f| (f, false)),
            (l, "call_expression") if l.js_like() => n.child_by_field_name("function").map(|f| (f, false)),
            (l, "new_expression") if l.js_like() => n.child_by_field_name("constructor").map(|f| (f, true)),
            (Lang::Java, "method_invocation") => n.child_by_field_name("name").map(|f| (f, false)),
            (Lang::Java | Lang::CSharp, "object_creation_expression") => n.child_by_field_name("type").map(|f| (f, true)),
            (Lang::Go | Lang::Rust | Lang::C | Lang::Cpp, "call_expression") => n.child_by_field_name("function").map(|f| (f, false)),
            (Lang::Cpp, "new_expression") => n.child_by_field_name("type").map(|f| (f, true)),
            (Lang::CSharp, "invocation_expression") => n.child_by_field_name("function").map(|f| (f, false)),
            (Lang::Kotlin, "call_expression") => n.named_child(0).map(|f| (f, false)),
            _ => None,
        };
        if let Some((f, ctor)) = call {
            // JS require()/import()
            if lang.js_like() && (text(f, src) == "require" || f.kind() == "import") {
                if let Some(a) = n.child_by_field_name("arguments").and_then(|a| a.named_child(0)) {
                    if a.kind() == "string" || a.kind() == "template_string" {
                        p.imports.push(RawImport { spec: unquote(text(a, src)), names: vec![], line: line(n) });
                    }
                }
            } else if let Some((name, mut recv)) = callee(f, src, 0) {
                if lang == Lang::Java {
                    recv = n.child_by_field_name("object").map(|o| text(o, src).to_string()).filter(|r| r.len() <= 40);
                }
                if !name.is_empty() && name.len() < 100 {
                    p.calls.push(RawCall { caller: ctx.func, name: last_segment(&name), recv, line: line(n), ctor });
                }
            }
        }

        if !skip_children {
            let mut cur = n.walk();
            let kids: Vec<Node> = n.named_children(&mut cur).collect();
            for c in kids.into_iter().rev() { stack.push((c, child_ctx)); }
        }
    }
    p
}

// ------------------------------------------------------------------ repository walk

pub fn list_files(root: &Path, max_files: usize) -> (Vec<(String, Lang)>, u32, bool) {
    let mut out = vec![];
    let mut skipped = 0u32;
    let mut truncated = false;
    let walker = ignore::WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| {
            if e.depth() == 0 { return true; }
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            !(e.file_type().map(|t| t.is_dir()).unwrap_or(false) && EXCLUDED_DIRS.contains(&name.as_str()))
        })
        .build();
    for ent in walker.flatten() {
        if !ent.file_type().map(|t| t.is_file()).unwrap_or(false) { continue; }
        let Ok(rel) = ent.path().strip_prefix(root) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/");
        let lower = rel.to_ascii_lowercase();
        let Some(lang) = lang_of(&lower) else { continue };
        if GENERATED_SUFFIXES.iter().any(|s| lower.ends_with(s)) { skipped += 1; continue; }
        if ent.metadata().map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true) { skipped += 1; continue; }
        if out.len() >= max_files { truncated = true; skipped += 1; continue; }
        out.push((rel, lang));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    (out, skipped, truncated)
}

fn module_of(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() == 1 { return "(root)".into(); }
    let first = parts[0];
    let container = matches!(first.to_ascii_lowercase().as_str(),
        "src" | "lib" | "libs" | "packages" | "apps" | "crates" | "cmd" | "internal" | "pkg" | "source" | "sources"
        | "modules" | "components" | "projects" | "services");
    if container && parts.len() > 2 { format!("{}/{}", first, parts[1]) } else { first.to_string() }
}

fn read_text(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.iter().take(4096).any(|&b| b == 0) { return None; }
    let s = String::from_utf8_lossy(&bytes);
    let s = s.strip_prefix('\u{feff}').unwrap_or(&s).to_string();
    // minified bundles are not useful structure
    let lines = s.lines().count().max(1);
    if s.len() / lines > 400 && s.len() > 20_000 { return None; }
    Some(s)
}

// ------------------------------------------------------------------ build systems

pub fn detect_build(root: &Path) -> Vec<BuildSystem> {
    let mut out = vec![];
    let mut add = |tool: &str, file: String, cmds: Vec<String>| {
        if !out.iter().any(|b: &BuildSystem| b.tool == tool) { out.push(BuildSystem { tool: tool.into(), file, commands: cmds }); }
    };
    let mut candidates: Vec<PathBuf> = vec![];
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_file() { candidates.push(p); } else if p.is_dir() {
                let n = e.file_name().to_string_lossy().to_ascii_lowercase();
                if n.starts_with('.') || EXCLUDED_DIRS.contains(&n.as_str()) { continue; }
                if let Ok(rd2) = std::fs::read_dir(&p) { for e2 in rd2.flatten() { if e2.path().is_file() { candidates.push(e2.path()); } } }
            }
        }
    }
    candidates.sort_by_key(|p| p.components().count());
    for p in candidates {
        let rel = p.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".sln") || lower.ends_with(".slnx") {
            add("MSBuild / dotnet", rel.clone(), vec![format!("dotnet build \"{rel}\""), format!("msbuild \"{rel}\" /m")]);
        } else if lower.ends_with(".csproj") || lower.ends_with(".fsproj") {
            add("dotnet", rel.clone(), vec![format!("dotnet build \"{rel}\""), "dotnet test".into()]);
        } else if lower.ends_with(".vcxproj") {
            add("MSBuild", rel.clone(), vec![format!("msbuild \"{rel}\" /m")]);
        } else if lower == "cmakelists.txt" {
            add("CMake", rel, vec!["cmake -S . -B build".into(), "cmake --build build".into()]);
        } else if lower == "meson.build" {
            add("Meson", rel, vec!["meson setup build".into(), "meson compile -C build".into()]);
        } else if lower == "makefile" {
            add("Make", rel, vec!["make".into()]);
        } else if lower == "cargo.toml" {
            add("Cargo", rel, vec!["cargo build".into(), "cargo test".into()]);
        } else if lower == "go.mod" {
            add("Go", rel, vec!["go build ./...".into(), "go test ./...".into()]);
        } else if lower == "package.json" && !rel.contains('/') {
            let mut cmds = vec!["npm install".into()];
            if let Some(v) = std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) {
                if let Some(sc) = v.get("scripts").and_then(|s| s.as_object()) {
                    for k in ["build", "test", "start", "dev", "lint"] { if sc.contains_key(k) { cmds.push(format!("npm run {k}")); } }
                }
            }
            add("npm", rel, cmds);
        } else if lower == "pyproject.toml" || lower == "setup.py" || lower == "setup.cfg" || lower == "requirements.txt" {
            add("Python", rel, vec!["python -m pip install -e .".into(), "python -m pytest".into()]);
        } else if lower == "pom.xml" {
            add("Maven", rel, vec!["mvn package".into()]);
        } else if lower == "build.gradle" || lower == "build.gradle.kts" {
            add("Gradle", rel, vec!["gradle build".into()]);
        }
    }
    out
}

// ------------------------------------------------------------------ resolution helpers

fn norm_join(dir: &str, rel: &str) -> String {
    let mut parts: Vec<&str> = if dir.is_empty() { vec![] } else { dir.split('/').collect() };
    for seg in rel.split('/') {
        match seg { "" | "." => {}, ".." => { parts.pop(); }, s => parts.push(s) }
    }
    parts.join("/")
}

fn dir_of(path: &str) -> &str { path.rsplit_once('/').map(|(d, _)| d).unwrap_or("") }

struct Index<'a> {
    by_path: HashMap<&'a str, usize>,
    py_mod: HashMap<String, Vec<usize>>,
    by_dir: HashMap<&'a str, Vec<usize>>,
    by_suffix_name: HashMap<String, Vec<usize>>,
    namespaces: HashMap<String, Vec<usize>>,
    go_module: Option<String>,
}

fn build_index<'a>(parsed: &'a [Parsed], root: &Path) -> Index<'a> {
    let mut ix = Index { by_path: HashMap::new(), py_mod: HashMap::new(), by_dir: HashMap::new(), by_suffix_name: HashMap::new(),
        namespaces: HashMap::new(), go_module: None };
    for (i, p) in parsed.iter().enumerate() {
        ix.by_path.insert(p.path.as_str(), i);
        ix.by_dir.entry(dir_of(&p.path)).or_default().push(i);
        let name = p.path.rsplit('/').next().unwrap_or(&p.path).to_ascii_lowercase();
        ix.by_suffix_name.entry(name).or_default().push(i);
        if p.lang == Lang::Python {
            let stem = p.path.trim_end_matches(".pyw").trim_end_matches(".py");
            let stem = stem.strip_suffix("/__init__").unwrap_or(stem);
            let parts: Vec<&str> = stem.split('/').collect();
            for s in 0..parts.len() { ix.py_mod.entry(parts[s..].join(".")).or_default().push(i); }
        }
        for ns in &p.packages { ix.namespaces.entry(ns.clone()).or_default().push(i); }
    }
    if let Ok(gm) = std::fs::read_to_string(root.join("go.mod")) {
        ix.go_module = gm.lines().find_map(|l| l.trim().strip_prefix("module ").map(|m| m.trim().to_string()));
    }
    ix
}

fn resolve_import(ix: &Index, parsed: &[Parsed], fi: usize, imp: &RawImport) -> (Vec<usize>, Option<String>) {
    let p = &parsed[fi];
    let dir = dir_of(&p.path);
    match p.lang {
        Lang::Python => {
            let spec = imp.spec.as_str();
            let (base, rest) = if spec.starts_with('.') {
                let dots = spec.chars().take_while(|c| *c == '.').count();
                let mut d = dir.to_string();
                for _ in 1..dots { d = dir_of(&d).to_string(); }
                (d.replace('/', "."), spec[dots..].to_string())
            } else { (String::new(), spec.to_string()) };
            let full = |m: &str| -> String {
                [base.as_str(), m].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(".")
            };
            let mut found = vec![];
            let try_mod = |m: &str| -> Option<usize> {
                let c = ix.py_mod.get(m)?;
                if c.len() == 1 { return Some(c[0]); }
                // prefer the shortest path (closest to a source root)
                c.iter().copied().min_by_key(|&i| parsed[i].path.len())
            };
            for nm in &imp.names {
                let m = full(&if rest.is_empty() { nm.clone() } else { format!("{rest}.{nm}") });
                if let Some(i) = try_mod(&m) { found.push(i); }
            }
            if found.is_empty() {
                let m = full(&rest);
                if !m.is_empty() { if let Some(i) = try_mod(&m) { found.push(i); } }
            }
            if found.is_empty() && !spec.starts_with('.') {
                return (vec![], Some(spec.split('.').next().unwrap_or(spec).to_string()));
            }
            (found, None)
        }
        Lang::JavaScript | Lang::TypeScript | Lang::Tsx => {
            let spec = imp.spec.as_str();
            if !(spec.starts_with('.') || spec.starts_with('/')) {
                let pkg = if spec.starts_with('@') { spec.splitn(3, '/').take(2).collect::<Vec<_>>().join("/") }
                    else { spec.split('/').next().unwrap_or(spec).to_string() };
                return (vec![], Some(pkg));
            }
            let base = norm_join(dir, spec.trim_start_matches('/'));
            let base_noext = base.trim_end_matches(".js").trim_end_matches(".mjs").trim_end_matches(".cjs").to_string();
            let exts = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
            for b in [&base, &base_noext] {
                for e in exts { if let Some(&i) = ix.by_path.get(format!("{b}{e}").as_str()) { return (vec![i], None); } }
                for e in &exts[1..] { if let Some(&i) = ix.by_path.get(format!("{b}/index{e}").as_str()) { return (vec![i], None); } }
            }
            (vec![], None)
        }
        Lang::Java | Lang::Kotlin => {
            let spec = imp.spec.trim_end_matches(".*");
            for ext in ["java", "kt"] {
                let rel = format!("{}.{ext}", spec.replace('.', "/"));
                if let Some(&i) = ix.by_path.iter().find(|(k, _)| k.ends_with(&rel)).map(|(_, v)| v) { return (vec![i], None); }
            }
            if imp.spec.ends_with(".*") {
                if let Some(v) = ix.namespaces.get(spec) { return (v.iter().copied().take(12).collect(), None); }
            }
            (vec![], Some(spec.split('.').take(2).collect::<Vec<_>>().join(".")))
        }
        Lang::Go => {
            if let Some(m) = &ix.go_module {
                if let Some(rest) = imp.spec.strip_prefix(m.as_str()) {
                    let d = rest.trim_start_matches('/');
                    if let Some(v) = ix.by_dir.get(d) {
                        return (v.iter().copied().filter(|&i| parsed[i].lang == Lang::Go && !parsed[i].path.ends_with("_test.go")).take(12).collect(), None);
                    }
                    return (vec![], None);
                }
            }
            (vec![], Some(imp.spec.clone()))
        }
        Lang::Rust => {
            let spec = imp.spec.as_str();
            let file_name = p.path.rsplit('/').next().unwrap_or("");
            let own_dir = if matches!(file_name, "mod.rs" | "lib.rs" | "main.rs") { dir.to_string() }
                else { format!("{}{}", if dir.is_empty() { String::new() } else { format!("{dir}/") }, file_name.trim_end_matches(".rs")) };
            let try_paths = |d: &str, segs: &[&str]| -> Option<usize> {
                for n in (1..=segs.len()).rev() {
                    let b = norm_join(d, &segs[..n].join("/"));
                    for cand in [format!("{b}.rs"), format!("{b}/mod.rs")] {
                        if let Some(&i) = ix.by_path.get(cand.as_str()) { return Some(i); }
                    }
                }
                None
            };
            if let Some(m) = spec.strip_prefix("mod:") {
                return (try_paths(&own_dir, &[m]).into_iter().collect(), None);
            }
            let segs: Vec<&str> = spec.split("::").filter(|s| !s.starts_with('{') && !s.is_empty()).collect();
            if segs.is_empty() { return (vec![], None); }
            match segs[0] {
                "crate" => {
                    // crate root: nearest ancestor with lib.rs or main.rs
                    let mut d = dir.to_string();
                    loop {
                        let has_root = ix.by_path.contains_key(format!("{}lib.rs", if d.is_empty() { String::new() } else { format!("{d}/") }).as_str())
                            || ix.by_path.contains_key(format!("{}main.rs", if d.is_empty() { String::new() } else { format!("{d}/") }).as_str());
                        if has_root || d.is_empty() { break; }
                        d = dir_of(&d).to_string();
                    }
                    (try_paths(&d, &segs[1..]).into_iter().collect(), None)
                }
                "self" => (try_paths(&own_dir, &segs[1..]).into_iter().collect(), None),
                "super" => (try_paths(dir_of(&own_dir), &segs[1..]).into_iter().collect(), None),
                "std" | "core" | "alloc" => (vec![], None),
                other => (vec![], Some(other.to_string())),
            }
        }
        Lang::C | Lang::Cpp => {
            let rel = norm_join(dir, &imp.spec);
            if let Some(&i) = ix.by_path.get(rel.as_str()) { return (vec![i], None); }
            let name = imp.spec.rsplit('/').next().unwrap_or(&imp.spec).to_ascii_lowercase();
            if let Some(c) = ix.by_suffix_name.get(&name) {
                let want = imp.spec.to_ascii_lowercase();
                let mut c: Vec<usize> = c.iter().copied().filter(|&i| parsed[i].path.to_ascii_lowercase().ends_with(&want)).collect();
                // closest directory first
                c.sort_by_key(|&i| { let pp = &parsed[i].path; let common = pp.chars().zip(p.path.chars()).take_while(|(a, b)| a == b).count(); usize::MAX - common });
                if let Some(&i) = c.first() { return (vec![i], None); }
            }
            (vec![], Some(imp.spec.clone()))
        }
        Lang::CSharp => {
            if let Some(v) = ix.namespaces.get(&imp.spec) { return (v.iter().copied().filter(|&i| i != fi).take(12).collect(), None); }
            (vec![], Some(imp.spec.split('.').take(2).collect::<Vec<_>>().join(".")))
        }
    }
}

// ------------------------------------------------------------------ entry points

fn package_json_entries(root: &Path) -> Vec<(String, String)> {
    let mut out = vec![];
    let Some(v) = std::fs::read_to_string(root.join("package.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) else { return out };
    if let Some(m) = v.get("main").and_then(|m| m.as_str()) { out.push((m.to_string(), "package.json main".into())); }
    match v.get("bin") {
        Some(serde_json::Value::String(s)) => out.push((s.clone(), "package.json bin".into())),
        Some(serde_json::Value::Object(o)) => for (k, s) in o { if let Some(s) = s.as_str() { out.push((s.to_string(), format!("package.json bin ({k})"))); } },
        _ => {}
    }
    if let Some(sc) = v.get("scripts").and_then(|s| s.as_object()) {
        for key in ["start", "dev", "serve"] {
            if let Some(cmd) = sc.get(key).and_then(|c| c.as_str()) {
                for tok in cmd.split_whitespace() {
                    let t = tok.trim_matches(|c| c == '"' || c == '\'');
                    if lang_of(t).is_some() { out.push((t.to_string(), format!("npm run {key}"))); break; }
                }
            }
        }
    }
    out
}

fn python_script_entries(root: &Path) -> Vec<(String, String, String)> {
    // [project.scripts] name = "pkg.mod:func"  and  console_scripts in setup.py/setup.cfg
    let mut out = vec![];
    for f in ["pyproject.toml", "setup.cfg", "setup.py"] {
        let Ok(s) = std::fs::read_to_string(root.join(f)) else { continue };
        let mut in_scripts = f != "pyproject.toml";
        for l in s.lines() {
            let t = l.trim();
            if f == "pyproject.toml" && t.starts_with('[') { in_scripts = t == "[project.scripts]" || t == "[tool.poetry.scripts]"; continue; }
            if !in_scripts { continue; }
            let t = t.trim_matches(|c| c == ',' || c == '"' || c == '\'' || c == '[' || c == ']');
            if let Some((name, target)) = t.split_once('=') {
                let target = target.trim().trim_matches(|c| c == '"' || c == '\'' || c == ',');
                if let Some((m, func)) = target.split_once(':') {
                    let m = m.trim();
                    if !m.is_empty() && m.chars().all(|c| c.is_alphanumeric() || c == '.' || c == '_') {
                        out.push((m.to_string(), func.trim().to_string(), format!("console script `{}`", name.trim())));
                    }
                }
            }
        }
    }
    out
}

// ------------------------------------------------------------------ main entry

pub fn scan(root: &Path, max_files: usize) -> Model {
    let t0 = Instant::now();
    let root = root.to_path_buf();
    let (files, skipped, truncated) = list_files(&root, max_files);

    let tp = Instant::now();
    let parsed: Vec<Parsed> = files
        .par_iter()
        .map_init(Parser::new, |parser, (rel, lang)| {
            let src = read_text(&root.join(rel)).unwrap_or_default();
            let lang = if *lang == Lang::Cpp && rel.ends_with(".h") { Lang::Cpp } else { *lang };
            parse_file(rel, lang, &src, parser)
        })
        .collect();
    let parse_ms = tp.elapsed().as_millis() as u64;

    // modules
    let mut module_ids: HashMap<String, usize> = HashMap::new();
    let mut modules: Vec<Module> = vec![];
    let mut files_out = Vec::with_capacity(parsed.len());
    for p in &parsed {
        let m = module_of(&p.path);
        let id = *module_ids.entry(m.clone()).or_insert_with(|| { modules.push(Module { name: m.clone(), ..Default::default() }); modules.len() - 1 });
        let md = &mut modules[id];
        md.files += 1;
        md.lines += p.lines;
        md.funcs += (p.funcs.len() - 1) as u32;
        md.classes += p.classes.len() as u32;
        *md.langs.entry(p.lang.label().to_string()).or_default() += 1;
        files_out.push(FileOut { path: p.path.clone(), lang: p.lang.label(), lines: p.lines, module: id,
            funcs: (p.funcs.len() - 1) as u32, classes: p.classes.len() as u32, parse_errors: p.errors });
    }

    // functions & classes (global ids)
    let mut funcs: Vec<Func> = vec![];
    let mut func_base: Vec<usize> = vec![];
    let mut classes: Vec<Class> = vec![];
    for (fi, p) in parsed.iter().enumerate() {
        func_base.push(funcs.len());
        for f in &p.funcs {
            let qual = match &f.class { Some(c) => format!("{c}.{}", f.name), None => f.name.clone() };
            funcs.push(Func { name: f.name.clone(), qual, class: f.class.clone(), file: fi, line: f.line, end: f.end, kind: f.kind });
        }
        for c in &p.classes {
            classes.push(Class { name: c.name.clone(), kind: c.kind.clone(), file: fi, line: c.line, end: c.end, bases: c.bases.iter().map(|b| b.0.clone()).collect(), rels: c.bases.iter().map(|b| b.1.to_string()).collect(), members: c.members.clone(), methods: 0 });
        }
    }
    // Rust `impl Trait for Type` and Go/Rust methods attached by name
    let mut class_by_name: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, c) in classes.iter().enumerate() { class_by_name.entry(c.name.clone()).or_default().push(i); }
    for p in &parsed {
        for (ty, tr) in &p.impls {
            if let Some(v) = class_by_name.get(ty) { for &ci in v { if !classes[ci].bases.contains(tr) { classes[ci].bases.push(tr.clone()); classes[ci].rels.push("implements".into()); } } }
        }
    }
    for f in &funcs {
        if let Some(c) = &f.class {
            if let Some(v) = class_by_name.get(c) {
                let ci = v.iter().copied().find(|&ci| classes[ci].file == f.file).unwrap_or(v[0]);
                classes[ci].methods += 1;
            }
        }
    }

    // file import edges
    let ix = build_index(&parsed, &root);
    let mut edge_set: HashSet<(usize, usize)> = HashSet::new();
    let mut file_edges = vec![];
    let mut externals: HashMap<String, u32> = HashMap::new();
    let mut imports_of: Vec<HashSet<usize>> = vec![HashSet::new(); parsed.len()];
    for (fi, p) in parsed.iter().enumerate() {
        for imp in &p.imports {
            let (targets, ext) = resolve_import(&ix, &parsed, fi, imp);
            if let Some(e) = ext { if !e.is_empty() { *externals.entry(e).or_default() += 1; } }
            for t in targets {
                if t != fi && edge_set.insert((fi, t)) {
                    file_edges.push(FileEdge { from: fi, to: t, spec: imp.spec.clone() });
                    imports_of[fi].insert(t);
                }
            }
        }
    }
    // Go: files of the same package directory see each other without imports
    let mut module_w: HashMap<(usize, usize), u32> = HashMap::new();
    for e in &file_edges {
        let (a, b) = (files_out[e.from].module, files_out[e.to].module);
        if a != b { *module_w.entry((a, b)).or_default() += 1; }
    }
    let mut module_edges: Vec<ModuleEdge> = module_w.into_iter().map(|((from, to), weight)| ModuleEdge { from, to, weight }).collect();
    module_edges.sort_by_key(|e| (e.from, e.to));

    // call graph
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, f) in funcs.iter().enumerate() { if f.kind != "module" { by_name.entry(f.name.as_str()).or_default().push(i); } }
    let ctor_names = ["__init__", "constructor", "new", "New"];
    let mut call_map: HashMap<(usize, usize), (u32, &'static str, u32)> = HashMap::new();
    let (mut unresolved, mut ambiguous) = (0u32, 0u32);
    for (fi, p) in parsed.iter().enumerate() {
        let same_dir: HashSet<usize> = if p.lang == Lang::Go { ix.by_dir.get(dir_of(&p.path)).map(|v| v.iter().copied().collect()).unwrap_or_default() } else { HashSet::new() };
        for c in &p.calls {
            let caller = func_base[fi] + c.caller;
            let caller_class = funcs[caller].class.clone();
            let mut name = c.name.as_str();
            // constructor call: Foo() / new Foo() -> Foo.__init__ / constructor
            let mut ctor_targets: Vec<usize> = vec![];
            if c.ctor || class_by_name.contains_key(name) {
                if let Some(cls) = class_by_name.get(name) {
                    for &ci in cls {
                        let cname = &classes[ci].name;
                        for (i, f) in funcs.iter().enumerate() {
                            if f.file == classes[ci].file && f.class.as_deref() == Some(cname.as_str())
                                && (ctor_names.contains(&f.name.as_str()) || f.name == *cname) { ctor_targets.push(i); }
                        }
                    }
                }
                if !ctor_targets.is_empty() {
                    for t in ctor_targets.iter().take(2) {
                        let e = call_map.entry((caller, *t)).or_insert((c.line, "constructor", 0)); e.2 += 1;
                    }
                    continue;
                }
                if c.ctor { unresolved += 1; continue; }
            }
            if name == "super" { unresolved += 1; continue; }
            if let Some(stripped) = name.strip_prefix('~') { name = stripped; }
            let Some(cands) = by_name.get(name) else { unresolved += 1; continue };
            let recv_self = matches!(c.recv.as_deref(), Some("self" | "this" | "cls" | "Self" | "base" | "super()"));
            // `items.append(x)` on an unknown receiver is almost always a builtin/library method; don't guess
            if c.recv.is_some() && !recv_self && COMMON_METHODS.contains(&name) { unresolved += 1; continue; }
            let pick: Vec<usize>;
            let how: &'static str;
            let in_class: Vec<usize> = match &caller_class { Some(cc) => cands.iter().copied().filter(|&i| funcs[i].class.as_deref() == Some(cc.as_str())).collect(), None => vec![] };
            let same_file: Vec<usize> = cands.iter().copied().filter(|&i| funcs[i].file == fi).collect();
            if recv_self && !in_class.is_empty() { pick = in_class; how = "self"; }
            else if !same_file.is_empty() && (c.recv.is_none() || recv_self) { pick = same_file; how = "local"; }
            else {
                let imported: Vec<usize> = cands.iter().copied().filter(|&i| imports_of[fi].contains(&funcs[i].file) || same_dir.contains(&funcs[i].file)).collect();
                if !imported.is_empty() && imported.len() <= 3 { pick = imported; how = "import"; }
                else if cands.len() == 1 { pick = cands.clone(); how = "unique"; }
                else if !same_file.is_empty() { pick = same_file; how = "local"; }
                else { ambiguous += 1; continue; }
            }
            for t in pick.into_iter().take(3) {
                if t == caller && funcs[t].kind == "module" { continue; }
                let e = call_map.entry((caller, t)).or_insert((c.line, how, 0));
                e.2 += 1;
            }
        }
    }
    let mut calls: Vec<Call> = call_map.into_iter().map(|((from, to), (line, how, count))| Call { from, to, line, how, count }).collect();
    calls.sort_by_key(|c| (c.from, c.to));

    // entry points
    let mut entries: Vec<Entry> = vec![];
    let mut seen_entry = HashSet::new();
    let mut push_entry = |entries: &mut Vec<Entry>, func: usize, reason: String| { if seen_entry.insert(func) { entries.push(Entry { func, reason }); } };
    for (i, f) in funcs.iter().enumerate() {
        let p = &parsed[f.file];
        let is_main = match p.lang {
            Lang::C | Lang::Cpp => matches!(f.name.as_str(), "main" | "wmain" | "WinMain" | "wWinMain" | "_tmain") && f.class.is_none(),
            Lang::Go => f.name == "main" && f.class.is_none() && p.packages.iter().any(|x| x == "main"),
            Lang::Rust => f.name == "main" && f.class.is_none() && (p.path.ends_with("main.rs") || p.path.contains("/bin/") || p.path.starts_with("examples/")),
            Lang::Java => f.name == "main" && f.class.is_some(),
            Lang::CSharp => f.name == "Main",
            Lang::Python => f.kind == "module" && p.main_guard,
            _ => false,
        };
        if is_main {
            let reason = if p.lang == Lang::Python { "if __name__ == \"__main__\"".to_string() } else { format!("{} main", p.lang.label()) };
            push_entry(&mut entries, i, reason);
        }
    }
    for (path, reason) in package_json_entries(&root) {
        let path = norm_join("", path.trim_start_matches("./"));
        let cands = [path.clone(), format!("{path}.js"), format!("{path}/index.js"), format!("{path}.ts")];
        if let Some(fi) = cands.iter().find_map(|c| ix.by_path.get(c.as_str()).copied()) { push_entry(&mut entries, func_base[fi], reason); }
    }
    for (m, func, reason) in python_script_entries(&root) {
        if let Some(files) = ix.py_mod.get(&m) {
            for &fi in files.iter().take(1) {
                if let Some(k) = parsed[fi].funcs.iter().position(|f| f.name == func && f.class.is_none()) { push_entry(&mut entries, func_base[fi] + k, reason.clone()); }
            }
        }
    }
    if !entries.iter().any(|e| parsed[funcs[e.func].file].lang.js_like()) {
        for name in ["index.js", "index.ts", "main.js", "main.ts", "server.js", "server.ts", "app.js", "app.ts", "cli.js", "src/index.ts", "src/index.js", "src/main.ts", "src/main.tsx", "src/main.js"] {
            if let Some(&fi) = ix.by_path.get(name) { push_entry(&mut entries, func_base[fi], "conventional entry file".into()); }
        }
    }
    let minor = |path: &str| -> u8 {
        let l = path.to_ascii_lowercase();
        ["test", "example", "doc", "bench", "sample", "demo", "script", "tool"].iter().any(|k| l.split('/').any(|seg| seg.contains(k))) as u8
    };
    entries.sort_by_key(|e| (minor(&parsed[funcs[e.func].file].path), funcs[e.func].file, funcs[e.func].line));

    // language summary
    let mut lang_count: HashMap<&str, u32> = HashMap::new();
    for f in &files_out { *lang_count.entry(f.lang).or_default() += 1; }
    let mut languages: Vec<(String, u32)> = lang_count.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    languages.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let mut externals: Vec<(String, u32)> = externals.into_iter().collect();
    externals.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    externals.truncate(40);

    let stats = Stats {
        files: files_out.len() as u32,
        lines: files_out.iter().map(|f| f.lines as u64).sum(),
        functions: funcs.iter().filter(|f| f.kind != "module").count() as u32,
        classes: classes.len() as u32,
        calls: calls.len() as u32,
        unresolved_calls: unresolved,
        ambiguous_calls: ambiguous,
        file_edges: file_edges.len() as u32,
        skipped_files: skipped,
        scan_ms: t0.elapsed().as_millis() as u64,
        parse_ms,
    };
    let name = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| root.to_string_lossy().to_string());
    Model {
        root: root.to_string_lossy().to_string(), name, languages, build: detect_build(&root), files: files_out, modules,
        module_edges, file_edges, externals, funcs, classes, calls, entries, stats, truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(files: &[(&str, &str)]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cv-test-{}-{}", std::process::id(), files.len()));
        let _ = std::fs::remove_dir_all(&dir);
        for (p, body) in files {
            let f = dir.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, body).unwrap();
        }
        dir
    }

    fn has_call(m: &Model, from: &str, to: &str) -> bool {
        m.calls.iter().any(|c| m.funcs[c.from].qual == from && m.funcs[c.to].qual == to)
    }

    #[test]
    fn python_flow_imports_and_entry() {
        let d = fixture(&[
            ("app/main.py", "from app.service import Service\n\ndef run():\n    s = Service()\n    s.handle(1)\n\nif __name__ == '__main__':\n    run()\n"),
            ("app/service.py", "class Base:\n    pass\n\nclass Service(Base):\n    def __init__(self):\n        self.n = 0\n    def handle(self, x):\n        return self.helper(x)\n    def helper(self, x):\n        return x + 1\n"),
        ]);
        let m = scan(&d, 1000);
        assert_eq!(m.stats.files, 2);
        assert!(m.classes.iter().any(|c| c.name == "Service" && c.bases == vec!["Base".to_string()]));
        assert!(m.file_edges.iter().any(|e| m.files[e.from].path == "app/main.py" && m.files[e.to].path == "app/service.py"));
        assert!(has_call(&m, "run", "Service.__init__"));
        assert!(has_call(&m, "Service.handle", "Service.helper"));
        assert!(has_call(&m, "<module>", "run"));
        assert!(m.entries.iter().any(|e| m.files[m.funcs[e.func].file].path == "app/main.py"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn js_ts_go_rust_cpp_basics() {
        let d = fixture(&[
            ("package.json", "{\"main\": \"src/index.js\", \"scripts\": {\"test\": \"node t.js\"}}"),
            ("src/index.js", "const { make } = require('./lib');\nfunction start() { return make().go(); }\nstart();\n"),
            ("src/lib.ts", "export class Shape { go() { return helper(); } }\nexport function make() { return new Shape(); }\nfunction helper() { return 1; }\n"),
            ("go.mod", "module example.com/demo\n"),
            ("cmd/app/main.go", "package main\n\nimport \"example.com/demo/pkg\"\n\nfunc main() { pkg.Run() }\n"),
            ("pkg/run.go", "package pkg\n\ntype Server struct{}\n\nfunc (s *Server) Serve() {}\n\nfunc Run() { s := &Server{}; s.Serve() }\n"),
            ("crate/src/main.rs", "mod util;\nfn main() { util::work(); }\n"),
            ("crate/src/util.rs", "pub fn work() { inner(); }\nfn inner() {}\n"),
            ("native/main.cpp", "#include \"engine.h\"\nint main() { Engine e; e.tick(); return 0; }\n"),
            ("native/engine.h", "class Engine { public: void tick(); };\n"),
            ("native/engine.cpp", "#include \"engine.h\"\nvoid Engine::tick() { step(); }\nstatic void step() {}\n"),
        ]);
        let m = scan(&d, 1000);
        assert!(has_call(&m, "start", "make"));
        assert!(has_call(&m, "Shape.go", "helper"));
        assert!(has_call(&m, "main", "Run"));
        assert!(has_call(&m, "Run", "Server.Serve"));
        assert!(has_call(&m, "main", "work"));
        assert!(has_call(&m, "work", "inner"));
        assert!(has_call(&m, "main", "Engine.tick"));
        assert!(m.build.iter().any(|b| b.tool == "npm") && m.build.iter().any(|b| b.tool == "Go"));
        let entry_files: Vec<&str> = m.entries.iter().map(|e| m.files[m.funcs[e.func].file].path.as_str()).collect();
        for f in ["src/index.js", "cmd/app/main.go", "crate/src/main.rs", "native/main.cpp"] { assert!(entry_files.contains(&f), "missing entry {f}: {entry_files:?}"); }
        assert!(m.file_edges.iter().any(|e| m.files[e.from].path == "src/index.js" && m.files[e.to].path == "src/lib.ts"));
        assert!(m.file_edges.iter().any(|e| m.files[e.from].path == "cmd/app/main.go" && m.files[e.to].path == "pkg/run.go"));
        assert!(m.file_edges.iter().any(|e| m.files[e.from].path == "crate/src/main.rs" && m.files[e.to].path == "crate/src/util.rs"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
