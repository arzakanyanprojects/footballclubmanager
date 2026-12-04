import { LifeBuoy, Mail, Phone, Globe } from 'lucide-react';
import { useT } from '../i18n';
import cortixLogo from '../assets/cortixsoft-logo.png';

// Developer contact data. Set `website` (e.g. 'https://cortixsoft.com') once the site is live.
const CONTACT = {
  email: 'info@cortixsoft.com',
  phone: '+374 44 809888',
  phoneTel: '+37444809888',
  website: 'https://cortixsoft.com',
};

function ContactRow({ icon: Icon, label, href, children }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
      <Icon size={16} className="muted" />
      <span className="muted" style={{ minWidth: 80 }}>{label}</span>
      <a href={href} target="_blank" rel="noreferrer">{children}</a>
    </div>
  );
}

export function AboutSettings({ appState }) {
  const t = useT();
  return (
    <div className="card settings-section">
      <div className="card-pad">
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <img src={cortixLogo} alt="CortixSoft" width={72} height={72} />
          <div>
            <div style={{ fontSize: 18 }}><strong>FC Manager</strong></div>
            <div>{t('about.version', { v: appState.version })}</div>
            <div className="muted">{t('about.developer')}</div>
          </div>
        </div>
      </div>
      <div className="card-head">
        <LifeBuoy size={17} />
        <h3>{t('about.support')}</h3>
      </div>
      <div className="card-pad">
        <ContactRow icon={Mail} label={t('about.email')} href={`mailto:${CONTACT.email}`}>{CONTACT.email}</ContactRow>
        <ContactRow icon={Phone} label={t('about.phone')} href={`tel:${CONTACT.phoneTel}`}>{CONTACT.phone}</ContactRow>
        {CONTACT.website && (
          <ContactRow icon={Globe} label={t('about.web')} href={CONTACT.website}>{CONTACT.website.replace(/^https?:\/\//, '')}</ContactRow>
        )}
        <p className="muted small" style={{ marginTop: 16 }}>{t('about.agreement')}</p>
        <p className="muted small" style={{ marginTop: 8 }}>{t('about.rights')}</p>
      </div>
    </div>
  );
}
