import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { after, test } from 'node:test';
import { gateway } from './gateway.ts';
import { Pool } from './pool.ts';
import { fakeSandboxes, settle, testConfig } from './test-support.ts';

/** The web container of every slot: echoes what reached it, and answers an upgrade. */
const web = createServer((req, res) =>
  res.end(`web ${req.url} ${req.headers['x-forwarded-proto']}`),
)
  .on('upgrade', (_req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\nhello'))
  .listen(0);
const webPort = (web.address() as AddressInfo).port;

const config = testConfig({ maxSlots: 10 });
const pool = new Pool(config, fakeSandboxes().sandboxes, Date.now, () => undefined);
let challengePasses = true;
const preferred: string[] = [];
const gate = gateway({
  config,
  pool,
  landingPage: '<h1>landing</h1>',
  web: () => ({ host: '127.0.0.1', port: webPort }),
  verifyTurnstile: async () => challengePasses,
  prefer: async (_slot, lang) => void preferred.push(lang),
});
const server = createServer(gate.request).on('upgrade', gate.upgrade).listen(0);
const port = (server.address() as AddressInfo).port;
after(() => {
  server.close();
  web.close();
});
pool.tick();
await settle();

/** fetch cannot set Host, so this speaks HTTP itself. */
function call(
  host: string,
  path: string,
  options: { method?: string; body?: unknown; cookie?: string; ip?: string } = {},
) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>((resolve, reject) => {
    const req = request(
      {
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          host,
          ...(options.cookie ? { cookie: options.cookie } : {}),
          'cf-connecting-ip': options.ip ?? '203.0.113.9',
          'content-type': 'application/json',
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

/** Starts a demo, and lets the pool warm the slot that replaces it. */
async function start(body: Record<string, unknown>, ip = '203.0.113.9') {
  const started = await call('demo.localhost', '/start', {
    method: 'POST',
    body: { turnstile: 't', ...body },
    ip,
  });
  await settle();
  return started;
}

/** Starts a demo and follows its link: the slot's host and the owner's cookie. */
async function visit(role = 'parent', ip = '203.0.113.9', extra: Record<string, unknown> = {}) {
  const started = await start({ role, ...extra }, ip);
  const link = new URL(JSON.parse(started.body).url);
  const entered = await call(link.host, link.pathname + link.search);
  const cookie = String(entered.headers['set-cookie']).split(';')[0];
  return { host: link.host, cookie, entered };
}

test('the landing host serves the landing page', async () => {
  const page = await call('demo.localhost', '/');

  assert.equal(page.status, 200);
  assert.match(page.body, /landing/);
});

test('a start without the challenge passed is refused', async () => {
  challengePasses = false;
  const refused = await start({ role: 'parent' }, '198.51.100.1');
  challengePasses = true;

  assert.equal(refused.status, 403);
});

test('a start with an unknown role is refused', async () => {
  assert.equal((await start({ role: 'root' })).status, 400);
});

test('the link sets an HttpOnly owner cookie and opens the sandbox, proxied to its web container', async () => {
  const { host, cookie, entered } = await visit();

  assert.equal(entered.status, 302);
  assert.match(String(entered.headers['set-cookie']), /HttpOnly; SameSite=Lax/);
  const page = await call(host, '/posts?x=1', { cookie });
  assert.equal(page.body, 'web /posts?x=1 http');
});

test('without the owner cookie a page leads back to the landing, and the demo API answers 410', async () => {
  const { host } = await visit();

  const page = await call(host, '/');
  const status = await call(host, '/demo/status', { cookie: 'demo_owner=guess' });

  assert.equal(page.status, 302);
  assert.equal(page.headers.location, 'http://demo.localhost/?expired=1');
  assert.equal(status.status, 410);
});

test('the status names the role, the time left and the portfolio of a known ref only', async () => {
  const known = await visit('teacher', '198.51.100.2', { ref: 'tibo' });
  const unknown = await visit('teacher', '198.51.100.3', { ref: 'evil' });

  const status = JSON.parse(
    (await call(known.host, '/demo/status', { cookie: known.cookie })).body,
  );
  const other = JSON.parse(
    (await call(unknown.host, '/demo/status', { cookie: unknown.cookie })).body,
  );

  assert.equal(status.role, 'teacher');
  assert.equal(status.canExtend, true);
  assert.deepEqual(status.back, { url: 'https://portfolio.example/', label: 'Tibo' });
  assert.equal(other.back, null);
});

test('the identity provider signs the owner in as the role they switched to', async () => {
  const { host, cookie } = await visit('parent', '198.51.100.4');
  await call(host, '/demo/role', { method: 'POST', body: { role: 'secretary' }, cookie });
  const query = new URLSearchParams({
    redirect_uri: `http://${host}/`,
    code_challenge: 'x',
    code_challenge_method: 'S256',
    client_id: 'spa',
  });

  const authorized = await call(host, `/authorize?${query}`, { cookie });
  const status = JSON.parse((await call(host, '/demo/status', { cookie })).body);

  assert.equal(authorized.status, 302);
  assert.match(String(authorized.headers.location), /code=/);
  assert.equal(status.role, 'secretary');
});

test("the accounts follow the visitor's language, also when they come back in another", async () => {
  preferred.length = 0;
  await start({ role: 'parent', lang: 'en' }, '198.51.100.5');
  await start({ role: 'parent', lang: 'nl' }, '198.51.100.5');

  assert.deepEqual(preferred, ['en', 'nl']);
});

test('the live updates socket is passed through for the owner only', async () => {
  const { host, cookie } = await visit('parent', '198.51.100.6');
  const upgrade = (withCookie: boolean) =>
    new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(
          `GET /hubs/live HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${withCookie ? `Cookie: ${cookie}\r\n` : ''}\r\n`,
        ),
      );
      let answer = '';
      socket.on('data', (chunk) => (answer += chunk));
      socket.on('close', () => resolve(answer));
    });

  assert.match(await upgrade(true), /101 Switching Protocols[\s\S]*hello/);
  assert.match(await upgrade(false), /403 Forbidden/);
});

test('a host that is not the demo answers 404', async () => {
  assert.equal((await call('evil.example', '/')).status, 404);
});
