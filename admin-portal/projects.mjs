import { createHmac, randomUUID } from 'node:crypto';
import { PortalError } from './forgejo.mjs';
import { day, digest, isToken } from './store.mjs';

const idPattern = /^(?:c-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$|^[a-z0-9]{20,32}$/;
const accessOrder = ['reader', 'commenter', 'editor'];
export const validProjectId = id => typeof id === 'string' && idPattern.test(id);

// Match the same raw room segment that the Yjs server uses. Each project may
// have several rooms, including metadata, files, text and chat.
export function roomProject(path) {
  const room = path.split('?', 1)[0].split('/').at(-1);
  if (!room || !/^[a-zA-Z0-9_-]+$/.test(room)) return null;
  const match = room.match(/^((?:c-)?[0-9a-f-]{36}|[a-z0-9]{20,32})-(.+)$/);
  return match && validProjectId(match[1]) ? match[1] : '';
}

export function projectService(store, key) {
  const { query } = store;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS community_projects (
      id TEXT PRIMARY KEY, owner INTEGER NOT NULL, name TEXT NOT NULL,
      links_enabled INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS project_links (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_grants (
      link TEXT NOT NULL, subject INTEGER NOT NULL, PRIMARY KEY (link, subject)
    );
    CREATE INDEX IF NOT EXISTS project_links_project ON project_links(project);
    CREATE INDEX IF NOT EXISTS project_grants_subject ON project_grants(subject);
    CREATE TABLE IF NOT EXISTS project_comments (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, subject INTEGER NOT NULL,
      author TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_comments_order ON project_comments(project, created);
  `);
  const get = id => query('SELECT * FROM community_projects WHERE id = ?').get(id);
  const tokenFor = id => createHmac('sha256', key).update('project-share:' + id).digest('base64url');
  const subscribers = new Set();
  const changed = id => { for (const fn of subscribers) fn(id); };

  function role(id, subject) {
    const row = get(id);
    if (!row) return id.startsWith('c-') ? null : 'legacy';
    if (row.archived) return null;
    if (row.owner === subject) return 'owner';
    if (!row.links_enabled) return null;
    const grants = query(`SELECT l.role FROM project_links l JOIN project_grants g ON l.id = g.link
      WHERE l.project = ? AND g.subject = ? AND l.expires > ?`).all(id, subject, Date.now());
    return accessOrder.findLast(candidate => grants.some(grant => grant.role === candidate)) ?? null;
  }

  function requireAccess(id, subject, allowed) {
    const access = role(id, subject);
    if (!allowed.includes(access)) throw new PortalError(403, 'You do not have permission for this project.');
    return access;
  }

  function projectName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 160) {
      throw new PortalError(400, 'Enter a project name of up to 160 characters.');
    }
    return name.trim();
  }

  function create(name, owner, legacyId) {
    const id = legacyId ?? ('c-' + randomUUID());
    if (legacyId && (!validProjectId(legacyId) || legacyId.startsWith('c-'))) {
      throw new PortalError(400, 'Enter the ID of an existing legacy project.');
    }
    if (get(id)) throw new PortalError(409, 'This project already has an assigned owner.');
    query('INSERT INTO community_projects (id, owner, name) VALUES (?, ?, ?)').run(id, owner, projectName(name));
    if (legacyId) changed(id);
    return id;
  }

  function list(subject) {
    return query(`SELECT DISTINCT p.id, p.name FROM community_projects p
      LEFT JOIN project_links l ON l.project = p.id AND p.links_enabled = 1 AND l.expires > ?
      LEFT JOIN project_grants g ON g.link = l.id AND g.subject = ?
      WHERE p.archived = 0 AND (p.owner = ? OR g.subject IS NOT NULL) ORDER BY p.name`).all(Date.now(), subject, subject)
      .map(row => ({ ...row, role: role(row.id, subject) }));
  }

  function manage(id, session, action, values) {
    requireAccess(id, session.subject, ['owner']);
    if (action === 'settings') {
      if (!['true', 'false'].includes(values.get('enabled'))) throw new PortalError(400, 'Choose whether links are enabled.');
      query('UPDATE community_projects SET links_enabled = ? WHERE id = ?').run(values.get('enabled') === 'true' ? 1 : 0, id);
      store.audit(session.username, values.get('enabled') === 'true' ? 'Enabled project links' : 'Paused project links', id);
      changed(id);
    } else if (action === 'create') {
      if (!get(id).links_enabled) throw new PortalError(409, 'Enable sharing before creating a link.');
      const access = values.get('role');
      const days = Number(values.get('days'));
      if (!accessOrder.includes(access) || !Number.isInteger(days) || days < 1 || days > 90) {
        throw new PortalError(400, 'Choose a role and an expiry from 1 to 90 days.');
      }
      const linkId = randomUUID();
      const token = tokenFor(linkId);
      query('INSERT INTO project_links VALUES (?, ?, ?, ?, ?)').run(linkId, id, digest(token), access, Date.now() + days * day);
      store.audit(session.username, 'Created project link', id + ' · ' + access + ' · ' + linkId);
      return { token };
    } else if (action === 'copy') {
      const link = query('SELECT id, token FROM project_links WHERE id = ? AND project = ? AND expires > ?')
        .get(values.get('link'), id, Date.now());
      if (!link || digest(tokenFor(link.id)) !== link.token) throw new PortalError(410, 'This link can no longer be shared.');
      return { token: tokenFor(link.id) };
    } else if (action === 'delete') {
      store.transaction(() => {
        const link = query('DELETE FROM project_links WHERE id = ? AND project = ? RETURNING id').get(values.get('link'), id);
        if (!link) throw new PortalError(404, 'This share link no longer exists.');
        query('DELETE FROM project_grants WHERE link = ?').run(link.id);
        store.audit(session.username, 'Deleted project link', id + ' · ' + link.id);
      });
      changed(id);
    } else if (action !== 'list') {
      throw new PortalError(404, 'Unknown share action.');
    }
    return {
      enabled: Boolean(get(id).links_enabled),
      links: query('SELECT id, role, expires FROM project_links WHERE project = ? ORDER BY expires DESC').all(id),
    };
  }

  function update(id, session, action, values) {
    requireAccess(id, session.subject, ['owner']);
    if (action === 'rename') {
      query('UPDATE community_projects SET name = ? WHERE id = ?').run(projectName(values.get('name')), id);
    } else if (action === 'archive') {
      store.transaction(() => {
        query('DELETE FROM project_grants WHERE link IN (SELECT id FROM project_links WHERE project = ?)').run(id);
        query('DELETE FROM project_links WHERE project = ?').run(id);
        query('UPDATE community_projects SET links_enabled = 0, archived = 1 WHERE id = ?').run(id);
      });
      changed(id);
    } else {
      throw new PortalError(400, 'Unknown project action.');
    }
    return { ok: true };
  }

  function redeem(token, subject) {
    const link = isToken(token) && query(`SELECT l.id, l.project FROM project_links l JOIN community_projects p ON l.project = p.id
      WHERE l.token = ? AND l.expires > ? AND p.links_enabled = 1`).get(digest(token), Date.now());
    if (!link) throw new PortalError(410, 'This share link is invalid, disabled or expired.');
    query('INSERT OR IGNORE INTO project_grants VALUES (?, ?)').run(link.id, subject);
    return { id: link.project, role: role(link.project, subject) };
  }

  function comments(id, session, action, values) {
    const access = requireAccess(id, session.subject, ['owner', ...accessOrder]);
    if (action === 'add') {
      requireAccess(id, session.subject, ['owner', 'editor', 'commenter']);
      const body = values.get('body')?.trim();
      if (!body || body.length > 2000) throw new PortalError(400, 'Write a comment of up to 2,000 characters.');
      query('INSERT INTO project_comments VALUES (?, ?, ?, ?, ?, ?)').run(
        randomUUID(), id, session.subject, session.username, body, Date.now());
    } else if (action === 'delete') {
      requireAccess(id, session.subject, ['owner', 'editor', 'commenter']);
      const result = query('DELETE FROM project_comments WHERE id = ? AND project = ? AND (subject = ? OR ? = 1)')
        .run(values.get('comment'), id, session.subject, access === 'owner' ? 1 : 0);
      if (!result.changes) throw new PortalError(404, 'The comment no longer exists or cannot be deleted.');
    }
    return query(`SELECT id, author, body, created, subject = ? OR ? = 1 AS removable
      FROM project_comments WHERE project = ? ORDER BY created DESC LIMIT 100`)
      .all(access === 'reader' ? null : session.subject, access === 'owner' ? 1 : 0, id)
      .map(row => ({ ...row, removable: Boolean(row.removable) })).reverse();
  }

  return { role, create, list, manage, update, redeem, comments, subscribe: fn => subscribers.add(fn) };
}
