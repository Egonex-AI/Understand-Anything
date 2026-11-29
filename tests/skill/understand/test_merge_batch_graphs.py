#!/usr/bin/env python3
"""
test_merge_batch_graphs.py — Tests for the deterministic tested_by linker.

Run from the repo root:
    python -m unittest tests.skill.understand.test_merge_batch_graphs -v
"""

from __future__ import annotations

import importlib.util
import sys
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


def _whole_file_node(node_type: str, path: str) -> dict[str, Any]:
    return _file_node(path, id=f"{node_type}:{path}", type=node_type)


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
        ]:
            with self.subTest(path=path):
                self.assertTrue(mbg.is_test_path(path), f"{path} should be a test")

    def test_underscore_test_dir_with_test_extension(self) -> None:
        self.assertTrue(mbg.is_test_path("src/__tests__/foo.test.js"))
        self.assertTrue(mbg.is_test_path("src/__tests__/foo.test.ts"))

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

    def test_underscore_tests_dir(self) -> None:
        cands = mbg.production_candidates("src/foo/__tests__/X.test.ts")
        # Walking out of __tests__/ should produce src/foo/X.ts
        self.assertIn("src/foo/X.ts", cands)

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


# ── Cross-dir basename fallback (issue #302) ──────────────────────────────


class CrossDirBasenameFallbackTests(unittest.TestCase):
    """The Pass-2b fallback that bridges flat `tests/` ↔ `src/<subdir>/`
    layouts via a basename index.

    The exact-path candidate list emitted by `production_candidates` cannot
    enumerate every production subdir from a test path. These tests cover
    the layouts that would otherwise produce zero supplemental edges even
    though the basename mapping is unambiguous (issue #302).
    """

    # ── Python ────────────────────────────────────────────────────────

    def test_python_flat_tests_to_src_pkg(self) -> None:
        # Canonical Python layout: production code under `src/<pkg>/` and a
        # flat `tests/` directory at the project root. Previously this
        # produced 0 supplemental edges; the basename fallback should now
        # pair them correctly.
        nodes_by_id = {
            "file:src/pkg/foo.py": _file_node("src/pkg/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = []

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, tagged, swapped), (1, 0, 1, 0))
        tested_by = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by), 1)
        self.assertEqual(tested_by[0]["source"], "file:src/pkg/foo.py")
        self.assertEqual(tested_by[0]["target"], "file:tests/test_foo.py")
        self.assertEqual(tested_by[0]["direction"], "forward")
        self.assertIn("tested", nodes_by_id["file:src/pkg/foo.py"]["tags"])

    def test_python_flat_tests_suffix_form(self) -> None:
        # The `foo_test.py` suffix form should pair the same way as `test_foo.py`.
        nodes_by_id = {
            "file:src/pkg/foo.py": _file_node("src/pkg/foo.py"),
            "file:tests/foo_test.py": _file_node("tests/foo_test.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/pkg/foo.py")
        self.assertEqual(edges[0]["target"], "file:tests/foo_test.py")

    def test_python_flat_tests_to_pkg_without_src(self) -> None:
        # No `src/` prefix — production package sits at the project root.
        # `pkg/foo.py` ↔ `tests/test_foo.py`. The exact-path candidate list
        # only produces `tests/foo.py`, `foo.py`, `src/foo.py`, `app/foo.py`,
        # `lib/foo.py` — none of which match.
        nodes_by_id = {
            "file:pkg/foo.py": _file_node("pkg/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:pkg/foo.py")
        self.assertEqual(edges[0]["target"], "file:tests/test_foo.py")

    def test_python_exact_path_still_preferred_over_fallback(self) -> None:
        # If both `src/pkg/foo.py` and `foo.py` exist (and there's a test
        # `tests/test_foo.py`), the existing exact-path candidate
        # `foo.py` (or `src/foo.py`) wins over the basename-fallback
        # `src/pkg/foo.py`. Tier 1 must run before Tier 2.
        nodes_by_id = {
            "file:foo.py": _file_node("foo.py"),
            "file:src/pkg/foo.py": _file_node("src/pkg/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        # The exact-path candidate `foo.py` (mirrored to project root)
        # should win over the basename-fallback subdir match.
        self.assertEqual(edges[0]["source"], "file:foo.py")

    def test_python_no_production_at_all_no_edge(self) -> None:
        # Pure test file with no plausible production counterpart. Even
        # the basename fallback must not invent edges.
        nodes_by_id = {
            "file:tests/test_missing.py": _file_node("tests/test_missing.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (0, 0))

    def test_python_basename_collision_prefers_src(self) -> None:
        # Two production files have the same basename `foo.py` — one under
        # `src/pkg/`, one elsewhere. The fallback should prefer the one
        # under `src/` (recognized production root).
        nodes_by_id = {
            "file:src/pkg/foo.py": _file_node("src/pkg/foo.py"),
            "file:scripts/foo.py": _file_node("scripts/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/pkg/foo.py")

    def test_python_basename_collision_tie_breaker_is_deterministic(self) -> None:
        # Two production files both under `src/` with the same basename —
        # the fallback must pick one deterministically (alphabetical on
        # equal scores).
        nodes_by_id = {
            "file:src/aaa/foo.py": _file_node("src/aaa/foo.py"),
            "file:src/zzz/foo.py": _file_node("src/zzz/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, _tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual(added, 1)
        # Lexicographic tie-break — `src/aaa/...` wins over `src/zzz/...`.
        self.assertEqual(edges[0]["source"], "file:src/aaa/foo.py")

    # ── Go (same-dir _test.go must keep working) ──────────────────────

    def test_go_same_dir_test_pairs_via_exact_path(self) -> None:
        # Go's `pkg/foo.go` ↔ `pkg/foo_test.go` was always covered by the
        # exact-path sibling rule. The fallback addition must not regress
        # this — assert the edge is produced exactly once.
        nodes_by_id = {
            "file:pkg/foo.go": _file_node("pkg/foo.go"),
            "file:pkg/foo_test.go": _file_node("pkg/foo_test.go"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:pkg/foo.go")
        self.assertEqual(edges[0]["target"], "file:pkg/foo_test.go")

    def test_go_nested_pkg_with_test_in_separate_top_dir(self) -> None:
        # Less idiomatic for Go but possible: `internal/svc/foo.go` paired
        # with `tests/foo_test.go`. The exact-path list won't enumerate
        # `internal/svc/...` from a flat test path — basename fallback
        # should pick it up.
        nodes_by_id = {
            "file:internal/svc/foo.go": _file_node("internal/svc/foo.go"),
            "file:tests/foo_test.go": _file_node("tests/foo_test.go"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:internal/svc/foo.go")

    # ── TypeScript / JavaScript ───────────────────────────────────────

    def test_ts_underscore_tests_to_src_pkg(self) -> None:
        # JS/TS convention: `src/pkg/foo.ts` ↔ `__tests__/foo.test.ts`
        # at the project root. The existing mirror logic only produces
        # `src/foo.ts`, `app/foo.ts`, `lib/foo.ts`, `foo.ts` — it can't
        # see the `pkg/` subdir from the test path.
        nodes_by_id = {
            "file:src/pkg/foo.ts": _file_node("src/pkg/foo.ts"),
            "file:__tests__/foo.test.ts": _file_node("__tests__/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/pkg/foo.ts")
        self.assertEqual(edges[0]["target"], "file:__tests__/foo.test.ts")

    def test_ts_flat_tests_dir_to_src_pkg(self) -> None:
        # `tests/foo.test.ts` ↔ `src/pkg/foo.ts` — same problem as
        # `__tests__/`. Both top-level test dirs should hit the fallback.
        nodes_by_id = {
            "file:src/pkg/foo.ts": _file_node("src/pkg/foo.ts"),
            "file:tests/foo.test.ts": _file_node("tests/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/pkg/foo.ts")

    def test_ts_sibling_test_still_works(self) -> None:
        # The `src/foo.test.ts` (test alongside source) pattern was always
        # covered. The fallback must not regress sibling pairings.
        nodes_by_id = {
            "file:src/foo.ts": _file_node("src/foo.ts"),
            "file:src/foo.test.ts": _file_node("src/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/foo.ts")

    def test_ts_extension_family_fallback_picks_tsx(self) -> None:
        # A `foo.test.ts` may test a `foo.tsx` file. When the basename
        # fallback runs, it should still respect the JS/TS extension family
        # priority — prefer `.ts` (matches test's extension), then `.tsx`,
        # etc. Here only `.tsx` exists, so it should match.
        nodes_by_id = {
            "file:src/components/Button.tsx": _file_node("src/components/Button.tsx"),
            "file:__tests__/Button.test.ts": _file_node("__tests__/Button.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (1, 1))
        self.assertEqual(edges[0]["source"], "file:src/components/Button.tsx")

    def test_ts_does_not_link_test_to_test_via_fallback(self) -> None:
        # If only test files share a basename, the fallback must not link
        # them — `is_test_path` classification keeps production-only in
        # the basename index.
        nodes_by_id = {
            "file:tests/foo.test.ts": _file_node("tests/foo.test.ts"),
            "file:__tests__/foo.test.ts": _file_node("__tests__/foo.test.ts"),
        }
        edges: list[dict[str, Any]] = []

        added, _dropped, tagged, _swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, tagged), (0, 0))

    # ── Coexistence with Pass 1 (LLM-emitted edges) ───────────────────

    def test_fallback_skipped_when_llm_already_paired(self) -> None:
        # If Pass 1 already covers the test (via swap or canonical edge),
        # Pass 2b must NOT emit a duplicate basename-based edge.
        nodes_by_id = {
            "file:src/pkg/foo.py": _file_node("src/pkg/foo.py"),
            "file:tests/test_foo.py": _file_node("tests/test_foo.py"),
        }
        edges: list[dict[str, Any]] = [
            {
                "source": "file:tests/test_foo.py",
                "target": "file:src/pkg/foo.py",
                "type": "tested_by",
                "direction": "forward",
                "weight": 0.7,
            },
        ]

        added, dropped, tagged, swapped = mbg.link_tests(nodes_by_id, edges)

        self.assertEqual((added, dropped, swapped, tagged), (0, 0, 1, 1))
        tested_by = [e for e in edges if e["type"] == "tested_by"]
        self.assertEqual(len(tested_by), 1)
        # The swapped LLM edge survived; no duplicate from the fallback.
        self.assertEqual(tested_by[0]["source"], "file:src/pkg/foo.py")
        self.assertEqual(tested_by[0]["weight"], 0.7)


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
        self.assertEqual(mbg.normalize_direction("both"), "bidirectional")
        self.assertEqual(mbg.normalize_direction("Mutual"), "bidirectional")

    def test_unknown_values_fall_back_to_forward(self) -> None:
        self.assertEqual(mbg.normalize_direction("sideways"), "forward")
        self.assertEqual(mbg.normalize_direction(42), "forward")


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

    def test_malformed_part_is_skipped_with_warning(self) -> None:
        (self.intermediate / "batch-1-part-1.json").write_text(
            "{ this is not valid json", encoding="utf-8")
        self._write_batch("batch-1-part-2.json",
            [_file_node("src/b.ts")], [])
        rc, stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        # The skip warning is from existing load_batch logic
        self.assertIn("skipping batch-1-part-1.json", stderr)
        # part-2 content still made it in
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertEqual(node_ids, {"file:src/b.ts"})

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

    def test_missing_part_emits_warning(self) -> None:
        # parts {2, 3} present, part-1 missing
        self._write_batch("batch-1-part-2.json",
            [_file_node("src/b.ts")], [])
        self._write_batch("batch-1-part-3.json",
            [_file_node("src/c.ts")], [])
        rc, stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        self.assertRegex(stderr,
            r"Warning: merge: batch 1 has parts \[2, 3\] but "
            r"missing part \[1\] — possible truncated write")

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

    def test_batch_existing_baseline_is_loaded_before_fresh_batches(self) -> None:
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

        self.assertEqual(rc, 0)
        self.assertNotIn("unrecognized filenames", stderr)
        self.assertIn("batch-existing.json: 2 nodes, 0 edges", stderr)
        node_by_id = {n["id"]: n for n in assembled["nodes"]}
        self.assertEqual(
            set(node_by_id),
            {"file:src/unchanged.ts", "file:src/shared.ts", "file:src/new.ts"},
        )
        self.assertEqual(node_by_id["file:src/shared.ts"]["summary"], "fresh summary")
        edge_keys = {(e["source"], e["target"], e["type"]) for e in assembled["edges"]}
        self.assertIn(("file:src/new.ts", "file:src/shared.ts", "imports"), edge_keys)


class TestUnrecognizedBatchFilename(unittest.TestCase):
    """File-analyzer fuses multiple batches into one output (e.g.,
    `batch-fused-8-13.json`, `batch-8-13.json`) — the merge script's regex
    requires `batch-<N>.json` or `batch-<N>-part-<K>.json` and would
    otherwise silently drop the contents. The script must warn loudly and
    surface the drop in its report so the downstream review step catches it.
    """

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

    def test_fused_filename_emits_stderr_warning(self) -> None:
        # `batch-fused-3-5.json` does not match the merge regex —
        # script must warn on stderr (not silently drop).
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [_file_node("src/b.ts")], [])
        self._write_batch(
            "batch-fused-3-5.json",
            [_file_node("src/c.ts"), _file_node("src/d.ts"), _file_node("src/e.ts")],
            [],
        )
        rc, stderr, _assembled = self._run_merge()
        self.assertEqual(rc, 0)
        self.assertIn("Warning: merge-batch-graphs:", stderr)
        self.assertIn("unrecognized filenames", stderr)
        self.assertIn("batch-fused-3-5.json", stderr)
        # Remediation hint must be present so users know what to fix.
        self.assertIn("file-analyzer", stderr)
        self.assertIn("batch-<N>.json", stderr)

    def test_fused_filename_surfaces_in_report(self) -> None:
        # The merge report (printed after the per-file load lines) must
        # also flag the drop so Phase 3 review picks it up.
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch(
            "batch-fused-2-4.json", [_file_node("src/x.ts")], [],
        )
        rc, stderr, _assembled = self._run_merge()
        self.assertEqual(rc, 0)
        # "dropped N batch file(s) with unrecognized filenames" appears in the
        # report section (printed after "Output: ..." line).
        self.assertIn("dropped 1 batch file(s) with unrecognized filenames", stderr)
        self.assertIn("batch-fused-2-4.json", stderr)
        self.assertIn(
            "every node/edge in these files was excluded from the final graph",
            stderr,
        )

    def test_recognized_batches_still_loaded(self) -> None:
        # With both recognized and unrecognized files present, recognized
        # ones must still produce a valid assembled graph.
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [_file_node("src/b.ts")], [])
        self._write_batch(
            "batch-fused-3-5.json",
            [_file_node("src/dropped-c.ts")],
            [],
        )
        rc, _stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        node_ids = {n["id"] for n in assembled["nodes"]}
        # batch-1 + batch-2 survive
        self.assertIn("file:src/a.ts", node_ids)
        self.assertIn("file:src/b.ts", node_ids)
        # batch-fused-3-5.json content is excluded
        self.assertNotIn("file:src/dropped-c.ts", node_ids)
        self.assertEqual(node_ids, {"file:src/a.ts", "file:src/b.ts"})

    def test_range_filename_also_unrecognized(self) -> None:
        # A bare range like `batch-8-13.json` is just as broken as
        # `batch-fused-8-13.json` — both must be flagged. The regex
        # `batch-(\d+)(?:-part-(\d+))?\.json` requires the literal
        # `-part-` separator before a second number.
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch(
            "batch-8-13.json",
            [_file_node("src/x.ts"), _file_node("src/y.ts")],
            [],
        )
        rc, stderr, assembled = self._run_merge()
        self.assertEqual(rc, 0)
        self.assertIn("Warning: merge-batch-graphs:", stderr)
        self.assertIn("batch-8-13.json", stderr)
        # Content is dropped
        node_ids = {n["id"] for n in assembled["nodes"]}
        self.assertNotIn("file:src/x.ts", node_ids)
        self.assertNotIn("file:src/y.ts", node_ids)


class TestEmptyBatchGuard(unittest.TestCase):
    """A batch file that parses but contributes 0 nodes + 0 edges is how a
    silent partial merge looks from the outside (#484) — it must be flagged
    loudly on stderr AND in the phase report, without failing the merge.
    """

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

    def _run_merge(self) -> tuple[int, str]:
        import subprocess
        result = subprocess.run(
            [sys.executable, str(_MODULE_PATH), str(self.tmp)],
            capture_output=True, text=True,
        )
        return result.returncode, result.stderr

    def test_empty_batch_warns_but_does_not_fail(self) -> None:
        self._write_batch("batch-1.json", [_file_node("src/a.ts")], [])
        self._write_batch("batch-2.json", [], [])
        rc, stderr = self._run_merge()
        self.assertEqual(rc, 0)
        self.assertIn("batch-2.json loaded but contributed 0 nodes and 0 edges", stderr)
        # Re-emitted in the phase report section, not just the load log
        self.assertIn("loaded but contributed no nodes or edges", stderr)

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


if __name__ == "__main__":
    unittest.main()
