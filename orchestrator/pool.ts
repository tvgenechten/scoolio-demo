import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Config, Language, Portfolio, Role } from './config.ts';

/** What makes, fills and removes the stack of one slot; `docker.ts`, or a fake in a test. */
export interface Sandboxes {
  /** Fetches the images once, so slots warming side by side do not pull over each other. */
  prepare(): Promise<void>;
  up(n: number, key: string): Promise<void>;
  seed(n: number, key: string): Promise<void>;
  down(n: number): Promise<void>;
}

/** The visitor a slot belongs to while it is claimed. */
export interface Owner {
  readonly ip: string;
  readonly lang: Language;
  readonly back: Portfolio | null;
  role: Role;
}

type State = 'free' | 'warming' | 'ready' | 'claimed' | 'tearing';

export interface Slot {
  readonly n: number;
  state: State;
  /** The test issuer's key of the stack in this slot, new every time the slot is warmed. */
  key: string;
  owner?: Owner;
  /** The cookie that proves a browser is the owner's. */
  secret?: string;
  /** The one-time link that hands the slot to the owner's browser. */
  claim?: { readonly token: string; readonly until: number };
  expiresAt: number;
  lastSeen: number;
  extended: boolean;
  /** No new attempt to warm before this, after one failed. */
  retryAt: number;
  failures: number;
}

const CLAIM_LINK_MS = 2 * 60_000;
const random = () => randomBytes(32).toString('base64url');

/**
 * The slots of the demo server (ADR-0048): `free → warming → ready → claimed → tearing → free`.
 * A visitor claims a ready slot, so they never wait for a stack to start; the pool keeps
 * `config.warm` of them ready as long as there is room.
 *
 * shortcut: the state lives in memory, so a restart of the orchestrator ends every visit;
 * keep it in a file if deploys during visits start to bother anybody.
 */
export class Pool {
  readonly slots: Slot[];
  readonly #config: Config;
  readonly #sandboxes: Sandboxes;
  readonly #now: () => number;
  readonly #log: (message: string) => void;

  // No parameter properties: Node runs this TypeScript by stripping its types.
  constructor(
    config: Config,
    sandboxes: Sandboxes,
    now: () => number = Date.now,
    log: (message: string) => void = console.log,
  ) {
    this.#config = config;
    this.#sandboxes = sandboxes;
    this.#now = now;
    this.#log = log;
    this.slots = Array.from({ length: config.maxSlots }, (_, i) => ({
      n: i + 1,
      state: 'free' as State,
      key: '',
      expiresAt: 0,
      lastSeen: 0,
      extended: false,
      retryAt: 0,
      failures: 0,
    }));
  }

  /** Removes whatever a previous run of the orchestrator left behind, and fetches the images. */
  async start(): Promise<void> {
    await Promise.all(
      this.slots.map((slot) => this.#sandboxes.down(slot.n).catch(() => undefined)),
    );
    await this.#sandboxes.prepare();
  }

  /** Ends the visits whose time is up, and warms slots until enough are ready. */
  tick(): void {
    const now = this.#now();
    for (const slot of this.slots) {
      if (
        slot.state === 'claimed' &&
        (now > slot.expiresAt || now - slot.lastSeen > this.#config.idleMs)
      ) {
        this.release(slot);
      }
    }
    const coming = this.slots.filter(
      (slot) => slot.state === 'ready' || slot.state === 'warming',
    ).length;
    const free = this.slots.filter((slot) => slot.state === 'free' && slot.retryAt <= now);
    for (const slot of free.slice(0, Math.max(0, this.#config.warm - coming)))
      void this.warmUp(slot);
  }

  /**
   * Hands a ready slot to a visitor, or the one they already have: one sandbox per address.
   * Undefined when none is ready.
   */
  claim(owner: Owner): { slot: Slot; token: string } | undefined {
    const own = this.slots.find((slot) => slot.state === 'claimed' && slot.owner?.ip === owner.ip);
    if (own?.owner) own.owner.role = owner.role;
    const slot = own ?? this.slots.find((candidate) => candidate.state === 'ready');
    if (!slot) return undefined;
    if (!own) {
      const now = this.#now();
      Object.assign(slot, {
        state: 'claimed',
        owner,
        secret: random(),
        expiresAt: now + this.#config.ttlMs,
        lastSeen: now,
        extended: false,
      });
      this.tick();
    }
    const token = random();
    slot.claim = { token, until: this.#now() + CLAIM_LINK_MS };
    return { slot, token };
  }

  /** Spends the one-time link; the owner's cookie, or undefined for a wrong or spent link. */
  enter(n: number, token: string): string | undefined {
    const slot = this.slots[n - 1];
    const claim = slot?.claim;
    if (
      slot?.state !== 'claimed' ||
      !claim ||
      claim.until < this.#now() ||
      !same(claim.token, token)
    ) {
      return undefined;
    }
    slot.claim = undefined;
    return slot.secret;
  }

  /** The slot, if this cookie is its owner's; counts as activity. */
  ownedBy(n: number, secret: string | undefined): Slot | undefined {
    const slot = this.slots[n - 1];
    if (slot?.state !== 'claimed' || !slot.secret || !secret || !same(slot.secret, secret)) {
      return undefined;
    }
    slot.lastSeen = this.#now();
    return slot;
  }

  /** Once per visit. */
  extend(slot: Slot): boolean {
    if (slot.extended) return false;
    slot.extended = true;
    slot.expiresAt += this.#config.extendMs;
    return true;
  }

  /** A new school for the same visitor, without a new challenge; undefined when none is ready. */
  reset(slot: Slot): { slot: Slot; token: string } | undefined {
    const owner = slot.owner;
    const next = this.slots.find((candidate) => candidate.state === 'ready');
    if (!owner || !next) return undefined;
    this.release(slot);
    return this.claim(owner);
  }

  /** The soonest a slot frees up, for the visitor who found every slot taken. */
  minutesUntilFree(): number {
    const ends = this.slots
      .filter((slot) => slot.state === 'claimed')
      .map((slot) => slot.expiresAt);
    const soonest = ends.length ? Math.min(...ends) : this.#now();
    // Plus the minute or two a stack takes to start.
    return Math.max(1, Math.ceil((soonest - this.#now()) / 60_000) + 2);
  }

  release(slot: Slot): void {
    if (slot.state === 'free' || slot.state === 'tearing') return;
    this.#log(`slot ${slot.n}: removing its sandbox`);
    Object.assign(slot, {
      state: 'tearing',
      owner: undefined,
      secret: undefined,
      claim: undefined,
      key: '',
    });
    void this.#sandboxes
      .down(slot.n)
      .catch((error: unknown) => this.#log(`slot ${slot.n}: could not remove it: ${String(error)}`))
      .finally(() => {
        slot.state = 'free';
        this.tick();
      });
  }

  private async warmUp(slot: Slot): Promise<void> {
    slot.state = 'warming';
    slot.key = randomBytes(32).toString('base64');
    this.#log(`slot ${slot.n}: starting a sandbox`);
    try {
      await this.#sandboxes.up(slot.n, slot.key);
      await this.#sandboxes.seed(slot.n, slot.key);
      slot.state = 'ready';
      slot.failures = 0;
      this.#log(`slot ${slot.n}: ready`);
    } catch (error) {
      slot.failures += 1;
      // One, two, four... minutes, up to half an hour: a broken image should not spin the CPU.
      slot.retryAt = this.#now() + Math.min(30, 2 ** (slot.failures - 1)) * 60_000;
      this.#log(`slot ${slot.n}: could not start (${slot.failures}×): ${String(error)}`);
      this.release(slot);
    }
  }
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
