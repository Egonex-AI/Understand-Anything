import json
import os
import sys
from collections import Counter
from math import isfinite
from pathlib import Path
from typing import Any
from uuid import uuid4


def resolve_ua_dir(root: Path) -> Path:
    """Mirror core resolveUaDir: legacy .understand-anything/ wins if present."""
    legacy = root / ".understand-anything"
    return legacy if legacy.is_dir() else root / ".ua"

# Edge types that carry the domain hierarchy. Dropping one of these changes
# downstream graph traversal (unlike a routine `related` edge), so they are
# warned about loudly and re-tried on later runs via merge-report.json —
# subdomain graph files are cleaned up after assembly, so a drop would
# otherwise be permanent even once the missing endpoint's subdomain arrives.
STRUCTURAL_EDGE_TYPES = {"contains_flow", "flow_step", "cross_domain"}
PUBLICATION_NAMES = ("merge-report.json", "knowledge-graph.json")
PUBLICATION_JOURNAL = "publication.json"


# 与 core schema 的 DIRECTION_ALIASES 保持一致。
_DIRECTION_ALIASES: dict[str, str] = {
    "to": "forward",
    "outbound": "forward",
    "from": "backward",
    "inbound": "backward",
    "both": "bidirectional",
    "mutual": "bidirectional",
}


def normalize_direction(value: Any) -> str:
    """按照 core schema 归一化方向，在发布前拒绝非法值。"""
    if not isinstance(value, str) or not value:
        return "forward"
    candidate = value.lower()
    direction = _DIRECTION_ALIASES.get(candidate, candidate)
    if direction not in {"forward", "backward", "bidirectional"}:
        raise ValueError(f"Invalid edge direction: {value!r}")
    return direction


def edge_key(edge: dict[str, Any]) -> tuple[str, str, str, str]:
    """合并和恢复统计使用同一关系身份。"""
    return (
        edge.get("source", ""),
        edge.get("target", ""),
        edge.get("type", ""),
        normalize_direction(edge.get("direction")),
    )


