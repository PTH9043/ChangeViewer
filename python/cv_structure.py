"""작업 폴더의 소스(C/C++/C#·Python·JS/TS·Java·Go·Rust) 정의·관계를 원문 줄과 연결한다."""
import hashlib
import os
import re
import threading
from collections import defaultdict
from functools import lru_cache

import cv_classgraph
import cv_diff
import cv_git


def source_hash(data):
    return hashlib.blake2b(data, digest_size=16).hexdigest()


@lru_cache(maxsize=8)
def revision_graph(root, sha):
    """커밋 당시의 상속·멤버 선언. 현재 작업 파일을 역사적인 선언으로 표시하지 않는다."""
    paths = [(path, oid) for path, oid in cv_git.commit_blobs(root, [sha]).get(sha, [])
             if _production(path)][:MAX_FILES]
    blobs = cv_git._cat_batch(root, list(dict.fromkeys(oid for _, oid in paths))) if paths else {}
    files = {}
    for path, oid in paths:
        if oid not in blobs:
            continue
        data = blobs[oid][2]
        text, binary = cv_diff.decode(data)
        if not binary:
            files[path] = (source_hash(data), cv_classgraph.make_source(path, cv_diff.split_lines(text), member_details=True))
    return _assemble(files, sha)


# 구조 분석에서 빼는 폴더(의존성·생성물·가상 환경). 어느 언어 프로젝트든 같은 규칙을 쓴다.
EXCLUDED_DIRS = {"bin", "obj", "build", "builds", "out", "dist", "target", "generated", "thirdparty", "third_party",
                 "third-party", "vendor", "vendors", "external", "extern", ".vs", ".vscode", ".idea", "node_modules",
                 "bower_components", "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache",
                 "site-packages", ".git", ".next", ".nuxt", "coverage", ".gradle", "_deps",
                 "cmake-build-debug", "cmake-build-release", "pods", "migrations"}
GENERATED_SUFFIXES = (".pb.h", ".pb.cc", ".generated.h", ".generated.cpp", ".gen.cpp", ".g.cs", ".g.i.cs",
                      ".assemblyattributes.cs", ".assemblyinfo.cs", ".designer.cs.bak", ".min.js", ".bundle.js",
                      ".d.ts", "_pb2.py", "_pb2_grpc.py", ".pb.go")
# 아주 큰 저장소에서도 화면이 멈추지 않게 전체 구조에 넣는 파일 수와 크기의 상한.
MAX_FILES = int(os.environ.get("CV_STRUCTURE_MAX_FILES", "3000"))
MAX_BYTES = 768 * 1024


def _production(path):
    """전체 구조에 넣을 소스인지. 지원 언어 확장자이면서 의존성·생성물 폴더 밖인 파일."""
    parts = path.replace("\\", "/").lower().split("/")
    if EXCLUDED_DIRS.intersection(parts[:-1]) or any(p.startswith(".") and p not in (".", "..") for p in parts[:-1]):
        return False
    name = parts[-1]
    return cv_classgraph.parseable(name) and not name.endswith(GENERATED_SUFFIXES)


