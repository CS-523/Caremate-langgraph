import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const BILI_HEADERS_BASE = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

let cachedAnonBuvid = '';
let cachedAnonBuvidAt = 0;

function sanitizeHeaderCookie(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Strip CR/LF and control characters to prevent HTTP header injection
  return raw.replace(/[\r\n\0\x00-\x1f\x7f]/g, '').trim().slice(0, 4096);
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function stripHtmlTags(input: string): string {
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatPlayCount(num: unknown): string {
  const n = Number(num);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万播放`;
  return `${Math.round(n)}播放`;
}

function formatMmss(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(mm).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function getAnonBuvidCookie(): Promise<string> {
  const now = Date.now();
  if (cachedAnonBuvid && now - cachedAnonBuvidAt < 30 * 60 * 1000) {
    return cachedAnonBuvid;
  }
  try {
    const resp = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: BILI_HEADERS_BASE,
      signal: AbortSignal.timeout(8000),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { code?: number; data?: { b_3?: string; b_4?: string } };
      if (json.code === 0 && json.data?.b_3) {
        const parts = [`buvid3=${json.data.b_3}`];
        if (json.data.b_4) parts.push(`buvid4=${json.data.b_4}`);
        cachedAnonBuvid = parts.join('; ');
        cachedAnonBuvidAt = now;
        return cachedAnonBuvid;
      }
    }
  } catch {
    // fallback silently
  }
  return '';
}

async function buildBiliCookieHeader(userCookie: string): Promise<string> {
  const cleanUser = sanitizeHeaderCookie(userCookie);
  const anon = await getAnonBuvidCookie();
  if (!cleanUser) return anon;
  if (/buvid3=/i.test(cleanUser)) return cleanUser;
  return anon ? `${anon}; ${cleanUser}` : cleanUser;
}

interface SearchCardResult {
  id: string;
  platform: 'bilibili' | 'tieba' | 'forum';
  platformLabel: string;
  title: string;
  url: string;
  author: string;
  snippet: string;
  domain: 'fish' | 'flower';
  bvid?: string;
  duration?: string;
  playCount?: string;
  pubDate?: string;
  pic?: string;
}

function inferDomain(text: string, fallback: 'fish' | 'flower' = 'fish'): 'fish' | 'flower' {
  const flowerRe = /养花|花草|绿萝|多肉|兰花|蝴蝶兰|龟背竹|月季|发财树|浇水|配土|烂根|黄叶|叶斑|施肥|盆栽|扦插|园艺|花盆/;
  const fishRe = /养鱼|鱼缸|观赏鱼|金鱼|孔雀鱼|神仙鱼|七彩|斗鱼|锦鲤|硝化|换水|过滤|爆藻|水草|白点|炸鳞|缩鳍|下盐|热带鱼|水族/;
  const fScore = (flowerRe.exec(text) ? 1 : 0);
  const aScore = (fishRe.exec(text) ? 1 : 0);
  if (fScore > aScore) return 'flower';
  if (aScore > fScore) return 'fish';
  return fallback;
}

async function searchDuckDuckGoHtml(
  query: string,
  limit = 10,
): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  try {
    const resp = await fetch(endpoint, {
      headers: {
        'User-Agent': BILI_HEADERS_BASE['User-Agent'],
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(9000),
    });
    if (!resp.ok) return [];
    const html = await resp.text();
    const results: Array<{ title: string; url: string; snippet: string }> = [];
    const blockRegex = /<div class="result results_links[\s\S]*?<\/div>\s*<\/div>/g;
    const blocks = html.match(blockRegex) || [];
    for (const block of blocks) {
      const linkMatch = block.match(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
      if (!linkMatch) continue;
      let href = linkMatch[1];
      const uddgMatch = href.match(/[?&]uddg=([^&]+)/);
      if (uddgMatch) {
        try {
          href = decodeURIComponent(uddgMatch[1]);
        } catch {
          // keep original
        }
      }
      if (href.startsWith('//')) href = `https:${href}`;
      if (!isSafeHttpUrl(href)) continue;
      const title = stripHtmlTags(linkMatch[2]);
      const snippetMatch = block.match(/<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>/);
      const snippet = stripHtmlTags(snippetMatch ? (snippetMatch[1] || snippetMatch[2] || '') : '');
      if (title) {
        results.push({ title, url: href, snippet });
      }
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  }
}

async function searchBingCnHtml(
  query: string,
  limit = 10,
): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const endpoint = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&ensearch=0`;
  try {
    const resp = await fetch(endpoint, {
      headers: {
        'User-Agent': BILI_HEADERS_BASE['User-Agent'],
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(9000),
    });
    if (!resp.ok) return [];
    const html = await resp.text();
    const results: Array<{ title: string; url: string; snippet: string }> = [];
    const algoRegex = /<li class="b_algo"[\s\S]*?<\/li>/g;
    const items = html.match(algoRegex) || [];
    for (const item of items) {
      const aMatch = item.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/);
      if (!aMatch) continue;
      const url = aMatch[1];
      if (!isSafeHttpUrl(url)) continue;
      const title = stripHtmlTags(aMatch[2]);
      const pMatch = item.match(/<p[^>]*>([\s\S]*?)<\/p>/);
      const snippet = stripHtmlTags(pMatch ? pMatch[1] : '');
      if (title) {
        results.push({ title, url, snippet });
      }
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  }
}

async function searchBilibiliVideos(
  keyword: string,
  order: string,
  domainHint: 'fish' | 'flower' | 'auto',
  userCookie: string,
): Promise<{
  items: SearchCardResult[];
  channel: 'bilibili_api' | 'web_fallback';
  note?: string;
}> {
  const allowedOrder = ['totalrank', 'click', 'pubdate', 'dm', 'stow'].includes(order)
    ? order
    : 'totalrank';
  const cookieHeader = await buildBiliCookieHeader(userCookie);
  const apiUrl = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(
    keyword,
  )}&order=${allowedOrder}&page=1&page_size=12`;

  try {
    const resp = await fetch(apiUrl, {
      headers: {
        ...BILI_HEADERS_BASE,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      signal: AbortSignal.timeout(9000),
    });

    if (resp.ok) {
      const json = (await resp.json()) as {
        code?: number;
        message?: string;
        data?: { result?: Array<Record<string, unknown>> };
      };
      if (json.code === 0 && Array.isArray(json.data?.result) && json.data.result.length > 0) {
        const items: SearchCardResult[] = json.data.result
          .filter((r) => typeof r.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(r.bvid))
          .slice(0, 12)
          .map((r) => {
            const bvid = String(r.bvid);
            const title = stripHtmlTags(String(r.title || bvid));
            const desc = stripHtmlTags(String(r.description || ''));
            let pic = typeof r.pic === 'string' ? r.pic : '';
            if (pic.startsWith('//')) pic = `https:${pic}`;
            const pubTs = Number(r.pubdate || 0);
            const pubDate =
              pubTs > 0 ? new Date(pubTs * 1000).toISOString().slice(0, 10) : undefined;
            const fallbackDom: 'fish' | 'flower' = domainHint === 'flower' ? 'flower' : 'fish';
            return {
              id: `bili_${bvid}`,
              platform: 'bilibili',
              platformLabel: 'B站视频',
              title,
              url: `https://www.bilibili.com/video/${bvid}`,
              author: String(r.author || 'B站UP主'),
              snippet: desc || `UP主 ${String(r.author || '')} 分享的养护教学视频，点击可展开查看 CC 字幕分段并一键灌入知识库。`,
              domain: inferDomain(`${title} ${desc}`, fallbackDom),
              bvid,
              duration: typeof r.duration === 'string' ? r.duration : undefined,
              playCount: formatPlayCount(r.play),
              pubDate,
              pic: isSafeHttpUrl(pic) ? pic : undefined,
            };
          });
        if (items.length > 0) {
          return { items, channel: 'bilibili_api' };
        }
      }
    }
  } catch {
    // fall through to public web search fallback
  }

  // Fallback: public search targeting bilibili.com/video so real BV cards still return even under -412 risk control
  const q = `site:bilibili.com/video ${keyword}`;
  const rawResults = (await searchBingCnHtml(q, 10)).concat(await searchDuckDuckGoHtml(q, 8));
  const seen = new Set<string>();
  const fallbackItems: SearchCardResult[] = [];
  const fallbackDom: 'fish' | 'flower' = domainHint === 'flower' ? 'flower' : 'fish';

  for (const r of rawResults) {
    const bvMatch = r.url.match(/(BV[0-9A-Za-z]{10})/);
    const canonicalUrl = bvMatch ? `https://www.bilibili.com/video/${bvMatch[1]}` : r.url;
    if (!canonicalUrl.includes('bilibili.com')) continue;
    if (seen.has(canonicalUrl)) continue;
    seen.add(canonicalUrl);

    const bvid = bvMatch ? bvMatch[1] : undefined;
    const cleanTitle = r.title.replace(/_哔哩哔哩_bilibili$/i, '').replace(/-哔哩哔哩$/i, '').trim();
    fallbackItems.push({
      id: bvid ? `bili_${bvid}` : `bili_web_${fallbackItems.length}`,
      platform: 'bilibili',
      platformLabel: 'B站视频',
      title: cleanTitle || r.title,
      url: canonicalUrl,
      author: 'B站创作者',
      snippet: r.snippet || '通过公开索引检索到的 B站养护教学视频，点击可直达播放或拉取 CC 字幕。',
      domain: inferDomain(`${cleanTitle} ${r.snippet}`, fallbackDom),
      bvid,
    });
    if (fallbackItems.length >= 10) break;
  }

  return {
    items: fallbackItems,
    channel: 'web_fallback',
    note:
      fallbackItems.length > 0
        ? 'B站直连搜索触发临时风控，已自动切换公开视频索引返回真实 BV 直达卡片；配置可选 B站 Cookie 后可获取完整播放量与时长。'
        : '当前网络环境下 B站搜索暂未返回结果，建议在「B站检索凭据配置」中填写 SESSDATA Cookie 后重试，或直接前往 B站搜索页。',
  };
}

