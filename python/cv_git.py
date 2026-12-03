"""프로젝트의 Git 저장소에서 변경 목록과 좌우 비교를 만들고, 기준 저장(커밋)을 만든다.

- 읽기 명령에는 --no-optional-locks를 붙여 사용자의 Git 작업과 잠금이 부딪치지 않게 한다.
- 서버 안의 Git 호출은 _GIT_LOCK으로 한 번에 하나씩 실행한다.
- 화면에서 받은 경로는 git status·diff-tree가 돌려준 목록에 있을 때만 쓴다(목록 밖 경로는 거절).
- 비교는 --ignore-cr-at-eol로 줄 끝 CR만 다른 줄을 빼고, 줄바꿈 형식이 바뀐 것은 따로 알린다.
- 빌드 확인(cv_build)과 줄별 출처(cv_origins)가 쓰는 파일 목록·트리·blame도 여기서 읽는다. 모두 읽기 명령이다.
"""
import datetime
import hashlib
import os
import shutil
import subprocess
import threading

import cv_diff

GIT = shutil.which("git") or r"C:\Program Files\Git\cmd\git.exe"
COMMIT_LIMIT = 300
WORKTREE_ID = "git:worktree"
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"  # Git의 빈 트리(첫 커밋과 비교할 때)
MAX_COMMIT_FILE = 1024 * 1024  # 기준 저장에서 막는 파일 크기: 1MB 초과
DIFF_ARGS = ["--no-color", "--no-ext-diff", "--ignore-cr-at-eol", "-U3"]
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_GIT_LOCK = threading.Lock()
_COMMIT_CACHE = {}  # (커밋, 경로) → 비교 결과. 커밋 내용은 바뀌지 않으므로 계속 쓴다.
_COMMITS_CACHE = {}  # (norm_root, head_sha) → commits() 결과 목록. HEAD가 같으면 불변.
_WORKTREE_DIFF_CACHE = {}  # (norm_root, before, path, status, mtime_ns, size) → (diff, old_data, new_data)
_CACHE_LOCK = threading.Lock()


class GitError(RuntimeError):
    pass


def _run(root, args, check=True, data=None, read=True):
    cmd = [GIT, "-c", "core.quotepath=false"]
    if read:
        cmd.append("--no-optional-locks")
    with _GIT_LOCK:
        proc = subprocess.run(cmd + args, cwd=root, input=data, capture_output=True, creationflags=_NO_WINDOW)
    if check and proc.returncode != 0:
        message = proc.stderr.decode("utf-8", "replace").strip()
        raise GitError(message or f"git {' '.join(args[:2])} 실패(종료 코드 {proc.returncode})")
    return proc


def _text(proc):
    return proc.stdout.decode("utf-8", "replace")


def has_repo(root):
    return os.path.exists(os.path.join(root, ".git"))


def _git_dir(root):
    dot = os.path.join(root, ".git")
    if os.path.isdir(dot):
        return dot
    if os.path.isfile(dot):
        try:
            with open(dot, "r", encoding="utf-8", errors="replace") as f:
                line = f.readline().strip()
            if line.startswith("gitdir:"):
                target = line[7:].strip()
                return target if os.path.isabs(target) else os.path.normpath(os.path.join(root, target))
        except OSError:
            return None
    return None


def _is_sha40(text):
    return len(text) == 40 and all(c in "0123456789abcdefABCDEF" for c in text)


