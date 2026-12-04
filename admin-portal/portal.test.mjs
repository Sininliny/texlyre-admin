import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPortal } from './server.mjs';
import { day, digest, secret } from './store.mjs';

const origin = 'https://auth.example.test';
const editor = 'https://texlyre.example.test';
const signup = { username: 'student', name: 'Student', password: 'a solid passphrase' };

function fakeForgejo() {
  const users = new Map([
    ['owner', { login: 'owner', id: 1, active: true, is_admin: true, full_name: 'Owner' }],
    ['portal-bot', { login: 'portal-bot', id: 2, active: true, is_admin: true }],
  ]);
  const teams = new Set();
  const removals = [];
  let id = 2;
  return {
    users, teams, removals,
    async user(name) { return users.get(name) ?? null; },
    async listUsers() { return [...users.values()]; },
    async create(registration, fullName) {
      assert(!users.has(registration.username));
      const user = { login: registration.username, id: ++id, active: true,
        login_name: registration.marker, full_name: fullName };
      users.set(user.login, user);
      return user;
    },
    async update(user, fields) {
      const { admin, ...rest } = fields;
      const updated = { ...user, ...rest, is_admin: admin ?? user.is_admin };
      users.set(user.login, updated);
      return updated;
    },
    async addTeam(name) { teams.add(name); },
    async remove(user, keep) {
      removals.push([user.login, keep]);
      users.delete(user.login);
    },
    async oauthAccount(code, verifier) {
      assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
      const user = users.get(code);
      assert(user && !user.prohibit_login);
      return user;
    },
  };
}

async function requestHttp(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, res => {
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
        status: res.statusCode, headers,
      })));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ? String(body) : undefined);
  });
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'texlyre-portal-test-'));
  const backend = http.createServer();
  const sockets = new Set();
  let incoming;
  backend.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    incoming = req;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const yjsUpstream = new URL(await listen(backend));
  const forgejo = fakeForgejo();
  const app = createPortal({
    authOrigin: origin, editorOrigin: editor, forgejoOrigin: 'https://git.example.test',
    yjsUpstream, clientId: 'fake-client', botUsername: 'portal-bot',
    dataPath: join(folder, 'portal.sqlite'), localKeySecret: Buffer.alloc(32, 7),
  }, forgejo);
  const [web, gate, sync] = await Promise.all([app.web, app.gate, app.sync].map(listen));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([app.web, app.gate, app.sync, backend]
      .map(server => new Promise(resolve => server.close(resolve))));
    app.store.db.close();
    await rm(folder, { recursive: true, force: true });
  });

  function browser(host = origin, account, audience = 'auth') {
    const jar = {};
    if (account) {
      const session = app.store.session(audience, account.id, account.login);
      jar[audience === 'auth' ? '__Host-portal_session' : '__Host-texlyre_session'] = session.token;
    }
    const cookie = () => Object.entries(jar).map(([name, value]) => name + '=' + value).join('; ');
    async function request(path, fields, from = host, extraHeaders = {}) {
      const result = await requestHttp(web + path, {
        method: fields ? 'POST' : 'GET',
        headers: {
          Host: new URL(host).host, Cookie: cookie(), ...extraHeaders,
          ...(fields ? { Origin: from, 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
      }, fields && new URLSearchParams({ csrf: jar['__Host-portal_csrf'] ?? '', ...fields }));
      for (const line of result.headers.getSetCookie()) {
        const [name, value] = line.split(';', 1)[0].split('=');
        jar[name] = value;
      }
      return result;
    }
    return { request, cookie, jar };
  }

  return { app, forgejo, browser, gate, sync, incoming: () => incoming };
}

function tokenFrom(html, kind) {
  return html.match(new RegExp('/' + kind + '#([A-Za-z0-9_-]{43})'))?.[1];
}

async function upgrade(base, cookie, source = editor) {
  return new Promise((resolve, reject) => {
    const request = http.get(base + '/yjs/test-room', {
      headers: { Cookie: cookie, Origin: source, Connection: 'Upgrade', Upgrade: 'websocket' },
    });
    request.once('response', response => {
      response.resume();
      resolve({ status: response.statusCode });
    });
    request.once('upgrade', (response, socket) => resolve({ status: response.statusCode, socket }));
    request.once('error', reject);
  });
}

test('editor redirect, OAuth state and PKCE, host-scoped handoff and Yjs authorization', async t => {
  const { browser, gate, sync, incoming } = await fixture(t);
  const headers = { 'X-Forwarded-Method': 'GET', 'X-Forwarded-Uri': '/texlyre/?view=recent', Accept: 'text/html' };
  const denied = await requestHttp(gate + '/verify', { headers });
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), editor + '/_account/start?to=%2Ftexlyre%2F%3Fview%3Drecent');
  assert.equal((await upgrade(sync, '')).status, 401);
  assert.equal((await upgrade(sync, '', 'https://other.example.test')).status, 403);

  const auth = browser();
  const ui = browser(editor);
  const start = await ui.request('/_account/start?to=%2Ftexlyre%2F%3Fview%3Drecent');
  assert.match(await start.text(), /data-return="\/texlyre\/\?view=recent"/);
  await auth.request('/?next=editor');
  const oauth = await auth.request('/oauth/start', { next: 'editor' });
  const provider = new URL(oauth.headers.get('location'));
  assert.equal(provider.searchParams.get('code_challenge_method'), 'S256');
  const state = provider.searchParams.get('state');
  assert.equal((await browser().request('/oauth/callback?code=owner&state=' + state)).status, 401);
  const callback = await auth.request('/oauth/callback?code=owner&state=' + state);
  assert.match(callback.headers.get('set-cookie'), /__Host-portal_session=.+; Secure; HttpOnly; SameSite=Lax/);
  const ticket = (await callback.text()).match(/name="ticket" value="([^"]+)"/)[1];
  assert.equal((await ui.request('/_account/claim', { ticket }, 'https://other.example.test')).status, 403);
  const claim = await ui.request('/_account/claim', { ticket }, origin);
  assert.equal(claim.status, 303);
  assert.equal(claim.headers.get('location'), '/_account/complete');
  assert.equal((await ui.request('/_account/claim', { ticket }, origin)).status, 401);
  assert.equal((await requestHttp(gate + '/verify', { headers: { ...headers, Cookie: ui.cookie() } })).status, 204);
  assert.equal((await requestHttp(gate + '/verify', { headers: { ...headers, Cookie: auth.cookie() } })).status, 302);
  const live = await upgrade(sync, ui.cookie());
  assert.equal(live.status, 101);
  assert.equal(incoming().url, '/yjs/test-room');
  assert.equal(incoming().headers.cookie, undefined);
  const closed = once(live.socket, 'end', { signal: AbortSignal.timeout(17_000) });
  await auth.request('/logout', {});
  assert.equal((await upgrade(sync, ui.cookie())).status, 401);
  await closed;
  live.socket.destroy();
});

