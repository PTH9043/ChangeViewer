"""선택한 변경의 비교 행을 클래스·파일로 묶는다. Git은 당시 파일, AI는 기록에서 확인되는 줄을 쓴다."""
import bisect
import os
import re
from collections import defaultdict
from typing import NamedTuple

import cv_diff
import cv_git
import cv_lang
import cv_nodes
import cv_rules


HEADERS = {".h", ".hh", ".hpp", ".hxx", ".inl"}
CPP = HEADERS | {".cpp", ".cc", ".cxx"}
CSHARP = {".cs"}
C_FAMILY = CPP | {".c"}
# C/C++/C#은 기존 정밀 분석기(Source), 나머지 언어는 cv_lang(tree-sitter 또는 대체 분석)으로 읽는다.
SOURCES = C_FAMILY | CSHARP | cv_lang.EXTENSIONS
EDIT = {"add", "mod", "del"}
NAME = r"[A-Za-z_]\w*"
QUALIFIED = NAME + r"(?:::" + NAME + r")*"
# 프로젝트의 명시적/부분 템플릿 특수화 이름도 별도 정의로 보존한다.
ANGLE = r"<[^<>]*>"
for _ in range(3):
    ANGLE = r"<(?:[^<>]|" + ANGLE + r")*>"
CLASS = re.compile(r"\b(?P<kind>class|struct)\s+(?:(?:\w+_(?:DLL|API)|(?:alignas|ALIGNAS)\([^)]*\))\s+)*"
                   r"(?P<name>" + QUALIFIED + r")\s*(?P<args>" + ANGLE + r")?\s*(?:(?:final|abstract)\s*)?"
                   r"(?::(?!:)\s*(?P<bases>[^{};]*))?$")
METHOD = re.compile(r"\b(" + QUALIFIED + r")::(?:~?" + NAME + r"|operator\s*[^\s(]+)\s*\(")
NAMESPACE = re.compile(r"\bnamespace(?:\s+(" + QUALIFIED + r"))?\s*$")
DELIM = re.compile(r"[;{}]")


def _file_lines(data):
    text, binary = cv_diff.decode(data)
    return [] if binary else cv_diff.split_lines(text)


def _member(statement):
    """직접 선언한 데이터 멤버의 타입 부분. 함수, 별칭, 전방 선언은 관계를 만들지 않는다."""
    statement = re.sub(r"\b(?:public|private|protected)\s*:(?!:)", lambda m: " " * len(m[0]), statement)
    decl = re.split(r"[={]", statement, maxsplit=1)[0].rstrip()
    if "(" in decl or re.search(r"\b(?:using|typedef|friend|class|struct|enum|operator|return|static_assert)\b", decl):
        return None
    return re.fullmatch(r"(.+?[\s*&>])(" + NAME + r")\s*(?:\[[^\]]*\]\s*)*", decl, re.S)


class Reference(NamedTuple):
    owner: str
    scope: tuple
    token: str
    kind: str
    line: int
    member: str


def _bases(clause):
    """기반 클래스 이름과 원래 절에서의 오프셋. 템플릿 인자의 쉼표는 건너뛴다."""
    depth, start = 0, 0
    for i, c in enumerate(clause + ","):
        if c == "<":
            depth += 1
        elif c == ">" and depth:
            depth -= 1
        elif c == "," and depth == 0:
            match = re.match(r"\s*(?:(?:public|protected|private|virtual)\s+)*(?:::)?(" + QUALIFIED + r")",
                             clause[start:i])
            if match:
                yield match[1], start + match.start(1)
            start = i + 1


_CS_NAMESPACE_FILE = re.compile(r"^\s*namespace\s+(" + NAME + r"(?:\." + NAME + r")*)\s*$")
_CS_NAMESPACE_BLOCK = re.compile(r"\bnamespace\s+(" + NAME + r"(?:\." + NAME + r")*)\s*$")
_CS_USING = re.compile(r"^\s*(?:global\s+)?using\s+(?:static\s+)?(" + NAME + r"(?:\." + NAME + r")*)\s*$")
_CS_MODS = r"(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new|file)\s+)*"
_CS_TYPE = re.compile(
    r"(?:^|[\s;{}])(?P<mods>" + _CS_MODS + r")(?P<kind>class|struct|interface|record)\s+"
    r"(?P<name>" + NAME + r")\s*(?P<args>" + ANGLE + r")?\s*"
    r"(?::\s*(?P<bases>[^{};]*))?$"
)
_CS_ACCESS_RE = re.compile(r"\b(public|private|protected|internal)\b")
_CS_SKIP_MEMBER = re.compile(r"^\s*(?:(?:" + _CS_MODS + r")?(?:enum|delegate|class|struct|interface|record)\b|using\b)")
_CS_MOD_STRIP = re.compile(
    r"\b(?:public|private|protected|internal|static|readonly|const|volatile|extern|unsafe|virtual|override|abstract|sealed|async|partial|new|ref|event)\b"
)
_CS_ATTR = re.compile(r"\[[^\]]*\]")
_CS_TYPE_TOKEN = re.compile(r"\b(" + NAME + r"(?:\." + NAME + r")*)\b")
_CS_BUILTIN = {
    "void", "bool", "byte", "sbyte", "short", "ushort", "int", "uint", "long", "ulong",
    "nint", "nuint", "float", "double", "decimal", "char", "string", "object", "dynamic",
    "var", "out", "ref", "in", "params", "this", "base", "null", "true", "false", "new",
    "return", "get", "set", "init", "value", "where", "nameof", "typeof", "default",
}


