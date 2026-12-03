"""Claude·Codex 작업 기록(JSONL)에서 AI가 프로젝트 파일을 고친 기록을 뽑아 색인한다.

읽는 기록
- Claude: 편집 결과 레코드(toolUseResult)의 filePath와 structuredPatch. Edit·MultiEdit·Write가 모두 이 형식이다.
  도구가 실패하면 toolUseResult가 오류 문자열이라 자연히 빠진다. 요청 묶음은 promptId로 나눈다.
  하위 에이전트 기록(<세션>/subagents/*.jsonl)도 부모와 같은 promptId를 쓴다.
- Codex: 파일 변경 완료 이벤트(event_msg/item_completed, item.type=FileChange, status=completed)의 unified_diff.
  요청 묶음은 turn_id다. 이 이벤트가 하나도 없는 옛 기록 파일만 exec 안의 apply_patch 문자열을 읽는다(줄 번호 없음).

잡지 못하는 수정: 셸·스크립트로 직접 쓴 파일, %TEMP% 복사본에서 고친 뒤 되돌려 복사한 파일, 사람이 직접 고친 내용.
이런 변경은 Git 비교(지금 작업·커밋)로만 보인다. 그래서 화면의 기준은 Git이고, AI 기록은 '누가 어떤 요청으로'를 덧붙인다.

기록 파일은 뒤에 계속 덧붙여지므로 읽은 바이트 위치를 캐시에 저장하고, 다음에는 늘어난 부분만 읽는다.
"""
import datetime
import difflib
import json
import os
import re
import threading
import time
import unicodedata

import cv_diff

CACHE_VERSION = 8  # 8: Antigravity(Gemini) transcript_full.jsonl 레인 지원 추가
CHUNK = 16 * 1024 * 1024
SAVE_INTERVAL = 30.0  # 첫 색인처럼 오래 걸릴 때 중간 저장 간격(초)
LABEL_LIMIT = 160
WRAPPER_PREFIXES = ("# AGENTS.md instructions", "<environment_context>", "<t3_conversation_handoff>",
                    "<CONTEXT_SUMMARY>", "<task-notification>", "<command-", "<local-command", "<system-reminder>",
                    "<user_instructions>", "<permissions instructions>", "Caveat:", "[SYSTEM NOTIFICATION",
                    "This session is being continued", "<turn_aborted>")
_SECTION = re.compile(r"## 현재 사용자 작업\s*\n(.*?)(?:\n\s*\[첨부 문서 검색 결과\]|\n<t3_|\Z)", re.S)
_USER_TYPE = re.compile(rb'"type":\s?"user"')
_CALL_ID = re.compile(rb'"call_id":\s?"([^"]+)"')


# ---------------------------------------------------------------- 공통

def norm_path(path, cwd=""):
    """경로를 'C:/work/...' 형태로 맞춘다. \\, /d/..., \\\\?\\ 접두사, 한글 조합형(NFD)을 정리한다."""
    p = unicodedata.normalize("NFC", (path or "").strip())
    if p.startswith("\\\\?\\"):
        p = p[4:]
    p = p.replace("\\", "/")
    m = re.match(r"^/([a-zA-Z])/(.*)$", p) if os.name == "nt" else None
    if m:
        p = m.group(1).upper() + ":/" + m.group(2)
    posix_abs = os.name != "nt" and p.startswith("/")
    if not re.match(r"^[a-zA-Z]:/", p) and not posix_abs and cwd:
        p = norm_path(cwd).rstrip("/") + "/" + p
    p = os.path.normpath(p).replace("\\", "/")
    if re.match(r"^[a-z]:/", p):
        p = p[0].upper() + p[1:]
    return p


def path_key(path):
    return path.lower()


