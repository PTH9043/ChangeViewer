## ChangeViewer 0.2.0

Single Windows x64 executable — download `changeviewer-windows-x64.exe` and run it. Everything stays on this computer (the viewer listens on 127.0.0.1 only).

### New
- **Inheritance tab** — class/interface hierarchy with overrides for C++ (multiple and virtual inheritance), C#, Java, Python, TypeScript/JavaScript, Kotlin and Go (embedding / implicit interfaces, best-effort). Drag to arrange; the layout is saved per repository.
- **Changes tab** — unified or side-by-side diff with per-line provenance (git blame) and, if you turn it on, which AI tool wrote the line (Claude Code, Codex, Gemini CLI) with its prompt. Coding-rule warnings on changed lines. Impact panel: changed functions, their callers and affected subclasses.
- **AI edit attribution** — off by default. Reads only the standard local log folders and only entries for files inside the opened repository; updates on file events.
- **Build check** — detects Cargo, CMake, MSBuild/.sln, dotnet, npm, Python, Go, Maven, Gradle, Make; runs in a temporary copy only after you confirm, with streamed output, timeout and cancel.
- **Coding rules** — `.changeviewer/rules.json` per repository (max line length, trailing whitespace, indentation style, line endings, banned patterns).
- **Archive tab** — automatic view-only snapshots of uncommitted work, plus a baseline commit behind a confirmation dialog (never pushes).
- **For AI agents and scripts** — `changeviewer mcp [FOLDER]` (Model Context Protocol, stdio, 11 read-only tools), JSON CLI (`overview`, `structure`, `inheritance`, `callgraph`, `deps`, `changes`, `diff`, `symbol`, `blame`, `traces`), `/openapi.json` and `docs/openapi.yaml`, `AGENTS.md`, `llms.txt`.
- Ctrl+K command palette, project tabs, live updates, "open in editor" (VS Code, Visual Studio, JetBrains or a custom command).

### Known limitations
- Analysis is static and name-based: calls through dynamic dispatch or same-named methods can resolve to the wrong target.
- JavaScript prototype-based inheritance (e.g. Express) is not detected; heavily macro-generated C++ classes may be missed.
- AI attribution matches log entries to current line text; it is a hint, not proof.
