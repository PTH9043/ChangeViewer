"""바뀐 위치(덩어리)를 좌우 비교 화면의 행으로 바꾼다.

Git diff, Claude 편집 기록(structuredPatch), Codex 편집 기록(unified_diff)은 모두 같은
'덩어리(hunk)' 형식이다. 세 출처 모두 이 파일의 함수로 덩어리를 만들고, DiffView 하나로
화면 행을 만든다. 덩어리는 다음 사전이다.

    {"os": 이전 시작 줄, "oc": 이전 줄 수, "ns": 이후 시작 줄, "nc": 이후 줄 수,
     "header": Git이 붙인 함수 머리줄(없으면 ""), "lines": [(" "|"-"|"+", 줄 내용), ...]}

줄 번호를 모르는 덩어리(옛 Codex 패치)는 os·ns가 None이다.
"""
import re

BINARY_SNIFF = 8000  # 이 바이트 수 안에 NUL이 있으면 바이너리로 본다
_HUNK_HEAD = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$")


def decode(data):
    """바이트를 (텍스트, 바이너리 여부)로 바꾼다. UTF-8 BOM은 떼고, 깨진 글자는 대체 문자로 둔다."""
    if data is None:
        return None, False
    if b"\0" in data[:BINARY_SNIFF]:
        return None, True
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    return data.decode("utf-8", errors="replace"), False


def split_lines(text):
    """줄바꿈 문자를 뗀 줄 목록."""
    if not text:
        return []
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return [line[:-1] if line.endswith("\r") else line for line in lines]


def eol_style(data):
    """파일의 줄바꿈 형식: "CRLF", "LF", "혼합", 줄바꿈이 없으면 None."""
    if not data:
        return None
    crlf = data.count(b"\r\n")
    lf = data.count(b"\n") - crlf
    if crlf and lf:
        return "혼합"
    if crlf:
        return "CRLF"
    return "LF" if lf else None


def eol_change(old_data, new_data):
    """줄바꿈 형식이 바뀌었으면 "CRLF → LF" 같은 짧은 설명, 아니면 None."""
    before, after = eol_style(old_data), eol_style(new_data)
    if before and after and before != after:
        return f"{before} → {after}"
    return None


def indent_counts(lines):
    """들여쓰기 형식을 셀 값: [탭으로 시작한 줄 수, 공백 2칸 이상으로 시작한 줄 수].
    공백 한 칸(블록 주석의 ` *` 이어짐)과 빈 줄은 세지 않는다. 규칙 검사(cv_rules)가 파일의 기존 형식으로 쓴다."""
    tab = space = 0
    for line in lines:
        if line.startswith("	"):
            tab += 1
        elif line.startswith("  ") and line.strip():
            space += 1
    return [tab, space]


# ---------------------------------------------------------------- 덩어리 만들기

def _strip_cr(text):
    return text[:-1] if text.endswith("\r") else text


def _needs_more(hunk):
    """머리줄의 줄 수보다 읽은 줄이 적은지. 빈 문맥 줄의 앞 공백이 빠진 diff를 받기 위해 쓴다."""
    old = sum(1 for tag, _ in hunk["lines"] if tag != "+")
    new = sum(1 for tag, _ in hunk["lines"] if tag != "-")
    return old < hunk["oc"] or new < hunk["nc"]


def parse_unified(text):
    """unified diff 문자열(Git diff 한 파일분, Codex unified_diff)을 덩어리 목록으로 바꾼다."""
    hunks = []
    current = None
    for raw in (text or "").split("\n"):
        m = _HUNK_HEAD.match(raw)
        if m:
            current = {"os": int(m.group(1)), "oc": int(m.group(2)) if m.group(2) is not None else 1,
                       "ns": int(m.group(3)), "nc": int(m.group(4)) if m.group(4) is not None else 1,
                       "header": m.group(5).strip(), "lines": []}
            hunks.append(current)
            continue
        if current is None or raw.startswith("\\"):  # 머리 부분, "\ No newline at end of file"
            continue
        tag = raw[:1]
        if tag in (" ", "-", "+"):
            current["lines"].append((tag, _strip_cr(raw[1:])))
        elif raw in ("", "\r") and _needs_more(current):
            current["lines"].append((" ", ""))
    return hunks


def hunks_from_structured(patch):
    """Claude 편집 결과의 structuredPatch를 덩어리 목록으로 바꾼다."""
    hunks = []
    for h in patch or []:
        lines = [(line[:1], _strip_cr(line[1:])) for line in h.get("lines") or [] if line[:1] in (" ", "-", "+")]
        hunks.append({"os": h.get("oldStart"), "oc": h.get("oldLines", 0), "ns": h.get("newStart"),
                      "nc": h.get("newLines", 0), "header": "", "lines": lines})
    return hunks


