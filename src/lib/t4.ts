import crypto from 'node:crypto';
import { cmsRequestHeaders, isAdultContent } from './cms-parser';
import { fetchUpstream } from './fetch-utils';
import { getPassword } from './auth';
import type {
  CmsLatestCategory,
  DoubanItem,
  PlayLine,
  SearchResultItem,
  VideoDetail,
} from './types';

export const T4_PLAY_PREFIX = 't4play://';

const ADULT_RE = /伦理|福利|里番|写真|三级|情色|色情|成人|无码|有码|av|nsfw|18\+/i;
const DEFAULT_STREAM_TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时

export interface T4PlayRef {
  sourceUrl: string;
  flag: string;
  id: string;
}

export interface RawT4Quality {
  label: string;
  url: string;
  headers?: Record<string, string>;
}

export interface ResolvedT4Play {
  url: string;
  qualities: RawT4Quality[];
  headers: Record<string, string>;
  parse: number;
}

export interface T4StreamTokenPayload {
  url: string;
  headers: Record<string, string>;
}

/**
 * 判定是否为 TVBox T4 接口源：
 * - JarBridge 形态：路径含 `/t4/` 或以 `/t4` 结尾
 * - drpy-node 形态：路径含 `/api/` 且非 `.php`（不误伤标准苹果 CMS `/api.php/provide/vod`）
 * - 显式查询参数：`pwd=` 或 `type=t4`
 */
export function isT4SourceUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const typeParam = parsed.searchParams.get('type')?.trim().toLowerCase();
    if (typeParam === 't4') return true;
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.includes('.php')) return false;
    if (pathname.includes('/t4/') || pathname.endsWith('/t4')) return true;
    if (pathname.includes('/api/')) return true;
    if (parsed.searchParams.has('pwd')) return true;
    return false;
  } catch {
    return false;
  }
}

export function isT4PlayUrl(url: string): boolean {
  return typeof url === 'string' && url.startsWith(T4_PLAY_PREFIX);
}

/**
 * 安全拼接 T4 请求 URL：始终基于 `new URL(baseUrl)` + `searchParams.set(...)`，
 * 保留 `pwd` 等原有参数，绝不出现双 `?`。
 */
export function buildT4Url(
  baseUrl: string,
  params: Record<string, string | undefined>
): string {
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') {
      u.searchParams.delete(k);
    } else {
      u.searchParams.set(k, v);
    }
  }
  return u.toString();
}

export function encodeT4PlayRef(ref: T4PlayRef): string {
  const json = JSON.stringify({
    sourceUrl: ref.sourceUrl,
    flag: ref.flag,
    id: ref.id,
  });
  return `${T4_PLAY_PREFIX}${Buffer.from(json, 'utf8').toString('base64url')}`;
}

export function decodeT4PlayRef(raw: string): T4PlayRef | null {
  if (!isT4PlayUrl(raw)) return null;
  try {
    const encoded = raw.slice(T4_PLAY_PREFIX.length).trim();
    if (!encoded) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<T4PlayRef>;
    if (
      typeof parsed.sourceUrl !== 'string' ||
      !/^https?:\/\//.test(parsed.sourceUrl) ||
      typeof parsed.id !== 'string' ||
      !parsed.id.trim()
    ) {
      return null;
    }
    return {
      sourceUrl: parsed.sourceUrl,
      flag: typeof parsed.flag === 'string' ? parsed.flag : '',
      id: parsed.id,
    };
  } catch {
    return null;
  }
}

interface RawT4Class {
  type_id?: string | number;
  type_name?: string;
}

interface RawT4Vod {
  vod_id?: string | number;
  vod_name?: string;
  vod_pic?: string;
  vod_remarks?: string;
  type_name?: string;
  vod_year?: string | number;
  vod_area?: string;
  vod_director?: string;
  vod_actor?: string;
  vod_content?: string;
  vod_play_from?: string;
  vod_play_url?: string;
}

interface RawT4Payload {
  class?: RawT4Class[];
  list?: RawT4Vod[] | null;
  page?: string | number;
  pagecount?: string | number;
  total?: string | number;
}

