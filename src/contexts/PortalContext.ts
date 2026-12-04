import { createContext, useContext } from 'react';
import type { PortalIdentity } from '../services/PortalRuntime';

export interface ActivePortal extends Omit<PortalIdentity, 'localKey'> {
	localKey: string | null;
	signOut: () => Promise<void>;
	linkLocalAccount: () => void;
}

export const PortalContext = createContext<ActivePortal | null>(null);
export const usePortal = () => useContext(PortalContext);
