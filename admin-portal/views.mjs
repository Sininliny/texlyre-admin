import { availableActions, linkState, modes } from './accounts.mjs';
import { reusableInvite } from './store.mjs';

export const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const date = value => {
  const time = new Date(value ?? 0);
  return time.getUTCFullYear() >= 2000 ? time.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';
};
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${esc(value)}">`;
const field = (label, name, attrs = '') =>
  `<label>${label}<input name="${name}" ${attrs}></label>`;
const button = (label, extra = '') => `<button ${extra}>${label}</button>`;
const roleSelect = '<label>Role<select name="role"><option value="member">Member</option><option value="admin">Admin</option></select></label>';
const passwordField = field('Password', 'password', 'type="password" minlength="10" maxlength="255" autocomplete="new-password" required');
function profileFields(required, values, nameRequired = true) {
  const value = name => values ? `value="${esc(values.get(name))}"` : '';
  return field('Username', 'username', `autocomplete="username" maxlength="40" ${value('username')} ${required ? 'required' : ''}`)
    + field(nameRequired ? 'Display name' : 'Display name (optional)', 'name',
      `autocomplete="name" maxlength="100" ${value('name')} ${nameRequired ? 'required' : ''}`)
    + field('Email (optional)', 'email', `type="email" autocomplete="email" maxlength="254" ${value('email')}`);
}
const form = (action, csrf, body, attributes = '') =>
  `<form method="post" action="${action}" ${attributes}>${hidden('csrf', csrf)}${body}</form>`;
const link = (href, label) => `<a href="${esc(href)}">${esc(label)}</a>`;

