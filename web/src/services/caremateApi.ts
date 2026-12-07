import {
  BackendHealthStatus,
  BilibiliSessionCredentials,
  CareDomain,
  CareMateSettings,
  DisplayImageItem,
  ExternalMediaCard,
  IngestJob,
  KnowledgeCollection,
  KnowledgeRecord,
  VideoSubtitleSegment,
} from '../types/caremate';

const SS_WEB_SESSION_KEY = 'caremate_web_session_id_v1';

export function getWebSessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(SS_WEB_SESSION_KEY);
    if (existing) return existing;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `caremate-web-${crypto.randomUUID()}`
        : `caremate-web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.sessionStorage.setItem(SS_WEB_SESSION_KEY, id);
    return id;
  } catch {
    return 'caremate-web-session';
  }
}

export function isSafeHttpUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function assembleBiliCookieHeader(creds: BilibiliSessionCredentials): string {
  if (creds.rawCookie.trim()) {
    return creds.rawCookie.replace(/[\r\n]/g, '').trim();
  }
  const parts: string[] = [];
  if (creds.sessdata.trim()) parts.push(`SESSDATA=${creds.sessdata.trim()}`);
  if (creds.biliJct.trim()) parts.push(`bili_jct=${creds.biliJct.trim()}`);
  if (creds.dedeUserId.trim()) parts.push(`DedeUserID=${creds.dedeUserId.trim()}`);
  return parts.join('; ');
}

export function hasBiliCredentials(creds: BilibiliSessionCredentials): boolean {
  return Boolean(assembleBiliCookieHeader(creds));
}

/**
 * Resolves the active FastAPI base URL:
 * - Returns '' (same-origin relative path) when hosted directly inside FastAPI (web/dist).
 * - Returns normalized external URL when user enabled useFastapiBackend in Settings.
 * - Returns null when running in preview mode.
 */
function resolveFastapiBase(
  settings: CareMateSettings,
  sameOriginFastapi?: boolean,
): string | null {
  if (sameOriginFastapi) return '';
  if (settings.useFastapiBackend && isSafeHttpUrl(settings.fastapiUrl)) {
    return normalizeBaseUrl(settings.fastapiUrl);
  }
  return null;
}

async function resolveFastapiBaseWithProbe(
  settings: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<string | null> {
  const base = resolveFastapiBase(settings, sameOriginFastapi);
  if (base !== null || sameOriginFastapi !== undefined) {
    return base;
  }
  try {
    const probe = await fetch('/api/health', { signal: AbortSignal.timeout(2000) });
    if (probe.ok) {
      const info = (await probe.json()) as { mode?: string };
      if (info.mode === 'fastapi') {
        return '';
      }
    }
  } catch {
    // ignore and fall back to preview mode
  }
  return null;
}

function resolveApiAssetUrl(url: string | undefined, base: string | null): string | undefined {
  if (!url) return url;
  if (base && url.startsWith('/api/')) {
    return `${base}${url}`;
  }
  return url;
}

export async function checkBackendHealth(
  settings: CareMateSettings,
  localKb: KnowledgeRecord[],
): Promise<BackendHealthStatus> {
  const localStats = {
    textChunks: localKb.filter((i) => i.collection === 'text_chunks').length,
    images: localKb.filter((i) => i.collection === 'images').length,
    videoSegments: localKb.filter((i) => i.collection === 'video_segments').length,
    crawledNotes: localKb.filter((i) => i.collection === 'crawled_notes').length,
  };

  const customExternalUrl =
    settings.useFastapiBackend &&
    isSafeHttpUrl(settings.fastapiUrl) &&
    (typeof window === 'undefined' ||
      normalizeBaseUrl(settings.fastapiUrl) !== window.location.origin);

  // 1) Auto-detect if this built web/dist is being served directly by script/fastapi_server.py
  //    (unless the user explicitly configured a different external FastAPI URL to test/use)
  if (!customExternalUrl) {
    try {
      const sameResp = await fetch('/api/health', { signal: AbortSignal.timeout(3000) });
      if (sameResp.ok) {
        const data = (await sameResp.json()) as {
          mode?: string;
          stats?: BackendHealthStatus['stats'];
          gradioMounted?: boolean;
          asrPipeline?: BackendHealthStatus['asrPipeline'];
          baiduVisionConfigured?: boolean;
          runtimeRules?: BackendHealthStatus['runtimeRules'];
        };
        if (data.mode === 'fastapi') {
          return {
            mode: 'fastapi',
            connected: true,
            sameOriginFastapi: true,
            checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            message: '已自动接入同源 CareMate FastAPI 后端（单端口直连本地小模型与 Chroma）',
            stats: data.stats || localStats,
            gradioMounted: Boolean(data.gradioMounted),
            asrPipeline: data.asrPipeline,
            baiduVisionConfigured: Boolean(data.baiduVisionConfigured),
            runtimeRules: data.runtimeRules,
          };
        }
      }
    } catch {
      // ignore and check external FastAPI if configured
    }
  }

  // 2) Check externally configured FastAPI URL
  if (settings.useFastapiBackend && isSafeHttpUrl(settings.fastapiUrl)) {
    const base = normalizeBaseUrl(settings.fastapiUrl);
    try {
      const resp = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          stats?: BackendHealthStatus['stats'];
          gradioMounted?: boolean;
          asrPipeline?: BackendHealthStatus['asrPipeline'];
          baiduVisionConfigured?: boolean;
          runtimeRules?: BackendHealthStatus['runtimeRules'];
        };
        return {
          mode: 'fastapi',
          connected: true,
          sameOriginFastapi: false,
          checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          message: `已连接本地 CareMate FastAPI 后端（${base}）`,
          stats: data.stats || localStats,
          gradioMounted: Boolean(data.gradioMounted),
          asrPipeline: data.asrPipeline,
          baiduVisionConfigured: Boolean(data.baiduVisionConfigured),
          runtimeRules: data.runtimeRules,
        };
      }
      return {
        mode: 'fastapi',
        connected: false,
        sameOriginFastapi: false,
        checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        message: `FastAPI 返回 HTTP ${resp.status}，请检查后端服务状态`,
        stats: localStats,
      };
    } catch {
      return {
        mode: 'fastapi',
        connected: false,
        sameOriginFastapi: false,
        checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        message: `无法连接 ${base}（请确认已运行 fastapi_server.py 或切换至内置预览模式）`,
        stats: localStats,
      };
    }
  }

  return {
    mode: 'preview',
    connected: true,
    sameOriginFastapi: false,
    checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message: '内置预览与 B站/贴吧实时检索代理运行中',
    stats: localStats,
  };
}

export async function queryFastapiKbItems(
  settings: CareMateSettings,
  sameOriginFastapi: boolean | undefined,
  params: {
    collection?: 'all' | 'text_chunks' | 'video_segments' | 'images' | 'crawled_notes' | 'case_memory';
    domain?: CareDomain;
    q?: string;
    offset?: number;
    limit?: number;
  },
): Promise<{ items: KnowledgeRecord[]; total: number; hasMore: boolean } | null> {
  const base = resolveFastapiBase(settings, sameOriginFastapi);
  if (base === null) return null;
  try {
    const qs = new URLSearchParams({
      collection: params.collection || 'all',
      domain: params.domain || 'auto',
      q: params.q || '',
      offset: String(params.offset ?? 0),
      limit: String(params.limit ?? 30),
    });
    const resp = await fetch(`${base}/api/kb/items?${qs.toString()}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      items?: KnowledgeRecord[];
      total?: number;
      hasMore?: boolean;
    };
    const items = Array.isArray(data.items)
      ? data.items.map((item) => ({
          ...item,
          imageUrl: resolveApiAssetUrl(item.imageUrl, base),
        }))
      : [];
    return {
      items,
      total: Number(data.total ?? items.length),
      hasMore: Boolean(data.hasMore),
    };
  } catch {
    return null;
  }
}

