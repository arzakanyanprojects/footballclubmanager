import { useCallback, useEffect, useRef, useState } from 'react';
import { WifiOff, RefreshCw, Settings2, Loader2 } from 'lucide-react';
import { useT } from '../i18n';
import { Button } from './ui';

// Full-screen "can't reach the main computer" (client PCs). Shown when the main computer can't be reached and
// nobody could be verified (start-up), or — as an overlay over the app — when it has been gone for a while.
// It keeps checking by itself (and the main process searches the network for the computer's new address);
// onRecovered fires as soon as the main computer answers again.
export default function HostUnreachable({ appState, setAppState, onRecovered, overlay = false }) {
  const t = useT();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const done = useRef(false);

  const apply = useCallback(
    (r) => {
      const s = r?.result;
      if (!s) return;
      setSt(s);
      if (s.online === true && !done.current) {
        done.current = true;
        onRecovered?.();
      }
    },
    [onRecovered]
  );

  useEffect(() => {
    let alive = true;
    const tick = () => window.fc.netStatus().then((r) => alive && apply(r)).catch(() => {});
    tick();
    const id = setInterval(() => {
      tick();
      setNow(Date.now());
    }, 2000);
    const off = window.fc.onConnection?.((v) => v === true && tick());
    return () => {
      alive = false;
      clearInterval(id);
      off?.();
    };
  }, [apply]);

  const retry = async () => {
    setBusy(true);
    try {
      apply(await window.fc.netRetry());
    } finally {
      setBusy(false);
    }
  };

  const change = async () => setAppState?.(await window.fc.resetMode());

  const cfg = appState?.config || {};
  const address = `${st?.host || cfg.hostAddress}:${st?.port || cfg.hostPort}`;
  const secs = st?.offlineSince ? Math.max(0, Math.round((now - st.offlineSince) / 1000)) : 0;
  const searching = !!st?.searching;

  return (
    <div
      className="setup"
      style={overlay ? { position: 'fixed', inset: 0, zIndex: 2000, background: 'var(--bg)', overflow: 'auto' } : undefined}
      role="alertdialog"
      aria-live="polite"
    >
      <div className="setup-box" style={{ maxWidth: 560 }}>
        <div className="setup-title">
          <div className="brand-logo" style={{ width: 48, height: 48, borderRadius: 13, background: 'var(--bad-soft)', color: 'var(--bad)' }}>
            <WifiOff size={26} />
          </div>
          <div className="grow">
            <h1>{t('host.unreachableTitle')}</h1>
            <div className="muted">{overlay ? t('host.unreachableOverlay') : t('host.unreachableSub')}</div>
          </div>
        </div>

        <div className="stack" style={{ gap: 14 }}>
          <div>
            <div className="small muted">{t('host.tryingAddress')}</div>
            <div className="strong num">{address}</div>
          </div>

          <div className="row nowrap" style={{ gap: 8, alignItems: 'center' }}>
            <Loader2 size={16} className="spin" style={{ animation: 'spin 1s linear infinite' }} />
            <span>{searching ? t('host.searching') : t('host.retrying')}</span>
            {secs > 0 && <span className="small muted">{t('host.offlineFor', { sec: secs })}</span>}
          </div>

          <div>
            <div className="strong" style={{ marginBottom: 4 }}>{t('host.checkTitle')}</div>
            <ul className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.6 }}>
              <li>{t('host.check1')}</li>
              <li>{t('host.check2')}</li>
              <li>{t('host.check3')}</li>
            </ul>
          </div>

          <div className="row wrap">
            <Button variant="primary" icon={RefreshCw} onClick={retry} disabled={busy}>
              {t('host.tryAgain')}
            </Button>
            <Button icon={Settings2} onClick={change}>
              {t('host.changeConnection')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
