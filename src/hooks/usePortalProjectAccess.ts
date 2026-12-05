import { useEffect, useState } from 'react';
import { authService } from '../services/AuthService';
import {
	type ProjectAccess,
	cacheProjectOwnership,
	hasCachedProjectOwnership,
	projectRequest,
	supportsPortalProjects,
} from '../services/PortalProjects';

export function usePortalProjectAccess(id: string | null, userId?: string) {
	const enabled = supportsPortalProjects();
	const key = id && userId ? userId + ':' + id : null;
	const [state, setState] = useState<{
		key: string;
		role: ProjectAccess | null;
		error?: string;
	}>();

	useEffect(() => {
		if (!enabled || !id || !key) return;
		const controller = new AbortController();
		let pending = false;
		const check = async () => {
			if (pending) return;
			pending = true;
			let role: ProjectAccess | null = null;
			let error: string | undefined;
			try {
				({ role } = await projectRequest<{ role: ProjectAccess | null }>(
					'/' + id,
					undefined,
					controller.signal,
				));
				if (!controller.signal.aborted) cacheProjectOwnership(id, role);
			} catch (failure) {
				if (controller.signal.aborted) return;
				if (failure instanceof TypeError && hasCachedProjectOwnership(id)) {
					role = 'owner';
				} else if (
					failure instanceof TypeError &&
					!id.startsWith('c-') &&
					(await authService.getProjectById(id).catch(() => null))
				) {
					role = 'legacy';
				} else {
					error = failure instanceof Error ? failure.message : undefined;
				}
			} finally {
				pending = false;
			}
			if (!controller.signal.aborted) setState({ key, role, error });
		};
		void check();
		const interval = window.setInterval(check, 5000);
		window.addEventListener('focus', check);
		window.addEventListener('online', check);
		return () => {
			controller.abort();
			window.clearInterval(interval);
			window.removeEventListener('focus', check);
			window.removeEventListener('online', check);
		};
	}, [enabled, id, key]);

	if (!enabled) return { role: 'legacy' as const, pending: false };
	return {
		role: state?.key === key ? (state?.role ?? null) : null,
		pending: Boolean(key && state?.key !== key),
		error: state?.key === key ? state?.error : undefined,
	};
}
