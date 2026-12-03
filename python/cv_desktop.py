"""로컬 ChangeViewer 서버를 재사용하고 전용 창(Electron)을 연다.

Windows에서는 실행 중인 서버를 찾아 재사용하고 창을 비활성 최대화한다. 다른 OS에서는 서버를 바로 실행하고,
Electron이 없으면 기본 브라우저로 연다(server.py가 처리).
"""
import argparse
from contextlib import contextmanager
import ctypes
from ctypes import wintypes as w  # Windows 전용 함수에서만 쓴다(다른 OS에서도 import는 된다)
import hashlib
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess
import sys
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent


def _url(address):
    part = urlsplit(address)
    if (part.scheme != "http" or part.hostname != "127.0.0.1" or not part.port
            or part.username or part.password or part.path not in ("", "/")
            or part.query or part.fragment not in ("", "graph", "diagram", "structure", "runtime", "deps", "protocol")):
        raise ValueError("ChangeViewer의 로컬 서버 주소를 지정해 주세요.")
    return f"http://127.0.0.1:{part.port}/#{part.fragment or 'graph'}"


def _electron():
    """Electron 실행 파일: CV_ELECTRON → 이 폴더의 node_modules(npm install) → PATH → 전역 npm 순서로 찾는다."""
    windows = os.name == "nt"
    name = "electron.exe" if windows else "electron"
    override = os.environ.get("CV_ELECTRON", "").strip()
    if override and Path(override).is_file():
        return str(Path(override).resolve())
    local = HERE / "node_modules" / "electron" / "dist"
    for candidate in (local / name, local / "Electron.app" / "Contents" / "MacOS" / "Electron"):
        if candidate.is_file():
            return str(candidate)
    exe = shutil.which(name)
    if exe and (windows or not exe.endswith((".js", ".cmd"))):
        return exe
    installed = (Path(os.environ.get("APPDATA", str(Path.home()))) / "npm/node_modules/electron/dist" / name,)
    for candidate in installed:
        if candidate.is_file():
            return str(candidate.resolve())
    if not windows:
        raise OSError("설치된 Electron 실행 파일을 찾을 수 없습니다.")
    shim, node = shutil.which("electron.cmd"), shutil.which("node.exe")
    if shim and node:
        # 설치된 Electron 패키지의 공식 경로 조회를 사용한다. CMD·PowerShell 실행기는 부르지 않는다.
        found = subprocess.run([node, "-p", "require(require.resolve('electron',{paths:[process.argv[1]]}))",
                                str(Path(shim).parent)], capture_output=True, text=True, encoding="utf-8",
                               errors="replace", creationflags=subprocess.CREATE_NO_WINDOW)
        candidate = Path(found.stdout.strip())
        if candidate.name.lower() == "electron.exe" and candidate.is_file():
            return str(candidate)
    raise OSError("설치된 Electron 실행 파일을 찾을 수 없습니다.")


def _pythonw():
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe":
        return str(exe)
    candidate = exe.with_name("pythonw.exe")
    if candidate.is_file():
        return str(candidate)
    return str(exe)


def open_window(address, *, reload=False, shutdown_secret="", return_proc=False):
    """server.main에서 호출한다. URL 로딩을 기다리지 않고 즉시 서버로 돌아간다."""
    try:
        target = _url(address)
        environment = os.environ.copy()
        environment.pop("ELECTRON_RUN_AS_NODE", None)  # Electron 기반 터미널에서 시작해도 실제 창을 띄운다.
        if shutdown_secret:
            environment["CV_SHUTDOWN_SECRET"] = shutdown_secret
        else:
            environment.pop("CV_SHUTDOWN_SECRET", None)
        args = [_electron(), str(HERE / "cv_desktop.cjs"), target]
        if reload:
            args.append("--reload")
        profile_dir = environment.get("CV_USER_DATA_DIR", "").strip()
        if profile_dir:
            args.append(f"--user-data-dir={profile_dir}")
        extra = {}
        if os.name == "nt":
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = 4  # SW_SHOWNOACTIVATE
            extra["startupinfo"] = startup
        proc = subprocess.Popen(
            args, cwd=HERE, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, **extra,
        )
        return proc if return_proc else True
    except (OSError, ValueError) as error:
        if sys.stderr is not None:
            print(f"ChangeViewer 창을 열지 못했습니다. {error} ({address})", file=sys.stderr, flush=True)
        return None if return_proc else False


def _api(dll, name, result, *args):
    func = getattr(dll, name)
    func.argtypes, func.restype = args, result
    return func


