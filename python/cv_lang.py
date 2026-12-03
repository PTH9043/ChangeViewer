"""C/C++/C# 밖의 언어(Python, JavaScript/TypeScript, Java, Go, Rust) 구조 분석기.

cv_classgraph.Source와 같은 모양의 객체(LangSource)를 만들어, 변경 관계도·전체 클래스 구조·종속 관계도가
언어와 상관없이 같은 코드로 그려지게 한다.

- tree-sitter(py-tree-sitter + tree-sitter-language-pack)가 설치되어 있으면 실제 구문 트리로 읽는다.
- 없거나 문법을 불러오지 못하면 Python은 표준 라이브러리 ast/tokenize, 나머지 언어는 중괄호 기반 정규식으로
  대신 읽는다(정확도는 떨어지지만 화면은 그대로 동작한다).

LangSource가 채우는 속성(cv_structure·cv_classgraph·cv_history가 읽는다)
- lines, text(주석·문자열을 공백으로 지운 같은 줄 수의 본문), starts
- classes, declarations[(이름, 종류, 줄)], partials, details{(이름, 줄): {fields, methods}}
- relations[Reference], aliases{}, imports{}, includes(빈 집합)
- owners[줄별 (scope, 이름) 또는 None], function_lines[줄별 "클래스::함수" 또는 None], bodies[]
- resolve(scope, name, known), owner(line, text, known)
"""
import ast
import io
import os
import re
import threading
import tokenize
from collections import defaultdict

import cv_rules

EXT_LANG = {
    ".py": "python", ".pyw": "python", ".pyi": "python",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
    ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
    ".java": "java", ".go": "go", ".rs": "rust",
}
EXTENSIONS = frozenset(EXT_LANG)
LANG_LABEL = {"python": "Python", "javascript": "JavaScript", "typescript": "TypeScript", "tsx": "TypeScript",
              "java": "Java", "go": "Go", "rust": "Rust"}

_BUILTIN = {
    "int", "str", "float", "bool", "bytes", "list", "dict", "set", "tuple", "None", "Optional", "Any", "Union",
    "List", "Dict", "Set", "Tuple", "Callable", "Iterable", "Iterator", "Sequence", "Mapping", "Type", "self",
    "string", "number", "boolean", "void", "any", "unknown", "never", "null", "undefined", "object", "Array",
    "Promise", "Record", "Map", "Partial", "Readonly", "new", "this", "true", "false", "return",
    "byte", "short", "long", "double", "char", "String", "Integer", "Long", "Double", "Boolean", "Object",
    "final", "static", "public", "private", "protected", "var", "let", "const",
    "error", "rune", "uint", "uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64",
    "float32", "float64", "interface", "struct", "func", "chan", "map",
    "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "f32", "f64", "Vec", "Box", "Option",
    "Result", "Rc", "Arc", "Self", "mut", "dyn", "impl", "pub", "fn",
}
_IDENT = re.compile(r"[A-Za-z_$][\w$]*")
_KEYWORDS = {"if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try", "finally",
             "synchronized", "with", "new", "typeof", "await", "yield", "super", "constructor_call"}

# ---------------------------------------------------------------- tree-sitter (선택)

_lock = threading.Lock()
_parsers = {}
_disabled = os.environ.get("CV_NO_TREE_SITTER", "").strip() not in ("", "0")


def backend():
    """화면·로그에 보여 줄 현재 분석 방식."""
    if _disabled:
        return "fallback"
    try:
        import tree_sitter_language_pack  # noqa: F401
        return "tree-sitter"
    except Exception:
        return "fallback"


def _parser(lang):
    if _disabled:
        return None
    with _lock:
        if lang in _parsers:
            return _parsers[lang]
        try:
            from tree_sitter_language_pack import get_parser
            parser = get_parser(lang)
        except Exception:
            parser = None
        _parsers[lang] = parser
        return parser


def _compact(text, limit=220):
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _type_tokens(text):
    seen = []
    for m in _IDENT.finditer(text or ""):
        tok = m[0]
        if tok in _BUILTIN or tok in seen or not tok[0].isalpha() and tok[0] != "_":
            continue
        seen.append(tok)
    return seen