def _cs_bases(clause):
    """C# 기반 클래스·인터페이스 목록과 위치 오프셋."""
    depth, start = 0, 0
    for i, c in enumerate(clause + ","):
        if c == "<":
            depth += 1
        elif c == ">" and depth:
            depth -= 1
        elif c == "," and depth == 0:
            part = clause[start:i]
            m = re.search(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)", part)
            if m and m[1] != "where":
                yield m[1].replace(".", "::"), start + m.start(1)
            start = i + 1


class _SourceScopes:
    """주석·문자열을 제외하고 닫는 중괄호까지 확인한 정의의 줄 범위를 기록한다."""

    def __init__(self, path, lines):
        self.lines = lines
        self.is_csharp = os.path.splitext(path)[1].lower() in CSHARP
        self.owners = [None] * len(lines)
        self.function_lines = [None] * len(lines)
        self.classes = set()
        self.declarations = []
        self.partials = set()
        self.class_bodies = {}
        self.relations = []
        self.aliases = {}
        self.imports = defaultdict(set)
        self.includes = set()
        clean, state, continued = [], None, False
        for line in lines:
            code, state = cv_rules.strip_code(line, state)
            if not self.is_csharp and re.match(r'^\s*#\s*include\s+"', code):
                include = re.match(r'^\s*#\s*include\s+"([^"]+)"', line)
                if include:
                    self.includes.add(include[1].replace("\\", "/"))
            if continued or code.lstrip().startswith("#"):
                continued = (not self.is_csharp) and code.rstrip().endswith("\\")
                code = ""
            if not self.is_csharp:
                code = re.sub(r"^\s*SPACE_H\(\s*(" + NAME + r")\s*\)\s*$", r"namespace \1 {", code)
                code = re.sub(r"^\s*SPACE_T\s*$", "}", code)
            clean.append(code)
        self.text = "\n".join(clean)
        self.starts = [0] + [m.end() for m in re.finditer("\n", self.text)]
        stack, self.pairs = [], {}
        for mark in re.finditer(r"[{}]", self.text):
            if mark[0] == "{":
                stack.append(mark.start())
            elif stack:
                self.pairs[stack.pop()] = mark.start()
        if self.is_csharp:
            self._cs_scope(0, len(self.text), (), None, path)
        else:
            self._scope(0, len(self.text), (), None, path)

    def _cs_scope(self, start, end, scope, owner, path):
        cursor = start
        while (delimiter := DELIM.search(self.text, cursor, end)):
            at = delimiter.start()
            raw = self.text[start:at]
            head = raw.strip()
            location = at - len(raw.lstrip())
            if delimiter[0] == ";":
                u = _CS_USING.match(head)
                if u:
                    self.imports[scope].add(u[1].replace(".", "::"))
                else:
                    ns_file = _CS_NAMESPACE_FILE.match(head)
                    if ns_file:
                        scope = scope + tuple(ns_file[1].split("."))
                cursor = start = at + 1
                continue
            if delimiter[0] != "{" or at not in self.pairs:
                cursor = start = at + 1
                continue
            close = self.pairs[at]
            cursor = close + 1
            head_clean = _CS_ATTR.sub("", head).strip()
            ns = _CS_NAMESPACE_BLOCK.search(head_clean)
            cls = _CS_TYPE.search(head_clean)
            if ns:
                self._cs_scope(at + 1, close, scope + tuple(ns[1].split(".")), None, path)
            elif cls:
                name_part = cls["name"]
                if cls["args"]:
                    name_part += re.sub(r"\s+", "", cls["args"])
                nested = (*scope, name_part)
                name = "::".join(nested)
                self.classes.add(name)
                raw_name_pos = raw.find(cls["name"], max(0, cls.start("name") - 4))
                pos = start + (raw_name_pos if raw_name_pos >= 0 else max(0, len(raw) - len(head)))
                line = bisect.bisect_right(self.starts, pos)
                kind = "class" if cls["kind"] == "record" else cls["kind"]
                self.declarations.append((name, kind, line))
                if "partial" in (cls["mods"] or "").split():
                    self.partials.add((name, line))
                self.class_bodies[name, line] = (at + 1, close, nested)
                self._mark(location, close, (scope, name_part))
                if cls["bases"]:
                    bases_pos = raw.find(cls["bases"])
                    base_origin = start + bases_pos if bases_pos >= 0 else location
                    for target, position in _cs_bases(cls["bases"]):
                        bline = bisect.bisect_right(self.starts, base_origin + position)
                        self.relations.append(Reference(name, scope, target, "inheritance", bline, ""))
                self._cs_scope(at + 1, close, nested, name, path)
            start = cursor

    def _mark(self, start, end, ref):
        first = bisect.bisect_right(self.starts, start) - 1
        last = bisect.bisect_right(self.starts, end) - 1
        self.owners[first:last + 1] = [ref] * (last - first + 1)
        # 한 물리적 줄에 별도 선언이 붙어 있으면 어느 선언을 고쳤는지 행 단위로 결정할 수 없다.
        if self.text[self.starts[first]:start].strip():
            self.owners[first] = None
        stop = self.starts[last + 1] if last + 1 < len(self.starts) else len(self.text)
        if self.text[end + 1:stop].strip().strip(";").strip():
            self.owners[last] = None

    def _scope(self, start, end, scope, owner, path):
        cursor = start
        while (delimiter := DELIM.search(self.text, cursor, end)):
            at = delimiter.start()
            raw = self.text[start:at]
            head = raw.strip()
            location = at - len(raw.lstrip())
            if delimiter[0] == ";":
                imported = re.fullmatch(r"using\s+namespace\s+(" + QUALIFIED + r")", head)
                if imported:
                    self.imports[scope].add(imported[1])
                alias = re.fullmatch(r"(?:.*?\b(?:public|protected|private)\s*:\s*)?using\s+(" + NAME +
                                     r")\s*=\s*([^();{}]+)", head, re.S)
                if alias:
                    self.aliases["::".join((*scope, alias[1]))] = (scope, re.findall(QUALIFIED, alias[2]))
                cursor = start = at + 1
                continue
            if delimiter[0] != "{" or at not in self.pairs:
                cursor = start = at + 1
                continue
            close = self.pairs[at]
            cursor = close + 1
            ns = NAMESPACE.search(head)
            cls = CLASS.search(head)
            if ns:
                name = ns[1] or "(anonymous@" + path + ")"
                self._scope(at + 1, close, scope + tuple(name.split("::")), None, path)
            elif cls and not re.search(r"\benum\s*$", head[:cls.start()]):
                names = cls["name"].split("::")
                if cls["args"]:
                    names[-1] += re.sub(r"\s+", "", cls["args"])
                nested = (*scope, *names)
                name = "::".join(nested)
                self.classes.add(name)
                line = bisect.bisect_right(self.starts, location + cls.start("name"))
                self.declarations.append((name, cls["kind"], line))
                self.class_bodies[name, line] = (at + 1, close, nested)
                self._mark(location, close, (scope, "::".join(names)))
                for target, position in _bases(cls["bases"] or ""):
                    line = bisect.bisect_right(self.starts, location + cls.start("bases") + position)
                    self.relations.append(Reference(name, scope, target, "inheritance", line, ""))
                self._scope(at + 1, close, nested, name, path)
            elif not owner and (method := METHOD.search(head)):
                # 생성자의 Base{...}, _Field{...} 초기화 다음에 실제 함수 본문이 온다.
                if re.search(r"(?::(?!:)|,)\s*[\w:<>]+\s*$", head):
                    continue
                prefix = head[:method.start()]
                if "=" not in prefix and prefix.count("(") == prefix.count(")"):
                    self._mark(at - len(raw.lstrip()), close, (scope, method[1]))
                    first = bisect.bisect_right(self.starts, location) - 1
                    last = bisect.bisect_right(self.starts, close)
                    function = method[0].rsplit("(", 1)[0].strip()
                    self.function_lines[first:last] = [function] * (last - first)
            elif owner and _member(head):
                # 멤버의 중괄호 초기화. 다음 세미콜론에서 타입을 읽는다.
                continue
            start = cursor

    def resolve(self, scope, name, known):
        for i in range(len(scope), -1, -1):
            prefix = scope[:i]
            candidate = "::".join((*prefix, name))
            if candidate in known:
                return candidate
            imports = {ns + "::" + name for ns in self.imports.get(prefix, ())} & known
            if len(imports) == 1:
                return imports.pop()
        return None

    def owner(self, line, text, known):
        if line is None or not 1 <= line <= len(self.lines) or self.lines[line - 1] != text:
            return None
        ref = self.owners[line - 1]
        return self.resolve(*ref, known) if ref else None


