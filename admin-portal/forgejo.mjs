export class PortalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class ForgejoError extends Error {
  constructor(status) {
    super('Forgejo request failed');
    this.status = status;
  }
}

export function forgejoClient(config) {
  const path = encodeURIComponent;
  async function request(endpoint, { method = 'GET', body, token = config.adminToken } = {}) {
    let response;
    try {
      response = await fetch(config.forgejoOrigin + endpoint, {
        method,
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ForgejoError(503);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ForgejoError(response.status);
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new ForgejoError(502);
    }
  }

  async function list(endpoint) {
    const results = [];
    for (let page = 1; page <= 500; page += 1) {
      const separator = endpoint.includes('?') ? '&' : '?';
      const batch = await request(endpoint + separator + 'limit=50&page=' + page);
      if (!Array.isArray(batch)) throw new ForgejoError(502);
      results.push(...batch);
      if (!batch.length) return results;
    }
    throw new ForgejoError(502);
  }

  async function user(username) {
    try {
      return await request('/api/v1/users/' + path(username));
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async function update(account, fields) {
    if (account.source_id) throw new PortalError(409, 'Manage externally authenticated accounts in Forgejo.');
    return request('/api/v1/admin/users/' + path(account.login), {
      method: 'PATCH',
      body: { login_name: account.login_name || account.login, source_id: 0, ...fields },
    });
  }

  async function create(registration, name, password) {
    return request('/api/v1/admin/users', {
      method: 'POST',
      body: {
        username: registration.username, email: registration.email, full_name: name,
        login_name: registration.marker, password, must_change_password: false,
        send_notify: false, visibility: 'private',
      },
    });
  }

  async function addTeam(username, settings) {
    const org = path(settings.organization);
    const teams = await list('/api/v1/orgs/' + org + '/teams');
    const team = teams.find(entry => entry.name.toLowerCase() === settings.team.toLowerCase());
    if (!team) throw new PortalError(409, 'Create the configured Forgejo team, or choose another team in Settings.');
    await request('/api/v1/teams/' + team.id + '/members/' + path(username), { method: 'PUT' });
  }

  async function remove(account, keep) {
    const username = path(account.login);
    // Forgejo requires users to leave all organizations before non-purge deletion.
    // The member endpoint protects organizations with only one owner.
    for (const org of await list('/api/v1/users/' + username + '/orgs')) {
      try {
        await request('/api/v1/orgs/' + path(org.username || org.name) + '/members/' + username, { method: 'DELETE' });
      } catch (error) {
        if (error.status === 503) throw error;
        throw new PortalError(409, 'Resolve the user’s organization ownership in Forgejo, then retry deletion.');
      }
    }

    const repos = keep ? await list('/api/v1/users/' + username + '/repos') : [];
    if (repos.length) {
      const archive = path(config.archiveOrg);
      await request('/api/v1/orgs/' + archive);
      const archivedNames = new Set((await list('/api/v1/orgs/' + archive + '/repos'))
        .map(repo => repo.name.toLowerCase()));
      const heldNames = new Set(repos.map(repo => repo.name.toLowerCase()));
      for (const repo of repos) {
        let name = repo.name;
        if (archivedNames.has(name.toLowerCase())) {
          const suffix = '-from-' + account.id + '-' + repo.id;
          name = repo.name.slice(0, 100 - suffix.length) + suffix;
          if (archivedNames.has(name.toLowerCase()) || heldNames.has(name.toLowerCase())) {
            throw new PortalError(409, 'Rename the conflicting repository in Forgejo, then retry deletion.');
          }
          await request('/api/v1/repos/' + username + '/' + path(repo.name), {
            method: 'PATCH', body: { name },
          });
        }
        await request('/api/v1/repos/' + username + '/' + path(name) + '/transfer', {
          method: 'POST', body: { new_owner: config.archiveOrg },
        });
        archivedNames.add(name.toLowerCase());
      }
    }
    // Purge is the Forgejo admin operation that can remove repositories owned by another user.
    // Memberships have already been removed, so it cannot purge a sole-owned organization.
    await request('/api/v1/admin/users/' + username + '?purge=' + !keep, { method: 'DELETE' });
  }

  async function oauthAccount(code, verifier) {
    let response;
    try {
      response = await fetch(config.forgejoOrigin + '/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: config.clientId,
          client_secret: config.clientSecret, redirect_uri: config.authOrigin + '/oauth/callback',
          code, code_verifier: verifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ForgejoError(503);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PortalError(401, 'Sign-in expired. Start again from the sign-in page.');
    }
    const { access_token: token } = await response.json();
    if (typeof token !== 'string' || !token) throw new ForgejoError(502);
    const info = await request('/login/oauth/userinfo', { token });
    return { id: Number(info.sub), login: info.preferred_username };
  }

  return { user, listUsers: () => list('/api/v1/admin/users'), create, update, addTeam, remove, oauthAccount };
}

export function humanError(error) {
  if (error instanceof PortalError) return error;
  if (error instanceof ForgejoError && (error.status === 400 || error.status === 422 || error.status === 409)) {
    return new PortalError(409, 'Forgejo rejected the change. Check the username, email, password policy or repository ownership before retrying.');
  }
  return new PortalError(503, 'Forgejo or the account portal is temporarily unavailable. Try again shortly.');
}
