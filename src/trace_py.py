# ChangeViewer runtime trace for Python (launched by `changeviewer trace -- python ...`).
# Uses only sanctioned interpreter hooks: sys.monitoring (3.12+) or sys.setprofile (older).
# Records caller -> callee counts for functions whose source is inside the repository.
import atexit, json, os, runpy, sys, threading, time

_out, _root_arg = sys.argv[1], sys.argv[2]
_args = sys.argv[sys.argv.index("--") + 1:]
_root = os.path.normcase(os.path.abspath(_root_arg))
_edges, _calls, _cache = {}, {}, {}
_started = time.time()


def _info(code):
    r = _cache.get(code)
    if r is None:
        r = False
        try:
            if code.co_filename.startswith("<"):
                raise ValueError
            if not (code.co_flags & 0x2) and code.co_name != "<module>":
                raise ValueError  # class bodies are not functions
            a = os.path.abspath(code.co_filename)
            if os.path.normcase(a).startswith(_root + os.sep):
                rel = os.path.relpath(a, os.path.abspath(_root_arg)).replace(os.sep, "/")
                r = (rel, getattr(code, "co_qualname", code.co_name), code.co_firstlineno)
        except Exception:
            pass
        _cache[code] = r
    return r


def _record(code, caller):
    ci = _info(code)
    if not ci:
        return False
    _calls[ci] = _calls.get(ci, 0) + 1
    f, hops = caller, 0
    while f is not None and hops < 64:
        pi = _info(f.f_code)
        if pi:
            k = (pi, ci)
            _edges[k] = _edges.get(k, 0) + 1
            break
        f, hops = f.f_back, hops + 1
    return True


_mon = getattr(sys, "monitoring", None)
if _mon is not None:
    _TOOL = _mon.PROFILER_ID
    _mon.use_tool_id(_TOOL, "changeviewer")

    def _on_start(code, offset):
        if _info(code) is False:
            return _mon.DISABLE
        f = sys._getframe(1)
        _record(code, f.f_back if f.f_code is code else f)

    _mon.register_callback(_TOOL, _mon.events.PY_START, _on_start)
    _mon.set_events(_TOOL, _mon.events.PY_START)
    _mode = "sys.monitoring"
else:
    def _prof(frame, event, arg):
        if event == "call":
            _record(frame.f_code, frame.f_back)

    sys.setprofile(_prof)
    threading.setprofile(_prof)
    _mode = "sys.setprofile"


def _dump():
    try:
        if _mon is not None:
            _mon.set_events(_TOOL, 0)
            _mon.free_tool_id(_TOOL)
        else:
            sys.setprofile(None)
    except Exception:
        pass
    fn = lambda t: {"file": t[0], "name": t[1], "line": t[2]}
    data = {
        "kind": "python", "mode": _mode, "command": " ".join(_args), "started": int(_started * 1000),
        "duration_ms": int((time.time() - _started) * 1000),
        "edges": [{"caller": fn(a), "callee": fn(b), "count": n} for (a, b), n in _edges.items()],
        "functions": [dict(fn(k), count=n) for k, n in _calls.items()],
    }
    with open(_out, "w", encoding="utf-8") as f:
        json.dump(data, f)


atexit.register(_dump)
if not _args:
    sys.exit("usage: changeviewer trace -- python script.py [args]")
if _args[0] == "-m" and len(_args) > 1:
    sys.argv = [_args[1]] + _args[2:]
    sys.path[0] = os.getcwd()
    runpy.run_module(_args[1], run_name="__main__", alter_sys=True)
else:
    sys.argv = _args
    sys.path[0] = os.path.dirname(os.path.abspath(_args[0]))
    runpy.run_path(_args[0], run_name="__main__")
