"""LangGraph multi-modal RAG-Agent workflow powered by Ollama and Qdrant."""

from __future__ import annotations

import time
from typing import Any, Callable, Dict, List, Optional, TypedDict

import httpx
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, StateGraph

from app.config import is_local_endpoint, runtime_config
from app.kb_store import kb_store
from app.web_search import search_web_with_extract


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
    web_hits: List[Dict[str, str]]
    citations: List[str]
    safety_warnings: List[str]
    route_mode: str
    answer: str
    status_log: List[str]


_FISH_HINTS = ("鱼", "缸", "水质", "过滤", "硝化", "白点", "蒙眼", "水草", "七彩", "金鱼", "孔雀", "爆藻", "换水")
_FLOWER_HINTS = ("花", "叶", "土", "浇水", "施肥", "兰花", "绿萝", "多肉", "月季", "黄叶", "烂根", "红蜘蛛", "盆栽")
_SAFETY_RULES = [
    (("硫酸铜", "孔雀石绿", "福尔马林", "高锰酸钾", "敌百虫", "土霉素"), "涉及观赏鱼用药/化学药剂，请严格按水体公升数核对剂量，勿在主缸草缸直接过量下药。"),
    (("百草枯", "吡虫啉", "多菌灵", "氧化乐果", "呋喃丹"), "涉及园艺杀虫/杀菌剂，请在通风处配比使用，注意远离宠物与儿童。"),
    (("水仙", "滴水观音", "夹竹桃", "曼陀罗", "虎刺梅"), "部分观赏植物汁液或鳞茎具有毒性，修剪时建议佩戴手套并避免宠物误食。"),
]


def _detect_domain(query: str, requested: str) -> str:
    if requested in ("fish", "flower"):
        return requested
    fish_score = sum(1 for k in _FISH_HINTS if k in query)
    flower_score = sum(1 for k in _FLOWER_HINTS if k in query)
    if fish_score > flower_score:
        return "fish"
    if flower_score > fish_score:
        return "flower"
    return "auto"


def _collect_safety_warnings(text: str) -> List[str]:
    warnings: List[str] = []
    for keywords, msg in _SAFETY_RULES:
        if any(k in text for k in keywords):
            warnings.append(msg)
    return warnings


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