export function parseT4Classes(data: unknown, filterAdult = false): CmsLatestCategory[] {
  if (!data || typeof data !== 'object') return [];
  const raw = (data as RawT4Payload).class;
  if (!Array.isArray(raw)) return [];
  const list = raw
    .filter((c) => c && c.type_id !== undefined && c.type_name)
    .map((c) => ({ id: String(c.type_id), name: String(c.type_name).trim() }))
    .filter((c) => c.id && c.name);
  return filterAdult ? list.filter((c) => !ADULT_RE.test(c.name)) : list;
}

export function parseT4LatestItems(data: unknown, filterAdult = false): DoubanItem[] {
  if (!data || typeof data !== 'object') return [];
  const rawList = (data as RawT4Payload).list;
  if (!Array.isArray(rawList)) return [];
  const items: DoubanItem[] = [];
  const seen = new Set<string>();
  for (const v of rawList) {
    if (!v || !v.vod_name) continue;
    if (filterAdult && v.type_name && (ADULT_RE.test(v.type_name) || isAdultContent(v.type_name))) {
      continue;
    }
    const title = String(v.vod_name).trim();
    if (!title) continue;
    const rawId = v.vod_id !== undefined && v.vod_id !== null ? String(v.vod_id) : title;
    const id = `cms_${rawId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      title,
      cover: typeof v.vod_pic === 'string' ? v.vod_pic.trim() : '',
      rating: v.vod_remarks ? String(v.vod_remarks).trim().slice(0, 14) : undefined,
      isTv: v.type_name ? !v.type_name.includes('电影') && !v.type_name.includes('片') : true,
    });
  }
  return items;
}

export function parseT4SearchList(
  data: unknown,
  source: { key: string; name: string; url: string; isAdult?: boolean }
): SearchResultItem[] {
  if (!data || typeof data !== 'object') throw new Error('T4 接口返回格式无效');
  const rawList = (data as RawT4Payload).list;
  if (rawList !== null && rawList !== undefined && !Array.isArray(rawList)) {
    throw new Error('T4 接口返回格式无效');
  }
  return (Array.isArray(rawList) ? rawList : [])
    .filter((item) => item && (item.vod_id !== undefined || item.vod_name))
    .map((vod) => ({
      sourceKey: source.key,
      sourceName: source.name,
      vodId: String(vod.vod_id ?? ''),
      name: String(vod.vod_name ?? '').trim(),
      pic: typeof vod.vod_pic === 'string' ? vod.vod_pic.trim() : undefined,
      typeName: typeof vod.type_name === 'string' ? vod.type_name.trim() : undefined,
      year: vod.vod_year !== undefined && vod.vod_year !== null ? String(vod.vod_year).trim() || undefined : undefined,
      area: typeof vod.vod_area === 'string' ? vod.vod_area.trim() || undefined : undefined,
      remarks: typeof vod.vod_remarks === 'string' ? vod.vod_remarks.trim() || undefined : undefined,
      sourceUrl: source.url,
      isAdult: source.isAdult,
    }));
}

function str(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    return s || undefined;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/**
 * 解析 T4 详情响应（`?ac=detail&ids=<id>`）：
 * - 解析 `vod_play_from`（`$$$` 分隔）与 `vod_play_url`（`$$$` 分隔线路，`#` 分隔集，`$` 分隔标题与播放参数）
 * - 每集 URL 统一编码为 `t4play://<base64url(JSON({sourceUrl, flag, id}))>`，供播放页按需做二次解析
 * - 同时保留全部线路 `playLines` 与分集标题 `episodeTitles`
 */
export function parseT4Detail(
  data: unknown,
  source: { key: string; name: string; url: string }
): VideoDetail {
  const payload = data as RawT4Payload | null;
  if (!payload || !Array.isArray(payload.list) || payload.list.length === 0) {
    throw new Error('获取到的 T4 详情内容无效');
  }
  const vod = payload.list[0];
  const rawFrom = String(vod.vod_play_from ?? '');
  const rawPlayUrl = String(vod.vod_play_url ?? '');

  const flags = rawFrom ? rawFrom.split('$$$').map((s) => s.trim()) : [];
  const groups = rawPlayUrl ? rawPlayUrl.split('$$$') : [];

  const playLines: PlayLine[] = [];
  for (let i = 0; i < groups.length; i++) {
    const groupStr = groups[i]?.trim();
    if (!groupStr) continue;
    const flag = flags[i] || `线路${i + 1}`;
    const episodes: string[] = [];
    const episodeTitles: string[] = [];

    for (const seg of groupStr.split('#')) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const dollarIdx = trimmed.indexOf('$');
      const epTitle = dollarIdx >= 0 ? trimmed.slice(0, dollarIdx).trim() : `第${episodes.length + 1}集`;
      const epId = dollarIdx >= 0 ? trimmed.slice(dollarIdx + 1).trim() : trimmed;
      if (!epId) continue;
      episodes.push(
        encodeT4PlayRef({
          sourceUrl: source.url,
          flag,
          id: epId,
        })
      );
      episodeTitles.push(epTitle || `第${episodes.length}集`);
    }

    if (episodes.length > 0) {
      playLines.push({ name: flag, episodes, episodeTitles });
    }
  }

  const primary = playLines[0];

  return {
    episodes: primary ? primary.episodes : [],
    episodeTitles: primary ? primary.episodeTitles : undefined,
    playLines: playLines.length > 0 ? playLines : undefined,
    videoInfo: {
      title: str(vod.vod_name),
      cover: str(vod.vod_pic),
      desc: str(vod.vod_content),
      typeName: str(vod.type_name),
      year: str(vod.vod_year),
      area: str(vod.vod_area),
      director: str(vod.vod_director),
      actor: str(vod.vod_actor),
      remarks: str(vod.vod_remarks),
      sourceKey: source.key,
      sourceName: source.name,
      sourceUrl: source.url,
    },
  };
}

/** 归一化 T4 返回的 header（兼容对象或 JSON 字符串） */
export function normalizeT4Headers(raw: unknown): Record<string, string> {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === 'string' && v.trim()) {
      out[key] = v.trim();
    } else if (typeof v === 'number') {
      out[key] = String(v);
    }
  }
  return out;
}

