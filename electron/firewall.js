// Windows Firewall check for the main computer: are TCP <port> / UDP <discovery port> let in on the networks
// this PC is connected to? Read through PowerShell's Get-NetFirewall* cmdlets as JSON (enum NAMES, not translated
// text, so it works on an Armenian / Russian / English Windows). The reading is a pure function (parseFirewall).
const { execFile } = require('child_process');

const PROFILE_OF = { private: 'Private', public: 'Public', domainauthenticated: 'Domain', domain: 'Domain' };

const arr = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const lower = (v) => String(v ?? '').trim().toLowerCase();

// "Any" / "" / "47800" / "47800-47900" / "47000,47800" / ["47800"] → does it cover this port?
function portMatches(spec, port) {
  const parts = arr(spec).flatMap((s) => String(s ?? '').split(','));
  if (!parts.length) return true;
  return parts.some((p) => {
    const s = p.trim().toLowerCase();
    if (s === '' || s === 'any') return true;
    const m = /^(\d+)(?:-(\d+))?$/.exec(s);
    if (!m) return false;
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    return port >= lo && port <= hi;
  });
}

function protocolMatches(spec, proto) {
  const s = lower(spec);
  if (s === '' || s === 'any' || s === '256') return true;
  return proto === 'tcp' ? s === 'tcp' || s === '6' : s === 'udp' || s === '17';
}

const programMatches = (spec, exe) => {
  const s = lower(spec);
  return s === '' || s === 'any' || s === lower(exe);
};

// Rule profile text ("Any", "Private, Domain", 6, 0 ...) → does it apply on one of the active profiles?
function profileMatches(spec, active) {
  const s = lower(spec);
  if (s === '' || s === 'any' || s === '0' || s === '2147483647') return true;
  if (!active.length) return true; // networks unknown: don't claim a rule is out of scope
  const bits = /^\d+$/.test(s) ? Number(s) : null;
  return active.some((p) => (bits !== null ? bits & { Domain: 1, Private: 2, Public: 4 }[p] : s.includes(p.toLowerCase())));
}

const isBlock = (v) => lower(v) === 'block' || lower(v) === '4';
const isAllow = (v) => lower(v) === 'allow' || lower(v) === '2';

/**
 * data: { rules: [{ action, profile, protocol, localPort, program }], networks: [{ category }], profiles: [{ name, enabled, defaultInbound }] }
 * Returns { known, profiles: ['Private'], items: [{ id: 'tcp' | 'udp', status: 'ok' | 'blocked' | 'unknown' }] }.
 */
function parseFirewall(data, { exe, tcpPort, udpPort } = {}) {
  const unknown = { known: false, profiles: [], items: [{ id: 'tcp', status: 'unknown' }, { id: 'udp', status: 'unknown' }] };
  if (!data || typeof data !== 'object' || data.rules == null) return unknown;
  if (!arr(data.rules).length && !arr(data.profiles).length) return unknown; // the cmdlets answered nothing
  const rules = arr(data.rules);
  const active = [...new Set(arr(data.networks).map((n) => PROFILE_OF[lower(n?.category ?? n?.NetworkCategory)]).filter(Boolean))];
  const profileInfo = arr(data.profiles);
  // Is the firewall off / allowing inbound by default on every active profile? Then nothing is blocked.
  const relevant = profileInfo.filter((p) => !active.length || active.includes(PROFILE_OF[lower(p?.name)] || p?.name));
  const open = relevant.length > 0 && relevant.every((p) => p.enabled === false || lower(p.enabled) === 'false' || isAllow(p.defaultInbound));

  const judge = (proto, port) => {
    const hits = rules.filter(
      (r) => protocolMatches(r.protocol, proto) && portMatches(r.localPort, port) && programMatches(r.program, exe) && profileMatches(r.profile, active)
    );
    if (hits.some((r) => isBlock(r.action))) return 'blocked';
    if (hits.some((r) => isAllow(r.action))) return 'ok';
    if (open) return 'ok';
    return 'blocked'; // inbound is blocked by default and nothing lets it in
  };
  return { known: true, profiles: active, items: [{ id: 'tcp', status: judge('tcp', tcpPort) }, { id: 'udp', status: judge('udp', udpPort) }] };
}

