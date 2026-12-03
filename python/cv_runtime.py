"""프로젝트별 ServerApp 실행 기록을 읽는다. 순번은 파일 안의 고정 크기 레코드 위치다."""
from array import array
from bisect import bisect_right
from contextlib import contextmanager, nullcontext
import ctypes
from ctypes import wintypes as w
from functools import lru_cache
import hashlib
import json
import os
import re
import stat
import struct
import threading

HEADER = struct.Struct("<8s6I4Q")
SLOT = struct.Struct("<5Q4I64s64s72s")
KINDS = {1: "create", 2: "destroy", 3: "call", 4: "post", 5: "callback", 6: "end"}
FILETIME_EPOCH = 116444736000000000
NAME = re.compile(r"([1-9][0-9]{0,19})-([1-9][0-9]{0,9})\.cvtrace", re.ASCII)
LOG_NAME = re.compile(r"([1-9][0-9]{0,19})-([1-9][0-9]{0,9})\.cvlog", re.ASCII)
LOG_LEVELS = ("INFO", "WARNING", "ERROR")
MAX_LOG_READ_BYTES = 8 * 1024 * 1024
U32_MAX, U64_MAX = (1 << 32) - 1, (1 << 64) - 1
BLOCK = 1024
IDENTIFIERS = struct.Struct("<Q8xQ")
# sequence, time, receiver, caller, parent, thread, line 다음에 이벤트 종류가 온다.
EVENT_KIND = struct.Struct("<48xI")


class RuntimeQueryError(ValueError):
    pass


class ProcessEntry(ctypes.Structure):
    _fields_ = [("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD),
                ("heap", ctypes.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
                ("parent", w.DWORD), ("priority", w.LONG), ("flags", w.DWORD),
                ("name", w.WCHAR * 260)]


class Windows:
    def __init__(self):
        dll = ctypes.WinDLL("kernel32", use_last_error=True)
        functions = {
            "CreateToolhelp32Snapshot": (w.HANDLE, [w.DWORD, w.DWORD]),
            "Process32FirstW": (w.BOOL, [w.HANDLE, ctypes.POINTER(ProcessEntry)]),
            "Process32NextW": (w.BOOL, [w.HANDLE, ctypes.POINTER(ProcessEntry)]),
            "OpenProcess": (w.HANDLE, [w.DWORD, w.BOOL, w.DWORD]),
            "QueryFullProcessImageNameW": (w.BOOL, [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]),
            "GetProcessTimes": (w.BOOL, [w.HANDLE] + [ctypes.POINTER(ctypes.c_uint64)] * 4),
            "GetFinalPathNameByHandleW": (w.DWORD, [w.HANDLE, w.LPWSTR, w.DWORD, w.DWORD]),
            "CreateFileW": (w.HANDLE, [w.LPCWSTR, w.DWORD, w.DWORD, ctypes.c_void_p, w.DWORD, w.DWORD, w.HANDLE]),
            "GetFileInformationByHandle": (w.BOOL, [w.HANDLE, ctypes.c_void_p]),
            "GetFileInformationByHandleEx": (w.BOOL, [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]),
            "CloseHandle": (w.BOOL, [w.HANDLE])
        }
        for name, (result, args) in functions.items():
            fn = getattr(dll, name)
            fn.restype, fn.argtypes = result, args
            setattr(self, name, fn)

    def process_ids(self, exe_names=("serverapp.exe",)):
        wanted = {n.casefold() for n in exe_names}
        handle = self.CreateToolhelp32Snapshot(2, 0)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            entry = ProcessEntry()
            entry.size = ctypes.sizeof(entry)
            ok = self.Process32FirstW(handle, ctypes.byref(entry))
            while ok:
                if entry.name.casefold() in wanted:
                    yield entry.pid
                ok = self.Process32NextW(handle, ctypes.byref(entry))
        finally:
            self.CloseHandle(handle)

    def project_process(self, pid, root):
        handle = self.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            path = ctypes.create_unicode_buffer(32768)
            size = w.DWORD(len(path))
            if not self.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size)):
                return None
            exe = os.path.normcase(os.path.realpath(path.value))
            if os.path.splitdrive(exe)[0] != os.path.splitdrive(root)[0] or os.path.commonpath([exe, root]) != root:
                return None
            times = [ctypes.c_uint64() for _ in range(4)]
            if not self.GetProcessTimes(handle, *(ctypes.byref(t) for t in times)):
                return None
            return {"pid": pid, "exe": os.path.relpath(path.value, root).replace("\\", "/"),
                    "runId": str(times[0].value), "available": False}
        finally:
            self.CloseHandle(handle)


