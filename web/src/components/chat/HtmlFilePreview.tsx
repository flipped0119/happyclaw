import { useEffect, useMemo, useState } from 'react';
import { Globe, Loader2, RefreshCw, ShieldAlert, Terminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { IconButton } from '@/components/common/IconButton';
import {
  buildHtmlPreviewDocument,
  countRelativeAssetRefs,
  hasExecutableScripts,
  hasExternalResources,
  inlineWorkspaceSiblings,
  sandboxForHtmlPreview,
  type HtmlPreviewPolicy,
} from '../../lib/html-preview';
import { buildWorkspaceFileUrl } from '../../utils/markdownImageSrc';

const ASSET_FETCH_TIMEOUT_MS = 15_000;

async function fetchBoundedWorkspaceBlob(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Blob | null> {
  const timeout = new AbortController();
  const timer = window.setTimeout(
    () => timeout.abort(),
    ASSET_FETCH_TIMEOUT_MS,
  );
  const combined =
    typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeout.signal])
      : signal;
  try {
    const res = await fetch(url, { credentials: 'include', signal: combined });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel();
      return null;
    }
    const blob = await res.blob();
    return blob.size <= maxBytes ? blob : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export interface HtmlFilePreviewProps {
  html: string;
  fileName: string;
  baseJid: string;
  filePath: string;
  agentId?: string;
}

/**
 * Sandboxed HTML renderer for workspace `.html` / `.htm` files.
 *
 * Runs inside an opaque-origin `srcDoc` iframe (never `allow-same-origin`) with
 * scripts and network access off by default; each can be toggled for the open
 * preview, and sibling local assets are inlined from the workspace.
 */
export function HtmlFilePreview({
  html,
  fileName,
  baseJid,
  filePath,
  agentId,
}: HtmlFilePreviewProps) {
  const [scripts, setScripts] = useState(false);
  const [network, setNetwork] = useState(false);
  const [reloads, setReloads] = useState(0);

  const policy: HtmlPreviewPolicy = { scripts, network };
  // Re-key the iframe whenever sandbox/CSP changes so the browser creates a fresh browsing context.
  const frameKey = `${reloads}:${scripts}:${network}`;
  const hasScripts = useMemo(() => hasExecutableScripts(html), [html]);
  const hasExternal = useMemo(() => hasExternalResources(html), [html]);
  const localRefCount = useMemo(() => countRelativeAssetRefs(html), [html]);

  const [inlined, setInlined] = useState<{
    source: string;
    html: string;
    loaded: number;
    missing: number;
  } | null>(() =>
    localRefCount === 0 ? { source: html, html, loaded: 0, missing: 0 } : null,
  );

  useEffect(() => {
    let live = true;
    const controller = new AbortController();

    if (localRefCount === 0) {
      setInlined({ source: html, html, loaded: 0, missing: 0 });
      return () => {
        live = false;
        controller.abort();
      };
    }

    setInlined(null);
    void inlineWorkspaceSiblings(
      html,
      filePath,
      async (relativePath, maxBytes) => {
        controller.signal.throwIfAborted();
        const url = buildWorkspaceFileUrl(
          'download',
          relativePath,
          baseJid,
          agentId,
        );
        return fetchBoundedWorkspaceBlob(url, maxBytes, controller.signal);
      },
      controller.signal,
    )
      .catch(() => ({ html, loaded: 0, missing: localRefCount }))
      .then((result) => {
        if (live) {
          setInlined({ source: html, ...result });
        }
      });

    return () => {
      live = false;
      controller.abort();
    };
  }, [html, filePath, baseJid, agentId, localRefCount, reloads]);

  const activeInlined = inlined?.source === html ? inlined : null;
  const srcDoc = useMemo(
    () =>
      activeInlined ? buildHtmlPreviewDocument(activeInlined.html, policy) : '',
    [activeInlined, policy.scripts, policy.network],
  );

  const stateLabel =
    scripts && network
      ? '已开启脚本和联网'
      : scripts
        ? '已开启脚本，联网保持关闭'
        : network
          ? '已开启联网，脚本保持关闭'
          : '安全沙箱：脚本与联网默认关闭';

  const blockedScripts = !scripts && hasScripts;
  const blockedNetwork = !network && hasExternal;

  const chipClass = (active: boolean) =>
    cn(
      'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-caption font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:h-8 pointer-coarse:px-2.5',
      active
        ? 'bg-primary/15 text-primary-text ring-1 ring-primary/30'
        : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
    );

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-hc-html-preview=""
    >
      {/* Sandbox policy bar */}
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-surface-border bg-muted/35 px-3 py-1 text-caption text-muted-foreground sm:px-4">
        <span
          className="min-w-0 flex-1 truncate"
          title={
            localRefCount > 0
              ? '页面引用的同目录本地资源（图片、样式、字体、脚本）已通过工作区读取并内联到沙箱中。'
              : undefined
          }
        >
          {stateLabel}
          {activeInlined && activeInlined.loaded > 0 && (
            <> · 已内联 {activeInlined.loaded} 个本地资源</>
          )}
          {activeInlined && activeInlined.missing > 0 && (
            <> · {activeInlined.missing} 个未找到</>
          )}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={scripts}
            onClick={() => setScripts((v) => !v)}
            className={chipClass(scripts)}
          >
            <Terminal className="size-3 shrink-0" aria-hidden="true" />
            <span>脚本</span>
          </button>
          <button
            type="button"
            aria-pressed={network}
            onClick={() => setNetwork((v) => !v)}
            className={chipClass(network)}
          >
            <Globe className="size-3 shrink-0" aria-hidden="true" />
            <span>联网</span>
          </button>
          <IconButton
            label="重新加载预览"
            hideTooltip
            icon={<RefreshCw className="size-3.5" />}
            size="icon-sm"
            onClick={() => setReloads((n) => n + 1)}
            className="text-muted-foreground hover:text-foreground pointer-coarse:size-9"
          />
        </div>
      </div>

      {/* Actionable banner when scripts or external CDN assets are currently blocked */}
      {(blockedScripts || blockedNetwork) && (
        <div
          role="status"
          data-hc-html-policy-banner=""
          className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-surface-border bg-muted/60 px-3 py-1.5 text-caption text-foreground/85 sm:px-4"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <ShieldAlert
              className="size-3.5 shrink-0 text-warning"
              aria-hidden="true"
            />
            <span className="min-w-0">
              {blockedScripts && blockedNetwork
                ? '此页面包含脚本和外部资源（如 CDN 样式/图表库），当前安全沙箱已拦截。'
                : blockedScripts
                  ? '此页面包含脚本，当前安全沙箱已默认拦截，交互或图表内容不会运行。'
                  : '此页面引用了外部网络资源（如 CDN 样式/图片/字体），当前离线沙箱已拦截。'}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {blockedScripts && blockedNetwork ? (
              <button
                type="button"
                onClick={() => {
                  setScripts(true);
                  setNetwork(true);
                }}
                className="h-6 shrink-0 cursor-pointer rounded-md bg-primary/15 px-2.5 text-caption font-medium whitespace-nowrap text-primary-text ring-1 ring-primary/30 transition-colors hover:bg-primary/20 pointer-coarse:h-8"
              >
                启用脚本并联网
              </button>
            ) : blockedScripts ? (
              <button
                type="button"
                onClick={() => setScripts(true)}
                className="h-6 shrink-0 cursor-pointer rounded-md bg-primary/15 px-2.5 text-caption font-medium whitespace-nowrap text-primary-text ring-1 ring-primary/30 transition-colors hover:bg-primary/20 pointer-coarse:h-8"
              >
                启用脚本
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setNetwork(true)}
                className="h-6 shrink-0 cursor-pointer rounded-md bg-primary/15 px-2.5 text-caption font-medium whitespace-nowrap text-primary-text ring-1 ring-primary/30 transition-colors hover:bg-primary/20 pointer-coarse:h-8"
              >
                允许联网
              </button>
            )}
          </div>
        </div>
      )}

      {/* Sandboxed iframe surface */}
      {!activeInlined ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-body text-muted-foreground">
          <Loader2 className="size-5 animate-spin" aria-hidden="true" />
          <span>正在内联本地资源（{localRefCount} 个）...</span>
        </div>
      ) : (
        <iframe
          key={frameKey}
          title={fileName}
          sandbox={sandboxForHtmlPreview(policy)}
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      )}
    </div>
  );
}
