/**
 * Strict per-request Content Security Policy builder for Next.js Proxy.
 * Eliminates 'unsafe-inline' from script-src using cryptographic nonces + 'strict-dynamic'.
 */

export function normalizeOriginUrl(rawValue: string | undefined): URL | null {
  if (!rawValue) return null;
  const cleaned = rawValue
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  if (!cleaned) return null;

  const withScheme = /^https?:\/\//i.test(cleaned)
    ? cleaned
    : /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(cleaned)
      ? `http://${cleaned}`
      : `https://${cleaned}`;

  try {
    return new URL(withScheme);
  } catch {
    return null;
  }
}

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface BuildCspOptions {
  nonce: string;
  isProduction: boolean;
  publicApiUrl?: string;
}

export function buildContentSecurityPolicy({
  nonce,
  isProduction,
  publicApiUrl,
}: BuildCspOptions): string {
  const parsedApiUrl = normalizeOriginUrl(publicApiUrl);
  const devLoopbackOrigins = isProduction
    ? []
    : [
        "http://localhost:8000",
        "http://127.0.0.1:8000",
        "http://localhost:8001",
        "http://127.0.0.1:8001",
      ];

  const scriptSrc = isProduction
    ? `'self' 'nonce-${nonce}' 'strict-dynamic'`
    : `'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`;

  const connectSrc = Array.from(
    new Set([
      "'self'",
      ...devLoopbackOrigins,
      ...(parsedApiUrl ? [parsedApiUrl.origin] : []),
    ])
  ).join(" ");

  const imgSrc = Array.from(
    new Set([
      "'self'",
      "data:",
      "blob:",
      ...devLoopbackOrigins,
      ...(parsedApiUrl ? [parsedApiUrl.origin] : []),
    ])
  ).join(" ");

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    `img-src ${imgSrc}`,
    "font-src 'self' data: https://fonts.gstatic.com",
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}
