#!/usr/bin/env python3
"""End-to-end regression tests for the ChangeViewer executable (stdlib only).

usage: python tests/regression.py path/to/changeviewer[.exe] [--ui]
Builds a throw-away fixture repository, then checks the CLI (exit codes, queries, trace), the MCP stdio server,
the local HTTP API (token/Host checks, OpenAPI, inheritance, provenance, AI-log toggle, build check, rules,
snapshots, baseline commit) and, with --ui, the browser UI (tabs, Ctrl+K, draggable dividers and nodes) through
headless Chrome. Nothing outside the temporary folder is touched (CV_HOME points into it).
"""
import json, os, re, shutil, socket, subprocess, sys, tempfile, time, urllib.request, urllib.error

EXE = os.path.abspath(sys.argv[1]); UI = "--ui" in sys.argv
TMP = tempfile.mkdtemp(prefix="cvreg-"); FX = os.path.join(TMP, "fx"); os.makedirs(FX)
ENV = dict(os.environ, CV_HOME=os.path.join(TMP, "home"), CV_AI_LOG_DIRS="claude=" + os.path.join(TMP, "claude"), CV_AI_LOG_ONLY="1")
PY = sys.executable  # the interpreter running this script (python3 on Windows can be a Store alias)
results = []

def check(name, ok, detail=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail and not ok else ""), flush=True)

def w(rel, text):
    p = os.path.join(FX, rel); os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", newline="\n", encoding="utf-8") as f: f.write(text)

def git(*a): return subprocess.run(["git", "-C", FX, *a], capture_output=True, text=True, encoding="utf-8", errors="replace", env=dict(ENV, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@e", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@e"))

def cli(*a, inp=None):
    r = subprocess.run([EXE, *a], capture_output=True, text=True, encoding="utf-8", errors="replace", env=ENV, input=inp, timeout=120)
    return r.returncode, r.stdout, r.stderr

# ---------------------------------------------------------------- fixture
w("shop/app.py", '''import logging
from shop.util import helper


class Base:
    def run(self):
        self.step()

    def step(self):
        pass


class Child(Base):
    def __init__(self):
        self.log = logging.getLogger("x")

    def step(self):
        self.log.debug("step")
        helper()


def main():
    Child().run()


if __name__ == "__main__":
    main()
''')
w("shop/util.py", "def helper():\n    return 1\n")
w("shop/__init__.py", "")
w("run.py", "from shop.app import main\nmain()\n")
w("web/a.js", "class A { go() { return 1; } }\nclass B extends A { go() { return super.go(); } }\nmodule.exports = { A, B };\n")
w("native/shape.hpp", "struct Shape { virtual void draw() = 0; };\nstruct Circle : public Shape { void draw() override {} };\n")
w("pyproject.toml", "[project]\nname='fx'\nversion='0'\n")
git("init", "-q"); git("config", "user.name", "t"); git("config", "user.email", "t@e"); git("add", "-A"); git("commit", "-q", "-m", "init")
# uncommitted change with a rule issue (trailing whitespace)
w("shop/util.py", "def helper():\n    x = 2   \n    return x\n")
# fake Claude Code log that wrote util.py
os.makedirs(os.path.join(TMP, "claude", "p"))
with open(os.path.join(TMP, "claude", "p", "s1.jsonl"), "w", encoding="utf-8") as f:
    f.write(json.dumps({"type": "user", "sessionId": "s1", "timestamp": "2026-01-01T00:00:00Z", "message": {"content": "make helper return 2"}}) + "\n")
    f.write(json.dumps({"type": "assistant", "sessionId": "s1", "timestamp": "2026-01-01T00:00:01Z", "cwd": FX, "message": {"content": [{"type": "tool_use", "name": "Edit", "input": {"file_path": os.path.join(FX, "shop", "util.py"), "old_string": "    return 1", "new_string": "    x = 2   \n    return x"}}]}}) + "\n")

