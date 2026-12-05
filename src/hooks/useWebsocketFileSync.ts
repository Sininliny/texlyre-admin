import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';
import { WebsocketProvider } from 'y-websocket';

import { t } from '@/i18n';
import { createNamedLogger } from '@/logging';
import { collabService } from '../services/CollabService';
import {
	fileStorageEventEmitter,
	fileStoreService,
} from '../services/FileStoreService';
import { normalizeNotificationMode } from '../services/NotificationService';
import {
	planProjectFileSync,
	PROJECT_FILE_SYNC_LIMITS,
	PROJECT_FILE_SYNC_ROOM,
	readFileSnapshot,
} from '../services/ProjectFileSync';
import type {
	FileSyncContextType,
	FileSyncNotification,
} from '../types/fileSync';
import type { YjsDocUrl } from '../types/yjs';
import { useAuth } from './useAuth';
import { useFileTree } from './useFileTree';
import { useOffline } from './useOffline';
import { useSettings } from './useSettings';

const log = createNamedLogger('WebsocketFileSync');
const LOCAL_UPDATE = Symbol('local file snapshot');

export function useWebsocketFileSync(docUrl: YjsDocUrl): FileSyncContextType {
	const { user } = useAuth();
	const { isLoading } = useFileTree();
	const { isCollabOfflineMode } = useOffline();
	const { getSetting, updateSetting } = useSettings();
	const isEnabled = getSetting('file-sync-enable')?.value === true;
	const server = getSetting('collab-websocket-server')?.value;
	const conflictStrategy = String(
		getSetting('file-sync-conflict-resolution')?.value ?? 'prefer-latest',
	);
	const notificationMode = normalizeNotificationMode(
		getSetting('file-sync-notifications')?.value,
	);
	const projectId = docUrl.replace(/^yjs:/, '');
	const storageReady =
		!isLoading || fileStoreService.isConnectedToProject(projectId);

	const [isSyncing, setIsSyncing] = useState(false);
	const [lastSync, setLastSync] = useState<number | null>(null);
	const [notifications, setNotifications] = useState<FileSyncNotification[]>(
		[],
	);
	const request = useRef<() => Promise<void>>(async () => {});

	useEffect(() => {
		if (
			!isEnabled ||
			!user?.id ||
			!projectId ||
			!storageReady ||
			isCollabOfflineMode ||
			typeof server !== 'string' ||
			!server
		)
			return;

		setNotifications([]);
		setLastSync(null);

		function report(message: string) {
			if (notificationMode === 'off') return;
			setNotifications((current) =>
				current.some((item) => item.message === message)
					? current
					: [
							...current,
							{
								id: nanoid(),
								type: 'sync_error',
								timestamp: Date.now(),
								message,
							},
						],
			);
		}

		const { doc, provider } = collabService.connect(
			projectId,
			PROJECT_FILE_SYNC_ROOM,
			{
				providerType: 'websocket',
				websocketServer: server,
				awarenessTimeout: false,
			},
		);
		if (!(provider instanceof WebsocketProvider)) {
			collabService.disconnect(projectId, PROJECT_FILE_SYNC_ROOM);
			return;
		}

		const snapshots = doc.getMap('files');
		let active = true;
		let cacheReady = false;
		let timer: ReturnType<typeof setTimeout>;
		let running: Promise<void> | undefined;
		const isActive = () => active && provider.synced;
		const schedule = () => {
			if (!isActive() || !cacheReady) return;
			clearTimeout(timer);
			timer = setTimeout(() => {
				void sync();
			}, 400);
		};
		async function reconcile() {
			setIsSyncing(true);
			try {
				const result = await fileStoreService.reconcileProjectFiles(
					projectId,
					(files) => planProjectFileSync(files, snapshots, conflictStrategy),
					() => active,
				);
				if (!result || !isActive()) return;

				doc.transact(() => {
					for (const [path, snapshot] of result.publish) {
						const current = readFileSnapshot(path, snapshots.get(path));
						if ((current?.lastModified ?? -1) < snapshot.lastModified)
							snapshots.set(path, snapshot);
					}
				}, LOCAL_UPDATE);
				if (result.receive.length || result.publish.size)
					setLastSync(Date.now());
				if (result.limited) {
					report(
						t(
							'File sync limits reached. Some files remain local ({fileMiB} MiB per file, {projectMiB} MiB and {paths} paths per project).',
							PROJECT_FILE_SYNC_LIMITS,
						),
					);
				}
				if (result.conflicts)
					report(
						t(
							'File sync found newer shared files. Your local copies were kept.',
						),
					);
			} catch (error) {
				log.error('Failed to sync project files', error);
				if (active) report(t('Failed to sync project files'));
			} finally {
				if (active) setIsSyncing(false);
			}
		}

		async function sync() {
			if (!isActive() || !cacheReady) return;
			if (running) {
				await running;
				schedule();
				return;
			}
			running = reconcile();
			await running;
			running = undefined;
		}

		request.current = sync;
		const observe = (_event: unknown, transaction: { origin: unknown }) => {
			if (transaction.origin !== LOCAL_UPDATE) schedule();
		};
		snapshots.observe(observe);
		provider.on('sync', schedule);
		const unsubscribe = fileStorageEventEmitter.onChange(schedule);
		void collabService
			.getDocContainer(projectId, PROJECT_FILE_SYNC_ROOM)
			?.persistence.whenSynced.then(() => {
				cacheReady = true;
				schedule();
			});

		return () => {
			active = false;
			clearTimeout(timer);
			request.current = async () => {};
			setIsSyncing(false);
			unsubscribe();
			snapshots.unobserve(observe);
			provider.off('sync', schedule);
			collabService.disconnect(projectId, PROJECT_FILE_SYNC_ROOM);
		};
	}, [
		isEnabled,
		user?.id,
		projectId,
		server,
		storageReady,
		isCollabOfflineMode,
		conflictStrategy,
		notificationMode,
	]);

	return {
		isEnabled,
		isSyncing,
		lastSync,
		notifications,
		enableSync: () => updateSetting('file-sync-enable', true),
		disableSync: () => updateSetting('file-sync-enable', false),
		requestSync: () => request.current(),
		clearNotification: (id) =>
			setNotifications((items) => items.filter((item) => item.id !== id)),
		clearAllNotifications: () => setNotifications([]),
		cleanupStaleFileReferences: async () => {},
	};
}
