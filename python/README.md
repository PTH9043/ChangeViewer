# ChangeViewer — Python edition (legacy, full-featured)

This is the original Python implementation that the single-binary edition grew out of. It needs Python 3.10+ and Git, and optionally Electron. It has a few features the Rust edition doesn't have yet:

- Attribution of AI coding-agent edits (Claude Code / Codex / Gemini session logs) to individual lines and requests
- A per-class "change graph" and an archive of saved working-tree snapshots
- Build checks that run the detected build or test command on a temporary copy of the repo

```bash
python -m pip install -r requirements.txt   # optional: tree-sitter for non-C++ languages
python server.py --open --repo /path/to/repo
```

On Windows you can also run `ChangeViewer.bat C:\path\to\repo`. Configuration examples are in `config.example.json`. Demo repositories can be generated with `tools/make_demo_repos.py`.
