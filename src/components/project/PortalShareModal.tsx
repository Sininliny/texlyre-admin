import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import {
	type ProjectAccess,
	type ShareRole,
	type ShareSettings,
	projectRequest,
} from '../../services/PortalProjects';
import CopyField from '../common/CopyField';
import Modal from '../common/Modal';
import PortalProjectComments from './PortalProjectComments';

export const projectRoleLabel = (role: ProjectAccess) => {
	switch (role) {
		case 'owner':
			return t('Owner');
		case 'editor':
			return t('Can edit');
		case 'commenter':
			return t('Can comment');
		default:
			return t('Can read');
	}
};

export default function PortalShareModal({
	id,
	access,
	close,
}: {
	id: string;
	access: 'owner' | 'editor';
	close: () => void;
}) {
	const [settings, setSettings] = useState<ShareSettings>();
	const [role, setRole] = useState<ShareRole>('reader');
	const [days, setDays] = useState('7');
	const [link, setLink] = useState('');
	const [error, setError] = useState('');
	const [pending, setPending] = useState(false);
	const path = '/' + id + '/links';

	useEffect(() => {
		if (access !== 'owner') return;
		const controller = new AbortController();
		void projectRequest<ShareSettings>(path, undefined, controller.signal)
			.then(setSettings)
			.catch((failure) => {
				if (!controller.signal.aborted) setError(failure.message);
			});
		return () => controller.abort();
	}, [path, access]);

	async function change(fields: Record<string, string>) {
		setError('');
		setPending(true);
		try {
			if (fields.action === 'create' || fields.action === 'copy') {
				const { token } = await projectRequest<{ token: string }>(path, fields);
				setLink(location.origin + location.pathname + '#share:' + token);
				if (fields.action === 'create')
					setSettings(await projectRequest<ShareSettings>(path));
			} else {
				setSettings(await projectRequest<ShareSettings>(path, fields));
				setLink('');
			}
		} catch (failure) {
			if (failure instanceof Error) setError(failure.message);
		} finally {
			setPending(false);
		}
	}

	return (
		<Modal
			isOpen
			onClose={close}
			title={access === 'owner' ? t('Share Project') : t('Project discussion')}
			size='medium'
		>
			<div className='ui-stack' data-gap='md'>
				{error && <p role='alert'>{error}</p>}
				{access === 'owner' && settings && (
					<section className='ui-stack' data-gap='sm'>
						<label className='checkbox-control'>
							<input
								type='checkbox'
								checked={settings.enabled}
								disabled={pending}
								onChange={(event) =>
									void change({
										action: 'settings',
										enabled: String(event.target.checked),
									})
								}
							/>
							{t('Enable share links')}
						</label>
						<p className='ui-meta'>
							{t(
								'Turning off links pauses access for people who joined through a link. Deleting a link removes that access permanently.',
							)}
						</p>
						{settings.enabled && (
							<form
								className='ui-stack'
								data-gap='sm'
								onSubmit={(event) => {
									event.preventDefault();
									void change({ action: 'create', role, days });
								}}
							>
								<div className='ui-field'>
									<label htmlFor='project-link-role'>
										{t('Link permission')}
									</label>
									<select
										id='project-link-role'
										className='ui-field-control'
										value={role}
										onChange={(event) =>
											setRole(event.target.value as ShareRole)
										}
									>
										{(['reader', 'commenter', 'editor'] as const).map(
											(value) => (
												<option key={value} value={value}>
													{projectRoleLabel(value)}
												</option>
											),
										)}
									</select>
								</div>
								<div className='ui-field'>
									<label htmlFor='project-link-expiry'>
										{t('Expires in days')}
									</label>
									<input
										id='project-link-expiry'
										className='ui-field-control'
										type='number'
										min='1'
										max='90'
										required
										value={days}
										onChange={(event) => setDays(event.target.value)}
									/>
								</div>
								<button
									className='button primary'
									type='submit'
									disabled={pending}
								>
									{t('Create share link')}
								</button>
							</form>
						)}
						{link && (
							<CopyField
								id='managed-share-url'
								label={t('Share link')}
								value={link}
							/>
						)}
						{settings.links.map((item) => (
							<div key={item.id} className='ui-toolbar' data-justify='between'>
								<span>
									{projectRoleLabel(item.role)} · {item.id.slice(0, 8)} ·{' '}
									{new Date(item.expires).toLocaleString()}
									{item.expires <= Date.now() ? ' (' + t('Expired') + ')' : ''}
								</span>
								<div className='ui-actions'>
									<button
										className='button'
										type='button'
										disabled={pending || item.expires <= Date.now()}
										aria-label={
											t('Show share link') + ' ' + item.id.slice(0, 8)
										}
										onClick={() =>
											void change({ action: 'copy', link: item.id })
										}
									>
										{t('Show link')}
									</button>
									<button
										className='button'
										type='button'
										disabled={pending}
										aria-label={
											t('Delete share link') + ' ' + item.id.slice(0, 8)
										}
										onClick={() =>
											void change({ action: 'delete', link: item.id })
										}
									>
										{t('Delete link')}
									</button>
								</div>
							</div>
						))}
					</section>
				)}
				<PortalProjectComments id={id} role={access} />
			</div>
		</Modal>
	);
}
