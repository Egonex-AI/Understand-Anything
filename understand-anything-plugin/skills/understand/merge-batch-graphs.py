import json
import hashlib
import os
import posixpath
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any
from xml.etree import ElementTree


def resolve_ua_dir(root: Path) -> Path:
    """Mirror core resolveUaDir: legacy .understand-anything/ wins if present."""
    legacy = root / ".understand-anything"
    return legacy if legacy.is_dir() else root / ".ua"


# ── Configuration ─────────────────────────────────────────────────────────

VALID_NODE_PREFIXES = {
    "file", "func", "function", "class", "module", "concept",
    "config", "document", "service", "table", "endpoint",
    "pipeline", "schema", "resource",
    "domain", "flow", "step",
    # Knowledge-base node types (schema.ts NodeType enum)
    "article", "entity", "topic", "claim", "source",
}

# Precompiled once at import time. The previous inline form rebuilt and
# re-escaped this 24-alternative pattern *string* on every node (the regex
# cache keys on the final string, so only the compile was cached — the
# join + re.escape work was not). Benchmarked ~15x faster on large graphs.
# The `:`-delimited group + anchoring makes alternation order (and hence the
# unordered-set iteration order) irrelevant to matching, so hoisting is
# byte-for-byte equivalent.
_PROJECT_PREFIX_RE = re.compile(
    r"^[^:]+:(" + "|".join(re.escape(p) for p in VALID_NODE_PREFIXES) + r"):(.+)$"
)

# project-scanner 的 fileCategory 只有在 filePath 证据吻合时才能移除。
FILE_CATEGORIES = {
    "code", "config", "docs", "doc", "infra", "data", "script", "markup",
}

# node.type → canonical ID prefix
TYPE_TO_PREFIX: dict[str, str] = {
    "file": "file",
    "function": "function",
    "func": "function",
    "class": "class",
    "module": "module",
    "concept": "concept",
    "config": "config",
    "document": "document",
    "service": "service",
    "table": "table",
    "endpoint": "endpoint",
    "pipeline": "pipeline",
    "schema": "schema",
    "resource": "resource",
    "domain": "domain",
    "flow": "flow",
    "step": "step",
    # Knowledge-base node types
    "article": "article",
    "entity": "entity",
    "topic": "topic",
    "claim": "claim",
    "source": "source",
}

COMPLEXITY_MAP: dict[str, str] = {
    "low": "simple",
    "easy": "simple",
    "medium": "moderate",
    "intermediate": "moderate",
    "high": "complex",
    "hard": "complex",
    "difficult": "complex",
}

VALID_COMPLEXITY = {"simple", "moderate", "complex"}

# 与 full-analysis-contract.mjs 的整文件身份契约一致。
CANONICAL_WHOLE_FILE_NODE_TYPES = frozenset({
    "file", "config", "document", "service", "pipeline", "schema", "resource",
    "table", "endpoint",
})


# ── tested_by linker configuration ────────────────────────────────────────

# JS/TS family: a `.test.ts` file may be testing a `.ts`, `.tsx`, `.js`, etc.
# We try each candidate extension in priority order.
_JS_TS_EXTS: tuple[str, ...] = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue")
_JS_TS_TEST_EXTS: frozenset[str] = frozenset(_JS_TS_EXTS)

# Mirrored production roots — when a test sits under `tests/`, it might be
# mirroring `src/`, `app/`, `lib/`, or the project root.
_MIRROR_PRODUCTION_ROOTS: tuple[str, ...] = ("src", "app", "lib", "")

# Per-extension test-name patterns: ext → (prefix_patterns, suffix_patterns).
# A basename qualifies as a test if its stem starts with any prefix or ends
# with any suffix listed for its extension. JS/TS family is handled separately
# because its `.test`/`.spec` infix sits on the *stem* of a double-extension
# basename (e.g. `foo.test.ts` has ext `.ts`, stem `foo.test`).
_TEST_NAME_PATTERNS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    ".go": ((), ("_test",)),
    ".py": (("test_",), ("_test",)),
    ".java": ((), ("Test", "Tests", "IT")),
    ".kt": ((), ("Test", "Tests")),
    ".scala": ((), ("Spec", "Suite", "Test", "Tests")),
    ".cs": ((), ("Test", "Tests")),
    ".swift": ((), ("Tests", "Test", "Spec")),
    ".rs": (("test_",), ("_test", "_tests")),
    ".rb": (("test_",), ("_test", "_spec")),
    ".php": ((), ("Test",)),
    ".c": (("test_",), ("_test",)),
    ".cpp": (("test_",), ("_test",)),
    ".cc": (("test_",), ("_test",)),
}

# These language configs treat every source file below `tests/` as part of a
# test target, even when the basename itself has no test marker.  JS/TS is
# intentionally absent: files such as `__tests__/helpers.ts` remain helpers.
_TEST_DIRECTORY_EXTENSIONS: frozenset[str] = frozenset({".swift", ".rs", ".php", ".py"})

_EXACT_TEST_STEMS: dict[str, frozenset[str]] = {
    # pytest fixture and hook configuration modules (auto-discovered by basename).
    ".py": frozenset({"conftest"}),
    ".rb": frozenset({"spec_helper"}),
    # Rust's out-of-line unit-test module: `#[cfg(test)] mod tests;`.
    ".rs": frozenset({"tests"}),
}


# Mirrors packages/core/src/schema.ts so the dashboard validator has nothing
# left to auto-correct for the `direction` field on merged graphs.
_DIRECTION_ALIASES: dict[str, str] = {
    "to": "forward", "outbound": "forward",
    "from": "backward", "inbound": "backward",
    "both": "bidirectional", "mutual": "bidirectional",
}
_VALID_DIRECTIONS: frozenset[str] = frozenset({"forward", "backward", "bidirectional"})


def normalize_direction(value: Any) -> str:
    """Canonicalize an edge `direction` value to one of the schema enum members."""
    if not isinstance(value, str) or not value:
        return "forward"
    candidate = value.lower()
    candidate = _DIRECTION_ALIASES.get(candidate, candidate)
    if candidate not in _VALID_DIRECTIONS:
        raise ValueError(f"Invalid edge direction: {value!r}")
    return candidate


def _num(v: Any) -> float:
    """Coerce a value to float for safe comparison (handles string weights)."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def parse_batch_filename(name: str) -> tuple[int, int | None] | None:
    """Return the logical batch index and optional part number for a batch file.

    Incremental updates write the pruned baseline graph as `batch-existing.json`;
    treat it as a real batch that sorts before freshly analyzed numeric batches.
    """
    if name == "batch-existing.json":
        return (-1, None)

    match = re.fullmatch(r"batch-(\d+)(?:-part-(\d+))?\.json", name)
    if match is None:
        return None
    return (int(match.group(1)), int(match.group(2)) if match.group(2) else None)


def batch_sort_key(path: Path) -> tuple[int, int, str]:
    parsed = parse_batch_filename(path.name)
    if parsed is None:
        return (sys.maxsize, sys.maxsize, path.name)

    batch_index, part_number = parsed
    return (batch_index, part_number or 0, path.name)


def batch_file_has_content(path: Path) -> bool:
    # 读取、编码、JSON 或结构错误必须立即失败，只有明确的空图可以忽略。
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path.name}: batch output must be an object")
    if not isinstance(data.get("nodes"), list) or not isinstance(data.get("edges"), list):
        raise ValueError(f"{path.name}: nodes and edges must be arrays")
    return data != {"nodes": [], "edges": []}


# ── Batch loading ─────────────────────────────────────────────────────────

def load_batch(path: Path) -> dict[str, Any] | None:
    """Load a batch JSON file, tolerating malformed files."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"  Warning: skipping {path.name}: {e}", file=sys.stderr)
        return None

    if not isinstance(data.get("nodes"), list):
        print(f"  Warning: skipping {path.name}: missing or invalid 'nodes' array", file=sys.stderr)
        return None
    if not isinstance(data.get("edges"), list):
        print(f"  Warning: skipping {path.name}: missing or invalid 'edges' array", file=sys.stderr)
        return None

    return data


# ── ID normalization ──────────────────────────────────────────────────────

def classify_id_fix(original: str, corrected: str) -> str:
    """Return a human-readable pattern label for an ID correction."""
    # Double prefix: "file:file:..." → "file:..."
    for prefix in VALID_NODE_PREFIXES:
        if original.startswith(f"{prefix}:{prefix}:"):
            return f"{prefix}:{prefix}: → {prefix}: (double prefix)"

    # Project-name prefix: "my-project:file:..." → "file:..."
    parts = original.split(":")
    if len(parts) >= 3 and parts[0] not in VALID_NODE_PREFIXES and parts[1] in VALID_NODE_PREFIXES:
        return f"<project>:{parts[1]}: → {parts[1]}: (project-name prefix)"

    # Legacy func: → function:
    if original.startswith("func:") and corrected.startswith("function:"):
        return "func: → function: (prefix canonicalization)"

    # Bare path → prefixed
    if not any(original.startswith(f"{p}:") for p in VALID_NODE_PREFIXES):
        prefix = corrected.split(":")[0]
        return f"bare path → {prefix}: (missing prefix)"

    return f"{original} → {corrected}"


def normalize_node_id(node_id: str, node: dict[str, Any]) -> str:
    """Normalize a node ID, returning the corrected version."""
    nid = node_id
    node_type = node.get("type", "file")
    correct_prefix = TYPE_TO_PREFIX.get(node_type, "file")
    file_path = node.get("filePath")

    while True:
        head, separator, body = nid.partition(":")
        if isinstance(file_path, str) and file_path:
            # 完整路径优先，保护真实文件名中的冒号和 category 目录名称。
            if node_type in CANONICAL_WHOLE_FILE_NODE_TYPES:
                if node_type in ("table", "endpoint") and head == node_type and body.startswith(f"{file_path}:"):
                    return nid
                if nid == file_path or (head in VALID_NODE_PREFIXES and body == file_path):
                    return f"{correct_prefix}:{file_path}"
                if head in FILE_CATEGORIES and body == file_path:
                    return f"{correct_prefix}:{file_path}"
                category, category_separator, remainder = body.partition(":")
                if (
                    head in VALID_NODE_PREFIXES
                    and category_separator
                    and category in FILE_CATEGORIES
                    and remainder == file_path
                ):
                    return f"{correct_prefix}:{file_path}"
            elif node_type in ("function", "func", "class"):
                if head in ("function", "func", "class") and body.startswith(f"{file_path}:"):
                    return f"{correct_prefix}:{body}"

        # 每轮缩短一个已知包装，直到稳定，保证重复归一化不会继续改变身份。
        if separator and head in VALID_NODE_PREFIXES and body.startswith(f"{head}:"):
            nid = body
            continue
        match = _PROJECT_PREFIX_RE.match(nid)
        if match and head not in VALID_NODE_PREFIXES:
            nid = f"{match.group(1)}:{match.group(2)}"
            continue
        break

    # Canonicalize legacy prefix: func: → function:
    if nid.startswith("func:") and not nid.startswith("function:"):
        nid = "function:" + nid[5:]

    # Add missing prefix for bare file paths
    has_prefix = any(nid.startswith(f"{p}:") for p in VALID_NODE_PREFIXES)
    if not has_prefix:
        node_type = node.get("type", "file")
        prefix = TYPE_TO_PREFIX.get(node_type, "file")
        if node_type in ("function", "class"):
            file_path = node.get("filePath", "")
            name = node.get("name", nid)
            if file_path:
                nid = f"{prefix}:{file_path}:{name}"
            else:
                # Without filePath, function:<name> collides with every other
                # function of the same name across the project. Prefix with a
                # placeholder so the collision is at least detectable in the
                # report instead of silently merging unrelated nodes.
                nid = f"{prefix}:__nofilepath__:{name}"
        else:
            nid = f"{prefix}:{nid}"

    return nid