class StructureIndex:
    """프로젝트 하나의 마지막 그래프. 같은 내용의 소스는 다시 파싱하지 않는다."""

    def __init__(self):
        self.files = {}       # path → (stat_stamp, digest, parsed)
        self.result = None
        self.lock = threading.Lock()
        self._prod_paths = None
        self._dir_stamp = None
        self._watched_dirs = ()

    @staticmethod
    def _stamp_dirs(root, dirs):
        items = []
        gdir = cv_git._git_dir(root)
        if gdir:
            idx_path = os.path.join(gdir, "index")
            try:
                st = os.stat(idx_path)
                items.append(("__index__", st.st_mtime_ns, st.st_size))
            except OSError:
                items.append(("__index__", None, None))
        for d in dirs:
            full = os.path.join(root, d) if d else root
            try:
                items.append((d, os.stat(full).st_mtime_ns))
            except OSError:
                items.append((d, None))
        return tuple(items)

    def _production_paths(self, root):
        if self._prod_paths is not None and self._watched_dirs:
            cur = self._stamp_dirs(root, self._watched_dirs)
            if cur == self._dir_stamp:
                return self._prod_paths
        real_root = os.path.normcase(os.path.realpath(root))
        paths = []
        dirs = {""}
        for path in sorted(cv_git.worktree_files(root)):
            if not _production(path):
                continue
            full = os.path.join(root, path)
            real = os.path.normcase(os.path.realpath(full))
            expected = os.path.normcase(os.path.join(real_root, os.path.normpath(path)))
            if real != expected:  # 소스 디렉터리 안에서 외부·생성물로 연결한 파일도 제외한다.
                continue
            try:
                if os.path.getsize(full) > MAX_BYTES:
                    continue
            except OSError:
                continue
            paths.append(path)
            if len(paths) >= MAX_FILES:
                break
            parent = os.path.dirname(path).replace("\\", "/")
            if parent:
                dirs.add(parent)
        self._watched_dirs = tuple(sorted(dirs))
        self._dir_stamp = self._stamp_dirs(root, self._watched_dirs)
        self._prod_paths = paths
        return paths

    def graph(self, root):
        with self.lock:
            files = {}
            assembled_input = {}
            signature = hashlib.sha256()
            for path in self._production_paths(root):
                full = os.path.join(root, path)
                try:
                    st = os.stat(full)
                    stamp = (st.st_mtime_ns, st.st_size)
                except OSError:
                    continue
                cached = self.files.get(path)
                if cached is not None and cached[0] == stamp:
                    _, digest, parsed = cached
                else:
                    data = cv_git._read_file(root, path)
                    if data is None:
                        continue
                    digest = source_hash(data)
                    if cached is not None and cached[1] == digest:
                        parsed = cached[2]
                    else:
                        text, binary = cv_diff.decode(data)
                        parsed = None if binary else cv_classgraph.make_source(path, cv_diff.split_lines(text), member_details=True)
                    cached = (stamp, digest, parsed)
                files[path] = cached
                assembled_input[path] = (digest, parsed)
                signature.update(path.encode("utf-8") + b"\0" + digest.encode("ascii") + b"\0")
            key = signature.hexdigest()
            if self.result is None or self.result["signature"] != key:
                self.result = _assemble(assembled_input, key, dependencies=True)
            self.files = files
            return self.result


def _assemble(files, signature, dependencies=False):
    definitions, aliases = defaultdict(list), defaultdict(list)
    for path, (digest, src) in files.items():
        if src is None:
            continue
        group = path.split("/")[0] if "/" in path else "App"
        for name, kind, line in src.declarations:
            members = {key: [dict(item, path=path, sourceHash=digest) for item in entries]
                       for key, entries in src.details[name, line].items()}
            definitions[name].append({"label": name, "kind": kind, "group": group,
                                      "path": path, "line": line, "sourceHash": digest,
                                      "_partial": (name, line) in getattr(src, "partials", ()), **members})
        for name, alias in src.aliases.items():
            aliases[name].append((src, *alias))
    # C# partial class(예: Form1.cs + Form1.Designer.cs)를 하나의 논리 클래스로 병합한다.
    for name, decls in list(definitions.items()):
        if len(decls) > 1 and all(d.get("_partial") for d in decls):
            ordered = sorted(decls, key=lambda d: (".designer." in d["path"].lower(), d["path"], d["line"]))
            primary = dict(ordered[0])
            primary["fields"] = [item for d in ordered for item in d.get("fields", ())]
            primary["methods"] = [item for d in ordered for item in d.get("methods", ())]
            definitions[name] = [primary]
    nodes = []
    for name, decls in sorted(definitions.items()):
        for decl in decls:
            decl.pop("_partial", None)
            suffix = "@" + decl["path"] + "#" + str(decl["line"]) if len(decls) > 1 else ""
            decl["id"] = "class:" + name + suffix
            nodes.append(decl)

    known = set(definitions) | aliases.keys()

    def targets(src, scope, token, kind, visited):
        symbol = src.resolve(scope, token, known)
        if not symbol or symbol in visited:
            return
        if symbol in definitions:
            if len(definitions[symbol]) == 1:
                yield definitions[symbol][0]["id"]
            return
        choices = aliases[symbol]
        if len(choices) == 1:
            alias_source, alias_scope, tokens = choices[0]
            # 기본 클래스 별칭은 템플릿 바깥의 실제 기본 타입만 가리킨다.
            for item in (tokens[:1] if kind == "inheritance" else tokens):
                yield from targets(alias_source, alias_scope, item, kind, visited | {symbol})

    edges = {}
    for path, (digest, src) in files.items():
        if src is None:
            continue
        for ref in src.relations:
            owner = [d for d in definitions[ref.owner] if d["path"] == path] or (
                definitions[ref.owner] if len(definitions[ref.owner]) == 1 else []
            )
            if len(owner) != 1:
                continue
            for target in targets(src, ref.scope, ref.token, ref.kind, set()):
                key = (owner[0]["id"], target, ref.kind, path, ref.line, ref.member)
                edges[key] = {"from": key[0], "to": target, "kind": ref.kind,
                              "label": "상속" if ref.kind == "inheritance" else "멤버", "member": ref.member,
                              "path": path, "line": ref.line, "sourceHash": digest}
    edges = [edges[key] for key in sorted(edges)]
    _annotate_members(files, definitions, targets, edges)
    return {"nodes": nodes, "edges": edges, "signature": signature,
            "dependencies": _dependencies(files, definitions, targets, edges) if dependencies else None}


