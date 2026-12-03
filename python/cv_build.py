"""빌드 확인: Git 노드(커밋·지금 작업)의 코드 상태를 %TEMP% 분리 복사본에서 빌드하고 결과를 저장한다.

MSBuild·dotnet 외의 도구(CMake, npm, Python, Cargo, Go, 사용자 명령)는 cv_buildtools가 고른 명령을
같은 분리 복사본에서 차례로 실행하고, 출력에서 file:line 형식의 오류·경고를 뽑는다.

이 모듈이 맡는 일
- 결과 키: 내용 기준 `content:<sha1>`. 파일 경로와 Git blob 해시, 복사하는 무시 파일(copyIgnored)의 해시,
  빌드 설정으로 만든다. 그래서 변경 없는 지금 작업과 커밋 직후의 지금 작업은 HEAD 커밋과 같은 키가 되어
  같은 결과를 함께 쓴다(따로 'HEAD로 취급' 규칙을 두지 않는다).
- 복사본: 커밋은 `git archive` tar를 항목마다 검사하며 풀고, 지금 작업은 Git이 무시하지 않는 파일을 복사한다.
  원본 작업 폴더와 실제 Bin 폴더는 건드리지 않는다. 끝나면(성공·실패·중지·오류 모두) 복사본을 지운다.
- MSBuild 실행: 구성마다 차례로, 창 없이 실행한다. TMP·TEMP를 복사본 안으로 돌려 cl.exe의 임시 파일도
  복사본 안에만 생기게 한다. Job Object에 넣어 중지하거나 서버가 꺼지면 cl·link까지 함께 끝난다.
- 진단 파싱: 파일 로거 출력의 오류·경고 줄을 저장소 상대 경로로 바꾸고, 구성 사이의 같은 진단을 합친다.
- 결과 저장: .cache/builds.json(프로젝트별 최근 200개). 다른 ChangeViewer 프로세스와는 .cache/build.lock으로 나눈다.

PowerShell은 쓰지 않는다. 프로세스 정리는 Job Object로 하고, 그게 안 될 때만 taskkill.exe를 직접 실행한다.
"""
import collections
import ctypes
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import traceback
from ctypes import wintypes

import cv_buildtools
import cv_git

FIXED_MSBUILD = r"C:\Program Files\Microsoft Visual Studio\18\Community\MSBuild\Current\Bin\amd64\MSBuild.exe"
FIXED_DOTNET = r"C:\Program Files\dotnet\dotnet.exe"
KEEP_RESULTS = 200       # 프로젝트별로 남기는 결과 수
MAX_DIAGNOSTICS = 1000   # 결과 하나에 저장하는 진단 수 상한(경고가 아주 많을 때 builds.json이 커지지 않게)
MAX_UNPARSED = 50
FAIL_TAIL = 40           # 실패한 구성마다 남기는 로그 마지막 줄 수
JOB_TAIL = 12            # 진행 중 화면에 보여 주는 최근 줄 수
HIDDEN_CODES = ("MSB8029",)  # 복사본이 %TEMP% 아래라 항상 나는 중간 폴더 경고. 목록에서 빼고 개수만 남긴다.
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_SEV = r"(?P<sev>(?:fatal |command line )?(?:error|warning))(?:\s+(?P<code>[A-Za-z]+\d+))?\s*:\s*(?P<msg>.*)$"
_FILE_RE = re.compile(r"^\s*(?:\d+>)?(?P<file>.+?)\((?P<line>\d+)(?:,(?P<col>\d+))?(?:,\d+,\d+)?\)\s*:\s*" + _SEV)
_ORIGIN_RE = re.compile(r"^\s*(?:\d+>)?(?P<origin>.+?)\s*:\s*" + _SEV)
_PROJECT_RE = re.compile(r"^(?P<msg>.*?)\s+\[(?P<proj>[^\[\]]+\.(?:vcxproj|csproj|sln))\]\s*$", re.I)
_ERROR_WORD = re.compile(r"\berror\b", re.I)
PROTOCOL_NOTE = ("Protocol 스키마 확인 실패: 지금 Protocol/build의 확인 파일과 이 상태의 스키마가 다릅니다"
                 "(옛 커밋이면 정상일 수 있음)")


class BuildBusy(Exception):
    """빌드를 시작·중지할 수 없는 상태(서버는 409로 돌려준다)."""


class _Fail(Exception):
    """빌드를 끝까지 하지 못한 이유(state "error"의 reason으로 그대로 쓴다)."""


class _Cancelled(Exception):
    pass


def _now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------- Windows API(ctypes)

if os.name == "nt":
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _k32.CreateJobObjectW.restype = wintypes.HANDLE
    _k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    _k32.SetInformationJobObject.restype = wintypes.BOOL
    _k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    _k32.AssignProcessToJobObject.restype = wintypes.BOOL
    _k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _k32.TerminateJobObject.restype = wintypes.BOOL
    _k32.CloseHandle.argtypes = [wintypes.HANDLE]
    _k32.CloseHandle.restype = wintypes.BOOL
    _k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _k32.OpenProcess.restype = wintypes.HANDLE
    _k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    _k32.GetExitCodeProcess.restype = wintypes.BOOL
    _k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    _k32.GetProcessTimes.restype = wintypes.BOOL
    for _name in ("GetShortPathNameW", "GetLongPathNameW"):
        getattr(_k32, _name).argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
        getattr(_k32, _name).restype = wintypes.DWORD
else:  # 이 도구는 Windows용이다. 다른 OS에서는 import만 되게 둔다.
    _k32 = None


class _BasicLimit(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD)]


class _IoCounters(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                               "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class _ExtendedLimit(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", _BasicLimit), ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


def _job_for(proc):
    """proc를 '핸들을 닫으면 안의 프로세스가 모두 끝나는' Job Object에 넣는다. 실패하면 None."""
    if _k32 is None:
        return None
    handle = _k32.CreateJobObjectW(None, None)
    if not handle:
        return None
    try:
        info = _ExtendedLimit()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = _k32.SetInformationJobObject(handle, 9, ctypes.byref(info), ctypes.sizeof(info))  # 9: 확장 제한 정보
        ok = ok and _k32.AssignProcessToJobObject(handle, int(proc._handle))
    except Exception:  # 등록 실패는 taskkill 경로로 대신한다(빌드는 계속 관리된다)
        ok = False
    if not ok:
        _k32.CloseHandle(handle)
        return None
    return handle


