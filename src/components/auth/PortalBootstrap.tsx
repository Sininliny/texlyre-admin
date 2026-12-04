import { type ReactNode, useEffect, useRef, useState } from 'react';

import { t } from '@/i18n';
import { PortalContext } from '../../contexts/PortalContext';
import { authService } from '../../services/AuthService';
import {
	PortalResponseError,
	activatePortalUser,
	fetchPortalIdentity,
	forgetPortalSession,
	getLocalUsers,
	linkPortalUser,
	openPortalUser,
	portalStartUrl,
	remembered,
	restoreOfflineUser,
} from '../../services/PortalAuthService';
import {
	type PortalIdentity,
	portalConfig,
} from '../../services/PortalRuntime';
import type { User } from '../../types/auth';
import Modal from '../common/Modal';

type Session = {
	user: User;
	profile: Omit<PortalIdentity, 'localKey'>;
	key: string | null;
};

const clearProjectTarget = (clearHash: boolean) => {
	const lastProject = sessionStorage.getItem('lastCheckedDocUrl');
	if (clearHash && lastProject && location.hash.slice(1).split('&')[0] === lastProject) {
		history.replaceState(null, '', location.pathname + location.search);
	}
	sessionStorage.removeItem('currentProjectId');
	sessionStorage.removeItem('lastCheckedDocUrl');
};

export function PortalBootstrap({ children }: { children: ReactNode }) {
	const config = portalConfig();
	const [session, setSession] = useState<Session | null>(null);
	const [migration, setMigration] = useState<{
		identity: PortalIdentity;
		users: User[];
	} | null>(null);
	const [failure, setFailure] = useState(false);
	const sessionRef = useRef<Session | null>(null);

	function activate(
		user: User,
		profile: Session['profile'],
		key: string | null,
	) {
		const previous =
			sessionRef.current?.profile.subject ?? remembered()?.profile.subject;
		if (previous && previous !== profile.subject) clearProjectTarget(true);
		activatePortalUser(user, profile);
		const next = { user, profile, key };
		sessionRef.current = next;
		setSession(next);
		setFailure(false);
	}

	useEffect(() => {
		if (!config || migration) return;
		const controller = new AbortController();
		let checking = false;

		const signIn = async () => {
			if (checking || controller.signal.aborted) return;
			checking = true;
			try {
				const identity = await fetchPortalIdentity(config, controller.signal);
				if (controller.signal.aborted) return;
				const current = sessionRef.current;
				if (current && current.profile.subject !== identity.subject) {
					clearProjectTarget(true);
					forgetPortalSession();
					sessionRef.current = null;
					setSession(null);
				}

				if (
					current?.profile.subject === identity.subject &&
					current.key === identity.localKey &&
					JSON.stringify(current.profile) ===
						JSON.stringify(publicProfile(identity))
				)
					return;

				let user = await openPortalUser(identity, false);
				if (controller.signal.aborted) return;
				if (!user) {
					const users = (await getLocalUsers()).filter(
						(user) => !user.externalId && !user.portalArchived,
					);
					if (controller.signal.aborted) return;
					if (users.length > 0) {
						setMigration({ identity, users });
						return;
					}
					user = await openPortalUser(identity);
				}
				if (user && !controller.signal.aborted)
					activate(user, publicProfile(identity), identity.localKey);
			} catch (error) {
				if (controller.signal.aborted) return;
				if (error instanceof PortalResponseError && error.status === 401) {
					forgetPortalSession();
					sessionRef.current = null;
					setSession(null);
					location.replace(portalStartUrl());
					return;
				}
				if (error instanceof TypeError) {
					const current = sessionRef.current;
					if (current && current.profile.sessionExpires > Date.now()) return;
					const cached = await restoreOfflineUser().catch(() => null);
					if (controller.signal.aborted) return;
					if (cached) {
						activate(cached.user, cached.profile, null);
						return;
					}
				}
				forgetPortalSession();
				sessionRef.current = null;
				setSession(null);
				setFailure(true);
			} finally {
				checking = false;
			}
		};

		void signIn();
		const interval = window.setInterval(signIn, 30_000);
		window.addEventListener('focus', signIn);
		window.addEventListener('online', signIn);
		return () => {
			controller.abort();
			window.clearInterval(interval);
			window.removeEventListener('focus', signIn);
			window.removeEventListener('online', signIn);
		};
	}, [config, migration]);

	useEffect(() => {
		if (!session) return;
		const expires = () => {
			if (session.profile.sessionExpires <= Date.now()) {
				forgetPortalSession();
				sessionRef.current = null;
				setSession(null);
				setFailure(true);
			}
		};
		const timer = window.setInterval(expires, 1000);
		const handleStorage = (event: StorageEvent) => {
			if (event.key !== 'texlyre-portal-session' && event.key !== null) return;
			const current = remembered();
			if (!current || current.profile.subject !== session.profile.subject) {
				authService.activatePortalUser(null);
				clearProjectTarget(true);
				location.reload();
			}
		};
		window.addEventListener('storage', handleStorage);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener('storage', handleStorage);
		};
	}, [session]);

	if (!config) return children;

	async function signOut() {
		if (!config || !session) return;
		let target = session.profile.links.signIn;
		try {
			const result = await fetch(config.signOutUrl, {
				method: 'POST',
				credentials: 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				signal: AbortSignal.timeout(8000),
			});
			if (!result.ok) throw new Error();
			const next = new URL(result.headers.get('X-Portal-Sign-Out') || target);
			if (
				next.origin === new URL(session.profile.links.forgejo).origin &&
				next.pathname === '/_account/sign-out'
			) {
				target = next.href;
			}
		} catch {
			// A local sign-out remains possible while disconnected.
		}
		forgetPortalSession();
		sessionRef.current = null;
		setSession(null);
		clearProjectTarget(true);
		location.replace(target);
	}

	async function openMigration() {
		if (!config) return;
		try {
			const identity = await fetchPortalIdentity(config);
			if (identity.subject !== sessionRef.current?.profile.subject) {
				location.reload();
				return;
			}
			const users = (await getLocalUsers()).filter(
				(user) => !user.externalId && !user.portalArchived,
			);
			setMigration({ identity, users });
		} catch {
			// The migration entry point is only offered while the session is online.
			location.reload();
		}
	}

	const migrationDialog = migration && (
		<MigrationDialog
			migration={migration}
			canCancel={!!session}
			onCancel={() => setMigration(null)}
			onChoose={async (id, password, guests) => {
				const fresh = await fetchPortalIdentity(config);
				if (fresh.subject !== migration.identity.subject) {
					location.reload();
					return;
				}
				const user = id
					? await linkPortalUser(fresh, id, password)
					: await openPortalUser(fresh);
				if (!user) throw new Error('The local profile could not be opened.');
				for (const guest of guests)
					await authService.transferGuestProjects(guest, user.id);
				if (session && session.user.id !== user.id) clearProjectTarget(false);
				activate(user, publicProfile(fresh), fresh.localKey);
				setMigration(null);
			}}
		/>
	);

	if (!session) {
		return (
			<main className='ui-stack' aria-live='polite'>
				<p>
					{failure
						? t('Could not sign in to TeXlyre.')
						: migration
							? t('Signing in as {name}…', {
									name: migration.identity.displayName,
								})
							: t('Signing in to TeXlyre…')}
				</p>
				{failure && (
					<a href={portalStartUrl()}>{t('Open the account portal')}</a>
				)}
				{migrationDialog}
			</main>
		);
	}

	return (
		<PortalContext.Provider
			key={`${session.user.id}:${session.profile.displayName}`}
			value={{
				...session.profile,
				localKey: session.key,
				signOut,
				linkLocalAccount: () => void openMigration(),
			}}
		>
			{children}
			{migrationDialog}
		</PortalContext.Provider>
	);
}