@contextmanager
def _startup_lock():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = _api(kernel, "CreateMutexW", w.HANDLE, ctypes.c_void_p, w.BOOL, w.LPCWSTR)
    wait = _api(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
    release = _api(kernel, "ReleaseMutex", w.BOOL, w.HANDLE)
    close = _api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
    key = hashlib.sha256(os.path.normcase(str(HERE)).encode("utf-8")).hexdigest()[:32]
    handle = create(None, False, "Local\\ChangeViewer.Start." + key)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if wait(handle, 0xffffffff) not in (0, 0x80):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            release(handle)
    finally:
        close(handle)


def _loopback_listeners():
    get = _api(ctypes.WinDLL("iphlpapi"), "GetExtendedTcpTable", w.DWORD,
               ctypes.c_void_p, ctypes.POINTER(w.DWORD), w.BOOL, w.ULONG, ctypes.c_int, w.ULONG)
    size = w.DWORD()
    buffer = None
    while True:
        result = get(buffer, ctypes.byref(size), False, socket.AF_INET, 3, 0)  # TCP_TABLE_OWNER_PID_LISTENER
        if result == 0:
            break
        if result != 122:
            raise ctypes.WinError(result)
        buffer = ctypes.create_string_buffer(size.value)
    if buffer is not None:
        count = struct.unpack_from("<I", buffer)[0]
        for i in range(count):
            _, ip, port, _, _, pid = struct.unpack_from("<6I", buffer, 4 + 24*i)
            if struct.pack("<I", ip) == socket.inet_aton("127.0.0.1"):
                yield pid, socket.ntohs(port & 0xffff)


class _UnicodeString(ctypes.Structure):
    _fields_ = [("length", w.USHORT), ("max_length", w.USHORT), ("value", ctypes.c_void_p)]


def _is_our_server(pid):
    kernel = ctypes.WinDLL("kernel32")
    open_process = _api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
    image = _api(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD))
    close = _api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
    handle = open_process(0x1000, False, pid)
    if not handle:
        return False
    try:
        exe = ctypes.create_unicode_buffer(32768)
        length = w.DWORD(len(exe))
        if not image(handle, 0, exe, ctypes.byref(length)) or Path(exe.value).name.lower() not in ("python.exe", "pythonw.exe"):
            return False
        query = _api(ctypes.WinDLL("ntdll"), "NtQueryInformationProcess", w.LONG,
                     w.HANDLE, w.ULONG, ctypes.c_void_p, w.ULONG, ctypes.POINTER(w.ULONG))
        size = w.ULONG()
        query(handle, 60, None, 0, ctypes.byref(size))  # ProcessCommandLineInformation
        if size.value < ctypes.sizeof(_UnicodeString):
            return False
        data = ctypes.create_string_buffer(size.value)
        if query(handle, 60, data, size, ctypes.byref(size)) != 0:
            return False
        text = _UnicodeString.from_buffer(data)
        parse = _api(ctypes.WinDLL("shell32"), "CommandLineToArgvW", ctypes.POINTER(w.LPWSTR),
                     w.LPCWSTR, ctypes.POINTER(ctypes.c_int))
        argc = ctypes.c_int()
        argv = parse(ctypes.wstring_at(text.value, text.length//2), ctypes.byref(argc))
        if not argv:
            return False
        try:
            for arg in argv[1:argc.value]:
                if arg in ("-I", "-B", "-u", "-E", "-s"):
                    continue
                return Path(arg).is_absolute() and Path(arg).resolve() == HERE / "server.py"
            return False
        finally:
            _api(kernel, "LocalFree", ctypes.c_void_p, ctypes.c_void_p)(argv)
    finally:
        close(handle)


def _existing_url():
    # 다른 프로그램에는 HTTP 요청을 보내지 않는다. 포트 소유자와 실제 스크립트를 함께 확인한다.
    for pid, port in _loopback_listeners():
        if _is_our_server(pid):
            return f"http://127.0.0.1:{port}/"
    return None


def launch(server_args=()):
    import time
    server_args = list(server_args)
    if os.name != "nt":
        # 다른 OS: 서버를 이 프로세스에서 바로 실행한다(Ctrl+C 또는 창 닫기로 종료).
        return subprocess.call([sys.executable, "-I", str(HERE / "server.py"), "--open", *server_args], cwd=HERE)
    with _startup_lock():
        address = None if server_args else _existing_url()  # 저장소를 지정하면 새 서버로 연다
        if address:
            return 0 if open_window(address) else 1
        py_exe = _pythonw()
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
        child = subprocess.Popen(
            [py_exe, "-I", str(HERE / "server.py"), "--open", *server_args],
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creation,
            close_fds=True,
        )
        # 서버가 포트를 열 때까지 잠시 확인한 뒤 런처 자신은 즉시 종료해 빈 콘솔/잔류 프로세스를 남기지 않는다.
        deadline = time.monotonic() + 12.0
        while time.monotonic() < deadline:
            if child.poll() is not None:
                return child.returncode or 1
            if not server_args and _existing_url():
                return 0
            time.sleep(0.15)
        return 0 if child.poll() is None else (child.returncode or 1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="ChangeViewer 창을 연다.")
    parser.add_argument("url", nargs="?", help="이미 실행 중인 ChangeViewer의 로컬 주소")
    parser.add_argument("--reload", action="store_true", help="주소가 같은 실행 중인 전용 창도 새 서버에서 다시 읽는다")
    parser.add_argument("--repo", action="append", default=[], metavar="PATH", help="열 Git 저장소(여러 번 가능)")
    parser.add_argument("--config", default=None, help="추가 설정 파일(JSON)")
    parser.add_argument("--tour", action="store_true", help="자동 둘러보기(데모)로 시작")
    options = parser.parse_args()
    if options.url:
        sys.exit(0 if open_window(options.url, reload=options.reload) else 1)
    if options.reload:
        parser.error("--reload에는 실행 중인 서버 주소가 필요합니다.")
    forwarded = []
    for repo in options.repo:
        forwarded += ["--repo", os.path.abspath(repo)]
    if options.config:
        forwarded += ["--config", os.path.abspath(options.config)]
    if options.tour:
        forwarded.append("--tour")
    sys.exit(launch(forwarded))