async function searchTiebaAndForums(
  keyword: string,
  platform: string,
  domainHint: 'fish' | 'flower' | 'auto',
): Promise<SearchCardResult[]> {
  const queries: Array<{ q: string; plat: 'tieba' | 'forum'; label: string }> = [];
  if (platform === 'all' || platform === 'tieba') {
    const scope = domainHint === 'flower' ? '养花 OR 多肉 OR 绿萝' : domainHint === 'fish' ? '养鱼 OR 观赏鱼 OR 水草' : '';
    queries.push({
      q: `site:tieba.baidu.com ${keyword} ${scope}`.trim(),
      plat: 'tieba',
      label: '百度贴吧',
    });
  }
  if (platform === 'all' || platform === 'forum') {
    if (domainHint === 'flower') {
      queries.push({
        q: `(site:iyanghua.com OR site:huabaike.com) ${keyword}`,
        plat: 'forum',
        label: '爱养花 / 园艺站',
      });
    } else if (domainHint === 'fish') {
      queries.push({
        q: `(site:bbs.tropica.cn OR site:cta.cn OR site:znds.com OR site:zhihu.com) ${keyword} 养鱼`,
        plat: 'forum',
        label: '水族专业论坛',
      });
    } else {
      queries.push({
        q: `(site:iyanghua.com OR site:bbs.tropica.cn OR site:cta.cn OR site:huabaike.com) ${keyword}`,
        plat: 'forum',
        label: '专业养护论坛',
      });
    }
  }

  const seen = new Set<string>();
  const cards: SearchCardResult[] = [];
  const fallbackDom: 'fish' | 'flower' = domainHint === 'flower' ? 'flower' : 'fish';

  for (const entry of queries) {
    const bingRes = await searchBingCnHtml(entry.q, 6);
    const ddgRes = bingRes.length < 3 ? await searchDuckDuckGoHtml(entry.q, 6) : [];
    for (const r of [...bingRes, ...ddgRes]) {
      if (seen.has(r.url)) continue;
      seen.add(r.url);
      let label = entry.label;
      let author = '社区帖友';
      try {
        const host = new URL(r.url).hostname;
        if (host.includes('tieba.baidu.com')) {
          label = '百度贴吧';
          const barMatch = r.title.match(/【([^】]+吧)】|_([^_]+吧)_/);
          author = barMatch ? (barMatch[1] || barMatch[2]) : '百度贴吧讨论帖';
        } else if (host.includes('iyanghua')) {
          label = '爱养花';
          author = '爱养花百科';
        } else if (host.includes('tropica') || host.includes('cta')) {
          label = 'CTA 南美水族';
          author = '南美水族鱼友';
        } else if (host.includes('huabaike')) {
          label = '花百科';
          author = '花百科专栏';
        } else {
          author = host;
        }
      } catch {
        // ignore
      }

      cards.push({
        id: `ext_${Buffer.from(r.url).toString('base64').slice(0, 14)}_${cards.length}`,
        platform: entry.plat,
        platformLabel: label,
        title: r.title,
        url: r.url,
        author,
        snippet: r.snippet || '社区实战经验分享，点击可直达原帖阅读并一键收录至 CareMate RAG 知识库。',
        domain: inferDomain(`${r.title} ${r.snippet}`, fallbackDom),
      });
      if (cards.length >= 12) break;
    }
  }

  return cards;
}

