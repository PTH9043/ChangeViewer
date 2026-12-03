"""규칙 검사: 노드에서 추가·바뀐 줄이 프로젝트 코딩 규칙에 맞는지 본다.

- 규칙은 config.json의 프로젝트 항목 "rules"에 둔다. 없으면 검사하지 않고 화면에도 규칙 표시가 없다.
- 입력은 이미 만든 좌우 비교 결과(cv_diff.DiffView의 rows와 eol·oldIndent)뿐이다. 파일을 따로 읽지 않는다.
- 검사하는 줄은 이후 쪽이 바뀐 행(add·mod)뿐이다. 같은 줄(ctx)과 지운 줄은 표시하지 않는다.
  같은 줄은 주석 상태·클래스 구역을 따라가는 문맥으로만 쓴다.
- 파일 트리의 개수(/api/changes)와 비교 화면의 표시(/api/diff)는 둘 다 check() 한 번의 결과에서 나온다.
  그래서 개수와 표시가 서로 다를 수 없다.

rules 형식
    {"extensions": [".h", ".cpp"],              # 검사할 확장자(없으면 모든 파일)
     "patterns": [{"id", "severity": "error"|"warning", "regex", "message", "source", "exclude": [경로 glob]}],
     "checks": {"eol": {...}, "indent": {...}, "pluralContainer": {...}, "publicMember": {...}}}
    checks의 각 항목은 있으면 켠다. 값에 severity·source·message를 주면 기본값 대신 쓴다.
    exclude는 프로젝트 기준 경로(슬래시)에 fnmatch로 맞춘다. 대소문자는 무시하고, *는 /도 넘는다.

주석·문자열 제거(strip_code)의 한계
- // 주석, /* */ 주석, "문자열", '문자', R"구분자(원시 문자열)"을 공백으로 바꾼 뒤 규칙을 찾는다.
- 여러 줄 주석·원시 문자열은 비교 결과에 이어서 보이는 줄 안에서만 따라간다. 생략된 줄(gap)이나
  AI 편집 구역 머리줄 뒤에서는 주석 밖이라고 보고 다시 시작한다. 그래서 생략 부분에서 시작한 주석
  안의 줄은 코드로 읽힐 수 있다.
- 숫자 구분 작은따옴표(1'000)는 숫자로 시작한 토큰 안에서만 알아본다. 줄 끝 \\로 이어지는 문자열,
  매크로 이어 붙이기, 전처리 조건(#if 0)은 따로 다루지 않는다.

추정 검사(주의)의 한계
- pluralContainer: 컨테이너 타입이 같은 줄에 보이는 `_이름s;` 선언만 본다. 별칭으로 감싼 컨테이너 타입은 모른다.
- publicMember: 비교 결과에 보이는 앞쪽 줄의 class/struct 머리와 public:/private: 표시로 구역을 짐작한다.
  생략된 줄이나 구역 머리줄을 지나면 모른다고 보고 표시하지 않는다(접근 표시가 다시 보이면 그때부터 본다).
"""
import fnmatch
import re

SEVERITIES = ("error", "warning")

# 컨테이너로 보는 타입 이름(CoreStlTypes.h의 별칭과 표준·concurrency 컨테이너)
_CONTAINER = re.compile(
    r"\b(?:VECTOR|LIST|DEQUE|MAP|SET|UNORMAP|UNORSET|QUEUE|STACK|PRIQUEUE|ARRAY|"
    r"CONQUEUE|CONVECTOR|CONPRIQUEUE|CONUNORMAP|CONUNORSET|THREADS|"
    r"std::(?:vector|list|forward_list|deque|map|multimap|set|multiset|unordered_map|unordered_multimap|"
    r"unordered_set|unordered_multiset|queue|stack|priority_queue|array)|concurrency::concurrent_\w+)\b")
# 줄 끝의 멤버 변수 선언: `타입 _Name;`, `타입 _Name{ ... };`, `타입 _Name = ...;`, `타입 _Name[N];`
_MEMBER_DECL = re.compile(r"(?P<name>_[A-Z][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?(?:\{[^;]*\}|=[^;]*)?\s*;\s*$")
_NOT_TYPE = {"return", "delete", "throw", "co_return", "co_yield", "goto", "else", "using", "typedef",
             "friend", "case", "new", "sizeof", "alignof", "decltype", "static_assert"}