export async function fetchFastapiKbItems(
  settings: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<KnowledgeRecord[] | null> {
  const res = await queryFastapiKbItems(settings, sameOriginFastapi, {
    collection: 'all',
    domain: 'auto',
    offset: 0,
    limit: 60,
  });
  return res && res.items.length > 0 ? res.items : null;
}

export async function syncSettingsToFastapi(
  settings: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{ synced: boolean; message: string }> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    return { synced: false, message: '配置已保存至本地工作台（当前为预览模式）。' };
  }
  try {
    const resp = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llmEndpoint: settings.llmEndpoint,
        llmModel: settings.llmModel,
        vlmModel: settings.vlmModel,
        embeddingEndpoint: settings.embeddingEndpoint,
        embeddingModel: settings.embeddingModel,
        clipModel: settings.clipModel,
        asrModelsRoot: settings.asrModelsRoot,
        asrModel: settings.asrModel,
        vadModel: settings.vadModel,
        puncModel: settings.puncModel,
        ...(settings.baiduApiKey !== undefined
          ? { baiduApiKey: settings.baiduApiKey }
          : {}),
        ...(settings.baiduSecretKey !== undefined
          ? { baiduSecretKey: settings.baiduSecretKey }
          : {}),
        ...(settings.baiduBearerToken !== undefined
          ? { baiduBearerToken: settings.baiduBearerToken }
          : {}),
        textStrongScore: settings.textStrongScore,
        textWeakScore: settings.textWeakScore,
        topK: settings.topK,
        maxIterations: settings.maxIterations,
        defaultChunkTokens: settings.defaultChunkTokens,
        enableMineruOcr: settings.enableMineruOcr,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      return { synced: true, message: '配置已保存并实时同步至您的 CareMate FastAPI 后端。' };
    }
    return {
      synced: false,
      message: `本地配置已保存，但同步至 FastAPI 失败（HTTP ${resp.status}）。`,
    };
  } catch {
    return {
      synced: false,
      message: '本地配置已保存，当前无法触达 FastAPI 地址，将在连接恢复后生效。',
    };
  }
}

