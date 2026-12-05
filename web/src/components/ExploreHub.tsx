import React, { useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  ExternalLink,
  Film,
  KeyRound,
  Loader2,
  MessageSquareText,
  Play,
  Plus,
  Search,
} from 'lucide-react';
import {
  fetchBilibiliVideoDetails,
  hasBiliCredentials,
  ingestBilibiliToFastapi,
  isSafeHttpUrl,
  searchBilibili,
  searchTieba,
} from '../services/caremateApi';
import {
  BilibiliSessionCredentials,
  CareDomain,
  CareMateSettings,
  ExternalMediaCard,
  KnowledgeRecord,
  VideoSubtitleSegment,
} from '../types/caremate';
import { HelpTooltip } from './HelpTooltip';
import { SafeImage } from './SafeImage';

interface ExploreHubProps {
  settings: CareMateSettings;
  sameOriginFastapi?: boolean;
  biliCreds: BilibiliSessionCredentials;
  kbItems: KnowledgeRecord[];
  onOpenBiliCreds: () => void;
  onIngestCardToKb: (
    card: ExternalMediaCard,
    segments?: VideoSubtitleSegment[],
  ) => void;
}

const HOT_QUERIES: Array<{ label: string; domain: CareDomain }> = [
  { label: '七彩神仙鱼发黑缩鳍', domain: 'fish' },
  { label: '新手开缸养水硝化细菌', domain: 'fish' },
  { label: '金鱼白点病升温下盐', domain: 'fish' },
  { label: '绿萝黄叶烂根急救', domain: 'flower' },
  { label: '蝴蝶兰花后修剪水苔换盆', domain: 'flower' },
  { label: '龟背竹配土叶斑防治', domain: 'flower' },
];

