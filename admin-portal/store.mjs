import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const minute = 60_000;
export const day = 24 * 60 * minute;
export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('base64url');
export const reusableInvite = 'invite-reusable';
export const defaults = {
  mode: 'assisted',
  inviteDays: 7,
  sessionDays: 14,
  organization: 'group',
  team: 'members',
};

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, audience TEXT NOT NULL, family TEXT NOT NULL,
      subject INTEGER NOT NULL, username TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_subject ON sessions(subject);
    CREATE INDEX IF NOT EXISTS sessions_family ON sessions(family);
    CREATE TABLE IF NOT EXISTS links (
      token TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL,
      username TEXT, role TEXT, subject INTEGER, used_by TEXT, revoked INTEGER,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registrations (
      username TEXT PRIMARY KEY COLLATE NOCASE, proof TEXT NOT NULL,
      marker TEXT NOT NULL, mode TEXT NOT NULL, role TEXT NOT NULL,
      email TEXT NOT NULL, subject INTEGER, created INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS registrations_subject ON registrations(subject);
    CREATE TABLE IF NOT EXISTS exchanges (
      token TEXT PRIMARY KEY, purpose TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, time INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS last_login (subject INTEGER PRIMARY KEY, time INTEGER NOT NULL);
  `);
  const query = sql => db.prepare(sql);
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function settings() {
    return { ...defaults, ...Object.fromEntries(query('SELECT key, value FROM settings').all()
      .map(({ key, value }) => [key, JSON.parse(value)])) };
  }
  function audit(actor, action, target = '') {
    query('INSERT INTO audit (time, actor, action, target) VALUES (?, ?, ?, ?)')
      .run(Date.now(), actor, action, target);
  }
  function issue(kind, data, lifetime) {
    const token = secret();
    query(`INSERT INTO links (token, kind, expires, username, role, subject, created)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(digest(token), kind, Date.now() + lifetime, data.username ?? null,
        data.role ?? null, data.subject ?? null, Date.now());
    return token;
  }
  function exchange(purpose, data, lifetime) {
    const token = secret();
    query('INSERT INTO exchanges VALUES (?, ?, ?, ?)').run(
      digest(token), purpose, JSON.stringify(data), Date.now() + lifetime);
    return token;
  }
  function redeem(purpose, token, browser = null) {
    if (!isToken(token)) return null;
    const record = query(`DELETE FROM exchanges WHERE token = ? AND purpose = ?
      AND expires > ? AND (? IS NULL OR json_extract(payload, '$.browser') = ?)
      RETURNING payload`).get(digest(token), purpose, Date.now(), browser, browser);
    return record ? JSON.parse(record.payload) : null;
  }
  function session(audience, subject, username, family = secret(), expires = Date.now() + settings().sessionDays * day) {
    const token = secret();
    query('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(
      digest(token), audience, family, subject, username, expires);
    return { token, expires, family };
  }
  function lookupSession(audience, token) {
    if (!isToken(token)) return null;
    return query('SELECT * FROM sessions WHERE token = ? AND audience = ? AND expires > ?')
      .get(digest(token), audience, Date.now()) ?? null;
  }
  function clean() {
    const now = Date.now();
    query('DELETE FROM sessions WHERE expires <= ?').run(now);
    query('DELETE FROM exchanges WHERE expires <= ?').run(now);
    query('DELETE FROM audit WHERE time <= ?').run(now - 180 * day);
    query("DELETE FROM links WHERE kind NOT IN ('invite', ?) AND expires <= ?").run(reusableInvite, now);
  }
  return { db, query, transaction, settings, audit, issue, exchange, redeem, session, lookupSession, clean };
}

export function isToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}
