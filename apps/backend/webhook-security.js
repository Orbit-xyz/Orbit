const dns = require("dns").promises;
const net = require("net");
const { URL } = require("url");
const { Agent, fetch: undiciFetch } = require("undici");

/**
 * SSRF Defense and Webhook Security Scanner (#177, #485)
 *
 * Every request Orbit sends to a merchant-controlled URL goes through
 * `safeOutboundRequest`: the URL is checked, every A and AAAA record must be a
 * public address, the connection is pinned to the checked address (so a DNS
 * answer that changes after the check is never contacted), redirects are not
 * followed, and only a bounded prefix of the response body is kept.
 */

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BODY_BYTES = 4096;

const BLOCKED_IPV4_SUBNETS = [
  ["0.0.0.0", 8], // "this" network, including 0.0.0.0
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, including 255.255.255.255
];

const BLOCKED_IPV6_SUBNETS = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b::", 96], // NAT64, embeds an IPv4 address
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001::", 23], // IETF protocol assignments
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["fc00::", 7], // unique local (fc00::/8 and fd00::/8)
  ["fe80::", 10], // link-local (fe80:: to febf::)
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
];

const blockList = new net.BlockList();
for (const [address, prefix] of BLOCKED_IPV4_SUBNETS) blockList.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of BLOCKED_IPV6_SUBNETS) blockList.addSubnet(address, prefix, "ipv6");

class WebhookURLError extends Error {
  constructor(message) {
    super(message);
    this.name = "WebhookURLError";
  }
}

const stripBrackets = (host) => host.replace(/^\[/, "").replace(/\]$/, "");

/**
 * The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d, ::ffff:7f00:1)
 * or IPv4-compatible (::a.b.c.d) IPv6 address, or null. URL parsing
 * normalises every spelling of an IPv6 address to one compressed form.
 */
function embeddedIPv4(ip) {
  let normalized;
  try {
    normalized = stripBrackets(new URL(`http://[${ip}]`).hostname);
  } catch {
    return null;
  }
  const match = normalized.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!match) return null;
  const hi = parseInt(match[1], 16);
  const lo = parseInt(match[2], 16);
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
}

/**
 * Check if an IPv4 address is private/reserved. Unparseable input is treated
 * as unsafe by `isPrivateOrReservedIP`.
 */
function isPrivateIPv4(ip) {
  if (!net.isIPv4(ip)) return false;
  return blockList.check(ip, "ipv4");
}

/**
 * Check if an IPv6 address is private/reserved, including IPv4-mapped forms
 * of private IPv4 addresses.
 */
function isPrivateIPv6(ip) {
  const address = stripBrackets(ip).split("%")[0];
  if (!net.isIPv6(address)) return false;
  const v4 = embeddedIPv4(address);
  if (v4) return isPrivateIPv4(v4);
  return blockList.check(address, "ipv6");
}

/**
 * Check if an IP address (v4 or v6) is private, loopback, or reserved.
 * Anything that is not a valid IP address is treated as unsafe.
 */
function isPrivateOrReservedIP(ip) {
  const address = stripBrackets(String(ip || "")).split("%")[0];
  if (net.isIPv4(address)) return isPrivateIPv4(address);
  if (net.isIPv6(address)) return isPrivateIPv6(address);
  return true;
}

/**
 * Private targets are allowed only when explicitly enabled outside production
 * (local development against a webhook receiver on localhost).
 */
function privateTargetsAllowed() {
  return process.env.WEBHOOK_ALLOW_PRIVATE_URLS === "true" && process.env.NODE_ENV !== "production";
}

function httpsRequired() {
  return process.env.NODE_ENV === "production";
}

let hostResolverOverride = null;

/**
 * Replace DNS resolution (tests only; pass null to restore the real resolver).
 */
function setHostResolver(resolver) {
  hostResolverOverride = typeof resolver === "function" ? resolver : null;
}

/**
 * Resolve a hostname to all of its IPv4 and IPv6 addresses.
 */
