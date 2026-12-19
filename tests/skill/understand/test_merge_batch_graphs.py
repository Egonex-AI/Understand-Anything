from __future__ import annotations

import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any


# ── Module loader ─────────────────────────────────────────────────────────
# `merge-batch-graphs.py` has a hyphen in its name, so we cannot `import` it
# directly. Load it via importlib so we can call its module-level helpers.

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parent.parent.parent
_MODULE_PATH = (
    _REPO_ROOT
    / "understand-anything-plugin"
    / "skills"
    / "understand"
    / "merge-batch-graphs.py"
)


def record_expected_batch(intermediate: Path, name: str, nodes: list) -> None:
    # 根据测试输入建立分析清单和完成记录，CLI 仍然验证实际输出。
    match = re.fullmatch(r"batch-(\d+)(?:-part-(\d+))?\.json", name)
    if match is None:
        return
    index = int(match[1])
    manifest_path = intermediate / "batches.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {
        "runId": "fixture-run", "batches": [], "totalBatches": 0,
    }
    batch = next((entry for entry in manifest["batches"] if entry["batchIndex"] == index), None)
    if batch is None:
        batch = {"batchIndex": index, "files": []}
        manifest["batches"].append(batch)
    existing = {entry["path"] for entry in batch["files"]}
    for node in nodes:
        path = node.get("filePath")
        if path and path not in existing:
            batch["files"].append({"path": path})
            existing.add(path)
    manifest["totalBatches"] = len(manifest["batches"])
    manifest_path.write_text(json.dumps(manifest))
    (intermediate / "analysis-run.json").write_text(json.dumps({"runId": "fixture-run", "manifestDigest": hashlib.sha256(manifest_path.read_bytes()).hexdigest()}))
    files = [entry for batch in manifest["batches"] for entry in batch["files"]]
    (intermediate / "scan-result.json").write_text(json.dumps({"files": files, "totalFiles": len(files), "importMap": {}}))
    parts = sorted(
        (path for path in intermediate.glob(f"batch-{index}*.json")
         if re.fullmatch(rf"batch-{index}(?:-part-\d+)?\.json", path.name)),
        key=lambda path: int(re.search(r"-part-(\d+)", path.name)[1]) if "-part-" in path.name else 0,
    )
    count = max(int(re.search(r"-part-(\d+)", path.name)[1]) if "-part-" in path.name else 1 for path in parts)
    receipt = {"runId": "fixture-run", "batchIndex": index, "partCount": count,
               "parts": [{"name": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()} for path in parts]}
    (intermediate / f"batch-{index}.complete.json").write_text(json.dumps(receipt))


def _load_module() -> Any:
    spec = importlib.util.spec_from_file_location("merge_batch_graphs", _MODULE_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load module from {_MODULE_PATH}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["merge_batch_graphs"] = module
    spec.loader.exec_module(module)
    return module


mbg = _load_module()


# ── Helpers ───────────────────────────────────────────────────────────────

def _file_node(path: str, **extra: Any) -> dict[str, Any]:
    """Build a minimal file node with the given relative path."""
    node: dict[str, Any] = {
        "id": f"file:{path}",
        "type": "file",
        "name": path.rsplit("/", 1)[-1],
        "filePath": path,
        "summary": "",
        "tags": [],
        "complexity": "simple",
    }
    node.update(extra)
    return node


def _whole_file_node(node_type: str, path: str, **extra: Any) -> dict[str, Any]:
    return _file_node(path, id=f"{node_type}:{path}", type=node_type, **extra)


class WholeFileImportIndexTests(unittest.TestCase):
    """Import recovery resolves every valid whole-file node type by path."""

    def test_indexes_supported_whole_file_types(self) -> None:
        nodes = [
            _whole_file_node(node_type, f"project/{node_type}.txt")
            for node_type in sorted(mbg.WHOLE_FILE_NODE_TYPES)
        ]
        index, warnings = mbg.build_whole_file_node_index(nodes)
        self.assertEqual(warnings, [])
        for node_type in mbg.WHOLE_FILE_NODE_TYPES:
            path = f"project/{node_type}.txt"
            self.assertEqual(index[path], f"{node_type}:{path}")

    def test_prefers_file_and_rejects_child_or_malformed_nodes(self) -> None:
        path = "config/app.json"
        nodes = [
            _whole_file_node("config", path),
            _whole_file_node("file", path),
            _file_node(path, id=f"table:{path}:users", type="table"),
            _file_node("bad.json", id="config:not-bad.json", type="config"),
        ]
        index, warnings = mbg.build_whole_file_node_index(nodes)
        self.assertEqual(index, {path: f"file:{path}"})
        self.assertEqual(len(warnings), 1)
        self.assertIn(f"selected file:{path}", warnings[0])
def _class_node(path: str, name: str, **extra: Any) -> dict[str, Any]:
    node: dict[str, Any] = {
        "id": f"class:{path}:{name}",
        "type": "class",
        "name": name,
        "filePath": path,
        "summary": "",
        "tags": [],
        "complexity": "simple",
    }
    node.update(extra)
    return node


def _function_node(path: str, name: str, **extra: Any) -> dict[str, Any]:
    node: dict[str, Any] = {
        "id": f"function:{path}:{name}",
        "type": "function",
        "name": name,
        "filePath": path,
        "summary": "",
        "tags": [],
        "complexity": "simple",
    }
    node.update(extra)
    return node

# ── is_test_path ──────────────────────────────────────────────────────────

class IsTestPathTests(unittest.TestCase):
    """Path classification: production vs. test."""

    def test_js_ts_sibling_test_extensions(self) -> None:
        for path in [
            "src/foo.test.ts",
            "src/foo.test.tsx",
            "src/foo.test.js",
            "src/foo.test.jsx",
            "src/foo.test.mjs",
            "src/foo.test.cjs",
            "src/Component.test.vue",
            "src/foo.spec.ts",
            "src/foo.spec.tsx",
            "src/foo.spec.js",
            "src/Component.spec.vue",
            "src/foo.test-d.ts",
            "src/foo.test-d.tsx",
            "src/foo.spec-d.ts",
            "src/foo.spec-d.tsx",
        ]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_underscore_test_dir_with_test_extension(self) -> None:
        self.assertTrue(mbg.is_test_path("src/__tests__/foo.test.js"))
        self.assertTrue(mbg.is_test_path("src/__tests__/foo.test.ts"))

    def test_module_test_extensions(self) -> None:
        for extension in ("mts", "cts", "mjs", "cjs"):
            for marker in ("test", "spec", "test-d", "spec-d"):
                path = f"tests/widget.{marker}.{extension}"
                with self.subTest(path=path):
                    self.assertTrue(mbg.is_test_path(path))
            for stem in ("widget", "widget.d", "widget.test-helper", "test_widget"):
                path = f"tests/{stem}.{extension}"
                with self.subTest(path=path):
                    self.assertFalse(mbg.is_test_path(path))

    def test_tests_directory_with_test_extension(self) -> None:
        self.assertTrue(mbg.is_test_path("tests/foo/X.test.ts"))
        self.assertTrue(mbg.is_test_path("test/foo/X.test.ts"))
        self.assertTrue(mbg.is_test_path("spec/foo/X.spec.ts"))

    def test_go_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("internal/bar_test.go"))
        self.assertTrue(mbg.is_test_path("bar_test.go"))

    def test_python_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("tests/test_bar.py"))
        self.assertTrue(mbg.is_test_path("bar_test.py"))
        self.assertTrue(mbg.is_test_path("test_bar.py"))
        self.assertTrue(mbg.is_test_path("conftest.py"))
        self.assertTrue(mbg.is_test_path("backend/tests/integration/conftest.py"))
        self.assertFalse(mbg.is_test_path("backend/src/conftest_helper.py"))

    def test_python_tests_directory(self) -> None:
        # Files under `tests/` count as tests even without a `test_` prefix or
        # `_test` suffix — e.g. `tests/run_tests.py`, `tests/stage4_e2e.py`.
        for path in [
            "tests/run_tests.py",
            "tests/stage3_tests.py",
            "tests/stage4_e2e.py",
            "tests/gen_data.py",
            "tests/helpers.py",
        ]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_python_non_test_paths(self) -> None:
        # A `tests` substring elsewhere in the path must not trigger a match.
        for path in [
            "data_agent/core/sqlite_utils.py",
            "mypkg/testing/helpers.py",
            "src/latest.py",
        ]:
            with self.subTest(path=path):
                self.assertFalse(mbg.is_test_path(path), f"{path} should NOT be a test")

    def test_java_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("src/test/java/com/foo/BarTest.java"))
        self.assertTrue(mbg.is_test_path("src/test/java/com/foo/BarTests.java"))
        self.assertTrue(mbg.is_test_path("src/test/java/com/foo/BarIT.java"))

    def test_kotlin_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("src/test/kotlin/com/foo/BarTest.kt"))
        self.assertTrue(mbg.is_test_path("src/test/kotlin/com/foo/BarTests.kt"))

    def test_scala_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("src/test/scala/com/foo/BarSpec.scala"))
        self.assertTrue(mbg.is_test_path("src/test/scala/com/foo/BarSuite.scala"))
        self.assertTrue(mbg.is_test_path("src/test/scala/com/foo/BarTest.scala"))
        self.assertTrue(mbg.is_test_path("src/test/scala/com/foo/BarTests.scala"))

    def test_swift_test_files(self) -> None:
        for path in [
            "Sources/App/AppTests.swift",
            "Sources/App/AppTest.swift",
            "Sources/App/AppSpec.swift",
            "Tests/AppTests/AppTests.swift",
            "Tests/AppTests/TestSupport.swift",
        ]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_rust_test_files(self) -> None:
        for path in ["src/parser_test.rs", "tests/parser.rs"]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_rust_in_crate_test_modules(self) -> None:
        # #815: `#[cfg(test)] mod tests;` lives in `tests.rs`, and
        # `#[path = "bar_tests.rs"] mod tests;` in `bar_tests.rs`.
        for path in ["src/foo/tests.rs", "src/tests.rs", "src/foo_tests.rs", "src/foo/bar_tests.rs"]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")
        # Only the exact `tests` stem and the `_tests` suffix count.
        for path in ["src/contests.rs", "src/tests_util.rs"]:
            with self.subTest(path=path):
                self.assertFalse(mbg.is_test_path(path), f"{path} is production")

    def test_ruby_test_files(self) -> None:
        for path in [
            "test/user_test.rb",
            "spec/user_spec.rb",
            "spec/spec_helper.rb",
        ]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_php_test_files(self) -> None:
        for path in ["src/UserTest.php", "tests/Feature/User.php"]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_csharp_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("Foo.Tests/BarTests.cs"))
        self.assertTrue(mbg.is_test_path("Foo.Tests/BarTest.cs"))

    def test_c_cpp_test_files(self) -> None:
        self.assertTrue(mbg.is_test_path("test/bar_test.c"))
        self.assertTrue(mbg.is_test_path("test/test_bar.c"))
        self.assertTrue(mbg.is_test_path("test/bar_test.cpp"))
        self.assertTrue(mbg.is_test_path("test/bar_test.cc"))
        self.assertTrue(mbg.is_test_path("test/test_bar.cpp"))

    def test_production_files_rejected(self) -> None:
        for path in [
            "src/foo.ts",
            "src/foo.tsx",
            "internal/bar.go",
            "src/index.tsx",
            "README.md",
            "docs/guide.md",
            "main.py",
            "src/foo/bar.js",
            "Foo.cs",
            "Bar.kt",
            "Bar.java",
            "Sources/App/Contest.swift",
            "src/contest.rs",
            "lib/latest.rb",
            "src/Contest.php",
        ]:
            with self.subTest(path=path):
                self.assertFalse(mbg.is_test_path(path), f"{path} should be production")

    def test_helper_in_tests_dir_without_test_extension_is_not_test(self) -> None:
        # Files that live inside a __tests__ directory but don't carry a test
        # extension are treated as helpers, not tests. We only count code files
        # whose basename matches a test pattern. Assets/non-code files in
        # tests/ are not flagged.
        self.assertFalse(mbg.is_test_path("src/__tests__/helpers.ts"))
        self.assertFalse(mbg.is_test_path("tests/fixtures/data.json"))


# ── production_candidates ─────────────────────────────────────────────────

class ProductionCandidatesTests(unittest.TestCase):
    """For each test path, what production paths should we try?"""

    def test_js_ts_sibling(self) -> None:
        cands = mbg.production_candidates("src/foo/X.test.ts")
        # Sibling de-infix should be in the candidate list, with .ts as the
        # most natural target. Several extensions are tried because a .test.ts
        # file might test a .tsx file.
        self.assertIn("src/foo/X.ts", cands)
        self.assertIn("src/foo/X.tsx", cands)

    def test_js_ts_spec_sibling(self) -> None:
        cands = mbg.production_candidates("src/foo/X.spec.tsx")
        self.assertIn("src/foo/X.tsx", cands)
        self.assertIn("src/foo/X.ts", cands)

    def test_js_ts_type_test_sibling(self) -> None:
        cands = mbg.production_candidates("src/foo/X.test-d.ts")
        self.assertIn("src/foo/X.ts", cands)
        self.assertIn("src/foo/X.tsx", cands)

    def test_js_ts_spec_d_sibling(self) -> None:
        cands = mbg.production_candidates("src/foo/X.spec-d.tsx")
        self.assertIn("src/foo/X.tsx", cands)
        self.assertIn("src/foo/X.ts", cands)

    def test_underscore_tests_dir(self) -> None:
        cands = mbg.production_candidates("src/foo/__tests__/X.test.ts")
        # Walking out of __tests__/ should produce src/foo/X.ts
        self.assertIn("src/foo/X.ts", cands)

    def test_module_candidates_preserve_extension_priority(self) -> None:
        for extension in ("mts", "cts"):
            for directory in ("src", "src/__tests__", "tests"):
                path = f"{directory}/widget.test-d.{extension}"
                with self.subTest(path=path):
                    candidates = mbg.production_candidates(path)
                    self.assertEqual(candidates[0], f"{directory}/widget.{extension}")
                    self.assertIn(f"src/widget.{extension}", candidates)
                    self.assertIn("src/widget.ts", candidates)
        for extension in ("ts", "js", "mjs", "cjs"):
            candidates = mbg.production_candidates(f"tests/widget.test.{extension}")
            self.assertIn("src/widget.mts", candidates)
            self.assertIn("src/widget.cts", candidates)

    def test_mirrored_tests_tree(self) -> None:
        cands = mbg.production_candidates("tests/foo/X.test.ts")
        # Should try src/foo/X.ts, app/foo/X.ts, lib/foo/X.ts, foo/X.ts
        self.assertIn("src/foo/X.ts", cands)
        self.assertIn("foo/X.ts", cands)

    def test_go_sibling(self) -> None:
        cands = mbg.production_candidates("internal/bar_test.go")
        self.assertIn("internal/bar.go", cands)

    def test_python_test_prefix(self) -> None:
        cands = mbg.production_candidates("tests/test_bar.py")
        self.assertIn("tests/bar.py", cands)
        # Also try mirrored layout
        self.assertIn("bar.py", cands)
        self.assertIn("src/bar.py", cands)

    def test_python_test_suffix(self) -> None:
        cands = mbg.production_candidates("foo/bar_test.py")
        self.assertIn("foo/bar.py", cands)

    def test_java_maven_layout(self) -> None:
        cands = mbg.production_candidates("src/test/java/com/foo/BarTest.java")
        self.assertIn("src/main/java/com/foo/Bar.java", cands)

    def test_java_tests_suffix(self) -> None:
        cands = mbg.production_candidates("src/test/java/com/foo/BarTests.java")
        self.assertIn("src/main/java/com/foo/Bar.java", cands)

    def test_java_it_suffix(self) -> None:
        cands = mbg.production_candidates("src/test/java/com/foo/BarIT.java")
        self.assertIn("src/main/java/com/foo/Bar.java", cands)

    def test_kotlin_maven_layout(self) -> None:
        cands = mbg.production_candidates("src/test/kotlin/com/foo/BarTest.kt")
        self.assertIn("src/main/kotlin/com/foo/Bar.kt", cands)

    def test_scala_sbt_layout(self) -> None:
        cands = mbg.production_candidates("src/test/scala/com/foo/BarSpec.scala")
        self.assertIn("src/main/scala/com/foo/Bar.scala", cands)

    def test_scala_multimodule_sbt_layout(self) -> None:
        cands = mbg.production_candidates("modules/core/src/test/scala/com/foo/BarSpec.scala")
        self.assertIn("modules/core/src/main/scala/com/foo/Bar.scala", cands)

    def test_js_ts_test_subdir_walkout(self) -> None:
        # Some JS/TS projects use `<dir>/test/` or `<dir>/spec/` instead of
        # the more idiomatic `__tests__/`. Walk out of either.
        cands_test = mbg.production_candidates("src/foo/test/X.test.ts")
        self.assertIn("src/foo/X.ts", cands_test)
        cands_spec = mbg.production_candidates("src/foo/spec/X.spec.ts")
        self.assertIn("src/foo/X.ts", cands_spec)

    def test_python_in_package_tests_walkout(self) -> None:
        # `mypkg/tests/test_bar.py` (Django-app style) should pair with
        # `mypkg/bar.py` — walk out of the in-package tests/ dir.
        cands = mbg.production_candidates("mypkg/tests/test_bar.py")
        self.assertIn("mypkg/bar.py", cands)
        # Also nested:
        cands_nested = mbg.production_candidates("a/b/test/test_bar.py")
        self.assertIn("a/b/bar.py", cands_nested)

    def test_csharp_tests_subdir_mirror_to_src(self) -> None:
        # Real case from microservices-demo cartservice:
        # `src/cartservice/tests/CartServiceTests.cs` ↔
        # `src/cartservice/src/services/CartService.cs`. The candidate list
        # only knows the basename; the matcher must produce a parent-level
        # candidate that the linker can verify against the actual file index.
        cands = mbg.production_candidates(
            "src/cartservice/tests/CartServiceTests.cs"
        )
        # Drop tests/ entirely:
        self.assertIn("src/cartservice/CartService.cs", cands)
        # Mirror through `src/`:
        self.assertIn("src/cartservice/src/CartService.cs", cands)
        # Sibling fallback retained:
        self.assertIn("src/cartservice/tests/CartService.cs", cands)

    def test_csharp_dotnet_sibling_project_mirror(self) -> None:
        # `.NET` convention: `MyApp.Tests/Foo/BarTests.cs` ↔
        # `MyApp/Foo/Bar.cs`. Strip the `.Tests` suffix from the top dir
        # and try the same tail under the sibling project.
        cands = mbg.production_candidates("MyApp.Tests/Foo/BarTests.cs")
        self.assertIn("MyApp/Foo/Bar.cs", cands)
        # Also `.Test` (singular) is sometimes used.
        cands_singular = mbg.production_candidates("MyApp.Test/BarTest.cs")
        self.assertIn("MyApp/Bar.cs", cands_singular)

    def test_priority_underscore_tests_sibling_before_walkup(self) -> None:
        # When a test sits in `src/__tests__/`, the sibling-de-infix path
        # (same directory) ranks before the walk-out path (parent directory).
        # This is load-bearing: if a project happens to have both
        # `src/__tests__/X.ts` and `src/X.ts`, we should pair with the
        # nearer one.
        cands = mbg.production_candidates("src/__tests__/X.test.ts")
        self.assertEqual(cands[0], "src/__tests__/X.ts")
        self.assertIn("src/X.ts", cands)
        self.assertLess(cands.index("src/__tests__/X.ts"), cands.index("src/X.ts"))

    def test_priority_mirrored_tree_sibling_before_mirror(self) -> None:
        # `tests/foo/X.test.ts` sibling path is `tests/foo/X.ts`, which must
        # rank above the mirrored `src/foo/X.ts` variant. Same rationale:
        # closer pairing wins.
        cands = mbg.production_candidates("tests/foo/X.test.ts")
        self.assertEqual(cands[0], "tests/foo/X.ts")
        self.assertIn("src/foo/X.ts", cands)
        self.assertLess(cands.index("tests/foo/X.ts"), cands.index("src/foo/X.ts"))


