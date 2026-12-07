import { Info, RefreshCw } from 'lucide-react';
import type { ActivityDetail } from './generated/contracts';
import { t as tr } from './i18n';
import { useLocale } from './i18n-react';
import { recoveryPresentation } from './recovery-presentation';
import './Creation.css';

export function RecoveryBanner({ activity, refresh, models, busy }: {
    activity: ActivityDetail;
    refresh(): void;
    models?(): void;
    busy: boolean;
}) {
    useLocale();
    const presentation = recoveryPresentation(activity);
    if (presentation.kind !== 'verify' && (presentation.kind !== 'models' || !models))
        return null;
    return <section className={`recovery-banner ${presentation.kind}`} aria-label={tr('本轮处理与下一步')}>
      <div className="recovery-heading"><Info size={18} aria-hidden="true"/><strong>{tr(presentation.title)}</strong></div>
      <p>{tr(presentation.impact)}</p>
      <div className="recovery-actions">
        <button type="button" disabled={busy} onClick={presentation.kind === 'verify' ? refresh : models}>
          {presentation.kind === 'verify' && <RefreshCw size={14} aria-hidden="true"/>}{tr(presentation.label)}
        </button>
      </div>
    </section>;
}
