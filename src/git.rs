//! Git access through vendored libgit2 (no git executable needed).
use git2::{DiffOptions, Patch, Repository, Status, StatusOptions};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Repo { repo: Repository, prefix: String }

#[derive(Serialize)]
pub struct FileStatus { pub path: String, pub status: &'static str }

#[derive(Serialize)]
pub struct DiffLine { pub o: char, pub old: Option<u32>, pub new: Option<u32>, pub text: String }

#[derive(Serialize)]
pub struct Hunk { pub header: String, pub lines: Vec<DiffLine> }

#[derive(Serialize)]
pub struct Diff { pub path: String, pub binary: bool, pub hunks: Vec<Hunk>, pub added: u32, pub removed: u32 }

#[derive(Serialize)]
pub struct Commit { pub id: String, pub short: String, pub summary: String, pub author: String, pub time: i64, pub parents: usize }

impl Repo {
    pub fn open(root: &Path) -> Option<Repo> {
        let repo = Repository::discover(root).ok()?;
        let workdir = repo.workdir()?.to_path_buf();
        let canon = |p: &Path| -> PathBuf { dunce(p.canonicalize().unwrap_or_else(|_| p.to_path_buf())) };
        let (w, r) = (canon(&workdir), canon(root));
        let prefix = r.strip_prefix(&w).ok()?.to_string_lossy().replace('\\', "/");
        let prefix = if prefix.is_empty() { String::new() } else { format!("{}/", prefix.trim_end_matches('/')) };
        Some(Repo { repo, prefix })
    }

    fn to_repo(&self, rel: &str) -> String { format!("{}{}", self.prefix, rel) }
    fn from_repo(&self, p: &str) -> Option<String> { p.strip_prefix(self.prefix.as_str()).map(|s| s.to_string()) }

    pub fn branch(&self) -> String {
        match self.repo.head() {
            Ok(h) => h.shorthand().unwrap_or("HEAD").to_string(),
            Err(_) => "(no commits)".into(),
        }
    }

    pub fn head(&self) -> Option<String> { self.repo.head().ok()?.target().map(|o| o.to_string()) }

    pub fn status(&self) -> Vec<FileStatus> {
        let mut opts = StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true).include_ignored(false).renames_head_to_index(true);
        let Ok(st) = self.repo.statuses(Some(&mut opts)) else { return vec![] };
        let mut out = vec![];
        for e in st.iter() {
            let Some(p) = e.path() else { continue };
            let Some(rel) = self.from_repo(p) else { continue };
            let s = e.status();
            let label = if s.intersects(Status::WT_NEW) && !s.intersects(Status::INDEX_NEW | Status::INDEX_MODIFIED) { "untracked" }
                else if s.intersects(Status::WT_DELETED | Status::INDEX_DELETED) { "deleted" }
                else if s.intersects(Status::INDEX_NEW) { "added" }
                else if s.intersects(Status::WT_RENAMED | Status::INDEX_RENAMED) { "renamed" }
                else if s.intersects(Status::WT_MODIFIED | Status::INDEX_MODIFIED | Status::WT_TYPECHANGE | Status::INDEX_TYPECHANGE) { "modified" }
                else if s.intersects(Status::CONFLICTED) { "conflicted" }
                else { continue };
            out.push(FileStatus { path: rel, status: label });
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }

    fn blob_at(&self, tree: Option<&git2::Tree>, path: &str) -> Option<Vec<u8>> {
        let entry = tree?.get_path(Path::new(path)).ok()?;
        let obj = entry.to_object(&self.repo).ok()?;
        obj.as_blob().map(|b| b.content().to_vec())
    }

    fn head_tree(&self) -> Option<git2::Tree<'_>> { self.repo.head().ok()?.peel_to_tree().ok() }

    pub fn diff_worktree(&self, root: &Path, rel: &str) -> Diff {
        let old = self.blob_at(self.head_tree().as_ref(), &self.to_repo(rel)).unwrap_or_default();
        let mut new = std::fs::read(root.join(rel)).unwrap_or_default();
        // core.autocrlf checkouts: the blob has LF, the work tree CRLF. Compare like git does, not line-by-line EOLs.
        if !old.windows(2).any(|w| w == b"\r\n") && new.windows(2).any(|w| w == b"\r\n") {
            let mut out = Vec::with_capacity(new.len());
            for (i, &b) in new.iter().enumerate() { if b == b'\r' && new.get(i + 1) == Some(&b'\n') { continue; } out.push(b); }
            new = out;
        }
        make_diff(rel, &old, &new)
    }

