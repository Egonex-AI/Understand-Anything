import type { CloudConfig } from "../cloud";
import { useI18n } from "../contexts/I18nContext";

/** Small fixed bar shown when the dashboard is served by Understand Anything Cloud. */
export default function CloudBar({ cloud }: { cloud: CloudConfig }) {
  const { t } = useI18n();
  return (
    <div className="fixed bottom-3 left-3 z-50 flex items-center gap-3 rounded-full border border-border-subtle bg-elevated/95 px-3 py-1.5 text-xs text-text-secondary shadow-lg backdrop-blur">
      {cloud.manageUrl ? (
        <a href={cloud.homeUrl} className="hover:text-text-primary">
          ← {cloud.workspace}
        </a>
      ) : null}
      <a
        href={cloud.isPublic && !cloud.manageUrl ? "https://understand-anything.com/?ref=shared-graph" : cloud.homeUrl}
        className="font-medium text-accent hover:underline"
      >
        {cloud.isPublic && !cloud.manageUrl ? t.cloud.madeWith : "Understand Anything Cloud"}
      </a>
    </div>
  );
}