async function resolveHostname(hostname) {
  if (hostResolverOverride) {
    const ips = await hostResolverOverride(hostname);
    if (!ips || ips.length === 0) throw new Error(`DNS resolution failed for ${hostname}: no records`);
    return ips;
  }
  const [v4, v6] = await Promise.allSettled([dns.resolve4(hostname), dns.resolve6(hostname)]);
  const ips = [
    ...(v4.status === "fulfilled" ? v4.value : []),
    ...(v6.status === "fulfilled" ? v6.value : []),
  ];
  if (ips.length === 0) {
    const reason = v6.status === "rejected" ? v6.reason : v4.reason;
    throw new Error(`DNS resolution failed for ${hostname}: ${reason?.message || "no records"}`);
  }
  return ips;
}

/**
 * Validate a webhook URL. Rejects non-HTTP(S) schemes, credentials in the
 * URL, and any hostname with a private, loopback, link-local or reserved
 * address among its records.
 */
async function validateWebhookURL(url, enforceHTTPS = true, { allowPrivate = privateTargetsAllowed() } = {}) {
  let parsedURL;

  try {
    parsedURL = new URL(url);
  } catch (err) {
    throw new WebhookURLError("Invalid URL format");
  }

  if (!["http:", "https:"].includes(parsedURL.protocol)) {
    throw new WebhookURLError("Only HTTP/HTTPS protocols are allowed");
  }

  if (enforceHTTPS && parsedURL.protocol !== "https:") {
    throw new WebhookURLError("Webhook URLs must use HTTPS protocol in production");
  }

  if (parsedURL.username || parsedURL.password) {
    throw new WebhookURLError("URLs with authentication credentials are not allowed");
  }

  const hostname = stripBrackets(parsedURL.hostname.toLowerCase());

  if (!allowPrivate && (hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw new WebhookURLError("Loopback addresses are not allowed");
  }

  let ips;
  if (net.isIP(hostname)) {
    ips = [hostname];
  } else {
    try {
      ips = await resolveHostname(hostname);
    } catch (err) {
      throw new WebhookURLError(`DNS resolution failed: ${err.message}`);
    }
  }

  if (!allowPrivate) {
    for (const ip of ips) {
      if (isPrivateOrReservedIP(ip)) {
        throw new WebhookURLError(
          net.isIP(hostname) && (ip.startsWith("127.") || ip === "::1")
            ? "Loopback addresses are not allowed"
            : `Private or reserved IP address detected: ${ip}`,
        );
      }
    }
  }

  return {
    valid: true,
    url: parsedURL.toString(),
    hostname,
    resolvedIPs: ips,
  };
}

/**
 * A `lookup` that always answers with the validated address, whatever the
 * hostname now resolves to.
 */
function pinnedLookup(validatedIP) {
  const family = net.isIPv6(validatedIP) ? 6 : 4;
  return (_hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "object" && options ? options : {};
    if (opts.all) return cb(null, [{ address: validatedIP, family }]);
    return cb(null, validatedIP, family);
  };
}

/**
 * An undici dispatcher whose connections go to the validated address only.
 * Node's `fetch` ignores an http(s) `agent`; a dispatcher is what it honours.
 */
function createPinnedDispatcher(validatedIP, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  return new Agent({
    connect: { lookup: pinnedLookup(validatedIP), timeout },
    connections: 1,
    pipelining: 0,
  });
}

/**
 * Read at most `maxBytes` of a response body.
 */
async function readCappedText(response, maxBytes = MAX_RESPONSE_BODY_BYTES) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, maxBytes).toString("utf8");
  }
  if (typeof response?.text === "function") {
    const text = await response.text().catch(() => "");
    return Buffer.from(String(text)).subarray(0, maxBytes).toString("utf8");
  }
  return "";
}

/**
 * The one way to send a request to a merchant-controlled URL. Validates the
 * URL and its DNS records at call time, pins the connection to the checked
 * address, refuses redirects and caps the stored response body.
 *
 * Throws `WebhookURLError` when the URL is not allowed; network errors and
 * timeouts reject as usual.
 */