def to_ms(iso_text):
    if not iso_text:
        return 0
    try:
        return int(datetime.datetime.fromisoformat(iso_text.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return 0


def request_text(text):
    """T3가 감싼 메시지에서 사용자 요청 부분만 꺼낸다. 사용자 요청이 아니면(자동 알림 등) None."""
    m = _SECTION.search(text or "")
    if m:
        body = m.group(1).strip()
    else:
        body = (text or "").lstrip()
        if not body or body.startswith(WRAPPER_PREFIXES):
            return None
    if body.startswith("[질문 먼저]"):
        paragraphs = [p.strip() for p in body.split("\n\n") if p.strip()]
        body = paragraphs[-1] if paragraphs else body
    if body.startswith("User response to Codex question"):
        # Codex 질문 카드의 답: 첫 줄은 호출 번호, 다음 줄은 질문, 마지막 줄은 고른 답이다.
        parts = [p.strip() for p in body.split("\n")[1:] if p.strip()]
        if parts:
            body = f"(질문 카드 답변) {parts[-1]} — {parts[0]}" if len(parts) > 1 else f"(질문 카드 답변) {parts[0]}"
    body = re.sub(r"</USER_REQUEST>\s*$", "", body)
    body = re.sub(r"\s+", " ", body).strip()
    return body[:LABEL_LIMIT] or None


def _content_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") in ("text", "input_text"))
    return ""


# ---------------------------------------------------------------- 옛 Codex 패치(보조)

def _js_string_at(text, start):
    """text[start]가 따옴표일 때 그 문자열 리터럴을 풀어서 돌려준다."""
    quote = text[start]
    i = start + 1
    out = []
    while i < len(text):
        ch = text[i]
        if ch == "\\" and i + 1 < len(text):
            nxt = text[i + 1]
            if nxt == "u":
                try:
                    out.append(chr(int(text[i + 2:i + 6], 16)))
                    i += 6
                    continue
                except ValueError:
                    pass
            out.append({"n": "\n", "t": "\t", "r": "\r", "0": "\0", "b": "\b", "f": "\f"}.get(nxt, nxt))
            i += 2
            continue
        if ch == quote:
            return "".join(out)
        out.append(ch)
        i += 1
    return None


def _extract_patches(tool_input):
    """exec 입력(JS 코드)에서 apply_patch 패치 본문들을 꺼낸다."""
    patches = []
    pos = 0
    while True:
        idx = tool_input.find("*** Begin Patch", pos)
        if idx < 0:
            return patches
        q = max(tool_input.rfind('"', 0, idx), tool_input.rfind("'", 0, idx), tool_input.rfind("`", 0, idx))
        literal = _js_string_at(tool_input, q) if q >= 0 and tool_input[q + 1:idx].strip() == "" else None
        end = tool_input.find("*** End Patch", idx)
        if literal and "*** End Patch" in literal:
            patches.append(literal)
        elif end >= 0:
            patches.append(tool_input[idx:end + len("*** End Patch")])
        if end < 0:
            return patches
        pos = end + 1


def _patch_edits(patch):
    """apply_patch 본문을 [(종류, 경로, 덩어리 목록)]으로 바꾼다. 줄 번호는 없다(None)."""
    edits = []
    kind = path = None
    hunk = None

    def close():
        nonlocal hunk
        if hunk and hunk["lines"] and edits:
            edits[-1][2].append(hunk)
        hunk = None

    for raw in patch.split("\n"):
        line = raw.rstrip("\r")
        header = re.match(r"\*\*\* (Update|Add|Delete) File: (.+)", line)
        if header:
            close()
            kind, path = header.group(1).lower(), header.group(2).strip()
            edits.append([kind, path, []])
            hunk = {"os": None, "oc": 0, "ns": None, "nc": 0, "header": "", "lines": []}
            continue
        if kind is None or line.startswith(("*** Move to:", "*** End of File")):
            continue
        if line.startswith("*** End Patch"):
            break
        if line.startswith("@@"):
            close()
            hunk = {"os": None, "oc": 0, "ns": None, "nc": 0, "header": line[2:].strip(), "lines": []}
            continue
        if hunk is not None and line[:1] in ("+", "-", " "):
            hunk["lines"].append((line[:1], line[1:]))
        elif hunk is not None and line == "" and kind == "update":
            hunk["lines"].append((" ", ""))
    close()
    return [(k, p, h) for k, p, h in edits]


# ---------------------------------------------------------------- 기록 파일 하나의 상태

class FileState:
    """기록 파일 하나를 이어서 읽기 위한 상태와 거기서 뽑은 수정 기록."""

    def __init__(self, lane, subagent=False):
        self.lane = lane
        self.subagent = subagent
        self.offset = 0
        self.size = 0
        self.mtime = 0.0
        self.session = ""
        self.cwd = ""
        self.turn = ""           # Codex: 지금 읽는 요청(turn_id)
        self.last_genuine = ""   # Claude: 마지막 사용자 요청의 promptId
        self.labels = {}         # 요청 id → {"label", "time"}
        self.aliases = {}        # Claude: 자동 알림 같은 요청 id → 그 직전 사용자 요청 id
        self.records = []
        self.has_file_change = False  # Codex: 파일 변경 이벤트가 있는 기록이면 옛 패치는 쓰지 않는다
        self.patch_records = []
        self.failed_calls = []
        self.pending_calls = []

    def to_json(self):
        return self.__dict__

    @classmethod
    def from_json(cls, data):
        state = cls(data.get("lane", "claude"))
        state.__dict__.update(data)
        return state


_SPACE = re.compile(r"\s+")


def _claude_after(result):
    """Claude 편집 결과에서 편집 뒤 파일 전체를 만든다. 만들 수 없으면 None."""
    original = result.get("originalFile")
    if not isinstance(original, str):
        return None
    if result.get("type") == "update" and isinstance(result.get("content"), str):
        return result["content"]  # Write로 덮어쓴 파일
    edits = result.get("edits")
    if not isinstance(edits, list):
        edits = [{"old_string": result.get("oldString"), "new_string": result.get("newString"),
                  "replace_all": result.get("replaceAll")}]
    text = original
    for edit in edits:
        old, new = (edit or {}).get("old_string"), (edit or {}).get("new_string")
        if not isinstance(old, str) or not isinstance(new, str) or not old or old not in text:
            return None
        text = text.replace(old, new) if edit.get("replace_all") else text.replace(old, new, 1)
    return text


def _claude_tabs(result, hunks):
    """structuredPatch는 탭을 공백 두 칸으로 바꿔 저장한다. 원문과 편집 뒤 파일에서 실제 줄을 되찾는다.

    각 줄은 structuredPatch의 줄과 공백만 다를 때만 바꾼다. 한 줄이라도 맞지 않으면 그 덩어리는 그대로 둔다.
    탭 들여쓰기 파일에서 덩어리가 원문과 일치해야 클래스 배정과 '지금 파일에 남아 있음' 판정이 된다.
    """
    after = _claude_after(result)
    if after is None:
        return hunks
    old_lines, new_lines = cv_diff.split_lines(result["originalFile"]), cv_diff.split_lines(after)

    def same(shown, real):
        return shown == real or shown == real.replace("\t", "  ") or _SPACE.sub("", shown) == _SPACE.sub("", real)

    def restore(hunk, oi, ni):
        lines = []
        for tag, text in hunk["lines"]:
            if tag in (" ", "-"):
                if oi >= len(old_lines) or not same(text, old_lines[oi]):
                    return None
                real = old_lines[oi]
                oi += 1
                if tag == " ":
                    if ni >= len(new_lines) or not same(text, new_lines[ni]):
                        return None
                    ni += 1
            else:
                if ni >= len(new_lines) or not same(text, new_lines[ni]):
                    return None
                real = new_lines[ni]
                ni += 1
            lines.append((tag, real))
        return lines

    fixed = []
    for hunk in hunks:
        os_, ns = hunk.get("os") or 0, hunk.get("ns") or 0
        lines = None
        # 줄이 없는 쪽(oldLines=0 등)은 시작 번호가 '앞 줄'을 가리킬 수 있어 두 위치를 모두 시험한다.
        for oi in dict.fromkeys((max(os_ - 1, 0), os_)):
            for ni in dict.fromkeys((max(ns - 1, 0), ns)):
                lines = restore(hunk, oi, ni)
                if lines is not None:
                    break
            if lines is not None:
                break
        fixed.append(dict(hunk, lines=lines) if lines is not None else hunk)
    return fixed


def _record(state, lane, rid, group, when, path, kind, tool, hunks, exact=True):
    return {"id": rid, "lane": lane, "session": state.session, "group": group, "time": when,
            "path": path, "key": path_key(path), "kind": kind, "tool": tool, "exact": exact,
            "hunks": cv_diff.to_json_hunks(hunks)}


# ---------------------------------------------------------------- 색인

class AiLogIndex:
    def __init__(self, cache_path, claude_dirs, codex_dirs, gemini_dirs=()):
        self.cache_path = cache_path
        self.claude_dirs = claude_dirs
        self.codex_dirs = codex_dirs
        self.gemini_dirs = gemini_dirs
        self.lock = threading.RLock()
        self.states = {}
        self.roots = []      # 프로젝트 루트(정리한 경로)
        self.markers = []    # 기록 줄을 미리 거르는 바이트 표시(루트 폴더 이름)
        self.progress = {"state": "idle", "done": 0, "total": 0, "files": 0, "filesTotal": 0, "error": None}
        self.finished_at = 0.0
        self.generation = 0  # 색인이 한 번 끝날 때마다 1씩 오른다. 화면은 이 값으로 낡은 타임라인을 알아챈다.
        self._thread = None
        self._dir_mtimes = None
        self._cached_sources = None
        self._sources_walked_at = 0.0

    # -- 설정과 캐시

    def set_roots(self, roots):
        roots = sorted(norm_path(r) for r in roots)
        self.roots = roots
        names = {os.path.basename(r) for r in roots}
        self.markers = sorted({n.encode("utf-8") for n in names} | {json.dumps(n).strip('"').encode() for n in names})
        self._load_cache()

    def _load_cache(self):
        self.states = {}
        try:
            with open(self.cache_path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        if data.get("version") == CACHE_VERSION and data.get("roots") == [path_key(r) for r in self.roots]:
            self.states = {k: FileState.from_json(v) for k, v in data.get("files", {}).items()}

    def _save_cache(self):
        with self.lock:
            payload = {"version": CACHE_VERSION, "roots": [path_key(r) for r in self.roots],
                       "files": {k: v.to_json() for k, v in self.states.items()}}
            # 기록에 짝이 맞지 않는 surrogate 문자가 있어도 깨지지 않게 ASCII 이스케이프로 저장한다.
            text = json.dumps(payload, ensure_ascii=True)
        os.makedirs(os.path.dirname(self.cache_path), exist_ok=True)
        tmp = self.cache_path + ".tmp"
        with open(tmp, "w", encoding="ascii") as f:
            f.write(text)
        os.replace(tmp, self.cache_path)

    def _sources(self):
        now = time.monotonic()
        if self._cached_sources is not None and self._dir_mtimes is not None and (now - self._sources_walked_at) < 20.0:
            unchanged = True
            for d, prev_mt in self._dir_mtimes:
                try:
                    if os.stat(d).st_mtime_ns != prev_mt:
                        unchanged = False
                        break
                except OSError:
                    unchanged = False
                    break
            if unchanged:
                return self._cached_sources
        found = []
        dir_mtimes = []
        for lane, dirs in (("claude", self.claude_dirs), ("codex", self.codex_dirs), ("gemini", self.gemini_dirs)):
            for base in dirs:
                for dirpath, _, filenames in os.walk(base):
                    try:
                        dir_mtimes.append((dirpath, os.stat(dirpath).st_mtime_ns))
                    except OSError:
                        pass
                    for name in filenames:
                        if lane == "gemini":
                            if name != "transcript_full.jsonl":
                                continue
                            found.append((os.path.join(dirpath, name), lane, False))
                        elif name.endswith(".jsonl"):
                            path = os.path.join(dirpath, name)
                            found.append((path, lane, os.sep + "subagents" + os.sep in path))
        self._dir_mtimes = dir_mtimes
        self._cached_sources = found
        self._sources_walked_at = now
        return found

    # -- 읽기

    def refresh_async(self, min_interval=10.0):
        """늘어난 기록만 백그라운드에서 읽는다. 이미 돌고 있거나 방금 끝났으면 아무것도 하지 않는다."""
        with self.lock:
            if self._thread and self._thread.is_alive():
                return
            if time.time() - self.finished_at < min_interval:
                return
            self._thread = threading.Thread(target=self.refresh, name="ailog-index", daemon=True)
            self._thread.start()

    def refresh(self):
        self.progress = {"state": "running", "done": 0, "total": 0, "files": 0, "filesTotal": 0, "error": None}
        changed = False
        try:
            sources = self._sources()
            todo = []
            seen = set()
            for path, lane, subagent in sources:
                seen.add(path)
                try:
                    st = os.stat(path)
                except OSError:
                    continue
                state = self.states.get(path)
                if state and state.size == st.st_size and state.mtime == st.st_mtime:
                    continue
                if not state or st.st_size < state.offset:  # 줄어든 파일은 처음부터 다시 읽는다
                    state = FileState(lane, subagent)
                    if lane == "gemini":
                        state.session = os.path.basename(os.path.dirname(os.path.dirname(os.path.dirname(path))))
                todo.append((path, state, st))
            self.progress["filesTotal"] = len(todo)
            self.progress["total"] = sum(max(0, st.st_size - state.offset) for _, state, st in todo)
            last_save = time.time()
            for path, state, st in todo:
                self._read(path, state)
                state.size, state.mtime = st.st_size, st.st_mtime
                with self.lock:
                    self.states[path] = state
                changed = True
                self.progress["files"] += 1
                if time.time() - last_save > SAVE_INTERVAL:
                    self._save_cache()
                    last_save = time.time()
            with self.lock:
                for gone in set(self.states) - seen:
                    del self.states[gone]
                    changed = True
            if changed:
                self._save_cache()
        except Exception as exc:  # 색인 실패는 화면에 알리고 Git 쪽 기능은 계속 쓴다
            self.progress["error"] = f"{type(exc).__name__}: {exc}"
        finally:
            # 세대를 먼저 올린 뒤 idle로 바꾼다. idle을 본 조회는 항상 새 세대도 함께 본다.
            # 읽은 기록이 없으면 타임라인도 같으므로 세대를 올리지 않는다(화면의 불필요한 다시 불러오기 방지).
            # 실패했으면 일부만 읽었을 수 있으니 올린다.
            if changed or self.progress["error"]:
                self.generation += 1
            self.progress["state"] = "idle"
            self.finished_at = time.time()

    def _read(self, path, state):
        with open(path, "rb") as f:
            f.seek(state.offset)
            pending = b""
            while True:
                data = f.read(CHUNK)
                if not data:
                    break
                data = pending + data
                end = data.rfind(b"\n") + 1
                if end == 0:  # 한 줄이 CHUNK보다 길다: 더 읽는다
                    pending = data
                    continue
                pending = data[end:]
                block = data[:end]
                with self.lock:
                    self._block(block, state)
                state.offset += end
                self.progress["done"] += end
        # 마지막 줄이 아직 쓰이는 중일 수 있어 완성된 줄까지만 읽은 것으로 둔다(pending은 다음에 다시 읽는다).

    def _block(self, block, state):
        if state.lane == "claude":
            patterns = [b'"promptId"']
        elif state.lane == "gemini":
            patterns = [b'"USER_INPUT"', b'"edit_file"', b'"write_file"']
        else:
            patterns = [b'"session_meta"', b'"task_started"', b'"role":"user"', b'"FileChange"', b"Begin Patch"]
            if state.pending_calls:
                patterns.append(b'"custom_tool_call_output"')
        starts = set()
        for pattern in patterns:
            i = block.find(pattern)
            while i >= 0:
                s = block.rfind(b"\n", 0, i) + 1
                e = block.find(b"\n", i)
                starts.add(s)
                i = block.find(pattern, e)
        for s in sorted(starts):
            line = block[s:block.find(b"\n", s)]
            if state.lane == "claude":
                self._claude_line(line, state)
            elif state.lane == "gemini":
                self._gemini_line(line, state)
            else:
                self._codex_line(line, state)

    def _under_root(self, path):
        key = path_key(path)
        for root in self.roots:
            rk = path_key(root)
            if key == rk or key.startswith(rk + "/"):
                return True
        return False

    def _has_marker(self, line):
        return any(m in line for m in self.markers)

    # -- Claude

    def _claude_line(self, line, state):
        if not _USER_TYPE.search(line):
            return
        is_result = b'"tool_use_id"' in line
        if is_result and not (self._has_marker(line) and b'"filePath"' in line):
            return
        try:
            o = json.loads(line)
        except ValueError:
            return
        if o.get("type") != "user":
            return
        state.session = o.get("sessionId") or state.session
        state.cwd = o.get("cwd") or state.cwd
        pid = o.get("promptId") or o.get("uuid") or ""
        content = (o.get("message") or {}).get("content")
        if is_result:
            self._claude_edit(o, content, pid, state)
            return
        if state.subagent:  # 하위 에이전트의 첫 메시지는 작업 지시문이라 요청 이름으로 쓰지 않는다
            return
        label = None if (o.get("isMeta") or o.get("isCompactSummary")) else request_text(_content_text(content))
        if label:
            if pid not in state.labels:
                state.labels[pid] = {"label": label, "time": to_ms(o.get("timestamp"))}
            state.last_genuine = pid
        elif state.last_genuine and pid != state.last_genuine:
            state.aliases[pid] = state.last_genuine

    def _claude_edit(self, o, content, pid, state):
        result = o.get("toolUseResult")
        if not isinstance(result, dict) or not result.get("filePath"):
            return
        blocks = [c for c in content if isinstance(c, dict) and c.get("type") == "tool_result"] \
            if isinstance(content, list) else []
        if not blocks or any(c.get("is_error") for c in blocks):
            return
        write_kind = result.get("type") if result.get("type") in ("create", "update") and "content" in result else None
        if write_kind is None and "structuredPatch" not in result:
            return  # Read 결과 등 편집이 아닌 기록
        path = norm_path(result["filePath"], state.cwd)
        if not self._under_root(path):
            return
        if write_kind == "create":
            hunks = [cv_diff.whole_hunk(cv_diff.split_lines(result.get("content") or ""), "+")]
        else:
            hunks = _claude_tabs(result, cv_diff.hunks_from_structured(result.get("structuredPatch")))
        if not hunks or not any(tag != " " for h in hunks for tag, _ in h["lines"]):
            return
        tool = "Write" if write_kind else ("MultiEdit" if "edits" in result else "Edit")
        rid = blocks[0].get("tool_use_id") or (o.get("uuid") or "")
        state.records.append(_record(state, "claude", rid, pid, to_ms(o.get("timestamp")), path,
                                     write_kind or "edit", tool, hunks))

    # -- Codex

    def _codex_line(self, line, state):
        # 레코드 종류(payload.type)는 줄 앞부분에 있다. 종류를 보고 필요한 줄만 JSON으로 푼다.
        head = line[:512]
        if b'"custom_tool_call_output"' in head:
            m = _CALL_ID.search(head)
            if not m or m.group(1).decode() not in state.pending_calls:
                return
        elif b'"custom_tool_call"' in head:
            if b"Begin Patch" not in line or not self._has_marker(line):
                return
        elif b'"item_completed"' in head:
            if b'"FileChange"' not in line:
                return
        elif b'"message"' in head and b'"role":"user"' in head:
            pass
        elif b'"task_started"' not in head and b'"session_meta"' not in head:
            return
        try:
            o = json.loads(line)
        except ValueError:
            return
        t = o.get("type")
        p = o.get("payload") or {}
        pt = p.get("type")
        if t == "session_meta":
            state.session = p.get("id") or state.session
            state.cwd = p.get("cwd") or state.cwd
        elif t == "event_msg" and pt == "task_started":
            state.turn = p.get("turn_id") or (p.get("turn_attribution") or {}).get("turn_id") or state.turn
        elif t == "event_msg" and pt == "item_completed":
            self._codex_file_change(o, p, state)
        elif t == "response_item" and pt == "message" and p.get("role") == "user":
            label = request_text(_content_text(p.get("content")))
            if label and state.turn and state.turn not in state.labels:
                state.labels[state.turn] = {"label": label, "time": to_ms(o.get("timestamp"))}
        elif t == "response_item" and pt == "custom_tool_call":
            self._codex_patch_call(o, p, state)
        elif t == "response_item" and pt == "custom_tool_call_output":
            call = p.get("call_id")
            state.pending_calls = [c for c in state.pending_calls if c != call]
            text = p.get("output") if isinstance(p.get("output"), str) else json.dumps(p.get("output"), ensure_ascii=False)
            if "Script failed" in text[:300] or '"isError":true' in text or '"isError": true' in text \
                    or '\\"isError\\":true' in text:
                state.failed_calls.append(call)

    def _codex_file_change(self, o, p, state):
        item = p.get("item") or {}
        if item.get("type") != "FileChange":
            return
        state.has_file_change = True
        if item.get("status") != "completed":
            return
        turn = p.get("turn_id") or state.turn
        when = p.get("completed_at_ms") or to_ms(o.get("timestamp"))
        for raw_path, change in (item.get("changes") or {}).items():
            if not isinstance(change, dict):
                continue
            path = norm_path(raw_path, state.cwd)
            if not self._under_root(path):
                continue
            kind = change.get("type") or "update"
            if kind == "update":
                hunks = cv_diff.parse_unified(change.get("unified_diff") or "")
            elif kind == "add":
                hunks = [cv_diff.whole_hunk(cv_diff.split_lines(change.get("content") or ""), "+")]
            elif kind == "delete":
                hunks = [cv_diff.whole_hunk(cv_diff.split_lines(change.get("content") or ""), "-")]
            else:
                continue
            if change.get("move_path"):
                kind = "move"
            state.records.append(_record(state, "codex", f"{item.get('id')}|{path_key(path)}", turn, when, path,
                                         kind, "Codex", hunks))

    def _codex_patch_call(self, o, p, state):
        text = p.get("input") or ""
        if "*** Begin Patch" not in text:
            return
        call = p.get("call_id") or ""
        found = False
        for k, patch in enumerate(_extract_patches(text)):
            for j, (kind, raw_path, hunks) in enumerate(_patch_edits(patch)):
                path = norm_path(raw_path, state.cwd)
                if not self._under_root(path) or not hunks:
                    continue
                kind = {"add": "add", "delete": "delete"}.get(kind, "update")
                state.patch_records.append(_record(state, "codex", f"{call}|{k}|{j}", state.turn,
                                                   to_ms(o.get("timestamp")), path, kind, "Codex", hunks,
                                                   exact=False))
                found = True
        if found and call:
            state.pending_calls.append(call)

    # -- Gemini / Antigravity

    def _gemini_line(self, line, state):
        is_user = b'"USER_INPUT"' in line
        is_edit = (b'"edit_file"' in line or b'"write_file"' in line) and self._has_marker(line)
        if not is_user and not is_edit:
            return
        try:
            o = json.loads(line)
        except ValueError:
            return
        t = o.get("type")
        if t == "USER_INPUT":
            label = request_text(o.get("content") or "")
            if label:
                turn = f"{state.session}:{o.get('step_index', '')}"
                state.turn = turn
                state.labels[turn] = {"label": label, "time": to_ms(o.get("created_at"))}
            return
        if t != "PLANNER_RESPONSE" or o.get("status") == "ERROR":
            return
        when = to_ms(o.get("created_at"))
        step_id = o.get("step_index") or ""
        group = state.turn or state.session
        for idx, tc in enumerate(o.get("tool_calls") or []):
            if not isinstance(tc, dict):
                continue
            name = tc.get("name")
            if name not in ("edit_file", "write_file"):
                continue
            args = tc.get("args") or {}
            path = norm_path(args.get("Path") or "")
            if not path or not self._under_root(path):
                continue
            if name == "write_file":
                lines = cv_diff.split_lines(args.get("Content") or "")
                if not lines:
                    continue
                hunks = [cv_diff.whole_hunk(lines, "+")]
                kind = "update" if args.get("Overwrite") else "create"
                tool = "Write"
            else:
                old_lines = cv_diff.split_lines(args.get("Target") or "")
                new_lines = cv_diff.split_lines(args.get("Replacement") or "")
                diff_lines = []
                sm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
                for tag, i1, i2, j1, j2 in sm.get_opcodes():
                    if tag == "equal":
                        diff_lines.extend((" ", ln) for ln in old_lines[i1:i2])
                    elif tag in ("replace", "delete"):
                        diff_lines.extend(("-", ln) for ln in old_lines[i1:i2])
                        if tag == "replace":
                            diff_lines.extend(("+", ln) for ln in new_lines[j1:j2])
                    elif tag == "insert":
                        diff_lines.extend(("+", ln) for ln in new_lines[j1:j2])
                if not any(tag != " " for tag, _ in diff_lines):
                    continue
                hunks = [{"os": 1, "oc": len(old_lines), "ns": 1, "nc": len(new_lines),
                          "header": "", "lines": diff_lines}]
                kind = "edit"
                tool = "Edit"
            rid = f"{state.session}:{step_id}:{idx}"
            state.records.append(_record(state, "gemini", rid, group, when, path, kind, tool, hunks))

    # -- 조회

    def groups(self, root):
        """root 아래 파일을 고친 AI 기록을 요청 단위로 묶는다: [{lane, id, label, session, records}] (시간순)."""
        root_key = path_key(norm_path(root))
        with self.lock:
            labels, aliases = {}, {}
            for state in self.states.values():
                if not state.subagent:
                    labels.update(state.labels)
                    aliases.update(state.aliases)
            grouped = {}
            seen = set()
            for state in self.states.values():
                records = list(state.records)
                if state.lane == "codex" and not state.has_file_change:
                    failed = set(state.failed_calls)
                    records += [r for r in state.patch_records if r["id"].split("|")[0] not in failed]
                for r in records:
                    if r["id"] in seen or not (r["key"] == root_key or r["key"].startswith(root_key + "/")):
                        continue
                    seen.add(r["id"])
                    group = aliases.get(r["group"], r["group"]) if r["lane"] == "claude" else r["group"]
                    entry = grouped.setdefault((r["lane"], group or r["session"]),
                                               {"lane": r["lane"], "group": group, "session": r["session"],
                                                "records": []})
                    entry["records"].append(r)
        result = []
        for (lane, group), entry in grouped.items():
            entry["records"].sort(key=lambda r: r["time"])
            info = labels.get(group) or {}
            entry["label"] = info.get("label") or ""
            entry["id"] = f"{lane}:{group}"
            result.append(entry)
        result.sort(key=lambda e: e["records"][0]["time"])
        return result

    def status(self):
        result = dict(self.progress)
        result["gen"] = self.generation
        return result