def normalize_complexity(value: Any) -> tuple[str, str]:
    """Normalize a complexity value. Returns (normalized, status).

    status is one of:
      "valid"    — already a valid value, no change needed
      "mapped"   — known alias, confidently mapped (goes to Fixed report)
      "unknown"  — unrecognized value, defaulted to moderate (goes to Could-not-fix report)
    """
    if isinstance(value, str):
        lower = value.strip().lower()
        if lower in VALID_COMPLEXITY:
            return lower, "valid"
        if lower in COMPLEXITY_MAP:
            return COMPLEXITY_MAP[lower], "mapped"
        # Unknown string — default but flag it
        return "moderate", "unknown"
    elif isinstance(value, (int, float)):
        n = int(value)
        if n <= 3:
            return "simple", "mapped"
        elif n <= 6:
            return "moderate", "mapped"
        else:
            return "complex", "mapped"
    # None or other type — default but flag it
    return "moderate", "unknown"


# ── Deterministic tested_by linker ────────────────────────────────────────
#
# Two-pass linker. Both passes produce canonical `production → test` edges.
#
# Pass 1 — preserve LLM semantics, fix direction.
#   The LLM sees the relationship only when analyzing a *test* file
#   (production files don't import their tests), so its emitted direction
#   is systematically wrong: source = the file it was analyzing = a test.
#   We do NOT strip these edges — the *pairing* is real evidence (the LLM
#   saw an import / using / same-package call). We just flip direction
#   when source is test + target is production. Edges that are
#   semantically broken (test↔test, production↔production, orphan endpoints)
#   are dropped.
#
# Pass 2 — supplement with path-convention pairings.
#   For test files the LLM didn't link to anything, fall back to filename
#   conventions (sibling `_test.go`, JS/TS `__tests__/`, Maven `src/test/`,
#   etc.) to find a production counterpart. Pairs already covered by
#   Pass 1 are skipped.
#
# Why this beats strip-and-rederive: real projects often violate the
# linker's naming conventions (one Go `_test.go` covering several `.go`
# files in the same package, .NET `<svc>/tests/X.cs` against
# `<svc>/src/Y/X.cs`). Stripping LLM edges drops that real-world coverage
# signal entirely. Swapping preserves it.

def _path_segments(path: str) -> list[str]:
    """Split a relative POSIX-style path into segments (ignoring empties)."""
    return [seg for seg in path.split("/") if seg]


def _basename(path: str) -> str:
    return path.rsplit("/", 1)[-1] if "/" in path else path


def is_test_path(path: str) -> bool:
    """Return True if `path` looks like a test file by language convention.

    Most languages use basename markers. Swift, Rust, PHP, and Python
    additionally make `tests/` a test-source root, so `tests/run_tests.py`
    (no `test_` prefix, no `_test` suffix) is still recognized as a test.
    JS/TS files still require `.test` or `.spec`, so `__tests__/helpers.ts`
    remains a non-test helper.
    """
    stem, ext = os.path.splitext(_basename(path))
    ext = ext.lower()

    # JS/TS family: the test marker is an infix on the stem (foo.test.ts has
    # stem "foo.test", ext ".ts"), not a prefix/suffix on the stem itself.
    if ext in _JS_TS_TEST_EXTS:
        return stem.endswith((".test", ".spec", ".test-d", ".spec-d"))

    if ext in _TEST_DIRECTORY_EXTENSIONS and any(
        segment.lower() == "tests" for segment in _path_segments(path)[:-1]
    ):
        return True

    exact_stems = _EXACT_TEST_STEMS.get(ext)
    if exact_stems is not None and stem in exact_stems:
        return True

    patterns = _TEST_NAME_PATTERNS.get(ext)
    if patterns is None:
        return False
    prefixes, suffixes = patterns
    return any(stem.startswith(p) for p in prefixes) or any(
        stem.endswith(s) for s in suffixes
    )


def _strip_test_infix(stem: str) -> str | None:
    """For a JS/TS-family stem like `foo.test` or `foo.spec`, strip the
    trailing `.test` / `.spec` / `.test-d` / `.spec-d`. Returns None if no infix is present."""
    for infix in (".test-d", ".spec-d", ".test", ".spec"):
        if stem.endswith(infix):
            return stem[: -len(infix)]
    return None


def _join(dir_path: str, name: str) -> str:
    """Join a (possibly empty) directory path to a basename with a single
    slash, dropping the slash entirely when there is no directory."""
    return f"{dir_path}/{name}" if dir_path else name


def _add_unique(out: list[str], path: str) -> None:
    """Append `path` to `out` unless it is empty or already present."""
    if path and path not in out:
        out.append(path)


def _js_ts_sibling_candidates(dir_path: str, base_stem: str) -> list[str]:
    """Build sibling candidates for a JS/TS family base stem.

    `dir_path` is the parent dir (no trailing slash, may be empty).
    `base_stem` is the stem with the test infix already stripped.
    """
    return [_join(dir_path, f"{base_stem}{e}") for e in _JS_TS_EXTS]


def production_candidates(test_path: str) -> list[str]:
    """For a test file path, return ordered candidate production paths.

    The returned list is in priority order (sibling first, then `__tests__`
    walk-out, then mirrored-tree variants). Duplicates are removed while
    preserving order. Caller should pick the first candidate that resolves
    to a known production node.
    """
    stem, ext = os.path.splitext(_basename(test_path))
    segs = _path_segments(test_path)
    dir_segs = segs[:-1]
    dir_path = "/".join(dir_segs)

    candidates: list[str] = []

    # ── JS/TS family ──────────────────────────────────────────────────
    if ext in _JS_TS_TEST_EXTS:
        base_stem = _strip_test_infix(stem)
        if base_stem is not None:
            # 1. Sibling de-infix: prefer the same extension as the test, then
            # the rest of the family.
            _add_unique(candidates, _join(dir_path, f"{base_stem}{ext}"))
            for c in _js_ts_sibling_candidates(dir_path, base_stem):
                _add_unique(candidates, c)

            # 2. Walk out of test-segregating subdir — drop the trailing
            # __tests__/test/spec/tests segment. Some JS/TS projects use
            # `<dir>/test/foo.spec.ts` or `<dir>/spec/foo.spec.ts` instead of
            # the more idiomatic `__tests__/`; treat them the same.
            if dir_segs and dir_segs[-1] in ("__tests__", "test", "spec", "tests"):
                parent_dir = "/".join(dir_segs[:-1])
                _add_unique(candidates, _join(parent_dir, f"{base_stem}{ext}"))
                for c in _js_ts_sibling_candidates(parent_dir, base_stem):
                    _add_unique(candidates, c)

            # 3. Mirrored tree: tests/foo/X.test.ts → src/foo/X.ts (and
            # variants for app/lib/<root>).
            if dir_segs and dir_segs[0] in ("tests", "test", "__tests__"):
                tail_path = "/".join(dir_segs[1:])
                for root in _MIRROR_PRODUCTION_ROOTS:
                    new_dir = "/".join(p for p in (root, tail_path) if p)
                    _add_unique(candidates, _join(new_dir, f"{base_stem}{ext}"))
                    for c in _js_ts_sibling_candidates(new_dir, base_stem):
                        _add_unique(candidates, c)

    # ── Go ────────────────────────────────────────────────────────────
    elif ext == ".go" and stem.endswith("_test"):
        base_stem = stem[: -len("_test")]
        _add_unique(candidates, _join(dir_path, f"{base_stem}.go"))

    # ── Python ────────────────────────────────────────────────────────
    elif ext == ".py" and (stem.startswith("test_") or stem.endswith("_test")):
        if stem.startswith("test_"):
            base_stem = stem[len("test_"):]
        else:
            base_stem = stem[: -len("_test")]

        # Sibling
        _add_unique(candidates, _join(dir_path, f"{base_stem}.py"))

        # Walk out of an in-package tests/ or test/ directory:
        # `mypkg/tests/test_bar.py` → `mypkg/bar.py`. Common in Django apps
        # and any project that colocates tests with the package they cover.
        if dir_segs and dir_segs[-1] in ("tests", "test"):
            parent_dir = "/".join(dir_segs[:-1])
            _add_unique(candidates, _join(parent_dir, f"{base_stem}.py"))

        # Mirrored: tests/foo/test_bar.py → src/foo/bar.py (and variants)
        if dir_segs and dir_segs[0] in ("tests", "test"):
            tail_path = "/".join(dir_segs[1:])
            for root in _MIRROR_PRODUCTION_ROOTS:
                new_dir = "/".join(p for p in (root, tail_path) if p)
                _add_unique(candidates, _join(new_dir, f"{base_stem}.py"))

    # ── Java ──────────────────────────────────────────────────────────
    elif ext == ".java":
        for suffix in ("Tests", "Test", "IT"):
            if stem.endswith(suffix):
                base_stem = stem[: -len(suffix)]
                # Maven/Gradle layout: swap src/test/java/... → src/main/java/...
                if (
                    len(dir_segs) >= 3
                    and dir_segs[0] == "src"
                    and dir_segs[1] == "test"
                    and dir_segs[2] == "java"
                ):
                    new_dir = "/".join(["src", "main", "java"] + list(dir_segs[3:]))
                    _add_unique(candidates, f"{new_dir}/{base_stem}.java")
                # Sibling fallback
                _add_unique(candidates, _join(dir_path, f"{base_stem}.java"))
                break

    # ── Kotlin ────────────────────────────────────────────────────────
    elif ext == ".kt":
        for suffix in ("Tests", "Test"):
            if stem.endswith(suffix):
                base_stem = stem[: -len(suffix)]
                if (
                    len(dir_segs) >= 3
                    and dir_segs[0] == "src"
                    and dir_segs[1] == "test"
                    and dir_segs[2] == "kotlin"
                ):
                    new_dir = "/".join(["src", "main", "kotlin"] + list(dir_segs[3:]))
                    _add_unique(candidates, f"{new_dir}/{base_stem}.kt")
                _add_unique(candidates, _join(dir_path, f"{base_stem}.kt"))
                break

    # ── Scala ─────────────────────────────────────────────────────────
    elif ext == ".scala":
        for suffix in ("Spec", "Suite", "Tests", "Test"):
            if stem.endswith(suffix):
                base_stem = stem[: -len(suffix)]
                # sbt layout: swap any .../src/test/scala/... segment while
                # preserving a module prefix such as modules/core/.
                for i in range(0, max(len(dir_segs) - 2, 0)):
                    if list(dir_segs[i : i + 3]) == ["src", "test", "scala"]:
                        new_dir = "/".join(
                            list(dir_segs[:i])
                            + ["src", "main", "scala"]
                            + list(dir_segs[i + 3 :])
                        )
                        _add_unique(candidates, f"{new_dir}/{base_stem}.scala")
                        break
                _add_unique(candidates, _join(dir_path, f"{base_stem}.scala"))
                break

    # ── C# ────────────────────────────────────────────────────────────
    elif ext == ".cs":
        for suffix in ("Tests", "Test"):
            if stem.endswith(suffix):
                base_stem = stem[: -len(suffix)]
                # Sibling fallback (e.g. `Foo.Tests/BarTests.cs` ↔ same dir
                # is rare but cheap to try).
                _add_unique(candidates, _join(dir_path, f"{base_stem}.cs"))

                # Walk out of an in-service `tests/` directory and search
                # the sibling `src/` subtree. Handles layouts like
                # `src/<svc>/tests/BarTests.cs` ↔ `src/<svc>/src/.../Bar.cs`
                # (microservices-demo cartservice) and bare
                # `<proj>/tests/BarTests.cs` ↔ `<proj>/src/Bar.cs`.
                tests_idx = None
                for i in range(len(dir_segs) - 1, -1, -1):
                    if dir_segs[i].lower() in ("tests", "test"):
                        tests_idx = i
                        break
                if tests_idx is not None:
                    parent_segs = dir_segs[:tests_idx]
                    tail_segs = dir_segs[tests_idx + 1 :]
                    parent_dir = "/".join(parent_segs)
                    # `<parent>/<base_stem>.cs` (drop `tests/` entirely).
                    _add_unique(
                        candidates,
                        _join(parent_dir, f"{base_stem}.cs"),
                    )
                    # `<parent>/src/<tail>/<base_stem>.cs` (mirror through src/).
                    src_dir = "/".join([*parent_segs, "src", *tail_segs])
                    _add_unique(candidates, _join(src_dir, f"{base_stem}.cs"))

                # `.NET`-style sibling-project mirror: `My.App.Tests/...` ↔
                # `My.App/...`. The test project's top dir typically ends in
                # `.Tests`. Strip it and try the same tail under the sibling.
                if dir_segs:
                    top = dir_segs[0]
                    if top.endswith(".Tests") or top.endswith(".Test"):
                        sibling = top[: -len(".Tests")] if top.endswith(".Tests") else top[: -len(".Test")]
                        if sibling:
                            mirror_dir = "/".join([sibling, *dir_segs[1:]])
                            _add_unique(
                                candidates,
                                _join(mirror_dir, f"{base_stem}.cs"),
                            )
                break

    # ── Rust ──────────────────────────────────────────────────────────
    # In-crate unit-test modules sit next to the file that declares them:
    # `foo/tests.rs` from `foo/mod.rs` or `foo.rs` (`#[cfg(test)] mod tests;`),
    # or from `lib.rs`/`main.rs` at a crate root; `bar_tests.rs` from `bar.rs`
    # (`#[path = "bar_tests.rs"] mod tests;`). Integration tests under `tests/`
    # exercise the crate's public API, not one file, so they get no candidate.
    elif ext == ".rs" and not any(seg.lower() == "tests" for seg in dir_segs):
        if stem == "tests":
            module = dir_segs[-1] if dir_segs else ""
            _add_unique(candidates, _join(dir_path, "mod.rs"))
            if module:
                _add_unique(candidates, _join("/".join(dir_segs[:-1]), f"{module}.rs"))
            _add_unique(candidates, _join(dir_path, "lib.rs"))
            _add_unique(candidates, _join(dir_path, "main.rs"))
        else:
            base_stem = None
            if stem.startswith("test_"):
                base_stem = stem[len("test_"):]
            for suffix in ("_tests", "_test"):
                if base_stem is None and stem.endswith(suffix):
                    base_stem = stem[: -len(suffix)]
            if base_stem:
                _add_unique(candidates, _join(dir_path, f"{base_stem}.rs"))
                _add_unique(candidates, _join(dir_path, f"{base_stem}/mod.rs"))

    # ── C/C++ ─────────────────────────────────────────────────────────
    elif ext in {".c", ".cpp", ".cc"}:
        if stem.startswith("test_"):
            base_stem = stem[len("test_"):]
        elif stem.endswith("_test"):
            base_stem = stem[: -len("_test")]
        else:
            base_stem = None
        if base_stem is not None:
            _add_unique(candidates, _join(dir_path, f"{base_stem}{ext}"))

    return candidates


