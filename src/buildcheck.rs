//! Build check: copy the working tree (respecting .gitignore, skipping build output) into a temp folder and run
//! the detected build/test command there, so the real folder is never touched. Runs only after the user confirms.
use crate::scan;
use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Serialize, Clone)]
pub struct Plan { pub tool: String, pub steps: Vec<Vec<String>>, pub note: String }

#[derive(Serialize, Clone, Default)]
pub struct Job {
    pub id: u64, pub tool: String, pub commands: Vec<String>, pub state: String, pub exit_code: Option<i32>,
    pub started: u128, pub elapsed_ms: u128, pub output: Vec<String>, pub copy_files: usize, pub temp_dir: String,
}

fn which(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) { std::env::var("PATHEXT").unwrap_or(".EXE;.CMD;.BAT".into()).split(';').map(|s| s.to_lowercase()).collect() } else { vec![String::new()] };
    for d in std::env::split_paths(&path) {
        for e in &exts {
            let p = d.join(format!("{exe}{e}"));
            if p.is_file() { return Some(p); }
        }
    }
    None
}

fn vs_msbuild() -> Option<String> {
    if !cfg!(windows) { return None; }
    if which("msbuild").is_some() { return Some("msbuild".into()); }
    let pf = std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
    let vswhere = Path::new(&pf).join(r"Microsoft Visual Studio\Installer\vswhere.exe");
    let out = Command::new(vswhere).args(["-latest", "-products", "*", "-requires", "Microsoft.Component.MSBuild", "-find", r"MSBuild\**\Bin\MSBuild.exe"]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).lines().next().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Pick build steps for the detected build systems (first one that has its tool installed).
pub fn plan(root: &Path, m: &scan::Model) -> Vec<Plan> {
    let mut out = vec![];
    for b in &m.build {
        let file = b.file.clone();
        let p = |steps: Vec<Vec<&str>>, note: &str| Plan { tool: b.tool.clone(), steps: steps.into_iter().map(|s| s.into_iter().map(String::from).collect()).collect(), note: note.into() };
        let plan = match b.tool.as_str() {
            "Cargo" if which("cargo").is_some() => Some(p(vec![vec!["cargo", "build"]], "")),
            "Go" if which("go").is_some() => Some(p(vec![vec!["go", "build", "./..."]], "")),
            "CMake" if which("cmake").is_some() => Some(p(vec![vec!["cmake", "-S", ".", "-B", "_changeviewer_build"], vec!["cmake", "--build", "_changeviewer_build"]], "")),
            "npm" if which("npm").is_some() => {
                let pkg = std::fs::read_to_string(root.join("package.json")).unwrap_or_default();
                let has = |s: &str| pkg.contains(&format!("\"{s}\""));
                let mut steps = vec![vec!["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"]];
                if has("build") { steps.push(vec!["npm", "run", "build"]); } else if has("test") { steps.push(vec!["npm", "test"]); }
                Some(p(steps, "npm install runs with --ignore-scripts"))
            }
            "Python" => {
                let py = if which("python").is_some() { "python" } else if which("python3").is_some() { "python3" } else { "" };
                if py.is_empty() { None } else {
                    let has_pytest = Command::new(py).args(["-c", "import pytest"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
                    let tests = root.join("tests").is_dir() || root.join("test").is_dir() || root.join("pytest.ini").is_file();
                    if has_pytest && tests { Some(p(vec![vec![py, "-m", "compileall", "-q", "."], vec![py, "-m", "pytest", "-q", "-x"]], "byte-compiles every file, then runs pytest")) }
                    else { Some(p(vec![vec![py, "-m", "compileall", "-q", "."]], "byte-compiles every file (pytest not installed or no tests folder)")) }
                }
            }
            "dotnet" | ".NET" if which("dotnet").is_some() => Some(Plan { tool: b.tool.clone(), steps: vec![vec!["dotnet".into(), "build".into(), file.clone()]], note: String::new() }),
            "MSBuild / dotnet" => {
                let sln = std::fs::read_to_string(root.join(&file)).unwrap_or_default();
                let ms = || vs_msbuild().map(|ms| Plan { tool: b.tool.clone(), steps: vec![vec![ms, file.clone(), "/m".into(), "/nologo".into(), "/v:minimal".into(), "/p:Configuration=Debug".into()]], note: "uses the newest Visual Studio MSBuild".into() });
                if sln.contains(".vcxproj") { ms() }
                else if which("dotnet").is_some() { Some(Plan { tool: b.tool.clone(), steps: vec![vec!["dotnet".into(), "build".into(), file.clone()]], note: String::new() }) }
                else { ms() }
            }
            "MSBuild" | "Visual Studio" => vs_msbuild().map(|ms| Plan { tool: b.tool.clone(), steps: vec![vec![ms, file.clone(), "/m".into(), "/nologo".into(), "/v:minimal".into(), "/p:Configuration=Debug".into()]], note: "uses the newest Visual Studio MSBuild".into() }),
            "Maven" if which("mvn").is_some() => Some(p(vec![vec!["mvn", "-q", "-DskipTests", "package"]], "")),
            "Gradle" => { if which("gradle").is_some() { Some(p(vec![vec!["gradle", "build", "-x", "test"]], "")) } else { None } }
            "Make" if which("make").is_some() => Some(p(vec![vec!["make"]], "")),
            _ => None,
        };
        if let Some(pl) = plan { out.push(pl); }
    }
    out
}

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "bin", "obj", "build", "dist", "out", ".vs", "__pycache__", ".venv", "venv", "_changeviewer_build", "x64", "Debug", "Release"];

fn copy_tree(root: &Path, dst: &Path) -> std::io::Result<usize> {
    let mut n = 0;
    let walker = ignore::WalkBuilder::new(root).hidden(false).git_ignore(true).require_git(false)
        .filter_entry(|e| e.depth() == 0 || !(e.file_type().map(|t| t.is_dir()).unwrap_or(false) && SKIP_DIRS.contains(&e.file_name().to_string_lossy().as_ref()))).build();
    for e in walker.flatten() {
        let Ok(rel) = e.path().strip_prefix(root) else { continue };
        if rel.as_os_str().is_empty() { continue; }
        let to = dst.join(rel);
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { std::fs::create_dir_all(&to)?; }
        else if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
            if let Some(p) = to.parent() { std::fs::create_dir_all(p)?; }
            std::fs::copy(e.path(), &to)?; n += 1;
        }
    }
    Ok(n)
}

pub struct Runner { pub job: Mutex<Job>, pub cancel: Mutex<bool> }

pub fn start(root: PathBuf, plan: Plan, timeout: Duration, id: u64, on_change: impl Fn() + Send + Sync + 'static) -> Arc<Runner> {
    let cmds: Vec<String> = plan.steps.iter().map(|s| s.join(" ")).collect();
    let r = Arc::new(Runner { job: Mutex::new(Job { id, tool: plan.tool.clone(), commands: cmds, state: "copying".into(), started: now(), ..Default::default() }), cancel: Mutex::new(false) });
    let rr = r.clone();
    std::thread::spawn(move || {
        let t0 = Instant::now();
        let tmp = std::env::temp_dir().join(format!("changeviewer-build-{}-{id}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let push = |line: String| { let mut j = rr.job.lock().unwrap(); if j.output.len() < 20000 { j.output.push(line); } j.elapsed_ms = t0.elapsed().as_millis(); drop(j); on_change(); };
        let n = match copy_tree(&root, &tmp) { Ok(n) => n, Err(e) => { push(format!("copy failed: {e}")); let mut j = rr.job.lock().unwrap(); j.state = "failed".into(); return; } };
        { let mut j = rr.job.lock().unwrap(); j.copy_files = n; j.temp_dir = "(temp copy)".into(); j.state = "running".into(); }
        push(format!("copied {n} files to a temporary folder"));
        let mut code = Some(0);
        for step in &plan.steps {
            if *rr.cancel.lock().unwrap() { break; }
            push(format!("$ {}", step.join(" ")));
            let mut cmd = if cfg!(windows) && !step[0].to_lowercase().ends_with(".exe") && which(&step[0]).map(|p| { let e = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default(); e == "cmd" || e == "bat" }).unwrap_or(false) {
                let mut c = Command::new("cmd"); c.arg("/C").args(step); c
            } else { let mut c = Command::new(&step[0]); c.args(&step[1..]); c };
            cmd.current_dir(&tmp).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(windows)] { use std::os::windows::process::CommandExt; cmd.creation_flags(0x0800_0000); }
            let mut child = match cmd.spawn() { Ok(c) => c, Err(e) => { push(format!("cannot start {}: {e}", step[0])); code = None; break; } };
            let out = child.stdout.take().unwrap(); let err = child.stderr.take().unwrap();
            let r1 = rr.clone(); let r2 = rr.clone();
            // tools may print in the console code page: decode lossily instead of stopping at the first non-UTF-8 byte
            let h1 = std::thread::spawn(move || { for l in BufReader::new(out).split(b'\n').map_while(Result::ok) { let l = String::from_utf8_lossy(&l).trim_end_matches('\r').to_string(); let mut j = r1.job.lock().unwrap(); if j.output.len() < 20000 { j.output.push(l); } } });
            let h2 = std::thread::spawn(move || { for l in BufReader::new(err).split(b'\n').map_while(Result::ok) { let l = String::from_utf8_lossy(&l).trim_end_matches('\r').to_string(); let mut j = r2.job.lock().unwrap(); if j.output.len() < 20000 { j.output.push(l); } } });
            let status = loop {
                if let Ok(Some(s)) = child.try_wait() { break Some(s); }
                if *rr.cancel.lock().unwrap() || t0.elapsed() > timeout {
                    let _ = child.kill(); let _ = child.wait();
                    push(if t0.elapsed() > timeout { format!("timed out after {} s", timeout.as_secs()) } else { "cancelled".into() });
                    break None;
                }
                std::thread::sleep(Duration::from_millis(150));
                rr.job.lock().unwrap().elapsed_ms = t0.elapsed().as_millis();
                on_change();
            };
            let _ = h1.join(); let _ = h2.join();
            match status { Some(s) => { code = s.code(); if !s.success() { push(format!("exit code {}", s.code().unwrap_or(-1))); break; } } None => { code = None; break; } }
        }
        let _ = std::fs::remove_dir_all(&tmp);
        let mut j = rr.job.lock().unwrap();
        j.exit_code = code;
        j.state = if *rr.cancel.lock().unwrap() { "cancelled".into() } else if code == Some(0) { "passed".into() } else { "failed".into() };
        j.elapsed_ms = t0.elapsed().as_millis();
        drop(j);
        on_change();
    });
    r
}

fn now() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) }
