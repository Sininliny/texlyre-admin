export interface PortalConfig {
	identityUrl: string;
	signOutUrl: string;
}

export interface PortalLinks {
	account: string;
	admin?: string;
	forgejo: string;
	signIn: string;
}

export interface PortalIdentity {
	subject: string;
	username: string;
	displayName: string;
	isAdmin: boolean;
	projectAccess?: boolean;
	localKey: string;
	sessionExpires: number;
	links: PortalLinks;
}

const configurationKey = 'texlyre-portal-config';
let config: PortalConfig | null = null;
let managed: Record<string, unknown> = {};
let portalUserId: string | null = null;

function endpoint(value: unknown): string {
	if (
		typeof value !== 'string' ||
		!value.startsWith('/') ||
		value.startsWith('//')
	) {
		throw new Error('Invalid portal endpoint');
	}
	const url = new URL(value, window.location.origin);
	if (url.origin !== window.location.origin || url.hash)
		throw new Error('Invalid portal endpoint');
	return url.pathname + url.search;
}

export function configurePortal(data?: { auth?: unknown; managed?: unknown }) {
	try {
		const next =
			data ?? JSON.parse(localStorage.getItem(configurationKey) ?? '{}');
		config =
			next.auth?.mode === 'portal'
				? {
						identityUrl: endpoint(next.auth.identityUrl),
						signOutUrl: endpoint(next.auth.signOutUrl),
					}
				: null;
		const settings = next.managed?.settings;
		managed =
			settings && typeof settings === 'object' && !Array.isArray(settings)
				? settings
				: {};
		if (data) {
			if (config || Object.keys(managed).length) {
				localStorage.setItem(
					configurationKey,
					JSON.stringify({
						auth: config ? { ...config, mode: 'portal' } : undefined,
						managed: { settings: managed },
					}),
				);
			} else {
				localStorage.removeItem(configurationKey);
			}
		}
	} catch {
		config = null;
		managed = {};
	}
}

export const portalConfig = () => config;
export const setPortalUserId = (id: string | null) => {
	portalUserId = id;
};
export const currentStorageUserId = () =>
	config ? portalUserId : localStorage.getItem('texlyre-current-user');
export const isManagedSetting = (id: string) => Object.hasOwn(managed, id);
export const managedSetting = (id: string) => managed[id];

export function applyManagedSettings(userId: string | null) {
	if (!Object.keys(managed).length) return;
	const key = userId ? `texlyre-user-${userId}-settings` : 'texlyre-settings';
	let previous = {};
	try {
		previous = JSON.parse(localStorage.getItem(key) ?? '{}');
	} catch {
		// The settings provider can restore defaults for a malformed record.
	}
	localStorage.setItem(key, JSON.stringify({ ...previous, ...managed }));
}
