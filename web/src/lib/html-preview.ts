/**
 * Sandboxed HTML file preview helpers.
 *
 * Renders workspace `.html` / `.htm` files inside an opaque-origin `srcDoc`
 * iframe (`sandbox` WITHOUT `allow-same-origin`) with scripts and network
 * disabled by default until the user turns them on for the open file.
 * Relative assets beside the page (images, CSS, fonts, scripts) are fetched
 * through the workspace download API and inlined with bounded byte/file budgets.
 */

export interface HtmlPreviewPolicy {
  scripts: boolean;
  network: boolean;
}

export type ReadWorkspaceAsset = (
  relativePath: string,
  maxBytes: number,
) => Promise<Blob | null>;

export const HTML_INLINE_LIMITS = {
  files: 100,
  fileBytes: 5 << 20, // 5 MiB per asset
  totalBytes: 20 << 20, // 20 MiB total inlined payload
};

const ASSET_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};

const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi;
const IMPORT_RULE_RE =
  /@import\s+(?:url\(\s*(?:(['"])([^'"]+)\1|([^'")\s]+))\s*\)|(['"])([^'"]+)\4)([^;]*);/gi;
const SCRIPT_TAG_RE = /<script\b/i;
const DATA_ONLY_SCRIPT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'importmap',
]);
const EXTERNAL_URL_RE = /^(?:https?:)?\/\//i;

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Sandbox attribute for the preview iframe.
 * Never grants `allow-same-origin` or `allow-top-navigation`, so the previewed
 * document always runs in an opaque `null` origin and cannot read cookies,
 * storage, parent DOM, or make credentialed requests to HappyClaw APIs.
 */
export function sandboxForHtmlPreview(policy: HtmlPreviewPolicy): string {
  const flags = ['allow-popups', 'allow-popups-to-escape-sandbox'];
  if (policy.scripts) {
    flags.push('allow-scripts', 'allow-forms', 'allow-modals');
  }
  return flags.join(' ');
}

/**
 * Content-Security-Policy injected when network access is disabled: only
 * inline styles/scripts (when enabled) and `data:`/`blob:` payloads can load.
 */
export function cspForHtmlPreview(policy: HtmlPreviewPolicy): string {
  if (policy.network) return '';
  const scriptSrc = policy.scripts ? "'unsafe-inline' 'unsafe-eval'" : "'none'";
  return `default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline' data:; script-src ${scriptSrc}; form-action 'none'`;
}

/**
 * Inject CSP (when offline) and `<base target="_blank">` right after any
 * leading XML declaration / DOCTYPE so standards mode is preserved.
 */
export function buildHtmlPreviewDocument(
  html: string,
  policy: HtmlPreviewPolicy,
): string {
  const csp = cspForHtmlPreview(policy);
  const inject = `${csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : ''}<base target="_blank">`;
  const match = /^\s*(?:<\?xml[^>]*>\s*)?(<!doctype[^>]*>)?/i.exec(html)!;
  return html.slice(0, match[0].length) + inject + html.slice(match[0].length);
}

/** Whether a URL references a sibling file beside the HTML page. */
export function isRelativeAssetRef(url: string): boolean {
  const trimmed = url.trim();
  return trimmed !== '' && !/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(trimmed);
}

/**
 * Names never inlined into a sandboxed HTML preview even for workspace owners:
 * dot-entries (`.env*`, `.git`, `.ssh`, `.npmrc` …), key/credential files, and
 * runner logs/archives (aligned with `src/guest-access.ts`).
 */
const HIDDEN_INLINE_NAMES: ReadonlySet<string> = new Set([
  'logs',
  'conversations',
  'credentials.json',
]);
const HIDDEN_INLINE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.keystore'];
const HIDDEN_INLINE_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];

export function isSensitiveAssetPath(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => {
      if (!segment || segment === '.') return false;
      const lower = segment.toLowerCase();
      return (
        lower.startsWith('.') ||
        HIDDEN_INLINE_NAMES.has(lower) ||
        HIDDEN_INLINE_SUFFIXES.some((suffix) => lower.endsWith(suffix)) ||
        HIDDEN_INLINE_PREFIXES.some((prefix) => lower.startsWith(prefix))
      );
    });
}

function parentDirSegments(filePath: string): string[] {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = normalized.lastIndexOf('/');
  return slash > 0 ? normalized.slice(0, slash).split('/').filter(Boolean) : [];
}

/**
 * Resolve a relative asset path from `baseFilePath`, confined to `scopeRootFilePath`'s
 * directory (default: `baseFilePath` itself) and rejecting any dot-entries or
 * credential/key filenames.
 *
 * This allows a nested stylesheet (`reports/css/main.css`) to reference
 * `../img/logo.png` (`reports/img/logo.png`) while preventing any HTML page
 * from traversing above its own directory (`../.env`, `../secret.txt`) to
 * exfiltrate workspace files when scripts + network are enabled.
 */
