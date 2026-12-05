import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import {
	type CommunityProject,
	projectRequest,
	supportsPortalProjects,
} from '../../services/PortalProjects';
import { projectRoleLabel } from './PortalShareModal';

export default function CommunityProjects({
	localIds,
	open,
}: {
	localIds: string[];
	open: (project: CommunityProject) => void;
}) {
	const [projects, setProjects] = useState<CommunityProject[]>([]);
	useEffect(() => {
		if (!supportsPortalProjects()) return;
		const controller = new AbortController();
		const load = async () => {
			try {
				const result = await projectRequest<CommunityProject[]>(
					'',
					undefined,
					controller.signal,
				);
				if (!controller.signal.aborted) setProjects(result);
			} catch {
				// Local projects remain available when the portal is unreachable.
			}
		};
		void load();
		window.addEventListener('focus', load);
		return () => {
			controller.abort();
			window.removeEventListener('focus', load);
		};
	}, []);
	const additional = projects.filter(
		(project) => !localIds.includes(project.id),
	);
	return additional.length === 0 ? null : (
		<section className='ui-card ui-stack' data-padding='md' data-gap='sm'>
			<h2>{t('Community projects')}</h2>
			{additional.map((project) => (
				<button
					key={project.id}
					className='button ui-toolbar'
					data-justify='between'
					type='button'
					onClick={() => open(project)}
				>
					<span>{project.name}</span>
					<small>{projectRoleLabel(project.role)}</small>
				</button>
			))}
		</section>
	);
}
