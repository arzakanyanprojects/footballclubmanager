import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useT } from '../i18n';
import { fmtDateTime } from '../lib';
import { Button, Modal } from './ui';
import { useAuth } from './Auth';

// Shown once after the program was not closed properly (a power cut): the database check and the last saved
// action. Leaves with «Understood»; a failed check offers the backup restore (Settings → Data).
export function StopNotice({ appState, setAppState, nav }) {
  const t = useT();
  const auth = useAuth();
  const stop = appState.lastStop;
  if (!stop?.unclean) return null;

  const isHost = appState.config.mode === 'host';
  const bad = isHost && stop.dbCheck && stop.dbCheck !== 'ok';
  const last = stop.lastAction;
  const done = async () => {
    await window.fc.dismissStop();
    setAppState({ ...appState, lastStop: null });
  };
  const restore = async () => {
    await done();
    nav('settings', { tab: 'data' });
  };

  let label = '';
  if (last) {
    const key = `activity.${last.action}`;
    const name = t(key);
    label = name === key ? last.label : name;
  }
  const details = last?.details ? ` (${last.details.length > 80 ? `${last.details.slice(0, 80)}…` : last.details})` : '';

  return (
    <Modal
      title={t('stop.title')}
      onClose={done}
      footer={
        <>
          {bad && auth.can('settings.restore') && (
            <Button variant="primary" onClick={restore}>
              {t('stop.restore')}
            </Button>
          )}
          <Button variant={bad ? undefined : 'primary'} onClick={done}>
            {t('stop.ok')}
          </Button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>{t('stop.intro')}</p>
      <p style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
        {bad ? <AlertTriangle size={18} color="var(--danger, #c0392b)" /> : <CheckCircle2 size={18} color="var(--success, #2e8b57)" />}
        <span>{!isHost ? t('stop.dbNone') : bad ? t('stop.dbBad', { error: stop.dbCheck }) : t('stop.dbOk')}</span>
      </p>
      {isHost && (
        <p>
          {last
            ? t('stop.last', { label, details, user: last.user || '—', when: fmtDateTime(last.at) })
            : t('stop.lastNone')}
        </p>
      )}
    </Modal>
  );
}
