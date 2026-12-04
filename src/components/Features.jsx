import { useT } from '../i18n';
import { rpc } from '../lib';
import { FEATURES, useFeatures } from '../features';
import { useAction, useConfirm } from './ui';

// Settings → Features (admins only): switch parts of the app on or off for the whole club.
export function FeaturesSettings() {
  const t = useT();
  const act = useAction();
  const confirm = useConfirm();
  const on = useFeatures();

  const set = async (f, next) => {
    const name = t(f.label);
    if (!next) {
      const ok = await confirm({ title: t('features.offTitle', { name }), text: t('features.offText'), confirmLabel: t('features.offConfirm') });
      if (!ok) return;
    }
    // The club settings come back through the data-changed refresh, on this computer and every other one.
    await act(() => rpc('features.set', { id: f.id, on: next }), t(next ? 'features.turnedOn' : 'features.turnedOff', { name }));
  };

  return (
    <div className="card settings-section">
      <div className="card-pad">
        <div className="muted">{t('features.intro')}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 16 }}>
          {FEATURES.map((f) => {
            const enabled = on(f.id);
            return (
              <label key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', padding: '12px 14px', border: '1px solid var(--border)', borderRadius: 'var(--radius)', background: 'var(--surface-2)' }}>
                <f.icon size={18} style={{ flex: 'none' }} />
                <span style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
                  <span className="strong">
                    {t(f.label)} <span className="muted small">· {t(enabled ? 'features.on' : 'features.off')}</span>
                  </span>
                  <span className="muted small">{t(f.hint)}</span>
                </span>
                <span className="switch">
                  <input type="checkbox" role="switch" aria-label={t(f.label)} checked={enabled} onChange={(e) => set(f, e.target.checked)} />
                  <span />
                </span>
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );
}