_NAME = NAME
_ACCESS = re.compile(r"(public|private|protected)\s*:(?!:)")
_DECL_MACRO = re.compile(r"(?:NO_COPY|DECLARE_INSTANCE)\s*\([^()]*\)\s*;?")
_NON_MEMBER = re.compile(r"\b(?:using|friend|typedef|static_assert|concept)\b")
_NESTED = re.compile(r"\b(?:enum|class|struct|union)\b")
_TEMPLATE = re.compile(r"\btemplate\s*" + ANGLE)
_TEMPLATE_ARGS = re.compile(ANGLE)
_FUNCTION_NAME = re.compile(r"(\boperator\s*(?:\(\s*\)|\[\s*\]|[!%&*+/<=>^|~-]+|"
                            r"[\w:]+(?:<[^;()]*>)?[\s*&]*)|~?" + _NAME + r")\s*$")
_NON_FUNCTION = {"decltype", "noexcept", "requires", "alignas", "ALIGNAS", "explicit", "sizeof", "typeid"}
_FIELD_NAME = re.compile(r"(" + _NAME + r")\s*(?:\[[^\]]*\]\s*)*(?::(?!:)[^;]+)?$")
_POINTER_NAME = re.compile(r"\(\s*[*&]+\s*(" + _NAME + r")\s*\)\s*\(")
_CONTENT = re.compile(r"\S")
_DECL_MARK = re.compile(r"[;({\[]")
_FUNCTION_MARK = re.compile(r"[<=({\[]")
_FIELD_MARK = re.compile(r"[<({\[,=]")
_TYPE_PART = re.compile(r"\[\[|\b(?:alignas|ALIGNAS|decltype|sizeof|alignof)\s*\(|[([]|" + QUALIFIED)
_SPECIAL = re.compile(r'R"(?P<tag>[^\s()\\]{0,16})\(.*?\)(?P=tag)"|"(?:\\.|[^"\\])*"|'
                      r"'(?:\\.|[^'\\])*'|(?:\s+|//[^\n]*|/\*.*?\*/)+", re.S)