def _num(v: Any) -> float:
    """Coerce a value to float for safe comparison (handles string weights)."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def parse_finite_number(value: str) -> float:
    number = float(value)
    if not isfinite(number):
        raise ValueError(f"JSON number is not finite: {value}")
    return number


def reject_json_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def parse_finite_integer(value: str) -> int:
    parse_finite_number(value)
    return int(value)


def load_json(content: str) -> Any:
    return json.loads(content, parse_float=parse_finite_number, parse_int=parse_finite_integer, parse_constant=reject_json_constant)


def load_graph(path: Path) -> dict[str, Any]:
    """完整读取输入，非法图谱必须在发布前停止处理。"""
    data = load_json(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Invalid graph {path}: expected graph object")
    for name in ("nodes", "edges", "layers", "tour"):
        items = data.get(name, [] if name in {"layers", "tour"} else None)
        if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
            raise ValueError(f"Invalid graph {path}: expected {name} object array")
    if not isinstance(data.get("project", {}), dict):
        raise ValueError(f"Invalid graph {path}: expected project object")
    return data


def merge_graphs(graphs: list[dict[str, Any]]) -> tuple[dict[str, Any], list[str], list[dict[str, Any]]]:
    """Merge multiple knowledge graph dicts into one.

    Returns (merged, report_lines, dropped_edges) — dropped_edges holds the
    full edge dicts that were removed for missing endpoints, each with an
    extra "missing" key naming which endpoint(s) were absent.
    """

    # ── Pattern counters for "Fixed" report ──────────────────────────
    node_dedup_by_type: Counter[str] = Counter()

    # ── Detail lists for "Could not fix" report ──────────────────────
    unfixable: list[str] = []

    total_input_nodes = sum(len(g.get("nodes", [])) for g in graphs)
    total_input_edges = sum(len(g.get("edges", [])) for g in graphs)

    # ── Nodes: deduplicate by id, later occurrence wins ───────────────
    nodes_by_id: dict[str, dict] = {}
    for g in graphs:
        for node in g.get("nodes", []):
            nid = node.get("id")
            if not nid:
                unfixable.append(f"Node with no 'id' (name={node.get('name', '?')}, type={node.get('type', '?')})")
                continue
            if nid in nodes_by_id:
                node_type = node.get("type", "?")
                node_dedup_by_type[node_type] += 1
            nodes_by_id[nid] = node

    # 方向参与关系身份；同一关系保留权重最高的记录。
    edge_dedup_count = 0
    edges_by_key: dict[tuple[str, str, str, str], dict] = {}
    for g in graphs:
        for edge in g.get("edges", []):
            key = edge_key(edge)
            normalized = {**edge, "direction": key[3]}
            existing = edges_by_key.get(key)
            if existing is None:
                edges_by_key[key] = normalized
            else:
                edge_dedup_count += 1
                if _num(normalized.get("weight", 0)) > _num(existing.get("weight", 0)):
                    edges_by_key[key] = normalized

    # Drop edges referencing missing nodes
    node_ids = set(nodes_by_id.keys())
    valid_edges: list[dict] = []
    dropped_edges: list[dict[str, Any]] = []
    structural_warnings: list[str] = []
    for e in edges_by_key.values():
        src, tgt = e.get("source", ""), e.get("target", "")
        if src in node_ids and tgt in node_ids:
            valid_edges.append(e)
        else:
            missing = []
            if src not in node_ids:
                missing.append(f"source '{src}'")
            if tgt not in node_ids:
                missing.append(f"target '{tgt}'")
            etype = e.get("type", "?")
            dropped_edges.append({**e, "missing": missing})
            if etype in STRUCTURAL_EDGE_TYPES:
                structural_warnings.append(
                    f"Warning: dropped structural edge {src} → {tgt} ({etype}), "
                    f"missing {', '.join(missing)} — will retry on the next merge run"
                )
            else:
                unfixable.append(f"Edge {src} → {tgt} ({etype}): dropped, missing {', '.join(missing)}")

    # ── Layers: merge by id, union nodeIds ────────────────────────────
    layers_by_id: dict[str, dict] = {}
    for g in graphs:
        for layer in g.get("layers", []):
            lid = layer.get("id", "")
            if lid in layers_by_id:
                existing_ids = set(layers_by_id[lid].get("nodeIds", []))
                existing_ids.update(layer.get("nodeIds", []))
                layers_by_id[lid]["nodeIds"] = list(existing_ids)
            else:
                layers_by_id[lid] = {**layer}

    # Drop dangling layer nodeIds
    dropped_layer_refs = 0
    for layer in layers_by_id.values():
        before = len(layer.get("nodeIds", []))
        layer["nodeIds"] = [nid for nid in layer.get("nodeIds", []) if nid in node_ids]
        diff = before - len(layer["nodeIds"])
        if diff:
            dropped_layer_refs += diff

    # ── Tour: concatenate, merge steps with same title ─────────────────
    all_tour_steps: list[dict] = []
    title_to_step: dict[str, dict] = {}
    for g in graphs:
        for step in g.get("tour", []):
            title = step.get("title", "")
            if title in title_to_step:
                # Merge nodeIds from duplicate-titled steps (e.g. both
                # subdomains produce a "Project Overview" step 1)
                existing = title_to_step[title]
                for nid in step.get("nodeIds", []):
                    if nid not in existing.get("nodeIds", []):
                        existing.setdefault("nodeIds", []).append(nid)
                # Keep the longer description
                if len(step.get("description", "")) > len(existing.get("description", "")):
                    existing["description"] = step["description"]
            else:
                new_step = {**step, "nodeIds": list(step.get("nodeIds", []))}
                title_to_step[title] = new_step
                all_tour_steps.append(new_step)

    # Drop dangling tour nodeIds and re-number
    dropped_tour_refs = 0
    for i, step in enumerate(all_tour_steps, start=1):
        step["order"] = i
        before = len(step.get("nodeIds", []))
        step["nodeIds"] = [nid for nid in step.get("nodeIds", []) if nid in node_ids]
        diff = before - len(step["nodeIds"])
        if diff:
            dropped_tour_refs += diff

    # ── Project metadata: merge ───────────────────────────────────────
    languages: list[str] = []
    frameworks: list[str] = []
    descriptions: list[str] = []
    latest_at = ""
    latest_hash = ""
    project_name = ""

    for g in graphs:
        proj = g.get("project", {})
        project_name = proj.get("name", "") or project_name
        for lang in proj.get("languages", []):
            if lang not in languages:
                languages.append(lang)
        for fw in proj.get("frameworks", []):
            if fw not in frameworks:
                frameworks.append(fw)
        desc = proj.get("description", "")
        if desc and desc not in descriptions:
            descriptions.append(desc)
        analyzed = proj.get("analyzedAt", "")
        if analyzed > latest_at:
            latest_at = analyzed
            latest_hash = proj.get("gitCommitHash", latest_hash)

    # ── Build report ─────────────────────────────────────────────────
    report: list[str] = []
    report.append(f"Input: {total_input_nodes} nodes, {total_input_edges} edges (from {len(graphs)} graphs)")

    # Fixed section
    fixed_lines: list[str] = []
    if node_dedup_by_type:
        for ntype, count in node_dedup_by_type.most_common():
            fixed_lines.append(f"  {count:>4} × duplicate '{ntype}' nodes removed (kept later)")
    if edge_dedup_count:
        fixed_lines.append(f"  {edge_dedup_count:>4} × duplicate edges removed (kept higher weight)")
    if dropped_layer_refs:
        fixed_lines.append(f"  {dropped_layer_refs:>4} × dangling layer nodeId refs removed")
    if dropped_tour_refs:
        fixed_lines.append(f"  {dropped_tour_refs:>4} × dangling tour nodeId refs removed")

    if fixed_lines:
        total_fixed = sum(node_dedup_by_type.values()) + edge_dedup_count + dropped_layer_refs + dropped_tour_refs
        report.append("")
        report.append(f"Fixed ({total_fixed} corrections):")
        report.extend(fixed_lines)

    # Structural drops surface as loud warnings, not buried counters —
    # losing hierarchy/cross-domain edges changes downstream traversal.
    if structural_warnings:
        report.append("")
        report.extend(structural_warnings)

    # Could not fix section
    if unfixable:
        report.append("")
        report.append(f"Could not fix ({len(unfixable)} issues — needs agent review):")
        for detail in unfixable:
            report.append(f"  - {detail}")

    # Output stats
    report.append("")
    report.append(f"Output: {len(nodes_by_id)} nodes, {len(valid_edges)} edges, {len(layers_by_id)} layers, {len(all_tour_steps)} tour steps")

    merged: dict[str, Any] = {
        "version": "1.0.0",
        "project": {
            "name": project_name,
            "languages": languages,
            "frameworks": frameworks,
            "description": " | ".join(descriptions) if len(descriptions) > 1 else (descriptions[0] if descriptions else ""),
            "analyzedAt": latest_at,
            "gitCommitHash": latest_hash,
        },
        "nodes": list(nodes_by_id.values()),
        "edges": valid_edges,
        "layers": list(layers_by_id.values()),
        "tour": all_tour_steps,
    }

    return merged, report, dropped_edges


def load_pending_structural_edges(report_path: Path) -> list[dict[str, Any]]:
    """Read structural edges dropped by a previous run from merge-report.json.

    Subdomain graph files are cleaned up after assembly, so these edges only
    survive in the report — re-injecting them lets a later run resolve them
    once the missing endpoint's subdomain graph has been merged.
    """
    if not report_path.exists():
        return []
    data = load_json(report_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("droppedEdges"), list):
        raise ValueError(f"Invalid recovery report {report_path}: expected droppedEdges array")
    pending = []
    for entry in data["droppedEdges"]:
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid recovery report {report_path}: expected edge object")
        if entry.get("type") in STRUCTURAL_EDGE_TYPES:
            if any(not isinstance(entry.get(field), str) or not entry[field] for field in ("source", "target")):
                raise ValueError(f"Invalid recovery report {report_path}: missing edge endpoint")
            pending.append({k: v for k, v in entry.items() if k != "missing"})
    return pending


def build_merge_report(
    merged: dict[str, Any],
    dropped_edges: list[dict[str, Any]],
    recovered_count: int,
) -> dict[str, Any]:
    return {
        "generatedBy": "merge-subdomain-graphs.py",
        "output": {
            "nodes": len(merged.get("nodes", [])),
            "edges": len(merged.get("edges", [])),
            "layers": len(merged.get("layers", [])),
            "tourSteps": len(merged.get("tour", [])),
        },
        "recoveredStructuralEdges": recovered_count,
        "droppedEdges": dropped_edges,
    }


def read_artifact(path: Path) -> str | None:
    if not os.path.lexists(path):
        return None
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Publication target is not a regular file: {path}")
    return path.read_bytes().decode("utf-8")


def check_writable(path: Path) -> None:
    if read_artifact(path) is not None:
        # 同时遵守 POSIX 写权限和 Windows 只读属性，不通过替换绕过只读文件。
        descriptor = os.open(path, os.O_WRONLY | os.O_APPEND)
        os.close(descriptor)


def sync_directory(directory: Path) -> None:
    if sys.platform != "win32":
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def write_durable(path: Path, content: str) -> None:
    with path.open("xb") as stream:
        stream.write(content.encode("utf-8"))
        stream.flush()
        os.fsync(stream.fileno())


def atomic_write(path: Path, content: str) -> None:
    check_writable(path)
    pending = path.with_name(f".{path.name}.pending-{uuid4()}")
    try:
        write_durable(pending, content)
        os.replace(pending, path)
        sync_directory(path.parent)
    finally:
        pending.unlink(missing_ok=True)


def write_merge_report(report_path: Path, merged: dict[str, Any], dropped_edges: list[dict[str, Any]], recovered_count: int) -> None:
    atomic_write(report_path, json.dumps(build_merge_report(merged, dropped_edges, recovered_count), indent=2, ensure_ascii=False, allow_nan=False))


def validate_publication(journal: Any) -> dict[str, Any]:
    expected = set(PUBLICATION_NAMES)
    if (not isinstance(journal, dict) or journal.get("version") != 2
            or journal.get("kind") != "subdomain-merge"
            or not isinstance(journal.get("previous"), dict) or set(journal["previous"]) != expected
            or not isinstance(journal.get("next"), dict) or set(journal["next"]) != expected):
        raise ValueError("Invalid subdomain publication journal; use the matching recovery entry point")
    for name in PUBLICATION_NAMES:
        for phase in ("previous", "next"):
            content = journal[phase][name]
            if phase == "previous" and content is None:
                continue
            if not isinstance(content, str):
                raise ValueError("Invalid subdomain publication artifact")
            value = load_json(content)
            fields = ("nodes", "edges") if name == "knowledge-graph.json" else ("droppedEdges",)
            if not isinstance(value, dict) or any(not isinstance(value.get(field), list)
                    or any(not isinstance(item, dict) for item in value[field]) for field in fields):
                raise ValueError(f"Invalid subdomain publication artifact: {name}")
    return journal


def assert_publication_complete(directory: Path) -> None:
    path = directory / PUBLICATION_JOURNAL
    if os.path.lexists(path):
        raise ValueError("Analysis publication is incomplete; after its process stops, run recover-publication.mjs before merging")


def stage_publication(directory: Path, previous: dict[str, str | None], artifacts: dict[str, Any]) -> dict[str, Any]:
    assert_publication_complete(directory)
    journal = validate_publication({
        "version": 2, "kind": "subdomain-merge", "previous": dict(previous),
        "next": {name: json.dumps(artifacts[name], indent=2, ensure_ascii=False, allow_nan=False) for name in PUBLICATION_NAMES},
    })
    for name in PUBLICATION_NAMES:
        if read_artifact(directory / name) != previous[name]:
            raise ValueError(f"Concurrent edit detected before publication: {name}")
        check_writable(directory / name)
    pending = directory / f".{PUBLICATION_JOURNAL}.pending-{uuid4()}"
    try:
        write_durable(pending, json.dumps(journal, ensure_ascii=False, allow_nan=False))
        # 完整日志原子占用共享发布标记，不能覆盖其他发布事务。
        os.link(pending, directory / PUBLICATION_JOURNAL)
        sync_directory(directory)
    finally:
        pending.unlink(missing_ok=True)
    return journal


def read_publication(directory: Path) -> dict[str, Any]:
    content = read_artifact(directory / PUBLICATION_JOURNAL)
    if content is None:
        raise ValueError("No subdomain publication journal")
    return validate_publication(load_json(content))


def check_publication_state(directory: Path, journal: dict[str, Any]) -> None:
    for name in PUBLICATION_NAMES:
        current = read_artifact(directory / name)
        if current not in (journal["previous"][name], journal["next"][name]):
            raise ValueError(f"Concurrent edit detected: {name}; publication journal retained")


def commit_publication(directory: Path) -> None:
    journal = read_publication(directory)
    check_publication_state(directory, journal)
    for name in PUBLICATION_NAMES:
        check_writable(directory / name)
    # 恢复报告先发布，主图最后发布；日志存在期间，读取方拒绝这批数据。
    for name in PUBLICATION_NAMES:
        check_publication_state(directory, journal)
        if read_artifact(directory / name) != journal["next"][name]:
            atomic_write(directory / name, journal["next"][name])
    if any(read_artifact(directory / name) != journal["next"][name] for name in PUBLICATION_NAMES):
        raise ValueError("Concurrent edit detected while completing publication; journal retained")
    (directory / PUBLICATION_JOURNAL).unlink()
    sync_directory(directory)


def recover_publication(directory: Path) -> bool:
    path = directory / PUBLICATION_JOURNAL
    if not os.path.lexists(path):
        return False
    journal = read_publication(directory)
    check_publication_state(directory, journal)
    for name in PUBLICATION_NAMES:
        if read_artifact(directory / name) != journal["previous"][name]:
            check_writable(directory / name)
    for name in reversed(PUBLICATION_NAMES):
        check_publication_state(directory, journal)
        previous = journal["previous"][name]
        if read_artifact(directory / name) == previous:
            continue
        if previous is None:
            (directory / name).unlink(missing_ok=True)
        else:
            atomic_write(directory / name, previous)
    if any(read_artifact(directory / name) != journal["previous"][name] for name in PUBLICATION_NAMES):
        raise ValueError("Concurrent edit detected while completing recovery; journal retained")
    path.unlink()
    sync_directory(directory)
    return True


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: python merge-subdomain-graphs.py <project-root> [--recover | file1.json file2.json ...]", file=sys.stderr)
        sys.exit(1)

    project_root = Path(sys.argv[1]).resolve()
    ua_dir = resolve_ua_dir(project_root)

    if not ua_dir.is_dir():
        print(f"Error: {ua_dir} does not exist", file=sys.stderr)
        sys.exit(1)

    if sys.argv[2:] == ["--recover"]:
        if recover_publication(ua_dir):
            print("Recovered the previous subdomain graph and merge report", file=sys.stderr)
        return
    assert_publication_complete(ua_dir)
    previous = {name: read_artifact(ua_dir / name) for name in PUBLICATION_NAMES}

    output_path = ua_dir / "knowledge-graph.json"

    # Determine which files to merge
    if len(sys.argv) > 2:
        # Explicit file list
        graph_files = [Path(f).resolve() for f in sys.argv[2:]]
    else:
        # Auto-discover subdomain graphs — exclude the main output file
        # to avoid self-merging on repeated runs
        graph_files = sorted(
            p for p in ua_dir.glob("*knowledge-graph*.json")
            if p.name != "knowledge-graph.json"
        )

    if not graph_files:
        print("No subdomain graphs found to merge", file=sys.stderr)
        sys.exit(0)

    print(f"Found {len(graph_files)} subdomain graphs:", file=sys.stderr)
    for f in graph_files:
        print(f"  - {f.name}", file=sys.stderr)

    # Load subdomain graphs
    graphs: list[dict[str, Any]] = []
    for f in graph_files:
        g = load_graph(f)
        graphs.append(g)
        node_count = len(g.get("nodes", []))
        edge_count = len(g.get("edges", []))
        print(f"    Loaded {f.name}: {node_count} nodes, {edge_count} edges", file=sys.stderr)

    # Load the existing main graph as base (if it exists)
    if output_path.exists():
        base = load_graph(output_path)
        node_count = len(base.get("nodes", []))
        edge_count = len(base.get("edges", []))
        print(f"    Loaded base knowledge-graph.json: {node_count} nodes, {edge_count} edges", file=sys.stderr)
        graphs.insert(0, base)

    # Re-inject structural edges a previous run had to drop; if their missing
    # endpoints have arrived in the meantime, this run resolves them.
    report_path = ua_dir / "merge-report.json"
    pending_edges = load_pending_structural_edges(report_path)
    if pending_edges:
        print(f"    Retrying {len(pending_edges)} structural edges dropped by a previous run", file=sys.stderr)
        graphs.append({"nodes": [], "edges": pending_edges})

    # Merge
    merged, report, dropped_edges = merge_graphs(graphs)

    # Print report
    print("", file=sys.stderr)
    for line in report:
        print(line, file=sys.stderr)

    # 每条恢复关系只计数一次，并保留方向差异。
    merged_edge_keys = {edge_key(edge) for edge in merged["edges"]}
    recovered = len({edge_key(edge) for edge in pending_edges} & merged_edge_keys)
    if recovered:
        print(f"Recovered {recovered} structural edges dropped by a previous run", file=sys.stderr)

    stage_publication(ua_dir, previous, {
        "knowledge-graph.json": merged,
        "merge-report.json": build_merge_report(merged, dropped_edges, recovered),
    })
    commit_publication(ua_dir)
    print(f"Merge report written to {report_path}", file=sys.stderr)

    size_kb = output_path.stat().st_size / 1024
    print(f"\nWritten to {output_path} ({size_kb:.0f} KB)", file=sys.stderr)


if __name__ == "__main__":
    main()
