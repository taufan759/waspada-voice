// Report store. Kept in memory and mirrored to DATA_DIR so a restart keeps recent reports.
// shortcut: one JSON file and capped lists, fine for a demo hotline; move to a database for real traffic.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = process.env.DATA_DIR || path.resolve('data');
const FILE = path.join(DIR, 'reports.json');
const MAX = 300;

let reports = [];
try { reports = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* first run */ }
fs.mkdirSync(path.join(DIR, 'frames'), { recursive: true });

function persist() {
  fs.writeFile(FILE, JSON.stringify(reports.slice(-MAX)), () => {});
}

export function saveFrame(jpeg) {
  const id = crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(path.join(DIR, 'frames', `${id}.jpg`), jpeg);
  return id;
}

export function readFrame(id) {
  if (!/^[a-f0-9]{12}$/.test(id)) return null;
  try { return fs.readFileSync(path.join(DIR, 'frames', `${id}.jpg`)); } catch { return null; }
}

export function addReport(r) {
  const report = {
    id: `WSP-${String(reports.length + 1001).slice(-4)}${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
    createdAt: new Date().toISOString(),
    delivered: false,
    ...r,
  };
  reports.push(report);
  if (reports.length > MAX) reports = reports.slice(-MAX);
  persist();
  return report;
}

// What the public board shows: no caller number, no call id.
export function publicReports(limit = 30) {
  return reports.slice(-limit).reverse().map(({ caller, callSid, delivered, ...rest }) => rest);
}

export const pendingReports = () => reports.filter(r => !r.delivered);

export function markDelivered(id) {
  const r = reports.find(x => x.id === id);
  if (!r) return false;
  r.delivered = true;
  persist();
  return true;
}
