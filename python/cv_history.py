"""프로젝트별 변경 보관함. 압축 원문과 편집 증거는 내용 주소로 저장하고, 관측한 순서는 별도로 남긴다."""
import contextlib
import difflib
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import uuid
import zlib
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

import cv_classgraph
import cv_diff
import cv_git
import cv_nodes


SCHEMA = """
CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, origin TEXT NOT NULL UNIQUE, lane TEXT NOT NULL,
 time INTEGER NOT NULL, title TEXT NOT NULL, sha TEXT, node TEXT, tool TEXT NOT NULL DEFAULT '', baseline INTEGER NOT NULL DEFAULT 0,
 ready INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS chronology ON events(time DESC,id DESC);
CREATE TABLE IF NOT EXISTS versions(event INTEGER NOT NULL, path TEXT NOT NULL, old TEXT, new TEXT, patch TEXT,
 PRIMARY KEY(event,path)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS path_versions ON versions(path,event);
CREATE TABLE IF NOT EXISTS views(event INTEGER NOT NULL, class TEXT NOT NULL, path TEXT NOT NULL,
 rows TEXT, added INTEGER NOT NULL, deleted INTEGER NOT NULL, notice TEXT, PRIMARY KEY(event,class,path)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS by_class ON views(class,event);
CREATE TABLE IF NOT EXISTS working(path TEXT PRIMARY KEY, blob TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS objects(oid TEXT PRIMARY KEY, blob TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS types(name TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reindex(event INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
"""
PAGE_SIZE = 50


def _now():
    return time.time_ns() // 1_000_000


def _json(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("ascii")


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _put(db, data):
    key = _hash(data)
    if not db.execute("SELECT 1 FROM blobs WHERE hash=?", (key,)).fetchone():
        db.execute("INSERT OR IGNORE INTO blobs VALUES (?,?)", (key, zlib.compress(data)))
    return key


def _get(db, key):
    if key is None:
        return None
    return zlib.decompress(db.execute("SELECT data FROM blobs WHERE hash=?", (key,)).fetchone()[0])


def _meta(db, key):
    row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def _set(db, key, value):
    db.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (key, str(value)))


_IGNORED_SUFFIXES = (
    ".cvtrace", ".cvlog", ".tmp",
    ".vcxproj", ".vcxproj.filters", ".vcxproj.user", ".filters", ".sln", ".props", ".targets", ".user",
)


def _allowed(path):
    parts = path.replace("\\", "/").casefold().split("/")
    return (bool(parts) and not any(p in ("", ".", "..", ".git", ".vs", "__pycache__", ".build", "changeviewertrace")
                                    or ":" in p for p in parts)
            and parts[0] not in ("bin", "obj")
            and not (parts[:2] in (["core","bin"], ["server","bin"], ["protocol","build"], ["protocol","vendor"]))
            and "thirdparty" not in parts
            and ".pdf." not in parts[-1]
            and not parts[-1].endswith(_IGNORED_SUFFIXES))


_TITLE_VERSION = "2"
_GENERIC_WORKTREE_TITLES = ("작업 폴더 변경", "작업 폴더 첫 관측")
_SHORT_OWNER_RE = re.compile(r"^(?:[A-Za-z_]\w*::)*(?:\(anonymous@[^)]+\)::)?")
_DECL_TYPE_RE = re.compile(r"\b(?:class|struct|enum(?:\s+class)?)\s+(?:[A-Z_]+_DLL\s+)?([A-Za-z_]\w*)\b")
_DECL_CONST_RE = re.compile(r"\b(?:STATIC_CONSTEXPR|static\s+constexpr|constexpr)\b[^;{=]*?\b([A-Z][A-Z0-9_]{2,})\s*(?:\{|\[|=)")
_DECL_MACRO_RE = re.compile(r"^\s*#\s*define\s+([A-Z_][A-Z0-9_]{2,})\b")
_DECL_FUNC_RE = re.compile(
    r"^\s*(?:(?:inline|static|virtual|explicit|constexpr|CORE_DLL|CORE_TRACE_API|const|unsigned|signed|struct|class)\s+)*"
    r"(?:[\w:<>~*&]+\s+)+(?:\w+::)?(~?[A-Z_]\w*)\s*\([^;]*\)\s*(?:const\b|noexcept\b|override\b|final\b|\s)*(?:\{|;|$)"
)
_DECL_MEMBER_RE = re.compile(r"\b(_[A-Z][A-Za-z0-9_]+)\s*(?:\[[^\]]*\]\s*)?(?:\{[^;]*\}|=[^;]*)?\s*;")
_DECL_FIELD_RE = re.compile(r"^\s*(?:[\w:<>]+\s+)+([A-Z][A-Za-z0-9_]+)\s*(?:\{[^;]*\}|=[^;]*)?\s*;")
_PROTO_DECL_RE = re.compile(r"^\s*(?:message|enum)\s+([A-Za-z_]\w*)\b")
_MD_HEADING_RE = re.compile(r"^\s*#{1,4}\s+(.+?)\s*$")
_SKIP_FUNCS = {
    "if", "for", "while", "switch", "catch", "return", "sizeof", "alignof", "decltype",
    "static_assert", "co_return", "co_await", "MakeShared", "make_shared", "throw", "else",
    "RUNTIME_TRACE_SCOPE", "RUNTIME_TRACE_EVENT", "RUNTIME_TRACE_CALLBACK", "RETURN_INVALID_COND",
    "HEX_DIGITS", "std", "to_string",
}


def _short_owner(owner):
    if not owner:
        return ""
    return _SHORT_OWNER_RE.sub("", owner).split("::")[-1]


