/**
 * @fileoverview Shared Art Institute HTTP transport, response cache and request budget.
 * @module services/aic/aic-client
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import {
  forbidden,
  internalError,
  McpError,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  isRecord,
  logger,
  type Pacer,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { API_BASE_URL, inlineText } from './aic-text.js';
import { ResponseCache } from './response-cache.js';
import { type IntIdListing, IntIdListingSchema } from './types.js';

/** Bodies past this are abandoned mid-stream; the largest observed is about 1.58 MB. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Per-attempt network budget, clipped to what remains of the total deadline. */
const ATTEMPT_TIMEOUT_MS = 10_000;
/** The longest query string, without the `?`, the API's edge firewall lets a GET carry. */
const MAX_GET_QUERY_BYTES = 2048;
/** The first body size the museum refuses, measured in UTF-8 bytes. */
export const POST_BODY_LIMIT = 8192;
/**
 * Constant Elasticsearch shard-routing preference sent on every search so pages
 * of one query stay on the same shard copies. Omits any leading `_`, which
 * Elasticsearch reserves for built-in routing directives.
 */
export const SEARCH_PREFERENCE = 'aic';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Cache lifetimes for each upstream route family. */
export const TTL_MS = {
  record: 6 * HOUR_MS,
  search: 15 * MINUTE_MS,
  vocabulary: 24 * HOUR_MS,
} as const;

/** The API's own 403 `error` strings for a page past the anonymous search window. */
const WINDOW_ERRORS = new Set(['Invalid limit', 'Invalid number of results']);

/** Fetch-compatible function the service sends requests through. */
export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/** Connection settings and injectable request dependencies. */
export interface AicServiceOptions {
  /** Contact named in the `AIC-User-Agent` header (an email or URL). */
  contact: string;
  /** Request function; tests inject a fake. Defaults to the global `fetch`. */
  fetch?: FetchFn;
  /** Clock for cache expiry; tests inject a fake. Defaults to `Date.now`. */
  now?: () => number;
  /** Outbound pacer; tests inject an unlimited one. Built from `requestsPerMinute` when absent. */
  pacer?: Pacer;
  /** Pacer budget when no `pacer` is supplied. Default 50. */
  requestsPerMinute?: number;
  retry?: { baseDelayMs?: number; deadlineMs?: number; maxRetries?: number };
  /** Server version named in the `AIC-User-Agent` header. */
  version: string;
}

interface FetchedBody<T> {
  /** The body as its schema parsed it. */
  body: T;
  bytes: number;
  text: string;
}

/** The schema a request's 2xx body must match, and the path the process log names when it does not. */
interface ExpectedBody<T> {
  path: string;
  schema: z.ZodType<T>;
}

/** How long one request may take, how long any attempt of it may queue, and whether it yields to required calls. */
export interface TimeLimits {
  deadlineMs: number;
  maxWaitMs: number;
  priority?: 'primary' | 'secondary';
}

/** One secondary attempt waiting outside the pacer so required primary calls can overtake it. */
interface SecondaryWaiter {
  readonly deadline: number;
  onAbort?: (() => void) | undefined;
  readonly reject: (reason: unknown) => void;
  shedTimer?: ReturnType<typeof setTimeout> | undefined;
  readonly signal: AbortSignal;
  readonly start: (remainingMs: number) => void;
}

/** A request every concurrent caller of one URL shares until it settles. */
interface InFlight {
  /** Aborted when the last caller waiting on the request leaves. */
  readonly controller: AbortController;
  /** When the request's own deadline passes, in epoch milliseconds. */
  readonly deadlineAt: number;
  readonly href: string;
  readonly path: string;
  /** The body once it is cached and this entry removed, or the classified failure. */
  readonly settled: Promise<FetchedBody<unknown>>;
  waiters: number;
}

/** All museum endpoints share the same pacer, deadlines and in-flight requests. */
export class AicClient {
  readonly #cache: ResponseCache;
  #cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;
  #draining = false;
  readonly #fetch: FetchFn;
  /** Requests in flight by cache key, so a concurrent caller joins one rather than sending its own. */
  readonly #inFlight = new Map<string, InFlight>();
  readonly #pacer: Pacer;
  readonly #pacerWaiting = { primary: 0, secondary: 0 };
  readonly #retry: { baseDelayMs: number; deadlineMs: number; maxRetries: number };
  readonly #secondaryQueue: SecondaryWaiter[] = [];
  readonly #userAgent: string;