def _pid_alive(pid, since_ms=None):
    """PID가 살아 있는지. since_ms를 주면 그 뒤에 새로 시작한 프로세스(PID 재사용)는 죽은 것으로 본다."""
    if _k32 is None:
        return True
    handle = _k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() == 5  # 접근 거부면 다른 사용자의 살아 있는 프로세스다
    try:
        code = wintypes.DWORD()
        if _k32.GetExitCodeProcess(handle, ctypes.byref(code)) and code.value != 259:  # STILL_ACTIVE
            return False
        times = [wintypes.FILETIME() for _ in range(4)]
        if since_ms and _k32.GetProcessTimes(handle, *[ctypes.byref(t) for t in times]):
            created = (times[0].dwHighDateTime << 32 | times[0].dwLowDateTime) // 10000 - 11644473600000
            if created > since_ms + 2000:  # 잠금을 만든 뒤에 시작한 프로세스: 같은 PID를 받은 다른 프로그램
                return False
        return True
    finally:
        _k32.CloseHandle(handle)


def _path_forms(path):
    """같은 폴더를 가리키는 긴 경로·8.3 짧은 경로를 normcase한 목록(긴 것부터). 로그의 경로 비교에 쓴다."""
    forms = {os.path.normcase(os.path.normpath(path))}
    if _k32 is not None:
        for fn in (_k32.GetShortPathNameW, _k32.GetLongPathNameW):
            buf = ctypes.create_unicode_buffer(1024)
            n = fn(path, buf, 1024)
            if 0 < n < 1024:
                forms.add(os.path.normcase(os.path.normpath(buf.value)))
    return sorted(forms, key=len, reverse=True)


def _under(path, base):
    path, base = os.path.normcase(os.path.normpath(path)), os.path.normcase(os.path.normpath(base))
    return path.startswith(base.rstrip("\\/") + os.sep)


# ---------------------------------------------------------------- 결과 키

def blob_sha1(data):
    """Git blob 해시와 같은 값(git hash-object와 같다)."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


_DISK = {}  # (절대 경로, 그냥 sha1 여부) → ((mtime_ns, 크기), 해시)
_DISK_LOCK = threading.Lock()
_KEY_CACHE = {}


def _disk_hash(path, plain=False):
    """디스크 파일의 Git blob 해시(plain이면 그냥 sha1). (수정 시각, 크기)가 같으면 다시 읽지 않는다. 없으면 None."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    stamp = (st.st_mtime_ns, st.st_size)
    with _DISK_LOCK:
        cached = _DISK.get((path, plain))
    if cached and cached[0] == stamp:
        return cached[1]
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError:
        return None
    digest = hashlib.sha1(data).hexdigest() if plain else blob_sha1(data)
    with _DISK_LOCK:
        if len(_DISK) > 50000:
            _DISK.clear()
        _DISK[(path, plain)] = (stamp, digest)
    return digest


def _settings_text(build):
    data = {"solution": build["solution"], "configs": build["configs"], "properties": build["propertiesRaw"]}
    if build.get("tool"):
        data["tool"] = build["tool"]
    if build.get("commands"):
        data["commands"] = build["commands"]
    return "settings:" + json.dumps(data, sort_keys=True)


def content_key(files, ignored, build):
    """files: [(경로, blob 해시)], ignored: [(copyIgnored 경로, sha1 또는 None)]."""
    h = hashlib.sha1()
    for path, blob in sorted(files):
        h.update(f"{path}\0{blob}\n".encode("utf-8"))
    for rel, digest in ignored:
        h.update(f"ignored:{rel}\0{digest or '-'}\n".encode("utf-8"))
    h.update(_settings_text(build).encode("utf-8"))
    return "content:" + h.hexdigest()


def _ignored_now(root, build):
    return [(rel, _disk_hash(os.path.join(root, rel), plain=True)) for rel in build["copyIgnored"]]


def commit_keys(root, build, shas):
    """커밋 sha → 결과 키. 커밋 내용은 바뀌지 않으므로 (sha, 무시 파일 해시, 설정)이 같으면 다시 계산하지 않는다."""
    ignored = tuple(_ignored_now(root, build))
    settings = _settings_text(build)
    result, todo = {}, []
    for sha in shas:
        cached = _KEY_CACHE.get((sha, ignored, settings))
        if cached:
            result[sha] = cached
        else:
            todo.append(sha)
    if todo:
        if len(_KEY_CACHE) > 5000:
            _KEY_CACHE.clear()
        for sha, files in cv_git.commit_blobs(root, todo).items():
            result[sha] = _KEY_CACHE[(sha, ignored, settings)] = content_key(files, ignored, build)
    return result


def worktree_key(root, build, *, head_sha=None, entries=None):
    """지금 작업의 결과 키(타임라인 표시용). HEAD의 파일 목록에 git status의 변경을 디스크 내용으로 덮어쓴다."""
    head = cv_git.head(root) if head_sha is None else head_sha
    files = dict(cv_git.commit_blobs(root, [head]).get(head, [])) if head else {}
    entries = cv_git._status_entries(root) if entries is None else entries
    kept = set()
    for path, status in entries:
        if status != "D":
            digest = _disk_hash(os.path.join(root, path))
            if digest:
                files[path] = digest
                kept.add(path)
    for path, status in entries:
        if status == "D" and path not in kept:  # 이름 바꾸기 등으로 같은 경로가 다시 생긴 경우는 남긴다
            files.pop(path, None)
    return content_key(files.items(), _ignored_now(root, build), build)


# ---------------------------------------------------------------- MSBuild 위치

def find_msbuild(build):
    """config의 msbuild → vswhere → 고정 경로 순서로 찾는다. 못 찾으면 None."""
    if build.get("msbuild") and os.path.isfile(build["msbuild"]):
        return build["msbuild"]
    vswhere = os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                           "Microsoft Visual Studio", "Installer", "vswhere.exe")
    if os.path.isfile(vswhere):
        try:
            proc = subprocess.run([vswhere, "-latest", "-requires", "Microsoft.Component.MSBuild", "-utf8",
                                   "-find", r"MSBuild\**\Bin\amd64\MSBuild.exe"], capture_output=True,
                                  stdin=subprocess.DEVNULL, creationflags=_NO_WINDOW, timeout=60)
            for line in proc.stdout.decode("utf-8", "replace").splitlines():
                if line.strip() and os.path.isfile(line.strip()):
                    return line.strip()
        except (OSError, subprocess.SubprocessError):
            pass
    return FIXED_MSBUILD if os.path.isfile(FIXED_MSBUILD) else None


