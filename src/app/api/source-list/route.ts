import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { checkLiveUrlAllowed, checkUpstreamAllowed } from '@/lib/ssrf';
import { fetchUpstream } from '@/lib/fetch-utils';
import {
  describeParseStats,
  isTvboxPayload,
  parseSubscriptionJson,
  parseSubscriptionPayload,
  withSkipped,
} from '@/lib/tvbox-parser';
import type { SourceListPayload } from '@/lib/types';

export const runtime = 'nodejs';

/** 判断是否为需要 JarBridge 桥接的 TVBox Spider（type=3 且 api 以 csp_ 开头）站点 */
function isCspSpiderSite(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const site = entry as Record<string, unknown>;
  const type = typeof site.type === 'number' ? site.type : Number(site.type);
  const api = typeof site.api === 'string' ? site.api.trim() : '';
  return type === 3 && /^csp_/i.test(api);
}

/** 读取并归一化 JAR_BRIDGE_URL（例如 http://192.168.3.182:9988） */
function getJarBridgeUrl(): string | null {
  const raw = (process.env.JAR_BRIDGE_URL || '').trim().replace(/\/+$/, '');
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  return raw;
}

/**
 * 若原始订阅为包含 type=3 (csp_*) 站点的 TVBox 配置且已配置 JAR_BRIDGE_URL，
 * 自动调用 JarBridge 加载该订阅并拉取转换后的 T4 sites，替换原 csp_* 条目。
 * 若桥接不可达或失败，记录日志并原样返回，优雅降级不阻断其余源导入。
 */
async function tryBridgeTvboxJar(rawJson: unknown, targetUrl: string): Promise<unknown> {
  const bridgeUrl = getJarBridgeUrl();
  if (!bridgeUrl || !isTvboxPayload(rawJson)) return rawJson;

  const record = rawJson as Record<string, unknown>;
  const rawSites = Array.isArray(record.sites) ? record.sites : [];
  if (!rawSites.some(isCspSpiderSite)) return rawJson;

  try {
    const loadRes = await fetchUpstream(`${bridgeUrl}/api/load`, {
      method: 'POST',
      timeoutMs: 20000,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ url: targetUrl }),
    });
    if (!loadRes.ok) {
      console.warn(`[source-list] JarBridge /api/load 返回 HTTP ${loadRes.status}，已降级为普通解析`);
      return rawJson;
    }

    const configRes = await fetchUpstream(`${bridgeUrl}/config`, {
      timeoutMs: 8000,
      headers: { Accept: 'application/json' },
    });
    if (!configRes.ok) {
      console.warn(`[source-list] JarBridge /config 返回 HTTP ${configRes.status}，已降级为普通解析`);
      return rawJson;
    }

    const configText = await configRes.text();
    const bridgeJson = parseSubscriptionJson(configText);
    const bridgeSites =
      bridgeJson && typeof bridgeJson === 'object' && !Array.isArray(bridgeJson) && Array.isArray((bridgeJson as Record<string, unknown>).sites)
        ? ((bridgeJson as Record<string, unknown>).sites as unknown[])
        : [];

    if (bridgeSites.length === 0) {
      console.warn('[source-list] JarBridge /config 未返回任何站点，已降级为普通解析');
      return rawJson;
    }

    // 用桥接得到的 T4 站点替换原有的 csp_* 站点，避免已成功桥接的站点再被计入 Spider 跳过统计
    const nonCspSites = rawSites.filter((site) => !isCspSpiderSite(site));
    return {
      ...record,
      sites: [...nonCspSites, ...bridgeSites],
    };
  } catch (err) {
    console.warn(
      `[source-list] JarBridge 桥接失败，已降级为普通解析: ${err instanceof Error ? err.message : String(err)}`
    );
    return rawJson;
  }
}

/**
 * 拉取远程数据源订阅，自动识别三种格式：
 * 1. LibreTV-SourceList JSON：{ name?, sources: [点播源], liveSources: [直播源] }（也接受裸数组与老格式）；
 * 2. 接口目录 JSON：[{ name?, baseUrl, enabled? }]；
 * 3. TVBOX 配置 JSON：{ sites: [站点], lives: [直播源] }，支持 type=1 苹果 CMS、type=4 T4 HTTP 接口与 M3U 直播；
 *    若配置了 JAR_BRIDGE_URL 且存在 type=3 的 csp_* 站点，会自动通过 JarBridge 转为 T4 站点合并导入。
 *
 * 点播源与直播源的地址放行策略不同（点播遵循 ALLOW_PRIVATE_SOURCES / checkUpstreamAllowed，
 * 直播遵循 LIVE_ALLOW_PRIVATE / checkLiveUrlAllowed），因此两类分别校验。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const requestUrl = new URL(req.url);
  const target = (requestUrl.searchParams.get('url') || '').trim();
  if (!/^https?:\/\//.test(target)) {
    return NextResponse.json({ error: '无效的订阅地址' }, { status: 400 });
  }

  const verdict = await checkUpstreamAllowed(target);
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 403 });
  }

  try {
    const res = await fetchUpstream(target, { timeoutMs: 8000, headers: { Accept: 'application/json' } });
    if (!res.ok) {
      return NextResponse.json({ error: `订阅地址返回 HTTP ${res.status}` }, { status: 502 });
    }
    // 读文本而非 res.json()：部分配置带注释/尾随逗号，需要宽容解析
    const text = await res.text();

    let rawJson: unknown;
    try {
      rawJson = parseSubscriptionJson(text);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : '订阅内容格式不正确' },
        { status: 400 }
      );
    }

    const effectiveJson = await tryBridgeTvboxJar(rawJson, target);

    let parsed;
    try {
      parsed = parseSubscriptionPayload(effectiveJson);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : '订阅内容格式不正确' },
        { status: 400 }
      );
    }

    // 点播源：使用与 checkUpstreamAllowed 一致的策略（开启 ALLOW_PRIVATE_SOURCES 时放行局域网自有源）
    const checkedSources = await Promise.all(
      parsed.sources.map(async (s) => ((await checkUpstreamAllowed(s.url)).ok ? s : null))
    );
    const sources = checkedSources.filter((s): s is NonNullable<typeof s> => s !== null);

    // 直播源：按直播策略校验，EPG 地址非法时丢弃该字段而非整条源
    const checkedLive = await Promise.all(
      parsed.liveSources.map(async (s) => {
        if (!(await checkLiveUrlAllowed(s.url)).ok) return null;
        if (s.epg && !(await checkLiveUrlAllowed(s.epg)).ok) return { ...s, epg: undefined };
        return s;
      })
    );
    const liveSources = checkedLive.filter((s): s is NonNullable<typeof s> => s !== null);

    // 被服务端校验拦下的条目也计入统计，用户能看清「配置里有 N 条却只导入 M 条」的原因
    const dropped = parsed.sources.length - sources.length + (parsed.liveSources.length - liveSources.length);
    const stats = withSkipped(parsed.stats, 'invalidUrl', dropped);

    if (sources.length === 0 && liveSources.length === 0) {
      const detail = describeParseStats(stats);
      return NextResponse.json(
        { error: detail ? `订阅未导入任何可用源：${detail}` : '订阅内容为空' },
        { status: 400 }
      );
    }

    const payload: SourceListPayload = { name: parsed.name, sources, liveSources, stats };
    return NextResponse.json(payload);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '订阅拉取失败' },
      { status: 502 }
    );
  }
}
