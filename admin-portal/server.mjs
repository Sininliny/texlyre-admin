import { createHmac } from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { accountService, active, displayName, integer, linkState, modes, role, username } from './accounts.mjs';
import { forgejoClient, humanError, PortalError } from './forgejo.mjs';
import { projectService, validProjectId } from './projects.mjs';
import { day, digest, isToken, minute, openStore, reusableInvite, secret } from './store.mjs';
import * as view from './views.mjs';
import { syncServer } from './websocket.mjs';

const csrfCookie = '__Host-portal_csrf';
const authCookie = '__Host-portal_session';
const editorCookie = '__Host-texlyre_session';
const css = readFileSync(new URL('./portal.css', import.meta.url));
const js = readFileSync(new URL('./portal.js', import.meta.url));

export function readConfig(env = process.env) {
  const base = env.BASE_DOMAIN?.toLowerCase();
  if (!base || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/i.test(base)) {
    throw new Error('Set BASE_DOMAIN to the bare server domain.');
  }
  const credentials = name => {
    const file = env[name + '_FILE'];
    if (!file) throw new Error('Set the file path for ' + name + '.');
    const value = readFileSync(file, 'utf8').trim();
    if (!value) throw new Error('Credential file is empty for ' + name + '.');
    return value;
  };
  const localKeySecret = readFileSync(env.PORTAL_LOCAL_KEY_SECRET_FILE || '/run/portal-credentials/local-key-secret');
  if (localKeySecret.length !== 32) throw new Error('The local-key secret must contain 32 random bytes.');
  const editorOrigin = 'https://texlyre.' + base;
  const forgejoOrigin = 'https://git.' + base;
  const yjsUpstream = new URL(env.PORTAL_YJS_UPSTREAM || 'http://texlyre-yjs:1234');
  if (yjsUpstream.protocol !== 'http:' || yjsUpstream.pathname !== '/' ||
      yjsUpstream.username || yjsUpstream.password || yjsUpstream.search || yjsUpstream.hash) {
    throw new Error('Set PORTAL_YJS_UPSTREAM to the internal HTTP origin of the sync service.');
  }
  return {
    authOrigin: 'https://auth.' + base, editorOrigin, forgejoOrigin, yjsUpstream,
    clientId: credentials('PORTAL_OAUTH_CLIENT_ID'), clientSecret: credentials('PORTAL_OAUTH_CLIENT_SECRET'),
    localKeySecret,
    adminToken: credentials('PORTAL_FORGEJO_ADMIN_TOKEN'),
    botUsername: username(env.PORTAL_BOT_USERNAME || 'portal-bot'),
    archiveOrg: username(env.PORTAL_ARCHIVE_ORG || 'portal-archive'),
    dataPath: env.PORTAL_DATABASE || '/data/portal.sqlite',
  };
}

