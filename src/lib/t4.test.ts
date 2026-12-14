import { afterEach, describe, expect, it } from 'vitest';
import {
  buildT4StreamUrl,
  buildT4Url,
  decodeT4PlayRef,
  encodeT4PlayRef,
  isT4PlayUrl,
  isT4SourceUrl,
  normalizeT4Headers,
  parseT4Classes,
  parseT4Detail,
  parseT4LatestItems,
  parseT4PlayQualities,
  parseT4SearchList,
  rewriteT4M3u8,
  signT4StreamToken,
  verifyT4StreamToken,
} from './t4';
import { allowPrivateSources, checkUpstreamAllowed, isValidProxyUrl } from './ssrf';

describe('T4 源识别与 URL 拼接', () => {
  it('正确识别 JarBridge / drpy-node / pwd / type=t4 且不误伤苹果 CMS', () => {
    expect(isT4SourceUrl('http://192.168.3.171:9988/t4/csp_YGP')).toBe(true);
    expect(isT4SourceUrl('http://192.168.3.171:9988/t4/%E7%B3%AF%E7%B1%B3')).toBe(true);
    expect(isT4SourceUrl('http://192.168.3.236:5757/api/%E7%BA%A2%E7%89%9B%E8%B5%84%E6%BA%90?pwd=secret')).toBe(true);
    expect(isT4SourceUrl('http://192.168.3.236:5757/api/wogg')).toBe(true);
    expect(isT4SourceUrl('https://example.com/custom?type=t4')).toBe(true);
    expect(isT4SourceUrl('https://example.com/custom?pwd=123')).toBe(true);

    // 标准苹果 CMS 必须返回 false
    expect(isT4SourceUrl('https://example.com/api.php/provide/vod')).toBe(false);
    expect(isT4SourceUrl('https://example.com/api.php/provide/vod/')).toBe(false);
    expect(isT4SourceUrl('https://example.com/api.php/provide/vod?ac=list')).toBe(false);
    expect(isT4SourceUrl('not-a-url')).toBe(false);
  });

  it('buildT4Url 保留 pwd 且不产生双问号', () => {
    const base = 'http://192.168.3.236:5757/api/wogg?pwd=abc';
    const url = buildT4Url(base, { wd: '庆余年', pg: '1' });
    expect(url.split('?').length).toBe(2);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('pwd')).toBe('abc');
    expect(parsed.searchParams.get('wd')).toBe('庆余年');
    expect(parsed.searchParams.get('pg')).toBe('1');
  });
});

describe('T4 播放协议串编解码与详情解析', () => {
  it('encodeT4PlayRef / decodeT4PlayRef 往返一致', () => {
    const ref = {
      sourceUrl: 'http://192.168.3.236:5757/api/wogg?pwd=abc',
      flag: '夸克4K',
      id: 'https://pan.quark.cn/s/123456',
    };
    const encoded = encodeT4PlayRef(ref);
    expect(isT4PlayUrl(encoded)).toBe(true);
    expect(decodeT4PlayRef(encoded)).toEqual(ref);
    expect(decodeT4PlayRef('https://example.com/a.m3u8')).toBeNull();
    expect(decodeT4PlayRef('t4play://not-valid-json')).toBeNull();
  });

  it('parseT4Detail 解析多线路与分集标题', () => {
    const data = {
      list: [
        {
          vod_id: '/vod/detail/123.html',
          vod_name: '测试剧集',
          vod_pic: 'https://img.example.com/cover.jpg',
          vod_play_from: '夸克4K$$$直连线路',
          vod_play_url: '第01集$quark_id_1#第02集$quark_id_2$$$高清$https://cdn.example.com/1.m3u8',
        },
      ],
    };
    const detail = parseT4Detail(data, {
      key: 'env_0',
      name: '玩偶哥哥',
      url: 'http://192.168.3.236:5757/api/wogg',
    });

    expect(detail.videoInfo.title).toBe('测试剧集');
    expect(detail.playLines).toHaveLength(2);
    expect(detail.playLines?.[0].name).toBe('夸克4K');
    expect(detail.playLines?.[0].episodeTitles).toEqual(['第01集', '第02集']);
    expect(detail.episodes).toHaveLength(2);
    expect(isT4PlayUrl(detail.episodes[0])).toBe(true);
    expect(decodeT4PlayRef(detail.episodes[0])).toEqual({
      sourceUrl: 'http://192.168.3.236:5757/api/wogg',
      flag: '夸克4K',
      id: 'quark_id_1',
    });
    expect(detail.playLines?.[1].name).toBe('直连线路');
    expect(decodeT4PlayRef(detail.playLines![1].episodes[0])).toEqual({
      sourceUrl: 'http://192.168.3.236:5757/api/wogg',
      flag: '直连线路',
      id: 'https://cdn.example.com/1.m3u8',
    });
  });

  it('parseT4Classes / parseT4LatestItems / parseT4SearchList 正常归一化', () => {
    const raw = {
      class: [
        { type_id: 1, type_name: '电影' },
        { type_id: 2, type_name: '伦理片' },
      ],
      list: [
        { vod_id: 'a/1', vod_name: '流浪地球', vod_pic: 'https://img/1.jpg', vod_remarks: '4K', type_name: '电影' },
        { vod_id: 'a/2', vod_name: '成人条目', vod_pic: 'https://img/2.jpg', type_name: '福利片' },
      ],
    };
    expect(parseT4Classes(raw, true)).toEqual([{ id: '1', name: '电影' }]);
    const items = parseT4LatestItems(raw, true);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('流浪地球');
    expect(items[0].isTv).toBe(false);

    const search = parseT4SearchList(raw, {
      key: 'k',
      name: 's',
      url: 'http://192.168.3.171:9988/t4/test',
    });
    expect(search).toHaveLength(2);
    expect(search[0].vodId).toBe('a/1');
  });
});