function publicProfile({ localKey: _, ...profile }: PortalIdentity) {
	return profile;
}

function MigrationDialog({
	migration,
	canCancel,
	onCancel,
	onChoose,
}: {
	migration: { identity: PortalIdentity; users: User[] };
	canCancel: boolean;
	onCancel: () => void;
	onChoose: (id: string, password: string, guests: string[]) => Promise<void>;
}) {
	const accounts = migration.users.filter((user) => !user.isGuest);
	const guests = migration.users.filter((user) => user.isGuest);
	const match = accounts.find(
		(user) =>
			user.username.toLowerCase() === migration.identity.username.toLowerCase(),
	);
	const [selected, setSelected] = useState(match?.id ?? '');
	const [password, setPassword] = useState('');
	const [selectedGuests, setSelectedGuests] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');

	async function choose(id: string) {
		setBusy(true);
		setError('');
		try {
			await onChoose(id, password, selectedGuests);
		} catch (error) {
			setError(
				error instanceof Error
					? t(error.message)
					: t('Could not link the local account.'),
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Modal
			isOpen
			title={t('Use an existing TeXlyre profile')}
			onClose={canCancel ? onCancel : () => {}}
		>
			<form
				className='ui-stack'
				onSubmit={(event) => {
					event.preventDefault();
					void choose(selected);
				}}
			>
				<p>
					{t(
						'Link a local account to keep its projects and stored tokens. Unlinked profiles stay in this browser.',
					)}
				</p>
				{accounts.length > 0 && (
					<>
						<label>
							{t('Local account')}
							<select
								value={selected}
								onChange={(event) => setSelected(event.target.value)}
								disabled={busy}
							>
								<option value=''>{t('Choose an account')}</option>
								{accounts.map((user) => (
									<option key={user.id} value={user.id}>
										{user.username}
									</option>
								))}
							</select>
						</label>
						{selected && (
							<label>
								{t('Old local password')}
								<input
									type='password'
									autoComplete='current-password'
									value={password}
									onChange={(event) => setPassword(event.target.value)}
									required
									disabled={busy}
								/>
							</label>
						)}
					</>
				)}
				{guests.map((guest) => (
					<label key={guest.id}>
						<input
							type='checkbox'
							checked={selectedGuests.includes(guest.id)}
							disabled={busy}
							onChange={(event) =>
								setSelectedGuests((current) =>
									event.target.checked
										? [...current, guest.id]
										: current.filter((id) => id !== guest.id),
								)
							}
						/>
						{t('Move projects from guest profile {name}', {
							name: guest.username,
						})}
					</label>
				))}
				{error && <p role='alert'>{error}</p>}
				<div className='ui-actions'>
					{selected && (
						<button className='button primary' disabled={busy}>
							{t('Link an existing account')}
						</button>
					)}
					{(!canCancel || selectedGuests.length > 0) && (
						<button
							type='button'
							className='button secondary'
							disabled={busy}
							onClick={() => void choose('')}
						>
							{canCancel ? t('Move guest projects') : t('Start fresh')}
						</button>
					)}
					{canCancel && (
						<button
							type='button'
							className='button secondary'
							onClick={onCancel}
							disabled={busy}
						>
							{t('Cancel')}
						</button>
					)}
				</div>
			</form>
		</Modal>
	);
}
