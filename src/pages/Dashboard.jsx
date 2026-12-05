import { useEffect, useRef, useState } from 'react';
import { Users, Wallet, AlertTriangle, Plus, ChevronRight, FileClock, FileSpreadsheet, MessageCircle, Banknote, UserCheck } from 'lucide-react';
import { useT, monthName } from '../i18n';
import { useCan } from '../components/Auth';
import { MessageButton, useMessenger } from '../components/Messenger';
import { useRpc, rpc, compactMoney, fmtDate, fmtDateTime, money, todayIso, addDays, weekday, khNo } from '../lib';
import { Avatar, Button, Empty, Loading, Modal, Money, Segmented, useClub } from '../components/ui';
import { chargeLabel, MethodTag, PAYMENT_METHODS } from './Payments';
import { ReportsModal } from '../components/Reports';

export default function Dashboard({ nav, route }) {
  const t = useT();
  const canIndividual = useCan('individual.view');
  const { currency } = useClub();
  const { data } = useRpc('dashboard.summary');
  const [exporting, setExporting] = useState(false);
  const [chartMode, setChartMode] = useState('paid'); // 'paid': by payment date · 'fees': by the month the fee is for
  // Back from a student opened in «Այսօրվա վաճառքներ»: the list opens again, on the same day and «mine» choice.
  const [showToday, setShowToday] = useState(route?.sales || false);
  const canExcel = useCan('reports.view'); // «Հաշվետվություններ» (the reports to Excel)
  const canRemind = useCan('payments.remind'); // messages to the debtors' parents
  if (!data) return <Loading />;

  const m = data.monthlyThisPeriod;
  const pct = m.expected ? Math.round((m.paid / m.expected) * 100) : 0;
  const delta = data.collectedThisMonth - data.collectedLastMonth;

  return (
    <div className="fill-page dash-page">
      {showToday && <TodaySalesModal nav={nav} initial={showToday === true ? null : showToday} onClose={() => setShowToday(false)} />}
      <div className="page-head">
        <div>
          <h1>{t('nav.dashboard')}</h1>
          <div className="sub">{t('dash.subtitle', { date: fmtDate(todayIso()) })}</div>
        </div>
        <div className="spacer" />
        {canExcel && (
          <Button variant="primary" icon={FileSpreadsheet} onClick={() => setExporting(true)}>
            {t('reportsx.title')}
          </Button>
        )}
      </div>
      {exporting && <ReportsModal onClose={() => setExporting(false)} />}

      <div className="stats">
        <div className="card stat">
          <div className="stat-top">
            {t('dash.activeStudents')}
            <div className="stat-icon">
              <Users size={18} />
            </div>
          </div>
          <div className="stat-value">{data.activeStudents.toLocaleString('en-US')}</div>
          {/* By kind of group: training groups and championship teams (and anyone without a group). */}
          <div className="stat-split">
            <div>
              <span title={t('dash.activeTraining')}>{t('dash.activeTraining')}</span>
              <b>{Number(data.activeByKind?.training || 0).toLocaleString('en-US')}</b>
            </div>
            <div>
              <span title={t('dash.activeChampionship')}>{t('dash.activeChampionship')}</span>
              <b>{Number(data.activeByKind?.championship || 0).toLocaleString('en-US')}</b>
            </div>
            {data.activeByKind?.noGroup > 0 && (
              <div className="muted">
                <span>{t('students.noGroup')}</span>
                <b>{Number(data.activeByKind.noGroup).toLocaleString('en-US')}</b>
              </div>
            )}
          </div>
          <div className="stat-sub">{t('dash.newThisMonth', { n: data.newThisMonth })}</div>
          <div className="stat-sub">
            {t('dash.leftThisMonth', { n: data.leftThisMonth || 0 })}
            {data.leftUnilateralThisMonth > 0 && ` ${t('dash.leftUnilateral', { n: data.leftUnilateralThisMonth })}`}
          </div>
        </div>
        <div className="card stat">
          <div className="stat-top">
            {t('dash.collectedThisMonth')}
            <div className="stat-icon info">
              <Wallet size={18} />
            </div>
          </div>
          <div className="stat-value">{money(data.collectedThisMonth, currency)}</div>
          <div className="stat-sub">
            {delta >= 0 ? '+' : '−'}
            {money(Math.abs(delta), currency)} {t('dash.vsLastMonth')}
          </div>
        </div>
        <div className="card stat click" style={{ cursor: 'pointer' }} title={t('dash.todayOpen')} onClick={() => setShowToday(true)}>
          <div className="stat-top">
            {t('dash.today')}
            <div className="stat-icon good">
              <Banknote size={18} />
            </div>
          </div>
          <div className="stat-value">{money(data.today?.total || 0, currency)}</div>
        </div>
        <div className="card stat click" style={{ cursor: 'pointer' }} onClick={() => nav('students', { debtOnly: true })}>
          <div className="stat-top">
            {t('dash.overdue')}
            <div className="stat-icon bad">
              <AlertTriangle size={18} />
            </div>
          </div>
          <div className="stat-value">{money(data.overdue.total, currency)}</div>
          <div className="stat-sub">{t('dash.overdueStudents', { n: data.overdue.students })}</div>
        </div>
        {/* «Անհատականներ»: active individual students; this month's lessons and paid packages. Opens the Անհատական page. */}
        <div
          className={`card stat ${canIndividual ? 'click' : ''}`}
          style={canIndividual ? { cursor: 'pointer' } : undefined}
          onClick={() => canIndividual && nav('individual')}
        >
          <div className="stat-top">
            {t('dash.individual')}
            <div className="stat-icon warn">
              <UserCheck size={18} />
            </div>
          </div>
          <div className="stat-value">{Number(data.individual?.active || 0).toLocaleString('en-US')}</div>
          <div className="stat-sub">
            {t('dash.individualSub', { lessons: data.individual?.lessons || 0, paid: data.individual?.paid || 0, packages: data.individual?.packages || 0 })}
          </div>
        </div>
      </div>

      <div className="dash-grid">
        <div className="dash-col">
          <div className="card">
            <div className="card-head">
              <h3>{t('dash.monthlyFees', { month: monthName(t, data.collections.at(-1).period) })}</h3>
              <div className="spacer" />
              <span className="small muted">
                {t('dash.paidOf', { paid: m.paidCount || 0, total: m.count || 0 })}
              </span>
            </div>
            <div className="card-pad stack" style={{ gap: 8 }}>
              <div className="row">
                <span className="strong">{money(m.paid, currency)}</span>
                <span className="muted">/ {money(m.expected, currency)}</span>
                <div className="spacer grow" />
                <span className="strong">{pct}%</span>
              </div>
              <div className="progress">
                <div style={{ width: `${pct}%` }} />
              </div>
            </div>
          </div>

          <div className="card dash-chart">
            <div className="card-head">
              <h3>{t(chartMode === 'fees' ? 'dash.feesPaid' : 'dash.collections')}</h3>
              <div className="spacer" />
              <div className="seg">
                {['paid', 'fees'].map((m) => (
                  <button key={m} className={chartMode === m ? 'on' : ''} onClick={() => setChartMode(m)}>
                    {t(`dash.chart_${m}`)}
                  </button>
                ))}
              </div>
            </div>
            <div className="small muted chart-hint" style={{ padding: '0 18px' }}>{t(chartMode === 'fees' ? 'dash.feesPaidHint' : 'dash.collectionsHint')}</div>
            <CollectionsChart rows={chartMode === 'fees' ? data.feesPaid || data.collections : data.collections} currency={currency} />
          </div>

          <div className="card dash-fill">
            <div className="card-head">
              <h3>{t('dash.recentPayments')}</h3>
            </div>
            {data.recentPayments.length === 0 ? (
              <Empty title={t('dash.noPayments')} />
            ) : (
              <div className="list">
                {data.recentPayments.map((p) => (
                  <div key={p.id} className="list-item click" onClick={() => nav('students', { id: p.student_id, from: 'dashboard', back: { page: 'dashboard' } })}>
                    <Avatar first={p.first_name} last={p.last_name} seed={p.student_id} size={30} />
                    <div className="grow">
                      <div>
                        {p.first_name} {p.last_name}
                      </div>
                      <div className="small muted">
                        {chargeLabel(t, p)} · {fmtDate(p.paid_at)} · <MethodTag method={p.method} />
                      </div>
                    </div>
                    <Money value={p.amount} className="strong" />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="dash-col">
          <div className="card dash-fill" style={{ flexGrow: 3 }}>
            <div className="card-head">
              <h3>{t('dash.debtors')}</h3>
              <div className="spacer" />
              {data.debtors.length > 0 && canRemind && <DebtorsMessageButton />}
              <Button size="sm" variant="ghost" onClick={() => nav('students', { debtOnly: true })}>
                {t('common.viewAll')} <ChevronRight size={15} />
              </Button>
            </div>
            {data.debtors.length === 0 ? (
              <Empty title={t('dash.noDebtors')} />
            ) : (
              <div className="list">
                {data.debtors.map((d) => (
                  <div key={d.id} className="list-item click" onClick={() => nav('students', { id: d.id, from: 'dashboard', back: { page: 'dashboard' } })}>
                    <Avatar first={d.first_name} last={d.last_name} seed={d.id} size={30} />
                    <div className="grow">
                      <div>
                        {d.first_name} {d.last_name}
                      </div>
                      <div className="small muted">
                        {d.group_name || t('students.noGroup')} · {t('dash.since', { date: fmtDate(d.oldest) })}
                      </div>
                    </div>
                    <span className="strong num" style={{ color: 'var(--bad)' }}>
                      {money(d.debt, currency)}
                    </span>
                    {canRemind && <MessageButton studentIds={[d.id]} kind="reminder" variant="ghost" label="" />}
                  </div>
                ))}
              </div>
            )}
          </div>

          {data.expiringContracts.length > 0 && (
            <div className="card dash-fill dash-small">
              <div className="card-head">
                <FileClock size={17} />
                <h3>{t('dash.expiringContracts')}</h3>
              </div>
              <div className="list">
                {data.expiringContracts.map((c) => (
                  <div key={c.id} className="list-item click" onClick={() => nav('contracts', { openId: c.id })}>
                    <div className="grow">
                      {c.first_name} {c.last_name}
                      <div className="small muted">№ {c.number}</div>
                    </div>
                    <span className="small">{fmtDate(c.end_date)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="card dash-fill" style={{ flexGrow: 2 }}>
            <div className="card-head">
              <h3>{t('dash.activity')}</h3>
            </div>
            {data.activity.length === 0 ? (
              <Empty title={t('dash.noActivity')} />
            ) : (
              <div className="list">
                {data.activity.map((a) => (
                  <div key={a.id} className="list-item" style={{ alignItems: 'flex-start' }}>
                    <div className="grow">
                      <div className="small">
                        <span className="strong">{t(`activity.${a.action}`)}</span>
                        {a.details && <span className="muted"> · {a.details}</span>}
                      </div>
                      <div className="small muted">
                        {fmtDateTime(a.at)}
                        {a.user && ` · ${a.user}`}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// Single-series bar chart of money collected per month, with hover tooltip.
function CollectionsChart({ rows, currency }) {
  const t = useT();
  const [hover, setHover] = useState(null);
  // Draw at the room the card has: its width, and the height the page gives it (the page fits the window).
  const box = useRef(null);
  const [{ W, H }, setSize] = useState({ W: 640, H: 150 });
  useEffect(() => {
    const ro = new ResizeObserver(([e]) =>
      setSize({ W: Math.max(320, Math.round(e.contentRect.width)), H: Math.min(260, Math.max(70, Math.round(e.contentRect.height))) }),
    );
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const pad = { l: 56, r: 8, t: 12, b: 26 };
  const max = Math.max(...rows.map((r) => r.total), 1);
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const slot = iw / rows.length;
  const bw = Math.min(46, slot * 0.56);
  const y = (v) => pad.t + ih - (v / top) * ih;

  return (
    <div className="chart">
      <div className="chart-box" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} height={H} role="img" aria-label={t('dash.collections')}>
        {ticks.map((v) => (
          <g key={v}>
            <line className="grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
            <text className="axis" x={pad.l - 8} y={y(v) + 4} textAnchor="end">
              {compactMoney(v, currency)}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = pad.l + slot * i + (slot - bw) / 2;
          const h = Math.max(y(0) - y(r.total), r.total ? 2 : 0);
          const rad = Math.min(4, h / 2);
          return (
            <g key={r.period} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={pad.l + slot * i} y={pad.t} width={slot} height={ih} fill="transparent" />
              {h > 0 && (
                <path
                  className={`bar ${hover != null && hover !== i ? 'dim' : ''}`}
                  d={`M${x},${y(0)} V${y(0) - h + rad} Q${x},${y(0) - h} ${x + rad},${y(0) - h} H${x + bw - rad} Q${x + bw},${y(0) - h} ${x + bw},${y(0) - h + rad} V${y(0)} Z`}
                />
              )}
              <text className="axis" x={x + bw / 2} y={H - 6} textAnchor="middle">
                {monthName(t, r.period, true)}
              </text>
            </g>
          );
        })}
      </svg>
      {hover != null && (
        <div
          className="chart-tip"
          style={{
            left: `${((pad.l + slot * hover + slot / 2) / W) * 100}%`,
            top: `calc(${(y(rows[hover].total) / H) * 100}% + 2px)`,
          }}
        >
          <div className="muted">{monthName(t, rows[hover].period)}</div>
          <div className="strong">{money(rows[hover].total, currency)}</div>
        </div>
      )}
      </div>
    </div>
  );
}

function niceStep(raw) {
  if (raw <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

// «Հիշեցնել բոլորին»: every student with an overdue payment, biggest debt first, one chat after another.
function DebtorsMessageButton() {
  const t = useT();
  const messenger = useMessenger();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      icon={MessageCircle}
      title={t('messenger.remindAll')}
      className="dash-remind"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const list = await rpc('students.list', { status: 'active' });
          const ids = list.filter((s) => s.overdue > 0).sort((a, b) => b.overdue - a.overdue).map((s) => s.id);
          messenger?.open(ids, 'reminder');
        } finally {
          setBusy(false);
        }
      }}
    >
      <span className="btn-label">{t('messenger.remindAllShort')}</span>
    </Button>
  );
}

// «Այսօրվա վաճառքներ» opened: today's payments in the order they were taken, numbered, with the exact time.
// When users sign in, first only the ones this user took («Իմ վճարումները»), or everyone's.
// Any of the last 7 days can be picked instead of today, or all 7 together.
function TodaySalesModal({ nav, initial, onClose }) {
  const t = useT();
  const { currency } = useClub();
  const [mine, setMine] = useState(initial ? initial.mine : true);
  const today = todayIso();
  const [day, setDay] = useState(initial?.day || today); // a date, or 'week'
  const canAll = useCan('reports.salesAll'); // everyone's sales, not only one's own
  const { data } = useRpc('dashboard.today.list', { mine, date: day });
  const lastDays = Array.from({ length: 7 }, (_, i) => addDays(today, -i)); // today first
  const dayLabel = (d) =>
    d === today ? t('dash.dayToday') : d === addDays(today, -1) ? t('dash.dayYesterday') : `${t(`weekdayShort.${weekday(d)}`)} ${fmtDate(d).slice(0, 5)}`;
  const title =
    day === 'week'
      ? `${t('dash.sales')} — ${fmtDate(lastDays[6])} – ${fmtDate(today)}`
      : day === today
        ? `${t('dash.today')} — ${fmtDate(today)}`
        : `${t('dash.sales')} — ${fmtDate(day)}`;
  const rows = data?.rows || [];
  const total = rows.reduce((sum, r) => sum + (r.amount || 0), 0);
  // Today's total by payment method (all three, even when nothing was taken that way), then the grand total.
  const byMethod = PAYMENT_METHODS.map((m) => {
    const of = rows.filter((r) => (r.method || PAYMENT_METHODS[0]) === m);
    return { m, n: of.length, sum: of.reduce((s, r) => s + (r.amount || 0), 0) };
  });
  const showWho = data && !data.mine;
  const open = (r) => {
    onClose();
    // «Back» on the profile returns here, to this list (not to the students list).
    nav('students', { id: r.student_id, from: 'dashboard', back: { page: 'dashboard', params: { sales: { day, mine } } } });
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={1040}
      footer={
        <>
          <div className="grow" />
          <Button onClick={onClose}>{t('common.close')}</Button>
        </>
      }
    >
      <div className="today-modal">
      <div className="row wrap today-tabs" style={{ marginBottom: 12, gap: 10 }}>
        <Segmented
          value={day}
          onChange={setDay}
          options={[...lastDays.map((d) => ({ value: d, label: dayLabel(d) })), { value: 'week', label: t('dash.week') }]}
        />
        {data?.signedIn && canAll && (
          <Segmented
            value={mine}
            onChange={setMine}
            options={[
              { value: true, label: t('dash.todayMine') },
              { value: false, label: t('dash.todayAll') },
            ]}
          />
        )}
      </div>
      {!data ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty
          icon={Banknote}
          title={day === today ? t(data.mine ? 'dash.todayNoneMine' : 'dash.todayNone') : t(data.mine ? 'dash.periodNoneMine' : 'dash.periodNone')}
        />
      ) : (
        <div className="table-wrap">
          <table className="table today-table">
            <thead>
              <tr>
                <th className="num">#</th>
                <th>{t('dash.todayWhen')}</th>
                <th>{t('payments.student')}</th>
                <th>{t('dash.todayWhat')}</th>
                <th>{t('dash.todayMethod')}</th>
                <th>{t('dash.todayHdmNo')}</th>
                {showWho && <th>{t('activity.who')}</th>}
                <th className="num">{t('dash.todayAmount')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.id}>
                  <td className="num muted">{i + 1}</td>
                  <td>{r.taken_at ? fmtDateTime(r.taken_at) : fmtDate(r.paid_at)}</td>
                  <td>
                    <button className="link-btn" onClick={() => open(r)}>
                      {r.first_name} {r.last_name}
                    </button>
                  </td>
                  <td>{chargeLabel(t, r)}</td>
                  <td className="nowrap">
                    <MethodTag method={r.method} />
                  </td>
                  <td className="muted nowrap">{khNo(r.hdm_receipt) || '—'}</td>
                  {showWho && <td className="muted">{r.paid_by_name || '—'}</td>}
                  <td className="num strong nowrap">{money(r.amount, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <div className="today-totals">
          {byMethod.map((x) => (
            <div key={x.m} className="today-total">
              <MethodTag method={x.m} />
              <div className="today-total-sum">{money(x.sum, currency)}</div>
              <div className="small muted">{t('dash.todayCount', { n: x.n })}</div>
            </div>
          ))}
          <div className="today-total grand">
            <span className="strong">{t('dash.todayGrand')}</span>
            <div className="today-total-sum">{money(total, currency)}</div>
            <div className="small muted">{t('dash.todayCount', { n: rows.length })}</div>
          </div>
        </div>
      )}
      </div>
    </Modal>
  );
}
