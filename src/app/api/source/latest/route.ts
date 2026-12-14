import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream, getCache, setCache } from '@/lib/fetch-utils';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { buildT4Url, isT4SourceUrl, parseT4Classes, parseT4LatestItems } from '@/lib/t4';
import type { CmsLatestCategory, CmsLatestResponse, DoubanItem } from '@/lib/types';

export const runtime = 'nodejs';

const ADULT_RE = /伦理|福利|里番|写真|三级|情色|色情|成人|无码|有码|av|nsfw|18\+/i;

function buildCmsUrl(rawUrl: string, params: Record<string, string>): string {
  const u = new URL(rawUrl);
  u.searchParams.delete('ac');
  u.searchParams.delete('pg');
  u.searchParams.delete('t');
  u.searchParams.delete('wd');
  for (const [k, v] of Object.entries(params)) {
    if (v) u.searchParams.set(k, v);
  }
  return u.toString();
}

interface RawCmsClass {
  type_id?: string | number;
  type_name?: string;
}

interface RawCmsVod {
  vod_id?: string | number;
  vod_name?: string;
  vod_pic?: string;
  vod_remarks?: string;
  type_name?: string;
}

interface RawCmsPayload {
  class?: RawCmsClass[];
  list?: RawCmsVod[];
  page?: string | number;
  pagecount?: string | number;
  total?: string | number;
}

async function fetchClasses(baseUrl: string): Promise<CmsLatestCategory[]> {
  const key = `cms-classes:${baseUrl}`;
  const cached = getCache<CmsLatestCategory[]>(key);
  if (cached) return cached;

  const listUrl = buildCmsUrl(baseUrl, { ac: 'list', pg: '1' });
  const res = await fetchUpstream(listUrl, {
    timeoutMs: 8_000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as RawCmsPayload;
  const classes: CmsLatestCategory[] = Array.isArray(data.class)
    ? data.class
        .filter((c) => c && c.type_id !== undefined && c.type_name)
        .map((c) => ({ id: String(c.type_id), name: String(c.type_name).trim() }))
    : [];
  setCache(key, classes, 30 * 60_000);
  return classes;
}

async function fetchT4Classes(baseUrl: string): Promise<CmsLatestCategory[]> {
  const key = `t4-classes:${baseUrl}`;
  const cached = getCache<CmsLatestCategory[]>(key);
  if (cached) return cached;

  const res = await fetchUpstream(buildT4Url(baseUrl, {}), {
    timeoutMs: 10_000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as RawCmsPayload;
  const classes = parseT4Classes(data, false);
  if (classes.length > 0) setCache(key, classes, 30 * 60_000);
  return classes;
}

/** 获取指定苹果 CMS / TVBox T4 点播源的分类列表与最新更新列表 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const sourceUrl = (sp.get('url') || '').trim();
  const typeId = (sp.get('t') || '').trim();
  const page = Math.max(1, parseInt(sp.get('pg') || '1', 10) || 1);
  const filterAdult = sp.get('filterAdult') === '1';

  if (!sourceUrl) {
    return NextResponse.json({ error: '缺少源地址 url' }, { status: 400 });
  }

  try {
    new URL(sourceUrl);
  } catch {
    return NextResponse.json({ error: '无效的源地址' }, { status: 400 });
  }

  const verdict = await checkUpstreamAllowed(sourceUrl);
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 400 });
  }

  const cacheKey = `cms-latest:${sourceUrl}:${typeId}:${page}:${filterAdult ? '1' : '0'}`;
  const cached = getCache<CmsLatestResponse>(cacheKey);
  if (cached) return NextResponse.json(cached);

  try {
    if (isT4SourceUrl(sourceUrl)) {
      const targetUrl = typeId
        ? buildT4Url(sourceUrl, { t: typeId, pg: String(page) })
        : page > 1
          ? buildT4Url(sourceUrl, { pg: String(page) })
          : buildT4Url(sourceUrl, {});

      const [rawClasses, listRes] = await Promise.all([
        typeId || page > 1
          ? fetchT4Classes(sourceUrl).catch(() => [] as CmsLatestCategory[])
          : Promise.resolve([] as CmsLatestCategory[]),
        fetchUpstream(targetUrl, {
          timeoutMs: 12_000,
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
        }),
      ]);

      if (!listRes.ok) {
        return NextResponse.json({ error: `T4 源响应异常 (${listRes.status})` }, { status: 502 });
      }

      const data = (await listRes.json()) as RawCmsPayload;
      const inlineClasses = parseT4Classes(data, false);
      if (inlineClasses.length > 0 && !typeId && page === 1) {
        setCache(`t4-classes:${sourceUrl}`, inlineClasses, 30 * 60_000);
      }
      const mergedClasses = inlineClasses.length > 0 ? inlineClasses : rawClasses;
      const classes = filterAdult
        ? mergedClasses.filter((c) => !ADULT_RE.test(c.name))
        : mergedClasses;
      const items = parseT4LatestItems(data, filterAdult);

      const payload: CmsLatestResponse = {
        classes,
        items,
        page: Number(data.page) || page,
        pagecount: Number(data.pagecount) || (items.length > 0 ? page + 1 : page),
        total: Number(data.total) || items.length,
      };
      setCache(cacheKey, payload, 5 * 60_000);
      return NextResponse.json(payload);
    }

    const detailUrl = buildCmsUrl(sourceUrl, {
      ac: 'detail',
      pg: String(page),
      ...(typeId ? { t: typeId } : {}),
    });

    const [rawClasses, detailRes] = await Promise.all([
      fetchClasses(sourceUrl).catch(() => [] as CmsLatestCategory[]),
      fetchUpstream(detailUrl, {
        timeoutMs: 10_000,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      }),
    ]);

    if (!detailRes.ok) {
      return NextResponse.json({ error: `采集站响应异常 (${detailRes.status})` }, { status: 502 });
    }

    const detailData = (await detailRes.json()) as RawCmsPayload;
    const mergedClasses = rawClasses.length > 0
      ? rawClasses
      : Array.isArray(detailData.class)
        ? detailData.class
            .filter((c) => c && c.type_id !== undefined && c.type_name)
            .map((c) => ({ id: String(c.type_id), name: String(c.type_name).trim() }))
        : [];

    const classes = filterAdult
      ? mergedClasses.filter((c) => !ADULT_RE.test(c.name))
      : mergedClasses;

    const rawList = Array.isArray(detailData.list) ? detailData.list : [];
    const items: DoubanItem[] = [];
    const seen = new Set<string>();

    for (const v of rawList) {
      if (!v || !v.vod_name || !v.vod_pic) continue;
      if (filterAdult && v.type_name && ADULT_RE.test(v.type_name)) continue;
      const id = `cms_${String(v.vod_id ?? v.vod_name)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        title: String(v.vod_name).trim(),
        cover: String(v.vod_pic).trim(),
        rating: v.vod_remarks ? String(v.vod_remarks).trim().slice(0, 14) : undefined,
        isTv: v.type_name ? !v.type_name.includes('电影') && !v.type_name.includes('片') : true,
      });
    }

    const payload: CmsLatestResponse = {
      classes,
      items,
      page: Number(detailData.page) || page,
      pagecount: Number(detailData.pagecount) || (items.length > 0 ? page + 1 : page),
      total: Number(detailData.total) || items.length,
    };

    setCache(cacheKey, payload, 5 * 60_000);
    return NextResponse.json(payload);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '外部源最新列表获取失败' },
      { status: 502 }
    );
  }
}