// One PowerShell script → one JSON text. The filters are read in bulk (a per-rule pipeline takes minutes).
const READ_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ports = @{}; Get-NetFirewallPortFilter | ForEach-Object { $ports[$_.InstanceID] = $_ }
$apps = @{}; Get-NetFirewallApplicationFilter | ForEach-Object { $apps[$_.InstanceID] = $_ }
$rules = @(Get-NetFirewallRule -Direction Inbound -Enabled True | ForEach-Object {
  $p = $ports[$_.InstanceID]; $a = $apps[$_.InstanceID]
  [pscustomobject]@{ action = [string]$_.Action; profile = [string]$_.Profile; protocol = [string]$p.Protocol; localPort = (@($p.LocalPort) -join ','); program = [string]$a.Program }
})
$networks = @(Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ category = [string]$_.NetworkCategory } })
$profiles = @(Get-NetFirewallProfile | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; enabled = [string]$_.Enabled; defaultInbound = [string]$_.DefaultInboundAction } })
[pscustomobject]@{ rules = $rules; networks = $networks; profiles = $profiles } | ConvertTo-Json -Depth 4 -Compress
`;

const run = (script, timeout) =>
  new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => resolve({ err, stdout: String(stdout || '') })
    );
  });

// Self-test from this PC: does the server answer on each of this PC's own addresses?
// (Honest limit: a call from the PC to its own address does not pass the firewall; it proves the server is up and bound.)
async function selfTest(addresses, port) {
  return Promise.all(
    addresses.map(async (address) => {
      try {
        const r = await fetch(`http://${address}:${port}/ping`, { signal: AbortSignal.timeout(3000) }).then((x) => x.json());
        return { id: `self:${address}`, status: r.app === 'FCManager' ? 'ok' : 'blocked', address };
      } catch {
        return { id: `self:${address}`, status: 'blocked', address };
      }
    })
  );
}

async function check({ exe, tcpPort, udpPort, addresses = [], hostRunning = true }) {
  const self = hostRunning ? await selfTest(addresses, tcpPort) : [];
  if (process.platform !== 'win32') return { supported: false, known: false, items: self, canFix: false };
  const { err, stdout } = await run(READ_SCRIPT, 30000);
  let data = null;
  try {
    data = err ? null : JSON.parse(stdout);
  } catch {}
  const parsed = parseFirewall(data, { exe, tcpPort, udpPort });
  const blocked = parsed.items.some((i) => i.status === 'blocked');
  return { supported: true, known: parsed.known, profiles: parsed.profiles, items: [...parsed.items, ...self], canFix: blocked, tcpPort, udpPort };
}

// The elevated part: delete our old rules, add inbound allow rules for the exe (TCP + UDP, private + domain networks).
function buildFixScript({ exe, tcpPort, udpPort }) {
  // PowerShell also treats the curly quotes (U+2018, U+2019, U+201A, U+201B) as single quotes: double them too.
  const q = (s) => `'${String(s).replace(/['‘’‚‛]/g, (c) => c + c)}'`;
  const tcp = Number(tcpPort);
  const udp = Number(udpPort);
  if (!Number.isInteger(tcp) || !Number.isInteger(udp) || tcp < 1 || udp < 1 || tcp > 65535 || udp > 65535) throw new Error('BAD_PORT');
  const name = (proto, port) => q(`FC Manager (${proto} ${port})`);
  const add = (proto, port) =>
    `netsh advfirewall firewall delete rule name=${name(proto, port)} | Out-Null\n` +
    `netsh advfirewall firewall add rule name=${name(proto, port)} dir=in action=allow program=${q(exe)} protocol=${proto} localport=${port} profile=private,domain enable=yes\n` +
    `if ($LASTEXITCODE -ne 0) { exit 2 }`;
  return `${add('TCP', tcp)}\n${add('UDP', udp)}\nexit 0`;
}

// Asks Windows for administrator rights (the UAC prompt the user accepts) and runs the script there. Never silent.
async function fix({ exe, tcpPort, udpPort }) {
  if (process.platform !== 'win32') return { ok: false, error: 'WINDOWS_ONLY' };
  let inner;
  try {
    inner = buildFixScript({ exe, tcpPort, udpPort });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  const outer =
    `try { $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode } catch { exit 1223 }`;
  const { err } = await run(outer, 120000);
  if (!err) return { ok: true };
  return { ok: false, error: err.code === 1223 ? 'FIX_CANCELLED' : 'FIX_FAILED' };
}

module.exports = { parseFirewall, portMatches, buildFixScript, check, fix };
