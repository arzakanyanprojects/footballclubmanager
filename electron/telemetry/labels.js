// Neutral computer labels for monitoring. Windows computer names are never sent (they can be a person's name):
// the main computer is "Main PC", every other one "Secondary PC" + a short stable suffix of its random pcId.
const MAIN = 'Main PC';

function pcLabel(role, pcId) {
  if (role === 'host') return MAIN;
  const suffix = String(pcId || '').replace(/[^0-9a-zA-Z]/g, '').slice(0, 4).toLowerCase();
  return suffix ? `Secondary PC ${suffix}` : 'Secondary PC';
}

module.exports = { pcLabel, MAIN };
