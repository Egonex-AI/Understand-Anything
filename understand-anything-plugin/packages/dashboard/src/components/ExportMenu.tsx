import { useEffect, useRef } from "react";
import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import type { KnowledgeGraph } from "@understand-anything/core/types";
import { filterNodes, filterEdges } from "../utils/filters";

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

type Box = { x: number; y: number; w: number; h: number };

/** `value` shortened with an ellipsis to fit `width` pixels at font size `size` (about half an em per character). */
const CHAR_EM = 0.54;

function fit(value: string, width: number, size: number): string {
  const max = Math.max(4, Math.floor(width / (size * CHAR_EM)));
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** `value` broken into at most `maxLines` lines that fit `width` pixels at font size `size`. */
function wrap(value: string, width: number, size: number, maxLines: number): string[] {
  if (maxLines <= 0) return [];
  const max = Math.max(4, Math.floor(width / (size * CHAR_EM)));
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= max) {
      line = next;
    } else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines.map((l) => fit(l, width, size));
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1];
  kept[maxLines - 1] = last.length + 1 > max ? `${last.slice(0, max - 1)}…` : `${last}…`;
  return kept.map((l) => fit(l, width, size));
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function ExportMenu() {
  const graph = useDashboardStore((s) => s.graph);
  const nodeIdToLayerIds = useDashboardStore((s) => s.nodeIdToLayerIds);
  const filters = useDashboardStore((s) => s.filters);
  const exportMenuOpen = useDashboardStore((s) => s.exportMenuOpen);
  const toggleExportMenu = useDashboardStore((s) => s.toggleExportMenu);
  const reactFlowInstance = useDashboardStore((s) => s.reactFlowInstance);
  const persona = useDashboardStore((s) => s.persona);
  const { t } = useI18n();

  const containerRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        if (exportMenuOpen) {
          toggleExportMenu();
        }
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [exportMenuOpen, toggleExportMenu]);

  const buildCleanSvg = () => {
    if (!reactFlowInstance) return null;

    const nodes = reactFlowInstance.getNodes().filter((n) => !n.hidden && n.type !== "group");
    if (nodes.length === 0) return null;

    // Children of an expanded folder or cluster are positioned relative to it; draw everything in graph space.
    const boxes = new Map<string, Box>();
    for (const n of nodes) {
      const at = reactFlowInstance.getInternalNode(n.id)?.internals.positionAbsolute ?? n.position;
      boxes.set(n.id, {
        x: at.x,
        y: at.y,
        w: n.measured?.width ?? n.width ?? 200,
        h: n.measured?.height ?? n.height ?? 80,
      });
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of boxes.values()) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }

    const padding = 40;
    const width = Math.ceil(maxX - minX + padding * 2);
    const height = Math.ceil(maxY - minY + padding * 2);
    const ox = -minX + padding;
    const oy = -minY + padding;
    const text = (x: number, y: number, size: number, fill: string, value: string, weight = 400) =>
      `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(value)}</text>`;

    const corner = (right: number, y: number, value: string) =>
      `<text x="${right}" y="${y}" font-size="9" fill="#8c7d6e" text-anchor="end">${escapeXml(value)}</text>`;

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
    svg += `<rect width="100%" height="100%" fill="#0a0a0a"/>`;
    svg += `<g font-family="Inter, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif">`;

    // Folders and clusters first, as frames behind the files inside them.
    for (const n of nodes) {
      if (n.type !== "container") continue;
      const b = boxes.get(n.id)!;
      const d = n.data as { name?: string; childCount?: number };
      const name = d.name === "~" ? "(root)" : String(d.name ?? n.id);
      svg += `<rect x="${b.x + ox}" y="${b.y + oy}" width="${b.w}" height="${b.h}" rx="10" fill="rgba(255,255,255,0.02)" stroke="rgba(212,165,116,0.28)" stroke-dasharray="5 4"/>`;
      svg += text(b.x + ox + 12, b.y + oy + 20, 12, "#a39787", fit(`${name}${d.childCount ? ` · ${d.childCount}` : ""}`, b.w - 24, 12), 600);
    }

    for (const edge of reactFlowInstance.getEdges()) {
      if (edge.hidden) continue;
      const s = boxes.get(edge.source);
      const t = boxes.get(edge.target);
      if (!s || !t) continue;
      svg += `<line x1="${s.x + s.w / 2 + ox}" y1="${s.y + s.h / 2 + oy}" x2="${t.x + t.w / 2 + ox}" y2="${t.y + t.h / 2 + oy}" stroke="rgba(212,165,116,0.3)" stroke-width="1.5"/>`;
    }

    for (const n of nodes) {
      if (n.type === "container") continue;
      const b = boxes.get(n.id)!;
      const x = b.x + ox;
      const y = b.y + oy;
      const inner = b.w - 24;
      const d = n.data as Record<string, unknown>;
      svg += `<rect x="${x}" y="${y}" width="${b.w}" height="${b.h}" rx="8" fill="#1a1a1a" stroke="rgba(212,165,116,0.25)" stroke-width="1"/>`;
      if (n.type === "layer-cluster") {
        // A layer: its name, what it is for, and how many files it holds.
        svg += text(x + 12, y + 18, 10, "#d4a574", "LAYER");
        if (d.aggregateComplexity) svg += corner(x + b.w - 12, y + 18, String(d.aggregateComplexity));
        svg += text(x + 12, y + 38, 15, "#f5f0eb", fit(String(d.layerName ?? n.id), inner, 15), 600);
        wrap(String(d.layerDescription ?? ""), inner, 11, Math.max(0, Math.floor((b.h - 78) / 15))).forEach((line, i) => {
          svg += text(x + 12, y + 58 + i * 15, 11, "#a39787", line);
        });
        if (typeof d.fileCount === "number") svg += text(x + 12, y + b.h - 12, 10, "#8c7d6e", `${d.fileCount} files`);
      } else if (typeof d.label === "string") {
        // A file, class or function: its kind, name and summary.
        const kind = typeof d.nodeType === "string" ? d.nodeType.toUpperCase() : "";
        if (kind) svg += text(x + 10, y + 15, 9, "#d4a574", kind);
        if (d.complexity) svg += corner(x + b.w - 10, y + 15, String(d.complexity));
        svg += text(x + 10, y + (kind ? 31 : 22), 12, "#f5f0eb", fit(d.label, b.w - 20, 12), 600);
        wrap(String(d.summary ?? ""), b.w - 20, 10, Math.max(0, Math.floor((b.h - 42) / 13))).forEach((line, i) => {
          svg += text(x + 10, y + 46 + i * 13, 10, "#a39787", line);
        });
      } else {
        const label = String(d.label ?? d.layerName ?? d.name ?? d.targetLayerName ?? n.id);
        svg += `<text x="${x + b.w / 2}" y="${y + b.h / 2}" fill="#d4a574" text-anchor="middle" dominant-baseline="middle" font-size="12">${escapeXml(fit(label, inner, 12))}</text>`;
      }
    }

    svg += `</g></svg>`;
    return { svgContent: svg, width, height };
  };

  const exportPNG = async () => {
    if (!reactFlowInstance) {
      alert("Graph not ready for export");
      return;
    }

    try {
      const result = buildCleanSvg();
      if (!result) {
        alert("No nodes to export");
        return;
      }

      const { svgContent, width, height } = result;
      const svgBlob = new Blob([svgContent], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);

      const img = new Image();
      img.onerror = () => {
        URL.revokeObjectURL(url);
        alert("Failed to export PNG: could not render graph as image.");
      };
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = width * 2;
        canvas.height = height * 2;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(url);
          alert("Failed to create canvas context");
          return;
        }
        ctx.drawImage(img, 0, 0, width * 2, height * 2);
        URL.revokeObjectURL(url);

        const filename = `${graph?.project.name ?? "knowledge-graph"}-export.png`;
        canvas.toBlob((blob) => {
          if (blob) {
            downloadBlob(blob, filename);
            toggleExportMenu();
          } else {
            alert("Failed to export PNG: image encoding failed.");
          }
        }, "image/png");
      };
      img.src = url;
    } catch (error) {
      console.error("PNG export failed:", error);
      alert(`Failed to export PNG: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const exportSVG = () => {
    if (!reactFlowInstance) {
      alert("Graph not ready for export");
      return;
    }

    try {
      const result = buildCleanSvg();
      if (!result) {
        alert("No nodes to export");
        return;
      }

      const blob = new Blob([result.svgContent], { type: "image/svg+xml;charset=utf-8" });
      const filename = `${graph?.project.name ?? "knowledge-graph"}-export.svg`;
      downloadBlob(blob, filename);
      toggleExportMenu();
    } catch (error) {
      console.error("SVG export failed:", error);
      alert(`Failed to export SVG: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const exportJSON = () => {
    if (!graph) {
      alert("No graph loaded");
      return;
    }

    try {
      // Apply persona and filters to create filtered graph
      // Non-technical persona: hide function/class sub-nodes, keep everything else
      const subFileTypes = new Set(["function", "class"]);
      let filteredGraphNodes = persona === "non-technical"
        ? graph.nodes.filter((n) => !subFileTypes.has(n.type))
        : graph.nodes;

      filteredGraphNodes = filterNodes(filteredGraphNodes, nodeIdToLayerIds, filters);
      const filteredNodeIds = new Set(filteredGraphNodes.map((n) => n.id));

      let filteredGraphEdges = graph.edges.filter(
        (e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target)
      );
      filteredGraphEdges = filterEdges(filteredGraphEdges, filteredNodeIds, filters);

      const filteredGraph: KnowledgeGraph = {
        ...graph,
        nodes: filteredGraphNodes,
        edges: filteredGraphEdges,
      };

      const json = JSON.stringify(filteredGraph, null, 2);
      const blob = new Blob([json], { type: "application/json" });
      const filename = `${graph.project.name ?? "knowledge-graph"}-export.json`;
      downloadBlob(blob, filename);
      toggleExportMenu();
    } catch (error) {
      console.error("JSON export failed:", error);
      alert(`Failed to export JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        onClick={toggleExportMenu}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm bg-elevated text-text-secondary hover:text-text-primary transition-colors"
        title={t.export.title}
      >
        <svg
          className="w-4 h-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
          />
        </svg>
        {t.export.label}
      </button>

      {exportMenuOpen && (
        <div className="absolute right-0 top-full mt-2 w-52 glass rounded-lg shadow-xl overflow-hidden animate-fade-slide-in z-50">
          <div className="p-2">
            <button
              onClick={exportPNG}
              disabled={!reactFlowInstance}
              className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-elevated transition-colors rounded-lg text-left disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
              <span>{t.export.asPNG}</span>
            </button>
            <button
              onClick={exportSVG}
              disabled={!reactFlowInstance}
              className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-elevated transition-colors rounded-lg text-left disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21a4 4 0 01-4-4V5a2 2 0 012-2h4a2 2 0 012 2v12a4 4 0 01-4 4zm0 0h12a2 2 0 002-2v-4a2 2 0 00-2-2h-2.343M11 7.343l1.657-1.657a2 2 0 012.828 0l2.829 2.829a2 2 0 010 2.828l-8.486 8.485M7 17h.01" />
              </svg>
              <span>{t.export.asSVG}</span>
            </button>
            <button
              onClick={exportJSON}
              disabled={!graph}
              className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-elevated transition-colors rounded-lg text-left disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4" />
              </svg>
              <span>{t.export.asJSON}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
