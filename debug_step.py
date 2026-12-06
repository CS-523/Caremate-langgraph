"""Interactive single-step debugger for the CareMate LangGraph workflow.

Usage (run inside caremate_app env):
    # If uvicorn is currently running, use a separate Qdrant path to avoid lock conflict:
    CAREMATE_QDRANT_PATH=/tmp/debug_qdrant python debug_step.py -q "七彩神仙鱼水温多少合适？"

    # Non-interactive mode (print all steps without pausing):
    CAREMATE_QDRANT_PATH=/tmp/debug_qdrant python debug_step.py -q "绿萝黄叶怎么办" --auto
"""

from __future__ import annotations

import argparse
import base64
import json
import time
from pathlib import Path
from typing import Any, Dict, Optional


def _clip(text: Any, limit: int = 260) -> str:
    s = str(text or "").strip()
    return s if len(s) <= limit else f"{s[:limit]}... (共 {len(s)} 字)"


def _load_image_data_url(image_path: Optional[str]) -> Optional[str]:
    if not image_path:
        return None
    p = Path(image_path)
    if not p.is_file():
        raise FileNotFoundError(f"图片文件不存在: {image_path}")
    ext = p.suffix.lower().lstrip(".")
    mime = "image/png" if ext == "png" else "image/webp" if ext == "webp" else "image/jpeg"
    b64 = base64.b64encode(p.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}"


def _print_message(msg: Any) -> None:
    role = getattr(msg, "type", msg.__class__.__name__)
    content = getattr(msg, "content", "")
    if isinstance(content, list):
        content = " | ".join(
            part.get("text", "[image]") if isinstance(part, dict) else str(part)
            for part in content
        )
    print(f"    [{role}] {_clip(content, 220)}")
    tool_calls = getattr(msg, "tool_calls", None) or []
    for tc in tool_calls:
        print(f"      -> tool_call: {tc.get('name')}({json.dumps(tc.get('args', {}), ensure_ascii=False)})")


def main() -> None:
    parser = argparse.ArgumentParser(description="CareMate LangGraph 单步调试脚本")
    parser.add_argument("-q", "--query", default="七彩神仙鱼白点病怎么处理？", help="测试问题")
    parser.add_argument("-i", "--image", default=None, help="可选图片路径（启用多模态识图单步调试）")
    parser.add_argument("-d", "--domain", default="auto", choices=["auto", "fish", "flower"])
    parser.add_argument("--no-web", action="store_true", help="禁用联网搜索")
    parser.add_argument("--auto", action="store_true", help="自动连续执行，不等待回车")
    args = parser.parse_args()

    from app.agent_graph import AgentState, caremate_graph

    print("=== 1. LangGraph 流程图结构 (Mermaid) ===")
    print(caremate_graph.get_graph().draw_mermaid())

    image_b64 = _load_image_data_url(args.image)
    initial_state: AgentState = {
        "query": args.query,
        "domain": args.domain,
        "allow_web": not args.no_web,
        "history_text": "",
        "image_base64": image_b64,
        "status_log": [],
        "messages": [],
    }

    print(f"\n=== 2. 开始单步执行: {args.query!r} (domain={args.domain}, allow_web={not args.no_web}) ===")
    started = time.perf_counter()
    step_idx = 0
    seen_logs = 0
    final_state: Dict[str, Any] = dict(initial_state)

    for update in caremate_graph.stream(initial_state, stream_mode="updates"):
        for node_name, node_out in update.items():
            step_idx += 1
            elapsed = time.perf_counter() - started
            print(f"\n--- Step {step_idx}: 节点 `{node_name}` (+{elapsed:.2f}s) ---")
            if not isinstance(node_out, dict):
                print("  输出:", node_out)
                continue

            final_state.update(node_out)
            print("  更新字段:", list(node_out.keys()))

            logs = node_out.get("status_log") or []
            if len(logs) > seen_logs:
                print("  状态日志:")
                for line in logs[seen_logs:]:
                    print(f"    * {line}")
                seen_logs = len(logs)

            if "top_score" in node_out:
                print(f"  top_score: {node_out['top_score']:.4f}")

            if node_out.get("messages"):
                print("  本步新增消息 (Prompt / 模型输出 / 工具返回):")
                for m in node_out["messages"]:
                    _print_message(m)

            if not args.auto:
                cmd = input("\n[按回车进入下一节点，输入 q 退出] ").strip().lower()
                if cmd == "q":
                    print("已手动终止单步调试。")
                    return

    print("\n=== 3. 执行完成，最终结果 ===")
    print(f"route_mode: {final_state.get('route_mode')} | top_score: {final_state.get('top_score', 0):.4f}")
    print(f"citations ({len(final_state.get('citations') or [])}): {final_state.get('citations')}")
    print(f"displayImages: {len(final_state.get('display_images') or [])}")
    print(f"safetyWarnings: {final_state.get('safety_warnings')}")
    print("\n--- 最终回答 ---")
    print(final_state.get("answer", ""))


if __name__ == "__main__":
    main()
