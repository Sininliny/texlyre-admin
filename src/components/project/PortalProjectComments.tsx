import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import {
	type ProjectAccess,
	type ProjectComment,
	projectRequest,
} from '../../services/PortalProjects';

export default function PortalProjectComments({
	id,
	role,
}: {
	id: string;
	role: ProjectAccess;
}) {
	const [items, setItems] = useState<ProjectComment[]>([]);
	const [body, setBody] = useState('');
	const [error, setError] = useState('');
	const [pending, setPending] = useState(false);
	const path = '/' + id + '/comments';

	useEffect(() => {
		const controller = new AbortController();
		const load = async () => {
			try {
				const result = await projectRequest<ProjectComment[]>(
					path,
					undefined,
					controller.signal,
				);
				if (!controller.signal.aborted) setItems(result);
			} catch (failure) {
				if (!controller.signal.aborted && failure instanceof Error)
					setError(failure.message);
			}
		};
		void load();
		const timer = window.setInterval(load, 5000);
		return () => {
			controller.abort();
			window.clearInterval(timer);
		};
	}, [path]);

	async function submit(fields: Record<string, string>) {
		setError('');
		setPending(true);
		try {
			setItems(await projectRequest<ProjectComment[]>(path, fields));
			if (fields.action === 'add') setBody('');
		} catch (failure) {
			if (failure instanceof Error) setError(failure.message);
		} finally {
			setPending(false);
		}
	}

	return (
		<section className='ui-stack' data-gap='sm'>
			<h2>{t('Project discussion')}</h2>
			{error && <p role='alert'>{error}</p>}
			{items.length === 0 && <p>{t('No comments yet.')}</p>}
			{items.map((item) => (
				<article key={item.id} className='ui-card ui-stack' data-padding='sm'>
					<p className='ui-meta'>
						{item.author} · {new Date(item.created).toLocaleString()}
					</p>
					<p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
						{item.body}
					</p>
					{item.removable && (
						<button
							className='button'
							type='button'
							disabled={pending}
							onClick={() =>
								void submit({ action: 'delete', comment: item.id })
							}
						>
							{t('Delete comment')}
						</button>
					)}
				</article>
			))}
			{role !== 'reader' && (
				<form
					className='ui-stack'
					data-gap='xs'
					onSubmit={(event) => {
						event.preventDefault();
						void submit({ action: 'add', body });
					}}
				>
					<label htmlFor='project-comment'>{t('Comment')}</label>
					<textarea
						id='project-comment'
						className='ui-field-control'
						value={body}
						onChange={(event) => setBody(event.target.value)}
						maxLength={2000}
						required
					/>
					<button
						className='button primary'
						type='submit'
						disabled={!body.trim() || pending}
					>
						{t('Post comment')}
					</button>
				</form>
			)}
		</section>
	);
}