class RustProductionCandidatesTests(unittest.TestCase):
    """#815: in-crate Rust test modules pair with the file that declares them."""

    def test_tests_rs_pairs_with_its_module(self) -> None:
        self.assertEqual(
            mbg.production_candidates("src/foo/tests.rs"),
            ["src/foo/mod.rs", "src/foo.rs", "src/foo/lib.rs", "src/foo/main.rs"],
        )
        # At a crate root the declaring file is lib.rs or main.rs.
        root_cands = mbg.production_candidates("src/tests.rs")
        self.assertIn("src/lib.rs", root_cands)
        self.assertIn("src/main.rs", root_cands)

    def test_suffixed_and_prefixed_modules_pair_with_their_sibling(self) -> None:
        for test_path, prod in [
            ("src/foo/bar_tests.rs", "src/foo/bar.rs"),
            ("src/foo_test.rs", "src/foo.rs"),
            ("src/test_foo.rs", "src/foo.rs"),
        ]:
            with self.subTest(path=test_path):
                cands = mbg.production_candidates(test_path)
                self.assertEqual(cands[0], prod)
                self.assertIn(prod[: -len(".rs")] + "/mod.rs", cands)

    def test_integration_tests_have_no_candidate(self) -> None:
        self.assertEqual(mbg.production_candidates("tests/parser.rs"), [])


# ── link_tests (end-to-end) ───────────────────────────────────────────────