function segmentSubtitles(
  subtitles: Array<{ start: number; end: number; text: string }>,
  bvid: string,
  title: string,
  desc: string,
  windowSec = 60,
  overlapSec = 10,
) {
  const baseUrl = `https://www.bilibili.com/video/${bvid}`;
  if (!subtitles.length) {
    if (!desc) return [];
    return [
      {
        segmentId: `vid_${bvid}_0`,
        startSec: 0,
        endSec: 0,
        timestamp: '00:00-00:00',
        deepUrl: baseUrl,
        text: `【${title}】${desc}`,
      },
    ];
  }
  const segments: Array<{
    segmentId: string;
    startSec: number;
    endSec: number;
    timestamp: string;
    deepUrl: string;
    text: string;
  }> = [];
  let i = 0;
  let stepAnchor = 0;
  const n = subtitles.length;
  while (i < n) {
    const winStart = subtitles[i].start;
    const winEndLimit = winStart + windowSec;
    const texts: string[] = [];
    let actualEnd = subtitles[i].end;
    let j = i;
    while (j < n && subtitles[j].start <= winEndLimit) {
      const t = subtitles[j].text.trim();
      if (t) texts.push(t);
      actualEnd = Math.max(actualEnd, subtitles[j].end);
      j++;
    }
    const joined = texts.join(' ').trim();
    if (joined) {
      const startI = Math.floor(winStart);
      const endI = Math.max(startI, Math.floor(actualEnd));
      const tsLabel = `${formatMmss(startI)}-${formatMmss(endI)}`;
      segments.push({
        segmentId: `vid_${bvid}_${startI}_${endI}`,
        startSec: startI,
        endSec: endI,
        timestamp: tsLabel,
        deepUrl: `${baseUrl}?t=${startI}`,
        text: `【${title}｜${tsLabel}】${joined}`,
      });
    }
    if (j >= n) break;
    const nextStart = Math.max(winStart + 1, actualEnd - overlapSec);
    while (stepAnchor < n && subtitles[stepAnchor].start < nextStart) {
      stepAnchor++;
    }
    i = Math.max(i + 1, Math.min(stepAnchor, j));
  }
  return segments;
}

