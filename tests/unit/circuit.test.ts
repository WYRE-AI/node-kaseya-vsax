import { describe, expect, it, vi } from 'vitest';
import {
  KaseyaVsaxAuthCircuitOpenError,
  KaseyaVsaxAuthenticationError,
  KaseyaVsaxConfigError,
  KaseyaVsaxError,
  KaseyaVsaxForbiddenError,
  KaseyaVsaxNetworkError,
  KaseyaVsaxTimeoutError,
  type KaseyaVsaxClient,
  type KaseyaVsaxConfig,
} from '../../src/index.js';
import { createAuthCircuitStore, type AuthCircuitState, type AuthCircuitStore } from '../../src/index.js';
import { createHash } from 'node:crypto';
import { BASE, assertClean, makeClient, newFetch, ok, res, TOKEN_ID, TOKEN_SECRET, type FetchMock } from '../helpers.js';

describe('auth circuit breaker', () => {
  const key = (): string => 'acme.vsax.net:' + createHash('sha256').update(TOKEN_ID).digest('hex');

  it('trips after 2 consecutive 401s and blocks further calls without fetching', async () => {
    const f = newFetch().mockImplementation(() => Promise.resolve(res(401, { Message: 'bad token' })));
    const { client, sleep } = makeClient(f);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(false);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 5; i++) {
      await expect(client.devices.get('x')).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
    }
    expect(f).toHaveBeenCalledTimes(2); // no new fetches
    expect(sleep).not.toHaveBeenCalled(); // 401 never retried
  });

  it('403 never trips the circuit, is never retried, and later calls still hit fetch', async () => {
    const f = newFetch().mockImplementation(() => Promise.resolve(res(403, { Message: 'no access' })));
    const { client, sleep } = makeClient(f);
    await expect(client.devices.get('a')).rejects.toBeInstanceOf(KaseyaVsaxForbiddenError);
    await expect(client.sites.get(5)).rejects.toBeInstanceOf(KaseyaVsaxForbiddenError);
    expect(client.authCircuitOpen).toBe(false);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxForbiddenError);
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('403 does not count toward the 401 threshold', async () => {
    const f = newFetch().mockResolvedValueOnce(res(401)).mockResolvedValueOnce(res(403)).mockResolvedValueOnce(res(401));
    const { client } = makeClient(f);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxForbiddenError);
    expect(client.authCircuitOpen).toBe(false);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(true);
  });

  it('a success resets the counter', async () => {
    const f = newFetch()
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(res(401))
      .mockResolvedValueOnce(ok([]));
    const { client } = makeClient(f);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    await client.devices.list();
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    await client.devices.list();
    expect(client.authCircuitOpen).toBe(false);
    expect(f).toHaveBeenCalledTimes(4);
  });

  it('a delayed 2xx body cannot clear a 401 received after the 2xx status', async () => {
    let started!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const response = ok([]);
    const read = response.text.bind(response);
    vi.spyOn(response, 'text').mockImplementation(async () => {
      started();
      await pending;
      return read();
    });
    const f = newFetch().mockResolvedValueOnce(response).mockResolvedValueOnce(res(401)).mockResolvedValueOnce(res(401));
    const { client } = makeClient(f, { authFailureThreshold: 2 });

    const first = client.devices.list();
    await reading;
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(false);
    release();
    await expect(first).resolves.toEqual([]);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(true);
  });

  it('a 2xx resets failures even when reading its body fails', async () => {
    const broken = ok([]);
    vi.spyOn(broken, 'text').mockRejectedValue(new Error('body stream failed'));
    const f = newFetch().mockResolvedValueOnce(res(401)).mockResolvedValueOnce(broken).mockResolvedValueOnce(res(401));
    const { client } = makeClient(f);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxNetworkError);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(client.authCircuitOpen).toBe(false);
  });

  it('resetAuthCircuit() closes the local breaker and rebinds the calling client', async () => {
    const f = newFetch().mockResolvedValueOnce(res(401)).mockResolvedValueOnce(res(401)).mockResolvedValue(ok([]));
    const { client } = makeClient(f);
    await client.devices.list().catch(() => undefined);
    await client.devices.list().catch(() => undefined);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
    client.resetAuthCircuit();
    await expect(client.devices.list()).resolves.toEqual([]);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('closes after the cooldown elapses (injectable clock), then re-trips on one more failure', async () => {
    let now = 1_000_000;
    const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
    const { client } = makeClient(f, { now: () => now, authCooldownMs: 300_000 });
    await client.devices.list().catch(() => undefined);
    await client.devices.list().catch(() => undefined);

    now += 299_999;
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
    expect(f).toHaveBeenCalledTimes(2);

    now += 2;
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
    expect(f).toHaveBeenCalledTimes(3);
    // half-open probe failed -> tripped again immediately
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it.each([
    [503, false],
    [503, true],
    [429, false],
    [429, true],
  ] as const)('blocks a %i retry after reset during backoff (shared=%s)', async (status, shared) => {
    const store = shared ? createAuthCircuitStore() : undefined;
    const f = newFetch().mockResolvedValueOnce(res(status)).mockResolvedValueOnce(ok([]));
    const { client, sleep } = makeClient(f, { authCircuitStore: store });
    const replacement = shared
      ? makeClient(newFetch(), { authCircuitStore: store, tokenSecret: 'replacement' }).client
      : client;
    sleep.mockImplementationOnce(() => {
      replacement.resetAuthCircuit();
      expect(client.authCircuitOpen).toBe(false);
      return Promise.resolve();
    });
    await expect(client.devices.list()).rejects.toMatchObject({
      code: 'AUTH_CIRCUIT_OPEN',
      retryAfterMs: 0,
    });
    expect(sleep).toHaveBeenCalledOnce();
    expect(f).toHaveBeenCalledOnce();
    expect(store?.get(key())?.inFlight ?? 0).toBe(0);
  });

  it('refuses the first send if body serialization resets the generation', async () => {
    const f = newFetch();
    const { client } = makeClient(f);
    const body = {
      InstanceId: 'i',
      Title: 'test',
      toJSON(): object {
        client.resetAuthCircuit();
        return {};
      },
    };
    await expect(client.notifications.notify(body)).rejects.toThrow(/reset before sending/);
    expect(f).not.toHaveBeenCalled();
  });

  it('preserves success and the original error when a custom release throws', async () => {
    const store = createAuthCircuitStore();
    const release = vi.fn((id: string, generation: number): void => {
      store.release(id, generation);
      throw new Error('release failed');
    });
    const f = newFetch().mockResolvedValueOnce(ok([])).mockResolvedValueOnce(res(403, { Message: 'denied' }));
    const { client } = makeClient(f, { authCircuitStore: { ...store, release } });
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => { throw new Error('warning failed'); });
    try {
      await expect(client.devices.list()).resolves.toEqual([]);
      await expect(client.devices.list()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN', detail: 'denied' });
      expect(release).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith(
        'Kaseya VSA X SDK: auth circuit cleanup failed; the request outcome is unchanged.',
        { type: 'KaseyaVsaxWarning' },
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('honors a custom threshold', async () => {
    const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
    const { client } = makeClient(f, { authFailureThreshold: 3 });
    for (let i = 0; i < 3; i++) await client.devices.list().catch(() => undefined);
    await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('is per client instance', async () => {
    const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
    const { client: a } = makeClient(f);
    const g = newFetch().mockResolvedValue(ok([]));
    const { client: b } = makeClient(g);
    await a.devices.list().catch(() => undefined);
    await a.devices.list().catch(() => undefined);
    await expect(b.devices.list()).resolves.toEqual([]);
  });

  it('circuit-open error carries no secrets and has no status', async () => {
    const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
    const { client } = makeClient(f);
    await client.devices.list().catch(() => undefined);
    await client.devices.list().catch(() => undefined);
    const err = (await client.devices.list().catch((e: unknown) => e)) as KaseyaVsaxAuthCircuitOpenError;
    expect(err.code).toBe('AUTH_CIRCUIT_OPEN');
    expect(err.retryAfterMs).toBeGreaterThan(0);
    expect(err.status).toBeUndefined();
    assertClean(err);
  });

  describe('half-open single probe', () => {
    const COOLDOWN = 300_000;
    const setup = async (
      overrides: Partial<KaseyaVsaxConfig> = {},
    ): Promise<{ f: FetchMock; client: KaseyaVsaxClient; now: () => number; advance: (ms: number) => void }> => {
      let now = 1_000_000;
      const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
      const { client } = makeClient(f, { now: () => now, authCooldownMs: COOLDOWN, ...overrides });
      await client.devices.list().catch(() => undefined);
      await client.devices.list().catch(() => undefined);
      expect(f).toHaveBeenCalledTimes(2);
      return { f, client, now: () => now, advance: (ms: number): void => void (now += ms) };
    };

    const refuseProbeWrite = (writeNumber: number, onRefusal?: () => void): AuthCircuitStore => {
      const store = createAuthCircuitStore();
      return {
        ...store,
        set(key, state): void {
          if (state.probeToken !== undefined && --writeNumber === 0) {
            onRefusal?.();
            throw new Error('probe write refused');
          }
          store.set(key, state);
        },
      };
    };

    it('still releases the reservation when probe cleanup throws', async () => {
      const store = createAuthCircuitStore();
      const { f, client, advance } = await setup({ authCircuitStore: store });
      advance(COOLDOWN + 1);
      const response = res(500);
      vi.spyOn(response, 'text').mockImplementation(() => {
        vi.spyOn(store, 'get').mockImplementationOnce(() => { throw new Error('cleanup failed'); });
        return Promise.resolve('upstream failure');
      });
      f.mockResolvedValueOnce(response);
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        await expect(client.devices.list()).rejects.toMatchObject({ status: 500, detail: 'upstream failure' });
        expect(store.get(key())?.inFlight).toBe(0);
        expect(warning).toHaveBeenCalledOnce();
      } finally {
        warning.mockRestore();
      }
    });

    it('refuses a half-open probe when the store rejects its claim', async () => {
      const { f, client, advance } = await setup({ authCircuitStore: refuseProbeWrite(1), timeoutMs: 1000 });
      advance(COOLDOWN + 1);
      f.mockClear();
      const call = client.devices.list();
      await expect(call).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      await expect(call).rejects.toMatchObject({ retryAfterMs: 2000 });
      expect(f).not.toHaveBeenCalled();
    });

    it.each([
      { write: 2, elapsed: 500, remaining: 1500 },
      { write: 2, elapsed: 2100, remaining: 2000 },
      { write: 3, elapsed: 500, remaining: 2000 },
    ])('releases the probe when write $write fails after $elapsed ms', async ({ write, elapsed, remaining }) => {
      const store = refuseProbeWrite(write);
      const sleep = vi.fn((ms: number) => {
        advance(ms);
        return Promise.resolve();
      });
      const { f, client, advance, now } = await setup({ authCircuitStore: store, timeoutMs: 1000, sleep });
      advance(COOLDOWN + 1);
      f.mockClear().mockImplementationOnce(() => {
        advance(elapsed);
        return Promise.resolve(res(503));
      });

      const call = client.devices.list();
      await expect(call).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      await expect(call).rejects.toMatchObject({ retryAfterMs: remaining });
      expect(sleep).toHaveBeenCalledTimes(write === 2 ? 0 : 1);
      expect(f).toHaveBeenCalledOnce();
      const state = store.get(key());
      expect(state?.trippedAt).toBeDefined();
      expect(state).not.toHaveProperty('probeUntil');
      expect(state).not.toHaveProperty('probeToken');

      const recovery = newFetch().mockResolvedValueOnce(ok([]));
      const other = makeClient(recovery, { authCircuitStore: store, now });
      await expect(other.client.devices.list()).resolves.toEqual([]);
      expect(recovery).toHaveBeenCalledOnce();
    });

    it('blocks the retry when reset takes ownership away during refused renewal', async () => {
      const store = refuseProbeWrite(2, () => client.resetAuthCircuit());
      const { f, client, advance } = await setup({ authCircuitStore: store });
      advance(COOLDOWN + 1);
      f.mockClear().mockResolvedValueOnce(res(503)).mockResolvedValueOnce(ok([]));
      await expect(client.devices.list()).rejects.toThrow(/reset before sending/);
      expect(f).toHaveBeenCalledOnce();
    });

    const refuseRenewalBeforeCleanup = (change: () => void): AuthCircuitStore => {
      const store = refuseProbeWrite(2, () => {
        // Renewal must still see its own token and throw, then cleanup must see the change.
        vi.spyOn(store, 'get').mockImplementationOnce((key) => {
          const snapshot = get(key);
          change();
          return snapshot;
        });
      });
      const get = store.get.bind(store);
      return store;
    };

    it('leaves a replacement probe intact when ownership changes before cleanup', async () => {
      const store = refuseRenewalBeforeCleanup(() => {
        const state = store.get(key())!;
        store.set(key(), { ...state, probeToken: 'replacement', probeUntil: 2_000_000 });
      });
      const { f, client, advance } = await setup({ authCircuitStore: store });
      advance(COOLDOWN + 1);
      f.mockClear().mockResolvedValueOnce(res(503));
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledOnce();
      expect(store.get(key())).toMatchObject({ probeToken: 'replacement', probeUntil: 2_000_000 });
    });

    it('preserves a reset fence installed after refused renewal and before cleanup', async () => {
      const store = refuseRenewalBeforeCleanup(() => client.resetAuthCircuit());
      const { f, client, advance } = await setup({ authCircuitStore: store });
      advance(COOLDOWN + 1);
      // Another outstanding call keeps the fence live after this probe settles.
      expect(store.acquire(key())).toBe(true);
      f.mockClear().mockResolvedValueOnce(res(503));
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledOnce();
      expect(store.get(key())).toMatchObject({ generation: 1, failures: 0, preResetInFlight: 1 });
      store.release(key(), 0);
    });

    it('admits only one of two concurrent calls after the cooldown', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      f.mockImplementation(() => Promise.resolve(ok([])));
      const [a, b] = await Promise.allSettled([client.devices.list(), client.devices.list()]);
      expect(f).toHaveBeenCalledTimes(3);
      expect(a.status).toBe('fulfilled');
      expect(b.status).toBe('rejected');
      const reason = (b as PromiseRejectedResult).reason as KaseyaVsaxAuthCircuitOpenError;
      expect(reason).toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(reason.retryAfterMs).toBeGreaterThan(0);
    });

    it('reports open while a probe is live and does not claim it itself', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      expect(client.authCircuitOpen).toBe(false);
      expect(client.authCircuitOpen).toBe(false);
      f.mockImplementation(() => new Promise<Response>(() => undefined));
      void client.devices.list().catch(() => undefined);
      await Promise.resolve();
      expect(client.authCircuitOpen).toBe(true);
    });

    it('a 401 probe re-trips the circuit', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(f).toHaveBeenCalledTimes(3);
      expect(client.authCircuitOpen).toBe(true);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(3);
      advance(COOLDOWN + 1);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(f).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['500', (): Promise<Response> => Promise.resolve(res(500))],
      ['network error', (): Promise<Response> => Promise.reject(new Error('boom'))],
    ])('a %s probe is released so the next caller can probe', async (_name, impl) => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      f.mockImplementationOnce(impl);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxError);
      expect(client.authCircuitOpen).toBe(false);
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(f).toHaveBeenCalledTimes(4);
      // closed fully after the successful probe
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('a timed-out probe is released', async () => {
      const { f, client, advance } = await setup({ timeoutMs: 10 });
      advance(COOLDOWN + 1);
      f.mockImplementationOnce(
        (_url, init) =>
          new Promise<Response>((_resolve, reject): void => {
            init?.signal?.addEventListener('abort', (): void => reject(new DOMException('aborted', 'AbortError')));
          }),
      );
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxTimeoutError);
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('the probe holder is not blocked by its own probe when retrying', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      f.mockResolvedValueOnce(res(503)).mockResolvedValueOnce(ok([]));
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(f).toHaveBeenCalledTimes(4);
    });

    it('a 2xx probe fully closes the circuit with threshold 1 (no probe per later call)', async () => {
      let now = 1_000_000;
      const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
      const { client } = makeClient(f, { now: () => now, authCooldownMs: COOLDOWN, authFailureThreshold: 1 });
      await client.devices.list().catch(() => undefined);
      expect(client.authCircuitOpen).toBe(true);
      now += COOLDOWN + 1;
      f.mockImplementation(() => Promise.resolve(ok([])));
      await client.devices.list();
      const results = await Promise.allSettled([client.devices.list(), client.devices.list()]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(f).toHaveBeenCalledTimes(4);
    });

    it('the probe holder renews its lease across a retry backoff', async () => {
      let advanceRef: (ms: number) => void = () => undefined;
      let rival: Promise<unknown> | undefined;
      const { f, client, advance } = await setup({
        timeoutMs: 1000,
        sleep: async (): Promise<void> => {
          advanceRef(2200); // past the original 2s lease (timeoutMs + 1s), inside the renewed 2.5s one (500ms backoff)
          rival = client.devices.list().then(
            () => 'admitted',
            (e: unknown) => e,
          );
          await rival;
        },
      });
      advanceRef = advance;
      advance(COOLDOWN + 1);
      f.mockResolvedValueOnce(res(503)).mockResolvedValueOnce(ok([]));
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(await rival).toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(4);
    });

    it('a 2xx probe closes the circuit', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      f.mockImplementation(() => Promise.resolve(ok([])));
      await client.devices.list();
      expect(client.authCircuitOpen).toBe(false);
      await Promise.all([client.devices.list(), client.devices.list()]);
      expect(f).toHaveBeenCalledTimes(5);
    });

    it('an expired probe lease lets a new probe in', async () => {
      const { f, client, advance } = await setup({ timeoutMs: 1000 });
      advance(COOLDOWN + 1);
      f.mockImplementationOnce(() => new Promise<Response>(() => undefined)); // crashed probe, never settles
      void client.devices.list().catch(() => undefined);
      await Promise.resolve();
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      advance(2001); // timeoutMs + 1s margin
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('resetAuthCircuit() clears a live probe', async () => {
      const { f, client, advance } = await setup();
      advance(COOLDOWN + 1);
      f.mockImplementationOnce(() => new Promise<Response>(() => undefined));
      void client.devices.list().catch(() => undefined);
      await Promise.resolve();
      client.resetAuthCircuit();
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('works across two clients sharing a store', async () => {
      const store = createAuthCircuitStore();
      const { f, client: a, advance } = await setup({ authCircuitStore: store });
      advance(COOLDOWN + 1);
      const g = newFetch().mockResolvedValue(ok([]));
      let release: (r: Response) => void = () => undefined;
      f.mockImplementationOnce(() => new Promise<Response>((r): void => void (release = r)));
      const { client: b } = makeClient(g, { now: () => 1_000_000 + COOLDOWN + 1, authCooldownMs: COOLDOWN, authCircuitStore: store });
      const probe = a.devices.list();
      await Promise.resolve();
      await expect(b.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(g).not.toHaveBeenCalled();
      release(res(500));
      await expect(probe).rejects.toBeInstanceOf(KaseyaVsaxError);
      await expect(b.devices.list()).resolves.toEqual([]);
      expect(g).toHaveBeenCalledTimes(1);
    });
  });

  describe('shared store', () => {
    const fail = (): ReturnType<typeof newFetch> =>
      newFetch().mockImplementation(() => Promise.resolve(res(401)));

    it('retires existing clients between iterator pages and binds the replacement and later clients', async () => {
      const store = createAuthCircuitStore();
      const acquire = vi.spyOn(store, 'acquire');
      const oldFetch = newFetch().mockResolvedValueOnce(ok([{ Identifier: 'a' }], { NextQueryLink: `${BASE}/devices?page=2` }));
      const { client: retiring } = makeClient(oldFetch, { authCircuitStore: store });
      const options = { authCircuitStore: store, tokenSecret: 'replacement' };
      const f = newFetch().mockImplementation(() => Promise.resolve(ok([])));
      const { client: replacement } = makeClient(f, options);
      const pages = retiring.devices.listAll()[Symbol.asyncIterator]();
      await expect(pages.next()).resolves.toEqual({ done: false, value: { Identifier: 'a' } });

      replacement.resetAuthCircuit();
      await expect(pages.next()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      await expect(retiring.devices.list()).rejects.toThrow(/retired/);
      expect(acquire).toHaveBeenCalledOnce();
      await expect(replacement.devices.list()).resolves.toEqual([]);
      store.reclaim?.(Number.MAX_SAFE_INTEGER);
      const { client: later } = makeClient(f, options);
      await expect(later.devices.list()).resolves.toEqual([]);
      await expect(replacement.devices.list()).resolves.toEqual([]);
      await expect(retiring.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(oldFetch).toHaveBeenCalledOnce();
      expect(f).toHaveBeenCalledTimes(3);
    });

    it('prevents a retired client from resetting the replacement credential', async () => {
      const store = createAuthCircuitStore();
      const oldFetch = newFetch();
      const { client: old } = makeClient(oldFetch, { authCircuitStore: store });
      const { client: replacement } = makeClient(newFetch().mockResolvedValueOnce(ok([])), {
        authCircuitStore: store, tokenSecret: 'replacement',
      });

      replacement.resetAuthCircuit();
      const write = vi.spyOn(store, 'set');
      expect(() => old.resetAuthCircuit()).toThrow(/retired.*not reset/);
      expect(write).not.toHaveBeenCalled();
      expect(store.get(key())?.generation).toBe(1);
      await expect(replacement.devices.list()).resolves.toEqual([]);
      await expect(old.devices.list()).rejects.toThrow(/retired/);
      expect(oldFetch).not.toHaveBeenCalled();
    });

    it('lets only the first client reset a shared generation, then allows a later replacement', async () => {
      const store = createAuthCircuitStore();
      const options = { authCircuitStore: store };
      const { client: first } = makeClient(newFetch().mockResolvedValueOnce(ok([])), options);
      const { client: second } = makeClient(newFetch(), options);

      first.resetAuthCircuit();
      expect(() => second.resetAuthCircuit()).toThrow(KaseyaVsaxAuthCircuitOpenError);
      await expect(first.devices.list()).resolves.toEqual([]);

      const { client: later } = makeClient(newFetch().mockResolvedValueOnce(ok([])), options);
      later.resetAuthCircuit();
      expect(store.get(key())?.generation).toBe(2);
      await expect(later.devices.list()).resolves.toEqual([]);
      await expect(first.devices.list()).rejects.toThrow(/retired/);
    });

    it('keeps the binding on failed reset and refuses a missing generation', async () => {
      const store = createAuthCircuitStore();
      const f = newFetch().mockResolvedValueOnce(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store });
      client.resetAuthCircuit();
      vi.spyOn(store, 'set').mockImplementationOnce(() => { throw new Error('write failed'); });
      expect(() => client.resetAuthCircuit()).toThrow('write failed');
      await expect(client.devices.list()).resolves.toEqual([]);
      store.delete(key());
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledOnce();
    });

    it('a second client with the same host+tokenId sees the open circuit without fetching', async () => {
      const store = createAuthCircuitStore();
      const f1 = fail();
      const { client: a } = makeClient(f1, { authCircuitStore: store });
      await a.devices.list().catch(() => undefined);
      await a.devices.list().catch(() => undefined);
      const f2 = newFetch().mockResolvedValue(ok([]));
      const { client: b } = makeClient(f2, { authCircuitStore: store });
      expect(b.authCircuitOpen).toBe(true);
      const err = (await b.devices.list().catch((e: unknown) => e)) as KaseyaVsaxAuthCircuitOpenError;
      expect(err).toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(err.retryAfterMs).toBeGreaterThan(0);
      expect(f2).not.toHaveBeenCalled();
      a.resetAuthCircuit();
      expect(b.authCircuitOpen).toBe(false);
    });

    it('a different tokenId is independent', async () => {
      const store = createAuthCircuitStore();
      const { client: a } = makeClient(fail(), { authCircuitStore: store });
      await a.devices.list().catch(() => undefined);
      await a.devices.list().catch(() => undefined);
      const f2 = newFetch().mockResolvedValue(ok([]));
      const { client: b } = makeClient(f2, { authCircuitStore: store, tokenId: 'other-token' });
      await expect(b.devices.list()).resolves.toEqual([]);
    });

    it('keys are host:sha256(tokenId) and never contain the token id or secret', async () => {
      const keys: string[] = [];
      const inner = createAuthCircuitStore();
      const store = {
        ...inner,
        get: (k: string): AuthCircuitState | undefined => (keys.push(k), inner.get(k)),
        set: (k: string, v: AuthCircuitState): void => (keys.push(k), inner.set(k, v)),
        delete: (k: string): void => (keys.push(k), inner.delete(k)),
      };
      const { client } = makeClient(fail(), { authCircuitStore: store });
      await client.devices.list().catch(() => undefined);
      expect(keys.length).toBeGreaterThan(0);
      const expected = `acme.vsax.net:${createHash('sha256').update(TOKEN_ID).digest('hex')}`;
      for (const k of keys) {
        expect(k).toBe(expected);
        expect(k).not.toContain(TOKEN_ID);
        expect(k).not.toContain(TOKEN_SECRET);
      }
    });

    it('refuses a new key instead of evicting entries with recorded failures at the 10k cap', () => {
      const store = createAuthCircuitStore();
      for (let i = 0; i < 10_000; i++) store.set(`k${i}`, { failures: 1 });
      expect(() => store.set('k10000', { failures: 1 })).toThrow(/full/);
      expect(store.get('k0')).toEqual({ failures: 1 });
      expect(store.get('k9999')).toEqual({ failures: 1 });
      expect(store.get('k10000')).toBeUndefined();
      store.set('k0', { failures: 2 }); // existing keys can still be updated
      expect(store.get('k0')).toEqual({ failures: 2 });
    });
  });

  describe('round-2 review follow-ups', () => {
    const COOLDOWN = 1_000;
    function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
      let resolve: (r: Response) => void = () => undefined;
      const promise = new Promise<Response>((r): void => void (resolve = r));
      return { promise, resolve };
    }
    const tick = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    it('a late 401 from a request admitted before the trip does not revoke the live probe', async () => {
      let now = 1_000_000;
      const late = deferred();
      const probeResp = deferred();
      const f = newFetch()
        .mockImplementationOnce(() => late.promise) // admitted while closed; answers 401 after the probe starts
        .mockImplementationOnce(() => Promise.resolve(res(401)))
        .mockImplementationOnce(() => Promise.resolve(res(401)))
        .mockImplementationOnce(() => probeResp.promise)
        .mockImplementation(() => Promise.resolve(ok([])));
      const { client } = makeClient(f, { now: () => now, authCooldownMs: COOLDOWN });
      const lateCall = client.devices.list().catch((e: unknown) => e);
      await tick();
      await client.devices.list().catch(() => undefined);
      await client.devices.list().catch(() => undefined);
      expect(client.authCircuitOpen).toBe(true);
      expect(f).toHaveBeenCalledTimes(3);

      now += COOLDOWN + 1;
      const probe = client.devices.list();
      await tick();
      expect(f).toHaveBeenCalledTimes(4); // probe admitted

      late.resolve(res(401));
      expect(await lateCall).toBeInstanceOf(KaseyaVsaxAuthenticationError);

      // The probe still owns recovery: other callers stay refused and no second probe is sent.
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(4);

      probeResp.resolve(ok([]));
      await expect(probe).resolves.toEqual([]);
      expect(client.authCircuitOpen).toBe(false);
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('a late 401 during the cooldown does not restart it', async () => {
      let now = 1_000_000;
      const late = deferred();
      const f = newFetch()
        .mockImplementationOnce(() => late.promise)
        .mockImplementation(() => Promise.resolve(res(401)));
      const { client } = makeClient(f, { now: () => now, authCooldownMs: COOLDOWN });
      const lateCall = client.devices.list().catch((e: unknown) => e);
      await tick();
      await client.devices.list().catch(() => undefined);
      await client.devices.list().catch(() => undefined);
      now += 600;
      late.resolve(res(401));
      await lateCall;
      now += COOLDOWN - 600 + 1; // original cooldown over; a restarted one would still block
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
    });

    it('idle pruning preserves circuits, recorded failures and generation markers', () => {
      const store = createAuthCircuitStore();
      store.set('open', { failures: 2, trippedAt: 5 });
      store.set('counting', { failures: 1 });
      store.set('generation', { failures: 0, generation: 3 });
      store.set('probe', { failures: 1, trippedAt: 5, probeUntil: 99 });
      for (let i = 0; i < 10_000; i++) store.set('idle' + String(i), { failures: 0 });
      expect(store.get('open')).toEqual({ failures: 2, trippedAt: 5 });
      expect(store.get('counting')).toEqual({ failures: 1 });
      expect(store.get('generation')).toEqual({ failures: 0, generation: 3 });
      expect(store.get('probe')).toEqual({ failures: 1, trippedAt: 5, probeUntil: 99 });
    });

    it('the in-memory store prunes idle entries to stay within the 10k cap', () => {
      const store = createAuthCircuitStore();
      for (let i = 0; i <= 10_000; i++) store.set('k' + String(i), { failures: 0 });
      expect(store.get('k10000')).toEqual({ failures: 0 });
      expect(store.hasCapacity?.('another')).toBe(true);
    });

    it('a full store of protected entries fails closed for a new key', async () => {
      const store = createAuthCircuitStore();
      for (let i = 0; i < 10_000; i++) store.set('busy' + String(i), { failures: 1 });
      const f = newFetch().mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store });
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
    });

    it('a 401 is recorded even when the response body fails', async () => {
      const broken = (): Promise<Response> => {
        const r = res(401);
        Object.defineProperty(r, 'text', { value: () => Promise.reject(new Error('body stream failed')) });
        return Promise.resolve(r);
      };
      const f = newFetch().mockImplementation(broken);
      const { client } = makeClient(f);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(client.authCircuitOpen).toBe(true);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(2);
    });

    it('a pre-reset probe finishing later cannot release the replacement probe', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      const oldResp = deferred();
      const newResp = deferred();
      const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
      const { client: oldClient } = makeClient(f, { now: () => now, authCooldownMs: COOLDOWN, authCircuitStore: store });
      await oldClient.devices.list().catch(() => undefined);
      await oldClient.devices.list().catch(() => undefined);
      now += COOLDOWN + 1;
      f.mockImplementationOnce(() => oldResp.promise);
      const oldProbe = oldClient.devices.list().catch((e: unknown) => e);
      await tick();

      oldClient.resetAuthCircuit();
      const g = newFetch().mockImplementation(() => Promise.resolve(res(401)));
      const { client: replacement } = makeClient(g, {
        now: () => now,
        authCooldownMs: COOLDOWN,
        authCircuitStore: store,
      });
      await replacement.devices.list().catch(() => undefined);
      await replacement.devices.list().catch(() => undefined);
      now += COOLDOWN + 1;
      g.mockImplementationOnce(() => newResp.promise);
      const newProbe = replacement.devices.list();
      await tick();
      expect(g).toHaveBeenCalledTimes(3);

      // Old probe ends with a non-auth outcome; its finalizer must not release the replacement probe.
      oldResp.resolve(res(500));
      await oldProbe;
      const h = newFetch().mockResolvedValue(ok([]));
      const { client: other } = makeClient(h, { now: () => now, authCooldownMs: COOLDOWN, authCircuitStore: store });
      await expect(other.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(h).not.toHaveBeenCalled();

      newResp.resolve(ok([]));
      await expect(newProbe).resolves.toEqual([]);
      expect(replacement.authCircuitOpen).toBe(false);
    });

    it('a pre-reset retry does not take the new generation probe slot', async () => {
      let now = 1_000_000;
      let releaseSleep: () => void = () => undefined;
      const sleepGate = new Promise<void>((r): void => void (releaseSleep = r));
      const f = newFetch().mockResolvedValueOnce(res(429, undefined, { 'retry-after': '1' }));
      const { client } = makeClient(f, {
        now: () => now,
        authCooldownMs: COOLDOWN,
        sleep: (): Promise<void> => sleepGate,
      });
      const retrying = client.devices.list().catch((e: unknown) => e);
      await tick();
      expect(f).toHaveBeenCalledTimes(1); // 429, now sleeping before the retry

      client.resetAuthCircuit();
      // New generation trips, then its cooldown elapses so the circuit is half-open.
      f.mockImplementation(() => Promise.resolve(res(401)));
      await client.devices.list().catch(() => undefined);
      await client.devices.list().catch(() => undefined);
      expect(client.authCircuitOpen).toBe(true);
      now += COOLDOWN + 1;
      const before = f.mock.calls.length;

      releaseSleep();
      expect(await retrying).toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f.mock.calls.length).toBe(before); // stale retry sent nothing and claimed no slot

      // A current caller can still take the probe.
      f.mockImplementation(() => Promise.resolve(ok([])));
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(f.mock.calls.length).toBe(before + 1);
    });
  });

  describe('store reclamation (security C1)', () => {
    const fill = (store: ReturnType<typeof createAuthCircuitStore>, state: AuthCircuitState): void => {
      for (let i = 0; i < 10_000; i++) store.set('stale' + String(i), { ...state });
    };

    it('a store filled with stale recorded failures admits a new key without a restart', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      fill(store, { failures: 1, updatedAt: now });
      const f = newFetch().mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now });
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
      now += 300_000; // cooldown passed since those failures were recorded
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('a store filled with legacy reset markers refuses new keys even at retainUntil', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      fill(store, { failures: 0, generation: 1, updatedAt: now, retainUntil: now + 200_000 });
      const f = newFetch().mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now });
      now += 199_999;
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
      now += 1;
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
      expect(store.get('stale0')?.generation).toBe(1);
    });

    it('admits a new credential at the cooldown boundary after bad credentials fill the store', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: now, cooldownMs: 1234 });
      const f = newFetch().mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now });
      now += 1233;
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
      now++;
      store.reclaim?.(now);
      expect(store.get('stale0')?.trippedAt).toBe(1_000_000);
      await expect(client.devices.list()).resolves.toEqual([]);
      expect(f).toHaveBeenCalledOnce();
      expect(store.get('stale9999')?.trippedAt).toBe(1_000_000);
    });

    it('skips a tripped legacy generation and reclaims the next eligible key', () => {
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: 0 });
      store.set('stale0', { failures: 2, trippedAt: 0, generation: 2, retainUntil: 100 });

      expect(store.acquire('new', 300_000)).toBe(true);
      expect(store.get('stale0')).toEqual({ failures: 2, trippedAt: 0, generation: 2, retainUntil: 100 });
      expect(store.get('stale1')).toBeUndefined();
    });

    it('preserves every trip when all elapsed circuits have a nonzero generation', () => {
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: 0, generation: 1 });

      expect(store.acquire('new', 300_000)).toBe(false);
      for (let i = 0; i < 10_000; i++) expect(store.get('stale' + String(i))?.trippedAt).toBe(0);
    });

    it('uses idle slots before stale failures and stale failures before half-open circuits', () => {
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: 0 });
      store.set('stale1', { failures: 1, updatedAt: 0 });
      store.set('stale2', { failures: 0 });
      expect(store.acquire('first', 300_000)).toBe(true);
      expect(store.get('stale1')).toBeDefined();
      expect(store.acquire('second', 300_000)).toBe(true);
      expect(store.get('stale1')).toBeUndefined();
      expect(store.get('stale0')?.trippedAt).toBe(0);
    });

    it('protects in-flight calls even after cooldown and probe expiry', () => {
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: 0, probeUntil: 300_000, inFlight: 1 });
      expect(store.acquire('new', 300_000)).toBe(false);
      expect(store.get('stale0')?.inFlight).toBe(1);
      store.release('stale0', 0);
      expect(store.acquire('new', 300_000)).toBe(true);
    });

    it('active cooldowns are not reclaimed', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      fill(store, { failures: 2, trippedAt: now, updatedAt: now, cooldownMs: 300_000 });
      store.reclaim?.(now + 299_999);
      expect(store.get('stale0')).toBeDefined();
      const f = newFetch().mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now });
      now += 299_999;
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).not.toHaveBeenCalled();
      expect(store.get('stale9999')).toBeDefined();
    });

    it('live probes are not reclaimed even after the cooldown elapsed', () => {
      const now = 1_000_000;
      const store = createAuthCircuitStore();
      fill(store, { failures: 1, trippedAt: now, probeUntil: now + 400_000, probeToken: 'probe', cooldownMs: 300_000 });
      expect(store.acquire('new', now + 350_000)).toBe(false);
      store.reclaim?.(now + 350_000); // cooldown over, probe lease still live
      expect(store.get('stale0')?.probeToken).toBe('probe');
      store.reclaim?.(now + 400_001); // probe lease expired too
      expect(store.get('stale0')?.trippedAt).toBe(now);
    });

    it('an active cooldown on the same key still blocks after reclamation runs', async () => {
      const now = 1_000_000;
      const store = createAuthCircuitStore();
      const f = newFetch().mockImplementation(() => Promise.resolve(res(401)));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now });
      await client.devices.list().catch(() => undefined);
      await client.devices.list().catch(() => undefined);
      expect(client.authCircuitOpen).toBe(true);
      store.reclaim?.(now + 1);
      expect(client.authCircuitOpen).toBe(true);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(2);
    });
  });

  describe('reset fence survives reclamation (security C2)', () => {
    function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
      let resolve: (r: Response) => void = () => undefined;
      const promise = new Promise<Response>((r): void => void (resolve = r));
      return { promise, resolve };
    }
    const tick = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    it('preserves legacy client bindings when reclaiming long after retainUntil', async () => {
      const store = createAuthCircuitStore();
      const oldFetch = newFetch();
      const { client: retired } = makeClient(oldFetch, { authCircuitStore: store });
      const marker = { failures: 0, generation: 1, retainUntil: 200 };
      store.set(key(), marker);
      const currentFetch = newFetch().mockResolvedValue(ok([]));
      const { client: current } = makeClient(currentFetch, { authCircuitStore: store, tokenSecret: 'replacement' });
      const acquire = vi.spyOn(store, 'acquire');

      store.reclaim?.(Number.MAX_SAFE_INTEGER);
      expect(store.get(key())).toEqual(marker);
      await expect(retired.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(acquire).not.toHaveBeenCalled();
      expect(oldFetch).not.toHaveBeenCalled();
      await expect(current.devices.list()).resolves.toEqual([]);
      expect(currentFetch).toHaveBeenCalledOnce();
    });

    it('keeps a legacy fence through reservations and past its deadline', () => {
      const store = createAuthCircuitStore();
      store.set('k', { failures: 0, generation: 1, retainUntil: 200 });
      expect(store.acquire('k', 100)).toBe(true);
      store.release('k', 1);
      store.reclaim?.(199);
      expect(store.get('k')).toEqual({ failures: 0, generation: 1, retainUntil: 200, inFlight: 0 });
      store.reclaim?.(200);
      expect(store.get('k')).toEqual({ failures: 0, generation: 1, retainUntil: 200, inFlight: 0 });
    });

    it('preserves an unknown legacy count across resets and late releases', () => {
      const store = createAuthCircuitStore();
      store.set(key(), { failures: 0, generation: 1, retainUntil: 200 });
      const { client } = makeClient(newFetch(), { authCircuitStore: store, now: () => 100 });
      client.resetAuthCircuit();
      expect(store.get(key())).toEqual({ failures: 0, generation: 2, retainUntil: 200, updatedAt: 100 });
      store.acquire(key(), 100);
      client.resetAuthCircuit();
      store.release(key(), 2);
      store.reclaim?.(199);
      expect(store.get(key())).toMatchObject({ generation: 3, retainUntil: 200, inFlight: 0 });
      store.reclaim?.(200);
      expect(store.get(key())).toMatchObject({ generation: 3, retainUntil: 200, inFlight: 0 });
    });

    it('preserves reservations and the generation through writes and deletes', () => {
      const store = createAuthCircuitStore();
      store.acquire('k');
      store.set('k', { failures: 0, generation: 1, preResetInFlight: 1 });
      store.acquire('k');
      store.set('k', { failures: 1, generation: 1 });
      store.delete('k');
      expect(store.get('k')).toMatchObject({ failures: 0, generation: 1, inFlight: 2, preResetInFlight: 1 });
      store.release('k', 0);
      store.reclaim?.(Number.MAX_SAFE_INTEGER);
      expect(store.get('k')).toMatchObject({ generation: 1, inFlight: 1, preResetInFlight: 0 });
      store.release('k', 1);
      expect(store.get('k')).toMatchObject({ generation: 1, inFlight: 0, preResetInFlight: 0 });
    });

    it.each(['acquire', 'release'] as const)('rejects a shared store missing %s', (method) => {
      const store = createAuthCircuitStore();
      Reflect.deleteProperty(store, method);
      const create = (): unknown => makeClient(newFetch(), { authCircuitStore: store });
      expect(create).toThrow(KaseyaVsaxConfigError);
      expect(create).toThrow(/acquire and release.*in-flight calls/);
    });

    it('surfaces the original 401 when the store refuses the verdict write', async () => {
      const store = createAuthCircuitStore();
      const write = vi.spyOn(store, 'set').mockImplementation(() => {
        throw new Error('write refused');
      });
      const f = newFetch().mockResolvedValueOnce(res(401, { Message: 'bad token' }));
      const { client } = makeClient(f, { authCircuitStore: store });
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(write).toHaveBeenCalledOnce();
      expect(f).toHaveBeenCalledTimes(1);
      expect(store.get(key())).toBeUndefined();
    });

    it('preserves a 2xx response when the store refuses to clear a failure', async () => {
      const store = createAuthCircuitStore();
      store.set(key(), { failures: 1 });
      const clear = vi.spyOn(store, 'delete').mockImplementation(() => {
        throw new Error('delete refused');
      });
      const { client } = makeClient(newFetch().mockResolvedValueOnce(ok([])), { authCircuitStore: store });
      await expect(client.devices.list()).resolves.toBeDefined();
      expect(clear).toHaveBeenCalledOnce();
      expect(store.get(key())).toMatchObject({ failures: 1, inFlight: 0 });
    });

    it('keeps a long-running call fenced across reclamation by a client with a shorter timeout', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      const shared = { authCircuitStore: store, now: (): number => now };
      const late = deferred();
      const old = makeClient(newFetch().mockReturnValue(late.promise), { ...shared, timeoutMs: 180_000, maxRetries: 3 });
      const replacement = makeClient(newFetch(), { ...shared, timeoutMs: 100, maxRetries: 0 });
      const pending = old.client.devices.list();
      await tick();
      replacement.client.resetAuthCircuit();
      const marker = store.get(key());
      expect(marker).toMatchObject({ generation: 1, inFlight: 1, preResetInFlight: 1 });
      now += 120_000;
      expect(marker?.retainUntil).toBeUndefined();
      store.reclaim?.(now);
      expect(store.get(key())).toEqual(marker);
      late.resolve(res(401));
      await expect(pending).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(store.get(key())).toMatchObject({ generation: 1, inFlight: 0, preResetInFlight: 0 });
    });

    it('counts overlapping generations once each and releases the fence when all older calls settle', async () => {
      const store = createAuthCircuitStore();
      const first = deferred();
      const second = deferred();
      const f = newFetch().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(ok([]));
      const { client } = makeClient(f, { authCircuitStore: store });
      const a = client.devices.list();
      client.resetAuthCircuit();
      const b = client.devices.list();
      client.resetAuthCircuit();
      await client.devices.list();
      expect(store.get(key())).toMatchObject({ generation: 2, inFlight: 2, preResetInFlight: 2 });
      second.resolve(ok([]));
      await b;
      expect(store.get(key())).toMatchObject({ inFlight: 1, preResetInFlight: 1 });
      first.resolve(ok([]));
      await a;
      expect(store.get(key())).toMatchObject({ generation: 2, inFlight: 0, preResetInFlight: 0 });
    });

    it('preserves a counted fence and its elapsed trip through capacity pressure and a late 401', async () => {
      const store = createAuthCircuitStore();
      const late = deferred();
      const { client } = makeClient(newFetch().mockReturnValue(late.promise), { authCircuitStore: store, now: () => 0 });
      const pending = client.devices.list();
      await tick();
      client.resetAuthCircuit();
      // Seed a counted fence independently of the reservation total.
      const trip = {
        failures: 2, generation: 1, preResetInFlight: 1, inFlight: 0, updatedAt: 0, retainUntil: 10,
        trippedAt: 0, probeUntil: 100, probeToken: 'expired',
      };
      store.set(key(), { ...trip });
      for (let i = 0; i < 9_999; i++) store.set(String(i), { failures: 2, trippedAt: 0 });
      expect(store.acquire('new', 300_000)).toBe(true);
      expect(store.get(key())).toStrictEqual(trip);
      late.resolve(res(401));
      await expect(pending).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(store.get(key())).toStrictEqual(trip);
    });

    it('leaves stale failures and half-open circuits alone when another key has room', async () => {
      const store = createAuthCircuitStore();
      const shared = { authCircuitStore: store, now: (): number => 500_000 };
      store.set('idle', { failures: 0 });
      store.set('stale', { failures: 1, updatedAt: 0 });
      store.set(key(), { failures: 2, trippedAt: 0 });
      const other = makeClient(newFetch().mockResolvedValue(ok([])), { ...shared, tokenId: 'other' });
      await other.client.devices.list();
      expect(store.get('idle')).toBeDefined();
      expect(store.get('stale')).toBeDefined();
      const probe = deferred();
      const f = newFetch().mockReturnValue(probe.promise);
      const { client } = makeClient(f, shared);
      const pending = client.devices.list();
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(f).toHaveBeenCalledTimes(1);
      expect(store.get(key())?.inFlight).toBe(1);
      probe.resolve(ok([]));
      await pending;
      expect(store.get(key())).toBeUndefined();
    });

    it('reserves the slot for a 401 even if other keys fill the store before it arrives', async () => {
      const store = createAuthCircuitStore();
      const late = deferred();
      const { client } = makeClient(newFetch().mockReturnValue(late.promise), { authCircuitStore: store });
      const pending = client.devices.list();
      await tick();
      for (let i = 0; i < 9_999; i++) store.set(String(i), { failures: 2, trippedAt: 0 });
      expect(store.acquire('overflow', 0)).toBe(false);
      late.resolve(res(401));
      await expect(pending).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(store.get(key())).toMatchObject({ failures: 1, inFlight: 0 });
    });

    it('throws on reset when circuits in cooldown fill the store and leaves them intact', () => {
      const store = createAuthCircuitStore();
      const state = { failures: 2, trippedAt: 0 };
      for (let i = 0; i < 10_000; i++) store.set(String(i), state);
      const { client } = makeClient(newFetch(), { authCircuitStore: store, now: () => 299_999 });
      expect(() => client.resetAuthCircuit()).toThrow(/full/);
      expect(store.get(key())).toBeUndefined();
      expect(store.get('0')).toEqual(state);
      expect(store.hasCapacity?.(key())).toBe(false);
    });

    it('releases reservations on success, transport error, 401 and open-circuit rejection', async () => {
      const store = createAuthCircuitStore();
      const f = newFetch()
        .mockResolvedValueOnce(ok([]))
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(res(401));
      const { client } = makeClient(f, { authCircuitStore: store, maxRetries: 0, authFailureThreshold: 1 });
      await client.devices.list();
      expect(store.get(key())).toBeUndefined();
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxError);
      expect(store.get(key())).toBeUndefined();
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthenticationError);
      expect(store.get(key())?.inFlight).toBe(0);
      await expect(client.devices.list()).rejects.toBeInstanceOf(KaseyaVsaxAuthCircuitOpenError);
      expect(store.get(key())?.inFlight).toBe(0);
    });

    it('a late pre-reset 2xx does not clear current failures while the fence is retained', async () => {
      let now = 1_000_000;
      const store = createAuthCircuitStore();
      const late = deferred();
      const f = newFetch().mockImplementationOnce(() => late.promise).mockImplementation(() => Promise.resolve(res(401)));
      const { client } = makeClient(f, { authCircuitStore: store, now: () => now, authFailureThreshold: 2 });
      const lateCall = client.devices.list().catch((e: unknown) => e);
      await tick();

      client.resetAuthCircuit();
      await client.devices.list().catch(() => undefined);
      expect(store.get(key())?.failures).toBe(1);
      now += 300_001;
      store.reclaim?.(now);
      expect(store.get(key())).toMatchObject({ failures: 1, generation: 1, preResetInFlight: 1 });
      late.resolve(ok([]));
      await lateCall;
      expect(store.get(key())?.failures).toBe(1);
      expect(store.get(key())?.generation).toBe(1);
    });

    it('reclaiming stale failures preserves the legacy generation past retainUntil', () => {
      const now = 1_000_000;
      const store = createAuthCircuitStore();
      store.set('k', { failures: 1, updatedAt: now, generation: 2, retainUntil: now + 200, cooldownMs: 100 });
      store.reclaim?.(now + 101);
      expect(store.get('k')).toEqual({ failures: 0, generation: 2, updatedAt: now, retainUntil: now + 200 });
      store.reclaim?.(now + 200);
      expect(store.get('k')).toEqual({ failures: 0, generation: 2, updatedAt: now, retainUntil: now + 200 });
    });
  });
});
