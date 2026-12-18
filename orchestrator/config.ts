/** The demo server's settings, from its environment (README.md lists them). */

export type Role = 'parent' | 'teacher' | 'secretary' | 'administrator';
export type Language = 'nl' | 'en';

/** The seeded account each role signs in as (scoolio/deploy/AUTH0.md §6). */
export const accounts: ReadonlyMap<Role, string> = new Map([
  ['parent', 'ouder@school.example'],
  ['teacher', 'leerkracht@school.example'],
  ['secretary', 'secretariaat@school.example'],
  ['administrator', 'administrator@school.example'],
]);

export const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && accounts.has(value as Role);

export interface Portfolio {
  readonly url: string;
  readonly label: string;
}

export interface Config {
  readonly port: number;
  readonly scheme: 'http' | 'https';
  readonly landingHost: string;
  /** `scoolio-demo-s{n}.tiboit.org`: one label deep, see scoolio/deploy/README.md on certificates. */
  readonly slotHostTemplate: string;
  readonly maxSlots: number;
  readonly warm: number;
  readonly ttlMs: number;
  readonly idleMs: number;
  readonly extendMs: number;
  readonly turnstileSitekey: string;
  readonly turnstileSecret: string;
  readonly stripeTestKey: string;
  /** The portfolios a visitor may be sent back to, by the `ref` their link carries. */
  readonly portfolios: ReadonlyMap<string, Portfolio>;
}

const minutes = (value: string | undefined, fallback: number) => Number(value ?? fallback) * 60_000;

export function configFrom(env: NodeJS.ProcessEnv): Config {
  const stripeTestKey = env.STRIPE_TEST_KEY ?? '';
  if (stripeTestKey && !stripeTestKey.startsWith('sk_test_')) {
    throw new Error(
      'STRIPE_TEST_KEY has to be a Stripe sandbox key (sk_test_…): a demo takes no money.',
    );
  }
  const slotHostTemplate = env.SLOT_HOST_TEMPLATE ?? '';
  if (!slotHostTemplate.includes('{n}') || !env.LANDING_HOST) {
    throw new Error('Set LANDING_HOST and SLOT_HOST_TEMPLATE (with {n} for the slot number).');
  }
  if (!env.TURNSTILE_SITEKEY || !env.TURNSTILE_SECRET) {
    throw new Error('Set TURNSTILE_SITEKEY and TURNSTILE_SECRET.');
  }
  const config: Config = {
    port: Number(env.PORT ?? 8080),
    scheme: env.SCHEME === 'http' ? 'http' : 'https',
    landingHost: env.LANDING_HOST,
    slotHostTemplate,
    maxSlots: Number(env.MAX_SLOTS ?? 10),
    warm: Number(env.WARM_SLOTS ?? 2),
    ttlMs: minutes(env.TTL_MINUTES, 60),
    idleMs: minutes(env.IDLE_MINUTES, 20),
    extendMs: minutes(env.EXTEND_MINUTES, 30),
    turnstileSitekey: env.TURNSTILE_SITEKEY,
    turnstileSecret: env.TURNSTILE_SECRET,
    stripeTestKey,
    portfolios: portfoliosFrom(env.DEMO_REFS || '{}'),
  };
  if (
    ![config.port, config.maxSlots, config.warm, config.ttlMs, config.idleMs].every(Number.isFinite)
  ) {
    throw new Error(
      'PORT, MAX_SLOTS, WARM_SLOTS, TTL_MINUTES and IDLE_MINUTES have to be numbers.',
    );
  }
  return config;
}

/**
 * `{"tibo": {"url": "https://…", "label": "Tibo"}}`. Only https addresses, so a link back can
 * never be a `javascript:` URL, and only these: a `ref` names one, it never carries an address.
 */
export function portfoliosFrom(json: string): ReadonlyMap<string, Portfolio> {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null)
    throw new Error('DEMO_REFS has to be an object.');
  return new Map(
    Object.entries(parsed).map(([ref, value]: [string, Partial<Portfolio>]) => {
      if (
        typeof value?.label !== 'string' ||
        !URL.canParse(value.url ?? '') ||
        new URL(value.url ?? '').protocol !== 'https:'
      ) {
        throw new Error(`DEMO_REFS.${ref} needs a label and an https url.`);
      }
      return [ref, { url: value.url as string, label: value.label }];
    }),
  );
}

export const slotHost = (config: Config, n: number) =>
  config.slotHostTemplate.replace('{n}', String(n));

export const slotOrigin = (config: Config, n: number) =>
  `${config.scheme}://${slotHost(config, n)}`;