export function layout(title, body, { user, origin = '', task = '' } = {}) {
  const sites = user?.portalNavigation;
  const apps = sites ? link(sites.editorOrigin + '/texlyre/', 'TeXlyre') + link(sites.forgejoOrigin + '/', 'Forgejo') : '';
  const nav = user
    ? link(origin + '/account', 'Account') + (user.is_admin ? link(origin + '/admin', 'Admin') : '')
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · TeXlyre Accounts</title>
<link rel="stylesheet" href="${origin ? '/_account' : ''}/portal.css">
<script src="${origin ? '/_account' : ''}/portal.js" defer></script></head>
<body data-task="${esc(task)}"><header><nav><a class="brand" href="${origin || '/'}">TeXlyre Accounts</a>${nav}${apps}</nav></header>
<main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

export function signIn(csrf, mode, editor) {
  return layout('Sign in', `<section class="panel"><p>Use your Forgejo account to access TeXlyre, project sync, and Git.</p>
    ${form('/oauth/start', csrf, hidden('next', editor ? 'editor' : '') + button('Continue with Forgejo'))}
    ${mode === 'approval' ? '<p>New accounts need approval before they can sign in.</p>' : ''}
    ${mode === 'assisted' ? '<p>Ask an administrator for access or a password reset link.</p>'
      : '<p>' + link('/signup' + (editor ? '?next=editor' : ''), 'Create an account') + '</p>'}
    </section>`);
}

export function signup(csrf, mode, { action = '/signup', editor = false, values, error } = {}) {
  const invite = action !== '/signup';
  return layout(action === '/invite' ? 'Accept an invitation' : 'Create an account', `<section class="panel">
    ${error ? `<p role="alert">${esc(error)}</p>` : ''}
    ${action === '/join' ? '<p>Choose your username and password. You’ll use them to sign in to TeXlyre and Forgejo.</p>' : ''}
    ${action === '/invite' ? '<p>If your invitation already specifies a username, you may leave that field blank.</p>' : ''}
    ${mode === 'approval' && !invite ? '<p>An administrator will review your request before you can sign in.</p>' : ''}
    ${form(action, csrf,
      (invite ? hidden('token', values?.get('token') ?? '') : hidden('next', editor ? 'editor' : ''))
      + profileFields(action !== '/invite', values, action !== '/join') + passwordField
      + '<small>Use at least 10 characters.</small>' + button(action === '/invite' ? 'Accept invitation' : 'Create account'),
      invite ? 'data-link' : '')}</section>`, { task: invite ? 'link' : '' });
}

export function passwordPage(csrf, kind) {
  return layout(kind === 'setup' ? 'Set your password' : 'Reset your password', `<section class="panel">
    ${form('/password', csrf, hidden('token', '') + hidden('kind', kind) + passwordField
      + '<small>Use at least 10 characters.</small>' + button('Save password'), 'data-link')}
    </section>`, { task: 'link' });
}

export function account(user, csrf, config) {
  return layout('Your account', `<p><a class="primary-link" href="${esc(config.editorOrigin + '/texlyre/')}">Open TeXlyre</a></p><div class="grid"><section class="panel">
    <h2>Profile</h2><p>Signed in as <strong>${esc(user.login)}</strong>.</p>
    ${form('/account', csrf, field('Display name', 'name', `maxlength="100" required value="${esc(user.full_name || user.login)}"`)
      + button('Save display name'))}
    </section><section class="panel"><h2>Password</h2>
    <p>Change your password in Forgejo. The new password applies to all three services.</p>
    ${link(config.forgejoOrigin + '/user/settings/account', 'Change password in Forgejo')}
    </section><section class="panel"><h2>TeXlyre backup</h2>
    <ol><li>Create or choose a repository in Forgejo for your TeXlyre backup.</li>
    <li>Open ${link(config.forgejoOrigin + '/user/settings/applications', 'Forgejo application settings')} and generate a personal access token.</li>
    <li>Give the token repository read/write and user read scopes.</li>
    <li>In TeXlyre’s Forgejo backup settings, enter <code>${esc(config.forgejoOrigin + '/api/v1')}</code> as the API endpoint and paste your token.</li>
    </ol>
    </section><section class="panel"><h2>Session</h2>
    <p>Open ${link(config.editorOrigin + '/texlyre/', 'TeXlyre')} or ${link(config.forgejoOrigin + '/', 'Forgejo')}.</p>
    ${form('/logout', csrf, button('Sign out', 'class="secondary"'))}
</section></div>`, { user });
}

const adminNav = activeTab => `<div class="tabs">
  ${[['/admin', 'Users'], ['/admin/invites', 'Invites'], ['/admin/projects', 'Project access'], ['/admin/settings', 'Settings'], ['/admin/audit', 'Audit log']]
    .map(([href, label]) => `<a href="${href}" ${label === activeTab ? 'aria-current="page"' : ''}>${label}</a>`).join('')}
  </div>`;
const actions = {
  approve: 'Approve', reject: 'Reject', disable: 'Disable', enable: 'Enable',
  promote: 'Make admin', demote: 'Remove admin', reset: 'Create reset link',
  setup: 'Reissue set-password link', delete: 'Delete',
};

export function users(actor, csrf, records, search) {
  const rows = records.map(({ user, state, last }) => {
    const choices = availableActions(state, user.is_admin).map(action => {
      const fields = hidden('username', user.login) + hidden('subject', user.id) + hidden('action', action);
      if (action === 'delete' || action === 'reject') {
        return `<details><summary>${actions[action]}</summary>${form('/admin/action', csrf,
          fields + (action === 'delete'
            ? '<label>Forgejo repositories<select name="repos" required><option value="">Choose…</option><option value="keep">Keep in archive</option><option value="purge">Delete repositories and owned data</option></select></label>'
            : '') + field('Type the username to confirm', 'confirm', 'required autocomplete="off"')
          + button(actions[action], 'class="danger"'))}</details>`;
      }
      return form('/admin/action', csrf, fields + button(actions[action], 'class="secondary"'));
    }).join('');
    return `<tr><th scope="row">${esc(user.login)}<small>${esc(user.full_name)}</small></th>
      <td>${user.is_admin ? 'Admin' : 'Member'}</td><td><span class="status">${esc(state)}</span></td>
      <td>${date(user.created)}</td><td>${date(last)}</td><td><div class="actions">${choices}</div></td></tr>`;
  }).join('');
  return layout('Users', `${adminNav('Users')}<section class="panel compact">
    <details><summary>Create a user</summary>${form('/admin/users', csrf,
      profileFields(true) + roleSelect + button('Create user and password link'))}</details>
    </section><form class="search" method="get" action="/admin">
      ${field('Search by name', 'q', `type="search" value="${esc(search)}" maxlength="100"`)}${button('Search', 'class="secondary"')}
    </form>
    <div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Created</th><th>Last sign-in</th><th>Actions</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6">No users found.</td></tr>'}</tbody></table></div>`, { user: actor });
}

export function invites(user, csrf, records, settings) {
  const expiry = field('Expires in days', 'days', `type="number" min="1" max="90" value="${settings.inviteDays}" required`);
  const rows = records.map(entry => {
    const status = linkState(entry);
    const reusable = entry.kind === reusableInvite;
    return `<tr><th scope="row">${reusable ? 'Reusable' : 'One-time'}<small>${esc(entry.token.slice(0, 8))}</small></th>
      <td>${esc(entry.username || 'Chosen by recipient')}</td><td>${esc(entry.role)}</td>
      <td>${esc(reusable && status === 'Unused' ? 'Active' : status)}</td>
      <td>${date(entry.expires)}</td><td>${status === 'Unused' ? form('/admin/invites/revoke', csrf,
        hidden('id', entry.token) + button('Revoke', 'class="secondary"')) : ''}</td></tr>`;
  }).join('');
  return layout('Invitations', `${adminNav('Invites')}
    <section class="panel"><h2>Create a reusable invite link</h2>
    <p>Share one link with multiple people. Each person chooses their own username and password and joins as a member.</p>
    ${form('/admin/invites/reusable', csrf, expiry + button('Create reusable invite link'))}
    </section>
    <section class="panel compact"><details><summary>Create a one-time invitation</summary>
    ${form('/admin/invites', csrf, field('Preset username (optional)', 'username', 'maxlength="40"') + roleSelect
      + expiry + button('Create one-time invite link'))}</details></section>
    <div class="table-wrap"><table><thead><tr><th>Invitation</th><th>Username</th><th>Role</th><th>Status</th><th>Expires</th><th>Action</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6">No invitations yet.</td></tr>'}</tbody></table></div>`, { user });
}

export function settingsPage(user, csrf, settings) {
  const options = Object.entries(modes).map(([key, label]) =>
    `<option value="${key}" ${key === settings.mode ? 'selected' : ''}>${label}</option>`).join('');
  return layout('Settings', `${adminNav('Settings')}<section class="panel">
    ${form('/admin/settings', csrf, `<label>Public registration<select name="mode">${options}</select></label>
      <small>When closed, people can still register through a valid invitation. Open without approval gives new members access immediately.</small>`
      + field('Default invite lifetime (days)', 'inviteDays', `type="number" min="1" max="90" value="${settings.inviteDays}" required`)
      + field('Session lifetime for new sessions (days)', 'sessionDays', `type="number" min="1" max="90" value="${settings.sessionDays}" required`)
      + field('Forgejo organization', 'organization', `value="${esc(settings.organization)}" maxlength="40" required`)
      + field('Forgejo team', 'team', `value="${esc(settings.team)}" maxlength="100" required`) + button('Save settings'))}</section>`, { user });
}

export function projectsPage(user, csrf) {
  return layout('Project access', `${adminNav('Project access')}<section class="panel">
    <h2>Assign the owner of an existing project</h2>
    <p>Verify the owner before assigning access. The old project URL will open only for the owner and people who accept a new share link.</p>
    ${form('/admin/projects', csrf,
      field('Existing project ID', 'project', 'maxlength="36" required')
      + field('Project name', 'name', 'maxlength="160" required')
      + field('Owner’s Forgejo username', 'owner', 'maxlength="40" required')
      + button('Assign owner'))}</section>`, { user });
}

export function auditPage(user, records, page) {
  const rows = records.slice(0, 100).map(row =>
    `<tr><td>${date(row.time)}</td><td>${esc(row.actor)}</td><td>${esc(row.action)}</td><td>${esc(row.target)}</td></tr>`).join('');
  return layout('Audit log', `${adminNav('Audit log')}<p>Events are kept for 180 days.</p>
    <div class="table-wrap"><table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="4">No events.</td></tr>'}</tbody></table></div>
    <div class="tabs">${page ? link('/admin/audit?page=' + page, 'Newer') : ''}
    ${records.length > 100 ? link('/admin/audit?page=' + (page + 2), 'Older') : ''}</div>`, { user });
}

export function issued(user, title, url, back, { reference } = {}) {
  return layout(title, `<section class="panel">
    ${reference ? `<p>This link can be used until it expires or you revoke invitation <strong>${esc(reference)}</strong>.</p>`
      : '<p>Copy this link and send it directly to the intended recipient.</p>'}
    <label>${reference ? 'Reusable invite link' : 'One-time link'}<input id="issued-link" value="${esc(url)}" readonly></label>
    ${button('Copy link', 'type="button" id="copy-link"')}<span id="copy-feedback" role="status"></span>
    <p>${link(back, 'Done')}</p></section>`, { user });
}

export function message(title, content, back = '/', label = 'Back to sign-in') {
  return layout(title, `<section class="panel"><p>${esc(content)}</p><p>${link(back, label)}</p></section>`);
}

export function editorHandoff(config, ticket) {
  return layout('Open TeXlyre', `<section class="panel"><form method="post" action="${config.editorOrigin}/_account/claim" data-forward>
    ${hidden('ticket', ticket)}${button('Open TeXlyre')}</form></section>`, { task: 'forward' });
}

export function editorStart(config, target) {
  return layout('Continue to sign-in', `<section class="panel"><a id="editor-signin" href="${config.authOrigin}/?next=editor"
    data-return="${esc(target)}">Continue to sign-in</a></section>`, { origin: config.authOrigin, task: 'editor-start' });
}

export function editorComplete(config) {
  return layout('Return to TeXlyre', '<section class="panel"><a href="/texlyre/">Open TeXlyre</a></section>',
    { origin: config.authOrigin, task: 'editor-complete' });
}

export function forgejoSignOut(config) {
  return layout('Signing out', `<section class="panel"><p id="logout-status" role="status">Ending your Forgejo session…</p>
    <p><a id="logout-destination" href="${esc(config.authOrigin + '/')}">Return to sign-in</a></p></section>`,
    { origin: config.authOrigin, task: 'forgejo-sign-out' });
}
