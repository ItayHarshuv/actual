import { randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

import { loadEnableBankingCredentials, loadN26Config } from './config.js';
import { createEnableBankingClient } from './enable-banking.js';
import { readN26Transactions } from './n26-source.js';

export async function authorizeN26(country: string, redirectUrl: string) {
  const redirect = new URL(redirectUrl);
  if (
    redirect.protocol !== 'https:' ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash
  ) {
    throw new Error(
      'Provide the registered HTTPS redirect URL with no query string or fragment',
    );
  }
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new Error('Provide the two-letter uppercase N26 country code');
  }

  const request = createEnableBankingClient(loadEnableBankingCredentials());
  const institutions = (await request(
    `/aspsps?country=${country}&psu_type=personal`,
  )) as {
    aspsps: Array<{
      name: string;
      country: string;
      maximum_consent_validity: number;
    }>;
  };
  const n26 = institutions.aspsps.find(bank => /^N26(?:$|\s)/i.test(bank.name));
  if (
    !n26 ||
    !Number.isFinite(n26.maximum_consent_validity) ||
    n26.maximum_consent_validity < 600
  ) {
    throw new Error(
      'Enable Banking did not return N26 with a usable consent duration for this country',
    );
  }

  const state = randomUUID();
  const validUntil = new Date(
    Date.now() + (n26.maximum_consent_validity - 60) * 1000,
  ).toISOString();
  const authorization = (await request('/auth', {
    aspsp: { name: n26.name, country: n26.country },
    access: { valid_until: validUntil },
    state,
    redirect_url: redirect.href,
    psu_type: 'personal',
  })) as { url: string };
  console.log(
    `Open this URL in your browser and approve read-only N26 access:\n${authorization.url}`,
  );
  const input = createInterface({ input: stdin, output: stdout });
  try {
    let callback: URL;
    try {
      callback = new URL(
        await input.question('Paste the redirected URL here: '),
      );
    } catch {
      throw new Error('The authorization callback was not a valid URL');
    }

    const code = callback.searchParams.get('code');
    if (
      callback.origin !== redirect.origin ||
      callback.pathname !== redirect.pathname ||
      callback.searchParams.get('state') !== state ||
      !code
    ) {
      throw new Error(
        'The authorization callback did not match this N26 session',
      );
    }
    const session = (await request('/sessions', { code })) as {
      accounts: Array<{
        uid: string;
        currency?: string;
        account_id?: { iban?: string };
      }>;
    };
    const eurAccounts = session.accounts.filter(
      account => account.currency === 'EUR',
    );
    if (eurAccounts.length === 0) {
      throw new Error('The approved N26 session exposed no EUR accounts');
    }
    for (const account of eurAccounts) {
      console.log(
        JSON.stringify({
          accountUid: account.uid,
          ibanLastFour: account.account_id?.iban?.slice(-4),
        }),
      );
    }
  } finally {
    input.close();
  }
}

export async function probeN26() {
  const config = loadN26Config();
  if (!config) {
    throw new Error('Set N26_IMPORTER_CONFIG before running the N26 probe');
  }
  const { transactions, hasEurBalance } = await readN26Transactions(config);
  console.log(
    JSON.stringify({
      event: 'n26_probe',
      source: config.source.kind,
      bookedTransactions: transactions.length,
      hasEurBalance,
    }),
  );
}
