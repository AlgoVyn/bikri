/**
 * Sync scheduling (03 §6): push after writes (5 s debounce), push+pull every poll interval while
 * online, on `online`, on becoming visible and on `pagehide`; exponential backoff on errors.
 * A short grace window after a Share keeps requests out of a hidden tab that Chromium may
 * suspend (see `shareGrace.ts`); ordinary hidden tabs keep syncing.
 */
import type { BikriDb } from '@bikri/db';
import { getKv, getRuntimeKv, setKv, setRuntimeKv } from '../data/kv.ts';
import { ensureShopLogoBitmap } from '../data/logoBitmap.ts';
import { scheduleReportCacheWarm } from '../data/reportWarm.ts';
import { onLocalWrite } from '../data/write.ts';
import { deviceToken, OfflineError, SyncHttpError } from './client.ts';
import { uploadQueued } from './files.ts';
import { refreshMe } from './me.ts';
import { readOutboxCounts } from './outbox.ts';
import { pullAll } from './pull.ts';
import { pushAll } from './push.ts';
import { shareGraceActive } from './shareGrace.ts';
import { useSyncState } from './state.ts';
import { applyStatus, isReadOnly } from './status.ts';

export const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000] as const;
export const WRITE_DEBOUNCE_MS = 5_000;
/** An idle till backs off to 5 min; a hidden one always waits 5 min. */
export const IDLE_POLL_MAX_MS = 300_000;
const CLOCK_SKEW_LIMIT_MS = 5 * 60_000;

/**
 * Poll interval after `emptyPolls` consecutive pulls with no rows. Hidden tills use the
 * maximum; visible tills double from the server value up to 5 min. A local write,
 * visible/online transition or a pull with rows resets `emptyPolls` to 0.
 */
export function nextPollDelay(
  base: number,
  emptyPolls: number,
  hidden: boolean,
): number {
  if (hidden) return IDLE_POLL_MAX_MS;
  const doublings = Math.min(Math.max(emptyPolls, 0), 4);
  return Math.min(base * 2 ** doublings, IDLE_POLL_MAX_MS);
}

export function backoffDelay(failures: number): number {
  return (
    BACKOFF_MS[Math.min(Math.max(failures - 1, 0), BACKOFF_MS.length - 1)] ??
    300_000
  );
}

/** Spread poll retries across ±25% so tills do not stampede after an outage/midnight reset. */
export function jitterDelay(ms: number, random = Math.random): number {
  return Math.max(0, Math.round(ms * (0.75 + random() * 0.5)));
}

/**
 * Explicit server waits (`Retry-After`, quota reset, backoff) may only be lengthened:
 * waking 25% early defeats a rate-limit window or quota reset.
 */
export function retryJitterDelay(ms: number, random = Math.random): number {
  return Math.max(0, Math.round(ms * (1 + random() * 0.25)));
}

type RunKind = 'first' | 'full' | 'push' | 'pull';

/** `full` subsumes `push`/`pull`, `push` subsumes `pull`; `first` behaves like `full`. */
export function mergeRun(pending: RunKind | null, kind: RunKind): RunKind {
  if (pending === null) return kind;
  // A queued push and pull must both run; collapsing to `push` used to drop the pull.
  if (
    (pending === 'push' && kind === 'pull') ||
    (pending === 'pull' && kind === 'push')
  )
    return 'full';
  const rank = (value: RunKind): number =>
    value === 'first' || value === 'full' ? 2 : value === 'push' ? 1 : 0;
  return rank(kind) > rank(pending) ? kind : pending;
}

/** Tells the engine local data changed (repository writes call this). */
export function notifyLocalWrite(): void {
  current?.schedulePush();
}

/** Manual "Sync now" and day close. */
export function syncNow(): Promise<void> {
  // A manual sync must include every op queued before the call, even if an automatic
  // cycle is already running, and still probes the server when `navigator.onLine`
  // reports a false offline state (e.g. Windows NCSI).
  return current ? current.run('full', true, true) : Promise.resolve();
}