def find_dotnet():
    """PATH의 dotnet 또는 기본 설치 경로에서 dotnet.exe를 찾는다. 못 찾으면 None."""
    found = shutil.which("dotnet")
    if found and os.path.isfile(found):
        return found
    return FIXED_DOTNET if os.path.isfile(FIXED_DOTNET) else None


# ---------------------------------------------------------------- 진단 파싱

class LogParser:
    """복사본 경로를 알고 로그 줄을 진단으로 바꾼다. file_map은 그 상태의 파일 목록(소문자 → 원래 경로)."""

    default_base = None  # MSBuild 밖 도구: 상대 경로를 이 폴더(복사본 src) 기준으로 읽는다

    def __init__(self, src, file_map):
        self.forms = _path_forms(src)
        self.file_map = file_map
        # 메시지 안 경로는 \ 와 / 어느 쪽으로도 쓰일 수 있다
        alternatives = (r"[\\/]".join(re.escape(part) for part in f.split("\\")) for f in self.forms)
        self._prefix = re.compile("(?:" + "|".join(alternatives) + r")[\\/]", re.I)

    def rel(self, text, base_dir=None, listed_only=True):
        """복사본 src 아래이면서 그 상태의 파일 목록에 있는 경로면 저장소 상대 경로('/' 구분, 원래 대소문자).

        목록에 없는 파일(빌드가 만든 파일, 복사한 무시 파일)은 화면이 /api/source로 열 수 없으므로 None이다.
        listed_only=False(진단의 project)면 목록에 없어도 src 아래면 상대 경로로 바꾼다.
        """
        p = text.strip().strip('"')
        if not re.match(r"^(?:[A-Za-z]:[\\/]|\\\\)", p):
            if not base_dir:
                return None
            p = os.path.join(base_dir, p)
        plain = os.path.normpath(p)
        norm = os.path.normcase(plain)
        for form in self.forms:
            if norm.startswith(form + os.sep):
                rel = norm[len(form) + 1:].replace("\\", "/")
                if rel in self.file_map or listed_only:
                    return self.file_map.get(rel)
                return plain[len(form) + 1:].replace("\\", "/") if len(plain) == len(norm) else rel
        return None

    def _garbled_rel(self, text, listed_only=True):
        """글자가 깨진 경로(아래 _GARBLED 설명)에서 복사본 아래 상대 경로를 꺼낸다.

        경로 자체가 깨졌고 복사본 폴더 이름(cv_build_*\\src) 뒤가 남아 있을 때만 쓴다.
        정상 경로는 rel()이 이미 처리하므로, 여기까지 온 정상 경로는 복사본 밖 파일이다.
        """
        if not is_garbled(text):
            return None
        m = _COPY_TAIL.search(text.strip().strip('"'))
        if not m:
            return None
        tail = m.group(1).replace("\\", "/")
        found = self.file_map.get(tail.lower())
        return found if found or listed_only else tail

    def clean(self, message):
        """메시지 안의 복사본 경로를 저장소 상대 경로로 줄인다(복사본은 빌드 뒤 지워지므로)."""
        return self._prefix.sub("", message)

    def _generic(self, line, pending):
        """gcc/clang/go/rustc/pytest/tsc 형식의 한 줄 → 진단(dict) 또는 None. pending은 rustc의 앞 줄."""
        m = _GNU_RE.match(line)
        sev, msg, code = None, None, None
        if m:
            sev, msg, code = m.group("sev"), m.group("msg"), m.group("code")
        else:
            m = _GO_RE.match(line) or _PYFILE_RE.match(line) or _PYTRACE_RE.match(line)
            if m:
                sev, msg = "error", m.groupdict().get("msg") or "Python 오류 위치(자세한 내용은 로그)"
            else:
                m = _RUST_AT.match(line)
                if m and pending:
                    sev, code, msg = pending
        if not m:
            return None
        raw_file = m.group("file").strip()
        rel = self.rel(raw_file, self.default_base)
        if rel is None:
            return None
        col = m.groupdict().get("col")
        return {"severity": "error" if "error" in sev else "warning", "code": code, "message": self.clean(msg.strip()),
                "file": rel, "rawFile": None, "line": int(m.group("line")), "col": int(col) if col else None,
                "project": None, "env": False, "garbled": False}

    def parse(self, text, generic=False):
        """로그 전체 → (진단 목록, unparsed 줄, 숨긴 경고 개수)."""
        diags, unparsed, hidden = [], [], collections.Counter()
        pending = None
        for raw in text.splitlines():
            line = raw.rstrip()
            if not line.strip():
                continue
            if generic:
                head = _RUST_HEAD.match(line)
                if head:
                    pending = (head.group("sev"), head.group("code"), head.group("msg"))
                    continue
                found = self._generic(line, pending)
                if found:
                    diags.append(found)
                    pending = None
                    continue
            m = _FILE_RE.match(line)
            origin = None
            if not m:
                m = _ORIGIN_RE.match(line)
                origin = m.group("origin").strip() if m else None
            if not m:
                if _ERROR_WORD.search(line):
                    unparsed.append(self.clean(line.strip()))
                continue
            code = m.group("code")
            if code in HIDDEN_CODES:
                hidden[code] += 1
                continue
            message, project = m.group("msg").strip(), None
            pm = _PROJECT_RE.match(message)
            if pm:
                message, project = pm.group("msg").strip(), pm.group("proj")
            proj_dir = os.path.dirname(project) if project else None
            garbled = False
            if origin is None:
                raw_file = m.group("file").strip()
                rel = self.rel(raw_file, proj_dir or self.default_base)
                if rel is None:
                    rel = self._garbled_rel(raw_file)
                    garbled = rel is not None
                line_no, col = int(m.group("line")), (int(m.group("col")) if m.group("col") else None)
            else:
                raw_file, rel, line_no, col = origin, None, None, None
            message = self.clean(message)
            if project and garbled:
                project = (self._garbled_rel(project, listed_only=False) or project)
            elif project:
                project = self.rel(project, listed_only=False) or project
            if garbled:
                message = _COPY_PREFIX.sub("", message)
            diags.append({"severity": "error" if "error" in m.group("sev") else "warning", "code": code,
                          "message": message, "file": rel, "rawFile": None if rel else raw_file,
                          "line": line_no, "col": col, "project": project,
                          "env": "protocol_state.py" in message, "garbled": garbled})
        return diags, unparsed, hidden


