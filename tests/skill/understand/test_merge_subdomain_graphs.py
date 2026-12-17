from __future__ import annotations

from copy import deepcopy
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any


# ── Module loader ─────────────────────────────────────────────────────────
# `merge-subdomain-graphs.py` has hyphens in its name, so we cannot `import`
# it directly. Load it via importlib so we can call its module-level helpers.

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parent.parent.parent
_MODULE_PATH = (
    _REPO_ROOT
    / "understand-anything-plugin"
    / "skills"
    / "understand"
    / "merge-subdomain-graphs.py"
)


def _load_module() -> Any:
    spec = importlib.util.spec_from_file_location("merge_subdomain_graphs", _MODULE_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load module from {_MODULE_PATH}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["merge_subdomain_graphs"] = module
    spec.loader.exec_module(module)
    return module


msg = _load_module()


# ── Helpers ───────────────────────────────────────────────────────────────

def _node(nid: str) -> dict[str, Any]:
    return {
        "id": nid,
        "type": "domain",
        "name": nid,
        "summary": "",
        "tags": [],
        "complexity": "simple",
    }


def _edge(src: str, tgt: str, etype: str) -> dict[str, Any]:
    return {"source": src, "target": tgt, "type": etype, "direction": "forward", "weight": 0.8}


def _graph(nodes: list[dict], edges: list[dict]) -> dict[str, Any]:
    return {"nodes": nodes, "edges": edges, "layers": [], "tour": [], "project": {}}


# ── Tests ─────────────────────────────────────────────────────────────────

class TestDirectionAwareEdgeDedup(unittest.TestCase):
    """Direction is part of the edge identity, mirroring merge-batch-graphs.py:
    a forward edge and a bidirectional edge between the same nodes with the
    same type are different semantic relationships that the dashboard renders
    distinctly, so dedup must not collapse them.
    """

    def test_forward_and_bidirectional_edges_both_survive_dedup(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        g1 = _graph(nodes, [_edge("domain:auth", "domain:billing", "cross_domain")])
        bidirectional = _edge("domain:auth", "domain:billing", "cross_domain")
        bidirectional["direction"] = "bidirectional"
        bidirectional["weight"] = 0.1  # lower weight must not cost the relationship
        g2 = _graph(nodes, [bidirectional])

        merged, _, _ = msg.merge_graphs([g1, g2])

        directions = sorted(e["direction"] for e in merged["edges"])
        self.assertEqual(directions, ["bidirectional", "forward"])

    def test_direction_aliases_dedup_together(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        both = _edge("domain:auth", "domain:billing", "cross_domain")
        both["direction"] = "both"  # legacy alias for bidirectional
        bidirectional = _edge("domain:auth", "domain:billing", "cross_domain")
        bidirectional["direction"] = "bidirectional"

        merged, _, _ = msg.merge_graphs([_graph(nodes, [both]), _graph(nodes, [bidirectional])])

        self.assertEqual(len(merged["edges"]), 1)
        self.assertEqual(merged["edges"][0]["direction"], "bidirectional")

    def test_normalization_preserves_input_and_winning_edge_metadata(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        weaker = {**_edge("domain:auth", "domain:billing", "cross_domain"),
                  "direction": "OUTBOUND", "weight": 0.2, "description": "weak"}
        stronger = {**weaker, "direction": "to", "weight": 0.9, "description": "strong"}
        backward = {**weaker, "direction": "INBOUND", "weight": 0.1}
        graphs = [_graph(nodes, [weaker, backward]), _graph(nodes, [stronger])]
        original = deepcopy(graphs)

        merged, _, _ = msg.merge_graphs(graphs)

        self.assertEqual(graphs, original)
        self.assertEqual(len(merged["edges"]), 2)
        forward = next(edge for edge in merged["edges"] if edge["direction"] == "forward")
        self.assertEqual(forward, {**stronger, "direction": "forward"})
        self.assertIsNot(forward, stronger)

    def test_all_direction_aliases_match_their_canonical_identity(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        for direction, aliases in {
            "forward": ("to", "outbound", "FORWARD"),
            "backward": ("from", "inbound", "BACKWARD"),
            "bidirectional": ("both", "mutual", "BIDIRECTIONAL"),
        }.items():
            with self.subTest(direction=direction):
                edges = [{**_edge("domain:auth", "domain:billing", "cross_domain"),
                          "direction": alias} for alias in (*aliases, direction)]
                merged, _, dropped = msg.merge_graphs([_graph(nodes, edges)])
                self.assertEqual(dropped, [])
                self.assertEqual(len(merged["edges"]), 1)
                self.assertEqual(merged["edges"][0]["direction"], direction)

    def test_combining_tour_steps_preserves_input_collections(self) -> None:
        first = _graph([_node("domain:auth")], [])
        second = _graph([_node("domain:billing")], [])
        first["tour"] = [{"title": "Overview", "description": "First", "nodeIds": ["domain:auth"]}]
        second["tour"] = [{"title": "Overview", "description": "Second", "nodeIds": ["domain:billing"]}]
        graphs = [first, second]
        original = deepcopy(graphs)
        merged, _, _ = msg.merge_graphs(graphs)
        self.assertEqual(graphs, original)
        self.assertEqual(merged["tour"][0]["nodeIds"], ["domain:auth", "domain:billing"])
        repeated, _, _ = msg.merge_graphs([merged, *graphs])
        self.assertEqual(repeated, merged)


class TestBackwardDirectionAliases(unittest.TestCase):
    """Owning contract (packages/core/src/schema.ts DIRECTION_ALIASES):
    from/inbound mean "backward". Normalizing them to "forward" would
    reverse the edge's semantic direction before dedup."""

    def test_backward_aliases_normalize_to_backward_not_forward(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        for alias in ("from", "inbound", "INBOUND"):
            with self.subTest(alias=alias):
                edge = _edge("domain:auth", "domain:billing", "cross_domain")
                edge["direction"] = alias
                merged, _, _ = msg.merge_graphs([_graph(nodes, [edge])])
                self.assertEqual(merged["edges"][0]["direction"], "backward")

    def test_backward_alias_dedups_with_canonical_backward(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        alias = _edge("domain:auth", "domain:billing", "cross_domain")
        alias["direction"] = "from"
        canonical = _edge("domain:auth", "domain:billing", "cross_domain")
        canonical["direction"] = "backward"
        merged, _, _ = msg.merge_graphs([_graph(nodes, [alias, canonical])])
        self.assertEqual(len(merged["edges"]), 1)
        self.assertEqual(merged["edges"][0]["direction"], "backward")

    def test_invalid_direction_stops_merge_without_mutating_input(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        for direction in ("bogus", " ", "sideways"):
            with self.subTest(direction=direction):
                edge = {**_edge("domain:auth", "domain:billing", "cross_domain"),
                        "direction": direction}
                graph = _graph(nodes, [edge])
                original = deepcopy(graph)
                with self.assertRaisesRegex(ValueError, "Invalid edge direction"):
                    msg.merge_graphs([graph])
                self.assertEqual(graph, original)

    def test_missing_direction_defaults_to_forward(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        edge = _edge("domain:auth", "domain:billing", "cross_domain")
        edge.pop("direction", None)
        merged, _, _ = msg.merge_graphs([_graph(nodes, [edge])])
        self.assertEqual(merged["edges"][0].get("direction"), "forward")

    def test_from_alias_does_not_collapse_into_forward(self) -> None:
        nodes = [_node("domain:auth"), _node("domain:billing")]
        backward = _edge("domain:auth", "domain:billing", "cross_domain")
        backward["direction"] = "from"
        forward = _edge("domain:auth", "domain:billing", "cross_domain")
        merged, _, _ = msg.merge_graphs([_graph(nodes, [backward, forward])])
        self.assertEqual(
            sorted(e["direction"] for e in merged["edges"]),
            ["backward", "forward"],
        )


class TestStructuralEdgeDrops(unittest.TestCase):
    def test_structural_drop_emits_warning_and_is_recorded(self) -> None:
        g = _graph([_node("domain:auth")], [_edge("domain:auth", "flow:login", "contains_flow")])
        merged, report, dropped = msg.merge_graphs([g])

        self.assertEqual(merged["edges"], [])
        self.assertEqual(len(dropped), 1)
        self.assertEqual(dropped[0]["type"], "contains_flow")
        self.assertIn("target 'flow:login'", dropped[0]["missing"][0])
        warnings = [line for line in report if line.startswith("Warning: dropped structural edge")]
        self.assertEqual(len(warnings), 1)
        self.assertIn("contains_flow", warnings[0])

    def test_non_structural_drop_stays_in_could_not_fix(self) -> None:
        g = _graph([_node("domain:auth")], [_edge("domain:auth", "file:gone.py", "related")])
        merged, report, dropped = msg.merge_graphs([g])

        self.assertEqual(len(dropped), 1)
        self.assertFalse(any(line.startswith("Warning: dropped structural edge") for line in report))
        self.assertTrue(any("Could not fix" in line for line in report))

    def test_valid_edges_are_untouched(self) -> None:
        g = _graph(
            [_node("domain:auth"), _node("flow:login")],
            [_edge("domain:auth", "flow:login", "contains_flow")],
        )
        merged, _report, dropped = msg.merge_graphs([g])
        self.assertEqual(len(merged["edges"]), 1)
        self.assertEqual(dropped, [])


class TestCrossRunRecovery(unittest.TestCase):
    def test_dropped_structural_edge_recovers_when_endpoint_arrives(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "merge-report.json"

            # Run 1: cross_domain edge whose target subdomain doesn't exist yet.
            g1 = _graph([_node("domain:auth")], [_edge("domain:auth", "domain:billing", "cross_domain")])
            merged1, _r1, dropped1 = msg.merge_graphs([g1])
            msg.write_merge_report(report_path, merged1, dropped1, 0)

            # Run 2: the billing subdomain graph has arrived; the pending edge
            # is re-injected exactly the way main() does it.
            pending = msg.load_pending_structural_edges(report_path)
            self.assertEqual(len(pending), 1)
            self.assertNotIn("missing", pending[0])

            g2 = _graph([_node("domain:auth"), _node("domain:billing")], [])
            merged2, _r2, dropped2 = msg.merge_graphs([g2, {"nodes": [], "edges": pending}])

            self.assertEqual(dropped2, [])
            self.assertEqual(len(merged2["edges"]), 1)
            self.assertEqual(merged2["edges"][0]["type"], "cross_domain")

    def test_non_structural_dropped_edges_are_not_retried(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "merge-report.json"
            g = _graph([_node("domain:auth")], [_edge("domain:auth", "file:gone.py", "related")])
            merged, _report, dropped = msg.merge_graphs([g])
            msg.write_merge_report(report_path, merged, dropped, 0)

            # The related edge is persisted for investigation but not re-injected.
            data = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertEqual(len(data["droppedEdges"]), 1)
            self.assertEqual(msg.load_pending_structural_edges(report_path), [])

    def test_missing_report_has_no_pending_and_corrupt_report_stops_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "merge-report.json"
            self.assertEqual(msg.load_pending_structural_edges(missing), [])
            missing.write_text("{not json", encoding="utf-8")
            with self.assertRaises(json.JSONDecodeError):
                msg.load_pending_structural_edges(missing)


class TestSubdomainPublication(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.directory = self.root / ".ua"
        self.directory.mkdir()
        self.previous_values = {
            "knowledge-graph.json": _graph([_node("domain:auth")], []),
            "merge-report.json": {"droppedEdges": [_edge("domain:auth", "domain:billing", "cross_domain")]},
        }
        self.next_values = {
            "knowledge-graph.json": _graph([_node("domain:auth"), _node("domain:billing")],
                                           [_edge("domain:auth", "domain:billing", "cross_domain")]),
            "merge-report.json": {"droppedEdges": [], "recoveredStructuralEdges": 1},
        }
        self.previous = {name: json.dumps(value) + "\r\n" for name, value in self.previous_values.items()}
        for name, text in self.previous.items():
            (self.directory / name).write_bytes(text.encode("utf-8"))

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def stage(self) -> dict[str, Any]:
        return msg.stage_publication(self.directory, self.previous, self.next_values)

    def assert_previous(self) -> None:
        for name, text in self.previous.items():
            self.assertEqual((self.directory / name).read_bytes(), text.encode("utf-8"))

    def test_commits_both_artifacts_and_removes_the_shared_journal(self) -> None:
        journal = self.stage()
        msg.commit_publication(self.directory)
        for name in msg.PUBLICATION_NAMES:
            self.assertEqual(msg.read_artifact(self.directory / name), journal["next"][name])
        self.assertFalse((self.directory / "publication.json").exists())
        self.assertFalse(msg.recover_publication(self.directory))

    def test_non_finite_artifact_numbers_fail_before_staging(self) -> None:
        for value in (float("inf"), float("-inf"), float("nan"), 10 ** 400):
            with self.subTest(value=value):
                self.next_values["knowledge-graph.json"]["value"] = value
                with self.assertRaises(ValueError):
                    self.stage()
                self.assert_previous()
                self.assertFalse((self.directory / "publication.json").exists())

    def test_cli_recovers_each_interrupted_phase_and_preserves_original_bytes(self) -> None:
        for count in range(3):
            with self.subTest(replaced=count):
                journal = self.stage()
                for name in msg.PUBLICATION_NAMES[:count]:
                    msg.atomic_write(self.directory / name, journal["next"][name])
                result = subprocess.run([sys.executable, str(_MODULE_PATH), str(self.root), "--recover"],
                                        capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assert_previous()
                self.assertFalse((self.directory / "publication.json").exists())

    def test_recovery_removes_artifacts_absent_before_the_transaction(self) -> None:
        for name in msg.PUBLICATION_NAMES:
            (self.directory / name).unlink()
        journal = msg.stage_publication(self.directory, dict.fromkeys(msg.PUBLICATION_NAMES), self.next_values)
        for name in msg.PUBLICATION_NAMES:
            msg.atomic_write(self.directory / name, journal["next"][name])
        self.assertTrue(msg.recover_publication(self.directory))
        self.assertTrue(all(not (self.directory / name).exists() for name in msg.PUBLICATION_NAMES))

    def test_existing_publication_prevents_a_second_merge(self) -> None:
        self.stage()
        original = (self.directory / "publication.json").read_bytes()
        with self.assertRaisesRegex(ValueError, "publication is incomplete"):
            self.stage()
        result = subprocess.run([sys.executable, str(_MODULE_PATH), str(self.root)],
                                capture_output=True, text=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("publication is incomplete", result.stderr)
        self.assertEqual((self.directory / "publication.json").read_bytes(), original)
        self.assert_previous()

    def test_concurrent_edit_before_staging_leaves_no_journal(self) -> None:
        path = self.directory / "knowledge-graph.json"
        path.write_text(json.dumps(_graph([_node("domain:edited")], [])), encoding="utf-8")
        edited = path.read_bytes()
        with self.assertRaisesRegex(ValueError, "Concurrent edit"):
            self.stage()
        self.assertEqual(path.read_bytes(), edited)
        self.assertFalse((self.directory / "publication.json").exists())

    def test_recovery_preserves_later_edits_and_the_transaction_evidence(self) -> None:
        journal = self.stage()
        msg.atomic_write(self.directory / "merge-report.json", journal["next"]["merge-report.json"])
        graph = self.directory / "knowledge-graph.json"
        graph.write_text(json.dumps(_graph([_node("domain:edited")], [])), encoding="utf-8")
        edited = graph.read_bytes()
        with self.assertRaisesRegex(ValueError, "Concurrent edit"):
            msg.recover_publication(self.directory)
        self.assertEqual(graph.read_bytes(), edited)
        self.assertEqual(msg.read_artifact(self.directory / "merge-report.json"), journal["next"]["merge-report.json"])
        self.assertTrue((self.directory / "publication.json").exists())

    def test_readonly_report_fails_before_publishing_or_staging(self) -> None:
        if os.name == "posix" and os.geteuid() == 0:
            self.skipTest("Requires filesystem permission enforcement for a non-root user")
        report = self.directory / "merge-report.json"
        report.chmod(0o444)
        try:
            with self.assertRaises(PermissionError):
                self.stage()
            self.assert_previous()
            self.assertFalse((self.directory / "publication.json").exists())
        finally:
            report.chmod(0o644)

    def test_obstructed_target_retains_recovery_evidence(self) -> None:
        self.stage()
        path = self.directory / "merge-report.json"
        before = path.read_bytes()
        path.unlink()
        path.mkdir()
        with self.assertRaisesRegex(ValueError, "not a regular file"):
            msg.commit_publication(self.directory)
        self.assertEqual(msg.read_artifact(self.directory / "knowledge-graph.json"), self.previous["knowledge-graph.json"])
        self.assertTrue((self.directory / "publication.json").exists())
        path.rmdir()
        path.write_bytes(before)
        self.assertTrue(msg.recover_publication(self.directory))
        self.assert_previous()

    def test_recovery_checks_all_file_permissions_before_restoring_either_artifact(self) -> None:
        if os.name == "posix" and os.geteuid() == 0:
            self.skipTest("Requires filesystem permission enforcement for a non-root user")
        journal = self.stage()
        for name in msg.PUBLICATION_NAMES:
            msg.atomic_write(self.directory / name, journal["next"][name])
        report = self.directory / "merge-report.json"
        report.chmod(0o444)
        try:
            with self.assertRaises(PermissionError):
                msg.recover_publication(self.directory)
            for name in msg.PUBLICATION_NAMES:
                self.assertEqual(msg.read_artifact(self.directory / name), journal["next"][name])
            self.assertTrue((self.directory / "publication.json").exists())
        finally:
            report.chmod(0o644)
        self.assertTrue(msg.recover_publication(self.directory))
        self.assert_previous()

    @unittest.skipUnless(os.name == "posix", "Requires POSIX file size limits")
    def test_real_write_limit_interrupts_second_artifact_without_truncating_main_graph(self) -> None:
        import resource

        journal = self.stage()
        limit = len(journal["next"]["merge-report.json"].encode("utf-8")) + 32
        self.assertGreater(len(journal["next"]["knowledge-graph.json"].encode("utf-8")), limit)

        def restrict_file_size() -> None:
            resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))

        command = "import runpy,sys; from pathlib import Path; runpy.run_path(sys.argv[1])['commit_publication'](Path(sys.argv[2]))"
        result = subprocess.run([sys.executable, "-c", command, str(_MODULE_PATH), str(self.directory)],
                                capture_output=True, text=True, check=False, preexec_fn=restrict_file_size)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(msg.read_artifact(self.directory / "knowledge-graph.json"), self.previous["knowledge-graph.json"])
        self.assertEqual(msg.read_artifact(self.directory / "merge-report.json"), journal["next"]["merge-report.json"])
        self.assertTrue((self.directory / "publication.json").exists())
        self.assertTrue(msg.recover_publication(self.directory))
        self.assert_previous()

    def test_invalid_journal_inventory_never_writes_outside_its_two_artifacts(self) -> None:
        journal = self.stage()
        journal["previous"]["../unowned.json"] = None
        journal["next"]["../unowned.json"] = "{}"
        path = self.directory / "publication.json"
        path.write_text(json.dumps(journal), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Invalid subdomain publication journal"):
            msg.recover_publication(self.directory)
        self.assert_previous()
        self.assertTrue(path.exists())
        self.assertFalse((self.root / "unowned.json").exists())


if __name__ == "__main__":
    unittest.main()
