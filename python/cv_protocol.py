"""프로젝트의 Protocol Buffers 스키마(.proto)와 생성 코드 동기화 상태를 읽는다."""
import hashlib
import os
import re

_PACKAGE_RE = re.compile(r"^\s*package\s+([\w.]+)\s*;")
_SYNTAX_RE = re.compile(r'^\s*syntax\s*=\s*"([^"]+)"\s*;')
_CSHARP_NS_RE = re.compile(r'^\s*option\s+csharp_namespace\s*=\s*"([^"]+)"\s*;')
_BLOCK_START_RE = re.compile(r"^\s*(message|enum)\s+([A-Za-z_]\w*)\s*\{")
_ENUM_VAL_RE = re.compile(r"^\s*([A-Za-z_]\w*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;")
_FIELD_RE = re.compile(
    r"^\s*(?:(repeated|optional|required)\s+)?(map\s*<[^>]+>|[\w.]+)\s+([A-Za-z_]\w*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;"
)
_CPP_CONST_RE = re.compile(
    r"\b(?:PACKET_HEADER_SIZE|PACKET_BUFFER_SIZE|PACKET_MAX_BODY_SIZE|DEFAULT_ROOM_MAX_USERS|"
    r"NICKNAME_MIN_CHARS|NICKNAME_MAX_CHARS|CHAT_MIN_CHARS|CHAT_MAX_CHARS|ROOM_USERS_PAGE_SIZE)\b"
    r"\s*\{\s*([^}]+)\s*\}"
)
_CS_CONST_RE = re.compile(
    r"\bpublic\s+const\s+int\s+(PacketHeaderSize|PacketBufferSize|PacketMaxBodySize|DefaultRoomMaxUsers|"
    r"NicknameMinChars|NicknameMaxChars|ChatMinChars|ChatMaxChars|RoomUsersPageSize)\s*=\s*([^;]+);"
)


def _normal(path):
    return os.path.normcase(os.path.normpath(path))


def _inside(root, path):
    real_root = _normal(os.path.realpath(root))
    real = _normal(os.path.realpath(path))
    return real == real_root or real.startswith(real_root.rstrip("\\/") + os.sep)


def _split_inline_comment(line):
    in_str = False
    escaped = False
    for i, ch in enumerate(line):
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "/" and i + 1 < len(line) and line[i + 1] == "/":
            return line[:i], line[i + 2:].strip()
    return line, ""


def _parse_proto(rel_path, text):
    lines = text.splitlines()
    syntax = ""
    package = ""
    csharp_ns = ""
    file_comments = []
    messages = []
    enums = []

    pending_comments = []
    current = None  # {"kind": "message"|"enum", ...}
    brace_depth = 0
    seen_decl = False

    for idx, raw in enumerate(lines, 1):
        code, inline_comment = _split_inline_comment(raw)
        stripped = code.strip()

        if not stripped:
            if inline_comment:
                pending_comments.append(inline_comment)
                if not seen_decl:
                    file_comments.append(inline_comment)
            else:
                if current is None and not seen_decl:
                    pass
                pending_comments = []
            continue

        if current is None:
            m_syn = _SYNTAX_RE.match(stripped)
            if m_syn:
                syntax = m_syn.group(1)
                pending_comments = []
                continue
            m_pkg = _PACKAGE_RE.match(stripped)
            if m_pkg:
                package = m_pkg.group(1)
                pending_comments = []
                continue
            m_ns = _CSHARP_NS_RE.match(stripped)
            if m_ns:
                csharp_ns = m_ns.group(1)
                pending_comments = []
                continue
            m_blk = _BLOCK_START_RE.match(stripped)
            if m_blk:
                seen_decl = True
                kind, name = m_blk.group(1), m_blk.group(2)
                doc = " ".join(pending_comments).strip()
                if inline_comment:
                    doc = f"{doc} {inline_comment}".strip() if doc else inline_comment
                pending_comments = []
                current = {
                    "kind": kind,
                    "name": name,
                    "path": rel_path,
                    "line": idx,
                    "endLine": idx,
                    "comment": doc,
                    "items": [],
                    "rawLines": [raw],
                }
                brace_depth = stripped.count("{") - stripped.count("}")
                if brace_depth <= 0:
                    (messages if kind == "message" else enums).append(current)
                    current = None
                continue
            pending_comments = []
            continue

        current["rawLines"].append(raw)
        current["endLine"] = idx
        brace_depth += stripped.count("{") - stripped.count("}")

        if current["kind"] == "enum":
            m_ev = _ENUM_VAL_RE.match(stripped)
            if m_ev:
                doc = " ".join(pending_comments).strip()
                if inline_comment:
                    doc = f"{doc} {inline_comment}".strip() if doc else inline_comment
                current["items"].append({
                    "name": m_ev.group(1),
                    "number": int(m_ev.group(2)),
                    "comment": doc,
                    "line": idx,
                })
                pending_comments = []
        else:
            m_fld = _FIELD_RE.match(stripped)
            if m_fld:
                doc = " ".join(pending_comments).strip()
                if inline_comment:
                    doc = f"{doc} {inline_comment}".strip() if doc else inline_comment
                current["items"].append({
                    "label": m_fld.group(1) or "",
                    "type": m_fld.group(2).strip(),
                    "name": m_fld.group(3),
                    "number": int(m_fld.group(4)),
                    "comment": doc,
                    "line": idx,
                })
                pending_comments = []

        if brace_depth <= 0:
            (messages if current["kind"] == "message" else enums).append(current)
            current = None
            pending_comments = []

    for item in messages + enums:
        item["raw"] = "\n".join(item.pop("rawLines"))

    return {
        "path": rel_path,
        "name": os.path.basename(rel_path),
        "syntax": syntax,
        "package": package,
        "csharpNamespace": csharp_ns,
        "comment": " ".join(file_comments).strip(),
        "messages": messages,
        "enums": enums,
    }