export const ExploreHub: React.FC<ExploreHubProps> = ({
  settings,
  sameOriginFastapi,
  biliCreds,
  kbItems,
  onOpenBiliCreds,
  onIngestCardToKb,
}) => {
  const [keyword, setKeyword] = useState('');
  const [platform, setPlatform] = useState<'all' | 'bilibili' | 'tieba' | 'forum'>('all');
  const [domain, setDomain] = useState<CareDomain>('auto');
  const [biliOrder, setBiliOrder] = useState<'totalrank' | 'click' | 'pubdate'>('totalrank');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [channelNote, setChannelNote] = useState('');
  const [results, setResults] = useState<ExternalMediaCard[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  // Direct BV inspector state
  const [directBvid, setDirectBvid] = useState('');
  const [directLoading, setDirectLoading] = useState(false);

  // Expanded CC subtitle previews per card id
  const [expandedSubtitles, setExpandedSubtitles] = useState<
    Record<
      string,
      {
        loading: boolean;
        statusText?: string;
        segments?: VideoSubtitleSegment[];
        error?: string;
      }
    >
  >({});
  const [ingestingIds, setIngestingIds] = useState<Record<string, boolean>>({});
  const [toastMsg, setToastMsg] = useState('');

  const showToast = (msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg(''), 3600);
  };

  const isCardIngested = (card: ExternalMediaCard): boolean => {
    return kbItems.some(
      (k) =>
        (card.bvid && k.bvid === card.bvid) ||
        (card.url && k.url === card.url),
    );
  };

  const runSearch = async (
    overrideKeyword?: string,
    overrideDomain?: CareDomain,
  ) => {
    const q = (overrideKeyword ?? keyword).trim();
    const dom = overrideDomain ?? domain;
    if (!q) return;

    setLoading(true);
    setErrorMsg('');
    setChannelNote('');
    setHasSearched(true);

    try {
      const promises: Array<Promise<ExternalMediaCard[]>> = [];
      let note = '';

      if (platform === 'all' || platform === 'bilibili') {
        promises.push(
          searchBilibili(q, biliOrder, dom, biliCreds, settings, sameOriginFastapi).then((res) => {
            if (res.note) note = res.note;
            return res.items;
          }),
        );
      }

      if (platform === 'all' || platform === 'tieba' || platform === 'forum') {
        const tiebaPlat =
          platform === 'tieba' ? 'tieba' : platform === 'forum' ? 'forum' : 'all';
        promises.push(searchTieba(q, tiebaPlat, dom, settings, sameOriginFastapi).then((res) => res.items));
      }

      const settled = await Promise.all(promises);
      const merged = settled.flat();
      setResults(merged);
      if (note) setChannelNote(note);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '检索失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  const handleDirectBvidLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanBv = directBvid.trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(cleanBv)) {
      setErrorMsg('请输入有效的 12 位 B站 BV 号（例如 BV1xx411c7mD）。');
      return;
    }
    setDirectLoading(true);
    setErrorMsg('');
    try {
      const info = await fetchBilibiliVideoDetails(
        cleanBv,
        settings.enableVideoWindowSec,
        biliCreds,
        settings,
        sameOriginFastapi,
      );
      const card: ExternalMediaCard = {
        id: `bili_${info.bvid}`,
        platform: 'bilibili',
        platformLabel: 'B站视频',
        title: info.title,
        url: info.url,
        author: info.uploader,
        snippet: info.desc || '通过 BV 号直接解析的视频详情。',
        domain: domain === 'flower' ? 'flower' : 'fish',
        bvid: info.bvid,
        duration: info.durationLabel,
        playCount: info.playCount,
        subtitles: info.segments,
      };
      setResults((prev) => [card, ...prev.filter((p) => p.bvid !== card.bvid)]);
      setHasSearched(true);
      setExpandedSubtitles((prev) => ({
        ...prev,
        [card.id]: {
          loading: false,
          statusText: info.subtitleStatus,
          segments: info.segments,
        },
      }));
      setDirectBvid('');
      showToast(`已解析 ${info.bvid}（${info.segments.length} 个时间窗分段）`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'BV 号解析失败');
    } finally {
      setDirectLoading(false);
    }
  };

  const toggleSubtitlePreview = async (card: ExternalMediaCard) => {
    if (!card.bvid) return;
    if (expandedSubtitles[card.id]) {
      setExpandedSubtitles((prev) => {
        const copy = { ...prev };
        delete copy[card.id];
        return copy;
      });
      return;
    }
    setExpandedSubtitles((prev) => ({
      ...prev,
      [card.id]: { loading: true },
    }));
    try {
      const info = await fetchBilibiliVideoDetails(
        card.bvid,
        settings.enableVideoWindowSec,
        biliCreds,
        settings,
        sameOriginFastapi,
      );
      setExpandedSubtitles((prev) => ({
        ...prev,
        [card.id]: {
          loading: false,
          statusText: info.subtitleStatus,
          segments: info.segments,
        },
      }));
    } catch (err) {
      setExpandedSubtitles((prev) => ({
        ...prev,
        [card.id]: {
          loading: false,
          error: err instanceof Error ? err.message : '拉取字幕失败',
        },
      }));
    }
  };

  const handleIngest = async (card: ExternalMediaCard) => {
    setIngestingIds((prev) => ({ ...prev, [card.id]: true }));
    try {
      let segments = expandedSubtitles[card.id]?.segments;
      if (card.platform === 'bilibili' && card.bvid && !segments) {
        try {
          const info = await fetchBilibiliVideoDetails(
            card.bvid,
            settings.enableVideoWindowSec,
            biliCreds,
          );
          segments = info.segments;
        } catch {
          // fallback to card snippet
        }
      }
      if (card.platform === 'bilibili' && card.bvid && (settings.useFastapiBackend || sameOriginFastapi)) {
        try {
          await ingestBilibiliToFastapi(
            settings,
            card.bvid,
            card.domain,
            biliCreds,
            sameOriginFastapi,
          );
        } catch {
          // still save to local workspace KB
        }
      }
      onIngestCardToKb(card, segments);
      showToast(`已收录「${card.title.slice(0, 22)}…」至 CareMate 知识库`);
    } finally {
      setIngestingIds((prev) => ({ ...prev, [card.id]: false }));
    }
  };

  const credsConfigured = hasBiliCredentials(biliCreds);

  return (
    <div className="space-y-5">
      {/* Search Header Card */}
      <div className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1B2420]">
              B站视频与百度贴吧实时检索中心
            </h2>
            <p className="text-xs text-[#5A6760] mt-1">
              实时检索 B站养鱼/养花教学视频、百度贴吧与南美水族/爱养花讨论帖，支持直接拉取 CC 字幕分段并一键灌入 RAG 知识库。
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenBiliCreds}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#D8D1C4] bg-[#FAF9F6] hover:bg-[#EFECE5] text-[#1B2420] transition-colors whitespace-nowrap shrink-0"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#0F6B73]" />
            <span>
              {credsConfigured
                ? `B站凭据已配置${biliCreds.accountLabel ? `（${biliCreds.accountLabel}）` : ''}`
                : '配置可选 B站凭据'}
            </span>
          </button>
        </div>

        {/* Main Search Input Row */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runSearch();
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#5A6760] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="输入关键词实时搜索 B站视频、百度贴吧或专业论坛（如：七彩神仙鱼发黑、蝴蝶兰换水苔）…"
              className="w-full rounded-lg border border-[#D8D1C4] bg-white pl-10 pr-4 py-2.5 text-sm text-[#1B2420] placeholder:text-[#86918B] focus:outline-none focus:border-[#0F6B73]"
            />
          </div>
          <button
            type="submit"
            disabled={loading || !keyword.trim()}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-[#0F6B73] hover:bg-[#0B555C] disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            <span>实时检索</span>
          </button>
        </form>

        {/* Filters + Direct BV Parser */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-3">
            {/* Platform Filter */}
            <div className="flex items-center gap-1 p-1 bg-[#EFECE5] rounded-lg">
              {(
                [
                  { id: 'all', label: '全部平台' },
                  { id: 'bilibili', label: 'B站视频' },
                  { id: 'tieba', label: '百度贴吧' },
                  { id: 'forum', label: '专业论坛' },
                ] as const
              ).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPlatform(p.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    platform === p.id
                      ? 'bg-white text-[#1B2420] shadow-xs'
                      : 'text-[#5A6760] hover:text-[#1B2420]'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {/* Domain Filter */}
            <div className="flex items-center gap-1 p-1 bg-[#EFECE5] rounded-lg">
              {(
                [
                  { id: 'auto', label: '双栖' },
                  { id: 'fish', label: '养鱼' },
                  { id: 'flower', label: '养花' },
                ] as const
              ).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDomain(d.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    domain === d.id
                      ? 'bg-white text-[#1B2420] shadow-xs'
                      : 'text-[#5A6760] hover:text-[#1B2420]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            {/* Bilibili Sort */}
            <div className="flex items-center gap-1.5">
              <select
                value={biliOrder}
                onChange={(e) =>
                  setBiliOrder(e.target.value as 'totalrank' | 'click' | 'pubdate')
                }
                aria-label="B站排序方式"
                className="rounded-lg border border-[#D8D1C4] bg-white px-2.5 py-1.5 text-xs text-[#1B2420] focus:outline-none focus:border-[#0F6B73]"
              >
                <option value="totalrank">B站综合排序</option>
                <option value="click">B站最多播放</option>
                <option value="pubdate">B站最新发布</option>
              </select>
              <HelpTooltip
                title="B站检索排序（order）"
                description="控制调用 B站搜索接口时的排序策略：综合排序兼顾相关性与热度，最多播放适合找经典高赞教程，最新发布适合查近期新经验。"
                recommended="综合排序"
              />
            </div>
          </div>

          {/* Direct BV Lookup */}
          <form onSubmit={handleDirectBvidLookup} className="flex items-center gap-1.5">
            <input
              type="text"
              value={directBvid}
              onChange={(e) => setDirectBvid(e.target.value)}
              placeholder="直输 BV 号解析字幕…"
              className="w-40 rounded-lg border border-[#D8D1C4] bg-[#FAF9F6] px-2.5 py-1.5 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#0F6B73]"
            />
            <button
              type="submit"
              disabled={directLoading || !directBvid.trim()}
              className="px-2.5 py-1.5 text-xs font-medium text-[#1E4D3B] border border-[#D8D1C4] bg-white hover:bg-[#EFECE5] disabled:opacity-45 rounded-lg whitespace-nowrap"
            >
              {directLoading ? '解析中…' : '解析 BV'}
            </button>
            <HelpTooltip
              title="直接按 BV 号解析（process_videos 同源）"
              description="如果您已经知道某个 B站教学视频的 BV 号（如 BV1xx411c7mD），可直接输入拉取视频详情与 CC 字幕，按 60 秒时间窗分段后一键灌入 Chroma video_segments 集合。"
              align="right"
            />
          </form>
        </div>

        {/* Hot Topic Suggestions */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-2 border-t border-[#EFECE5] text-xs">
          <span className="text-[#5A6760] shrink-0">常用检索词：</span>
          {HOT_QUERIES.map((hq) => (
            <button
              key={hq.label}
              type="button"
              onClick={() => {
                setKeyword(hq.label);
                setDomain(hq.domain);
                runSearch(hq.label, hq.domain);
              }}
              className="text-[#1E4D3B] hover:text-[#0F6B73] hover:underline underline-offset-2 transition-colors whitespace-nowrap"
            >
              {hq.label}
            </button>
          ))}
        </div>
      </div>

      {/* Feedback Banners */}
      {toastMsg && (
        <div className="px-4 py-2.5 rounded-lg bg-[#EEF6F1] border border-[#BFD9C9] text-xs font-medium text-[#164A32] flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {channelNote && (
        <div className="px-4 py-3 rounded-lg bg-[#FAF6EC] border border-[#E3D5B5] text-xs text-[#6B4E16] flex flex-wrap items-center justify-between gap-2">
          <span>{channelNote}</span>
          <button
            type="button"
            onClick={onOpenBiliCreds}
            className="font-medium text-[#0F6B73] underline underline-offset-2 whitespace-nowrap"
          >
            前往配置 B站 Cookie
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-3 rounded-lg bg-[#FDF4F2] border border-[#EBC4BA] text-xs text-[#9F2D19]">
          {errorMsg}
        </div>
      )}

      {/* Results Area */}
      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="bg-white border border-[#E2DDD3] rounded-xl p-4 space-y-3 animate-pulse"
            >
              <div className="h-3.5 bg-[#EFECE5] rounded w-1/3" />
              <div className="h-4 bg-[#EFECE5] rounded w-5/6" />
              <div className="h-3 bg-[#EFECE5] rounded w-full" />
              <div className="h-3 bg-[#EFECE5] rounded w-2/3" />
            </div>
          ))}
        </div>
      ) : !hasSearched ? (
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-10 text-center space-y-3">
          <div className="inline-flex items-center justify-center w-11 h-11 rounded-full bg-[#EFECE5] text-[#0F6B73]">
            <Film className="w-5 h-5" />
          </div>
          <h3 className="text-sm font-semibold text-[#1B2420]">
            实时检索 B站视频与贴吧实战经验
          </h3>
          <p className="text-xs text-[#5A6760] max-w-md mx-auto leading-relaxed">
            输入任意养鱼或花草关键词，或点击上方常用检索词，系统将通过合规服务端代理检索真实 B站视频、百度贴吧帖子及专业水族/园艺论坛，展示直达卡片并支持一键收录进 RAG 知识库。
          </p>
        </div>
      ) : results.length === 0 ? (
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-[#1B2420]">未检索到匹配的实时结果</p>
          <p className="text-xs text-[#5A6760] max-w-md mx-auto leading-relaxed">
            当前云端节点可能受到临时限流。您可以尝试简化关键词、配置可选 B站 Cookie，或直接前往目标站点搜索后复制 BV 号到右上角解析。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <a
              href={`https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#0F6B73] rounded-lg hover:bg-[#0B555C]"
            >
              <span>直达 B站搜索页</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
            <a
              href={`https://tieba.baidu.com/f/search/res?qw=${encodeURIComponent(keyword)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1B2420] border border-[#D8D1C4] rounded-lg hover:bg-[#EFECE5]"
            >
              <span>直达百度贴吧搜索</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between text-xs text-[#5A6760] px-1">
            <span>
              共检索到{' '}
              <span className="font-mono tabular-nums font-semibold text-[#1B2420]">
                {results.length}
              </span>{' '}
              条直达结果
            </span>
            <span>点击「收录至知识库」后可立即参与 Agent 诊断检索</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {results.map((card) => {
              const ingested = isCardIngested(card);
              const subState = expandedSubtitles[card.id];
              const safeUrl = isSafeHttpUrl(card.url) ? card.url : '#';

              return (
                <article
                  key={card.id}
                  className="bg-white border border-[#E2DDD3] rounded-xl p-4 flex flex-col justify-between gap-3 hover:border-[#C5BEB0] transition-colors"
                >
                  <div className="space-y-2.5">
                    {/* Unboxed clean metadata row (Zero-Pill Discipline) */}
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#5A6760]">
                      <span
                        className={`font-semibold ${
                          card.platform === 'bilibili'
                            ? 'text-[#0F6B73]'
                            : 'text-[#1E4D3B]'
                        }`}
                      >
                        {card.platformLabel}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{card.domain === 'flower' ? '养花' : '养鱼'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate max-w-[140px]">{card.author}</span>
                      {card.duration && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{card.duration}</span>
                        </>
                      )}
                      {card.playCount && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{card.playCount}</span>
                        </>
                      )}
                    </div>

                    <div className="flex gap-3 items-start">
                      {card.pic && (
                        <div className="w-28 aspect-[16/10] rounded-lg overflow-hidden border border-[#EFECE5] shrink-0 bg-[#F3F0E8]">
                          <SafeImage
                            src={card.pic}
                            alt={card.title}
                            domain={card.domain}
                            className="w-full h-full object-cover"
                          />
                        </div>
                      )}
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-sm font-semibold text-[#1B2420] hover:text-[#0F6B73] transition-colors line-clamp-2 leading-snug block"
                        >
                          {card.title}
                        </a>
                        {card.bvid && (
                          <p className="text-[11px] font-mono tabular-nums text-[#5A6760]">
                            {card.bvid}
                            {card.pubDate ? ` · ${card.pubDate}` : ''}
                          </p>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-[#435049] leading-relaxed line-clamp-3">
                      {card.snippet}
                    </p>

                    {/* Expandable CC Subtitle Segments */}
                    {subState && (
                      <div className="pt-2.5 border-t border-[#EFECE5] space-y-2">
                        {subState.loading ? (
                          <div className="flex items-center gap-2 text-xs text-[#5A6760]">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>正在拉取视频详情与 CC 字幕时间窗分段…</span>
                          </div>
                        ) : subState.error ? (
                          <p className="text-xs text-[#9F2D19]">{subState.error}</p>
                        ) : (
                          <div className="space-y-2">
                            {subState.statusText && (
                              <p className="text-[11.5px] text-[#5A6760] leading-relaxed">
                                {subState.statusText}
                              </p>
                            )}
                            {subState.segments && subState.segments.length > 0 && (
                              <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                                {subState.segments.map((seg) => (
                                  <div
                                    key={seg.segmentId}
                                    className="p-2 rounded bg-[#FAF9F5] border border-[#EAE5DC] text-xs space-y-1"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[11px] text-[#0F6B73]">
                                        <Clock className="w-3 h-3" />
                                        {seg.timestamp}
                                      </span>
                                      {isSafeHttpUrl(seg.deepUrl) && (
                                        <a
                                          href={seg.deepUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="text-[11px] text-[#1E4D3B] hover:underline inline-flex items-center gap-0.5"
                                        >
                                          <span>空降该段</span>
                                          <ExternalLink className="w-2.5 h-2.5" />
                                        </a>
                                      )}
                                    </div>
                                    <p className="text-[#3C4842] leading-relaxed line-clamp-3">
                                      {seg.text}
                                    </p>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Card Actions Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[#EFECE5]">
                    <div className="flex items-center gap-3">
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#0F6B73] hover:text-[#0B555C] whitespace-nowrap"
                      >
                        {card.platform === 'bilibili' ? (
                          <Play className="w-3.5 h-3.5" />
                        ) : (
                          <MessageSquareText className="w-3.5 h-3.5" />
                        )}
                        <span>{card.platform === 'bilibili' ? '直达 B站观看' : '直达原帖'}</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>

                      {card.platform === 'bilibili' && card.bvid && (
                        <button
                          type="button"
                          onClick={() => toggleSubtitlePreview(card)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#5A6760] hover:text-[#1B2420] whitespace-nowrap"
                        >
                          <span>CC 字幕分段</span>
                          {subState ? (
                            <ChevronUp className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronDown className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={ingested || ingestingIds[card.id]}
                      onClick={() => handleIngest(card)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                        ingested
                          ? 'bg-[#EEF6F1] text-[#164A32] cursor-default'
                          : 'bg-[#1E4D3B] text-white hover:bg-[#163B2D] disabled:opacity-50'
                      }`}
                    >
                      {ingestingIds[card.id] ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : ingested ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {ingested
                          ? '已入库'
                          : card.platform === 'bilibili'
                            ? '灌入视频库'
                            : '收录至知识库'}
                      </span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