class _Decl:
    __slots__ = ("name", "kind", "line", "first", "last", "bases", "fields", "methods")

    def __init__(self, name, kind, line, first, last):
        self.name, self.kind, self.line, self.first, self.last = name, kind, line, first, last
        self.bases, self.fields, self.methods = [], [], []


class LangSource:
    """언어별 분석 결과를 cv_classgraph.Source와 같은 모양으로 담는다."""

    is_csharp = False

    def __init__(self, path, lines, *, member_details=False, relationships=True):
        self.path = path
        self.lang = EXT_LANG.get(os.path.splitext(path)[1].lower(), "javascript")
        self.lines = list(lines)
        n = len(self.lines)
        self.owners = [None] * n
        self.function_lines = [None] * n
        self.classes = set()
        self.declarations = []
        self.partials = set()
        self.details = {}
        self.relations = []
        self.aliases = {}
        self.imports = defaultdict(set)
        self.includes = set()
        self.bodies = []
        self._member_details = member_details
        self._decls = []
        self._external = []   # (type name, method name, access, signature, line, first, last)
        self._impl_bases = []  # Rust: (type name, trait, line)
        self._resolve_cache = (None, 0, {})
        source = "\n".join(self.lines)
        self.text = None
        parsed = False
        parser = _parser(self.lang)
        if parser is not None:
            try:
                self._tree_sitter(parser, source)
                parsed = True
                self.backend = "tree-sitter"
            except Exception:
                self._decls, self._external, self._impl_bases = [], [], []
        if not parsed:
            self.backend = "fallback"
            try:
                if self.lang == "python":
                    self._python_ast(source)
                else:
                    self._brace_regex(source)
            except Exception:
                self._decls, self._external, self._impl_bases = [], [], []
        if self.text is None:
            self.text = source
        self.starts = [0] + [m.end() for m in re.finditer("\n", self.text)]
        self._finish()

    # ------------------------------------------------------------ 공통 마무리

    def _finish(self):
        from cv_classgraph import Reference
        n = len(self.lines)
        by_name = {}
        for d in sorted(self._decls, key=lambda d: (d.first, -d.last)):
            self.classes.add(d.name)
            self.declarations.append((d.name, d.kind, d.line))
            by_name.setdefault(d.name, d)
            fields = [{"name": f[0], "access": f[1], "signature": f[2], "line": f[3]} for f in d.fields] \
                if self._member_details else []
            methods = [{"name": m[0], "access": m[1], "signature": m[2], "line": m[3]} for m in d.methods] \
                if self._member_details else []
            self.details[d.name, d.line] = {"fields": fields, "methods": methods}
            for token, line in d.bases:
                self.relations.append(Reference(d.name, (), token, "inheritance", line, ""))
            for fname, _, signature, line, types in d.fields:
                for token in types:
                    self.relations.append(Reference(d.name, (), token, "member", line, fname))
            for i in range(max(d.first, 1) - 1, min(d.last, n)):
                self.owners[i] = ((), d.name)
            for mname, _, _, _, first, last in d.methods:
                for i in range(max(first, 1) - 1, min(last, n)):
                    self.function_lines[i] = d.name + "::" + mname
        for tname, mname, access, signature, line, first, last in self._external:
            for i in range(max(first, 1) - 1, min(last, n)):
                self.owners[i] = ((), tname)
                self.function_lines[i] = tname + "::" + mname
            d = by_name.get(tname)
            if d is not None and self._member_details:
                self.details[d.name, d.line]["methods"].append(
                    {"name": mname, "access": access, "signature": signature, "line": line})
        for tname, trait, line in self._impl_bases:
            if tname in self.classes:
                self.relations.append(Reference(tname, (), trait, "inheritance", line, ""))

    def _last_map(self, known):
        cached_id, cached_len, mapping = self._resolve_cache
        if cached_id == id(known) and cached_len == len(known):
            return mapping
        mapping = defaultdict(list)
        for name in known:
            mapping[name.rsplit("::", 1)[-1]].append(name)
        self._resolve_cache = (id(known), len(known), mapping)
        return mapping

    def resolve(self, scope, name, known):
        if not name:
            return None
        name = name.replace(".", "::")
        for i in range(len(scope), -1, -1):
            candidate = "::".join((*scope[:i], name))
            if candidate in known:
                return candidate
        last = name.rsplit("::", 1)[-1]
        matches = self._last_map(known).get(last, ())
        if len(matches) == 1:
            return matches[0]
        local = [m for m in matches if m in self.classes]
        return local[0] if len(local) == 1 else None

    def owner(self, line, text, known):
        if line is None or not 1 <= line <= len(self.lines) or self.lines[line - 1] != text:
            return None
        ref = self.owners[line - 1]
        return self.resolve(*ref, known) if ref else None

    # ------------------------------------------------------------ tree-sitter

    def _tree_sitter(self, parser, source):
        data = source.encode("utf-8", "surrogatepass")
        tree = parser.parse(data)
        self._data = data
        clean = bytearray(data)
        lang = self.lang
        stack = [tree.root_node]
        blank = []
        while stack:
            node = stack.pop()
            t = node.type
            if "comment" in t or t in ("string", "template_string", "string_literal", "raw_string_literal",
                                       "interpreted_string_literal", "character_literal", "string_content"):
                blank.append((node.start_byte, node.end_byte))
                continue
            stack.extend(node.children)
        for a, b in blank:
            for i in range(a, b):
                if clean[i] not in (10, 13):
                    clean[i] = 32
        text = clean.decode("utf-8", "replace")
        if lang == "python":
            text = re.sub(r"\bself\.", "     ", text)
        elif lang in ("javascript", "typescript", "tsx", "java"):
            text = re.sub(r"\bthis\.", "     ", text)
        self.text = text
        self._walk(tree.root_node, None, None)

    def _t(self, node):
        return self._data[node.start_byte:node.end_byte].decode("utf-8", "replace") if node is not None else ""

    @staticmethod
    def _line(node):
        return node.start_point[0] + 1

    @staticmethod
    def _last_line(node):
        return node.end_point[0] + 1

    def _name(self, node):
        n = node.child_by_field_name("name")
        if n is None:
            for c in node.named_children:
                if c.type in ("identifier", "type_identifier", "property_identifier", "field_identifier"):
                    n = c
                    break
        return self._t(n) if n is not None else None

    def _new_decl(self, node, name, owner, kind="class"):
        qualified = owner.name + "::" + name if owner is not None else name
        line = self._line(node.child_by_field_name("name") or node)
        d = _Decl(qualified, kind, line, self._line(node), self._last_line(node))
        self._decls.append(d)
        return d

    def _signature(self, node):
        body = node.child_by_field_name("body")
        end = body.start_byte if body is not None else node.end_byte
        return _compact(self._data[node.start_byte:end].decode("utf-8", "replace"))

    def _access(self, name, node):
        lang = self.lang
        if lang == "python":
            return "private" if name.startswith("_") and not name.startswith("__") or name.startswith("__") and not name.endswith("__") else "public"
        if lang in ("javascript",):
            return "private" if name.startswith("#") else "public"
        if lang == "go":
            return "public" if name[:1].isupper() else "private"
        text = self._t(node)[:80]
        if lang == "rust":
            return "public" if text.startswith("pub") else "private"
        m = re.search(r"\b(public|private|protected)\b", text)
        return m[1] if m else ("public" if lang in ("typescript", "tsx") else "package")

    def _walk(self, node, decl, method):
        lang = self.lang
        t = node.type
        if lang == "python":
            if t == "class_definition":
                name = self._name(node)
                if name:
                    d = self._new_decl(node, name, decl)
                    sup = node.child_by_field_name("superclasses")
                    if sup is not None:
                        for c in sup.named_children:
                            if c.type in ("identifier", "attribute"):
                                d.bases.append((self._t(c), self._line(c)))
                            elif c.type == "subscript":
                                v = c.child_by_field_name("value")
                                if v is not None:
                                    d.bases.append((self._t(v), self._line(v)))
                    body = node.child_by_field_name("body")
                    if body is not None:
                        for c in body.named_children:
                            self._walk(c, d, None)
                    return
            if t == "decorated_definition":
                for c in node.named_children:
                    self._walk(c, decl, method)
                return
            if t == "function_definition":
                name = self._name(node)
                if decl is not None and method is None and name:
                    decl.methods.append((name, self._access(name, node), self._signature(node), self._line(node),
                                         self._line(node), self._last_line(node)))
                    body = node.child_by_field_name("body")
                    if body is not None:
                        self._walk(body, decl, name)
                    return
                for c in node.children:
                    self._walk(c, None if method is None and decl is None else decl, method)
                return
            if t == "assignment" and decl is not None:
                left = node.child_by_field_name("left")
                right = node.child_by_field_name("right")
                ann = node.child_by_field_name("type")
                fname = None
                if left is not None and method is None and left.type == "identifier":
                    fname = self._t(left)
                elif left is not None and method is not None and left.type == "attribute":
                    obj = left.child_by_field_name("object")
                    attr = left.child_by_field_name("attribute")
                    if obj is not None and self._t(obj) == "self" and attr is not None:
                        fname = self._t(attr)
                if fname and not any(f[0] == fname for f in decl.fields):
                    types = _type_tokens(self._t(ann)) if ann is not None else []
                    if not types and right is not None and right.type == "call":
                        fn = right.child_by_field_name("function")
                        callee = self._t(fn).rsplit(".", 1)[-1] if fn is not None else ""
                        if callee[:1].isupper():
                            types = [callee]
                    decl.fields.append((fname, self._access(fname, node), _compact(self._t(node).split("\n")[0]),
                                        self._line(node), types))
        elif lang in ("javascript", "typescript", "tsx"):
            if t in ("class_declaration", "class", "abstract_class_declaration", "interface_declaration"):
                name = self._name(node)
                if not name and t == "class" and node.parent is not None and node.parent.type == "variable_declarator":
                    name = self._name(node.parent)
                if name:
                    d = self._new_decl(node, name, decl)
                    for c in node.named_children:
                        if c.type == "class_heritage":
                            for h in c.named_children:
                                if h.type in ("extends_clause", "implements_clause"):
                                    for v in h.named_children:
                                        if v.type not in ("type_arguments",):
                                            d.bases.append((re.sub(r"<.*", "", self._t(v)), self._line(v)))
                                elif h.type in ("identifier", "member_expression"):
                                    d.bases.append((self._t(h), self._line(h)))
                        elif c.type == "extends_type_clause":
                            for v in c.named_children:
                                d.bases.append((re.sub(r"<.*", "", self._t(v)), self._line(v)))
                    body = node.child_by_field_name("body")
                    if body is not None:
                        for c in body.named_children:
                            self._walk(c, d, None)
                    return
            if decl is not None and method is None:
                if t in ("method_definition", "method_signature", "abstract_method_signature"):
                    name = self._name(node)
                    if name:
                        decl.methods.append((name, self._access(name, node), self._signature(node), self._line(node),
                                             self._line(node), self._last_line(node)))
                        body = node.child_by_field_name("body")
                        if body is not None:
                            self._walk(body, decl, name)
                    return
                if t in ("field_definition", "public_field_definition", "property_signature"):
                    name_node = node.child_by_field_name("name") or node.child_by_field_name("property")
                    name = self._t(name_node) if name_node is not None else self._name(node)
                    if name:
                        ann = node.child_by_field_name("type")
                        types = _type_tokens(self._t(ann)) if ann is not None else []
                        value = node.child_by_field_name("value")
                        if not types and value is not None and value.type == "new_expression":
                            ctor = value.child_by_field_name("constructor")
                            if ctor is not None:
                                types = [self._t(ctor)]
                        decl.fields.append((name, self._access(name, node), _compact(self._t(node)),
                                            self._line(node), types))
                    return
            if decl is not None and method is not None and t == "assignment_expression":
                left = node.child_by_field_name("left")
                right = node.child_by_field_name("right")
                if left is not None and left.type == "member_expression":
                    obj = left.child_by_field_name("object")
                    prop = left.child_by_field_name("property")
                    if obj is not None and obj.type == "this" and prop is not None:
                        fname = self._t(prop)
                        if not any(f[0] == fname for f in decl.fields):
                            types = []
                            if right is not None and right.type == "new_expression":
                                ctor = right.child_by_field_name("constructor")
                                if ctor is not None:
                                    types = [self._t(ctor)]
                            decl.fields.append((fname, self._access(fname, node), _compact(self._t(node)),
                                                self._line(node), types))
        elif lang == "java":
            if t in ("class_declaration", "interface_declaration", "enum_declaration", "record_declaration"):
                name = self._name(node)
                if name:
                    d = self._new_decl(node, name, decl)
                    for c in node.named_children:
                        if c.type in ("superclass", "super_interfaces", "extends_interfaces"):
                            for v in _descend(c, ("type_identifier", "scoped_type_identifier", "generic_type")):
                                d.bases.append((re.sub(r"<.*", "", self._t(v)), self._line(v)))
                    body = node.child_by_field_name("body")
                    if body is not None:
                        for c in body.named_children:
                            self._walk(c, d, None)
                    return
            if decl is not None and method is None:
                if t in ("method_declaration", "constructor_declaration"):
                    name = self._name(node)
                    if name:
                        decl.methods.append((name, self._access(name, node), self._signature(node), self._line(node),
                                             self._line(node), self._last_line(node)))
                        body = node.child_by_field_name("body")
                        if body is not None:
                            self._walk(body, decl, name)
                    return
                if t == "field_declaration":
                    tnode = node.child_by_field_name("type")
                    types = _type_tokens(self._t(tnode))
                    for c in node.named_children:
                        if c.type == "variable_declarator":
                            fname = self._name(c)
                            if fname:
                                decl.fields.append((fname, self._access(fname, node), _compact(self._t(node)),
                                                    self._line(c), types))
                    return
        elif lang == "go":
            if t == "type_spec":
                name = self._name(node)
                tnode = node.child_by_field_name("type")
                if name and tnode is not None and tnode.type in ("struct_type", "interface_type"):
                    d = self._new_decl(node, name, None)
                    for fl in tnode.named_children:
                        items = fl.named_children if fl.type == "field_declaration_list" else [fl]
                        for f in items:
                            if f.type == "field_declaration":
                                names = [c for c in f.named_children if c.type == "field_identifier"]
                                ftype = f.child_by_field_name("type")
                                if not names:
                                    if ftype is not None:
                                        d.bases.append((self._t(ftype).lstrip("*"), self._line(f)))
                                    continue
                                types = _type_tokens(self._t(ftype)) if ftype is not None else []
                                for nm in names:
                                    fname = self._t(nm)
                                    d.fields.append((fname, self._access(fname, f), _compact(self._t(f)),
                                                     self._line(f), types))
                            elif f.type in ("method_elem", "method_spec"):
                                mname = self._name(f)
                                if mname:
                                    d.methods.append((mname, self._access(mname, f), _compact(self._t(f)),
                                                      self._line(f), self._line(f), self._last_line(f)))
                            elif f.type in ("type_elem", "constraint_elem", "interface_type_name"):
                                d.bases.append((self._t(f), self._line(f)))
                    return
            if t == "method_declaration":
                recv = node.child_by_field_name("receiver")
                name = self._name(node)
                tname = None
                if recv is not None:
                    found = _descend(recv, ("type_identifier",))
                    tname = self._t(found[0]) if found else None
                if tname and name:
                    self._external.append((tname, name, self._access(name, node), self._signature(node),
                                           self._line(node), self._line(node), self._last_line(node)))
                return
        elif lang == "rust":
            if t in ("struct_item", "trait_item", "enum_item"):
                name = self._name(node)
                if name:
                    d = self._new_decl(node, name, None)
                    body = node.child_by_field_name("body")
                    if body is not None:
                        for f in body.named_children:
                            if f.type == "field_declaration":
                                fname = self._name(f)
                                ftype = f.child_by_field_name("type")
                                if fname:
                                    d.fields.append((fname, self._access(fname, f), _compact(self._t(f)),
                                                     self._line(f), _type_tokens(self._t(ftype))))
                            elif f.type in ("function_item", "function_signature_item"):
                                mname = self._name(f)
                                if mname:
                                    d.methods.append((mname, self._access(mname, f), self._signature(f),
                                                      self._line(f), self._line(f), self._last_line(f)))
                    return
            if t == "impl_item":
                tnode = node.child_by_field_name("type")
                trait = node.child_by_field_name("trait")
                tname = re.sub(r"<.*", "", self._t(tnode)) if tnode is not None else None
                if tname and trait is not None:
                    self._impl_bases.append((tname, re.sub(r"<.*", "", self._t(trait)), self._line(trait)))
                body = node.child_by_field_name("body")
                if tname and body is not None:
                    for f in body.named_children:
                        if f.type == "function_item":
                            mname = self._name(f)
                            if mname:
                                self._external.append((tname, mname, self._access(mname, f), self._signature(f),
                                                       self._line(f), self._line(f), self._last_line(f)))
                return
        for c in node.children:
            self._walk(c, decl, method)

    # ------------------------------------------------------------ 대체 분석(Python: 표준 라이브러리)

    def _python_ast(self, source):
        chars = [list(line) for line in self.lines]
        try:
            for tok in tokenize.generate_tokens(io.StringIO(source + "\n").readline):
                if tok.type in (tokenize.COMMENT, tokenize.STRING):
                    (sr, sc), (er, ec) = tok.start, tok.end
                    for r in range(sr, er + 1):
                        if r - 1 >= len(chars):
                            break
                        row = chars[r - 1]
                        a = sc if r == sr else 0
                        b = ec if r == er else len(row)
                        for i in range(a, min(b, len(row))):
                            row[i] = " "
        except (tokenize.TokenError, IndentationError, SyntaxError):
            pass
        self.text = re.sub(r"\bself\.", "     ", "\n".join("".join(r) for r in chars))
        try:
            tree = ast.parse(source)
        except SyntaxError:
            return

        def visit(node, owner):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, ast.ClassDef):
                    name = owner.name + "::" + child.name if owner else child.name
                    d = _Decl(name, "class", child.lineno, child.lineno, getattr(child, "end_lineno", child.lineno))
                    if child.decorator_list:
                        d.first = min(x.lineno for x in child.decorator_list)
                    for b in child.bases:
                        target = b.value if isinstance(b, ast.Subscript) else b
                        try:
                            d.bases.append((ast.unparse(target), b.lineno))
                        except Exception:
                            pass
                    self._decls.append(d)
                    for item in child.body:
                        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            first = min([item.lineno] + [x.lineno for x in item.decorator_list])
                            sig_line = self.lines[item.lineno - 1] if item.lineno <= len(self.lines) else item.name
                            d.methods.append((item.name, self._access(item.name, None), _compact(sig_line),
                                              item.lineno, first, getattr(item, "end_lineno", item.lineno)))
                            for sub in ast.walk(item):
                                targets = sub.targets if isinstance(sub, ast.Assign) else \
                                    [sub.target] if isinstance(sub, ast.AnnAssign) else []
                                for tg in targets:
                                    if isinstance(tg, ast.Attribute) and isinstance(tg.value, ast.Name) \
                                            and tg.value.id == "self" and not any(f[0] == tg.attr for f in d.fields):
                                        types = []
                                        val = getattr(sub, "value", None)
                                        if isinstance(sub, ast.AnnAssign):
                                            types = _type_tokens(ast.unparse(sub.annotation))
                                        elif isinstance(val, ast.Call):
                                            callee = ast.unparse(val.func).rsplit(".", 1)[-1]
                                            types = [callee] if callee[:1].isupper() else []
                                        d.fields.append((tg.attr, self._access(tg.attr, None),
                                                         _compact(self.lines[sub.lineno - 1]), sub.lineno, types))
                        elif isinstance(item, (ast.Assign, ast.AnnAssign)):
                            targets = item.targets if isinstance(item, ast.Assign) else [item.target]
                            for tg in targets:
                                if isinstance(tg, ast.Name):
                                    types = _type_tokens(ast.unparse(item.annotation)) \
                                        if isinstance(item, ast.AnnAssign) else []
                                    d.fields.append((tg.id, self._access(tg.id, None),
                                                     _compact(self.lines[item.lineno - 1]), item.lineno, types))
                    visit(child, d)
                elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                else:
                    visit(child, owner)
        visit(tree, None)

    # ------------------------------------------------------------ 대체 분석(중괄호 언어: 정규식)

    _JS_CLASS = re.compile(r"\b(class|interface)\s+([A-Za-z_$][\w$]*)\s*(?:<[^{]*?>)?\s*"
                           r"(?:extends\s+([^{]+?))?\s*(?:implements\s+([^{]+?))?\s*$")
    _JAVA_CLASS = re.compile(r"\b(class|interface|enum|record)\s+(\w+)\s*(?:<[^{]*?>)?\s*(?:\([^)]*\))?\s*"
                             r"(?:extends\s+([^{]+?))?\s*(?:implements\s+([^{]+?))?\s*$")
    _GO_TYPE = re.compile(r"\btype\s+(\w+)\s+(struct|interface)\s*$")
    _GO_METHOD = re.compile(r"\bfunc\s*\(\s*\w*\s*\*?\s*(\w+)[^)]*\)\s*(\w+)\s*\(")
    _RS_TYPE = re.compile(r"\b(struct|trait|enum)\s+(\w+)[^{;]*$")
    _RS_IMPL = re.compile(r"\bimpl(?:<[^>]*>)?\s+(?:([\w:]+)(?:<[^>]*>)?\s+for\s+)?(\w+)[^{]*$")
    _METHOD = re.compile(r"(?:^|[\s;}])(#?[A-Za-z_$][\w$]*)\s*(?:<[^<>(){}]*>)?\s*\([^;{}]*\)\s*[^;{}=]*$")

    def _brace_regex(self, source):
        clean, state = [], None
        for line in self.lines:
            code, state = cv_rules.strip_code(line, state)
            if self.lang == "go" or self.lang == "rust":
                code = re.sub(r"`[^`]*`", lambda m: " " * len(m[0]), code)
            clean.append(code)
        text = "\n".join(clean)
        if self.lang in ("javascript", "typescript", "tsx", "java"):
            text = re.sub(r"\bthis\.", "     ", text)
        self.text = text
        starts = [0] + [m.end() for m in re.finditer("\n", text)]

        def line_of(pos):
            lo, hi = 0, len(starts)
            while lo < hi:
                mid = (lo + hi) // 2
                if starts[mid] <= pos:
                    lo = mid + 1
                else:
                    hi = mid
            return lo
        pairs, stack = {}, []
        for m in re.finditer(r"[{}]", text):
            if m[0] == "{":
                stack.append(m.start())
            elif stack:
                pairs[stack.pop()] = m.start()

        def heads(begin, end):
            """[begin, end) 안 최상위 중괄호 블록의 (머리 문자열, 머리 시작, 여는 위치, 닫는 위치)."""
            cursor = seg = begin
            while True:
                m = re.compile(r"[;{}]").search(text, cursor, end)
                if not m:
                    return
                at = m.start()
                if m[0] == "{" and at in pairs:
                    yield text[seg:at], seg, at, pairs[at]
                    cursor = seg = pairs[at] + 1
                else:
                    if m[0] == ";":
                        yield text[seg:at], seg, None, at
                    cursor = seg = at + 1

        lang = self.lang

        def split_bases(clause):
            out = []
            for part in re.split(r",(?![^<]*>)", clause or ""):
                part = re.sub(r"<.*", "", part).strip()
                if part:
                    out.append(part)
            return out

        def scan(begin, end, owner):
            for head, hstart, open_at, close_at in heads(begin, end):
                h = head.strip()
                lead = hstart + len(head) - len(head.lstrip())
                if open_at is None:
                    if owner is not None:
                        self._field_from(owner, h, line_of(lead))
                    continue
                m = None
                if lang in ("javascript", "typescript", "tsx"):
                    m = self._JS_CLASS.search(h)
                elif lang == "java":
                    m = self._JAVA_CLASS.search(h)
                if m:
                    name = owner.name + "::" + m[2] if owner else m[2]
                    d = _Decl(name, "class", line_of(lead + h.find(m[2])), line_of(lead), line_of(close_at))
                    for b in split_bases(m[3]) + split_bases(m[4]):
                        d.bases.append((b, d.line))
                    self._decls.append(d)
                    scan(open_at + 1, close_at, d)
                    continue
                if lang == "go":
                    gm = self._GO_TYPE.search(h)
                    if gm:
                        d = _Decl(gm[1], "class", line_of(lead), line_of(lead), line_of(close_at))
                        self._decls.append(d)
                        for raw in text[open_at + 1:close_at].split("\n"):
                            parts = raw.split()
                            if not parts:
                                continue
                            ln = line_of(open_at + 1 + text[open_at + 1:close_at].find(raw))
                            if len(parts) == 1 and gm[2] == "struct":
                                d.bases.append((parts[0].lstrip("*"), ln))
                            elif gm[2] == "struct":
                                d.fields.append((parts[0], "public" if parts[0][:1].isupper() else "private",
                                                 _compact(raw), ln, _type_tokens(" ".join(parts[1:]))))
                            elif "(" in raw:
                                mname = raw.strip().split("(")[0]
                                d.methods.append((mname, "public", _compact(raw), ln, ln, ln))
                        continue
                    mm = self._GO_METHOD.search(h)
                    if mm:
                        self._external.append((mm[1], mm[2], "public" if mm[2][:1].isupper() else "private",
                                               _compact(h), line_of(lead), line_of(lead), line_of(close_at)))
                    continue
                if lang == "rust":
                    rm = self._RS_TYPE.search(h)
                    if rm:
                        d = _Decl(rm[2], "class", line_of(lead), line_of(lead), line_of(close_at))
                        self._decls.append(d)
                        body = text[open_at + 1:close_at]
                        for fm in re.finditer(r"(?:pub\s+)?(\w+)\s*:\s*([^,]+)", body):
                            d.fields.append((fm[1], "private", _compact(fm[0]), line_of(open_at + 1 + fm.start()),
                                             _type_tokens(fm[2])))
                        continue
                    im = self._RS_IMPL.search(h)
                    if im:
                        tname = im[2]
                        if im[1]:
                            self._impl_bases.append((tname, im[1], line_of(lead)))
                        for sub, sstart, sopen, sclose in heads(open_at + 1, close_at):
                            fm = re.search(r"\bfn\s+(\w+)", sub)
                            if fm and sopen is not None:
                                sl = sstart + len(sub) - len(sub.lstrip())
                                self._external.append((tname, fm[1], "public", _compact(sub), line_of(sl),
                                                       line_of(sl), line_of(sclose)))
                        continue
                    continue
                if owner is not None:
                    mm = self._METHOD.search(h)
                    if mm and mm[1] not in _KEYWORDS:
                        owner.methods.append((mm[1], "public", _compact(h), line_of(lead), line_of(lead),
                                              line_of(close_at)))
                        continue
                scan(open_at + 1, close_at, owner if owner is None else None)
        scan(0, len(text), None)

    def _field_from(self, owner, statement, line):
        s = statement.strip()
        if not s or "(" in s.split("=")[0]:
            return
        if self.lang == "java":
            m = re.match(r"^(?:(?:public|private|protected|static|final|transient|volatile)\s+)*"
                         r"([\w<>\[\],.? ]+?)\s+(\w+)\s*(?:=.*)?$", s, re.S)
            if m:
                access = re.search(r"\b(public|private|protected)\b", s)
                owner.fields.append((m[2], access[1] if access else "package", _compact(s), line,
                                     _type_tokens(m[1])))
            return
        m = re.match(r"^(?:(public|private|protected|readonly|static|declare)\s+)*(#?[A-Za-z_$][\w$]*)\??\s*"
                     r"(?::\s*([^=]+))?(?:=\s*(.*))?$", s, re.S)
        if m and m[2] not in _KEYWORDS:
            types = _type_tokens(m[3]) if m[3] else []
            if not types and m[4]:
                nm = re.match(r"new\s+([A-Za-z_$][\w$.]*)", m[4].strip())
                types = [nm[1]] if nm else []
            owner.fields.append((m[2], m[1] or ("private" if m[2].startswith("#") else "public"), _compact(s), line,
                                 types))


def _descend(node, types):
    out, stack = [], [node]
    while stack:
        n = stack.pop()
        if n.type in types:
            out.append(n)
            continue
        stack.extend(reversed(n.children))
    return out
