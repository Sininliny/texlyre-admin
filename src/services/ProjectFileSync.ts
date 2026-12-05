import { nanoid } from 'nanoid';

import type { FileNode } from '../types/files';
import { isTemporaryFile } from '../utils/fileUtils';

export const PROJECT_FILE_SYNC_ROOM = 'files_v1';
export const PROJECT_FILE_SYNC_LIMITS = {
	fileMiB: 16,
	projectMiB: 48,
	paths: 2048,
} as const;
const BYTES_PER_MIB = 1024 * 1024;
const MAX_FILE_BYTES = PROJECT_FILE_SYNC_LIMITS.fileMiB * BYTES_PER_MIB;
const MAX_PROJECT_BYTES = PROJECT_FILE_SYNC_LIMITS.projectMiB * BYTES_PER_MIB;

interface FileSnapshot {
	type: FileNode['type'];
	lastModified: number;
	isDeleted?: boolean;
	documentId?: string;
	isBinary?: boolean;
	mimeType?: string;
	content?: string | Uint8Array;
}

const validPath = (path: string) =>
	path.startsWith('/') &&
	path.length <= 1024 &&
	!path.includes('\\') &&
	!path.includes('\0') &&
	path
		.slice(1)
		.split('/')
		.every((part) => part && part !== '.' && part !== '..') &&
	!isTemporaryFile(path);

function contentSize(
	content: string | Uint8Array | ArrayBuffer | undefined,
): number {
	if (typeof content === 'string') return new Blob([content]).size;
	return content?.byteLength ?? 0;
}

export function readFileSnapshot(
	path: string,
	value: unknown,
): FileSnapshot | undefined {
	if (!validPath(path) || !value || typeof value !== 'object') return;
	const file = value as FileSnapshot;
	if (
		(file.type !== 'file' && file.type !== 'directory') ||
		!Number.isFinite(file.lastModified) ||
		file.lastModified < 0 ||
		(file.isDeleted !== undefined && typeof file.isDeleted !== 'boolean') ||
		(file.isBinary !== undefined && typeof file.isBinary !== 'boolean') ||
		(file.mimeType !== undefined &&
			(typeof file.mimeType !== 'string' || file.mimeType.length > 255)) ||
		(file.documentId !== undefined &&
			(typeof file.documentId !== 'string' || file.documentId.length > 255)) ||
		(file.content !== undefined &&
			typeof file.content !== 'string' &&
			!(file.content instanceof Uint8Array)) ||
		((file.isDeleted || file.type === 'directory' || file.documentId) &&
			file.content !== undefined) ||
		contentSize(file.content) > MAX_FILE_BYTES
	)
		return;
	return file;
}

function snapshotFile(file: FileNode): FileSnapshot {
	const content =
		file.type === 'file' && !file.isDeleted && !file.documentId
			? file.content
			: undefined;
	return {
		type: file.type,
		lastModified: file.lastModified,
		isDeleted: file.isDeleted || undefined,
		documentId: file.documentId,
		isBinary: file.isBinary,
		mimeType: file.mimeType,
		content: content instanceof ArrayBuffer ? new Uint8Array(content) : content,
	};
}

export function planProjectFileSync(
	localFiles: FileNode[],
	snapshots: Iterable<[string, unknown]>,
	conflictStrategy: string,
) {
	const localByPath = new Map<string, FileNode>();
	for (const file of localFiles) {
		const previous = localByPath.get(file.path);
		if (!previous || file.lastModified > previous.lastModified) {
			localByPath.set(file.path, file);
		}
	}
	const remoteByPath = new Map<string, FileSnapshot>();
	let totalBytes = 0;
	let limited = false;
	for (const [path, value] of snapshots) {
		const remote = readFileSnapshot(path, value);
		if (!remote) continue;
		const size = contentSize(remote.content);
		if (
			remoteByPath.size >= PROJECT_FILE_SYNC_LIMITS.paths ||
			totalBytes + size > MAX_PROJECT_BYTES
		) {
			limited = true;
			continue;
		}
		remoteByPath.set(path, remote);
		totalBytes += size;
	}

	const receive: FileNode[] = [];
	const publish = new Map<string, FileSnapshot>();
	let conflicts = false;
	for (const [path, remote] of remoteByPath) {
		const local = localByPath.get(path);
		if (local?.excludeFromSync || (!local && remote.isDeleted)) continue;
		if (local && remote.lastModified <= local.lastModified) continue;
		if (local && !local.isDeleted && conflictStrategy !== 'prefer-latest') {
			conflicts ||= conflictStrategy === 'notify';
			continue;
		}

		const content =
			remote.documentId &&
			!remote.isDeleted &&
			remote.documentId === local?.documentId
				? local?.content
				: remote.content instanceof Uint8Array
					? new Uint8Array(remote.content).buffer
					: remote.content;
		receive.push({
			id: local?.id ?? nanoid(),
			name: path.slice(path.lastIndexOf('/') + 1),
			path,
			type: remote.type,
			lastModified: remote.lastModified,
			createdAt: local?.createdAt ?? remote.lastModified,
			mimeType: remote.mimeType,
			isBinary: remote.isBinary,
			isDeleted: remote.isDeleted,
			documentId: remote.documentId,
			launchHandle: local?.launchHandle,
			content,
			size: contentSize(content),
		});
	}

	let pathCount = remoteByPath.size;
	for (const [path, local] of localByPath) {
		if (local.excludeFromSync || !validPath(path)) continue;
		const remote = remoteByPath.get(path);
		if (remote && local.lastModified <= remote.lastModified) continue;
		if (!remote && local.isDeleted) continue;

		const snapshot = snapshotFile(local);
		const size = contentSize(snapshot.content);
		const nextTotal = totalBytes - contentSize(remote?.content) + size;
		if (
			size > MAX_FILE_BYTES ||
			nextTotal > MAX_PROJECT_BYTES ||
			(!remote && pathCount >= PROJECT_FILE_SYNC_LIMITS.paths)
		) {
			limited = true;
			continue;
		}
		publish.set(path, snapshot);
		if (!remote) pathCount++;
		totalBytes = nextTotal;
	}
	return { receive, publish, limited, conflicts };
}
