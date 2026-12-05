import { PortalError } from './forgejo.mjs';
import { day, digest, isToken, reusableInvite, secret } from './store.mjs';

export const modes = {
  assisted: 'Closed',
  approval: 'Open with approval',
  open: 'Open without approval',
};

export function username(value) {
  const name = (value ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{1,39}$/.test(name) || /[_.-]$|[_.-]{2}/.test(name)) {
    throw new PortalError(400, 'Use 2–40 letters, numbers, dots, hyphens or underscores for the username.');
  }
  return name;
}

export function displayName(value) {
  const result = (value ?? '').trim();
  if (!result || [...result].length > 100) throw new PortalError(400, 'Enter a display name of up to 100 characters.');
  return result;
}

export function password(value) {
  if (!value || [...value].length < 10 || Buffer.byteLength(value) > 255 || value.includes('\0')) {
    throw new PortalError(400, 'Use at least 10 characters and at most 255 bytes for the password.');
  }
  return value;
}

function email(value) {
  const result = (value ?? '').trim();
  if (result && (result.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result))) {
    throw new PortalError(400, 'Enter a valid email address or leave it blank.');
  }
  return result;
}

export function integer(value, label, min, max) {
  if (!/^\d+$/.test(value ?? '') || Number(value) < min || Number(value) > max) {
    throw new PortalError(400, `${label} must be between ${min} and ${max}.`);
  }
  return Number(value);
}

export function role(value) {
  if (value !== 'member' && value !== 'admin') throw new PortalError(400, 'Select a role.');
  return value;
}

export function linkState(link) {
  if (link.used_by) return 'Used by ' + link.used_by;
  if (link.revoked) return 'Revoked';
  if (link.expires <= Date.now()) return 'Expired';
  return 'Unused';
}

export function active(user) {
  return user?.active === true && user.prohibit_login !== true;
}