export function resolveWorkspaceAssetPath(
  baseFilePath: string,
  ref: string,
  scopeRootFilePath: string = baseFilePath,
): string | null {
  if (!isRelativeAssetRef(ref)) return null;
  const clean = decodeURIComponentSafe(ref.trim().replace(/[?#].*$/, ''));
  if (!clean) return null;

  const scopeParts = parentDirSegments(scopeRootFilePath);
  const parts = parentDirSegments(baseFilePath);

  for (const segment of clean.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length <= scopeParts.length) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.length <= scopeParts.length) return null;
  for (let i = 0; i < scopeParts.length; i += 1) {
    if (parts[i] !== scopeParts[i]) return null;
  }

  const resolved = parts.join('/');
  // Check only the portion inside the page directory (plus every segment of the
  // resolved path) so sensitive/dot files are never inlined into srcDoc.
  if (isSensitiveAssetPath(resolved)) return null;
  return resolved;
}

function cssImportTargets(css: string): string[] {
  return [...css.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/gi)].map(
    (m) => m[1],
  );
}

function countRelativeCssUrls(css: string): number {
  let count = 0;
  for (const match of css.matchAll(CSS_URL_RE)) {
    if (isRelativeAssetRef(match[1] ?? match[2] ?? match[3] ?? '')) {
      count += 1;
    }
  }
  return count;
}

/** Count references to relative sibling files inside the HTML document. */
export function countRelativeAssetRefs(html: string): number {
  let count = 0;
  for (const match of html.matchAll(
    /\s(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^"'\s>]+))/gi,
  )) {
    if (isRelativeAssetRef(match[1] ?? match[2] ?? match[3] ?? '')) {
      count += 1;
    }
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const css = match[1];
    count += cssImportTargets(css).filter(isRelativeAssetRef).length;
    count += countRelativeCssUrls(css.replace(/@import\b[^;]*;?/gi, ''));
  }
  for (const match of html.matchAll(
    /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
  )) {
    count += countRelativeCssUrls(match[1] ?? match[2] ?? '');
  }
  return count;
}

/** Whether the HTML contains executable `<script>` elements. */
export function hasExecutableScripts(html: string): boolean {
  if (!SCRIPT_TAG_RE.test(html)) return false;
  if (typeof DOMParser === 'undefined') return true;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const script of doc.querySelectorAll('script')) {
    const type = script.getAttribute('type')?.trim().toLowerCase() ?? '';
    if (type && DATA_ONLY_SCRIPT_TYPES.has(type)) continue;
    return true;
  }
  return false;
}

/**
 * Whether the HTML loads external resources over the network (e.g. CDN scripts,
 * stylesheets, images, fonts) that are blocked while network access is off.
 */
export function hasExternalResources(html: string): boolean {
  if (typeof DOMParser === 'undefined') {
    return /\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(html);
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const el of doc.querySelectorAll(
    'script[src], img[src], source[src], video[src], audio[src], video[poster], iframe[src]',
  )) {
    const url = (
      el.getAttribute('src') ??
      el.getAttribute('poster') ??
      ''
    ).trim();
    if (EXTERNAL_URL_RE.test(url)) return true;
  }
  for (const link of doc.querySelectorAll('link[href]')) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase();
    const href = (link.getAttribute('href') ?? '').trim();
    if (
      EXTERNAL_URL_RE.test(href) &&
      (rel.includes('stylesheet') ||
        rel.includes('preload') ||
        rel.includes('icon'))
    ) {
      return true;
    }
  }
  for (const style of doc.querySelectorAll('style')) {
    const css = style.textContent ?? '';
    if (cssImportTargets(css).some((u) => EXTERNAL_URL_RE.test(u.trim()))) {
      return true;
    }
    for (const m of css.matchAll(CSS_URL_RE)) {
      const target = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (EXTERNAL_URL_RE.test(target)) return true;
    }
  }
  return false;
}

async function rewriteCssUrls(
  css: string,
  replaceUrl: (url: string) => Promise<string | null> | string | null,
): Promise<string> {
  let result = '';
  let cursor = 0;
  for (const match of css.matchAll(CSS_URL_RE)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    const next = await replaceUrl(raw);
    result +=
      css.slice(cursor, match.index) +
      (next === null ? match[0] : `url("${next}")`);
    cursor = match.index + match[0].length;
  }
  return result + css.slice(cursor);
}