test('registration modes, single-use invites and setup links, and role boundaries', async t => {
  const { app, forgejo, browser, sync } = await fixture(t);
  const admin = browser(origin, forgejo.users.get('owner'));
  await admin.request('/admin');
  const guest = browser();
  await guest.request('/');
  assert.equal((await guest.request('/signup')).status, 404);
  assert.equal((await guest.request('/signup', signup)).status, 404);

  const issue = async fields => tokenFrom(await (await admin.request('/admin/invites', {
    role: 'member', days: '7', ...fields,
  })).text(), 'invite');
  const issued = await issue({ username: 'student' });
  const expired = await issue({});
  const revoked = await issue({});
  app.store.query('UPDATE links SET expires = 0 WHERE token = ?').run(digest(expired));
  await admin.request('/admin/invites/revoke', { id: digest(revoked) });
  const results = await Promise.all([guest.request('/invite', { ...signup, token: issued }),
    guest.request('/invite', { ...signup, token: issued })]);
  assert.deepEqual(results.map(response => response.status).sort(), [303, 410]);
  for (const token of [expired, revoked]) assert.equal((await guest.request('/invite', { ...signup, token })).status, 410);
  assert(forgejo.teams.has('student'));

  const created = await admin.request('/admin/users', { username: 'created', name: 'Created', role: 'member' });
  const setup = tokenFrom(await created.text(), 'setup');
  assert.equal(forgejo.users.get('created').prohibit_login, true);
  assert(Math.abs(app.store.query('SELECT expires FROM links WHERE token = ?').get(digest(setup)).expires - Date.now() - 3 * day) < 2000);
  assert.equal((await guest.request('/password', { token: setup, kind: 'setup', password: 'abc' })).status, 400);
  assert.equal((await guest.request('/password', { token: setup, kind: 'setup', password: signup.password })).status, 200);
  assert.equal((await guest.request('/password', { token: setup, kind: 'setup', password: signup.password })).status, 410);
  assert.equal(forgejo.users.get('created').prohibit_login, false);

  const updateSettings = mode => admin.request('/admin/settings', {
    mode, inviteDays: '7', sessionDays: '14', organization: 'group', team: 'members',
  });
  await updateSettings('approval');
  assert.equal((await guest.request('/signup')).status, 200);
  const pending = await guest.request('/signup', { ...signup, username: 'pending' });
  assert.match(await pending.text(), /Waiting for approval/);
  const user = forgejo.users.get('pending');
  assert.equal(user.prohibit_login, true);
  const pendingEditor = browser(editor, user, 'editor');
  assert.equal((await upgrade(sync, pendingEditor.cookie())).status, 401);
  assert.equal((await admin.request('/admin/action', { username: 'pending', subject: user.id, action: 'approve' })).status, 303);
  assert.equal(forgejo.users.get('pending').prohibit_login, false);
  assert(forgejo.teams.has('pending'));

  await updateSettings('open');
  assert.equal((await guest.request('/signup', { ...signup, username: 'openuser' })).status, 303);
  assert.equal(forgejo.users.get('openuser').prohibit_login, false);
  const member = browser(origin, forgejo.users.get('openuser'));
  const accountPage = await member.request('/account');
  assert.match(await accountPage.text(), /https:\/\/git\.example\.test\/api\/v1/);
  assert.equal((await member.request('/admin')).status, 403);
  assert.equal((await member.request('/admin/settings', { mode: 'assisted' })).status, 403);
  await updateSettings('assisted');
  assert.equal((await guest.request('/signup')).status, 404);
});

