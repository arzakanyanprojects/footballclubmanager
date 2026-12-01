# FC Manager — notes for Claude

Electron + node:sqlite + React desktop app for a football club, Armenian (hy) and English (en) UI.
Main process in `electron/`, screens in `src/`, tests in `tests/` (`npm test`). The club has frequent power cuts:
any file or data write must survive one (write tmp + fsync + rename, see `electron/safeFile.js`).

## Model policy (keep token use low without losing quality)
- Default to **Sonnet** for normal work.
- **explorer** agent (Haiku) for searching/reading the code; don't read `electron/service.js` or
  `electron/locales.mjs` whole — grep them.
- **implementer**, **qa-tester** and **reviewer** agents run on Sonnet. Give them precise briefs.
- **Opus** only for hard bugs, design decisions and the final pre-release review of the whole branch.
- Before asking to merge: QA (qa-tester) on host + client, then one Opus review of `git diff main...HEAD`
  focused on data loss, power-cut safety and double saves.

## Working rules
- Commit and push after every finished task (work was lost once on a dead PC).
- Ask the owner before merging to main, bumping the version, building the installer or releasing.
- Edit files with the editor tools, never PowerShell `Set-Content`/`Out-File` (it corrupts Armenian text).
- Every new UI string needs hy and en in `electron/locales.mjs`.
