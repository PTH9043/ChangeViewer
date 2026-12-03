"""ChangeViewer 로컬 서버: 프로젝트(어떤 언어의 Git 저장소든)에서 어디가 바뀌었는지 화면으로 보여 준다.

실행: python -I server.py [--open] [--browser] [--port N] [--repo 경로 ...] [--config 파일]

프로젝트 목록은 다음을 합친다(같은 폴더는 한 번만).
1) 이 폴더의 config.json "projects"
2) 사용자 설정 ~/.changeviewer/config.json (CV_HOME으로 위치 변경 가능)
3) 화면의 「저장소 열기」로 추가한 저장소 ~/.changeviewer/projects.json
4) 명령줄 --repo 경로(여러 번 줄 수 있다). 아무것도 없으면 현재 폴더가 Git 저장소일 때 그 폴더를 연다.

보안
- 127.0.0.1에만 열고, 모든 요청의 Host가 127.0.0.1:포트 또는 localhost:포트여야 한다(DNS rebinding 차단).
- /api/*는 실행할 때마다 새로 만든 토큰(X-CV-Token 헤더)이 있어야 한다. 토큰은 index.html에만 넣어 준다.
- POST는 Origin이 있으면 이 서버 주소와 같아야 한다. CORS 헤더는 보내지 않는다.
- 정적 파일은 static 폴더의 정해진 파일만, 비교할 파일 경로는 Git·AI 기록 목록에 있는 것만 쓴다.
- /api/files·/api/origins·/api/source는 Git이 무시하지 않는, 그 상태(커밋 또는 지금 작업)의 파일 목록에 있는
  경로만 쓴다. 지금 작업 파일은 실제 경로(realpath)가 프로젝트 폴더 아래인지도 확인한다.
- 빌드는 %TEMP% 아래 분리 복사본에서만 한다(cv_build). 원본 작업 폴더와 Bin 폴더에는 쓰지 않는다.
- 규칙 검사(cv_rules)는 위 경로 검사를 거쳐 만든 비교 결과의 줄만 본다. 파일을 따로 읽지 않는다.
"""
import argparse
import glob
import json
import os
import secrets
import socket
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I는 스크립트 폴더를 import 경로에 넣지 않는다

import cv_ailog  # noqa: E402
import cv_analysis  # noqa: E402
import cv_history  # noqa: E402
import cv_ide  # noqa: E402
import cv_build  # noqa: E402
import cv_buildtools  # noqa: E402
import cv_lang  # noqa: E402
import cv_classgraph  # noqa: E402
import cv_deep  # noqa: E402
import cv_diff  # noqa: E402
import cv_git  # noqa: E402
import cv_nodes  # noqa: E402
import cv_origins  # noqa: E402
import cv_packet  # noqa: E402
import cv_protocol  # noqa: E402
import cv_rules  # noqa: E402
import cv_runtime  # noqa: E402
import cv_structure  # noqa: E402

STATIC_DIR = os.path.join(HERE, "static")
CACHE_PATH = os.path.join(HERE, ".cache", "ailog_index.json")
USER_DIR = os.path.expanduser(os.environ.get("CV_HOME") or os.path.join("~", ".changeviewer"))
SAVED_PROJECTS = os.path.join(USER_DIR, "projects.json")
DEFAULT_AI_LOGS = {"claude": ["~/.claude/projects"], "codex": ["~/.codex/sessions"],
                   "gemini": ["~/.gemini/antigravity-cli/brain"]}
STATIC_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon"}
MAX_BODY = 64 * 1024
# AI 기록 색인을 다시 읽는 최소 간격(초). 늘어난 부분만 읽으므로 짧게 둔다. 화면의 자동 확인 간격과 맞춘다.
LIVE_INDEX_INTERVAL = 3.0


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _build_config(raw, root):
    """프로젝트의 build 항목. 생략하면 저장소를 보고 자동 감지한다(cv_buildtools). 쓸 수 없으면 None(빌드 버튼을 끈다).

    MSBuild 설정의 {root}는 원본 경로로 바꾼다."""
    normalized = cv_buildtools.normalize(raw, root)
    if normalized is None:
        return None
    if "_msbuild_raw" not in normalized:
        return normalized
    auto = normalized["auto"]
    raw = normalized["_msbuild_raw"]

    def fill(value):
        text = str(value)
        if "{root}" not in text:
            return text
        path = os.path.normpath(text.replace("{root}", root))
        # MSBuild 폴더 속성은 $(ProtocolRoot)build\처럼 끝 구분자를 전제로 이어 붙이므로 원문의 끝 구분자를 지킨다.
        return path + os.sep if text.endswith(("/", "\\")) else path

    props = {str(k): str(v) for k, v in (raw.get("properties") or {}).items()}
    return {"solution": str(raw["solution"]), "configs": [str(c) for c in raw["configs"]],
            "properties": {k: fill(v) for k, v in props.items()},
            "propertiesRaw": props,  # 결과 키에는 원문을 넣는다(원본 폴더를 옮겨도 키가 같게)
            "copyIgnored": [str(x) for x in raw.get("copyIgnored") or []],
            "msbuild": fill(raw["msbuild"]) if raw.get("msbuild") else None,
            "tool": str(raw["tool"]) if raw.get("tool") else "msbuild", "auto": auto}


def _read_json(path):
    try:
        with open(path, encoding="utf-8-sig") as f:  # 메모장·PowerShell이 붙이는 BOM도 읽는다
            data = json.load(f)
        return data if isinstance(data, (dict, list)) else None
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        print(f"설정 파일을 읽지 못했습니다({path}): {exc}", file=sys.stderr)
        return None


def _norm_root(path, base=None):
    path = os.path.expanduser(str(path))
    if base and not os.path.isabs(path):
        path = os.path.join(base, path)
    return os.path.normpath(os.path.abspath(path))