function wrapImportConditions(body: string, rawCond: string): string {
  let rest = rawCond.trim();
  if (!body || !rest) return body;
  let hasLayer = false;
  let layerName = '';
  const layerFn = /^layer\(\s*([^)]*?)\s*\)\s*/i.exec(rest);
  if (layerFn) {
    hasLayer = true;
    layerName = layerFn[1].trim();
    rest = rest.slice(layerFn[0].length);
  } else {
    const bareLayer = /^layer(?![a-z0-9_-])\s*/i.exec(rest);
    if (bareLayer) {
      hasLayer = true;
      rest = rest.slice(bareLayer[0].length);
    }
  }
  let supportsCond = '';
  if (/^supports\(/i.test(rest)) {
    let depth = 0;
    let close = -1;
    for (let i = 8; i < rest.length; i += 1) {
      if (rest[i] === '(') depth += 1;
      else if (rest[i] === ')' && --depth === 0) {
        close = i;
        break;
      }
    }
    if (close > 8) {
      supportsCond = rest.slice(9, close).trim();
      rest = rest.slice(close + 1).trim();
    }
  }
  const mediaCond = rest.trim();
  let out = body;
  if (hasLayer) out = `@layer${layerName ? ` ${layerName}` : ''} {\n${out}\n}`;
  if (supportsCond) out = `@supports (${supportsCond}) {\n${out}\n}`;
  if (mediaCond) out = `@media ${mediaCond} {\n${out}\n}`;
  return out;
}