_NOT_PLURAL_END = ("ss", "us", "is")  # _Address, _Status, _Axis 같은 단수 이름
_CLASS_HEAD = re.compile(r"^\s*(?:template\s*<.*>\s*)?(class|struct)\s+(?:[A-Z_]+_DLL\s+)?[A-Za-z_]\w*")
_FORWARD = re.compile(r"^\s*(?:template\s*<.*>\s*)?(?:class|struct)\s+[\w:]+\s*;")
_ACCESS = re.compile(r"^\s*(public|private|protected)\s*:(?!:)")
_RAW_OPEN = re.compile(r'"([^()\\\s"]{0,16})\(')  # 원시 문자열 접두사 R 바로 뒤의 "구분자(

_CHECK_DEFAULTS = {
    "eol": ("error", "줄바꿈 형식이 바뀌었습니다({eol}). 파일의 기존 줄바꿈을 유지하세요."),
    "indent": ("error", "들여쓰기 문자가 파일과 다릅니다(파일은 {base}, 이 줄은 {line})."),
    "pluralContainer": ("warning", "컨테이너 멤버 {name}: 복수형 이름 대신 {suggest}처럼 담는 대상이 드러나게 지으세요."),
    "publicMember": ("warning", "class의 public 구역에 멤버 변수 {name}을(를) 선언한 것으로 보입니다. 멤버 변수는 public으로 두지 않습니다."),
}
_INDENT_NAME = {"tab": "탭", "space": "공백"}


class RuleError(ValueError):
    pass


# ---------------------------------------------------------------- 설정 읽기

def load(raw):
    """config.json의 rules 항목을 검사용 형태로 바꾼다. 없거나 비었으면 None.

    정규식이 틀렸거나 필수 값이 빠졌으면 RuleError를 낸다. 규칙 하나가 조용히 빠진 채 서버가 뜨면
    검사가 되는 줄 알고 넘어가게 되므로, 시작할 때 알린다."""
    if not raw:
        return None
    if not isinstance(raw, dict):
        raise RuleError("rules는 객체여야 합니다.")
    exts = [str(e).lower() for e in raw.get("extensions") or []]
    patterns = []
    for item in raw.get("patterns") or []:
        rid = str(item.get("id") or "")
        if not rid or not item.get("regex") or not item.get("message"):
            raise RuleError(f"규칙 {rid or '(id 없음)'}: id·regex·message가 있어야 합니다.")
        try:
            regex = re.compile(item["regex"])
        except re.error as exc:
            raise RuleError(f"규칙 {rid}: 정규식 오류: {exc}") from None
        patterns.append({"id": rid, "sev": _severity(item.get("severity"), rid), "regex": regex,
                         "msg": str(item["message"]), "src": str(item.get("source") or ""),
                         "exclude": [str(g).replace("\\", "/").lower() for g in item.get("exclude") or []]})
    checks = {}
    for name, value in (raw.get("checks") or {}).items():
        if name not in _CHECK_DEFAULTS:
            raise RuleError(f"알 수 없는 검사 이름입니다: {name}")
        if not value:
            continue
        value = value if isinstance(value, dict) else {}
        sev, msg = _CHECK_DEFAULTS[name]
        checks[name] = {"id": name, "sev": _severity(value.get("severity", sev), name),
                        "msg": str(value.get("message") or msg), "src": str(value.get("source") or "")}
    if not patterns and not checks:
        return None
    return {"extensions": exts, "patterns": patterns, "checks": checks}


def _severity(value, rid):
    value = str(value or "error")
    if value not in SEVERITIES:
        raise RuleError(f"규칙 {rid}: severity는 error 또는 warning이어야 합니다.")
    return value


# ---------------------------------------------------------------- 주석·문자열 지우기

def strip_code(text, state=None):
    """한 줄에서 주석과 문자열·문자 상수의 내용을 공백으로 바꾼다. 위치(열)는 그대로 둔다.

    state는 앞 줄에서 이어지는 상태다: None(코드), ("block",) 여러 줄 주석 안, ("raw", 구분자) 원시 문자열 안.
    돌려주는 값: (지운 줄, 다음 줄로 넘길 상태)."""
    out = []
    i, n = 0, len(text)
    while i < n:
        if state is not None:
            close = "*/" if state[0] == "block" else ")" + state[1] + '"'
            end = text.find(close, i)
            if end < 0:
                out.append(" " * (n - i))
                return "".join(out), state
            out.append(" " * (end + len(close) - i))
            i = end + len(close)
            state = None
            continue
        c = text[i]
        if c == "/" and text.startswith("//", i):
            out.append(" " * (n - i))
            break
        if c == "/" and text.startswith("/*", i):
            out.append("  ")
            i += 2
            state = ("block",)
            continue
        if c == '"':
            m = _RAW_OPEN.match(text, i) if _raw_prefix(text, i) else None
            if m:
                out.append('"' + " " * (m.end() - i - 1))
                i = m.end()
                state = ("raw", m.group(1))
                continue
            j = _quoted_end(text, i, '"')
            out.append('"' + " " * (j - i - 2) + '"' if j - i >= 2 else " " * (j - i))
            i = j
            continue
        if c == "'" and not _digit_separator(text, i):
            j = _quoted_end(text, i, "'")
            out.append("'" + " " * (j - i - 2) + "'" if j - i >= 2 else " " * (j - i))
            i = j
            continue
        out.append(c)
        i += 1
    return "".join(out), state


