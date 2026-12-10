export const DEFAULT_PUBLIC_BASE_URL = 'https://metadata.ens.domains';

/**
 * The origin the metadata's own links (`image`, `image_url`,
 * `background_image`) point at, from a PUBLIC_BASE_URL value: an https URL (or
 * http on localhost, for local dev), reduced to its origin. Unset keeps the
 * default; anything else is ignored with a warning.
 *
 * The links never come from the request's host. Metadata is cached in KV and
 * served to every host, so links built from the host of the request that filled
 * the entry would send every client to whatever host that was: a Version URL,
 * a Preview, or workers.dev.
 */
export function parsePublicBaseUrl(value: string | undefined): string {
  if (value === undefined || value.trim() === '') return DEFAULT_PUBLIC_BASE_URL;
  const url = URL.parse(value.trim());
  if (url?.protocol === 'https:') return url.origin;
  if (url?.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.origin;
  console.warn(`[config] ignoring PUBLIC_BASE_URL=${JSON.stringify(value)}: expected an https URL`);
  return DEFAULT_PUBLIC_BASE_URL;
}