function getCookie(req, name) {
  return (req.headers.cookie ?? '').split(';').map(part => part.trim())
    .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function setCookie(res, name, value, maxAge) {
  res.appendHeader('Set-Cookie', `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAge / 1000))}; Secure; HttpOnly; SameSite=Lax`);
}

function headers(res, config) {
  res.setHeader('Cache-Control', 'no-store');
  // Preserve the Origin header on browser form submissions and keep callback queries private.
  res.setHeader('Referrer-Policy', 'strict-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; form-action 'self' ${config.authOrigin} ${config.editorOrigin} ${config.forgejoOrigin}; base-uri 'none'; frame-ancestors 'none'`);
}

function html(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

function redirect(res, location, code = 303) {
  res.writeHead(code, { Location: location }).end();
}

async function parseForm(req, origin) {
  if (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
    throw new PortalError(403, 'Reload the form and submit it again from this site.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new PortalError(413, 'The submitted form is too large.');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function verifiedCsrf(req, form) {
  const token = getCookie(req, csrfCookie);
  if (!isToken(token) || form.get('csrf') !== token) {
    throw new PortalError(403, 'This form expired. Reload the page and submit it again.');
  }
  return token;
}

function returnPath(value, origin) {
  if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.length > 3000) return '/texlyre/';
  const uri = new URL(value, origin);
  return uri.origin === origin && (uri.pathname === '/texlyre' || uri.pathname.startsWith('/texlyre/'))
    ? uri.pathname + uri.search + uri.hash : '/texlyre/';
}

function limiter() {
  const buckets = new Map();
  const timer = setInterval(() => {
    for (const [key, bucket] of buckets) if (bucket.ends <= Date.now()) buckets.delete(key);
  }, minute);
  timer.unref();
  return (req, action) => {
    // Only Traefik can reach this listener publicly. Its entrypoint sanitizes forwarded addresses.
    const ip = req.headers['x-forwarded-for']?.split(',').at(-1)?.trim() ?? req.socket.remoteAddress;
    const key = action + ':' + ip;
    let bucket = buckets.get(key);
    if (!bucket || bucket.ends <= Date.now()) {
      if (buckets.size >= 4096 && !buckets.has(key)) throw new PortalError(429, 'Try again in one minute.');
      bucket = { ends: Date.now() + minute, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > 10) throw new PortalError(429, 'Too many attempts. Try again in one minute.');
  };
}

export function createPortal(config, forgejo = forgejoClient(config)) {
  const store = openStore(config.dataPath);
  const accounts = accountService(store, forgejo, config);
  const projects = projectService(store, config.localKeySecret);
  const { query } = store;
  const enforceLimit = limiter();
  const editorCache = new Map();

  store.clean();
  const cleanup = setInterval(() => {
    store.clean();
    for (const [key, entry] of editorCache) if (entry.expires <= Date.now()) editorCache.delete(key);
  }, minute);
  cleanup.unref();

  async function identity(session, cached = false) {
    if (!session || session.username.toLowerCase() === config.botUsername) return null;
    let user;
    if (cached) {
      let entry = editorCache.get(session.subject);
      if (!entry || entry.expires <= Date.now()) {
        entry = { expires: Date.now() + 20_000, result: forgejo.user(session.username) };
        editorCache.set(session.subject, entry);
      }
      user = await entry.result;
    } else {
      user = await forgejo.user(session.username);
    }
    if (user?.id !== session.subject || !active(user) || accounts.waiting(user)) return null;
    return user;
  }

  async function editorSession(req) {
    const session = store.lookupSession('editor', getCookie(req, editorCookie));
    return await identity(session, true) ? session : null;
  }

  function handoff(res, session) {
    const token = store.exchange('editor', { family: session.family }, minute);
    return html(res, view.editorHandoff(config, token));
  }

  function revokeFamily(req, res, audience, cookieName) {
    const session = store.lookupSession(audience, getCookie(req, cookieName));
    if (session) query('DELETE FROM sessions WHERE family = ?').run(session.family);
    setCookie(res, cookieName, '', 0);
    if (!session) return config.authOrigin + '/';
    const ticket = store.exchange('logout', {}, minute);
    return config.forgejoOrigin + '/_account/sign-out?ticket=' + ticket;
  }

  async function onEditor(req, res, url) {
    if (url.pathname === '/_account/projects' || url.pathname.startsWith('/_account/projects/')) {
      try {
        const session = await editorSession(req);
        if (!session) throw new PortalError(401, 'Sign in to continue.');
        return await onProjects(req, res, url, session);
      } catch (error) {
        const safe = humanError(error);
        if (!(error instanceof PortalError)) console.error('Project request failed', error.constructor.name);
        return json(res, { error: safe.message }, safe.status);
      }
    }
    if (req.method === 'GET' && url.pathname === '/_account/me') {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin') return res.writeHead(403).end();
      const session = store.lookupSession('editor', getCookie(req, editorCookie));
      const user = await identity(session);
      if (!user || !store.lookupSession('editor', getCookie(req, editorCookie))) return res.writeHead(401).end();
      const subject = String(user.id);
      const isAdmin = user.is_admin === true;
      const localKey = createHmac('sha256', config.localKeySecret).update('forgejo:' + subject).digest('base64url');
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({
        subject, username: user.login, displayName: user.full_name?.trim() || user.login,
        projectAccess: true,
        isAdmin, localKey, sessionExpires: session.expires,
        links: {
          account: config.authOrigin + '/account',
          ...(isAdmin ? { admin: config.authOrigin + '/admin' } : {}),
          forgejo: config.forgejoOrigin + '/',
          signIn: config.authOrigin + '/',
        },
      }));
    }
    if (req.method === 'POST' && url.pathname === '/_account/logout') {
      if (req.headers.origin !== config.editorOrigin) return res.writeHead(403).end();
      const next = revokeFamily(req, res, 'editor', editorCookie);
      return res.writeHead(204, { 'X-Portal-Sign-Out': next }).end();
    }
    if (req.method === 'GET' && url.pathname === '/_account/start') {
      return html(res, view.editorStart(config, returnPath(url.searchParams.get('to'), config.editorOrigin)));
    }
    if (req.method === 'POST' && url.pathname === '/_account/claim') {
      const form = await parseForm(req, config.authOrigin);
      const ticket = store.redeem('editor', form.get('ticket'));
      const original = ticket && query("SELECT * FROM sessions WHERE family = ? AND audience = 'auth' AND expires > ?")
        .get(ticket.family, Date.now());
      if (!await identity(original)) throw new PortalError(401, 'The editor link expired. Sign in again.');
      const session = store.session('editor', original.subject, original.username, original.family, original.expires);
      setCookie(res, editorCookie, session.token, session.expires - Date.now());
      return redirect(res, '/_account/complete');
    }
    if (req.method === 'GET' && url.pathname === '/_account/complete') {
      return html(res, view.editorComplete(config));
    }
    throw new PortalError(404, 'This page does not exist.');
  }

  async function onProjects(req, res, url, session) {
    const root = '/_account/projects';
    const path = url.pathname;
    const isPost = req.method === 'POST';
    if (!isPost && req.method !== 'GET') throw new PortalError(405, 'Use GET or POST.');
    const values = isPost ? await parseForm(req, config.editorOrigin) : null;
    if (isPost && !store.lookupSession('editor', getCookie(req, editorCookie))) {
      throw new PortalError(401, 'Sign in to continue.');
    }
    if (path === root) {
      if (!isPost) return json(res, projects.list(session.subject));
      enforceLimit(req, 'community project creation');
      return json(res, { id: projects.create(values.get('name'), session.subject) }, 201);
    }
    if (path === root + '/redeem' && isPost) {
      enforceLimit(req, 'project share redemption');
      return json(res, projects.redeem(values.get('token'), session.subject));
    }
    const [, id, resource] = path.slice(root.length).split('/');
    if (!validProjectId(id) || path !== root + '/' + id + (resource ? '/' + resource : '')) {
      throw new PortalError(404, 'This project endpoint does not exist.');
    }
    if (!resource) return json(res, isPost
      ? projects.update(id, session, values.get('action'), values)
      : { role: projects.role(id, session.subject) });
    if (resource === 'links') return json(res, projects.manage(id, session, isPost ? values.get('action') : 'list', values));
    if (resource === 'comments') {
      const action = isPost ? values.get('action') : 'list';
      if (!['list', 'add', 'delete'].includes(action)) throw new PortalError(400, 'Unknown comment action.');
      if (action === 'add') enforceLimit(req, 'project comments');
      return json(res, projects.comments(id, session, action, values));
    }
    throw new PortalError(404, 'This project endpoint does not exist.');
  }

  async function onAuth(req, res, url) {
    const { pathname } = url;
    const nextEditor = url.searchParams.get('next') === 'editor';
    const inviteKind = pathname === '/join' ? reusableInvite : pathname === '/invite' ? 'invite' : null;
    if (req.method === 'GET' && pathname === '/oauth/callback') {
      const cookie = getCookie(req, csrfCookie);
      const flow = isToken(cookie) && store.redeem('oauth', url.searchParams.get('state'), digest(cookie));
      if (!flow || !url.searchParams.get('code')) {
        store.audit('Forgejo', 'Sign-in callback refused');
        throw new PortalError(401, 'Sign-in expired or was declined. Start again from the sign-in page.');
      }
      let profile;
      try {
        profile = await forgejo.oauthAccount(url.searchParams.get('code'), flow.verifier);
      } catch (error) {
        store.audit('Forgejo', 'Sign-in exchange failed');
        throw error;
      }
      const user = typeof profile.login === 'string' && await identity({ username: profile.login, subject: profile.id });
      if (!user) {
        store.audit(profile.login || 'Forgejo', 'Sign-in refused');
        throw new PortalError(403, 'This account has no active access. Contact an administrator.');
      }
      const old = store.lookupSession('auth', getCookie(req, authCookie));
      if (old) query('DELETE FROM sessions WHERE family = ?').run(old.family);
      const session = store.session('auth', user.id, user.login);
      setCookie(res, authCookie, session.token, session.expires - Date.now());
      query('INSERT INTO last_login VALUES (?, ?) ON CONFLICT(subject) DO UPDATE SET time = excluded.time')
        .run(user.id, Date.now());
      store.audit(user.login, 'Signed in');
      return (flow.editor || !user.is_admin) ? handoff(res, session) : redirect(res, '/account');
    }

    const settings = store.settings();
    if (req.method === 'POST') {
      if (pathname === '/signup' || inviteKind) enforceLimit(req, 'registration');
      if (pathname === '/password' || pathname === '/oauth/start') enforceLimit(req, pathname);
      const form = await parseForm(req, config.authOrigin);
      const csrf = verifiedCsrf(req, form);

      if (pathname === '/oauth/start') {
        const verifier = secret();
        const state = store.exchange('oauth', { browser: digest(csrf), verifier, editor: form.get('next') === 'editor' }, 10 * minute);
        const destination = new URL(config.forgejoOrigin + '/login/oauth/authorize');
        destination.search = new URLSearchParams({
          client_id: config.clientId, response_type: 'code', redirect_uri: config.authOrigin + '/oauth/callback',
          scope: 'openid profile', state, code_challenge: digest(verifier), code_challenge_method: 'S256',
        });
        return redirect(res, destination.href);
      }
      if (pathname === '/signup' || inviteKind) {
        let pending;
        try {
          pending = await accounts.mutate(() => accounts.provision(form, digest(csrf), inviteKind));
        } catch (error) {
          if (inviteKind !== reusableInvite || !(error instanceof PortalError) || ![400, 409].includes(error.status)) {
            throw error;
          }
          return html(res, view.signup(csrf, settings.mode, {
            action: pathname,
            values: form,
            error: error.message,
          }), error.status);
        }
        const destination = form.get('next') === 'editor' ? '/?next=editor' : '/';
        return pending
          ? html(res, view.message('Waiting for approval', 'Your account will be available after an administrator approves it.', destination))
          : redirect(res, destination);
      }
      if (pathname === '/password') {
        await accounts.mutate(() => accounts.setPassword(form));
        return html(res, view.message('Password saved', 'You can now sign in with your new password.'));
      }
      if (pathname === '/logout') {
        return redirect(res, revokeFamily(req, res, 'auth', authCookie));
      }

      return accounts.mutate(async () => {
        const session = store.lookupSession('auth', getCookie(req, authCookie));
        const agent = await identity(session);
        const user = agent && { ...agent, portalNavigation: config };
        if (!user) throw new PortalError(401, 'Sign in to continue.');
        if (pathname === '/account') {
          await forgejo.update(user, { full_name: displayName(form.get('name')) });
          store.audit(user.login, 'Changed display name');
          return redirect(res, '/account');
        }
        if (!pathname.startsWith('/admin/') || !user.is_admin) throw new PortalError(403, 'Administrator access is required.');
        return onAdminPost(res, pathname, form, user);
      });
    }
    if (req.method !== 'GET') throw new PortalError(405, 'Use GET or POST.');

    let csrf = getCookie(req, csrfCookie);
    if (!isToken(csrf)) {
      csrf = secret();
      setCookie(res, csrfCookie, csrf, 30 * day);
    }
    if (pathname === '/signup') {
      if (settings.mode === 'assisted') throw new PortalError(404, 'Public registration is closed.');
      return html(res, view.signup(csrf, settings.mode, { editor: nextEditor }));
    }
    if (inviteKind) return html(res, view.signup(csrf, settings.mode, { action: pathname }));
    if (pathname === '/setup' || pathname === '/reset') return html(res, view.passwordPage(csrf, pathname.slice(1)));

    const session = store.lookupSession('auth', getCookie(req, authCookie));
    const agent = await identity(session);
    const user = agent && { ...agent, portalNavigation: config };
    if (pathname === '/') {
      if (user) return nextEditor ? handoff(res, session) : redirect(res, '/account');
      return html(res, view.signIn(csrf, settings.mode, nextEditor));
    }
    if (!user) return redirect(res, '/');
    if (pathname === '/account') return html(res, view.account(user, csrf, config));
    if (!user.is_admin) throw new PortalError(403, 'Administrator access is required.');
    if (pathname === '/admin') {
      const search = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
      const needle = search.toLowerCase();
      const records = (await forgejo.listUsers())
        .filter(entry => entry.login.toLowerCase() !== config.botUsername
          && [entry.login, entry.full_name ?? ''].some(name => name.toLowerCase().includes(needle)))
        .map(entry => ({
          user: entry, state: accounts.state(entry),
          last: Math.max(Date.parse(entry.last_login) || 0,
            query('SELECT time FROM last_login WHERE subject = ?').get(entry.id)?.time ?? 0),
        }));
      return html(res, view.users(user, csrf, records, search));
    }
    if (pathname === '/admin/invites') {
      const records = query("SELECT * FROM links WHERE kind IN ('invite', ?) ORDER BY created DESC").all(reusableInvite);
      return html(res, view.invites(user, csrf, records, settings));
    }
    if (pathname === '/admin/settings') return html(res, view.settingsPage(user, csrf, settings));
    if (pathname === '/admin/projects') return html(res, view.projectsPage(user, csrf));
    if (pathname === '/admin/audit') {
      const page = integer(url.searchParams.get('page') ?? '1', 'Page', 1, 10000) - 1;
      const records = query('SELECT * FROM audit ORDER BY id DESC LIMIT 101 OFFSET ?').all(page * 100);
      return html(res, view.auditPage(user, records, page));
    }
    throw new PortalError(404, 'This page does not exist.');
  }

  async function onAdminPost(res, path, form, user) {
    if (path === '/admin/projects') {
      const id = form.get('project')?.trim();
      if (!id) throw new PortalError(400, 'Enter the existing project ID.');
      const owner = await forgejo.user(username(form.get('owner')));
      if (!active(owner) || accounts.waiting(owner) || owner.login === config.botUsername) {
        throw new PortalError(400, 'Select an active member as the project owner.');
      }
      projects.create(form.get('name'), owner.id, id);
      store.audit(user.login, 'Assigned legacy project owner', id + ' · ' + owner.login);
      return html(res, view.message('Project owner assigned', 'The owner can now create new permissioned share links in the editor.',
        '/admin/projects', 'Back to project access'));
    }
    if (path === '/admin/users') {
      const token = await accounts.create(form, user);
      return html(res, view.issued(user, 'Set-password link', config.authOrigin + '/setup#' + token, '/admin'));
    }
    if (path === '/admin/action') {
      const token = await accounts.action(form, user);
      if (!token) return redirect(res, '/admin');
      const kind = form.get('action') === 'setup' ? 'setup' : 'reset';
      return html(res, view.issued(user, kind === 'setup' ? 'Set-password link' : 'Password-reset link',
        config.authOrigin + '/' + kind + '#' + token, '/admin'));
    }
    if (path === '/admin/invites' || path === '/admin/invites/reusable') {
      const reusable = path === '/admin/invites/reusable';
      const name = !reusable && form.get('username')?.trim() ? username(form.get('username')) : null;
      const days = integer(form.get('days'), 'Invite lifetime', 1, 90);
      if (name && await forgejo.user(name)) throw new PortalError(409, 'That username is unavailable.');
      const token = store.transaction(() => {
        const result = store.issue(reusable ? reusableInvite : 'invite', {
          username: name, role: reusable ? 'member' : role(form.get('role')),
        }, days * day);
        if (reusable) store.audit(user.login, 'Created reusable invitation', digest(result).slice(0, 8));
        else store.audit(user.login, 'Created invitation', name ?? '');
        return result;
      });
      if (reusable) return html(res, view.issued(user, 'Reusable invitation',
        config.authOrigin + '/join#' + token, '/admin/invites', { reference: digest(token).slice(0, 8) }));
      return html(res, view.issued(user, 'Invite link', config.authOrigin + '/invite#' + token, '/admin/invites'));
    }
    if (path === '/admin/invites/revoke') {
      const id = form.get('id');
      const entry = isToken(id) && query("SELECT * FROM links WHERE kind IN ('invite', ?) AND token = ?").get(reusableInvite, id);
      if (!entry || linkState(entry) !== 'Unused') throw new PortalError(409, 'This invitation is no longer active.');
      store.transaction(() => {
        query('UPDATE links SET revoked = ? WHERE token = ?').run(Date.now(), id);
        store.audit(user.login, 'Revoked invitation', entry.kind === reusableInvite ? id.slice(0, 8) : (entry.username ?? ''));
      });
      return redirect(res, '/admin/invites');
    }
    if (path === '/admin/settings') {
      const mode = form.get('mode');
      if (!Object.hasOwn(modes, mode)) throw new PortalError(400, 'Select a registration mode.');
      const team = form.get('team')?.trim();
      if (!team || team.length > 100) throw new PortalError(400, 'Enter a Forgejo team name.');
      const values = {
        mode, team, organization: username(form.get('organization')),
        inviteDays: integer(form.get('inviteDays'), 'Invite lifetime', 1, 90),
        sessionDays: integer(form.get('sessionDays'), 'Session lifetime', 1, 90),
      };
      store.transaction(() => {
        const set = query('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
        for (const [key, value] of Object.entries(values)) set.run(key, JSON.stringify(value));
        store.audit(user.login, 'Updated settings', modes[mode]);
      });
      return redirect(res, '/admin/settings');
    }
    throw new PortalError(404, 'This action does not exist.');
  }

  const web = http.createServer({ requestTimeout: 15_000 }, async (req, res) => {
    headers(res, config);
    try {
      const host = req.headers.host;
      const editor = host === new URL(config.editorOrigin).host;
      const git = host === new URL(config.forgejoOrigin).host;
      if (!editor && !git && host !== new URL(config.authOrigin).host) throw new PortalError(421, 'Unknown site.');
      const url = new URL(req.url, editor ? config.editorOrigin : git ? config.forgejoOrigin : config.authOrigin);
      const asset = editor || git ? '/_account' : '';
      if (req.method === 'GET' && url.pathname === asset + '/portal.css') {
        return res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(css);
      }
      if (req.method === 'GET' && url.pathname === asset + '/portal.js') {
        return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(js);
      }
      if (git) {
        if (req.method !== 'GET' || url.pathname !== '/_account/sign-out') return res.writeHead(404).end();
        if (!store.redeem('logout', url.searchParams.get('ticket'))) return redirect(res, config.authOrigin + '/');
        const csp = res.getHeader('Content-Security-Policy');
        res.setHeader('Content-Security-Policy', csp + "; connect-src 'self'");
        return html(res, view.forgejoSignOut(config));
      }
      if (editor) return await onEditor(req, res, url);
      return await onAuth(req, res, url);
    } catch (error) {
      const safe = humanError(error);
      if (!(error instanceof PortalError)) console.error('Portal request failed', error.constructor.name, error.status ?? '');
      if (safe.status === 429) res.setHeader('Retry-After', '60');
      if (!res.headersSent) html(res, view.message('Account portal', safe.message, config.authOrigin + '/'), safe.status);
      else res.end();
    }
  });

  web.once('close', () => clearInterval(cleanup));

  const gate = http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
    headers(res, config);
    if (req.url === '/health') return res.writeHead(204).end();
    if (req.url !== '/verify') return res.writeHead(404).end();
    try {
      if (await editorSession(req)) return res.writeHead(204).end();
      const method = req.headers['x-forwarded-method'];
      const fetchMode = req.headers['sec-fetch-mode'];
      const htmlRequest = req.headers.accept?.includes('text/html') || (!fetchMode && req.headers.accept === '*/*');
      if (method === 'GET' && (fetchMode === 'navigate' || (!fetchMode && htmlRequest))) {
        const target = returnPath(req.headers['x-forwarded-uri'], config.editorOrigin);
        return redirect(res, config.editorOrigin + '/_account/start?' + new URLSearchParams({ to: target }), 302);
      }
      return res.writeHead(401).end();
    } catch {
      return res.writeHead(503).end();
    }
  });

  return { web, gate, sync: syncServer(config, editorSession, projects), store };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const portal = createPortal(readConfig());
  portal.web.listen(3000, '0.0.0.0');
  portal.gate.listen(3001, '0.0.0.0');
  portal.sync.listen(3002, '0.0.0.0');
}
