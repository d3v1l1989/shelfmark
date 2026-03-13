import { useState, useCallback, useRef, useEffect } from 'react';
import { Book, Release, ContentType, StatusData } from '../types';
import { getReleases, downloadRelease, DownloadReleasePayload, BlocklistEntry } from '../services/api';
import { getBookTitleCandidates, getBookAuthorCandidates, sortReleasesByBookMatch } from '../utils/releaseScoring';

export interface AutoSearchState {
  isActive: boolean;
  cancelled: boolean;
  currentAttempt: number;
  totalCandidates: number;
  currentReleaseId: string | null;
  phase: 'fetching' | 'downloading' | 'idle';
}

interface UseAutoSearchParams {
  currentStatus: StatusData;
  blockedSourceIds: Set<string>;
  addToBlocklist: (entry: BlocklistEntry) => Promise<void>;
  trackRelease: (bookId: string, releaseId: string) => void;
  fetchStatus: () => Promise<void>;
  onShowToast?: (message: string, type: 'success' | 'error' | 'info') => void;
}

const MAX_CONCURRENT_AUTO_SEARCHES = 3;
const MAX_WAIT_MS = 10 * 60 * 1000; // 10 minutes timeout per release
const POLL_INTERVAL_MS = 2000;
const INITIAL_DELAY_MS = 1500;

function buildPayload(book: Book, release: Release, contentType: ContentType): DownloadReleasePayload {
  const isManual = book.provider === 'manual';
  const releasePreview = typeof release.extra?.preview === 'string' ? release.extra.preview : undefined;
  const releaseAuthor = typeof release.extra?.author === 'string' ? release.extra.author : undefined;

  return {
    source: release.source,
    source_id: release.source_id,
    title: isManual ? release.title : book.title,
    author: isManual ? (releaseAuthor || '') : book.author,
    year: book.year,
    format: release.format,
    size: release.size,
    size_bytes: release.size_bytes,
    download_url: release.download_url,
    protocol: release.protocol,
    indexer: release.indexer,
    seeders: release.seeders,
    extra: release.extra,
    preview: isManual ? (releasePreview || undefined) : book.preview,
    content_type: contentType,
    series_name: book.series_name,
    series_position: book.series_position,
    subtitle: book.subtitle,
  };
}

/** Wait until a release reaches a terminal status, checking currentStatusRef. */
function waitForTerminal(
  releaseId: string,
  statusRef: React.MutableRefObject<StatusData>,
  cancelledRef: () => boolean,
  mountedRef: React.MutableRefObject<boolean>,
): { promise: Promise<'complete' | 'error' | 'cancelled'>; cancel: () => void } {
  let timerId: ReturnType<typeof setTimeout>;

  const promise = new Promise<'complete' | 'error' | 'cancelled'>((resolve) => {
    const startTime = Date.now();

    const check = () => {
      if (!mountedRef.current || cancelledRef()) {
        resolve('cancelled');
        return;
      }
      if (Date.now() - startTime > MAX_WAIT_MS) {
        resolve('error');
        return;
      }
      const s = statusRef.current;
      if (s.complete?.[releaseId]) {
        resolve('complete');
        return;
      }
      if (s.error?.[releaseId]) {
        resolve('error');
        return;
      }
      timerId = setTimeout(check, POLL_INTERVAL_MS);
    };
    timerId = setTimeout(check, INITIAL_DELAY_MS);
  });

  return { promise, cancel: () => clearTimeout(timerId) };
}