describe('T4 播放画质解析与流式代理签名', () => {
  const prevPassword = process.env.PASSWORD;

  afterEach(() => {
    if (prevPassword === undefined) delete process.env.PASSWORD;
    else process.env.PASSWORD = prevPassword;
  });

  it('parseT4PlayQualities 支持数组多画质与单字符串', () => {
    const arr = ['原画', 'https://dl.example.com/4k.mkv', '超清', 'https://dl.example.com/1080p.m3u8'];
    expect(parseT4PlayQualities(arr)).toEqual([
      { label: '原画', url: 'https://dl.example.com/4k.mkv' },
      { label: '超清', url: 'https://dl.example.com/1080p.m3u8' },
    ]);
    expect(parseT4PlayQualities('https://cdn.example.com/index.m3u8')).toEqual([
      { label: '默认', url: 'https://cdn.example.com/index.m3u8' },
    ]);
  });

  it('normalizeT4Headers 支持对象与 JSON 字符串', () => {
    expect(normalizeT4Headers('{"Referer":"https://pan.quark.cn/","Cookie":"a=1"}')).toEqual({
      Referer: 'https://pan.quark.cn/',
      Cookie: 'a=1',
    });
    expect(normalizeT4Headers({ 'User-Agent': 'TestUA' })).toEqual({ 'User-Agent': 'TestUA' });
  });

  it('signT4StreamToken / verifyT4StreamToken 校验签名与过期', () => {
    process.env.PASSWORD = 'unit-test-pass';
    const token = signT4StreamToken({
      url: 'https://cdn.example.com/video.mp4',
      headers: { Cookie: 'sid=123', Referer: 'https://pan.quark.cn/' },
    });
    const verified = verifyT4StreamToken(token);
    expect(verified).toEqual({
      url: 'https://cdn.example.com/video.mp4',
      headers: { Cookie: 'sid=123', Referer: 'https://pan.quark.cn/' },
    });

    // 篡改签名必须拒绝
    expect(verifyT4StreamToken(token + 'x')).toBeNull();

    // 过期 token 必须拒绝
    const expired = signT4StreamToken({ url: 'https://cdn.example.com/v.mp4' }, -1000);
    expect(verifyT4StreamToken(expired)).toBeNull();
  });

  it('rewriteT4M3u8 重写分片与密钥 URI 到带签名的 /api/t4/stream', () => {
    process.env.PASSWORD = 'unit-test-pass';
    const m3u8 = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
      '#EXTINF:6.0,',
      'seg001.ts',
    ].join('\n');
    const rewritten = rewriteT4M3u8(m3u8, 'https://cdn.example.com/live/index.m3u8', {
      Referer: 'https://example.com/',
    });
    expect(rewritten).toContain('URI="/api/t4/stream?token=');
    expect(rewritten).toContain('\n/api/t4/stream?token=');
    const streamUrl = buildT4StreamUrl('https://cdn.example.com/video.mp4', { Cookie: 'a=1' });
    expect(streamUrl).toContain('/api/t4/stream?token=');
    expect(streamUrl).toContain('&mode=native');
  });
});

describe('ALLOW_PRIVATE_SOURCES 受控放行私有网段', () => {
  const prevAllow = process.env.ALLOW_PRIVATE_SOURCES;

  afterEach(() => {
    if (prevAllow === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = prevAllow;
  });

  it('未开启时保持原有 SSRF 防护，开启后放行私有网段并仍拦截云元数据', async () => {
    delete process.env.ALLOW_PRIVATE_SOURCES;
    expect(allowPrivateSources()).toBe(false);
    expect(isValidProxyUrl('http://192.168.3.171:9988/t4/test')).toBe(false);
    expect((await checkUpstreamAllowed('http://192.168.3.236:5757/api/test')).ok).toBe(false);

    process.env.ALLOW_PRIVATE_SOURCES = '1';
    expect(allowPrivateSources()).toBe(true);
    expect(isValidProxyUrl('http://192.168.3.171:9988/t4/test')).toBe(true);
    expect(isValidProxyUrl('http://10.0.0.5:8080/api/test')).toBe(true);
    expect(isValidProxyUrl('http://172.16.0.2:8080/api/test')).toBe(true);
    expect(isValidProxyUrl('http://127.0.0.1:5757/api/test')).toBe(true);
    expect((await checkUpstreamAllowed('http://192.168.3.236:5757/api/test')).ok).toBe(true);

    // 仍拒绝云元数据与非 http(s)
    expect(isValidProxyUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isValidProxyUrl('file:///etc/passwd')).toBe(false);
  });
});