export interface EndpointProbeResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  availableModels: string[];
  missingModels: string[];
}

export async function testModelEndpoints(
  settings: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{
  ok: boolean;
  message?: string;
  llm?: EndpointProbeResult;
  embedding?: EndpointProbeResult;
}> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    return {
      ok: false,
      message: '当前为预览模式，请先连接或启动 FastAPI 后端后再测试模型端点。',
    };
  }
  try {
    const resp = await fetch(`${base}/api/settings/test-endpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llmEndpoint: settings.llmEndpoint,
        llmModel: settings.llmModel,
        vlmModel: settings.vlmModel,
        embeddingEndpoint: settings.embeddingEndpoint,
        embeddingModel: settings.embeddingModel,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      return { ok: false, message: `测试请求失败（HTTP ${resp.status}）` };
    }
    return (await resp.json()) as {
      ok: boolean;
      llm?: EndpointProbeResult;
      embedding?: EndpointProbeResult;
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '无法连接 FastAPI 后端执行端点检测',
    };
  }
}

export async function searchBilibili(
  keyword: string,
  order: string,
  domain: CareDomain,
  creds: BilibiliSessionCredentials,
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{
  items: ExternalMediaCard[];
  channel: string;
  note?: string;
}> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const cookie = assembleBiliCookieHeader(creds);
  const params = new URLSearchParams({ keyword, order, domain });
    const resp = await fetch(`${base}/api/bilibili/search?${params.toString()}`, {
      headers: cookie ? { 'X-Bili-Cookie': cookie } : undefined,
    });
    if(!resp.ok) {
      throw new Error(`B站检索请求失败 (HTTP ${resp.status})`);
}
return (await resp.json()) as {
  items: ExternalMediaCard[];
  channel: string;
  note?: string;
};
}

export async function searchTieba(
  keyword: string,
  platform: 'all' | 'tieba' | 'forum',
  domain: CareDomain,
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{ items: ExternalMediaCard[] }> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const params = new URLSearchParams({ keyword, platform, domain });
  const resp = await fetch(`${base}/api/tieba/search?${params.toString()}`);
  if (!resp.ok) {
    throw new Error(`贴吧与论坛检索失败 (HTTP ${resp.status})`);
  }
  return (await resp.json()) as { items: ExternalMediaCard[] };
}

export async function fetchBilibiliVideoDetails(
  bvid: string,
  windowSec: number,
  creds: BilibiliSessionCredentials,
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{
  bvid: string;
  title: string;
  uploader: string;
  desc: string;
  durationLabel: string;
  playCount: string;
  url: string;
  subtitleCount: number;
  subtitleStatus: string;
  segments: VideoSubtitleSegment[];
}> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const cookie = assembleBiliCookieHeader(creds);
  const resp = await fetch(
    `${base}/api/bilibili/video/${encodeURIComponent(bvid)}?windowSec=${encodeURIComponent(String(windowSec))}`,
    {
      headers: cookie ? { 'X-Bili-Cookie': cookie } : undefined,
    },
  );
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.error || data.detail || `拉取视频详情失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function verifyBilibiliCredentials(
  creds: BilibiliSessionCredentials,
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{ reachable: boolean; isLogin: boolean; uname?: string; message: string }> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const cookie = assembleBiliCookieHeader(creds);
    const resp = await fetch(`${base}/api/bilibili/verify`, {
      method: 'POST',
      headers: cookie ? { 'X-Bili-Cookie': cookie } : undefined,
    });
    if(!resp.ok) {
      throw new Error(`检测请求失败 (HTTP ${resp.status})`);
}
return await resp.json();
}

export async function generateBiliQrCode(
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{ qrcodeKey: string; url: string; qrImageDataUrl: string }> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const resp = await fetch(`${base}/api/bilibili/qrcode/generate`, {
    method: 'POST',
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.detail || `生成二维码失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function pollBiliQrCode(
  qrcodeKey: string,
  settings?: CareMateSettings,
  sameOriginFastapi?: boolean,
): Promise<{
  status: 'pending' | 'scanned' | 'expired' | 'confirmed' | 'error';
  code: number;
  message: string;
  uname?: string;
  credentials?: BilibiliSessionCredentials;
}> {
  const base = settings ? resolveFastapiBase(settings, sameOriginFastapi) ?? '' : '';
  const resp = await fetch(
    `${base}/api/bilibili/qrcode/poll?qrcodeKey=${encodeURIComponent(qrcodeKey)}`,
  );
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.detail || `轮询扫码状态失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function ingestBilibiliToFastapi(
  settings: CareMateSettings,
  bvid: string,
  domain: 'fish' | 'flower',
  creds: BilibiliSessionCredentials,
  sameOriginFastapi?: boolean,
): Promise<{ ok: boolean; chunksCreated?: number; message?: string }> {
  const base = resolveFastapiBase(settings, sameOriginFastapi);
  if (base === null) {
    return { ok: false, message: 'preview_mode' };
  }
  const cookie = assembleBiliCookieHeader(creds);
  const resp = await fetch(`${base}/api/bilibili/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { 'X-Bili-Cookie': cookie } : {}),
    },
    body: JSON.stringify({
      bvid,
      domain,
      window_sec: settings.enableVideoWindowSec,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(errText || `FastAPI 灌库失败 (HTTP ${resp.status})`);
  }
  return await resp.json();
}

export async function createFastapiKbNote(
  settings: CareMateSettings,
  payload: {
    title: string;
    content: string;
    domain: 'fish' | 'flower';
    collection?: 'crawled_notes' | 'text_chunks' | 'case_memory';
    chapter?: string;
    citation?: string;
    source_label?: string;
    chunk_tokens?: number;
    feedback?: 'positive' | 'negative';
    verified_citations?: string[];
  },
  sameOriginFastapi?: boolean,
): Promise<{
  ok: boolean;
  chunksCreated: number;
  items: KnowledgeRecord[];
  message?: string;
}> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    throw new Error('当前为预览模式，未连接 FastAPI 后端');
  }
  const resp = await fetch(`${base}/api/kb/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `写入知识库失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function toggleFastapiKbItem(
  settings: CareMateSettings,
  collection: KnowledgeCollection,
  itemId: string,
  enabled: boolean,
  sameOriginFastapi?: boolean,
): Promise<{ ok: boolean; enabled: boolean }> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    throw new Error('当前为预览模式，未连接 FastAPI 后端');
  }
  const resp = await fetch(
    `${base}/api/kb/items/${encodeURIComponent(collection)}/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `切换启用状态失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function addDomainKeyword(
  settings: CareMateSettings,
  domain: 'fish' | 'flower',
  keyword: string,
  sameOriginFastapi?: boolean,
): Promise<{ ok: boolean; domainKeywords: NonNullable<BackendHealthStatus['runtimeRules']>['domainKeywords'] }> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    throw new Error('当前为预览模式，未连接 FastAPI 后端');
  }
  const resp = await fetch(`${base}/api/rules/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ domain, keyword }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `添加关键词失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function deleteDomainKeyword(
  settings: CareMateSettings,
  domain: 'fish' | 'flower',
  keyword: string,
  sameOriginFastapi?: boolean,
): Promise<{ ok: boolean; domainKeywords: NonNullable<BackendHealthStatus['runtimeRules']>['domainKeywords'] }> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    throw new Error('当前为预览模式，未连接 FastAPI 后端');
  }
  const qs = new URLSearchParams({ domain, keyword });
  const resp = await fetch(`${base}/api/rules/keywords?${qs.toString()}`, {
    method: 'DELETE',
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `删除关键词失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function deleteFastapiKbItem(
  settings: CareMateSettings,
  collection: KnowledgeCollection,
  itemId: string,
  sameOriginFastapi?: boolean,
): Promise<{ ok: boolean }> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    throw new Error('当前为预览模式，未连接 FastAPI 后端');
  }
  const resp = await fetch(
    `${base}/api/kb/items/${encodeURIComponent(collection)}/${encodeURIComponent(itemId)}`,
    { method: 'DELETE' },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `删除条目失败 (HTTP ${resp.status})`);
  }
  return data;
}

export async function fetchFastapiKbJob(
  settings: CareMateSettings,
  jobId: string,
  sameOriginFastapi?: boolean,
): Promise<IngestJob | null> {
  const base = resolveFastapiBase(settings, sameOriginFastapi);
  if (base === null) return null;
  try {
    const resp = await fetch(`${base}/api/kb/jobs/${encodeURIComponent(jobId)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as IngestJob;
  } catch {
    return null;
  }
}

export async function uploadBookToFastapi(
  settings: CareMateSettings,
  file: File,
  domain: 'fish' | 'flower',
  chunkTokens: number,
  useOcr: boolean,
  sameOriginFastapi?: boolean,
): Promise<{
  ok: boolean;
  status?: 'processing' | 'completed' | 'failed';
  chunksCreated?: number;
  items?: KnowledgeRecord[];
  job?: IngestJob;
  message?: string;
}> {
  const base = await resolveFastapiBaseWithProbe(settings, sameOriginFastapi);
  if (base === null) {
    return { ok: false, message: 'preview_mode' };
  }
  const form = new FormData();
  form.append('file', file);
  form.append('domain', domain);
  form.append('chunk_tokens', String(chunkTokens));
  form.append('use_ocr', String(useOcr));

  const resp = await fetch(`${base}/api/kb/upload-book`, {
    method: 'POST',
    body: form,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `FastAPI 上传书籍失败 (HTTP ${resp.status})`);
  }
  return data;
}

export interface StreamCallbacks {
  onStatus: (text: string, citations: string[], elapsedMs?: number) => void;
  onResult: (result: {
    answer: string;
    citations: string[];
    displayImages: DisplayImageItem[];
    safetyWarnings: string[];
    routeMode?: 'direct_rag' | 'web_react' | 'cautious' | 'fastapi_live';
    topScore?: number;
    durationMs?: number;
  }) => void;
  onError: (message: string) => void;
}

export async function streamCareMateChat(
  params: {
    text: string;
    domain: CareDomain;
    allowWeb: boolean;
    imageBase64?: string;
    historyText: string;
    settings: CareMateSettings;
    sameOriginFastapi?: boolean;
    kbItems: KnowledgeRecord[];
    creds: BilibiliSessionCredentials;
    signal: AbortSignal;
  },
  callbacks: StreamCallbacks,
): Promise<void> {
  const fastapiBase = await resolveFastapiBaseWithProbe(
    params.settings,
    params.sameOriginFastapi,
  );
  const useFastapi = fastapiBase !== null;
  const endpoint = useFastapi ? `${fastapiBase}/api/chat/stream` : '/api/preview/chat/stream';

  const cookie = assembleBiliCookieHeader(params.creds);
  const payload = useFastapi
    ? {
      text: params.text,
      session_id: getWebSessionId(),
      domain: params.domain,
      allow_web: params.allowWeb,
      history_text: params.historyText,
      image_base64: params.imageBase64 || null,
    }
    : {
      text: params.text,
      domain: params.domain,
      allowWeb: params.allowWeb,
      hasImage: Boolean(params.imageBase64),
      strongThreshold: params.settings.textStrongScore,
      weakThreshold: params.settings.textWeakScore,
      topK: params.settings.topK,
      kbItems: params.kbItems.map((k) => ({
        id: k.id,
        collection: k.collection,
        domain: k.domain,
        title: k.title,
        citation: k.citation,
        content: k.content,
        imageUrl: k.imageUrl,
        url: k.url,
        enabled: k.enabled,
      })),
    };

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(!useFastapi && cookie ? { 'X-Bili-Cookie': cookie } : {}),
    },
    body: JSON.stringify(payload),
    signal: params.signal,
  });

  if (!resp.ok || !resp.body) {
    throw new Error(
      useFastapi
        ? `无法从 CareMate FastAPI 获取响应 (HTTP ${resp.status})，请检查后端服务是否运行或切回内置预览模式。`
        : `内置预览流式接口响应异常 (HTTP ${resp.status})`,
    );
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const rawEvent of events) {
      const line = rawEvent
        .split('\n')
        .find((l) => l.startsWith('data: '));
      if (!line) continue;
      try {
        const parsed = JSON.parse(line.slice(6));
        if (parsed.kind === 'status') {
          callbacks.onStatus(parsed.text || '', parsed.citations || [], parsed.elapsedMs);
        } else if (parsed.kind === 'result' && parsed.result) {
          const result = parsed.result;
          if (Array.isArray(result.displayImages)) {
            result.displayImages = result.displayImages.map((im: DisplayImageItem) => ({
              ...im,
              url: resolveApiAssetUrl(im.url, fastapiBase) || im.url,
            }));
          }
          callbacks.onResult(result);
        } else if (parsed.kind === 'error') {
          callbacks.onError(parsed.message || '推理处理异常');
        }
      } catch {
        // ignore partial chunk
      }
    }
  }
}
