# ChangeViewer

**Open any code folder and see how it fits together: modules, imports, classes, inheritance, call flow and your uncommitted changes, including which lines an AI assistant wrote and what they affect.** It's a single executable. There's nothing to install and no setup to do. AI agents can use the same analysis through MCP, a JSON CLI or a local HTTP API.

![ChangeViewer demo](docs/demo.gif)

▶ [Full demo video (mp4)](docs/demo.mp4)

[한국어 안내는 아래에 있어요 ↓](#한국어)

---

## Download and run

1. Download `changeviewer-windows-x64.exe` from **[Releases](https://github.com/PTH9043/ChangeViewer/releases/latest)**. You don't need Python, Node.js, Git or a runtime.
2. Double-click it. Your browser opens at `http://127.0.0.1:8765`.
3. Pick a folder, or drag a folder onto the exe. Everything is detected automatically.

Closing the console window quits ChangeViewer.

> **Windows SmartScreen:** The exe isn't code-signed yet, so Windows may show *"Windows protected your PC"* the first time you run it. Click **More info → Run anyway**. You can also build it yourself from source (see below). The binary isn't packed or obfuscated, it doesn't modify itself, and it only listens on `127.0.0.1`.

Command line:

```text
changeviewer [FOLDER] [--port N] [--no-browser]   open the viewer (optionally on a folder)
changeviewer scan FOLDER [--json] [--out FILE]    one-shot scan: summary, JSON overview, or the full model
changeviewer trace [--repo DIR] -- python app.py  record runtime calls (Python / Node.js)
changeviewer mcp [FOLDER]                         MCP server on stdio, for AI assistants
changeviewer inheritance FOLDER --focus Flask     JSON queries, see "For AI agents and scripts"
```

## What it shows

| Tab | What you get |
|---|---|
| **Overview** | Languages, detected build systems with ready-to-copy commands (CMake, MSBuild/dotnet, npm, Python, Cargo, Go, Maven, Gradle, Meson, Make), entry points, module/folder layout and external packages |
| **Call flow** | A static call graph that starts from an entry point or any function you search for. You can show callees, callers or both, change the depth, and click any node to see its source |
| **Dependencies** | A module-level import graph, plus a per-file list of imports and importers |
| **Classes & functions** | A searchable inventory with base classes, methods and caller/callee counts |
| **Inheritance** | Base classes, interfaces and derived types as a draggable graph (bases left, derived right) with `extends` / `implements` / `virtual` / Go `embeds` and implicit interface satisfaction. The detail panel lists overrides and shows the source; one click opens the file in your editor |
| **Changes** | Uncommitted files with unified or **side-by-side** diffs. A gutter shows **per-line provenance**: the git blame commit and author, or *uncommitted*, plus an **AI** badge when Claude Code, Codex or Gemini CLI wrote the line (with the session and prompt). **Coding-rule issues** are marked inline. An **impact** panel shows the changed functions and classes, the callers that reach them and the subclasses that inherit them. **Baseline commit…** makes one local commit after a confirmation dialog (never pushes) |
| **History** | Commits, with the files changed in each commit and their diffs |
| **Archive** | Snapshots of uncommitted work, taken automatically a few seconds after files change, so intermediate states that never reached git can still be browsed and diffed against HEAD (view only) |
| **Runtime** | Calls observed during a real run, overlaid on the static graph |

Also:

- **Build check** runs the detected build in a temporary copy of the folder (respecting `.gitignore`), so your files are never touched: Cargo, Go, CMake, npm (`--ignore-scripts`), Python (`compileall`, then `pytest` when installed), `dotnet build`, Visual Studio MSBuild (found with `vswhere`), Maven, Gradle and Make. It only starts after you press the button, streams its output, has a 10-minute timeout and can be stopped.
- **Coding rules** for changed lines: line length (120), trailing whitespace, mixed tab/space indentation, line-ending consistency and banned patterns (merge-conflict markers by default). Put a `.changeviewer/rules.json` in the repository to change them:
  ```json
  { "max_line_length": 100, "trailing_whitespace": true, "indent": "spaces", "line_endings": "lf",
    "banned": [{ "pattern": "console\\.log\\(", "message": "remove debug logging", "ext": ["js", "ts"] }] }
  ```
- **Ctrl+K** quick jump to any class, function, file, tab or command. **Project tabs** keep up to six folders one click away (the last four scans stay in memory).
- **Live updates** without polling: a file watcher (ReadDirectoryChangesW / inotify / FSEvents) wakes the page as soon as files or AI logs change.
- **Open in editor**: VS Code (`code --goto`), Visual Studio (`devenv /edit`), JetBrains (`idea --line`) or any command you set in **Settings**. It is started directly, without a shell.

**Arrange it your way.** Both graphs can be edited by hand:

- Drag a node to move it. Shift/Ctrl-click or Shift-drag a box to select several nodes, then drag them together. Connected lines follow.
- Drag a line to bend it. This adds a waypoint. Drag waypoints to reroute, and double-click one to remove it.
- Selecting a node highlights its lines and dims everything else. Wheel zooms, dragging the background pans, and **Fit** recenters.
- **Auto layout** throws away your manual layout for that graph.
- Layouts are saved per repository in the app data folder (`%LOCALAPPDATA%\ChangeViewer\layouts`), never inside your repository.
- Every panel divider can be dragged, both vertical and horizontal ones (lists, graph, details, source, diffs). Sizes are remembered, and double-clicking a divider resets it.

Supported languages: **C, C++, C#, Python, JavaScript, TypeScript/TSX, Java, Kotlin, Go, Rust**. Parsing uses tree-sitter grammars compiled into the binary.

Git is optional. Any folder works. Changes and history appear when the folder is a Git repository, and they're read through the built-in libgit2, so you don't need git on PATH.

## Runtime tracing (optional)

Static call graphs can't see everything, so you can record a real run:

```bash
changeviewer trace --repo . -- python -m mypackage          # or: python script.py
changeviewer trace --repo . -- node server.js
```

Afterwards, open the folder and go to **Runtime**. Pick a trace, and *runtime overlay* highlights the calls that actually happened in the call-flow graph.

- **Python** uses `sys.monitoring` (3.12+) or `sys.setprofile` (older versions) inside a small wrapper script. It counts every call.
- **Node.js** uses the built-in `--cpu-prof` profiler. Counts are CPU samples, so very short functions may not show up.
- Tracing only launches your program through its own interpreter. Nothing is injected into, attached to or hooked into other processes.
- Traces are saved under `%LOCALAPPDATA%\ChangeViewer\traces` (or `~/.local/share/changeviewer` on other systems). Set `CV_HOME` to change the location.

## AI edit attribution (optional, off by default)

Turn on **Settings → Attribute lines to AI coding assistants** and ChangeViewer reads the session logs that these tools already keep on your computer:

| Tool | Folder it reads |
|---|---|
| Claude Code | `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`, `~/.config/claude/projects`) |
| Codex CLI | `~/.codex/sessions` (or `$CODEX_HOME/sessions`) |
| Gemini CLI | `~/.gemini/tmp` |

- Only edits to files **inside the folder you opened** are used. Prompts are shown in the viewer only and never leave the computer. Logs are read, never written.
- A line gets the AI badge when its text matches a line the assistant wrote and the line is uncommitted or was committed after that edit. Short lines such as `}` are ignored. It's a text match, not a guarantee: if you later retyped the same line yourself, it still matches.
- Other locations: `CV_AI_LOG_DIRS="claude=DIR;codex=DIR;gemini=DIR"` (use `:` instead of `;` on macOS/Linux). Add `CV_AI_LOG_ONLY=1` to read only those.

## For AI agents and scripts

The same analysis is available without the UI. Results are JSON with schema `changeviewer/1` and stable ids:
`f:<path>#<Class.method>` for functions, `c:<path>#<Name>` for classes and `x:<Name>` for bases outside the folder (`@line` is added when a name repeats in one file).

**MCP server** (stdio, protocol 2025-06-18 / 2025-03-26 / 2024-11-05). Its tools are `scan_repo`, `get_overview`, `get_structure`, `get_inheritance`, `get_call_graph`, `get_dependencies`, `get_changes`, `get_diff`, `find_symbol`, `get_runtime_trace` and `get_line_provenance`. All of them are read-only.

<details><summary>Claude Code / Claude Desktop / Cursor / Codex configuration</summary>

Claude Code:
```bash
claude mcp add changeviewer -- C:\tools\changeviewer.exe mcp
```
Claude Desktop (`claude_desktop_config.json`) and Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`):
```json
{ "mcpServers": { "changeviewer": { "command": "C:\\tools\\changeviewer.exe", "args": ["mcp"] } } }
```
Codex CLI (`~/.codex/config.toml`):
```toml
[mcp_servers.changeviewer]
command = "C:\\tools\\changeviewer.exe"
args = ["mcp"]
```
Pass a folder (`"args": ["mcp", "D:\\code\\app"]`) to make `path` optional in every call.
</details>

**JSON CLI** (pretty by default, `--json` for one compact line; exit codes 0 ok, 1 error, 2 usage, 3 not found):

```text
changeviewer overview FOLDER
changeviewer structure FOLDER [--kind classes|functions] [--filter TEXT] [--file PREFIX] [--offset N] [--limit N]
changeviewer inheritance FOLDER [--focus CLASS] [--depth N] [--limit N]
changeviewer callgraph FOLDER SYMBOL [--direction callers|callees|both] [--depth N] [--limit N]
changeviewer deps FOLDER [--level modules|files] [--file PREFIX]
changeviewer changes FOLDER [--depth N]          # changed functions/classes + impact
changeviewer diff FOLDER FILE [--commit ID]      # with coding-rule issues
changeviewer symbol FOLDER QUERY
changeviewer blame FOLDER FILE                   # per-line provenance
changeviewer traces FOLDER [--id ID]
```

**HTTP API**: while the viewer runs, `GET /openapi.json` describes every endpoint (also in [docs/openapi.yaml](docs/openapi.yaml)). `GET /api/query/<tool>?...` returns the same results as the MCP tools. Requests need the per-run `X-CV-Token` header and a `127.0.0.1`/`localhost` Host header, so other websites can't call the API.

See also [AGENTS.md](AGENTS.md) and [llms.txt](llms.txt).

## Limitations (please read)

- **Static call graphs are approximate.** Since 0.2.1 a method call is linked only when the receiver's type is known: `self`/`this`/`super`, a typed or constructed local, parameter or field, an import alias, a class name, a Kotlin extension receiver or a JS object that owns the method (`app.use`). `self.logger.debug(…)` therefore stays an external (logging) call instead of being linked to an unrelated `App.debug`. Bare calls follow scope: same file, imports, the same package (Go: always package-local), and only for C/C++ a unique global name.
  - Calls whose receiver type can't be inferred are kept as **name-only guesses**. They are hidden by default (Overview shows how many); tick **name guesses** in Call flow, or pass `--guesses true` / `include_guesses`, to see them as dashed `?` edges.
  - Example, test, benchmark, docs and vendor folders are not used as cross-file call targets for library code (they still link within themselves). Set `CV_RESOLVE_AUX=1` or `"resolve_aux": true` in settings to turn that off.
  - Still missed or approximate: dynamic dispatch through interfaces with many implementations, reflection / `getattr` / `eval`, callbacks and functions passed as values, decorators and monkey-patching, C/C++ macros and templates, generated code, and untyped parameters (e.g. pytest fixtures, Python duck typing).
  - Kotlin Multiplatform `expect`/`actual` copies and same-named classes in several source sets can be linked to a platform variant (the importer's own source set is preferred).
  - Heavily macro-based C++ headers (e.g. nlohmann/json's single header) can attribute a method to the wrong enclosing class name; the target function itself is right.
  - Functions imported inside another function (Python) are visible only to that function for receiver typing, but bare-name calls still see them file-wide.
  - **Runtime fallback:** when a trace exists (`changeviewer trace …`), the call graph marks each edge `static`, `runtime-verified` or `runtime-only`, upgrades guesses the run actually made and drops guesses whose caller ran without making them. Without a trace, results are static only.
- JavaScript prototype inheritance is detected from `util.inherits`, `Object.setPrototypeOf`, `Object.create(...)` into a variable or `X.prototype`, `__proto__` and `mixin/merge/extend/assign(target, X.prototype)`. Prototype changes of a single object inside a function (`Object.setPrototypeOf(req, app.request)`) are not counted as inheritance. JS methods assigned as `app.handle = function` are named `app.handle` (IDs changed in 0.2.1).
- Inheritance is resolved by name: same file, then imported files, then the same folder. When several classes share a name, one is picked and the edge is marked as a guess. C++ templates (CRTP), Python metaclasses and mixins created at runtime aren't understood. Go interface satisfaction is inferred from method names only, not signatures. In Kotlin, `: Base` without `()` is treated as an interface unless the base class is in the folder.
- Impact is static: callers come from the static call graph (same limits as above) and subclasses from the inheritance graph.
- Build check runs real build commands, which can execute project code (tests, build scripts). Only run it on code you trust. MSBuild/C++ needs Visual Studio; Python only byte-compiles unless `pytest` is installed.
- The archive only snapshots folders that are Git repositories, skips files over 2 MB and binary files, and only works while the viewer is running.
- Import resolution covers:
  - relative JS/TS paths, but not `tsconfig` path aliases
  - Python packages
  - Java packages
  - Go module paths
  - Rust `mod`/`use crate::`
  - quoted C/C++ includes
  - C# namespaces
  
  Everything else is listed as an external package.
- Generated, minified, vendored and dependency folders are skipped (`node_modules`, `target`, `build`, `dist`, `vendor`, …), as is anything in `.gitignore`. Scans stop after 20,000 files; you can change that with `CV_MAX_FILES`.
- Tracing currently supports only Python and Node.js. Release builds are Windows x64 only for now. Other platforms can build from source.

## Roadmap

- Runtime traces for .NET (EventPipe), Java (JFR) and native code (ETW), all through OS- or runtime-sanctioned channels
- Debug Adapter Protocol integration for step-level flow
- `tsconfig` paths, CMake `compile_commands.json` includes and Python namespace packages
- macOS and Linux release binaries, and code signing
- Signature-aware override and interface matching

## Build from source

```bash
# Rust 1.85+ with a C compiler (MSVC on Windows, gcc/clang elsewhere)
cargo build --release
./target/release/changeviewer
```

Dependency versions are pinned in `Cargo.lock`. `cargo test` runs the parser and resolver tests.

<details><summary>Speed and memory (one example)</summary>

These were measured on one Windows PC with warm file cache, using `changeviewer scan` against the old Python edition's structure scan. The Python edition does less work: it builds no call graph and no imports.

| Repository | Rust edition | Old Python edition |
|---|---|---|
| flask (83 files) | 37 ms · 15 MB | 414 ms · 33 MB |
| express | 36 ms · 18 MB | 432 ms · 31 MB |
| nlohmann/json (C++) | 429 ms · 66 MB | 3.5 s · 78 MB |

Details: [docs/benchmark.md](docs/benchmark.md).

</details>

## Contributing

Issues and pull requests are welcome. Adding a language usually means adding a tree-sitter grammar crate and a few node-type cases in `src/scan.rs`. Please include a small test like the ones at the bottom of that file.

## License

MIT © 2026 PTH9043. The bundled highlight.js is BSD-3-Clause. See [LICENSE](LICENSE).

---

## 한국어

**폴더 하나만 열면 그 코드가 어떻게 짜여 있는지 바로 보여 줘요.** 모듈, import 관계, 클래스, 호출 흐름, 커밋하지 않은 변경까지 한 화면에서 볼 수 있어요. 실행 파일 하나라 설치나 설정이 필요 없어요.

### 받아서 실행하기

1. **[Releases](https://github.com/PTH9043/ChangeViewer/releases/latest)**에서 `changeviewer-windows-x64.exe`를 받아요. Python, Node.js, Git 같은 건 없어도 돼요.
2. 더블클릭하면 브라우저에 `http://127.0.0.1:8765`가 열려요.
3. 폴더를 고르거나 exe 위에 폴더를 끌어다 놓으면 끝이에요. 언어, 빌드 시스템, 진입점, 모듈, 호출 흐름을 자동으로 찾아요.

> **SmartScreen 안내:** 아직 코드 서명을 하지 않아서 처음 실행할 때 "Windows의 PC 보호" 창이 뜰 수 있어요. **추가 정보 → 실행**을 누르면 돼요. 직접 빌드해서 써도 되고요. 압축(packing)이나 난독화는 하지 않았고, `127.0.0.1`에서만 접속을 받아요.

### 주요 기능

- **개요**: 언어 비율, 자동 감지한 빌드 시스템과 복사해서 바로 쓸 수 있는 명령, 진입점, 모듈 구성, 외부 패키지를 보여 줘요.
- **호출 흐름**: 진입점이나 검색한 함수에서 출발하는 정적 호출 그래프예요. 깊이와 방향(호출 대상 / 호출하는 곳 / 양쪽)을 바꿀 수 있고, 노드를 누르면 소스가 보여요.
- **의존 관계**: 모듈 단위 import 그래프와, 파일별로 무엇을 import하고 누가 import하는지 보여 줘요.
- **클래스·함수**: 검색할 수 있는 목록이에요. 상위 타입, 메서드, 호출 수가 함께 나와요.
- **변경 사항 / 이력**: Git 변경과 diff를 보여 주고, **바뀐 함수**를 호출 흐름과 이어 줘요. 내장 libgit2를 써서 git을 따로 설치하지 않아도 돼요.
- **직접 배치**: 노드를 끌어 옮길 수 있어요. Shift/Ctrl 클릭이나 Shift 드래그로 여러 개를 골라 함께 옮기면 연결선도 따라와요. 선을 끌면 꺾이고, 꺾은 점을 더블클릭하면 없어져요. 선택한 노드에 이어진 선만 강조돼요. **자동 배치**를 누르면 처음 배치로 돌아가요. 배치는 저장소별로 앱 데이터 폴더에 저장되고, 저장소 안에는 아무것도 쓰지 않아요.
- **패널 크기 조절**: 모든 패널 경계선(세로·가로)을 끌어서 크기를 바꿀 수 있어요. 크기는 기억되고, 경계선을 더블클릭하면 원래대로 돌아가요.
- **상속 구조**: 상위 클래스·인터페이스·하위 타입을 끌어 옮길 수 있는 그래프로 보여 줘요 (왼쪽 상위, 오른쪽 하위). extends / implements / virtual / Go 임베드와 암묵적 인터페이스 구현까지 표시하고, 오버라이드 목록과 소스를 같이 보여 줘요. C++, C#, Java, Kotlin, Python, TS/JS, Go를 지원해요.
- **줄 단위 출처**: 변경 탭의 diff(한 줄 보기 / 나란히 보기) 옆에 git blame 커밋·작성자, 또는 "미커밋"이 표시되고, Claude Code·Codex·Gemini CLI가 쓴 줄에는 **AI** 배지와 세션·프롬프트가 붙어요. 이 기능은 기본으로 꺼져 있고, 설정에서 켜면 이 컴퓨터의 세션 로그 중 열린 폴더 안 파일 기록만 읽어요.
- **영향 범위**: 바뀐 함수·클래스, 그 함수를 부르는 호출자, 그 클래스를 상속한 하위 클래스를 그래프로 보여 줘요.
- **코딩 규칙 검사**: 줄 길이, 줄 끝 공백, 탭/스페이스 섞임, 줄바꿈 문자, 금지 패턴(기본은 충돌 마커)을 바뀐 줄에만 적용해서 diff 안에 표시해요. `.changeviewer/rules.json`으로 바꿀 수 있어요.
- **빌드 검사**: 감지한 빌드(Cargo, Go, CMake, npm, Python, dotnet, MSBuild, Maven, Gradle, Make)를 임시 복사본에서 돌려요. 원본은 건드리지 않고, 버튼을 눌러야만 실행돼요. 출력은 실시간으로 보이고 시간 제한과 중지 버튼이 있어요.
- **변경 보관함**: 커밋하지 않은 중간 상태를 파일이 바뀔 때마다 자동으로 압축 저장해요 (앱 데이터 폴더). 보기 전용이에요. **기준 커밋 만들기**는 확인 창을 거쳐 로컬 커밋 하나만 만들고, push는 하지 않아요.
- **Ctrl+K 빠른 이동**, **프로젝트 탭**, **에디터에서 열기**(VS Code, Visual Studio, JetBrains, 직접 지정)를 지원해요.
- **AI 에이전트 연동**: `changeviewer mcp`(MCP stdio 서버), `--json` CLI, `/openapi.json` HTTP API로 같은 분석 결과를 쓸 수 있어요. 설정 예시는 위 영어 섹션 "For AI agents and scripts"에 있어요.
- **런타임**: `changeviewer trace -- python app.py` 또는 `-- node app.js`로 실행해 두면, 실제로 일어난 호출을 그래프 위에 겹쳐 보여 줘요. Python은 `sys.monitoring`/`sys.setprofile`, Node는 `--cpu-prof`처럼 공식 기능만 써요. 다른 프로세스에 주입하지 않아요.

### 한계

- 정적 호출 그래프는 근사치예요. 0.2.1부터는 받는 쪽 타입(self/this, 타입이 있거나 생성된 변수·필드, import, 클래스 이름)을 알 때만 메서드 호출을 연결해요. 그래서 `self.logger.debug(…)`를 엉뚱한 `App.debug`로 잇지 않아요. 타입을 모르는 호출은 "이름 추정"으로 따로 두고 기본으로 숨겨요(호출 흐름의 "이름 추정"을 켜면 점선으로 보여요). 예제·테스트·문서·vendor 폴더는 라이브러리 코드의 연결 대상에서 빼요(`CV_RESOLVE_AUX=1`로 끌 수 있어요). 동적 디스패치, 리플렉션, 콜백, 매크로·템플릿, 생성 코드, 타입 없는 매개변수(pytest fixture 등)를 거치는 호출은 여전히 빠질 수 있어요. 런타임 추적이 있으면 간선을 static / runtime-verified / runtime-only로 표시하고, 추정 호출을 확인하거나 지워요.
- 상속 관계는 이름으로 찾아요. 같은 이름이 여러 개면 하나를 골라 "추정"으로 표시해요. AI 표시는 텍스트 일치 방식이라 같은 줄을 직접 다시 쳤어도 AI로 보일 수 있어요. 빌드 검사는 실제 빌드 명령(테스트·빌드 스크립트 포함)을 실행하니 믿을 수 있는 코드에만 써 주세요.
- 지금 런타임 추적은 Python과 Node.js만 돼요. 배포 바이너리도 아직 Windows x64용만 있어요.

기여와 이슈는 언제든 환영해요. 라이선스는 MIT예요.