def _project_id(root, taken):
    base = "".join(c if c.isalnum() or c in "-_" else "-" for c in os.path.basename(root.rstrip("\\/")).lower())
    base = base.strip("-") or "repo"
    pid, n = base, 2
    while pid in taken:
        pid, n = f"{base}-{n}", n + 1
    return pid


def make_project(p, taken, base=None):
    """config 항목(dict) 또는 경로(str) 하나 → 서버가 쓰는 프로젝트 dict."""
    if isinstance(p, str):
        p = {"root": p}
    root = _norm_root(p["root"], base)
    pid = str(p.get("id") or _project_id(root, taken))
    try:
        rules = cv_rules.load(p.get("rules"))
    except cv_rules.RuleError as exc:
        raise SystemExit(f"프로젝트 {pid}의 rules 오류: {exc}")
    proto_raw = p.get("protocolRoot")
    proto_root = os.path.normpath(os.path.expanduser(str(proto_raw).replace("{root}", root))) if proto_raw else None
    runtime_raw = p.get("runtime")
    runtime_cfg = dict(runtime_raw) if isinstance(runtime_raw, dict) else None
    return {"id": pid, "name": p.get("name") or os.path.basename(root.rstrip("\\/")) or pid, "root": root,
            "protocolRoot": proto_root, "runtime": runtime_cfg,
            "build": _build_config(p.get("build"), root), "rules": rules,
            "ide": p.get("ide", os.name == "nt"), "saved": bool(p.get("_saved"))}


def load_config(config_path=None, repos=()):
    config = {"port": 8765, "projects": [], "analysis": {}, "ai_logs": dict(DEFAULT_AI_LOGS)}
    sources = [(os.path.join(HERE, "config.json"), HERE), (os.path.join(USER_DIR, "config.json"), USER_DIR)]
    if config_path:
        sources.append((os.path.abspath(config_path), os.path.dirname(os.path.abspath(config_path))))
    raw_projects = []
    for path, base in sources:
        data = _read_json(path)
        if not isinstance(data, dict):
            continue
        for key in ("port", "analysis"):
            if key in data:
                config[key] = data[key]
        if isinstance(data.get("ai_logs"), dict):
            config["ai_logs"] = data["ai_logs"]
        raw_projects += [(p, base) for p in data.get("projects") or []]
    saved = _read_json(SAVED_PROJECTS)
    if isinstance(saved, list):
        raw_projects += [({"root": r, "_saved": True}, None) for r in saved if isinstance(r, str)]
    raw_projects += [(r, os.getcwd()) for r in repos]
    if not raw_projects and cv_git.has_repo(os.getcwd()):
        raw_projects.append((os.getcwd(), None))
    projects, seen = [], set()
    for p, base in raw_projects:
        root_text = p if isinstance(p, str) else p.get("root")
        if not root_text:
            continue
        key = os.path.normcase(_norm_root(root_text, base))
        if key in seen:
            continue
        seen.add(key)
        projects.append(make_project(p, {x["id"] for x in projects}, base))
    logs = config.get("ai_logs") or {}

    def expand(patterns):
        dirs = []
        for pattern in patterns or []:
            dirs += [d for d in glob.glob(os.path.expanduser(pattern)) if os.path.isdir(d)]
        return dirs

    return {"port": int(config.get("port", 8765)), "projects": projects, "analysis": config.get("analysis") or {},
            "claude": expand(logs.get("claude")), "codex": expand(logs.get("codex")),
            "gemini": expand(logs.get("gemini"))}


def _save_project_root(root):
    roots = _read_json(SAVED_PROJECTS)
    roots = [r for r in roots if isinstance(r, str)] if isinstance(roots, list) else []
    if os.path.normcase(root) not in {os.path.normcase(r) for r in roots}:
        roots.append(root)
    os.makedirs(USER_DIR, exist_ok=True)
    tmp = SAVED_PROJECTS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(roots, f, ensure_ascii=False, indent=2)
    os.replace(tmp, SAVED_PROJECTS)