# UTF-8 한글을 CP949로 잘못 읽으면 "?ы븿 ?뚯씪"처럼 '?'와 한글이 붙은 글자가 된다.
# 2026-11-15 확인: Release 구성의 C++ 모듈 의존성 검사(MSB8074가 함께 남음)가 헤더를 못 찾을 때
# C1083 메시지가 이렇게 깨져서 로그에 남았다. '?' 자리의 바이트는 이미 사라져 원래 글자로 되돌릴 수 없다.
# 이때는 줄 전체가 깨져 경로의 사용자 이름(한글)도 깨지지만, 복사본 아래의 상대 경로(영문)는 남는다.
# 깨진 글자에는 한글 말고 키릴 문자 등도 섞이므로 '?' 옆의 ASCII가 아닌 글자를 본다.
# 정상 메시지에도 '정말?' 같은 문장이 있을 수 있으므로 메시지로는 판정하지 않고, 경로가 깨진 경우만 본다.
_GARBLED = re.compile(r"\?[^\x00-\x7f]|[^\x00-\x7f]\?")
_COPY_TAIL = re.compile(r"[\\/]cv_build_[^\\/]+[\\/]src[\\/](.+)$")
_COPY_PREFIX = re.compile(r"[^\s'\"]*[\\/]cv_build_[^\\/\s]+[\\/]src[\\/]")


_GNU_RE = re.compile(r"^\s*(?P<file>(?:[A-Za-z]:)?[^:\s(][^:(]*?):(?P<line>\d+)(?::(?P<col>\d+))?:\s*"
                     r"(?P<sev>(?:fatal )?(?:error|warning))(?:\[(?P<code>[^\]]+)\])?\s*:?\s*(?P<msg>.*)$", re.I)
_GO_RE = re.compile(r"^\s*(?P<file>(?:[A-Za-z]:)?[^:\s]+\.go):(?P<line>\d+):(?P<col>\d+): (?P<msg>.+)$")
_PYFILE_RE = re.compile(r"^\s*(?P<file>(?:[A-Za-z]:)?[^:\s]+\.py):(?P<line>\d+): (?P<msg>\w*(?:Error|Exception)\b.*)$")
_PYTRACE_RE = re.compile(r'^\s*File "(?P<file>[^"]+)", line (?P<line>\d+)')
_RUST_HEAD = re.compile(r"^(?P<sev>error|warning)(?:\[(?P<code>[^\]]+)\])?: (?P<msg>.+)$")
_RUST_AT = re.compile(r"^\s*--> (?P<file>.+?):(?P<line>\d+):(?P<col>\d+)\s*$")


def is_garbled(text):
    return bool(_GARBLED.search(text or ""))


def merge_diagnostics(per_config):
    """[(구성 이름, 진단 목록)] → 합친 진단 목록. 오류를 먼저, 그 안에서는 처음 나온 순서.

    같은 진단이 여러 구성에서 나오면 하나로 합치고 configs에 구성 이름을 모은다.
    글자가 깨진 진단(garbled, LogParser가 표시)은 먼저 같은 구성 안에서 묶은 뒤, 같은 위치
    (심각도·코드·파일·줄·칸)에서 그 구성이 아직 들어 있지 않은 정상 진단이 정확히 하나일 때만 거기에 합친다.
    그렇지 않으면 따로 남기고 garbled 표시를 유지한다(다른 진단을 잘못 합쳐 오류가 사라지지 않게).
    """
    order = {name: i for i, (name, _) in enumerate(per_config)}
    merged = {}
    seq = [0]

    def add(key, d, name, n, garbled):
        item = merged.get(key)
        if item is None:
            item = merged[key] = dict(d, configs=[], per={}, garbled=garbled, seq=seq[0])
            seq[0] += 1
        if name not in item["configs"]:
            item["configs"].append(name)
        item["per"][name] = item["per"].get(name, 0) + n

    def full_key(d):
        return (d["severity"], d["code"], d["file"], d["rawFile"], d["line"], d["col"], d["message"])

    pending = []
    for name, diags in per_config:
        groups = {}
        for d in diags:
            if d.get("garbled"):
                group = groups.setdefault(full_key(d), [d, 0])
                group[1] += 1
            else:
                add(full_key(d), d, name, 1, False)
        pending += [(name, d, n) for d, n in groups.values()]
    for name, d, n in pending:
        place = full_key(d)[:6]
        targets = [k for k, m in merged.items() if not m["garbled"] and k[:6] == place and name not in m["configs"]]
        if len(targets) == 1:
            add(targets[0], d, name, n, False)
        else:
            add(full_key(d), d, name, n, True)
    result = sorted(merged.values(), key=lambda d: (0 if d["severity"] == "error" else 1, d["seq"]))
    for i, d in enumerate(result):
        d.pop("seq")
        d["configs"].sort(key=lambda c: order.get(c, len(order)))
        # 같은 구성 안의 반복(같은 헤더 경고가 여러 번 포함됨 등)은 count, 구성 사이 반복은 configs로 센다
        d["count"] = max(d.pop("per").values())
        d["i"] = i
    return result


class _LogTail:
    """빌드 중인 로그 파일에서 새로 쓰인 줄만 읽어 최근 몇 줄을 유지한다."""

    def __init__(self, path):
        self.path = path
        self.offset = 0
        self.partial = b""
        self.lines = collections.deque(maxlen=JOB_TAIL)

    def read(self):
        try:
            with open(self.path, "rb") as f:
                f.seek(self.offset)
                data = f.read()
        except OSError:
            return None
        if not data:
            return None
        self.offset += len(data)
        data = self.partial + data
        if self.offset == len(data) and data.startswith(b"\xef\xbb\xbf"):
            data = data[3:]
        *done, self.partial = data.split(b"\n")
        for line in done:
            text = line.decode("utf-8", "replace").rstrip()
            if text.strip():
                self.lines.append(text)
        return list(self.lines)


def _read_log(path):
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8-sig", "replace")
    except OSError:
        return ""


# ---------------------------------------------------------------- 결과 요약