class LinkTestsTests(unittest.TestCase):
    """End-to-end behaviour of the linker against a node/edge set."""

    def test_module_test_edges_are_preserved_and_normalized(self) -> None:
        for extension in ("mts", "cts"):
            for marker in ("test", "spec", "test-d", "spec-d"):
                for inverted in (False, True):
                    with self.subTest(extension=extension, marker=marker, inverted=inverted):
                        production = _file_node(f"src/widget.{extension}")
                        test = _file_node(f"tests/widget.{marker}.{extension}")
                        nodes = {production["id"]: production, test["id"]: test}
                        edge = {
                            "source": test["id"] if inverted else production["id"],
                            "target": production["id"] if inverted else test["id"],
                            "type": "tested_by", "direction": "forward", "weight": 0.8,
                            "description": "explicit module coverage",
                        }
                        edges = [edge]
                        self.assertEqual(mbg.link_tests(nodes, edges), (0, 0, 1, int(inverted)))
                        self.assertEqual(edges, [{
                            "source": production["id"], "target": test["id"],
                            "type": "tested_by", "direction": "forward", "weight": 0.8,
                            "description": "explicit module coverage" + (" [direction corrected]" if inverted else ""),
                        }])
                        self.assertIn("tested", production["tags"])
                        self.assertNotIn("tested", test["tags"])
                        self.assertEqual(mbg.link_tests(nodes, edges), (0, 0, 0, 0))
                        self.assertEqual(edges[0]["description"].count("[direction corrected]"), int(inverted))

    def test_module_test_pairing_uses_the_source_inventory(self) -> None:
        for production_extension in ("mts", "cts"):
            for test_extension in ("mts", "cts", "ts", "js"):
                for directory in ("src", "src/__tests__", "tests"):
                    with self.subTest(production=production_extension, test=test_extension, directory=directory):
                        production = _file_node(f"src/widget.{production_extension}")
                        test = _file_node(f"{directory}/widget.test-d.{test_extension}")
                        nodes = {production["id"]: production, test["id"]: test}
                        edges = []
                        self.assertEqual(mbg.link_tests(nodes, edges), (1, 0, 1, 0))
                        self.assertEqual(len(edges), 1)
                        self.assertEqual(edges[0]["source"], production["id"])
                        self.assertEqual(edges[0]["target"], test["id"])

    def test_basic_pairing_emits_forward_edge(self) -> None:
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 1)
        self.assertEqual(dropped, 0)
        self.assertEqual(tagged, 1)
        self.assertEqual(swapped, 0)
        self.assertEqual(len(edges), 1)
        edge = edges[0]
        self.assertEqual(edge["source"], "file:src/foo.ts")
        self.assertEqual(edge["target"], "file:src/foo.test.ts")
        self.assertEqual(edge["type"], "tested_by")
        self.assertEqual(edge["direction"], "forward")
        self.assertEqual(edge["weight"], 0.5)
        self.assertIn("tested", nodes_by_id["file:src/foo.ts"]["tags"])
        # Test node is not tagged with "tested"
        self.assertNotIn("tested", nodes_by_id["file:src/foo.test.ts"]["tags"])

    def test_scala_sbt_pairing_emits_forward_edge(self) -> None:
        nodes_by_id = {
            "file:src/main/scala/com/foo/Bar.scala": _file_node(
                "src/main/scala/com/foo/Bar.scala",
            ),
            "file:src/test/scala/com/foo/BarSpec.scala": _file_node(
                "src/test/scala/com/foo/BarSpec.scala",
            ),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 1)
        self.assertEqual(dropped, 0)
        self.assertEqual(tagged, 1)
        self.assertEqual(swapped, 0)
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["source"], "file:src/main/scala/com/foo/Bar.scala")
        self.assertEqual(edges[0]["target"], "file:src/test/scala/com/foo/BarSpec.scala")

    def test_scala_multimodule_sbt_pairing_emits_forward_edge(self) -> None:
        nodes_by_id = {
            "file:modules/core/src/main/scala/com/foo/Bar.scala": _file_node(
                "modules/core/src/main/scala/com/foo/Bar.scala",
            ),
            "file:modules/core/src/test/scala/com/foo/BarSpec.scala": _file_node(
                "modules/core/src/test/scala/com/foo/BarSpec.scala",
            ),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 1)
        self.assertEqual(dropped, 0)
        self.assertEqual(tagged, 1)
        self.assertEqual(swapped, 0)
        self.assertEqual(len(edges), 1)
        self.assertEqual(
            edges[0]["source"],
            "file:modules/core/src/main/scala/com/foo/Bar.scala",
        )
        self.assertEqual(
            edges[0]["target"],
            "file:modules/core/src/test/scala/com/foo/BarSpec.scala",
        )

    def test_swift_canonical_llm_edge_is_preserved(self) -> None:
        # Regression for #646: a production → test edge must not be treated
        # as production → production just because the test file is Swift.
        nodes_by_id = {
            "file:Sources/App/App.swift": _file_node("Sources/App/App.swift"),
            "file:Sources/App/AppTests.swift": _file_node(
                "Sources/App/AppTests.swift",
            ),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:Sources/App/App.swift",
                "target": "file:Sources/App/AppTests.swift",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "from LLM",
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 0, 1, 0))
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["source"], "file:Sources/App/App.swift")
        self.assertEqual(edges[0]["target"], "file:Sources/App/AppTests.swift")

    def test_other_missing_language_patterns_preserve_canonical_edges(self) -> None:
        cases = [
            ("src/parser.rs", "tests/parser.rs"),
            ("lib/user.rb", "spec/user_spec.rb"),
            ("src/User.php", "tests/Feature/User.php"),
        ]
        for production_path, test_path in cases:
            with self.subTest(test_path=test_path):
                production_id = f"file:{production_path}"
                test_id = f"file:{test_path}"
                nodes_by_id = {
                    production_id: _file_node(production_path),
                    test_id: _file_node(test_path),
                }
                edges: list[dict[str, Any]] = [
                    {
                        "source": production_id,
                        "target": test_id,
                        "type": "tested_by",
                        "direction": "forward",
                        "weight": 0.5,
                    },
                ]

                result = mbg.link_tests(nodes_by_id, edges)

                self.assertEqual(result, (0, 0, 1, 0))
                self.assertEqual(len(edges), 1)
                self.assertEqual(edges[0]["source"], production_id)
                self.assertEqual(edges[0]["target"], test_id)

    def test_swift_inverted_llm_edge_is_swapped_and_tagged(self) -> None:
        nodes_by_id = {
            "file:Sources/App/App.swift": _file_node("Sources/App/App.swift"),
            "file:Sources/App/AppTests.swift": _file_node(
                "Sources/App/AppTests.swift",
            ),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:Sources/App/AppTests.swift",
                "target": "file:Sources/App/App.swift",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 0, 1, 1))
        self.assertEqual(edges[0]["source"], "file:Sources/App/App.swift")
        self.assertEqual(edges[0]["target"], "file:Sources/App/AppTests.swift")
        self.assertIn("tested", nodes_by_id["file:Sources/App/App.swift"]["tags"])

    def test_no_production_counterpart_no_edge(self) -> None:
        nodes_by_id = {
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 0)
        self.assertEqual(tagged, 0)
        self.assertEqual(swapped, 0)
        self.assertEqual(len(edges), 0)

    def test_inverted_llm_edge_is_swapped_not_stripped(self) -> None:
        # The LLM systematically emits tested_by edges as test → production
        # (it sees the import only when analyzing the test file). The pairing
        # is real evidence; we keep it and flip the direction in place.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.test.ts",
                "target": "file:src/foo.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "from LLM",
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        # No supplement needed (the LLM edge already covers this pair).
        self.assertEqual(added, 0)
        self.assertEqual(swapped, 1)
        self.assertEqual(dropped, 0)
        self.assertEqual(tagged, 1)

        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        edge = tested_by_edges[0]
        self.assertEqual(edge["source"], "file:src/foo.ts")
        self.assertEqual(edge["target"], "file:src/foo.test.ts")
        # Provenance recorded so reviewers can audit the swap.
        self.assertIn("direction corrected", edge["description"].lower())

    def test_canonical_llm_edge_kept_unchanged(self) -> None:
        # An LLM edge already in canonical direction should pass through
        # untouched (no swap, no drop), and Pass 2 must not produce a
        # duplicate.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.ts",
                "target": "file:src/foo.test.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "original",
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, swapped), (0, 0, 0))
        self.assertEqual(tagged, 1)
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["description"], "original")

    def test_type_test_canonical_llm_edges_preserved(self) -> None:
        # Pre-existing tested_by edges pointing to Vitest type-test files
        # (*.test-d.ts, *.spec-d.ts) must be classified as production -> test
        # and kept unchanged, not dropped as prod <-> prod pairs.
        nodes_by_id = {
            "file:src/schema.ts": _file_node("src/schema.ts"),
            "file:src/schema.test-d.ts": _file_node("src/schema.test-d.ts"),
            "file:src/schema.spec-d.ts": _file_node("src/schema.spec-d.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/schema.ts",
                "target": "file:src/schema.test-d.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "type-test",
            },
            {
                "source": "file:src/schema.ts",
                "target": "file:src/schema.spec-d.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
                "description": "spec-d-test",
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, swapped), (0, 0, 0))
        self.assertEqual(tagged, 1)
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 2)
        self.assertIn("tested", nodes_by_id["file:src/schema.ts"]["tags"])
        self.assertNotIn("tested", nodes_by_id["file:src/schema.test-d.ts"]["tags"])
        self.assertNotIn("tested", nodes_by_id["file:src/schema.spec-d.ts"]["tags"])

    def test_type_test_inverted_llm_edge_is_swapped_and_tagged(self) -> None:
        nodes_by_id = {
            "file:src/schema.ts": _file_node("src/schema.ts"),
            "file:src/schema.test-d.ts": _file_node("src/schema.test-d.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/schema.test-d.ts",
                "target": "file:src/schema.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, swapped), (0, 0, 1))
        self.assertEqual(tagged, 1)
        self.assertEqual(edges[0]["source"], "file:src/schema.ts")
        self.assertEqual(edges[0]["target"], "file:src/schema.test-d.ts")

    def test_keeps_rust_edges_to_in_crate_test_modules(self) -> None:
        # #815: these edges were read as production ↔ production and dropped.
        nodes_by_id = {
            "file:src/foo/mod.rs": _file_node("src/foo/mod.rs"),
            "file:src/foo/tests.rs": _file_node("src/foo/tests.rs"),
            "file:src/bar.rs": _file_node("src/bar.rs"),
            "file:src/bar_tests.rs": _file_node("src/bar_tests.rs"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo/mod.rs",
                "target": "file:src/foo/tests.rs",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.8,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(dropped, 0)
        self.assertEqual(swapped, 0)
        self.assertEqual(added, 1)
        self.assertEqual(tagged, 2)
        pairs = sorted((e["source"], e["target"]) for e in edges if e["type"] == "tested_by")
        self.assertEqual(
            pairs,
            [
                ("file:src/bar.rs", "file:src/bar_tests.rs"),
                ("file:src/foo/mod.rs", "file:src/foo/tests.rs"),
            ],
        )

    def test_drops_test_to_test_edge(self) -> None:
        # An LLM edge between two test files has no recoverable meaning.
        nodes_by_id = {
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
            "file:src/bar.test.ts": _file_node("src/bar.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.test.ts",
                "target": "file:src/bar.test.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 0)
        self.assertEqual(swapped, 0)
        self.assertEqual(dropped, 1)
        self.assertEqual(tagged, 0)
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(tested_by_edges, [])

    def test_drops_orphan_endpoint_edge(self) -> None:
        # Endpoint references a node that doesn't exist in nodes_by_id —
        # nothing to canonicalize against, drop it.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.ts",
                "target": "file:src/missing.test.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 1, 0, 0))
        self.assertEqual([e for e in edges if e["type"] == "tested_by"], [])

    def test_dup_keeps_higher_weight_canonical(self) -> None:
        # Two canonical tested_by edges for the same pair, weights 0.3 and
        # 0.9. The heavier one must be kept — mirroring the weight-aware
        # dedup at Step 6 (which never sees the discarded duplicate).
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {"source": "file:src/foo.ts", "target": "file:src/foo.test.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.3},
            {"source": "file:src/foo.ts", "target": "file:src/foo.test.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.9},
        ]
        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)
        self.assertEqual((added, dropped, swapped), (0, 1, 0))
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["weight"], 0.9)

    def test_dup_lighter_inverted_dropped_no_swap_counted(self) -> None:
        # Heavier canonical first, lighter inverted second. The lighter
        # inverted edge is dropped without being swapped — no point
        # canonicalizing an edge that's about to die in the dedup.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {"source": "file:src/foo.ts", "target": "file:src/foo.test.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.9},
            {"source": "file:src/foo.test.ts", "target": "file:src/foo.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.3},
        ]
        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)
        self.assertEqual((added, dropped, swapped), (0, 1, 0))
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["weight"], 0.9)
        # Surviving edge is the original canonical — no audit marker.
        self.assertNotIn(
            "direction corrected",
            (tested_by_edges[0].get("description") or "").lower(),
        )

    def test_dup_replaces_with_heavier_inverted(self) -> None:
        # Lighter canonical first, heavier inverted second. The inverted
        # edge gets swapped AND replaces the kept slot, since it's heavier.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {"source": "file:src/foo.ts", "target": "file:src/foo.test.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.3},
            {"source": "file:src/foo.test.ts", "target": "file:src/foo.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.9},
        ]
        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)
        self.assertEqual(added, 0)
        self.assertEqual(dropped, 1)
        self.assertEqual(swapped, 1)  # surviving edge IS a swap
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        edge = tested_by_edges[0]
        self.assertEqual(edge["source"], "file:src/foo.ts")
        self.assertEqual(edge["target"], "file:src/foo.test.ts")
        self.assertEqual(edge["weight"], 0.9)
        self.assertIn("direction corrected", edge["description"].lower())

    def test_dup_swapped_then_canonical_heavier_clears_swapped_count(self) -> None:
        # Inverted lighter first (swap is applied, swapped_pairs={pair}),
        # then canonical heavier replaces — the surviving edge is canonical
        # so `swapped` must drop back to 0.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {"source": "file:src/foo.test.ts", "target": "file:src/foo.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.3},
            {"source": "file:src/foo.ts", "target": "file:src/foo.test.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.9},
        ]
        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)
        self.assertEqual(added, 0)
        self.assertEqual(dropped, 1)
        self.assertEqual(swapped, 0)  # surviving edge is canonical, not a swap
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["weight"], 0.9)

    def test_dup_two_inverted_keeps_heavier_swapped_once(self) -> None:
        # Both inverted, different weights. The heavier one wins the slot
        # after both get swapped; `swapped` reflects the surviving edge,
        # not the wasted swap on the dropped lighter one.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {"source": "file:src/foo.test.ts", "target": "file:src/foo.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.3},
            {"source": "file:src/foo.test.ts", "target": "file:src/foo.ts",
             "type": "tested_by", "direction": "forward", "weight": 0.9},
        ]
        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)
        self.assertEqual(added, 0)
        self.assertEqual(dropped, 1)
        self.assertEqual(swapped, 1)
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        edge = tested_by_edges[0]
        self.assertEqual(edge["weight"], 0.9)
        self.assertIn("direction corrected", edge["description"].lower())

    def test_drops_duplicate_canonical_edges(self) -> None:
        # Two LLM edges describing the same (production, test) pair — keep
        # one, drop the other.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.ts",
                "target": "file:src/foo.test.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
            {
                "source": "file:src/foo.test.ts",
                "target": "file:src/foo.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 0)
        # First edge was canonical; second was inverted but described the
        # same pair → dropped as a duplicate (not a swap).
        self.assertEqual(dropped, 1)
        self.assertEqual(swapped, 0)
        self.assertEqual(tagged, 1)
        self.assertEqual(len([e for e in edges if e["type"] == "tested_by"]), 1)

    def test_supplement_skips_pair_already_covered_by_llm(self) -> None:
        # If the LLM (after swap) already covers a (production, test) pair
        # that a path-convention candidate would also produce, Pass 2 must
        # not emit a duplicate.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
            "file:src/bar.ts": _file_node("src/bar.ts"),
            "file:src/bar.test.ts": _file_node("src/bar.test.ts"),
        }
        # LLM only emitted (and inverted) the foo pair. The bar pair is
        # covered by Pass 2 (path convention).
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.test.ts",
                "target": "file:src/foo.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(swapped, 1)
        self.assertEqual(added, 1)  # only bar; foo is already covered
        self.assertEqual(dropped, 0)
        self.assertEqual(tagged, 2)
        tested_by_edges = sorted(
            [e for e in edges if e["type"] == "tested_by"],
            key=lambda e: e["source"],
        )
        self.assertEqual(len(tested_by_edges), 2)

    def test_swap_recovers_real_world_one_test_many_production(self) -> None:
        # Real case from microservices-demo: shippingservice_test.go does
        # not have a `shippingservice.go` sibling — it tests `main.go`,
        # `tracker.go`, and `quote.go`. Path convention can't pair these,
        # but the LLM saw the same-package usage and emitted the edges
        # (with wrong direction). Swap should recover them.
        nodes_by_id = {
            "file:src/shippingservice/main.go": _file_node("src/shippingservice/main.go"),
            "file:src/shippingservice/tracker.go": _file_node("src/shippingservice/tracker.go"),
            "file:src/shippingservice/quote.go": _file_node("src/shippingservice/quote.go"),
            "file:src/shippingservice/shippingservice_test.go": _file_node("src/shippingservice/shippingservice_test.go"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/shippingservice/shippingservice_test.go",
                "target": "file:src/shippingservice/main.go",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
            {
                "source": "file:src/shippingservice/shippingservice_test.go",
                "target": "file:src/shippingservice/tracker.go",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(swapped, 2)
        # Pass 2 fallback: the test file with no shippingservice.go sibling
        # produces no path-convention candidate — we rely entirely on swap.
        self.assertEqual(added, 0)
        self.assertEqual(dropped, 0)
        # main.go and tracker.go were tagged; quote.go was not (LLM didn't
        # emit an edge for it, and there's no path-convention pair).
        self.assertEqual(tagged, 2)
        self.assertIn("tested", nodes_by_id["file:src/shippingservice/main.go"]["tags"])
        self.assertIn("tested", nodes_by_id["file:src/shippingservice/tracker.go"]["tags"])
        self.assertNotIn("tested", nodes_by_id["file:src/shippingservice/quote.go"]["tags"])

    def test_python_conftest_tested_by_edges_preserved_and_canonicalized(self) -> None:
        # #816: pytest conftest.py files are test infrastructure. Pass 1 must
        # preserve prod → conftest edges (and swap inverted conftest → prod
        # edges) while dropping test ↔ conftest pairs and avoiding bogus Pass 2
        # filename supplements for conftest.py.
        nodes_by_id = {
            "file:backend/src/pkg/config.py": _file_node("backend/src/pkg/config.py"),
            "file:backend/src/pkg/service.py": _file_node("backend/src/pkg/service.py"),
            "file:backend/tests/integration/conftest.py": _file_node("backend/tests/integration/conftest.py"),
            "file:backend/tests/integration/test_service.py": _file_node("backend/tests/integration/test_service.py"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:backend/src/pkg/config.py",
                "target": "file:backend/tests/integration/conftest.py",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.7,
            },
            {
                "source": "file:backend/tests/integration/conftest.py",
                "target": "file:backend/src/pkg/service.py",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.8,
            },
            {
                "source": "file:backend/tests/integration/test_service.py",
                "target": "file:backend/tests/integration/conftest.py",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 0)
        self.assertEqual(dropped, 1)  # test_service.py → conftest.py is test↔test
        self.assertEqual(swapped, 1)  # conftest.py → service.py swapped to canonical
        self.assertEqual(tagged, 2)
        kept = sorted(
            (e["source"], e["target"]) for e in edges if e["type"] == "tested_by"
        )
        self.assertEqual(
            kept,
            [
                ("file:backend/src/pkg/config.py", "file:backend/tests/integration/conftest.py"),
                ("file:backend/src/pkg/service.py", "file:backend/tests/integration/conftest.py"),
            ],
        )
        self.assertEqual(mbg.production_candidates("backend/tests/integration/conftest.py"), [])

    def test_unrelated_edges_pass_through(self) -> None:
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:src/foo.test.ts",
                "target": "file:src/foo.ts",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.5,
            },
            {
                "source": "file:src/foo.ts",
                "target": "file:src/foo.test.ts",
                "type": "imports",
                "direction": "forward",
                "weight": 0.7,
            },
        ]

        mbg.link_tests(nodes_by_id, edges)

        import_edges = [e for e in edges if e["type"] == "imports"]
        self.assertEqual(len(import_edges), 1)
        self.assertEqual(import_edges[0]["source"], "file:src/foo.ts")
        self.assertEqual(import_edges[0]["target"], "file:src/foo.test.ts")
        self.assertEqual(import_edges[0]["weight"], 0.7)

    def test_direction_always_forward_production_to_test(self) -> None:
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/__tests__/foo.test.ts": _file_node("src/__tests__/foo.test.ts"),
            "file:internal/bar.go": _file_node("internal/bar.go"),
            "file:internal/bar_test.go": _file_node("internal/bar_test.go"),
            "file:src/main/java/com/foo/Bar.java": _file_node("src/main/java/com/foo/Bar.java"),
            "file:src/test/java/com/foo/BarTest.java": _file_node("src/test/java/com/foo/BarTest.java"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 3)
        for edge in edges:
            self.assertEqual(edge["type"], "tested_by")
            self.assertEqual(edge["direction"], "forward")
            # Target must be the test file (basename gives it away)
            self.assertTrue(
                mbg.is_test_path(edge["target"][len("file:"):]),
                f"target {edge['target']} should classify as test",
            )
            self.assertFalse(
                mbg.is_test_path(edge["source"][len("file:"):]),
                f"source {edge['source']} should classify as production",
            )

    def test_idempotent(self) -> None:
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        mbg.link_tests(nodes_by_id, edges)
        # Second invocation must not duplicate edges or tags. The first run
        # added a canonical supplement edge; the second sees it as canonical
        # in Pass 1 and keeps it without flipping or duplicating.
        added2, dropped2, tagged2, swapped2 = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added2, dropped2, swapped2), (0, 0, 0))
        # Tag was already present, so tagged counter for second call is 0.
        self.assertEqual(tagged2, 0)
        tested_by_edges = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        tags = nodes_by_id["file:src/foo.ts"]["tags"]
        self.assertEqual(tags.count("tested"), 1)

    def test_first_matching_candidate_wins(self) -> None:
        # If both src/foo.ts and src/foo.tsx exist, the linker should match
        # exactly one of them (the first candidate). Sibling de-infix yields
        # .ts before .tsx (since the test is named foo.test.ts).
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.tsx": _file_node("src/foo.tsx"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 1)
        self.assertEqual(tagged, 1)
        # Only one of them gets tagged.
        ts_tagged = "tested" in nodes_by_id["file:src/foo.ts"]["tags"]
        tsx_tagged = "tested" in nodes_by_id["file:src/foo.tsx"]["tags"]
        self.assertTrue(ts_tagged != tsx_tagged, "exactly one should be tagged")
        # The .ts file should win (it matches the test-file extension).
        self.assertTrue(ts_tagged)

    def test_does_not_match_test_to_test(self) -> None:
        # If only test files exist, no edges are produced — we never link a
        # test to another test.
        nodes_by_id = {
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
            "file:src/foo.spec.ts": _file_node("src/foo.spec.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 0)
        self.assertEqual(tagged, 0)

    def test_does_not_duplicate_existing_tag(self) -> None:
        # Production node already carries the "tested" tag — linker should
        # not duplicate it.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts", tags=["tested", "core"]),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        mbg.link_tests(nodes_by_id, edges)

        tags = nodes_by_id["file:src/foo.ts"]["tags"]
        self.assertEqual(tags.count("tested"), 1)
        self.assertIn("core", tags)

    def test_empty_input(self) -> None:
        edges: list[dict[str, Any]] = []
        added, dropped, tagged, swapped = mbg.link_tests({}, edges)
        self.assertEqual((added, dropped, tagged, swapped), (0, 0, 0, 0))
        self.assertEqual(edges, [])

    def test_node_without_filepath_falls_back_to_id(self) -> None:
        # A file node with only `id` (no `filePath`) should still pair via
        # the path embedded in the ID.
        prod = {"id": "file:src/foo.ts", "type": "file", "name": "foo.ts", "tags": []}
        test = {
            "id": "file:src/foo.test.ts",
            "type": "file",
            "name": "foo.test.ts",
            "tags": [],
        }
        nodes_by_id = {prod["id"]: prod, test["id"]: test}
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (1, 0, 1, 0))
        self.assertEqual(edges[0]["source"], "file:src/foo.ts")
        self.assertEqual(edges[0]["target"], "file:src/foo.test.ts")
        self.assertIn("tested", prod["tags"])

    def test_malformed_tags_is_replaced_not_crashed(self) -> None:
        # Raw LLM batch JSON can ship `tags` as None, a string, or other
        # non-list values — the TypeScript autoFixGraph normalizer runs
        # downstream of this script. The linker must coerce instead of crash.
        for bad_tags in (None, "tested,foo", "single", 0, {"k": "v"}):
            with self.subTest(bad_tags=bad_tags):
                prod = {
                    "id": "file:src/foo.ts",
                    "type": "file",
                    "name": "foo.ts",
                    "filePath": "src/foo.ts",
                    "tags": bad_tags,
                }
                test = _file_node("src/foo.test.ts")
                nodes_by_id = {prod["id"]: prod, test["id"]: test}
                edges: list[dict[str, Any]] = []

                added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

                self.assertEqual((added, dropped, tagged, swapped), (1, 0, 1, 0))
                self.assertEqual(prod["tags"], ["tested"])


# ── file-level node classification ────────────────────────────────────────

class FileLevelNodeTests(unittest.TestCase):
    """`tested_by` endpoints span every file-level node type, not just `file:`.

    SKILL.md documents nine node types whose IDs carry a project-relative
    path, and its Phase 6 validator treats all nine as file-level. The linker
    used to classify `file:` only, so a `tested_by` edge whose production
    endpoint was a `config:`/`schema:`/... node was discarded as an orphan.
    """

    FILE_LEVEL_TYPES = (
        "file", "config", "document", "service",
        "pipeline", "table", "schema", "resource", "endpoint",
    )

    def test_every_file_level_type_resolves_to_its_path(self) -> None:
        for node_type in self.FILE_LEVEL_TYPES:
            with self.subTest(node_type=node_type):
                node = _whole_file_node(node_type, "docs/app.config.json")
                self.assertEqual(
                    mbg._file_node_path(node), "docs/app.config.json"
                )

    def test_sub_file_and_logical_types_have_no_path(self) -> None:
        for nid in [
            "function:src/app.py:main",
            "class:src/app.py:App",
            "module:billing",
            "concept:event-sourcing",
        ]:
            with self.subTest(nid=nid):
                node = {"id": nid, "type": nid.split(":", 1)[0], "filePath": ""}
                self.assertIsNone(mbg._file_node_path(node))

    def test_id_fallback_when_file_path_missing(self) -> None:
        node = {"id": "config:docs/app.config.json", "type": "config"}
        self.assertEqual(mbg._file_node_path(node), "docs/app.config.json")

    def test_id_fallback_drops_trailing_name_for_table_and_endpoint(self) -> None:
        # `table:`/`endpoint:` IDs are `<prefix>:<path>:<name>` (SKILL.md).
        for nid, expected in [
            ("table:migrations/001_init.sql:users", "migrations/001_init.sql"),
            ("endpoint:src/api/routes.py:GET /users", "src/api/routes.py"),
            ("endpoint:src/routes.ts:/users/:id", "src/routes.ts"),
            ("table:src/schema.ts:namespace:users", "src/schema.ts"),
        ]:
            with self.subTest(nid=nid):
                node = {"id": nid, "type": nid.split(":", 1)[0]}
                self.assertEqual(mbg._file_node_path(node), expected)

    def test_config_production_endpoint_is_kept_and_tagged(self) -> None:
        config = _whole_file_node("config", "docs/app.config.json")
        test = _file_node("tests/test_config.py")
        nodes_by_id = {config["id"]: config, test["id"]: test}
        edges: list[dict[str, Any]] = [{
            "source": config["id"],
            "target": test["id"],
            "type": "tested_by",
            "direction": "forward",
            "weight": 0.5,
        }]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 0, 1, 0))
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["source"], config["id"])
        self.assertEqual(edges[0]["target"], test["id"])
        self.assertIn("tested", config["tags"])

    def test_path_convention_targets_whole_files_in_either_node_order(self) -> None:
        for node_type in ("table", "endpoint", "service", "schema", "resource"):
            for reverse in (False, True):
                with self.subTest(node_type=node_type, reverse=reverse):
                    prod = _file_node("src/routes.ts")
                    test = _file_node("src/routes.test.ts")
                    child = _file_node(
                        "src/routes.ts",
                        id=f"{node_type}:src/routes.ts:/users/:id",
                        type=node_type,
                    )
                    test_child = _file_node(
                        "src/routes.test.ts",
                        id=f"{node_type}:src/routes.test.ts:fixture",
                        type=node_type,
                    )
                    nodes = [prod, child, test, test_child]
                    if reverse:
                        nodes.reverse()
                    edges: list[dict[str, Any]] = []

                    result = mbg.link_tests({n["id"]: n for n in nodes}, edges)

                    self.assertEqual(result, (1, 0, 1, 0))
                    self.assertEqual(edges[0]["source"], prod["id"])
                    self.assertEqual(edges[0]["target"], test["id"])
                    self.assertIn("tested", prod["tags"])
                    self.assertNotIn("tested", child["tags"])

    def test_path_convention_does_not_guess_child_coverage(self) -> None:
        child = _file_node(
            "src/routes.ts", id="endpoint:src/routes.ts:/users/:id", type="endpoint"
        )
        test = _file_node("src/routes.test.ts")
        edges: list[dict[str, Any]] = []

        result = mbg.link_tests({n["id"]: n for n in (child, test)}, edges)

        self.assertEqual(result, (0, 0, 0, 0))
        self.assertEqual(edges, [])
        self.assertNotIn("tested", child["tags"])

    def test_explicit_child_coverage_survives_in_either_direction(self) -> None:
        for node_type in ("table", "endpoint"):
            for inverted in (False, True):
                with self.subTest(node_type=node_type, inverted=inverted):
                    prod = _file_node("src/routes.ts")
                    child = _file_node(
                        "src/routes.ts",
                        id=f"{node_type}:src/routes.ts:/users/:id",
                        type=node_type,
                    )
                    test = _file_node("src/routes.test.ts")
                    source, target = (test, child) if inverted else (child, test)
                    edges = [{
                        "source": source["id"], "target": target["id"],
                        "type": "tested_by", "weight": 0.5,
                    }]

                    result = mbg.link_tests(
                        {n["id"]: n for n in (prod, child, test)}, edges
                    )

                    self.assertEqual(result, (0, 0, 1, int(inverted)))
                    self.assertEqual(edges[0]["source"], child["id"])
                    self.assertEqual(edges[0]["target"], test["id"])
                    self.assertIn("tested", child["tags"])
                    self.assertNotIn("tested", prod["tags"])

    def test_inverted_edge_into_a_config_node_is_swapped_not_dropped(self) -> None:
        config = _whole_file_node("config", "docs/app.config.json")
        test = _file_node("tests/test_config.py")
        nodes_by_id = {config["id"]: config, test["id"]: test}
        edges: list[dict[str, Any]] = [{
            "source": test["id"],
            "target": config["id"],
            "type": "tested_by",
            "direction": "forward",
            "weight": 0.5,
        }]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 0, 1, 1))
        self.assertEqual(edges[0]["source"], config["id"])
        self.assertEqual(edges[0]["target"], test["id"])

    def test_path_convention_supplements_a_config_node(self) -> None:
        config = _whole_file_node("config", "src/app.config.ts")
        test = _file_node("src/app.config.test.ts")
        nodes_by_id = {config["id"]: config, test["id"]: test}
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (1, 0, 1, 0))
        self.assertEqual(edges[0]["source"], config["id"])
        self.assertEqual(edges[0]["target"], test["id"])
        self.assertIn("tested", config["tags"])

    def test_sub_file_production_endpoint_is_still_dropped(self) -> None:
        func = {
            "id": "function:src/app.py:main",
            "type": "function",
            "name": "main",
            "filePath": "src/app.py",
            "summary": "",
            "tags": [],
            "complexity": "simple",
        }
        test = _file_node("tests/test_app.py")
        nodes_by_id = {func["id"]: func, test["id"]: test}
        edges: list[dict[str, Any]] = [{
            "source": func["id"],
            "target": test["id"],
            "type": "tested_by",
            "direction": "forward",
            "weight": 0.5,
        }]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (0, 1, 0, 0))
        self.assertEqual(edges, [])
        self.assertNotIn("tested", func["tags"])