class App:
    """요청을 처리하는 본체. 핸들러는 이 객체의 함수만 부른다."""

    def __init__(self, config):
        self.config = config
        self.token = secrets.token_urlsafe(24)
        self.shutdown_secret = secrets.token_urlsafe(24)
        self.httpd = None
        self.port = 0
        self.index = cv_ailog.AiLogIndex(CACHE_PATH, config["claude"], config["codex"], config.get("gemini", []))
        self.index.set_roots([p["root"] for p in config["projects"]])
        self.ai = cv_nodes.AiNodes(self.index)
        self.commit_lock = threading.Lock()
        self.builds = cv_build.BuildManager(os.path.dirname(CACHE_PATH))
        self.packets = cv_packet.PacketManager()
        self.projects_lock = threading.Lock()
        self.tour = False
        self.structures = {p["id"]: cv_structure.StructureIndex() for p in config["projects"]}
        self.graph_locks = {p["id"]: threading.Lock() for p in config["projects"]}
        self.last_graph = {}
        self.history = cv_history.Service(config["projects"], os.path.join(os.path.dirname(CACHE_PATH),"history"),
                                          self.index,LIVE_INDEX_INTERVAL)
        self.analysis = cv_analysis.Service(self.history.archives, os.path.join(os.path.dirname(CACHE_PATH), "analysis"),
                                            interval=LIVE_INDEX_INTERVAL, model=config.get("analysis", {}).get("model"))
        # 버튼을 누를 때만 Claude Sonnet으로 의도·영향을 설명한다(평소 요약은 위의 무료 로컬 모델).
        self.deep = cv_deep.DeepExplainer(os.path.join(os.path.dirname(CACHE_PATH), "analysis"))

    def project(self, project_id):
        for p in self.config["projects"]:
            if p["id"] == project_id:
                return p
        raise ApiError(404, "알 수 없는 프로젝트입니다.")

    # -- API

    def request_shutdown(self):
        httpd = self.httpd
        if httpd is not None:
            httpd.shutdown()

    def features(self, p):
        """언어·환경에 따라 켜고 끄는 플러그인. 화면은 꺼진 탭을 숨긴다."""
        cached = p.get("_features")
        if cached and time.monotonic() - cached[0] < 30:
            return cached[1]
        has_repo = cv_git.has_repo(p["root"])
        files = cv_git.worktree_files(p["root"]) if has_repo else []
        exts = {}
        for path in files:
            ext = os.path.splitext(path)[1].lower()
            exts[ext] = exts.get(ext, 0) + 1
        langs = {}
        for ext, count in exts.items():
            label = cv_lang.LANG_LABEL.get(cv_lang.EXT_LANG.get(ext, ""), None)
            if label is None and ext in cv_classgraph.CPP | {".c"}:
                label = "C/C++"
            elif label is None and ext in cv_classgraph.CSHARP:
                label = "C#"
            if label:
                langs[label] = langs.get(label, 0) + count
        proto = bool(p.get("protocolRoot")) or any(path.endswith(".proto") for path in files)
        build = self._build_cfg(p)
        result = {"git": has_repo, "structure": bool(langs), "languages": sorted(langs, key=lambda k: -langs[k]),
                  "build": bool(build), "buildTool": cv_buildtools.TOOL_LABEL.get((build or {}).get("tool") or "", None),
                  "runtime": bool(p.get("runtime")), "protocol": proto, "ide": bool(p.get("ide")) and os.name == "nt",
                  "parser": cv_lang.backend()}
        p["_features"] = (time.monotonic(), result)
        return result

    def api_projects(self, query):
        return {"projects": [{"id": p["id"], "name": p["name"], "root": p["root"].replace("\\", "/"),
                              "git": cv_git.has_repo(p["root"]), "features": self.features(p)}
                             for p in self.config["projects"]],
                "tour": self.tour}

    def api_projects_add(self, body):
        """화면의 「저장소 열기」: 로컬 Git 저장소 경로를 프로젝트로 추가하고 다음 실행을 위해 저장한다."""
        raw = body.get("path")
        if not isinstance(raw, str) or not raw.strip() or len(raw) > 1024:
            raise ApiError(400, "저장소 폴더 경로를 입력해 주세요.")
        root = _norm_root(raw.strip().strip('"'))
        if not os.path.isdir(root):
            raise ApiError(404, "그 폴더를 찾지 못했습니다.")
        if not cv_git.has_repo(root):
            raise ApiError(409, "Git 저장소가 아닙니다. 저장소 최상위 폴더(.git이 있는 곳)를 골라 주세요.")
        with self.projects_lock:
            for p in self.config["projects"]:
                if os.path.normcase(p["root"]) == os.path.normcase(root):
                    return {"id": p["id"], "added": False}
            p = make_project({"root": root}, {x["id"] for x in self.config["projects"]})
            self.config["projects"].append(p)
            self.structures[p["id"]] = cv_structure.StructureIndex()
            self.graph_locks[p["id"]] = threading.Lock()
            self.history.add(p)
            self.index.set_roots([x["root"] for x in self.config["projects"]])
            self.index.refresh_async(min_interval=0)
        if body.get("remember", True):
            try:
                _save_project_root(root)
            except OSError as exc:
                return {"id": p["id"], "added": True, "warning": f"다음 실행용 저장에 실패했습니다: {exc}"}
        return {"id": p["id"], "added": True}

    def api_status(self, query):
        return {"index": self.index.status()}

    def api_timeline(self, query):
        p = self.project(query.get("project"))
        # 화면이 색인 완료를 보고 다시 부를 때는 refresh=0을 보낸다. 그때 새 색인을 시작하면
        # 감지가 늦은 경우 "다시 불러오기 → 색인 → 다시 불러오기"가 되풀이될 수 있다.
        if query.get("refresh") != "0":
            self.index.refresh_async(min_interval=LIVE_INDEX_INTERVAL)
        root = p["root"]
        has_repo = cv_git.has_repo(root)
        cur_head = cv_git.head(root) if has_repo else None
        cur_entries = cv_git._status_entries(root) if has_repo else []
        # 타임라인을 읽기 전에 변경 표시를 먼저 만든다. 읽는 도중에 바뀐 것은 다음 /api/pulse에서 다르게 나온다.
        sig = cv_git.change_signature(root, head_sha=cur_head, entries=cur_entries) if has_repo else None
        commits = cv_git.commits(root) if has_repo else []
        last_commit = commits[-1]["time"] if commits else None
        # AI 노드를 읽기 전에 끝나 있던 색인 세대. 응답의 index.gen이 이보다 크면 이 타임라인은 낡았다.
        data_gen = self.index.generation
        nodes = commits + self.ai.timeline(root, last_commit)
        nodes.sort(key=lambda n: n["time"])
        if has_repo:
            worktree = cv_git.worktree_node(root, head_sha=cur_head, entries=cur_entries)
            worktree["time"] = max([n["time"] for n in nodes] + [int(time.time() * 1000)])
            nodes.append(worktree)
        build = self._build_cfg(p)
        keys, worktree_key, latest = {}, None, {}
        if build:
            keys = cv_build.commit_keys(root, build, [c["sha"] for c in commits])
            worktree_key = cv_build.worktree_key(root, build, head_sha=cur_head, entries=cur_entries)
            latest = self.builds.latest_by_key(p["id"])
        for n in nodes:
            if n["lane"] != "git":
                continue
            key = worktree_key if n["id"] == cv_git.WORKTREE_ID else keys.get(n.get("sha"))
            n["buildKey"] = key
            n["build"] = cv_build.summary(latest[key]) if key in latest else None
        return {"project": p["id"], "head": cur_head, "sig": sig, "lastCommitTime": last_commit, "nodes": nodes,
                "dataGen": data_gen, "index": self.index.status(), "buildEnabled": build is not None,
                "buildJob": self.builds.snapshot(), "lastBuild": self._last_build(p, worktree_key)}

    def api_pulse(self, query):
        """화면이 보이는 동안 몇 초마다 부르는 가벼운 확인. 지금 작업의 변경 표시(sig)와 AI 기록 색인 상태만 돌려준다.
        sig가 타임라인을 받을 때와 다르면 화면이 타임라인을 다시 부른다. AI 기록은 늘어난 부분만 다시 읽고,
        새 기록을 읽어 색인 세대가 오르면 화면이 그것을 보고 다시 부른다."""
        p = self.project(query.get("project"))
        self.index.refresh_async(min_interval=LIVE_INDEX_INTERVAL)
        last = self.builds.last(p["id"])
        return {"project": p["id"], "sig": cv_git.change_signature(p["root"]), "index": self.index.status(),
                "lastBuildId": last.get("id") if last else None}

    def api_changes(self, query):
        p = self.project(query.get("project"))
        node_id = query.get("node") or ""
        rules = p.get("rules")
        # 파일별 규칙 개수는 /api/diff의 표시와 같은 cv_rules.check 결과에서 센다.
        extra = (lambda diff: {"rules": cv_rules.counts(cv_rules.check(rules, diff))}) if rules else None
        if node_id.startswith("git:"):
            self._require_repo(p)
            node = self._git_node(p, node_id)
            files = cv_git.node_changes(p["root"], node_id, extra)
        else:
            files = self.ai.changes(p["root"], node_id, extra)
            if files is None:
                raise ApiError(404, "그 노드를 찾지 못했습니다. 새로고침하세요.")
            node = next((n for n in self.ai.timeline(p["root"], self._last_commit(p)) if n["id"] == node_id), None)
        return {"node": node, "files": files, "rules": cv_rules.total(files) if rules else None}

    def api_diff(self, query):
        p = self.project(query.get("project"))
        node_id = query.get("node") or ""
        path = query.get("path") or ""
        if node_id.startswith("git:"):
            self._require_repo(p)
            self._git_node(p, node_id)
            # 화면이 보낸 경로는 이 노드의 변경 목록에 있을 때만 쓴다
            status = dict(cv_git.node_files(p["root"], node_id)).get(path)
            if status is None:
                raise ApiError(404, "이 노드에서 바뀐 파일이 아닙니다.")
            result = cv_git.file_diff(p["root"], node_id, path, status)
        else:
            result = self.ai.diff(p["root"], node_id, path)
            if result is None:
                raise ApiError(404, "이 노드에서 바뀐 파일이 아닙니다.")
        if p.get("rules"):
            # 커밋의 비교 결과는 캐시에 남으므로 고치지 않고 얕은 복사본에 규칙 결과를 붙인다.
            result = dict(result, rules=cv_rules.check(p["rules"], result))
        return result

    def api_history(self, query):
        project = self.project(query.get("project"))
        try:
            return self.history.archives[project["id"]].listing(query)
        except (ValueError, OverflowError) as exc:
            raise ApiError(400, str(exc)) from exc

    def api_history_entry(self, query):
        project = self.project(query.get("project"))
        try:
            result = self.history.archives[project["id"]].entry(query)
        except (ValueError, OverflowError) as exc:
            raise ApiError(400, str(exc)) from exc
        if result is None:
            raise ApiError(404, "보관된 변경을 찾을 수 없습니다.")
        if query.get("graph") == "1":
            return self.change_tree(project, "archive", result)
        return result

    def api_structure(self, query):
        p = self.project(query.get("project"))
        self._require_repo(p)
        graph = self.structures[p["id"]].graph(p["root"])
        if query.get("since") == graph["signature"]:
            return {"signature": graph["signature"], "unchanged": True}
        return graph

    def api_class_graph(self, query):
        p = self.project(query.get("project"))
        node = query.get("node") or ""
        return self.change_tree(p, node, self._changed_graph(p, node))

    def _changed_graph(self, p, node):
        project_id, root = p["id"], p["root"]
        git = node.startswith("git:")
        with self.graph_locks[project_id]:
            # 같은 클릭에서 그림, AI 근거, 편집기 위치가 같은 diff를 요청한다.
            live = node == cv_git.WORKTREE_ID or not git
            key = (node, cv_git.change_signature(root) if live else None,
                   self.index.generation if not git else None)
            cached = self.last_graph.get(project_id)
            if cached and cached[0] == key:
                return cached[1]
            def inside(path):
                return self._inside(p, path)
            if git:
                self._require_repo(p)
                if node != cv_git.WORKTREE_ID:
                    self._git_node(p, node)
                graph = cv_classgraph.git_graph(root, node, inside)
            else:
                graph = cv_classgraph.ai_graph(root, self.index, node, inside)
                if graph is None:
                    raise ApiError(404, "그 노드를 찾지 못했습니다. 새로고침하세요.")
            self.last_graph[project_id] = (key, graph)
            return graph

    def _selection(self, query):
        p = self.project(query.get("project"))
        event, node, owner = query.get("id"), query.get("node"), query.get("class", "")
        if not isinstance(owner, str) or bool(event) == bool(node):
            raise ApiError(400, "변경 이력 하나를 선택해 주세요.")
        if event:
            if not isinstance(event, (int, str)) or not str(event).isascii() or not str(event).isdecimal() or len(str(event)) > 18:
                raise ApiError(400, "보관 이력 번호가 올바르지 않습니다.")
        elif not isinstance(node, str):
            raise ApiError(400, "타임라인 항목이 올바르지 않습니다.")
        return p, event, node, owner

    def _selection_files(self, project, event, node, owner):
        if event:
            entry = self.history.archives[project["id"]].entry({"id": event, "class": owner}, with_owners=True)
            if entry is None:
                raise ApiError(404, "보관된 변경을 찾을 수 없습니다.")
            return entry["files"]
        graph = self._changed_graph(project, node)
        name, scoped_path = cv_history.Archive._filter_class(owner)
        # 그래프가 둘 이상의 클래스에 귀속시킨 같은 행은 한 번만 보낸다.
        paths = {}
        for item in graph["nodes"]:
            label = item["label"] if item["kind"] == "class" else ""
            if name and name != label:
                continue
            for file in item["files"]:
                if scoped_path and scoped_path != file["path"]:
                    continue
                indexed = paths.setdefault(file["path"], {})
                for index, row in zip(file["rows"], file["changes"]):
                    if index not in indexed:
                        indexed[index] = dict(row, owner=label, index=index)
                    elif indexed[index]["owner"] != label:
                        indexed[index]["owner"] = ""
        return [{"path": path, "changes": [indexed[k] for k in sorted(indexed)]} for path, indexed in paths.items()]

    def api_analysis(self, body):
        project, event, node, owner = self._selection(body)
        retry = body.get("retry") is True
        if event:
            result = self.analysis.request(project["id"], event, owner, retry=retry)
            if result is None:
                raise ApiError(404, "보관된 변경을 찾을 수 없습니다.")
            return result
        files = self._selection_files(project, event, node, owner)
        return self.analysis.request_files(project["id"], node, files, retry=retry)

    def api_analysis_status(self, query):
        project = self.project(query.get("project"))
        result = self.analysis.status(project["id"], query.get("key", ""))
        if result is None:
            raise ApiError(404, "분석 결과를 다시 요청해 주세요.")
        return result

    def api_deep(self, body):
        project, event, node, owner = self._selection(body)
        files = (self.analysis.event_files(project["id"], event, owner) if event
                 else self._selection_files(project, event, node, owner))
        if files is None:
            raise ApiError(404, "보관된 변경을 찾을 수 없습니다.")
        return self.deep.request(project["id"], files, retry=body.get("retry") is True)

    def api_deep_status(self, query):
        self.project(query.get("project"))
        result = self.deep.status(query.get("key", ""))
        if result is None:
            raise ApiError(404, "Sonnet 설명을 다시 요청해 주세요.")
        return result

    def api_ide_locations(self, query):
        project, event, node, owner = self._selection(query)
        files = self._selection_files(project, event, node, owner)
        locations = cv_ide.locations(project, files)
        return {"locations": [dict(item, key=item["id"]) for item in locations]}

    def api_ide_open(self, body):
        project, event, node, owner = self._selection(body)
        key = body.get("key")
        if not isinstance(key, str) or not key:
            raise ApiError(400, "열려는 변경 위치를 선택해 주세요.")
        files = self._selection_files(project, event, node, owner)
        return cv_ide.open_location(project, files, key)

    def change_tree(self, p, node, graph):
        changed = {n["id"] for n in graph["nodes"] if n["kind"] == "class"}
        graph = dict(graph, contexts=[])
        root = p["root"]
        git = node.startswith("git:")
        before, after = cv_git.diff_revisions(root, node) if git else (None, None)
        # 기준 구조는 변경 클래스가 없어도 보낸다. 화면의 「전체」 보기가 이 구조로 전체 트리를 그린다.
        def add(structure, revision, label, keep=False):
            matched = sorted(changed.intersection(n["id"] for n in structure["nodes"]))
            if matched or keep:
                graph["contexts"].append({"source": revision, "basis": label, "changed": matched,
                                          "nodes": structure["nodes"], "edges": structure["edges"]})
                changed.difference_update(matched)
        if after:
            add(cv_structure.revision_graph(root, after), "git:" + after, "선택한 커밋 기준", True)
        else:
            add(self.structures[p["id"]].graph(root), cv_git.WORKTREE_ID, "현재 소스 기준", True)
        if changed and before:
            add(cv_structure.revision_graph(root, before), "git:" + before, "변경 전 선언 기준")
        return graph

    def api_runtime(self, query):
        p = self.project(query.get("project"))
        try:
            return cv_runtime.current(p["root"], query, runtime=p.get("runtime"))
        except cv_runtime.RuntimeQueryError as exc:
            raise ApiError(400, str(exc)) from exc

    def api_runtime_logs(self, query):
        p = self.project(query.get("project"))
        try:
            return cv_runtime.logs(p["root"], query, runtime=p.get("runtime"))
        except cv_runtime.RuntimeQueryError as exc:
            raise ApiError(400, str(exc)) from exc

    def api_protocol(self, query):
        p = self.project(query.get("project"))
        proto_root = p.get("protocolRoot") or p["root"]
        return cv_protocol.inspect(proto_root, query.get("since"), client_root=p["root"])

    def api_packet_status(self, query):
        p = self.project(query.get("project"))
        since_raw = query.get("since")
        since = int(since_raw) if isinstance(since_raw, str) and since_raw.isdigit() else 0
        return self.packets.status(p["id"], since)

    def api_packet_connect(self, body):
        p = self.project(body.get("project"))
        proto_root = p.get("protocolRoot") or p["root"]
        try:
            return self.packets.connect(p["id"], proto_root, body)
        except cv_packet.PacketError as exc:
            raise ApiError(400, str(exc)) from exc

    def api_packet_disconnect(self, body):
        p = self.project(body.get("project"))
        return self.packets.disconnect(p["id"])

    def api_packet_send(self, body):
        p = self.project(body.get("project"))
        proto_root = p.get("protocolRoot") or p["root"]
        try:
            return self.packets.send(p["id"], proto_root, body)
        except cv_packet.PacketError as exc:
            raise ApiError(400, str(exc)) from exc

    def api_packet_clear(self, body):
        p = self.project(body.get("project"))
        return self.packets.clear(p["id"])

    def api_commit_preview(self, query):
        p = self.project(query.get("project"))
        self._require_repo(p)
        return cv_git.commit_preview(p["root"])

    def api_commit(self, body):
        p = self.project(body.get("project"))
        self._require_repo(p)
        if not self.commit_lock.acquire(blocking=False):
            raise ApiError(409, "기준 저장이 이미 진행 중입니다.")
        try:
            sha = cv_git.commit_all(p["root"], body.get("message"))
        except cv_git.GitError as exc:
            raise ApiError(409, str(exc))
        finally:
            self.commit_lock.release()
        return {"ok": True, "sha": sha}

    # -- 빌드 확인

    def api_build_status(self, query):
        p = self.project(query.get("project"))
        build = self._build_cfg(p)
        key = cv_build.worktree_key(p["root"], build) if build else None
        return {"job": self.builds.snapshot(), "lastBuild": self._last_build(p, key)}

    def api_build_result(self, query):
        p = self.project(query.get("project"))
        result = self.builds.result(p["id"], query.get("id") or "")
        if result is None:
            raise ApiError(404, "그 빌드 결과를 찾지 못했습니다.")
        return result

    def api_build(self, body):
        p = self.project(body.get("project"))
        build = self._build_cfg(p)
        if build is None:
            raise ApiError(409, "이 프로젝트에는 빌드 설정(config.json의 build)이나 Git 저장소가 없습니다.")
        root = p["root"]
        node_id = body.get("node")
        if node_id == cv_git.WORKTREE_ID:
            sha, title = cv_git.head(root), "커밋하지 않은 지금 작업"
            key = cv_build.worktree_key(root, build)
        else:
            commit = next((c for c in cv_git.commits(root) if c["id"] == node_id), None) \
                if isinstance(node_id, str) else None
            if commit is None:
                raise ApiError(400, "빌드할 수 있는 노드가 아닙니다(커밋 또는 지금 작업만).")
            sha, title = commit["sha"], commit["title"]
            key = cv_build.commit_keys(root, build, [sha]).get(sha)
        try:
            job = self.builds.start(p["id"], root, build, node_id, sha, title, key)
        except cv_build.BuildBusy as exc:
            raise ApiError(409, str(exc))
        return {"job": job}

    def api_build_cancel(self, body):
        p = self.project(body.get("project"))
        try:
            return self.builds.cancel(p["id"])
        except cv_build.BuildBusy as exc:
            raise ApiError(409, str(exc))

    # -- 파일 전체와 줄별 출처

    def api_source(self, query):
        p = self.project(query.get("project"))
        self._require_repo(p)
        root, node_id = p["root"], query.get("node") or ""
        req_path = query.get("path")
        proto_root = p.get("protocolRoot")
        norm_req = (req_path or "").replace("\\", "/")
        if (proto_root and node_id == cv_git.WORKTREE_ID
                and norm_req.startswith(("Protocol/Schema/", "Protocol/Generated/"))
                and cv_git.has_repo(proto_root)):
            proto_proj = {"root": proto_root}
            path = self._match_path(cv_git.worktree_files(proto_root), req_path)
            data = cv_git._read_file(proto_root, self._inside(proto_proj, path))
        else:
            path = self._match_path(self._state_files(p, node_id), req_path)
            if node_id == cv_git.WORKTREE_ID:
                data = cv_git._read_file(root, self._inside(p, path))
            else:
                data = cv_git._show(root, node_id[4:], path)
        if data is None:
            raise ApiError(404, "파일을 읽지 못했습니다.")
        expected = query.get("sourceHash")
        if expected and expected != cv_structure.source_hash(data):
            raise ApiError(409, "구조를 읽은 뒤 원문이 바뀌었습니다. 구조를 다시 불러오세요.")
        text, binary = cv_diff.decode(data)
        return {"path": path, "node": node_id, "lines": [] if binary else cv_diff.split_lines(text),
                "binary": binary, "notice": "바이너리 파일이라 내용을 보여 주지 않습니다." if binary else None}

    def api_files(self, query):
        p = self.project(query.get("project"))
        self._require_repo(p)
        return {"files": sorted(cv_git.worktree_files(p["root"]))}

    def api_origins(self, query):
        p = self.project(query.get("project"))
        self._require_repo(p)
        path = self._inside(p, self._match_path(cv_git.worktree_files(p["root"]), query.get("path")))
        return cv_origins.origins(p["root"], path, self.index, cv_git.commits(p["root"]))

    # -- 보조

    def _build_cfg(self, p):
        """빌드할 수 있는 프로젝트(build 설정과 Git 저장소가 있음)면 build 설정, 아니면 None."""
        return p.get("build") if p.get("build") and cv_git.has_repo(p["root"]) else None

    def _last_build(self, p, worktree_key):
        result = self.builds.last(p["id"])
        if result is None:
            return None
        item = cv_build.summary(result)
        item.update({"nodeId": result.get("nodeId"), "nodeTitle": result.get("title"), "sha": result.get("sha"),
                     "key": result.get("key"), "stale": result.get("key") != worktree_key})
        return item

    def _state_files(self, p, node_id):
        """Git 노드(최근 커밋 목록 안의 커밋 또는 지금 작업) 상태의 파일 목록. 그 밖의 노드는 400."""
        root = p["root"]
        if node_id == cv_git.WORKTREE_ID:
            return cv_git.worktree_files(root)
        if not any(c["id"] == node_id for c in cv_git.commits(root)):
            raise ApiError(400, "Git 노드(커밋 또는 지금 작업)만 볼 수 있습니다.")
        sha = node_id[4:]
        return [path for path, _ in cv_git.commit_blobs(root, [sha]).get(sha, [])]

    @staticmethod
    def _match_path(files, path):
        """화면이 보낸 경로를 목록에서 대소문자 무시로 찾아 목록의 원래 경로로 돌려준다. 없으면 404."""
        path = (path or "").replace("\\", "/")
        if path and path in files:
            return path
        lowered = path.lower()
        found = next((f for f in files if f.lower() == lowered), None) if path else None
        if found is None:
            raise ApiError(404, "이 상태의 파일 목록에 없는 경로입니다.")
        return found

    @staticmethod
    def _inside(p, path):
        """지금 작업 파일의 실제 경로가 프로젝트 폴더 아래인지 확인한다(연결 파일로 밖을 가리키는 경우 차단)."""
        real_root = os.path.normcase(os.path.realpath(p["root"]))
        real = os.path.normcase(os.path.realpath(os.path.join(p["root"], path)))
        if not real.startswith(real_root.rstrip("\\/") + os.sep):
            raise ApiError(404, "프로젝트 폴더 밖을 가리키는 파일입니다.")
        return path

    def _require_repo(self, p):
        if not cv_git.has_repo(p["root"]):
            raise ApiError(409, "이 프로젝트에는 Git 저장소가 없습니다.")

    def _last_commit(self, p):
        commits = cv_git.commits(p["root"]) if cv_git.has_repo(p["root"]) else []
        return commits[-1]["time"] if commits else None

    def _git_node(self, p, node_id):
        if node_id == cv_git.WORKTREE_ID:
            return cv_git.worktree_node(p["root"])
        for c in cv_git.commits(p["root"]):
            if c["id"] == node_id:
                return c
        raise ApiError(404, "그 커밋을 찾지 못했습니다.")


