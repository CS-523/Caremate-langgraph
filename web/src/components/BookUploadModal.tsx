import React, { useRef, useState } from 'react';
import { BookPlus, FileText, Film, Loader2, Upload, X } from 'lucide-react';
import {
  createFastapiKbNote,
  fetchBilibiliVideoDetails,
  ingestBilibiliToFastapi,
  uploadBookToFastapi,
} from '../services/caremateApi';
import {
  BilibiliSessionCredentials,
  CareMateSettings,
  IngestJob,
  KnowledgeRecord,
  StrictDomain,
} from '../types/caremate';
import { HelpTooltip } from './HelpTooltip';

interface BookUploadModalProps {
  open: boolean;
  settings: CareMateSettings;
  sameOriginFastapi?: boolean;
  biliCreds: BilibiliSessionCredentials;
  onClose: () => void;
  onIngested: (records: KnowledgeRecord[], job: IngestJob) => void;
}

function splitIntoChunks(rawText: string, maxChars: number): string[] {
  const cleaned = rawText.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  const paragraphs = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = '';
  for (const para of paragraphs) {
    if ((buf + '\n\n' + para).length > maxChars && buf.length > 0) {
      chunks.push(buf.trim());
      buf = para;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks.slice(0, 30);
}

export const BookUploadModal: React.FC<BookUploadModalProps> = ({
  open,
  settings,
  sameOriginFastapi,
  biliCreds,
  onClose,
  onIngested,
}) => {
  const [tab, setTab] = useState<'file' | 'paste' | 'bvid'>('file');
  const [domain, setDomain] = useState<StrictDomain>('fish');
  const [bookTitle, setBookTitle] = useState('');
  const [chapterLabel, setChapterLabel] = useState('');
  const [chunkTokens, setChunkTokens] = useState<number>(settings.defaultChunkTokens);
  const [useOcr, setUseOcr] = useState<boolean>(settings.enableMineruOcr);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pasteContent, setPasteContent] = useState('');
  const [bvidInput, setBvidInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const resetAndClose = () => {
    setErrorMsg('');
    setSelectedFile(null);
    setBookTitle('');
    setChapterLabel('');
    setPasteContent('');
    setBvidInput('');
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSubmitting(true);
    const today = new Date().toISOString().slice(0, 10);

    try {
      if (tab === 'file') {
        if (!selectedFile) {
          setErrorMsg('请先选择需要导入的书籍或字幕文件（PDF / EPUB / TXT / MD / SRT）。');
          setSubmitting(false);
          return;
        }
        const ext = selectedFile.name.split('.').pop()?.toLowerCase() || 'txt';
        const kind =
          ext === 'pdf' || ext === 'epub' || ext === 'md' || ext === 'srt' ? ext : 'txt';
        const displayBookName =
          bookTitle.trim() || selectedFile.name.replace(/\.[^.]+$/, '');

        const isFastapi = Boolean(settings.useFastapiBackend || sameOriginFastapi);
        if (isFastapi) {
          const resp = await uploadBookToFastapi(
            settings,
            selectedFile,
            domain,
            chunkTokens,
            useOcr,
            sameOriginFastapi,
          );
          const job: IngestJob = resp.job || {
            id: `job_${Date.now()}`,
            name: selectedFile.name,
            kind,
            domain,
            chunkSize: chunkTokens,
            useOcr,
            status: resp.status || 'completed',
            chunksCreated: resp.chunksCreated ?? (resp.items?.length || 0),
            message: resp.message || '已提交至 FastAPI 后端处理。',
            createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          };
          onIngested(resp.items || [], job);
          resetAndClose();
          return;
        }

        const records: KnowledgeRecord[] = [];
        if (kind === 'txt' || kind === 'md' || kind === 'srt') {
          const text = await selectedFile.text();
          const chunks = splitIntoChunks(text, Math.max(200, chunkTokens * 2));
          if (chunks.length === 0) {
            setErrorMsg('文件内容为空，请检查后重新上传。');
            setSubmitting(false);
            return;
          }
          chunks.forEach((chunk, idx) => {
            records.push({
              id: `custom_${Date.now()}_${idx}`,
              collection: kind === 'srt' ? 'video_segments' : 'text_chunks',
              domain,
              title: `${displayBookName}${chunks.length > 1 ? `（第 ${idx + 1} 段）` : ''}`,
              sourceLabel:
                kind === 'srt'
                  ? '本地 SRT 字幕 · 导入'
                  : '上传书籍文档 · Chroma text_chunks',
              citation: `《${displayBookName}》· ${chapterLabel.trim() || `第 ${idx + 1} 分块`}`,
              chapter: chapterLabel.trim() || `分段 ${idx + 1}`,
              page: idx + 1,
              chunkTokens: Math.min(chunkTokens, Math.max(80, Math.round(chunk.length / 1.8))),
              content: chunk,
              enabled: true,
              createdAt: today,
              isCustom: true,
            });
          });
        } else {
          // PDF or EPUB binary metadata entry (preview mode)
          const sizeKb = Math.max(1, Math.round(selectedFile.size / 1024));
          records.push({
            id: `custom_book_${Date.now()}`,
            collection: 'text_chunks',
            domain,
            title: `${displayBookName}（${kind.toUpperCase()} 书籍已登记）`,
            sourceLabel: `上传书籍 (${kind.toUpperCase()}) · ${useOcr ? 'MinerU OCR' : 'PyMuPDF 解析'}`,
            citation: `《${displayBookName}》· ${chapterLabel.trim() || '全书索引'} · ${sizeKb} KB`,
            chapter: chapterLabel.trim() || '待向量化书目',
            chunkTokens,
            content:
              `已登记电子书《${displayBookName}》（格式：${kind.toUpperCase()}，大小：${sizeKb} KB，分块上限：${chunkTokens} token，扫描版 OCR：${
                useOcr ? '开启' : '关闭'
              }）。连接本地 FastAPI 后端后将自动调用 script/process_books.py 与 build_vector_store.py 完成逐页拆书与图文 bbox 关联灌库。`,
            enabled: true,
            createdAt: today,
            isCustom: true,
          });
        }

        const job: IngestJob = {
          id: `job_${Date.now()}`,
          name: selectedFile.name,
          kind,
          domain,
          chunkSize: chunkTokens,
          useOcr,
          status: 'completed',
          chunksCreated: records.length,
          message: `已完成本地解析并生成 ${records.length} 条预览知识分块。`,
          createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        };
        onIngested(records, job);
        resetAndClose();
        return;
      }

      if (tab === 'paste') {
        if (!pasteContent.trim()) {
          setErrorMsg('请粘贴需要加入知识库的书籍摘录或养护笔记。');
          setSubmitting(false);
          return;
        }
        const displayBookName = bookTitle.trim() || '自定义养护书籍摘录';
        const isFastapi = Boolean(settings.useFastapiBackend || sameOriginFastapi);
        if (isFastapi) {
          const resp = await createFastapiKbNote(
            settings,
            {
              title: displayBookName,
              content: pasteContent,
              domain,
              collection: 'text_chunks',
              chapter: chapterLabel.trim() || '手动摘录',
              source_label: '手动录入书籍/笔记',
              chunk_tokens: chunkTokens,
            },
            sameOriginFastapi,
          );
          const job: IngestJob = {
            id: `job_${Date.now()}`,
            name: displayBookName,
            kind: 'md',
            domain,
            chunkSize: chunkTokens,
            useOcr: false,
            status: 'completed',
            chunksCreated: resp.chunksCreated,
            message: resp.message || `已真实编码写入 Chroma（${resp.chunksCreated} 条）。`,
            createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          };
          onIngested(resp.items || [], job);
          resetAndClose();
          return;
        }

        const chunks = splitIntoChunks(pasteContent, Math.max(200, chunkTokens * 2));
        const records: KnowledgeRecord[] = chunks.map((chunk, idx) => ({
          id: `paste_${Date.now()}_${idx}`,
          collection: 'text_chunks',
          domain,
          title: `${displayBookName}${chunks.length > 1 ? `（第 ${idx + 1} 段）` : ''}`,
          sourceLabel: '手动录入书籍/笔记 · 预览',
          citation: `《${displayBookName}》· ${chapterLabel.trim() || `摘录 ${idx + 1}`}`,
          chapter: chapterLabel.trim() || '手动摘录',
          page: idx + 1,
          chunkTokens: Math.min(chunkTokens, Math.max(60, Math.round(chunk.length / 1.8))),
          content: chunk,
          enabled: true,
          createdAt: today,
          isCustom: true,
        }));
        const job: IngestJob = {
          id: `job_${Date.now()}`,
          name: displayBookName,
          kind: 'md',
          domain,
          chunkSize: chunkTokens,
          useOcr: false,
          status: 'completed',
          chunksCreated: records.length,
          message: `已按 ≤${chunkTokens} token 切分为 ${records.length} 条文本块并加入预览索引。`,
          createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        };
        onIngested(records, job);
        resetAndClose();
        return;
      }

      // Bilibili BV direct ingest
      const cleanBv = bvidInput.trim();
      if (!/^BV[0-9A-Za-z]{10}$/.test(cleanBv)) {
        setErrorMsg('请输入合法的 12 位 B站 BV 号（例如 BV1xx411c7mD）。');
        setSubmitting(false);
        return;
      }

      const info = await fetchBilibiliVideoDetails(
        cleanBv,
        settings.enableVideoWindowSec,
        biliCreds,
        settings,
        sameOriginFastapi,
      );
      if (settings.useFastapiBackend || sameOriginFastapi) {
        try {
          await ingestBilibiliToFastapi(
            settings,
            cleanBv,
            domain,
            biliCreds,
            sameOriginFastapi,
          );
        } catch {
          // continue adding locally
        }
      }
      const records: KnowledgeRecord[] = info.segments.map((seg, idx) => ({
        id: `vid_${info.bvid}_${idx}_${Date.now()}`,
        collection: 'video_segments',
        domain,
        title: `${info.title}（${seg.timestamp}）`,
        sourceLabel: `B站视频分段 · ${info.uploader}`,
        citation: `B站 ${info.bvid} · ${seg.timestamp} · UP主 ${info.uploader}`,
        bvid: info.bvid,
        timestampRange: seg.timestamp,
        url: seg.deepUrl,
        content: seg.text,
        enabled: true,
        createdAt: today,
        isCustom: true,
      }));
      const job: IngestJob = {
        id: `job_${Date.now()}`,
        name: `${info.bvid} · ${info.title}`,
        kind: 'bilibili',
        domain,
        chunkSize: settings.enableVideoWindowSec,
        useOcr: false,
        status: 'completed',
        chunksCreated: records.length,
        message: info.subtitleStatus,
        createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      };
      onIngested(records, job);
      resetAndClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '导入失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onClick={resetAndClose}
    >
      <div
        className="bg-white border border-[#E2DDD3] rounded-xl max-w-2xl w-full overflow-hidden shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#EFECE5] bg-[#FAF9F6]">
          <div className="flex items-center gap-2">
            <BookPlus className="w-4 h-4 text-[#1E4D3B]" />
            <h3 className="text-sm font-semibold text-[#1B2420]">
              导入新书籍、文档或 B站教学视频
            </h3>
          </div>
          <button
            type="button"
            onClick={resetAndClose}
            aria-label="关闭导入弹窗"
            className="p-1 text-[#5A6760] hover:text-[#1B2420] rounded"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="px-5 pt-4">
          <div className="grid grid-cols-3 gap-1 p-1 bg-[#EFECE5] rounded-lg">
            {(
              [
                { id: 'file', label: '上传书籍文件', icon: Upload },
                { id: 'paste', label: '粘贴书籍摘录', icon: FileText },
                { id: 'bvid', label: '导入 B站 BV 号', icon: Film },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setTab(t.id);
                    setErrorMsg('');
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    tab === t.id
                      ? 'bg-white text-[#1B2420] shadow-xs'
                      : 'text-[#5A6760] hover:text-[#1B2420]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="p-5 space-y-4 max-h-[68vh] overflow-y-auto">
            {/* Common Domain & Title Row */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="flex items-center gap-1.5 mb-1.5">
                  <label className="text-xs font-semibold text-[#1B2420]">所属养护领域</label>
                  <HelpTooltip
                    title="所属养护领域（domain）"
                    description="决定该书籍或视频在 Chroma 向量库中的元数据标签（fish 或 flower）。检索时系统会按当前提问领域优先过滤匹配，避免养鱼资料与养花资料互相干扰。"
                    recommended="按书籍主题准确选择"
                  />
                </div>
                <div className="grid grid-cols-2 gap-1 p-1 bg-[#EFECE5] rounded-lg">
                  <button
                    type="button"
                    onClick={() => setDomain('fish')}
                    className={`py-1.5 text-xs font-medium rounded-md transition-colors ${
                      domain === 'fish'
                        ? 'bg-white text-[#0F6B73] shadow-xs'
                        : 'text-[#5A6760]'
                    }`}
                  >
                    水族养鱼（fish）
                  </button>
                  <button
                    type="button"
                    onClick={() => setDomain('flower')}
                    className={`py-1.5 text-xs font-medium rounded-md transition-colors ${
                      domain === 'flower'
                        ? 'bg-white text-[#1E4D3B] shadow-xs'
                        : 'text-[#5A6760]'
                    }`}
                  >
                    花草养护（flower）
                  </button>
                </div>
              </div>

              {tab !== 'bvid' && (
                <div>
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <label className="text-xs font-semibold text-[#1B2420]">
                      书名 / 资料标题
                    </label>
                    <HelpTooltip
                      title="书名 / 资料标题"
                      description="用于生成 Agent 回答末尾的可追溯引用标签（例如《热带观赏鱼疾病图鉴》·第三章·第88页）。留空时会自动使用上传文件名。"
                      recommended="填写规范书名以便核验引用"
                      align="right"
                    />
                  </div>
                  <input
                    type="text"
                    value={bookTitle}
                    onChange={(e) => setBookTitle(e.target.value)}
                    placeholder="例如：热带观赏鱼疾病图鉴（可选）"
                    className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                  />
                </div>
              )}
            </div>

            {tab === 'file' && (
              <>
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const f = e.dataTransfer.files?.[0];
                    if (f) setSelectedFile(f);
                  }}
                  onClick={() => fileRef.current?.click()}
                  className="border border-dashed border-[#C5BEB0] hover:border-[#1E4D3B] bg-[#FAF9F5] rounded-xl p-6 text-center cursor-pointer transition-colors space-y-2"
                >
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".pdf,.epub,.txt,.md,.srt"
                    className="hidden"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                  />
                  <Upload className="w-6 h-6 text-[#1E4D3B] mx-auto" />
                  {selectedFile ? (
                    <div className="space-y-0.5">
                      <p className="text-sm font-semibold text-[#1B2420]">
                        {selectedFile.name}
                      </p>
                      <p className="text-xs font-mono tabular-nums text-[#5A6760]">
                        {(selectedFile.size / 1024).toFixed(1)} KB · 点击重新选择
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-[#1B2420]">
                        点击选择或拖放书籍文件到此处
                      </p>
                      <p className="text-xs text-[#5A6760]">
                        支持 PDF（原生/扫描版）、EPUB、TXT、Markdown 以及本地 SRT 字幕文件
                      </p>
                    </div>
                  )}
                </div>

                {/* Chunking & OCR Parameters (each with clickable ? HelpTooltip) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <label className="text-xs font-semibold text-[#1B2420]">
                        单块最大 Token 上限
                      </label>
                      <HelpTooltip
                        title="拆书分块 Token 上限"
                        description="对应 script/process_books.py 的文本切分长度。每条写入 Chroma text_chunks 的段落不会超过此上限，以适配 Qwen3-Embedding-0.6B 的最佳语义表征长度。"
                        recommended="512 tokens"
                        impact="调大可保留更长上下文但会稀释单点关键词相似度；调小检索更精准但可能割裂完整治病步骤。"
                      />
                    </div>
                    <input
                      type="number"
                      min={128}
                      max={1024}
                      step={64}
                      value={chunkTokens}
                      onChange={(e) => setChunkTokens(Number(e.target.value) || 512)}
                      className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono tabular-nums text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </div>

                  <div className="flex items-start justify-between gap-3 p-3 rounded-lg bg-[#FAF9F5] border border-[#E2DDD3]">
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5">
                        <label
                          htmlFor="modal-ocr-toggle"
                          className="text-xs font-semibold text-[#1B2420] cursor-pointer"
                        >
                          启用 MinerU 扫描版 OCR
                        </label>
                        <HelpTooltip
                          title="扫描版 PDF MinerU OCR"
                          description="针对纯图片扫描件（无法直接选中复制文字的老版养鱼/养花图鉴 PDF），开启后会走 MinerU 云端解析引擎自动识别文字并保留图文 bbox 坐标关联。"
                          recommended="原生文字 PDF 关闭，扫描版 PDF 开启"
                          impact="开启后拆书耗时较长且超过 200 页会自动拆册处理。"
                          align="right"
                        />
                      </div>
                      <p className="text-[11.5px] text-[#5A6760]">
                        仅图片扫描版 PDF 需要开启
                      </p>
                    </div>
                    <input
                      id="modal-ocr-toggle"
                      type="checkbox"
                      checked={useOcr}
                      onChange={(e) => setUseOcr(e.target.checked)}
                      className="mt-1 h-4 w-4 accent-[#1E4D3B] cursor-pointer shrink-0"
                    />
                  </div>
                </div>
              </>
            )}

            {tab === 'paste' && (
              <div className="space-y-3">
                <div>
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <label className="text-xs font-semibold text-[#1B2420]">
                      章节 / 页码标注（可选）
                    </label>
                    <HelpTooltip
                      title="章节与页码标注"
                      description="附加在每条分块的 citation 来源字段中，便于在 Agent 回答里准确展示「第几章·第几页」。"
                      recommended="如：第三章 水质管理 · 第42页"
                    />
                  </div>
                  <input
                    type="text"
                    value={chapterLabel}
                    onChange={(e) => setChapterLabel(e.target.value)}
                    placeholder="例如：第三章 鱼病防治 · 第 88 页"
                    className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#1B2420] mb-1.5">
                    正文内容（支持直接粘贴多段书籍文本，空行自动分段）
                  </label>
                  <textarea
                    rows={6}
                    value={pasteContent}
                    onChange={(e) => setPasteContent(e.target.value)}
                    placeholder="粘贴养鱼或花草专业书籍段落、贴吧精华总结或个人养护记录…"
                    className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3.5 py-2.5 text-xs leading-relaxed text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                  />
                </div>
              </div>
            )}

            {tab === 'bvid' && (
              <div className="space-y-3">
                <div>
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <label className="text-xs font-semibold text-[#1B2420]">
                      B站视频 BV 号
                    </label>
                    <HelpTooltip
                      title="B站视频 BV 号（process_videos 流水线）"
                      description="输入任意 B站视频 URL 中的 12 位 BV 号，系统会自动拉取视频简介与 CC 字幕，并按当前配置的字幕时间窗（默认 60 秒）切分成带时间戳空降链接的知识条目。"
                      recommended="格式：BV 开头的 12 位字母数字"
                    />
                  </div>
                  <input
                    type="text"
                    value={bvidInput}
                    onChange={(e) => setBvidInput(e.target.value)}
                    placeholder="例如：BV1xx411c7mD"
                    className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2.5 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#0F6B73]"
                  />
                </div>
                <p className="text-xs text-[#5A6760] leading-relaxed">
                  当前时间窗切分步长：<span className="font-mono tabular-nums font-medium text-[#1B2420]">{settings.enableVideoWindowSec} 秒</span>（可在「系统配置」中调节，并可附带可选 B站 Cookie 获取需登录态的 AI/CC 字幕）。
                </p>
              </div>
            )}

            {errorMsg && (
              <div className="p-3 rounded-lg bg-[#FDF4F2] border border-[#EBC4BA] text-xs text-[#9F2D19]">
                {errorMsg}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-[#EFECE5] bg-[#FAF9F6]">
            <button
              type="button"
              onClick={resetAndClose}
              className="px-3.5 py-2 text-xs font-medium text-[#5A6760] hover:text-[#1B2420] rounded-lg"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{submitting ? '解析灌库中…' : '确认导入知识库'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