def head(root):
    if not has_repo(root):
        return None
    gdir = _git_dir(root)
    if gdir:
        try:
            with open(os.path.join(gdir, "HEAD"), "r", encoding="utf-8", errors="replace") as f:
                raw = f.read().strip()
            if _is_sha40(raw):
                return raw.lower()
            if raw.startswith("ref:"):
                ref = raw[4:].strip()
                ref_path = os.path.join(gdir, *ref.split("/"))
                if os.path.isfile(ref_path):
                    with open(ref_path, "r", encoding="utf-8", errors="replace") as rf:
                        val = rf.read().strip()
                    if _is_sha40(val):
                        return val.lower()
                # commondir(worktree) 또는 packed-refs 확인
                common = gdir
                cd_file = os.path.join(gdir, "commondir")
                if os.path.isfile(cd_file):
                    with open(cd_file, "r", encoding="utf-8", errors="replace") as cf:
                        rel = cf.read().strip()
                    common = rel if os.path.isabs(rel) else os.path.normpath(os.path.join(gdir, rel))
                    common_ref = os.path.join(common, *ref.split("/"))
                    if os.path.isfile(common_ref):
                        with open(common_ref, "r", encoding="utf-8", errors="replace") as rf:
                            val = rf.read().strip()
                        if _is_sha40(val):
                            return val.lower()
                packed = os.path.join(common, "packed-refs")
                if os.path.isfile(packed):
                    with open(packed, "r", encoding="utf-8", errors="replace") as pf:
                        for line in pf:
                            if not line or line[0] in ("#", "^"):
                                continue
                            parts = line.strip().split(" ", 1)
                            if len(parts) == 2 and parts[1] == ref and _is_sha40(parts[0]):
                                return parts[0].lower()
        except OSError:
            pass
    proc = _run(root, ["rev-parse", "--verify", "-q", "HEAD"], check=False)
    return _text(proc).strip() or None


def _ms(iso_text):
    try:
        return int(datetime.datetime.fromisoformat(iso_text).timestamp() * 1000)
    except ValueError:
        return 0


# ---------------------------------------------------------------- 커밋 목록

def commits(root):
    """최근 커밋 목록(오래된 순). 각 항목에 바뀐 파일과 추가·삭제 줄 수를 담는다."""
    cur_head = head(root)
    if not cur_head:
        return []
    cache_key = (os.path.normcase(os.path.realpath(root)), cur_head)
    with _CACHE_LOCK:
        cached = _COMMITS_CACHE.get(cache_key)
    if cached is not None:
        return [dict(c) for c in cached]
    out = _text(_run(root, ["log", f"-n{COMMIT_LIMIT}", "--numstat", "-z",
                            "--format=%x1e%H%x1f%P%x1f%an%x1f%aI%x1f%cI%x1f%s"]))
    result = []
    for block in out.split("\x1e"):
        if not block.strip("\0\n"):
            continue
        header, _, rest = block.partition("\n")
        header = header.strip("\0")  # -z 출력은 머리줄 끝에 NUL을 붙인다
        sha, parents, author, when, committed, subject = (header.split("\x1f", 5) + [""] * 6)[:6]
        files, added, deleted = [], 0, 0
        items = rest.split("\0")
        i = 0
        while i < len(items):
            parts = items[i].strip("\n").split("\t")
            i += 1
            if len(parts) != 3:
                continue
            a, d, path = parts
            if not path and i + 1 < len(items):  # 이름 바꾸기: 원래 이름, 새 이름이 이어진다
                # 트리는 원래 경로를 삭제(D)로 함께 보여 주므로, 원래 경로를 골라도 이 노드가 강조되게 둘 다 넣는다.
                files.append(items[i])
                path = items[i + 1]
                i += 2
            files.append(path)
            added += int(a) if a.isdigit() else 0
            deleted += int(d) if d.isdigit() else 0
        result.append({"id": "git:" + sha, "lane": "git", "kind": "commit", "root": not parents.strip(),
                       "time": _ms(when), "commitTime": _ms(committed), "title": subject, "author": author, "sha": sha,
                       "files": files, "add": added, "del": deleted})
    result.reverse()
    with _CACHE_LOCK:
        if len(_COMMITS_CACHE) > 16:
            _COMMITS_CACHE.clear()
        _COMMITS_CACHE[cache_key] = [dict(c) for c in result]
    return result


# ---------------------------------------------------------------- 지금 작업

