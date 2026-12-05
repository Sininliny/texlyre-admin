import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { PortalError } from './forgejo.mjs';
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
  const ws = new WebSocketServer({ noServer: true });
  const upstreamMessages = [];
  ws.on('connection', socket => socket.on('message', bytes => {
    upstreamMessages.push([...bytes]);
    socket.send(bytes);
  }));
  let incoming;
  backend.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    incoming = req;
    if (!req.url.endsWith('/test-room')) return ws.handleUpgrade(req, socket, head, client => ws.emit('connection', client));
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

  return { app, forgejo, browser, gate, sync, upstreamMessages, incoming: () => incoming };
}

function tokenFrom(html, kind) {
  return html.match(new RegExp('/' + kind + '#([A-Za-z0-9_-]{43})'))?.[1];
}

test('community project roles, links, comments and WebSocket permissions stay in sync', async t => {
  const { app, forgejo, browser, sync, upstreamMessages } = await fixture(t);
  const root = '/_account/projects';
  const owner = browser(editor, forgejo.users.get('owner'), 'editor');
  const peer = (name, id) => {
    const user = { login: name, id, active: true };
    forgejo.users.set(name, user);
    return browser(editor, user, 'editor');
  };
  const reader = peer('reader', 800);
  const commenter = peer('reviewer', 801);
  const editorUser = peer('editor', 802);
  const outsider = peer('outsider', 803);
  const created = await owner.request(root, { name: 'Community paper' });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.match(id, /^c-/);
  assert.equal((await outsider.request(root + '/' + id, { action: 'archive' })).status, 403);
  const links = root + '/' + id + '/links';
  const comments = root + '/' + id + '/comments';
  const create = role => owner.request(links, { action: 'create', role, days: '7' });
  assert.equal((await create('reader')).status, 409);
  assert.equal((await owner.request(links, { action: 'settings', enabled: 'true' })).status, 200);
  assert.equal((await create('owner')).status, 400);
  assert.equal((await editorUser.request(links)).status, 403);
  const redeem = (person, token) => person.request(root + '/redeem', { token });
  for (const [access, person] of [['reader', reader], ['commenter', commenter], ['editor', editorUser]]) {
    const { token } = await (await create(access)).json();
    assert.deepEqual(await (await redeem(person, token)).json(), { id, role: access });
  }
  assert.equal((await reader.request(comments, { action: 'add', body: 'No' })).status, 403);
  const note = await (await commenter.request(comments, { action: 'add', body: 'Review the derivation' })).json();
  assert.equal(note[0].author, 'reviewer');
  assert.equal((await (await reader.request(comments)).json())[0].body, 'Review the derivation');
  assert.equal((await reader.request(comments, { action: 'delete', comment: note[0].id })).status, 403);
  assert.equal((await editorUser.request(comments, { action: 'delete', comment: note[0].id })).status, 404);
  assert.equal((await outsider.request(comments)).status, 403);

  function socket(person, collection = 'files_v1') {
    return new WebSocket(sync.replace('http:', 'ws:') + '/yjs/test/' + id + '-' + collection, {
      origin: editor, headers: { Cookie: person.cookie() },
    });
  }
  async function refused(person, collection) {
    const ws = socket(person, collection);
    ws.on('error', () => {});
    const [request, response] = await once(ws, 'unexpected-response');
    request.destroy();
    assert.equal(response.statusCode, 403);
  }
  await refused(outsider);
  await refused(reader, 'chat?fake=-files_v1');
  const readSocket = socket(reader);
  const reviewSocket = socket(commenter);
  const editSocket = socket(editorUser);
  t.after(() => { readSocket.terminate(); reviewSocket.terminate(); editSocket.terminate(); });
  await Promise.all([readSocket, reviewSocket, editSocket].map(ws => once(ws, 'open')));
  const read = new Uint8Array([0, 0, 1, 0]);
  const write = new Uint8Array([0, 2, 1, 0]);
  for (const ws of [readSocket, reviewSocket]) {
    ws.send(write);
    const echo = once(ws, 'message');
    ws.send(read);
    assert.deepEqual([...(await echo)[0]], [...read]);
  }
  const edited = once(editSocket, 'message');
  editSocket.send(write);
  assert.deepEqual([...(await edited)[0]], [...write]);
  assert.deepEqual(upstreamMessages, [[...read], [...read], [...write]]);

  const { links: list } = await (await owner.request(links)).json();
  assert(list.every(link => !('token' in link)));
  const commentLink = list.find(item => item.role === 'commenter').id;
  assert.equal((await commenter.request(links, { action: 'copy', link: commentLink })).status, 403);
  const { token: copied } = await (await owner.request(links, { action: 'copy', link: commentLink })).json();
  assert.deepEqual(await (await redeem(commenter, copied)).json(), { id, role: 'commenter' });
  const readerClosed = once(readSocket, 'close');
  assert.equal((await owner.request(links, { action: 'delete', link: list.find(item => item.role === 'reader').id })).status, 200);
  await readerClosed;
  await refused(reader);
  const reviewerClosed = once(reviewSocket, 'close');
  const editorClosed = once(editSocket, 'close');
  await owner.request(links, { action: 'settings', enabled: 'false' });
  await Promise.all([reviewerClosed, editorClosed]);
  assert.equal((await commenter.request(comments)).status, 403);
  await owner.request(links, { action: 'settings', enabled: 'true' });
  app.store.query("UPDATE project_links SET expires = 0 WHERE role = 'editor'").run();
  await refused(editorUser);
  assert.deepEqual(await (await outsider.request(root)).json(), []);
  assert.deepEqual(await (await commenter.request(root)).json(), [{ id, name: 'Community paper', role: 'commenter' }]);
  const project = root + '/' + id;
  assert.equal((await editorUser.request(project, { action: 'archive' })).status, 403);
  assert.equal((await owner.request(project, { action: 'rename', name: 'Revised title' })).status, 200);
  assert.equal((await (await commenter.request(root)).json())[0].name, 'Revised title');
  assert.equal((await owner.request(project, { action: 'archive' })).status, 200);
  assert.deepEqual(await (await owner.request(root)).json(), []);
  await refused(commenter);
});