def _raw_prefix(text, i):
    """i의 큰따옴표 바로 앞이 원시 문자열 접두사(R, u8R, uR, UR, LR)인지."""
    if i == 0 or text[i - 1] != "R":
        return False
    before = text[:i - 1]
    if before.endswith("u8"):
        before = before[:-2]
    elif before[-1:] in ("u", "U", "L"):
        before = before[:-1]
    return not before or not (before[-1].isalnum() or before[-1] == "_")


def _quoted_end(text, start, quote):
    """start의 따옴표로 시작한 상수가 끝난 다음 위치. 닫는 따옴표가 없으면 줄 끝."""
    i = start + 1
    while i < len(text):
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == quote:
            return i + 1
        i += 1
    return len(text)


def _digit_separator(text, i):
    """i의 작은따옴표가 숫자 구분자(1'000)인지: 숫자로 시작한 토큰 안이고 뒤에 숫자·영문이 오면 그렇다."""
    if i + 1 >= len(text) or not text[i + 1].isalnum():
        return False
    j = i
    while j > 0 and (text[j - 1].isalnum() or text[j - 1] in "_'."):
        j -= 1
    return j < i and text[j].isdigit()


# ---------------------------------------------------------------- 들여쓰기·클래스 구역

def dominant_indent(counts):
    """[탭으로 시작한 줄 수, 공백 2칸 이상으로 시작한 줄 수]에서 한쪽이 80% 이상이면 "tab"/"space", 아니면 None.
    섞여 쓰는 파일(CoreMacro.h 등)은 기준이 없으므로 검사하지 않는다."""
    if not counts:
        return None
    tab, space = counts
    total = tab + space
    if total < 3:
        return None
    if tab >= total * 0.8:
        return "tab"
    if space >= total * 0.8:
        return "space"
    return None


def _indent_of(line):
    """한 줄의 들여쓰기 종류. 공백 한 칸(블록 주석의 ` *` 이어짐)은 세지 않는다."""
    if line.startswith("\t"):
        return "tab"
    if line.startswith("  ") and line.strip():
        return "space"
    return None


