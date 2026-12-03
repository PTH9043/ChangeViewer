//! Change archive: compressed snapshots of uncommitted work (what git does not keep), stored in the app data
//! folder, taken when files change. Browse/view only: snapshots are never written back into the repository.
use crate::{git, trace};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub struct SnapFile { pub path: String, pub status: String, pub oid: Option<String>, pub size: u64 }

#[derive(Serialize, Deserialize, Clone)]
pub struct Snapshot { pub id: u64, pub time: u128, pub reason: String, pub files: Vec<SnapFile> }

pub fn dir(root: &Path) -> PathBuf {
    let t = trace::traces_dir(root);
    trace::data_dir().join("stash").join(t.file_name().unwrap_or_default())
}

pub fn list(root: &Path, limit: usize) -> Vec<Snapshot> {
    let Ok(s) = std::fs::read_to_string(dir(root).join("timeline.jsonl")) else { return vec![] };
    let mut v: Vec<Snapshot> = s.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    if v.len() > limit { v.drain(..v.len() - limit); }
    v
}

/// Take a snapshot of all uncommitted text files. Returns None when nothing changed since the last snapshot.
pub fn snapshot(root: &Path, reason: &str) -> Option<Snapshot> {
    let repo = git::Repo::open(root)?;
    let d = dir(root);
    let objs = d.join("objects");
    std::fs::create_dir_all(&objs).ok()?;
    let mut files = vec![];
    for f in repo.status() {
        if f.status == "deleted" { files.push(SnapFile { path: f.path.clone(), status: f.status.into(), oid: None, size: 0 }); continue; }
        let p = root.join(&f.path);
        let Ok(meta) = std::fs::metadata(&p) else { continue };
        if !meta.is_file() || meta.len() > 2 * 1024 * 1024 { continue; }
        let Ok(bytes) = std::fs::read(&p) else { continue };
        if bytes.iter().take(8000).any(|&b| b == 0) { continue; }
        let oid = git2::Oid::hash_object(git2::ObjectType::Blob, &bytes).ok()?.to_string();
        let obj = objs.join(format!("{oid}.gz"));
        if !obj.exists() {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(&bytes).ok()?;
            let gz = enc.finish().ok()?;
            let tmp = obj.with_extension("tmp");
            std::fs::write(&tmp, gz).ok()?;
            let _ = std::fs::rename(&tmp, &obj);
        }
        files.push(SnapFile { path: f.path.clone(), status: f.status.into(), oid: Some(oid), size: meta.len() });
        if files.len() >= 2000 { break; }
    }
    let prev = list(root, 1);
    if let Some(last) = prev.last() { if last.files == files { return None; } }
    if prev.is_empty() && files.is_empty() { return None; }
    let snap = Snapshot { id: prev.last().map(|s| s.id + 1).unwrap_or(1), time: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0), reason: reason.into(), files };
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(d.join("timeline.jsonl")).ok()?;
    writeln!(f, "{}", serde_json::to_string(&snap).ok()?).ok()?;
    Some(snap)
}

pub fn read_object(root: &Path, oid: &str) -> Option<Vec<u8>> {
    if oid.len() != 40 || !oid.chars().all(|c| c.is_ascii_hexdigit()) { return None; }
    let gz = std::fs::read(dir(root).join("objects").join(format!("{oid}.gz"))).ok()?;
    let mut out = vec![];
    GzDecoder::new(&gz[..]).read_to_end(&mut out).ok()?;
    Some(out)
}
