import type { LarkApiClient, LarkDocCommentRef } from '@lobechat/chat-adapter-feishu';
import { defaultLarkTenantDomain, fileUrlFor } from '@lobechat/chat-adapter-feishu';

import { createBoundedMemoryCache } from './boundedMemoryCache';

const FILE_URL_CACHE_MAX_ENTRIES = 500;
const FILE_URL_CACHE_TTL_SECONDS = 30 * 60;

const resolvedFileUrlCache = createBoundedMemoryCache<string>(FILE_URL_CACHE_MAX_ENTRIES);
const inflightLookups = new Map<string, Promise<string | undefined>>();

export const clearDocCommentFileUrlCache = (): void => {
  resolvedFileUrlCache.clear();
  inflightLookups.clear();
};

const cacheKey = (platform: 'feishu' | 'lark', fileToken: string): string =>
  `${platform}:${fileToken}`;

/**
 * Resolve the tenant-specific canonical URL for a cloud document / sheet / Base
 * via `POST /drive/v1/metas/batch_query` (`with_url=true`), cached in-process
 * per `(platform, fileToken)`. Falls back to the default platform domain URL
 * (`https://feishu.cn/...` or `https://larksuite.com/...`) only if the lookup
 * fails or returns no URL.
 */
export async function resolveDocCommentFileUrl(
  api: LarkApiClient,
  platform: 'feishu' | 'lark',
  ref: Pick<LarkDocCommentRef, 'fileToken' | 'fileType'>,
  options?: { signal?: AbortSignal },
): Promise<string> {
  const fallback = fileUrlFor(ref, defaultLarkTenantDomain(platform));
  const key = cacheKey(platform, ref.fileToken);
  const cached = resolvedFileUrlCache.get(key);
  if (cached) return cached;

  if (typeof api.getFileMeta !== 'function' || options?.signal?.aborted) {
    return fallback;
  }

  let pending = inflightLookups.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const meta = await api.getFileMeta(
          ref,
          options?.signal ? { signal: options.signal } : undefined,
        );
        if (meta?.url) {
          resolvedFileUrlCache.set(key, meta.url, FILE_URL_CACHE_TTL_SECONDS);
          return meta.url;
        }
        return undefined;
      } catch (error) {
        if (options?.signal?.aborted) return undefined;
        console.error(
          `[bot-platform:${platform}:doc-url] getFileMeta failed for ${ref.fileType}:${ref.fileToken}, falling back to default domain:`,
          error,
        );
        return undefined;
      } finally {
        inflightLookups.delete(key);
      }
    })();
    inflightLookups.set(key, pending);
  }

  const resolved = await pending;
  return resolved ?? fallback;
}
