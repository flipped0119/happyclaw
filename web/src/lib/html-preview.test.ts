// @vitest-environment happy-dom

import { describe, expect, test, vi } from 'vitest';

const happyDomSettings = (
  window as unknown as {
    happyDOM?: {
      settings: {
        disableJavaScriptFileLoading: boolean;
        disableCSSFileLoading: boolean;
      };
    };
  }
).happyDOM?.settings;
if (happyDomSettings) {
  happyDomSettings.disableJavaScriptFileLoading = true;
  happyDomSettings.disableCSSFileLoading = true;
}

import {
  buildHtmlPreviewDocument,
  countRelativeAssetRefs,
  cspForHtmlPreview,
  hasExecutableScripts,
  hasExternalResources,
  inlineWorkspaceSiblings,
  resolveWorkspaceAssetPath,
  sandboxForHtmlPreview,
} from './html-preview';

describe('html-preview security & policy helpers', () => {
  test('sandbox never grants allow-same-origin or allow-top-navigation', () => {
    const off = sandboxForHtmlPreview({ scripts: false, network: false });
    expect(off).toContain('allow-popups');
    expect(off).toContain('allow-popups-to-escape-sandbox');
    expect(off).not.toContain('allow-scripts');
    expect(off).not.toContain('allow-same-origin');
    expect(off).not.toContain('allow-top-navigation');

    const on = sandboxForHtmlPreview({ scripts: true, network: true });
    expect(on).toContain('allow-scripts');
    expect(on).toContain('allow-forms');
    expect(on).not.toContain('allow-same-origin');
    expect(on).not.toContain('allow-top-navigation');
  });

  test('injects offline CSP and <base target="_blank"> after DOCTYPE', () => {
    const raw = '<!DOCTYPE html><html><head></head><body>Hi</body></html>';
    const offline = buildHtmlPreviewDocument(raw, {
      scripts: false,
      network: false,
    });
    expect(
      offline.startsWith(
        '<!DOCTYPE html><meta http-equiv="Content-Security-Policy"',
      ),
    ).toBe(true);
    expect(offline).toContain("script-src 'none'");
    expect(offline).toContain('<base target="_blank">');

    const offlineWithScripts = buildHtmlPreviewDocument(raw, {
      scripts: true,
      network: false,
    });
    expect(offlineWithScripts).toContain(
      "script-src 'unsafe-inline' 'unsafe-eval'",
    );

    expect(cspForHtmlPreview({ scripts: true, network: true })).toBe('');
    const online = buildHtmlPreviewDocument(raw, {
      scripts: true,
      network: true,
    });
    expect(online).not.toContain('Content-Security-Policy');
    expect(online.startsWith('<!DOCTYPE html><base target="_blank">')).toBe(
      true,
    );
  });

  test('detects executable scripts while ignoring JSON/importmap data blocks', () => {
    expect(
      hasExecutableScripts(
        '<script type="application/json">{"a":1}</script><script type="importmap">{}</script>',
      ),
    ).toBe(false);
    expect(hasExecutableScripts('<script>console.log(1)</script>')).toBe(true);
    expect(
      hasExecutableScripts('<script type="module" src="./app.js"></script>'),
    ).toBe(true);
  });

  test('detects external CDN resources', () => {
    expect(hasExternalResources('<div>plain</div>')).toBe(false);
    expect(
      hasExternalResources('<link rel="stylesheet" href="./local.css">'),
    ).toBe(false);
    expect(
      hasExternalResources(
        '<script src="https://cdn.jsdelivr.net/npm/echarts/dist/echarts.min.js"></script>',
      ),
    ).toBe(true);
    expect(
      hasExternalResources(
        '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
      ),
    ).toBe(true);
  });

  test('resolves relative workspace paths and rejects traversal outside root', () => {
    expect(
      resolveWorkspaceAssetPath('reports/q4/index.html', './chart.png?v=1'),
    ).toBe('reports/q4/chart.png');
    expect(
      resolveWorkspaceAssetPath('reports/q4/index.html', '../shared/style.css'),
    ).toBe('reports/shared/style.css');
    expect(
      resolveWorkspaceAssetPath('reports/index.html', '../../etc/passwd'),
    ).toBeNull();
    expect(
      resolveWorkspaceAssetPath('index.html', 'https://example.com/a.js'),
    ).toBeNull();
    expect(resolveWorkspaceAssetPath('index.html', '/abs/path.css')).toBeNull();
  });

  test('counts relative refs across attributes and inline CSS', () => {
    const html = `
      <link rel="stylesheet" href="./a.css">
      <img src="img/pic.png">
      <img src="https://cdn.example.com/pic.png">
      <style>@import "b.css"; .x { background: url(bg.png); }</style>
      <div style="background-image: url('icon.svg')"></div>
    `;
    expect(countRelativeAssetRefs(html)).toBe(5);
  });

  test('inlines sibling CSS, scripts, and images while preserving in-page anchors', async () => {
    const files: Record<string, Blob> = {
      'reports/style.css': new Blob(['body { color: red; }'], {
        type: 'text/css',
      }),
      'reports/app.js': new Blob(['window.ok = "</script>";'], {
        type: 'text/javascript',
      }),
      'reports/logo.png': new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
        type: 'image/png',
      }),
    };
    const readFile = vi.fn(async (rel: string) => files[rel] ?? null);

    const raw = [
      '<!DOCTYPE html>',
      '<html><head>',
      '<link rel="stylesheet" href="./style.css">',
      '</head><body>',
      '<a href="#sec1">Jump</a>',
      '<img src="./logo.png">',
      '<img src="./missing.png">',
      '<script src="./app.js"></script>',
      '</body></html>',
    ].join('');

    const result = await inlineWorkspaceSiblings(
      raw,
      'reports/index.html',
      readFile,
    );

    expect(result.loaded).toBe(3);
    expect(result.missing).toBe(1);
    expect(result.html).toContain('<!DOCTYPE html>');
    expect(result.html).toContain('<style>body { color: red; }</style>');
    expect(result.html).toContain('src="data:image/png;base64,iVBORw=="');
    expect(result.html).toContain('window.ok = "<\\/script>";');
    expect(result.html).toContain('href="about:srcdoc#sec1"');
    expect(result.html).toContain('target="_self"');
  });
});
