import { request as forward, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { FakeAuth0 } from '../scoolio/e2e/fake-auth0/fake-auth0.ts';
import {
  accounts,
  type Config,
  isRole,
  type Language,
  type Role,
  slotHost,
  slotOrigin,
} from './config.ts';
import type { Pool, Slot } from './pool.ts';

const OWNER_COOKIE = 'demo_owner';
const IDENTITY_PATHS = new Set(['/authorize', '/u/login', '/oauth/token', '/v2/logout']);
const MAX_BODY = 4096;

export interface GatewayDependencies {
  readonly config: Config;
  readonly pool: Pool;
  readonly landingPage: string;
  /** Cloudflare's answer on the challenge the landing page solved. */
  verifyTurnstile(token: string, ip: string): Promise<boolean>;
  /** Puts every demo account of a slot in the visitor's language. */
  prefer(slot: Slot, lang: Language): Promise<void>;
  /** Where a slot's web container answers. */
  web(n: number): { host: string; port: number };
}

/**
 * The only way in to the demo server (ADR-0048). The landing host hands out sandboxes; each slot
 * host serves only the browser holding its owner's cookie, answers the identity provider's paths
 * itself, and passes the rest, WebSockets included, to the slot's own web container.
 */
export function gateway(deps: GatewayDependencies) {
  const { config, pool } = deps;
  const identities = new Map<number, { key: string; provider: FakeAuth0 }>();
  const slotNumber = (host: string | undefined): number | undefined => {
    const n = deps.pool.slots.findIndex((slot) => slotHost(config, slot.n) === host) + 1;
    return n || undefined;
  };
  const identityOf = (slot: Slot) => {
    const known = identities.get(slot.n);
    if (known?.key === slot.key) return known.provider;
    // Signs in whoever reached it as the role the owner chose: only the owner gets this far.
    const provider = new FakeAuth0(slotOrigin(config, slot.n), slot.key, () =>
      accounts.get(slot.owner?.role ?? 'parent'),
    );
    identities.set(slot.n, { key: slot.key, provider });
    return provider;
  };
  const enterLink = (slot: Slot, token: string) =>
    `${slotOrigin(config, slot.n)}/demo/enter?t=${encodeURIComponent(token)}`;
  const landing = (query = '') => `${config.scheme}://${config.landingHost}/${query}`;

  async function onLanding(request: IncomingMessage, response: ServerResponse, url: URL) {
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /') return send(response, 200, 'text/html', deps.landingPage);
    if (route === 'GET /health') {
      const states = Object.groupBy(pool.slots, (slot) => slot.state);
      const counts = Object.fromEntries(
        Object.entries(states).map(([state, slots]) => [state, slots?.length]),
      );
      return json(response, 200, counts);
    }
    if (route !== 'POST /start') return send(response, 404, 'text/plain', 'Not found.');

    const body = await readJson(request);
    const ip = clientIp(request);
    if (!body || !isRole(body.role) || typeof body.turnstile !== 'string') {
      return json(response, 400, { error: 'Expected a role and the challenge.' });
    }
    if (!(await deps.verifyTurnstile(body.turnstile, ip))) {
      return json(response, 403, { error: 'The challenge was not passed.' });
    }
    const lang: Language = body.lang === 'en' ? 'en' : 'nl';
    const back = typeof body.ref === 'string' ? (config.portfolios.get(body.ref) ?? null) : null;
    const claimed = pool.claim({ ip, role: body.role as Role, lang, back });
    if (!claimed) return json(response, 503, { retryMinutes: pool.minutesUntilFree() });
    // Every time: the same address may come back for its sandbox in the other language.
    await deps.prefer(claimed.slot, lang).catch(() => undefined);
    return json(response, 200, { url: enterLink(claimed.slot, claimed.token) });
  }

  async function onSlot(n: number, request: IncomingMessage, response: ServerResponse, url: URL) {
    if (url.pathname === '/demo/enter') {
      const secret = pool.enter(n, url.searchParams.get('t') ?? '');
      if (!secret) return redirect(response, landing('?expired=1'));
      response.setHeader('Set-Cookie', ownerCookie(secret, config.scheme === 'https'));
      return redirect(response, '/');
    }
    const slot = pool.ownedBy(n, cookie(request, OWNER_COOKIE));
    if (!slot?.owner) {
      return url.pathname.startsWith('/demo/')
        ? json(response, 410, { error: 'This sandbox is gone, or is not yours.' })
        : redirect(response, landing('?expired=1'));
    }
    const route = `${request.method} ${url.pathname}`;
    if (IDENTITY_PATHS.has(url.pathname)) return identityOf(slot).handle(request, response);
    if (route === 'GET /demo/status') {
      return json(response, 200, {
        role: slot.owner.role,
        expiresAt: new Date(slot.expiresAt).toISOString(),
        canExtend: !slot.extended,
        back: slot.owner.back,
      });
    }
    if (route === 'POST /demo/extend') return empty(response, pool.extend(slot) ? 204 : 409);
    if (route === 'POST /demo/role') {
      const body = await readJson(request);
      if (!isRole(body?.role)) return json(response, 400, { error: 'Unknown role.' });
      slot.owner.role = body.role;
      return empty(response, 204);
    }
    if (route === 'POST /demo/reset') {
      const next = pool.reset(slot);
      if (!next) return json(response, 503, { retryMinutes: pool.minutesUntilFree() });
      return json(response, 200, { url: enterLink(next.slot, next.token) });
    }
    proxy(request, response, deps.web(n), config.scheme);
  }

  return {
    async request(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const host = request.headers.host;
      const url = new URL(request.url ?? '/', `http://${host ?? 'localhost'}`);
      try {
        if (host === config.landingHost) return await onLanding(request, response, url);
        const n = slotNumber(host);
        if (n) return await onSlot(n, request, response, url);
        send(response, 404, 'text/plain', 'Not a host of the demo.');
      } catch (error) {
        console.error(error);
        if (!response.headersSent) send(response, 500, 'text/plain', 'Something went wrong.');
        else response.end();
      }
    },

    /** The live updates' WebSocket, for the owner only, piped as it is to the web container. */
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
      const n = slotNumber(request.headers.host);
      if (!n || !pool.ownedBy(n, cookie(request, OWNER_COOKIE))) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const { host, port } = deps.web(n);
      const upstream = connect(port, host, () => {
        const headers = [];
        for (let i = 0; i < request.rawHeaders.length; i += 2) {
          headers.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
        }
        upstream.write(
          `${request.method} ${request.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`,
        );
        upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    },
  };
}

function proxy(
  request: IncomingMessage,
  response: ServerResponse,
  target: { host: string; port: number },
  scheme: string,
): void {
  const upstream = forward(
    {
      ...target,
      method: request.method,
      path: request.url,
      headers: { ...request.headers, 'x-forwarded-proto': scheme },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on('error', () => {
    if (!response.headersSent) send(response, 502, 'text/plain', 'The sandbox is not answering.');
    else response.end();
  });
  request.pipe(upstream);
}

/** Behind the Cloudflare tunnel every request comes from cloudflared, which names the visitor. */
function clientIp(request: IncomingMessage): string {
  const header = request.headers['cf-connecting-ip'];
  return (Array.isArray(header) ? header[0] : header) ?? request.socket.remoteAddress ?? '';
}

function ownerCookie(secret: string, secure: boolean): string {
  return `${OWNER_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  return request.headers.cookie
    ?.split(';')
    .map((pair) => pair.trim().split('='))
    .find(([key]) => key === name)?.[1];
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_BODY) return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function send(response: ServerResponse, status: number, type: string, body: string): void {
  response
    .writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' })
    .end(body);
}

const json = (response: ServerResponse, status: number, body: unknown) =>
  send(response, status, 'application/json', JSON.stringify(body));

function empty(response: ServerResponse, status: number): void {
  response.writeHead(status).end();
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }).end();
}