def _extract_symbols_from_rows(path, rows):
    """변경된 diff 줄에서 핵심 심볼(함수·타입·상수·멤버·주석/include)을 중복 없이 순서대로 뽑는다."""
    methods, types, consts, funcs, members, md_heads = [], [], [], [], [], []
    seen = set()

    def push(bucket, name):
        if name and name not in seen:
            seen.add(name)
            bucket.append(name)

    ext = os.path.splitext(path)[1].lower()
    non_empty_code = 0
    comment_only = 0
    include_only = 0

    for row in rows:
        for k in ("rf", "lf"):
            fn = row.get(k)
            if fn:
                push(methods, fn.split("::")[-1])
        text = (row.get("rt") if row.get("rt") is not None else row.get("lt")) or ""
        s = text.strip()
        if not s:
            continue
        if s.startswith(("//", "/*", "*", "*/")):
            comment_only += 1
            continue
        if s.startswith("#include"):
            include_only += 1
            continue
        non_empty_code += 1

        if ext == ".md":
            m = _MD_HEADING_RE.match(s)
            if m:
                push(md_heads, m.group(1)[:26])
            continue
        if ext == ".proto":
            m = _PROTO_DECL_RE.match(s)
            if m:
                push(types, m.group(1))
            continue

        m = _DECL_MACRO_RE.match(s)
        if m:
            push(consts, m.group(1))
            continue
        m = _DECL_CONST_RE.search(s)
        if m and m.group(1) not in _SKIP_FUNCS:
            push(consts, m.group(1))
            continue
        m = _DECL_TYPE_RE.search(s)
        if m and not s.endswith(";"):
            push(types, m.group(1))
            continue
        if "=" not in s.split("(", 1)[0] and "<<" not in s.split("(", 1)[0] and "->" not in s.split("(", 1)[0] and "." not in s.split("(", 1)[0]:
            m = _DECL_FUNC_RE.match(s)
            if m and m.group(1) not in _SKIP_FUNCS and not m.group(1).startswith("RUNTIME_TRACE_"):
                push(funcs, m.group(1))
                continue
        m = _DECL_MEMBER_RE.search(s)
        if m:
            push(members, m.group(1))
            continue
        m = _DECL_FIELD_RE.match(s)
        if m and m.group(1) not in _SKIP_FUNCS:
            push(members, m.group(1))

    ordered = methods + types + funcs + consts + members + md_heads
    kind_hint = ""
    if not ordered:
        if non_empty_code == 0 and comment_only > 0 and include_only == 0:
            kind_hint = "주석"
        elif non_empty_code == 0 and include_only > 0:
            kind_hint = "#include"
    return ordered, kind_hint


def _format_name_list(names, max_items=3, max_chars=44):
    picked = []
    total_len = 0
    for n in names:
        extra = len(n) + (1 if picked else 0)
        if picked and (len(picked) >= max_items or total_len + extra > max_chars):
            break
        picked.append(n)
        total_len += extra
    if len(picked) == len(names):
        return "·".join(picked)
    return "·".join(picked) + f" 등 {len(names)}건"


def _summarize_worktree_title(db, event_id, is_first=False):
    versions = [
        (p, a, b)
        for p, a, b in db.execute("SELECT path,old,new FROM versions WHERE event=? ORDER BY path", (event_id,))
        if _allowed(p)
    ]
    if not versions:
        return "작업 폴더 첫 관측" if is_first else "작업 폴더 변경"

    prefix = "첫 관측 · " if is_first else ""
    all_added = all(a is None and b is not None for _, a, b in versions)
    all_deleted = all(a is not None and b is None for _, a, b in versions)

    # 파일 줄기(stem) 묶기 (예: Session.h + Session.cpp -> Session)
    stems = []
    for p, _, _ in versions:
        base = os.path.basename(p)
        stem = os.path.splitext(base)[0] if os.path.splitext(base)[1].lower() in (".h", ".hpp", ".cpp", ".cc", ".c") else base
        if stem not in stems:
            stems.append(stem)

    if all_added:
        label = _format_name_list(stems, 3)
        suffix = f" ({len(versions)}파일)" if len(versions) > len(stems) and len(versions) > 2 else ""
        return f"{prefix}{label} 신설{suffix}"
    if all_deleted:
        label = _format_name_list(stems, 3)
        return f"{prefix}{label} 삭제"

    # views에서 클래스·변경 줄·추가/삭제 건수 수집
    view_rows = db.execute(
        "SELECT class,path,rows,added,deleted FROM views WHERE event=? ORDER BY class='',path",
        (event_id,),
    ).fetchall()
    total_add = 0
    total_del = 0
    by_owner = OrderedDict()
    file_hints = []
    seen_file_paths = set()

    owned_syms = set()
    for owner, path, key, added, deleted in view_rows:
        if not _allowed(path):
            continue
        if owner == "":
            total_add += added
            total_del += deleted
        rows = json.loads(_get(db, key)) if key else []
        syms, hint = _extract_symbols_from_rows(path, rows)
        if owner:
            short_cls = _short_owner(owner)
            bucket = by_owner.setdefault(short_cls, [])
            for s in syms:
                owned_syms.add(s)
                if s not in bucket and s != short_cls:
                    bucket.append(s)
            seen_file_paths.add(path)
        else:
            stem = os.path.splitext(os.path.basename(path))[0] if os.path.splitext(path)[1].lower() in (".h", ".hpp", ".cpp") else os.path.basename(path)
            extra_syms = [s for s in syms if s not in owned_syms and s != stem]
            if extra_syms:
                bucket = by_owner.setdefault(stem, [])
                for s in extra_syms:
                    if s not in bucket:
                        bucket.append(s)
            elif path not in seen_file_paths and hint:
                file_hints.append((os.path.basename(path), hint))

    verb = "추가" if (total_add > 0 and total_del == 0) else ("제거" if (total_del > 0 and total_add == 0) else "수정")

    if len(by_owner) == 1:
        owner_name, syms = next(iter(by_owner.items()))
        if syms:
            sym_text = _format_name_list(syms, 3)
            title = f"{prefix}{owner_name}: {sym_text} {verb}"
        else:
            title = f"{prefix}{owner_name} {verb}"
    elif len(by_owner) == 2:
        parts = []
        for owner_name, syms in by_owner.items():
            parts.append(f"{owner_name}({syms[0]})" if syms else owner_name)
        title = f"{prefix}{' · '.join(parts)} {verb}"
    elif len(by_owner) > 2:
        owners = list(by_owner.keys())
        title = f"{prefix}{'·'.join(owners[:3])} 등 {len(owners)}개 {verb}"
    elif file_hints:
        fname, hint = file_hints[0]
        title = f"{prefix}{fname} {hint} {verb}"
    else:
        base_label = _format_name_list(stems, 3)
        delta = f" (+{total_add} −{total_del})" if (total_add or total_del) else ""
        title = f"{prefix}{base_label} {verb}{delta}"

    if len(title) > 78:
        title = title[:75].rstrip(" ·,:") + "…"
    return title