def _text(value):
    return value.partition(b"\0")[0].decode("utf-8", "replace")


def _event(data, offset, allowed_roots=None):
    seq, stamp, obj, caller, parent, thread, line, kind, _, typ, method, file = SLOT.unpack_from(data, offset)
    path = _text(file).replace("\\", "/")
    parts = path.split("/")
    roots = allowed_roots if allowed_roots is not None else ("Core", "Server")
    if parts[0] not in roots or any(p in ("", ".", "..") or ":" in p for p in parts):
        path = ""
    return {"seq": seq, "time": (stamp - FILETIME_EPOCH) // 10000, "objectId": str(obj),
            "callerId": str(caller), "parentSeq": parent, "thread": thread, "kind": KINDS.get(kind, "unknown"),
            "type": _text(typ), "method": _text(method), "path": path, "line": line}


def _number(query, name, maximum=U64_MAX):
    text = query.get(name)
    if text is None:
        return None
    if not isinstance(text, str) or not re.fullmatch("[1-9][0-9]{0,19}", text) or int(text) > maximum:
        raise RuntimeQueryError(f"{name} 값은 1부터 {maximum}까지의 정수여야 합니다.")
    return int(text)


def _query(query):
    pid, run = _number(query, "pid", U32_MAX), _number(query, "runId")
    if (pid is None) != (run is None):
        raise RuntimeQueryError("PID와 실행 시작 시각을 함께 지정해야 합니다.")
    cursor = {k: _number(query, k) for k in ("start", "before", "at")}
    if sum(v is not None for v in cursor.values()) > 1:
        raise RuntimeQueryError("이전 구간, 시작 순번, 선택 순번 중 하나만 지정할 수 있습니다.")
    return pid, run, {**cursor, "object": _number(query, "objectId"), "limit": _number(query, "limit", 512) or 128}


def _normal(path):
    return os.path.normcase(os.path.normpath(path))


@contextmanager
def _trace_file(directory, name, win):
    """열린 핸들의 최종 경로도 검사해, 디렉터리 열거 뒤 바뀐 연결 파일을 따라가지 않는다."""
    path = os.path.join(directory, name)
    if _normal(os.path.realpath(path)) != _normal(path):
        raise OSError("실행 기록 경로에 연결 파일이 있습니다.")
    with open(path, "rb", buffering=0) as file:
        if win is not None:
            import msvcrt
            buf = ctypes.create_unicode_buffer(32768)
            count = win.GetFinalPathNameByHandleW(msvcrt.get_osfhandle(file.fileno()), buf, len(buf), 0)
            if not 0 < count < len(buf):
                raise OSError("실행 기록 파일의 실제 경로를 확인할 수 없습니다.")
            final = buf.value
            prefix = "\\\\?\\"
            if final.startswith(prefix + "UNC\\"):
                final = "\\\\" + final[len(prefix + "UNC\\"):]
            elif final.startswith(prefix):
                final = final[len(prefix):]
            if _normal(final) != _normal(path):
                raise OSError("실행 기록 파일의 실제 경로가 바뀌었습니다.")
        if os.fstat(file.fileno()).st_nlink > 1:
            raise OSError("여러 경로에 연결된 실행 기록입니다.")
        yield file


def _valid_header(file, pid, run):
    data = file.read(HEADER.size)
    if len(data) != HEADER.size:
        return False
    magic, version, header, stride, capacity, file_pid, flags, file_run, *_ = HEADER.unpack(data)
    return (magic == b"CVTRACE1" and (version, header, stride, capacity) == (1, HEADER.size, SLOT.size, 0)
            and pid == file_pid and run == file_run)


