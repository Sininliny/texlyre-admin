import { useEffect, useMemo, useState } from 'react';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { t } from '@/i18n';
import { useSettings } from '../../hooks/useSettings';
import type { DocumentList } from '../../types/documents';
import PortalProjectComments from './PortalProjectComments';
import { projectRoleLabel } from './PortalShareModal';

interface ProjectFile {
	type: 'file' | 'directory';
	isDeleted?: boolean;
	documentId?: string;
	isBinary?: boolean;
	mimeType?: string;
	content?: string | Uint8Array;
}

function useReadRoom<T>(
	server: unknown,
	room: string | null,
	read: (doc: Y.Doc) => T,
) {
	const [snapshot, setSnapshot] = useState<{ room: string; value: T }>();
	useEffect(() => {
		if (typeof server !== 'string' || !server || !room) return;
		const doc = new Y.Doc();
		const provider = new WebsocketProvider(server, room, doc, {
			disableBc: true,
		});
		const update = () => setSnapshot({ room, value: read(doc) });
		doc.on('update', update);
		provider.on('sync', update);
		return () => {
			provider.destroy();
			doc.destroy();
		};
	}, [server, room, read]);
	return snapshot?.room === room ? snapshot?.value : undefined;
}

const metadata = (doc: Y.Doc) =>
	doc.getMap('data').toJSON() as Partial<DocumentList>;
const filesMap = (doc: Y.Doc) => new Map(doc.getMap<ProjectFile>('files'));
const text = (doc: Y.Doc) => doc.getText('codemirror').toString();

function BinaryFile({ file, path }: { file: ProjectFile; path: string }) {
	const [url, setUrl] = useState('');
	const mime = file.mimeType ?? '';
	const image = /^image\/(?:png|jpeg|gif|webp|avif)$/.test(mime);
	useEffect(() => {
		if (file.content === undefined) return;
		const bytes =
			typeof file.content === 'string'
				? file.content
				: new Uint8Array(file.content).buffer;
		const objectUrl = URL.createObjectURL(
			new Blob([bytes], { type: image ? mime : 'application/octet-stream' }),
		);
		setUrl(objectUrl);
		return () => URL.revokeObjectURL(objectUrl);
	}, [file.content, image, mime]);
	return url ? (
		<div className='ui-stack' data-gap='sm'>
			{image && (
				<img
					src={url}
					alt={path}
					style={{ maxWidth: '100%', maxHeight: '65vh', objectFit: 'contain' }}
				/>
			)}
			<a href={url} download={path.split('/').at(-1)}>
				{t('Download file')}
			</a>
		</div>
	) : null;
}

export default function PortalProjectReader({
	id,
	role,
	back,
}: {
	id: string;
	role: 'reader' | 'commenter';
	back: () => void;
}) {
	const { getSetting } = useSettings();
	const server = getSetting('collab-websocket-server')?.value;
	const project = useReadRoom(server, id + '-yjs_metadata', metadata);
	const snapshots = useReadRoom(server, id + '-files_v1', filesMap);
	const [selected, setSelected] = useState('');
	const files = useMemo(() => {
		const entries = new Map<string, ProjectFile>();
		for (const [path, file] of snapshots ?? []) {
			if (file.type === 'file' && !file.isDeleted) entries.set(path, file);
		}
		for (const doc of project?.documents ?? []) {
			if (!snapshots?.get(doc.name)?.isDeleted && !entries.has(doc.name)) {
				entries.set(doc.name, {
					type: 'file',
					documentId: doc.id,
					content: doc.content,
				});
			}
		}
		return entries;
	}, [project, snapshots]);
	const path = files.has(selected) ? selected : [...files.keys()].sort()[0];
	const active = path ? files.get(path) : undefined;
	const liveText = useReadRoom(
		server,
		active?.documentId ? id + '-yjs_' + active.documentId : null,
		text,
	);
	const content = liveText ?? active?.content ?? '';

	return (
		<main
			className='app-container ui-stack'
			data-gap='md'
			style={{ padding: '1rem', overflow: 'auto' }}
		>
			<header className='ui-toolbar' data-justify='between'>
				<button className='button' type='button' onClick={back}>
					{t('Back to Projects')}
				</button>
				<span className='ui-meta'>{projectRoleLabel(role)}</span>
			</header>
			<h1>{project?.projectMetadata?.name || t('Shared Project')}</h1>
			{project?.projectMetadata?.description && (
				<p>{project.projectMetadata.description}</p>
			)}
			<section className='ui-card ui-stack' data-padding='md' data-gap='sm'>
				{path ? (
					<>
						<label>
							{t('Project files')}
							<select
								value={path}
								onChange={(event) => setSelected(event.target.value)}
								className='ui-field-control'
							>
								{[...files.keys()].sort().map((file) => (
									<option value={file} key={file}>
										{file}
									</option>
								))}
							</select>
						</label>
						{active?.isBinary ? (
							<BinaryFile key={path} file={active} path={path} />
						) : (
							<pre
								style={{
									overflow: 'auto',
									maxHeight: '65vh',
									whiteSpace: 'pre-wrap',
								}}
							>
								{typeof content === 'string'
									? content
									: new TextDecoder().decode(content)}
							</pre>
						)}
					</>
				) : (
					<p>
						{snapshots && project
							? t('No files to display.')
							: t('Loading project files…')}
					</p>
				)}
			</section>
			<PortalProjectComments id={id} role={role} />
		</main>
	);
}
