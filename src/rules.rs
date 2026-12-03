//! Coding rules applied to added/changed lines. Optional per-repo file `.changeviewer/rules.json`; defaults otherwise.
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Deserialize, Serialize, Clone)]
#[serde(default)]
pub struct Rules {
    pub max_line_length: usize,
    pub trailing_whitespace: bool,
    /// "spaces" | "tabs" | "" (= follow the file's majority)
    pub indent: String,
    /// "lf" | "crlf" | "" (= follow the file's majority)
    pub line_endings: String,
    pub banned: Vec<Banned>,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct Banned { pub pattern: String, pub message: String, #[serde(default)] pub ext: Vec<String> }

impl Default for Rules {
    fn default() -> Self {
        Rules { max_line_length: 120, trailing_whitespace: true, indent: String::new(), line_endings: String::new(),
            banned: vec![Banned { pattern: r"^(<{7}|>{7}|={7})( |$)".into(), message: "merge conflict marker".into(), ext: vec![] }] }
    }
}

#[derive(Serialize, Clone)]
pub struct Issue { pub line: u32, pub rule: &'static str, pub message: String }

pub fn load(root: &Path) -> (Rules, bool) {
    match std::fs::read_to_string(root.join(".changeviewer").join("rules.json")) {
        Ok(s) => (serde_json::from_str(&s).unwrap_or_default(), true),
        Err(_) => (Rules::default(), false),
    }
}

/// Check the given (new-side) line numbers of `text`.
pub fn check(rules: &Rules, path: &str, text: &str, lines: &[u32]) -> Vec<Issue> {
    let all: Vec<&str> = text.split('\n').collect();
    let crlf = all.iter().filter(|l| l.ends_with('\r')).count();
    let want_crlf = match rules.line_endings.as_str() { "crlf" => true, "lf" => false, _ => crlf * 2 > all.len() };
    let tabs = all.iter().filter(|l| l.starts_with('\t')).count();
    let spaces = all.iter().filter(|l| l.starts_with("  ")).count();
    let want_tabs = match rules.indent.as_str() { "tabs" => Some(true), "spaces" => Some(false), _ => if tabs + spaces < 5 { None } else { Some(tabs > spaces) } };
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    let banned: Vec<(regex::Regex, &Banned)> = rules.banned.iter().filter(|b| b.ext.is_empty() || b.ext.iter().any(|e| e.trim_start_matches('.').eq_ignore_ascii_case(&ext)))
        .filter_map(|b| regex::Regex::new(&b.pattern).ok().map(|r| (r, b))).collect();
    let mut out = vec![];
    for &n in lines {
        let Some(raw) = all.get((n as usize).wrapping_sub(1)) else { continue };
        let is_crlf = raw.ends_with('\r');
        let l = raw.trim_end_matches('\r');
        if rules.max_line_length > 0 && l.chars().count() > rules.max_line_length { out.push(Issue { line: n, rule: "max-line-length", message: format!("{} > {} characters", l.chars().count(), rules.max_line_length) }); }
        if rules.trailing_whitespace && l.len() != l.trim_end().len() { out.push(Issue { line: n, rule: "trailing-whitespace", message: "trailing whitespace".into() }); }
        if (n as usize) < all.len() && is_crlf != want_crlf { out.push(Issue { line: n, rule: "line-endings", message: format!("{} line in a {} file", if is_crlf { "CRLF" } else { "LF" }, if want_crlf { "CRLF" } else { "LF" }) }); }
        if let Some(t) = want_tabs { let lead: String = l.chars().take_while(|c| *c == ' ' || *c == '\t').collect(); if (t && lead.starts_with("  ")) || (!t && lead.contains('\t')) { out.push(Issue { line: n, rule: "indent", message: if t { "space indentation (this file uses tabs)".into() } else { "tab indentation (this file uses spaces)".into() } }); } }
        for (re, b) in &banned { if re.is_match(l) { out.push(Issue { line: n, rule: "banned", message: b.message.clone() }); } }
    }
    out
}
