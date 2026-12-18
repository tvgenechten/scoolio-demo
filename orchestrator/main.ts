import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { join } from 'node:path';
import { apiClient } from './api.ts';
import { configFrom } from './config.ts';
import { dockerSandboxes, storedBytes, webOf } from './docker.ts';
import { gateway } from './gateway.ts';
import { Pool } from './pool.ts';
import { prefer, seed } from './seed.ts';

/** The demo server (ADR-0048, README.md): the pool of sandboxes and the gateway to them. */

const config = configFrom(process.env);
const composeFile =
  process.env.SANDBOX_COMPOSE ?? join(import.meta.dirname, '..', 'sandbox', 'compose.yml');
/** Above this a sandbox is removed, whatever its time: the uploads' limits are the first line. */
const MAX_STORED_BYTES = 3 * 1024 ** 3;

const apiOf = (n: number, key: string) => {
  const { host, port } = webOf(n);
  return apiClient(`http://${host}:${port}`, key);
};
const pool = new Pool(
  config,
  dockerSandboxes(config, composeFile, (n, key) => seed(apiOf(n, key))),
);

const landingPage = readFileSync(join(import.meta.dirname, 'landing', 'index.html'), 'utf8')
  .replace('__TURNSTILE_SITEKEY__', config.turnstileSitekey)
  // Into a script: `<` escaped, so no label can close it.
  .replace(
    '__PORTFOLIOS__',
    JSON.stringify(Object.fromEntries(config.portfolios)).replaceAll('<', '\\u003c'),
  );

const gate = gateway({
  config,
  pool,
  landingPage,
  web: webOf,
  prefer: (slot, lang) => prefer(apiOf(slot.n, slot.key), lang),
  async verifyTurnstile(token, ip) {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: config.turnstileSecret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok && ((await response.json()) as { success?: boolean }).success === true;
  },
});

await pool.start();
pool.tick();
setInterval(() => pool.tick(), 10_000);
setInterval(async () => {
  for (const slot of pool.slots.filter((candidate) => candidate.state === 'claimed')) {
    if ((await storedBytes(slot.n)) > MAX_STORED_BYTES) pool.release(slot);
  }
}, 5 * 60_000);

// Behind the tunnel it speaks plain HTTP. On a laptop it needs TLS of its own, since the SPA puts
// https:// in front of its identity provider (frontend/docker/entrypoint.sh).
const { TLS_CERT, TLS_KEY } = process.env;
const server =
  TLS_CERT && TLS_KEY
    ? createTlsServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, gate.request)
    : createServer(gate.request);
server.on('upgrade', gate.upgrade).listen(config.port, () => {
  console.log(
    `demo orchestrator on :${config.port}, ${config.maxSlots} slots, ${config.warm} warm`,
  );
});
