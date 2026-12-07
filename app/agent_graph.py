"""LangGraph multi-modal ReAct RAG-Agent workflow powered by Ollama and Qdrant."""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from typing import Annotated, Any, Callable, Dict, List, Optional, Set, Tuple, TypedDict

import httpx
from langchain_core.messages import (
    AIMessage,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

from app.baidu_vision import identify_species_baidu_b64
from app.config import (
    PROJECT_ROOT,
    is_baidu_vision_configured,
    is_local_endpoint,
    runtime_config,
)
from app.kb_store import kb_store
from app.web_search import fetch_clean_markdown, search_web_with_extract


class AgentState(TypedDict, total=False):
    query: str
    domain: str
    effective_domain: str
    allow_web: bool
    history_text: str
    image_base64: Optional[str]
    image_analysis: str
    kb_hits: List[Dict[str, Any]]
    top_score: float
    web_used: bool
    citations: List[str]
    display_images: List[Dict[str, Any]]
    safety_warnings: List[str]
    route_mode: str
    answer: str
    iteration: int
    seen_tool_calls: List[str]
    status_log: List[str]
    messages: Annotated[List[BaseMessage], add_messages]


_FISH_HINTS = (
    "鱼", "缸", "水质", "过滤", "硝化", "白点", "蒙眼",
    "水草", "七彩", "金鱼", "孔雀", "爆藻", "换水",
)
_FLOWER_HINTS = (
    "花", "叶", "土", "浇水", "施肥", "兰花", "绿萝",
    "多肉", "月季", "黄叶", "烂根", "红蜘蛛", "盆栽",
)
_SAFETY_RULES = [
    (
        ("硫酸铜", "孔雀石绿", "福尔马林", "高锰酸钾", "敌百虫", "土霉素"),
        "涉及观赏鱼用药/化学药剂，请严格按水体公升数核对剂量，勿在主缸草缸直接过量下药。",
    ),
    (
        ("百草枯", "吡虫啉", "多菌灵", "氧化乐果", "呋喃丹"),
        "涉及园艺杀虫/杀菌剂，请在通风处配比使用，注意远离宠物与儿童。",
    ),
    (
        ("水仙", "滴水观音", "夹竹桃", "曼陀罗", "虎刺梅"),
        "部分观赏植物汁液或鳞茎具有毒性，修剪时建议佩戴手套并避免宠物误食。",
    ),
]


_DOMAIN_KEYWORDS_FILE = PROJECT_ROOT / "domain_keywords.json"
_KW_LOCK = threading.Lock()
_STOPWORDS = {"怎么办", "怎么", "为什么", "如何", "什么", "可以", "请问", "养护", "问题", "原因"}
logger = logging.getLogger(__name__)


def _load_domain_keywords() -> Tuple[Set[str], Set[str]]:
    fish = set(_FISH_HINTS)
    flower = set(_FLOWER_HINTS)
    if _DOMAIN_KEYWORDS_FILE.is_file():
        try:
            data = json.loads(_DOMAIN_KEYWORDS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                fish.update(str(w).strip() for w in data.get("fish", []) if w)
                flower.update(str(w).strip() for w in data.get("flower", []) if w)
        except Exception as exc:
            logger.warning("读取动态领域词表失败 (%s): %s", _DOMAIN_KEYWORDS_FILE, exc)
    return fish, flower


def _save_learned_keywords(domain: str, candidates: List[str]) -> List[str]:
    if domain not in ("fish", "flower") or not candidates:
        return []
    with _KW_LOCK:
        saved: Dict[str, List[str]] = {"fish": [], "flower": []}
        if _DOMAIN_KEYWORDS_FILE.is_file():
            try:
                loaded = json.loads(_DOMAIN_KEYWORDS_FILE.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    saved["fish"] = list(loaded.get("fish") or [])
                    saved["flower"] = list(loaded.get("flower") or [])
            except Exception as exc:
                logger.warning("解析动态领域词表失败，将重置 (%s): %s", _DOMAIN_KEYWORDS_FILE, exc)
        existing = set(_FISH_HINTS if domain == "fish" else _FLOWER_HINTS) | set(saved[domain])
        added: List[str] = []
        for raw in candidates:
            w = str(raw or "").strip()
            if 2 <= len(w) <= 8 and w not in existing and w not in _STOPWORDS:
                saved[domain].append(w)
                existing.add(w)
                added.append(w)
        if added:
            _DOMAIN_KEYWORDS_FILE.write_text(
                json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        return added


def _detect_domain(
    query: str, requested: str, image_analysis: str = ""
) -> Tuple[str, str, List[str]]:
    """Classify domain via fast rule table, falling back to LLM + rule learning when ambiguous."""
    if requested in ("fish", "flower"):
        return requested, "前端指定", []

    text = f"{query} {image_analysis}".strip()
    fish_kws, flower_kws = _load_domain_keywords()
    fish_score = sum(1 for k in fish_kws if k in text)
    flower_score = sum(1 for k in flower_kws if k in text)
    if fish_score > flower_score:
        return "fish", "规则匹配", []
    if flower_score > fish_score:
        return "flower", "规则匹配", []

    # Ambiguous case: ask LLM to classify and extract reusable domain keywords
    cfg = runtime_config.snapshot()
    try:
        llm = _build_llm(cfg["llm_model"], temperature=0.0)
        prompt = (
            "请判断以下养护问题属于观赏鱼(`fish`)、养花护植(`flower`)还是通用(`auto`)，"
            "并提取1~3个可用于后续快速识别该领域的核心中文名词关键词（如具体鱼种、花名、特有病症）。\n"
            "严格返回JSON，不要其他文字：{\"domain\": \"fish|flower|auto\", \"keywords\": [\"词1\"]}\n"
            f"问题：{text[:300]}"
        )
        raw = str(llm.invoke(prompt).content or "").strip()
        m = re.search(r"\{[\s\S]*\}", raw)
        if m:
            parsed = json.loads(m.group())
            dom = str(parsed.get("domain") or "auto").strip().lower()
            kws = parsed.get("keywords") or []
            if dom in ("fish", "flower"):
                added = _save_learned_keywords(dom, list(kws) if isinstance(kws, list) else [])
                return dom, "大模型分类并更新规则", added
    except Exception as exc:
        logger.warning("大模型领域分类兜底失败，将使用通用兜底: %s", exc)
    return "auto", "通用兜底", []


def _get_learned_keywords_dict() -> Dict[str, List[str]]:
    saved: Dict[str, List[str]] = {"fish": [], "flower": []}
    if _DOMAIN_KEYWORDS_FILE.is_file():
        try:
            loaded = json.loads(_DOMAIN_KEYWORDS_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                saved["fish"] = [str(w).strip() for w in (loaded.get("fish") or []) if str(w).strip()]
                saved["flower"] = [str(w).strip() for w in (loaded.get("flower") or []) if str(w).strip()]
        except Exception as exc:
            logger.warning("读取动态领域词表失败 (%s): %s", _DOMAIN_KEYWORDS_FILE, exc)
    return saved


def add_domain_keyword(domain: str, keyword: str) -> Dict[str, Any]:
    """Manually add a domain keyword to domain_keywords.json and return updated summary."""
    w = str(keyword or "").strip()
    if domain not in ("fish", "flower"):
        raise ValueError("领域必须为 fish 或 flower")
    if len(w) < 1 or len(w) > 20:
        raise ValueError("关键词长度需在 1~20 字之间")
    builtin = set(_FISH_HINTS if domain == "fish" else _FLOWER_HINTS)
    if w in builtin:
        raise ValueError(f"「{w}」已是内置规则词，无需重复添加")
    with _KW_LOCK:
        saved = _get_learned_keywords_dict()
        if w not in saved[domain]:
            saved[domain].append(w)
            _DOMAIN_KEYWORDS_FILE.write_text(
                json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8"
            )
    return get_runtime_rules_summary()["domainKeywords"]


def delete_domain_keyword(domain: str, keyword: str) -> Dict[str, Any]:
    """Delete a dynamic keyword from domain_keywords.json."""
    w = str(keyword or "").strip()
    if domain not in ("fish", "flower"):
        raise ValueError("领域必须为 fish 或 flower")
    with _KW_LOCK:
        saved = _get_learned_keywords_dict()
        if w not in saved[domain]:
            raise ValueError(f"「{w}」不是动态新增词（内置基础词不可删除）")
        saved[domain] = [x for x in saved[domain] if x != w]
        _DOMAIN_KEYWORDS_FILE.write_text(
            json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    return get_runtime_rules_summary()["domainKeywords"]


def get_runtime_rules_summary() -> Dict[str, Any]:
    """Return built-in & learned rules/thresholds for frontend visibility."""
    fish_kws, flower_kws = _load_domain_keywords()
    learned = _get_learned_keywords_dict()
    return {
        "domainKeywords": {
            "fish": sorted(fish_kws),
            "flower": sorted(flower_kws),
            "fishLearned": learned["fish"],
            "flowerLearned": learned["flower"],
            "learnedCount": len(learned["fish"]) + len(learned["flower"]),
        },
        "safetyRules": [
            {"keywords": list(kws), "warning": msg} for kws, msg in _SAFETY_RULES
        ],
        "retrieval": {
            "denseWeight": 0.72,
            "lexicalWeight": 0.28,
            "fallbackHashWeight": 0.45,
            "fallbackLexWeight": 0.55,
            "vectorDim": 1024,
        },
        "webSearch": {
            "maxResults": 4,
            "fetchTopN": 2,
            "maxExtractChars": 1800,
        },
        "videoMedia": {
            "sceneThreshold": 27.0,
            "minGifSec": 2.0,
            "maxGifSec": 10.0,
            "gifFps": 6,
            "gifScaleWidth": 360,
            "maxVideoHeight": 480,
        },
    }


def _clean_answer(text: str) -> str:
    """Strip any leaked <tool_call>...</tool_call> blocks from final model text."""
    cleaned = re.sub(r"<tool_call>[\s\S]*?</tool_call>", "", text or "").strip()
    return cleaned or "抱歉，当前检索未获取足够外部资料，请补充鱼体/水体症状细节后再试。"


def _collect_safety_warnings(text: str) -> List[str]:
    return [msg for kws, msg in _SAFETY_RULES if any(k in text for k in kws)]


def _extract_display_images(
    hits: List[Dict[str, Any]], existing: Optional[List[Dict[str, Any]]] = None
) -> List[Dict[str, Any]]:
    images: List[Dict[str, Any]] = list(existing or [])
    seen = {im.get("url") for im in images if im.get("url")}
    for h in hits:
        url = h.get("imageUrl")
        if not url or url in seen:
            continue
        seen.add(url)
        dom = h.get("domain")
        images.append(
            {
                "id": str(h.get("id") or len(images) + 1),
                "url": str(url),
                "caption": str(h.get("title") or "知识库参考图鉴"),
                "source": str(h.get("citation") or h.get("sourceLabel") or "本地知识库"),
                "domain": dom if dom in ("fish", "flower") else "fish",
                "score": h.get("score"),
            }
        )
    return images[:6]


def _build_llm(model_name: str, temperature: float = 0.3) -> ChatOpenAI:
    cfg = runtime_config.snapshot()
    kwargs: Dict[str, Any] = {
        "base_url": cfg["llm_endpoint"],
        "api_key": cfg["llm_api_key"],
        "model": model_name,
        "temperature": temperature,
        "timeout": 120,
        "max_retries": 1,
    }
    if is_local_endpoint(cfg["llm_endpoint"]):
        kwargs["http_client"] = httpx.Client(trust_env=False, timeout=120)
        kwargs["http_async_client"] = httpx.AsyncClient(trust_env=False, timeout=120)
    return ChatOpenAI(**kwargs)


# ---- ReAct Tools ----


@tool
def search_knowledge_base(query: str) -> str:
    """检索本地 Qdrant 养护知识库（适用于换关键词二次检索观赏鱼/养花知识）。"""
    cfg = runtime_config.snapshot()
    hits = kb_store.search(query=query, domain="auto", top_k=cfg["top_k"])
    payload = [
        {
            "id": h.get("id"),
            "title": h.get("title"),
            "citation": h.get("citation"),
            "sourceLabel": h.get("sourceLabel"),
            "domain": h.get("domain"),
            "score": h.get("score"),
            "imageUrl": h.get("imageUrl"),
            "content": str(h.get("content") or "")[:600],
        }
        for h in hits
    ]
    return json.dumps({"hits": payload}, ensure_ascii=False)


@tool
def search_web(query: str) -> str:
    """联网搜索观赏鱼或植物养护最新资料，返回标题、链接与正文摘要。"""
    results = search_web_with_extract(query=query, max_results=4, fetch_top_n=2)
    return json.dumps({"results": results}, ensure_ascii=False)


@tool
def read_webpage(url: str) -> str:
    """抓取指定网页的正文 Markdown 内容，用于精读某篇具体教程或论坛帖。"""
    body = fetch_clean_markdown(url, max_chars=2000)
    return json.dumps(
        {"url": url, "content": body or "（未能提取该网页正文）"}, ensure_ascii=False
    )


_DOMAIN_LABELS = {"fish": "观赏鱼", "flower": "养花护植", "auto": "通用养护"}


# ---- Graph Nodes ----


def _node_analyze_input(state: AgentState) -> Dict[str, Any]:
    query = state["query"]
    image_b64 = state.get("image_base64")
    image_analysis = ""
    baidu_citations: List[str] = []
    steps = list(state.get("status_log") or [])

    if image_b64:
        cfg = runtime_config.snapshot()
        analysis_parts: List[str] = []

        baidu_hint = ""
        if is_baidu_vision_configured():
            try:
                b_res = identify_species_baidu_b64(
                    image_b64, domain=state.get("domain", "auto")
                )
                if b_res.get("ok") and b_res.get("summary"):
                    analysis_parts.append(f"【百度以图定种】{b_res['summary']}")
                    baidu_citations.extend(b_res.get("citations") or [])
                    top_names = "、".join(
                        f"{it['name']}({it['score']:.2f})"
                        for it in (b_res.get("items") or [])[:2]
                    )
                    baidu_hint = top_names
                    steps.append(f"百度以图定种命中：{top_names}")
                else:
                    steps.append(f"百度以图定种：{b_res.get('summary', '未命中')}")
            except Exception as exc:
                steps.append(f"百度以图定种异常跳过：{exc}")

        data_url = (
            image_b64
            if image_b64.startswith("data:")
            else f"data:image/jpeg;base64,{image_b64}"
        )
        try:
            vlm = _build_llm(cfg["vlm_model"], temperature=0.2)
            vlm_prompt = (
                f"百度以图定种候选物种：{baidu_hint}。请优先参考该物种识别结果，重点描述图片中生物的形态细节、体表症状与水质/环境特征，输出 3-5 个用于检索养护知识的中文关键词；切勿随意编造冲突物种。"
                if baidu_hint
                else "请简明识别图片中的观赏鱼或植物品种、核心症状/异常特征，以及可能的环境问题，输出 3-5 个便于知识库检索的中文关键词。"
            )
            msg = HumanMessage(
                content=[
                    {"type": "text", "text": f"{vlm_prompt} 用户问题：{query}"},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ]
            )
            resp = vlm.invoke([msg])
            vlm_text = str(resp.content or "").strip()
            if vlm_text:
                analysis_parts.append(f"【VLM 视觉特征】{vlm_text}")
        except Exception as exc:
            if not analysis_parts:
                analysis_parts.append(f"（图像识别跳过: {exc}）")

        image_analysis = "\n".join(analysis_parts)

    effective_domain, method, learned = _detect_domain(
        query,
        state.get("domain", "auto"),
        "" if image_analysis.startswith("（") else image_analysis,
    )
    dom_label = _DOMAIN_LABELS.get(effective_domain, effective_domain)
    method_desc = f"{method}，新增规则词：{'、'.join(learned)}" if learned else method

    if image_b64 and image_analysis and not image_analysis.startswith("（"):
        preview = image_analysis.replace("\n", " ")[:70]
        steps.append(f"领域：{dom_label}（{method_desc}）· 图像识别完成：{preview}...")
    elif image_b64:
        steps.append(f"领域：{dom_label}（{method_desc}）· 图像识别跳过，转入文本检索")
    else:
        steps.append(f"领域识别：{dom_label}（{method_desc}）· 准备检索本地 Qdrant 知识库")

    return {
        "effective_domain": effective_domain,
        "image_analysis": image_analysis,
        "citations": baidu_citations,
        "status_log": steps,
    }


def _node_retrieve_kb(state: AgentState) -> Dict[str, Any]:
    cfg = runtime_config.snapshot()
    search_query = state["query"]
    if state.get("image_analysis") and not state["image_analysis"].startswith("（"):
        search_query = f"{search_query}\n{state['image_analysis']}"

    hits = kb_store.search(
        query=search_query,
        domain=state.get("effective_domain", "auto"),
        top_k=cfg["top_k"],
    )
    top_score = float(hits[0]["score"]) if hits else 0.0
    embed_mode = hits[0].get("embedMode", "dense") if hits else "none"
    citations = list(dict.fromkeys(list(state.get("citations") or []) + [
        h["citation"] or h["title"]
        for h in hits
        if h.get("citation") or h.get("title")
    ]))
    display_images = _extract_display_images(hits)
    steps = list(state.get("status_log") or [])
    if hits:
        steps.append(
            f"本地 Qdrant 检索（{embed_mode}）：命中 {len(hits)} 条，最高 {top_score:.2f}"
        )
        for idx, h in enumerate(hits[:3], start=1):
            snippet = str(h.get("content") or "").replace("\n", " ").strip()[:80]
            steps.append(
                f"  ↳ 命中 [{idx}] 《{str(h.get('title') or '')[:24]}》({h.get('score', 0):.2f}) · 摘要：{snippet}..."
            )
    else:
        steps.append("本地 Qdrant 检索完成：暂无命中条目")

    return {
        "kb_hits": hits,
        "top_score": top_score,
        "citations": citations,
        "display_images": display_images,
        "status_log": steps,
    }


def _route_after_kb(state: AgentState) -> str:
    cfg = runtime_config.snapshot()
    if state.get("kb_hits") and float(state.get("top_score", 0.0)) >= cfg["text_strong_score"]:
        return "direct_answer"
    return "prepare_react"


def _build_system_prompt(allow_web: bool, has_kb: bool) -> str:
    tools_desc = (
        "可用工具：\n"
        "- `search_knowledge_base(query)`：换用不同关键词再次检索本地知识库；\n"
    )
    if allow_web:
        tools_desc += (
            "- `search_web(query)`：当本地知识库不足时联网检索（每次请只用 2～3 个核心中文词，切勿堆砌过长句子）；\n"
            "- `read_webpage(url)`：精读某篇高价值网页的正文。\n"
        )
    return (
        "你是 CareMate 多模态智能养护助手，专注观赏鱼养殖与家庭养花护植。\n"
        f"{tools_desc}\n"
        "回答规范：\n"
        "1. 若上下文中已有【百度以图定种】结果，物种定名请优先以百度识图结果为准，再用本地知识库或联网补充该物种的饲养/诊疗细节，切勿无视百度结果自行改判为其他无关物种；\n"
        "2. 若已有足够依据（或最多尝试 1～2 次精简关键词联网后仍无新结果），请立即停止调用工具，直接结合图像识别与专业养护知识给出结构化中文解答：原因分析 → 分步实操建议；\n"
        "3. 涉及用药或植物毒性时必须明确提示剂量核对与安全风险；\n"
        "4. 信息不足时请诚实说明需补充观察的指标，切勿编造引用。"
        + ("" if has_kb else "\n（注：当前本地知识库未命中高相关条目，请先用 2～3 个核心词尝试一次检索，无结果则直接专业作答。）")
    )


def _format_user_context(state: AgentState) -> HumanMessage:
    kb_hits = state.get("kb_hits") or []
    kb_context = "\n\n".join(
        f"[知识库 {idx + 1} | {h.get('citation') or h.get('title')} | 相关度={h.get('score', 0):.2f}]\n{h.get('content', '')}"
        for idx, h in enumerate(kb_hits)
    ) or "（本地知识库暂无高相关条目）"

    parts = [f"用户问题：{state['query']}"]
    if state.get("history_text"):
        parts.append(f"近期对话上下文：\n{state['history_text'][-1200:]}")
    if state.get("image_analysis"):
        parts.append(f"图像识别结果：\n{state['image_analysis']}")
    parts.append(f"【初始本地知识库检索结果】\n{kb_context}")
    text_prompt = "\n\n".join(parts)

    if state.get("image_base64"):
        data_url = (
            state["image_base64"]
            if state["image_base64"].startswith("data:")
            else f"data:image/jpeg;base64,{state['image_base64']}"
        )
        return HumanMessage(
            content=[
                {"type": "text", "text": text_prompt},
                {"type": "image_url", "image_url": {"url": data_url}},
            ]
        )
    return HumanMessage(content=text_prompt)


def _node_direct_answer(state: AgentState) -> Dict[str, Any]:
    cfg = runtime_config.snapshot()
    llm = _build_llm(cfg["llm_model"], temperature=0.3)
    sys_msg = SystemMessage(content=_build_system_prompt(False, True))
    human_msg = _format_user_context(state)
    resp = llm.invoke([sys_msg, human_msg])
    answer = str(resp.content or "").strip()
    steps = list(state.get("status_log") or [])
    steps.append(f"高相关度直出模式完成（模型：{cfg['llm_model'].split('/')[-1]}）")
    return {
        "answer": answer,
        "route_mode": "direct_rag",
        "safety_warnings": _collect_safety_warnings(f"{state['query']}\n{answer}"),
        "status_log": steps,
    }


def _node_prepare_react(state: AgentState) -> Dict[str, Any]:
    sys_msg = SystemMessage(
        content=_build_system_prompt(
            bool(state.get("allow_web", True)), bool(state.get("kb_hits"))
        )
    )
    human_msg = _format_user_context(state)
    steps = list(state.get("status_log") or [])
    steps.append("本地证据未达强命中阈值，进入 ReAct 多轮工具推理")
    return {
        "messages": [sys_msg, human_msg],
        "iteration": 0,
        "web_used": False,
        "status_log": steps,
    }


def _node_react_agent(state: AgentState) -> Dict[str, Any]:
    cfg = runtime_config.snapshot()
    max_iters = max(1, int(cfg.get("max_iterations", 3)))
    iteration = int(state.get("iteration", 0))
    allow_web = bool(state.get("allow_web", True))
    tools = (
        [search_knowledge_base, search_web, read_webpage]
        if allow_web
        else [search_knowledge_base]
    )
    llm = _build_llm(cfg["llm_model"], temperature=0.3)
    steps = list(state.get("status_log") or [])

    # Force final synthesis if max_iterations reached
    if iteration >= max_iters:
        final_prompt = HumanMessage(
            content=(
                "已达到最大工具调用次数，请立即停止调用任何工具，切勿输出 <tool_call>。"
                "请直接基于前面的图像识别结果、已有信息以及你的观赏鱼/植物养护专业知识，"
                "用清晰的结构化中文给出原因分析与分步处理建议。"
            )
        )
        resp = llm.invoke(list(state.get("messages") or []) + [final_prompt])
        answer = _clean_answer(str(resp.content or ""))
        route_mode = "web_react" if state.get("web_used") else (
            "fastapi_live" if state.get("kb_hits") else "cautious"
        )
        steps.append(f"达到最大推理轮次（{max_iters} 轮），完成最终综合回答")
        return {
            "messages": [resp],
            "answer": answer,
            "route_mode": route_mode,
            "safety_warnings": _collect_safety_warnings(f"{state['query']}\n{answer}"),
            "status_log": steps,
        }

    resp = llm.bind_tools(tools).invoke(list(state.get("messages") or []))
    tool_calls = getattr(resp, "tool_calls", None) or []
    if tool_calls:
        call_desc = "、".join(
            f"{tc['name']}({tc.get('args', {}).get('query') or tc.get('args', {}).get('url', '')})"
            for tc in tool_calls
        )
        steps.append(f"[第 {iteration + 1}/{max_iters} 轮] 模型请求工具：{call_desc[:90]}")
        return {"messages": [resp], "status_log": steps}

    answer = str(resp.content or "").strip()
    route_mode = "web_react" if state.get("web_used") else (
        "fastapi_live" if state.get("kb_hits") else "cautious"
    )
    steps.append(f"ReAct 推理完成（共 {iteration} 轮工具调用，模型：{cfg['llm_model'].split('/')[-1]}）")
    return {
        "messages": [resp],
        "answer": answer,
        "route_mode": route_mode,
        "safety_warnings": _collect_safety_warnings(f"{state['query']}\n{answer}"),
        "status_log": steps,
    }


def _route_react(state: AgentState) -> str:
    messages = state.get("messages") or []
    if not messages:
        return END
    last = messages[-1]
    cfg = runtime_config.snapshot()
    max_iters = max(1, int(cfg.get("max_iterations", 3)))
    if (
        isinstance(last, AIMessage)
        and getattr(last, "tool_calls", None)
        and int(state.get("iteration", 0)) < max_iters
    ):
        return "react_tools"
    return END


def _node_react_tools(state: AgentState) -> Dict[str, Any]:
    messages = state.get("messages") or []
    last = messages[-1]
    tool_calls = getattr(last, "tool_calls", None) or []
    tool_map = {
        "search_knowledge_base": search_knowledge_base,
        "search_web": search_web,
        "read_webpage": read_webpage,
    }

    new_tool_msgs: List[ToolMessage] = []
    citations = list(state.get("citations") or [])
    display_images = list(state.get("display_images") or [])
    kb_hits = list(state.get("kb_hits") or [])
    web_used = bool(state.get("web_used", False))
    steps = list(state.get("status_log") or [])
    summaries: List[str] = []

    seen_calls = list(state.get("seen_tool_calls") or [])
    iteration = int(state.get("iteration", 0)) + 1
    for tc in tool_calls:
        name = tc["name"]
        args = tc.get("args") or {}
        args_str = json.dumps(args, ensure_ascii=False)
        call_sig = f"{name}:{json.dumps(args, sort_keys=True, ensure_ascii=False)}"
        if call_sig in seen_calls:
            out_str = json.dumps(
                {
                    "note": "该完全相同的工具查询已执行过且无更多新结果，请更换不同关键词或立即停止调用工具，直接综合已有信息作答。"
                },
                ensure_ascii=False,
            )
            steps.append(f"  ↳ [第 {iteration} 轮] 拦截重复工具调用：{name}({args_str[:80]})")
            new_tool_msgs.append(
                ToolMessage(content=out_str, tool_call_id=tc["id"], name=name)
            )
            continue
        seen_calls.append(call_sig)
        steps.append(f"  ↳ [第 {iteration} 轮] 工具入参 {name}({args_str[:120]})")
        fn = tool_map.get(name)
        if not fn:
            out_str = json.dumps({"error": f"Unknown tool {name}"}, ensure_ascii=False)
            steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：未知工具 {name}")
        else:
            out_str = fn.invoke(args)
            try:
                parsed = json.loads(out_str)
            except Exception:
                parsed = {}

            if name == "search_knowledge_base":
                new_hits = parsed.get("hits") or []
                kb_hits.extend(new_hits)
                display_images = _extract_display_images(new_hits, display_images)
                for h in new_hits:
                    c = h.get("citation") or h.get("title")
                    if c:
                        citations.append(str(c))
                if new_hits:
                    previews = "；".join(
                        f"《{str(h.get('title') or '')[:16]}》({h.get('score', 0):.2f}): {str(h.get('content') or '').replace(chr(10), ' ')[:40]}..."
                        for h in new_hits[:2]
                    )
                    steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：知识库命中 {len(new_hits)} 条｜{previews}")
                else:
                    steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：知识库未命中新条目")
            elif name == "search_web":
                web_used = True
                w_res = parsed.get("results") or []
                for w in w_res:
                    if w.get("title") and w.get("url"):
                        citations.append(f"{w['title']} ({w['url']})")
                if w_res:
                    previews = "；".join(
                        f"《{str(w.get('title') or '')[:18]}》: {str(w.get('content') or w.get('snippet') or '').replace(chr(10), ' ')[:45]}..."
                        for w in w_res[:2]
                    )
                    steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：联网返回 {len(w_res)} 条｜{previews}")
                else:
                    steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：联网未返回有效结果")
            elif name == "read_webpage":
                web_used = True
                if parsed.get("url"):
                    citations.append(str(parsed["url"]))
                body = str(parsed.get("content") or "").replace("\n", " ").strip()
                steps.append(f"  ↳ [第 {iteration} 轮] 工具出参：提取正文 {len(body)} 字｜{body[:60]}...")

        new_tool_msgs.append(
            ToolMessage(content=out_str, tool_call_id=tc["id"], name=name)
        )

    return {
        "messages": new_tool_msgs,
        "citations": citations,
        "display_images": display_images,
        "kb_hits": kb_hits,
        "web_used": web_used,
        "iteration": iteration,
        "seen_tool_calls": seen_calls,
        "status_log": steps,
    }


def build_caremate_graph():
    builder = StateGraph(AgentState)
    builder.add_node("analyze_input", _node_analyze_input)
    builder.add_node("retrieve_kb", _node_retrieve_kb)
    builder.add_node("direct_answer", _node_direct_answer)
    builder.add_node("prepare_react", _node_prepare_react)
    builder.add_node("react_agent", _node_react_agent)
    builder.add_node("react_tools", _node_react_tools)

    builder.add_edge(START, "analyze_input")
    builder.add_edge("analyze_input", "retrieve_kb")
    builder.add_conditional_edges(
        "retrieve_kb",
        _route_after_kb,
        {"direct_answer": "direct_answer", "prepare_react": "prepare_react"},
    )
    builder.add_edge("direct_answer", END)
    builder.add_edge("prepare_react", "react_agent")
    builder.add_conditional_edges(
        "react_agent",
        _route_react,
        {"react_tools": "react_tools", END: END},
    )
    builder.add_edge("react_tools", "react_agent")
    return builder.compile()


caremate_graph = build_caremate_graph()


def run_caremate_agent(
    payload: Dict[str, Any],
    on_status: Optional[Callable[[str, List[str], int], None]] = None,
) -> Dict[str, Any]:
    """Execute the compiled LangGraph workflow and emit per-node status updates."""
    started = time.perf_counter()
    initial_state: AgentState = {
        "query": payload["text"],
        "domain": payload.get("domain", "auto"),
        "allow_web": bool(payload.get("allow_web", True)),
        "history_text": payload.get("history_text", ""),
        "image_base64": payload.get("image_base64"),
        "status_log": [],
        "messages": [],
    }

    final_state: Dict[str, Any] = dict(initial_state)
    emitted_count = 0
    for update in caremate_graph.stream(initial_state, stream_mode="updates"):
        for _node_name, node_out in update.items():
            if isinstance(node_out, dict):
                final_state.update(node_out)
                logs = node_out.get("status_log") or []
                if on_status and len(logs) > emitted_count:
                    elapsed_ms = int((time.perf_counter() - started) * 1000)
                    cits = list(dict.fromkeys(final_state.get("citations") or []))
                    for line in logs[emitted_count:]:
                        on_status(line, cits, elapsed_ms)
                    emitted_count = len(logs)

    duration_ms = int((time.perf_counter() - started) * 1000)
    return {
        "answer": final_state.get("answer", ""),
        "citations": list(dict.fromkeys(final_state.get("citations") or [])),
        "displayImages": final_state.get("display_images") or [],
        "safetyWarnings": final_state.get("safety_warnings") or [],
        "routeMode": final_state.get("route_mode", "fastapi_live"),
        "topScore": float(final_state.get("top_score", 0.0)),
        "durationMs": duration_ms,
    }