def _read_limits(root, client_root=None):
    limits = {}
    for rel in ("Core/Public/Packet.h", "Server/Public/ChatProtocolLimits.h"):
        full = os.path.join(root, *rel.split("/"))
        if not os.path.isfile(full) or not _inside(root, full):
            continue
        try:
            text = open(full, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        for m in _CPP_CONST_RE.finditer(text):
            key = m.group(0).split("{", 1)[0].strip()
            limits[key] = m.group(1).strip()
    if client_root:
        cs_root = os.path.realpath(client_root)
        cs_file = os.path.join(cs_root, "Protocol", "ChatProtocolLimits.cs")
        if os.path.isfile(cs_file) and _inside(cs_root, cs_file):
            try:
                text = open(cs_file, encoding="utf-8", errors="replace").read()
                for m in _CS_CONST_RE.finditer(text):
                    limits[f"C# {m.group(1)}"] = m.group(2).strip()
            except OSError:
                pass
    return limits


def _schema_sha256(root):
    schema_dir = os.path.join(root, "Protocol", "Schema")
    if not os.path.isdir(schema_dir) or not _inside(root, schema_dir):
        return ""
    proto_files = []
    for dirpath, _, filenames in os.walk(schema_dir):
        for fn in filenames:
            if fn.lower().endswith(".proto"):
                full = os.path.join(dirpath, fn)
                if _inside(root, full):
                    rel = os.path.relpath(full, schema_dir).replace("\\", "/")
                    proto_files.append((rel, full))
    if not proto_files:
        return ""
    proto_files.sort(key=lambda item: item[0])
    digest = hashlib.sha256(b"protobuf-v33.6\0")
    for rel, full in proto_files:
        try:
            raw = open(full, "rb").read()
        except OSError:
            return ""
        digest.update(rel.encode("utf-8") + b"\0")
        digest.update(raw)
        digest.update(b"\0")
    return digest.hexdigest()


def _generated_status(root, newest_proto_mtime):
    gen_root = os.path.join(root, "Protocol", "Generated")
    expected_sha = _schema_sha256(root)
    out = {"cpp": [], "csharp": [], "builds": {}, "stale": False, "schemaSha": expected_sha[:16]}
    for key, sub, ext in (("cpp", "Cpp", (".pb.h", ".pb.cc")), ("csharp", "CSharp", (".cs",))):
        folder = os.path.join(gen_root, sub)
        if not os.path.isdir(folder) or not _inside(root, folder):
            continue
        try:
            names = sorted(os.listdir(folder))
        except OSError:
            continue
        for name in names:
            if not name.lower().endswith(ext):
                continue
            full = os.path.join(folder, name)
            try:
                st = os.stat(full, follow_symlinks=False)
            except OSError:
                continue
            out[key].append({
                "name": name,
                "path": f"Protocol/Generated/{sub}/{name}",
                "size": st.st_size,
                "mtime": int(st.st_mtime * 1000),
            })

    any_stamp_matched = False
    for cfg in ("Debug", "Release"):
        sha_path = os.path.join(root, "Protocol", "build", cfg, "schema.sha256")
        if os.path.isfile(sha_path) and _inside(root, sha_path):
            try:
                st = os.stat(sha_path, follow_symlinks=False)
                val = open(sha_path, encoding="utf-8", errors="replace").read().strip()
                matched = bool(expected_sha and val == expected_sha)
                if matched:
                    any_stamp_matched = True
                out["builds"][cfg] = {
                    "present": True, "sha": val[:16], "matched": matched, "mtime": int(st.st_mtime * 1000)
                }
            except OSError:
                out["builds"][cfg] = {"present": False, "matched": False}
        else:
            out["builds"][cfg] = {"present": False, "matched": False}

    if expected_sha and any(b.get("present") for b in out["builds"].values()):
        out["stale"] = not all((not b.get("present")) or b.get("matched") for b in out["builds"].values()) or not any_stamp_matched
    elif not out["cpp"] or not out["csharp"]:
        out["stale"] = True
    return out


def inspect(root, since=None, client_root=None):
    root = os.path.realpath(root)
    schema_dir = os.path.join(root, "Protocol", "Schema")
    if not os.path.isdir(schema_dir) or not _inside(root, schema_dir):
        return {
            "available": False,
            "signature": "none",
            "unchanged": since == "none",
            "files": [],
            "packets": {"cs": [], "sc": []},
            "messages": [],
            "enums": [],
            "limits": {},
            "generated": {"cpp": [], "csharp": [], "builds": {}, "stale": False},
        }

    proto_entries = []
    digest = hashlib.blake2b(digest_size=12)
    newest_proto_mtime = 0.0
    try:
        names = sorted(n for n in os.listdir(schema_dir) if n.lower().endswith(".proto"))
    except OSError:
        names = []

    for name in names:
        full = os.path.join(schema_dir, name)
        if not _inside(root, full):
            continue
        try:
            st = os.stat(full, follow_symlinks=False)
        except OSError:
            continue
        newest_proto_mtime = max(newest_proto_mtime, st.st_mtime)
        digest.update(f"{name}:{st.st_size}:{st.st_mtime_ns};".encode("utf-8"))
        proto_entries.append((name, full))

    generated = _generated_status(root, newest_proto_mtime)
    for g in generated["cpp"] + generated["csharp"]:
        digest.update(f"{g['path']}:{g['size']}:{g['mtime']};".encode("utf-8"))
    if client_root and os.path.realpath(client_root) != root:
        cs_file = os.path.join(os.path.realpath(client_root), "Protocol", "ChatProtocolLimits.cs")
        if os.path.isfile(cs_file):
            try:
                st = os.stat(cs_file, follow_symlinks=False)
                digest.update(f"cs_limits:{st.st_size}:{st.st_mtime_ns};".encode("utf-8"))
            except OSError:
                pass
    signature = digest.hexdigest()
    if since and since == signature:
        return {"available": True, "signature": signature, "unchanged": True}

    files = []
    all_messages = []
    all_enums = []
    for name, full in proto_entries:
        rel_path = f"Protocol/Schema/{name}"
        try:
            text = open(full, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        parsed = _parse_proto(rel_path, text)
        files.append({
            "name": parsed["name"],
            "path": parsed["path"],
            "syntax": parsed["syntax"],
            "package": parsed["package"],
            "csharpNamespace": parsed["csharpNamespace"],
            "comment": parsed["comment"],
            "messageCount": len(parsed["messages"]),
            "enumCount": len(parsed["enums"]),
        })
        all_messages.extend(parsed["messages"])
        all_enums.extend(parsed["enums"])

    message_names = {m["name"] for m in all_messages}
    enum_names = {e["name"] for e in all_enums}

    # Build packet number tables for ECSPacket (CS) and ESCPacket (SC)
    packets = {"cs": [], "sc": []}
    for e in all_enums:
        bucket = "cs" if e["name"] == "ECSPacket" else ("sc" if e["name"] == "ESCPacket" else None)
        if bucket is None:
            continue
        for item in e["items"]:
            linked = ""
            # Match message name referenced in comment (e.g. "CSLogin") or derived from enum name
            for token in re.findall(r"\b[A-Za-z_]\w*\b", item["comment"]):
                if token in message_names:
                    linked = token
                    break
            if not linked and item["number"] != 0:
                pascal = "".join(part.capitalize() for part in item["name"].split("_"))
                for prefix in ("Cs", "Sc"):
                    if pascal.startswith(prefix):
                        cand = prefix.upper() + pascal[2:]
                        if cand in message_names:
                            linked = cand
                            break
            packets[bucket].append({
                "number": item["number"],
                "name": item["name"],
                "message": linked,
                "comment": item["comment"],
                "path": e["path"],
                "line": item["line"],
            })

    # Annotate message fields with reference target when field type is another message/enum
    for msg in all_messages:
        for fld in msg["items"]:
            ftype = fld["type"].split(".")[-1]
            if ftype in message_names:
                fld["refKind"] = "message"
                fld["refName"] = ftype
            elif ftype in enum_names:
                fld["refKind"] = "enum"
                fld["refName"] = ftype

    return {
        "available": True,
        "signature": signature,
        "unchanged": False,
        "files": files,
        "packets": packets,
        "messages": all_messages,
        "enums": all_enums,
        "limits": _read_limits(root, client_root),
        "generated": generated,
    }