let current: SyncEngine | null = null;
onLocalWrite(() => notifyLocalWrite());

export class SyncEngine {
  readonly db: BikriDb;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  /** One coalesced follow-up for work requested while a cycle is in flight. */
  private queued: 'first' | 'full' | 'push' | 'pull' | null = null;
  private queuedProbeOffline = false;
  private queuedForce = false;
  private failures = 0;
  /** Consecutive pulls that returned no rows; drives the idle back-off. */
  private emptyPolls = 0;
  private stopped = false;
  /** Throttle `last_sync_at` IDB writes on empty idle polls (`M7`). */
  private lastSyncKvAt = 0;
  /** A cycle was skipped because the till was hidden; flush it when the till returns. */
  private deferredCycle = false;
  /** Hold only a queue rejected twice in the same read-only period. */
  private readOnlyRejection: { queue: string; held: boolean } | null = null;

  private async pendingQueueKey(): Promise<string> {
    const pending = () => this.db.outbox.where('status').equals('pending');
    const [first, last] = await Promise.all([
      pending().first(),
      pending().last(),
    ]);
    return [first?.op_id, last?.op_id].join(':');
  }
  private readonly onOnline = () => {
    this.emptyPolls = 0;
    void this.run('full');
  };
  private readonly onOffline = () => {
    useSyncState.getState().set({ lastOfflineAt: Date.now() });
  };
  private readonly onPageHide = () => {
    // Best effort: a phone browser may freeze the page after this event, but a last
    // push often still completes before the tab is discarded.
    if (!this.stopped) void this.run('push', true);
  };
  private readonly onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    this.emptyPolls = 0;
    // A Share hides the till while WhatsApp opens in another tab; requests started then
    // can sit suspended until their HTTP/3 connection idles out. Those cycles wait for
    // this flush. Ordinary background time (minimised window, locked screen) syncs.
    if (this.deferredCycle) {
      this.deferredCycle = false;
      // Forced: a cycle that was already in flight may have pushed before the write
      // that was deferred here, so its promise does not include the new ops.
      void this.run('full', true);
    } else {
      // A pull only would leave a lost/merged push unresolved until the next poll. If
      // anything is waiting, settle the outbox first and pull afterwards.
      void this.flushOnVisible().catch(() => undefined);
    }
  };

  private async flushOnVisible(): Promise<void> {
    const { pending, sending } = await readOutboxCounts(this.db);
    await this.run(pending + sending > 0 ? 'full' : 'pull');
  }

  /** Hidden by the Share sheet, where a fresh request may be suspended. */
  private shareHidden(): boolean {
    return document.visibilityState === 'hidden' && shareGraceActive();
  }

  constructor(db: BikriDb) {
    this.db = db;
  }

  static async start(db: BikriDb): Promise<SyncEngine | null> {
    if (!(await deviceToken(db))) return null;
    // Enrolment owns the very first download (SYNC-H4): a competing engine would push
    // and pull the same empty tenant while the enrol page is still downloading it.
    if (await getKv<boolean>(db, 'initial_sync_pending', false)) return null;
    // Warm the 90-day report summary cache when idle so the first Reports open on
    // upgraded tills is instant; a complete cache is just 90 tiny kv reads.
    scheduleReportCacheWarm(db);
    current?.stop();
    const engine = new SyncEngine(db);
    current = engine;
    window.addEventListener('online', engine.onOnline);
    window.addEventListener('offline', engine.onOffline);
    window.addEventListener('pagehide', engine.onPageHide);
    document.addEventListener('visibilitychange', engine.onVisible);
    void engine.run('first');
    return engine;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    window.removeEventListener('pagehide', this.onPageHide);
    document.removeEventListener('visibilitychange', this.onVisible);
    if (current === this) current = null;
  }

  schedulePush(): void {
    if (this.stopped) return;
    this.emptyPolls = 0;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    // Start the debounced push when the till is visible, or after the Share grace has
    // passed: only a request started right after Share may be suspended by Chromium.
    if (this.shareHidden()) {
      this.deferredCycle = true;
      return;
    }
    this.pushTimer = setTimeout(
      () => void this.run('push', true),
      WRITE_DEBOUNCE_MS,
    );
  }

  private async scheduleNext(delay?: number): Promise<void> {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const base =
      delay !== undefined
        ? delay
        : await getKv<number>(this.db, 'poll_after_ms', 60_000);
    const poll =
      delay ??
      nextPollDelay(
        base,
        this.emptyPolls,
        document.visibilityState === 'hidden',
      );
    const delayMs =
      delay !== undefined ? retryJitterDelay(poll) : jitterDelay(poll);
    this.timer = setTimeout(() => {
      if (this.shareHidden()) void this.scheduleNext();
      else void this.run('full');
    }, delayMs);
  }

  run(
    kind: 'first' | 'full' | 'push' | 'pull',
    _force = false,
    probeOffline = false,
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      // Coalesce into one follow-up instead of chaining a new run per request. A forced
      // sync (manual "Sync now" or a write-debounced push) must still run after the
      // cycle in flight, because that cycle may have passed its push already.
      this.queued = mergeRun(this.queued, kind);
      this.queuedProbeOffline = this.queuedProbeOffline || probeOffline;
      this.queuedForce = this.queuedForce || _force;
      return this.running;
    }
    return this.startLoop(kind, probeOffline, _force);
  }

  private startLoop(
    kind: 'first' | 'full' | 'push' | 'pull',
    probeOffline: boolean,
    force: boolean,
  ): Promise<void> {
    const loop = async (): Promise<void> => {
      let next: 'first' | 'full' | 'push' | 'pull' | null = kind;
      let nextProbeOffline = probeOffline;
      let nextForce = force;
      try {
        while (next !== null && !this.stopped) {
          await this.cycle(next, nextProbeOffline, nextForce);
          next = this.queued;
          nextProbeOffline = this.queuedProbeOffline;
          nextForce = this.queuedForce;
          this.queued = null;
          this.queuedProbeOffline = false;
          this.queuedForce = false;
        }
      } finally {
        this.running = null;
        this.queued = null;
        this.queuedProbeOffline = false;
        this.queuedForce = false;
      }
    };
    this.running = loop();
    return this.running;
  }

  private async cycle(
    kind: 'first' | 'full' | 'push' | 'pull',
    probeOffline = false,
    force = false,
  ): Promise<void> {
    const state = useSyncState.getState();
    if (this.stopped) return;
    // Opening a share window hides the till for a short grace; do not start requests
    // that Chromium may suspend until the HTTP/3 connection times out. Ordinary hidden
    // tabs keep syncing, and `onVisible` flushes a deferred cycle.
    if (this.shareHidden()) {
      this.deferredCycle = true;
      return;
    }
    // Manual "Sync now" (`probeOffline = true`) still probes the server even when the OS
    // reports `navigator.onLine === false` (e.g. Windows NCSI false offline state).
    if (!navigator.onLine && !probeOffline) {
      state.set({ phase: 'offline' });
      await this.scheduleNext();
      return;
    }
    if (state.phase === 'revoked' || state.phase === 'outdated') return;
    // Never push recovery ops before their restored snapshot is complete: their local
    // tables and caches are still empty/incomplete until the snapshot settles them.
    if (
      kind !== 'pull' &&
      (await getKv<boolean>(this.db, 'recovery_pending', false))
    )
      kind = 'pull';
    state.set({ phase: 'syncing', error: null });
    try {
      let serverTime: number | null = null;
      let pushedOps = 0;
      let uploaded = 0;
      let pulledRows = 0;
      let pushHasMore = false;
      let pullHasMore = false;
      if (kind === 'first') serverTime = (await refreshMe(this.db)).server_time;
      if (kind !== 'pull') {
        if (
          this.readOnlyRejection?.held &&
          !force &&
          kind !== 'first' &&
          this.readOnlyRejection.queue === (await this.pendingQueueKey())
        ) {
          // A changed queue (including restore recovery) gets a fresh attempt.
          if (kind === 'push') kind = 'pull';
        } else {
          try {
            const pushed = await pushAll(this.db);
            this.readOnlyRejection = null;
            pushedOps = pushed.sent;
            pushHasMore =
              pushed.hasMore && pushed.applied + pushed.rejected > 0;
            serverTime = pushed.serverTime ?? serverTime;
          } catch (error) {
            if (
              !(error instanceof SyncHttpError) ||
              error.code !== 'TENANT_READ_ONLY'
            )
              throw error;
            await applyStatus(this.db, {
              tenant_status: {
                status: 'read_only',
                since: (error.details.since as number | undefined) ?? null,
              },
            });
            // The first push-first 403 records read_only_seen_at on the server.
            // Retry once with that acknowledged cutoff before holding this queue.
            const queue = await this.pendingQueueKey();
            this.readOnlyRejection = {
              queue,
              held: this.readOnlyRejection?.queue === queue,
            };
            if (kind === 'push') kind = 'full';
          }
        }
      }
      if (kind !== 'push') {
        let received = 0;
        const pulled = await pullAll(
          this.db,
          (done, total) =>
            useSyncState
              .getState()
              .set({ phase: 'downloading', progress: { done, total } }),
          (count) => {
            received += count;
          },
          () => {
            this.queued = mergeRun(this.queued, 'push');
          },
        );
        pulledRows = received;
        pullHasMore = pulled.hasMore && received > 0;
        this.emptyPolls = received > 0 ? 0 : this.emptyPolls + 1;
        serverTime = pulled.serverTime ?? serverTime;
      }
      const readOnly = await isReadOnly(this.db);
      if (!readOnly) this.readOnlyRejection = null;
      else if (this.readOnlyRejection?.held === false)
        this.queued = mergeRun(this.queued, 'push');
      // Run media uploads after data push and pull so slow image transfers cannot
      // delay stock/delivery sync or fail the cycle before pullAll runs.
      if (kind !== 'pull' && !readOnly) {
        // A read-only shop rejects every upload with 403; the queue stays pending and
        // resumes once the shop is active again (13 §7.2). Transient transport errors
        // leave the remaining files pending without invalidating the completed data sync.
        try {
          uploaded = await uploadQueued(
            this.db,
            30,
            () => this.queued !== null,
          );
          if (
            uploaded > 0 &&
            (await this.db.file_queue
              .where('status')
              .equals('pending')
              .count()) > 0
          ) {
            this.queued = mergeRun(this.queued, 'push');
          }
        } catch (uploadError) {
          if (!(uploadError instanceof OfflineError)) throw uploadError;
        }
      }
      // Keep the local printer bitmap in step with a shop logo uploaded or removed
      // on another till (the PNG lives in R2; only `logo_key` syncs in the shop row).
      try {
        await ensureShopLogoBitmap(this.db);
      } catch {
        // A failed logo refresh must not fail the data sync.
      }
      this.failures = 0;
      const sync = await this.recordSyncTime(
        serverTime,
        kind === 'first' || pushedOps > 0 || uploaded > 0 || pulledRows > 0,
      );
      useSyncState.getState().set({
        phase: 'idle',
        progress: null,
        quotaUntil: null,
        ...sync,
      });
      // Large backlogs stay bounded per cycle; queue the next chunk immediately
      // instead of making the till wait a full 60–300 s poll interval.
      if (pushHasMore)
        this.queued = mergeRun(this.queued, kind === 'push' ? 'push' : 'full');
      if (pullHasMore) this.queued = mergeRun(this.queued, 'pull');
      // A write-debounced push must not restart the poll timer: a till that sells
      // more often than the poll interval would otherwise push forever and never
      // pull the other tills' sales, refunds and stock (D-231).
      if (kind !== 'push') await this.scheduleNext();
    } catch (error) {
      await this.handle(error);
    }
  }

  /** Stores "last synced" and the learned clock skew shared by every cycle path. */
  private async recordSyncTime(
    serverTime: number | null,
    persistNow: boolean,
  ): Promise<{ lastSyncAt: number; clockSkewMs: number }> {
    const now = Date.now();
    if (
      persistNow ||
      this.lastSyncKvAt === 0 ||
      now - this.lastSyncKvAt >= IDLE_POLL_MAX_MS
    ) {
      await setRuntimeKv(this.db, 'last_sync_at', now);
      this.lastSyncKvAt = now;
    }
    if (serverTime !== null) {
      const skew = now - serverTime;
      const prev = await getRuntimeKv<number>(this.db, 'clock_skew_ms', 0);
      if (
        Math.abs(skew - prev) > 60_000 ||
        (prev !== 0 && Math.abs(skew) < 60_000)
      )
        await setRuntimeKv(
          this.db,
          'clock_skew_ms',
          Math.abs(skew) < 60_000 ? 0 : skew,
        );
    }
    return {
      lastSyncAt: now,
      clockSkewMs: serverTime === null ? 0 : now - serverTime,
    };
  }

  private async handle(error: unknown): Promise<void> {
    const set = useSyncState.getState().set;
    if (error instanceof OfflineError) {
      set({ phase: 'offline', progress: null });
      this.failures += 1;
      await this.scheduleNext(backoffDelay(this.failures));
      return;
    }
    if (error instanceof SyncHttpError) {
      if (error.code === 'DEVICE_REVOKED' || error.code === 'UNAUTHENTICATED') {
        await setKv(this.db, 'revoked', { at: Date.now(), code: error.code });
        set({ phase: 'revoked', error: error.code, progress: null });
        this.stop();
        return;
      }
      if (error.code === 'SCHEMA_OUTDATED') {
        set({ phase: 'outdated', error: error.code, progress: null });
        return;
      }
      if (error.code === 'TENANT_READ_ONLY') {
        // Push catches this inside `cycle` so pull errors still flow through `handle`.
        // Keep this fallback for any other request path: record status and retry later.
        await applyStatus(this.db, {
          tenant_status: {
            status: 'read_only',
            since: (error.details.since as number | undefined) ?? null,
          },
        });
        set({ phase: 'idle', progress: null });
        await this.scheduleNext();
        return;
      }
      if (error.code === 'TENANT_SUSPENDED') {
        set({ phase: 'suspended', error: error.code, progress: null });
        await this.scheduleNext(300_000);
        return;
      }
      // D1_LIMIT: the whole account is out of daily rows; same wait as a shop quota (04 §3).
      if (error.code === 'TENANT_QUOTA' || error.code === 'D1_LIMIT') {
        const wait = (error.retryAfter ?? 3600) * 1000;
        set({ phase: 'quota', quotaUntil: Date.now() + wait, progress: null });
        await this.scheduleNext(Math.min(wait, 3_600_000));
        return;
      }
    }
    this.failures += 1;
    set({
      phase: 'error',
      error: error instanceof Error ? error.message : String(error),
      progress: null,
    });
    const retryAfter =
      error instanceof SyncHttpError && error.retryAfter !== null
        ? Math.min(error.retryAfter * 1000, 3_600_000)
        : null;
    await this.scheduleNext(retryAfter ?? backoffDelay(this.failures));
  }
}

export const CLOCK_SKEW_WARNING_MS = CLOCK_SKEW_LIMIT_MS;
