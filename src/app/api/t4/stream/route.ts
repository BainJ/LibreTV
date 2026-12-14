import { NextResponse } from 'next/server';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { isHlsMediaUrl, rewriteT4M3u8, verifyT4StreamToken } from '@/lib/t4';

export const runtime = 'nodejs';

const HEADER_TIMEOUT_MS = 20_000;
const DEFAULT_UA =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 带自定义 Header 的流式代理转发：
 * - 通过 HMAC 签名 token 鉴权（兼容浏览器 <video> 与 IINA 等外部播放器直接请求）
 * - 携带 token 内封装的 Cookie / Referer / User-Agent 与客户端 Range 头请求上游
 * - 响应流直接透传（不缓冲整文件），支持 200/206 拖拽播放；若目标为 m3u8 则同步重写分片链接
 */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const token = sp.get('token');
  const payload = verifyT4StreamToken(token);
  if (!payload) {
    return NextResponse.json({ error: '代理令牌无效或已过期' }, { status: 403 });
  }

  const verdict = await checkUpstreamAllowed(payload.url);
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 403 });
  }

  const upstreamHeaders: Record<string, string> = {};
  let hasUa = false;
  for (const [k, v] of Object.entries(payload.headers)) {
    const lower = k.toLowerCase();
    // 跳过逐跳头和由客户端控制的 Range/Host
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'range'
    ) {
      continue;
    }
    if (lower === 'user-agent') hasUa = true;
    upstreamHeaders[k] = v;
  }
  if (!hasUa) {
    upstreamHeaders['User-Agent'] = DEFAULT_UA;
  }
  if (!Object.keys(upstreamHeaders).some((k) => k.toLowerCase() === 'accept')) {
    upstreamHeaders.Accept = '*/*';
  }

  const range = req.headers.get('range');
  if (range) {
    upstreamHeaders.Range = range;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  req.signal.addEventListener('abort', onAbort, { once: true });

  let response: Response;
  let finalUrl: string;
  try {
    const result = await fetchWithSafeRedirects(
      payload.url,
      { headers: upstreamHeaders, signal: controller.signal },
      { headerTimeoutMs: HEADER_TIMEOUT_MS }
    );
    response = result.res;
    finalUrl = result.finalUrl;
  } catch (err) {
    return NextResponse.json(
      { error: `流式代理请求失败: ${err instanceof Error ? err.message : '未知错误'}` },
      { status: 502 }
    );
  }

  const contentType = response.headers.get('content-type') || '';
  const isM3u8 =
    contentType.toLowerCase().includes('mpegurl') ||
    isHlsMediaUrl(finalUrl) ||
    isHlsMediaUrl(payload.url);

  if (isM3u8 && response.ok) {
    const text = await response.text();
    const rewritten = rewriteT4M3u8(text, finalUrl, payload.headers);
    return new NextResponse(rewritten, {
      status: response.status,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  const outHeaders = new Headers();
  for (const name of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'content-disposition',
  ]) {
    const val = response.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  outHeaders.set('Cache-Control', 'no-store, no-transform');
  outHeaders.set('X-Accel-Buffering', 'no');
  outHeaders.set('Access-Control-Allow-Origin', '*');

  return new Response(response.body, {
    status: response.status,
    headers: outHeaders,
  });
}
