import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AnalysisReport } from "@understand-anything/core/types";
import AnalysisBanner from "../components/AnalysisBanner";
import { I18nProvider } from "../contexts/I18nContext";

const report: AnalysisReport = {
  version: 1, runId: "current-run", status: "partial",
  expectedFiles: ["a.ts", "b.ts"], completedFiles: ["a.ts"],
  failures: [{ stage: "file-analysis", filePath: "b.ts", message: "Agent timed out" }, { stage: "tour", message: "Tour failed" }],
};
const render = (analysis?: AnalysisReport) => renderToStaticMarkup(createElement(I18nProvider, {
  language: "zh", children: createElement(AnalysisBanner, { analysis }),
}));

describe("analysis completion banner", () => {
  it("renders durable coverage, failed files, phases and retry guidance after a reload", () => {
    const html = render(JSON.parse(JSON.stringify(report)));
    for (const text of ['role="status"', "分析部分完成", "1/2", "b.ts", "Agent timed out", "导览生成", "Tour failed", "/understand"]) expect(html).toContain(text);
  });
  it("removes the warning after successful completion", () => {
    expect(render({ ...report, status: "complete", completedFiles: report.expectedFiles, failures: [] })).toBe("");
    expect(render()).toBe("");
  });
});