# 종속 관계 종류. 같은 두 클래스 사이에도 종류별 근거를 따로 남긴다(화면 필터가 약한 종류만 골라도 근거가 남는다).
DEPENDENCY_KINDS = ("inheritance", "own", "ref", "signature", "use")
EVIDENCE_LIMIT = 6
_WEAK_MEMBER = re.compile(r"\b(?:WKPTR|weak_ptr)\b|[*&]")
# 멤버 접근(a.B, a->B)과 다른 이름의 일부는 클래스 이름으로 보지 않는다.
_TYPE_TOKEN = re.compile(r"(?<![\w.:])(?<!->)(?:::)?(" + cv_classgraph.QUALIFIED + r")")


def _dependencies(files, definitions, targets, edges):
    """클래스 사이의 종속 관계를 종류별 근거 줄과 함께 모은다.

    - inheritance: 기반 클래스(상속 간선 재사용)
    - own / ref: 멤버 변수 타입(기존 멤버 관계 재사용). WKPTR·포인터·참조 멤버는 ref, 그 밖은 own
    - signature: 클래스 안에 선언한 함수의 매개변수·반환 타입
    - use: .cpp 등 클래스 밖에서 정의한 멤버 함수(Class::Func) 본문에서 이름을 쓴 곳
    """
    found = defaultdict(lambda: defaultdict(list))
    hashes = {path: digest for path, (digest, _) in files.items()}

    def owner_id(name, path):
        decl = _owner_decl(definitions, name, path)
        return decl["id"] if decl else None

    def add(source, target, kind, path, line, text):
        if not source or source == target:
            return
        items = found[source, target][kind]
        if len(items) < EVIDENCE_LIMIT and not any(e["path"] == path and e["line"] == line for e in items):
            items.append({"path": path, "line": line, "sourceHash": hashes.get(path, ""),
                          "text": " ".join(text.split())[:160]})

    def resolve(src, scope, token):
        return _resolve_type(targets, src, scope, token)

    def line_text(src, line):
        return src.lines[line - 1] if 1 <= line <= len(src.lines) else ""

    for edge in edges:
        if edge["kind"] == "inheritance":
            src = files[edge["path"]][1]
            add(edge["from"], edge["to"], "inheritance", edge["path"], edge["line"], line_text(src, edge["line"]))
    for path, (digest, src) in files.items():
        if src is None:
            continue
        fields = {}
        for (name, _), detail in src.details.items():
            for field in detail["fields"]:
                fields[name, field["line"], field["name"]] = field["signature"]
        for ref in src.relations:
            if ref.kind != "member":
                continue
            signature = fields.get((ref.owner, ref.line, ref.member), "")
            kind = "ref" if _WEAK_MEMBER.search(signature) else "own"
            for target in targets(src, ref.scope, ref.token, ref.kind, set()):
                add(owner_id(ref.owner, path), target, kind, path, ref.line, line_text(src, ref.line))
        for (name, _), detail in src.details.items():
            source, scope = owner_id(name, path), tuple(name.split("::"))
            for method in detail["methods"]:
                for token in _TYPE_TOKEN.finditer(method["signature"]):
                    if token[1] == method["name"]:
                        continue
                    for target in resolve(src, scope, token[1]):
                        add(source, target, "signature", path, method["line"], line_text(src, method["line"]))
        clean = src.text.split("\n")
        known = set(definitions)
        for index, function in enumerate(src.function_lines):
            ref = src.owners[index] if function else None
            owner = src.resolve(*ref, known) if ref else None
            if not owner:
                continue
            source, scope = owner_id(owner, path), tuple(owner.split("::"))
            for token in _TYPE_TOKEN.finditer(clean[index]):
                for target in resolve(src, scope, token[1]):
                    add(source, target, "use", path, index + 1, src.lines[index])
        for owner_name, _, begin, end in getattr(src, "bodies", ()):
            source = owner_id(owner_name, path)
            if not source:
                continue
            scope = tuple(owner_name.split("::"))
            first_line = src.text.count("\n", 0, begin)
            last_line = src.text.count("\n", 0, end)
            for idx in range(first_line, min(last_line + 1, len(clean))):
                for token in _TYPE_TOKEN.finditer(clean[idx]):
                    for target in resolve(src, scope, token[1]):
                        add(source, target, "use", path, idx + 1, src.lines[idx])
    result = []
    for (source, target), kinds in sorted(found.items()):
        result.append({"from": source, "to": target,
                       "kinds": {kind: kinds[kind] for kind in DEPENDENCY_KINDS if kind in kinds}})
    return result