# ── merge_and_normalize integration ───────────────────────────────────────

class MergeIntegrationTests(unittest.TestCase):
    """Verify the linker is wired into merge_and_normalize correctly."""

    def test_swift_canonical_edge_survives_full_merge(self) -> None:
        production_path = "Sources/App/App.swift"
        test_path = "Tests/AppTests/AppTests.swift"
        batch = {
            "nodes": [_file_node(production_path), _file_node(test_path)],
            "edges": [
                {
                    "source": f"file:{production_path}",
                    "target": f"file:{test_path}",
                    "type": "tested_by",
                    "direction": "forward",
                    "weight": 0.5,
                    "description": "LLM-emitted Swift coverage edge",
                },
            ],
        }

        assembled, _report = mbg.merge_and_normalize([batch])

        tested_by_edges = [e for e in assembled["edges"] if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["source"], f"file:{production_path}")
        self.assertEqual(tested_by_edges[0]["target"], f"file:{test_path}")
        production_node = next(
            node for node in assembled["nodes"] if node["id"] == f"file:{production_path}"
        )
        self.assertIn("tested", production_node["tags"])

    def test_linker_runs_during_merge(self) -> None:
        batch = {
            "nodes": [
                {
                    "id": "file:src/foo.ts",
                    "type": "file",
                    "name": "foo.ts",
                    "filePath": "src/foo.ts",
                    "summary": "",
                    "tags": [],
                    "complexity": "simple",
                },
                {
                    "id": "file:src/foo.test.ts",
                    "type": "file",
                    "name": "foo.test.ts",
                    "filePath": "src/foo.test.ts",
                    "summary": "",
                    "tags": [],
                    "complexity": "simple",
                },
            ],
            "edges": [
                # An LLM-emitted (inverted) tested_by edge — should be dropped
                {
                    "source": "file:src/foo.test.ts",
                    "target": "file:src/foo.ts",
                    "type": "tested_by",
                    "direction": "forward",
                    "weight": 0.5,
                },
            ],
        }

        assembled, _report = mbg.merge_and_normalize([batch])

        # Output should have exactly one tested_by edge with canonical direction
        tested_by_edges = [e for e in assembled["edges"] if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by_edges), 1)
        self.assertEqual(tested_by_edges[0]["source"], "file:src/foo.ts")
        self.assertEqual(tested_by_edges[0]["target"], "file:src/foo.test.ts")

        # Production node tagged
        prod_node = next(n for n in assembled["nodes"] if n["id"] == "file:src/foo.ts")
        self.assertIn("tested", prod_node["tags"])

    def test_config_tested_by_survives_the_merge(self) -> None:
        """Repro from the issue: a `config:` production endpoint is kept."""
        batch = {
            "nodes": [
                _whole_file_node("config", "docs/app.config.json", tags=["config"]),
                _file_node("src/app.py", tags=["code"]),
                _file_node("tests/test_config.py", tags=["test"]),
                _file_node("tests/test_app.py", tags=["test"]),
            ],
            "edges": [
                {
                    "source": "config:docs/app.config.json",
                    "target": "file:tests/test_config.py",
                    "type": "tested_by",
                    "direction": "forward",
                    "weight": 0.5,
                },
                {
                    "source": "file:src/app.py",
                    "target": "file:tests/test_app.py",
                    "type": "tested_by",
                    "direction": "forward",
                    "weight": 0.5,
                },
            ],
        }

        assembled, _report = mbg.merge_and_normalize([batch])

        pairs = sorted(
            (e["source"], e["target"])
            for e in assembled["edges"]
            if e["type"] == "tested_by"
        )
        self.assertEqual(pairs, [
            ("config:docs/app.config.json", "file:tests/test_config.py"),
            ("file:src/app.py", "file:tests/test_app.py"),
        ])
        config_node = next(
            n for n in assembled["nodes"] if n["id"] == "config:docs/app.config.json"
        )
        self.assertIn("tested", config_node["tags"])


class NormalizeDirectionTests(unittest.TestCase):
    """`direction` canonicalization mirrors the dashboard schema validator."""

    def test_missing_defaults_to_forward(self) -> None:
        self.assertEqual(mbg.normalize_direction(None), "forward")
        self.assertEqual(mbg.normalize_direction(""), "forward")

    def test_valid_values_pass_through(self) -> None:
        for value in ("forward", "backward", "bidirectional"):
            with self.subTest(value=value):
                self.assertEqual(mbg.normalize_direction(value), value)

    def test_case_is_normalized(self) -> None:
        self.assertEqual(mbg.normalize_direction("Forward"), "forward")
        self.assertEqual(mbg.normalize_direction("BIDIRECTIONAL"), "bidirectional")

    def test_aliases_are_mapped(self) -> None:
        for alias, canonical in {
            "to": "forward", "outbound": "forward",
            "from": "backward", "inbound": "backward",
            "both": "bidirectional", "mutual": "bidirectional",
        }.items():
            for value in (alias, alias.upper()):
                with self.subTest(value=value):
                    self.assertEqual(mbg.normalize_direction(value), canonical)

    def test_unknown_nonempty_strings_stop_merge(self) -> None:
        for value in ("sideways", " ", "unknown"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "Invalid edge direction"):
                mbg.normalize_direction(value)

    def test_non_string_values_default_to_forward(self) -> None:
        for value in (42, True, [], {}):
            with self.subTest(value=value):
                self.assertEqual(mbg.normalize_direction(value), "forward")


class MergeEdgeDirectionTests(unittest.TestCase):
    """End-to-end: merge_and_normalize persists a canonical `direction`."""

    def _two_node_batch(self, edge: dict[str, Any]) -> dict[str, Any]:
        return {
            "nodes": [_file_node("src/a.ts"), _file_node("src/b.ts")],
            "edges": [edge],
        }

    def test_missing_direction_is_persisted_as_forward(self) -> None:
        # Reproduces issue #140: edges without a `direction` field still
        # reach the final graph and trigger dashboard auto-corrections.
        batch = self._two_node_batch({
            "source": "file:src/a.ts",
            "target": "file:src/b.ts",
            "type": "depends_on",
            "weight": 0.5,
        })

        assembled, _report = mbg.merge_and_normalize([batch])

        edges = [e for e in assembled["edges"] if e["type"] == "depends_on"]
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["direction"], "forward")

    def test_alias_is_canonicalized_before_dedup(self) -> None:
        # `"both"` and `"bidirectional"` describe the same relationship; without
        # canonicalization they get separate dedup keys and leak duplicates.
        batch = {
            "nodes": [_file_node("src/a.ts"), _file_node("src/b.ts")],
            "edges": [
                {"source": "file:src/a.ts", "target": "file:src/b.ts",
                 "type": "depends_on", "direction": "both", "weight": 0.3},
                {"source": "file:src/a.ts", "target": "file:src/b.ts",
                 "type": "depends_on", "direction": "bidirectional", "weight": 0.9},
            ],
        }

        assembled, _report = mbg.merge_and_normalize([batch])

        edges = [e for e in assembled["edges"] if e["type"] == "depends_on"]
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["direction"], "bidirectional")
        self.assertEqual(edges[0]["weight"], 0.9)

    def test_backward_aliases_deduplicate_after_prefix_resolution(self) -> None:
        edges = [
            {"source": "file:src/a.ts", "target": "file:src/b.ts", "type": "depends_on", "direction": "forward", "weight": 0.4},
            {"source": "config:src/a.ts", "target": "file:src/b.ts", "type": "depends_on", "direction": "from", "weight": 0.9, "description": "strong backward"},
            {"source": "file:src/a.ts", "target": "document:src/b.ts", "type": "depends_on", "direction": "INBOUND", "weight": 0.3},
            {"source": "file:src/a.ts", "target": "file:src/b.ts", "type": "depends_on", "direction": "backward", "weight": 0.7},
        ]
        batch = self._two_node_batch(edges[0])
        batch["edges"] = edges
        assembled, _ = mbg.merge_and_normalize([batch])
        self.assertEqual(len(assembled["edges"]), 2)
        backward = next(edge for edge in assembled["edges"] if edge["direction"] == "backward")
        self.assertEqual(backward["source"], "file:src/a.ts")
        self.assertEqual(backward["target"], "file:src/b.ts")
        self.assertEqual(backward["weight"], 0.9)
        self.assertEqual(backward["description"], "strong backward")

    def test_cli_preserves_three_canonical_directions_between_the_same_nodes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ua-batch-directions-") as directory:
            root = Path(directory)
            intermediate = root / ".ua" / "intermediate"
            intermediate.mkdir(parents=True)
            edges = [
                {"source": "file:src/a.ts", "target": "file:src/b.ts",
                 "type": "depends_on", "direction": direction, "weight": 0.7}
                for direction in ("forward", "backward", "bidirectional")
            ]
            batch = self._two_node_batch(edges[0])
            batch["edges"] = edges
            (intermediate / "batch-1.json").write_text(json.dumps(batch), encoding="utf-8")
            record_expected_batch(intermediate, "batch-1.json", batch["nodes"])
            result = subprocess.run([sys.executable, str(_MODULE_PATH), str(root)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            assembled = json.loads((intermediate / "assembled-graph.json").read_text(encoding="utf-8"))
            self.assertEqual(assembled["edges"], edges)

    def test_invalid_directions_fail_before_dangling_or_test_edges_are_removed(self) -> None:
        for edge_type in ("depends_on", "tested_by"):
            batch = self._two_node_batch({
                "source": "file:src/a.ts", "target": "file:missing.ts",
                "type": edge_type, "direction": "sideways",
            })
            with self.subTest(edge_type=edge_type), self.assertRaisesRegex(ValueError, "Invalid edge direction"):
                mbg.merge_and_normalize([batch])

    def test_cli_rejects_invalid_direction_without_overwriting_outputs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ua-batch-direction-") as directory:
            root = Path(directory)
            intermediate = root / ".ua" / "intermediate"
            intermediate.mkdir(parents=True)
            published = root / ".ua" / "knowledge-graph.json"
            assembled_path = intermediate / "assembled-graph.json"
            original = json.dumps({"nodes": [_file_node("old.ts")], "edges": []}).encode()
            for path in (published, assembled_path):
                path.write_bytes(original)
            batch = self._two_node_batch({
                "source": "file:src/a.ts", "target": "file:src/b.ts",
                "type": "depends_on", "direction": "sideways",
            })
            (intermediate / "batch-1.json").write_text(json.dumps(batch), encoding="utf-8")
            record_expected_batch(intermediate, "batch-1.json", batch["nodes"])
            result = subprocess.run([sys.executable, str(_MODULE_PATH), str(root)], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Invalid edge direction", result.stderr)
            for path in (published, assembled_path):
                self.assertEqual(path.read_bytes(), original)


# ── Multi-part batch handling ─────────────────────────────────────────────


class TestMultiPart(unittest.TestCase):
    """End-to-end tests for batch-<i>-part-<k>.json input handling.

    These tests invoke merge-batch-graphs.py as a subprocess in a temp
    directory so we exercise the full path: glob → load → merge → write.
    """

    def setUp(self) -> None:
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="ua-mbg-"))
        self.intermediate = self.tmp / ".understand-anything" / "intermediate"
        self.intermediate.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_batch(self, name: str, nodes: list, edges: list) -> None:
        import json as _j
        (self.intermediate / name).write_text(
            _j.dumps({"nodes": nodes, "edges": edges}),
            encoding="utf-8",
        )
        record_expected_batch(self.intermediate, name, nodes)

    def _run_merge(self) -> tuple[int, str, dict]:
        import subprocess
        import json as _j
        result = subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        )
        out_path = self.intermediate / "assembled-graph.json"
        assembled = _j.loads(out_path.read_text(encoding="utf-8")) if out_path.exists() else {}
        return result.returncode, result.stderr, assembled

    def test_two_parts_of_one_logical_batch_merge(self) -> None:
        self._write_batch("batch-1-part-1.json",
            [_file_node("src/a.ts")],
            [{"source": "file:src/a.ts", "target": "file:src/b.ts",
              "type": "imports", "direction": "forward", "weight": 0.7}])
        self._write_batch("batch-1-part-2.json",
            [_file_node("src/b.ts")],
            [])
        rc, _stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertEqual(node_ids, {"file:src/a.ts", "file:src/b.ts"})
        # Cross-part edge survived
        edge_keys = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn(
            ("file:src/a.ts", "file:src/b.ts", "imports"), edge_keys)

    def test_three_parts_of_one_logical_batch_merge(self) -> None:
        for k, path in enumerate(["src/a.ts", "src/b.ts", "src/c.ts"], start=1):
            self._write_batch(f"batch-1-part-{k}.json",
                [_file_node(path)], [])
        rc, _stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertEqual(node_ids,
            {"file:src/a.ts", "file:src/b.ts", "file:src/c.ts"})

    def test_malformed_part_stops_merge(self) -> None:
        (self.intermediate / "batch-1-part-1.json").write_text(
            "{ this is not valid json", encoding="utf-8")
        self._write_batch("batch-1-part-2.json",
            [_file_node("src/b.ts")], [])
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("SyntaxError", stderr)
        self.assertEqual(assembled, {})

    def test_mixed_single_and_multi_part(self) -> None:
        self._write_batch("batch-1.json",
            [_file_node("src/single.ts")], [])
        self._write_batch("batch-2-part-1.json",
            [_file_node("src/multi-a.ts")], [])
        self._write_batch("batch-2-part-2.json",
            [_file_node("src/multi-b.ts")], [])
        self._write_batch("batch-3.json",
            [_file_node("src/another-single.ts")], [])
        rc, _stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertEqual(node_ids, {
            "file:src/single.ts", "file:src/multi-a.ts",
            "file:src/multi-b.ts", "file:src/another-single.ts",
        })

    def test_missing_part_stops_merge(self) -> None:
        # parts {2, 3} present, part-1 missing
        self._write_batch("batch-1-part-2.json",
            [_file_node("src/b.ts")], [])
        self._write_batch("batch-1-part-3.json",
            [_file_node("src/c.ts")], [])
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("missing [batch-1-part-1.json]", stderr)
        self.assertEqual(assembled, {})

    def test_stderr_report_format(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2-part-1.json", [_file_node("src/b.ts")], [])
        self._write_batch("batch-2-part-2.json", [_file_node("src/c.ts")], [])
        rc, stderr, _assembled = self._run_merge()
        self.assertEqual(rc, 0)
        # 3 files on disk, 2 logical batches, 1 multi-part
        self.assertIn(
            "Found 3 batch files (2 logical batches, 1 multi-part)", stderr)


# ── Unrecognized batch filename handling ───────────────────────────────────


class TestIncrementalBatchExisting(unittest.TestCase):
    """The documented incremental baseline file must be merged, not dropped."""

    def setUp(self) -> None:
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="ua-mbg-existing-"))
        self.intermediate = self.tmp / ".understand-anything" / "intermediate"
        self.intermediate.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_batch(self, name: str, nodes: list, edges: list) -> None:
        import json as _j
        (self.intermediate / name).write_text(
            _j.dumps({"nodes": nodes, "edges": edges}),
            encoding="utf-8",
        )
        record_expected_batch(self.intermediate, name, nodes)

    def _run_merge(self) -> tuple[int, str, dict]:
        import subprocess
        import json as _j
        result = subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        )
        out_path = self.intermediate / "assembled-graph.json"
        assembled = _j.loads(out_path.read_text(encoding="utf-8")) if out_path.exists() else {}
        return result.returncode, result.stderr, assembled

    def test_full_analysis_rejects_an_incremental_baseline(self) -> None:
        self._write_batch("batch-existing.json", [
            _file_node("src/unchanged.ts"),
            _file_node("src/shared.ts", summary="old baseline summary"),
        ], [])
        self._write_batch("batch-1.json", [
            _file_node("src/new.ts"),
            _file_node("src/shared.ts", summary="fresh summary"),
        ], [
            {
                "source": "file:src/new.ts",
                "target": "file:src/shared.ts",
                "type": "imports",
                "direction": "forward",
                "weight": 0.7,
            }
        ])

        rc, stderr, assembled = self._run_merge()

        self.assertNotEqual(rc, 0)
        self.assertIn("Unexpected batch output: batch-existing.json", stderr)
        self.assertEqual(assembled, {})


