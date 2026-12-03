"""AI 기록 묶음을 타임라인 노드·파일 트리·좌우 비교 응답으로 만든다.

AI가 고친 덩어리는 그 편집 당시의 줄 번호를 가진다. 그래서 지금 파일에서 같은 줄 묶음을 찾아
'지금도 남아 있음(present) / 일부만 남음(partial) / 덮어써짐(gone)'을 판정하고 지금 파일의 줄 위치를 붙인다.
"""
import datetime
import os
import threading

import cv_ailog
import cv_diff

STATE_TEXT = {"present": "지금 파일에 남아 있음", "partial": "일부만 남음", "gone": "지금 파일에서 덮어써짐"}
MEANINGFUL = 4  # 일부만 남았는지 셀 때 이보다 짧은 줄('}' 같은 줄)은 세지 않는다


class CurrentFile:
    """지금 파일의 줄과 찾기용 색인. 파일이 없으면 lines가 None이다."""

    def __init__(self, path):
        self.lines = None
        try:
            with open(path, "rb") as f:
                text, binary = cv_diff.decode(f.read())
        except OSError:
            return
        if binary:
            return
        self.lines = cv_diff.split_lines(text)
        self.norm = [line.rstrip() for line in self.lines]
        self.where = {}
        for i, line in enumerate(self.norm):
            self.where.setdefault(line, []).append(i)
        self.stripped = {line.strip() for line in self.lines}


class FileCache:
    """같은 요청 안에서 지금 파일을 여러 번 읽지 않도록 (수정 시각, 크기)로 캐시한다."""

    def __init__(self):
        self._items = {}

    def get(self, path):
        try:
            st = os.stat(path)
            stamp = (st.st_mtime, st.st_size)
        except OSError:
            stamp = None
        cached = self._items.get(path)
        if cached and cached[0] == stamp:
            return cached[1]
        current = CurrentFile(path)  # 파일이 없으면 lines가 None이다
        self._items[path] = (stamp, current)
        return current


def _find_block(current, block, hint, matches=None):
    """지금 파일에서 block(줄 목록)이 그대로 이어지는 위치(0부터) 중 hint에 가장 가까운 곳.

    matches에 목록을 주면 일치한 위치를 모두 넣는다(줄별 출처가 '여러 곳과 일치 = 추정'을 가릴 때 쓴다).
    """
    if not block or current.lines is None:
        return None
    wanted = [line.rstrip() for line in block]
    best = None
    for p in current.where.get(wanted[0], []):
        if current.norm[p:p + len(wanted)] == wanted:
            if matches is not None:
                matches.append(p)
            if best is None or abs(p - hint) < abs(best - hint):
                best = p
    return best


def locate(hunk, current):
    """AI 편집 덩어리 하나가 지금 파일에 남아 있는지와 지금 파일의 줄(1부터)."""
    lines = hunk["lines"]
    hint = (hunk["ns"] or 1) - 1
    if current.lines is None:
        return "gone", None
    added = [text for tag, text in lines if tag == "+"]
    if not added:
        if not any(tag == "-" for tag, _ in lines):
            return "present", None
        old_side = [text for tag, text in lines if tag != "+"]
        if _find_block(current, old_side, hint) is not None:
            return "gone", None  # 지운 줄이 다시 있다
        context = [text for tag, text in lines if tag == " "]
        pos = _find_block(current, context, hint)
        return "present", (pos + 1 if pos is not None else None)
    new_side = [text for tag, text in lines if tag != "-"]
    first_add = next(i for i, (tag, _) in enumerate(t for t in lines if t[0] != "-") if tag == "+")
    pos = _find_block(current, new_side, hint)
    if pos is not None:
        return "present", pos + first_add + 1
    pos = _find_block(current, added, hint)
    if pos is not None:
        return "present", pos + 1
    meaningful = [text.strip() for text in added if len(text.strip()) >= MEANINGFUL]
    if not meaningful:
        return "gone", None
    hits = [text for text in meaningful if text in current.stripped]
    if len(hits) * 2 >= len(meaningful):
        first = next((i for i, line in enumerate(current.lines) if line.strip() == hits[0]), None)
        return "partial", (first + 1 if first is not None else None)
    return "gone", None


def combine(states):
    states = [s for s in states if s]
    if not states:
        return None
    if all(s == "present" for s in states):
        return "present"
    if all(s == "gone" for s in states):
        return "gone"
    return "partial"


def _rel(root, path):
    root = cv_ailog.norm_path(root)
    return path[len(root) + 1:] if cv_ailog.path_key(path).startswith(cv_ailog.path_key(root) + "/") else path


def _record_places(record, hunks, files, need_scope=True):
    """기록 하나의 덩어리별 위치(지금 파일 기준)와 기록의 상태."""
    current = files.get(record["path"])
    if record["kind"] == "delete":
        state = "present" if current.lines is None else "gone"
        return [{"state": state} for _ in hunks], state
    places = []
    for h in hunks:
        state, line = locate(h, current)
        scope = (cv_diff.scope_name(current.lines, line - 1, record["path"])
                 if (need_scope and line and current.lines) else "")
        places.append({"state": state, "line": line, "scope": scope})
    return places, combine(p["state"] for p in places)


