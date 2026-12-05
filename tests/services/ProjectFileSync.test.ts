import { planProjectFileSync } from '@src/services/ProjectFileSync';
import type { FileNode } from '@src/types/files';

function file(path: string, values: Partial<FileNode> = {}): FileNode {
	return {
		id: path,
		name: path.split('/').pop() ?? '',
		path,
		type: 'file',
		lastModified: 1,
		...values,
	};
}

describe('project file synchronization', () => {
	it('recovers unlinked files, nested directories and binary bytes from snapshots', () => {
		const files = [
			file('/main.tex', { content: 'Root' }),
			file('/sections', { type: 'directory' }),
			file('/sections/member.tex', { content: 'Nested' }),
			file('/sections/asset.bin', {
				content: new Uint8Array([0, 7, 255]).buffer,
				isBinary: true,
			}),
		];
		const { publish } = planProjectFileSync(files, [], 'prefer-latest');
		const { receive } = planProjectFileSync([], publish, 'prefer-latest');

		expect(receive.map(({ path, type }) => [path, type])).toEqual(
			files.map(({ path, type }) => [path, type]),
		);
		expect(receive.map(({ content }) => content)).toEqual(files.map(({ content }) => content));
		expect(planProjectFileSync(receive, publish, 'prefer-latest').publish.size).toBe(0);
	});

	it('honors newer versions, explicit deletions and local conflict settings', () => {
		const past = file('/past.tex', { content: 'old' });
		const current = file('/past.tex', { content: 'new', lastModified: 2 });
		const deleted = file('/deleted.tex', { content: 'gone' });
		const initial = planProjectFileSync([past, deleted], [], 'prefer-latest').publish;
		const changed = planProjectFileSync(
			[current, { ...deleted, isDeleted: true, lastModified: 3 }],
			initial,
			'prefer-latest',
		).publish;
		expect(planProjectFileSync([current, deleted], initial, 'prefer-latest').receive).toEqual([]);
		const { receive } = planProjectFileSync([past, deleted], changed, 'prefer-latest');
		expect(receive.map(({ id, content, isDeleted }) => ({ id, content, isDeleted }))).toEqual([
			{ id: past.id, content: 'new', isDeleted: undefined },
			{ id: deleted.id, content: undefined, isDeleted: true },
		]);
		expect(planProjectFileSync([past], changed, 'prefer-local').receive).toEqual([]);
		expect(planProjectFileSync([past], changed, 'notify').conflicts).toBe(true);
		expect(planProjectFileSync([], changed, 'prefer-latest').receive.map(({ path }) => path)).toEqual(['/past.tex']);
	});

	it('keeps excluded, temporary and oversized files local and shares only linked document metadata', () => {
		const { publish, limited } = planProjectFileSync([
			file('/local.tex', { content: 'local', excludeFromSync: true }),
			file('/.texlyre_temp/log'),
			file('/../outside.tex'),
			file('/too-large.bin', { content: new ArrayBuffer(4 * 1024 * 1024 + 1) }),
			file('/linked.tex', { content: 'live in the document room', documentId: 'live' }),
		], [], 'prefer-latest');
		expect(limited).toBe(true);
		expect([...publish.keys()]).toEqual(['/linked.tex']);
		expect(publish.get('/linked.tex')).toMatchObject({ documentId: 'live', content: undefined });
		expect(planProjectFileSync([file('/linked.tex', { excludeFromSync: true, lastModified: 0 })],
			publish, 'prefer-latest').receive).toEqual([]);
	});
});
