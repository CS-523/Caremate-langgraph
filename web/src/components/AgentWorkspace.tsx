import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  BookmarkPlus,
  BookOpen,
  Image as ImageIcon,
  Send,
  Square,
  Trash2,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import { GRADIO_EXAMPLES, WORKBENCH_IMAGES } from '../data/seedData';
import { isSafeHttpUrl, streamCareMateChat } from '../services/caremateApi';
import {
  BilibiliSessionCredentials,
  CareDomain,
  CareMateSettings,
  ChatTurn,
  DisplayImageItem,
  KnowledgeRecord,
} from '../types/caremate';
import { FormattedAnswer } from './FormattedAnswer';
import { HelpTooltip } from './HelpTooltip';
import { SafeImage } from './SafeImage';

interface AgentWorkspaceProps {
  settings: CareMateSettings;
  sameOriginFastapi?: boolean;
  kbItems: KnowledgeRecord[];
  biliCreds: BilibiliSessionCredentials;
  onSaveAnswerToKb: (turn: ChatTurn, questionText: string) => Promise<boolean> | boolean;
  onOpenBookUpload: () => void;
  onInspectCitation?: (citation: string) => void;
}

const URL_TOKEN_RE = /(https?:\/\/[^\s)）\]]+)/g;

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function renderCitationContent(text: string): React.ReactNode {
  const parts = text.split(URL_TOKEN_RE);
  return parts.map((part, idx) => {
    if (/^https?:\/\//.test(part) && isSafeHttpUrl(part)) {
      let label = part;
      try {
        label = decodeURIComponent(part);
      } catch {
        label = part;
      }
      return (
        <a
          key={idx}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[#0F6B73] hover:underline break-all"
        >
          {label}
        </a>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const AgentWorkspace: React.FC<AgentWorkspaceProps> = ({
  settings,
  sameOriginFastapi,
  kbItems,
  biliCreds,
  onSaveAnswerToKb,
  onOpenBookUpload,
  onInspectCitation,
}) => {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [domain, setDomain] = useState<CareDomain>('auto');
  const [allowWeb, setAllowWeb] = useState(true);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [liveStatus, setLiveStatus] = useState('就绪 · 支持文字提问或上传病鱼/病花实拍图');
  const [liveCitations, setLiveCitations] = useState<string[]>([]);
  const [activeGallery, setActiveGallery] = useState<DisplayImageItem[]>([]);
  const [lightboxImage, setLightboxImage] = useState<DisplayImageItem | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, isStreaming]);

  const handleImageFile = (file?: File | null) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return;
    if (file.size > 8 * 1024 * 1024) {
      setLiveStatus('图片大小超过 8MB 限制，请压缩后重新上传。');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setImagePreview(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          handleImageFile(file);
          break;
        }
      }
    }
  };

  const handleStop = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setIsStreaming(false);
    setLiveStatus('已手动停止生成。');
  };

  const handleClear = () => {
    handleStop();
    setTurns([]);
    setInput('');
    setImagePreview(null);
    setLiveCitations([]);
    setActiveGallery([]);
    setLiveStatus('对话已清空，处于就绪状态。');
  };

  const submitQuestion = async (
    overrideText?: string,
    overrideDomain?: CareDomain,
    overrideAllowWeb?: boolean,
  ) => {
    const questionText = (overrideText ?? input).trim();
    const targetDomain = overrideDomain ?? domain;
    const targetAllowWeb = overrideAllowWeb ?? allowWeb;

    if (!questionText && !imagePreview) return;
    if (isStreaming) return;

    const nowStr = new Date().toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const userTurn: ChatTurn = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: questionText || '请结合上传图片诊断鱼只/花草状态并给出养护方案。',
      timestamp: nowStr,
      domain: targetDomain,
      allowWeb: targetAllowWeb,
      imagePreview: imagePreview || undefined,
    };

    const assistantId = `a_${Date.now() + 1}`;
    const placeholderAssistant: ChatTurn = {
      id: assistantId,
      role: 'assistant',
      content: '',
      timestamp: nowStr,
      domain: targetDomain,
      allowWeb: targetAllowWeb,
      statusSteps: ['正在启动确定性 RAG 检索流程…'],
      citations: [],
      displayImages: [],
      safetyWarnings: [],
    };

    const historyText = turns
      .slice(-6)
      .map((t) => {
        const prefix = t.role === 'user' ? '用户' : '助手';
        const imgTag = t.role === 'user' && t.imagePreview ? '[附带图片] ' : '';
        return `${prefix}：${imgTag}${t.content.slice(0, 200)}`;
      })
      .join('\n');

    setTurns((prev) => [...prev, userTurn, placeholderAssistant]);
    setInput('');
    const currentImage = imagePreview;
    setImagePreview(null);
    setIsStreaming(true);
    setLiveStatus('正在检索本地书籍与图鉴知识库…');
    setLiveCitations([]);

    const controller = new AbortController();
    abortRef.current = controller;
    const requestStartedAt = performance.now();
    let lastStepAt = requestStartedAt;

    try {
      await streamCareMateChat(
        {
          text: userTurn.content,
          domain: targetDomain,
          allowWeb: targetAllowWeb,
          imageBase64: currentImage || undefined,
          historyText,
          settings,
          sameOriginFastapi,
          kbItems,
          creds: biliCreds,
          signal: controller.signal,
        },
        {
          onStatus: (statusText, citations) => {
            const now = performance.now();
            const stepMs = Math.round(now - lastStepAt);
            lastStepAt = now;
            setLiveStatus(statusText);
            if (citations.length > 0) setLiveCitations(citations);
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? {
                    ...t,
                    statusSteps: [
                      ...(t.statusSteps || []),
                      `${statusText} (+${formatDuration(stepMs)})`,
                    ],
                    citations: citations.length > 0 ? citations : t.citations,
                  }
                  : t,
              ),
            );
          },
          onResult: (result) => {
            const totalMs =
              typeof result.durationMs === 'number'
                ? result.durationMs
                : Math.round(performance.now() - requestStartedAt);
            setLiveCitations(result.citations);
            if (result.displayImages.length > 0) {
              setActiveGallery(result.displayImages);
            }
            const imgSuffix =
              result.displayImages.length > 0
                ? ` · 匹配 ${result.displayImages.length} 张书籍图鉴`
                : '';
            setLiveStatus(`诊断完成 · 耗时 ${formatDuration(totalMs)}${imgSuffix}`);
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? {
                    ...t,
                    content: result.answer,
                    citations: result.citations,
                    displayImages: result.displayImages,
                    safetyWarnings: result.safetyWarnings,
                    routeMode: result.routeMode,
                    topScore: result.topScore,
                    durationMs: totalMs,
                  }
                  : t,
              ),
            );
          },
          onError: (errMsg) => {
            setLiveStatus(`请求异常：${errMsg}`);
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? {
                    ...t,
                    content: `抱歉，处理请求时发生异常：\n\n\`${errMsg}\`\n\n请确认本地 FastAPI 后端已启动，或在「系统配置」中切换为内置预览模式重试。`,
                  }
                  : t,
              ),
            );
          },
        },
      );
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : '网络连接失败';
        setLiveStatus(`请求失败：${msg}`);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                ...t,
                content: `抱歉，无法获取模型响应：\n\n\`${msg}\`\n\n请检查「系统配置」中的后端地址，或关闭 FastAPI 直连以使用内置预览模式。`,
              }
              : t,
          ),
        );
      }
    } finally {
      setIsStreaming(false);
      abortRef.current = null;
    }
  };

  const handleSaveTurn = async (assistantTurn: ChatTurn, idx: number) => {
    const prevUser = turns[idx - 1];
    try {
      const ok = await onSaveAnswerToKb(assistantTurn, prevUser?.content || 'CareMate 诊断记录');
      if (ok !== false) {
        setTurns((prev) =>
          prev.map((t) => (t.id === assistantTurn.id ? { ...t, savedToKb: true } : t)),
        );
        setLiveStatus('已将诊断回答编码写入 Chroma 知识库。');
      }
    } catch (err) {
      setLiveStatus(`归档至知识库失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
      {/* Main Conversation Column */}
      <div className="xl:col-span-8 flex flex-col bg-white border border-[#E2DDD3] rounded-xl overflow-hidden">
        {/* Conversation Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-[#EFECE5] bg-[#FAF9F6]">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-[#1B2420] whitespace-nowrap">
              多模态 Agent 诊断台
            </h2>
            <span className="text-xs text-[#5A6760] truncate hidden sm:inline">
              强命中阈值 <span className="font-mono tabular-nums">{settings.textStrongScore.toFixed(2)}</span> · Top-
              <span className="font-mono tabular-nums">{settings.topK}</span>
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenBookUpload}
              className="px-3 py-1.5 text-xs font-medium text-[#1E4D3B] hover:bg-[#EFECE5] rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              导入新书籍
            </button>
            <button
              type="button"
              onClick={handleClear}
              disabled={turns.length === 0 && !isStreaming}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#5A6760] hover:text-[#1B2420] hover:bg-[#EFECE5] disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>清空对话</span>
            </button>
          </div>
        </div>

        {/* Message Stream Area */}
        <div className="min-h-[460px] max-h-[600px] overflow-y-auto px-5 py-5 space-y-6">
          {turns.length === 0 ? (
            <div className="space-y-6">
              {/* Natural Ecological Dual-Habitat Editorial Banner */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="relative rounded-lg overflow-hidden border border-[#E2DDD3] h-40">
                  <SafeImage
                    src={WORKBENCH_IMAGES.aquascapeHero}
                    alt="自然生态水草缸"
                    domain="fish"
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent flex flex-col justify-end p-4">
                    <p className="text-xs text-white/80">水族养鱼域 · fish</p>
                    <p className="text-sm font-semibold text-white">
                      鱼病诊断、开缸养水、盐度与用药剂量换算
                    </p>
                  </div>
                </div>
                <div className="relative rounded-lg overflow-hidden border border-[#E2DDD3] h-40">
                  <SafeImage
                    src={WORKBENCH_IMAGES.botanicalHero}
                    alt="室内日光花草养护台"
                    domain="flower"
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent flex flex-col justify-end p-4">
                    <p className="text-xs text-white/80">花草养护域 · flower</p>
                    <p className="text-sm font-semibold text-white">
                      黄叶烂根排查、配土换盆、花期修剪与复花指导
                    </p>
                  </div>
                </div>
              </div>

              {/* Zero-State Intro & Gradio-Aligned Example Prompts */}
              <div>
                <div className="flex items-baseline justify-between mb-3">
                  <h3 className="text-sm font-semibold text-[#1B2420]">
                    快速体验示例问题
                  </h3>
                  <span className="text-xs text-[#5A6760]">
                    点击即发 · 与原 Gradio 测试集保持一致
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {GRADIO_EXAMPLES.map((ex) => (
                    <button
                      key={ex.title}
                      type="button"
                      onClick={() => {
                        setDomain(ex.domain);
                        setAllowWeb(ex.allowWeb);
                        submitQuestion(ex.question, ex.domain, ex.allowWeb);
                      }}
                      className="text-left p-3.5 rounded-lg border border-[#E2DDD3] hover:border-[#1E4D3B]/50 hover:bg-[#FAF9F5] transition-colors group"
                    >
                      <p className="text-xs text-[#5A6760] mb-1">{ex.tag}</p>
                      <p className="text-sm font-medium text-[#1B2420] group-hover:text-[#1E4D3B] transition-colors">
                        {ex.question}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            turns.map((turn, idx) => (
              <div
                key={turn.id}
                className={
                  turn.role === 'user'
                    ? 'flex justify-end'
                    : 'flex flex-col items-start'
                }
              >
                {turn.role === 'user' ? (
                  <div className="max-w-[85%] bg-[#EFECE5] border border-[#E2DDD3] rounded-xl px-4 py-3 space-y-2.5">
                    <div className="flex items-center gap-2 text-xs text-[#5A6760]">
                      <span>我的提问</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {turn.domain === 'fish'
                          ? '养鱼'
                          : turn.domain === 'flower'
                            ? '养花'
                            : '自动路由'}
                      </span>
                      {turn.allowWeb && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#0F6B73]">允许联网</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{turn.timestamp}</span>
                    </div>
                    {turn.imagePreview && (
                      <img
                        src={turn.imagePreview}
                        alt="用户上传的病鱼或花草照片"
                        className="max-h-48 rounded-lg border border-[#D8D1C4] object-contain bg-white"
                      />
                    )}
                    <p className="text-sm text-[#1B2420] leading-relaxed whitespace-pre-wrap">
                      {turn.content}
                    </p>
                  </div>
                ) : (
                  <div className="w-full space-y-3">
                    {/* Agent header metadata (zero pill boxes) */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5A6760]">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-[#1E4D3B]">CareMate Agent</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{turn.timestamp}</span>
                        {typeof turn.durationMs === 'number' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums text-[#0F6B73]">
                              耗时 {formatDuration(turn.durationMs)}
                            </span>
                          </>
                        )}
                        {typeof turn.topScore === 'number' && turn.topScore > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              最高相关度{' '}
                              <span className="font-mono tabular-nums text-[#1B2420]">
                                {turn.topScore.toFixed(2)}
                              </span>
                            </span>
                          </>
                        )}
                      </div>
                      {turn.content && (
                        <button
                          type="button"
                          onClick={() => handleSaveTurn(turn, idx)}
                          disabled={turn.savedToKb}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#1E4D3B] hover:underline disabled:text-[#5A6760] disabled:no-underline"
                        >
                          {turn.savedToKb ? (
                            <>
                              <BookmarkCheck className="w-3.5 h-3.5" />
                              <span>已收录至知识库</span>
                            </>
                          ) : (
                            <>
                              <BookmarkPlus className="w-3.5 h-3.5" />
                              <span>收藏为知识条目</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {/* Transparent DeterministicRAGStrategy Execution Steps */}
                    {turn.statusSteps && turn.statusSteps.length > 0 && (
                      <div className="px-3.5 py-2.5 rounded-lg bg-[#FAF9F5] border border-[#EAE5DC] space-y-1">
                        {turn.statusSteps.map((step, sIdx) => (
                          <div
                            key={sIdx}
                            className="flex items-start gap-2 text-xs text-[#5A6760]"
                          >
                            <span className="font-mono tabular-nums text-[#0F6B73] shrink-0">
                              {String(sIdx + 1).padStart(2, '0')}.
                            </span>
                            <span>{step}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Safety Red-line Warnings (from agent_policy.py) */}
                    {turn.safetyWarnings && turn.safetyWarnings.length > 0 && (
                      <div className="p-3.5 rounded-lg bg-[#FDF6F3] border border-[#EBC6BA] space-y-1.5">
                        <div className="flex items-center gap-2 text-xs font-semibold text-[#9F2D19]">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          <span>安全用药与操作红线警示</span>
                        </div>
                        {turn.safetyWarnings.map((w, wIdx) => (
                          <p key={wIdx} className="text-xs text-[#7C2D12] leading-relaxed">
                            {w}
                          </p>
                        ))}
                      </div>
                    )}

                    {/* Main Answer Body or Loading Skeleton */}
                    {turn.content ? (
                      <div className="pt-1">
                        <FormattedAnswer text={turn.content} />
                      </div>
                    ) : (
                      <div className="space-y-2.5 pt-1 animate-pulse">
                        <div className="h-4 bg-[#EFECE5] rounded w-3/4" />
                        <div className="h-4 bg-[#EFECE5] rounded w-full" />
                        <div className="h-4 bg-[#EFECE5] rounded w-5/6" />
                      </div>
                    )}

                    {/* Citations Footer */}
                    {turn.citations && turn.citations.length > 0 && (
                      <div className="pt-3 border-t border-[#EFECE5] space-y-1.5">
                        <p className="text-xs font-medium text-[#5A6760]">
                          直接检索出处（共{' '}
                          <span className="font-mono tabular-nums">{turn.citations.length}</span>{' '}
                          条）
                        </p>
                        <ul className="space-y-1">
                          {turn.citations.map((c, cIdx) => (
                            <li
                              key={cIdx}
                              className="text-xs text-[#435049] flex items-start gap-2"
                            >
                              <BookOpen className="w-3.5 h-3.5 text-[#1E4D3B] mt-0.5 shrink-0" />
                              {!/https?:\/\//.test(c) && onInspectCitation ? (
                                <button
                                  type="button"
                                  onClick={() => onInspectCitation(c)}
                                  title="点击跳转至知识库查看原文/图鉴"
                                  className="text-left text-[#1E4D3B] hover:underline break-all cursor-pointer"
                                >
                                  {c}
                                </button>
                              ) : (
                                <span className="break-all">{renderCitationContent(c)}</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Multimodal Composer Area */}
        <div
          onPaste={handlePaste}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            handleImageFile(e.dataTransfer.files?.[0]);
          }}
          className="border-t border-[#E2DDD3] bg-[#FAF9F6] p-4 space-y-3"
        >
          {imagePreview && (
            <div className="flex items-center gap-3 p-2.5 bg-white border border-[#E2DDD3] rounded-lg">
              <img
                src={imagePreview}
                alt="待发送诊断图片"
                className="w-14 h-14 rounded object-cover border border-[#E2DDD3]"
              />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium text-[#1B2420]">已附带多模态实拍图片</p>
                <p className="text-xs text-[#5A6760] truncate">
                  发送后将联动视觉描述与图鉴跨模态检索
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImagePreview(null)}
                aria-label="移除图片"
                className="p-1.5 text-[#5A6760] hover:text-[#B91C1C] rounded transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2.5">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submitQuestion();
                }
              }}
              rows={2}
              placeholder="描述鱼只或花草症状，支持直接 Ctrl+V 粘贴或拖入照片（Enter 发送，Shift+Enter 换行）…"
              className="flex-1 resize-none rounded-lg border border-[#D8D1C4] bg-white px-3.5 py-2.5 text-sm text-[#1B2420] placeholder:text-[#86918B] focus:outline-none focus:border-[#1E4D3B]"
            />
            <div className="flex sm:flex-col gap-2 shrink-0">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  handleImageFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1B2420] bg-white border border-[#D8D1C4] hover:bg-[#EFECE5] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>上传图片</span>
              </button>
              {isStreaming ? (
                <button
                  type="button"
                  onClick={handleStop}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#B91C1C] hover:bg-[#991B1B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>停止生成</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => submitQuestion()}
                  disabled={!input.trim() && !imagePreview}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>开始诊断</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Right Context & Controls Rail (Upgraded Gradio Right Column) */}
      <div className="xl:col-span-4 space-y-4">
        {/* Domain & Web Search Controls */}
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-4 space-y-4">
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-[#1B2420]">检索领域限定</span>
              <HelpTooltip
                title="检索领域限定（domain）"
                description="控制向量库 text_chunks / images 检索及意图路由的范围。选择「自动」时由系统自动判定养鱼或养花；上传图片诊断时手动指定领域可显著减少跨领域误召回。"
                recommended="自动（纯文字） / 指定领域（传图时）"
                align="right"
              />
            </div>
            <div className="grid grid-cols-3 gap-1 p-1 bg-[#EFECE5] rounded-lg">
              {(
                [
                  { id: 'auto', label: '自动路由' },
                  { id: 'fish', label: '水族养鱼' },
                  { id: 'flower', label: '花草养护' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDomain(opt.id)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${domain === opt.id
                    ? 'bg-white text-[#1B2420] shadow-xs'
                    : 'text-[#5A6760] hover:text-[#1B2420]'
                    }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-[#EFECE5] flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="allow-web-toggle"
                  className="text-xs font-semibold text-[#1B2420] cursor-pointer"
                >
                  允许联网补充搜索
                </label>
                <HelpTooltip
                  title="允许联网补充搜索（allow_web）"
                  description="对应 DeterministicRAGStrategy 中的联网开关。当本地书籍库最高余弦相似度低于强命中阈值（默认 0.75）时，开启此项会自动联网检索 B站视频与贴吧/专业站点以补全答案。"
                  recommended="疑难/冷门问题开启，常规问题关闭以提速"
                  impact="开启后会增加 2–5 秒联网抓取耗时，但能获得实时 B站与贴吧溯源链接。"
                  align="right"
                />
              </div>
              <p className="text-xs text-[#5A6760] leading-relaxed">
                书籍覆盖不足时自动检索 B站与贴吧实战帖
              </p>
            </div>
            <input
              id="allow-web-toggle"
              type="checkbox"
              checked={allowWeb}
              onChange={(e) => setAllowWeb(e.target.checked)}
              className="mt-1 h-4 w-4 accent-[#0F6B73] rounded cursor-pointer shrink-0"
            />
          </div>

          <div className="pt-3 border-t border-[#EFECE5] space-y-1">
            <span className="text-xs font-semibold text-[#1B2420]">当前执行状态</span>
            <p className="text-xs text-[#435049] leading-relaxed">{liveStatus}</p>
          </div>
        </div>

        {/* Live Citations Summary */}
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#1B2420]">本次检索溯源</span>
            <span className="text-xs font-mono tabular-nums text-[#5A6760]">
              {liveCitations.length} 条
            </span>
          </div>
          {liveCitations.length === 0 ? (
            <p className="text-xs text-[#5A6760] leading-relaxed">
              发送问题后，这里会实时列出本次命中的《书名》·章节·页码、视频时间戳或联网帖子来源。
            </p>
          ) : (
            <ul className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              {liveCitations.map((item, idx) => (
                <li
                  key={idx}
                  className="text-xs text-[#34403A] pb-1.5 border-b border-[#F3F0E8] last:border-b-0 break-all"
                >
                  {!/https?:\/\//.test(item) && onInspectCitation ? (
                    <button
                      type="button"
                      onClick={() => onInspectCitation(item)}
                      title="点击跳转至知识库查看原文/图鉴"
                      className="text-left text-[#1E4D3B] hover:underline break-all cursor-pointer"
                    >
                      {item}
                    </button>
                  ) : (
                    renderCitationContent(item)
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Matched Book Illustrations Atlas Gallery (display_images) */}
        <div className="bg-white border border-[#E2DDD3] rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5 text-[#1E4D3B]" />
              <span className="text-xs font-semibold text-[#1B2420]">相关书籍图鉴</span>
            </div>
            <span className="text-xs font-mono tabular-nums text-[#5A6760]">
              {activeGallery.length} 张
            </span>
          </div>
          {activeGallery.length === 0 ? (
            <p className="text-xs text-[#5A6760] leading-relaxed">
              当书籍知识库命中鱼病症状图或植物图鉴时，关联图版将自动呈现在此方便对照核验。
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2.5">
              {activeGallery.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  onClick={() => setLightboxImage(img)}
                  className="group text-left rounded-lg overflow-hidden border border-[#E2DDD3] hover:border-[#1E4D3B]/50 transition-colors"
                >
                  <div className="relative aspect-[4/3] overflow-hidden bg-[#F3F0E8]">
                    <SafeImage
                      src={img.url}
                      alt={img.caption}
                      domain={img.domain}
                      className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                    />
                    <span className="absolute right-1.5 bottom-1.5 p-1 rounded bg-black/55 text-white opacity-0 group-hover:opacity-100 transition-opacity">
                      <ZoomIn className="w-3 h-3" />
                    </span>
                  </div>
                  <div className="p-2 bg-white">
                    <p className="text-[11px] font-medium text-[#1B2420] line-clamp-1">
                      {img.caption}
                    </p>
                    <p className="text-[10.5px] text-[#5A6760] line-clamp-1 mt-0.5">
                      {img.source}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Atlas Lightbox Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="bg-white rounded-xl max-w-2xl w-full overflow-hidden border border-[#E2DDD3]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-[#EFECE5]">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#1B2420] truncate">
                  {lightboxImage.caption}
                </p>
                <p className="text-xs text-[#5A6760] truncate">{lightboxImage.source}</p>
              </div>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                aria-label="关闭大图预览"
                className="p-1.5 text-[#5A6760] hover:text-[#1B2420] rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-[#FAF9F5] p-4 flex items-center justify-center max-h-[70vh]">
              <SafeImage
                src={lightboxImage.url}
                alt={lightboxImage.caption}
                domain={lightboxImage.domain}
                className="max-h-[60vh] w-auto object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
