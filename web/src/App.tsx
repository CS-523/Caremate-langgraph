import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  BookPlus,
  Compass,
  KeyRound,
  Menu,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react';
import { AgentWorkspace } from './components/AgentWorkspace';
import { BiliCredsModal } from './components/BiliCredsModal';
import { BookUploadModal } from './components/BookUploadModal';
import { ExploreHub } from './components/ExploreHub';
import { KnowledgeBaseView } from './components/KnowledgeBaseView';
import { SettingsView } from './components/SettingsView';
import { DEFAULT_SETTINGS, SEED_KNOWLEDGE_ITEMS } from './data/seedData';
import {
  checkBackendHealth,
  createFastapiKbNote,
  deleteFastapiKbItem,
  fetchFastapiKbItems,
  fetchFastapiKbJob,
  hasBiliCredentials,
  syncSettingsToFastapi,
  toggleFastapiKbItem,
} from './services/caremateApi';
import {
  BackendHealthStatus,
  BilibiliSessionCredentials,
  CareMateSettings,
  ChatTurn,
  ExternalMediaCard,
  IngestJob,
  KnowledgeRecord,
  VideoSubtitleSegment,
  WorkspaceTab,
} from './types/caremate';

const LS_KB_KEY = 'caremate_kb_items_v1';
const LS_SETTINGS_KEY = 'caremate_settings_v1';
const LS_JOBS_KEY = 'caremate_ingest_jobs_v1';