def whole_hunk(lines, tag):
    """파일 전체를 한 덩어리로: tag "+"는 새 파일, "-"는 지운 파일, " "는 기준 커밋의 파일."""
    n = len(lines)
    return {"os": 1 if tag != "+" else 0, "oc": n if tag != "+" else 0,
            "ns": 1 if tag != "-" else 0, "nc": n if tag != "-" else 0,
            "header": "", "lines": [(tag, line) for line in lines]}


def to_json_hunks(hunks):
    """캐시에 저장할 작은 형태: 줄을 "태그+내용" 문자열로 붙인다."""
    return [{"os": h["os"], "oc": h["oc"], "ns": h["ns"], "nc": h["nc"],
             "lines": [tag + text for tag, text in h["lines"]]} for h in hunks]


def from_json_hunks(items):
    return [{"os": h["os"], "oc": h["oc"], "ns": h["ns"], "nc": h["nc"], "header": "",
             "lines": [(line[:1], line[1:]) for line in h["lines"]]} for h in items]


def count_changes(hunks):
    added = sum(1 for h in hunks for tag, _ in h["lines"] if tag == "+")
    deleted = sum(1 for h in hunks for tag, _ in h["lines"] if tag == "-")
    return added, deleted


# ---------------------------------------------------------------- 위치 이름

# C/C++ 함수 정의·선언, 클래스 시작, 마크다운 제목을 찾는 간단한 규칙이다. 정확한 구문 분석은 하지 않는다.
_QUALIFIED = re.compile(r"([A-Za-z_]\w*(?:::~?[A-Za-z_]\w*)+)\s*\(")
_PLAIN_FUNC = re.compile(r"^[ \t]*(?:[\w:<>,\*&\[\]]+[ \t]+)+[\*&]*([A-Za-z_~]\w*)\s*\([^;]*$")
_CLASS = re.compile(r"^\s*(?:class|struct|enum(?:\s+class)?)\s+(?:CORE_DLL\s+)?([A-Za-z_]\w*)")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.+)")
_KEYWORDS = {"if", "for", "while", "switch", "return", "catch", "sizeof", "static_assert", "else"}


def scope_name(lines, index, path):
    """index 줄(0부터)이 속한 함수·클래스·제목 이름을 위쪽으로 찾아 돌려준다. 못 찾으면 빈 문자열이다."""
    if not lines:
        return ""
    markdown = path.lower().endswith((".md", ".markdown"))
    start = max(0, min(index, len(lines) - 1))
    for i in range(start, max(-1, start - 300), -1):
        line = lines[i]
        if markdown:
            m = _HEADING.match(line)
            if m:
                return m.group(1).strip()[:60]
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith(("//", "*", "/*", "#")):
            continue
        m = _QUALIFIED.search(line)
        if m and not stripped.endswith(";") and line[:1] not in (" ", "\t"):
            return m.group(1)
        m = _PLAIN_FUNC.match(line)
        if m and m.group(1) not in _KEYWORDS:
            return m.group(1) + "()"
        m = _CLASS.match(line)
        if m and not stripped.endswith(";"):
            return m.group(1)
    return ""


def header_scope(header):
    """Git이 덩어리 머리줄에 붙인 함수 줄에서 이름만 꺼낸다."""
    if not header:
        return ""
    m = _QUALIFIED.search(header)
    if m:
        return m.group(1)
    m = _PLAIN_FUNC.match(header)
    if m and m.group(1) not in _KEYWORDS:
        return m.group(1) + "()"
    m = _CLASS.match(header)
    if m:
        return m.group(1)
    return header.strip()[:60]


# ---------------------------------------------------------------- 화면 행