GET_ROUTES = {"/api/projects": "api_projects", "/api/status": "api_status", "/api/pulse": "api_pulse",
              "/api/analysis": "api_analysis_status", "/api/analysis/deep": "api_deep_status",
              "/api/ide-locations": "api_ide_locations",
              "/api/history": "api_history", "/api/history-entry": "api_history_entry",
              "/api/runtime": "api_runtime", "/api/runtime-logs": "api_runtime_logs", "/api/protocol": "api_protocol",
              "/api/packet/status": "api_packet_status",
              "/api/timeline": "api_timeline", "/api/class-graph": "api_class_graph", "/api/structure": "api_structure",
              "/api/changes": "api_changes", "/api/diff": "api_diff", "/api/commit/preview": "api_commit_preview",
              "/api/build/status": "api_build_status", "/api/build/result": "api_build_result",
              "/api/source": "api_source", "/api/files": "api_files", "/api/origins": "api_origins"}
POST_ROUTES = {"/api/commit": "api_commit", "/api/build": "api_build", "/api/build/cancel": "api_build_cancel",
               "/api/analysis": "api_analysis", "/api/analysis/deep": "api_deep", "/api/ide-open": "api_ide_open",
               "/api/packet/connect": "api_packet_connect", "/api/packet/disconnect": "api_packet_disconnect",
               "/api/packet/send": "api_packet_send", "/api/packet/clear": "api_packet_clear",
               "/api/projects/add": "api_projects_add"}


