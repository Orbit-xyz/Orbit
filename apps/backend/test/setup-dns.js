// Tests never reach real DNS (#485). Webhook URLs used in tests resolve to a
// public address, except hostnames that are meant to be
// internal, which resolve to private addresses so the SSRF guard rejects them.
import { afterEach } from 'vitest';
import { createRequire } from 'module';

// The app loads webhook-security through Node's require, so configure that
// instance rather than a separately transformed copy.
const { setHostResolver } = createRequire(import.meta.url)('../webhook-security.js');

export const PUBLIC_TEST_IP = '93.184.216.34';

const resolver = async (hostname) => {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return ['127.0.0.1'];
  if (host.endsWith('.internal') || host.endsWith('.local')) return ['10.0.0.1'];
  if (host.endsWith('.invalid')) return [];
  return [PUBLIC_TEST_IP];
};

setHostResolver(resolver);
afterEach(() => setHostResolver(resolver));
