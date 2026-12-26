import {describe, expect, it} from 'vitest';
import {PREVIEW_TOKEN} from '../test/fixtures.ts';
import {
  buildPreviewUrls,
  matchPreviewHost,
  parsePreviewDomain,
  parseWebhookHost,
} from './preview-url.ts';

const DOMAIN = 'preview.example';
/** The longest domain with room for the label of a preview. */
const LONG_DOMAIN = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(61)}`;

describe('parsePreviewDomain', () => {
  it.each([
    ['preview.example', 'preview.example'],
    [' Preview.EXAMPLE.\n', 'preview.example'],
    ['a-1.b.c', 'a-1.b.c'],
    [LONG_DOMAIN, LONG_DOMAIN],
    [undefined, undefined],
  ])('accepts %j', (value, domain) => {
    expect(parsePreviewDomain(value)).toBe(domain);
  });

  it.each([
    '',
    '.',
    'example',
    'example.',
    'preview.example..',
    '.preview.example',
    '*.preview.example',
    'https://preview.example',
    'preview.example:443',
    'preview.example/',
    'pre_view.example',
    '-a.example',
    'a-.example',
    `${'a'.repeat(64)}.example`,
    `${LONG_DOMAIN}c`,
  ])('rejects %j', value => {
    expect(() => parsePreviewDomain(value)).toThrow('Invalid SOFA_PREVIEW_DOMAIN');
  });
});

describe('parseWebhookHost', () => {
  it.each([
    [undefined, undefined],
    [' Sofa.Preview.Example.\n', 'sofa.preview.example'],
    ['web-1.preview.example', 'web-1.preview.example'],
    ['sofa.other.example', 'sofa.other.example'],
  ])('accepts %j', (value, host) => {
    expect(parseWebhookHost(value, DOMAIN)).toBe(host);
    expect(parseWebhookHost(value)).toBe(host);
  });

  it.each([
    '',
    'sofa',
    '*.example',
    'https://sofa.example',
    'sofa.example:443',
    'sofa.example/webhooks',
    `${'a.'.repeat(127)}example`,
  ])('rejects %j', value => {
    expect(() => parseWebhookHost(value, DOMAIN)).toThrow('Invalid SOFA_WEBHOOK_HOST');
  });

  it.each([DOMAIN, `Web-${PREVIEW_TOKEN}.${DOMAIN}`])('rejects %s, for previews', value => {
    expect(() => parseWebhookHost(value, DOMAIN)).toThrow('previews use this host');
  });
});

describe('matchPreviewHost', () => {
  it.each([
    ['web', `web-${PREVIEW_TOKEN}.${DOMAIN}`],
    ['web', `WEB-${PREVIEW_TOKEN.toUpperCase()}.Preview.Example`],
    ['web', `web-${PREVIEW_TOKEN}.${DOMAIN}.`],
    ['web', `web-${PREVIEW_TOKEN}.${DOMAIN}:443`],
    ['web', `web-${PREVIEW_TOKEN}.${DOMAIN}.:443`],
    ['a-b--c', `a-b--c-${PREVIEW_TOKEN}.${DOMAIN}`],
    ['a'.repeat(30), `${'a'.repeat(30)}-${PREVIEW_TOKEN}.${DOMAIN}`],
  ])('finds the preview %s in %s', (previewName, host) => {
    expect(matchPreviewHost(host, DOMAIN)).toEqual({
      isUnderDomain: true,
      host: {
        previewName,
        previewToken: PREVIEW_TOKEN,
        canonicalHost: `${previewName}-${PREVIEW_TOKEN}.${DOMAIN}`,
      },
    });
  });

  it.each([
    DOMAIN,
    `${DOMAIN.toUpperCase()}.:443`,
    `.${DOMAIN}`,
    `web.${DOMAIN}`,
    `${PREVIEW_TOKEN}.${DOMAIN}`,
    `-${PREVIEW_TOKEN}.${DOMAIN}`,
    `1a-${PREVIEW_TOKEN}.${DOMAIN}`,
    `web--${PREVIEW_TOKEN}.${DOMAIN}`,
    `web-${PREVIEW_TOKEN.slice(1)}.${DOMAIN}`,
    `web-${PREVIEW_TOKEN.slice(1)}g.${DOMAIN}`,
    `${'a'.repeat(31)}-${PREVIEW_TOKEN}.${DOMAIN}`,
    `a.web-${PREVIEW_TOKEN}.${DOMAIN}`,
  ])('finds no preview in "%s"', host => {
    expect(matchPreviewHost(host, DOMAIN)).toEqual({isUnderDomain: true, host: null});
  });

  it.each([
    '',
    undefined,
    `web-${PREVIEW_TOKEN}.${DOMAIN}..`,
    `web-${PREVIEW_TOKEN}.${DOMAIN}.evil.example`,
    `web-${PREVIEW_TOKEN}.evil${DOMAIN}`,
    `web-${PREVIEW_TOKEN}.previewxexample`,
  ])('leaves "%s" to others', host => {
    expect(matchPreviewHost(host, DOMAIN)).toEqual({isUnderDomain: false, host: null});
  });

  it('leaves every host to others without a domain', () => {
    expect(matchPreviewHost(`web-${PREVIEW_TOKEN}.${DOMAIN}`)).toEqual({
      isUnderDomain: false,
      host: null,
    });
  });
});

it('builds the URL of each preview, without those on a port that is refused', () => {
  const previews = [
    {name: 'web', port: 5173},
    {name: 'ssh', port: 2222},
    {name: 'http', port: 80},
  ];

  expect(buildPreviewUrls(previews, PREVIEW_TOKEN, DOMAIN)).toEqual([
    {name: 'web', port: 5173, url: `https://web-${PREVIEW_TOKEN}.${DOMAIN}`},
  ]);
});