test('only site administrators can assign ownership of an existing legacy project', async t => {
  const { forgejo, browser } = await fixture(t);
  const owner = forgejo.users.get('owner');
  const member = { login: 'regular-member', id: 21, active: true };
  forgejo.users.set(member.login, member);
  const admin = browser(origin, owner);
  const memberAdmin = browser(origin, member);
  const currentUser = browser(editor, member, 'editor');
  const adminEditor = browser(editor, owner, 'editor');
  const project = '35886431-d473-42bc-908c-066326f88f87';
  const path = '/_account/projects/' + project;
  const fields = { project, owner: member.login, name: 'Existing Latex' };
  assert.deepEqual(await (await currentUser.request(path)).json(), { role: 'legacy' });
  await admin.request('/admin/projects');
  await memberAdmin.request('/account');
  assert.equal((await memberAdmin.request('/admin/projects', fields)).status, 403);
  assert.equal((await admin.request('/admin/projects', fields)).status, 200);
  assert.deepEqual(await (await currentUser.request(path)).json(), { role: 'owner' });
  assert.deepEqual(await (await adminEditor.request(path)).json(), { role: null });
  assert.equal((await admin.request('/admin/projects', fields)).status, 409);
});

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
  assert.match(await (await guest.request('/')).text(), /href="\/signup"/);
  assert.equal((await guest.request('/signup', { ...signup, username: 'openuser' })).status, 303);
  assert.equal(forgejo.users.get('openuser').prohibit_login, false);
  const member = browser(origin, forgejo.users.get('openuser'));
  const accountPage = await member.request('/account');
  assert.match(await accountPage.text(), /https:\/\/git\.example\.test\/api\/v1/);
  assert.equal((await member.request('/admin')).status, 403);
  assert.equal((await member.request('/admin/settings', { mode: 'assisted' })).status, 403);
  await updateSettings('assisted');
  assert.equal((await guest.request('/signup')).status, 404);
  assert.equal((await guest.request('/signup', { ...signup, username: 'closeduser' })).status, 404);
  assert.doesNotMatch(await (await guest.request('/')).text(), /href="\/signup"/);
});