def _compact(text):
    """줄 간 공백과 주석을 접되, 기본 인수의 문자열은 원문대로 둔다."""
    def replace(m):
        s = m[0]
        return s if s.startswith(('"', "'", 'R"')) else " "
    return _SPECIAL.sub(replace, text).strip()


class Source(_SourceScopes):
    """공통 C++ 분석기가 확인한 클래스 본문의 바로 아래 선언만 읽는다."""

    def __init__(self, path, lines, *, member_details=False, relationships=True):
        super().__init__(path, lines)
        self.details = {}
        # 클래스 안에서 정의한 멤버 함수 본문: (클래스, 함수 이름, 시작, 끝). 함수가 쓰는 멤버 변수를 찾는 데 쓴다.
        self.bodies = []
        self._include_details = member_details
        if not self.declarations or not (member_details or relationships):
            return
        # 어휘 분석용 문자열과 열 위치를 맞추면서 주석·문자열을 포함한 표시용 원본을 보관한다.
        original = "\n".join(raw if len(raw) == len(clean) else clean
                             for raw, clean in zip(lines, self.text.split("\n")))
        pairs = dict(self.pairs)
        stacks = {"(": [], "[": []}
        for m in re.finditer(r"[()\[\]]", self.text):
            ch = m[0]
            if ch in stacks:
                stacks[ch].append(m.start())
            else:
                stack = stacks["(" if ch == ")" else "["]
                if stack:
                    pairs[stack.pop()] = m.start()
        for name, kind, line in self.declarations:
            begin, end, scope = self.class_bodies[name, line]
            if self.is_csharp:
                self.details[name, line] = self._cs_members(begin, end, scope, kind, original, pairs)
            else:
                self.details[name, line] = self._members(begin, end, scope, kind, original, pairs)

    def _cs_members(self, begin, end, scope, kind, original, pairs):
        detail = {"fields": [], "methods": []}
        owner = "::".join(scope)
        start = begin
        while start < end:
            token = _CONTENT.search(self.text, start, end)
            if not token:
                break
            start = token.start()
            # C# 특성([STAThread], [DllImport(...)]) 건너뛰기
            while start < end and self.text[start] == "[":
                start = pairs.get(start, start) + 1
                nxt = _CONTENT.search(self.text, start, end)
                if not nxt:
                    return detail
                start = nxt.start()
            cursor = start
            while (m := _DECL_MARK.search(self.text, cursor, end)):
                pos = m.start()
                if m[0] in "([":
                    cursor = pairs.get(pos, pos) + 1
                    continue
                head = self.text[start:pos]
                close = pairs.get(pos, pos)
                if _CS_SKIP_MEMBER.match(head):
                    start = close + 1
                    break
                access_m = _CS_ACCESS_RE.search(head)
                access = access_m[1] if access_m else ("public" if kind == "interface" else "private")
                # 메서드·생성자 판별: '=' / '=>' 앞에 '('가 있고 'event'·'delegate'가 아님
                eq_idx = head.find("=")
                paren_idx = head.find("(")
                is_method = (paren_idx >= 0 and (eq_idx < 0 or paren_idx < eq_idx)
                             and not re.search(r"\b(?:event|delegate)\b", head[:paren_idx]))
                if is_method:
                    p_abs = start + paren_idx
                    p_close = pairs.get(p_abs, p_abs)
                    before_p = self.text[start:p_abs]
                    nm = re.search(r"(~?" + _NAME + r")\s*(?:<[^<>]*>)?\s*$", before_p)
                    if nm and nm[1] not in _CS_BUILTIN:
                        mname = nm[1]
                        name_at = start + nm.start(1)
                        arrow = self.text.find("=>", p_close, pos)
                        sig_end = arrow if arrow >= 0 else pos
                        self._add(detail["methods"], mname, name_at, access, original[start:sig_end])
                        body_start = arrow + 2 if arrow >= 0 else (pos + 1 if m[0] == "{" else -1)
                        body_end = pos if arrow >= 0 else (close if m[0] == "{" else -1)
                        if body_start >= 0 and body_end > body_start:
                            self.bodies.append((owner, mname, body_start, body_end))
                            first = bisect.bisect_right(self.starts, start) - 1
                            last = bisect.bisect_right(self.starts, close)
                            self.function_lines[first:last] = [f"{owner}::{mname}"] * (last - first)
                    start = close + 1
                    break
                # 필드·이벤트·속성 처리
                is_prop_block = (m[0] == "{" and eq_idx < 0)
                if m[0] == "{" and not is_prop_block:
                    cursor = close + 1
                    continue
                decl_end = start + eq_idx if eq_idx >= 0 else pos
                decl_text = self.text[start:decl_end].rstrip()
                fm = re.search(r"(" + _NAME + r")\s*$", decl_text)
                if fm and fm[1] not in _CS_BUILTIN:
                    fname = fm[1]
                    name_at = start + fm.start(1)
                    type_part = _CS_MOD_STRIP.sub(" ", decl_text[:fm.start(1)])
                    sig_text = original[start:decl_end] + (" { ... }" if is_prop_block else "")
                    self._add(detail["fields"], fname, name_at, access, sig_text)
                    fline = bisect.bisect_right(self.starts, name_at)
                    for tm in _CS_TYPE_TOKEN.finditer(type_part):
                        tok = tm[1].replace(".", "::")
                        if tok.lower() not in _CS_BUILTIN:
                            self.relations.append(Reference(owner, scope, tok, "member", fline, fname))
                    if is_prop_block and close > pos + 1:
                        self.bodies.append((owner, fname, pos + 1, close))
                start = close + 1
                break
            else:
                break
        return detail

    def _members(self, begin, end, scope, kind, original, pairs):
        detail = {"fields": [], "methods": []}
        access = "public" if kind == "struct" else "private"
        start = begin
        while start < end:
            token = _CONTENT.search(self.text, start, end)
            if not token:
                break
            start = token.start()
            access_label = _ACCESS.match(self.text, start, end)
            if access_label:
                access, start = access_label[1], access_label.end()
                continue
            macro = _DECL_MACRO.match(self.text, start, end)
            if macro:
                # 매크로 확장으로 생성되는 선언은 소스의 직접 선언 목록에서 제외한다.
                start = macro.end()
                continue
            cursor = start
            while (m := _DECL_MARK.search(self.text, cursor, end)):
                pos = m.start()
                if m[0] in "([":
                    cursor = pairs.get(pos, pos) + 1
                    continue
                head = self.text[start:pos]
                declaration = _TEMPLATE.sub(lambda t: " " * len(t[0]), head)
                skip = _NON_MEMBER.search(declaration) or _NESTED.match(declaration.lstrip())
                close = pairs.get(pos, pos)
                method = None if skip else self._function(start, pos, pairs)
                if method:
                    name, name_at, params_end = method
                    colon = re.search(r"(?<!:):(?!:)", self.text[params_end:pos])
                    if colon and m[0] == "{" and re.search(r"[\w>]\s*$", head):
                        # 생성자의 멤버{값} 다음의 실제 함수 본문까지 건너뛴다.
                        cursor = close + 1
                        continue
                    stop = params_end + colon.start() if colon else pos
                    self._add(detail["methods"], name, name_at, access, original[start:stop])
                    if m[0] == "{":
                        # 생성자 초기화 목록부터 본문 끝까지. 초기화한 멤버도 그 함수가 쓰는 변수로 본다.
                        self.bodies.append(("::".join(scope), name, params_end, close))
                elif not skip:
                    if m[0] == "{":
                        cursor = close + 1  # 필드 초기화 안의 지역 변수·람다 본문은 목록에서 제외한다.
                        continue
                    self._fields(detail["fields"], start, pos, scope, access, original, pairs)
                start = close + 1
                break
            else:
                break
        return detail

    def _function(self, start, end, pairs):
        cursor = start
        while (m := _FUNCTION_MARK.search(self.text, cursor, end)):
            at = m.start()
            cursor = at + 1
            if m[0] == "<":
                args = _TEMPLATE_ARGS.match(self.text, at, end)
                if args:
                    cursor = args.end()
            elif m[0] in "[{":
                cursor = pairs.get(at, at) + 1
            elif m[0] == "=" and not re.search(r"\boperator\s*[!<>=+\-*/%&^|]*$", self.text[start:at]):
                return None
            elif m[0] == "(":
                close = pairs.get(at)
                if close is None or close > end:
                    return None
                cursor = close + 1
                match = _FUNCTION_NAME.search(self.text[start:at])
                if not match or match[1].strip() in _NON_FUNCTION or match[1] == "operator":
                    continue
                if self.text[at + 1:close].lstrip().startswith(("*", "&")):
                    return None  # 포인터 선언 Result (*name)(Args)
                name = " ".join(match[1].split())
                return name, start + match.start(1), cursor
        return None

    def _fields(self, result, start, end, scope, access, original, pairs):
        # 같은 선언의 a,b도 별도 멤버로 보존한다. 템플릿, 배열 및 초기화 식 안 쉼표는 제외한다.
        part = cursor = start
        init = None
        entries = []
        while (m := _FIELD_MARK.search(self.text, cursor, end)):
            pos = m.start()
            cursor = pos + 1
            if m[0] == "<":
                arg = _TEMPLATE_ARGS.match(self.text, pos, end)
                if arg:
                    cursor = arg.end()
            elif m[0] in "({[":
                if m[0] == "{" and init is None:
                    init = pos
                cursor = pairs.get(pos, pos) + 1
            elif m[0] == "=" and init is None:
                init = pos
            elif m[0] == ",":
                entries.append((part, init if init is not None else pos))
                part, init = cursor, None
        entries.append((part, init if init is not None else end))
        prefix = ""
        type_names = []
        owner = "::".join(scope)
        for i, (first, last) in enumerate(entries):
            decl = self.text[first:last]
            pointer = _POINTER_NAME.search(decl)
            match = pointer or _FIELD_NAME.search(decl)
            if not match:
                if i == 0:
                    break  # 첫 선언에서 공통 타입을 판별할 수 없다.
                continue
            if i == 0:
                # 포인터·배열은 개별 선언자에 붙는다. 두 번째 변수 이름이나 초기화식은 타입이 아니다.
                type_text = decl[:match.start()]
                if not type_text.strip():
                    break
                pointer_suffix = re.search(r"(?:[*&]\s*(?:(?:const|volatile)\b\s*)*)+\s*$", type_text)
                type_end = pointer_suffix.start() if pointer_suffix else len(type_text)
                prefix = original[first:first + type_end].rstrip() + " "
                type_names = self._type_names(first, first + type_end, pairs)
            name_at = first + match.start(1)
            self._add(result, match[1], name_at, access,
                      (prefix if i else "") + original[first:last])
            if not pointer:
                line = bisect.bisect_right(self.starts, name_at)
                for token in type_names:
                    self.relations.append(Reference(owner, scope, token, "member", line, match[1]))

    def _type_names(self, first, end, pairs):
        names = []
        while (token := _TYPE_PART.search(self.text, first, end)):
            first = token.end()
            if token[0].endswith("(") or token[0] == "[[":
                if token[0] == "(":
                    return []  # 함수 타입의 반환형·매개변수는 보유하는 객체 타입으로 보지 않는다.
                start = token.start() if token[0] == "[[" else first - 1
                first = pairs.get(start, end) + 1
            elif token[0] == "[":
                first = pairs.get(token.start(), end) + 1
            else:
                names.append(token[0])
        return names

    def _add(self, members, name, position, access, signature):
        if not self._include_details:
            return
        members.append({"name": name, "access": access, "signature": _compact(signature),
                        "line": bisect.bisect_right(self.starts, position)})


