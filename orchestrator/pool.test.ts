import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Owner, Pool } from './pool.ts';
import { fakeSandboxes, settle, testConfig } from './test-support.ts';

const owner = (ip = '203.0.113.1'): Owner => ({ ip, role: 'parent', lang: 'nl', back: null });

async function warmPool(overrides = {}) {
  let now = 1_000_000;
  const fake = fakeSandboxes();
  const pool = new Pool(
    testConfig(overrides),
    fake.sandboxes,
    () => now,
    () => undefined,
  );
  pool.tick();
  await settle();
  return { pool, fake, advance: (ms: number) => (now += ms), now: () => now };
}

const states = (pool: Pool) => pool.slots.map((slot) => slot.state);

test('keeps as many slots ready as it is told to, seeded and each with a key of its own', async () => {
  const { pool, fake } = await warmPool();

  assert.deepEqual(states(pool), ['ready', 'ready', 'free']);
  assert.deepEqual(fake.events, ['up 1', 'up 2', 'seed 1', 'seed 2']);
  assert.notEqual(pool.slots[0].key, pool.slots[1].key);
});

test('a claim hands over a ready slot and warms the next one', async () => {
  const { pool } = await warmPool();

  const claimed = pool.claim(owner());
  await settle();

  assert.equal(claimed?.slot.n, 1);
  assert.deepEqual(states(pool), ['claimed', 'ready', 'ready']);
});

test('one address gets one sandbox: claiming again hands back the same slot, in the new role', async () => {
  const { pool } = await warmPool();

  const first = pool.claim(owner());
  const again = pool.claim({ ...owner(), role: 'teacher' });

  assert.equal(again?.slot, first?.slot);
  assert.equal(again?.slot.owner?.role, 'teacher');
  assert.equal(pool.slots.filter((slot) => slot.state === 'claimed').length, 1);
});

test('nothing to claim when every slot is taken', async () => {
  const { pool } = await warmPool();
  for (const ip of ['a', 'b', 'c']) {
    pool.claim(owner(ip));
    await settle();
  }

  assert.equal(pool.claim(owner('d')), undefined);
  assert.ok(pool.minutesUntilFree() >= 60);
});

test('the link is spent once, and only the cookie it gave opens the slot', async () => {
  const { pool } = await warmPool();
  const { slot, token } = pool.claim(owner()) ?? assert.fail();

  const secret = pool.enter(slot.n, token);

  assert.ok(secret);
  assert.equal(pool.enter(slot.n, token), undefined);
  assert.equal(pool.ownedBy(slot.n, secret), slot);
  assert.equal(pool.ownedBy(slot.n, 'guess'), undefined);
  assert.equal(pool.ownedBy(2, secret), undefined);
});

test('a link not used within two minutes opens nothing', async () => {
  const { pool, advance } = await warmPool();
  const { slot, token } = pool.claim(owner()) ?? assert.fail();

  advance(3 * 60_000);

  assert.equal(pool.enter(slot.n, token), undefined);
});

test('a visit ends after its hour, and the slot is torn down and warmed again', async () => {
  const { pool, fake, advance } = await warmPool();
  const { slot } = pool.claim(owner()) ?? assert.fail();
  const key = slot.key;

  for (let minute = 0; minute <= 61; minute += 10) {
    advance(10 * 60_000);
    pool.ownedBy(slot.n, slot.secret);
    pool.tick();
    await settle();
  }

  assert.ok(fake.events.includes('down 1'));
  assert.notEqual(slot.state, 'claimed');
  assert.notEqual(slot.key, key);
});

test('a visit ends after twenty minutes without a request', async () => {
  const { pool, advance } = await warmPool();
  const { slot } = pool.claim(owner()) ?? assert.fail();

  advance(21 * 60_000);
  pool.tick();

  assert.equal(slot.owner, undefined);
});

test('a visit is extended once, by half an hour', async () => {
  const { pool } = await warmPool();
  const { slot } = pool.claim(owner()) ?? assert.fail();
  const until = slot.expiresAt;

  assert.equal(pool.extend(slot), true);
  assert.equal(pool.extend(slot), false);
  assert.equal(slot.expiresAt, until + 30 * 60_000);
});

test('starting over hands the same visitor a fresh slot and removes the old one', async () => {
  const { pool, fake } = await warmPool();
  const { slot } = pool.claim({ ...owner(), role: 'teacher' }) ?? assert.fail();
  await settle();

  const next = pool.reset(slot);
  await settle();

  assert.notEqual(next?.slot, slot);
  assert.equal(next?.slot.owner?.role, 'teacher');
  assert.ok(fake.events.includes(`down ${slot.n}`));
});

test('a slot that fails to start is removed and not tried again at once', async () => {
  let now = 0;
  const fake = fakeSandboxes();
  fake.fail(true);
  const pool = new Pool(
    testConfig({ warm: 1, maxSlots: 1 }),
    fake.sandboxes,
    () => now,
    () => undefined,
  );

  pool.tick();
  await settle();
  pool.tick();
  await settle();

  assert.deepEqual(fake.events, ['up 1', 'down 1']);
  fake.fail(false);
  now += 2 * 60_000;
  pool.tick();
  await settle();
  assert.equal(pool.slots[0].state, 'ready');
});