const LOCAL_PROXY_URL_RE =
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::(?:-1|\d+))?\/proxy\?/i;

function parseHeaderLines(text: string): Record<string, string> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    const parsed = normalizeT4Headers(trimmed);
    if (Object.keys(parsed).length > 0) return parsed;
  }
  const out: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (!key || !val || !/^[A-Za-z0-9-]+$/.test(key)) continue;
    if (/%[0-9A-Fa-f]{2}/.test(val)) {
      try {
        val = decodeURIComponent(val);
      } catch {
        // ignore malformed percent encoding
      }
    }
    out[key] = val;
  }
  return out;
}

function decodeProxyHeadersParam(raw: string): Record<string, string> {
  const candidates: string[] = [raw.trim()];
  if (raw.includes('%')) {
    try {
      const dec = decodeURIComponent(raw).trim();
      if (dec && dec !== candidates[0]) candidates.unshift(dec);
    } catch {
      // ignore malformed percent encoding
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.startsWith('{')) {
      const direct = parseHeaderLines(candidate);
      if (Object.keys(direct).length > 0) return direct;
    }
    // 兼容 URL-safe Base64 与 URLSearchParams 将 '+' 解为空格的情况
    const normalized = candidate.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
    const padLen = normalized.length % 4;
    const padded = padLen === 0 ? normalized : normalized + '='.repeat(4 - padLen);
    try {
      const decoded = Buffer.from(padded, 'base64').toString('utf8');
      const parsed = parseHeaderLines(decoded);
      if (Object.keys(parsed).length > 0) return parsed;
    } catch {
      // ignore invalid base64
    }
  }
  return {};
}

/**
 * 解包 TVBox / JarBridge 本地代理地址（如 `http://127.0.0.1:-1/proxy?do=m3u8&url=...&headers=<base64>`）：
 * - 不直接对含 `:-1` 的 URL 调用 `new URL()`，先切 `?` 后半段用 `URLSearchParams` 解析
 * - 提取 `url` 参数替换原始播放地址
 * - 解码 `headers` 参数（兼容 Base64 / URL-safe Base64 / JSON / `Key: Value` 行格式）
 */