def parseable(path):
    return os.path.splitext(path)[1].lower() in SOURCES


def make_source(path, lines, *, member_details=False, relationships=True):
    """확장자에 맞는 구조 분석기를 고른다. 모두 같은 속성(declarations·relations·owners 등)을 채운다."""
    if os.path.splitext(path)[1].lower() in cv_lang.EXTENSIONS:
        return cv_lang.LangSource(path, lines, member_details=member_details, relationships=relationships)
    return Source(path, lines, member_details=member_details, relationships=relationships)


class Graph:
    def __init__(self):
        self.known = set()
        self.kinds = {}
        self.relationship_sources = []
        self.edits = []
        self.includes = set()

    def source(self, path, lines, relationships=True):
        src = make_source(path, lines, relationships=relationships)
        self.known.update(src.classes)
        # 관계를 읽는 쪽(현재·변경 후 소스)의 선언 종류를 우선한다. 그 밖의 소스는 비어 있을 때만 채운다.
        for name, kind, _ in src.declarations:
            if relationships:
                self.kinds[name] = kind
            else:
                self.kinds.setdefault(name, kind)
        self.includes.update((path, include) for include in src.includes)
        if relationships:
            self.relationship_sources.append(src)
        return src

    def result(self):
        nodes = {}
        def append(name, path, index=None, row=None, notice=None):
            key = "class:" + name if name else "file:" + path
            node = nodes.setdefault(key, {"id": key, "label": name or path, "kind": "class" if name else "file",
                                          "files": {}})
            if name:
                node["declKind"] = self.kinds.get(name, "class")  # 화면이 구조체를 상속 트리 밖으로 뺀다.
            file = node["files"].setdefault(path, {"path": path, "rows": [], "changes": []})
            if row is not None:
                file["rows"].append(index)
                file["changes"].append(row)
            if notice:
                file["notice"] = notice

        for path, diff, assignments in self.edits:
            edited = False
            for index, row in enumerate(diff["rows"]):
                if row["t"] not in EDIT:
                    continue
                edited = True
                sides = ("r",) if row["t"] == "add" else ("l", "r")
                owners = set()
                row = dict(row)
                for side, (src, line, text) in zip(sides, assignments.get(index, ())):
                    owner = src.owner(line, text, self.known)
                    owners.add(owner)
                    if owner and src.function_lines[line - 1]:
                        row[side + "f"] = src.function_lines[line - 1]
                for owner in owners or {None}:
                    append(owner, path, index, row)
            if not edited and not diff.get("baseline"):
                append(None, path, notice=diff.get("notice") or "표시할 변경 줄이 없습니다.")
        edges = set()
        for src in self.relationship_sources:
            for ref in src.relations:
                source = "class:" + ref.owner
                if source not in nodes:
                    continue
                target = "class:" + (src.resolve(ref.scope, ref.token, self.known) or "")
                if target in nodes and target != source:
                    edges.add((source, target, "상속" if ref.kind == "inheritance" else "멤버"))
        for node in nodes.values():
            node["files"] = list(node["files"].values())
        return {"nodes": sorted(nodes.values(), key=lambda n: (n["kind"], n["label"])),
                "edges": [{"from": a, "to": b, "label": c} for a, b, c in sorted(edges)]}


