//! Change notifications without polling: a file watcher (ReadDirectoryChangesW / inotify / FSEvents through the
//! `notify` crate) bumps counters, and the UI long-polls /api/events which returns as soon as a counter moves.
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

#[derive(Default, Clone, Copy, serde::Serialize)]
pub struct Gens { pub tree: u64, pub ai: u64, pub build: u64, pub stash: u64 }

pub struct Hub { gens: Mutex<Gens>, cv: Condvar, watchers: Mutex<Vec<RecommendedWatcher>> }

impl Hub {
    pub fn new() -> Hub { Hub { gens: Mutex::new(Gens::default()), cv: Condvar::new(), watchers: Mutex::new(vec![]) } }
    pub fn bump(&self, f: impl FnOnce(&mut Gens)) { let mut g = self.gens.lock().unwrap(); f(&mut g); self.cv.notify_all(); }
    pub fn get(&self) -> Gens { *self.gens.lock().unwrap() }
    /// Wait until any counter differs from `seen` (or the timeout passes).
    pub fn wait(&self, seen: Gens, timeout: Duration) -> Gens {
        let g = self.gens.lock().unwrap();
        let (g, _) = self.cv.wait_timeout_while(g, timeout, |g| g.tree == seen.tree && g.ai == seen.ai && g.build == seen.build && g.stash == seen.stash).unwrap();
        *g
    }
    /// Watch the repository (ignoring .git and build output) and the AI log folders.
    pub fn watch(&'static self, root: &Path, ai_dirs: Vec<PathBuf>) {
        let mut ws = self.watchers.lock().unwrap();
        ws.clear();
        let root_s = root.to_path_buf();
        if let Ok(mut w) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            if matches!(ev.kind, notify::EventKind::Access(_)) { return; }
            let relevant = ev.paths.iter().any(|p| {
                let rel = p.strip_prefix(&root_s).unwrap_or(p).to_string_lossy().replace('\\', "/");
                !(rel.starts_with(".git/") || rel == ".git" || rel.split('/').any(|s| matches!(s, "node_modules" | "target" | "build" | "dist" | "out" | "bin" | "obj" | "__pycache__" | ".venv" | ".vs" | ".idea")))
            });
            if relevant { HUB.bump(|g| g.tree += 1); }
        }) { if w.watch(root, RecursiveMode::Recursive).is_ok() { ws.push(w); } }
        for d in ai_dirs {
            if !d.is_dir() { continue; }
            if let Ok(mut w) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                if let Ok(ev) = res { if !matches!(ev.kind, notify::EventKind::Access(_)) { HUB.bump(|g| g.ai += 1); } }
            }) { if w.watch(&d, RecursiveMode::Recursive).is_ok() { ws.push(w); } }
        }
    }
}

pub static HUB: std::sync::LazyLock<Hub> = std::sync::LazyLock::new(Hub::new);
