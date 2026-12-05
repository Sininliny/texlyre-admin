import { currentStorageUserId } from './PortalRuntime';

export type ShareRole = 'reader' | 'commenter' | 'editor';
export type ProjectAccess = ShareRole | 'owner' | 'legacy';
export interface ProjectShareLink {
	id: string;
	role: ShareRole;
	expires: number;
}
export interface ShareSettings {
	enabled: boolean;
	links: ProjectShareLink[];
}
export interface CommunityProject {
	id: string;
	name: string;
	role: Exclude<ProjectAccess, 'legacy'>;
}
export interface ProjectComment {
	id: string;
	author: string;
	body: string;
	created: number;
	removable: boolean;
}

let supported = false;
export const supportsPortalProjects = () => supported;
export const setPortalProjectSupport = (enabled: boolean) => {
	supported = enabled;
};
export const canEditProject = (role: ProjectAccess | null) =>
	role === 'owner' || role === 'editor' || role === 'legacy';

export class ProjectRequestError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

export async function projectRequest<T>(
	path = '',
	fields?: Record<string, string>,
	signal?: AbortSignal,
): Promise<T> {
	const result = await fetch('/_account/projects' + path, {
		method: fields ? 'POST' : 'GET',
		body: fields ? new URLSearchParams(fields) : undefined,
		credentials: 'same-origin',
		cache: 'no-store',
		redirect: 'error',
		signal,
	});
	const data = await result.json().catch(() => null);
	if (!result.ok || data === null) {
		throw new ProjectRequestError(
			result.status,
			data?.error ?? 'Project access is unavailable.',
		);
	}
	return data as T;
}

function cacheKey(id: string) {
	return 'texlyre-project-owner-' + currentStorageUserId() + '-' + id;
}
export function cacheProjectOwnership(id: string, role: ProjectAccess | null) {
	if (role === 'owner') localStorage.setItem(cacheKey(id), '1');
	else localStorage.removeItem(cacheKey(id));
}
export function hasCachedProjectOwnership(id: string) {
	return localStorage.getItem(cacheKey(id)) === '1';
}
