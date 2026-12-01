# FC Manager — backlog

Ideas and planned work not started yet. Newest at the top. Move an item to a spec in
`docs/superpowers/specs/` when work on it begins.

---

## VPS: encrypted club backups, tied to licences

**Added:** 2026-12-01 · **Status:** idea, not designed · **Size:** large (licence + crypto + server)

### What we want
1. Each club's app sends its database to our VPS (public IP), **encrypted on the club PC before
   it leaves**. The VPS stores only encrypted files and can never read club data.
2. Apps get **licences** (future). A licence must:
   - stop the app from being copied to another club / PC and used without one;
   - be the thing that **encrypts and decrypts that club's data**, so a backup made under club A's
     licence can only be opened with club A's licence ("matching" licence ↔ data).

### Design notes (to be settled in the spec)
- **Licence file** = club ID, club name, expiry, allowed features, max PCs, signed by our private
  key (e.g. Ed25519). The app checks the signature with a public key built into the app. Only we can
  issue licences.
- **Keys:** each club gets a random data key (AES-256-GCM) once. Backups are encrypted with that key.
  The data key is stored *wrapped* (encrypted) by a secret that comes with the club's licence, so:
  - the right licence → can unwrap the key → can restore; another club's licence → cannot;
  - renewing or upgrading a licence must **not** change the data key (old backups stay readable),
    so the wrapping secret is per club, not per licence file.
- **Losing the licence = losing the backups**, unless there is a recovery path. Decide: a printed
  recovery code kept by the owner, and/or an escrow copy held by us (then we *could* read data —
  privacy trade-off to decide with the owner).
- **Upload:** from a consistent snapshot (same as the restore points), written with
  `safeFile` semantics; the VPS keeps the previous copy until the new one is fully received and its
  checksum verified (power cut mid-upload must never leave the club with no good backup).
  Keep several restore points on the VPS (e.g. hourly × 30 days), not just the latest.
- **Restore:** new PC → install → enter licence → list the club's backups on the VPS → download →
  decrypt → normal restore flow.
- **VPS side:** HTTPS only (domain + Let's Encrypt), auth per club derived from the licence,
  per-club storage quota, SSH by key only, firewall open on 443 only.
- **Copy protection caveat:** the repo is public and Electron JS can be patched, so a licence
  check in the app alone is only a deterrent. Real protection = things that need *our* server
  (VPS backups, notifications, updates) only work with a valid, unrevoked licence.
- **Open questions:**
  - Bind licence to a machine (hardware ID) or only to a club + number of PCs? Hardware binding
    hurts when a PC dies (it happened in 2026-11).
  - Encrypt the live local `fcmanager.db` too? `node:sqlite` has no built-in encryption
    (SQLCipher would mean a different driver) — separate item if wanted.
  - Online licence check how often, and how long the app keeps working offline (power cuts often
    take the internet down too).
  - Where the existing Google Drive copy fits: keep it, or replace it with the VPS.

### Related later items (from the same discussion)
- Email / Telegram notifications and payment reminders run on the VPS so they keep working when
  the club PC is off.
- Read-only owner view (dashboard, debts, attendance) on the VPS.
- Multi-club: one database file per club (see discussion 2026-12-01), VPS keeps each club apart.
