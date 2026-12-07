import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  BookPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Loader2,
  MessageSquareText,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { isSafeHttpUrl, queryFastapiKbItems } from '../services/caremateApi';
import {
  BackendHealthStatus,
  CareDomain,
  CareMateSettings,
  IngestJob,
  KnowledgeCollection,
  KnowledgeRecord,
} from '../types/caremate';
import { HelpTooltip } from './HelpTooltip';
import { SafeImage } from './SafeImage';

const PAGE_SIZE = 30;

interface KnowledgeBaseViewProps {
  items: KnowledgeRecord[];
  ingestJobs: IngestJob[];
  backendStats?: BackendHealthStatus['stats'];
  settings?: CareMateSettings;
  sameOriginFastapi?: boolean;
  isFastapiConnected?: boolean;
  jumpTarget?: { query: string; collection?: 'all' | KnowledgeCollection; nonce: number } | null;
  refreshNonce?: number;
  onToggleEnabled: (item: KnowledgeRecord) => Promise<void> | void;
  onDeleteItem: (item: KnowledgeRecord) => Promise<void> | void;
  onOpenBookUpload: () => void;
}

const COLLECTION_META: Record<
  KnowledgeCollection,
  { label: string; sub: string; icon: React.ComponentType<{ className?: string }> }
> = {
  text_chunks: {
    label: '专业书籍文本块',
    sub: 'Chroma text_chunks',
    icon: BookOpen,
  },
  video_segments: {
    label: 'B站视频分段',
    sub: 'Chroma video_segments',
    icon: Film,
  },
  images: {
    label: '书籍与病害图鉴',
    sub: 'Chroma images',
    icon: ImageIcon,
  },
  crawled_notes: {
    label: '贴吧与自定义笔记',
    sub: 'crawler / notes',
    icon: MessageSquareText,
  },
  case_memory: {
    label: '历史诊断记忆',
    sub: 'case_memory (低权参考)',
    icon: MessageSquareText,
  },
};