  constructor(options: AicServiceOptions) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#pacer = options.pacer ?? buildPacer(options.requestsPerMinute ?? 50);
    this.#retry = {
      baseDelayMs: options.retry?.baseDelayMs ?? 1_500,
      deadlineMs: options.retry?.deadlineMs ?? 20_000,
      maxRetries: options.retry?.maxRetries ?? 2,
    };
    this.#cache = new ResponseCache({
      maxEntries: 500,
      maxTotalBytes: 64 * 1024 * 1024,
      maxEntryBytes: 2 * 1024 * 1024,
      now: options.now ?? Date.now,
    });
    this.#userAgent = `art-institute-chicago-mcp-server/${options.version} (${options.contact})`;
  }

  /** Release the pacer's timer and reject queued callers. */
  dispose(): void {
    this.#disposed = true;
    this.#clearCooldownTimer();
    for (const waiter of this.#secondaryQueue.splice(0)) {
      this.#detachSecondaryWaiter(waiter);
      waiter.reject(requestCancelled('The aic pacer has been disposed.'));
    }
    this.#pacer.dispose();
  }

  /**
   * `GET <path>?params=<minified JSON>`, the API's documented production query
   * form. The edge firewall refuses a GET whose query string passes 2,048 bytes,
   * so a longer search uses POST with the same parameters. Every string
   * value is composed to NFC: the index
   * stores text precomposed and its analysis composes nothing, so decomposed
   * text matches nothing, and text already in NFC is sent unchanged.
   */
  search<T>(
    path: string,
    body: Record<string, unknown>,
    schema: z.ZodType<T>,
    ttlMs: number,
    ctx: Context,
    limits: Partial<TimeLimits> = {},
  ): Promise<T> {
    const requestBody: Record<string, unknown> = {
      ...body,
      preference: body.preference ?? SEARCH_PREFERENCE,
    };
    const json = searchJson(requestBody);
    const params = { params: json };
    if (encodeQuery(params).length <= MAX_GET_QUERY_BYTES) {
      return this.request(path, params, schema, ttlMs, ctx, limits);
    }
    const post = { url: `${API_BASE_URL}${path}`, body: json };
    /**
     * The API merges top-level URL parameters with the JSON body. Keep the query
     * intact and move the projection, page, facets, and shard preference together
     * when a wide artwork search fills the body. The full GET URL still keys the cache.
     */
    if (path === '/artworks/search' && Buffer.byteLength(json) >= POST_BODY_LIMIT) {
      const { query, q, ...options } = requestBody;
      const search = new URLSearchParams({ params: searchJson(options) }).toString();
      if (search.length <= MAX_GET_QUERY_BYTES) {
        post.url += `?${search}`;
        post.body = searchJson({ query, q });
      }
    }
    return this.request(path, params, schema, ttlMs, ctx, { ...limits, post });
  }

  /**
   * `GET <path>?ids=<csv>&fields=<fields>`, the listing-by-ids routes. The API
   * drops unknown ids and ignores request order, so `found` comes back in `ids`
   * order with the misses listed. Ids whose query fits the firewall's GET limit
   * go out as that one request; longer lists go out as consecutive chunks that
   * each fit, one after another, sharing the deadline one request gets. A failed
   * chunk fails the call. The first chunk's envelope carries the license text
   * and IIIF base, which every chunk shares.
   */
  async getByIds(
    path: string,
    ids: readonly number[],
    fields: string,
    ctx: Context,
    limits: Partial<TimeLimits> = {},
  ): Promise<{ envelope: IntIdListing; found: IntIdListing['data']; missing_ids: number[] }> {
    const startedAt = Date.now();
    const budgetMs = limits.deadlineMs ?? this.#retry.deadlineMs;
    const [first, ...rest] = idChunks(ids, fields);
    const envelope = await this.request(
      path,
      { ids: first.join(','), fields },
      IntIdListingSchema,
      TTL_MS.record,
      ctx,
      limits,
    );
    const byId = new Map(envelope.data.map((raw) => [raw.id, raw]));
    for (const chunk of rest) {
      const deadlineMs = Math.max(0, budgetMs - (Date.now() - startedAt));
      const next = await this.request(
        path,
        { ids: chunk.join(','), fields },
        IntIdListingSchema,
        TTL_MS.record,
        ctx,
        { ...limits, deadlineMs },
      );
      for (const raw of next.data) byId.set(raw.id, raw);
    }
    const found: IntIdListing['data'] = [];
    const missingIds: number[] = [];
    for (const id of ids) {
      const raw = byId.get(id);
      if (raw) found.push(raw);
      else missingIds.push(id);
    }
    return { envelope, found, missing_ids: missingIds };
  }

  /**
   * `GET <path>?<params>`, cached under that URL whichever way it is sent. A
   * search passes `post`, the URL and JSON to send when the GET query
   * string would be too long; a later chunk of an ids listing passes
   * `deadlineMs`, what remains of the deadline its first chunk started; a load of
   * linked records passes `maxWaitMs`. Each attempt's body is parsed with
   * `schema`, and only a body that matches it is cached. Every URL has one
   * reader and so one schema, so a cache hit is read back without parsing again.
   *
   * Concurrent callers of one URL share one request: the first starts it under
   * its own limits, and a caller that arrives while it is in flight waits on it
   * (`#wait`) instead of sending another. A joined caller, like a cache hit,
   * reads its own copy of the body back without parsing it again.
   */
  async request<T>(
    path: string,
    params: Record<string, string>,
    schema: z.ZodType<T>,
    ttlMs: number,
    ctx: Context,
    {
      deadlineMs = this.#retry.deadlineMs,
      maxWaitMs = deadlineMs,
      priority = 'primary',
      post,
    }: Partial<TimeLimits> & { post?: { url: string; body: string } } = {},
  ): Promise<T> {
    const query = encodeQuery(params);
    const href = `${API_BASE_URL}${path}${query ? `?${query}` : ''}`;

    const cached = this.#cache.get(href);
    if (cached !== undefined) {
      // Process log, not ctx.log: the client would learn another caller made this request.
      logger.debug('Art Institute API cache hit', withExtra(ctx, { path }));
      // `schema` accepted this text before it was cached, and schemas carry no transforms.
      return JSON.parse(cached) as T;
    }

    ctx.signal.throwIfAborted();
    const inFlight = this.#inFlight.get(href);
    if (inFlight) {
      // Process log only, as for a cache hit.
      logger.debug('Art Institute API request joined', withExtra(ctx, { path }));
      const fetched = await this.#wait(inFlight, inFlight.settled, deadlineMs, ctx.signal);
      // A copy, as a cache hit is, so what one caller does to its result reaches no other.
      return JSON.parse(fetched.text) as T;
    }

    const headers = { Accept: 'application/json', 'AIC-User-Agent': this.#userAgent };
    const limits: TimeLimits = { deadlineMs, maxWaitMs, priority };
    const controller = new AbortController();
    // Read before the retry loop arms its clock, so it never falls after the request's real deadline.
    const deadlineAt = Date.now() + deadlineMs;
    const fetching =
      post === undefined
        ? this.#fetchResilient(href, { headers }, path, schema, limits, controller.signal, ctx)
        : this.#fetchResilient(
            post.url,
            {
              method: 'POST',
              body: post.body,
              headers: { ...headers, 'Content-Type': 'application/json' },
            },
            path,
            schema,
            limits,
            controller.signal,
            ctx,
          );
    const settled = fetching.then(
      (fetched) => {
        // One synchronous step, so a caller finds either the entry or the cached body.
        this.#release(entry);
        this.#cache.set(href, fetched.text, fetched.bytes, ttlMs);
        return fetched;
      },
      (error: unknown) => {
        // Never cached: the next caller sends the request again.
        this.#release(entry);
        throw error;
      },
    );
    const entry: InFlight = { controller, deadlineAt, href, path, settled, waiters: 0 };
    this.#inFlight.set(href, entry);
    return (await this.#wait(entry, settled, deadlineMs, ctx.signal)).body;
  }

  /**
   * One caller's wait on a shared request. It settles with the request, or ends
   * early for this caller alone: with its own `signal.reason` when cancelled, or
   * with a `Timeout` when its own deadline passes first, which only a joiner whose
   * deadline ends before the request's can meet (a later chunk of an ids listing).
   * A joiner takes no pacer slot, so a linked load's `maxWaitMs` does not bound it.
   * The last caller to leave removes the entry, then aborts the request, which
   * leaves the pacer's queue or stops its fetch.
   */
  #wait<B>(
    entry: InFlight,
    settled: Promise<B>,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<B> {
    const { promise, resolve, reject } = Promise.withResolvers<B>();
    const joinedAt = Date.now();
    const done = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      done.abort();
      clearTimeout(timer);
    };
    const leave = (reason: unknown) => {
      stop();
      reject(reason);
      entry.waiters -= 1;
      if (entry.waiters > 0) return;
      // Removed first, so no caller joins a request that is being aborted.
      this.#release(entry);
      entry.controller.abort(reason);
    };
    entry.waiters += 1;
    signal.addEventListener('abort', () => leave(signal.reason), {
      once: true,
      signal: done.signal,
    });
    if (joinedAt + deadlineMs < entry.deadlineAt) {
      timer = setTimeout(
        () =>
          leave(
            timeout(`AicService ${entry.path} exceeded its ${deadlineMs}ms retry deadline.`, {
              reason: 'retry_deadline_exceeded',
              deadlineMs,
              elapsedMs: Date.now() - joinedAt,
            }),
          ),
        deadlineMs,
      );
    }
    settled.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error);
      },
    );
    // The first attempt can start, and the signal abort, before the listener above existed.
    if (signal.aborted) leave(signal.reason);
    return promise;
  }

  /** Forgets `entry` unless a later request for its URL has already replaced it. */
  #release(entry: InFlight): void {
    if (this.#inFlight.get(entry.href) === entry) this.#inFlight.delete(entry.href);
  }

  /**
   * Retry outside, pacer inside: every attempt is re-paced and its queue time is
   * charged to the deadline. A pacer shed (the attempt could not start within
   * `maxWaitMs` or what remains of the deadline) is not retried and leaves as
   * `rate_limited` so the calling tool's recovery applies. The loop runs on
   * `signal`, the shared request's own, so no one caller's cancellation stops it;
   * `ctx` is the starting caller's, which its retry and schema log lines name.
   */
  async #fetchResilient<T>(
    target: string,
    init: RequestInit,
    path: string,
    schema: z.ZodType<T>,
    { deadlineMs, maxWaitMs, priority = 'primary' }: TimeLimits,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<FetchedBody<T>> {
    try {
      return await withRetry(
        (attempt) =>
          this.#pace(
            (pacerSignal) =>
              this.#attempt(target, init, { path, schema }, pacerSignal, attempt.remainingMs, ctx),
            attempt.signal,
            Math.min(maxWaitMs, attempt.remainingMs),
            priority,
          ),
        {
          operation: `AicService ${path}`,
          context: ctx,
          signal,
          maxRetries: this.#retry.maxRetries,
          baseDelayMs: this.#retry.baseDelayMs,
          maxDelayMs: 15_000,
          deadlineMs,
        },
      );
    } catch (error) {
      if (error instanceof McpError && error.data?.reason === 'pacer_shed') {
        const retryAfter = error.data.retryAfter;
        throw rateLimited(
          'Requests to the Art Institute API are queued behind its rate limit, and this call could not start within its time budget.',
          { reason: 'rate_limited', ...(retryAfter !== undefined ? { retryAfter } : {}) },
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Priority gate in front of `#pacer`: primary calls always enter directly,
   * while secondary calls enter directly only when the pacer is open (no waiting
   * primary, no secondary parked in `#pacer`, no active cooldown). Open burst
   * slots dispatch synchronously so concurrent secondary loads still run in
   * parallel; under contention at most one secondary parks in `#pacer` and the
   * rest wait in `#secondaryQueue` so arriving primaries overtake them.
   */
  #pace<T>(
    task: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    maxWaitMs: number,
    priority: 'primary' | 'secondary',
  ): Promise<T> {
    if (priority !== 'secondary') {
      return this.#runInPacer('primary', task, signal, maxWaitMs);
    }
    if (this.#disposed) {
      return Promise.reject(requestCancelled('The aic pacer has been disposed.'));
    }
    if (signal.aborted) return Promise.reject(signal.reason);

    const cooldownMs = this.#pacer.cooldown.remainingMs;
    if (cooldownMs > maxWaitMs) {
      return Promise.reject(secondaryShed('wait_projected', cooldownMs));
    }
    if (
      this.#pacerWaiting.primary === 0 &&
      this.#pacerWaiting.secondary === 0 &&
      this.#secondaryQueue.length === 0 &&
      cooldownMs === 0
    ) {
      return this.#runInPacer('secondary', task, signal, maxWaitMs);
    }
    if (maxWaitMs <= 0) {
      return Promise.reject(secondaryShed('wait_projected', cooldownMs));
    }

    return new Promise<T>((resolve, reject) => {
      const waiter: SecondaryWaiter = {
        deadline: Date.now() + maxWaitMs,
        reject,
        signal,
        start: (remainingMs) => {
          this.#runInPacer('secondary', task, signal, remainingMs).then(resolve, reject);
        },
      };
      waiter.shedTimer = setTimeout(() => {
        waiter.shedTimer = undefined;
        this.#drainSecondaryQueue();
        if (!this.#removeSecondaryWaiter(waiter)) return;
        const cooldownMs = this.#pacer.cooldown.remainingMs;
        if (cooldownMs > 0) {
          reject(secondaryShed('wait_elapsed', cooldownMs));
          return;
        }
        // A pacer dispatch timer due this exact instant may not have fired yet:
        // attempt a zero-wait admission so pacer.run() pumps due slots before shedding.
        this.#runInPacer('secondary', task, signal, 0).then(resolve, reject);
      }, maxWaitMs);
      waiter.shedTimer.unref?.();
      waiter.onAbort = () => {
        if (!this.#removeSecondaryWaiter(waiter)) return;
        reject(signal.reason);
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.#secondaryQueue.push(waiter);
      this.#scheduleCooldownWake();
    });
  }

  #runInPacer<T>(
    lane: 'primary' | 'secondary',
    task: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    maxWaitMs: number,
  ): Promise<T> {
    let waiting = true;
    this.#pacerWaiting[lane] += 1;
    const release = () => {
      if (!waiting) return;
      waiting = false;
      this.#pacerWaiting[lane] -= 1;
      this.#drainSecondaryQueue();
    };
    const running = this.#pacer.run(
      (pacerSignal) => {
        try {
          return task(pacerSignal);
        } finally {
          release();
        }
      },
      { signal, maxWaitMs },
    );
    return running.finally(() => {
      release();
      this.#pruneSecondaryQueue();
    });
  }

  #clearCooldownTimer(): void {
    if (this.#cooldownTimer !== undefined) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
  }

  #detachSecondaryWaiter(waiter: SecondaryWaiter): void {
    if (waiter.shedTimer !== undefined) {
      clearTimeout(waiter.shedTimer);
      waiter.shedTimer = undefined;
    }
    if (waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = undefined;
    }
  }

  #removeSecondaryWaiter(waiter: SecondaryWaiter): boolean {
    const index = this.#secondaryQueue.indexOf(waiter);
    if (index === -1) return false;
    this.#secondaryQueue.splice(index, 1);
    this.#detachSecondaryWaiter(waiter);
    if (this.#secondaryQueue.length === 0) this.#clearCooldownTimer();
    return true;
  }

  #pruneSecondaryQueue(): void {
    if (this.#secondaryQueue.length === 0) return;
    const cooldownMs = this.#pacer.cooldown.remainingMs;
    if (cooldownMs === 0) return;
    const now = Date.now();
    const late: SecondaryWaiter[] = [];
    for (const waiter of this.#secondaryQueue) {
      if (cooldownMs > waiter.deadline - now) late.push(waiter);
    }
    for (const waiter of late) {
      if (this.#removeSecondaryWaiter(waiter)) {
        waiter.reject(secondaryShed('wait_projected', cooldownMs));
      }
    }
    this.#scheduleCooldownWake();
  }

  #scheduleCooldownWake(): void {
    if (this.#disposed || this.#secondaryQueue.length === 0) {
      this.#clearCooldownTimer();
      return;
    }
    if (this.#pacerWaiting.primary > 0 || this.#pacerWaiting.secondary > 0) return;
    const cooldownMs = this.#pacer.cooldown.remainingMs;
    if (cooldownMs <= 0) return;
    this.#clearCooldownTimer();
    this.#cooldownTimer = setTimeout(() => {
      this.#cooldownTimer = undefined;
      this.#drainSecondaryQueue();
    }, cooldownMs);
    this.#cooldownTimer.unref?.();
  }

  #drainSecondaryQueue(): void {
    if (this.#draining || this.#disposed) return;
    this.#draining = true;
    try {
      this.#pruneSecondaryQueue();
      while (
        this.#secondaryQueue.length > 0 &&
        this.#pacerWaiting.primary === 0 &&
        this.#pacerWaiting.secondary === 0 &&
        this.#pacer.cooldown.remainingMs === 0
      ) {
        const waiter = this.#secondaryQueue.shift();
        if (!waiter) break;
        this.#detachSecondaryWaiter(waiter);
        const remainingMs = Math.max(0, waiter.deadline - Date.now());
        waiter.start(remainingMs);
      }
      this.#scheduleCooldownWake();
    } finally {
      this.#draining = false;
    }
  }

  /** One paced attempt: fetch, read the body under the byte ceiling, classify. */
  async #attempt<T>(
    target: string,
    init: RequestInit,
    expected: ExpectedBody<T>,
    signal: AbortSignal,
    remainingMs: number,
    ctx: Context,
  ): Promise<FetchedBody<T>> {
    const timeoutMs = Math.max(0, Math.min(ATTEMPT_TIMEOUT_MS, remainingMs));
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), timeoutMs);
    try {
      const response = await this.#fetch(target, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.any([signal, timer.signal]),
      });
      const read = await readBounded(response, MAX_BODY_BYTES);
      return classify(response, read, expected, ctx);
    } catch (error) {
      if (error instanceof McpError) throw error;
      // Caller cancellation or the retry deadline: withRetry owns that classification.
      if (signal.aborted) throw error;
      if (timer.signal.aborted) {
        throw timeout(`The Art Institute API did not respond within ${timeoutMs} ms.`, {
          timeoutMs,
        });
      }
      throw serviceUnavailable(
        `Could not reach the Art Institute API: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { cause: error },
      );
    } finally {
      clearTimeout(handle);
    }
  }
}

// --- Request helpers -----------------------------------------------------------

function secondaryShed(shedKind: 'wait_elapsed' | 'wait_projected', cooldownMs: number): McpError {
  const retryAfter = cooldownMs > 0 ? Math.ceil(cooldownMs / 1000) : undefined;
  return rateLimited(
    shedKind === 'wait_elapsed'
      ? "The caller's wait budget ran out before the next aic request slot opened."
      : "No aic request slot available within the caller's wait budget.",
    {
      reason: 'pacer_shed',
      shedKind,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    },
  );
}

/** The index stores composed text and does not compose search input. */
export function searchJson(body: Record<string, unknown>): string {
  return JSON.stringify(body, (_key, value: unknown) =>
    typeof value === 'string' ? value.normalize('NFC') : value,
  );
}

/** Keep field-list commas literal so a wider projection need not split an id batch. */
function encodeQuery({ fields, ...params }: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  if (fields === undefined) return query;
  const projection = new URLSearchParams({ fields }).toString().replaceAll('%2C', ',');
  return query ? `${query}&${projection}` : projection;
}

/**
 * `ids` as consecutive chunks whose `ids=<csv>&fields=<fields>` query each fits
 * the firewall's GET limit: one chunk when the whole list fits, otherwise each
 * filled as far as it fits. Even the full field list leaves room for one id.
 */
function idChunks(ids: readonly number[], fields: string): [number[], ...number[][]] {
  const fits = (chunk: readonly number[]) =>
    encodeQuery({ ids: chunk.join(','), fields }).length <= MAX_GET_QUERY_BYTES;
  if (fits(ids)) return [[...ids]];
  let chunk: number[] = [];
  const chunks: [number[], ...number[][]] = [chunk];
  for (const id of ids) {
    if (chunk.length > 0 && !fits([...chunk, id])) {
      chunk = [];
      chunks.push(chunk);
    }
    chunk.push(id);
  }
  return chunks;
}

/** One artwork listing plus sounds, sections, texts and alternate image widths. */
const BURST_STARTS = 5;

function buildPacer(requestsPerMinute: number): Pacer {
  const limits = [{ requests: requestsPerMinute, perMs: MINUTE_MS }];
  if (requestsPerMinute > BURST_STARTS) {
    limits.push({
      requests: BURST_STARTS,
      perMs: Math.ceil((MINUTE_MS * BURST_STARTS) / requestsPerMinute),
    });
  }
  return createPacer({
    name: 'aic',
    limits,
    cooldown: { baseMs: 10_000, maxMs: 60_000 },
  });
}

/** The body as text, or `undefined` when it passed `maxBytes` (the stream is cancelled). */
async function readBounded(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: number; text: string } | undefined> {
  if (!response.body) return { bytes: 0, text: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { bytes, text };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

/** The API's own error body: `{ status: number, error: string, detail?: string }`. */
function isApiErrorBody(body: unknown): body is { error: string; status: number } {
  return isRecord(body) && typeof body.status === 'number' && typeof body.error === 'string';
}

/** The API's error as raw text: bounded and normalized; the framework owns Markdown escaping. */
function quotedApiError(error: string): string {
  return inlineText(error.length > 100 ? `${error.slice(0, 100).toWellFormed()}…` : error);
}

function retryAfterOf(response: Response): { retryAfter?: number | string } {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return {};
  return { retryAfter: /^\d+$/.test(header) ? Number(header) : header };
}

/**
 * Classifies a response by status and body, never by `content-type` (the search
 * backend's 400 is plain text served as `application/json`). A 2xx body must
 * match the reader's schema; one that does not is unreadable, like non-JSON,
 * so the retry loop tries again and nothing is cached.
 */
function classify<T>(
  response: Response,
  read: { bytes: number; text: string } | undefined,
  { path, schema }: ExpectedBody<T>,
  ctx: Context,
): FetchedBody<T> {
  const { status } = response;
  // The API's routes never redirect, so one is not followed and not retried; Location stays off the wire.
  if (status >= 300 && status < 400) {
    throw serviceUnavailable(
      `The Art Institute API answered with a redirect (HTTP ${status}), which this server does not follow.`,
      { retryable: false, status },
    );
  }
  if (read === undefined) {
    throw serviceUnavailable(
      `The Art Institute API sent an unreadable response (HTTP ${status}, larger than ${MAX_BODY_BYTES} bytes).`,
      { status },
    );
  }
  const body = parseJson(read.text);

  if (status >= 200 && status < 300) {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      // Which upstream fields failed is for operators: the caller's message stays fixed.
      logger.debug(
        'Art Institute API response did not match its schema',
        withExtra(ctx, {
          path,
          status,
          issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        }),
      );
      throw serviceUnavailable(
        `The Art Institute API sent an unreadable response (HTTP ${status}, not the expected JSON envelope).`,
        { status },
      );
    }
    return { body: parsed.data, bytes: read.bytes, text: read.text };
  }

  if (status === 429) {
    throw rateLimited('The Art Institute API is rate limiting this server (HTTP 429).', {
      reason: 'rate_limited',
      status,
      ...retryAfterOf(response),
    });
  }

  if (status === 403) {
    // The edge firewall's block page, never the API: not throttling, so no retry and no cooldown.
    if (!isApiErrorBody(body)) {
      throw forbidden(
        "The Art Institute API's firewall blocked the request (HTTP 403 without the API error body).",
        { reason: 'request_blocked', retryable: false, status },
      );
    }
    if (WINDOW_ERRORS.has(body.error)) {
      throw validationError(
        `The Art Institute API refused the page ("${body.error}"): only the first 1,000 matches of a search are reachable.`,
        { reason: 'page_beyond_window', retryable: false },
      );
    }
    throw internalError(
      `The Art Institute API rejected the request this server built (HTTP 403, "${quotedApiError(body.error)}").`,
      { reason: 'upstream_rejected_query', retryable: false, status },
    );
  }

  if (status >= 500) {
    throw serviceUnavailable(`The Art Institute API returned HTTP ${status}.`, { status });
  }

  // 400 from the search backend names internal index names: process log only, since ctx.log reaches the client.
  logger.debug(
    'Art Institute API rejected a request',
    withExtra(ctx, { status, body: read.text.slice(0, 2_000) }),
  );
  throw internalError(
    `The Art Institute API rejected the request this server built (HTTP ${status}).`,
    {
      reason: 'upstream_rejected_query',
      retryable: false,
      status,
    },
  );
}