# ---------------------------------------------------------------- CLI
rc, out, _ = cli("--version"); check("cli --version", rc == 0 and re.match(r"changeviewer \d+\.\d+\.\d+", out), out)
rc, out, _ = cli("overview", FX, "--json"); ov = json.loads(out) if rc == 0 else {}
check("cli overview exit 0 + schema", rc == 0 and ov.get("schema") == "changeviewer/1", out[:200])
rc, out, _ = cli("symbol", FX, "helper", "--json"); check("cli symbol finds helper", rc == 0 and json.loads(out)["total"] >= 1, out[:200])
rc, out, _ = cli("callgraph", FX, "zzzz_nope", "--json"); check("cli exit 3 for unknown symbol", rc == 3, rc)
rc, out, _ = cli("callgraph"); check("cli exit 2 for bad usage", rc == 2, rc)
rc, out, _ = cli("callgraph", FX, "Child.step", "--direction", "callees", "--json"); cg = json.loads(out) if rc == 0 else {}
tos = {e["to"] for e in cg.get("edges", [])}
check("callgraph Child.step -> helper (import)", any(t.endswith("#helper") for t in tos), tos)
check("callgraph: self.log.debug not linked to a repo function", not any("debug" in t for t in tos), tos)
rc, out, _ = cli("callgraph", FX, "Base.run", "--direction", "callees", "--json")
check("callgraph Base.run -> self.step", rc == 0 and any(e["to"].endswith("Base.step") for e in json.loads(out)["edges"]), out[:300])
rc, out, _ = cli("inheritance", FX, "--json"); inh = json.loads(out) if rc == 0 else {}
rels = {(e["from"].split("#")[-1], e["to"].split("#")[-1], e["rel"]) for e in inh.get("edges", [])}
check("inheritance py Child->Base", ("Child", "Base", "extends") in rels, rels)
check("inheritance js B->A", ("B", "A", "extends") in rels, rels)
check("inheritance cpp Circle->Shape", any(a == "Circle" and b == "Shape" for a, b, _ in rels), rels)
rc, out, _ = cli("changes", FX, "--json"); ch = json.loads(out) if rc == 0 else {}
check("changes lists shop/util.py", rc == 0 and "shop/util.py" in json.dumps(ch), out[:300])
rc, out, _ = cli("diff", FX, "shop/util.py", "--json"); d = json.loads(out) if rc == 0 else {}
check("diff has hunks + trailing-whitespace rule issue", rc == 0 and d.get("hunks") and any("whitespace" in i["rule"] for i in d.get("issues", [])), out[:400])
rc, out, _ = cli("blame", FX, "shop/app.py", "--json"); check("blame returns per-line provenance", rc == 0 and len(json.loads(out).get("lines", [])) >= 20, out[:200])
rc, out, err = cli("trace", "--repo", FX, "--", PY, os.path.join(FX, "run.py"))
rc2, out2, _ = cli("traces", FX, "--json"); tr = json.loads(out2) if rc2 == 0 else {}
check("trace python + traces lists it", rc == 0 and tr.get("trace") and tr["trace"]["total_edges"] >= 2, (rc, err[-300:], out2[:300]))
rc, out, _ = cli("callgraph", FX, "Child.step", "--direction", "callees", "--json")
check("callgraph marks runtime-verified edges when a trace exists", rc == 0 and any(e.get("verified") for e in json.loads(out)["edges"]), out[:400])

# ---------------------------------------------------------------- MCP
msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_call_graph", "arguments": {"path": FX, "symbol": "main"}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "get_inheritance", "arguments": {"path": FX, "focus": "Base"}}}]
rc, out, _ = cli("mcp", FX, inp="\n".join(json.dumps(m) for m in msgs) + "\n")
resp = {r.get("id"): r for r in (json.loads(l) for l in out.splitlines() if l.strip())}
check("mcp initialize", resp.get(1, {}).get("result", {}).get("protocolVersion"), out[:200])
names = [t["name"] for t in resp.get(2, {}).get("result", {}).get("tools", [])]
check("mcp tools/list = 11 tools", len(names) == 11, names)
check("mcp tools/call get_call_graph", not resp.get(3, {}).get("result", {}).get("isError") and "main" in json.dumps(resp.get(3)), str(resp.get(3))[:300])
check("mcp tools/call get_inheritance", "Child" in json.dumps(resp.get(4)), str(resp.get(4))[:300])

# ---------------------------------------------------------------- HTTP server
s = socket.socket(); s.bind(("127.0.0.1", 0)); PORT = s.getsockname()[1]; s.close()
srv = subprocess.Popen([EXE, FX, "--port", str(PORT), "--no-browser"], env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
BASE = f"http://127.0.0.1:{PORT}"
def req(path, body=None, token=True, host=None, method=None):
    h = {"Content-Type": "application/json"}
    if token: h["X-CV-Token"] = TOKEN
    if host: h["Host"] = host
    r = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(), headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=60) as x: return x.status, json.loads(x.read() or b"null")
    except urllib.error.HTTPError as e: return e.code, None