test('one reusable invitation creates multiple members while public registration is closed', async t => {
  const { app, forgejo, browser } = await fixture(t);
  const admin = browser(origin, forgejo.users.get('owner'));
  const first = browser();
  const second = browser();
  await admin.request('/admin/invites');
  const firstPage = await first.request('/join');
  assert.match(await firstPage.text(), /name="username"[^>]+required/);
  await second.request('/join');
  assert.equal((await first.request('/admin/invites/reusable', { days: '7' })).status, 401);

  const issue = async () => {
    const response = await admin.request('/admin/invites/reusable', { days: '7', role: 'admin', username: 'preset' });
    assert.equal(response.status, 200);
    return tokenFrom(await response.text(), 'join');
  };
  const token = await issue();
  const alias = digest(token);
  assert.match(await (await admin.request('/admin/invites')).text(), /Reusable/);
  assert.equal((await first.request('/signup')).status, 404);
  assert.equal((await first.request('/join', { ...signup, token: '' })).status, 410);
  assert.equal((await first.request('/invite', { ...signup, token })).status, 410);

  const invalid = await first.request('/join', { ...signup, token, password: 'short' });
  assert.equal(invalid.status, 400);
  const retryPage = await invalid.text();
  assert.match(retryPage, /Use at least 10 characters/);
  assert(retryPage.includes(`name="token" value="${token}"`));
  assert(retryPage.includes('value="student"'));
  assert(!retryPage.includes('value="short"'));

  const firstPassword = 'first user passphrase';
  const secondPassword = 'second user passphrase';
  const created = await Promise.all([
    first.request('/join', { token, username: 'member-one', password: firstPassword }),
    second.request('/join', { ...signup, token, username: 'member-two', password: secondPassword }),
  ]);
  assert.deepEqual(created.map(response => response.status), [303, 303]);
  for (const [name, password] of [['member-one', firstPassword], ['member-two', secondPassword]]) {
    const account = forgejo.users.get(name);
    assert.equal(account.password, password);
    assert.equal(account.prohibit_login, false);
    assert.equal(account.is_admin, false);
    assert(forgejo.teams.has(name));
  }
  assert.equal((await second.request('/join', { ...signup, username: 'member-one', token })).status, 409);
  assert.equal(forgejo.users.get('member-one').full_name, 'member-one');
  assert.equal(forgejo.users.get('member-one').password, firstPassword);
  assert.equal(app.store.query('SELECT used_by FROM links WHERE token = ?').get(alias).used_by, null);
  assert.equal(app.store.query("SELECT COUNT(*) AS count FROM audit WHERE action = 'Joined with reusable invitation'").get().count, 2);

  const member = browser(origin, forgejo.users.get('member-one'));
  await member.request('/account');
  assert.equal((await member.request('/admin/invites/reusable', { days: '7' })).status, 403);
  assert.equal((await admin.request('/admin/invites/revoke', { id: alias })).status, 303);
  assert.equal((await second.request('/join', { ...signup, token })).status, 410);
  assert.equal((await member.request('/account')).status, 200);
  const expired = await issue();
  app.store.query('UPDATE links SET expires = 0 WHERE token = ?').run(digest(expired));
  app.store.clean();
  assert.match(await (await admin.request('/admin/invites')).text(), /Expired/);
  assert.equal((await first.request('/join', { ...signup, token: expired })).status, 410);
});

test('a shared link cannot resume an unfinished registration from another browser', async t => {
  const { forgejo, browser } = await fixture(t);
  const admin = browser(origin, forgejo.users.get('owner'));
  await admin.request('/admin/invites');
  const issue = await admin.request('/admin/invites/reusable', { days: '7' });
  const token = tokenFrom(await issue.text(), 'join');
  const first = browser();
  const second = browser();
  await first.request('/join');
  await second.request('/join');
  const addTeam = forgejo.addTeam;
  forgejo.addTeam = async () => { throw new PortalError(409, 'Set up the requested team.'); };
  assert.equal((await first.request('/join', { ...signup, token })).status, 409);
  assert.equal(forgejo.users.get(signup.username).prohibit_login, true);
  forgejo.addTeam = addTeam;
  assert.equal((await second.request('/join', { ...signup, token, password: 'a different passphrase' })).status, 409);
  assert.equal((await first.request('/join', { ...signup, token })).status, 303);
  assert.equal(forgejo.users.get(signup.username).password, signup.password);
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