def _status_entries(root):
    """마지막 커밋 이후 바뀐 파일: [(경로, "A"|"M"|"D")]. 커밋이 없으면 모든 파일이 새 파일이다."""
    out = _text(_run(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
    items = out.split("\0")
    result = []
    i = 0
    while i < len(items):
        entry = items[i]
        i += 1
        if len(entry) < 4:
            continue
        code, path = entry[:2], entry[3:]
        if "R" in code or "C" in code:
            original = items[i] if i < len(items) else ""
            i += 1
            result.append((path, "A"))
            if "R" in code and original:
                result.append((original, "D"))
            continue
        if code == "??" or "A" in code:
            status = "A"
        elif "D" in code:
            status = "D"
        else:
            status = "M"
        result.append((path, status))
    return result


def change_signature(root, *, head_sha=None, entries=None):
    """지금 작업이 바뀌었는지 비교할 짧은 값. 저장소가 없으면 None.
    HEAD, 바뀐 파일 목록에 각 파일의 크기·수정 시각을 더해 만든다. 이미 바뀐 파일을 다시 고치면
    status 결과는 같으므로 수정 시각까지 넣어야 알아챈다."""
    if not has_repo(root):
        return None
    cur_head = head(root) if head_sha is None else head_sha
    cur_entries = _status_entries(root) if entries is None else entries
    digest = hashlib.sha1((cur_head or "").encode("ascii"))
    for path, status in cur_entries:
        digest.update(f"\0{status}{path}".encode("utf-8", "surrogateescape"))
        try:
            st = os.stat(os.path.join(root, path))
            digest.update(f"|{st.st_mtime_ns}|{st.st_size}".encode("ascii"))
        except OSError:
            digest.update(b"|-")  # 지운 파일
    return digest.hexdigest()


def _numstat(root, args):
    """git diff --numstat -z 결과: {경로: (추가, 삭제)}. 바이너리는 (0, 0)이다."""
    out = _text(_run(root, ["diff", "--numstat", "-z", "--ignore-cr-at-eol", *args]))
    items = out.split("\0")
    result = {}
    i = 0
    while i < len(items):
        parts = items[i].split("\t")
        i += 1
        if len(parts) != 3:
            continue
        a, d, path = parts
        if not path and i + 1 < len(items):
            path = items[i + 1]
            i += 2
        result[path] = (int(a) if a.isdigit() else 0, int(d) if d.isdigit() else 0)
    return result


def _read_file(root, path):
    try:
        with open(os.path.join(root, path), "rb") as f:
            return f.read()
    except OSError:
        return None


def worktree_files(root):
    """지금 작업의 파일 목록: Git이 무시하지 않는 파일(추적 중 + 새 파일) 중 디스크에 있는 것.

    커밋하면 들어갈 파일과 같은 범위다. 빌드 복사본, 전체 파일 트리, 줄별 출처가 이 목록만 쓴다.
    """
    out = _text(_run(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
    # 병합 충돌 중이면 같은 경로가 단계마다 여러 번 나오므로 한 번만 남긴다
    paths = dict.fromkeys(p for p in out.split("\0") if p)
    return [p for p in paths if os.path.isfile(os.path.join(root, p))]


# ---------------------------------------------------------------- 커밋의 파일 목록(트리)

_TREE_ENTRIES = {}  # 트리 id → [(모드, 이름, id)]. 트리 내용은 바뀌지 않으므로 계속 쓴다.
_COMMIT_TREE = {}   # 커밋 sha → 루트 트리 id
_TREE_FLAT = {}     # 트리 id → [(그 트리 기준 경로, blob id)]
_TREE_LOCK = threading.Lock()


def _cat_batch(root, names):
    """git cat-file --batch로 여러 객체를 한 번의 실행으로 읽는다: {요청 이름: (id, 종류, 바이트)}. 없는 객체는 빠진다."""
    out = _run(root, ["cat-file", "--batch"], data=("\n".join(names) + "\n").encode("utf-8")).stdout
    result, pos = {}, 0
    for name in names:
        end = out.find(b"\n", pos)
        if end < 0:
            break
        parts = out[pos:end].decode("utf-8", "replace").split()
        pos = end + 1
        if len(parts) != 3 or not parts[2].isdigit():  # "<이름> missing" 등
            continue
        size = int(parts[2])
        result[name] = (parts[0], parts[1], out[pos:pos + size])
        pos += size + 1
    return result


def _parse_tree(data):
    entries, i = [], 0
    while i < len(data):
        sp = data.index(b" ", i)
        nul = data.index(b"\0", sp)
        entries.append((data[i:sp].decode("ascii"), data[sp + 1:nul].decode("utf-8", "replace"),
                        data[nul + 1:nul + 21].hex()))
        i = nul + 21
    return entries


def _flatten(tree_id):
    if tree_id not in _TREE_FLAT:
        files = []
        for mode, name, oid in _TREE_ENTRIES[tree_id]:
            if mode == "40000":
                files += [(name + "/" + path, blob) for path, blob in _flatten(oid)]
            elif mode != "160000":  # 서브모듈은 내용이 이 저장소에 없으므로 뺀다
                files.append((name, oid))
        _TREE_FLAT[tree_id] = files
    return _TREE_FLAT[tree_id]


def commit_blobs(root, shas):
    """커밋별 파일 목록 {sha: [(경로, blob id)]}. `git ls-tree -r <sha>`와 같은 내용(서브모듈 제외)이다.

    커밋 300개를 ls-tree로 하나씩 읽으면 Git을 300번 실행해야 해서, cat-file --batch로 트리를
    단계(폴더 깊이)마다 한 번씩만 읽는다. 같은 하위 트리는 여러 커밋이 함께 쓰므로 한 번만 읽는다.
    요청 스레드 여러 개가 캐시를 함께 쓰므로(한쪽이 비우는 중에 다른 쪽이 읽지 않게) _TREE_LOCK 안에서 처리한다.
    잠금 순서는 항상 _TREE_LOCK → _GIT_LOCK이다.
    """
    with _TREE_LOCK:
        return _commit_blobs(root, shas)


def _commit_blobs(root, shas):
    if len(_TREE_ENTRIES) > 200000:  # 아주 오래 켜 둔 서버의 메모리 상한
        _TREE_ENTRIES.clear()
        _TREE_FLAT.clear()
        _COMMIT_TREE.clear()
    todo = [s for s in dict.fromkeys(shas) if s not in _COMMIT_TREE]
    if todo:
        got = _cat_batch(root, [s + "^{tree}" for s in todo])
        wanted = []
        for s in todo:
            item = got.get(s + "^{tree}")
            if item and item[1] == "tree":
                _COMMIT_TREE[s] = item[0]
                if item[0] not in _TREE_ENTRIES:
                    _TREE_ENTRIES[item[0]] = _parse_tree(item[2])
                    wanted.append(item[0])
        while wanted:  # 새로 읽은 트리의 하위 트리 중 아직 모르는 것만 다음 단계에서 읽는다
            children = list(dict.fromkeys(oid for t in wanted for mode, _, oid in _TREE_ENTRIES[t]
                                          if mode == "40000" and oid not in _TREE_ENTRIES))
            got = _cat_batch(root, children) if children else {}
            wanted = []
            for oid in children:
                if oid in got:
                    _TREE_ENTRIES[oid] = _parse_tree(got[oid][2])
                    wanted.append(oid)
    return {s: _flatten(_COMMIT_TREE[s]) for s in shas if s in _COMMIT_TREE}


def archive(root, sha, tar_path):
    """커밋 내용을 tar 파일로 받는다(작업 폴더는 건드리지 않는다)."""
    _run(root, ["archive", "--format=tar", "-o", tar_path, sha])


# ---------------------------------------------------------------- 줄별 마지막 커밋

NOT_COMMITTED = "0" * 40


def blame(root, path):
    """작업 폴더 파일의 줄마다 그 줄을 마지막으로 바꾼 커밋.

    돌려주는 값: ([(sha, 그 커밋에서의 줄 번호)] 줄 순서대로, {sha: {"time", "ctime", "summary", "boundary"}}).
    커밋하지 않은 줄의 sha는 NOT_COMMITTED다. Git이 모르는 파일(새 파일, 커밋 없음)이면 None.
    """
    proc = _run(root, ["blame", "--porcelain", "--", path], check=False)
    if proc.returncode != 0:
        return None
    by_line, info = {}, {}
    current = None
    for raw in proc.stdout.split(b"\n"):
        if raw.startswith(b"\t"):  # 줄 내용(쓰지 않는다)
            continue
        text = raw.decode("utf-8", "replace")
        parts = text.split(" ")
        if len(parts) >= 3 and len(parts[0]) == 40 and all(c in "0123456789abcdef" for c in parts[0]) \
                and parts[1].isdigit() and parts[2].isdigit():
            current = parts[0]
            info.setdefault(current, {"time": 0, "ctime": 0, "summary": "", "boundary": False})
            by_line[int(parts[2])] = (current, int(parts[1]))
            continue
        if current is None:
            continue
        key, _, value = text.partition(" ")
        if key == "author-time" and value.isdigit():
            info[current]["time"] = int(value) * 1000
        elif key == "committer-time" and value.isdigit():
            info[current]["ctime"] = int(value) * 1000
        elif key == "summary":
            info[current]["summary"] = value
        elif key == "boundary":
            info[current]["boundary"] = True
    count = max(by_line) if by_line else 0
    return [by_line.get(n, (None, None)) for n in range(1, count + 1)], info


def worktree_node(root, *, head_sha=None, entries=None):
    """'커밋하지 않은 지금 작업' 노드. 항상 타임라인의 마지막에 둔다."""
    has = has_repo(root)
    cur_entries = (_status_entries(root) if has else []) if entries is None else entries
    cur_head = (head(root) if has else None) if head_sha is None else head_sha
    has_tracked_diff = any(st != "A" for _, st in cur_entries)
    stats = _numstat(root, ["HEAD"]) if (cur_head and has_tracked_diff) else {}
    added = deleted = 0
    for path, status in cur_entries:
        if path in stats:
            a, d = stats[path]
        elif status == "A":
            text, binary = cv_diff.decode(_read_file(root, path))
            a, d = (0 if binary else len(cv_diff.split_lines(text))), 0
        else:
            a = d = 0
        added += a
        deleted += d
    return {"id": WORKTREE_ID, "lane": "git", "kind": "worktree", "title": "커밋하지 않은 지금 작업",
            "files": [p for p, _ in cur_entries], "add": added, "del": deleted}


# ---------------------------------------------------------------- 노드별 파일과 비교

def _parent(root, sha):
    proc = _run(root, ["rev-parse", "--verify", "-q", f"{sha}^"], check=False)
    return _text(proc).strip() or None


def _show(root, rev, path):
    """rev 시점의 파일 바이트. 없으면 None."""
    proc = _run(root, ["show", f"{rev}:{path}"], check=False)
    return proc.stdout if proc.returncode == 0 else None


def node_files(root, node_id):
    """노드에서 바뀐 파일: [(경로, 상태)]. 상태는 A·M·D, 기준 커밋(첫 커밋)의 파일은 B다."""
    if node_id == WORKTREE_ID:
        return _status_entries(root) if has_repo(root) else []
    sha = node_id[4:] if node_id.startswith("git:") else ""
    if not sha or not all(c in "0123456789abcdef" for c in sha):
        raise GitError("알 수 없는 노드입니다.")
    is_root = _parent(root, sha) is None
    out = _run(root, ["diff-tree", "-r", "-z", "--no-commit-id", "--name-status", "--root", sha]).stdout
    parts = out.decode("utf-8", "replace").split("\0")
    result = []
    i = 0
    while i + 1 < len(parts):
        status, path = parts[i], parts[i + 1]
        i += 2
        if status.startswith(("R", "C")) and i < len(parts):
            result.append((path, "D") if status.startswith("R") else None)
            path = parts[i]
            i += 1
            status = "A"
        if status:
            result.append((path, "B" if is_root else status[0]))
    return [r for r in result if r]


def _file_stamp(root, path):
    try:
        st = os.stat(os.path.join(root, path))
        return st.st_mtime_ns, st.st_size
    except OSError:
        return None


def _batch_show(root, rev, paths):
    """rev 시점의 여러 파일 바이트를 cat-file --batch 한 번으로 읽는다: {path: bytes | None}."""
    unique = list(dict.fromkeys(paths))
    if not unique or not rev:
        return {}
    result = {}
    for i in range(0, len(unique), 200):
        chunk = unique[i:i + 200]
        got = _cat_batch(root, [f"{rev}:{p}" for p in chunk])
        for p in chunk:
            item = got.get(f"{rev}:{p}")
            result[p] = item[2] if (item and item[1] == "blob") else None
    return result


def _batch_diff(root, before, after, paths):
    """여러 수정 파일의 unified diff를 한 번의 git diff 실행으로 얻는다: {path: patch_text}."""
    unique = list(dict.fromkeys(paths))
    if not unique:
        return {}
    revisions = [before or EMPTY_TREE] + ([after] if after is not None else [])
    patches = {}
    for i in range(0, len(unique), 80):
        chunk = unique[i:i + 80]
        header_map = {f"diff --git CV_A/{p} CV_B/{p}": p for p in chunk}
        proc = _run(
            root,
            ["diff", *DIFF_ARGS, "--no-renames", "--src-prefix=CV_A/", "--dst-prefix=CV_B/",
             *revisions, "--", *chunk],
            check=False,
        )
        if proc.returncode != 0:
            # 구버전 Git 등 예외 상황에서는 파일별 diff로 안전 폴백한다.
            for p in chunk:
                patches[p] = _text(_run(root, ["diff", *DIFF_ARGS, *revisions, "--", p]))
            continue
        text = _text(proc)
        cur_path = None
        cur_lines = []
        for line in text.split("\n"):
            if line.startswith("diff --git "):
                if cur_path is not None:
                    patches[cur_path] = "\n".join(cur_lines)
                matched = header_map.get(line)
                if matched is None and line.startswith('diff --git "CV_A/'):
                    # 특수문자로 따옴표 감싼 경로 대응
                    rest = line[len("diff --git "):]
                    sep = rest.find('" "CV_B/')
                    if sep > 0:
                        raw_a = _unquote(rest[:sep + 1])
                        if raw_a.startswith("CV_A/"):
                            cand = raw_a[5:]
                            if cand in chunk:
                                matched = cand
                cur_path = matched
                cur_lines = [line] if cur_path is not None else []
            elif cur_path is not None:
                cur_lines.append(line)
        if cur_path is not None:
            patches[cur_path] = "\n".join(cur_lines)
        for p in chunk:
            patches.setdefault(p, "")
    return patches


def batch_diffs_with_sources(root, node_id, files, *, before=None, after=None):
    """노드의 여러 파일 비교와 원문을 일괄 조회한다(git show/diff를 N번 대신 각 1번 실행)."""
    if not files:
        return []
    live = node_id == WORKTREE_ID
    if before is None and after is None:
        before, after = diff_revisions(root, node_id)
    norm_root = os.path.normcase(os.path.realpath(root))
    results = [None] * len(files)
    misses = []  # (idx, path, status, stamp)

    if live:
        with _CACHE_LOCK:
            for idx, (path, status) in enumerate(files):
                stamp = None if status == "D" else _file_stamp(root, path)
                ckey = (norm_root, before, path, status, stamp)
                cached = _WORKTREE_DIFF_CACHE.get(ckey)
                if cached is not None:
                    results[idx] = (path, status, cached[0], cached[1], cached[2])
                else:
                    misses.append((idx, path, status, stamp))
    else:
        for idx, (path, status) in enumerate(files):
            misses.append((idx, path, status, None))

    if misses:
        old_paths = [p for _, p, st, _ in misses if before and st not in ("A", "B")]
        old_map = _batch_show(root, before, old_paths) if old_paths else {}
        if live:
            new_map = {p: _read_file(root, p) for _, p, st, _ in misses if st != "D"}
        else:
            new_paths = [p for _, p, st, _ in misses if st != "D"]
            new_map = _batch_show(root, after, new_paths) if new_paths else {}
        mod_paths = [p for _, p, st, _ in misses if st == "M"]
        patch_map = _batch_diff(root, before, after, mod_paths) if mod_paths else {}

        new_cache_entries = []
        for idx, path, status, stamp in misses:
            old_data = old_map.get(path) if before and status not in ("A", "B") else None
            new_data = new_map.get(path) if status != "D" else None
            patch = patch_map.get(path) if status == "M" else None
            diff = _build(path, status, old_data, new_data, patch)
            results[idx] = (path, status, diff, old_data, new_data)
            if live:
                new_cache_entries.append(((norm_root, before, path, status, stamp), (diff, old_data, new_data)))
            else:
                new_cache_entries.append(((node_id, path), diff))

        with _CACHE_LOCK:
            if live:
                if len(_WORKTREE_DIFF_CACHE) > 512:
                    _WORKTREE_DIFF_CACHE.clear()
                for k, v in new_cache_entries:
                    _WORKTREE_DIFF_CACHE[k] = v
            else:
                if len(_COMMIT_CACHE) > 2000:
                    _COMMIT_CACHE.clear()
                for k, v in new_cache_entries:
                    _COMMIT_CACHE[k] = v

    return results


def file_diff(root, node_id, path, status):
    """한 파일의 좌우 비교 결과. status는 node_files가 돌려준 값이어야 한다."""
    if node_id != WORKTREE_ID:
        key = (node_id, path)
        with _CACHE_LOCK:
            cached = _COMMIT_CACHE.get(key)
        if cached is not None:
            return cached
        diff = diff_with_sources(root, *diff_revisions(root, node_id), path, status)[0]
        with _CACHE_LOCK:
            if len(_COMMIT_CACHE) > 2000:
                _COMMIT_CACHE.clear()
            _COMMIT_CACHE[key] = diff
        return diff
    before = head(root)
    norm_root = os.path.normcase(os.path.realpath(root))
    stamp = None if status == "D" else _file_stamp(root, path)
    ckey = (norm_root, before, path, status, stamp)
    with _CACHE_LOCK:
        cached = _WORKTREE_DIFF_CACHE.get(ckey)
    if cached is not None:
        return cached[0]
    diff, old_data, new_data = diff_with_sources(root, before, None, path, status)
    with _CACHE_LOCK:
        if len(_WORKTREE_DIFF_CACHE) > 512:
            _WORKTREE_DIFF_CACHE.clear()
        _WORKTREE_DIFF_CACHE[ckey] = (diff, old_data, new_data)
    return diff


def diff_revisions(root, node_id):
    """이전/이후 커밋. 이후가 None이면 작업 폴더다."""
    if node_id == WORKTREE_ID:
        return head(root), None
    sha = node_id[4:]
    return _parent(root, sha), sha


def diff_with_sources(root, before, after, path, status):
    """좌우 비교와 그때 읽은 원문. 클래스 귀속도 비교를 만든 파일 내용에서 찾는다."""
    old_data = _show(root, before, path) if before and status not in ("A", "B") else None
    new_data = None
    if status != "D":
        new_data = _show(root, after, path) if after is not None else _read_file(root, path)
    patch = None
    if status == "M":
        revisions = [before or EMPTY_TREE] + ([after] if after is not None else [])
        patch = _text(_run(root, ["diff", *DIFF_ARGS, *revisions, "--", path]))
    return _build(path, status, old_data, new_data, patch), old_data, new_data


def _build(path, status, old_data, new_data, patch):
    old_text, old_bin = cv_diff.decode(old_data)
    new_text, new_bin = cv_diff.decode(new_data)
    result = {"path": path, "status": "A" if status == "B" else status, "baseline": status == "B",
              "binary": old_bin or new_bin or bool(patch and "\nBinary files " in "\n" + patch),
              "eol": cv_diff.eol_change(old_data, new_data) if status == "M" else None, "notice": None,
              "oldIndent": None}
    if result["binary"]:
        result.update({"rows": [], "hunks": [], "add": 0, "del": 0, "notice": "바이너리 파일이라 내용을 비교하지 않습니다."})
        return result
    old_lines = cv_diff.split_lines(old_text)
    new_lines = cv_diff.split_lines(new_text)
    if status == "M":
        result["oldIndent"] = cv_diff.indent_counts(old_lines)  # 규칙 검사의 들여쓰기 기준(이전 파일 전체)
    view = cv_diff.DiffView(path, new_lines=new_lines, old_lines=old_lines)
    if status == "B":
        view.add_hunks([cv_diff.whole_hunk(new_lines, " ")])
        result["notice"] = "첫 커밋(기준)의 파일입니다. 이 시점부터 변경을 비교합니다."
    elif status == "A":
        view.add_hunks([cv_diff.whole_hunk(new_lines, "+")])
    elif status == "D":
        view.add_hunks([cv_diff.whole_hunk(old_lines, "-")])
    else:
        view.add_hunks(cv_diff.parse_unified(patch))
        if result["eol"] and not view.hunks:
            result["notice"] = f"줄바꿈만 바뀌었습니다({result['eol']}). 내용은 같습니다."
        elif result["eol"]:
            result["notice"] = f"줄바꿈도 바뀌었습니다({result['eol']}). 줄 끝 문자만 다른 줄은 비교에서 뺐습니다."
    result.update(view.result())
    return result


def node_changes(root, node_id, extra=None):
    """파일 트리에 쓸 노드의 파일별 요약.

    extra를 주면 파일마다 비교 결과 전체로 extra(diff)를 불러 돌려준 사전을 요약에 더한다(규칙 검사 개수)."""
    file_list = node_files(root, node_id)
    if not file_list:
        return []
    files = []
    if node_id != WORKTREE_ID:
        # 커밋 노드에서 이미 캐시된 항목은 재사용하고 빠진 것만 일괄 조회한다.
        missing = []
        cached_map = {}
        with _CACHE_LOCK:
            for path, status in file_list:
                hit = _COMMIT_CACHE.get((node_id, path))
                if hit is not None:
                    cached_map[path] = hit
                else:
                    missing.append((path, status))
        if missing:
            for path, _, diff, _, _ in batch_diffs_with_sources(root, node_id, missing):
                cached_map[path] = diff
        ordered = [(path, cached_map[path]) for path, _ in file_list]
    else:
        ordered = [(path, diff) for path, _, diff, _, _ in batch_diffs_with_sources(root, node_id, file_list)]
    for path, diff in ordered:
        entry = {"path": path, "status": diff["status"], "add": diff["add"], "del": diff["del"],
                 "binary": diff["binary"], "baseline": diff["baseline"], "eol": diff["eol"],
                 "state": None, "hunks": [] if diff["baseline"] else diff["hunks"]}
        if extra:
            entry.update(extra(diff))
        files.append(entry)
    return files


# ---------------------------------------------------------------- 기준 저장

_ESCAPES = {"t": b"\t", "n": b"\n", "r": b"\r", '"': b'"', "\\": b"\\", "a": b"\a", "b": b"\b", "f": b"\f",
            "v": b"\v"}


def _unquote(path):
    """Git이 따옴표로 감싸 출력한 경로("a\\tb", 8진수 바이트)를 원래 문자열로 되돌린다."""
    if len(path) >= 2 and path[0] == path[-1] == "'":
        path = path[1:-1]
    if not (len(path) >= 2 and path[0] == path[-1] == '"'):
        return path
    body, out, i = path[1:-1], bytearray(), 0
    while i < len(body):
        ch = body[i]
        if ch == "\\" and i + 1 < len(body):
            octal = body[i + 1:i + 4]
            if len(octal) == 3 and all(c in "01234567" for c in octal):
                out.append(int(octal, 8))
                i += 4
                continue
            out += _ESCAPES.get(body[i + 1], body[i + 1].encode("utf-8"))
            i += 2
            continue
        out += ch.encode("utf-8")
        i += 1
    return out.decode("utf-8", "replace")


def commit_preview(root):
    """'기준 저장'으로 커밋에 들어갈 파일 목록과 막을 파일."""
    if not has_repo(root):
        raise GitError("이 프로젝트에는 Git 저장소가 없습니다.")
    lock = os.path.exists(os.path.join(root, ".git", "index.lock"))
    files, blocked = [], []
    if not lock:
        for line in _text(_run(root, ["add", "-A", "--dry-run"])).splitlines():
            action, _, rest = line.partition(" ")
            if action not in ("add", "remove") or not rest:
                continue
            path = _unquote(rest.strip())
            full = os.path.join(root, path)
            size = os.path.getsize(full) if action == "add" and os.path.isfile(full) else 0
            files.append({"path": path, "action": action, "size": size})
            if size > MAX_COMMIT_FILE:
                blocked.append({"path": path, "size": size, "reason": "1MB 초과(.gitignore에 추가하거나 옮기세요)"})
    return {"files": files, "blocked": blocked, "empty": not lock and not files, "lock": lock}


def commit_all(root, message):
    """모든 변경을 올리고 커밋한다. .gitignore에 있는 파일은 제외된다. 미리 보기와 같은 조건으로 막는다."""
    message = (message or "").strip()
    if not message:
        raise GitError("커밋 메시지를 입력하세요.")
    preview = commit_preview(root)
    if preview["lock"]:
        raise GitError("다른 Git 작업이 진행 중입니다(.git/index.lock). 끝난 뒤 다시 시도하세요. 잠금 파일은 지우지 않았습니다.")
    if preview["blocked"]:
        raise GitError("1MB를 넘는 파일이 있어 저장하지 않았습니다: " + ", ".join(b["path"] for b in preview["blocked"]))
    if preview["empty"]:
        raise GitError("저장할 변경이 없습니다.")
    _run(root, ["add", "-A"], read=False)
    _run(root, ["commit", "-q", "-F", "-"], data=message.encode("utf-8"), read=False)
    return head(root)
