//! User settings in the app data folder (never inside the repository).
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    /// Read local AI coding-assistant logs (Claude Code, Codex CLI, Gemini CLI) to attribute lines. Off by default.
    pub ai_attribution: bool,
    /// "vscode" | "visualstudio" | "jetbrains" | "custom" | ""
    pub editor: String,
    /// For "custom": program and arguments; {file} {line} {col} are replaced. Example: `subl {file}:{line}`
    pub editor_command: String,
    /// Also resolve calls from library code into tests/, examples/, docs/, vendor/ folders (off by default).
    pub resolve_aux: bool,
}

impl Default for Settings { fn default() -> Self { Settings { ai_attribution: false, editor: String::new(), editor_command: String::new(), resolve_aux: false } } }

fn path() -> std::path::PathBuf { crate::trace::data_dir().join("settings.json") }

pub fn load() -> Settings { std::fs::read_to_string(path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default() }

pub fn save(s: &Settings) -> std::io::Result<()> {
    let p = path();
    if let Some(d) = p.parent() { std::fs::create_dir_all(d)?; }
    std::fs::write(p, serde_json::to_string_pretty(s).unwrap_or_default())
}

/// Split a command line into words (double quotes group words). No shell is involved.
pub fn split_words(s: &str) -> Vec<String> {
    let mut out = vec![]; let mut cur = String::new(); let mut q = false; let mut any = false;
    for ch in s.chars() {
        match ch { '"' => { q = !q; any = true; } c if c.is_whitespace() && !q => { if any || !cur.is_empty() { out.push(std::mem::take(&mut cur)); any = false; } } c => cur.push(c) }
    }
    if any || !cur.is_empty() { out.push(cur); }
    out
}

/// Build the editor command for a file and line. Returns program + args.
pub fn editor_argv(s: &Settings, file: &str, line: u32) -> Result<Vec<String>, String> {
    let fill = |t: &str| t.replace("{file}", file).replace("{line}", &line.to_string()).replace("{col}", "1");
    match s.editor.as_str() {
        "" | "vscode" => Ok(vec![if cfg!(windows) { "code.cmd".into() } else { "code".into() }, "--goto".into(), format!("{file}:{line}")]),
        "visualstudio" => Ok(vec!["devenv".into(), "/edit".into(), file.into(), "/command".into(), format!("Edit.GoTo {line}")]),
        "jetbrains" => Ok(vec![if cfg!(windows) { "idea64.exe".into() } else { "idea".into() }, "--line".into(), line.to_string(), file.into()]),
        "custom" => { let w = split_words(&s.editor_command); if w.is_empty() { Err("set a custom editor command first".into()) } else { Ok(w.iter().map(|x| fill(x)).collect()) } }
        other => Err(format!("unknown editor {other}")),
    }
}

/// Start the editor without a shell. On Windows, .cmd launchers (code.cmd) are run through cmd /C with the arguments
/// passed separately.
pub fn open_editor(argv: &[String]) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut c = if cfg!(windows) && argv[0].to_lowercase().ends_with(".cmd") { let mut c = Command::new("cmd"); c.arg("/C").args(argv); c } else { let mut c = Command::new(&argv[0]); c.args(&argv[1..]); c };
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; c.creation_flags(0x0800_0000); }
    c.spawn().map(|_| ()).map_err(|e| format!("cannot start {}: {e}", argv[0]))
}