def _companions(graph, paths, available, read, relationships):
    # 구현만 바뀐 클래스도 같은 위치 또는 Public/Private 형제 폴더의 짝 헤더로 확인한다.
    wanted = set()
    for path in paths:
        stem, ext = os.path.splitext(path)
        if ext.lower() not in CPP:
            continue
        wanted.add(stem.casefold())
        directory, name = os.path.split(stem)
        parent, section = os.path.split(directory)
        if section.casefold() in {"private", "public", "default"}:
            for sibling in ("Public", "Private", "Default"):
                wanted.add(os.path.join(parent, sibling, name).replace("\\", "/").casefold())
    headers = {p.casefold(): p for p in available if os.path.splitext(p)[1].lower() in HEADERS}
    selected = set()
    for source, include in graph.includes:
        local = os.path.normpath(os.path.join(os.path.dirname(source), include)).replace("\\", "/").casefold()
        if local in headers:
            selected.add(headers[local])
        else:
            matches = [p for key, p in headers.items()
                       if key == include.casefold() or key.endswith("/" + include.casefold())]
            if len(matches) == 1:
                selected.add(matches[0])
    to_read = []
    for path in headers.values():
        stem, ext = os.path.splitext(path)
        if path not in paths and (stem.casefold() in wanted or path in selected):
            to_read.append(path)
    if callable(read):
        for path in to_read:
            graph.source(path, _file_lines(read(path)), relationships)
    else:
        fetched = read[0](to_read)
        for path in to_read:
            graph.source(path, _file_lines(fetched.get(path)), relationships)


