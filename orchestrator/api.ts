import { api } from '../scoolio/e2e/fake-auth0/fake-auth0.ts';
import { signHs256 } from '../scoolio/e2e/fake-auth0/tokens.ts';
import { accounts, type Role } from './config.ts';

export type Call = <T = unknown>(
  as: Role,
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;

/**
 * Calls a sandbox's API as one of its accounts, with a token signed by the sandbox's own key,
 * the way the visitor's browser will: the same subject, so the account it links is theirs.
 */
export function apiClient(base: string, signingKey: string): Call {
  const key = Buffer.from(signingKey, 'base64');
  return async <T>(as: Role, method: string, path: string, body?: unknown): Promise<T> => {
    const email = accounts.get(as) ?? '';
    const now = Math.floor(Date.now() / 1000);
    const token = signHs256(
      {
        sub: `fake|${email}`,
        iat: now,
        exp: now + 600,
        iss: api.issuer,
        aud: api.audience,
        [`${api.claims}email`]: email,
        [`${api.claims}email_verified`]: true,
      },
      key,
    );
    const form = body instanceof FormData;
    const response = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined || form ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`${method} ${path} as ${as}: ${response.status} ${await response.text()}`);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
}