def _cpp(path):
    """구조 분석기(C/C++/C#·Python·JS/TS·Java·Go·Rust)가 읽을 수 있는 소스인지."""
    return cv_classgraph.parseable(path)


def _changes(old, new):
    a, ab = cv_diff.decode(old)
    b, bb = cv_diff.decode(new)
    if ab or bb:
        return [], "바이너리 파일의 원본 바이트를 보관했습니다."
    left, right = cv_diff.split_lines(a), cv_diff.split_lines(b)
    rows = []
    for op, i, j, k, l in difflib.SequenceMatcher(None, left, right).get_opcodes():
        if op == "equal":
            continue
        for n in range(max(j-i, l-k)):
            has_l, has_r = i+n < j, k+n < l
            rows.append({"t": "mod" if has_l and has_r else ("del" if has_l else "add"),
                         "l": i+n+1 if has_l else None, "lt": left[i+n] if has_l else None,
                         "r": k+n+1 if has_r else None, "rt": right[k+n] if has_r else None})
    return rows, None if rows else "텍스트 줄의 추가·삭제 없이 파일 상태가 바뀌었습니다."


def _counts(rows):
    return sum(r["t"] != "del" for r in rows), sum(r["t"] != "add" for r in rows)


def _save_view(db, event, owner, path, rows, notice=None):
    if not rows and not notice:
        return
    db.execute("INSERT INTO views VALUES (?,?,?,?,?,?,?)",
               (event, owner, path, _put(db, _json(rows)) if rows else None, *_counts(rows), notice))


def _slice_rows(rows, owners):
    groups = defaultdict(list)
    for row, (left, right) in zip(rows, owners):
        for name in {left, right} - {None}:
            item = row
            if row["t"] == "mod" and left != right:
                item = dict(row, t="del", r=None, rt=None, rf=None) if name == left else dict(row, t="add", l=None, lt=None, lf=None)
            groups[name].append(item)
    return groups