test('admin safeguards, password reset and CSRF, revocation and repository choices', async t => {
  const { app, forgejo, browser, sync } = await fixture(t);
  const owner = forgejo.users.get('owner');
  const member = { login: 'member', id: 3, active: true, is_admin: false };
  forgejo.users.set(member.login, member);
  const admin = browser(origin, owner);
  await admin.request('/admin');
  for (const action of ['disable', 'demote', 'delete']) {
    assert.equal((await admin.request('/admin/action', {
      username: owner.login, subject: owner.id, action, confirm: owner.login, repos: 'keep',
    })).status, 409);
  }
  const action = (verb, fields = {}, from = origin) => admin.request('/admin/action', {
    username: member.login, subject: member.id, action: verb, ...fields,
  }, from);
  assert.equal((await action('disable', {}, editor)).status, 403);
  assert.equal((await action('disable', { csrf: secret() })).status, 403);
  const user = browser(editor, member, 'editor');
  const { socket } = await upgrade(sync, user.cookie());
  socket.destroy();
  assert.equal((await action('disable')).status, 303);
  assert.equal(forgejo.users.get('member').prohibit_login, true);
  assert.equal((await upgrade(sync, user.cookie())).status, 401);
  assert.equal((await action('enable')).status, 303);
  assert.equal(forgejo.users.get('member').prohibit_login, false);
  assert.equal((await upgrade(sync, user.cookie())).status, 401);

  const token = tokenFrom(await (await action('reset')).text(), 'reset');
  const guest = browser();
  await guest.request('/reset');
  assert.equal((await guest.request('/password', { token, kind: 'reset', password: 'a new passphrase' })).status, 200);
  assert.equal(forgejo.users.get('member').password, 'a new passphrase');
  assert.equal((await action('delete', { confirm: member.login })).status, 400);
  assert.equal((await action('delete', { confirm: member.login, repos: 'keep' })).status, 303);
  assert.deepEqual(forgejo.removals, [['member', true]]);
  assert.equal(app.store.query('SELECT target FROM audit WHERE action = ?').get('delete').target, 'member');
});

test('per-client sign-in rate limiting and explicit form origins', async t => {
  const { browser } = await fixture(t);
  const guest = browser();
  await guest.request('/');
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await guest.request('/oauth/start', {})).status, 303);
  }
  const limited = await guest.request('/oauth/start', {});
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
});

test('editor identity is same-origin, uncached and stable, and logout revokes the family', async t => {
  const { app, forgejo, browser } = await fixture(t);
  const admin = forgejo.users.get('owner');
  const login = browser(origin, admin);
  const signedOut = browser(editor);
  const missing = await signedOut.request('/_account/me');
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('cache-control'), 'no-store');

  const first = browser(editor, admin, 'editor');
  const second = browser(editor, admin, 'editor');
  const session1 = app.store.lookupSession('editor', first.jar['__Host-texlyre_session']);
  const authSession = app.store.lookupSession('auth', login.jar['__Host-portal_session']);
  app.store.query("UPDATE sessions SET family = ? WHERE token = ?").run(authSession.family, session1.token);

  for (const site of ['same-site', 'cross-site', 'none']) {
    assert.equal((await first.request('/_account/me', null, editor, { 'Sec-Fetch-Site': site })).status, 403);
  }
  const response = await first.request('/_account/me', null, editor, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const identity = await response.json();
  assert.equal(identity.subject, '1');
  assert.equal(identity.displayName, 'Owner');
  assert.equal(identity.links.admin, origin + '/admin');
  assert.match(identity.localKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(identity.localKey, (await (await second.request('/_account/me')).json()).localKey);

  const member = { login: 'member', id: 8, active: true, is_admin: false };
  forgejo.users.set(member.login, member);
  const memberEditor = browser(editor, member, 'editor');
  const memberIdentity = await (await memberEditor.request('/_account/me')).json();
  assert(!('admin' in memberIdentity.links));
  assert.notEqual(memberIdentity.localKey, identity.localKey);

  assert.equal((await first.request('/_account/logout', {}, origin)).status, 403);
  assert.equal((await first.request('/_account/me')).status, 200);
  const logout = await first.request('/_account/logout', {});
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /__Host-texlyre_session=; Path=\/; Max-Age=0/);
  const next = new URL(logout.headers.get('x-portal-sign-out'));
  assert.equal(next.origin, 'https://git.example.test');
  assert.equal(next.pathname, '/_account/sign-out');
  const git = browser(next.origin);
  assert.equal((await git.request(next.pathname + next.search)).status, 200);
  assert.equal((await git.request(next.pathname + next.search)).status, 303);
  assert.equal((await login.request('/account')).status, 303);
  assert.equal((await first.request('/_account/me')).status, 401);
  assert.equal((await second.request('/_account/me')).status, 200);
});
