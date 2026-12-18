import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { type Config, slotHost, slotOrigin } from './config.ts';
import type { Sandboxes } from './pool.ts';

const run = promisify(execFile);
const project = (n: number) => `demo-s${n}`;
const secret = () => randomBytes(24).toString('hex');
const key = () => randomBytes(32).toString('base64');

/**
 * The stacks of `../sandbox/compose.yml`, one compose project per slot. Every argument comes
 * from this file or a slot number, never from a visitor, and nothing runs through a shell.
 */
export function dockerSandboxes(
  config: Config,
  composeFile: string,
  seed: Sandboxes['seed'],
): Sandboxes {
  const compose = (n: number, signingKey: string, args: string[], timeoutMs: number) =>
    run('docker', ['compose', '-p', project(n), '-f', composeFile, ...args], {
      env: {
        ...process.env,
        SLOT_HOST: slotHost(config, n),
        SLOT_ORIGIN: slotOrigin(config, n),
        SIGNING_KEY: signingKey,
        DB_PASSWORD: secret(),
        STORAGE_SECRET: secret(),
        BROKER_PASSWORD: secret(),
        MEDIA_KEY: key(),
        CERTIFICATE_KEY: key(),
        STRIPE_TEST_KEY: config.stripeTestKey,
      },
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });

  return {
    prepare: async () => {
      await compose(0, key(), ['pull', '--quiet', '--ignore-pull-failures'], 30 * 60_000);
    },
    up: async (n, signingKey) => {
      await compose(n, signingKey, ['up', '-d', '--wait', '--quiet-pull'], 10 * 60_000);
    },
    seed,
    // The file still needs every variable to parse, even to take the stack down.
    down: async (n) => {
      await compose(n, key(), ['down', '-v', '--remove-orphans', '--timeout', '5'], 5 * 60_000);
    },
  };
}

/** How much the photos and videos of a slot take on disk, in bytes; 0 when it cannot tell. */
export async function storedBytes(n: number): Promise<number> {
  try {
    const { stdout } = await run(
      'docker',
      ['exec', `${project(n)}-storage-1`, 'du', '-sk', '/data'],
      {
        timeout: 60_000,
      },
    );
    return Number.parseInt(stdout, 10) * 1024 || 0;
  } catch {
    return 0;
  }
}

/** Where the orchestrator reaches the web container of a slot, on the demo-edge network. */
export const webOf = (n: number) => ({ host: `${project(n)}-web-1`, port: 80 });
