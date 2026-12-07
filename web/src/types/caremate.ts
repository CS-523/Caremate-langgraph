export type CareDomain = 'auto' | 'fish' | 'flower';
export type StrictDomain = 'fish' | 'flower';

export type WorkspaceTab = 'agent' | 'explore' | 'kb' | 'settings';

export type KnowledgeCollection = 'text_chunks' | 'video_segments' | 'images' | 'crawled_notes' | 'case_memory';

export interface DisplayImageItem {
  id: string;
  url: string;
  caption: string;
  source: string;
  domain: StrictDomain;
  score?: number;
}

export interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  domain: CareDomain;
  allowWeb?: boolean;
  imagePreview?: string;
  statusSteps?: string[];
  citations?: string[];
  displayImages?: DisplayImageItem[];
  safetyWarnings?: string[];
  routeMode?: 'direct_rag' | 'web_react' | 'cautious' | 'fastapi_live';
  topScore?: number;
  durationMs?: number;
  savedToKb?: boolean;
}

export interface VideoSubtitleSegment {
  segmentId: string;
  startSec: number;
  endSec: number;
  timestamp: string;
  deepUrl: string;
  text: string;
}

export interface ExternalMediaCard {
  id: string;
  platform: 'bilibili' | 'tieba' | 'forum';
  platformLabel: string;
  title: string;
  url: string;
  author: string;
  snippet: string;
  domain: StrictDomain;
  bvid?: string;
  duration?: string;
  playCount?: string;
  pubDate?: string;
  pic?: string;
  subtitles?: VideoSubtitleSegment[];
}

export interface KnowledgeRecord {
  id: string;
  collection: KnowledgeCollection;
  domain: StrictDomain;
  title: string;
  sourceLabel: string;
  citation: string;
  content: string;
  url?: string;
  imageUrl?: string;
  bvid?: string;
  timestampRange?: string;
  page?: number;
  chapter?: string;
  chunkTokens?: number;
  enabled: boolean;
  createdAt: string;
  isCustom?: boolean;
}

export interface IngestJob {
  id: string;
  name: string;
  kind: 'pdf' | 'epub' | 'txt' | 'md' | 'srt' | 'bilibili';
  domain: StrictDomain;
  chunkSize: number;
  useOcr: boolean;
  status: 'processing' | 'completed' | 'failed';
  chunksCreated: number;
  message: string;
  createdAt: string;
}

export interface CrawlerSiteConfig {
  id: 'tieba' | 'cta' | 'iyanghua' | 'znds' | 'mlcscs';
  name: string;
  domain: StrictDomain;
  description: string;
  enabled: boolean;
}

export interface CareMateSettings {
  fastapiUrl: string;
  useFastapiBackend: boolean;
  llmEndpoint: string;
  llmModel: string;
  vlmModel: string;
  embeddingEndpoint: string;
  embeddingModel: string;
  clipModel: string;
  asrModelsRoot: string;
  asrModel: string;
  vadModel: string;
  puncModel: string;
  baiduApiKey?: string;
  baiduSecretKey?: string;
  baiduBearerToken?: string;
  textStrongScore: number;
  textWeakScore: number;
  topK: number;
  maxIterations: number;
  defaultChunkTokens: number;
  enableMineruOcr: boolean;
  enableVideoWindowSec: number;
  crawlers: CrawlerSiteConfig[];
}

/**
 * Bilibili session credentials kept strictly in browser memory (never persisted to disk/localStorage).
 */
export interface BilibiliSessionCredentials {
  accountLabel: string;
  sessdata: string;
  biliJct: string;
  dedeUserId: string;
  rawCookie: string;
}

export interface AsrPipelineStatus {
  ready: boolean;
  modelsRoot: string;
  components: Array<{
    key: string;
    label: string;
    modelId: string;
    ready: boolean;
  }>;
}

export interface RuntimeRulesSummary {
  domainKeywords: {
    fish: string[];
    flower: string[];
    fishLearned?: string[];
    flowerLearned?: string[];
    learnedCount: number;
  };
  safetyRules: Array<{
    keywords: string[];
    warning: string;
  }>;
  retrieval: {
    denseWeight: number;
    lexicalWeight: number;
    fallbackHashWeight: number;
    fallbackLexWeight: number;
    vectorDim: number;
  };
  webSearch: {
    maxResults: number;
    fetchTopN: number;
    maxExtractChars: number;
  };
  videoMedia: {
    sceneThreshold: number;
    minGifSec: number;
    maxGifSec: number;
    gifFps: number;
    gifScaleWidth: number;
    maxVideoHeight: number;
  };
}

export interface BackendHealthStatus {
  mode: 'fastapi' | 'preview';
  connected: boolean;
  checkedAt: string;
  message: string;
  stats: {
    textChunks: number;
    images: number;
    videoSegments: number;
    crawledNotes: number;
    caseMemory?: number;
  };
  gradioMounted?: boolean;
  sameOriginFastapi?: boolean;
  asrPipeline?: AsrPipelineStatus;
  baiduVisionConfigured?: boolean;
  runtimeRules?: RuntimeRulesSummary;
}