export const KnowledgeBaseView: React.FC<KnowledgeBaseViewProps> = ({
  items,
  ingestJobs,
  backendStats,
  settings,
  sameOriginFastapi,
  isFastapiConnected,
  jumpTarget,
  refreshNonce,
  onToggleEnabled,
  onDeleteItem,
  onOpenBookUpload,
}) => {
  const [collectionFilter, setCollectionFilter] = useState<'all' | KnowledgeCollection>(
    () => jumpTarget?.collection || 'all',
  );
  const [domainFilter, setDomainFilter] = useState<CareDomain>('auto');
  const [searchText, setSearchText] = useState(() => jumpTarget?.query || '');
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (!jumpTarget) return;
    setSearchText(jumpTarget.query);
    setCollectionFilter(jumpTarget.collection || 'all');
    setDomainFilter('auto');
    setPage(0);
  }, [jumpTarget]);
  const [remotePage, setRemotePage] = useState<{
    items: KnowledgeRecord[];
    total: number;
    hasMore: boolean;
  } | null>(null);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [selectedItem, setSelectedItem] = useState<KnowledgeRecord | null>(null);

  useEffect(() => {
    setPage(0);
  }, [collectionFilter, domainFilter, searchText]);

  useEffect(() => {
    if (!isFastapiConnected || !settings) {
      setRemotePage(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoadingRemote(true);
      const res = await queryFastapiKbItems(settings, sameOriginFastapi, {
        collection: collectionFilter,
        domain: domainFilter,
        q: searchText,
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
      });
      if (!cancelled) {
        setRemotePage(res);
        setLoadingRemote(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    isFastapiConnected,
    settings,
    sameOriginFastapi,
    collectionFilter,
    domainFilter,
    searchText,
    page,
    refreshNonce,
  ]);

  const counts = useMemo(() => {
    const localCounts = {
      text_chunks: items.filter((i) => i.collection === 'text_chunks').length,
      video_segments: items.filter((i) => i.collection === 'video_segments').length,
      images: items.filter((i) => i.collection === 'images').length,
      crawled_notes: items.filter((i) => i.collection === 'crawled_notes').length,
      case_memory: items.filter((i) => i.collection === 'case_memory').length,
    };
    if (!backendStats) return localCounts;
    return {
      text_chunks: Math.max(localCounts.text_chunks, backendStats.textChunks),
      video_segments: Math.max(localCounts.video_segments, backendStats.videoSegments),
      images: Math.max(localCounts.images, backendStats.images),
      crawled_notes: Math.max(localCounts.crawled_notes, backendStats.crawledNotes),
      case_memory: Math.max(localCounts.case_memory, backendStats.caseMemory ?? 0),
    };
  }, [items, backendStats]);

  const localFilteredItems = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return items.filter((item) => {
      if (collectionFilter !== 'all' && item.collection !== collectionFilter) return false;
      if (domainFilter !== 'auto' && item.domain !== domainFilter) return false;
      if (!q) return true;
      return `${item.title} ${item.citation} ${item.content} ${item.sourceLabel}`
        .toLowerCase()
        .includes(q);
    });
  }, [items, collectionFilter, domainFilter, searchText]);

  const filteredItems = useMemo(() => {
    if (!remotePage) return localFilteredItems;
    if (page !== 0) return remotePage.items;
    const customLocal = localFilteredItems.filter((i) => i.isCustom);
    const remoteIds = new Set(remotePage.items.map((r) => r.id));
    return [...customLocal.filter((c) => !remoteIds.has(c.id)), ...remotePage.items];
  }, [remotePage, localFilteredItems, page]);

  const totalMatched = remotePage ? remotePage.total : localFilteredItems.length;
  const hasMore = remotePage ? remotePage.hasMore : false;

  return (
    <div className="space-y-5">
      {/* 4-Column Chroma Collection Summary Strip (Flat Single-Elevation) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {(Object.keys(COLLECTION_META) as KnowledgeCollection[]).map((colKey) => {
          const meta = COLLECTION_META[colKey];
          const Icon = meta.icon;
          const active = collectionFilter === colKey;
          return (
            <button
              key={colKey}
              type="button"
              onClick={() => setCollectionFilter(active ? 'all' : colKey)}
              className={`text-left p-4 rounded-xl border transition-colors ${
                active
                  ? 'bg-[#FAF9F5] border-[#1E4D3B]'
                  : 'bg-white border-[#E2DDD3] hover:border-[#C5BEB0]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-xs text-[#5A6760]">
                <span className="truncate">{meta.label}</span>
                <Icon className="w-4 h-4 text-[#1E4D3B] shrink-0" />
              </div>
              <p className="text-2xl font-semibold font-mono tabular-nums text-[#1B2420] mt-2">
                {counts[colKey]}
              </p>
              <p className="text-[11px] font-mono text-[#5A6760] mt-0.5 truncate">
                {meta.sub}
              </p>
            </button>
          );
        })}
      </div>

      {/* Recent Book/Video Ingestion Queue */}
      {ingestJobs.length > 0 && (
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#1B2420]">最近导入任务记录</span>
            <span className="text-xs font-mono tabular-nums text-[#5A6760]">
              {ingestJobs.length} 项
            </span>
          </div>
          <div className="divide-y divide-[#EFECE5]">
            {ingestJobs.slice(0, 4).map((job) => (
              <div
                key={job.id}
                className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {job.status === 'processing' ? (
                    <Loader2 className="w-3.5 h-3.5 text-[#0F6B73] animate-spin shrink-0" />
                  ) : job.status === 'failed' ? (
                    <AlertCircle className="w-3.5 h-3.5 text-[#B91C1C] shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D] shrink-0" />
                  )}
                  <span className="font-medium text-[#1B2420] truncate max-w-[260px]">
                    {job.name}
                  </span>
                  <span className="text-[#5A6760] hidden sm:inline">
                    {job.domain === 'fish' ? '养鱼' : '养花'} ·{' '}
                    <span className="font-mono tabular-nums">{job.chunksCreated}</span> 块
                  </span>
                </div>
                <span className="text-[#5A6760] truncate max-w-md">{job.message}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filter & Actions Bar */}
      <div className="bg-white border border-[#E2DDD3] rounded-xl overflow-hidden">
        <div className="p-4 border-b border-[#EFECE5] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 flex-1">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-4 h-4 text-[#5A6760] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="检索书名、章节、症状关键词或 BV 号…"
                className="w-full rounded-lg border border-[#D8D1C4] bg-[#FAF9F6] pl-9 pr-3 py-1.5 text-xs text-[#1B2420] focus:outline-none focus:border-[#1E4D3B] focus:bg-white"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#EFECE5] rounded-lg">
              {(
                [
                  { id: 'all', label: '全部集合' },
                  { id: 'text_chunks', label: '书籍块' },
                  { id: 'video_segments', label: '视频分段' },
                  { id: 'images', label: '图鉴' },
                  { id: 'crawled_notes', label: '贴吧/笔记' },
                  { id: 'case_memory', label: '历史记忆' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setCollectionFilter(t.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    collectionFilter === t.id
                      ? 'bg-white text-[#1B2420] shadow-xs'
                      : 'text-[#5A6760] hover:text-[#1B2420]'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#EFECE5] rounded-lg">
              {(
                [
                  { id: 'auto', label: '全部域' },
                  { id: 'fish', label: '养鱼' },
                  { id: 'flower', label: '养花' },
                ] as const
              ).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDomainFilter(d.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    domainFilter === d.id
                      ? 'bg-white text-[#1B2420] shadow-xs'
                      : 'text-[#5A6760] hover:text-[#1B2420]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenBookUpload}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <BookPlus className="w-3.5 h-3.5" />
            <span>导入新书籍 / 资料</span>
          </button>
        </div>

        {/* High-Density Knowledge List */}
        {loadingRemote ? (
          <div className="p-12 text-center text-xs text-[#5A6760] flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-[#1E4D3B]" />
            <span>正在从 Chroma 向量库检索知识条目...</span>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-[#1B2420]">暂无符合筛选条件的知识条目</p>
            <p className="text-xs text-[#5A6760]">
              您可以清空搜索词，或点击下方按钮上传新的养鱼/养花书籍（PDF / EPUB / TXT / MD）。
            </p>
            <button
              type="button"
              onClick={onOpenBookUpload}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1E4D3B] rounded-lg hover:bg-[#163B2D]"
            >
              <BookPlus className="w-3.5 h-3.5" />
              <span>导入第一本新书</span>
            </button>
          </div>
        ) : (
          <div className="divide-y divide-[#EFECE5]">
            <div className="hidden md:grid grid-cols-12 gap-4 px-5 py-2.5 bg-[#FAF9F6] text-[11.5px] font-medium text-[#5A6760]">
              <div className="col-span-5">条目与出处引用</div>
              <div className="col-span-2">集合 / 领域</div>
              <div className="col-span-2">规格与时间</div>
              <div className="col-span-3 flex items-center justify-end gap-1">
                <span>参与 RAG 检索</span>
                <HelpTooltip
                  title="参与 RAG 检索开关"
                  description="关闭某条知识后，Agent 在执行确定性检索时将临时跳过该条目，便于排查来源冲突或测试不同书籍版本的回答差异。"
                  align="right"
                />
              </div>
            </div>

            {filteredItems.map((item) => (
              <div
                key={item.id}
                className="grid grid-cols-1 md:grid-cols-12 gap-3 md:gap-4 px-5 py-3.5 items-center hover:bg-[#FAF9F6] transition-colors"
              >
                <button
                  type="button"
                  onClick={() => setSelectedItem(item)}
                  className="md:col-span-5 text-left min-w-0 group"
                >
                  <p className="text-sm font-medium text-[#1B2420] group-hover:text-[#1E4D3B] truncate">
                    {item.title}
                  </p>
                  <p className="text-xs text-[#5A6760] truncate mt-0.5">{item.citation}</p>
                </button>

                <div className="md:col-span-2 text-xs text-[#435049]">
                  <span className="font-medium">
                    {COLLECTION_META[item.collection].label}
                  </span>
                  <span className="text-[#5A6760]">
                    {' '}
                    · {item.domain === 'fish' ? '养鱼' : '养花'}
                  </span>
                </div>

                <div className="md:col-span-2 text-xs font-mono tabular-nums text-[#5A6760]">
                  {item.chunkTokens
                    ? `${item.chunkTokens} tok`
                    : item.timestampRange || '图鉴资产'}{' '}
                  · {item.createdAt}
                </div>

                <div className="md:col-span-3 flex items-center md:justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedItem(item)}
                    className="text-xs font-medium text-[#0F6B73] hover:underline whitespace-nowrap"
                  >
                    查看正文
                  </button>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer text-xs text-[#435049]">
                    <input
                      type="checkbox"
                      checked={item.enabled}
                      onChange={async () => {
                        try {
                          await onToggleEnabled(item);
                          setRemotePage((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  items: prev.items.map((x) =>
                                    x.id === item.id ? { ...x, enabled: !x.enabled } : x,
                                  ),
                                }
                              : prev,
                          );
                        } catch (err) {
                          window.alert(err instanceof Error ? err.message : '切换状态失败');
                        }
                      }}
                      className="h-4 w-4 accent-[#1E4D3B] cursor-pointer"
                    />
                    <span>{item.enabled ? '启用' : '停用'}</span>
                  </label>
                  {(item.isCustom || isFastapiConnected) && (
                    <button
                      type="button"
                      onClick={async () => {
                        if (isFastapiConnected && !window.confirm(`确定从 Chroma 永久删除「${item.title}」吗？`)) {
                          return;
                        }
                        try {
                          await onDeleteItem(item);
                          setRemotePage((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  total: Math.max(0, prev.total - 1),
                                  items: prev.items.filter((x) => x.id !== item.id),
                                }
                              : prev,
                          );
                        } catch (err) {
                          window.alert(err instanceof Error ? err.message : '删除失败');
                        }
                      }}
                      aria-label="删除知识条目"
                      className="p-1 text-[#5A6760] hover:text-[#B91C1C] rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {isFastapiConnected && (totalMatched > PAGE_SIZE || page > 0) && (
          <div className="px-4 py-3 border-t border-[#EFECE5] bg-[#FAF9F6] flex flex-wrap items-center justify-between gap-2 text-xs text-[#5A6760]">
            <span>
              共匹配 <span className="font-mono font-semibold text-[#1B2420]">{totalMatched}</span> 条 · 当前第{' '}
              <span className="font-mono font-semibold text-[#1B2420]">{page + 1}</span> 页（每页 {PAGE_SIZE} 条）
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0 || loadingRemote}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-[#D8D1C4] bg-white text-[#1B2420] hover:bg-[#EFECE5] disabled:opacity-40"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>上一页</span>
              </button>
              <button
                type="button"
                onClick={() => setPage((p) => p + 1)}
                disabled={!hasMore || loadingRemote}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-[#D8D1C4] bg-white text-[#1B2420] hover:bg-[#EFECE5] disabled:opacity-40"
              >
                <span>下一页</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Knowledge Detail Slide-Over Modal */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 bg-black/45 flex justify-end"
          onClick={() => setSelectedItem(null)}
        >
          <div
            className="bg-white w-full max-w-lg h-full border-l border-[#E2DDD3] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-[#EFECE5] bg-[#FAF9F6]">
              <div className="min-w-0">
                <p className="text-xs text-[#5A6760]">
                  {selectedItem.sourceLabel} ·{' '}
                  {selectedItem.domain === 'fish' ? '水族养鱼' : '花草养护'}
                </p>
                <h3 className="text-base font-semibold text-[#1B2420] mt-1">
                  {selectedItem.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="关闭详情抽屉"
                className="p-1 text-[#5A6760] hover:text-[#1B2420] rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="p-3.5 rounded-lg bg-[#FAF9F5] border border-[#E2DDD3] text-xs space-y-1.5">
                <p className="text-[#5A6760]">
                  出处引用：<span className="text-[#1B2420] font-medium">{selectedItem.citation}</span>
                </p>
                {selectedItem.chunkTokens && (
                  <p className="text-[#5A6760]">
                    分块估算：<span className="font-mono tabular-nums text-[#1B2420]">{selectedItem.chunkTokens} tokens</span>
                  </p>
                )}
                {selectedItem.url && isSafeHttpUrl(selectedItem.url) && (
                  <p>
                    <a
                      href={selectedItem.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[#0F6B73] hover:underline break-all"
                    >
                      <span>打开原始链接</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  </p>
                )}
              </div>

              {selectedItem.imageUrl && (
                <div className="rounded-lg overflow-hidden border border-[#E2DDD3] aspect-[4/3] bg-[#F3F0E8]">
                  <SafeImage
                    src={selectedItem.imageUrl}
                    alt={selectedItem.title}
                    domain={selectedItem.domain}
                    className="w-full h-full object-cover"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-[#1B2420]">向量入库原文内容</p>
                <p className="text-sm text-[#2B3731] leading-relaxed whitespace-pre-wrap">
                  {selectedItem.content}
                </p>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-[#EFECE5] bg-[#FAF9F6] flex items-center justify-between">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-[#1B2420] cursor-pointer">
                <input
                  type="checkbox"
                  checked={selectedItem.enabled}
                  onChange={async () => {
                    try {
                      await onToggleEnabled(selectedItem);
                      setSelectedItem((prev) =>
                        prev ? { ...prev, enabled: !prev.enabled } : null,
                      );
                    } catch (err) {
                      window.alert(err instanceof Error ? err.message : '切换状态失败');
                    }
                  }}
                  className="h-4 w-4 accent-[#1E4D3B]"
                />
                <span>允许 Agent 检索此条目</span>
              </label>
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                className="px-4 py-1.5 text-xs font-medium text-white bg-[#1E4D3B] rounded-lg hover:bg-[#163B2D]"
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