class Handler(BaseHTTPRequestHandler):
    app = None  # 서버를 만들 때 넣는다
    server_version = "ChangeViewer"

    def log_message(self, fmt, *args):  # 요청마다 찍지 않는다. 오류는 _fail에서 따로 남긴다.
        pass

    # -- 공통 검사

    def _host_ok(self):
        allowed = {f"127.0.0.1:{self.app.port}", f"localhost:{self.app.port}"}
        return self.headers.get("Host", "") in allowed

    def _origin_ok(self):
        origin = self.headers.get("Origin")
        return origin is None or origin in (f"http://127.0.0.1:{self.app.port}", f"http://localhost:{self.app.port}")

    def _token_ok(self):
        return secrets.compare_digest(self.headers.get("X-CV-Token", ""), self.app.token)

    def _send(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status, obj):
        # 기록에 짝이 맞지 않는 surrogate 문자가 섞여 있어도 응답이 끊기지 않게 대체 문자로 바꾼다.
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8", "replace")
        self._send(status, body, "application/json; charset=utf-8")

    def _fail(self, exc):
        if isinstance(exc, ConnectionError):
            return  # 화면이 요청 도중 연결을 끊었다. 끊긴 연결에 오류 응답을 다시 쓰지 않는다.
        if isinstance(exc, ApiError):
            self._json(exc.status, {"error": str(exc)})
        elif isinstance(exc, cv_git.GitError):
            self._json(500, {"error": f"Git 오류: {exc}"})
        else:
            traceback.print_exc()
            self._json(500, {"error": f"서버 오류: {type(exc).__name__}: {exc}"})

    # -- GET / POST

    def do_GET(self):
        if not self._host_ok():
            return self._send(421, "허용하지 않는 Host입니다.".encode("utf-8"), "text/plain; charset=utf-8")
        url = urlsplit(self.path)
        try:
            if url.path.startswith("/api/"):
                if not self._token_ok():
                    raise ApiError(403, "토큰이 맞지 않습니다. 페이지를 새로고침하세요.")
                name = GET_ROUTES.get(url.path)
                if not name:
                    raise ApiError(404, "없는 API입니다.")
                query = {k: v[0] for k, v in parse_qs(url.query).items()}
                return self._json(200, getattr(self.app, name)(query))
            return self._static(url.path)
        except Exception as exc:  # 요청 하나의 실패를 응답으로 알리고 서버는 계속 돈다
            self._fail(exc)

    def do_POST(self):
        if not self._host_ok():
            return self._send(421, "허용하지 않는 Host입니다.".encode("utf-8"), "text/plain; charset=utf-8")
        try:
            url_path = urlsplit(self.path).path
            if url_path == "/api/app/shutdown":
                secret = self.headers.get("X-CV-Shutdown", "")
                if not secret or not secrets.compare_digest(secret, self.app.shutdown_secret):
                    raise ApiError(403, "종료 권한이 없습니다.")
                self._json(200, {"ok": True})
                threading.Thread(target=self.app.request_shutdown, daemon=True).start()
                return
            if not self._origin_ok():
                raise ApiError(403, "허용하지 않는 요청입니다.")
            if not self._token_ok():
                # 화면은 이 문구의 '토큰'을 보고 새 서버의 페이지를 다시 읽는다.
                raise ApiError(403, "토큰이 맞지 않습니다. 페이지를 새로고침하세요.")
            name = POST_ROUTES.get(url_path)
            if not name:
                raise ApiError(404, "없는 API입니다.")
            if not self.headers.get("Content-Type", "").startswith("application/json"):
                raise ApiError(415, "JSON 요청만 받습니다.")
            # 본문 읽기만 감싼다. API 함수 안에서 난 ValueError를 "JSON 오류"로 바꿔 알리지 않게 한다.
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if length <= 0 or length > MAX_BODY:
                    raise ApiError(413, "요청 본문 크기가 맞지 않습니다.")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except ValueError:
                raise ApiError(400, "JSON을 읽지 못했습니다.")
            if not isinstance(body, dict):
                raise ApiError(400, "요청 형식이 맞지 않습니다.")
            return self._json(200, getattr(self.app, name)(body))
        except Exception as exc:
            self._fail(exc)

    def _static(self, path):
        name = "index.html" if path in ("/", "/index.html") else None
        if path.startswith("/static/"):
            name = path[len("/static/"):]
        allowed = set(os.listdir(STATIC_DIR)) if os.path.isdir(STATIC_DIR) else set()
        ext = os.path.splitext(name or "")[1].lower()
        if not name or "/" in name or "\\" in name or name not in allowed or ext not in STATIC_TYPES:
            raise ApiError(404, "없는 파일입니다.")
        with open(os.path.join(STATIC_DIR, name), "rb") as f:
            data = f.read()
        if name == "index.html":
            data = data.replace(b"__CV_TOKEN__", self.app.token.encode("ascii"))
        self._send(200, data, STATIC_TYPES[ext])


