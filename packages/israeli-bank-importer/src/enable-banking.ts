import { createPrivateKey, sign } from 'node:crypto';

import type { EnableBankingCredentials } from './types.js';

const apiHost = 'api.enablebanking.com';

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function createEnableBankingClient(
  credentials: EnableBankingCredentials,
) {
  const privateKey = createPrivateKey(credentials.privateKey);
  const header = encode({ typ: 'JWT', alg: 'RS256', kid: credentials.appId });

  return async function request(path: string, body?: object): Promise<unknown> {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({
      iss: 'enablebanking.com',
      aud: apiHost,
      iat,
      exp: iat + 300,
    });
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      privateKey,
    );
    const response = await fetch(`https://${apiHost}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${header}.${payload}.${signature.toString('base64url')}`,
        Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) {
        throw new Error(
          `Enable Banking returned HTTP ${response.status}. Check the application key and renew N26 consent if it expired.`,
        );
      }
      throw new Error(`Enable Banking returned HTTP ${response.status}`);
    }
    return response.json();
  };
}
