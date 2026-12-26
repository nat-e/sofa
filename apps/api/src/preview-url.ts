import {
  isAllowedPreviewPort,
  type Preview,
  PreviewNameSchema,
  type PreviewUrl,
} from '@sofa/contract';

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_PATTERN = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})+$`);

/** The most characters of the name of a host. */
const MAX_HOST_LENGTH = 253;

/** The most characters of a domain that leave room for a label of 63 in a name of 253. */
const MAX_DOMAIN_LENGTH = 189;

/** The label of a preview's host: the preview's name, then the token of its workspace. */
const PREVIEW_LABEL_PATTERN = /^(.+)-([0-9a-f]{32})$/;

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

/**
 * Returns the host that webhooks come to, in the form of `normalizeHost`, or undefined if there is none.
 * It can be under the domain of previews, but not look like one.
 *
 * @throws {Error} If it is not a host, or is that of previews.
 */
export function parseWebhookHost(value?: string, previewDomain?: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  if (host.length > MAX_HOST_LENGTH || !DOMAIN_PATTERN.test(host)) {
    throw new Error(
      `Invalid SOFA_WEBHOOK_HOST "${value}": it must be a host such as sofa.example, without a scheme, port or path`,
    );
  }
  if (host === previewDomain || matchPreviewHost(host, previewDomain).host !== null) {
    throw new Error(`Invalid SOFA_WEBHOOK_HOST "${value}": previews use this host`);
  }
  return host;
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

/** The result of matching a `Host` header against the preview domain. */
interface PreviewHostMatch {
  /** Whether it is the domain of previews or anything under it. */
  isUnderDomain: boolean;
  /** The parts of the host, or null if it cannot be a preview's. */
  host: PreviewHost | null;
}

/** Compares a `Host` header with the domain that previews are under, which no host is without one. */
export function matchPreviewHost(hostHeader = '', previewDomain?: string): PreviewHostMatch {
  const canonicalHost = normalizeHost(hostHeader);
  if (previewDomain === undefined || !`.${canonicalHost}`.endsWith(`.${previewDomain}`)) {
    return {isUnderDomain: false, host: null};
  }
  const label = canonicalHost.slice(0, -`.${previewDomain}`.length);
  const [, previewName = '', previewToken] = PREVIEW_LABEL_PATTERN.exec(label) ?? [];
  const isPreview = previewToken && PreviewNameSchema.safeParse(previewName).success;
  return {isUnderDomain: true, host: isPreview ? {previewName, previewToken, canonicalHost} : null};
}

/** Returns a `Host` header in lowercase, without its port and then a trailing dot. */
export function normalizeHost(hostHeader: string): string {
  return hostHeader.replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
}