class _Scope:
    """비교 결과에 보이는 줄로 class/struct 구역과 접근 표시를 따라간다(추정)."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.depth = 0
        self.stack = []  # [종류("class"|"struct"|None), 접근, 연 깊이, 여는 중괄호를 봤는지]

    def public_class_body(self):
        """지금 줄이 class(또는 종류를 모르는 구역)의 public 구역 본문 바로 안인지."""
        if not self.stack:
            return False
        kind, access, depth, opened = self.stack[-1]
        return opened and access == "public" and kind != "struct" and self.depth == depth + 1

    def feed(self, code):
        if _CLASS_HEAD.match(code) and not _FORWARD.match(code):
            kind = _CLASS_HEAD.match(code).group(1)
            self.stack.append([kind, "private" if kind == "class" else "public", self.depth, False])
        m = _ACCESS.match(code)
        if m:
            if self.stack:
                self.stack[-1][1] = m.group(1)
            else:
                # 구역 머리줄이 생략 부분에 있다: 지금 깊이가 그 구역 본문이라고 본다.
                self.stack.append([None, m.group(1), self.depth - 1, True])
        for ch in code:
            if ch == "{":
                self.depth += 1
                if self.stack and not self.stack[-1][3] and self.depth == self.stack[-1][2] + 1:
                    self.stack[-1][3] = True
            elif ch == "}":
                self.depth -= 1
                while self.stack and self.stack[-1][3] and self.depth <= self.stack[-1][2]:
                    self.stack.pop()


def _member_name(code):
    """줄이 `_Name` 멤버 변수 선언처럼 보이면 (이름, 타입 부분), 아니면 (None, None)."""
    m = _MEMBER_DECL.search(code)
    if not m:
        return None, None
    prefix = code[:m.start()].rstrip()
    if not prefix or prefix[-1] not in "*&>]" and not (prefix[-1].isalnum() or prefix[-1] == "_"):
        return None, None
    first = prefix.split(None, 1)[0] if prefix.split() else ""
    if first in _NOT_TYPE or "(" in prefix.split("<", 1)[0]:
        return None, None
    return m.group("name"), prefix


def _plural_suggest(name):
    base = name[1:]
    if base.endswith("ies"):
        base = base[:-3] + "y"
    elif base.endswith("es") and base[:-2].endswith(("s", "x", "ch", "sh")):
        base = base[:-2]
    else:
        base = base[:-1]
    return f"_{base}Container·_{base}List"


# ---------------------------------------------------------------- 검사

def applies(rules, path):
    exts = rules["extensions"]
    return not exts or str(path).lower().endswith(tuple(exts))


def _excluded(rule, path):
    low = str(path).replace("\\", "/").lower()
    return any(fnmatch.fnmatchcase(low, g) for g in rule["exclude"])


def _item(rule, msg=None, hit=None, est=False):
    item = {"id": rule["id"], "sev": rule["sev"], "msg": msg or rule["msg"], "src": rule["src"]}
    if hit:
        item["hit"] = hit
    if est:
        item["est"] = True
    return item


def check(rules, diff):
    """한 파일의 좌우 비교 결과(diff)를 검사한다. rules가 None이면 None.

    돌려주는 값: {"applies": 검사 대상 파일인지, "error": 개수, "warning": 개수,
                  "file": [파일 단위 결과], "marks": [{"row": 행 번호, "line": 이후 줄 번호, "items": [결과]}]}
    결과 하나는 {"id", "sev", "msg", "src", "hit"(맞은 글자, 있으면), "est"(추정이면 true)}다."""
    if rules is None:
        return None
    path = diff.get("path") or ""
    result = {"applies": applies(rules, path), "error": 0, "warning": 0, "file": [], "marks": []}
    if not result["applies"] or diff.get("binary"):
        return result
    checks = rules["checks"]
    patterns = [r for r in rules["patterns"] if not _excluded(r, path)]
    rows = diff.get("rows") or []

    if "eol" in checks and diff.get("eol") and diff.get("status") == "M":
        rule = checks["eol"]
        result["file"].append(_item(rule, rule["msg"].format(eol=diff["eol"])))

    base = None
    if "indent" in checks:
        counts = diff.get("oldIndent")
        if not counts:
            # 이전 파일 전체가 없으면(AI 편집) 비교에 보이는 이전 쪽 줄(같은 줄·지운 줄)로 정한다.
            counts = [0, 0]
            for r in rows:
                if r.get("t") in ("ctx", "del", "mod"):
                    kind = _indent_of(r.get("lt") or "")
                    if kind:
                        counts[0 if kind == "tab" else 1] += 1
        base = dominant_indent(counts)

    marks = []
    state, scope = None, _Scope()
    for i, r in enumerate(rows):
        t = r.get("t")
        if t in ("gap", "hunk"):  # 이어지지 않는 곳: 주석 상태와 구역을 모른다고 보고 다시 시작한다
            state = None
            scope.reset()
            continue
        if t not in ("ctx", "add", "mod"):
            continue
        text = r.get("rt") or ""
        code, state = strip_code(text, state)
        if t != "ctx":
            items = []
            for rule in patterns:
                m = rule["regex"].search(code)
                if m:
                    items.append(_item(rule, hit=m.group(0)))
            if base:
                kind = _indent_of(text)
                if kind and kind != base:
                    rule = checks["indent"]
                    items.append(_item(rule, rule["msg"].format(base=_INDENT_NAME[base], line=_INDENT_NAME[kind])))
            name, prefix = _member_name(code)
            if name and "pluralContainer" in checks and name.endswith("s") \
                    and not name.endswith(_NOT_PLURAL_END) and _CONTAINER.search(prefix):
                rule = checks["pluralContainer"]
                items.append(_item(rule, rule["msg"].format(name=name, suggest=_plural_suggest(name)), est=True))
            if name and "publicMember" in checks and scope.public_class_body():
                rule = checks["publicMember"]
                items.append(_item(rule, rule["msg"].format(name=name), est=True))
            if items:
                marks.append({"row": i, "line": r.get("r"), "items": items})
        scope.feed(code)

    result["marks"] = marks
    for item in result["file"] + [x for m in marks for x in m["items"]]:
        result[item["sev"]] += 1
    return result


def counts(found):
    """파일 트리에 쓰는 개수만. check()의 결과에서 뽑으므로 비교 화면의 표시와 같다."""
    return {"applies": found["applies"], "error": found["error"], "warning": found["warning"]}


def total(files):
    """노드 요약의 합계: 파일별 개수(/api/changes 항목의 rules)를 더한다."""
    error = sum((f.get("rules") or {}).get("error", 0) for f in files)
    warning = sum((f.get("rules") or {}).get("warning", 0) for f in files)
    return {"error": error, "warning": warning, "files": sum(1 for f in files if (f.get("rules") or {}).get("applies"))}