function loadFromStorage<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const NAV_ITEMS: Array<{
  id: WorkspaceTab;
  label: string;
  breadcrumb: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'agent', label: 'Agent 诊断台', breadcrumb: '多模态 Agent 诊断台', icon: Sparkles },
  { id: 'explore', label: 'B站与贴吧检索', breadcrumb: 'B站与贴吧实时检索中心', icon: Compass },
  { id: 'kb', label: '书籍与 RAG 知识库', breadcrumb: '多源 RAG 知识库后台', icon: BookOpen },
  { id: 'settings', label: '系统与数据源配置', breadcrumb: '系统与模型配置中心', icon: Settings2 },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('agent');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [bookModalOpen, setBookModalOpen] = useState(false);
  const [biliModalOpen, setBiliModalOpen] = useState(false);
  const [kbJumpTarget, setKbJumpTarget] = useState<{
    query: string;
    collection?: 'all' | 'text_chunks' | 'video_segments' | 'images' | 'crawled_notes';
    nonce: number;
  } | null>(null);

  const [kbItems, setKbItems] = useState<KnowledgeRecord[]>(() =>
    loadFromStorage<KnowledgeRecord[]>(LS_KB_KEY, SEED_KNOWLEDGE_ITEMS),
  );
  const [ingestJobs, setIngestJobs] = useState<IngestJob[]>(() =>
    loadFromStorage<IngestJob[]>(LS_JOBS_KEY, []),
  );
  const [kbRefreshNonce, setKbRefreshNonce] = useState(0);
  const [settings, setSettings] = useState<CareMateSettings>(() =>
    loadFromStorage<CareMateSettings>(LS_SETTINGS_KEY, DEFAULT_SETTINGS),
  );

  // Kept strictly in React memory (never persisted to localStorage)
  const [biliCreds, setBiliCreds] = useState<BilibiliSessionCredentials>({
    accountLabel: '',
    sessdata: '',
    biliJct: '',
    dedeUserId: '',
    rawCookie: '',
  });

  const [health, setHealth] = useState<BackendHealthStatus>({
    mode: 'preview',
    connected: true,
    checkedAt: '--:--:--',
    message: '内置预览与 B站/贴吧实时检索代理运行中',
    stats: {
      textChunks: SEED_KNOWLEDGE_ITEMS.filter((i) => i.collection === 'text_chunks').length,
      images: SEED_KNOWLEDGE_ITEMS.filter((i) => i.collection === 'images').length,
      videoSegments: SEED_KNOWLEDGE_ITEMS.filter((i) => i.collection === 'video_segments').length,
      crawledNotes: SEED_KNOWLEDGE_ITEMS.filter((i) => i.collection === 'crawled_notes').length,
    },
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(LS_KB_KEY, JSON.stringify(kbItems));
    } catch {
      // ignore quota errors
    }
  }, [kbItems]);

  useEffect(() => {
    try {
      const { baiduApiKey: _ak, baiduSecretKey: _sk, baiduBearerToken: _bt, ...persistable } = settings;
      window.localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(persistable));
    } catch {
      // ignore quota errors
    }
  }, [settings]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LS_JOBS_KEY, JSON.stringify(ingestJobs.slice(0, 20)));
    } catch {
      // ignore quota errors
    }
  }, [ingestJobs]);

  const refreshHealth = useCallback(async (overrideSettings?: CareMateSettings) => {
    const activeSettings = overrideSettings ?? settings;
    const status = await checkBackendHealth(activeSettings, kbItems);
    setHealth(status);
    if (status.mode === 'fastapi' && status.connected) {
      if (
        !status.baiduVisionConfigured &&
        ((activeSettings.baiduApiKey && activeSettings.baiduSecretKey) ||
          activeSettings.baiduBearerToken)
      ) {
        await syncSettingsToFastapi(activeSettings, status.sameOriginFastapi);
      }
      const remoteItems = await fetchFastapiKbItems(activeSettings, status.sameOriginFastapi);
      if (remoteItems && remoteItems.length > 0) {
        setKbItems((prev) => {
          const customLocal = prev.filter((p) => p.isCustom);
          const remoteIds = new Set(remoteItems.map((r) => r.id));
          return [...remoteItems, ...customLocal.filter((c) => !remoteIds.has(c.id))];
        });
      }
    }
  }, [settings]);

  useEffect(() => {
    refreshHealth();
  }, [refreshHealth]);

  useEffect(() => {
    const isFastapi = health.mode === 'fastapi' && health.connected;
    const pendingJobs = ingestJobs.filter((j) => j.status === 'processing');
    if (!isFastapi || pendingJobs.length === 0) return;

    const timer = window.setInterval(async () => {
      const updates = await Promise.all(
        pendingJobs.map(async (job) => ({
          id: job.id,
          remote: await fetchFastapiKbJob(settings, job.id, health.sameOriginFastapi),
        })),
      );
      let anyCompleted = false;
      setIngestJobs((prev) =>
        prev.map((j) => {
          const hit = updates.find((u) => u.id === j.id)?.remote;
          if (!hit) return j;
          if (hit.status === 'completed' && j.status !== 'completed') {
            anyCompleted = true;
          }
          return { ...j, ...hit };
        }),
      );
      if (anyCompleted) {
        await refreshHealth();
        setKbRefreshNonce((n) => n + 1);
      }
    }, 3000);

    return () => window.clearInterval(timer);
  }, [ingestJobs, health.mode, health.connected, health.sameOriginFastapi, settings, refreshHealth]);

  const handleSaveAnswerToKb = async (
    turn: ChatTurn,
    questionText: string,
  ): Promise<boolean> => {
    const today = new Date().toISOString().slice(0, 10);
    const domain = turn.domain === 'flower' ? 'flower' : 'fish';
    const title = `诊断归档：${questionText.slice(0, 32)}`;
    const hasCitations = Boolean(turn.citations && turn.citations.length > 0);
    const citation = hasCitations
      ? `CareMate 诊断记录 · ${today}`
      : `CareMate 历史诊断（未经人工核验）· ${today}`;

    if (health.mode === 'fastapi' && health.connected) {
      await createFastapiKbNote(
        settings,
        {
          title,
          content: turn.content,
          domain,
          collection: 'case_memory',
          citation,
          source_label: hasCitations
            ? '已核验历史诊断'
            : '[历史诊断记录 - 未经人工核验]',
          feedback: 'positive',
          verified_citations: turn.citations || [],
        },
        health.sameOriginFastapi,
      );
      await refreshHealth();
      setKbRefreshNonce((n) => n + 1);
      return true;
    }

    const record: KnowledgeRecord = {
      id: `ans_${Date.now()}`,
      collection: 'crawled_notes',
      domain,
      title,
      sourceLabel: 'Agent 最优解归档',
      citation,
      content: turn.content,
      enabled: true,
      createdAt: today,
      isCustom: true,
    };
    setKbItems((prev) => [record, ...prev]);
    return true;
  };

  const handleIngestExternalCard = (
    card: ExternalMediaCard,
    segments?: VideoSubtitleSegment[],
  ) => {
    const today = new Date().toISOString().slice(0, 10);
    if (card.platform === 'bilibili' && segments && segments.length > 0) {
      const newRecords: KnowledgeRecord[] = segments.map((seg, idx) => ({
        id: `bili_seg_${card.bvid || card.id}_${idx}_${Date.now()}`,
        collection: 'video_segments',
        domain: card.domain,
        title: `${card.title}（${seg.timestamp}）`,
        sourceLabel: `B站视频分段 · ${card.author}`,
        citation: `B站 ${card.bvid || ''} · ${seg.timestamp} · UP主 ${card.author}`,
        bvid: card.bvid,
        timestampRange: seg.timestamp,
        url: seg.deepUrl || card.url,
        content: seg.text,
        enabled: true,
        createdAt: today,
        isCustom: true,
      }));
      setKbItems((prev) => [...newRecords, ...prev]);
      return;
    }

    const record: KnowledgeRecord = {
      id: `ext_kb_${Date.now()}`,
      collection: card.platform === 'bilibili' ? 'video_segments' : 'crawled_notes',
      domain: card.domain,
      title: card.title,
      sourceLabel: `${card.platformLabel} · ${card.author}`,
      citation: `${card.platformLabel} · ${card.author}${card.bvid ? ` · ${card.bvid}` : ''}`,
      bvid: card.bvid,
      url: card.url,
      content: card.snippet,
      enabled: true,
      createdAt: today,
      isCustom: true,
    };
    setKbItems((prev) => [record, ...prev]);
  };

  const handleBooksIngested = (records: KnowledgeRecord[], job: IngestJob) => {
    if (records.length > 0) {
      setKbItems((prev) => [...records, ...prev]);
    }
    setIngestJobs((prev) => [job, ...prev]);
    if (health.mode === 'fastapi' && health.connected) {
      void refreshHealth();
      setKbRefreshNonce((n) => n + 1);
    }
  };

  const handleToggleKbEnabled = async (item: KnowledgeRecord) => {
    const nextEnabled = !item.enabled;
    if (health.mode === 'fastapi' && health.connected) {
      await toggleFastapiKbItem(
        settings,
        item.collection,
        item.id,
        nextEnabled,
        health.sameOriginFastapi,
      );
      setKbItems((prev) =>
        prev.map((x) => (x.id === item.id ? { ...x, enabled: nextEnabled } : x)),
      );
      setKbRefreshNonce((n) => n + 1);
      return;
    }
    setKbItems((prev) =>
      prev.map((x) => (x.id === item.id ? { ...x, enabled: nextEnabled } : x)),
    );
  };

  const handleDeleteKbItem = async (item: KnowledgeRecord) => {
    if (health.mode === 'fastapi' && health.connected) {
      await deleteFastapiKbItem(
        settings,
        item.collection,
        item.id,
        health.sameOriginFastapi,
      );
      setKbItems((prev) => prev.filter((x) => x.id !== item.id));
      await refreshHealth();
      setKbRefreshNonce((n) => n + 1);
      return;
    }
    setKbItems((prev) => prev.filter((x) => x.id !== item.id));
  };

  const activeNav = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];
  const credsActive = hasBiliCredentials(biliCreds);

  const handleInspectCitation = (citation: string) => {
    const imgMatch = citation.match(/《([^》]+)》图片\s*·\s*第\s*(\d+)\s*页/);
    if (imgMatch) {
      const shortBook = imgMatch[1].split(/[_\s]/)[0].trim();
      setKbJumpTarget({
        query: `${shortBook} 第 ${imgMatch[2]} 页`.trim(),
        collection: 'images',
        nonce: Date.now(),
      });
      setActiveTab('kb');
      return;
    }
    const clean = citation.replace(/[《》]/g, ' ').trim();
    const parts = clean.split('>');
    const lastSeg = parts[parts.length - 1]
      .split('·')[0]
      .replace(/^\d+[\s、.]*/, '')
      .replace(/[?？]+$/, '')
      .trim();
    setKbJumpTarget({
      query: lastSeg || clean,
      collection: 'text_chunks',
      nonce: Date.now(),
    });
    setActiveTab('kb');
  };

  return (
    <div className="min-h-screen flex bg-[#F7F5F0] text-[#1B2420]">
      {/* Desktop Sidebar (256px) */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 bg-[#EFECE5] border-r border-[#E2DDD3] sticky top-0 h-screen">
        {/* Brand Wordmark */}
        <div className="px-6 py-5 border-b border-[#E2DDD3]">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('agent');
            }}
            className="block text-xl font-bold tracking-tight text-[#1B2420] whitespace-nowrap"
          >
            CareMate
          </a>
          <p className="text-xs text-[#5A6760] mt-1">水族与花草多模态 RAG 工作台</p>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 p-3 space-y-1 overflow-y-auto" aria-label="主功能导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-white text-[#1E4D3B] border border-[#DDD7CB]'
                    : 'text-[#435049] hover:bg-[#E7E3DA] hover:text-[#1B2420] border border-transparent'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Bottom Utility Actions */}
        <div className="p-4 border-t border-[#E2DDD3] space-y-2">
          <button
            type="button"
            onClick={() => setBookModalOpen(true)}
            className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] rounded-lg transition-colors whitespace-nowrap"
          >
            <BookPlus className="w-3.5 h-3.5" />
            <span>导入新书籍 / BV 视频</span>
          </button>
          <button
            type="button"
            onClick={() => setBiliModalOpen(true)}
            className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium text-[#1B2420] bg-white border border-[#D8D1C4] hover:bg-[#FAF9F6] rounded-lg transition-colors whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#0F6B73]" />
            <span>{credsActive ? 'B站凭据已配置' : '配置可选 B站凭据'}</span>
          </button>

          <div className="pt-2 text-[11px] text-[#5A6760] flex items-center justify-between">
            <span>知识库总量</span>
            <span className="font-mono tabular-nums font-medium text-[#1B2420]">
              {health.mode === 'fastapi' && health.connected
                ? health.stats.textChunks + health.stats.images + health.stats.videoSegments
                : kbItems.length}{' '}
              条
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer Navigation */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden bg-black/45 flex"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="w-64 bg-[#EFECE5] h-full border-r border-[#E2DDD3] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[#E2DDD3]">
              <span className="text-lg font-bold text-[#1B2420]">CareMate</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="关闭菜单"
                className="p-1 text-[#5A6760]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium ${
                      isActive ? 'bg-white text-[#1E4D3B]' : 'text-[#435049]'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-[#E2DDD3] space-y-2">
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setBookModalOpen(true);
                }}
                className="w-full py-2 text-xs font-medium text-white bg-[#1E4D3B] rounded-lg"
              >
                导入新书籍
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setBiliModalOpen(true);
                }}
                className="w-full py-2 text-xs font-medium text-[#1B2420] bg-white border border-[#D8D1C4] rounded-lg"
              >
                B站凭据配置
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Contextual Top Bar (Breadcrumb Left, Single Primary Action Right) */}
        <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 bg-[#F7F5F0]/95 backdrop-blur-xs border-b border-[#E2DDD3] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="打开导航菜单"
              className="lg:hidden p-1.5 text-[#1B2420] hover:bg-[#EFECE5] rounded-md"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="font-semibold text-[#5A6760] hidden sm:inline whitespace-nowrap">
                CareMate
              </span>
              <span className="text-[#B8B0A2] hidden sm:inline">/</span>
              <h1 className="font-semibold text-[#1B2420] truncate">
                {activeNav.breadcrumb}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className="hidden md:inline-flex items-center gap-1.5 text-xs text-[#5A6760] hover:text-[#1B2420] transition-colors whitespace-nowrap shrink-0"
            >
              <span>
                {health.mode === 'fastapi'
                  ? health.connected
                    ? '直连本地 FastAPI'
                    : 'FastAPI 未连通'
                  : '内置代理预览模式'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-[#1E4D3B]">
                {settings.llmModel}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setBookModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <BookPlus className="w-3.5 h-3.5" />
              <span>导入书籍</span>
            </button>
          </div>
        </header>

        {/* Active Workspace View */}
        <main className="flex-1 p-4 sm:p-6 max-w-[1440px] w-full mx-auto">
          <div className={activeTab === 'agent' ? 'block' : 'hidden'}>
            <AgentWorkspace
              settings={settings}
              sameOriginFastapi={health.sameOriginFastapi}
              kbItems={kbItems}
              biliCreds={biliCreds}
              onSaveAnswerToKb={handleSaveAnswerToKb}
              onOpenBookUpload={() => setBookModalOpen(true)}
              onInspectCitation={handleInspectCitation}
            />
          </div>

          {activeTab === 'explore' && (
            <ExploreHub
              settings={settings}
              sameOriginFastapi={health.sameOriginFastapi}
              biliCreds={biliCreds}
              kbItems={kbItems}
              onOpenBiliCreds={() => setBiliModalOpen(true)}
              onIngestCardToKb={handleIngestExternalCard}
            />
          )}

          {activeTab === 'kb' && (
            <KnowledgeBaseView
              items={kbItems}
              ingestJobs={ingestJobs}
              backendStats={health.stats}
              settings={settings}
              sameOriginFastapi={health.sameOriginFastapi}
              isFastapiConnected={health.mode === 'fastapi' && health.connected}
              jumpTarget={kbJumpTarget}
              refreshNonce={kbRefreshNonce}
              onToggleEnabled={handleToggleKbEnabled}
              onDeleteItem={handleDeleteKbItem}
              onOpenBookUpload={() => setBookModalOpen(true)}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              settings={settings}
              health={health}
              biliCreds={biliCreds}
              onUpdateSettings={setSettings}
              onTestHealth={refreshHealth}
              onOpenBiliCreds={() => setBiliModalOpen(true)}
              onOpenBookUpload={() => setBookModalOpen(true)}
            />
          )}
        </main>
      </div>

      {/* Global Modals */}
      <BookUploadModal
        open={bookModalOpen}
        settings={settings}
        sameOriginFastapi={health.sameOriginFastapi}
        biliCreds={biliCreds}
        onClose={() => setBookModalOpen(false)}
        onIngested={handleBooksIngested}
      />

      <BiliCredsModal
        open={biliModalOpen}
        creds={biliCreds}
        settings={settings}
        sameOriginFastapi={health.sameOriginFastapi}
        onChange={setBiliCreds}
        onClose={() => setBiliModalOpen(false)}
      />
    </div>
  );
}