class TestUnrecognizedBatchFilename(unittest.TestCase):
    """未识别的 batch 文件必须阻止全量合并。"""

    def setUp(self) -> None:
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="ua-mbg-unrec-"))
        self.intermediate = self.tmp / ".understand-anything" / "intermediate"
        self.intermediate.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_batch(self, name: str, nodes: list, edges: list) -> None:
        import json as _j
        (self.intermediate / name).write_text(
            _j.dumps({"nodes": nodes, "edges": edges}),
            encoding="utf-8",
        )
        record_expected_batch(self.intermediate, name, nodes)

    def _run_merge(self) -> tuple[int, str, dict]:
        import subprocess
        import json as _j
        result = subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        )
        out_path = self.intermediate / "assembled-graph.json"
        assembled = _j.loads(out_path.read_text(encoding="utf-8")) if out_path.exists() else {}
        return result.returncode, result.stderr, assembled

    def test_fused_filename_hard_fails_without_writing_graph(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [_file_node("src/b.ts")], [])
        self._write_batch(
            "batch-fused-3-5.json",
            [_file_node("src/c.ts"), _file_node("src/d.ts"), _file_node("src/e.ts")],
            [],
        )
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("Unexpected batch output", stderr)
        self.assertIn("batch-fused-3-5.json", stderr)
        self.assertEqual(assembled, {})
        self.assertFalse((self.intermediate / "assembled-graph.json").exists())

    def test_fused_filename_identifies_the_invalid_output(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch(
            "batch-fused-2-4.json", [_file_node("src/x.ts")], [],
        )
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("Unexpected batch output: batch-fused-2-4.json", stderr)
        self.assertEqual(assembled, {})

    def test_recognized_batches_alone_still_merge(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [_file_node("src/b.ts")], [])
        rc, _stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertEqual(node_ids, {"file:src/a.ts", "file:src/b.ts"})

    def test_range_filename_also_hard_fails(self) -> None:
        # A bare range like `batch-8-13.json` is just as broken as
        # `batch-fused-8-13.json` — both must hard-fail. The regex
        # `batch-(\d+)(?:-part-(\d+))?\.json` requires the literal
        # `-part-` separator before a second number.
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch(
            "batch-8-13.json",
            [_file_node("src/x.ts"), _file_node("src/y.ts")],
            [],
        )
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("Unexpected batch output", stderr)
        self.assertIn("batch-8-13.json", stderr)
        self.assertEqual(assembled, {})
        self.assertFalse((self.intermediate / "assembled-graph.json").exists())

    def test_full_analysis_rejects_empty_unrecognized_filename(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-fused-empty.json", [], [])
        rc, stderr, assembled = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("Unexpected batch output", stderr)
        self.assertIn("batch-fused-empty.json", stderr)
        self.assertEqual(assembled, {})


class TestIncrementalUnrecognizedBatch(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory(prefix="ua-unrecognized-incremental-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.intermediate = self.root / ".ua" / "intermediate"
        self.intermediate.mkdir(parents=True)
        (self.root / "a.ts").write_text("export const value = 1;\n", encoding="utf-8")
        subprocess.run(["git", "init", "-q", str(self.root)], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(self.root), "add", "a.ts"], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], check=True, capture_output=True)
        commit = subprocess.check_output(["git", "-C", str(self.root), "rev-parse", "HEAD"], text=True).strip()
        plan = {"action": "PARTIAL_UPDATE", "baseCommit": commit, "headCommit": commit, "filesToReanalyze": ["a.ts"]}
        (self.intermediate / "incremental-plan.json").write_text(json.dumps(plan), encoding="utf-8")
        baseline = {"version": 1, "baseCommit": commit, "headCommit": commit, "files": [{"filePath": "a.ts", "nodes": [_file_node("a.ts")], "edges": []}]}
        (self.intermediate / "incremental-symbol-baseline.json").write_text(json.dumps(baseline), encoding="utf-8")
        batch = {"nodes": [_file_node("a.ts")], "edges": []}
        (self.intermediate / "batch-1.json").write_text(json.dumps(batch), encoding="utf-8")
        record_expected_batch(self.intermediate, "batch-1.json", batch["nodes"])
        self.protected = [
            self.root / ".ua" / "knowledge-graph.json",
            self.root / ".ua" / "meta.json",
            self.intermediate / "assembled-graph.json",
            self.intermediate / "incremental-edge-candidates.json",
        ]
        self.original = json.dumps({"previous": True, "nodes": [], "edges": []}).encode()
        for path in self.protected:
            path.write_bytes(self.original)

    def _run(self):
        return subprocess.run([sys.executable, str(_MODULE_PATH), str(self.root)], capture_output=True, text=True)

    def _assert_rejected(self, raw: bytes, name: str = "batch-fused-2-3.json") -> None:
        path = self.intermediate / name
        path.write_bytes(raw)
        result = self._run()
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertEqual(path.read_bytes(), raw)
        for protected in self.protected:
            self.assertEqual(protected.read_bytes(), self.original, str(protected))
        path.unlink()

    def test_rejects_nonempty_nodes_and_edges(self) -> None:
        for data in (
            {"nodes": [_file_node("lost.ts")], "edges": []},
            {"nodes": [], "edges": [{"source": "file:a.ts", "target": "file:lost.ts", "type": "imports"}]},
        ):
            with self.subTest(data=data):
                self._assert_rejected(json.dumps(data).encode())

    def test_rejects_unprovable_empty_payloads(self) -> None:
        for raw in (
            b"", b" \n", b"{", b"\xff", b"null", b"[]", b"{}",
            b'{"nodes":[],"edges":null}', b'{"nodes":false,"edges":[]}',
            b'{"nodes":0,"edges":[]}', b'{"nodes":[],"edges":{}}',
            b'{"nodes":[],"edges":[],"graph":{"nodes":[{"id":"lost"}]}}',
        ):
            with self.subTest(raw=raw):
                self._assert_rejected(raw)

    def test_rejects_all_noncanonical_output_shapes(self) -> None:
        raw = json.dumps({"nodes": [_file_node("lost.ts")], "edges": []}).encode()
        for name in (
            "batch-8-13.json", "batch-1.json.extra.json", "batch--1.json",
            "batch-one.json", "batch-fused.complete.json",
            "batches-2.json",
        ):
            with self.subTest(name=name):
                self._assert_rejected(raw, name)

    def test_existing_incremental_numeric_indices_still_merge(self) -> None:
        original = self.intermediate / "batch-1.json"
        raw = original.read_bytes()
        original.unlink()
        for name in ("batch-0.json", "batch-01.json", "batch-1-part-0.json"):
            with self.subTest(name=name):
                path = self.intermediate / name
                path.write_bytes(raw)
                result = self._run()
                self.assertEqual(result.returncode, 0, result.stderr)
                assembled = json.loads((self.intermediate / "assembled-graph.json").read_text(encoding="utf-8"))
                self.assertEqual([node["id"] for node in assembled["nodes"]], ["file:a.ts"])
                path.unlink()

    def test_unreadable_output_stops_merge(self) -> None:
        path = self.intermediate / "batch-fused.json"
        path.mkdir()
        result = self._run()
        self.assertNotEqual(result.returncode, 0, result.stderr)
        for protected in self.protected:
            self.assertEqual(protected.read_bytes(), self.original)

    def test_explicit_empty_stub_allows_incremental_merge(self) -> None:
        (self.intermediate / "batch-fused-empty.json").write_text('{"nodes": [], "edges": []}', encoding="utf-8")
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("dropped 1 empty batch file(s)", result.stderr)
        assembled = json.loads((self.intermediate / "assembled-graph.json").read_text(encoding="utf-8"))
        self.assertEqual([node["id"] for node in assembled["nodes"]], ["file:a.ts"])
        self.assertEqual(self.protected[0].read_bytes(), self.original)
        self.assertEqual(self.protected[1].read_bytes(), self.original)

    def test_full_analysis_preserves_published_and_staged_files_on_invalid_output(self) -> None:
        (self.intermediate / "incremental-plan.json").unlink()
        for name in ("batch-fused.json", "batches-fused.json"):
            with self.subTest(name=name):
                self._assert_rejected(b'{"nodes":[],"edges":[]}', name)


class TestEmptyBatchGuard(unittest.TestCase):
    """每个 batch 必须覆盖其分配的文件。"""

    def setUp(self) -> None:
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="ua-mbg-empty-"))
        self.intermediate = self.tmp / ".understand-anything" / "intermediate"
        self.intermediate.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_batch(self, name: str, nodes: list, edges: list) -> None:
        import json as _j
        (self.intermediate / name).write_text(
            _j.dumps({"nodes": nodes, "edges": edges}),
            encoding="utf-8",
        )
        record_expected_batch(self.intermediate, name, nodes)

    def _run_merge(self) -> tuple[int, str]:
        import subprocess
        result = subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        )
        return result.returncode, result.stderr

    def test_empty_batch_stops_merge(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [], [])
        rc, stderr = self._run_merge()
        self.assertNotEqual(rc, 0)
        self.assertIn("batch 2: no files assigned", stderr)

    def test_no_warning_when_all_batches_contribute(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        rc, stderr = self._run_merge()
        self.assertEqual(rc, 0)
        self.assertNotIn("contributed 0 nodes and 0 edges", stderr)


class TestUaDirResolution(unittest.TestCase):
    """The merge script reads/writes under the resolved data dir: `.ua/` for
    fresh projects, legacy `.understand-anything/` when that dir already exists
    (no migration). Exercised end-to-end via subprocess.
    """

    def setUp(self) -> None:
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="ua-mbg-uadir-"))

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_batch(self, dir_name: str, name: str, nodes: list) -> Path:
        import json as _j
        inter = self.tmp / dir_name / "intermediate"
        inter.mkdir(parents=True, exist_ok=True)
        (inter / name).write_text(_j.dumps({"nodes": nodes, "edges": []}), encoding="utf-8")
        record_expected_batch(inter, name, nodes)
        return inter

    def _run(self) -> int:
        import subprocess
        return subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        ).returncode

    def test_fresh_project_uses_dot_ua(self) -> None:
        self._write_batch(".ua", "batch-1.json", [_file_node("src/a.ts")])
        rc = self._run()
        self.assertEqual(rc, 0)
        self.assertTrue((self.tmp / ".ua" / "intermediate" / "assembled-graph.json").is_file())
        # Legacy dir must not be created for a fresh project.
        self.assertFalse((self.tmp / ".understand-anything").exists())

    def test_legacy_project_keeps_understand_anything(self) -> None:
        self._write_batch(".understand-anything", "batch-1.json", [_file_node("src/a.ts")])
        rc = self._run()
        self.assertEqual(rc, 0)
        self.assertTrue(
            (self.tmp / ".understand-anything" / "intermediate" / "assembled-graph.json").is_file()
        )
        self.assertFalse((self.tmp / ".ua").exists())

    def test_legacy_dir_wins_when_both_present(self) -> None:
        self._write_batch(".understand-anything", "batch-1.json", [_file_node("src/a.ts")])
        # A stray empty .ua/ must not divert the merge away from the legacy dir.
        (self.tmp / ".ua" / "intermediate").mkdir(parents=True, exist_ok=True)
        rc = self._run()
        self.assertEqual(rc, 0)
        self.assertTrue(
            (self.tmp / ".understand-anything" / "intermediate" / "assembled-graph.json").is_file()
        )
        self.assertFalse((self.tmp / ".ua" / "intermediate" / "assembled-graph.json").exists())



