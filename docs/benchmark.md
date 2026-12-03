# Benchmark

**Setup:** one Windows 11 PC, release build of ChangeViewer 0.1.0, Python 3.11 for the old edition. The file cache was warm and each scan ran once after a warm-up run. Peak memory is the process peak working set: `K32GetProcessMemoryInfo` for Rust, and `psapi` from inside the Python process for the old edition.

- Rust: `changeviewer scan <repo>`. This covers tree-sitter parsing, imports, classes/functions, the call graph and entry points.
- Python edition: `cv_structure.StructureIndex().graph` only. That's the class structure, with no call graph. The interpreter alone takes about 12 MB.

| Repository | Rust time | Rust peak | Python time | Python peak |
|---|---|---|---|---|
| itsdangerous | 8 ms | 9.0 MB | 118 ms (+44 ms import) | 25.3 MB |
| flask | 37 ms | 15.1 MB | 414 ms | 33.4 MB |
| express | 36 ms | 17.5 MB | 432 ms | 31.0 MB (found 0 nodes) |
| nlohmann/json | 429 ms | 65.6 MB | 3545 ms | 78.3 MB |

With a stripped PATH (`PATH=C:\Windows\System32;C:\Windows`, where `python`, `node` and `git` all fail), the exe scanned flask in 42 ms with a 15.6 MB peak.

These are single measurements on one machine, so treat them as an order of magnitude, not a precise comparison.