# File-level ID prefixes recognized by the skill's Phase 6 validator.
# Explicit tested_by edges may refer to these nodes, including named children.
_FILE_LEVEL_PREFIXES: frozenset[str] = frozenset({
    "file", "config", "document", "service",
    "pipeline", "table", "schema", "resource", "endpoint",
})

# `table:` and `endpoint:` IDs are `<prefix>:<relative-path>:<name>` (SKILL.md
# schema reference). The name can itself contain colons, as in `/users/:id`.
_NAMED_FILE_LEVEL_PREFIXES: frozenset[str] = frozenset({"table", "endpoint"})


def _file_node_path(node: dict[str, Any]) -> str | None:
    """Return the relative project path for a file-level node, else None."""
    nid = node.get("id", "")
    if not isinstance(nid, str):
        return None
    prefix, sep, rest = nid.partition(":")
    if not sep or prefix not in _FILE_LEVEL_PREFIXES:
        return None
    fp = node.get("filePath")
    if isinstance(fp, str) and fp:
        return fp
    if prefix in _NAMED_FILE_LEVEL_PREFIXES:
        rest = rest.partition(":")[0]
    return rest or None


def _swap_tested_by_in_place(
    edge: dict[str, Any], original_src: str, original_tgt: str
) -> None:
    """Flip an inverted `tested_by` edge so source becomes production and
    target becomes the test file. Mutates `edge` in place; appends a
    `[direction corrected]` audit marker to `description`.
    """
    edge["source"] = original_tgt
    edge["target"] = original_src
    edge["direction"] = "forward"
    prev = edge.get("description")
    edge["description"] = (
        "Direction corrected (was test → production)"
        if not prev
        else f"{prev} [direction corrected]"
    )


def _ensure_tested_tag(node: dict[str, Any]) -> bool:
    """Append "tested" to `node["tags"]`, coercing malformed `tags` to a
    fresh list. Returns True if the tag was newly added.

    `tags` from raw LLM batch JSON may be missing, None, a string, or
    another non-list value — the TypeScript autoFixGraph normalizer that
    handles this runs downstream of this script, so we defend here.
    """
    tags = node.get("tags")
    if not isinstance(tags, list):
        tags = []
        node["tags"] = tags
    if "tested" in tags:
        return False
    tags.append("tested")
    return True


def link_tests(
    nodes_by_id: dict[str, dict[str, Any]],
    edges: list[dict[str, Any]],
) -> tuple[int, int, int, int]:
    """Canonicalize `tested_by` edges and link unmatched test files.

    Two passes (see module-level "Deterministic tested_by linker" comment
    for the rationale):

      1. Walk every existing `tested_by` edge. Keep canonical
         (production → test) edges as-is. Flip inverted (test → production)
         edges so the swap preserves the LLM's pairing evidence with the
         right direction. Drop edges that don't classify cleanly as
         file-level ↔ file-level or where one endpoint is missing, they
         have no recoverable meaning.
      2. For every test file not yet paired by Pass 1, walk path-convention
         candidates and emit a fresh `production → test` edge for the first
         match.

    Tagging happens once per production node that ends up on the source
    side of any `tested_by` edge (canonical, swapped, or supplemented).

    Mutates `nodes_by_id` (adds "tested" tag) and `edges` (rewrites
    in place: drops semantically broken edges, swaps inverted ones, appends
    supplements).

    Returns (added, dropped, tagged, swapped):
      added:   path-convention supplemental edges appended in Pass 2
      dropped: pre-existing `tested_by` edges removed (unsalvageable)
      tagged:  production nodes newly tagged "tested"
      swapped: pre-existing `tested_by` edges flipped (test → production
               became production → test)
    """
    # ── Classify file-level endpoints for explicit edges.
    resolved_nodes: list[dict[str, Any]] = []
    node_id_to_classification: dict[str, str] = {}  # id → "test" | "prod"
    for node in nodes_by_id.values():
        path = _file_node_path(node)
        if path is None:
            continue
        resolved_nodes.append({**node, "filePath": path})
        if is_test_path(path):
            node_id_to_classification[node["id"]] = "test"
        else:
            node_id_to_classification[node["id"]] = "prod"

    # Path conventions identify whole files, not which child a test covers.
    file_paths_to_ids, _ = build_whole_file_node_index(resolved_nodes)
    test_nodes = [
        (path, nodes_by_id[node_id])
        for path, node_id in file_paths_to_ids.items()
        if node_id_to_classification[node_id] == "test"
    ]

    # ── Pass 1: walk existing tested_by edges, canonicalize or drop.
    # `covered` tracks (production_id, test_id) pairs that have a kept edge
    # after this pass — used both to deduplicate within Pass 1 and to
    # suppress duplicate supplements in Pass 2.
    # `pair_to_idx` maps each kept pair to its slot in the compacted edges
    # list, so a duplicate that arrives later with a higher weight can
    # replace the earlier slot in place (mirrors Step 6's
    # `weight > existing.weight` rule — without this, a 0.3-weight edge
    # from batch 1 would silently outrank a 0.9-weight edge from batch 2
    # because Step 6 only ever sees one of them).
    # `swapped_pairs` records which surviving pairs came from a flipped
    # edge, so the `swapped` counter reflects the FINAL output and
    # doesn't double-count work done on edges that were later replaced.
    covered: set[tuple[str, str]] = set()
    pair_to_idx: dict[tuple[str, str], int] = {}
    swapped_pairs: set[tuple[str, str]] = set()
    dropped = 0
    write_idx = 0
    for edge in edges:
        if edge.get("type") != "tested_by":
            edges[write_idx] = edge
            write_idx += 1
            continue

        src = edge.get("source", "")
        tgt = edge.get("target", "")
        src_class = node_id_to_classification.get(src)
        tgt_class = node_id_to_classification.get(tgt)

        # Both endpoints must be known file-level nodes; one test, one
        # production. Anything else (orphan, test↔test, prod↔prod, sub-file
        # or logical endpoint) has no recoverable meaning, drop it.
        if (src_class, tgt_class) == ("prod", "test"):
            pair = (src, tgt)
            needs_swap = False
        elif (src_class, tgt_class) == ("test", "prod"):
            pair = (tgt, src)
            needs_swap = True
        else:
            dropped += 1
            continue

        if pair in covered:
            # Duplicate pair: keep the heavier-weight edge (mirrors the
            # weight-aware dedup in Step 6, which can't help here because
            # only one of the duplicates would reach it).
            existing_idx = pair_to_idx[pair]
            existing = edges[existing_idx]
            if _num(edge.get("weight", 0)) > _num(existing.get("weight", 0)):
                # Heavier — replace existing slot. Apply the swap (or not)
                # only on the survivor, so we never spend cycles canonicalizing
                # an edge we're about to drop.
                if needs_swap:
                    _swap_tested_by_in_place(edge, src, tgt)
                    swapped_pairs.add(pair)
                else:
                    # Replacement is canonical — if the previous winner came
                    # from a swap, the surviving slot is no longer a swap.
                    swapped_pairs.discard(pair)
                edges[existing_idx] = edge
            # else: existing is heavier or equal — keep it, drop the new edge.
            dropped += 1
            continue

        if needs_swap:
            _swap_tested_by_in_place(edge, src, tgt)
            swapped_pairs.add(pair)
        covered.add(pair)
        pair_to_idx[pair] = write_idx
        edges[write_idx] = edge
        write_idx += 1
    del edges[write_idx:]
    swapped = len(swapped_pairs)

    # ── Pass 2: path-convention supplement for tests not yet paired.
    paired_test_ids = {test_id for (_prod_id, test_id) in covered}
    added = 0
    for test_path, test_node in test_nodes:
        if test_node["id"] in paired_test_ids:
            continue
        for cand_path in production_candidates(test_path):
            prod_id = file_paths_to_ids.get(cand_path)
            if prod_id is None:
                continue
            if is_test_path(cand_path):
                # Don't link a test to another test even if naming aligns.
                continue
            pair = (prod_id, test_node["id"])
            if pair in covered:
                continue
            edges.append({
                "source": prod_id,
                "target": test_node["id"],
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "Path-based pairing (deterministic)",
            })
            covered.add(pair)
            added += 1
            break

    # ── Tag every production node that ended up sourcing a tested_by edge
    # (covers Pass 1 canonical + swapped + Pass 2 supplements in one place).
    tagged = 0
    for prod_id, _test_id in covered:
        prod_node = nodes_by_id.get(prod_id)
        if prod_node is None:
            continue
        if _ensure_tested_tag(prod_node):
            tagged += 1

    return added, dropped, tagged, swapped


# ── Main merge + normalize ────────────────────────────────────────────────

