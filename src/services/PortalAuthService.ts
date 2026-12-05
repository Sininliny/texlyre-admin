import type { User } from '../types/auth';
import { authService } from './AuthService';
import { setPortalProjectSupport } from './PortalProjects';
import {
	type PortalConfig,
	type PortalIdentity,
	applyManagedSettings,
} from './PortalRuntime';
import { decryptWithPassword, encryptWithPassword } from './SecretCipher';

type PortalProfile = Omit<PortalIdentity, 'localKey'>;
type Remembered = { profile: PortalProfile; userId: string };
type CipherEntry = {
	pluginId: string;
	secretKey: string;
	scope: string;
	projectId?: string;
	encryptedValue: string;
};
const rememberedKey = 'texlyre-portal-session';
const externalId = (profile: PortalProfile) => `forgejo:${profile.subject}`;
const secretStorage = (id: string) => `texlyre-user-${id}-secrets`;
const readSecrets = (id: string): CipherEntry[] =>
	JSON.parse(localStorage.getItem(secretStorage(id)) ?? '[]');

export function remember(profile: PortalProfile, userId: string) {
	// Explicit projection keeps the transient password out of browser storage.
	const {
		subject,
		username,
		displayName,
		isAdmin,
		sessionExpires,
		links,
		projectAccess,
	} = profile;
	localStorage.setItem(
		rememberedKey,
		JSON.stringify({
			profile: {
				subject,
				username,
				displayName,
				isAdmin,
				sessionExpires,
				links,
				projectAccess,
			},
			userId,
		}),
	);
}

export function remembered(): Remembered | null {
	try {
		return JSON.parse(localStorage.getItem(rememberedKey) ?? 'null');
	} catch {
		return null;
	}
}

export function forgetPortalSession() {
	setPortalProjectSupport(false);
	localStorage.removeItem(rememberedKey);
	authService.activatePortalUser(null);
}

export class PortalResponseError extends Error {
	constructor(public status: number) {
		super('Portal identity unavailable');
	}
}

export async function fetchPortalIdentity(
	config: PortalConfig,
	signal?: AbortSignal,
): Promise<PortalIdentity> {
	const result = await fetch(config.identityUrl, {
		credentials: 'same-origin',
		cache: 'no-store',
		signal,
		redirect: 'error',
	});
	if (!result.ok) throw new PortalResponseError(result.status);
	try {
		const identity = (await result.json()) as PortalIdentity;
		const url = (value: string) => {
			const parsed = new URL(value);
			return (
				parsed.protocol === 'https:' && !parsed.username && !parsed.password
			);
		};
		if (
			!/^\d+$/.test(identity.subject) ||
			!identity.username ||
			!identity.displayName ||
			typeof identity.isAdmin !== 'boolean' ||
			!/^[A-Za-z0-9_-]{43}$/.test(identity.localKey) ||
			!Number.isFinite(identity.sessionExpires) ||
			identity.sessionExpires <= Date.now() ||
			![
				identity.links.account,
				identity.links.forgejo,
				identity.links.signIn,
			].every(url) ||
			(identity.links.admin &&
				(!identity.isAdmin || !url(identity.links.admin)))
		) {
			throw new Error();
		}
		return identity;
	} catch {
		throw new PortalResponseError(502);
	}
}

export function portalStartUrl() {
	const start = new URL('/_account/start', location.origin);
	start.searchParams.set('to', location.pathname + location.search);
	start.hash = location.hash;
	return start.href;
}

export async function getLocalUsers(): Promise<User[]> {
	return (await authService.db?.getAll('users')) ?? [];
}

function requireDb() {
	if (!authService.db)
		throw new Error('The local account database is unavailable.');
	return authService.db;
}

async function finishSecretMigration(user: User): Promise<User> {
	if (user.portalSecretMigration === undefined) return user;
	localStorage.setItem(secretStorage(user.id), user.portalSecretMigration);
	const { portalSecretMigration: _, ...updated } = user;
	await requireDb().put('users', updated);
	return updated;
}