export function unwrapLocalProxyUrl(rawUrl: string): {
  url: string;
  headers: Record<string, string>;
} {
  const trimmed = rawUrl.trim();
  if (!LOCAL_PROXY_URL_RE.test(trimmed)) {
    return { url: trimmed, headers: {} };
  }

  const qIdx = trimmed.indexOf('?');
  if (qIdx < 0) {
    return { url: trimmed, headers: {} };
  }

  const query = trimmed.slice(qIdx + 1);
  const sp = new URLSearchParams(query);

  let targetUrl = (sp.get('url') || '').trim();
  if (targetUrl && !/^https?:\/\//i.test(targetUrl)) {
    try {
      const decoded = decodeURIComponent(targetUrl).trim();
      if (/^https?:\/\//i.test(decoded)) {
        targetUrl = decoded;
      }
    } catch {
      // ignore
    }
  }

  const rawHeaders = sp.get('headers');
  const headers = rawHeaders ? decodeProxyHeadersParam(rawHeaders) : {};

  return {
    url: /^https?:\/\//i.test(targetUrl) ? targetUrl : trimmed,
    headers,
  };
}

/**
 * 解析 T4 播放接口返回的 `url` 字段：
 * - 字符串：单个播放地址
 * - 数组：成对 `["原画", "https://...", "超清", "https://..."]` 或纯 URL 数组
 * - 自动解包 `http://127.0.0.1:-1/proxy?...` 本地代理地址并保留解包出的 headers
 */