def _read(file, first, count):
    file.seek(HEADER.size + (first - 1) * SLOT.size)
    data = file.read(count * SLOT.size)
    if len(data) != count * SLOT.size:
        raise OSError("기록을 읽는 도중 파일 길이가 바뀌었습니다.")
    return data


def _page_bounds(count, query, rank):
    """rank(seq)는 해당 순번까지 조건에 맞는 이벤트 수. 반환값은 0부터 시작하는 [begin,end) 순위다."""
    limit = query["limit"]
    if query["start"] is not None:
        begin = rank(query["start"] - 1)
        return begin, min(count, begin + limit)
    if query["at"] is not None:
        center = rank(query["at"] - 1)
        begin = max(0, min(center-limit//2, count-limit))
        return begin, min(count, begin + limit)
    end = count if query["before"] is None else rank(query["before"] - 1)
    return max(0, end - limit), end


class ObjectIndex:
    """선택한 객체의 블록별 누계만 보관한다(이벤트 1024개당 8바이트). 원문은 필요한 블록에서만 읽는다."""
    def __init__(self, object_id):
        self.object_id = object_id
        self.counts = array("Q", [0])
        self.processed = 0
        self.creation_seq = 0
        self.page_limits = {}
        self.lock = threading.Lock()

    def _matches(self, data, first):
        for i in range(len(data) // SLOT.size):
            seq, receiver = IDENTIFIERS.unpack_from(data, i * SLOT.size)
            if seq != first + i:
                raise OSError("실행 기록 순번이 파일 위치와 일치하지 않습니다.")
            if receiver == self.object_id:
                yield i

    def extend(self, file, total):
        if total < self.processed:
            self.counts = array("Q", [0])
            self.processed = 0
            self.creation_seq = 0
            self.page_limits.clear()
        while self.processed < total:
            offset = self.processed % BLOCK
            count = min(BLOCK - offset, total - self.processed)
            first = self.processed + 1
            data = _read(file, first, count)
            found = 0
            for index in self._matches(data, first):
                found += 1
                if not self.creation_seq and KINDS.get(EVENT_KIND.unpack_from(data, index * SLOT.size)[0]) == "create":
                    self.creation_seq = first + index
            if not offset:
                self.counts.append(self.counts[-1])
            self.counts[-1] += found
            self.processed += count

    def rank(self, file, seq):
        if seq >= self.processed:
            return self.counts[-1]
        block, length = divmod(seq, BLOCK)
        first = block * BLOCK + 1
        return self.counts[block] + sum(1 for _ in self._matches(_read(file, first, length), first))

    def page(self, file, begin, end, allowed_roots=None):
        events = []
        while begin < end:
            # 같은 누계가 이어지는 빈 블록은 한 번에 건너뛴다.
            block = bisect_right(self.counts, begin) - 1
            first = block * BLOCK + 1
            data = _read(file, first, min(BLOCK, self.processed-first+1))
            for rank, index in enumerate(self._matches(data, first), self.counts[block]):
                if rank >= end:
                    break
                if rank >= begin:
                    events.append(_event(data, index * SLOT.size, allowed_roots))
            begin = self.counts[block+1]
        return events


@lru_cache(maxsize=8)
def _object_index(path, device, inode, run, object_id):
    return ObjectIndex(object_id)


def _parents(file, events, allowed_roots=None):
    present = {e["seq"] for e in events}
    frontier = events
    parents = {}
    for _ in range(4):
        missing = {
            e["parentSeq"] for e in frontier
            if 0 < e["parentSeq"] < e["seq"] and e["parentSeq"] not in present and e["parentSeq"] not in parents
        }
        if not missing or len(parents) >= 96:
            break
        next_frontier = []
        for seq in sorted(missing):
            if len(parents) >= 96:
                break
            event = _event(_read(file, seq, 1), 0, allowed_roots)
            if event["seq"] == seq:
                parents[seq] = event
                next_frontier.append(event)
        frontier = next_frontier
    return [parents[seq] for seq in sorted(parents)]


def _window(file, total, query, index=None, allowed_roots=None):
    if index is not None:
        index.extend(file, total)
        matched = index.counts[-1]
        begin, end = _page_bounds(matched, query, lambda seq: index.rank(file, seq))
        return matched, begin, end, lambda: index.page(file, begin, end, allowed_roots)
    begin, end = _page_bounds(total, query, lambda seq: min(seq, total))

    def events():
        data = _read(file, begin + 1, end - begin)
        rows = [_event(data, offset, allowed_roots) for offset in range(0, len(data), SLOT.size)]
        if any(event["seq"] != begin+i for i, event in enumerate(rows, 1)):
            raise OSError("실행 기록 순번이 파일 위치와 일치하지 않습니다.")
        return rows
    return total, begin, end, events


def _page(file, path, run, query, previous, allowed_roots=None):
    st = os.fstat(file.fileno())
    total, tail = divmod(st.st_size - HEADER.size, SLOT.size)
    # 작성 중인 끝 레코드는 이후에 길이·순번이 맞을 때만 공개한다.
    last = _event(_read(file, total, 1), 0, allowed_roots) if total else None
    if last and last["seq"] != total:
        total -= 1
        tail = 1
        last = _event(_read(file, total, 1), 0, allowed_roots) if total else None
    index = None
    if query["object"] is not None:
        index = _object_index(path, st.st_dev, st.st_ino, run, query["object"])
    creation = None
    with (index.lock if index is not None else nullcontext()):
        matched, begin, end, read_rows = _window(file, total, query, index, allowed_roots)
        if index is not None and index.creation_seq:
            creation = _event(_read(file, index.creation_seq, 1), 0, allowed_roots)
        key = f"{path}:{run}:{st.st_dev}:{st.st_ino}:{query['object']}:{begin}:{end}"
        signature = hashlib.blake2b(key.encode("utf-8"), digest_size=12).hexdigest()
        same = signature == previous
        if index is not None and same and signature in index.page_limits:
            first, last_seq = index.page_limits[signature]
            events = []
        elif same and index is None:
            first, last_seq = (begin + 1, end) if begin < end else (0, 0)
            events = []
        else:
            events = read_rows()
            first = events[0]["seq"] if events else 0
            last_seq = events[-1]["seq"] if events else 0
            if index is not None and signature not in index.page_limits:
                if len(index.page_limits) >= 16:
                    index.page_limits.pop(next(iter(index.page_limits)))
                index.page_limits[signature] = first, last_seq
            if same:
                events = []
    result = {"signature": signature, "unchanged": same, "total": total, "filteredTotal": matched,
              "unstable": int(bool(tail)), "orderlyEnd": bool(not tail and last and last["kind"] == "end"),
              "events": events, "parents": _parents(file, events, allowed_roots)}
    # 고정된 과거 페이지에 머무는 동안에도 뒤에 구간이 생겼는지는 알려 준다.
    result["hasEarlier"], result["hasLater"] = begin > 0, end < matched
    if index is not None:
        result["creation"] = creation
    earlier = (first or total+1) if begin > 0 else None
    later = (last_seq+1 if last_seq else 1) if end < matched else None
    result.update(firstSeq=first, lastSeq=last_seq, earlierCursor=earlier, laterCursor=later)
    return result


class _ArchiveChecks:
    # 고정된 수의 묶음마다 검증한 파일 목록과 메타데이터의 지문만 보관한다.
    def __init__(self):
        self.fingerprints = [None] * 32
        self.lock = threading.Lock()


@lru_cache(maxsize=8)
def _archive_checks(directory):
    return _ArchiveChecks()


def _windows_identity(win, handle):
    # BY_HANDLE_FILE_INFORMATION + FILE_BASIC_INFO. ChangeTime은 사용자가 LastWriteTime을
    # 복원해도 바뀌며, Windows의 Python st_ctime(생성 시각)과는 의미가 다르다.
    info = (w.DWORD * 13)()
    basic = (ctypes.c_int64 * 5)()
    if (not win.GetFileInformationByHandle(handle, info)
            or not win.GetFileInformationByHandleEx(handle, 0, basic, ctypes.sizeof(basic))):
        return None
    attrs, volume, high_size, low_size, links, high_id, low_id = (info[i] for i in (0, 7, 8, 9, 10, 11, 12))
    if attrs & (stat.FILE_ATTRIBUTE_DIRECTORY | stat.FILE_ATTRIBUTE_REPARSE_POINT) or links != 1:
        return None
    if not (high_id or low_id) or not basic[3]:
        return None
    return volume, high_id, low_id, high_size, low_size, basic[0], basic[2], basic[3]


def _file_identity(path, win, file=None):
    if win is None:
        data = os.stat(path, follow_symlinks=False) if file is None else os.fstat(file.fileno())
        if not stat.S_ISREG(data.st_mode) or data.st_nlink != 1 or not data.st_ino:
            return None
        return data.st_dev, data.st_ino, data.st_size, data.st_mtime_ns, data.st_ctime_ns
    if file is not None:
        import msvcrt
        return _windows_identity(win, msvcrt.get_osfhandle(file.fileno()))
    # FILE_READ_ATTRIBUTES, 모든 공유 모드, OPEN_EXISTING, OPEN_REPARSE_POINT
    handle = win.CreateFileW(path, 0x80, 7, None, 3, 0x00200000, None)
    if handle == ctypes.c_void_p(-1).value:
        return None
    try:
        return _windows_identity(win, handle)
    finally:
        win.CloseHandle(handle)


def _check_archive(directory, name, win, pid, run, expected):
    try:
        with _trace_file(directory, name, win) as file:
            if not _valid_header(file, pid, run):
                return False, False
            # 열거 후 파일이 교체됐으면 그 시점의 유효한 실행만 보여 주고 지문은 재사용하지 않는다.
            stable = expected is not None and _file_identity(None, win, file) == expected
            return True, stable
    except OSError:
        return False, False


def _available(processes, pid, run, default_exe="ServerApp.exe"):
    proc = processes.setdefault(
        (pid, run),
        {"pid": pid, "runId": str(run), "exe": default_exe, "running": False, "available": False, "logAvailable": False},
    )
    proc["available"] = True


def _log_available(processes, pid, run, default_exe="ServerApp.exe"):
    proc = processes.setdefault(
        (pid, run),
        {"pid": pid, "runId": str(run), "exe": default_exe, "running": False, "available": False, "logAvailable": False},
    )
    proc["logAvailable"] = True


def _discover(directory, processes, win, default_exe="ServerApp.exe"):
    if _normal(os.path.realpath(directory)) != _normal(directory):
        return
    try:
        entries = os.scandir(directory)
    except (FileNotFoundError, NotADirectoryError):
        return
    cache = _archive_checks(_normal(directory))
    groups = [[] for _ in cache.fingerprints]
    with entries:
        for entry in entries:
            log_match = LOG_NAME.fullmatch(entry.name)
            if log_match:
                run, pid = map(int, log_match.groups())
                if pid <= U32_MAX and run <= U64_MAX:
                    try:
                        if entry.is_file(follow_symlinks=False) and _file_identity(entry.path, win) is not None:
                            _log_available(processes, pid, run, default_exe)
                    except OSError:
                        pass
                continue
            match = NAME.fullmatch(entry.name)
            if not match:
                continue
            run, pid = map(int, match.groups())
            if pid > U32_MAX or run > U64_MAX:
                continue
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                live = (pid, run) in processes
                identity = None if live else _file_identity(entry.path, win)
                if identity is None:
                    valid, _ = _check_archive(directory, entry.name, win, pid, run, None)
                    if valid:
                        _available(processes, pid, run, default_exe)
                else:
                    group = hash(entry.name) % len(groups)
                    groups[group].append((entry.name, pid, run, identity))
            except OSError:
                continue

    with cache.lock:
        for i, group in enumerate(groups):
            digest = hashlib.blake2b(digest_size=32)
            # scandir 순서에는 의존하지 않는다. 그룹과 파일 신원은 실행 내용을 포함하지 않는다.
            for row in sorted(group):
                digest.update(repr(row).encode("ascii"))
            fingerprint = digest.digest()
            reuse = cache.fingerprints[i] == fingerprint
            complete = True
            for name, pid, run, identity in group:
                if not reuse:
                    valid, stable = _check_archive(directory, name, win, pid, run, identity)
                    complete = complete and stable
                    if not valid:
                        continue
                _available(processes, pid, run, default_exe)
            cache.fingerprints[i] = fingerprint if complete else None


def _parse_log_entries(directory, run, pid, win):
    name = f"{run}-{pid}.cvlog"
    entries = []
    counts = {"INFO": 0, "WARNING": 0, "ERROR": 0}
    truncated = False
    with _trace_file(directory, name, win) as file:
        st = os.fstat(file.fileno())
        if st.st_size > MAX_LOG_READ_BYTES:
            file.seek(st.st_size - MAX_LOG_READ_BYTES)
            raw = file.read()
            nl = raw.find(b"\n")
            raw = raw[nl + 1:] if nl >= 0 else b""
            truncated = True
        else:
            raw = file.read()
        sig_key = f"{directory}:{name}:{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}"
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line.decode("utf-8", "replace"))
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        level = str(obj.get("level") or "INFO").upper()
        if level not in counts:
            level = "INFO"
        counts[level] += 1
        seq = obj.get("seq")
        ts = obj.get("time")
        thread_id = obj.get("thread")
        trace_seq = obj.get("traceSeq")
        entries.append({
            "seq": int(seq) if isinstance(seq, int) else len(entries) + 1,
            "time": int(ts) if isinstance(ts, int) else 0,
            "level": level,
            "thread": int(thread_id) if isinstance(thread_id, int) else 0,
            "traceSeq": int(trace_seq) if isinstance(trace_seq, int) and trace_seq > 0 else 0,
            "objectId": str(obj.get("objectId") or "0"),
            "msg": str(obj.get("msg") or ""),
        })
    return entries, counts, truncated, sig_key


def _runtime_options(runtime):
    cfg = runtime if isinstance(runtime, dict) else {}
    exe_names = tuple(str(x) for x in (cfg.get("exeNames") or ("serverapp.exe",)))
    trace_dir = str(cfg.get("traceDir") or "Server/Bin/ChangeViewerTrace")
    default_exe = str(cfg.get("defaultExe") or "ServerApp.exe")
    source_roots = tuple(str(x) for x in cfg["sourceRoots"]) if cfg.get("sourceRoots") else ("Core", "Server")
    return exe_names, trace_dir, default_exe, source_roots


def _discover_processes(root, runtime=None):
    root = os.path.realpath(root)
    exe_names, trace_rel, default_exe, source_roots = _runtime_options(runtime)
    directory = os.path.normpath(os.path.join(root, *trace_rel.replace("\\", "/").split("/")))
    win = Windows() if os.name == "nt" else None
    processes = {}
    if win is not None:
        for process_id in win.process_ids(exe_names):
            proc = win.project_process(process_id, _normal(root))
            if proc:
                proc["running"] = True
                proc["logAvailable"] = False
                processes[process_id, int(proc["runId"])] = proc
    _discover(directory, processes, win, default_exe)
    for proc in processes.values():
        proc.setdefault("available", False)
        proc.setdefault("logAvailable", False)
    ordered = sorted(processes.values(), key=lambda p: (p["running"], int(p["runId"])), reverse=True)
    return directory, win, processes, ordered, source_roots


def _default_process(ordered):
    """기본 선택 시 ① 실행 중 프로세스 → ② .cvtrace가 있는 최신 기록 → ③ 최신 로그만 기록 순으로 고른다."""
    for proc in ordered:
        if proc.get("running"):
            return proc
    for proc in ordered:
        if proc.get("available"):
            return proc
    return next(iter(ordered), None)


def current(root, query, runtime=None):
    pid, run, page = _query(query)
    directory, win, processes, ordered, source_roots = _discover_processes(root, runtime)
    result = {"supported": win is not None, "processes": ordered, "selected": None, "events": [], "parents": [],
              "logAvailable": False, "logCounts": {"total": 0, "INFO": 0, "WARNING": 0, "ERROR": 0}, "logMarkers": []}
    chosen = processes.get((pid, run)) if pid is not None else _default_process(ordered)
    if chosen is None:
        return result
    pid, run = chosen["pid"], int(chosen["runId"])
    result["selected"] = {"pid": pid, "runId": str(run)}
    if chosen["available"]:
        name = f"{run}-{pid}.cvtrace"
        try:
            with _trace_file(directory, name, win) as file:
                if _valid_header(file, pid, run):
                    result.update(_page(file, os.path.join(directory, name), run, page, query.get("signature"), source_roots))
                else:
                    chosen["available"] = False
        except OSError:
            chosen["available"] = False
    if chosen.get("logAvailable"):
        try:
            entries, counts, _, _ = _parse_log_entries(directory, run, pid, win)
            result["logAvailable"] = True
            result["logCounts"] = {"total": len(entries), **counts}
            markers = [e for e in entries if e["traceSeq"] > 0]
            if len(markers) > 400:
                priority = [e for e in markers if e["level"] in ("ERROR", "WARNING")]
                others = [e for e in markers if e["level"] == "INFO"]
                markers = (priority[:400] + others[-max(0, 400 - len(priority)):])
                markers.sort(key=lambda e: (e["traceSeq"], e["seq"]))
            result["logMarkers"] = markers
        except OSError:
            chosen["logAvailable"] = False
    return result


def logs(root, query, runtime=None):
    pid = _number(query, "pid", U32_MAX)
    run = _number(query, "runId")
    if (pid is None) != (run is None):
        raise RuntimeQueryError("PID와 실행 시작 시각을 함께 지정해야 합니다.")
    level = str(query.get("level") or "").upper()
    if level and level not in LOG_LEVELS:
        raise RuntimeQueryError("로그 레벨은 INFO, WARNING, ERROR 중 하나여야 합니다.")
    search = str(query.get("q") or "").strip()
    if len(search) > 200:
        raise RuntimeQueryError("검색어는 200자 이하로 입력해 주세요.")
    limit = _number(query, "limit", 1000) or 200
    previous = query.get("signature") or ""

    directory, win, processes, ordered, _ = _discover_processes(root, runtime)
    chosen = processes.get((pid, run)) if pid is not None else _default_process(ordered)
    empty = {"selected": None, "logAvailable": False, "unchanged": False, "signature": "",
             "total": 0, "filteredTotal": 0, "truncated": False,
             "counts": {"INFO": 0, "WARNING": 0, "ERROR": 0}, "logs": []}
    if chosen is None:
        return empty
    pid, run = chosen["pid"], int(chosen["runId"])
    empty["selected"] = {"pid": pid, "runId": str(run)}
    if not chosen.get("logAvailable"):
        return empty
    try:
        entries, counts, truncated, sig_key = _parse_log_entries(directory, run, pid, win)
    except OSError:
        return empty
    key = f"{sig_key}:{level}:{search}:{limit}"
    signature = hashlib.blake2b(key.encode("utf-8"), digest_size=12).hexdigest()
    if signature == previous:
        return {"selected": empty["selected"], "logAvailable": True, "unchanged": True, "signature": signature,
                "total": len(entries), "counts": counts, "truncated": truncated}
    needle = search.casefold()
    filtered = [
        e for e in entries
        if (not level or e["level"] == level)
        and (not needle or needle in e["msg"].casefold() or needle in e["level"].casefold()
             or needle in e["objectId"].casefold() or needle == str(e["seq"]))
    ]
    filtered.reverse()
    return {
        "selected": empty["selected"],
        "logAvailable": True,
        "unchanged": False,
        "signature": signature,
        "total": len(entries),
        "filteredTotal": len(filtered),
        "truncated": truncated,
        "counts": counts,
        "logs": filtered[:limit],
    }