export async function openPortalUser(
	identity: PortalIdentity,
	create = true,
): Promise<User | null> {
	const hash = await authService.hashPassword(identity.localKey);
	const db = requireDb();
	const tx = db.transaction('users', 'readwrite');
	const users: User[] = await tx.store.getAll();
	const existing = users.find(
		(user) => user.externalId === externalId(identity),
	);
	if (!existing && !create) {
		await tx.done;
		return null;
	}

	const id = existing?.id ?? crypto.randomUUID();
	// Some old databases enforce a unique username index at schema version 1.
	const username = users.some(
		(user) => user.id !== id && user.username === identity.username,
	)
		? `portal-${id}`
		: identity.username;
	const user: User = {
		...existing,
		id,
		username,
		name: identity.displayName,
		portalUsername: identity.username,
		passwordHash: hash,
		externalId: externalId(identity),
		createdAt: existing?.createdAt ?? Date.now(),
		lastLogin: Date.now(),
	};
	await tx.store.put(user);
	await tx.done;
	return finishSecretMigration(user);
}

export async function linkPortalUser(
	identity: PortalIdentity,
	id: string,
	password: string,
): Promise<User> {
	const db = requireDb();
	const original: User | undefined = await db.get('users', id);
	if (
		!original ||
		original.externalId ||
		original.isGuest ||
		original.portalArchived ||
		(await authService.hashPassword(password)) !== original.passwordHash
	) {
		throw new Error('The old local password did not match.');
	}
	const previous = (await getLocalUsers()).find(
		(user) => user.externalId === externalId(identity),
	);
	const oldCiphertext = localStorage.getItem(secretStorage(id));
	const newCiphertext = previous
		? localStorage.getItem(secretStorage(previous.id))
		: null;
	const converted = await Promise.all(
		readSecrets(id).map(async (entry) => ({
			...entry,
			encryptedValue: await encryptWithPassword(
				await decryptWithPassword(entry.encryptedValue, password),
				identity.localKey,
			),
		})),
	);
	const secretId = (entry: CipherEntry) =>
		JSON.stringify([
			entry.pluginId,
			entry.secretKey,
			entry.scope,
			entry.projectId,
		]);
	const merged = new Map(converted.map((entry) => [secretId(entry), entry]));
	for (const entry of previous ? readSecrets(previous.id) : []) {
		const old = merged.get(secretId(entry));
		if (
			old &&
			(await decryptWithPassword(old.encryptedValue, identity.localKey)) !==
				(await decryptWithPassword(entry.encryptedValue, identity.localKey))
		) {
			throw new Error(
				'Both profiles have different values for a stored secret. Resolve that conflict before linking.',
			);
		}
		merged.set(secretId(entry), entry);
	}
	const hash = await authService.hashPassword(identity.localKey);
	const tx = db.transaction(['users', 'projects'], 'readwrite');
	const users = tx.objectStore('users');
	const current: User | undefined = await users.get(id);
	const active: User | undefined = (await users.getAll()).find(
		(user) => user.externalId === externalId(identity),
	);
	if (
		current?.passwordHash !== original.passwordHash ||
		current.externalId ||
		active?.id !== previous?.id ||
		oldCiphertext !== localStorage.getItem(secretStorage(id)) ||
		(previous &&
			newCiphertext !== localStorage.getItem(secretStorage(previous.id)))
	) {
		tx.abort();
		await tx.done.catch(() => {});
		throw new Error('The profiles changed in another tab. Try linking again.');
	}
	const updated: User = {
		...current,
		externalId: externalId(identity),
		portalUsername: identity.username,
		name: identity.displayName,
		passwordHash: hash,
		lastLogin: Date.now(),
		portalSecretMigration: JSON.stringify([...merged.values()]),
	};
	await users.put(updated);
	if (previous && active) {
		const { externalId: _, ...archive } = active;
		await users.put({ ...archive, portalArchived: true });
		const projects = tx.objectStore('projects');
		for (const project of await projects.index('ownerId').getAll(previous.id)) {
			await projects.put({ ...project, ownerId: id });
		}
	}
	await tx.done;
	return finishSecretMigration(updated);
}

export function activatePortalUser(user: User, profile: PortalProfile) {
	setPortalProjectSupport(profile.projectAccess === true);
	applyManagedSettings(user.id);
	localStorage.removeItem('texlyre-current-user');
	remember(profile, user.id);
	authService.activatePortalUser(user);
}

export async function restoreOfflineUser(): Promise<{
	user: User;
	profile: PortalProfile;
} | null> {
	const cached = remembered();
	if (!cached || cached.profile.sessionExpires <= Date.now()) return null;
	const user = await authService.getUserById(cached.userId);
	if (!user || user.externalId !== externalId(cached.profile)) return null;
	activatePortalUser(user, cached.profile);
	return { user, profile: cached.profile };
}