def _resolve_type(targets, src, scope, token):
    """Base::Run()·Base::Type처럼 클래스 이름 뒤에 멤버가 붙은 경우 앞부분으로 다시 찾는다."""
    while token:
        found = list(targets(src, scope, token, "member", set()))
        if found:
            return found
        token = token.rpartition("::")[0]
    return []


def _owner_decl(definitions, name, path):
    decls = definitions.get(name) or []
    same = [d for d in decls if d["path"] == path]
    if len(same) == 1:
        return same[0]
    return decls[0] if len(decls) == 1 else None


_THIS = re.compile(r"\bthis\s*->\s*")
# a.b, a->b, A::b의 b는 다른 객체·이름공간의 이름이라 이 클래스의 멤버 변수로 보지 않는다.
_WORD = re.compile(r"(?<![\w.])(?<!::)(?<!->)(" + cv_classgraph.NAME + r")\b")
_STRING = re.compile(r'"(?:\\.|[^"\\])*"')


def _method_key(name):
    """클래스 안 선언(operator ==)과 바깥 정의(operator==)의 이름 공백을 맞춘다."""
    return re.sub(r"\s+", "", name)


def _after_parameters(text, function):
    """바깥 정의 묶음에서 반환형·매개변수 목록을 빼고 초기화 목록과 본문만 남긴다."""
    at = text.find(function)
    start = text.find("(", at + len(function)) if at >= 0 else -1
    if start < 0:
        return text  # 본문 중간에서 다시 시작한 묶음
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "(":
            depth += 1
        elif text[i] == ")":
            depth -= 1
            if depth == 0:
                return text[i + 1:]
    return ""


def _annotate_members(files, definitions, targets, edges):
    """클래스 구조도용 멤버 연결을 선언 항목에 붙인다.

    - 함수의 uses: 그 함수 본문(클래스 안 정의, 또는 Class::Func 바깥 정의)에서 이름을 쓴 이 클래스의 멤버 변수.
      바깥 정의는 오버로드를 구분하지 않고 같은 이름의 선언 모두에 붙인다. 기반 클래스의 변수는 넣지 않는다.
    - 변수의 types: 기존 멤버 관계 간선의 대상 클래스
    - 함수의 types: 반환·매개변수 타입에 쓴 프로젝트 클래스
    """
    field_types = defaultdict(list)
    for edge in edges:
        if edge["kind"] == "member":
            found = field_types[edge["from"], edge["member"], edge["line"]]
            if edge["to"] not in found:
                found.append(edge["to"])
    uses = defaultdict(set)

    def scan(decl, method, text):
        names = {field["name"] for field in decl.get("fields", ())}
        if names:
            uses[decl["id"], _method_key(method)].update(m[1] for m in _WORD.finditer(_THIS.sub(" ", text)) if m[1] in names)

    known = set(definitions)
    for path, (_, src) in files.items():
        if src is None:
            continue
        for owner, method, begin, end in getattr(src, "bodies", ()):
            decl = _owner_decl(definitions, owner, path)
            if decl:
                scan(decl, method, src.text[begin:end])
        clean = src.text.split("\n")
        chunk, current = [], None
        for index, function in enumerate(src.function_lines + [None]):
            ref = src.owners[index] if function else None
            key = (src.resolve(*ref, known), function) if ref else None
            if key != current:
                if current and current[0]:
                    decl = _owner_decl(definitions, current[0], path)
                    if decl:
                        scan(decl, current[1].rpartition("::")[2], _after_parameters("\n".join(chunk), current[1]))
                chunk, current = [], key
            if key:
                chunk.append(clean[index])
    for decls in definitions.values():
        for decl in decls:
            src = files[decl["path"]][1]
            scope = tuple(decl["label"].split("::"))
            for field in decl.get("fields", ()):
                field["types"] = field_types.get((decl["id"], field["name"], field["line"]), [])
            for method in decl.get("methods", ()):
                method["uses"] = sorted(uses.get((decl["id"], _method_key(method["name"])), ()))
                found = []
                # 기본 인수의 문자열("Session" 등)은 타입 이름으로 보지 않는다.
                for token in _TYPE_TOKEN.finditer(_STRING.sub('""', method["signature"])):
                    if token[1] == method["name"]:
                        continue
                    for target in _resolve_type(targets, src, scope, token[1]):
                        if target != decl["id"] and target not in found:
                            found.append(target)
                method["types"] = found