def _taskkill(proc):
    """Job Object를 쓰지 못한 경우의 대안: taskkill.exe로 프로세스 트리를 끝낸다(PowerShell은 쓰지 않는다)."""
    if proc is None or proc.poll() is not None:
        return
    if os.name != "nt":
        try:
            proc.kill()
        except OSError:
            pass
        return
    taskkill = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "taskkill.exe")
    try:
        subprocess.run([taskkill, "/PID", str(proc.pid), "/T", "/F"], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=_NO_WINDOW, timeout=30)
    except (OSError, subprocess.SubprocessError):
        pass


SUMMARY_FIELDS = ("id", "state", "startedAt", "finishedAt", "durationMs", "errors", "warnings", "configs", "reason")


def summary(result):
    return {k: result.get(k) for k in SUMMARY_FIELDS}


# ---------------------------------------------------------------- 빌드 관리

class BuildManager:
    """서버 전체에서 빌드를 한 번에 하나만 돌리고, 결과를 builds.json에 저장·조회한다."""

    def __init__(self, cache_dir):
        self.cache_dir = cache_dir
        self.store_path = os.path.join(cache_dir, "builds.json")
        self.lock_path = os.path.join(cache_dir, "build.lock")
        self.run_lock = threading.Lock()    # 이 서버 안에서 빌드 하나
        self.state_lock = threading.Lock()  # job 사전과 프로세스 핸들(빌드 스레드가 쓰고 요청 스레드가 읽는다)
        self.store_lock = threading.Lock()
        self.job = None
        self._ctl = None
        self._store_cache = None

    # -- 결과 저장

    def _read_store(self):
        try:
            st = os.stat(self.store_path)
            stamp = (st.st_mtime_ns, st.st_size)
        except OSError:
            return {"version": 1, "projects": {}}
        if self._store_cache and self._store_cache[0] == stamp:
            return self._store_cache[1]
        try:
            with open(self.store_path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = None
        if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("projects"), dict):
            data = {"version": 1, "projects": {}}
        self._store_cache = (stamp, data)
        return data

    def _save(self, result):
        with self.store_lock:
            # 다른 ChangeViewer 프로세스가 쓴 결과를 잃지 않도록 쓰기 직전에 다시 읽고 합친다
            self._store_cache = None
            data = self._read_store()
            projects = dict(data["projects"])
            items = list(projects.get(result["project"], [])) + [result]
            projects[result["project"]] = items[-KEEP_RESULTS:]
            data = {"version": 1, "projects": projects}
            os.makedirs(self.cache_dir, exist_ok=True)
            tmp = f"{self.store_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            for attempt in range(20):
                try:
                    os.replace(tmp, self.store_path)
                    break
                except PermissionError:  # 다른 ChangeViewer가 그 순간 읽고 있으면 Windows는 바꾸기를 막는다
                    if attempt == 19:
                        raise
                    time.sleep(0.25)
            self._store_cache = None

    def results(self, project):
        with self.store_lock:
            return list(self._read_store()["projects"].get(project, []))

    def latest_by_key(self, project):
        """결과 키 → 그 키의 가장 최근 결과."""
        latest = {}
        for r in self.results(project):
            if r.get("key") and (r["key"] not in latest or r["finishedAt"] >= latest[r["key"]]["finishedAt"]):
                latest[r["key"]] = r
        return latest

    def last(self, project):
        items = self.results(project)
        return max(items, key=lambda r: r.get("finishedAt") or 0) if items else None

    def result(self, project, result_id):
        return next((r for r in self.results(project) if r.get("id") == result_id), None)

    # -- 진행 상태

    def snapshot(self):
        with self.state_lock:
            if not self.job:
                return None
            job = dict(self.job)
            job["logTail"] = list(job["logTail"])
            return job

    def _set(self, job, **fields):
        with self.state_lock:
            job.update(fields)

    # -- 잠금

    def _take_file_lock(self):
        os.makedirs(self.cache_dir, exist_ok=True)
        for _ in range(2):
            try:
                fd = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                pid, since, age = None, None, 0.0
                try:
                    with open(self.lock_path, encoding="ascii", errors="replace") as f:
                        words = f.read().split() + ["", ""]
                    pid = int(words[0]) if words[0].isdigit() else None
                    since = int(words[1]) if words[1].isdigit() else None
                    age = time.time() - os.path.getmtime(self.lock_path)
                except OSError:
                    continue  # 그 사이 지워졌다: 다시 잡아 본다
                if pid is None and age < 10:
                    raise BuildBusy("다른 ChangeViewer가 빌드를 시작하는 중입니다.")  # 막 만들어 아직 PID를 쓰기 전
                if pid is not None and pid != os.getpid() and _pid_alive(pid, since):
                    raise BuildBusy("다른 ChangeViewer가 빌드 중입니다.")
                try:
                    os.remove(self.lock_path)  # 꺼진 프로세스가 남긴 잠금
                except OSError:
                    pass
                continue
            with os.fdopen(fd, "w", encoding="ascii") as f:
                f.write(f"{os.getpid()} {_now_ms()}\n")
            return
        raise BuildBusy("빌드 잠금(.cache/build.lock)을 잡지 못했습니다.")

    def _release_file_lock(self):
        try:
            os.remove(self.lock_path)
        except OSError:
            pass

    # -- 시작·중지

    def start(self, project, root, build, node_id, sha, title, key):
        """빌드를 백그라운드로 시작하고 Job을 돌려준다. 진행 중이면 BuildBusy."""
        if not self.run_lock.acquire(blocking=False):
            raise BuildBusy("빌드가 이미 진행 중입니다.")
        try:
            self._take_file_lock()
        except BaseException:
            self.run_lock.release()
            raise
        job = {"id": secrets.token_hex(8), "project": project, "nodeId": node_id, "sha": sha, "title": title,
               "startedAt": _now_ms(), "phase": "copy", "config": None, "configIndex": 0,
               "configCount": len(build["configs"]), "logTail": []}
        ctl = {"cancelled": False, "proc": None, "job": None}
        ctx = {"root": root, "build": build, "node": node_id, "sha": sha, "key": key, "copy_dir": None}
        with self.state_lock:
            self.job, self._ctl = job, ctl
            # 빌드가 바로 실패하면 스레드가 job을 먼저 비울 수 있으므로 응답할 사본을 시작 전에 만든다
            first = dict(job, logTail=[])
        try:
            threading.Thread(target=self._worker, args=(ctx, job, ctl), name="cv-build", daemon=True).start()
        except BaseException:
            with self.state_lock:
                self.job = self._ctl = None
            self._release_file_lock()
            self.run_lock.release()
            raise
        return first

    def cancel(self, project):
        with self.state_lock:
            if not self.job or self.job["project"] != project:
                raise BuildBusy("진행 중인 빌드가 없습니다.")
            self._ctl["cancelled"] = True
            leftover = self._kill(self._ctl)
        _taskkill(leftover)  # 오래 걸릴 수 있어 잠금 밖에서(그동안 상태 조회가 멈추지 않게)
        return {"ok": True}

    @staticmethod
    def _kill(ctl):
        """state_lock 안에서 부른다. Job Object로 끝내고, Job이 없으면 taskkill로 끝낼 프로세스를 돌려준다.

        Job 핸들은 _run_msbuild가 잠금 안에서 목록에서 뺀 뒤에 닫으므로 잠금 안에서만 쓴다.
        """
        if ctl["job"] and _k32 is not None and _k32.TerminateJobObject(ctl["job"], 1):
            return None
        return ctl["proc"]

    # -- 빌드 스레드

    def _worker(self, ctx, job, ctl):
        build = ctx["build"]
        result = {"id": job["id"], "project": job["project"], "nodeId": job["nodeId"], "sha": job["sha"],
                  "title": job["title"], "key": ctx["key"], "state": "error", "reason": None,
                  "startedAt": job["startedAt"], "finishedAt": None, "durationMs": 0, "errors": 0, "warnings": 0,
                  "configs": [{"name": c, "state": None, "errors": 0, "warnings": 0, "durationMs": 0}
                              for c in build["configs"]],
                  "diagnostics": [], "unparsed": [], "hiddenWarnings": {}, "logTail": {}, "notes": []}
        try:
            self._build(ctx, job, ctl, result)
        except _Cancelled:
            result["state"], result["reason"] = "cancelled", "사용자가 중지했습니다."
        except _Fail as exc:
            result["state"], result["reason"] = "error", (str(exc).splitlines() or [""])[0]
        except Exception as exc:  # 예상하지 못한 실패도 결과로 남기고 잠금을 푼다(reason은 한 줄)
            result["state"], result["reason"] = "error", f"{type(exc).__name__}: " + (str(exc).splitlines() or [""])[0]
        finally:
            try:
                self._set(job, phase="cleanup", config=None)
                if ctx["copy_dir"]:
                    self._remove_copy(ctx["copy_dir"], result)
                for c in result["configs"]:
                    if c["state"] is None:  # 중지·오류로 돌리지 못한 구성
                        c["state"] = result["state"] if result["state"] in ("cancelled", "error") else "error"
                result["finishedAt"] = _now_ms()
                result["durationMs"] = result["finishedAt"] - result["startedAt"]
                self._save(result)
            except Exception:  # 저장 실패로 잠금이 남지 않게 한다
                traceback.print_exc()
            finally:
                with self.state_lock:
                    self.job = self._ctl = None
                self._release_file_lock()
                self.run_lock.release()

    def _build(self, ctx, job, ctl, result):
        root, build = ctx["root"], ctx["build"]
        if build.get("tool") in cv_buildtools.GENERIC_TOOLS:
            return self._build_generic(ctx, job, ctl, result)
        use_dotnet = build.get("tool") == "dotnet"
        if use_dotnet:
            tool_exe = find_dotnet()
            if not tool_exe:
                raise _Fail("dotnet CLI를 찾지 못했습니다(PATH 및 기본 설치 경로 모두 없음).")
        else:
            tool_exe = find_msbuild(build)
            if not tool_exe:
                raise _Fail("MSBuild를 찾지 못했습니다(config의 msbuild, vswhere, 기본 경로 모두 없음).")
        copy_dir = ctx["copy_dir"] = tempfile.mkdtemp(prefix="cv_build_")
        src, tmp = os.path.join(copy_dir, "src"), os.path.join(copy_dir, "tmp")
        os.makedirs(src)
        os.makedirs(tmp)
        sln = os.path.normpath(os.path.join(src, build["solution"]))
        logs = [os.path.join(copy_dir, c.replace("|", "_") + ".log") for c in build["configs"]]
        props = [f"-p:{k}={v}" for k, v in build["properties"].items()]
        checked = [copy_dir, sln, *logs, *props, *build["configs"]]
        bad = [v for v in checked if ";" in v or '"' in v] + [v for v in props if "," in v]
        if bad:  # MSBuild 인자에서 ;(속성은 ,도)는 구분자, "는 따옴표라 값이 잘린다
            raise _Fail("경로나 속성 값에 ; \" (속성은 ,도) 가 있어 빌드하지 않았습니다: " + " / ".join(bad))
        if not _under(sln, src):
            raise _Fail(f"솔루션 경로가 저장소 밖을 가리킵니다: {build['solution']}")

        # 1) 복사본
        if ctx["node"] == cv_git.WORKTREE_ID:
            files = self._copy_worktree(root, src, ctl, result)
        else:
            files = self._copy_commit(root, ctx["sha"], copy_dir, src, ctl, result)
        ignored = self._copy_ignored(root, build, src, result)
        result["key"] = content_key(files, ignored, build)  # 실제로 복사한 내용 = 키
        if ctl["cancelled"]:
            raise _Cancelled()
        if not os.path.isfile(sln):
            raise _Fail(f"이 상태에 솔루션 파일이 없습니다: {build['solution']}")

        # 2) 구성마다 MSBuild
        parser = LogParser(src, {p.lower(): p for p, _ in files})
        env = dict(os.environ)
        env["TMP"] = env["TEMP"] = tmp
        env["_MSPDBSRV_ENDPOINT_"] = "cv_" + secrets.token_hex(6)  # 다른 빌드의 PDB 서버와 섞이지 않게
        per_config, unparsed, hidden = [], [], collections.Counter()
        cancelled = False
        for n, (name, log) in enumerate(zip(build["configs"], logs), 1):
            if ctl["cancelled"]:
                cancelled = True
                break
            self._set(job, phase="build", config=name, configIndex=n, logTail=[])
            configuration, _, platform = name.partition("|")
            if use_dotnet:
                cmd = [tool_exe, "msbuild", sln, "-restore", "-m", "-nologo", "-nodeReuse:false", "-noConsoleLogger",
                       f"-p:Configuration={configuration}", *([f"-p:Platform={platform}"] if platform else []), *props,
                       f"-flp:LogFile={log};Encoding=UTF-8;Verbosity=minimal;NoSummary"]
            else:
                cmd = [tool_exe, sln, "-m", "-nologo", "-nodeReuse:false", "-noConsoleLogger",
                       f"-p:Configuration={configuration}", *([f"-p:Platform={platform}"] if platform else []), *props,
                       f"-flp:LogFile={log};Encoding=UTF-8;Verbosity=minimal;NoSummary"]
            started = time.time()
            code = self._run_msbuild(cmd, src, env, log, job, ctl)
            entry = result["configs"][n - 1]
            entry["durationMs"] = int((time.time() - started) * 1000)
            text = _read_log(log)
            diags, lines, counts = parser.parse(text)
            per_config.append((name, diags))
            unparsed += lines
            hidden.update(counts)
            if ctl["cancelled"]:
                entry["state"] = "cancelled"
                cancelled = True
                break
            entry["state"] = "ok" if code == 0 else "fail"
            if code != 0:
                result["logTail"][name] = [line for line in text.splitlines() if line.strip()][-FAIL_TAIL:]

        # 3) 진단 정리
        # 개수와 안내는 저장 상한으로 자르기 전의 전체 목록으로 정한다
        diagnostics = merge_diagnostics(per_config)
        result["errors"] = sum(1 for d in diagnostics if d["severity"] == "error")
        result["warnings"] = sum(1 for d in diagnostics if d["severity"] == "warning")
        for entry in result["configs"]:
            mine = [d for d in diagnostics if entry["name"] in d["configs"]]
            entry["errors"] = sum(1 for d in mine if d["severity"] == "error")
            entry["warnings"] = sum(1 for d in mine if d["severity"] == "warning")
        if any(d["env"] for d in diagnostics) or any("Protocol schema" in line for line in unparsed):
            result["notes"].append(PROTOCOL_NOTE)
        if any(d["garbled"] for d in diagnostics):
            result["notes"].append("일부 진단은 MSBuild 로그에 잘못된 문자 인코딩으로 남아 메시지 글자가 깨졌습니다. "
                                   "파일 위치는 복사본 경로에서 찾았고, 줄·오류 코드는 로그 그대로입니다.")
        if len(diagnostics) > MAX_DIAGNOSTICS:
            result["notes"].append(f"진단이 {len(diagnostics)}개라 앞의 {MAX_DIAGNOSTICS}개만 저장했습니다.")
            diagnostics = diagnostics[:MAX_DIAGNOSTICS]
        result["diagnostics"] = diagnostics
        result["unparsed"] = list(dict.fromkeys(unparsed))[:MAX_UNPARSED]
        result["hiddenWarnings"] = dict(hidden)
        if cancelled:
            raise _Cancelled()
        result["state"] = "fail" if any(c["state"] == "fail" for c in result["configs"]) else "ok"

    def _build_generic(self, ctx, job, ctl, result):
        """MSBuild가 아닌 도구: 구성(=명령 묶음)마다 명령을 차례로 실행하고 출력 로그를 파싱한다."""
        root, build = ctx["root"], ctx["build"]
        copy_dir = ctx["copy_dir"] = tempfile.mkdtemp(prefix="cv_build_")
        src, tmp = os.path.join(copy_dir, "src"), os.path.join(copy_dir, "tmp")
        os.makedirs(src)
        os.makedirs(tmp)
        if ctx["node"] == cv_git.WORKTREE_ID:
            files = self._copy_worktree(root, src, ctl, result)
        else:
            files = self._copy_commit(root, ctx["sha"], copy_dir, src, ctl, result)
        ignored = self._copy_ignored(root, build, src, result)
        result["key"] = content_key(files, ignored, build)
        if ctl["cancelled"]:
            raise _Cancelled()
        parser = LogParser(src, {p.lower(): p for p, _ in files})
        parser.default_base = src
        env = dict(os.environ)
        env["TMP"] = env["TEMP"] = env["TMPDIR"] = tmp
        env.setdefault("CI", "1")
        per_config, unparsed = [], []
        cancelled = False
        for n, name in enumerate(build["configs"], 1):
            if ctl["cancelled"]:
                cancelled = True
                break
            self._set(job, phase="build", config=name, configIndex=n, logTail=[])
            log = os.path.join(copy_dir, f"step{n}.log")
            entry = result["configs"][n - 1]
            started = time.time()
            code = 0
            for step in build["commands"][name]:
                cmd = cv_buildtools.resolve_step(step)
                if cmd is None:
                    with open(log, "a", encoding="utf-8") as f:
                        f.write(f"error: 실행 파일을 찾지 못했습니다: {step[0]}\n")
                    code = 127
                    break
                with open(log, "a", encoding="utf-8") as f:
                    f.write("$ " + " ".join(step) + "\n")
                code = self._run_msbuild(cmd, src, env, log, job, ctl, capture=True,
                                         timeout=build.get("timeout") or 900)
                if code != 0 or ctl["cancelled"]:
                    break
            entry["durationMs"] = int((time.time() - started) * 1000)
            text = _read_log(log)
            diags, lines, _ = parser.parse(text, generic=True)
            per_config.append((name, diags))
            unparsed += lines
            if ctl["cancelled"]:
                entry["state"] = "cancelled"
                cancelled = True
                break
            entry["state"] = "ok" if code == 0 else "fail"
            if code != 0:
                result["logTail"][name] = [line for line in text.splitlines() if line.strip()][-FAIL_TAIL:]
        diagnostics = merge_diagnostics(per_config)
        result["errors"] = sum(1 for d in diagnostics if d["severity"] == "error")
        result["warnings"] = sum(1 for d in diagnostics if d["severity"] == "warning")
        for entry in result["configs"]:
            mine = [d for d in diagnostics if entry["name"] in d["configs"]]
            entry["errors"] = sum(1 for d in mine if d["severity"] == "error")
            entry["warnings"] = sum(1 for d in mine if d["severity"] == "warning")
        result["notes"].append(f"{cv_buildtools.TOOL_LABEL.get(build['tool'], build['tool'])} 명령으로 확인했습니다"
                               + (" (자동 감지)" if build.get("auto") else ""))
        if len(diagnostics) > MAX_DIAGNOSTICS:
            diagnostics = diagnostics[:MAX_DIAGNOSTICS]
        result["diagnostics"] = diagnostics
        result["unparsed"] = list(dict.fromkeys(unparsed))[:MAX_UNPARSED]
        result["hiddenWarnings"] = {}
        if cancelled:
            raise _Cancelled()
        result["state"] = "fail" if any(c["state"] == "fail" for c in result["configs"]) else "ok"

    def _run_msbuild(self, cmd, cwd, env, log, job, ctl, capture=False, timeout=None):
        out = open(log, "ab") if capture else None
        try:
            proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                    stdout=out if capture else subprocess.DEVNULL,
                                    stderr=subprocess.STDOUT if capture else subprocess.DEVNULL,
                                    creationflags=_NO_WINDOW)
        finally:
            if out is not None:
                out.close()
        deadline = time.monotonic() + timeout if timeout else None
        handle = _job_for(proc)
        leftover = None
        with self.state_lock:
            ctl["proc"], ctl["job"] = proc, handle
            if ctl["cancelled"]:  # Popen과 등록 사이에 중지가 들어온 경우
                leftover = self._kill(ctl)
        _taskkill(leftover)
        tail = _LogTail(log)
        try:
            while True:
                try:
                    return proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    if deadline is not None and time.monotonic() > deadline:
                        with self.state_lock:
                            leftover = self._kill(ctl)
                        _taskkill(leftover)
                        try:
                            proc.kill()
                        except OSError:
                            pass
                    lines = tail.read()
                    if lines:
                        self._set(job, logTail=lines)
        finally:
            with self.state_lock:
                ctl["proc"], ctl["job"] = None, None
            if handle:
                _k32.CloseHandle(handle)  # 남은 하위 프로세스(PDB 서버 등)도 여기서 함께 끝난다

    # -- 복사본

    def _copy_commit(self, root, sha, copy_dir, src, ctl, result):
        tar_path = os.path.join(copy_dir, "src.tar")
        cv_git.archive(root, sha, tar_path)
        try:
            rejected = []
            with tarfile.open(tar_path, "r:") as tar:
                for n, member in enumerate(tar):
                    if n % 100 == 0 and ctl["cancelled"]:
                        raise _Cancelled()
                    name = member.name
                    parts = name.replace("\\", "/").split("/")
                    if (not name or name.startswith(("/", "\\")) or ":" in name or ".." in parts
                            or member.issym() or member.islnk() or not (member.isreg() or member.isdir())):
                        rejected.append(name)
                        continue
                    dest = os.path.normpath(os.path.join(src, *[p for p in parts if p not in ("", ".")]))
                    if not _under(dest, src) and dest != os.path.normpath(src):
                        rejected.append(name)
                        continue
                    if member.isdir():
                        os.makedirs(dest, exist_ok=True)
                        continue
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    with tar.extractfile(member) as f, open(dest, "wb") as out:
                        shutil.copyfileobj(f, out)
            if rejected:
                result["notes"].append(f"안전하지 않은 tar 항목 {len(rejected)}개를 풀지 않았습니다: "
                                       + ", ".join(rejected[:5]))
        finally:
            try:
                os.remove(tar_path)
            except OSError:
                pass
        return cv_git.commit_blobs(root, [sha]).get(sha, [])

    def _copy_worktree(self, root, src, ctl, result):
        files, skipped = [], []
        real_root = os.path.realpath(root)
        for n, rel in enumerate(cv_git.worktree_files(root)):
            if n % 50 == 0 and ctl["cancelled"]:
                raise _Cancelled()
            path = os.path.join(root, rel)
            dest = os.path.normpath(os.path.join(src, rel))
            if not _under(os.path.realpath(path), real_root) or not _under(dest, src):
                skipped.append(rel)
                continue
            try:
                with open(path, "rb") as f:
                    data = f.read()
            except OSError:  # 목록을 읽은 뒤 지워졌거나 잠긴 파일
                skipped.append(rel)
                continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as out:
                out.write(data)
            files.append((rel, blob_sha1(data)))
        if skipped:
            result["notes"].append(f"읽지 못했거나 저장소 밖을 가리키는 파일 {len(skipped)}개를 복사하지 않았습니다: "
                                   + ", ".join(skipped[:5]))
        # 줄바꿈 변환(autocrlf·eol 속성)이 있는 저장소에서는 바뀌지 않은 파일도 디스크 바이트 해시가 HEAD blob과
        # 다르다. 표시용 worktree_key와 같은 규칙으로, git status가 '바뀌지 않음'이라고 한 파일은 HEAD blob 해시를
        # 쓴다. status를 복사한 뒤에 읽으므로, 복사 중에 바뀐 파일은 '바뀜'으로 나와 읽은 바이트의 해시를 쓴다.
        head = cv_git.head(root)
        if head:
            committed = dict(cv_git.commit_blobs(root, [head]).get(head, []))
            changed = {path for path, _ in cv_git._status_entries(root)}
            files = [(rel, committed[rel] if rel in committed and rel not in changed else blob)
                     for rel, blob in files]
        return files

    def _copy_ignored(self, root, build, src, result):
        """Git이 무시하지만 빌드에 필요한 파일(copyIgnored)을 원본에서 복사한다. 키에는 그 sha1을 넣는다."""
        out = []
        for rel in build["copyIgnored"]:
            path = os.path.normpath(os.path.join(root, rel))
            dest = os.path.normpath(os.path.join(src, rel))
            if not _under(path, root) or not _under(dest, src):
                result["notes"].append(f"copyIgnored 경로가 저장소 밖이라 건너뛰었습니다: {rel}")
                out.append((rel, None))
                continue
            try:
                with open(path, "rb") as f:
                    data = f.read()
            except OSError:
                result["notes"].append(f"원본에 없어 복사하지 못한 무시 파일: {rel}")
                out.append((rel, None))
                continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(data)
            out.append((rel, hashlib.sha1(data).hexdigest()))
        return out

    def _remove_copy(self, copy_dir, result):
        def writable(func, path, _exc):  # 읽기 전용 파일도 지운다
            try:
                os.chmod(path, 0o666)
                func(path)
            except OSError:
                pass

        for attempt in range(6):
            shutil.rmtree(copy_dir, onerror=writable)
            if not os.path.exists(copy_dir):
                return
            if attempt < 5:
                time.sleep(1)  # 끝난 프로세스가 파일을 늦게 놓는 경우
        result["notes"].append(f"복사본 폴더를 지우지 못했습니다: {copy_dir}")