class Archive:
    def __init__(self, project, directory):
        self.root = os.path.realpath(project["root"])
        key = _hash(os.path.normcase(self.root).encode("utf-8"))
        self.path = Path(directory) / (key + ".sqlite3")
        self.status = {"state":"waiting", "error":None, "processed":0, "total":0,
                       "updated":0, "location":str(self.path)}
        self._writer = None
        self._parses = OrderedDict()
        self._ai_generation = None
        self._git_refs = None
        self._git_ref_stamp = None
        self._work_stats = {}  # path → (st_ino, st_size, st_mtime_ns, digest)
        self._work_files = None
        self._work_dir_stamp = None
        self._work_watched_dirs = ()
        self._work_files_at = 0.0
        self._last_full_verify = 0.0
        self._schema_lock = threading.Lock()
        self._initialized = False

    def _db(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=30)
        db.row_factory = sqlite3.Row
        with self._schema_lock:
            if not self._initialized:
                try:
                    db.execute("PRAGMA journal_mode=WAL")
                    db.executescript(SCHEMA)
                    self._initialized = True
                except Exception:
                    db.close()
                    raise
        return db

    def acquire(self):
        if self._writer:
            return True
        self.path.parent.mkdir(parents=True, exist_ok=True)
        f = self.path.with_suffix(".lock").open("a+b")
        try:
            if not os.fstat(f.fileno()).st_size:
                f.write(b"0")
                f.flush()
            f.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._writer = f
            return True
        except OSError:
            f.close()
            return False

    def close(self):
        if self._writer:
            self._writer.close()
            self._writer = None

    def _tree(self, db, sha):
        if not sha:
            return {}
        tree = dict(cv_git.commit_blobs(self.root, [sha])[sha])
        tree = {p: oid for p, oid in tree.items() if _allowed(p)}
        remaining = list(set(tree.values()))
        hashes = {}
        for i in range(0, len(remaining), 128):
            batch = remaining[i:i+128]
            marks = ",".join("?" for _ in batch)
            hashes.update(db.execute(f"SELECT oid,blob FROM objects WHERE oid IN ({marks})", batch))
            missing = [oid for oid in batch if oid not in hashes]
            if missing:
                raw = cv_git._cat_batch(self.root, missing)
                for oid in missing:
                    if oid not in raw or raw[oid][1] != "blob":
                        raise ValueError("Git 파일 원문을 읽지 못했습니다.")
                    digest = _put(db, raw[oid][2])
                    db.execute("INSERT OR IGNORE INTO objects VALUES (?,?)", (oid,digest))
                    hashes[oid] = digest
        return {p:hashes[oid] for p, oid in tree.items()}

    @staticmethod
    def _event(db, origin, lane, when, title, versions, *, sha=None, node=None, tool="", baseline=False):
        cur = db.execute("INSERT OR IGNORE INTO events(origin,lane,time,title,sha,node,tool,baseline) VALUES (?,?,?,?,?,?,?,?)",
                         (origin,lane,int(when or 0),title,sha,node,tool,int(baseline)))
        if not cur.rowcount:
            return None
        for path,a,b,h in versions:
            if not h and _cpp(path):
                for digest in {a,b}-{None}:
                    seen = db.execute("SELECT 1 FROM versions WHERE path=? AND (old=? OR new=?) LIMIT 1",
                                      (path,digest,digest)).fetchone()
                    if not seen:
                        db.execute("""INSERT OR IGNORE INTO reindex SELECT v.event FROM versions v JOIN events e
                                      ON e.id=v.event WHERE v.path=? AND v.patch IS NOT NULL AND e.ready=1""",(path,))
                        break
            db.execute("INSERT INTO versions VALUES (?,?,?,?,?)",(cur.lastrowid,path,a,b,h))
        return cur.lastrowid

    def _work_stamp(self, dirs):
        items = []
        gdir = cv_git._git_dir(self.root)
        if gdir:
            try:
                st = os.stat(os.path.join(gdir, "index"))
                items.append(("__index__", st.st_mtime_ns, st.st_size))
            except OSError:
                items.append(("__index__", None, None))
        for d in dirs:
            full = os.path.join(self.root, d) if d else self.root
            try:
                items.append((d, os.stat(full).st_mtime_ns))
            except OSError:
                items.append((d, None))
        return tuple(items)

    def _capture_paths(self, now_mono):
        if (self._work_files is not None and self._work_watched_dirs
                and (now_mono - self._work_files_at) < 15.0):
            if self._work_stamp(self._work_watched_dirs) == self._work_dir_stamp:
                return self._work_files
        paths = [p for p in cv_git.worktree_files(self.root) if _allowed(p)]
        dirs = {""}
        for p in paths:
            parent = os.path.dirname(p).replace("\\", "/")
            if parent:
                dirs.add(parent)
        self._work_watched_dirs = tuple(sorted(dirs))
        self._work_dir_stamp = self._work_stamp(self._work_watched_dirs)
        self._work_files = paths
        self._work_files_at = now_mono
        return paths

    def capture(self):
        """화면 요청과 별도로 현재 내용을 읽어 직전에 보관한 상태와 비교한다."""
        now_mono = time.monotonic()
        # 평시(3초 주기)에는 stat 변경 파일만 읽고, 60초마다 전체 바이트를 재검증해 mtime 유지 재저장도 잡는다.
        full_verify = (now_mono - self._last_full_verify) >= 60.0
        with contextlib.closing(self._db()) as db, db:
            old = dict(db.execute("SELECT path,blob FROM working"))
            fresh = _meta(db,"watch") is None
            if fresh:
                old = self._tree(db,cv_git.head(self.root))
                full_verify = True
            work, deferred = {}, []
            next_stats = {}
            for path in self._capture_paths(now_mono):
                name = os.path.join(self.root, path)
                try:
                    st = os.stat(name)
                except OSError:
                    deferred.append(path)
                    if path in old:
                        work[path] = old[path]
                    continue
                stat_key = (st.st_ino, st.st_size, st.st_mtime_ns)
                cached = self._work_stats.get(path)
                if not full_verify and cached is not None and cached[:3] == stat_key and cached[3] == old.get(path):
                    digest = cached[3]
                    work[path] = digest
                    next_stats[path] = cached
                    continue
                if os.path.normcase(os.path.realpath(name)) != os.path.normcase(os.path.normpath(name)):
                    continue
                try:
                    with open(name,"rb") as stream:
                        before = os.fstat(stream.fileno())
                        raw = stream.read()
                        after = os.stat(name)
                    if (before.st_ino,before.st_size,before.st_mtime_ns) != (after.st_ino,after.st_size,after.st_mtime_ns):
                        raise OSError("저장 중인 파일")
                except OSError:
                    deferred.append(path)
                    if path in old:
                        work[path]=old[path]
                    continue
                digest = _hash(raw)
                if digest != old.get(path):
                    _put(db,raw)
                work[path] = digest
                next_stats[path] = (after.st_ino, after.st_size, after.st_mtime_ns, digest)
            self._work_stats = next_stats
            if full_verify and not deferred:
                self._last_full_verify = now_mono
            when = _now()
            versions = []
            for path in sorted(old.keys() | work.keys()):
                digest = work.get(path)
                if old.get(path) != digest:
                    versions.append((path,old.get(path),digest,None))
            if versions:
                self._event(db,uuid.uuid4().hex,"worktree",when,
                            "작업 폴더 첫 관측" if fresh else "작업 폴더 변경",versions)
            if fresh or versions:
                if fresh:
                    db.executemany("INSERT INTO working VALUES (?,?)", work.items())
                else:
                    for path,_,new,_ in versions:
                        if new:
                            db.execute("INSERT OR REPLACE INTO working VALUES (?,?)", (path,new))
                        else:
                            db.execute("DELETE FROM working WHERE path=?", (path,))
                _set(db,"watch",when)
            self.status["captureError"] = ("다음 확인 때 다시 읽을 파일: "+", ".join(deferred[:4])) if deferred else None
            self.status["lastCheck"] = when

    def _refs_stamp(self):
        gdir = cv_git._git_dir(self.root)
        if not gdir:
            return None
        items = []
        for rel in ("HEAD", "packed-refs"):
            p = os.path.join(gdir, rel)
            try:
                st = os.stat(p)
                items.append((rel, st.st_mtime_ns, st.st_size))
            except OSError:
                items.append((rel, None, None))
        refs_dir = os.path.join(gdir, "refs")
        if os.path.isdir(refs_dir):
            for dp, _, fns in os.walk(refs_dir):
                for fn in sorted(fns):
                    p = os.path.join(dp, fn)
                    try:
                        st = os.stat(p)
                        items.append((os.path.relpath(p, gdir), st.st_mtime_ns, st.st_size))
                    except OSError:
                        pass
        return tuple(items)

    def import_git(self, stop):
        stamp = self._refs_stamp()
        if stamp is not None and stamp == self._git_ref_stamp and self._git_refs:
            return
        refs = set()
        ref_format = "%(objecttype) %(objectname) %(*objecttype) %(*objectname)"
        for line in cv_git._text(cv_git._run(self.root,["for-each-ref","--format="+ref_format])).splitlines():
            parts=line.split()
            if parts and parts[0]=="commit":
                refs.add(parts[1])
            elif len(parts)==4 and parts[2]=="commit":
                refs.add(parts[3])
        head = cv_git.head(self.root)
        if head:
            refs.add(head)
        if refs == self._git_refs or not refs:
            self._git_ref_stamp = stamp
            return
        with contextlib.closing(self._db()) as db:
            previous = json.loads(_meta(db,"refs") or "[]")
            args = ["log","--topo-order","--reverse","--format=%H%x00%P%x00%ct%x00%s",*sorted(refs)]
            proc = cv_git._run(self.root, args+["^"+s for s in previous], check=False)
            if proc.returncode:
                proc = cv_git._run(self.root, args)
            for raw in proc.stdout.split(b"\n"):
                vals = raw.decode("utf-8","replace").split("\0",3)
                if len(vals)!=4:
                    continue
                sha, parents, seconds, title = vals
                if stop.is_set():
                    return
                if db.execute("SELECT 1 FROM events WHERE origin=?", ("git:"+sha,)).fetchone():
                    continue
                with db:
                    parent = parents.split()[0] if parents else None
                    old, new = self._tree(db,parent), self._tree(db,sha)
                    changed = [(p,old.get(p),new.get(p),None) for p in sorted(old.keys()|new.keys())
                               if old.get(p)!=new.get(p)]
                    self._event(db,"git:"+sha,"git",int(seconds)*1000,title or sha[:8],changed,
                                sha=sha,node="git:"+sha,baseline=not parent)
            with db:
                _set(db,"refs",json.dumps(sorted(refs)))
            self._git_refs = refs
            self._git_ref_stamp = stamp

    def import_ai(self, index, stop):
        generation = index.generation
        if self._ai_generation == generation:
            return
        groups = index.groups(self.root)
        paths = {cv_nodes._rel(self.root,r["path"]).replace("\\","/")
                 for group in groups for r in group["records"]}
        paths = [p for p in paths if _allowed(p)]
        ignored = set()
        if paths:
            answer = cv_git._run(self.root,["check-ignore","--stdin","-z"],
                                 data=b"\0".join(p.encode("utf-8") for p in paths)+b"\0", check=False)
            if answer.returncode not in (0,1):
                raise cv_git.GitError("AI 편집 경로의 Git 제외 규칙을 확인하지 못했습니다.")
            ignored = set(cv_git._text(answer).split("\0"))
        with contextlib.closing(self._db()) as db:
            for group in groups:
                for r in group["records"]:
                    if stop.is_set():
                        return
                    path = cv_nodes._rel(self.root,r["path"]).replace("\\","/")
                    if not _allowed(path) or path in ignored:
                        continue
                    key = r["lane"]+":"+r["id"]
                    payload = {k:r.get(k) for k in ("id","kind","tool","exact","hunks","session","group","time")}
                    data = _json(payload)
                    known = db.execute("SELECT id FROM events WHERE origin=?", (key,)).fetchone()
                    if known:
                        # 색인 방식이 바뀌어 같은 편집의 덩어리가 달라졌으면(예: 탭 복원) 보관 패치를 바꾸고 클래스 배정을 다시 한다.
                        stored = db.execute("SELECT patch FROM versions WHERE event=? AND path=?", (known[0],path)).fetchone()
                        if stored and stored[0] and stored[0] != _hash(data):
                            with db:
                                db.execute("UPDATE versions SET patch=? WHERE event=? AND path=?",
                                           (_put(db,data),known[0],path))
                                db.execute("INSERT OR IGNORE INTO reindex VALUES (?)", (known[0],))
                        continue
                    with db:
                        patch = _put(db,data)
                        self._event(db,key,r["lane"],r["time"],group.get("label") or r.get("tool") or path,
                                    [(path,None,None,patch)],node=group["id"],tool=r.get("tool") or "")
            self._ai_generation = generation

    def _source(self, db, path, digest):
        if not digest or not _cpp(path):
            return None
        key = (path, digest)
        if key not in self._parses:
            txt, binary = cv_diff.decode(_get(db,digest))
            src = None if binary else cv_classgraph.make_source(path,cv_diff.split_lines(txt),relationships=False)
            self._parses[key] = src
            if len(self._parses)>96:
                self._parses.popitem(last=False)
        self._parses.move_to_end(key)
        return self._parses[key]

    def seed_types(self, db, versions):
        for path, dig in versions:
            src = self._source(db,path,dig)
            if src and src.classes:
                db.executemany("INSERT OR IGNORE INTO types VALUES (?)", ((n,) for n in src.classes))

    def _witnesses(self, db, path):
        sql = """SELECT old FROM versions WHERE path=? AND old IS NOT NULL
                 UNION SELECT new FROM versions WHERE path=? AND new IS NOT NULL
                 UNION SELECT blob FROM working WHERE path=?"""
        for (digest,) in db.execute(sql,(path,path,path)):
            source = self._source(db,path,digest)
            if source:
                yield source

    def _ai_file(self, db, path, evidence, known):
        rows, owners = [], []
        patch = json.loads(_get(db,evidence))
        complete = patch["kind"] in ("add","create","delete")
        for h in cv_diff.from_json_hunks(patch["hunks"]):
            local = cv_diff.DiffView(path)
            local.add_hunks([dict(h,os=1,ns=1)],leading_gap=False)
            offsets = [r for r in local.rows if r["t"] in cv_classgraph.EDIT]
            view = cv_diff.DiffView(path)
            view.add_hunks([h],leading_gap=False)
            actual = [r for r in view.rows if r["t"] in cv_classgraph.EDIT]
            rows.extend(actual)
            possible = [[set(),set()] for _ in actual]
            sides = [[s for tag,s in h["lines"] if tag!="+"] , [s for tag,s in h["lines"] if tag!="-"]]
            if _cpp(path):
                def record(side, source, offset):
                    pos, txt = ("l","lt") if side==0 else ("r","rt")
                    for i,r in enumerate(offsets):
                        if r[pos] is not None:
                            possible[i][side].add(source.owner(offset+r[pos],r[txt],known|source.classes))
                if complete:
                    for side, block in enumerate(sides):
                        record(side,cv_classgraph.make_source(path,block,relationships=False),0)
                else:
                    # 원래 덩어리가 한 위치에서만 일치하는 보관 원문을 사용한다.
                    # 다른 시점의 파일에서 소유 클래스가 달라지면 파일 이력에만 남긴다.
                    for src in self._witnesses(db,path):
                        for side, block in enumerate(sides):
                            if not block or not any(re.search(r"\w",x) for x in block):
                                continue
                            hits=(i for i,line in enumerate(src.lines) if line==block[0] and src.lines[i:i+len(block)]==block)
                            at=next(hits,None)
                            if at is not None:
                                if next(hits,None) is not None:
                                    for i,r in enumerate(offsets):
                                        if r["l" if side==0 else "r"] is not None:
                                            possible[i][side].add(None)
                                    continue
                                record(side,src,at)
                                if sides[1-side]:
                                    other = src.lines[:at]+sides[1-side]+src.lines[at+len(block):]
                                    record(1-side,cv_classgraph.make_source(path,other,relationships=False),at)
            owners.extend(tuple(next(iter(opts)) if len(opts)==1 else None for opts in pair) for pair in possible)
        return rows, owners, (None if complete else "AI 편집 기록의 변경 줄입니다.")

    def index_pending(self, stop):
        self._backfill_worktree_titles(stop)
        with contextlib.closing(self._db()) as db:
            tasks = db.execute("""SELECT id,baseline FROM events WHERE ready=0 OR id IN (SELECT event FROM reindex)
                                  ORDER BY ready,baseline DESC,id""").fetchall()
            if not tasks:
                return
            with db:
                self.seed_types(db,db.execute("SELECT path,blob FROM working"))
            self.status.update(state="indexing",processed=0,total=len(tasks))
            for index,(event,baseline) in enumerate(tasks):
                if stop.is_set():
                    return
                files = db.execute("SELECT path,old,new,patch FROM versions WHERE event=?", (event,)).fetchall()
                with db:
                    db.execute("DELETE FROM views WHERE event=?", (event,))
                    db.execute("DELETE FROM reindex WHERE event=?", (event,))
                    self.seed_types(db,((p,d) for p,a,b,_ in files for d in (a,b) if d))
                    known = {r[0] for r in db.execute("SELECT name FROM types")}
                    for path,a,b,patch in files:
                        if patch:
                            rows, owners, notice = self._ai_file(db,path,patch,known)
                        elif baseline:
                            rows, owners, notice = [], [], "최초 Git 기준입니다. 이 시점의 원문을 보관했습니다."
                        else:
                            rows, notice = _changes(_get(db,a),_get(db,b))
                            old, new = self._source(db,path,a), self._source(db,path,b)
                            owners = [(old.owner(r["l"],r["lt"],known) if old else None,
                                       new.owner(r["r"],r["rt"],known) if new else None) for r in rows]
                            for row, (left,right) in zip(rows,owners):
                                for prefix, name, src in (("l",left,old),("r",right,new)):
                                    if name:
                                        method=src.function_lines[row[prefix]-1]
                                        if method:
                                            row[prefix+"f"]=method
                        _save_view(db,event,"",path,rows,notice or (None if rows else "보관한 편집 기록입니다."))
                        for name, selected in _slice_rows(rows,owners).items():
                            _save_view(db,event,name,path,selected)
                        if baseline:
                            source = self._source(db,path,b)
                            for name in source.classes if source else ():
                                _save_view(db,event,name,path,[],notice)
                    ev_row = db.execute("SELECT lane,title FROM events WHERE id=?", (event,)).fetchone()
                    if ev_row and ev_row["lane"] == "worktree" and ev_row["title"] in _GENERIC_WORKTREE_TITLES:
                        new_title = _summarize_worktree_title(db, event, is_first=(ev_row["title"] == "작업 폴더 첫 관측"))
                        db.execute("UPDATE events SET title=? WHERE id=?", (new_title, event))
                    db.execute("UPDATE events SET ready=1 WHERE id=?", (event,))
                    _set(db,"version",int(_meta(db,"version") or 0)+1)
                    _set(db,"updated",_now())
                self.status["processed"] = index+1

    def _backfill_worktree_titles(self, stop):
        with contextlib.closing(self._db()) as db:
            if _meta(db, "worktree_title_v") == _TITLE_VERSION:
                return
            rows = db.execute(
                "SELECT id,title FROM events WHERE ready=1 AND lane='worktree' ORDER BY id"
            ).fetchall()
            updated = 0
            with db:
                for ev_id, old_title in rows:
                    if stop.is_set():
                        return
                    is_first = old_title == "작업 폴더 첫 관측" or old_title.startswith("첫 관측 · ")
                    new_title = _summarize_worktree_title(db, ev_id, is_first=is_first)
                    if new_title != old_title:
                        db.execute("UPDATE events SET title=? WHERE id=?", (new_title, ev_id))
                        updated += 1
                _set(db, "worktree_title_v", _TITLE_VERSION)
                if updated:
                    _set(db, "version", int(_meta(db, "version") or 0) + 1)
                    _set(db, "updated", _now())

    @staticmethod
    def _filter_class(value):
        value = (value or "").removeprefix("class:")
        match = re.fullmatch(r"(.+)@(.+)#[0-9]+",value)
        return (match[1],match[2]) if match else (value,None)

    def listing(self, query):
        owner, scoped_path = self._filter_class(query.get("class"))
        filters, args = ["e.ready=1"], []
        if owner or scoped_path:
            filters.append("EXISTS(SELECT 1 FROM views x WHERE x.event=e.id AND x.class=?"+
                           (" AND x.path=?)" if scoped_path else ")"))
            args.append(owner)
            if scoped_path:
                args.append(scoped_path)
        lane = query.get("lane")
        if lane:
            filters.append("e.lane=?"); args.append(lane)
        for key, op in (("start",">="),("end","<")):
            if query.get(key):
                if not re.fullmatch(r"-?\d{1,18}",str(query[key])):
                    raise ValueError("이력 시간 범위가 올바르지 않습니다.")
                filters.append("e.time"+op+"?"); args.append(int(query[key]))
        for word in (query.get("q") or "").lower().split():
            filters.append("""(instr(lower(e.title||' '||e.tool||' '||e.lane||' '||coalesce(e.sha,'')||
                CASE e.lane WHEN 'worktree' THEN ' 작업 폴더 감지' WHEN 'git' THEN ' 깃 커밋'
                WHEN 'claude' THEN ' 클로드' WHEN 'codex' THEN ' 코덱스' WHEN 'gemini' THEN ' 제미나이 안티그래비티' ELSE '' END),?)>0 OR
                EXISTS(SELECT 1 FROM versions f WHERE f.event=e.id AND instr(lower(f.path),?)>0))""")
            args.extend((word,word))
        where = " AND ".join(filters)
        with contextlib.closing(self._db()) as db:
            db.execute("BEGIN")
            total = db.execute("SELECT count(*) FROM events e WHERE "+where,args).fetchone()[0]
            cursor = query.get("before")
            if cursor:
                match = re.fullmatch(r"(\d+)\.(\d+)",cursor)
                if not match:
                    raise ValueError("이력 페이지 위치가 올바르지 않습니다.")
                where += " AND (e.time,e.id)<(?,?)"; args.extend(map(int,match.groups()))
            result = db.execute("SELECT e.* FROM events e WHERE "+where+
                                " ORDER BY e.time DESC,e.id DESC LIMIT ?",[*args,PAGE_SIZE+1]).fetchall()
            items = []
            for row in result[:PAGE_SIZE]:
                brief = self._brief(row)
                sql = "SELECT path,added,deleted FROM views WHERE event=? AND class=?"
                paths = [p for p in db.execute(sql+(" AND path=?" if scoped_path else "")+" ORDER BY path",
                                               [row["id"],owner]+([scoped_path] if scoped_path else [])).fetchall()
                         if _allowed(p[0])]
                if not paths and row["lane"] != "git":
                    continue
                brief.update(files=[p for p,_,_ in paths],add=sum(a for _,a,_ in paths),delCount=sum(d for _,_,d in paths))
                brief["del"] = brief.pop("delCount")
                items.append(brief)
            more = len(result)>PAGE_SIZE
            status = dict(self.status,updated=int(_meta(db,"updated") or 0))
            status["error"] = " · ".join(s for s in (status.get("error"),status.get("captureError")) if s) or None
            payload = {"items":items,"total":total,"nextCursor":f"{items[-1]['time']}.{items[-1]['id']}" if more else None,
                       "version":int(_meta(db,"version") or 0),"status":status}
            if query.get("hours")=="1":
                sql = "SELECT DISTINCT (time/3600000)*3600000 FROM events WHERE ready=1"
                payload["hours"] = [r[0] for r in db.execute(sql+(" AND lane=?" if lane else "")+" ORDER BY 1 DESC",
                                                             (lane,) if lane else ())]
            return payload

    @staticmethod
    def _brief(row):
        note = None
        if row["lane"] == "worktree":
            # 스크립트로 직접 고친 파일처럼 편집 기록이 없는 변경은 이 감지 이력에만 남는다.
            is_first = row["title"] == "작업 폴더 첫 관측" or row["title"].startswith("첫 관측 · ")
            note = ("마지막 Git 커밋 이후 누적된 변경을 감시 시작 때 처음 감지한 시각입니다. 실제 수정 시각이 아닙니다."
                    if is_first else
                    "작업 폴더에서 변경을 감지한 시각입니다. 서버가 꺼져 있던 동안의 변경은 다음 감지에 합쳐집니다.")
        return {"id":str(row["id"]),"lane":row["lane"],"time":row["time"],"title":row["title"],
                "nodeId":row["node"],"sha":row["sha"],"tool":row["tool"],"note":note}

    def entry(self, query, *, with_owners=False):
        if not re.fullmatch(r"\d{1,18}",str(query.get("id") or "0")):
            raise ValueError("보관 이력 번호가 올바르지 않습니다.")
        event = int(query.get("id") or 0)
        owner, scoped_path = self._filter_class(query.get("class"))
        with contextlib.closing(self._db()) as db:
            db.execute("BEGIN")
            item = db.execute("SELECT * FROM events WHERE id=? AND ready=1",(event,)).fetchone()
            if item is None:
                return None
            if query.get("graph")=="1":
                return ({"nodes":[],"edges":[],"notice":"최초 Git 기준에는 이전 상태와 비교한 변경이 없습니다."}
                        if item["baseline"] else self._graph(db,event))
            files = []
            for path,key,notice in db.execute("SELECT path,rows,notice FROM views WHERE event=? AND class=? ORDER BY path",
                                              (event,owner)):
                if scoped_path and path!=scoped_path:
                    continue
                if not _allowed(path):
                    continue
                changes=json.loads(_get(db,key)) if key else []
                if with_owners and changes:
                    self._add_owners(db, event, path, owner, changes)
                functions=sorted({row[k] for row in changes for k in ("lf","rf") if row.get(k)})
                files.append({"path":path,"changes":changes,"notice":notice,"functions":functions})
            return dict(self._brief(item),files=files) if files or not owner else None

    @staticmethod
    def _add_owners(db, event, path, owner, changes):
        if owner:
            for row in changes:
                row["owner"] = owner
            return
        # 같은 텍스트가 다른 클래스에 있으면 다른 위치로 이동하지 않도록 당시 귀속을 함께 전달한다.
        owners = defaultdict(set)
        for name, key in db.execute("SELECT class,rows FROM views WHERE event=? AND path=? AND class<>'' AND rows IS NOT NULL",
                                    (event, path)):
            for row in json.loads(_get(db, key)):
                if row.get("rt") is not None:
                    owners[row["r"], row["rt"]].add(name)
        for row in changes:
            candidates = owners.get((row["r"], row["rt"]))
            if candidates and len(candidates) == 1:
                row["owner"] = next(iter(candidates))

    @staticmethod
    def _graph(db,event):
        nodes, claimed = {}, defaultdict(Counter)
        for owner,path,key,notice in db.execute(
                "SELECT class,path,rows,notice FROM views WHERE event=? ORDER BY class DESC,path",(event,)):
            rows = json.loads(_get(db,key)) if key else []
            if owner:
                for row in rows:
                    for side in ("l","r"):
                        if row[side+"t"] is not None:
                            claimed[path][side,row[side],row[side+"t"]] += 1
            else:
                residual = []
                for r in rows:
                    row = dict(r)
                    for side in ("l","r"):
                        k = side,row[side],row[side+"t"]
                        if row[side+"t"] is not None and claimed[path][k]:
                            claimed[path][k]-=1
                            row[side]=row[side+"t"]=None
                    if row["lt"] is not None or row["rt"] is not None:
                        row["t"]="add" if row["lt"] is None else ("del" if row["rt"] is None else "mod")
                        residual.append(row)
                if not residual and (rows or not notice):
                    continue
                rows=residual
            name=("class:"+owner) if owner else ("file:"+path)
            node=nodes.setdefault(name,{"id":name,"label":owner or path,"kind":"class" if owner else "file","files":[]})
            node["files"].append({"path":path,"changes":rows,"notice":notice,"rows":list(range(len(rows)))})
        return {"nodes":list(nodes.values()),"edges":[]}


