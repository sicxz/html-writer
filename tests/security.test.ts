import { describe, expect, it } from 'vitest';

import {
  isRealPathContained,
  isSafeImageSource,
  isSafeLinkHref,
  isSafePassiveRemoteAssetUrl,
  isSafeRelativePath,
  resolveContainedRealPath,
} from '../src/shared/security';

describe('isSafeLinkHref', () => {
  it.each([
    'https://example.com/page',
    'http://example.com/page',
    'documents/guide.html',
    './documents/guide.html?mode=preview',
    '../index.html',
    '?mode=preview',
    '#introduction',
    'mailto:writer@example.com',
    'tel:+14155550123',
  ])('accepts an allowed link reference: %s', (href) => {
    expect(isSafeLinkHref(href)).toBe(true);
  });

  it.each([
    '',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    '//example.com/path',
    '\\\\example.com\\path',
    'https://',
    'mailto:',
    'tel:',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
  ])('rejects an unsafe or malformed link reference: %s', (href) => {
    expect(isSafeLinkHref(href)).toBe(false);
  });
});

describe('isSafePassiveRemoteAssetUrl', () => {
  it.each([
    'https://cdn.example.com/document.css',
    'https://fonts.example.com:8443/font.woff2?v=2',
    'HTTPS://EXAMPLE.COM/image.png',
  ])('accepts a credential-free HTTPS URL: %s', (url) => {
    expect(isSafePassiveRemoteAssetUrl(url)).toBe(true);
  });

  it.each([
    'http://example.com/image.png',
    'https://user@example.com/image.png',
    'https://user:password@example.com/image.png',
    '//example.com/image.png',
    'https://',
    'data:image/png;base64,AAAA',
    'file:///tmp/image.png',
    ' https://example.com/image.png',
    'https://example.com/image.png\n',
  ])('rejects a non-HTTPS, credentialed, or malformed URL: %s', (url) => {
    expect(isSafePassiveRemoteAssetUrl(url)).toBe(false);
  });
});

describe('isSafeImageSource', () => {
  it.each([
    'images/cover.jpg',
    './images/cover.jpg?width=1200',
    'images/caf%C3%A9.png#preview',
    '../images/cover.jpg',
    'images/../../shared/cover.jpg',
    'images/%2e%2e/cover.jpg',
    'images/%252e%252e/cover.jpg',
    'https://images.example.com/cover.jpg',
  ])('accepts a coordinator-resolved relative path or HTTPS image: %s', (source) => {
    expect(isSafeImageSource(source)).toBe(true);
  });

  it.each([
    '',
    '/absolute/image.png',
    'C:\\Users\\writer\\image.png',
    '\\\\server\\share\\image.png',
    'http://example.com/image.png',
    'https://user@example.com/image.png',
    'data:image/png;base64,AAAA',
    'file:///tmp/image.png',
    'javascript:alert(1)',
  ])('rejects an unsafe image source: %s', (source) => {
    expect(isSafeImageSource(source)).toBe(false);
  });
});

describe('isSafeRelativePath', () => {
  it.each([
    'document.html',
    'articles/2026/document.html',
    './assets/image.png',
    'assets/my image.png',
    'assets/caf%C3%A9.png',
  ])('accepts a relative path that cannot escape its root: %s', (path) => {
    expect(isSafeRelativePath(path)).toBe(true);
  });

  it.each([
    '',
    '.',
    '..',
    '../document.html',
    'assets/../document.html',
    'assets/%2e%2e/document.html',
    'assets/%252e%252e/document.html',
    '/etc/passwd',
    'C:/Windows/System32/file',
    'C:\\Windows\\System32\\file',
    '\\\\server\\share\\file',
    'https://example.com/file',
    'assets/\0file',
    'assets/%E0%A4%A',
  ])('rejects absolute, traversal, encoded traversal, or malformed paths: %s', (path) => {
    expect(isSafeRelativePath(path)).toBe(false);
  });
});

describe('isRealPathContained', () => {
  it('accepts the root itself and descendants', () => {
    expect(isRealPathContained('/workspace', '/workspace')).toBe(true);
    expect(isRealPathContained('/workspace', '/workspace/docs/file.html')).toBe(true);
  });

  it('does not mistake a sibling with the same prefix for a descendant', () => {
    expect(isRealPathContained('/workspace', '/workspace-backup/file.html')).toBe(false);
    expect(isRealPathContained('/workspace', '/other/workspace/file.html')).toBe(false);
  });

  it('requires absolute canonical paths', () => {
    expect(isRealPathContained('workspace', '/workspace/file.html')).toBe(false);
    expect(isRealPathContained('/workspace', 'workspace/file.html')).toBe(false);
  });

  it('handles Windows real paths case-insensitively and by segment', () => {
    expect(
      isRealPathContained('C:\\Users\\Writer\\Workspace', 'c:\\users\\writer\\workspace\\docs\\file.html'),
    ).toBe(true);
    expect(
      isRealPathContained('C:\\Users\\Writer\\Workspace', 'C:\\Users\\Writer\\Workspace-old\\file.html'),
    ).toBe(false);
    expect(
      isRealPathContained('C:\\Users\\Writer\\Workspace', 'D:\\Users\\Writer\\Workspace\\file.html'),
    ).toBe(false);
  });
});

describe('resolveContainedRealPath', () => {
  it('checks the resolved target rather than a lexical path', async () => {
    const resolved = new Map([
      ['/chosen/workspace', '/real/workspace'],
      ['/chosen/workspace/link/document.html', '/private/outside/document.html'],
    ]);

    const result = await resolveContainedRealPath(
      '/chosen/workspace',
      '/chosen/workspace/link/document.html',
      async (path) => resolved.get(path) ?? path,
    );

    expect(result).toBeNull();
  });

  it('returns the canonical candidate when both real paths remain contained', async () => {
    const resolved = new Map([
      ['/chosen/workspace', '/real/workspace'],
      ['/chosen/workspace/docs/document.html', '/real/workspace/docs/document.html'],
    ]);

    const result = await resolveContainedRealPath(
      '/chosen/workspace',
      '/chosen/workspace/docs/document.html',
      async (path) => resolved.get(path) ?? path,
    );

    expect(result).toBe('/real/workspace/docs/document.html');
  });

  it('fails closed when real-path resolution fails', async () => {
    const result = await resolveContainedRealPath('/workspace', '/workspace/missing.html', async () => {
      throw new Error('ENOENT');
    });

    expect(result).toBeNull();
  });
});