class PrefixResolutionTests(unittest.TestCase):
    """Cross-batch endpoints whose node-type prefix was guessed wrong.

    A file-analyzer that emits an edge into another batch has to guess the
    target's node-type prefix; `neighborMap` only resolves code imports, so
    doc->pipeline and config->code references have no ground truth. Without
    resolution those edges are dropped silently.
    """

    @staticmethod
    def _node(node_id: str, node_type: str, path: str) -> dict[str, Any]:
        return {
            "id": node_id,
            "type": node_type,
            "name": path.rsplit("/", 1)[-1],
            "filePath": path,
            "summary": "",
            "tags": [],
            "complexity": "simple",
        }

    def _merge(self, edges: list[dict[str, Any]]):
        owner = {
            "nodes": [
                self._node("pipeline:wf/a.md", "pipeline", "wf/a.md"),
                self._node("file:src/x.ts", "file", "src/x.ts"),
                self._node("file:amb/y.ts", "file", "amb/y.ts"),
                self._node("config:amb/y.ts", "config", "amb/y.ts"),
            ],
            "edges": [],
        }
        citer = {
            "nodes": [self._node("document:docs/d.md", "document", "docs/d.md")],
            "edges": edges,
        }
        return mbg.merge_and_normalize([owner, citer])

    @staticmethod
    def _edge(target: str, etype: str = "documents") -> dict[str, Any]:
        return {
            "source": "document:docs/d.md",
            "target": target,
            "type": etype,
            "direction": "forward",
            "weight": 0.5,
        }

    def test_document_prefix_resolves_to_pipeline(self) -> None:
        assembled, _ = self._merge([self._edge("document:wf/a.md")])
        targets = [e["target"] for e in assembled["edges"]]
        self.assertIn("pipeline:wf/a.md", targets)

    def test_config_prefix_resolves_to_file(self) -> None:
        assembled, _ = self._merge([self._edge("config:src/x.ts", "related")])
        targets = [e["target"] for e in assembled["edges"]]
        self.assertIn("file:src/x.ts", targets)

    def test_missing_target_still_dropped(self) -> None:
        assembled, report = self._merge([self._edge("document:ghost/nope.md")])
        self.assertEqual(assembled["edges"], [])
        self.assertIn("ghost/nope.md", "\n".join(report))

    def test_ambiguous_body_still_dropped(self) -> None:
        """Two nodes share the body `amb/y.ts` — resolution must not guess."""
        assembled, report = self._merge([self._edge("document:amb/y.ts", "related")])
        self.assertEqual(assembled["edges"], [])
        self.assertIn("amb/y.ts", "\n".join(report))

    def test_resolution_reported_as_a_fix(self) -> None:
        _assembled, report = self._merge(
            [self._edge("document:wf/a.md"), self._edge("config:src/x.ts", "related")]
        )
        self.assertIn(
            "edge endpoints resolved to correct node-type prefix", "\n".join(report)
        )

    def test_already_valid_endpoints_untouched(self) -> None:
        """Edges that resolve today must take an unchanged path."""
        assembled, _ = self._merge([self._edge("pipeline:wf/a.md")])
        self.assertEqual(len(assembled["edges"]), 1)
        self.assertEqual(assembled["edges"][0]["target"], "pipeline:wf/a.md")

    def test_symbol_and_semantic_prefixes_are_not_interchangeable(self) -> None:
        for target in (
            "function:src/x.ts", "class:src/x.ts",
            "domain:src/x.ts", "concept:src/x.ts", "src/x.ts",
        ):
            with self.subTest(target=target):
                assembled, _ = self._merge([self._edge(target, "related")])
                self.assertEqual(assembled["edges"], [])

    def test_sql_and_api_whole_file_prefixes_resolve(self) -> None:
        for node_type, path in (("table", "db/schema.sql"), ("endpoint", "api/openapi.yaml")):
            with self.subTest(node_type=node_type):
                assembled, _ = mbg.merge_and_normalize([{
                    "nodes": [_whole_file_node("document", "docs/d.md"), _whole_file_node(node_type, path)],
                    "edges": [self._edge(f"file:{path}")],
                }])
                self.assertEqual(assembled["edges"], [self._edge(f"{node_type}:{path}")])

    def test_sql_and_api_child_identities_are_not_whole_file_candidates(self) -> None:
        for node_type, path, name in (("table", "db/schema.sql", "users"), ("endpoint", "api/openapi.yaml", "listUsers")):
            with self.subTest(node_type=node_type):
                child = self._node(f"{node_type}:{path}:{name}", node_type, path)
                assembled, _ = mbg.merge_and_normalize([{
                    "nodes": [_whole_file_node("document", "docs/d.md"), child],
                    "edges": [self._edge(f"file:{path}:{name}")],
                }])
                self.assertEqual(assembled["edges"], [])

    def test_candidates_require_whole_file_identity_and_matching_path(self) -> None:
        for candidate in (
            self._node("function:src/x.ts", "function", "src/x.ts"),
            self._node("pipeline:src/x.ts", "pipeline", "different.ts"),
            self._node("pipeline:src/x.ts", "pipeline", ""),
            self._node("pipeline:src/x.ts", "concept", "src/x.ts"),
        ):
            with self.subTest(candidate=candidate):
                source = self._node("document:docs/d.md", "document", "docs/d.md")
                assembled, _ = mbg.merge_and_normalize([{
                    "nodes": [source, candidate],
                    "edges": [self._edge("config:src/x.ts")],
                }])
                self.assertEqual(assembled["edges"], [])

    def test_resolved_edges_deduplicate_by_weight_and_keep_directions(self) -> None:
        edges = [
            self._edge("pipeline:wf/a.md"),
            {**self._edge("document:wf/a.md"), "weight": 0.9, "description": "stronger"},
            {**self._edge("config:wf/a.md"), "direction": "both", "weight": 0.3},
        ]
        assembled, _ = self._merge(edges)
        self.assertEqual(len(assembled["edges"]), 2)
        by_direction = {edge["direction"]: edge for edge in assembled["edges"]}
        self.assertEqual(by_direction["forward"]["weight"], 0.9)
        self.assertEqual(by_direction["forward"]["description"], "stronger")
        self.assertEqual(by_direction["bidirectional"]["weight"], 0.3)
        self.assertTrue(all(edge["target"] == "pipeline:wf/a.md" for edge in assembled["edges"]))

    def test_resolves_both_endpoints_before_test_linking(self) -> None:
        assembled, _ = mbg.merge_and_normalize([{
            "nodes": [_file_node("src/a.ts"), _file_node("tests/unrelated.test.ts")],
            "edges": [{
                "source": "config:tests/unrelated.test.ts", "target": "document:src/a.ts",
                "type": "tested_by", "weight": 0.8,
            }],
        }])
        self.assertEqual(len(assembled["edges"]), 1)
        edge = assembled["edges"][0]
        self.assertEqual((edge["source"], edge["target"]), ("file:src/a.ts", "file:tests/unrelated.test.ts"))
        self.assertEqual(edge["weight"], 0.8)

    def test_preserves_partly_resolved_current_evidence_only(self) -> None:
        baseline = self._edge("function:src/x.ts:old", "calls")
        current = {**self._edge("function:src/x.ts:missing", "calls"), "source": "config:docs/d.md"}
        candidates = []
        assembled, _ = mbg.merge_and_normalize([
            {"nodes": [_whole_file_node("document", "docs/d.md")], "edges": [baseline]},
            {"nodes": [], "edges": [current]},
        ], current_edge_ids={id(current)}, dangling_candidates=candidates)
        self.assertEqual(assembled["edges"], [])
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["source"], "document:docs/d.md")
        self.assertEqual(candidates[0]["target"], "function:src/x.ts:missing")

    def test_cli_preserves_resolved_relations_in_full_and_incremental_modes(self) -> None:
        for incremental, owner_type, owner_path in (
            (False, "pipeline", "wf/a.md"), (True, "pipeline", "wf/a.md"),
            (False, "table", "db/schema.sql"), (False, "endpoint", "api/openapi.yaml"),
        ):
            with self.subTest(incremental=incremental, owner_type=owner_type), tempfile.TemporaryDirectory(prefix="ua-prefix-cli-") as directory:
                root = Path(directory)
                intermediate = root / ".ua" / "intermediate"
                intermediate.mkdir(parents=True)
                owner_name = "batch-existing.json" if incremental else "batch-1.json"
                owner = {"nodes": [_whole_file_node(owner_type, owner_path)], "edges": []}
                current = {"nodes": [_whole_file_node("document", "docs/d.md")], "edges": [self._edge(f"file:{owner_path}")]}
                for name, batch in ((owner_name, owner), ("batch-2.json", current)):
                    (intermediate / name).write_text(json.dumps(batch), encoding="utf-8")
                    record_expected_batch(intermediate, name, batch["nodes"])
                if incremental:
                    source = root / "docs" / "d.md"
                    source.parent.mkdir()
                    source.write_text("# Documentation\n", encoding="utf-8")
                    subprocess.run(["git", "init", "-q", str(root)], check=True, capture_output=True)
                    subprocess.run(["git", "-C", str(root), "add", "docs/d.md"], check=True, capture_output=True)
                    subprocess.run(["git", "-C", str(root), "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], check=True, capture_output=True)
                    commit = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
                    plan = {"action": "PARTIAL_UPDATE", "baseCommit": commit, "headCommit": commit, "filesToReanalyze": ["docs/d.md"]}
                    (intermediate / "incremental-plan.json").write_text(json.dumps(plan), encoding="utf-8")
                    baseline = {"version": 1, "baseCommit": commit, "headCommit": commit, "files": [{"filePath": "docs/d.md", "nodes": current["nodes"], "edges": []}]}
                    (intermediate / "incremental-symbol-baseline.json").write_text(json.dumps(baseline), encoding="utf-8")
                result = subprocess.run([sys.executable, str(_MODULE_PATH), str(root)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                assembled = json.loads((intermediate / "assembled-graph.json").read_text(encoding="utf-8"))
                self.assertEqual(assembled["edges"], [self._edge(f"{owner_type}:{owner_path}")])


class TestIncrementalEdgeCandidates(unittest.TestCase):
    def test_preserves_only_current_normalized_dangling_edges(self) -> None:
        source = _file_node("src/b.ts", id="demo:file:src/b.ts")
        old_edge = {"source": source["id"], "target": "function:src/a.ts:old", "type": "calls"}
        fresh_edges = [
            {"source": source["id"], "target": "function:src/a.ts:lost", "type": "calls", "direction": "both", "weight": 0.6},
            {"source": source["id"], "target": "function:src/a.ts:lost", "type": "calls", "direction": "both", "weight": 0.9},
            {"source": "missing", "target": "function:src/a.ts:lost", "type": "calls"},
        ]
        candidates: list[dict[str, Any]] = []
        assembled, _report = mbg.merge_and_normalize(
            [{"nodes": [source], "edges": [old_edge]}, {"nodes": [], "edges": fresh_edges}],
            current_edge_ids={id(edge) for edge in fresh_edges},
            dangling_candidates=candidates,
        )
        self.assertEqual(assembled["edges"], [])
        self.assertEqual(candidates, [{
            "source": "file:src/b.ts", "target": "function:src/a.ts:lost", "type": "calls",
            "direction": "bidirectional", "weight": 0.9,
        }, {
            "source": "missing", "target": "function:src/a.ts:lost", "type": "calls", "direction": "forward",
        }])
class CSharpDeterministicLinkerTests(unittest.TestCase):
    """Deterministic C# calls and inheritance from extraction artifacts."""

    def _link_with_report(
        self,
        assembled: dict[str, Any],
        results: list[dict[str, Any]],
    ) -> tuple[dict[str, int], list[str]]:
        with tempfile.TemporaryDirectory(prefix="ua-csharp-link-") as tmp:
            tmp_dir = Path(tmp)
            (tmp_dir / "ua-file-extract-results-1.json").write_text(
                mbg.json.dumps({"scriptCompleted": True, "results": results}),
                encoding="utf-8",
            )
            return mbg.link_csharp_deterministic_edges(assembled, tmp_dir)

    def _link(self, assembled: dict[str, Any], results: list[dict[str, Any]]) -> dict[str, int]:
        stats, _report = self._link_with_report(assembled, results)
        return stats

    def test_no_csharp_results_do_not_emit_report_noise(self) -> None:
        assembled = {"nodes": [_file_node("src/index.ts")], "edges": []}
        with tempfile.TemporaryDirectory(prefix="ua-csharp-link-empty-") as tmp:
            stats, report = mbg.link_csharp_deterministic_edges(
                assembled,
                Path(tmp) / "missing-tmp",
            )

        self.assertEqual(stats["filesScanned"], 0)
        self.assertEqual(report, [])
        self.assertEqual(assembled["edges"], [])

    def test_extraction_requires_current_source_evidence_and_deduplicates_results(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ua-csharp-source-") as directory:
            root = Path(directory)
            source = root / "Consumer.cs"
            source.write_text("class Consumer {}", encoding="utf-8")
            entry = {"path": "Consumer.cs", "language": "csharp", "classes": [], "functions": []}
            artifact = {"results": [entry], "sourceHashes": {"Consumer.cs": mbg.hashlib.sha256(source.read_bytes()).hexdigest()}}
            for index in (1, 2):
                (root / f"ua-file-extract-results-{index}.json").write_text(json.dumps(artifact), encoding="utf-8")
            results, warnings = mbg._load_csharp_extract_results(root, root, {"Consumer.cs"})
            self.assertEqual(results, [entry])
            self.assertEqual(warnings, [])
            source.write_text("class Renamed {}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "stale or lacks source evidence"):
                mbg._load_csharp_extract_results(root, root, {"Consumer.cs"})

    def test_scoped_aliases_and_namespace_lookup_use_lexical_precedence(self) -> None:
        near = {"fullName": "App.Models.Payload"}
        far = {"fullName": "Models.Payload"}
        indexes = {"fullNameIndex": {near["fullName"]: [near], far["fullName"]: [far]}}
        aliases = [{"kind": "alias", "alias": "Item", "source": "Models.Payload", "namespace": "App"}]
        self.assertEqual(mbg._cs_resolve_type("Item", "App.Consumer", aliases, indexes), ("resolved", near))
        self.assertEqual(mbg._cs_resolve_type("global::Models.Payload", "App.Consumer", aliases, indexes), ("resolved", far))
        file_info = {"path": "Consumer.cs", "imports": [{"source": "Models", "namespace": "App", "scopeRange": [1, 5]}]}
        indexes["files"] = {"Consumer.cs": file_info}
        self.assertEqual(mbg._cs_using_namespaces_for(file_info, "App", indexes, 8), [])

    def test_primary_constructor_receiver_call_and_implements(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Controllers/FooController.cs"),
                _class_node("Controllers/FooController.cs", "FooController"),
                _function_node("Controllers/FooController.cs", "Get"),
                _file_node("Services/IFooService.cs"),
                _class_node("Services/IFooService.cs", "IFooService"),
                _function_node("Services/IFooService.cs", "GetAsync"),
                _file_node("Services/FooService.cs"),
                _class_node("Services/FooService.cs", "FooService"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Controllers/FooController.cs",
                "language": "csharp",
                "imports": [{"source": "App.Services", "line": 1, "specifiers": ["Services"]}],
                "classes": [{
                    "name": "FooController",
                    "startLine": 3,
                    "endLine": 8,
                    "kind": "class",
                    "namespace": "App.Controllers",
                    "fullName": "App.Controllers.FooController",
                    "methods": ["Get"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "fooService", "type": "IFooService"}],
                }],
                "functions": [{
                    "name": "Get",
                    "startLine": 5,
                    "endLine": 7,
                    "params": [],
                    "typedParams": [],
                }],
                "callGraph": [{"caller": "Get", "callee": "fooService.GetAsync", "lineNumber": 6}],
            },
            {
                "path": "Services/IFooService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IFooService",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "App.Services",
                    "fullName": "App.Services.IFooService",
                    "methods": ["GetAsync"],
                    "properties": [],
                }],
                "functions": [{
                    "name": "GetAsync",
                    "startLine": 3,
                    "endLine": 3,
                    "params": [],
                    "typedParams": [],
                }],
                "callGraph": [],
            },
            {
                "path": "Services/FooService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "FooService",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.FooService",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["IFooService"],
                }],
                "functions": [],
                "callGraph": [],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 1)
        self.assertEqual(stats["inheritanceAdded"], 1)
        self.assertIn({
            "source": "function:Controllers/FooController.cs:Get",
            "target": "function:Services/IFooService.cs:GetAsync",
            "type": "calls",
            "direction": "forward",
            "weight": 0.8,
            "deterministic": True,
        }, assembled["edges"])
        self.assertIn({
            "source": "class:Services/FooService.cs:FooService",
            "target": "class:Services/IFooService.cs:IFooService",
            "type": "implements",
            "direction": "forward",
            "weight": 0.8,
            "deterministic": True,
        }, assembled["edges"])

    def test_same_file_call_and_method_parameter_receiver_call(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/FooService.cs"),
                _class_node("Services/FooService.cs", "FooService"),
                _function_node("Services/FooService.cs", "Run"),
                _file_node("Repositories/IRepository.cs"),
                _class_node("Repositories/IRepository.cs", "IRepository"),
                _function_node("Repositories/IRepository.cs", "Save"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/FooService.cs",
                "language": "csharp",
                "imports": [{"source": "App.Repositories", "line": 1, "specifiers": ["Repositories"]}],
                "classes": [{
                    "name": "FooService",
                    "startLine": 3,
                    "endLine": 12,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.FooService",
                    "methods": ["Run", "Validate"],
                    "properties": [],
                }],
                "functions": [
                    {
                        "name": "Run",
                        "startLine": 5,
                        "endLine": 8,
                        "params": ["repository"],
                        "typedParams": [{"name": "repository", "type": "IRepository"}],
                    },
                    {"name": "Validate", "startLine": 10, "endLine": 10, "params": [], "typedParams": []},
                ],
                "callGraph": [
                    {"caller": "Run", "callee": "Validate", "lineNumber": 6},
                    {"caller": "Run", "callee": "repository.Save", "lineNumber": 7},
                ],
            },
            {
                "path": "Repositories/IRepository.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IRepository",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "App.Repositories",
                    "fullName": "App.Repositories.IRepository",
                    "methods": ["Save"],
                    "properties": [],
                }],
                "functions": [{"name": "Save", "startLine": 3, "endLine": 3, "params": [], "typedParams": []}],
                "callGraph": [],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 2)
        self.assertEqual(stats["functionNodesSynthesized"], 1)
        edge_pairs = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn((
            "function:Services/FooService.cs:Run",
            "function:Services/FooService.cs:Validate",
            "calls",
        ), edge_pairs)
        self.assertIn((
            "function:Services/FooService.cs:Run",
            "function:Repositories/IRepository.cs:Save",
            "calls",
        ), edge_pairs)

    def test_inherits_class_and_interface_base_types(self) -> None:
        assembled = {
            "nodes": [
                _file_node("BaseService.cs"),
                _class_node("BaseService.cs", "BaseService"),
                _file_node("Service.cs"),
                _class_node("Service.cs", "Service"),
                _file_node("IBase.cs"),
                _class_node("IBase.cs", "IBase"),
                _file_node("IService.cs"),
                _class_node("IService.cs", "IService"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "BaseService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "BaseService",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "class",
                    "namespace": "App",
                    "fullName": "App.BaseService",
                    "methods": [],
                    "properties": [],
                }],
            },
            {
                "path": "Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "class",
                    "namespace": "App",
                    "fullName": "App.Service",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["BaseService"],
                }],
            },
            {
                "path": "IBase.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IBase",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "interface",
                    "namespace": "App",
                    "fullName": "App.IBase",
                    "methods": [],
                    "properties": [],
                }],
            },
            {
                "path": "IService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IService",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "interface",
                    "namespace": "App",
                    "fullName": "App.IService",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["IBase"],
                }],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["inheritanceAdded"], 2)
        edge_pairs = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn(("class:Service.cs:Service", "class:BaseService.cs:BaseService", "inherits"), edge_pairs)
        self.assertIn(("class:IService.cs:IService", "class:IBase.cs:IBase", "inherits"), edge_pairs)

    def test_ambiguous_receiver_type_and_overloaded_target_are_skipped(self) -> None:
        assembled = {
            "nodes": [
                _file_node("App/Consumer.cs"),
                _class_node("App/Consumer.cs", "Consumer"),
                _function_node("App/Consumer.cs", "Run"),
                _file_node("A/IFoo.cs"),
                _class_node("A/IFoo.cs", "IFoo"),
                _function_node("A/IFoo.cs", "Save"),
                _file_node("B/IFoo.cs"),
                _class_node("B/IFoo.cs", "IFoo"),
                _function_node("B/IFoo.cs", "Save"),
                _file_node("App/IBar.cs"),
                _class_node("App/IBar.cs", "IBar"),
                _function_node("App/IBar.cs", "Find"),
            ],
            "edges": [
                {
                    "source": "function:App/Consumer.cs:Run",
                    "target": "function:App/IBar.cs:Find",
                    "type": "calls",
                    "direction": "forward",
                    "weight": 0.5,
                },
            ],
        }
        results = [
            {
                "path": "App/Consumer.cs",
                "language": "csharp",
                "imports": [
                    {"source": "A", "line": 1, "specifiers": ["A"]},
                    {"source": "B", "line": 2, "specifiers": ["B"]},
                ],
                "classes": [{
                    "name": "Consumer",
                    "startLine": 4,
                    "endLine": 9,
                    "kind": "class",
                    "namespace": "App",
                    "fullName": "App.Consumer",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [
                        {"name": "foo", "type": "IFoo"},
                        {"name": "bar", "type": "IBar"},
                    ],
                }],
                "functions": [{"name": "Run", "startLine": 6, "endLine": 8, "params": [], "typedParams": []}],
                "callGraph": [
                    {"caller": "Run", "callee": "foo.Save", "lineNumber": 7},
                    {"caller": "Run", "callee": "bar.Find", "lineNumber": 8},
                ],
            },
            {
                "path": "A/IFoo.cs",
                "language": "csharp",
                "classes": [{"name": "IFoo", "startLine": 1, "endLine": 3, "kind": "interface", "namespace": "A", "fullName": "A.IFoo", "methods": ["Save"], "properties": []}],
                "functions": [{"name": "Save", "startLine": 2, "endLine": 2, "params": [], "typedParams": []}],
            },
            {
                "path": "B/IFoo.cs",
                "language": "csharp",
                "classes": [{"name": "IFoo", "startLine": 1, "endLine": 3, "kind": "interface", "namespace": "B", "fullName": "B.IFoo", "methods": ["Save"], "properties": []}],
                "functions": [{"name": "Save", "startLine": 2, "endLine": 2, "params": [], "typedParams": []}],
            },
            {
                "path": "App/IBar.cs",
                "language": "csharp",
                "classes": [{"name": "IBar", "startLine": 1, "endLine": 6, "kind": "interface", "namespace": "App", "fullName": "App.IBar", "methods": ["Find", "Find"], "properties": []}],
                "functions": [
                    {"name": "Find", "startLine": 2, "endLine": 2, "params": ["id"], "typedParams": [{"name": "id", "type": "int"}]},
                    {"name": "Find", "startLine": 3, "endLine": 3, "params": ["name"], "typedParams": [{"name": "name", "type": "string"}]},
                ],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(stats["callsReceiverTypeAmbiguous"], 1)
        self.assertEqual(stats["callsTargetMethodAmbiguous"], 1)
        self.assertEqual(
            len([e for e in assembled["edges"] if e["type"] == "calls"]),
            1,
        )

    def test_alias_using_does_not_resolve_unqualified_receiver_type(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/Service.cs"),
                _class_node("Services/Service.cs", "Service"),
                _function_node("Services/Service.cs", "Run"),
                _file_node("Repositories/IRepository.cs"),
                _class_node("Repositories/IRepository.cs", "IRepository"),
                _function_node("Repositories/IRepository.cs", "Save"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/Service.cs",
                "language": "csharp",
                "imports": [{"source": "App.Repositories", "kind": "alias", "alias": "Repo", "line": 1}],
                "classes": [{
                    "name": "Service",
                    "startLine": 3,
                    "endLine": 8,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Service",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "repository", "type": "IRepository"}],
                }],
                "functions": [{"name": "Run", "startLine": 5, "endLine": 7, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "repository.Save", "lineNumber": 6}],
            },
            {
                "path": "Repositories/IRepository.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IRepository",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "App.Repositories",
                    "fullName": "App.Repositories.IRepository",
                    "methods": ["Save"],
                    "properties": [],
                }],
                "functions": [{"name": "Save", "startLine": 3, "endLine": 3, "params": [], "typedParams": []}],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(assembled["edges"], [])

    def test_global_using_resolves_receiver_type_across_files(self) -> None:
        assembled = {
            "nodes": [
                _file_node("GlobalUsings.cs"),
                _file_node("Services/Service.cs"),
                _class_node("Services/Service.cs", "Service"),
                _function_node("Services/Service.cs", "Run"),
                _file_node("Repositories/IRepository.cs"),
                _class_node("Repositories/IRepository.cs", "IRepository"),
                _function_node("Repositories/IRepository.cs", "Save"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "GlobalUsings.cs",
                "language": "csharp",
                "imports": [
                    {"source": "App.Repositories", "kind": "namespace", "isGlobal": True, "line": 1},
                    {"source": "System.Math", "kind": "static", "isGlobal": True, "line": 2},
                ],
                "classes": [],
                "functions": [],
                "callGraph": [],
            },
            {
                "path": "Services/Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Service",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "repository", "type": "IRepository"}],
                }],
                "functions": [{"name": "Run", "startLine": 3, "endLine": 5, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "repository.Save", "lineNumber": 4}],
            },
            {
                "path": "Repositories/IRepository.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IRepository",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "App.Repositories",
                    "fullName": "App.Repositories.IRepository",
                    "methods": ["Save"],
                    "properties": [],
                }],
                "functions": [{"name": "Save", "startLine": 3, "endLine": 3, "params": [], "typedParams": []}],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 1)
        self.assertIn((
            "function:Services/Service.cs:Run",
            "function:Repositories/IRepository.cs:Save",
            "calls",
        ), {(e["source"], e["target"], e["type"]) for e in assembled["edges"]})

    def test_global_using_is_scoped_to_csproj_project(self) -> None:
        assembled = {
            "nodes": [
                _file_node("ProjectA/ProjectA.csproj"),
                _file_node("ProjectA/GlobalUsings.cs"),
                _file_node("ProjectA/Services/Service.cs"),
                _class_node("ProjectA/Services/Service.cs", "Service"),
                _function_node("ProjectA/Services/Service.cs", "Run"),
                _file_node("ProjectA/Repositories/IRepository.cs"),
                _class_node("ProjectA/Repositories/IRepository.cs", "IRepository"),
                _function_node("ProjectA/Repositories/IRepository.cs", "Save"),
                _file_node("ProjectB/ProjectB.csproj"),
                _file_node("ProjectB/Services/Service.cs"),
                _class_node("ProjectB/Services/Service.cs", "Service"),
                _function_node("ProjectB/Services/Service.cs", "Run"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "ProjectA/GlobalUsings.cs",
                "language": "csharp",
                "imports": [
                    {
                        "source": "ProjectA.Repositories",
                        "kind": "namespace",
                        "isGlobal": True,
                        "line": 1,
                    },
                ],
                "classes": [],
                "functions": [],
                "callGraph": [],
            },
            {
                "path": "ProjectA/Services/Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "ProjectA.Services",
                    "fullName": "ProjectA.Services.Service",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "repository", "type": "IRepository"}],
                }],
                "functions": [{"name": "Run", "startLine": 3, "endLine": 5, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "repository.Save", "lineNumber": 4}],
            },
            {
                "path": "ProjectA/Repositories/IRepository.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IRepository",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "ProjectA.Repositories",
                    "fullName": "ProjectA.Repositories.IRepository",
                    "methods": ["Save"],
                    "properties": [],
                }],
                "functions": [{"name": "Save", "startLine": 3, "endLine": 3, "params": [], "typedParams": []}],
            },
            {
                "path": "ProjectB/Services/Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "ProjectB.Services",
                    "fullName": "ProjectB.Services.Service",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "repository", "type": "IRepository"}],
                }],
                "functions": [{"name": "Run", "startLine": 3, "endLine": 5, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "repository.Save", "lineNumber": 4}],
            },
        ]

        stats = self._link(assembled, results)

        edge_pairs = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertEqual(stats["callsAdded"], 1)
        self.assertIn((
            "function:ProjectA/Services/Service.cs:Run",
            "function:ProjectA/Repositories/IRepository.cs:Save",
            "calls",
        ), edge_pairs)
        self.assertNotIn((
            "function:ProjectB/Services/Service.cs:Run",
            "function:ProjectA/Repositories/IRepository.cs:Save",
            "calls",
        ), edge_pairs)

    def test_synthesizes_missing_inheritance_endpoint_nodes(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/Service.cs"),
                _file_node("Services/IService.cs"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 3,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Service",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["IService", "IDisposable"],
                }],
                "functions": [],
                "callGraph": [],
            },
            {
                "path": "Services/IService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IService",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "interface",
                    "namespace": "App.Services",
                    "fullName": "App.Services.IService",
                    "methods": [],
                    "properties": [],
                }],
                "functions": [],
                "callGraph": [],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["classNodesSynthesized"], 2)
        self.assertEqual(stats["containsEdgesAdded"], 2)
        self.assertEqual(stats["inheritanceAdded"], 1)
        self.assertEqual(stats["inheritanceSkipped"], 1)
        self.assertEqual(stats["inheritanceTypeUnresolved"], 1)
        nodes_by_id = {node["id"]: node for node in assembled["nodes"]}
        synthesized = nodes_by_id["class:Services/IService.cs:IService"]
        self.assertEqual(synthesized["lineRange"], [1, 2])
        self.assertEqual(synthesized["complexity"], "simple")
        self.assertIn("auto-linked", synthesized["tags"])
        edge_pairs = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn((
            "class:Services/Service.cs:Service",
            "class:Services/IService.cs:IService",
            "implements",
        ), edge_pairs)
        self.assertIn((
            "file:Services/Service.cs",
            "class:Services/Service.cs:Service",
            "contains",
        ), edge_pairs)
        self.assertIn((
            "file:Services/IService.cs",
            "class:Services/IService.cs:IService",
            "contains",
        ), edge_pairs)

    def test_synthesizes_missing_call_endpoints_without_replacing_llm_nodes(self) -> None:
        results = [
            {
                "path": "Services/Consumer.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Consumer",
                    "startLine": 1,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Consumer",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "service", "type": "IService"}],
                }],
                "functions": [{
                    "name": "Run",
                    "startLine": 3,
                    "endLine": 5,
                    "params": [],
                    "typedParams": [],
                }],
                "callGraph": [{"caller": "Run", "callee": "service.Save", "lineNumber": 4}],
            },
            {
                "path": "Services/IService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IService",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "interface",
                    "namespace": "App.Services",
                    "fullName": "App.Services.IService",
                    "methods": ["Save"],
                    "properties": [],
                }],
                "functions": [{
                    "name": "Save",
                    "startLine": 3,
                    "endLine": 3,
                    "params": [],
                    "typedParams": [],
                }],
                "callGraph": [],
            },
        ]
        common_nodes = [
            _file_node("Services/Consumer.cs"),
            _class_node("Services/Consumer.cs", "Consumer"),
            _file_node("Services/IService.cs"),
            _class_node("Services/IService.cs", "IService"),
        ]

        assembled = {
            "nodes": common_nodes + [
                _function_node("Services/Consumer.cs", "Run", summary="LLM caller summary"),
            ],
            "edges": [],
        }
        first_stats = self._link(assembled, results)

        self.assertEqual(first_stats["functionNodesSynthesized"], 1)
        self.assertEqual(first_stats["containsEdgesAdded"], 1)
        self.assertEqual(first_stats["callsAdded"], 1)
        nodes_by_id = {node["id"]: node for node in assembled["nodes"]}
        self.assertEqual(
            nodes_by_id["function:Services/Consumer.cs:Run"]["summary"],
            "LLM caller summary",
        )
        self.assertIn("function:Services/IService.cs:Save", nodes_by_id)
        first_output = mbg.json.dumps(assembled, sort_keys=True)

        second_stats = self._link(assembled, results)

        self.assertEqual(second_stats["functionNodesSynthesized"], 0)
        self.assertEqual(second_stats["containsEdgesAdded"], 0)
        self.assertEqual(second_stats["callsAdded"], 0)
        self.assertEqual(mbg.json.dumps(assembled, sort_keys=True), first_output)

        missing_caller = {
            "nodes": common_nodes + [
                _function_node("Services/IService.cs", "Save", summary="LLM target summary"),
            ],
            "edges": [],
        }
        caller_stats = self._link(missing_caller, results)

        self.assertEqual(caller_stats["functionNodesSynthesized"], 1)
        self.assertEqual(caller_stats["callsAdded"], 1)
        caller_nodes = {node["id"]: node for node in missing_caller["nodes"]}
        self.assertIn("function:Services/Consumer.cs:Run", caller_nodes)
        self.assertEqual(
            caller_nodes["function:Services/IService.cs:Save"]["summary"],
            "LLM target summary",
        )

    def test_ambiguous_base_and_dependency_types_are_reported_without_synthesis(self) -> None:
        assembled = {
            "nodes": [
                _file_node("App/Service.cs"),
                _file_node("A/IFoo.cs"),
                _file_node("B/IFoo.cs"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "App/Service.cs",
                "language": "csharp",
                "imports": [
                    {"source": "A", "kind": "namespace", "line": 1},
                    {"source": "B", "kind": "namespace", "line": 2},
                ],
                "classes": [{
                    "name": "Service",
                    "startLine": 4,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "App",
                    "fullName": "App.Service",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["IFoo"],
                    "primaryConstructorParams": [{"name": "foo", "type": "IFoo"}],
                }],
                "functions": [],
                "callGraph": [],
            },
            {
                "path": "A/IFoo.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IFoo",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "interface",
                    "namespace": "A",
                    "fullName": "A.IFoo",
                    "methods": [],
                    "properties": [],
                }],
                "functions": [],
                "callGraph": [],
            },
            {
                "path": "B/IFoo.cs",
                "language": "csharp",
                "classes": [{
                    "name": "IFoo",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "interface",
                    "namespace": "B",
                    "fullName": "B.IFoo",
                    "methods": [],
                    "properties": [],
                }],
                "functions": [],
                "callGraph": [],
            },
        ]

        stats, report = self._link_with_report(assembled, results)

        self.assertEqual(stats["inheritanceAdded"], 0)
        self.assertEqual(stats["inheritanceSkipped"], 1)
        self.assertEqual(stats["inheritanceTypeAmbiguous"], 1)
        self.assertEqual(stats["dependsOnSkipped"], 1)
        self.assertEqual(stats["dependsOnTypeAmbiguous"], 1)
        self.assertEqual(stats["classNodesSynthesized"], 0)
        self.assertEqual(assembled["edges"], [])
        self.assertIn("  inheritance skip reasons: ambiguous type: 1", report)
        self.assertIn("  depends_on skip reasons: ambiguous type: 1", report)

    def test_adds_class_dependencies_from_constructors_and_instance_fields_only(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Consumers.cs"),
                _file_node("Dependencies.cs"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Consumers.cs",
                "language": "csharp",
                "classes": [
                    {
                        "name": "PrimaryConsumer",
                        "startLine": 1,
                        "endLine": 3,
                        "kind": "class",
                        "namespace": "App",
                        "fullName": "App.PrimaryConsumer",
                        "methods": [],
                        "properties": [],
                        "primaryConstructorParams": [
                            {"name": "service", "type": "IService"},
                            {"name": "logger", "type": "IExternalLogger"},
                        ],
                    },
                    {
                        "name": "ExplicitConsumer",
                        "startLine": 5,
                        "endLine": 10,
                        "kind": "class",
                        "namespace": "App",
                        "fullName": "App.ExplicitConsumer",
                        "methods": ["ExplicitConsumer"],
                        "properties": [],
                    },
                    {
                        "name": "FieldConsumer",
                        "startLine": 12,
                        "endLine": 20,
                        "kind": "class",
                        "namespace": "App",
                        "fullName": "App.FieldConsumer",
                        "methods": ["Execute"],
                        "properties": ["_repository", "Cache"],
                        "fields": [
                            {"name": "_repository", "type": "IRepository"},
                            {"name": "Cache", "type": "ICache", "isStatic": True},
                        ],
                    },
                ],
                "functions": [
                    {
                        "name": "ExplicitConsumer",
                        "startLine": 7,
                        "endLine": 9,
                        "params": ["repository"],
                        "typedParams": [{"name": "repository", "type": "IRepository"}],
                        "kind": "constructor",
                    },
                    {
                        "name": "Execute",
                        "startLine": 17,
                        "endLine": 19,
                        "params": ["request"],
                        "typedParams": [{"name": "request", "type": "IRequest"}],
                        "kind": "method",
                    },
                ],
                "callGraph": [],
            },
            {
                "path": "Dependencies.cs",
                "language": "csharp",
                "classes": [
                    {
                        "name": name,
                        "startLine": line,
                        "endLine": line,
                        "kind": "interface",
                        "namespace": "App",
                        "fullName": f"App.{name}",
                        "methods": [],
                        "properties": [],
                    }
                    for line, name in enumerate(
                        ["IService", "IRepository", "ICache", "IRequest"],
                        start=1,
                    )
                ],
                "functions": [],
                "callGraph": [],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["declaredDependenciesScanned"], 4)
        self.assertEqual(stats["dependsOnAdded"], 3)
        self.assertEqual(stats["dependsOnSkipped"], 1)
        self.assertEqual(stats["dependsOnTypeUnresolved"], 1)
        self.assertEqual(stats["classNodesSynthesized"], 5)
        edge_pairs = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn((
            "class:Consumers.cs:PrimaryConsumer",
            "class:Dependencies.cs:IService",
            "depends_on",
        ), edge_pairs)
        self.assertIn((
            "class:Consumers.cs:ExplicitConsumer",
            "class:Dependencies.cs:IRepository",
            "depends_on",
        ), edge_pairs)
        self.assertIn((
            "class:Consumers.cs:FieldConsumer",
            "class:Dependencies.cs:IRepository",
            "depends_on",
        ), edge_pairs)
        self.assertNotIn((
            "class:Consumers.cs:FieldConsumer",
            "class:Dependencies.cs:ICache",
            "depends_on",
        ), edge_pairs)
        self.assertNotIn((
            "class:Consumers.cs:FieldConsumer",
            "class:Dependencies.cs:IRequest",
            "depends_on",
        ), edge_pairs)

    def test_same_named_method_in_another_class_in_target_file_is_skipped(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/Service.cs"),
                _class_node("Services/Service.cs", "Service"),
                _function_node("Services/Service.cs", "Run"),
                _file_node("Abstractions.cs"),
                _class_node("Abstractions.cs", "IA"),
                _class_node("Abstractions.cs", "IB"),
                _function_node("Abstractions.cs", "Run"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/Service.cs",
                "language": "csharp",
                "imports": [{"source": "App", "kind": "namespace", "line": 1}],
                "classes": [{
                    "name": "Service",
                    "startLine": 3,
                    "endLine": 8,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Service",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "a", "type": "IA"}],
                }],
                "functions": [{"name": "Run", "startLine": 5, "endLine": 7, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "a.Run", "lineNumber": 6}],
            },
            {
                "path": "Abstractions.cs",
                "language": "csharp",
                "classes": [
                    {
                        "name": "IA",
                        "startLine": 1,
                        "endLine": 4,
                        "kind": "interface",
                        "namespace": "App",
                        "fullName": "App.IA",
                        "methods": ["Run"],
                        "properties": [],
                    },
                    {
                        "name": "IB",
                        "startLine": 6,
                        "endLine": 9,
                        "kind": "interface",
                        "namespace": "App",
                        "fullName": "App.IB",
                        "methods": ["Run"],
                        "properties": [],
                    },
                ],
                "functions": [
                    {"name": "Run", "startLine": 3, "endLine": 3, "params": [], "typedParams": []},
                    {"name": "Run", "startLine": 8, "endLine": 8, "params": [], "typedParams": []},
                ],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(stats["callsTargetMethodAmbiguous"], 1)
        self.assertEqual(stats["functionNodesSynthesized"], 0)
        self.assertNotIn("calls", {edge["type"] for edge in assembled["edges"]})
        self.assertIn("depends_on", {edge["type"] for edge in assembled["edges"]})

    def test_inherited_method_is_not_linked_to_base_class(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/Consumer.cs"),
                _class_node("Services/Consumer.cs", "Consumer"),
                _function_node("Services/Consumer.cs", "Run"),
                _file_node("Services/BaseService.cs"),
                _class_node("Services/BaseService.cs", "BaseService"),
                _function_node("Services/BaseService.cs", "Validate"),
                _file_node("Services/DerivedService.cs"),
                _class_node("Services/DerivedService.cs", "DerivedService"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/Consumer.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Consumer",
                    "startLine": 1,
                    "endLine": 6,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Consumer",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "service", "type": "DerivedService"}],
                }],
                "functions": [{"name": "Run", "startLine": 3, "endLine": 5, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "service.Validate", "lineNumber": 4}],
            },
            {
                "path": "Services/BaseService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "BaseService",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.BaseService",
                    "methods": ["Validate"],
                    "properties": [],
                }],
                "functions": [{"name": "Validate", "startLine": 3, "endLine": 3, "params": [], "typedParams": []}],
            },
            {
                "path": "Services/DerivedService.cs",
                "language": "csharp",
                "classes": [{
                    "name": "DerivedService",
                    "startLine": 1,
                    "endLine": 3,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.DerivedService",
                    "methods": [],
                    "properties": [],
                    "baseTypes": ["BaseService"],
                }],
                "functions": [],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(stats["callsTargetMethodMissing"], 1)
        self.assertNotIn("calls", {edge["type"] for edge in assembled["edges"]})

    def test_extension_method_is_not_linked_as_instance_method(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Services/Consumer.cs"),
                _class_node("Services/Consumer.cs", "Consumer"),
                _function_node("Services/Consumer.cs", "Run"),
                _file_node("Models/Target.cs"),
                _class_node("Models/Target.cs", "Target"),
                _file_node("Extensions/TargetExtensions.cs"),
                _class_node("Extensions/TargetExtensions.cs", "TargetExtensions"),
                _function_node("Extensions/TargetExtensions.cs", "Validate"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Services/Consumer.cs",
                "language": "csharp",
                "imports": [{"source": "App.Models", "kind": "namespace", "line": 1}],
                "classes": [{
                    "name": "Consumer",
                    "startLine": 3,
                    "endLine": 8,
                    "kind": "class",
                    "namespace": "App.Services",
                    "fullName": "App.Services.Consumer",
                    "methods": ["Run"],
                    "properties": [],
                    "primaryConstructorParams": [{"name": "target", "type": "Target"}],
                }],
                "functions": [{"name": "Run", "startLine": 5, "endLine": 7, "params": [], "typedParams": []}],
                "callGraph": [{"caller": "Run", "callee": "target.Validate", "lineNumber": 6}],
            },
            {
                "path": "Models/Target.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Target",
                    "startLine": 1,
                    "endLine": 2,
                    "kind": "class",
                    "namespace": "App.Models",
                    "fullName": "App.Models.Target",
                    "methods": [],
                    "properties": [],
                }],
                "functions": [],
            },
            {
                "path": "Extensions/TargetExtensions.cs",
                "language": "csharp",
                "classes": [{
                    "name": "TargetExtensions",
                    "startLine": 1,
                    "endLine": 4,
                    "kind": "class",
                    "namespace": "App.Extensions",
                    "fullName": "App.Extensions.TargetExtensions",
                    "methods": ["Validate"],
                    "properties": [],
                }],
                "functions": [{
                    "name": "Validate",
                    "startLine": 3,
                    "endLine": 3,
                    "params": ["target"],
                    "typedParams": [{"name": "target", "type": "Target"}],
                }],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(stats["callsTargetMethodMissing"], 1)
        self.assertNotIn("calls", {edge["type"] for edge in assembled["edges"]})
        self.assertIn("depends_on", {edge["type"] for edge in assembled["edges"]})

    def test_duplicate_function_node_id_caller_is_skipped(self) -> None:
        assembled = {
            "nodes": [
                _file_node("Service.cs"),
                _class_node("Service.cs", "Service"),
                _function_node("Service.cs", "Run"),
                _function_node("Service.cs", "Validate"),
            ],
            "edges": [],
        }
        results = [
            {
                "path": "Service.cs",
                "language": "csharp",
                "classes": [{
                    "name": "Service",
                    "startLine": 1,
                    "endLine": 12,
                    "kind": "class",
                    "namespace": "App",
                    "fullName": "App.Service",
                    "methods": ["Run", "Run", "Validate"],
                    "properties": [],
                }],
                "functions": [
                    {"name": "Run", "startLine": 3, "endLine": 5, "params": [], "typedParams": []},
                    {"name": "Run", "startLine": 7, "endLine": 9, "params": ["id"], "typedParams": [{"name": "id", "type": "int"}]},
                    {"name": "Validate", "startLine": 11, "endLine": 11, "params": [], "typedParams": []},
                ],
                "callGraph": [{"caller": "Run", "callee": "Validate", "lineNumber": 4}],
            },
        ]

        stats = self._link(assembled, results)

        self.assertEqual(stats["callsAdded"], 0)
        self.assertEqual(assembled["edges"], [])

# ── fileCategory-prefixed IDs ─────────────────────────────────────────────

class FileCategoryPrefixTests(unittest.TestCase):
    """`fileCategory` values are not node ID prefixes and must not be treated
    as project-name prefixes.

    Regression: a file-analyzer emitting `script:<path>` for a shell script
    used to hit the project-prefix stripper, which rewrote the ID to
    `script:<path>`, and the missing-prefix step then produced the permanently
    broken `file:script:<path>`. Normalization must also be idempotent — a
    second pass over an already-corrected ID must be a no-op, otherwise graphs
    re-merged (or layers/architectures built from them) inherit stale IDs.
    """

    def _normalize(self, nid: str, node_type: str = "file", path: str = "scripts/x.sh") -> str:
        return mbg.normalize_node_id(
            nid, {"type": node_type, "filePath": path, "name": path.rsplit("/", 1)[-1]}
        )

    def test_bare_category_prefix_becomes_file_prefix(self) -> None:
        self.assertEqual(self._normalize("script:auto-heal-playbook.sh", path="auto-heal-playbook.sh"),
                         "file:auto-heal-playbook.sh")

    def test_already_corrupted_double_prefix_is_repaired(self) -> None:
        self.assertEqual(self._normalize("file:script:scripts/foo.sh", path="scripts/foo.sh"), "file:scripts/foo.sh")

    def test_correction_is_idempotent(self) -> None:
        cases = ["script:scripts/foo.sh", "file:script:scripts/foo.sh", "data:x/y.py"]
        for nid in cases:
            with self.subTest(nid=nid):
                once = self._normalize(nid)
                twice = self._normalize(once)
                self.assertEqual(once, twice, f"{nid!r} not idempotent: {once!r} -> {twice!r}")

    def test_prefix_is_rederived_from_node_type(self) -> None:
        # "file:config:x.json" is a config node: the leading prefix is wrong and
        # keeping it would mislabel the node type.
        self.assertEqual(
            self._normalize("file:config:cfg.json", node_type="config", path="cfg.json"),
            "config:cfg.json",
        )

    def test_real_project_prefix_still_stripped(self) -> None:
        self.assertEqual(self._normalize("myproj:file:a.ts", path="a.ts"), "file:a.ts")

    def test_double_valid_prefix_still_stripped(self) -> None:
        self.assertEqual(self._normalize("file:file:a.ts", path="a.ts"), "file:a.ts")

    def test_path_containing_colon_is_preserved(self) -> None:
        self.assertEqual(self._normalize("file:scripts/a:b.py", path="scripts/a:b.py"),
                         "file:scripts/a:b.py")

    def test_clean_ids_are_untouched(self) -> None:
        for nid, typ, path in [
            ("file:scripts/ok.py", "file", "scripts/ok.py"),
            ("function:scripts/f.py:go", "function", "scripts/f.py"),
        ]:
            with self.subTest(nid=nid):
                self.assertEqual(self._normalize(nid, typ, path), nid)

    def test_category_like_path_segments_are_preserved(self) -> None:
        paths = [
            "script:foo.sh", "config:settings.json", "file:record.txt",
            "myproj:file:record.txt", "docs:guide.md", "data:table.csv",
            "script/tool.sh", "config/settings.json", "docs/file:guide.md",
        ]
        for path in paths:
            for node_type in ("file", "config", "document"):
                with self.subTest(path=path, node_type=node_type):
                    expected = f"{node_type}:{path}"
                    self.assertEqual(self._normalize(expected, node_type, path), expected)
                    self.assertEqual(self._normalize(path, node_type, path), expected)

    def test_symbol_id_preserves_path_and_qualified_name(self) -> None:
        for node_type in ("function", "class"):
            for path in ("script:mod.py", "config:mod.py", "docs/mod.py", "function:mod.py"):
                with self.subTest(node_type=node_type, path=path):
                    nid = f"{node_type}:{path}:Outer:inner(int)"
                    self.assertEqual(self._normalize(nid, node_type, path), nid)

    def test_category_repair_requires_matching_file_path(self) -> None:
        for nid in ("file:script:src/a.sh", "file:data:src/a.sh"):
            with self.subTest(nid=nid):
                self.assertEqual(self._normalize(nid, path="different.sh"), nid)
                self.assertEqual(self._normalize(nid, path=""), nid)
        self.assertEqual(self._normalize("script:src/a.sh", path="different.sh"), "file:script:src/a.sh")

    def test_nested_wrappers_normalize_once(self) -> None:
        for nid in (
            "demo:file:script:src/a.sh", "file:file:file:src/a.sh",
            "demo:file:file:script:src/a.sh", "script:src/a.sh",
        ):
            with self.subTest(nid=nid):
                once = self._normalize(nid, path="src/a.sh")
                self.assertEqual(once, "file:src/a.sh")
                self.assertEqual(self._normalize(once, path="src/a.sh"), once)

    def test_non_file_semantic_ids_are_not_category_repaired(self) -> None:
        for node_type in ("flow", "step", "concept", "domain"):
            nid = f"{node_type}:data:record"
            self.assertEqual(self._normalize(nid, node_type, "record"), nid)

    def test_sql_and_api_categories_normalize_whole_file_ids(self) -> None:
        for node_type, path, category in (
            ("table", "db/schema.sql", "data"),
            ("endpoint", "api/openapi.yaml", "config"),
        ):
            for nid in (f"{category}:{path}", f"file:{category}:{path}"):
                with self.subTest(node_type=node_type, nid=nid):
                    expected = f"{node_type}:{path}"
                    self.assertEqual(self._normalize(nid, node_type, path), expected)
                    self.assertEqual(self._normalize(expected, node_type, path), expected)

    def test_sql_and_api_child_names_remain_distinct_from_paths(self) -> None:
        for node_type, path, name in (
            ("table", "data", "users"), ("table", "db/schema.sql", "data"),
            ("endpoint", "config", "listUsers"), ("endpoint", "api/openapi.yaml", "config"),
            ("table", "table", "users"), ("endpoint", "endpoint", "listUsers"),
            ("table", "table:record", "users"), ("endpoint", "config:api", "listUsers"),
        ):
            nid = f"{node_type}:{path}:{name}"
            with self.subTest(nid=nid):
                self.assertEqual(self._normalize(nid, node_type, path), nid)

    def test_full_analysis_requires_canonical_ids_before_merge(self) -> None:
        for node_id, succeeds in (("script:src/a.sh", False), ("file:src/a.sh", True)):
            with self.subTest(node_id=node_id), tempfile.TemporaryDirectory(prefix="ua-category-full-") as directory:
                root = Path(directory)
                intermediate = root / ".ua" / "intermediate"
                intermediate.mkdir(parents=True)
                published = root / ".ua" / "knowledge-graph.json"
                original = json.dumps({"nodes": [_file_node("old.sh")], "edges": []}).encode()
                published.write_bytes(original)
                batch = {"nodes": [_file_node("src/a.sh", id=node_id)], "edges": []}
                (intermediate / "batch-1.json").write_text(json.dumps(batch), encoding="utf-8")
                record_expected_batch(intermediate, "batch-1.json", batch["nodes"])
                result = subprocess.run([sys.executable, str(_MODULE_PATH), str(root)], capture_output=True, text=True)
                self.assertEqual(published.read_bytes(), original)
                output = intermediate / "assembled-graph.json"
                if succeeds:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    assembled = json.loads(output.read_text(encoding="utf-8"))
                    self.assertEqual(assembled, batch)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("whole-file coverage: missing [src/a.sh]", result.stderr)
                    self.assertFalse(output.exists())

    def test_cli_rewrites_edges_and_retains_distinct_colon_path_nodes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ua-category-cli-") as directory:
            root = Path(directory)
            intermediate = root / ".ua" / "intermediate"
            intermediate.mkdir(parents=True)
            original_id = "file:script:src/a.sh"
            batch = {
                "nodes": [
                    _file_node("src/a.sh", id=original_id),
                    _file_node("script:src/a.sh"),
                    _file_node("src/b.sh"),
                ],
                "edges": [
                    {"source": original_id, "target": "file:src/b.sh", "type": "depends_on"},
                ],
            }
            # 使用不同原始 ID，保证归一化后的真实冒号路径节点不会被覆盖。
            batch["nodes"][1]["id"] = "script:src/a.sh"
            (intermediate / "batch-1.json").write_text(json.dumps(batch), encoding="utf-8")
            record_expected_batch(intermediate, "batch-1.json", batch["nodes"])
            source = root / "src" / "a.sh"
            source.parent.mkdir()
            source.write_text("echo ready\n", encoding="utf-8")
            subprocess.run(["git", "init", "-q", str(root)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root), "add", "src/a.sh"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root), "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], check=True, capture_output=True)
            commit = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
            plan = {"action": "PARTIAL_UPDATE", "baseCommit": commit, "headCommit": commit, "filesToReanalyze": ["src/a.sh"]}
            (intermediate / "incremental-plan.json").write_text(json.dumps(plan), encoding="utf-8")
            baseline = {"version": 1, "baseCommit": commit, "headCommit": commit, "files": [{"filePath": "src/a.sh", "nodes": [_file_node("src/a.sh")], "edges": []}]}
            (intermediate / "incremental-symbol-baseline.json").write_text(json.dumps(baseline), encoding="utf-8")
            result = subprocess.run([sys.executable, str(_MODULE_PATH), str(root)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            assembled = json.loads((intermediate / "assembled-graph.json").read_text(encoding="utf-8"))
            self.assertEqual({node["id"] for node in assembled["nodes"]}, {
                "file:src/a.sh", "file:script:src/a.sh", "file:src/b.sh",
            })
            self.assertEqual(assembled["edges"], [{
                "source": "file:src/a.sh", "target": "file:src/b.sh",
                "type": "depends_on", "direction": "forward",
            }])
            before = json.dumps(assembled, sort_keys=True)
            second, _ = mbg.merge_and_normalize([assembled])
            self.assertEqual(json.dumps(second, sort_keys=True), before)


if __name__ == "__main__":
    unittest.main()
