/**
 * Cloud mode: when the dashboard is served by Understand Anything Cloud, the
 * server injects `window.__UA_CLOUD__` describing where the graph files live.
 * Source code is never uploaded to the cloud, so source previews link to the
 * repository host instead.
 */
export interface CloudConfig {
  dataBase: string;
  dataQuery: string;
  projectName: string;
  workspace: string;
  repoUrl: string | null;
  commit: string | null;
  isPublic: boolean;
  manageUrl: string | null;
  homeUrl: string;
  /** Team notes on nodes: where to read and write them, and what this viewer may do. Absent when notes are off. */
  notes?: CloudNotesConfig | null;
}

export interface CloudNotesConfig {
  url: string;
  postUrl: string;
  canWrite: boolean;
  me: string | null;
  canModerate: boolean;
}

declare global {
  interface Window {
    __UA_CLOUD__?: CloudConfig;
  }
}

export const CLOUD: CloudConfig | null =
  typeof window !== "undefined" && window.__UA_CLOUD__ ? window.__UA_CLOUD__ : null;

export const CLOUD_TOKEN = "__cloud__";

export function cloudDataUrl(cloud: CloudConfig, fileName: string): string {
  return `${cloud.dataBase}/${fileName}${cloud.dataQuery}`;
}

/** Link to a file (and line range) on the repository host, pinned to the analyzed commit. */
export function cloudSourceUrl(
  cloud: CloudConfig | null,
  filePath: string,
  lineRange?: [number, number] | { start: number; end: number } | null,
): string | null {
  if (!cloud?.repoUrl) return null;
  const ref = cloud.commit || "HEAD";
  const path = filePath.split("/").map(encodeURIComponent).join("/");
  const range = Array.isArray(lineRange)
    ? { start: lineRange[0], end: lineRange[1] }
    : lineRange ?? null;
  const isGitLab = /gitlab/i.test(new URL(cloud.repoUrl).hostname);
  const base = isGitLab ? `${cloud.repoUrl}/-/blob/${ref}/${path}` : `${cloud.repoUrl}/blob/${ref}/${path}`;
  if (!range) return base;
  return isGitLab ? `${base}#L${range.start}-${range.end}` : `${base}#L${range.start}-L${range.end}`;
}
