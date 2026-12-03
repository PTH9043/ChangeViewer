"""빌드 확인 플러그인: 저장소 종류를 보고 알맞은 빌드·테스트 명령을 고른다.

MSBuild·dotnet은 cv_build의 기존 경로(구성별 MSBuild 로그 파싱)를 그대로 쓰고, 그 밖의 도구
(CMake, npm, Python, Cargo, Go)는 이 모듈이 정한 명령을 cv_build가 같은 %TEMP% 분리 복사본에서 실행한다.

config.json 프로젝트의 "build"
- 생략하면 자동 감지한다(detect).
- false면 빌드 확인을 끈다.
- {"tool": "npm", "commands": {"test": [["npm", "test"]]}}처럼 직접 정할 수 있다. 명령의 "{python}"은
  ChangeViewer를 실행한 Python으로 바뀐다.
- MSBuild는 예전처럼 {"solution": "App.sln", "configs": ["Debug|x64"]}로 정한다.
"""
import glob
import json
import os
import shutil
import sys

GENERIC_TOOLS = ("cmake", "npm", "python", "cargo", "go", "custom")
TOOL_LABEL = {"msbuild": "MSBuild", "dotnet": "dotnet", "cmake": "CMake", "npm": "npm", "python": "Python",
              "cargo": "Cargo", "go": "Go", "custom": "사용자 명령"}


def python_exe():
    exe = sys.executable or "python"
    # 창 없는 pythonw로 실행 중이어도 빌드 명령은 콘솔 Python으로 돌린다(출력이 로그로 가야 한다).
    base = os.path.basename(exe).lower()
    if base.startswith("pythonw"):
        candidate = os.path.join(os.path.dirname(exe), "python" + base[len("pythonw"):])
        if os.path.isfile(candidate):
            return candidate
    return exe


def _has(root, *names):
    return any(os.path.isfile(os.path.join(root, n)) for n in names)


def _first(root, pattern):
    found = sorted(glob.glob(os.path.join(glob.escape(root), pattern)))
    return os.path.basename(found[0]) if found else None


def detect(root):
    """저장소 최상위 파일로 빌드 설정을 추측한다. 알 수 없으면 None(빌드 버튼을 끈다)."""
    if not root or not os.path.isdir(root):
        return None
    sln = _first(root, "*.sln") or _first(root, "*.slnx")
    if sln:
        csproj_only = not glob.glob(os.path.join(glob.escape(root), "**", "*.vcxproj"), recursive=True)
        if csproj_only and shutil.which("dotnet"):
            return {"tool": "dotnet", "solution": sln, "configs": ["Debug"]}
        return {"solution": sln, "configs": ["Debug"]}
    proj = _first(root, "*.csproj") or _first(root, "*.fsproj")
    if proj:
        return {"tool": "dotnet", "solution": proj, "configs": ["Debug"]}
    if _has(root, "CMakeLists.txt"):
        return {"tool": "cmake", "commands": {
            "configure+build": [["cmake", "-S", ".", "-B", "_cv_build"], ["cmake", "--build", "_cv_build"]]}}
    if _has(root, "Cargo.toml"):
        return {"tool": "cargo", "commands": {"build": [["cargo", "build", "--quiet"]],
                                               "test": [["cargo", "test", "--quiet"]]}}
    if _has(root, "go.mod"):
        return {"tool": "go", "commands": {"build": [["go", "build", "./..."]], "vet": [["go", "vet", "./..."]]}}
    if _has(root, "package.json"):
        try:
            with open(os.path.join(root, "package.json"), encoding="utf-8") as f:
                pkg = json.load(f)
        except (OSError, ValueError):
            pkg = {}
        scripts = pkg.get("scripts") or {}
        install = []
        if pkg.get("dependencies") or pkg.get("devDependencies"):
            install = [["npm", "ci" if _has(root, "package-lock.json") else "install", "--no-audit", "--no-fund"]]
        commands = {}
        if "build" in scripts:
            commands["build"] = install + [["npm", "run", "build"]]
        test = scripts.get("test", "")
        if test and "no test specified" not in test:
            commands["test"] = ([] if commands else install) + [["npm", "test"]]
        if not commands:
            return None
        return {"tool": "npm", "commands": commands}
    py_markers = ("pyproject.toml", "setup.py", "setup.cfg", "requirements.txt")
    has_py = (_has(root, *py_markers) or glob.glob(os.path.join(glob.escape(root), "*.py"))
              or glob.glob(os.path.join(glob.escape(root), "*", "*.py")))
    if has_py:
        commands = {"compile": [["{python}", "-m", "compileall", "-q", "."]]}
        test_dir = next((d for d in ("tests", "test") if os.path.isdir(os.path.join(root, d))), None)
        if test_dir or glob.glob(os.path.join(glob.escape(root), "test_*.py")):
            try:
                import pytest  # noqa: F401
                commands["test"] = [["{python}", "-m", "pytest", "-q"]]
            except ImportError:
                start = ["-s", test_dir] if test_dir else []
                commands["test"] = [["{python}", "-m", "unittest", "discover", *start, "-q"]]
        return {"tool": "python", "commands": commands}
    return None


def normalize(raw, root):
    """config의 build 항목(또는 자동 감지 결과)을 cv_build가 쓰는 모양으로 바꾼다. 쓸 수 없으면 None."""
    if raw is False:
        return None
    if raw is None or raw == "auto":
        raw = detect(root)
        if raw is None:
            return None
        auto = True
    else:
        auto = False
    if not isinstance(raw, dict):
        return None
    tool = raw.get("tool")
    if tool in GENERIC_TOOLS:
        commands = raw.get("commands") or {}
        clean = {}
        for name, steps in commands.items():
            if not isinstance(steps, list) or not steps:
                continue
            if all(isinstance(x, str) for x in steps):
                steps = [steps]
            clean[str(name)] = [[str(a) for a in step] for step in steps if isinstance(step, list) and step]
        if not clean:
            return None
        return {"tool": tool, "solution": raw.get("solution") or ".", "configs": list(clean),
                "commands": clean, "properties": {}, "propertiesRaw": {},
                "copyIgnored": [str(x) for x in raw.get("copyIgnored") or []], "msbuild": None, "auto": auto,
                "timeout": int(raw.get("timeout") or 900)}
    if not raw.get("solution") or not raw.get("configs"):
        return None
    return {"_msbuild_raw": raw, "auto": auto}


def resolve_step(step):
    """명령 한 단계의 실행 파일을 찾는다(Windows의 npm.cmd 등). 못 찾으면 None."""
    args = [python_exe() if a == "{python}" else a for a in step]
    exe = args[0]
    if os.path.isabs(exe) and os.path.isfile(exe):
        return args
    found = shutil.which(exe)
    if not found:
        return None
    return [found] + args[1:]