export function useAutoSearch({
  currentStatus,
  blockedSourceIds,
  addToBlocklist,
  trackRelease,
  fetchStatus,
  onShowToast,
}: UseAutoSearchParams) {
  const [autoSearchStates, setAutoSearchStates] = useState<Map<string, AutoSearchState>>(new Map());
  const statesRef = useRef(autoSearchStates);
  statesRef.current = autoSearchStates;

  // Track component mount state to prevent leaks
  const mountedRef = useRef(true);
  useEffect(() => {
    return () => { mountedRef.current = false; };
  }, []);

  const currentStatusRef = useRef(currentStatus);
  useEffect(() => {
    currentStatusRef.current = currentStatus;
  }, [currentStatus]);

  const blockedRef = useRef(blockedSourceIds);
  useEffect(() => {
    blockedRef.current = blockedSourceIds;
  }, [blockedSourceIds]);

  const updateState = useCallback((bookId: string, update: Partial<AutoSearchState>) => {
    if (!mountedRef.current) return;
    setAutoSearchStates(prev => {
      const next = new Map(prev);
      const existing = next.get(bookId);
      if (existing) {
        next.set(bookId, { ...existing, ...update });
      }
      return next;
    });
  }, []);

  // Synchronous guard against TOCTOU race on concurrent startAutoSearch calls
  const inFlightRef = useRef(new Set<string>());

  const startAutoSearch = useCallback(async (book: Book, contentType: ContentType) => {
    const bookId = book.id;

    // Synchronous dedup — prevents two rapid calls from both passing the async state check
    if (inFlightRef.current.has(bookId)) return;

    // Don't start if already active
    if (statesRef.current.get(bookId)?.isActive) return;

    // Concurrency cap
    const activeCount = Array.from(statesRef.current.values()).filter(s => s.isActive).length;
    if (activeCount >= MAX_CONCURRENT_AUTO_SEARCHES) {
      onShowToast?.('Too many auto searches running. Wait for one to finish.', 'info');
      return;
    }

    inFlightRef.current.add(bookId);

    const initialState: AutoSearchState = {
      isActive: true,
      cancelled: false,
      currentAttempt: 0,
      totalCandidates: 0,
      currentReleaseId: null,
      phase: 'fetching',
    };

    setAutoSearchStates(prev => {
      const next = new Map(prev);
      next.set(bookId, initialState);
      return next;
    });

    const isCancelled = () => !mountedRef.current || (statesRef.current.get(bookId)?.cancelled ?? true);

    // Track locally blocked IDs within this search session to avoid stale closure issues
    const localBlocked = new Set<string>();
    let pendingCancel: (() => void) | null = null;

    const tryBlocklist = async (release: Release) => {
      localBlocked.add(release.source_id);
      try {
        await addToBlocklist({
          source_id: release.source_id,
          source: release.source,
          indexer: release.indexer,
          title: release.title,
          format: release.format,
          reason: 'auto_search_failure',
        });
      } catch {
        // Blocklist write failed — continue to next candidate anyway
      }
    };

    try {
      // 1. Fetch releases
      if (!book.provider || !book.provider_id) {
        onShowToast?.('Cannot auto search: missing provider info', 'error');
        return;
      }

      const response = await getReleases(
        book.provider,
        book.provider_id,
        'prowlarr', // source — only use Prowlarr indexers for auto search
        undefined, // title
        undefined, // author
        undefined, // expandSearch
        undefined, // languages
        contentType, // contentType
      );

      if (isCancelled()) return;

      // 2. Filter blocked releases and sort by best match (same scoring as ReleaseModal)
      const titleCandidates = getBookTitleCandidates(book, response.book);
      const authorCandidates = getBookAuthorCandidates(book, response.book);
      const candidates = sortReleasesByBookMatch(
        response.releases.filter(r => !blockedRef.current.has(r.source_id)),
        titleCandidates,
        authorCandidates,
      );

      if (candidates.length === 0) {
        onShowToast?.(`No available releases for "${book.title}"`, 'error');
        return;
      }

      updateState(bookId, {
        phase: 'downloading',
        totalCandidates: candidates.length,
      });

      // 3. Try each candidate
      for (let i = 0; i < candidates.length; i++) {
        if (isCancelled()) break;

        const release = candidates[i];

        // Skip if blocklisted during this session by a parallel auto search
        if (localBlocked.has(release.source_id) || blockedRef.current.has(release.source_id)) {
          continue;
        }

        updateState(bookId, {
          currentAttempt: i + 1,
          currentReleaseId: release.source_id,
        });

        try {
          // Queue download
          const payload = buildPayload(book, release, contentType);
          await downloadRelease(payload);
          trackRelease(bookId, release.source_id);
          await fetchStatus();

          if (isCancelled()) break;

          // Wait for terminal status
          const waiter = waitForTerminal(
            release.source_id,
            currentStatusRef,
            isCancelled,
            mountedRef,
          );
          pendingCancel = waiter.cancel;
          const result = await waiter.promise;
          pendingCancel = null;

          if (result === 'complete') {
            onShowToast?.(`Downloaded: ${book.title}`, 'success');
            return;
          }

          if (result === 'cancelled') break;

          // Error — blocklist this release and continue
          await tryBlocklist(release);
        } catch {
          // Blocklist even if queueing failed
          await tryBlocklist(release);
        }
      }

      // All exhausted or cancelled
      if (!isCancelled()) {
        onShowToast?.(`No working releases found for "${book.title}"`, 'error');
      }
    } catch {
      if (mountedRef.current) {
        onShowToast?.('Auto search failed', 'error');
      }
    } finally {
      pendingCancel?.();
      inFlightRef.current.delete(bookId);
      if (mountedRef.current) {
        setAutoSearchStates(prev => {
          const next = new Map(prev);
          next.delete(bookId);
          return next;
        });
      }
    }
  }, [addToBlocklist, trackRelease, fetchStatus, onShowToast, updateState]);

  const cancelAutoSearch = useCallback((bookId: string) => {
    setAutoSearchStates(prev => {
      const next = new Map(prev);
      const existing = next.get(bookId);
      if (existing) {
        next.set(bookId, { ...existing, cancelled: true });
      }
      return next;
    });
  }, []);

  const getAutoSearchState = useCallback((bookId: string): AutoSearchState | null => {
    return autoSearchStates.get(bookId) ?? null;
  }, [autoSearchStates]);

  return {
    startAutoSearch,
    cancelAutoSearch,
    getAutoSearchState,
  };
}
