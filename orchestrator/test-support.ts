import type { Config } from './config.ts';
import type { Sandboxes } from './pool.ts';

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  port: 0,
  scheme: 'http',
  landingHost: 'demo.localhost',
  slotHostTemplate: 'demo-s{n}.localhost',
  maxSlots: 3,
  warm: 2,
  ttlMs: 60 * 60_000,
  idleMs: 20 * 60_000,
  extendMs: 30 * 60_000,
  turnstileSitekey: 'sitekey',
  turnstileSecret: 'secret',
  stripeTestKey: '',
  portfolios: new Map([['tibo', { url: 'https://portfolio.example/', label: 'Tibo' }]]),
  ...overrides,
});

/** Stacks that start at once, unless told to fail; records what happened to each slot. */
export function fakeSandboxes() {
  const events: string[] = [];
  let failing = false;
  const sandboxes: Sandboxes = {
    prepare: async () => void events.push('prepare'),
    up: async (n) => {
      events.push(`up ${n}`);
      if (failing) throw new Error('no image');
    },
    seed: async (n) => void events.push(`seed ${n}`),
    down: async (n) => void events.push(`down ${n}`),
  };
  return { sandboxes, events, fail: (value: boolean) => (failing = value) };
}

/** Lets the promises the pool started without awaiting them run to the end. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));
