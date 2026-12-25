import {isAllowedPreviewPort, type PreviewUrl} from '@sofa/contract';

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_PATTERN = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})+$`);

/** The most characters of a domain that leave room for a label of 63 in a name of 253. */
const MAX_DOMAIN_LENGTH = 189;

/** The label of a preview's host: the preview's name, then the token of its workspace. */
const PREVIEW_LABEL_PATTERN = /^([a-z](?:[a-z0-9-]{0,28}[a-z0-9])?)-([0-9a-f]{32})$/;

/** A port of a workspace to open in a browser, as it is stored: it can be one that is refused. */
export interface Preview {
  name: string;
  port: number;
}

/** The parts of a preview's host. */
export interface PreviewHost {
  previewName: string;
  previewToken: string;
  /** The host in lowercase, without a port or a trailing dot. */
  canonicalHost: string;
}

/**
 * Returns the domain that previews are under, in lowercase and without a trailing dot, or undefined
 * if there is none.
 *
 * @throws {Error} If it is not a domain, such as a URL or a wildcard.
 */
export function parsePreviewDomain(value?: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  if (domain.length > MAX_DOMAIN_LENGTH || !DOMAIN_PATTERN.test(domain)) {
    throw new Error(
      `Invalid SOFA_PREVIEW_DOMAIN "${value}": it must be a domain such as preview.example, of at most ${MAX_DOMAIN_LENGTH} characters`,
    );
  }
  return domain;
}

/** Returns the secret addresses of a workspace's previews, without those on a port that is refused. */
export function buildPreviewUrls(
  previews: readonly Preview[],
  previewToken: string,
  previewDomain: string,
): PreviewUrl[] {
  return previews
    .filter(({port}) => isAllowedPreviewPort(port))
    .map(({name, port}) => ({name, port, url: `https://${name}-${previewToken}.${previewDomain}`}));
}

/** Returns whether a `Host` header is this domain or anything under it. */
export function isUnderDomain(hostHeader: string, domain: string): boolean {
  return `.${normalizeHost(hostHeader)}`.endsWith(`.${domain}`);
}

/** Returns the parts of the host of a preview under this domain, or null for any other host. */
export function parsePreviewHost(hostHeader: string, previewDomain: string): PreviewHost | null {
  const canonicalHost = normalizeHost(hostHeader);
  const suffix = `.${previewDomain}`;
  if (!canonicalHost.endsWith(suffix)) {
    return null;
  }
  const [, previewName, previewToken] =
    PREVIEW_LABEL_PATTERN.exec(canonicalHost.slice(0, -suffix.length)) ?? [];
  return previewName && previewToken ? {previewName, previewToken, canonicalHost} : null;
}

/** Returns a `Host` header in lowercase, without its port and then a trailing dot. */
function normalizeHost(hostHeader: string): string {
  return hostHeader.replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
}
