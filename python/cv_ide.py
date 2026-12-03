"""Resolve archived changed regions against current text before opening the configured solution."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
import threading
from collections import defaultdict
from pathlib import Path, PureWindowsPath

import cv_diff
import cv_classgraph


_HERE = Path(__file__).resolve().parent
_OPEN_LOCK = threading.Lock()
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _inside(project, relative):
    path = PureWindowsPath(relative)
    if path.is_absolute() or path.anchor or any(
        part in {".", ".."} or ":" in part or part.endswith((".", " ")) or PureWindowsPath(part).is_reserved()
        for part in path.parts
    ):
        raise ValueError("프로젝트 안의 파일 경로가 아닙니다.")
    root = Path(project["root"]).resolve()
    result = (root / relative).resolve(strict=True)
    if result == root or not result.is_relative_to(root) or not result.is_file():
        raise ValueError("프로젝트 안에서 해당 파일을 찾을 수 없습니다.")
    return result


def _continues(left, right):
    if left.get("rf") != right.get("rf") or left.get("owner") != right.get("owner"):
        return False
    if left.get("index") is not None and right.get("index") != left["index"] + 1:
        return False
    # Deleted-only regions belong in the archived comparison.
    if (left.get("rt") is None) != (right.get("rt") is None):
        return False
    side = "r" if right.get("rt") is not None else "l"
    return isinstance(left.get(side), int) and right.get(side) == left[side] + 1


def _regions(rows):
    group = []
    for row in rows:
        if row["t"] not in {"add", "mod", "del"}:
            if group:
                yield group
                group = []
            continue
        if group and not _continues(group[-1], row):
            yield group
            group = []
        group.append(row)
    if group:
        yield group


def _member_labels(source):
    labels = defaultdict(list)
    for (owner, _), members in source.details.items():
        for method in members["methods"]:
            name = method["name"]
            if name == owner.rsplit("::", 1)[-1]:
                copy_param = rf"\(\s*const\s+{re.escape(name)}\s*&(?!&)\s*\w*\s*\)"
                name = "복사 생성자" if re.search(copy_param, method["signature"]) else method["signature"]
            elif not name.startswith("operator"):
                name += "()"
            labels[method["line"]].append(name)
        for field in members["fields"]:
            labels[field["line"]].append(field["access"] + " 멤버 " + field["name"])
    return labels


def _change_note(region, current_line, members):
    kinds = {r["t"] for r in region}
    action = "추가" if kinds == {"add"} else "삭제" if kinds == {"del"} else "수정"
    names = [name for i in range(len(region)) for name in members.get(current_line + i, ())] if current_line else []
    if not names:
        # 멤버 선언이 없는 변경(함수 본문·주석·삭제 등)은 당시 코드에서 한 줄을 발췌한다.
        snippet = ""
        function = ""
        for row in region:
            before, after = (row.get("lt") or "").strip(), (row.get("rt") or "").strip()
            code = after or before
            if not snippet:
                snippet = code
            if re.search(r"\w", code) and code not in {"private:", "public:", "protected:"}:
                snippet = f"{before} → {after}" if before and after and before != after else code
                function = row.get("rf") or row.get("lf") or ""
                break
        snippet = snippet or "빈 줄"
        if function and function not in snippet:
            snippet = f"{function} · {snippet}"
        names = [snippet if len(snippet) <= 80 else snippet[:79] + "…"]
    return action, names


_SKIP_IDE_SUFFIXES = (".vcxproj", ".vcxproj.filters", ".vcxproj.user", ".filters", ".sln", ".props", ".targets", ".user")


def _resolve_files(project, files, *, describe=False):
    for changed in files:
        path = changed["path"]
        if path.lower().endswith(_SKIP_IDE_SUFFIXES):
            continue
        lines = []
        where = defaultdict(list)
        source = None
        members = None
        error = None
        if any(row.get("rt") is not None for row in changed.get("changes", ())):
            try:
                file = _inside(project, path)
                # A lossy decode could turn different bytes into the same line.
                text = file.read_bytes().decode("utf-8-sig")
                if "\0" in text:
                    raise ValueError("이 파일은 텍스트로 열 수 없습니다.")
                digest = hashlib.sha256(text.replace("\r\n", "\n").rstrip("\n").encode("utf-8")).hexdigest()
                lines = cv_diff.split_lines(text)
                for i, line in enumerate(lines):
                    where[line].append(i)
            except (OSError, UnicodeError, ValueError, RuntimeError):
                error = "현재 경로에서 같은 텍스트 파일을 확인할 수 없습니다."
        groups = _regions(changed.get("changes", ()))
        for index, region in enumerate(groups if changed.get("changes") else [[]]):
            key = json.dumps([path, index, region], ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            first = region[0] if region else {}
            data = {"id": hashlib.sha256(key.encode("utf-8")).hexdigest(), "path": path,
                    "scope": first.get("rf") or first.get("lf") or first.get("owner") or "",
                    "oldLine": first.get("l"), "newLine": first.get("r"),
                    "diffIndex": first.get("index"), "oldText": first.get("lt"), "newText": first.get("rt"),
                    "line": None, "endLine": None, "available": False, "reason": error}
            block = [r["rt"] for r in region if r.get("rt") is not None]
            if not region:
                data["reason"] = changed.get("notice") or "보관된 줄 위치가 없습니다."
            elif not block:
                data["reason"] = "삭제된 구간입니다. 보관된 이전 코드를 확인하세요."
            elif error is None:
                # Match a contiguous, exact, identifiable block. An old line number is never a tie-breaker.
                hits = []
                if any(re.search(r"\w", row) for row in block):
                    for at in where.get(block[0], ()):
                        if lines[at:at + len(block)] != block:
                            continue
                        if first.get("rf") or first.get("owner"):
                            if source is None:
                                source = cv_classgraph.make_source(path, lines, member_details=describe, relationships=False)
                            if first.get("rf") and source.function_lines[at] != first["rf"]:
                                continue
                            owner = first.get("owner")
                            if owner and source.owner(at + 1, lines[at], source.classes | {owner}) != owner:
                                continue
                        hits.append(at)
                        if len(hits) == 2:
                            break
                if len(hits) == 1:
                    data.update(available=True, line=hits[0] + 1, endLine=hits[0] + len(block))
                else:
                    data["reason"] = ("현재 파일의 여러 위치에서 일치합니다." if hits else
                                      "현재 파일에서 이 변경 구간을 확인할 수 없습니다.")
            if describe and region:
                if data["available"] and members is None and cv_classgraph.parseable(path):
                    if source is None:
                        source = cv_classgraph.make_source(path, lines, member_details=True, relationships=False)
                    members = _member_labels(source)
                data["action"], data["subjects"] = _change_note(region, data["line"], members or {})
                side = "r" if block else "l"
                data["recordEnd"] = region[-1].get(side)
            yield data, (file, digest) if data["available"] else None


def _nearby_ranges(entries):
    items = []
    first_line = last_line = None
    for start, end, item in sorted(entries, key=lambda entry: entry[0] or 0):
        # 10·12·14는 첫 표시 행(10)에서 10행 미만, 23은 다음 표시 구간.
        if items and (start is None or first_line is None or (start - first_line >= 10 and start > last_line)):
            yield items, last_line
            items = []
        if not items:
            first_line, last_line = start, end
        else:
            last_line = max(last_line, end)
        items.append(item)
    if items:
        yield items, last_line


def locations(project, files):
    # 현재·변경 전·변경 후의 줄 번호는 각각 다른 좌표다. 이동할 수 있는 첫 변경의 키를 그대로 쓴다.
    by_file = defaultdict(list)
    for item, _ in _resolve_files(project, files, describe=True):
        side = "current" if item["available"] else "new" if item["newLine"] is not None else "old"
        start = item["line"] if item["available"] else item["newLine"] or item["oldLine"]
        end = item["endLine"] if item["available"] else item.get("recordEnd")
        by_file[item["path"], side, item["reason"]].append((start, end or start, item))

    result = []
    for entries in by_file.values():
        for items, end in _nearby_ranges(entries):
            first = items[0]
            notes = defaultdict(list)
            for item in items:
                if "action" in item:
                    notes[item.pop("action")].extend(item.pop("subjects"))
            summaries = []
            for action, names in notes.items():
                unique = list(dict.fromkeys(names))
                extra = f" 외 {len(unique) - 3}곳" if len(unique) > 3 else ""
                summaries.append(", ".join(unique[:3]) + extra + " " + action)
            first.update(summary=" · ".join(summaries), regionCount=len(items))
            if first["available"]:
                first["endLine"] = end
            else:
                first["recordEnd"] = end
            result.append(first)
    return result


def _run(args, timeout):
    return subprocess.run(args, capture_output=True, encoding="utf-8-sig", errors="replace",
                          timeout=timeout, creationflags=_NO_WINDOW)


def _native():
    vswhere = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio/Installer/vswhere.exe"
    result = _run([vswhere, "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.CoreEditor",
                   "-property", "productPath", "-utf8"], 10)
    if result.returncode or not result.stdout.strip():
        raise ValueError("Visual Studio 편집기 설치 경로를 찾지 못했습니다.")
    ide = Path(result.stdout.strip())
    if not ide.is_file() or ide.name.lower() != "devenv.exe":
        raise ValueError("Visual Studio 실행 파일을 확인할 수 없습니다.")
    interop = ide.parent / "PublicAssemblies/Microsoft.VisualStudio.Interop.dll"
    source = _HERE / "cv_ide.cs"
    fingerprint = hashlib.sha256(source.read_bytes() + str(interop).encode("utf-8")).hexdigest()[:20]
    target = _HERE / ".cache" / ("ide-" + fingerprint + ".exe")
    if not target.is_file():
        target.parent.mkdir(parents=True, exist_ok=True)
        csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
        with tempfile.TemporaryDirectory(prefix="cv_ide_build_", dir=target.parent) as tmp:
            exe = Path(tmp) / target.name
            result = _run([csc, "/nologo", "/utf8output", "/target:exe", "/out:" + str(exe),
                           "/reference:" + str(interop), source], 30)
            if result.returncode:
                raise ValueError("Visual Studio 연결 도구를 빌드할 수 없습니다. " + result.stdout.strip()[:400])
            os.replace(exe, target)
    return target, ide


def _elevated(pid=None):
    """프로세스가 관리자 권한(UAC 상승)인지. 일반 권한에서 관리자 프로세스의 토큰을 열 수 없으면 관리자로 본다."""
    import ctypes
    from ctypes import wintypes as w
    kernel, advapi = ctypes.WinDLL("kernel32", use_last_error=True), ctypes.WinDLL("advapi32", use_last_error=True)
    kernel.OpenProcess.restype = w.HANDLE
    kernel.GetCurrentProcess.restype = w.HANDLE
    kernel.CloseHandle.argtypes = [w.HANDLE]
    advapi.OpenProcessToken.argtypes = [w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE)]
    advapi.GetTokenInformation.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD)]
    process =kernel.GetCurrentProcess() if pid is None else kernel.OpenProcess(0x1000, False, pid)
    if not process:
        return True
    token, value, size = w.HANDLE(), w.DWORD(), w.DWORD()
    try:
        if not advapi.OpenProcessToken(process, 0x0008, ctypes.byref(token)):
            return True
        try:
            ok = advapi.GetTokenInformation(token, 20, ctypes.byref(value), 4, ctypes.byref(size))  # TokenElevation
            return bool(value.value) if ok else True
        finally:
            kernel.CloseHandle(token)
    finally:
        if pid is not None:
            kernel.CloseHandle(process)


def _solution_windows(solution):
    """창 제목이 솔루션 이름으로 시작하는 Visual Studio(devenv.exe) 창의 프로세스 번호. 제목은 후보 확인용이다."""
    import ctypes
    from ctypes import wintypes as w
    user, kernel = ctypes.WinDLL("user32"), ctypes.WinDLL("kernel32")
    kernel.OpenProcess.restype = w.HANDLE
    kernel.CloseHandle.argtypes = [w.HANDLE]
    kernel.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]
    user.GetWindowTextLengthW.argtypes = [w.HWND]
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
    user.IsWindowVisible.argtypes = [w.HWND]
    user.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
    pattern = re.compile(re.escape(Path(solution).stem) + r"(?:\s|$)", re.I)
    found = set()

    @ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        if not user.IsWindowVisible(hwnd):
            return True
        length = user.GetWindowTextLengthW(hwnd)
        title = ctypes.create_unicode_buffer(length + 1)
        user.GetWindowTextW(hwnd, title, length + 1)
        if not pattern.match(title.value) or "Visual Studio" not in title.value:
            return True
        pid = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        handle = kernel.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if handle:
            try:
                name = ctypes.create_unicode_buffer(32768)
                size = w.DWORD(len(name))
                if kernel.QueryFullProcessImageNameW(handle, 0, name, ctypes.byref(size)) and \
                        Path(name.value).name.lower() == "devenv.exe":
                    found.add(pid.value)
            finally:
                kernel.CloseHandle(handle)
        return True

    user.EnumWindows(visit, 0)
    return sorted(found)


def open_location(project, files, location_id):
    with _OPEN_LOCK:
        for row, anchor in _resolve_files(project, files):
            if row["id"] != location_id:
                continue
            response = dict(opened=False, path=row["path"], line=row["line"], reason=row["reason"])
            if not anchor:
                return response
            try:
                solution = _inside(project, (project.get("build") or {}).get("solution") or "")
                if solution.suffix.lower() not in {".sln", ".slnx"}:
                    raise ValueError("프로젝트의 솔루션 파일을 찾지 못했습니다.")
                helper, ide = _native()
                file, digest = anchor
                args = [helper, "open", solution, file, str(row["line"]), digest, ide]
                windows = _solution_windows(solution)
                if windows:
                    # 이미 열린 창이 있으면 그 창으로만 이동한다. Windows는 권한 수준이 다른 프로세스에
                    # 실행 중인 Visual Studio 목록(ROT)을 보여 주지 않으므로 먼저 권한을 비교한다.
                    mine = _elevated()
                    if all(_elevated(pid) != mine for pid in windows):
                        level = "관리자" if not mine else "일반"
                        raise ValueError(f"이 솔루션의 Visual Studio가 {level} 권한으로 열려 있어 연결할 수 없습니다. "
                                         f"새 창은 띄우지 않았습니다. ChangeViewer를 Visual Studio와 같은 권한으로 다시 실행하세요"
                                         + (" (ChangeViewer.bat이 관리자 실행 작업을 사용합니다)." if not mine else "."))
                    args.append("reuse")
                result = _run(args, 90)
                if result.returncode or result.stdout.strip() not in {"reused", "started"}:
                    raise ValueError(result.stderr.strip() or "Visual Studio에서 이동 결과를 확인할 수 없습니다.")
                response.update(opened=True, reused=result.stdout.strip() == "reused")
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                response["reason"] = str(exc)
            return response
    return {"opened": False, "reason": "이력이 갱신되어 선택한 구간을 찾지 못했습니다."}
