import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import {
  buildT4StreamUrl,
  decodeT4PlayRef,
  isHlsMediaUrl,
  resolveT4Play,
} from '@/lib/t4';
import type { T4PlayQuality, T4PlayResolveResponse } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * T4 二次解析接口：
 * - 接收 `ref=t4play://...` 或 `sourceUrl` + `flag` + `id`
 * - 调用上游 `?play=<id>&flag=<flag>` 解析出真实播放地址与多画质列表
 * - 若上游返回自定义 header（如夸克 Cookie / Referer / User-Agent），
 *   生成带 HMAC 签名的短期流式代理地址 `/api/t4/stream?token=...`
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const refParam = (sp.get('ref') || '').trim();

  let sourceUrl = (sp.get('sourceUrl') || '').trim();
  let flag = (sp.get('flag') || '').trim();
  let id = (sp.get('id') || '').trim();

  if (refParam) {
    const decoded = decodeT4PlayRef(refParam);
    if (!decoded) {
      return NextResponse.json({ error: '无效的 T4 播放引用' }, { status: 400 });
    }
    sourceUrl = decoded.sourceUrl;
    flag = decoded.flag;
    id = decoded.id;
  }

  if (!sourceUrl || !id) {
    return NextResponse.json({ error: '缺少必要参数（ref 或 sourceUrl + id）' }, { status: 400 });
  }

  const verdict = await checkUpstreamAllowed(sourceUrl);
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 400 });
  }

  try {
    const resolved = await resolveT4Play(sourceUrl, flag, id);

    const qualities: T4PlayQuality[] = resolved.qualities.map((q) => {
      const qHeaders = { ...(q.headers ?? {}), ...resolved.headers };
      const qHasHeaders = Object.keys(qHeaders).length > 0;
      const isHls = isHlsMediaUrl(q.url);
      const playUrl = qHasHeaders
        ? buildT4StreamUrl(q.url, qHeaders, isHls)
        : q.url;
      return {
        label: q.label,
        url: playUrl,
        directUrl: q.url,
        isNative: !isHls,
      };
    });

    const hasCustomHeaders =
      Object.keys(resolved.headers).length > 0 ||
      resolved.qualities.some((q) => q.headers && Object.keys(q.headers).length > 0);

    const primary =
      qualities.find((q) => q.directUrl === resolved.url) ?? qualities[0];

    const payload: T4PlayResolveResponse = {
      url: primary.url,
      directUrl: primary.directUrl,
      qualities,
      hasCustomHeaders,
      isNative: primary.isNative,
    };

    return NextResponse.json(payload, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    let sourceHost = 'unknown';
    try {
      sourceHost = new URL(sourceUrl).host;
    } catch {
      // ignore
    }
    const errMsg = err instanceof Error ? err.message : 'T4 播放解析失败';
    console.warn('[t4/play]', {
      host: sourceHost,
      ...(flag ? { flag } : {}),
      error: errMsg,
    });
    return NextResponse.json({ error: errMsg }, { status: 502 });
  }
}