def git_graph(root, node, inside):
    graph = Graph()
    files = cv_git.node_files(root, node)
    if not files or all(status == "B" for _, status in files):
        return graph.result()
    live = node == cv_git.WORKTREE_ID
    before, sha = cv_git.diff_revisions(root, node)
    if live:
        for path, _ in files:
            inside(path)
        read = lambda path: cv_git._read_file(root, inside(path))
    else:
        read = (lambda paths: cv_git._batch_show(root, sha, paths),)
    available = cv_git.worktree_files(root) if live else dict(cv_git.commit_blobs(root, [sha]).get(sha, []))
    for path, status, diff, left, right in cv_git.batch_diffs_with_sources(root, node, files, before=before, after=sha):
        refs = defaultdict(list)
        if os.path.splitext(path)[1].lower() in SOURCES and not diff["binary"]:
            old = graph.source(path, _file_lines(left), relationships=status == "D")
            new = graph.source(path, _file_lines(right))
            for i, row in enumerate(diff["rows"]):
                if row["t"] in ("mod", "del"):
                    refs[i].append((old, row["l"], row["lt"]))
                if row["t"] in ("mod", "add"):
                    refs[i].append((new, row["r"], row["rt"]))
        graph.edits.append((path, diff, refs))
    _companions(graph, {p for p, _ in files}, available, read, True)
    return graph.result()


