## ChangeViewer 0.2.1

Accuracy release. Single Windows x64 executable — download `changeviewer-windows-x64.exe` and run it. Everything stays on this computer (127.0.0.1 only).

### Fixed: name-only false call links
- Method calls are now resolved by **receiver type** (`self`/`this`/`super`, typed or constructed locals, parameters and fields, return types, import aliases, class names, Rust module paths, Kotlin extension receivers, JS objects that own the method). Example: Flask `self.logger.debug(…)` is no longer linked to `App.debug`; Express `app.handle` is no longer linked to `create` in `examples/`.
- Calls with an unknown receiver are kept as **name-only guesses**, hidden by default (`--guesses true`, MCP `include_guesses`, UI "name guesses" toggle).
- Examples / tests / benchmarks / docs / vendor folders are no longer cross-file targets for library code (`CV_RESOLVE_AUX=1` or `"resolve_aux": true` restores the old behaviour).
- Go: unqualified calls stay package-local. C++: `ns::Class::method` uses the closest qualifier; `std` containers are not linked to repo methods. Rust: calls inside macros (`format!`, `json!`, …), `?` expressions, `crate::`/module paths and `static` items are resolved. Kotlin: `a.b()` navigation calls and extension functions. Python: function-local imports no longer leak to other functions.
- Java/Kotlin imports with several matching files (Kotlin Multiplatform) are now resolved deterministically (scan results used to vary between runs).
- UI: switching tabs before any project is open no longer throws an error.

### New
- **JavaScript prototype inheritance**: `util.inherits`, `Object.setPrototypeOf`, `Object.create`, `__proto__`, and mixins such as `merge(app, EventEmitter.prototype)`. Express now shows 4 relationships (was 0).
- **Runtime fallback**: with a recorded trace, call-graph edges are labelled `static`, `runtime-verified` or `runtime-only`; guesses the run made are upgraded, guesses whose caller ran without making them are dropped.

### Faster
- Call resolution runs on all cores and no longer scans every function for every constructor call (Django, 2,986 files: scan 7.0 s → 0.72 s on the test machine).
- Node `.cpuprofile` conversion uses typed parsing and merges all profiles of a run (child processes no longer overwrite each other): 2.5 MB profile 64 ms → 15 ms.

### Changed
- JS function IDs for methods assigned to objects now include the owner, e.g. `f:lib/application.js#app.handle` (was `#handle`).
- Fewer call edges on some repositories (e.g. Flask 1,282 → 769): dropped edges were mostly name-only links; they are still available as guesses.

### Known limitations
- Untyped parameters (pytest fixtures, duck typing), dynamic dispatch with many implementations, reflection, callbacks, decorators, C/C++ macros/templates and generated code can still be missed.
- Kotlin Multiplatform `expect`/`actual` copies may link to a platform variant.
- Macro-heavy C++ headers can attribute a method to the wrong enclosing class name (the target function itself is right).
- Tracing supports Python and Node.js only; release binary is Windows x64 only.

SHA256 is listed below the assets.
