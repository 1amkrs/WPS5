/**
 * Wrapper tipado para fuentes JSON estilo Hydra y acciones de descarga de la tienda.
 */
import { Platform } from 'react-native';

export interface StoreSourceSummary {
  id: string;
  name: string;
  url: string | null;
  filePath: string | null;
  enabled: boolean;
  entriesCount: number;
  lastSyncedAt: number | null;
}

export interface MatchedSourceOption {
  sourceId: string;
  sourceName: string;
  title: string;
  uris: string[];
  fileSize: string;
  uploadDate: string;
  score: number;
}

const api = () => (Platform.OS === 'web' && typeof window !== 'undefined' ? (window as any).electronAPI : null);

export async function getStoreSources(): Promise<StoreSourceSummary[]> {
  try {
    const res = await api()?.getStoreSources?.();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function addStoreSourceUrl(url: string): Promise<{ success: boolean; sources?: StoreSourceSummary[]; error?: string }> {
  try {
    return await api()?.addStoreSourceUrl?.(url);
  } catch (err: any) {
    return { success: false, error: err?.message || 'Error adding source' };
  }
}

export async function pickAndAddStoreSourceFile(): Promise<{ success: boolean; canceled?: boolean; sources?: StoreSourceSummary[]; error?: string }> {
  try {
    return await api()?.pickStoreSourceFile?.();
  } catch (err: any) {
    return { success: false, error: err?.message || 'Error importing JSON file' };
  }
}

export async function syncStoreSource(id: string): Promise<{ success: boolean; sources?: StoreSourceSummary[]; error?: string }> {
  try {
    return await api()?.syncStoreSource?.(id);
  } catch (err: any) {
    return { success: false, error: err?.message || 'Error syncing source' };
  }
}

export async function toggleStoreSource(id: string, enabled: boolean): Promise<StoreSourceSummary[]> {
  try {
    const res = await api()?.toggleStoreSource?.(id, enabled);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function removeStoreSource(id: string): Promise<StoreSourceSummary[]> {
  try {
    const res = await api()?.removeStoreSource?.(id);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function matchStoreSources(title: string): Promise<MatchedSourceOption[]> {
  if (!title?.trim()) return [];
  try {
    const res = await api()?.matchStoreSources?.(title);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}