class Service:
    """한 프로젝트의 디스크 보관함에는 한 프로세스만 쓴다. 다른 뷰어도 같은 보관함을 조회할 수 있다."""

    def __init__(self, projects, directory, index, interval):
        self.directory = directory
        self.archives = {p["id"]:Archive(p,directory) for p in projects}
        self.index, self.interval = index, interval
        self.stop = threading.Event()
        self.threads = []

    def add(self, project):
        """실행 중에 추가한 프로젝트의 보관함을 만들고, 감시가 이미 돌고 있으면 바로 시작한다."""
        if project["id"] in self.archives:
            return
        ar = Archive(project, self.directory)
        self.archives[project["id"]] = ar
        if self.threads:
            t = threading.Thread(target=self._watch, args=(ar,), name="history-watch", daemon=True)
            self.threads.append(t)
            t.start()

    def start(self):
        if self.threads:
            return
        for ar in self.archives.values():
            t = threading.Thread(target=self._watch,args=(ar,),name="history-watch",daemon=True)
            self.threads.append(t)
            t.start()

    def _watch(self, ar):
        bg = None
        try:
            while not self.stop.is_set():
                try:
                    if ar.acquire():
                        try:
                            ar.capture()
                        except (OSError,ValueError,sqlite3.Error,cv_git.GitError) as exc:
                            ar.status["captureError"]=str(exc)
                        if bg is None:
                            bg=threading.Thread(target=self._index,args=(ar,),name="history-import",daemon=True)
                            bg.start()
                    else:
                        ar.status["state"]="reader"
                except (OSError,ValueError,sqlite3.Error,cv_git.GitError) as e:
                    ar.status["captureError"]=str(e)
                self.stop.wait(self.interval)
        finally:
            if bg:
                bg.join()
            ar.close()

    def _index(self, ar):
        while not self.stop.is_set():
            errors = []
            for action in (lambda:ar.import_git(self.stop),lambda:self.index.refresh_async(min_interval=self.interval),
                           lambda:ar.import_ai(self.index,self.stop),lambda:ar.index_pending(self.stop)):
                try:
                    action()
                except Exception as exc:
                    errors.append(str(exc))
            ar.status.update(state="error" if errors else "idle",error=" · ".join(errors) or None)
            self.stop.wait(self.interval)

    def close(self):
        self.stop.set()
        for t in self.threads:
            t.join()