function tryDosageCalculation(question: string): { summary: string; formula: string } | null {
  // Handle common salt dosage questions like "100升水体的鱼缸下盐千分之三需要多少克盐"
  const volMatch = question.match(/(\d+(?:\.\d+)?)\s*(?:升|L|l|公升)/);
  const ratioThousand = question.match(/千分之\s*([一二三四五六七八九十\d]+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*‰/);
  const ratioPercent = question.match(/百分之\s*([一二三四五六七八九十\d]+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*%/);
  const cnNumMap: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  const parseNum = (s?: string) => {
    if (!s) return NaN;
    if (cnNumMap[s] !== undefined) return cnNumMap[s];
    return Number(s);
  };

  if (volMatch && /盐|下盐|浓盐|粗盐/.test(question)) {
    const liters = Number(volMatch[1]);
    let perMille = 3;
    let ratioText = '3‰（千分之三）';
    if (ratioThousand) {
      const val = parseNum(ratioThousand[1] || ratioThousand[2]);
      if (Number.isFinite(val)) {
        perMille = val;
        ratioText = `${val}‰（千分之${val}）`;
      }
    } else if (ratioPercent) {
      const val = parseNum(ratioPercent[1] || ratioPercent[2]);
      if (Number.isFinite(val)) {
        perMille = val * 10;
        ratioText = `${val}%（即 ${perMille}‰）`;
      }
    }
    const grams = Math.round(liters * perMille * 10) / 10;
    return {
      formula: `${liters} L × ${perMille} g/L = ${grams} g`,
      summary: `对于 **${liters} 升**水体，按 **${ratioText}** 浓度下盐，共需 **${grams} 克**无碘粗盐/水族专用盐。\n\n### 推荐操作步骤\n1. **分次溶化添加**：建议将 **${grams} 克**盐分成 2~3 次（每次间隔 6~12 小时）在缸外用原缸水充分溶解后再缓慢倒入水流处，避免局部渗透压骤变。\n2. **选用无碘盐**：务必使用无碘粗盐或水族专用海盐，切勿使用含碘、含抗结剂（亚铁氰化钾）的食用精盐。\n3. **换水补盐原则**：盐分不会随蒸发消失；后续仅在**换水**时按换出水量同比例补盐（例如换水 30 升补 ${Math.round(30 * perMille * 10) / 10} 克）。`,
    };
  }
  return null;
}

interface PreviewKbItem {
  id: string;
  collection: string;
  domain: 'fish' | 'flower';
  title: string;
  citation: string;
  content: string;
  imageUrl?: string;
  url?: string;
  enabled: boolean;
}

function scoreKbItem(query: string, item: PreviewKbItem, domainFilter: string): number {
  if (!item.enabled) return 0;
  if (domainFilter !== 'auto' && item.domain !== domainFilter) return 0.1;
  const qLower = query.toLowerCase();
  const hay = `${item.title} ${item.citation} ${item.content}`.toLowerCase();
  const terms = [
    '七彩', '神仙鱼', '发黑', '缩鳍', '拒食', '白点', '小瓜虫', '下盐', '升温', '硝化', '开缸', '氨氮', '亚硝酸盐', '炸鳞', '蒙眼', '水草', '爆藻',
    '绿萝', '黄叶', '发黄', '烂根', '浇水', '龟背竹', '蝴蝶兰', '花期', '修剪', '花梗', '水苔', '多肉', '徒长', '配土', '红蜘蛛', '介壳虫', '施肥', '换盆', '缓苗',
  ];
  let hits = 0;
  let queryTerms = 0;
  for (const t of terms) {
    if (qLower.includes(t)) {
      queryTerms++;
      if (hay.includes(t)) hits++;
    }
  }
  // Character bigram overlap for arbitrary custom uploaded books/notes
  const cleanQ = qLower.replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
  let bigramHits = 0;
  let bigramTotal = 0;
  for (let i = 0; i < cleanQ.length - 1; i++) {
    const bg = cleanQ.slice(i, i + 2);
    bigramTotal++;
    if (hay.includes(bg)) bigramHits++;
  }
  const termScore = queryTerms > 0 ? hits / queryTerms : 0;
  const bigramScore = bigramTotal > 0 ? Math.min(1, (bigramHits / Math.max(4, bigramTotal)) * 1.45) : 0;
  const base = Math.max(termScore * 0.88, bigramScore * 0.86);
  return Math.min(0.96, Math.round(base * 100) / 100);
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  // 1. Health endpoint for built-in Express proxy & preview engine
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'caremate-web-proxy',
      timestamp: new Date().toISOString(),
    });
  });

  // 2. Real Bilibili Search Proxy (allowlisted strictly to api.bilibili.com + public search fallback)
  app.get('/api/bilibili/search', async (req: Request, res: Response) => {
    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : '';
    const order = typeof req.query.order === 'string' ? req.query.order.trim() : 'totalrank';
    const domain =
      req.query.domain === 'fish' || req.query.domain === 'flower' ? req.query.domain : 'auto';
    if (!keyword) {
      res.status(400).json({ error: '请输入搜索关键词' });
      return;
    }
    const userCookie = sanitizeHeaderCookie(req.header('x-bili-cookie'));
    const result = await searchBilibiliVideos(keyword, order, domain, userCookie);
    res.json({
      keyword,
      order,
      channel: result.channel,
      note: result.note,
      hasUserCookie: Boolean(userCookie),
      items: result.items,
    });
  });

  // 3. Real Bilibili Video Info & CC Subtitle Segmentation (aligned with CS-523/CareMate script/process_videos.py)
  app.get('/api/bilibili/video/:bvid', async (req: Request, res: Response) => {
    const bvid = String(req.params.bvid || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
      res.status(400).json({ error: '无效的 B站 BV 号格式（示例：BV1xx411c7mD）' });
      return;
    }
    const windowSec = Math.min(180, Math.max(20, Number(req.query.windowSec) || 60));
    const userCookie = sanitizeHeaderCookie(req.header('x-bili-cookie'));
    const cookieHeader = await buildBiliCookieHeader(userCookie);
    const headers = {
      ...BILI_HEADERS_BASE,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };

    try {
      const viewResp = await fetch(
        `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
        { headers, signal: AbortSignal.timeout(9000) },
      );
      if (!viewResp.ok) {
        res.status(502).json({ error: `B站视频详情接口响应异常 (${viewResp.status})` });
        return;
      }
      const viewJson = (await viewResp.json()) as {
        code?: number;
        message?: string;
        data?: {
          cid?: number;
          title?: string;
          desc?: string;
          duration?: number;
          pic?: string;
          owner?: { name?: string };
          stat?: { view?: number; like?: number };
        };
      };
      if (viewJson.code !== 0 || !viewJson.data) {
        res.status(404).json({ error: viewJson.message || '未找到对应 B站视频' });
        return;
      }

      const data = viewJson.data;
      const cid = data.cid;
      const title = data.title || bvid;
      const uploader = data.owner?.name || 'B站UP主';
      const desc = data.desc || '';
      const duration = Number(data.duration || 0);
      const subtitles: Array<{ start: number; end: number; text: string }> = [];
      let subtitleStatus = '未检测到 CC 字幕，已按视频简介生成基础检索分段。';

      if (cid) {
        try {
          const playerResp = await fetch(
            `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
            { headers, signal: AbortSignal.timeout(8000) },
          );
          if (playerResp.ok) {
            const playerJson = (await playerResp.json()) as {
              data?: {
                subtitle?: { subtitles?: Array<{ subtitle_url?: string; lan_doc?: string }> };
                need_login_subtitle?: boolean;
              };
            };
            const subList = playerJson.data?.subtitle?.subtitles || [];
            if (subList.length > 0 && subList[0].subtitle_url) {
              let subUrl = subList[0].subtitle_url;
              if (subUrl.startsWith('//')) subUrl = `https:${subUrl}`;
              if (isSafeHttpUrl(subUrl) && new URL(subUrl).hostname.endsWith('hdslb.com')) {
                const subResp = await fetch(subUrl, { headers, signal: AbortSignal.timeout(8000) });
                if (subResp.ok) {
                  const subJson = (await subResp.json()) as {
                    body?: Array<{ from?: number; to?: number; content?: string }>;
                  };
                  for (const item of subJson.body || []) {
                    const content = String(item.content || '').trim();
                    if (content) {
                      subtitles.push({
                        start: Number(item.from || 0),
                        end: Number(item.to || 0),
                        text: content,
                      });
                    }
                  }
                  if (subtitles.length > 0) {
                    subtitleStatus = `已成功拉取 ${subList[0].lan_doc || '中文'} CC 字幕（共 ${subtitles.length} 句），按 ${windowSec}s 时间窗切分。`;
                  }
                }
              }
            } else if (playerJson.data?.need_login_subtitle && !userCookie) {
              subtitleStatus = '该视频包含 AI/CC 字幕，但 B站要求附带 SESSDATA 登录凭据后才能读取；您可在「B站凭据配置」中填入后重试。';
            }
          }
        } catch {
          // keep fallback description segment
        }
      }

      const segments = segmentSubtitles(subtitles, bvid, title, desc, windowSec, 10);
      res.json({
        bvid,
        title,
        uploader,
        desc,
        duration,
        durationLabel: formatMmss(duration),
        playCount: formatPlayCount(data.stat?.view),
        url: `https://www.bilibili.com/video/${bvid}`,
        subtitleCount: subtitles.length,
        subtitleStatus,
        segments,
      });
    } catch (err) {
      res.status(502).json({
        error: `拉取 B站视频详情失败：${err instanceof Error ? err.message : '网络超时'}`,
      });
    }
  });

  // 4. Verify optional Bilibili Cookie (strictly in-memory check against api.bilibili.com/x/web-interface/nav)
  app.post('/api/bilibili/verify', async (req: Request, res: Response) => {
    const userCookie = sanitizeHeaderCookie(req.header('x-bili-cookie'));
    const cookieHeader = await buildBiliCookieHeader(userCookie);
    try {
      const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', {
        headers: {
          ...BILI_HEADERS_BASE,
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        res.json({
          reachable: false,
          isLogin: false,
          message: `B站接口返回状态码 ${resp.status}`,
        });
        return;
      }
      const json = (await resp.json()) as {
        code?: number;
        data?: { isLogin?: boolean; uname?: string; mid?: number };
      };
      const isLogin = Boolean(json.data?.isLogin);
      res.json({
        reachable: true,
        isLogin,
        uname: isLogin && json.data?.uname ? json.data.uname : undefined,
        message: isLogin
          ? `B站会话凭据验证通过（当前账号：${json.data?.uname || '已登录用户'}），支持完整搜索与 CC 字幕读取。`
          : userCookie
            ? '接口可连通，但提供的 Cookie 未处于有效登录态（请确认 SESSDATA 未过期）。'
            : 'B站公开接口可连通（当前为匿名访客模式；如需读取需登录的 AI/CC 字幕，可填写可选 SESSDATA）。',
      });
    } catch (err) {
      res.json({
        reachable: false,
        isLogin: false,
        message: `无法连通 B站接口：${err instanceof Error ? err.message : '网络异常'}`,
      });
    }
  });

  // 5. Real Tieba & Aquaculture/Botanical Forum Search Proxy
  app.get('/api/tieba/search', async (req: Request, res: Response) => {
    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : '';
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : 'all';
    const domain =
      req.query.domain === 'fish' || req.query.domain === 'flower' ? req.query.domain : 'auto';
    if (!keyword) {
      res.status(400).json({ error: '请输入搜索关键词' });
      return;
    }
    const items = await searchTiebaAndForums(keyword, platform, domain);
    res.json({
      keyword,
      platform,
      items,
    });
  });

  // 6. Preview SSE Endpoint matching CS-523/CareMate AgentRuntime.run_deterministic_events
  app.post('/api/preview/chat/stream', async (req: Request, res: Response) => {
    const body = req.body as {
      text?: string;
      domain?: 'auto' | 'fish' | 'flower';
      allowWeb?: boolean;
      hasImage?: boolean;
      strongThreshold?: number;
      weakThreshold?: number;
      topK?: number;
      kbItems?: PreviewKbItem[];
    };

    const text = String(body.text || '').trim();
    const domain = body.domain === 'fish' || body.domain === 'flower' ? body.domain : 'auto';
    const allowWeb = Boolean(body.allowWeb);
    const hasImage = Boolean(body.hasImage);
    const strongThreshold = Number(body.strongThreshold) || 0.75;
    const weakThreshold = Number(body.weakThreshold) || 0.55;
    const topK = Math.min(10, Math.max(1, Number(body.topK) || 5));
    const kbItems = Array.isArray(body.kbItems) ? body.kbItems : [];
    const userCookie = sanitizeHeaderCookie(req.header('x-bili-cookie'));

    if (!text && !hasImage) {
      res.status(400).json({ error: '请输入问题或上传图片' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    try {
      const effectiveDomain =
        domain === 'auto' ? inferDomain(text || '养鱼', 'fish') : domain;

      if (hasImage) {
        sendEvent({
          kind: 'status',
          text: '视觉模型正在提取图片症状特征（预览模式模拟 Qwen3-VL + Chinese-CLIP 跨模态检索）…',
          citations: [],
        });
        await sleep(320);
      }

      sendEvent({
        kind: 'status',
        text: `正在检索本地 Chroma 知识库（领域：${effectiveDomain === 'fish' ? '养鱼' : '养花'}，Top-${topK}）…`,
        citations: [],
      });
      await sleep(280);

      // Rank local KB items
      const scored = kbItems
        .map((item) => ({ item, score: scoreKbItem(text, item, domain) }))
        .filter((x) => x.score > 0.18)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

      const topScore = scored[0]?.score ?? 0;
      const matchedCitations = scored.map((s) => `${s.item.citation}（相关度 ${s.score.toFixed(2)}）`);
      const matchedImages = scored
        .filter((s) => s.item.imageUrl)
        .slice(0, 4)
        .map((s) => ({
          id: s.item.id,
          url: s.item.imageUrl as string,
          caption: s.item.title,
          source: s.item.citation,
          domain: s.item.domain,
          score: s.score,
        }));

      const calcResult = tryDosageCalculation(text);

      // Safety warnings aligned with CS-523/CareMate src/agent_policy.py
      const safetyWarnings: string[] = [];
      if (/下盐|黄粉|高锰酸钾|孔雀石绿|亚甲基蓝|土霉素|庆大霉素|用药|杀虫|消毒/.test(text)) {
        safetyWarnings.push(
          '用药安全红线（agent_policy）：水体用药务必先按实际净水量准确换算剂量，切勿同时混用高锰酸钾与盐或多种强氧化剂；无鳞鱼/鼠鱼/虾螺对盐度与铜制剂高度敏感，建议隔离药浴并加强爆氧。',
        );
      }
      if (/多菌灵|护花神|吡虫啉|阿维菌素|杀菌|农药|施肥/.test(text)) {
        safetyWarnings.push(
          '园艺安全红线（agent_policy）：室内喷施杀虫剂/杀菌剂请移至阳台通风处并佩戴防护，严格按说明书稀释倍数配比；烂根缓苗期严禁立即施浓肥，以免二次烧根。',
        );
      }

      let webCards: SearchCardResult[] = [];
      let routeMode: 'direct_rag' | 'web_react' | 'cautious' = 'direct_rag';

      if (calcResult) {
        sendEvent({
          kind: 'status',
          text: `调用内置计算器工具 calculator（${calcResult.formula}）并核对安全用药红线…`,
          citations: matchedCitations,
        });
        await sleep(250);
        routeMode = 'direct_rag';
      } else if (topScore >= strongThreshold) {
        sendEvent({
          kind: 'status',
          text: `命中强相关阈值（最高余弦分 ${topScore.toFixed(2)} ≥ ${strongThreshold.toFixed(2)}），走确定性 RAG 直答路径…`,
          citations: matchedCitations,
        });
        await sleep(260);
        routeMode = 'direct_rag';
      } else if (allowWeb) {
        routeMode = 'web_react';
        sendEvent({
          kind: 'status',
          text: `本地最高分 ${topScore.toFixed(2)} < ${strongThreshold.toFixed(2)}，已触发联网 ReAct 补充检索（实时检索 B站视频与贴吧经验）…`,
          citations: matchedCitations,
        });
        const [biliRes, tiebaRes] = await Promise.all([
          searchBilibiliVideos(text || '水族养鱼养护', 'totalrank', effectiveDomain, userCookie),
          searchTiebaAndForums(text || '水族养鱼养护', 'all', effectiveDomain),
        ]);
        webCards = [...biliRes.items.slice(0, 3), ...tiebaRes.slice(0, 3)];
        for (const c of webCards) {
          matchedCitations.push(`${c.platformLabel} · ${c.title} (${c.url})`);
        }
        sendEvent({
          kind: 'status',
          text: `联网检索完成，召回 ${webCards.length} 条 B站/贴吧实时参考，正在综合最优解…`,
          citations: matchedCitations,
        });
        await sleep(220);
      } else {
        routeMode = topScore >= weakThreshold ? 'cautious' : 'cautious';
        sendEvent({
          kind: 'status',
          text: `本地最高分 ${topScore.toFixed(2)} < ${strongThreshold.toFixed(2)} 且未开启联网搜索，进入谨慎作答模式…`,
          citations: matchedCitations,
        });
        await sleep(240);
      }

      // Assemble clear, evidence-grounded answer
      let answer = '';
      if (calcResult) {
        answer = `### 剂量计算结论（\`${calcResult.formula}\`）\n\n${calcResult.summary}`;
        if (scored.length > 0) {
          answer += `\n\n### 知识库关联要点\n${scored
            .slice(0, 2)
            .map((s) => `- **${s.item.title}**（${s.item.citation}）：${s.item.content}`)
            .join('\n')}`;
        }
      } else if (scored.length > 0 && topScore >= weakThreshold) {
        const primary = scored[0].item;
        const others = scored.slice(1, 3);
        answer = `### 核心诊断与最优养护方案\n\n基于 CareMate 本地知识库检索（最高相关度 \`${topScore.toFixed(2)}\`，判定路径：**${
          routeMode === 'direct_rag' ? '书籍直答（≥ 强命中阈值）' : routeMode === 'web_react' ? 'RAG + 联网交叉验证' : '弱相关谨慎参考'
        }**）：\n\n${hasImage ? '> 已接收您上传的实拍图片。在预览模式下系统先基于文字描述与图鉴库匹配；连接您的本地 FastAPI 后端后将由 **Qwen3-VL** 自动生成病灶视觉特征描述并联合 Chinese-CLIP 检索。\n\n' : ''}**主要依据：《${primary.title}》**\n${primary.content}\n`;

        if (others.length > 0) {
          answer += `\n### 交叉印证与补充建议\n${others
            .map((o, idx) => `${idx + 1}. **${o.item.title}**（${o.item.citation}）：${o.item.content}`)
            .join('\n')}\n`;
        }
      } else {
        answer = `### 检索覆盖提示\n\n当前预览知识库中未检索到与「${text || '上传图片'}」高于强命中阈值（\`${strongThreshold.toFixed(2)}\`）的书籍原段。\n\n`;
        if (!allowWeb) {
          answer += `- 您可以勾选右侧的 **「允许联网搜索」** 开关，让系统实时检索 **B站视频与百度贴吧** 实战案例；\n- 或在右上角连接您本地运行的 **CS-523/CareMate FastAPI 后端**（接入全部 6,992 条书籍文本块与 Qwen3-VL 模型）；\n- 您也可以直接在「书籍与知识库」页面上传新的 PDF/EPUB/TXT 书籍补充该主题资料。`;
        }
      }

      if (webCards.length > 0) {
        answer += `\n### 实时联网召回（B站视频 / 贴吧与论坛）\n${webCards
          .map(
            (c, i) =>
              `${i + 1}. **[${c.platformLabel}] ${c.title}** — ${c.author}${c.duration ? ` · ${c.duration}` : ''}\n   ${c.snippet}\n   直达链接：${c.url}`,
          )
          .join('\n')}`;
      }

      answer += `\n\n---\n*当前运行于内置预览模式（已按您的 DeterministicRAGStrategy 规则模拟 0.75/0.55 分流）。前往「系统配置」填入您的 FastAPI 地址即可无缝切换至自部署 Qwen3-VL + Chroma 真实后端。*`;

      sendEvent({
        kind: 'result',
        result: {
          answer,
          citations: Array.from(new Set(matchedCitations)),
          displayImages: matchedImages,
          safetyWarnings,
          routeMode,
          topScore,
        },
      });
      res.end();
    } catch (err) {
      sendEvent({
        kind: 'error',
        message: err instanceof Error ? err.message : '流式处理异常',
      });
      res.end();
    }
  });

  // Mount Vite middleware in dev, static dist in prod
  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CareMate workbench running on http://0.0.0.0:${PORT}`);
  });
}

createApp();