def merge_and_normalize(
    batches: list[dict[str, Any]],
    *,
    current_edge_ids: set[int] | None = None,
    dangling_candidates: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Merge batch results and normalize. Returns (assembled_graph, report_lines)."""

    # ── Pattern counters for "Fixed" report ──────────────────────────
    id_fix_patterns: Counter[str] = Counter()
    complexity_fix_patterns: Counter[str] = Counter()

    # ── Detail lists for "Could not fix" report ──────────────────────
    unfixable: list[str] = []

    # ── Step 1: Combine all nodes and edges ──────────────────────────
    all_nodes: list[dict] = []
    all_edges: list[dict] = []
    for batch in batches:
        all_nodes.extend(batch.get("nodes", []))
        all_edges.extend(batch.get("edges", []))

    # 先验证所有方向，避免非法关系在 tested_by 或悬空边清理中被隐藏。
    for edge in all_edges:
        edge["direction"] = normalize_direction(edge.get("direction"))

    total_input_nodes = len(all_nodes)
    total_input_edges = len(all_edges)

    # ── Step 2: Normalize node IDs and build ID mapping ──────────────
    id_mapping: dict[str, str] = {}  # original → corrected
    nodes_with_ids: list[dict] = []
    unknown_node_types: Counter[str] = Counter()

    for i, node in enumerate(all_nodes):
        original_id = node.get("id")
        if not original_id:
            unfixable.append(f"Node[{i}] has no 'id' field (name={node.get('name', '?')}, type={node.get('type', '?')})")
            continue

        # Flag unknown node types
        node_type = node.get("type", "")
        if node_type and node_type not in TYPE_TO_PREFIX:
            unknown_node_types[node_type] += 1

        nodes_with_ids.append(node)
        corrected_id = normalize_node_id(original_id, node)
        if corrected_id != original_id:
            pattern = classify_id_fix(original_id, corrected_id)
            id_fix_patterns[pattern] += 1
            id_mapping[original_id] = corrected_id
            node["id"] = corrected_id

    # ── Step 3: Normalize complexity ─────────────────────────────────
    complexity_unknown_patterns: Counter[str] = Counter()

    for node in nodes_with_ids:
        original = node.get("complexity")
        normalized, status = normalize_complexity(original)

        if status == "mapped":
            orig_repr = repr(original) if not isinstance(original, str) else f'"{original}"'
            complexity_fix_patterns[f"{orig_repr} → \"{normalized}\""] += 1
        elif status == "unknown":
            orig_repr = repr(original) if not isinstance(original, str) else f'"{original}"'
            complexity_unknown_patterns[f"complexity {orig_repr} → defaulted to \"moderate\""] += 1

        node["complexity"] = normalized

    # ── Step 4: Rewrite edge references ──────────────────────────────
    edges_rewritten = 0
    for edge in all_edges:
        src = edge.get("source", "")
        tgt = edge.get("target", "")
        new_src = id_mapping.get(src, src)
        new_tgt = id_mapping.get(tgt, tgt)
        if new_src != src or new_tgt != tgt:
            edges_rewritten += 1
            edge["source"] = new_src
            edge["target"] = new_tgt

    # ── Step 5: Deduplicate nodes by ID (keep last) ─────────────────
    duplicate_count = 0
    nodes_by_id: dict[str, dict] = {}
    for node in nodes_with_ids:
        nid = node.get("id", "")
        if nid in nodes_by_id:
            duplicate_count += 1
        nodes_by_id[nid] = node

    node_ids = set(nodes_by_id.keys())
    # 仅凭完整 filePath 和整文件类型修复前缀，不推断符号或领域实体身份。
    ids_by_path: dict[str, list[str]] = {}
    for nid, node in nodes_by_id.items():
        node_type = node.get("type")
        file_path = node.get("filePath")
        if (
            node_type in CANONICAL_WHOLE_FILE_NODE_TYPES
            and isinstance(file_path, str)
            and file_path
            and nid == f"{node_type}:{file_path}"
        ):
            ids_by_path.setdefault(file_path, []).append(nid)

    def resolve_prefix(nid: str) -> str | None:
        if nid in node_ids:
            return nid
        prefix, separator, file_path = nid.partition(":")
        if not separator or prefix not in CANONICAL_WHOLE_FILE_NODE_TYPES:
            return None
        candidates = ids_by_path.get(file_path, [])
        return candidates[0] if len(candidates) == 1 else None

    prefix_resolved = 0
    for edge in all_edges:
        for endpoint in ("source", "target"):
            original = edge.get(endpoint, "")
            resolved = resolve_prefix(original)
            if resolved is not None and resolved != original:
                edge[endpoint] = resolved
                prefix_resolved += 1

    # 先解析跨批次身份，再验证测试关系，避免有效测试边提前被删除。
    tested_by_added, tested_by_dropped, tested_by_tagged, tested_by_swapped = link_tests(
        nodes_by_id, all_edges
    )

    # ── Step 6: Deduplicate edges, drop dangling ─────────────────────
    # Direction is part of the dedup key so a `forward` edge does not silently
    # overwrite a `bidirectional` one (or vice versa); they're different
    # semantic relationships that the dashboard renders distinctly.
    edges_by_key: dict[tuple[str, str, str, str], dict] = {}
    dangling_by_key: dict[tuple[str, str, str, str], dict] = {}
    for edge in all_edges:
        src = edge.get("source", "")
        tgt = edge.get("target", "")
        etype = edge.get("type", "")
        direction = normalize_direction(edge.get("direction"))
        edge["direction"] = direction
        key = (src, tgt, etype, direction)
        if src not in node_ids or tgt not in node_ids:
            # Preserve normalized CURRENT analyzer evidence before unresolved
            # endpoints are discarded. Never collect edges from batch-existing.
            if (
                dangling_candidates is not None
                and current_edge_ids is not None
                and id(edge) in current_edge_ids
            ):
                previous = dangling_by_key.get(key)
                if previous is None or _num(edge.get("weight", 0)) > _num(previous.get("weight", 0)):
                    dangling_by_key[key] = dict(edge)
            missing = []
            if src not in node_ids:
                missing.append(f"source '{src}'")
            if tgt not in node_ids:
                missing.append(f"target '{tgt}'")
            unfixable.append(f"Edge {src} → {tgt} ({etype}): dropped, missing {', '.join(missing)}")
            continue

        existing = edges_by_key.get(key)
        if existing is None or _num(edge.get("weight", 0)) > _num(existing.get("weight", 0)):
            edges_by_key[key] = edge

    if dangling_candidates is not None:
        dangling_candidates.extend(dangling_by_key.values())

    # ── Build report ─────────────────────────────────────────────────
    report: list[str] = []
    report.append(f"Input: {total_input_nodes} nodes, {total_input_edges} edges")

    # Fixed section — grouped by pattern
    fixed_lines: list[str] = []
    if id_fix_patterns:
        for pattern, count in id_fix_patterns.most_common():
            fixed_lines.append(f"  {count:>4} × {pattern}")
    if complexity_fix_patterns:
        for pattern, count in complexity_fix_patterns.most_common():
            fixed_lines.append(f"  {count:>4} × complexity {pattern}")
    if edges_rewritten:
        fixed_lines.append(f"  {edges_rewritten:>4} × edge references rewritten after ID normalization")
    if prefix_resolved:
        fixed_lines.append(f"  {prefix_resolved:>4} × edge endpoints resolved to correct node-type prefix")
    if duplicate_count:
        fixed_lines.append(f"  {duplicate_count:>4} × duplicate node IDs removed (kept last)")
    if tested_by_swapped:
        fixed_lines.append(f"  {tested_by_swapped:>4} × tested_by edges flipped (test → production became production → test)")
    if tested_by_dropped:
        fixed_lines.append(f"  {tested_by_dropped:>4} × tested_by edges dropped (orphan endpoint or test↔test / prod↔prod pair)")

    if fixed_lines:
        report.append("")
        total_fixes = (
            sum(id_fix_patterns.values())
            + sum(complexity_fix_patterns.values())
            + edges_rewritten
            + prefix_resolved
            + duplicate_count
            + tested_by_swapped
            + tested_by_dropped
        )
        report.append(f"Fixed ({total_fixes} corrections):")
        report.extend(fixed_lines)

    # Tested-by linker section — separate from Fixed since these are net-new
    # additions, not corrections.
    if tested_by_added or tested_by_tagged:
        report.append("")
        report.append("Tested-by linker:")
        report.append(f"  {tested_by_added:>4} × tested_by edges produced (path-convention supplement, production → test)")
        report.append(f"  {tested_by_tagged:>4} × production nodes tagged \"tested\"")

    # Could not fix section — unknown patterns (grouped) + individual details
    unfixable_total = (
        len(unfixable)
        + sum(complexity_unknown_patterns.values())
        + sum(unknown_node_types.values())
    )
    if unfixable_total:
        report.append("")
        report.append(f"Could not fix ({unfixable_total} issues — needs agent review):")
        # Unknown node types (grouped by count)
        for ntype, count in unknown_node_types.most_common():
            report.append(f"  {count:>4} × unknown node type \"{ntype}\" (not in schema, kept as-is)")
        # Unknown complexity patterns (grouped by count)
        for pattern, count in complexity_unknown_patterns.most_common():
            report.append(f"  {count:>4} × {pattern}")
        # Individual unfixable items
        for detail in unfixable:
            report.append(f"  - {detail}")

    # Output stats
    report.append("")
    report.append(f"Output: {len(nodes_by_id)} nodes, {len(edges_by_key)} edges")

    assembled = {
        "nodes": list(nodes_by_id.values()),
        "edges": list(edges_by_key.values()),
    }

    return assembled, report


# ── Imports-edge recovery from importMap ──────────────────────────────────

WHOLE_FILE_NODE_TYPES: frozenset[str] = frozenset(
    {"file", "config", "document", "service", "pipeline", "schema", "resource"}
)


def build_whole_file_node_index(
    nodes: list[dict[str, Any]],
) -> tuple[dict[str, str], list[str]]:
    """Map each filePath to its canonical whole-file node id.

    Only exact ``<type>:<filePath>`` IDs qualify. This intentionally excludes
    child constructs such as tables and endpoints, even when they carry the
    same ``filePath``. If an analyzer emitted more than one whole-file node for
    a path, ``file:`` wins; otherwise the first stable graph occurrence wins.
    """
    index: dict[str, str] = {}
    selected_types: dict[str, str] = {}
    warnings: list[str] = []

    for node in nodes:
        node_type = node.get("type")
        file_path = node.get("filePath")
        node_id = node.get("id")
        if (
            node_type not in WHOLE_FILE_NODE_TYPES
            or not isinstance(file_path, str)
            or not file_path
            or node_id != f"{node_type}:{file_path}"
        ):
            continue

        existing_id = index.get(file_path)
        if existing_id is None:
            index[file_path] = node_id
            selected_types[file_path] = node_type
            continue

        existing_type = selected_types[file_path]
        if node_type == "file" and existing_type != "file":
            index[file_path] = node_id
            selected_types[file_path] = node_type
            selected = node_id
        else:
            selected = existing_id
        warnings.append(
            f"  Warning: multiple whole-file nodes for {file_path}; selected {selected}"
        )

    return index, warnings

def recover_imports_from_scan(
    assembled: dict[str, Any],
    scan_result_path: Path,
) -> tuple[int, list[str]]:
    """根据 importMap 生成全部项目内部导入关系，保留已有关系的元数据。"""
    if not scan_result_path.is_file():
        return 0, [f"  importMap recovery skipped — {scan_result_path.name} not found"]

    try:
        scan = json.loads(scan_result_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        return 0, [f"  importMap recovery skipped — could not parse {scan_result_path.name}: {e}"]

    import_map = scan.get("importMap")
    if not isinstance(import_map, dict):
        return 0, [f"  importMap recovery skipped — no importMap field in {scan_result_path.name}"]

    file_path_to_node_id, conflict_warnings = build_whole_file_node_index(
        assembled["nodes"]
    )

    # Build the set of (source, target) imports edges already present.
    existing: set[tuple[str, str]] = set()
    for edge in assembled["edges"]:
        if edge.get("type") == "imports":
            existing.add((edge.get("source", ""), edge.get("target", "")))

    recovered = 0
    skipped_no_src_node = 0
    skipped_no_tgt_node = 0
    for src_path, targets in import_map.items():
        if not isinstance(targets, list):
            continue
        src_id = file_path_to_node_id.get(src_path)
        if src_id is None:
            if targets:
                skipped_no_src_node += 1
            continue
        for tgt_path in targets:
            if not isinstance(tgt_path, str) or not tgt_path:
                continue
            tgt_id = file_path_to_node_id.get(tgt_path)
            if tgt_id is None:
                skipped_no_tgt_node += 1
                continue
            if src_id == tgt_id:
                continue
            if (src_id, tgt_id) in existing:
                continue
            assembled["edges"].append({
                "source": src_id,
                "target": tgt_id,
                "type": "imports",
                "direction": "forward",
                "weight": 0.7,
                "recoveredFromImportMap": True,
            })
            existing.add((src_id, tgt_id))
            recovered += 1

    lines: list[str] = list(conflict_warnings)
    lines.append(
        f"  Recovered {recovered} `imports` edges from importMap "
        f"({len(import_map)} entries scanned)"
    )
    if skipped_no_src_node:
        lines.append(
            f"  Skipped {skipped_no_src_node} importMap source files "
            f"with no whole-file node in graph"
        )
    if skipped_no_tgt_node:
        lines.append(
            f"  Skipped {skipped_no_tgt_node} importMap target paths "
            f"with no whole-file node in graph"
        )
    return recovered, lines


# ── Deterministic C# linker from extraction artifacts ─────────────────────

_CS_BUILTIN_TYPES = {
    "bool", "byte", "sbyte", "char", "decimal", "double", "float",
    "int", "uint", "long", "ulong", "object", "short", "ushort",
    "string", "void", "dynamic",
}

_CS_MEMBER_CALL_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$")
_CS_IDENTIFIER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _cs_line_range(entry: dict[str, Any]) -> tuple[int, int] | None:
    start = entry.get("startLine")
    end = entry.get("endLine")
    if isinstance(start, int) and isinstance(end, int):
        return start, end
    rng = entry.get("lineRange")
    if (
        isinstance(rng, list)
        and len(rng) == 2
        and isinstance(rng[0], int)
        and isinstance(rng[1], int)
    ):
        return rng[0], rng[1]
    return None


def _cs_strip_type(type_text: Any) -> str:
    out = str(type_text or "").strip()
    while out.endswith("?"):
        out = out[:-1].strip()
    while out.endswith("[]"):
        out = out[:-2].strip()
    generic_start = out.find("<")
    if generic_start != -1:
        out = out[:generic_start].strip()
    return out


def _cs_dir_of(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def _cs_is_project_path(path: str) -> bool:
    return path.lower().endswith(".csproj")


def _cs_project_dirs(paths: list[str]) -> list[str]:
    return sorted({_cs_dir_of(path) for path in paths if _cs_is_project_path(path)})


def _cs_path_inside_dir(path: str, directory: str) -> bool:
    return directory == "" or path == directory or path.startswith(f"{directory}/")


def _cs_project_key_for_path(file_path: str, project_dirs: list[str]) -> str | None:
    if not project_dirs:
        return "__implicit_csharp_project__"
    matches = [
        directory
        for directory in project_dirs
        if _cs_path_inside_dir(file_path, directory)
    ]
    if not matches:
        return None
    return sorted(matches, key=lambda directory: (-len(directory.split("/")), directory))[0]


def _cs_visible_projects(paths: list[str], project_root: Path | None) -> dict[str, set[str]]:
    projects = {path for path in paths if _cs_is_project_path(path)}
    references = {_cs_dir_of(path): {_cs_dir_of(path)} for path in projects}
    if project_root is not None:
        for path in projects:
            def visit(element: ElementTree.Element, excluded: bool = False) -> None:
                excluded = excluded or bool(element.get("Condition"))
                if element.tag.rsplit("}", 1)[-1] == "ProjectReference":
                    include = element.get("Include", "")
                    output = element.get("ReferenceOutputAssembly", "true")
                    for child in element:
                        if child.tag.rsplit("}", 1)[-1] == "ReferenceOutputAssembly":
                            output = child.text or ""
                    if not excluded and output.strip().lower() != "false" and include and not re.search(r"[$*?;]", include):
                        target = posixpath.normpath(posixpath.join(_cs_dir_of(path), include.replace("\\", "/")))
                        if target in projects:
                            references[_cs_dir_of(path)].add(_cs_dir_of(target))
                for child in element:
                    visit(child, excluded)
            visit(ElementTree.parse(project_root / path).getroot())
    for visible in references.values():
        pending = list(visible)
        while pending:
            for target in references.get(pending.pop(), set()):
                if target not in visible:
                    visible.add(target)
                    pending.append(target)
    return references


def _cs_project_paths_from_assembled(assembled: dict[str, Any]) -> list[str]:
    paths: list[str] = []
    for node in assembled.get("nodes", []):
        if not isinstance(node, dict):
            continue
        path = node.get("filePath")
        if not isinstance(path, str) or not path:
            node_id = node.get("id")
            if isinstance(node_id, str) and node_id.startswith("file:"):
                path = node_id[len("file:"):]
        if isinstance(path, str) and _cs_is_project_path(path):
            paths.append(path)
    return paths


def _load_csharp_extract_results(
    tmp_dir: Path,
    project_root: Path | None = None,
    allowed_files: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    results: dict[str, dict[str, Any]] = {}
    warnings: list[str] = []
    paths = sorted(tmp_dir.glob("ua-file-extract-results-*.json"))
    run = None
    if project_root is not None:
        intermediate = resolve_ua_dir(project_root) / "intermediate"
        schedule_path = intermediate / "analysis-schedule.json"
        if schedule_path.is_file():
            run = json.loads((intermediate / "analysis-run.json").read_text(encoding="utf-8"))
            schedule = json.loads(schedule_path.read_text(encoding="utf-8"))
            manifest_path = intermediate / run.get("manifestFile", "batches.json")
            manifest_digest = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
            if schedule.get("runId") != run.get("runId") or schedule.get("manifestDigest") != manifest_digest or run.get("manifestDigest") != manifest_digest:
                raise ValueError("C# prepared extraction schedule does not match the current analysis run")
            paths = []
            for batch in schedule["batches"]:
                path = (intermediate / batch["structurePath"]).resolve()
                if not path.is_relative_to(intermediate.resolve()):
                    raise ValueError("C# prepared extraction path escapes the intermediate directory")
                paths.append(path)
    for path in paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        if run is not None and (data.get("runId") != run.get("runId") or data.get("manifestDigest") != run.get("manifestDigest")):
            raise ValueError(f"C# prepared extraction belongs to a different analysis run: {path.name}")
        entries = data.get("results")
        if not isinstance(entries, list):
            raise ValueError(f"C# extraction has no results array: {path.name}")
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("language") != "csharp":
                continue
            file_path = entry.get("path")
            if allowed_files is not None and file_path not in allowed_files:
                continue
            if project_root is not None:
                source = (project_root / file_path).resolve()
                if not source.is_relative_to(project_root.resolve()):
                    raise ValueError(f"C# extraction path escapes project root: {file_path}")
                actual_hash = hashlib.sha256(source.read_bytes()).hexdigest()
                if data.get("sourceHashes", {}).get(file_path) != actual_hash:
                    raise ValueError(f"C# extraction is stale or lacks source evidence: {path.name}: {file_path}")
            if file_path in results and results[file_path] != entry:
                raise ValueError(f"Conflicting C# extraction results for {file_path}")
            results[file_path] = entry
    return list(results.values()), warnings


def _cs_build_indexes(
    results: list[dict[str, Any]],
    project_paths: list[str] | None = None,
    project_root: Path | None = None,
) -> dict[str, Any]:
    files: dict[str, dict[str, Any]] = {}
    full_name_index: dict[str, list[dict[str, Any]]] = {}
    project_dirs = _cs_project_dirs(
        [result.get("path", "") for result in results if isinstance(result.get("path"), str)]
        + (project_paths or [])
    )

    for result in results:
        file_path = result.get("path")
        if not isinstance(file_path, str) or not file_path:
            continue
        imports = []
        for imp in result.get("imports", []):
            if not isinstance(imp, dict) or not isinstance(imp.get("source"), str):
                continue
            imports.append({
                "source": imp.get("source"),
                "kind": imp.get("kind", "namespace"),
                "namespace": imp.get("namespace", ""),
                "isGlobal": imp.get("isGlobal") is True,
                "alias": imp.get("alias"),
                "scopeRange": imp.get("scopeRange"),
            })
        file_info = {
            "path": file_path,
            "imports": imports,
            "classes": [],
            "classNameCounts": Counter(),
            "functions": [],
            "typeArities": {re.sub(r"\s+", "", entry["text"]): entry.get("arity", 0)
                            for entry in result.get("typeReferences", []) if isinstance(entry.get("text"), str)},
            "functionNameCounts": Counter(),
            "callGraph": result.get("callGraph", [])
            if isinstance(result.get("callGraph"), list)
            else [],
        }
        files[file_path] = file_info

        for raw_fn in result.get("functions", []) or []:
            if not isinstance(raw_fn, dict):
                continue
            rng = _cs_line_range(raw_fn)
            if rng is None or not isinstance(raw_fn.get("name"), str):
                continue
            fn = dict(raw_fn)
            fn["lineRange"] = rng
            file_info["functions"].append(fn)
            file_info["functionNameCounts"][fn["name"]] += 1

        for raw_cls in result.get("classes", []) or []:
            if not isinstance(raw_cls, dict):
                continue
            rng = _cs_line_range(raw_cls)
            name = raw_cls.get("name")
            if rng is None or not isinstance(name, str):
                continue
            namespace = raw_cls.get("namespace") if isinstance(raw_cls.get("namespace"), str) else ""
            full_name = raw_cls.get("fullName") if isinstance(raw_cls.get("fullName"), str) else ""
            if not full_name:
                full_name = f"{namespace}.{name}" if namespace else name
            cls = dict(raw_cls)
            cls["lineRange"] = rng
            cls["namespace"] = namespace
            cls["fullName"] = full_name
            cls["filePath"] = file_path
            file_info["classes"].append(cls)
            file_info["classNameCounts"][name] += 1
            full_name_index.setdefault(full_name, []).append(cls)

    global_using_namespaces_by_project: dict[str, list[str]] = {}
    global_using_namespace_sets: dict[str, set[str]] = {}
    for file_info in files.values():
        project_key = _cs_project_key_for_path(file_info["path"], project_dirs)
        if project_key is None:
            continue
        namespace_set = global_using_namespace_sets.setdefault(project_key, set())
        for imp in file_info["imports"]:
            if (
                imp.get("isGlobal") is True
                and imp.get("kind", "namespace") == "namespace"
                and isinstance(imp.get("source"), str)
                and imp.get("source")
            ):
                namespace_set.add(imp["source"])
    for project_key, namespaces in global_using_namespace_sets.items():
        global_using_namespaces_by_project[project_key] = sorted(namespaces)

    return {
        "files": files,
        "fullNameIndex": full_name_index,
        "projectDirs": project_dirs,
        "visibleProjects": _cs_visible_projects(project_paths or [], project_root),
        "globalUsingNamespacesByProject": global_using_namespaces_by_project,
    }


def _cs_resolve_type(
    type_text: Any,
    namespace: str,
    using_namespaces: list[dict[str, Any]],
    indexes: dict[str, Any],
) -> tuple[str, dict[str, Any] | None]:
    type_name = _cs_strip_type(type_text)
    if not type_name or type_name in _CS_BUILTIN_TYPES:
        return "unresolved", None
    normalized = re.sub(r"\s+", "", str(type_text))
    normalized = re.sub(r"(?:\[\]|\?)+$", "", normalized)
    arity = indexes.get("typeArities", {}).get(normalized) if "<" in normalized else 0

    candidate_groups: list[list[str]] = []

    def qualify(entry: dict[str, Any]) -> str:
        source = _cs_strip_type(entry["source"])
        if source.startswith("global::"):
            return source.removeprefix("global::")
        scope = entry.get("namespace", "")
        while scope:
            candidate = f"{scope}.{source}"
            if any(name == candidate or name.startswith(f"{candidate}.") for name in indexes["fullNameIndex"]):
                return candidate
            scope = scope.rsplit(".", 1)[0] if "." in scope else ""
        return source

    if type_name.startswith("global::"):
        candidate_groups.append([type_name.removeprefix("global::")])
    else:
        scope = namespace
        while True:
            entries = [entry for entry in using_namespaces if entry.get("namespace", "") == scope]
            aliases = [entry for entry in entries if entry.get("kind") == "alias" and entry.get("alias")
                       and (type_name == entry["alias"] or type_name.startswith(f"{entry['alias']}.") or type_name.startswith(f"{entry['alias']}::"))]
            direct = f"{scope}.{type_name}" if scope else type_name
            if aliases and direct in indexes["fullNameIndex"]:
                return "ambiguous", None
            candidate_groups.append([direct])
            if aliases:
                candidate_groups.append([qualify(entry) + type_name[len(entry["alias"]):].replace("::", ".", 1) for entry in aliases])
                break
            candidate_groups.append([f"{qualify(entry)}.{type_name}" for entry in entries if entry.get("kind") != "alias"])
            if not scope:
                break
            scope = scope.rsplit(".", 1)[0] if "." in scope else ""
    for candidates in candidate_groups:
        matches = [declaration for candidate in dict.fromkeys(candidates) for declaration in indexes["fullNameIndex"].get(candidate, [])
                   if len(declaration.get("typeParameters", [])) == arity]
        if len(matches) == 1:
            return "resolved", matches[0]
        if len(matches) > 1:
            return "ambiguous", None
    return "unresolved", None


def _cs_using_namespaces_for(
    file_info: dict[str, Any],
    namespace: str,
    indexes: dict[str, Any],
    line_number: int,
) -> list[dict[str, Any]]:
    project_key = _cs_project_key_for_path(file_info["path"], indexes.get("projectDirs", []))
    entries = []
    for other in indexes["files"].values():
        if other is not file_info and project_key is not None and _cs_project_key_for_path(other["path"], indexes.get("projectDirs", [])) == project_key:
            entries.extend(entry for entry in other["imports"] if entry.get("isGlobal"))
    for imp in file_info.get("imports", []):
        scope_range = imp.get("scopeRange")
        if scope_range and not scope_range[0] <= line_number <= scope_range[1]:
            continue
        entries.append(imp)
    return entries


def _cs_target_method_function(
    target_class: dict[str, Any],
    method_name: str,
    indexes: dict[str, Any],
) -> tuple[str, dict[str, Any] | None]:
    file_path = target_class.get("filePath", "")
    file_info = indexes["files"].get(file_path)
    if file_info is None:
        return "missing", None

    matches = [
        fn for fn in file_info["functions"]
        if fn.get("name") == method_name
        and target_class["lineRange"][0] <= fn["lineRange"][0] <= target_class["lineRange"][1]
    ]
    if not matches:
        return "missing", None
    if len(matches) != 1:
        return "ambiguous", None
    if file_info["functionNameCounts"].get(method_name, 0) != 1:
        return "ambiguous", None
    return "resolved", matches[0]


def _cs_declared_dependency_types(
    cls: dict[str, Any],
    file_info: dict[str, Any],
) -> list[str]:
    references: list[str] = []

    def append_types(entries: Any) -> None:
        if not isinstance(entries, list):
            return
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            type_text = entry.get("type")
            if isinstance(type_text, str) and type_text:
                references.append(type_text)

    append_types(cls.get("primaryConstructorParams"))

    class_name = cls.get("name", "")
    for function in file_info["functions"]:
        if not (
            cls["lineRange"][0]
            <= function["lineRange"][0]
            <= cls["lineRange"][1]
        ):
            continue
        function_kind = function.get("kind")
        is_constructor = function_kind == "constructor" or (
            function_kind is None and function.get("name") == class_name
        )
        if is_constructor:
            append_types(function.get("typedParams"))

    instance_fields = [
        field for field in cls.get("fields", []) or []
        if isinstance(field, dict) and field.get("isStatic") is not True
    ]
    append_types(instance_fields)

    unique: list[str] = []
    seen: set[str] = set()
    for reference in references:
        normalized = re.sub(r"\s+", "", reference)
        if not normalized or normalized in seen or _cs_strip_type(reference) in cls.get("typeParameters", []):
            continue
        seen.add(normalized)
        unique.append(reference)
    return unique


def _cs_add_edge(
    edges: list[dict[str, Any]],
    existing: set[tuple[str, str, str]],
    source: str,
    target: str,
    edge_type: str,
    weight: float,
) -> bool:
    if source == target:
        return False
    key = (source, target, edge_type)
    if key in existing:
        return False
    edges.append({
        "source": source,
        "target": target,
        "type": edge_type,
        "direction": "forward",
        "weight": weight,
        "deterministic": True,
    })
    existing.add(key)
    return True


def _cs_synthesized_complexity(line_range: tuple[int, int]) -> str:
    line_count = max(1, line_range[1] - line_range[0] + 1)
    if line_count <= 10:
        return "simple"
    if line_count <= 50:
        return "moderate"
    return "complex"


def _cs_ensure_endpoint_node(
    assembled: dict[str, Any],
    node_ids: set[str],
    existing_edges: set[tuple[str, str, str]],
    node_type: str,
    file_path: str,
    name: str,
    line_range: tuple[int, int],
    summary: str,
    tags: list[str],
    stats: dict[str, int],
) -> str:
    node_id = f"{node_type}:{file_path}:{name}"
    if node_id in node_ids:
        return node_id

    assembled["nodes"].append({
        "id": node_id,
        "type": node_type,
        "name": name,
        "filePath": file_path,
        "lineRange": [line_range[0], line_range[1]],
        "summary": summary,
        "tags": tags + ["auto-linked"],
        "complexity": _cs_synthesized_complexity(line_range),
        "deterministic": True,
    })
    node_ids.add(node_id)
    stats[f"{node_type}NodesSynthesized"] += 1

    file_id = f"file:{file_path}"
    if file_id in node_ids:
        if _cs_add_edge(
            assembled["edges"], existing_edges, file_id, node_id, "contains", 1.0
        ):
            stats["containsEdgesAdded"] += 1
    else:
        stats["synthesizedEndpointsMissingFileNode"] += 1
    return node_id


def _cs_has_unique_class_endpoint(
    cls: dict[str, Any],
    indexes: dict[str, Any],
) -> bool:
    file_path = cls.get("filePath", "")
    name = cls.get("name", "")
    file_info = indexes["files"].get(file_path)
    return not (
        file_info is None
        or not isinstance(name, str)
        or not name
        or file_info["classNameCounts"].get(name, 0) != 1
    )


def _cs_ensure_class_endpoint(
    assembled: dict[str, Any],
    node_ids: set[str],
    existing_edges: set[tuple[str, str, str]],
    cls: dict[str, Any],
    stats: dict[str, int],
) -> str:
    file_path = cls.get("filePath", "")
    name = cls.get("name", "")

    kind = cls.get("kind") if isinstance(cls.get("kind"), str) else "type"
    full_name = cls.get("fullName") if isinstance(cls.get("fullName"), str) else name
    return _cs_ensure_endpoint_node(
        assembled,
        node_ids,
        existing_edges,
        "class",
        file_path,
        name,
        cls["lineRange"],
        f"C# {kind} {full_name}.",
        ["csharp", kind],
        stats,
    )


def _cs_ensure_function_endpoint(
    assembled: dict[str, Any],
    node_ids: set[str],
    existing_edges: set[tuple[str, str, str]],
    function: dict[str, Any],
    containing_class: dict[str, Any],
    file_path: str,
    stats: dict[str, int],
) -> str:
    name = function.get("name", "")
    class_name = containing_class.get("fullName") or containing_class.get("name") or "type"
    return _cs_ensure_endpoint_node(
        assembled,
        node_ids,
        existing_edges,
        "function",
        file_path,
        name,
        function["lineRange"],
        f"C# method {class_name}.{name}.",
        ["csharp", "method"],
        stats,
    )


def link_csharp_deterministic_edges(
    assembled: dict[str, Any],
    tmp_dir: Path,
    project_root: Path | None = None,
) -> tuple[dict[str, int], list[str]]:
    """Add C# edges and synthesize uniquely proven endpoints from extraction output."""
    allowed_files = {node["filePath"] for node in assembled.get("nodes", [])
                     if isinstance(node.get("filePath"), str) and node["filePath"].lower().endswith(".cs")}
    results, warnings = _load_csharp_extract_results(tmp_dir, project_root, allowed_files) if allowed_files else ([], [])
    stats = {
        "filesScanned": len(results),
        "classNodesSynthesized": 0,
        "functionNodesSynthesized": 0,
        "containsEdgesAdded": 0,
        "synthesizedEndpointsMissingFileNode": 0,
        "identifierMemberCalls": 0,
        "receiverTypesFound": 0,
        "receiverTypesResolved": 0,
        "targetMethodsResolved": 0,
        "callsAdded": 0,
        "callsSkipped": 0,
        "callsNoContainingFunction": 0,
        "callsAmbiguousContainingFunction": 0,
        "callsNoContainingClass": 0,
        "callsAmbiguousContainingClass": 0,
        "callsAmbiguousCallerId": 0,
        "callsNoReceiverType": 0,
        "callsReceiverTypeUnresolved": 0,
        "callsReceiverTypeAmbiguous": 0,
        "callsTargetMethodMissing": 0,
        "callsTargetMethodAmbiguous": 0,
        "callsUnsupportedCallee": 0,
        "baseTypesScanned": 0,
        "inheritanceAdded": 0,
        "inheritanceSkipped": 0,
        "inheritanceTypeUnresolved": 0,
        "inheritanceTypeAmbiguous": 0,
        "inheritanceEndpointAmbiguous": 0,
        "inheritanceKindUnsupported": 0,
        "declaredDependenciesScanned": 0,
        "dependsOnAdded": 0,
        "dependsOnSkipped": 0,
        "dependsOnTypeUnresolved": 0,
        "dependsOnTypeAmbiguous": 0,
        "dependsOnEndpointAmbiguous": 0,
        "dependsOnSelfReference": 0,
    }
    if not results:
        return stats, warnings

    indexes = _cs_build_indexes(results, _cs_project_paths_from_assembled(assembled), project_root)
    node_ids = {
        node.get("id")
        for node in assembled.get("nodes", [])
        if isinstance(node, dict) and isinstance(node.get("id"), str)
    }
    existing_edges = {
        (edge.get("source", ""), edge.get("target", ""), edge.get("type", ""))
        for edge in assembled.get("edges", [])
        if isinstance(edge, dict)
    }

    def skip_call(reason: str) -> None:
        stats["callsSkipped"] += 1
        stats[reason] += 1

    def skip_inheritance(reason: str) -> None:
        stats["inheritanceSkipped"] += 1
        stats[reason] += 1

    def skip_dependency(reason: str) -> None:
        stats["dependsOnSkipped"] += 1
        stats[reason] += 1

    all_indexes = indexes
    scoped_indexes = {}
    for file_path in sorted(all_indexes["files"]):
        file_info = all_indexes["files"][file_path]
        project = _cs_project_key_for_path(file_path, all_indexes["projectDirs"])
        visible = all_indexes["visibleProjects"].get(project, {project})
        if project not in scoped_indexes:
            full_name_index = {}
            for name, declarations in all_indexes["fullNameIndex"].items():
                own = [entry for entry in declarations if _cs_project_key_for_path(entry["filePath"], all_indexes["projectDirs"]) == project]
                own_arities = {len(entry.get("typeParameters", [])) for entry in own}
                matches = own + [entry for entry in declarations if len(entry.get("typeParameters", [])) not in own_arities
                                 and _cs_project_key_for_path(entry["filePath"], all_indexes["projectDirs"]) in visible]
                if matches:
                    full_name_index[name] = matches
            scoped_indexes[project] = full_name_index
        indexes = {**all_indexes, "fullNameIndex": scoped_indexes[project], "typeArities": file_info["typeArities"]}
        for cls in sorted(
            file_info["classes"],
            key=lambda item: (item["lineRange"][0], item.get("name", "")),
        ):
            source_kind = cls.get("kind")
            using_namespaces = _cs_using_namespaces_for(file_info, cls.get("namespace", ""), indexes, cls["lineRange"][0])
            for base_type in cls.get("baseTypes", []) or []:
                stats["baseTypesScanned"] += 1
                status, target = _cs_resolve_type(
                    base_type,
                    cls.get("fullName", cls.get("namespace", "")),
                    using_namespaces,
                    indexes,
                )
                if status == "ambiguous":
                    skip_inheritance("inheritanceTypeAmbiguous")
                    continue
                if status != "resolved" or target is None:
                    skip_inheritance("inheritanceTypeUnresolved")
                    continue
                if not _cs_has_unique_class_endpoint(cls, indexes) or not _cs_has_unique_class_endpoint(
                    target, indexes
                ):
                    skip_inheritance("inheritanceEndpointAmbiguous")
                    continue
                target_kind = target.get("kind")
                if target_kind == "interface" and source_kind in {"class", "record", "struct"}:
                    edge_type = "implements"
                elif source_kind in {"class", "record"} and target_kind in {"class", "record"}:
                    edge_type = "inherits"
                elif source_kind == "interface" and target_kind == "interface":
                    edge_type = "inherits"
                else:
                    skip_inheritance("inheritanceKindUnsupported")
                    continue
                source_id = _cs_ensure_class_endpoint(
                    assembled, node_ids, existing_edges, cls, stats
                )
                target_id = _cs_ensure_class_endpoint(
                    assembled, node_ids, existing_edges, target, stats
                )
                if _cs_add_edge(assembled["edges"], existing_edges, source_id, target_id, edge_type, 0.8):
                    stats["inheritanceAdded"] += 1

            for dependency_type in _cs_declared_dependency_types(cls, file_info):
                stats["declaredDependenciesScanned"] += 1
                status, target = _cs_resolve_type(
                    dependency_type,
                    cls.get("fullName", cls.get("namespace", "")),
                    using_namespaces,
                    indexes,
                )
                if status == "ambiguous":
                    skip_dependency("dependsOnTypeAmbiguous")
                    continue
                if status != "resolved" or target is None:
                    skip_dependency("dependsOnTypeUnresolved")
                    continue
                if (
                    cls.get("filePath") == target.get("filePath")
                    and cls.get("name") == target.get("name")
                ):
                    skip_dependency("dependsOnSelfReference")
                    continue
                if not _cs_has_unique_class_endpoint(cls, indexes) or not _cs_has_unique_class_endpoint(
                    target, indexes
                ):
                    skip_dependency("dependsOnEndpointAmbiguous")
                    continue
                source_id = _cs_ensure_class_endpoint(
                    assembled, node_ids, existing_edges, cls, stats
                )
                target_id = _cs_ensure_class_endpoint(
                    assembled, node_ids, existing_edges, target, stats
                )
                if _cs_add_edge(
                    assembled["edges"], existing_edges, source_id, target_id, "depends_on", 0.6
                ):
                    stats["dependsOnAdded"] += 1

        for call in sorted(
            file_info["callGraph"],
            key=lambda item: (
                item.get("lineNumber", -1)
                if isinstance(item, dict) and isinstance(item.get("lineNumber"), int)
                else -1,
                item.get("callee", "")
                if isinstance(item, dict) and isinstance(item.get("callee"), str)
                else "",
            ),
        ):
            if not isinstance(call, dict):
                continue
            callee = call.get("callee")
            line_number = call.get("lineNumber")
            if not isinstance(callee, str) or not isinstance(line_number, int):
                continue

            caller_functions = [
                fn for fn in file_info["functions"]
                if fn["lineRange"][0] <= line_number <= fn["lineRange"][1]
            ]
            if not caller_functions:
                skip_call("callsNoContainingFunction")
                continue
            if len(caller_functions) != 1:
                skip_call("callsAmbiguousContainingFunction")
                continue
            caller_fn = caller_functions[0]

            caller_classes = [
                cls for cls in file_info["classes"]
                if cls["lineRange"][0] <= line_number <= cls["lineRange"][1]
            ]
            if not caller_classes:
                skip_call("callsNoContainingClass")
                continue
            if len(caller_classes) != 1:
                skip_call("callsAmbiguousContainingClass")
                continue
            caller_cls = caller_classes[0]

            if file_info["functionNameCounts"].get(caller_fn.get("name", ""), 0) != 1:
                skip_call("callsAmbiguousCallerId")
                continue
            using_namespaces = _cs_using_namespaces_for(file_info, caller_cls.get("namespace", ""), indexes, line_number)

            member_match = _CS_MEMBER_CALL_RE.match(callee)
            if member_match:
                stats["identifierMemberCalls"] += 1
                receiver, method_name = member_match.groups()
                if receiver in caller_fn.get("localNames", []):
                    skip_call("callsNoReceiverType")
                    continue
                receiver_type = None
                for param in caller_fn.get("typedParams", []) or []:
                    if isinstance(param, dict) and param.get("name") == receiver:
                        receiver_type = param.get("type")
                        break
                if receiver_type is None:
                    for param in caller_cls.get("primaryConstructorParams", []) or []:
                        if isinstance(param, dict) and param.get("name") == receiver:
                            receiver_type = param.get("type")
                            break
                if receiver_type is None:
                    for field in caller_cls.get("fields", []) or []:
                        if isinstance(field, dict) and field.get("name") == receiver:
                            receiver_type = field.get("type")
                            break
                static_receiver = receiver_type is None
                if static_receiver and receiver in caller_cls.get("properties", []):
                    skip_call("callsNoReceiverType")
                    continue
                if static_receiver:
                    receiver_type = receiver

                stats["receiverTypesFound"] += 1
                status, target_class = _cs_resolve_type(
                    receiver_type,
                    caller_cls.get("fullName", caller_cls.get("namespace", "")),
                    using_namespaces,
                    indexes,
                )
                if status == "ambiguous":
                    skip_call("callsReceiverTypeAmbiguous")
                    continue
                if status != "resolved" or target_class is None:
                    skip_call("callsReceiverTypeUnresolved")
                    continue
                stats["receiverTypesResolved"] += 1
                target_status, target_fn = _cs_target_method_function(
                    target_class, method_name, indexes
                )
                if target_status == "ambiguous":
                    skip_call("callsTargetMethodAmbiguous")
                    continue
                if target_status != "resolved" or target_fn is None:
                    skip_call("callsTargetMethodMissing")
                    continue
                if static_receiver and not target_fn.get("isStatic"):
                    skip_call("callsTargetMethodMissing")
                    continue
                stats["targetMethodsResolved"] += 1
                caller_id = _cs_ensure_function_endpoint(
                    assembled,
                    node_ids,
                    existing_edges,
                    caller_fn,
                    caller_cls,
                    file_info["path"],
                    stats,
                )
                target_id = _cs_ensure_function_endpoint(
                    assembled,
                    node_ids,
                    existing_edges,
                    target_fn,
                    target_class,
                    target_class.get("filePath", ""),
                    stats,
                )
                if _cs_add_edge(assembled["edges"], existing_edges, caller_id, target_id, "calls", 0.8):
                    stats["callsAdded"] += 1
                continue

            if _CS_IDENTIFIER_RE.match(callee):
                if callee in caller_fn.get("localNames", []) or callee in caller_fn.get("params", []) or callee in caller_cls.get("properties", []):
                    skip_call("callsUnsupportedCallee")
                    continue
                containing_methods = [
                    fn for fn in file_info["functions"]
                    if fn.get("name") == callee
                    and caller_cls["lineRange"][0] <= fn["lineRange"][0] <= caller_cls["lineRange"][1]
                ]
                target_class = caller_cls
                if not containing_methods:
                    static_targets = []
                    for entry in using_namespaces:
                        if entry.get("kind") != "static":
                            continue
                        status, candidate = _cs_resolve_type(entry["source"], entry.get("namespace", ""), using_namespaces, indexes)
                        if status == "resolved" and candidate is not None:
                            method_status, method = _cs_target_method_function(candidate, callee, indexes)
                            if method_status == "resolved" and method is not None and method.get("isStatic"):
                                if (candidate, method) not in static_targets:
                                    static_targets.append((candidate, method))
                    if len(static_targets) == 1:
                        target_class, method = static_targets[0]
                        containing_methods = [method]
                    elif len(static_targets) > 1:
                        skip_call("callsTargetMethodAmbiguous")
                        continue
                if not containing_methods:
                    skip_call("callsTargetMethodMissing")
                    continue
                if (
                    len(containing_methods) != 1
                    or indexes["files"][target_class["filePath"]]["functionNameCounts"].get(callee, 0) != 1
                ):
                    skip_call("callsTargetMethodAmbiguous")
                    continue
                caller_id = _cs_ensure_function_endpoint(
                    assembled,
                    node_ids,
                    existing_edges,
                    caller_fn,
                    caller_cls,
                    file_info["path"],
                    stats,
                )
                target_id = _cs_ensure_function_endpoint(
                    assembled,
                    node_ids,
                    existing_edges,
                    containing_methods[0],
                    target_class,
                    target_class["filePath"],
                    stats,
                )
                if _cs_add_edge(assembled["edges"], existing_edges, caller_id, target_id, "calls", 0.8):
                    stats["callsAdded"] += 1
                continue

            skip_call("callsUnsupportedCallee")

    lines = [
        f"  C# files scanned: {stats['filesScanned']}",
        f"  identifier.Method calls: {stats['identifierMemberCalls']}",
        f"  receiver types found: {stats['receiverTypesFound']}",
        f"  receiver types uniquely resolved: {stats['receiverTypesResolved']}",
        f"  target methods uniquely resolved: {stats['targetMethodsResolved']}",
        f"  calls added: {stats['callsAdded']}",
        f"  calls skipped: {stats['callsSkipped']}",
        f"  base types scanned: {stats['baseTypesScanned']}",
        f"  implements/inherits added: {stats['inheritanceAdded']}",
        f"  implements/inherits skipped: {stats['inheritanceSkipped']}",
        f"  constructor/field dependencies scanned: {stats['declaredDependenciesScanned']}",
        f"  class-level depends_on added: {stats['dependsOnAdded']}",
        f"  class-level depends_on skipped: {stats['dependsOnSkipped']}",
        (
            "  endpoint nodes synthesized: "
            f"{stats['classNodesSynthesized']} class, "
            f"{stats['functionNodesSynthesized']} function"
        ),
    ]
    call_skip_reasons = [
        ("no containing function", "callsNoContainingFunction"),
        ("ambiguous containing function", "callsAmbiguousContainingFunction"),
        ("no containing class", "callsNoContainingClass"),
        ("ambiguous containing class", "callsAmbiguousContainingClass"),
        ("ambiguous caller ID", "callsAmbiguousCallerId"),
        ("no receiver type", "callsNoReceiverType"),
        ("unresolved receiver type", "callsReceiverTypeUnresolved"),
        ("ambiguous receiver type", "callsReceiverTypeAmbiguous"),
        ("missing target method", "callsTargetMethodMissing"),
        ("ambiguous target method", "callsTargetMethodAmbiguous"),
        ("unsupported callee", "callsUnsupportedCallee"),
    ]
    call_parts = [f"{label}: {stats[key]}" for label, key in call_skip_reasons if stats[key]]
    if call_parts:
        lines.append(f"  call skip reasons: {', '.join(call_parts)}")

    inheritance_skip_reasons = [
        ("unresolved type", "inheritanceTypeUnresolved"),
        ("ambiguous type", "inheritanceTypeAmbiguous"),
        ("ambiguous endpoint ID", "inheritanceEndpointAmbiguous"),
        ("unsupported kind", "inheritanceKindUnsupported"),
    ]
    inheritance_parts = [
        f"{label}: {stats[key]}"
        for label, key in inheritance_skip_reasons
        if stats[key]
    ]
    if inheritance_parts:
        lines.append(f"  inheritance skip reasons: {', '.join(inheritance_parts)}")

    dependency_skip_reasons = [
        ("unresolved type", "dependsOnTypeUnresolved"),
        ("ambiguous type", "dependsOnTypeAmbiguous"),
        ("ambiguous endpoint ID", "dependsOnEndpointAmbiguous"),
        ("self reference", "dependsOnSelfReference"),
    ]
    dependency_parts = [
        f"{label}: {stats[key]}"
        for label, key in dependency_skip_reasons
        if stats[key]
    ]
    if dependency_parts:
        lines.append(f"  depends_on skip reasons: {', '.join(dependency_parts)}")
    if stats["synthesizedEndpointsMissingFileNode"]:
        lines.append(
            "  synthesized endpoints without file nodes: "
            f"{stats['synthesizedEndpointsMissingFileNode']}"
        )
    return stats, warnings + lines


# ── Main ──────────────────────────────────────────────────────────────────

def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: python merge-batch-graphs.py <project-root>", file=sys.stderr)
        sys.exit(1)

    project_root = Path(sys.argv[1]).resolve()
    intermediate_dir = resolve_ua_dir(project_root) / "intermediate"
    plan_path = intermediate_dir / "incremental-plan.json"
    plan = json.loads(plan_path.read_text(encoding="utf-8")) if plan_path.exists() else {}
    incremental = plan.get("action") in ("PARTIAL_UPDATE", "ARCHITECTURE_UPDATE")

    if not intermediate_dir.is_dir():
        print(f"Error: {intermediate_dir} does not exist", file=sys.stderr)
        sys.exit(1)

    full_validator = Path(__file__).resolve().with_name("validate-full-analysis.mjs")
    if not incremental:
        subprocess.run(["node", str(full_validator), str(project_root)], check=True)

    # Discover batch files, sorted by numeric index (not lexicographic).
    # `batch-existing.json` is the documented incremental baseline and must
    # sort before fresh batches so fresh duplicate nodes/edges win later.
    batch_files = sorted(
        (path for path in intermediate_dir.glob("*.json")
         if path.name.startswith(("batch-", "batches-"))
         and re.fullmatch(r"batch-\d+\.complete\.json", path.name) is None),
        key=batch_sort_key,
    )
    if not batch_files:
        print("Error: no batch-*.json files found in intermediate/", file=sys.stderr)
        sys.exit(1)

    # Group by logical batch index so the report distinguishes single-batch
    # files from multi-part file-analyzer outputs. Files that don't match the
    # `batch-existing.json` / `batch-<N>.json` / `batch-<N>-part-<K>.json`
    # pattern (e.g. fused `batch-fused-8-13.json`, range `batch-8-13.json`)
    # must not be silently dropped when they carry graph content (#641) —
    # hard-fail so a partial merge never ships.
    from collections import defaultdict as _dd
    by_batch = _dd(list)
    unrecognized_batch_files: list[str] = []
    unrecognized_by_name: dict[str, Path] = {}
    for f in batch_files:
        parsed = parse_batch_filename(f.name)
        if parsed is None:
            unrecognized_batch_files.append(f.name)
            unrecognized_by_name[f.name] = f
        else:
            batch_index, part_number = parsed
            by_batch[batch_index].append((f.name, part_number))

    if unrecognized_batch_files:
        preview = ", ".join(unrecognized_batch_files[:5])
        suffix = (
            f" (+{len(unrecognized_batch_files) - 5} more)"
            if len(unrecognized_batch_files) > 5
            else ""
        )
        contentful = unrecognized_batch_files if not incremental else [
            name
            for name in unrecognized_batch_files
            if batch_file_has_content(unrecognized_by_name[name])
        ]
        if contentful:
            content_preview = ", ".join(contentful[:5])
            content_suffix = (
                f" (+{len(contentful) - 5} more)"
                if len(contentful) > 5
                else ""
            )
            print(
                f"Error: merge-batch-graphs: refusing to merge — "
                f"{len(contentful)} batch file(s) with unrecognized "
                f"filenames carry graph data or unrecognized fields that would be lost — "
                f"files: {content_preview}{content_suffix} — fix the "
                f"file-analyzer agent to use only batch-<N>.json, "
                f"batch-<N>-part-<K>.json, or batch-existing.json",
                file=sys.stderr,
            )
            sys.exit(1)
        print(
            f"Warning: merge-batch-graphs: {len(unrecognized_batch_files)} "
            f"empty batch file(s) with unrecognized filenames will be "
            f"DROPPED — files: {preview}{suffix} — fix the file-analyzer "
            f"agent to use only batch-<N>.json or batch-<N>-part-<K>.json "
            f"patterns",
            file=sys.stderr,
        )

    logical_count = len(by_batch)
    multi_part = sum(1 for entries in by_batch.values() if len(entries) > 1)
    print(
        f"Found {len(batch_files)} batch files "
        f"({logical_count} logical batches, {multi_part} multi-part):",
        file=sys.stderr,
    )

    # Missing-part detection: for any logical batch with parts (len > 1), the
    # set of part numbers MUST be contiguous starting at 1. Gaps suggest a
    # truncated write — emit a visible warning so the user can investigate.
    # Collect into `missing_part_warnings` so they also surface in the final
    # phase report; stderr alone gets buried under the per-batch load lines.
    missing_part_warnings: list[str] = []
    for idx, entries in by_batch.items():
        part_nums = [p for (_n, p) in entries if p is not None]
        if not part_nums:
            continue
        present = set(part_nums)
        expected = set(range(1, max(part_nums) + 1))
        missing = sorted(expected - present)
        if missing:
            msg = (
                f"batch {idx} has parts {sorted(present)} but "
                f"missing part {missing} — possible truncated write — "
                f"affected nodes/edges may be lost"
            )
            print(f"Warning: merge: {msg}", file=sys.stderr)
            missing_part_warnings.append(msg)

    # Load batches — skip unrecognized filenames so they don't pollute the
    # merged graph with content the agent labeled incorrectly.
    unrecognized_set = set(unrecognized_batch_files)
    batches: list[dict[str, Any]] = []
    current_edge_ids: set[int] = set()
    empty_batch_warnings: list[str] = []
    for f in batch_files:
        if f.name in unrecognized_set:
            continue
        batch = load_batch(f)
        if batch is not None:
            batches.append(batch)
            if incremental and f.name != "batch-existing.json":
                current_edge_ids.update(id(edge) for edge in batch.get("edges", []))
            n = len(batch.get("nodes", []))
            e = len(batch.get("edges", []))
            print(f"  {f.name}: {n} nodes, {e} edges", file=sys.stderr)
            # A file that parses but contributes nothing is how a silent
            # partial merge looks from the outside (see #484) — flag it
            # loudly instead of relying on a downstream reviewer to notice.
            if n == 0 and e == 0:
                msg = (
                    f"{f.name} loaded but contributed 0 nodes and 0 edges — "
                    f"either the analyzer wrote an empty batch or the file "
                    f"was read mid-write; inspect it directly"
                )
                print(f"  Warning: {msg}", file=sys.stderr)
                empty_batch_warnings.append(msg)

    if not batches:
        print("Error: no valid batch files loaded", file=sys.stderr)
        sys.exit(1)

    # Merge and normalize
    dangling_candidates: list[dict[str, Any]] = []
    assembled, report = merge_and_normalize(
        batches, current_edge_ids=current_edge_ids if incremental else None,
        dangling_candidates=dangling_candidates if incremental else None,
    )

    # Surface missing multi-part files to the phase report (parallel to
    # unrecognized-filename handling below). Stderr lines emitted during
    # batch discovery get buried under per-batch load output — re-emitting
    # via the report list ensures the Phase 4 review and final summary see
    # the data-loss signal.
    if missing_part_warnings:
        report.append("")
        report.append(
            f"Warning: {len(missing_part_warnings)} batch(es) with missing parts "
            f"— some nodes/edges silently dropped:"
        )
        for w in missing_part_warnings:
            report.append(f"  - {w}")

    # Surface empty-contribution batches to the phase report (same rationale
    # as missing_part_warnings above — stderr alone gets buried).
    if empty_batch_warnings:
        report.append("")
        report.append(
            f"Warning: {len(empty_batch_warnings)} batch file(s) loaded but "
            f"contributed no nodes or edges:"
        )
        for w in empty_batch_warnings:
            report.append(f"  - {w}")

    # Surface unrecognized empty-filename stubs to the phase report so the
    # downstream review step sees them. Non-empty unrecognized files already
    # hard-failed above (#641).
    if unrecognized_batch_files:
        preview = ", ".join(unrecognized_batch_files[:5])
        suffix = (
            f" (+{len(unrecognized_batch_files) - 5} more)"
            if len(unrecognized_batch_files) > 5
            else ""
        )
        report.append("")
        report.append(
            f"Warning: dropped {len(unrecognized_batch_files)} empty batch "
            f"file(s) with unrecognized filenames — files: {preview}{suffix} — "
            f"fix the file-analyzer agent to use only batch-<N>.json or "
            f"batch-<N>-part-<K>.json patterns"
        )

    # 使用项目扫描阶段的 importMap 生成确定的导入关系。
    scan_result_path = intermediate_dir / "scan-result.json"
    recovered, recovery_report = recover_imports_from_scan(assembled, scan_result_path)
    if recovery_report:
        report.append("")
        report.append("Imports edge recovery:")
        report.extend(recovery_report)

    csharp_stats, csharp_report = link_csharp_deterministic_edges(
        assembled, resolve_ua_dir(project_root) / "tmp", project_root
    )
    if csharp_report:
        report.append("")
        report.append("C# deterministic linker:")
        report.extend(csharp_report)

    # Print report
    print("", file=sys.stderr)
    for line in report:
        print(line, file=sys.stderr)

    # Write output
    output_path = intermediate_dir / "assembled-graph.json"
    output_path.write_text(json.dumps(assembled, indent=2, ensure_ascii=False), encoding="utf-8")
    if not incremental:
        subprocess.run(["node", str(full_validator), str(project_root), str(output_path)], check=True)

    size_kb = output_path.stat().st_size / 1024
    print(f"\nWritten to {output_path} ({size_kb:.0f} KB)", file=sys.stderr)

    # The old symbols live outside batch-existing.json, which intentionally
    # excludes reanalyzed files. Keep failed output as a diagnostic artifact,
    # but return failure so the orchestrator repairs it before publication.
    plan_path = intermediate_dir / "incremental-plan.json"
    if plan_path.exists():
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        if plan.get("action") in ("PARTIAL_UPDATE", "ARCHITECTURE_UPDATE"):
            candidate_path = intermediate_dir / "incremental-edge-candidates.json"
            candidate_temp = candidate_path.with_name(f"{candidate_path.name}.tmp-{os.getpid()}")
            candidate_temp.write_text(json.dumps({
                "baseCommit": plan["baseCommit"],
                "headCommit": plan["headCommit"],
                "edges": dangling_candidates,
            }, indent=2, ensure_ascii=False), encoding="utf-8")
            candidate_temp.replace(candidate_path)
            validator = Path(__file__).resolve().with_name("validate-incremental-symbols.mjs")
            result = subprocess.run(["node", str(validator), str(project_root)], check=False)
            if result.returncode != 0:
                sys.exit(result.returncode)


if __name__ == "__main__":
    main()
