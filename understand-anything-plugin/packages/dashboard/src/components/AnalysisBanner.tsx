import type { AnalysisReport } from "@understand-anything/core/types";
import { useI18n } from "../contexts/I18nContext";

export default function AnalysisBanner({ analysis }: { analysis?: AnalysisReport }) {
  const { t } = useI18n();
  if (!analysis || analysis.status !== "partial") return null;
  const coverage = t.analysis.coverage
    .replace("{completed}", String(analysis.completedFiles.length))
    .replace("{expected}", String(analysis.expectedFiles.length));
  return (
    <section role="status" aria-label={t.analysis.partial} className="shrink-0 px-5 py-3 border-b border-amber-700 bg-amber-900/20 text-amber-200 text-sm">
      <details>
        <summary className="cursor-pointer font-medium">{t.analysis.partial} · {coverage}</summary>
        <ul tabIndex={0} className="mt-2 max-h-[30vh] overflow-y-auto overscroll-contain space-y-1 break-words">
          {analysis.failures.map((failure, index) => (
            <li key={`${failure.stage}:${failure.filePath ?? "phase"}:${index}`}>
              <span className="font-medium">{t.analysis.stages[failure.stage]}</span>
              {failure.filePath && <> · <code>{failure.filePath}</code></>}
              {": "}{failure.message}
            </li>
          ))}
        </ul>
      </details>
      <p className="mt-1 text-xs">{t.analysis.retry}</p>
    </section>
  );
}