def _unique_location(lines, block):
    if not block or not any(re.search(r"[A-Za-z_]\w*", line) for line in block):
        return None
    pos = None
    for i, line in enumerate(lines):
        if line == block[0] and lines[i:i + len(block)] == block:
            if pos is not None:
                return None
            pos = i
    return pos


def ai_graph(root, index, node, inside):
    ai = cv_nodes.AiNodes(index)
    group = ai._group(root, node)
    if group is None:
        return None
    graph, cache = Graph(), cv_nodes.FileCache()
    by_file = defaultdict(list)
    for record in group["records"]:
        rel = cv_nodes._rel(root, record["path"])
        inside(rel)
        by_file[rel].append(record)
    available = cv_git.worktree_files(root) if cv_git.has_repo(root) else ()
    for path, records in by_file.items():
        view, info = ai._file_view(root, group, path, cache)
        diff = dict(info, **view.result())
        assignments = defaultdict(list)
        graph.edits.append((path, diff, assignments))
        if os.path.splitext(path)[1].lower() not in SOURCES:
            continue
        current = cache.get(records[0]["path"]).lines or []
        now = graph.source(path, current, False)
        metas = iter(diff["hunks"])
        for record in records:
            for hunk in cv_diff.from_json_hunks(record["hunks"]):
                meta = next(metas)
                side = hunk["lines"]
                left = [text for tag, text in side if tag != "+"]
                right = [text for tag, text in side if tag != "-"]
                if record["kind"] in ("add", "create", "delete"):
                    old, new, pos = graph.source(path, left), graph.source(path, right), 0
                else:
                    pos = _unique_location(current, right)
                    if pos is None:
                        continue
                    new = now
                    old = graph.source(path, current[:pos] + left + current[pos + len(right):], False)
                # 기존 DiffView가 같은 방식으로 좌우 줄을 짝짓는다. 기록에 줄 번호가 없어도
                # 덩어리 안에서의 행 위치는 알 수 있다. 실제 diff의 행 번호만 노드에 저장한다.
                local = cv_diff.DiffView(path)
                local.add_hunks([dict(hunk, os=1 if left else 0, ns=1 if right else 0)], leading_gap=False)
                offset = meta["row"] - local.hunks[0]["row"]
                for i, row in enumerate(local.rows):
                    if row["t"] in ("mod", "del"):
                        assignments[offset + i].append((old, pos + row["l"], row["lt"]))
                    if row["t"] in ("mod", "add"):
                        assignments[offset + i].append((new, pos + row["r"], row["rt"]))
    _companions(graph, by_file, available, lambda p: cv_git._read_file(root, inside(p)), False)
    return graph.result()