def _time_text(ms):
    return datetime.datetime.fromtimestamp(ms / 1000).strftime("%m-%d %H:%M") if ms else "시각 없음"


def _file_status(records):
    if records[-1]["kind"] == "delete":
        return "D"
    if records[0]["kind"] in ("create", "add"):
        return "A"
    return "M"


def _path_stamp(path):
    try:
        st = os.stat(path)
        return st.st_mtime_ns, st.st_size
    except OSError:
        return None


class AiNodes:
    def __init__(self, index):
        self.index = index
        self._lock = threading.Lock()
        self._file_cache = FileCache()
        self._timeline_cache = {}  # root_key → (gen, last_commit_ms, stat_sig, nodes)

    def timeline(self, root, last_commit_ms):
        root_key = cv_ailog.path_key(cv_ailog.norm_path(root))
        gen = self.index.generation
        groups = self.index.groups(root)
        touched = sorted({r["path"] for g in groups for r in g["records"]})
        stat_sig = tuple((p, _path_stamp(p)) for p in touched)
        with self._lock:
            cached = self._timeline_cache.get(root_key)
            if cached and cached[0] == gen and cached[1] == last_commit_ms and cached[2] == stat_sig:
                return [dict(n) for n in cached[3]]
            if len(self._file_cache._items) > 512:
                self._file_cache._items.clear()
            files = self._file_cache
            nodes = []
            for group in groups:
                paths, added, deleted, states = [], 0, 0, []
                for r in group["records"]:
                    rel = _rel(root, r["path"])
                    if rel not in paths:
                        paths.append(rel)
                    hunks = cv_diff.from_json_hunks(r["hunks"])
                    a, d = cv_diff.count_changes(hunks)
                    added += a
                    deleted += d
                    states.append(_record_places(r, hunks, files, need_scope=False)[1])
                start = group["records"][0]["time"]
                nodes.append({"id": group["id"], "lane": group["lane"], "kind": "ai", "time": start,
                              "endTime": group["records"][-1]["time"],
                              "title": group["label"] or "(요청 문장을 찾지 못함)",
                              "session": (group["session"] or "")[:8], "files": paths, "add": added, "del": deleted,
                              "edits": len(group["records"]), "state": combine(states),
                              "afterCommit": last_commit_ms is None or start > last_commit_ms})
            self._timeline_cache[root_key] = (gen, last_commit_ms, stat_sig, [dict(n) for n in nodes])
            return nodes

    def _group(self, root, node_id):
        for group in self.index.groups(root):
            if group["id"] == node_id:
                return group
        return None

    def _file_view(self, root, group, rel, files):
        records = [r for r in group["records"] if _rel(root, r["path"]) == rel]
        if not records:
            return None, None
        view = cv_diff.DiffView(rel)
        states = []
        exact = True
        for n, r in enumerate(records, 1):
            hunks = cv_diff.from_json_hunks(r["hunks"])
            places, state = _record_places(r, hunks, files)
            states.append(state)
            exact = exact and r.get("exact", True)
            where = ""
            located = [p["line"] for p in places if p.get("line")]
            if state == "present" and located:
                where = f" · 지금 파일 {located[0]}줄 부근"
            label = f"{_time_text(r['time'])} · {r['tool']} {n}/{len(records)} · {STATE_TEXT.get(state, '')}{where}"
            view.label(label)
            view.add_hunks(hunks, leading_gap=False, places=places)
        notes = ["각 구역의 줄 번호는 그 편집 당시 기준입니다. 지금 위치는 구역 머리줄과 왼쪽 목록에 적었습니다."]
        if not exact and group.get("lane") == "codex":
            notes.append("옛 Codex 기록이라 줄 번호가 없습니다.")
        if files.get(records[0]["path"]).lines is None:
            notes.append("지금은 이 파일이 없습니다.")
        info = {"path": rel, "status": _file_status(records), "binary": False, "baseline": False, "eol": None,
                "state": combine(states), "notice": " ".join(notes)}
        return view, info

    def changes(self, root, node_id, extra=None):
        """파일 트리에 쓸 노드의 파일별 요약. extra는 cv_git.node_changes와 같다(비교 결과 전체로 부른다)."""
        group = self._group(root, node_id)
        if group is None:
            return None
        files = FileCache()
        result = []
        for rel in dict.fromkeys(_rel(root, r["path"]) for r in group["records"]):
            view, info = self._file_view(root, group, rel, files)
            summary = view.summary()
            entry = {"path": rel, "status": info["status"], "add": summary["add"], "del": summary["del"],
                     "binary": False, "baseline": False, "eol": None, "state": info["state"],
                     "hunks": summary["hunks"]}
            if extra:
                entry.update(extra(dict(info, **view.result())))
            result.append(entry)
        return result

    def diff(self, root, node_id, rel):
        group = self._group(root, node_id)
        if group is None:
            return None
        view, info = self._file_view(root, group, rel, FileCache())
        if view is None:
            return None
        info.update(view.result())
        return info
