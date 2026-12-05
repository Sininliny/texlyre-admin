import { usePortal } from '../../contexts/PortalContext';
import ImportAccount from '../auth/ImportAccount';
import Modal from '../common/Modal';
// src/components/profile/UserDropdown.tsx
import type React from 'react';
import { useRef, useState } from 'react';

import { t } from '@/i18n';
import { useStorageQuota } from '../../hooks/useStorageQuota';
import { formatFileSize } from '../../utils/fileUtils';
import PositionedDropdown from '../common/PositionedDropdown';
import type { ProfileSettingsTab } from './ProfileSettingsModal';
import {
	UserIcon,
	UpgradeAccountIcon,
	TrashIcon,
	ExportIcon,
	EditIcon,
	LogoutIcon,
} from '../common/Icons';

interface UserDropdownProps {
	username: string;
	onLogout: () => void;
	onOpenProfile: (tab?: ProfileSettingsTab) => void;
	onOpenExport: () => void;
	onOpenDeleteAccount: () => void;
	onOpenUpgrade?: () => void;
	isGuest?: boolean;
}

const UserDropdown: React.FC<UserDropdownProps> = ({
	username,
	onLogout,
	onOpenProfile,
	onOpenExport,
	onOpenDeleteAccount,
	onOpenUpgrade,
	isGuest = false,
}) => {
	const portal = usePortal();
	const [importOpen, setImportOpen] = useState(false);
	const [isOpen, setIsOpen] = useState(false);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const { isSupported, isLow, usageBytes, quotaBytes, usedRatio } =
		useStorageQuota();
	const showStorageSummary = !isGuest && isSupported && quotaBytes > 0;

	const displayUsername =
		portal?.displayName || (isGuest ? t('Guest User') : username);

	return (
		<div>
			<button
				type='button'
				ref={buttonRef}
				className='button user-dropdown-button'
				data-variant='ghost'
				data-tone={isGuest ? 'accent' : undefined}
				onClick={() => setIsOpen(!isOpen)}
				aria-expanded={isOpen}
				aria-haspopup='true'
			>
				<UserIcon />
				<span>{displayUsername}</span>
			</button>

			<PositionedDropdown
				isOpen={isOpen}
				triggerElement={buttonRef.current}
				className='user-dropdown-menu'
				onClose={() => setIsOpen(false)}
			>
				{portal && (
					<>
						<a className='ui-menu-item' href={portal.links.account}>
							{t('Account & password')}
						</a>
						{portal.isAdmin && portal.links.admin && (
							<a className='ui-menu-item' href={portal.links.admin}>
								{t('Community administration')}
							</a>
						)}
						<a className='ui-menu-item' href={portal.links.forgejo}>
							{t('Forgejo')}
						</a>
						<button
							type='button'
							className='ui-menu-item'
							disabled={!portal.localKey}
							onClick={() => {
								setIsOpen(false);
								portal.linkLocalAccount();
							}}
						>
							{t('Link a legacy browser profile')}
						</button>
						<button
							type='button'
							className='ui-menu-item'
							onClick={() => {
								setIsOpen(false);
								setImportOpen(true);
							}}
						>
							{t('Import browser backup')}
						</button>
					</>
				)}
				{showStorageSummary && (
					<button
						type='button'
						className='ui-menu-item ui-stack'
						onClick={() => {
							setIsOpen(false);
							onOpenProfile('data');
						}}
					>
						<div
							className='ui-toolbar ui-meta'
							data-justify='between'
							data-width='full'
						>
							<span>{t('Storage')}</span>
							<span>
								{t('{used} of {total}', {
									used: formatFileSize(usageBytes),
									total: formatFileSize(quotaBytes),
								})}
							</span>
						</div>
						<div className={`storage-meter ${isLow ? 'low' : ''}`}>
							<div
								className='storage-meter-segment indexedDB'
								style={{ width: `${usedRatio * 100}%` }}
							/>
						</div>
					</button>
				)}
				{!isGuest && (
					<>
						<button
							type='button'
							className='ui-menu-item'
							onClick={() => {
								setIsOpen(false);
								onOpenProfile(portal ? 'data' : undefined);
							}}
						>
							<EditIcon />
							{portal ? t('Browser data') : t('Profile Settings')}
						</button>
						<button
							type='button'
							className='ui-menu-item'
							onClick={() => {
								setIsOpen(false);
								onOpenExport();
							}}
						>
							<ExportIcon />
							{portal ? t('Export browser backup') : t('Export Account')}
						</button>
						<div className='dropdown-separator' />
						<button
							type='button'
							className='ui-menu-item'
							data-tone='danger'
							onClick={() => {
								setIsOpen(false);
								onOpenDeleteAccount();
							}}
						>
							<TrashIcon />
							{portal
								? t('Remove my data from this browser')
								: t('Delete Account')}
						</button>
					</>
				)}
				{isGuest && onOpenUpgrade && (
					<>
						<button
							type='button'
							className='ui-menu-item'
							onClick={() => {
								setIsOpen(false);
								onOpenUpgrade();
							}}
						>
							<UpgradeAccountIcon />
							{t('Upgrade Account')}
						</button>
						<div className='dropdown-separator' />
					</>
				)}
				<button
					type='button'
					className='ui-menu-item'
					onClick={() => {
						setIsOpen(false);
						if (portal) void portal.signOut();
						else onLogout();
					}}
				>
					{isGuest ? (
						<>
							<TrashIcon />
							<span>{t('End Session')}</span>
						</>
					) : (
						<>
							<LogoutIcon />
							<span>{portal ? t('Sign out') : t('Log out')}</span>
						</>
					)}
				</button>
			</PositionedDropdown>
			{portal && importOpen && (
				<Modal
					isOpen
					title={t('Import Account')}
					onClose={() => setImportOpen(false)}
				>
					<ImportAccount
						onImportSuccess={() => setImportOpen(false)}
						onSwitchToLogin={() => setImportOpen(false)}
					/>
				</Modal>
			)}
		</div>
	);
};

export default UserDropdown;