function escapeStyleText(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

function inferAssetMime(blob: Blob, assetPath: string): string {
  const ext = assetPath.split('.').pop()?.toLowerCase() ?? '';
  return ASSET_MIME[ext] || blob.type || 'application/octet-stream';
}

async function blobToDataUrl(
  blob: Blob,
  assetPath: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const type = inferAssetMime(blob, assetPath);
  const typed = blob.type === type ? blob : new Blob([blob], { type });
  const reader = new FileReader();
  const onAbort = () => reader.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
      reader.readAsDataURL(typed);
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Rewrite in-page hash anchors (`#section`) to `about:srcdoc#section` with
 * `target="_self"` so `<base target="_blank">` does not open a blank tab when
 * clicking a table-of-contents link inside the HTML preview.
 */
function preserveInPageAnchors(doc: Document): void {
  for (const anchor of doc.querySelectorAll('a[href^="#"], area[href^="#"]')) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    anchor.setAttribute('href', `about:srcdoc${href}`);
    anchor.setAttribute('target', '_self');
  }
}

/**
 * Inline relative sibling assets (images, CSS, fonts, scripts) referenced by an
 * HTML file so they render inside the opaque-origin `srcDoc` frame.
 */
export async function inlineWorkspaceSiblings(
  html: string,
  pagePath: string,
  readFile: ReadWorkspaceAsset,
  signal?: AbortSignal,
): Promise<{ html: string; loaded: number; missing: number }> {
  if (typeof DOMParser === 'undefined') {
    return { html, loaded: 0, missing: 0 };
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  preserveInPageAnchors(doc);

  const cache = new Map<string, Promise<Blob | null>>();
  const placed = new Set<string>();
  let remaining = HTML_INLINE_LIMITS.totalBytes;
  let loaded = 0;
  let missing = 0;

  const loadAsset = async (
    assetPath: string,
    binary: boolean,
  ): Promise<Blob | null> => {
    signal?.throwIfAborted();
    const limit = Math.min(HTML_INLINE_LIMITS.fileBytes, remaining);
    let pending = cache.get(assetPath);
    if (!pending) {
      if (limit <= 0 || cache.size >= HTML_INLINE_LIMITS.files) {
        missing += 1;
        return null;
      }
      pending = readFile(assetPath, limit)
        .then((blob) => (blob && blob.size <= limit ? blob : null))
        .catch(() => null);
      cache.set(assetPath, pending);
    }
    const blob = await pending;
    signal?.throwIfAborted();
    if (!blob) {
      missing += 1;
      return null;
    }
    const cost = binary
      ? 4 * Math.ceil(blob.size / 3) +
        13 +
        inferAssetMime(blob, assetPath).length
      : Math.max(1, blob.size);
    if (cost > remaining) {
      if (!placed.has(assetPath)) cache.set(assetPath, Promise.resolve(null));
      missing += 1;
      return null;
    }
    if (!placed.has(assetPath)) {
      placed.add(assetPath);
      loaded += 1;
    }
    remaining -= cost;
    return blob;
  };

  const asDataUrl = async (assetPath: string) => {
    const blob = await loadAsset(assetPath, true);
    return blob ? blobToDataUrl(blob, assetPath, signal) : null;
  };
  const asText = async (assetPath: string) =>
    (await loadAsset(assetPath, false))?.text() ?? null;

  const rewriteSegmentUrls = (segment: string, basePath: string) =>
    rewriteCssUrls(segment, (u) => {
      const target = resolveWorkspaceAssetPath(basePath, u, pagePath);
      return target ? asDataUrl(target) : null;
    });

  const inlineStylesheet = async (
    css: string,
    basePath: string,
    depth = 0,
  ): Promise<string> => {
    if (depth < 3) {
      const matches = [...css.matchAll(IMPORT_RULE_RE)].filter((m) =>
        isRelativeAssetRef(m[2] ?? m[3] ?? m[5] ?? ''),
      );
      if (matches.length > 0) {
        let rebuilt = '';
        let cursor = 0;
        for (const m of matches) {
          const imp = (m[2] ?? m[3] ?? m[5] ?? '').trim();
          rebuilt += await rewriteSegmentUrls(
            css.slice(cursor, m.index!),
            basePath,
          );
          const target = resolveWorkspaceAssetPath(basePath, imp, pagePath);
          const text = target ? await asText(target) : null;
          if (text !== null && target) {
            const inlined = await inlineStylesheet(text, target, depth + 1);
            rebuilt += wrapImportConditions(inlined, m[6] ?? '');
          }
          cursor = m.index! + m[0].length;
        }
        rebuilt += await rewriteSegmentUrls(css.slice(cursor), basePath);
        return rebuilt;
      }
    }
    return rewriteSegmentUrls(css, basePath);
  };

  const inlineAttr = async (el: Element, attr: string) => {
    const raw = el.getAttribute(attr);
    const target = raw ? resolveWorkspaceAssetPath(pagePath, raw) : null;
    if (!target) return;
    const data = await asDataUrl(target);
    if (data) el.setAttribute(attr, data);
  };

  const inlineMediaBatch = async (selector: string, attr: string) => {
    const elements = [...doc.querySelectorAll(selector)];
    for (let idx = 0; idx < elements.length; ) {
      const batchSize = Math.max(
        1,
        Math.min(4, Math.floor(remaining / HTML_INLINE_LIMITS.fileBytes) || 1),
      );
      const batch = elements.slice(idx, idx + batchSize);
      await Promise.all(batch.map((el) => inlineAttr(el, attr)));
      idx += batch.length;
    }
  };

  await inlineMediaBatch(
    'img[src], source[src], video[src], audio[src], input[type="image" i][src]',
    'src',
  );
  await inlineMediaBatch('video[poster]', 'poster');
  await inlineMediaBatch('image[href]', 'href');

  for (const el of doc.querySelectorAll('img[srcset], source[srcset]')) {
    const srcset = el.getAttribute('srcset') ?? '';
    if (
      srcset
        .split(',')
        .some((candidate) =>
          isRelativeAssetRef(candidate.trim().split(/\s+/)[0] ?? ''),
        )
    ) {
      el.removeAttribute('srcset');
    }
  }

  const existingStyles = [...doc.querySelectorAll('style')];
  for (const link of doc.querySelectorAll('link[rel][href]')) {
    const rels = (link.getAttribute('rel') ?? '')
      .toLowerCase()
      .trim()
      .split(/\s+/);
    if (rels.includes('icon')) {
      await inlineAttr(link, 'href');
    }
    if (!rels.includes('stylesheet')) continue;
    const href = link.getAttribute('href') ?? '';
    const target = resolveWorkspaceAssetPath(pagePath, href);
    if (!target) continue;
    const text = await asText(target);
    if (text === null) continue;
    const style = doc.createElement('style');
    const media = link.getAttribute('media');
    if (media) style.setAttribute('media', media);
    style.textContent = escapeStyleText(await inlineStylesheet(text, target));
    link.replaceWith(style);
  }

  for (const style of existingStyles) {
    style.textContent = escapeStyleText(
      await inlineStylesheet(style.textContent ?? '', pagePath),
    );
  }

  for (const el of doc.querySelectorAll('[style]')) {
    const inlineStyle = el.getAttribute('style') ?? '';
    if (/url\s*\(/i.test(inlineStyle)) {
      el.setAttribute('style', await rewriteSegmentUrls(inlineStyle, pagePath));
    }
  }

  for (const script of doc.querySelectorAll('script[src]')) {
    const src = script.getAttribute('src') ?? '';
    const target = resolveWorkspaceAssetPath(pagePath, src);
    if (!target) continue;
    const text = await asText(target);
    if (text === null) continue;
    script.removeAttribute('src');
    script.textContent = text.replace(/<\/script/gi, '<\\/script');
  }

  const doctype = /^\s*(?:<\?xml[^>]*>\s*)?<!doctype/i.test(html)
    ? '<!DOCTYPE html>'
    : '';
  return { html: doctype + doc.documentElement.outerHTML, loaded, missing };
}