async function safeOutboundRequest(url, options = {}) {
  const {
    method = "POST",
    headers = {},
    body,
    timeout = DEFAULT_TIMEOUT_MS,
    enforceHTTPS = httpsRequired(),
    allowPrivate = privateTargetsAllowed(),
    fetchImpl,
    maxResponseBytes = MAX_RESPONSE_BODY_BYTES,
  } = options;

  const validation = await validateWebhookURL(url, enforceHTTPS, { allowPrivate });
  const dispatcher = createPinnedDispatcher(validation.resolvedIPs[0], { timeout });
  const impl = typeof fetchImpl === "function" && fetchImpl !== globalThis.fetch ? fetchImpl : undiciFetch;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await impl(url, {
      method,
      headers,
      body,
      signal: controller.signal,
      redirect: "error",
      dispatcher,
    });
    return {
      ok: Boolean(response.ok),
      status: response.status,
      statusText: response.statusText,
      headers: typeof response.headers?.entries === "function" ? Object.fromEntries(response.headers.entries()) : {},
      body: await readCappedText(response, maxResponseBytes),
    };
  } finally {
    clearTimeout(timeoutId);
    dispatcher.close().catch(() => {});
  }
}

/**
 * Dispatch a JSON webhook with SSRF protection. Kept for existing callers.
 */
async function dispatchSecureWebhook(url, payload, options = {}) {
  const { headers = {}, timeout = DEFAULT_TIMEOUT_MS, enforceHTTPS = true, fetchImpl } = options;

  try {
    const result = await safeOutboundRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
      timeout,
      enforceHTTPS,
      fetchImpl,
      allowPrivate: options.allowPrivate,
    });
    return {
      success: result.ok,
      status: result.status,
      statusText: result.statusText,
      body: result.body,
    };
  } catch (err) {
    if (err instanceof WebhookURLError) {
      throw new Error(`Webhook URL validation failed: ${err.message}`);
    }
    if (err?.name === "AbortError") {
      throw new Error("Webhook request timeout");
    }
    throw new Error(`Webhook dispatch failed: ${err.message}`);
  }
}

/**
 * Turn the outcome of a delivery attempt into the fields stored with it.
 * Blocked URLs and network errors are failed attempts, never thrown.
 */
async function deliverToMerchantURL(url, { headers, body, fetchImpl, timeout = DEFAULT_TIMEOUT_MS }) {
  try {
    const result = await safeOutboundRequest(url, { method: "POST", headers, body, fetchImpl, timeout });
    return { ok: result.ok, responseStatus: result.status, responseBody: result.body, responseHeaders: result.headers || {} };
  } catch (err) {
    if (err instanceof WebhookURLError) {
      return { ok: false, responseStatus: 0, responseBody: `Blocked: ${err.message}`, blocked: true };
    }
    return {
      ok: false,
      responseStatus: 0,
      responseBody: err?.name === "AbortError" ? "Request timed out" : (err?.message || "Connection error").slice(0, MAX_RESPONSE_BODY_BYTES),
    };
  }
}

/**
 * Test webhook endpoint security (for unit tests)
 */
async function testWebhookSecurity(url) {
  try {
    const validation = await validateWebhookURL(url, false);
    return {
      safe: true,
      ...validation,
    };
  } catch (err) {
    return {
      safe: false,
      error: err.message,
    };
  }
}

module.exports = {
  validateWebhookURL,
  dispatchSecureWebhook,
  safeOutboundRequest,
  deliverToMerchantURL,
  createPinnedDispatcher,
  pinnedLookup,
  readCappedText,
  isPrivateOrReservedIP,
  resolveHostname,
  setHostResolver,
  privateTargetsAllowed,
  testWebhookSecurity,
  WebhookURLError,
  MAX_RESPONSE_BODY_BYTES,
  // Export for testing
  isPrivateIPv4,
  isPrivateIPv6,
};