def _node_analyze_input(state: AgentState) -> Dict[str, Any]:
    query = state["query"]
    effective_domain = _detect_domain(query, state.get("domain", "auto"))
    image_b64 = state.get("image_base64")
    image_analysis = ""
    steps = list(state.get("status_log") or [])

    if image_b64:
        cfg = runtime_config.snapshot()
        data_url = (
            image_b64
            if image_b64.startswith("data:")
            else f"data:image/jpeg;base64,{image_b64}"
        )
        try:
            vlm = _build_llm(cfg["vlm_model"], temperature=0.2)
            msg = HumanMessage(
                content=[
                    {
                        "type": "text",
                        "text": (
                            "请简明识别图片中的观赏鱼或植物品种、核心症状/异常特征，以及可能的环境问题，"
                            "输出 3-5 个便于知识库检索的中文关键词。用户问题：" + query
                        ),
                    },
                    {"type": "image_url", "image_url": {"url": data_url}},
                ]
            )
            resp = vlm.invoke([msg])
            image_analysis = str(resp.content or "").strip()
            steps.append("已完成多模态图像特征识别")
        except Exception as exc:
            image_analysis = f"（图像识别跳过: {exc}）"
            steps.append("图像识别调用失败，降级为纯文本检索")
    else:
        steps.append(f"意图与领域识别完成（domain={effective_domain}）")

    return {
        "effective_domain": effective_domain,
        "image_analysis": image_analysis,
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
    citations = [
        h["citation"] or h["title"]
        for h in hits
        if h.get("citation") or h.get("title")
    ]
    steps = list(state.get("status_log") or [])
    steps.append(f"本地 Qdrant 检索完成（命中 {len(hits)} 条，最高相关度 {top_score:.2f}）")
    return {
        "kb_hits": hits,
        "top_score": top_score,
        "citations": citations,
        "status_log": steps,
    }


def _route_after_kb(state: AgentState) -> str:
    cfg = runtime_config.snapshot()
    allow_web = bool(state.get("allow_web", True))
    top_score = float(state.get("top_score", 0.0))
    if allow_web and (not state.get("kb_hits") or top_score < cfg["text_strong_score"]):
        return "web_search"
    return "generate_answer"


def _node_web_search(state: AgentState) -> Dict[str, Any]:
    domain = state.get("effective_domain", "auto")
    prefix = "观赏鱼 养鱼 " if domain == "fish" else "养花 植物养护 " if domain == "flower" else ""
    web_hits = search_web_with_extract(
        f"{prefix}{state['query']}".strip(), max_results=4, fetch_top_n=2
    )
    citations = list(state.get("citations") or [])
    for item in web_hits:
        label = item.get("title") or item.get("url")
        if label and item.get("url"):
            citations.append(f"{label} ({item['url']})")
    steps = list(state.get("status_log") or [])
    steps.append(f"联网检索与正文清洗完成（获取 {len(web_hits)} 条来源）")
    return {
        "web_hits": web_hits,
        "citations": citations,
        "status_log": steps,
    }


def _node_generate_answer(state: AgentState) -> Dict[str, Any]:
    cfg = runtime_config.snapshot()
    kb_hits = state.get("kb_hits") or []
    web_hits = state.get("web_hits") or []
    top_score = float(state.get("top_score", 0.0))

    if web_hits:
        route_mode = "web_react"
    elif top_score >= cfg["text_strong_score"] and kb_hits:
        route_mode = "direct_rag"
    elif kb_hits:
        route_mode = "fastapi_live"
    else:
        route_mode = "cautious"

    kb_context = "\n\n".join(
        f"[知识库 {idx + 1} | {h.get('citation') or h.get('title')} | 相关度={h.get('score', 0):.2f}]\n{h.get('content', '')}"
        for idx, h in enumerate(kb_hits)
    ) or "（本地知识库暂无高相关条目）"

    web_context = "\n\n".join(
        f"[联网来源 {idx + 1} | {w.get('title')} | {w.get('url')}]\n{w.get('content') or w.get('snippet', '')}"
        for idx, w in enumerate(web_hits)
    ) or "（本次未触发或无联网补充结果）"

    system_prompt = (
        "你是 CareMate 多模态智能养护助手，专注观赏鱼养殖与家庭养花护植。\n"
        "请结合【本地知识库】、【联网资料】与【图像分析】给出结构清晰、可实操的中文解答：\n"
        "1. 先给出直接判断与原因分析；\n"
        "2. 给出分步骤处理建议（水质/光照/温湿度/换水或修剪频次等）；\n"
        "3. 涉及用药或毒性时必须明确提示风险与安全剂量核对；\n"
        "4. 若信息不足以确诊，请诚实说明并列出需要补充观察的指标，切勿编造引用。"
    )

    user_parts = [f"用户问题：{state['query']}"]
    if state.get("history_text"):
        user_parts.append(f"近期对话上下文：\n{state['history_text'][-1200:]}")
    if state.get("image_analysis"):
        user_parts.append(f"图像识别结果：\n{state['image_analysis']}")
    user_parts.append(f"【本地知识库】\n{kb_context}")
    user_parts.append(f"【联网资料】\n{web_context}")
    prompt_text = "\n\n".join(user_parts)

    llm = _build_llm(cfg["llm_model"], temperature=0.3)
    if state.get("image_base64"):
        data_url = (
            state["image_base64"]
            if state["image_base64"].startswith("data:")
            else f"data:image/jpeg;base64,{state['image_base64']}"
        )
        human_msg = HumanMessage(
            content=[
                {"type": "text", "text": prompt_text},
                {"type": "image_url", "image_url": {"url": data_url}},
            ]
        )
    else:
        human_msg = HumanMessage(content=prompt_text)

    resp = llm.invoke([SystemMessage(content=system_prompt), human_msg])
    answer = str(resp.content or "").strip()
    warnings = _collect_safety_warnings(f"{state['query']}\n{answer}")
    steps = list(state.get("status_log") or [])
    steps.append("模型综合推理完成")

    return {
        "answer": answer,
        "route_mode": route_mode,
        "safety_warnings": warnings,
        "status_log": steps,
    }


def build_caremate_graph():
    builder = StateGraph(AgentState)
    builder.add_node("analyze_input", _node_analyze_input)
    builder.add_node("retrieve_kb", _node_retrieve_kb)
    builder.add_node("web_search", _node_web_search)
    builder.add_node("generate_answer", _node_generate_answer)

    builder.add_edge(START, "analyze_input")
    builder.add_edge("analyze_input", "retrieve_kb")
    builder.add_conditional_edges(
        "retrieve_kb",
        _route_after_kb,
        {"web_search": "web_search", "generate_answer": "generate_answer"},
    )
    builder.add_edge("web_search", "generate_answer")
    builder.add_edge("generate_answer", END)
    return builder.compile()


caremate_graph = build_caremate_graph()


def run_caremate_agent(
    payload: Dict[str, Any],
    on_status: Optional[Callable[[str, List[str], int], None]] = None,
) -> Dict[str, Any]:
    """Execute the compiled LangGraph workflow and optionally emit per-node statuses."""
    started = time.perf_counter()
    initial_state: AgentState = {
        "query": payload["text"],
        "domain": payload.get("domain", "auto"),
        "allow_web": bool(payload.get("allow_web", True)),
        "history_text": payload.get("history_text", ""),
        "image_base64": payload.get("image_base64"),
        "status_log": [],
    }

    final_state: Dict[str, Any] = dict(initial_state)
    for update in caremate_graph.stream(initial_state, stream_mode="updates"):
        for _node_name, node_out in update.items():
            if isinstance(node_out, dict):
                final_state.update(node_out)
                if on_status and node_out.get("status_log"):
                    elapsed_ms = int((time.perf_counter() - started) * 1000)
                    on_status(
                        node_out["status_log"][-1],
                        list(final_state.get("citations") or []),
                        elapsed_ms,
                    )

    duration_ms = int((time.perf_counter() - started) * 1000)
    return {
        "answer": final_state.get("answer", ""),
        "citations": list(dict.fromkeys(final_state.get("citations") or [])),
        "displayImages": [],
        "safetyWarnings": final_state.get("safety_warnings") or [],
        "routeMode": final_state.get("route_mode", "fastapi_live"),
        "topScore": float(final_state.get("top_score", 0.0)),
        "durationMs": duration_ms,
    }