    pub fn diff_commit(&self, id: &str, rel: &str) -> Option<Diff> {
        let c = self.repo.find_commit(git2::Oid::from_str(id).ok()?).ok()?;
        let tree = c.tree().ok()?;
        let parent_tree = c.parent(0).ok().and_then(|p| p.tree().ok());
        let full = self.to_repo(rel);
        let old = self.blob_at(parent_tree.as_ref(), &full).unwrap_or_default();
        let new = self.blob_at(Some(&tree), &full).unwrap_or_default();
        Some(make_diff(rel, &old, &new))
    }

    pub fn log(&self, limit: usize) -> Vec<Commit> {
        let mut out = vec![];
        let Ok(mut walk) = self.repo.revwalk() else { return out };
        if walk.push_head().is_err() { return out; }
        let _ = walk.set_sorting(git2::Sort::TIME);
        for oid in walk.flatten().take(limit) {
            let Ok(c) = self.repo.find_commit(oid) else { continue };
            let id = oid.to_string();
            out.push(Commit { short: id[..8.min(id.len())].to_string(), id, summary: c.summary().unwrap_or("").to_string(),
                author: c.author().name().unwrap_or("").to_string(), time: c.time().seconds(), parents: c.parent_count() });
        }
        out
    }

    pub fn commit_files(&self, id: &str) -> Vec<FileStatus> {
        let mut out = vec![];
        let Some(c) = git2::Oid::from_str(id).ok().and_then(|o| self.repo.find_commit(o).ok()) else { return out };
        let Ok(tree) = c.tree() else { return out };
        let parent = c.parent(0).ok().and_then(|p| p.tree().ok());
        let Ok(diff) = self.repo.diff_tree_to_tree(parent.as_ref(), Some(&tree), None) else { return out };
        for d in diff.deltas() {
            let p = d.new_file().path().or(d.old_file().path()).map(|p| p.to_string_lossy().replace('\\', "/"));
            let Some(rel) = p.and_then(|p| self.from_repo(&p)) else { continue };
            let status = match d.status() {
                git2::Delta::Added => "added", git2::Delta::Deleted => "deleted", git2::Delta::Renamed => "renamed", _ => "modified",
            };
            out.push(FileStatus { path: rel, status });
        }
        out
    }

    /// New-side line numbers touched by uncommitted changes, per file (for "changed functions").
    pub fn changed_lines(&self, root: &Path, files: &[FileStatus]) -> BTreeMap<String, Vec<u32>> {
        let mut out = BTreeMap::new();
        for f in files.iter().take(500) {
            if f.status == "deleted" { continue; }
            let d = self.diff_worktree(root, &f.path);
            let mut lines = vec![];
            for h in &d.hunks {
                let mut last_new = 0;
                for l in &h.lines {
                    match l.o { '+' => { if let Some(n) = l.new { lines.push(n); last_new = n; } }
                        '-' => lines.push(last_new.max(1)),
                        _ => { if let Some(n) = l.new { last_new = n; } } }
                }
            }
            lines.dedup();
            out.insert(f.path.clone(), lines);
        }
        out
    }
}

fn dunce(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\") { if !rest.starts_with("UNC") { return PathBuf::from(rest); } }
    p
}

pub fn make_diff(rel: &str, old: &[u8], new: &[u8]) -> Diff {
    let mut d = Diff { path: rel.to_string(), binary: false, hunks: vec![], added: 0, removed: 0 };
    if old.iter().take(8000).any(|&b| b == 0) || new.iter().take(8000).any(|&b| b == 0) { d.binary = true; return d; }
    let mut opts = DiffOptions::new();
    opts.context_lines(3);
    let Ok(patch) = Patch::from_buffers(old, Some(Path::new(rel)), new, Some(Path::new(rel)), Some(&mut opts)) else { return d };
    for h in 0..patch.num_hunks() {
        let Ok((hunk, n)) = patch.hunk(h) else { continue };
        let mut lines = vec![];
        for i in 0..n {
            let Ok(l) = patch.line_in_hunk(h, i) else { continue };
            let o = l.origin();
            if !matches!(o, '+' | '-' | ' ') { continue; }
            if o == '+' { d.added += 1 } else if o == '-' { d.removed += 1 }
            let text = String::from_utf8_lossy(l.content()).trim_end_matches(['\n', '\r']).to_string();
            lines.push(DiffLine { o, old: l.old_lineno(), new: l.new_lineno(), text });
        }
        d.hunks.push(Hunk { header: String::from_utf8_lossy(hunk.header()).trim().to_string(), lines });
    }
    d
}
