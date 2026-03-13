import { useState, useCallback, useEffect } from 'react';
import {
  getBlocklistSourceIds,
  addBlocklistEntry,
  removeBlocklistEntry,
  removeBlocklistEntries,
  BlocklistEntry,
  isApiResponseError,
} from '../services/api';

export function useBlocklist() {
  const [blockedSourceIds, setBlockedSourceIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);

  const fetchBlocklist = useCallback(async () => {
    try {
      const { source_ids } = await getBlocklistSourceIds();
      setBlockedSourceIds(new Set(source_ids));
    } catch {
      // Fetch failed — start with empty blocklist
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchBlocklist();
  }, [fetchBlocklist]);

  const isBlocked = useCallback(
    (sourceId: string) => blockedSourceIds.has(sourceId),
    [blockedSourceIds]
  );

  const addToBlocklist = useCallback(async (entry: BlocklistEntry) => {
    // Optimistic update
    setBlockedSourceIds(prev => new Set([...prev, entry.source_id]));
    try {
      await addBlocklistEntry(entry);
    } catch (err: unknown) {
      // 409 = already exists, keep the optimistic update
      if (!(isApiResponseError(err) && err.status === 409)) {
        setBlockedSourceIds(prev => {
          const next = new Set(prev);
          next.delete(entry.source_id);
          return next;
        });
      }
    }
  }, []);

  const removeFromBlocklist = useCallback(async (id: number, sourceId: string) => {
    setBlockedSourceIds(prev => {
      const next = new Set(prev);
      next.delete(sourceId);
      return next;
    });
    try {
      await removeBlocklistEntry(id);
    } catch {
      setBlockedSourceIds(prev => new Set([...prev, sourceId]));
    }
  }, []);

  const bulkRemoveFromBlocklist = useCallback(async (ids: number[], sourceIds: string[]) => {
    setBlockedSourceIds(prev => {
      const next = new Set(prev);
      sourceIds.forEach(sid => next.delete(sid));
      return next;
    });
    try {
      await removeBlocklistEntries(ids);
    } catch {
      setBlockedSourceIds(prev => new Set([...prev, ...sourceIds]));
    }
  }, []);

  return {
    blockedSourceIds,
    loading,
    isBlocked,
    addToBlocklist,
    removeFromBlocklist,
    bulkRemoveFromBlocklist,
    refetch: fetchBlocklist,
  };
}
