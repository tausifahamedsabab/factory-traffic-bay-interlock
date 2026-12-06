/**
 * CORS origin policy.
 *
 * Allowed origins are:
 * - any exact origin listed in CORS_ORIGIN (comma-separated; a single
 *   origin keeps working exactly as before), and
 * - Vercel preview deployments for this project and account only:
 *   https://factory-traffic-bay-interlock-<deployment-id>-tausifahamed.vercel.app
 *
 * Wildcards and arbitrary *.vercel.app origins are intentionally not allowed.
 */
export const VERCEL_PREVIEW_ORIGIN_PATTERN =
  /^https:\/\/factory-traffic-bay-interlock-[a-z0-9]+-tausifahamed\.vercel\.app$/;

export function parseConfiguredOrigins(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function isAllowedCorsOrigin(
  origin: string | undefined | null,
  configuredOrigins: readonly string[],
): boolean {
  // Non-browser requests (no Origin header) behave as before: the request
  // proceeds; CORS headers simply are not applied by the cors middleware.
  if (!origin) return true;
  if (configuredOrigins.includes(origin)) return true;
  return VERCEL_PREVIEW_ORIGIN_PATTERN.test(origin);
}