export function accountService(store, forgejo, config) {
  const { query } = store;
  const revoke = subject => query('DELETE FROM sessions WHERE subject = ?').run(subject);
  const registration = subject => query('SELECT * FROM registrations WHERE subject = ?').get(subject);
  const waiting = user => Boolean(registration(user.id));

  let mutationTail = Promise.resolve();
  let mutations = 0;
  async function mutate(fn) {
    if (mutations >= 20) throw new PortalError(429, 'The account portal is busy. Try again shortly.');
    mutations += 1;
    const pending = mutationTail.then(fn);
    mutationTail = pending.catch(() => {});
    try {
      return await pending;
    } finally {
      mutations -= 1;
    }
  }

  function findLink(token, kind) {
    const link = isToken(token)
      ? query('SELECT * FROM links WHERE token = ? AND kind = ?').get(digest(token), kind)
      : null;
    if (!link || linkState(link) !== 'Unused') {
      throw new PortalError(410, kind === reusableInvite
        ? 'This invitation is invalid, expired or revoked.'
        : 'This link is invalid, expired or already used.');
    }
    return link;
  }

  function finishLink(link, name) {
    query('UPDATE links SET used_by = ? WHERE token = ?').run(name, link.token);
  }

  async function stage(form, proof, mode, newRole) {
    const name = username(form.get('username'));
    const chosenName = form.get('name')?.trim();
    const fullName = displayName(chosenName || (mode === reusableInvite ? name : ''));
    const suppliedEmail = email(form.get('email'));
    if (name === config.botUsername) throw new PortalError(409, 'That username is unavailable.');
    let row = query('SELECT * FROM registrations WHERE username = ?').get(name);
    let account = await forgejo.user(name);
    if (!row) {
      if (account) throw new PortalError(409, 'That username is unavailable.');
      const marker = 'portal-' + secret();
      query('INSERT INTO registrations VALUES (?, ?, ?, ?, ?, ?, NULL, ?)').run(
        name, proof, marker, mode, newRole, suppliedEmail || marker + '@users.invalid', Date.now());
      row = query('SELECT * FROM registrations WHERE username = ?').get(name);
    }
    if (row.proof !== proof || row.mode !== mode) throw new PortalError(409, 'That username is unavailable.');
    if (account && (row.subject ? row.subject !== account.id : row.marker !== account.login_name)) {
      throw new PortalError(409, 'That username is unavailable.');
    }
    if (!account) {
      if (row.subject) throw new PortalError(409, 'This account was removed in Forgejo.');
      try {
        account = await forgejo.create(row, fullName, 'Aa!1' + secret());
      } catch (error) {
        if ([400, 409, 422].includes(error.status)) {
          query('DELETE FROM registrations WHERE username = ? AND subject IS NULL').run(name);
        }
        throw error;
      }
    }
    query('UPDATE registrations SET subject = ? WHERE username = ?').run(account.id, name);
    if (!account.prohibit_login) account = await forgejo.update(account, { prohibit_login: true });
    return { account, row, fullName };
  }

  async function provision(form, browserProof, inviteKind) {
    const link = inviteKind ? findLink(form.get('token'), inviteKind) : null;
    const mode = link?.kind ?? store.settings().mode;
    const reusable = mode === reusableInvite;
    if (mode === 'assisted') throw new PortalError(404, 'Public registration is closed.');
    if (link?.username) form.set('username', link.username);
    const chosenPassword = password(form.get('password'));
    // Sharing a reusable invitation must not share ownership of an unfinished registration.
    const proof = reusable ? digest(link.token + ':' + browserProof) : (link?.token ?? browserProof);
    const { account, row, fullName } = await stage(form, proof, mode, reusable ? 'member' : (link?.role ?? 'member'));
    if (mode !== 'approval') await forgejo.addTeam(account.login, store.settings());
    await forgejo.update(account, {
      active: true, prohibit_login: mode === 'approval', admin: mode !== 'approval' && row.role === 'admin',
      must_change_password: false, password: chosenPassword, full_name: fullName,
    });
    store.transaction(() => {
      if (link && !reusable) finishLink(link, account.login);
      if (mode === 'approval') query("UPDATE registrations SET mode = 'pending' WHERE subject = ?").run(account.id);
      else query('DELETE FROM registrations WHERE subject = ?').run(account.id);
      if (reusable) store.audit(account.login, 'Joined with reusable invitation', link.token.slice(0, 8));
      else store.audit(account.login, mode === 'approval' ? 'Signed up and awaiting approval' : 'Account registered');
    });
    return mode === 'approval';
  }

  async function create(form, actor) {
    const chosenRole = role(form.get('role'));
    const { account, row } = await stage(form, 'admin:' + actor.id, 'setup', chosenRole);
    return store.transaction(() => {
      query("UPDATE links SET revoked = ? WHERE subject = ? AND kind = 'setup' AND used_by IS NULL")
        .run(Date.now(), account.id);
      const token = store.issue('setup', { ...row, subject: account.id }, 3 * day);
      store.audit(actor.login, 'Created account and set-password link', account.login);
      return token;
    });
  }

  async function setPassword(form) {
    const kind = form.get('kind');
    if (kind !== 'setup' && kind !== 'reset') throw new PortalError(400, 'Invalid password link.');
    const link = findLink(form.get('token'), kind);
    const chosenPassword = password(form.get('password'));
    const account = await forgejo.user(link.username);
    if (account?.id !== link.subject || account.login.toLowerCase() === config.botUsername) {
      throw new PortalError(410, 'This link is invalid or expired.');
    }
    const row = registration(account.id);
    if (kind === 'setup' && row?.mode !== 'setup') throw new PortalError(410, 'This link is no longer valid.');
    if (kind === 'setup') await forgejo.addTeam(account.login, store.settings());
    await forgejo.update(account, {
      password: chosenPassword, must_change_password: false,
      ...(kind === 'setup' ? { active: true, prohibit_login: false, admin: link.role === 'admin' } : {}),
    });
    store.transaction(() => {
      finishLink(link, account.login);
      query("UPDATE links SET revoked = ? WHERE subject = ? AND kind IN ('setup', 'reset') AND used_by IS NULL")
        .run(Date.now(), account.id);
      if (kind === 'setup') query('DELETE FROM registrations WHERE subject = ?').run(account.id);
      revoke(account.id);
      store.audit(account.login, kind === 'setup' ? 'Set initial password' : 'Reset password');
    });
  }

  function state(user) {
    const row = registration(user.id);
    if (row?.mode === 'pending') return 'Pending';
    if (row?.mode === 'setup') return 'Awaiting password';
    if (row) return 'Registration incomplete';
    return active(user) ? 'Active' : 'Disabled';
  }

  async function action(form, actor) {
    const name = (form.get('username') ?? '').trim();
    const verb = form.get('action');
    const target = await forgejo.user(name);
    if (!target || target.login.toLowerCase() === config.botUsername || String(target.id) !== form.get('subject')) {
      throw new PortalError(404, 'The account no longer exists.');
    }
    const current = state(target);
    const actions = availableActions(current, target.is_admin);
    if (!actions.includes(verb)) throw new PortalError(409, 'This action is unavailable for the current account status.');
    if (['disable', 'demote', 'delete'].includes(verb) && target.is_admin && current === 'Active') {
      const admins = (await forgejo.listUsers()).filter(user =>
        user.is_admin && user.login.toLowerCase() !== config.botUsername && active(user) && !waiting(user));
      if (!admins.some(user => user.id !== target.id)) throw new PortalError(409, 'Keep at least one active human administrator.');
    }
    if (verb === 'reset' || verb === 'setup') {
      return store.transaction(() => {
        query('UPDATE links SET revoked = ? WHERE subject = ? AND kind = ? AND used_by IS NULL')
          .run(Date.now(), target.id, verb);
        const token = store.issue(verb, {
          username: target.login, subject: target.id, role: registration(target.id)?.role,
        }, 3 * day);
        store.audit(actor.login, verb === 'reset' ? 'Issued password-reset link' : 'Reissued set-password link', target.login);
        return token;
      });
    }
    if (verb === 'reject' || verb === 'delete') {
      if (form.get('confirm') !== target.login) throw new PortalError(400, 'Enter the username to confirm.');
      const choice = form.get('repos');
      if (verb === 'delete' && choice !== 'keep' && choice !== 'purge') {
        throw new PortalError(400, 'Choose whether to keep or delete the Forgejo repositories.');
      }
      store.audit(actor.login, verb + ' requested', target.login);
      if (!target.prohibit_login) await forgejo.update(target, { prohibit_login: true });
      revoke(target.id);
      await forgejo.remove(target, verb === 'reject' || choice === 'keep');
      store.transaction(() => {
        query('DELETE FROM registrations WHERE subject = ?').run(target.id);
        query('DELETE FROM last_login WHERE subject = ?').run(target.id);
        query('UPDATE links SET revoked = ? WHERE subject = ? AND used_by IS NULL').run(Date.now(), target.id);
        revoke(target.id);
        store.audit(actor.login, verb, target.login);
      });
      return null;
    }
    if (verb === 'approve') {
      const row = registration(target.id);
      await forgejo.addTeam(target.login, store.settings());
      await forgejo.update(target, { active: true, prohibit_login: false, admin: row.role === 'admin' });
      query('DELETE FROM registrations WHERE subject = ?').run(target.id);
    } else {
      const changes = {
        disable: { prohibit_login: true },
        enable: { active: true, prohibit_login: false },
        promote: { admin: true },
        demote: { admin: false },
      };
      await forgejo.update(target, changes[verb]);
    }
    if (verb === 'disable') revoke(target.id);
    store.audit(actor.login, verb, target.login);
    return null;
  }

  return { mutate, revoke, waiting, state, provision, create, setPassword, action, findLink };
}

export function availableActions(status, admin) {
  switch (status) {
    case 'Pending': return ['approve', 'reject'];
    case 'Awaiting password': return ['setup', 'delete'];
    case 'Registration incomplete': return ['delete'];
    case 'Disabled': return ['enable', 'reset', 'delete'];
    default: return ['disable', admin ? 'demote' : 'promote', 'reset', 'delete'];
  }
}