export function parseT4PlayQualities(rawUrl: unknown): RawT4Quality[] {
  const qualities: RawT4Quality[] = [];
  const seen = new Set<string>();

  const push = (label: string, url: string) => {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    const unwrapped = unwrapLocalProxyUrl(trimmed);
    const u = unwrapped.url;
    if (!/^https?:\/\//i.test(u)) return;
    if (seen.has(u)) return;
    seen.add(u);
    const hasHeaders = Object.keys(unwrapped.headers).length > 0;
    qualities.push({
      label: label.trim() || `画质${qualities.length + 1}`,
      url: u,
      ...(hasHeaders ? { headers: unwrapped.headers } : {}),
    });
  };

  if (typeof rawUrl === 'string') {
    push('默认', rawUrl);
    return qualities;
  }

  if (Array.isArray(rawUrl)) {
    for (let i = 0; i < rawUrl.length; i++) {
      const cur = typeof rawUrl[i] === 'string' ? (rawUrl[i] as string).trim() : '';
      if (!cur) continue;
      if (/^https?:\/\//i.test(cur)) {
        push(`线路${qualities.length + 1}`, cur);
      } else {
        const next = typeof rawUrl[i + 1] === 'string' ? (rawUrl[i + 1] as string).trim() : '';
        if (/^https?:\/\//i.test(next)) {
          push(cur, next);
          i += 1;
        }
      }
    }
  }

  return qualities;
}

/** 判定播放 URL 是否为 HLS 清单 */
export function isHlsMediaUrl(url: string): boolean {
  const bare = url.toLowerCase().split(/[?#]/, 1)[0];
  return bare.endsWith('.m3u8') || bare.endsWith('.m3u');
}

/** 判定播放 URL 是否为原生视频流（非 m3u8 的直链或网盘 MP4/MKV） */
export function isNativeDirectUrl(url: string): boolean {
  if (isHlsMediaUrl(url)) return false;
  const bare = url.toLowerCase().split(/[?#]/, 1)[0];
  if (/\.(mp4|m4v|mov|webm|mkv|avi|flv|ogv|ogg)$/i.test(bare)) return true;
  // 夸克/阿里等网盘直链路径常不含扩展名，但也不是 m3u8
  return true;
}

/**
 * 发起 T4 二次解析：`GET ?play=<id>&flag=<flag>`
 * 若上游返回多画质数组，优先选择 `.m3u8` 或第一个有效地址（如原画/超清）。
 */
export async function resolveT4Play(
  sourceUrl: string,
  flag: string,
  id: string
): Promise<ResolvedT4Play> {
  const apiUrl = buildT4Url(sourceUrl, {
    play: id,
    ...(flag ? { flag } : {}),
  });

  const res = await fetchUpstream(apiUrl, {
    timeoutMs: 15_000,
    headers: cmsRequestHeaders(),
  });
  if (!res.ok) {
    throw new Error(`T4 播放解析失败 (HTTP ${res.status})`);
  }

  const data = (await res.json()) as {
    url?: unknown;
    header?: unknown;
    headers?: unknown;
    parse?: unknown;
    errMsg?: unknown;
    msg?: unknown;
    error?: unknown;
  };

  let qualities = parseT4PlayQualities(data?.url);
  const topHeaders = normalizeT4Headers(data?.header ?? data?.headers);
  const parse = Number(data?.parse ?? 0) || 0;

  // 兜底：若上游未返回有效 URL，但原始播放参数本身就是直链 URL
  if (qualities.length === 0 && /^https?:\/\//i.test(id)) {
    const unwrapped = unwrapLocalProxyUrl(id);
    const hasHeaders = Object.keys(unwrapped.headers).length > 0;
    qualities = [
      {
        label: '默认',
        url: unwrapped.url,
        ...(hasHeaders ? { headers: unwrapped.headers } : {}),
      },
    ];
  }

  if (qualities.length === 0) {
    const pickMsg = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    const upstreamMsg =
      pickMsg(data?.errMsg) || pickMsg(data?.msg) || pickMsg(data?.error);
    throw new Error(upstreamMsg || 'T4 未返回有效播放地址');
  }

  // 优先选第一个 .m3u8（浏览器兼容性最好），否则选第一档（如原画/超清）
  const preferred = qualities.find((q) => isHlsMediaUrl(q.url)) ?? qualities[0];
  const headers: Record<string, string> = {
    ...(preferred.headers ?? {}),
    ...topHeaders,
  };

  return {
    url: preferred.url,
    qualities,
    headers,
    parse,
  };
}

// —— 带自定义 Header 的流式代理 HMAC 签名 Token ——

function getStreamSecret(): string {
  if (process.env.PROXY_SECRET) {
    return crypto
      .createHash('sha256')
      .update(process.env.PROXY_SECRET + ':libretv::t4-stream')
      .digest('hex');
  }
  return crypto
    .createHash('sha256')
    .update(getPassword() + ':libretv::t4-stream-salt')
    .digest('hex');
}

function signHmac(data: string): string {
  return crypto.createHmac('sha256', getStreamSecret()).update(data).digest('base64url');
}

export function signT4StreamToken(
  payload: { url: string; headers?: Record<string, string> },
  ttlMs = DEFAULT_STREAM_TOKEN_TTL_MS
): string {
  const body = {
    u: payload.url,
    ...(payload.headers && Object.keys(payload.headers).length > 0 ? { h: payload.headers } : {}),
    exp: Date.now() + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = signHmac(encoded);
  return `${encoded}.${sig}`;
}

export function verifyT4StreamToken(token: string | null | undefined): T4StreamTokenPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signHmac(encoded);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      u?: unknown;
      h?: unknown;
      exp?: unknown;
    };
    if (typeof parsed.u !== 'string' || !/^https?:\/\//i.test(parsed.u)) return null;
    if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
    return {
      url: parsed.u,
      headers: normalizeT4Headers(parsed.h),
    };
  } catch {
    return null;
  }
}

export function buildT4StreamUrl(
  url: string,
  headers?: Record<string, string>,
  isHls?: boolean
): string {
  const token = signT4StreamToken({ url, headers });
  const mode = isHls ?? isHlsMediaUrl(url) ? 'hls' : 'native';
  return `/api/t4/stream?token=${encodeURIComponent(token)}&mode=${mode}`;
}

/**
 * 若带自定义 Header 的目标本身是 m3u8 清单，将其中的分片 / 子清单 / URI="..."
 * 重写为同样携带签名 Header 的 `/api/t4/stream` 地址，避免分片请求丢失 Referer/Cookie。
 */
export function rewriteT4M3u8(
  content: string,
  baseUrl: string,
  headers: Record<string, string>
): string {
  const wrap = (rawRef: string): string => {
    try {
      const abs = new URL(rawRef, baseUrl).href;
      return buildT4StreamUrl(abs, headers, isHlsMediaUrl(abs));
    } catch {
      return rawRef;
    }
  };

  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => `URI="${wrap(uri)}"`);
      }
      return wrap(trimmed);
    })
    .join('\n');
}
