import React, { useState } from 'react';
import {
  Check,
  Code2,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
} from 'lucide-react';
import { DEFAULT_SETTINGS } from '../data/seedData';
import {
  addDomainKeyword,
  deleteDomainKeyword,
  EndpointProbeResult,
  hasBiliCredentials,
  syncSettingsToFastapi,
  testModelEndpoints,
} from '../services/caremateApi';
import {
  BackendHealthStatus,
  BilibiliSessionCredentials,
  CareMateSettings,
} from '../types/caremate';
import { HelpTooltip } from './HelpTooltip';

interface SettingsViewProps {
  settings: CareMateSettings;
  health: BackendHealthStatus;
  biliCreds: BilibiliSessionCredentials;
  onUpdateSettings: (next: CareMateSettings) => void;
  onTestHealth: (overrideSettings?: CareMateSettings) => Promise<void>;
  onOpenBiliCreds: () => void;
  onOpenBookUpload: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  health,
  biliCreds,
  onUpdateSettings,
  onTestHealth,
  onOpenBiliCreds,
  onOpenBookUpload,
}) => {
  const [draft, setDraft] = useState<CareMateSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingModels, setTestingModels] = useState(false);
  const [modelProbe, setModelProbe] = useState<{
    ok: boolean;
    message?: string;
    llm?: EndpointProbeResult;
    embedding?: EndpointProbeResult;
  } | null>(null);
  const [feedback, setFeedback] = useState('');
  const [newFishKw, setNewFishKw] = useState('');
  const [newFlowerKw, setNewFlowerKw] = useState('');
  const [kwBusy, setKwBusy] = useState(false);
  const [kwMsg, setKwMsg] = useState('');

  const handleAddKeyword = async (domain: 'fish' | 'flower') => {
    const raw = (domain === 'fish' ? newFishKw : newFlowerKw).trim();
    if (!raw || kwBusy) return;
    setKwBusy(true);
    setKwMsg('');
    try {
      await addDomainKeyword(draft, domain, raw, health.sameOriginFastapi);
      if (domain === 'fish') setNewFishKw('');
      else setNewFlowerKw('');
      await onTestHealth(draft);
      setKwMsg(`已添加「${raw}」到${domain === 'fish' ? '养鱼' : '养花'}规则表并立即生效。`);
    } catch (err) {
      setKwMsg(err instanceof Error ? err.message : '添加失败');
    } finally {
      setKwBusy(false);
    }
  };

  const handleDeleteKeyword = async (domain: 'fish' | 'flower', kw: string) => {
    if (kwBusy) return;
    setKwBusy(true);
    setKwMsg('');
    try {
      await deleteDomainKeyword(draft, domain, kw, health.sameOriginFastapi);
      await onTestHealth(draft);
      setKwMsg(`已移除动态规则词「${kw}」。`);
    } catch (err) {
      setKwMsg(err instanceof Error ? err.message : '删除失败');
    } finally {
      setKwBusy(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setFeedback('');
    onUpdateSettings(draft);
    const res = await syncSettingsToFastapi(draft, health.sameOriginFastapi);
    await onTestHealth(draft);
    setFeedback(res.message);
    setSaving(false);
  };

  const handleReset = async () => {
    setSaving(true);
    setDraft(DEFAULT_SETTINGS);
    onUpdateSettings(DEFAULT_SETTINGS);
    const res = await syncSettingsToFastapi(DEFAULT_SETTINGS, health.sameOriginFastapi);
    await onTestHealth(DEFAULT_SETTINGS);
    setFeedback(
      res.synced
        ? '已恢复 CareMate 默认参数并同步至 FastAPI 后端。'
        : '已恢复 CareMate 仓库默认参数（0.75 / 0.55 阈值与 512 token 分块）。',
    );
    setSaving(false);
  };

  const handleTestConnection = async () => {
    setTesting(true);
    onUpdateSettings(draft);
    await onTestHealth(draft);
    setTesting(false);
  };

  const handleTestModelEndpoints = async () => {
    setTestingModels(true);
    setModelProbe(null);
    const res = await testModelEndpoints(draft, health.sameOriginFastapi);
    setModelProbe(res);
    setTestingModels(false);
  };

  const toggleCrawler = (id: CareMateSettings['crawlers'][number]['id']) => {
    setDraft((prev) => ({
      ...prev,
      crawlers: prev.crawlers.map((c) =>
        c.id === id ? { ...c, enabled: !c.enabled } : c,
      ),
    }));
  };

  return (
    <div className="space-y-5 max-w-5xl">
      {/* Top Action Header */}
      <div className="bg-white border border-[#E2DDD3] rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#1B2420]">
            系统配置、模型端点与数据源管理
          </h2>
          <p className="text-xs text-[#5A6760] mt-1">
            每个配置项旁均带有 <span className="font-semibold text-[#1E4D3B]">?</span> 小问号，点击即可查看用途、推荐值与调参影响。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#5A6760] hover:text-[#1B2420] border border-[#D8D1C4] rounded-lg hover:bg-[#EFECE5] transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1E4D3B] hover:bg-[#163B2D] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>保存并同步配置</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div className="px-4 py-2.5 rounded-lg bg-[#EEF6F1] border border-[#BFD9C9] text-xs font-medium text-[#164A32] flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      {/* Section 1: FastAPI & Gradio Coexistence Connection */}
      <section className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#EFECE5]">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-[#0F6B73]" />
            <h3 className="text-sm font-semibold text-[#1B2420]">
              01. 自部署 Python FastAPI 后端连接（与原 Gradio 互补共存）
            </h3>
          </div>
          <span className="text-xs text-[#5A6760]">
            当前状态：
            <span
              className={`font-medium ${
                health.mode === 'fastapi' && health.connected
                  ? 'text-[#15803D]'
                  : health.mode === 'fastapi'
                    ? 'text-[#B45309]'
                    : 'text-[#0F6B73]'
              }`}
            >
              {health.mode === 'fastapi'
                ? health.connected
                  ? 'FastAPI 已连接'
                  : 'FastAPI 未连通'
                : '内置预览与真实 B站/贴吧代理'}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
          <div className="md:col-span-5">
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                启用直连本地 FastAPI 后端
              </label>
              <HelpTooltip
                title="启用直连 CareMate FastAPI 后端"
                description="开启后，诊断对话、书籍 PDF 上传拆书与 B站灌库将直接请求您本地或服务器上运行的 Python FastAPI 服务（调用您自部署的 Qwen3-VL 小模型与 Chroma 向量库）；关闭时则使用当前网页自带的离线预览引擎 + 真实 B站/贴吧代理。"
                recommended="本地运行了 fastapi_server.py 时开启；纯网页预览时关闭"
                impact="开启但后端未启动时，提问会提示无法连接，随时可关闭切回预览模式。"
              />
            </div>
            <label
              className={`flex items-center justify-between px-3.5 py-2 rounded-lg border border-[#D8D1C4] bg-[#FAF9F6] ${
                health.sameOriginFastapi ? 'opacity-80 cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <span className="text-xs text-[#1B2420]">
                {health.sameOriginFastapi
                  ? '已由同源 FastAPI 单端口接管'
                  : draft.useFastapiBackend
                    ? '直连我的 Python 小模型后端'
                    : '使用内置预览模式（免 GPU）'}
              </span>
              <input
                type="checkbox"
                checked={Boolean(health.sameOriginFastapi) || draft.useFastapiBackend}
                disabled={Boolean(health.sameOriginFastapi)}
                onChange={(e) =>
                  setDraft({ ...draft, useFastapiBackend: e.target.checked })
                }
                className="h-4 w-4 accent-[#0F6B73] cursor-pointer disabled:cursor-not-allowed"
              />
            </label>
          </div>

          <div className="md:col-span-5">
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                FastAPI 服务基础地址
              </label>
              <HelpTooltip
                title="FastAPI 服务基础地址"
                description="指向您在仓库启动的 FastAPI 后端服务地址（默认 http://localhost:7861）。若通过 uvicorn script.fastapi_server:app --host 0.0.0.0 --port 7861 单端口同源访问，系统会自动直连。"
                recommended="http://localhost:7861"
                impact="需确保后端已启动且启用了 CORS 跨域允许（script/fastapi_server.py 已默认配好）。"
              />
            </div>
            <input
              type="url"
              value={
                health.sameOriginFastapi && typeof window !== 'undefined'
                  ? window.location.origin
                  : draft.fastapiUrl
              }
              disabled={Boolean(health.sameOriginFastapi)}
              onChange={(e) => setDraft({ ...draft, fastapiUrl: e.target.value })}
              placeholder="http://localhost:7861"
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#0F6B73] disabled:bg-[#FAF9F6] disabled:text-[#5A6760] disabled:cursor-not-allowed"
            />
          </div>

          <div className="md:col-span-2">
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={testing}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-[#1B2420] bg-white border border-[#D8D1C4] hover:bg-[#EFECE5] rounded-lg transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
              <span>测试连接</span>
            </button>
          </div>
        </div>

        <p className="text-xs text-[#5A6760] leading-relaxed">
          {health.message}
          {health.gradioMounted && ' · 同时检测到原有 /gradio 调试入口已挂载共存。'}
        </p>

        {/* FastAPI Backend Launch Guide */}
        <div className="pt-3 border-t border-[#EFECE5] space-y-2.5">
          <div className="flex items-center gap-1.5">
            <Code2 className="w-4 h-4 text-[#1E4D3B]" />
            <span className="text-xs font-semibold text-[#1B2420]">
              FastAPI 后端启动命令（script/fastapi_server.py）
            </span>
            <HelpTooltip
              title="FastAPI 后端服务脚本"
              description="仓库已内置 script/fastapi_server.py，默认同时提供 /api/* 后端接口与 web/dist 静态前端托管，只需执行 uvicorn script.fastapi_server:app --host 0.0.0.0 --port 7861 即可一键启动。"
              recommended="uvicorn script.fastapi_server:app --host 0.0.0.0 --port 7861"
            />
          </div>
          <pre className="p-3 rounded-lg bg-[#1B2420] text-[#E6ECE8] text-[11px] font-mono overflow-x-auto leading-relaxed">
            <code>{`# 1. 若修改过前端代码，先重新构建静态产物\ncd web && npm run build && cd ..\n\n# 2. 单命令启动前后端（http://localhost:7861）\nuvicorn script.fastapi_server:app --host 0.0.0.0 --port 7861\n\n# 可选：同时挂载原 /gradio 调试页\nCAREMATE_MOUNT_GRADIO=1 uvicorn script.fastapi_server:app --host 0.0.0.0 --port 7861`}</code>
          </pre>
        </div>
      </section>

      {/* Section 2: Local Self-Hosted Models & Vector Endpoints */}
      <section className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="pb-3 border-b border-[#EFECE5] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-[#1B2420]">
            02. 本地自部署小模型与向量服务参数
          </h3>
          <button
            type="button"
            onClick={handleTestModelEndpoints}
            disabled={testingModels}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1B2420] bg-white border border-[#D8D1C4] hover:bg-[#EFECE5] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${testingModels ? 'animate-spin' : ''}`} />
            <span>{testingModels ? '检测中…' : '测试模型连通'}</span>
          </button>
        </div>

        {modelProbe && (
          <div
            className={`p-3 rounded-lg border text-xs space-y-1.5 ${
              modelProbe.ok &&
              !modelProbe.llm?.missingModels.length &&
              !modelProbe.embedding?.missingModels.length
                ? 'bg-[#EEF6F1] border-[#BFD9C9] text-[#164A32]'
                : 'bg-[#FEF7EC] border-[#E7C99B] text-[#7C4A12]'
            }`}
          >
            {modelProbe.message ? (
              <p>{modelProbe.message}</p>
            ) : (
              <>
                {modelProbe.llm && (
                  <p>
                    <span className="font-semibold">LLM / VLM 端点：</span>
                    {modelProbe.llm.ok ? (
                      <>
                        连通（<span className="font-mono">{modelProbe.llm.latencyMs}ms</span>）
                        {modelProbe.llm.missingModels.length > 0
                          ? ` · ⚠️ 服务端未匹配到：${modelProbe.llm.missingModels.join('、')}（可用：${modelProbe.llm.availableModels.join('、')}）`
                          : ' · 模型名称已匹配'}
                      </>
                    ) : (
                      `连接失败（${modelProbe.llm.error || '未知错误'}）`
                    )}
                  </p>
                )}
                {modelProbe.embedding && (
                  <p>
                    <span className="font-semibold">Embedding 端点：</span>
                    {modelProbe.embedding.ok ? (
                      <>
                        连通（<span className="font-mono">{modelProbe.embedding.latencyMs}ms</span>）
                        {modelProbe.embedding.missingModels.length > 0
                          ? ` · ⚠️ 服务端未匹配到：${modelProbe.embedding.missingModels.join('、')}（可用：${modelProbe.embedding.availableModels.join('、')}）`
                          : ' · 模型名称已匹配'}
                      </>
                    ) : (
                      `连接失败（${modelProbe.embedding.error || '未知错误'}）`
                    )}
                  </p>
                )}
              </>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                对话与推理模型服务地址（LLM Endpoint）
              </label>
              <HelpTooltip
                title="对话主模型服务地址"
                description="您使用 vLLM / ms-swift / Ollama 在本地部署的 OpenAI 兼容推理接口地址，对应仓库 src/react_agent.py 中的 ChatLLM 主端点（4B 默认 8001，2B 备选 8000）。"
                recommended="http://localhost:8001/v1"
              />
            </div>
            <input
              type="text"
              value={draft.llmEndpoint}
              onChange={(e) => setDraft({ ...draft, llmEndpoint: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                Agent 主推理模型名称
              </label>
              <HelpTooltip
                title="Agent 主推理模型"
                description="负责意图路由、RAG 综合归纳与 ReAct 工具调度的本地小模型名称（如您仓库现用的 Qwen3-VL-2B/4B 或规划升级的 Qwen3.6-35B-A3B）。"
                recommended="Qwen3-VL-4B-Instruct"
              />
            </div>
            <input
              type="text"
              value={draft.llmModel}
              onChange={(e) => setDraft({ ...draft, llmModel: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                视觉理解模型（VLM）
              </label>
              <HelpTooltip
                title="视觉理解模型（vlm_describe_image）"
                description="用于解析用户上传的病鱼、黄叶烂根照片，以及视频关键帧画面的多模态视觉模型，将画面转为结构化病灶描述后送入向量库交叉检索。"
                recommended="Qwen3-VL-4B-Instruct 或 Qwen3-VL-32B"
              />
            </div>
            <input
              type="text"
              value={draft.vlmModel}
              onChange={(e) => setDraft({ ...draft, vlmModel: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                文本向量化服务地址（Embedding Endpoint）
              </label>
              <HelpTooltip
                title="Embedding 向量服务地址"
                description="对应您仓库 src/embedding_client.py 中 RemoteTextEmbedder 的部署端口（默认 swift deploy 8002），用于书籍切分灌库与实时查询向量编码。"
                recommended="http://localhost:8002/v1"
              />
            </div>
            <input
              type="text"
              value={draft.embeddingEndpoint}
              onChange={(e) => setDraft({ ...draft, embeddingEndpoint: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                文本 Embedding 模型（1024 维）
              </label>
              <HelpTooltip
                title="文本向量编码模型"
                description="写入与查询 Chroma text_chunks / video_segments 集合所使用的向量模型。注意：切换此模型后，已有向量库需重新构建以保证向量空间一致。"
                recommended="Qwen3-Embedding-0.6B"
              />
            </div>
            <input
              type="text"
              value={draft.embeddingModel}
              onChange={(e) => setDraft({ ...draft, embeddingModel: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                跨模态图像编码器（768 维）
              </label>
              <HelpTooltip
                title="跨模态图像编码器（LocalImageEmbedder）"
                description="用于支撑「以文搜图」与「以图搜图」的图文统一空间编码器，对应 src/embedding_client.py 中的 LocalImageEmbedder，匹配 Chroma images 集合中的书籍图鉴。"
                recommended="Chinese-CLIP-ViT-L/14"
              />
            </div>
            <input
              type="text"
              value={draft.clipModel}
              onChange={(e) => setDraft({ ...draft, clipModel: e.target.value })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>
        </div>

        {/* Offline FunASR Pipeline Status */}
        <div className="pt-3 border-t border-[#EFECE5] space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-[#1B2420]">
                离线视频语音转写组件（FunASR 标准三件套 · 无 CC 字幕自动兜底）
              </span>
              <HelpTooltip
                title="离线 FunASR 语音转写流水线"
                description="当 B站视频无 CC 字幕或仅含极短片头字幕时，script/process_videos.py 会自动下载音轨转为 16kHz 单声道 WAV，并调用本地离线 Paraformer + FSMN-VAD + CT-Punc 生成句级时间戳字幕。"
                recommended="本地完全离线运行（默认 FP32，V100 显存约 2~3GB）"
              />
            </div>
            <span
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                health.asrPipeline?.ready
                  ? 'bg-[#EEF6F1] text-[#15803D] border border-[#BFD9C9]'
                  : 'bg-[#FAF9F6] text-[#5A6760] border border-[#E2DDD3]'
              }`}
            >
              {health.asrPipeline
                ? health.asrPipeline.ready
                  ? '3 个离线组件均已就绪'
                  : '部分本地模型未就绪'
                : '需连接 FastAPI 查看本地状态'}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {(
              [
                {
                  key: 'asr',
                  field: 'asrModel',
                  label: '主 ASR 模型（Paraformer-large）',
                  placeholder: 'iic--speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch',
                },
                {
                  key: 'vad',
                  field: 'vadModel',
                  label: '语音切分（FSMN-VAD）',
                  placeholder: 'iic--speech_fsmn_vad_zh-cn-16k-common-pytorch',
                },
                {
                  key: 'punc',
                  field: 'puncModel',
                  label: '标点与时间戳恢复（CT-Punc）',
                  placeholder: 'iic--punc_ct-transformer_cn-en-common-vocab471067-large',
                },
              ] as const
            ).map((item) => {
              const compStatus = health.asrPipeline?.components.find(
                (c) => c.key === item.key,
              );
              return (
                <div
                  key={item.key}
                  className="p-3 rounded-lg border border-[#E2DDD3] bg-[#FAF9F6] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-semibold text-[#1B2420] truncate">
                      {item.label}
                    </label>
                    {compStatus && (
                      <span
                        className={`text-[10px] font-medium shrink-0 ${
                          compStatus.ready ? 'text-[#15803D]' : 'text-[#B45309]'
                        }`}
                      >
                        {compStatus.ready ? '已加载目录' : '缺失'}
                      </span>
                    )}
                  </div>
                  <input
                    type="text"
                    value={draft[item.field] ?? ''}
                    onChange={(e) =>
                      setDraft({ ...draft, [item.field]: e.target.value })
                    }
                    placeholder={item.placeholder}
                    className="w-full rounded-md border border-[#D8D1C4] bg-white px-2.5 py-1.5 text-[11px] font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                  />
                </div>
              );
            })}
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1">
              <label className="text-xs font-semibold text-[#1B2420]">
                离线语音模型根目录（ModelScope 本地缓存目录）
              </label>
              <HelpTooltip
                title="离线 FunASR 模型根目录"
                description="存放 Paraformer / FSMN-VAD / CT-Punc 的本地根目录；上方 3 个模型框可填该目录下的子文件夹名（或直接填完整绝对路径）。修改后点击「保存并同步配置」即可实时校验并生效。"
                recommended="/remote-home/sunxiaoting/ybkong/cache/modelscope/models"
              />
            </div>
            <input
              type="text"
              value={draft.asrModelsRoot ?? ''}
              onChange={(e) =>
                setDraft({ ...draft, asrModelsRoot: e.target.value })
              }
              placeholder="/remote-home/sunxiaoting/ybkong/cache/modelscope/models"
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-[#1B2420]">
                  百度智能云「动物/植物识别」API Key &amp; Secret Key（可选，公网以图定种）
                </label>
                <HelpTooltip
                  title="百度智能云图像识别 API（AK / SK 鉴权）"
                  description="填入您在百度智能云控制台创建的「图像识别」应用 API Key 与 Secret Key（或环境变量 BAIDU_API_KEY / BAIDU_SECRET_KEY），后端会自动换取并缓存 access_token。开启「允许联网」并上传鱼/花照片时，系统会先调百度动物/植物识别接口精准定种并附带百度百科链接。"
                  recommended="填写 API Key 与 Secret Key"
                />
              </div>
              {health.mode === 'fastapi' && (
                <span
                  className={`text-[11px] font-medium ${
                    health.baiduVisionConfigured ? 'text-[#15803D]' : 'text-[#5A6760]'
                  }`}
                >
                  {health.baiduVisionConfigured ? '后端已配置鉴权' : '未配置（仅使用本地 VLM）'}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <input
                type="password"
                value={draft.baiduApiKey ?? ''}
                onChange={(e) =>
                  setDraft({ ...draft, baiduApiKey: e.target.value })
                }
                placeholder={
                  health.baiduVisionConfigured
                    ? '••••••••••••••••（后端已保存，留空保持不变）'
                    : 'API Key（例如 eViL5...）'
                }
                className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
              />
              <input
                type="password"
                value={draft.baiduSecretKey ?? ''}
                onChange={(e) =>
                  setDraft({ ...draft, baiduSecretKey: e.target.value })
                }
                placeholder={
                  health.baiduVisionConfigured
                    ? '••••••••••••••••（后端已保存，留空保持不变）'
                    : 'Secret Key（例如 zVI58...）'
                }
                className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Deterministic RAG Strategy & Book Ingestion Parameters */}
      <section className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#EFECE5]">
          <h3 className="text-sm font-semibold text-[#1B2420]">
            03. 确定性 RAG 分流策略与书籍拆书参数
          </h3>
          <button
            type="button"
            onClick={onOpenBookUpload}
            className="text-xs font-medium text-[#1E4D3B] hover:underline"
          >
            立即上传新书籍 →
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-[#1B2420]">
                  强命中阈值（STRONG）
                </label>
                <HelpTooltip
                  title="强命中余弦阈值（TEXT_STRONG_SCORE）"
                  description="对应 src/rag_retriever.py 中的 TEXT_STRONG_SCORE。当本地书籍库检索最高相似度 ≥ 该值时，判定知识库已充分覆盖，直接走本地书籍直答并附带图鉴，不再浪费时间联网。"
                  recommended="0.75"
                  impact="调高（如 0.82）会更严格，更容易触发联网搜索；调低（如 0.65）会更优先使用本地书籍作答。"
                />
              </div>
              <span className="text-xs font-mono tabular-nums font-semibold text-[#1E4D3B]">
                {draft.textStrongScore.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              min={0.5}
              max={0.95}
              step={0.01}
              value={draft.textStrongScore}
              onChange={(e) =>
                setDraft({ ...draft, textStrongScore: Number(e.target.value) })
              }
              className="w-full accent-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-semibold text-[#1B2420]">
                  弱相关阈值（WEAK）
                </label>
                <HelpTooltip
                  title="弱相关余弦阈值（TEXT_WEAK_SCORE）"
                  description="对应 src/rag_retriever.py 中的 TEXT_WEAK_SCORE。低于该值的检索片段会被视为与当前问题无关并过滤，避免模型拿不相关鱼种或植物的资料胡乱拼凑。"
                  recommended="0.55"
                  impact="调高能减少噪音引用；调低可扩大模糊提问时的候选参考范围。"
                />
              </div>
              <span className="text-xs font-mono tabular-nums font-semibold text-[#0F6B73]">
                {draft.textWeakScore.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              min={0.3}
              max={0.8}
              step={0.01}
              value={draft.textWeakScore}
              onChange={(e) =>
                setDraft({ ...draft, textWeakScore: Number(e.target.value) })
              }
              className="w-full accent-[#0F6B73]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                单次召回片段数（Top-K）
              </label>
              <HelpTooltip
                title="向量检索召回数量（Top-K）"
                description="每次向 Chroma 检索最多取回多少条最相关的书籍或视频分段注入模型上下文。"
                recommended="5（小模型显存紧张时建议 3~5）"
                impact="数值越大信息越全，但会占用更多上下文窗口并减慢本地小模型首字响应。"
              />
            </div>
            <input
              type="number"
              min={1}
              max={15}
              value={draft.topK}
              onChange={(e) => setDraft({ ...draft, topK: Number(e.target.value) || 5 })}
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono tabular-nums text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                ReAct 最大迭代轮数
              </label>
              <HelpTooltip
                title="Agent 最大工具迭代步数（max_iterations）"
                description="对应 GRADIO_ENTRY 中的 max_iterations，限制联网 ReAct Agent 最多连续调用多少次搜索/阅读/计算器工具，防止小模型陷入死循环。"
                recommended="6 轮"
                impact="调大允许更深度的多步查证，但单次回答等待时间会变长。"
              />
            </div>
            <input
              type="number"
              min={2}
              max={12}
              value={draft.maxIterations}
              onChange={(e) =>
                setDraft({ ...draft, maxIterations: Number(e.target.value) || 6 })
              }
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono tabular-nums text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                新书拆书默认分块（Token）
              </label>
              <HelpTooltip
                title="书籍默认分块上限（defaultChunkTokens）"
                description="通过网页上传新 PDF/EPUB/TXT 书籍时，默认每段知识块的最大 Token 上限，对应您仓库 script/process_books.py 的 ≤512 token 规范。"
                recommended="512"
                impact="更改后将作为「导入新书籍」弹窗的默认分块参数。"
              />
            </div>
            <input
              type="number"
              min={128}
              max={1024}
              step={64}
              value={draft.defaultChunkTokens}
              onChange={(e) =>
                setDraft({ ...draft, defaultChunkTokens: Number(e.target.value) || 512 })
              }
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono tabular-nums text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <label className="text-xs font-semibold text-[#1B2420]">
                B站字幕分段窗口（秒）
              </label>
              <HelpTooltip
                title="视频字幕时间窗长度（window_sec）"
                description="对应 script/process_videos.py 中的 --window-sec 参数。系统会把逐句 B站 CC 字幕按该秒数合并为一个可检索分段（附带 10 秒重叠与 ?t= 时间戳直达链接）。"
                recommended="60 秒"
                impact="窗口越短时间戳定位越精确，但单条字幕语境更碎；60 秒最适合教学视频要点检索。"
                align="right"
              />
            </div>
            <input
              type="number"
              min={20}
              max={180}
              step={10}
              value={draft.enableVideoWindowSec}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  enableVideoWindowSec: Number(e.target.value) || 60,
                })
              }
              className="w-full rounded-lg border border-[#D8D1C4] bg-white px-3 py-2 text-xs font-mono tabular-nums text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
            />
          </div>
        </div>

        <div className="pt-2 flex items-center justify-between gap-4 p-3.5 rounded-lg bg-[#FAF9F5] border border-[#E2DDD3]">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="settings-ocr-default"
                className="text-xs font-semibold text-[#1B2420] cursor-pointer"
              >
                新上传 PDF 默认启用 MinerU 云端扫描版 OCR
              </label>
              <HelpTooltip
                title="默认开启扫描版 PDF OCR"
                description="若您后续要批量导入的主要是老旧扫描版养鱼/园艺图鉴，可在此设为默认开启；否则建议保持关闭，优先使用高速 PyMuPDF 解析原生文字版 PDF。"
                recommended="关闭（按需在上传弹窗单本勾选）"
              />
            </div>
            <p className="text-xs text-[#5A6760]">
              对应仓库 process_books.py 的扫描件 OCR 与超 200 页自动拆书流水线
            </p>
          </div>
          <input
            id="settings-ocr-default"
            type="checkbox"
            checked={draft.enableMineruOcr}
            onChange={(e) =>
              setDraft({ ...draft, enableMineruOcr: e.target.checked })
            }
            className="h-4 w-4 accent-[#1E4D3B] cursor-pointer shrink-0"
          />
        </div>
      </section>

      {/* Section 4: Crawler Sources & Bilibili Credentials */}
      <section className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#EFECE5]">
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-semibold text-[#1B2420]">
              04. 爬虫数据源与 B站检索凭据
            </h3>
            <HelpTooltip
              title="Scrapy 爬虫数据源清单"
              description="对应您仓库 crawler/care_spider/spiders/ 目录下的 5 个站点爬虫，用于统一管理哪些社区数据纳入联网参考与增量灌库范围。"
              recommended="按关注领域按需勾选"
            />
          </div>
          <button
            type="button"
            onClick={onOpenBiliCreds}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0F6B73] border border-[#D8D1C4] rounded-lg hover:bg-[#EFECE5] whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>
              {hasBiliCredentials(biliCreds)
                ? '管理已配置的 B站凭据'
                : '配置可选 B站 Cookie 凭据'}
            </span>
          </button>
        </div>

        <div className="divide-y divide-[#EFECE5]">
          {draft.crawlers.map((site) => (
            <label
              key={site.id}
              className="py-3 flex items-start justify-between gap-4 cursor-pointer"
            >
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-[#1B2420]">
                  {site.name}{' '}
                  <span className="font-normal text-[#5A6760]">
                    · {site.domain === 'fish' ? '养鱼域' : '养花域'}
                  </span>
                </p>
                <p className="text-xs text-[#5A6760]">{site.description}</p>
              </div>
              <input
                type="checkbox"
                checked={site.enabled}
                onChange={() => toggleCrawler(site.id)}
                className="mt-1 h-4 w-4 accent-[#1E4D3B] cursor-pointer shrink-0"
              />
            </label>
          ))}
        </div>
      </section>

      {/* Section 5: Backend Built-in Rules & Thresholds */}
      <section className="bg-white border border-[#E2DDD3] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#EFECE5]">
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-semibold text-[#1B2420]">
              05. 后端内置运行规则与词表（实时读取）
            </h3>
            <HelpTooltip
              title="内置规则透明度"
              description="展示后端当前生效的混合检索权重、联网抓取上限、视频抽帧 GIF 参数、领域关键词表（含大模型自动沉淀的新词）以及安全用药规则。"
              recommended="由后端 /api/health 实时同步"
            />
          </div>
          {health.runtimeRules ? (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-[#EAF4EE] text-[#1E4D3B] font-medium">
              已同步后端规则（动态新增词 {health.runtimeRules.domainKeywords.learnedCount} 个）
            </span>
          ) : (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-[#F3EFE6] text-[#5A6760]">
              连接 FastAPI 后实时读取
            </span>
          )}
        </div>

        {health.runtimeRules ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="p-3 rounded-lg bg-[#FAF8F4] border border-[#E6E1D6] space-y-1">
                <p className="text-xs font-semibold text-[#1B2420]">混合检索权重</p>
                <p className="text-[11px] text-[#5A6760]">
                  Dense 向量 {health.runtimeRules.retrieval.denseWeight} + 词法{' '}
                  {health.runtimeRules.retrieval.lexicalWeight}（{health.runtimeRules.retrieval.vectorDim} 维）
                </p>
                <p className="text-[11px] text-[#839089]">
                  哈希兜底：{health.runtimeRules.retrieval.fallbackHashWeight} /{' '}
                  {health.runtimeRules.retrieval.fallbackLexWeight}
                </p>
              </div>

              <div className="p-3 rounded-lg bg-[#FAF8F4] border border-[#E6E1D6] space-y-1">
                <p className="text-xs font-semibold text-[#1B2420]">联网与正文抓取</p>
                <p className="text-[11px] text-[#5A6760]">
                  每次最多 {health.runtimeRules.webSearch.maxResults} 条结果 · 精读前{' '}
                  {health.runtimeRules.webSearch.fetchTopN} 篇
                </p>
                <p className="text-[11px] text-[#839089]">
                  单篇正文截断：{health.runtimeRules.webSearch.maxExtractChars} 字
                </p>
              </div>

              <div className="p-3 rounded-lg bg-[#FAF8F4] border border-[#E6E1D6] space-y-1">
                <p className="text-xs font-semibold text-[#1B2420]">视频抽帧与 GIF</p>
                <p className="text-[11px] text-[#5A6760]">
                  PySceneDetect 阈值 {health.runtimeRules.videoMedia.sceneThreshold} ·{' '}
                  {health.runtimeRules.videoMedia.minGifSec}–{health.runtimeRules.videoMedia.maxGifSec}s
                </p>
                <p className="text-[11px] text-[#839089]">
                  {health.runtimeRules.videoMedia.gifFps} fps · {health.runtimeRules.videoMedia.gifScaleWidth}px · ≤
                  {health.runtimeRules.videoMedia.maxVideoHeight}p
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(
                [
                  {
                    domain: 'fish' as const,
                    title: '养鱼领域关键词',
                    list: health.runtimeRules.domainKeywords.fish,
                    learned: new Set(health.runtimeRules.domainKeywords.fishLearned || []),
                    inputVal: newFishKw,
                    setInputVal: setNewFishKw,
                    placeholder: '新增养鱼关键词（如 斗鱼、水霉）',
                  },
                  {
                    domain: 'flower' as const,
                    title: '养花领域关键词',
                    list: health.runtimeRules.domainKeywords.flower,
                    learned: new Set(health.runtimeRules.domainKeywords.flowerLearned || []),
                    inputVal: newFlowerKw,
                    setInputVal: setNewFlowerKw,
                    placeholder: '新增养花关键词（如 龟背竹、介壳虫）',
                  },
                ] as const
              ).map((group) => (
                <div
                  key={group.domain}
                  className="p-3 rounded-lg bg-[#FAF8F4] border border-[#E6E1D6] space-y-2"
                >
                  <p className="text-xs font-semibold text-[#1B2420]">
                    {group.title}（{group.list.length}）
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {group.list.map((kw) => {
                      const isLearned = group.learned.has(kw);
                      return (
                        <span
                          key={kw}
                          className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded border ${
                            isLearned
                              ? 'bg-[#EAF4EE] border-[#B6D7C2] text-[#1E4D3B] font-medium'
                              : 'bg-white border-[#E2DDD3] text-[#1B2420]'
                          }`}
                        >
                          <span>{kw}</span>
                          {isLearned && (
                            <button
                              type="button"
                              disabled={kwBusy}
                              onClick={() => handleDeleteKeyword(group.domain, kw)}
                              className="text-[#1E4D3B]/70 hover:text-[#B42318] leading-none"
                              title="移除动态规则词"
                            >
                              ×
                            </button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      type="text"
                      value={group.inputVal}
                      onChange={(e) => group.setInputVal(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddKeyword(group.domain);
                        }
                      }}
                      placeholder={group.placeholder}
                      className="flex-1 rounded-md border border-[#D8D1C4] bg-white px-2.5 py-1 text-[11px] text-[#1B2420] focus:outline-none focus:border-[#1E4D3B]"
                    />
                    <button
                      type="button"
                      disabled={kwBusy || !group.inputVal.trim()}
                      onClick={() => handleAddKeyword(group.domain)}
                      className="px-2.5 py-1 text-[11px] font-medium rounded-md bg-[#1E4D3B] text-white hover:bg-[#173D2F] disabled:opacity-50 whitespace-nowrap"
                    >
                      + 添加
                    </button>
                  </div>
                </div>
              ))}
            </div>
            {kwMsg && (
              <p className="text-[11px] text-[#1E4D3B] bg-[#EAF4EE] border border-[#B6D7C2] rounded-md px-2.5 py-1.5">
                {kwMsg}
              </p>
            )}

            <div className="p-3 rounded-lg bg-[#FAF8F4] border border-[#E6E1D6] space-y-2">
              <p className="text-xs font-semibold text-[#1B2420]">
                安全用药与毒性提醒规则（{health.runtimeRules.safetyRules.length} 组）
              </p>
              <div className="space-y-1.5">
                {health.runtimeRules.safetyRules.map((rule, idx) => (
                  <div key={idx} className="text-[11px] text-[#5A6760] leading-relaxed">
                    <span className="font-medium text-[#1B2420]">
                      [{rule.keywords.join(' / ')}]：
                    </span>
                    {rule.warning}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#5A6760]">
            当前处于未连接后端状态，连接 FastAPI 后将自动展示实时生效的混合检索权重、视频 GIF 抽帧参数、安全词表与动态领域词表。
          </p>
        )}
      </section>
    </div>
  );
};
