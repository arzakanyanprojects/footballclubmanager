// Power-safe small files (config.json and friends). A power cut while a file is being rewritten must never leave
// the app with an empty or broken file: we write a temporary file, flush it to disk, then swap it in. The last
// good version is kept as «.bak», and reading falls back to it (or to a finished «.tmp») when the main file is bad.
const fs = require('fs');

function writeFileAtomic(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Windows: antivirus or the search indexer can hold the file for a moment.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (i >= 4) throw err;
      const until = Date.now() + 25 * (i + 1);
      while (Date.now() < until);
    }
  }
}

const parseObject = (text) => {
  const v = JSON.parse(text.replace(/^﻿/, '')); // a file saved by hand in a Windows editor may start with a BOM
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v;
};

// Reads the first good copy: the file itself, a finished temporary copy, then the backup.
// from: 'main' | 'tmp' | 'bak' | null (nothing usable); broken: a file was there but could not be read.
function readJsonSafe(file) {
  let broken = false;
  for (const [from, f] of [['main', file], ['tmp', file + '.tmp'], ['bak', file + '.bak']]) {
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    try {
      return { data: parseObject(text), from, broken };
    } catch {
      if (from === 'main') broken = true;
    }
  }
  return { data: null, from: null, broken };
}

// space: JSON indentation (2 for human-edited config files, 0 for compact machine files).
// backup: false skips the «.bak» copy (a frequently rewritten machine file: the write is still atomic via tmp + rename).
function writeJsonSafe(file, obj, space = 2, { backup = true } = {}) {
  // Keep the current version as the backup — only when it is good, so a broken file never replaces a good backup.
  if (backup) try {
    const cur = fs.readFileSync(file, 'utf8');
    parseObject(cur);
    writeFileAtomic(file + '.bak', cur);
  } catch {}
  writeFileAtomic(file, JSON.stringify(obj, null, space));
}

module.exports = { writeFileAtomic, readJsonSafe, writeJsonSafe };