class DiffView:
    """덩어리들을 좌우 비교 행으로 쌓는다. 한 파일에 여러 번의 편집(AI 노드)도 차례로 쌓을 수 있다.

    행 종류: ctx(같은 줄), del, add, mod(삭제와 추가를 한 행에 짝지음), gap(생략한 같은 줄 수),
    hunk(구역 머리줄: AI 편집 한 번의 시각·도구 등).
    """

    def __init__(self, path, new_lines=None, old_lines=None):
        self.path = path
        self.new_lines = new_lines  # 위치 이름을 찾을 이후 파일의 줄(있으면)
        self.old_lines = old_lines  # 삭제만 있는 덩어리의 위치 이름을 찾을 이전 파일의 줄(있으면)
        self.rows = []
        self.hunks = []
        self.add = 0
        self.dele = 0

    def label(self, text):
        self.rows.append({"t": "hunk", "h": f"h{len(self.hunks)}", "label": text})

    def add_hunks(self, hunks, leading_gap=True, places=None):
        """덩어리를 행으로 추가한다.

        places를 주면 덩어리마다 {"scope", "line", "state"}로 위치 이름·줄·상태를 정한다(AI 편집: 지금 파일 기준 위치).
        """
        prev_end = 0 if leading_gap else None  # 앞 덩어리가 끝난 이전 파일의 줄 번호
        for k, h in enumerate(hunks):
            known = h["os"] is not None and h["ns"] is not None
            first_old = (h["os"] if h["oc"] else h["os"] + 1) if known else None
            if known and prev_end is not None and first_old - (prev_end + 1) > 0:
                self.rows.append({"t": "gap", "n": first_old - (prev_end + 1)})
            old_no = h["os"] if known else None
            new_no = h["ns"] if known else None
            if known and not h["oc"]:
                old_no = h["os"] + 1
            if known and not h["nc"]:
                new_no = h["ns"] + 1
            meta = {"id": f"h{len(self.hunks)}", "row": None, "line": None, "scope": "", "add": 0, "del": 0}
            dels, adds = [], []

            def flush():
                nonlocal dels, adds
                for i in range(max(len(dels), len(adds))):
                    left = dels[i] if i < len(dels) else None
                    right = adds[i] if i < len(adds) else None
                    kind = "mod" if left and right else ("del" if left else "add")
                    if meta["row"] is None:
                        meta["row"] = len(self.rows)
                        meta["line"] = right[0] if right else (left[2] if left else None)
                    self.rows.append({"t": kind, "l": left[0] if left else None, "lt": left[1] if left else None,
                                      "r": right[0] if right else None, "rt": right[1] if right else None})
                dels, adds = [], []

            for tag, text in h["lines"]:
                if tag == "-":
                    dels.append((old_no, text, new_no))
                    meta["del"] += 1
                    old_no = old_no + 1 if old_no is not None else None
                elif tag == "+":
                    adds.append((new_no, text))
                    meta["add"] += 1
                    new_no = new_no + 1 if new_no is not None else None
                else:
                    flush()
                    self.rows.append({"t": "ctx", "l": old_no, "lt": text, "r": new_no, "rt": text})
                    old_no = old_no + 1 if old_no is not None else None
                    new_no = new_no + 1 if new_no is not None else None
            flush()
            if meta["row"] is None:  # 바뀐 줄이 없는 덩어리(기준 커밋의 파일 등)
                meta["row"] = max(0, len(self.rows) - len(h["lines"]))
                meta["line"] = h["ns"] if known else None
            place = places[k] if places and k < len(places) else {}
            if place.get("line"):
                meta["line"] = place["line"]
            meta["scope"] = place.get("scope") or self._scope(h, meta)
            if place.get("state"):
                meta["state"] = place["state"]
            self.hunks.append(meta)
            self.add += meta["add"]
            self.dele += meta["del"]
            if known:
                prev_end = (h["os"] + h["oc"] - 1) if h["oc"] else h["os"]

    def _scope(self, hunk, meta):
        if meta["line"] and self.new_lines and meta["add"]:
            name = scope_name(self.new_lines, meta["line"] - 1, self.path)
            if name:
                return name
        if self.old_lines and hunk["os"]:
            first_del = next((i for i, (tag, _) in enumerate(hunk["lines"]) if tag == "-"), 0)
            name = scope_name(self.old_lines, hunk["os"] - 1 + first_del, self.path)
            if name:
                return name
        if hunk["header"]:
            return header_scope(hunk["header"])
        # 덩어리 안의 문맥 줄에서라도 찾는다(AI 편집처럼 전체 파일이 없을 때)
        inner = [text for tag, text in hunk["lines"] if tag != "-"]
        first_add = next((i for i, (tag, _) in enumerate(hunk["lines"]) if tag == "+"), len(inner) - 1)
        return scope_name(inner, first_add, self.path) if inner else ""

    def result(self):
        return {"rows": self.rows, "hunks": self.hunks, "add": self.add, "del": self.dele}

    def summary(self):
        """파일 트리에 쓰는 요약: 행 없이 위치 목록만."""
        return {"hunks": self.hunks, "add": self.add, "del": self.dele}