class ExclusiveServer(ThreadingHTTPServer):
    """다른 프로그램이 쓰는 포트에 겹쳐 열리지 않는 서버.

    HTTPServer는 SO_REUSEADDR를 켜는데, Windows에서는 이 옵션이 다른 프로세스가 듣고 있는 포트에도
    bind를 허용한다. 그러면 "사용 중이면 빈 포트" 대체가 동작하지 않고 요청이 다른 프로그램으로 갈 수 있다.
    그래서 재사용을 끄고, Windows에서는 SO_EXCLUSIVEADDRUSE로 포트를 독점한다."""
    allow_reuse_address = False

    def server_bind(self):
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()


def _configure_stdio():
    log_path = os.path.join(os.path.dirname(CACHE_PATH), "server.log")
    if sys.stdout is None or sys.stderr is None:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        log_file = open(log_path, "a", encoding="utf-8", errors="replace", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_file
        if sys.stderr is None:
            sys.stderr = log_file
    else:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stderr, "reconfigure"):
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def main():
    _configure_stdio()
    parser = argparse.ArgumentParser(description="ChangeViewer 로컬 서버")
    parser.add_argument("--open", action="store_true", help="시작한 뒤 전용 창(Electron, 없으면 기본 브라우저)으로 연다")
    parser.add_argument("--browser", action="store_true", help="전용 창 대신 기본 브라우저로 연다")
    parser.add_argument("--port", type=int, default=None, help="포트(기본: config.json, 사용 중이면 빈 포트)")
    parser.add_argument("--repo", action="append", default=[], metavar="PATH", help="열 Git 저장소(여러 번 가능)")
    parser.add_argument("--config", default=None, help="추가로 읽을 설정 파일(JSON)")
    parser.add_argument("--tour", action="store_true", help="화면이 열리면 자동 둘러보기(데모 녹화용)를 시작한다")
    args = parser.parse_args()

    app = App(load_config(args.config, args.repo))
    app.tour = args.tour
    Handler.app = app
    port = args.port if args.port is not None else app.config["port"]
    try:
        httpd = ExclusiveServer(("127.0.0.1", port), Handler)
    except OSError:
        httpd = ExclusiveServer(("127.0.0.1", 0), Handler)  # 포트가 사용 중이면 비어 있는 포트로 연다
    httpd.daemon_threads = True
    app.httpd = httpd
    app.port = httpd.server_address[1]
    url = f"http://127.0.0.1:{app.port}/"
    print(f"ChangeViewer: {url}")
    print("AI 작업 기록을 백그라운드에서 읽습니다. 창을 닫으면 서버도 함께 종료됩니다.", flush=True)
    app.index.refresh_async(min_interval=0)
    app.analysis.start()
    app.history.start()
    if args.browser:
        import webbrowser
        webbrowser.open(url)
    elif args.open:
        from cv_desktop import open_window
        # 이전 서버의 창이 남아 있으면 새 토큰이 담긴 페이지를 다시 읽게 한다. 창이 없으면 그냥 새로 연다.
        proc = open_window(url, reload=True, shutdown_secret=app.shutdown_secret, return_proc=True)
        if proc is not None:
            started_at = time.monotonic()

            def _watch_desktop():
                rc = proc.wait()
                elapsed = time.monotonic() - started_at
                # 2.5초 이내 정상 종료(rc==0)는 기존 Electron 창으로 제어권을 넘긴 second-instance 핸드오프다.
                # 그 외(창이 닫히거나 강제 종료됨)에는 백엔드 서버도 즉시 종료한다.
                if elapsed >= 2.5 or rc != 0:
                    app.request_shutdown()

            threading.Thread(target=_watch_desktop, daemon=True).start()
        else:
            # Electron이 없으면(다른 OS·미설치) 기본 브라우저로 연다. 이때 창을 닫아도 서버는 Ctrl+C로 끈다.
            import webbrowser
            print("전용 창(Electron)을 찾지 못해 기본 브라우저로 엽니다.", flush=True)
            webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        for proj in app.config.get("projects", []):
            try:
                app.packets.disconnect(proj["id"])
            except Exception:
                pass
        app.analysis.close()
        app.history.close()


if __name__ == "__main__":
    main()
