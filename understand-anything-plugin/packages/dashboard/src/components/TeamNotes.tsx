import { useEffect, useState, useSyncExternalStore } from "react";
import { CLOUD, type CloudNotesConfig } from "../cloud";
import { useI18n } from "../contexts/I18nContext";

/** A note a team member wrote on a node, as Understand Anything Cloud returns it. */
interface TeamNote {
  id: string;
  nodeId: string;
  body: string;
  author: string;
  createdAt: number;
  updatedAt: number;
}

// One list for the whole map, loaded once and shared by every open node panel.
let notes: TeamNote[] = [];
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => notes;

// Notes deleted in this page, so a list fetched before the deletion doesn't bring them back.
const deleted = new Set<string>();

function load(cfg: CloudNotesConfig) {
  loading ??= fetch(cfg.url, { credentials: "same-origin" })
    .then((r) => {
      if (!r.ok) throw new Error(`notes: HTTP ${r.status}`);
      return r.json();
    })
    .then((d: { notes?: TeamNote[] }) => {
      // Notes added or edited while the list was loading are newer than the list: keep them.
      const merged = new Map((Array.isArray(d.notes) ? d.notes : []).map((n) => [n.id, n]));
      for (const n of notes) merged.set(n.id, n);
      notes = [...merged.values()].filter((n) => !deleted.has(n.id));
      emit();
    })
    .catch(() => {
      // Try again the next time a node panel opens.
      loading = null;
    });
}

async function send(url: string, body: unknown): Promise<{ note?: TeamNote } | null> {
  const r = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.ok ? r.json() : null;
}

const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export default function TeamNotes({ nodeId }: { nodeId: string }) {
  const cfg = CLOUD?.notes ?? null;
  const { t } = useI18n();
  const all = useSyncExternalStore(subscribe, snapshot);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (cfg) load(cfg);
  }, [cfg]);
  useEffect(() => {
    setDraft("");
    setEditing(null);
    setFailed(false);
  }, [nodeId]);

  if (!cfg) return null;
  const mine = all.filter((n) => n.nodeId === nodeId);
  if (mine.length === 0 && !cfg.canWrite) return null;
  const canChange = (n: TeamNote) => cfg.canWrite && (n.author === cfg.me || cfg.canModerate);

  const run = async (fn: () => Promise<boolean>) => {
    setBusy(true);
    setFailed(false);
    const ok = await fn().catch(() => false);
    setBusy(false);
    setFailed(!ok);
    return ok;
  };
  const add = () =>
    run(async () => {
      const res = await send(cfg.postUrl, { nodeId, body: draft });
      if (!res?.note) return false;
      notes = [...notes, res.note];
      emit();
      setDraft("");
      return true;
    });
  const save = (id: string, body: string) =>
    run(async () => {
      const res = await send(`${cfg.postUrl}/${encodeURIComponent(id)}`, { body });
      if (!res?.note) return false;
      notes = notes.map((n) => (n.id === id ? res.note! : n));
      emit();
      setEditing(null);
      return true;
    });
  const remove = (id: string) =>
    run(async () => {
      const res = await send(`${cfg.postUrl}/${encodeURIComponent(id)}/delete`, {});
      if (!res) return false;
      deleted.add(id);
      notes = notes.filter((n) => n.id !== id);
      emit();
      return true;
    });

  return (
    <div className="mb-4" data-testid="team-notes">
      <h3 className="text-[11px] font-semibold text-accent uppercase tracking-wider mb-2">
        {t.cloud.teamNotes}
        {mine.length > 0 && ` (${mine.length})`}
      </h3>
      <div className="space-y-2">
        {mine.map((n) => (
          <div key={n.id} className="rounded-lg border border-accent/20 bg-accent/5 p-3">
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[10px] text-text-muted">
                {n.author} · {day(n.updatedAt)}
              </span>
              {canChange(n) && editing?.id !== n.id && (
                <span className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setEditing({ id: n.id, body: n.body })}
                    className="text-[10px] text-text-muted hover:text-accent-bright transition-colors"
                  >
                    {t.cloud.editNote}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => remove(n.id)}
                    className="text-[10px] text-text-muted hover:text-red-400 transition-colors"
                  >
                    {t.cloud.deleteNote}
                  </button>
                </span>
              )}
            </div>
            {editing?.id === n.id ? (
              <div>
                <textarea
                  value={editing.body}
                  maxLength={2000}
                  rows={3}
                  onChange={(e) => setEditing({ id: n.id, body: e.target.value })}
                  className="w-full text-sm bg-elevated border border-border-subtle rounded-md p-2 text-text-primary focus:outline-none focus:border-accent/50 resize-y"
                />
                <div className="flex justify-end gap-2 mt-1.5">
                  <button
                    type="button"
                    onClick={() => setEditing(null)}
                    className="text-[11px] px-2.5 py-1 rounded text-text-muted hover:text-text-primary"
                  >
                    {t.cloud.cancelNote}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !editing.body.trim()}
                    onClick={() => save(n.id, editing.body)}
                    className="text-[11px] px-2.5 py-1 rounded border border-accent/40 text-accent hover:bg-accent/10 disabled:opacity-40"
                  >
                    {t.cloud.saveNote}
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-sm text-text-secondary leading-relaxed whitespace-pre-wrap break-words">{n.body}</p>
            )}
          </div>
        ))}
      </div>
      {cfg.canWrite && (
        <div className={mine.length > 0 ? "mt-2" : ""}>
          <textarea
            value={draft}
            maxLength={2000}
            rows={2}
            placeholder={t.cloud.notePlaceholder}
            onChange={(e) => setDraft(e.target.value)}
            className="w-full text-sm bg-elevated border border-border-subtle rounded-md p-2 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent/50 resize-y"
          />
          <div className="flex items-center justify-between gap-2 mt-1.5">
            <span className="text-[10px] text-text-muted">{CLOUD?.isPublic ? t.cloud.notesPublic : ""}</span>
            <button
              type="button"
              disabled={busy || !draft.trim()}
              onClick={add}
              className="shrink-0 text-[11px] font-semibold px-2.5 py-1 rounded border border-accent/40 text-accent hover:bg-accent/10 disabled:opacity-40"
            >
              {t.cloud.addNote}
            </button>
          </div>
        </div>
      )}
      {failed && <p className="text-[11px] text-red-400 mt-1.5">{t.cloud.noteFailed}</p>}
    </div>
  );
}