try:
    for _ in range(100):
        try: html = urllib.request.urlopen(BASE + "/", timeout=2).read().decode(); break
        except Exception: time.sleep(0.1)
    TOKEN = re.search(r'name="cv-token" content="([^"]+)"', html).group(1)
    for _ in range(200):
        st, m = req("/api/model")
        if st == 200: break
        time.sleep(0.1)
    check("api model ready", st == 200 and m["stats"]["files"] >= 5, st)
    st, _ = req("/api/state", token=False); check("api 401 without token", st == 401, st)
    st, _ = req("/api/state", host="evil.example:80"); check("api 403 for foreign Host", st == 403, st)
    st, oa = req("/openapi.json", token=False); check("openapi.json 200", st == 200 and oa.get("openapi", "").startswith("3"), st)
    st, v = req("/api/inheritance"); check("api inheritance", st == 200 and len(v.get("edges", [])) >= 3, st)
    st, v = req("/api/provenance?path=shop/app.py"); check("api provenance (blame)", st == 200 and len(v.get("lines", [])) >= 20, st)
    st, v = req("/api/ai"); check("ai attribution off by default", st == 200 and v["enabled"] is False, v)
    req("/api/settings", {"ai_attribution": True})
    st, v = req("/api/ai"); check("ai attribution on -> claude edit found", st == 200 and v["enabled"] and v["total"] >= 1 and v["edits"][0]["tool"] == "claude", v)
    st, v = req("/api/provenance?path=shop/util.py"); check("provenance attributes a line to claude", st == 200 and "claude" in json.dumps(v), json.dumps(v)[:300])
    req("/api/settings", {"ai_attribution": False})
    st, v = req("/api/ai"); check("ai attribution off again", v["enabled"] is False, v)
    st, v = req("/api/rules"); check("api rules defaults", st == 200 and v["rules"]["max_line_length"] == 120, v)
    st, v = req("/api/build/plan"); check("build plan detected", st == 200 and len(v.get("plans", [])) >= 1, v)
    st, _ = req("/api/build/run", {"index": 0}); check("build run refuses without confirm", st == 400, st)
    st, v = req("/api/build/run", {"index": 0, "confirm": True}); ok = st == 200
    for _ in range(300):
        st2, bs = req("/api/build/status")
        if bs and bs.get("state") not in ("running", "copying"): break
        time.sleep(0.2)
    check("build check runs to completion", ok and bs and bs.get("state") == "passed" and bs.get("exit_code") == 0, json.dumps(bs)[:300])
    st, v = req("/api/stash", {}); check("snapshot created", st == 200 and v.get("created"), v)
    st, v = req("/api/stash"); check("snapshot listed", st == 200 and len(v.get("snapshots", [])) >= 1, str(v)[:200])
    st, v = req("/api/baseline", {}); check("baseline preview without confirm", st == 200 and v.get("preview"), v)
    st, v = req("/api/baseline", {"confirm": True, "message": "baseline"}); check("baseline commit", st == 200 and v.get("ok") and not v.get("pushed"), v)
    check("baseline commit is in git log", "baseline" in git("log", "--oneline", "-1").stdout, git("log", "--oneline", "-1").stdout)
    st, v = req("/api/query/call_graph?symbol=main"); check("http query api (call_graph)", st == 200 and v.get("schema") == "changeviewer/1", st)
    if UI:
        r = subprocess.run(["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui_test.mjs"), BASE], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
        for line in r.stdout.splitlines():
            if line.startswith(("PASS ", "FAIL ")): check("ui " + line[5:], line.startswith("PASS"))
        if r.returncode != 0 and not any(n.startswith("ui ") for n, _ in results): check("ui test ran", False, r.stderr[-500:])
finally:
    srv.terminate()
    try: srv.wait(5)
    except Exception: srv.kill()
    shutil.rmtree(TMP, ignore_errors=True)

bad = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(bad)}/{len(results)} passed" + (": FAILED " + ", ".join(bad) if bad else ""))
sys.exit(1 if bad else 0)
