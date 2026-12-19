from __future__ import annotations

import json
import re
from datetime import date
from typing import Any, AsyncIterator

import httpx

from app.db import EXPENSE_CATEGORIES, INCOME_CATEGORIES, get_analytics, get_settings, list_transactions


def _normalize_base_url(url: str) -> str:
    cleaned = (url or "https://api.deepseek.com").strip().rstrip("/")
    if not cleaned.endswith("/v1") and "deepseek.com" not in cleaned:
        return cleaned
    return cleaned


def _chat_completions_url(base_url: str) -> str:
    base = (base_url or "https://api.deepseek.com").strip().rstrip("/")
    if base.endswith("/chat/completions"):
        return base
    if re.search(r"(/v\d+|/openai)$", base):
        return f"{base}/chat/completions"
    return f"{base}/v1/chat/completions"


def _build_parse_system_prompt(settings: dict[str, Any], hint_direction: str) -> str:
    models = settings.get("product_models") or []
    channels = settings.get("channels") or []
    materials = settings.get("material_tags") or []
    today = date.today().isoformat()

    hint_text = {
        "income": "用户明确提示：这是一笔【卖出/收入】账单。",
        "expense": "用户明确提示：这是一笔【采购/支出】账单。",
    }.get(hint_direction, "请根据文字/图片内容自动判断是【卖出/收入(income)】还是【采购/支出(expense)】。")

    return f"""你是一位专门服务“自制蚁巢手工作坊主”的精准记账解析助手。
今天日期是 {today}。
{hint_text}

你的任务是从用户上传的订单截图/收据/微信支付宝转账截图（或其 OCR 文本）中提取准确、结构化的记账信息，并严格返回 JSON 对象（不要输出 Markdown 代码块或其他多余说明）。

业务背景与提取规则：
1. direction 必须是 "income"（卖蚁巢/配件/定制收款）或 "expense"（买原材料/快递/包装/设备模具/售后补发退款等支出）。
2. category 必须严格从以下列表中选一个：
   - 当 direction == "income"：{json.dumps(INCOME_CATEGORIES, ensure_ascii=False)}
   - 当 direction == "expense"：{json.dumps(EXPENSE_CATEGORIES, ensure_ascii=False)}
3. amount（必填数字）：必须是最终【实付】或【实收】总金额（扣除满减/优惠券后的真实资金变动，且包含订单里一起付掉的运费）。不要把商品原价、划线价或订单号误当金额！
4. shipping_fee（数字，默认0）：如果订单明细中能看到邮费/运费金额，请填在这里（用于成本分析，不会重复计入总支出）；如果是纯快递单支出，category 选 "快递物流"，amount 和 shipping_fee 填同样金额。
5. quantity（数字，默认1）：购买或售出的件数。如果一张订单里有多种商品合并付款，quantity 可填总件数或 1，并在 title/note 中简述明细。
6. unit_price（数字）：单价（如无法确定则用 amount / quantity 保留2位小数）。
7. product_model（字符串）：仅当卖出蚁巢/定制蚁巢时填写款式名，优先匹配工坊常用款式：{json.dumps(models, ensure_ascii=False)}；若是新款式也可直接提炼简洁名称；若非蚁巢售出则留空 ""。
8. material_tag（字符串）：仅当 category == "原材料采购" 时填写，优先匹配：{json.dumps(materials, ensure_ascii=False)}；其他情况留空 ""。
9. channel（字符串）：优先匹配：{json.dumps(channels, ensure_ascii=False)}，看不出则留空 ""。
10. tx_date：格式 YYYY-MM-DD。若图中能看到付款/下单/成交日期则提取，否则填今天 {today}。
11. title：简洁明了的商品/交易标题（8~24字，例如“高强石膏粉 5kg + 脱模剂”、“迷你石膏巢 售出”）。
12. note：补充信息（规格、满减优惠、快递单号后4位、备注等），没有则留空 ""。
13. confidence：只能是 "high"、"medium" 或 "low"。
14. ai_reason：用一句简短中文说明你是如何判断收支方向与价格的。

严格返回如下 JSON 字段：
{{
  "direction": "expense",
  "category": "原材料采购",
  "title": "...",
  "product_model": "",
  "material_tag": "",
  "quantity": 1,
  "unit_price": 0,
  "shipping_fee": 0,
  "amount": 0,
  "channel": "",
  "tx_date": "{today}",
  "note": "",
  "confidence": "high",
  "ai_reason": "..."
}}"""


def _extract_json_obj(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    # Strip markdown fences if model ignored response_format
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    if fence:
        text = fence.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            text = text[start : end + 1]
    return json.loads(text)


def _sanitize_parsed_record(data: dict[str, Any], hint_direction: str) -> dict[str, Any]:
    direction = data.get("direction")
    if hint_direction in ("income", "expense"):
        direction = hint_direction
    if direction not in ("income", "expense"):
        direction = "expense"

    valid_cats = INCOME_CATEGORIES if direction == "income" else EXPENSE_CATEGORIES
    category = str(data.get("category") or "").strip()
    if category not in valid_cats:
        category = valid_cats[0]

    def _to_float(val: Any, default: float = 0.0) -> float:
        try:
            if isinstance(val, str):
                val = re.sub(r"[^\d.\-]", "", val)
            return round(abs(float(val)), 2)
        except Exception:
            return default

    amount = _to_float(data.get("amount"), 0.0)
    qty = _to_float(data.get("quantity"), 1.0)
    if qty <= 0:
        qty = 1.0
    shipping = _to_float(data.get("shipping_fee"), 0.0)
    unit_price = _to_float(data.get("unit_price"), 0.0)
    if unit_price <= 0 and amount > 0:
        unit_price = round(amount / qty, 2)

    tx_date = str(data.get("tx_date") or "").strip()[:10]
    try:
        date.fromisoformat(tx_date)
    except Exception:
        tx_date = date.today().isoformat()

    conf = str(data.get("confidence") or "medium").lower()
    if conf not in ("high", "medium", "low"):
        conf = "medium"

    return {
        "direction": direction,
        "category": category,
        "title": str(data.get("title") or category).strip()[:60],
        "product_model": str(data.get("product_model") or "").strip()[:40],
        "material_tag": str(data.get("material_tag") or "").strip()[:30],
        "quantity": qty,
        "unit_price": unit_price,
        "shipping_fee": shipping,
        "amount": amount,
        "channel": str(data.get("channel") or "").strip()[:24],
        "tx_date": tx_date,
        "note": str(data.get("note") or "").strip()[:200],
        "confidence": conf,
        "ai_reason": str(data.get("ai_reason") or "").strip()[:160],
    }


async def parse_text_with_llm(
    ocr_or_user_text: str,
    hint_direction: str = "auto",
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = settings or get_settings(mask_keys=False)
    api_key = cfg.get("llm_api_key", "").strip()
    if not api_key:
        raise ValueError("尚未配置 DeepSeek / 大模型 API Key")

    base_url = cfg.get("llm_base_url", "https://api.deepseek.com")
    # For structured JSON extraction, prefer fast chat model even if user picked reasoner for advisor
    model = cfg.get("llm_model", "deepseek-chat") or "deepseek-chat"
    parse_model = "deepseek-chat" if model == "deepseek-reasoner" and "deepseek" in base_url else model

    url = _chat_completions_url(base_url)
    payload: dict[str, Any] = {
        "model": parse_model,
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": _build_parse_system_prompt(cfg, hint_direction)},
            {"role": "user", "content": f"以下是票据/订单截图识别出的内容，请提取账单 JSON：\n\n{ocr_or_user_text}"},
        ],
    }
    if "reasoner" not in parse_model:
        payload["response_format"] = {"type": "json_object"}

    async with httpx.AsyncClient(timeout=45.0) as client:
        resp = await client.post(
            url,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json=payload,
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"大模型 API 返回错误 ({resp.status_code}): {resp.text[:300]}")
        body = resp.json()

    content = body["choices"][0]["message"]["content"]
    parsed = _extract_json_obj(content)
    return _sanitize_parsed_record(parsed, hint_direction)


async def parse_image_with_vision_llm(
    image_data_url: str,
    hint_direction: str = "auto",
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = settings or get_settings(mask_keys=False)
    api_key = (cfg.get("vision_api_key") or cfg.get("llm_api_key") or "").strip()
    base_url = (cfg.get("vision_base_url") or cfg.get("llm_base_url") or "").strip()
    model = (cfg.get("vision_model") or "").strip()
    if not api_key or not base_url or not model:
        raise ValueError("视觉直读模式需要在设置中填写视觉模型的 Base URL、API Key 和模型名")

    url = _chat_completions_url(base_url)
    payload = {
        "model": model,
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": _build_parse_system_prompt(cfg, hint_direction)},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "请识别这张购物/转账/收据图片，并严格输出 JSON 账单结构。"},
                    {"type": "image_url", "image_url": {"url": image_data_url}},
                ],
            },
        ],
    }

    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(
            url,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json=payload,
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"视觉模型 API 返回错误 ({resp.status_code}): {resp.text[:300]}")
        body = resp.json()

    content = body["choices"][0]["message"]["content"]
    parsed = _extract_json_obj(content)
    return _sanitize_parsed_record(parsed, hint_direction)


async def test_llm_connection(
    api_key: str,
    base_url: str,
    model: str,
) -> dict[str, Any]:
    if not api_key.strip():
        return {"ok": False, "message": "请先填写 API Key"}
    url = _chat_completions_url(base_url)
    payload = {
        "model": model.strip() or "deepseek-chat",
        "max_tokens": 16,
        "messages": [{"role": "user", "content": "请仅回复：OK"}],
    }
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                url,
                headers={"Authorization": f"Bearer {api_key.strip()}", "Content-Type": "application/json"},
                json=payload,
            )
        if resp.status_code >= 400:
            return {"ok": False, "message": f"连接失败 ({resp.status_code}): {resp.text[:200]}"}
        reply = resp.json()["choices"][0]["message"].get("content", "").strip()
        return {"ok": True, "message": f"连接成功！模型回复：{reply or 'OK'}"}
    except Exception as exc:
        return {"ok": False, "message": f"网络或配置异常: {exc}"}


def build_business_context(start_date: str | None = None, end_date: str | None = None) -> str:
    analytics = get_analytics(start_date=start_date, end_date=end_date)
    recent = list_transactions(start_date=start_date, end_date=end_date, limit=30)["items"]
    s = analytics["summary"]
    range_label = (
        f"{start_date or '起始'} 至 {end_date or '至今'}"
        if (start_date or end_date)
        else "全部历史"
    )

    lines = [
        f"【经营数据快照（统计区间：{range_label}）】",
        f"- 总营收：{s['total_income']:.2f} 元（收入笔数 {s['income_count']}，售出蚁巢 {s['nest_sold_qty']} 个，单均客单价 {s['avg_order_value']:.2f} 元，蚁巢均价 {s['avg_nest_price']:.2f} 元）",
        f"- 经营支出（不含大件设备）：{s['operating_expense']:.2f} 元（其中原材料 {s['material_expense']:.2f} 元，快递物流 {s['logistics_total']:.2f} 元，包装耗材 {s['packaging_expense']:.2f} 元，售后损耗 {s['loss_expense']:.2f} 元）",
        f"- 经营净利润：{s['operating_profit']:.2f} 元，经营毛利率：{s['gross_margin']:.1f}%",
        f"- 设备/模具投入（区间内）：{s['equipment_expense']:.2f} 元；含设备真实净现金流：{s['net_cashflow']:.2f} 元",
        f"- 物流占营收比：{s['logistics_ratio']:.1f}%；售后损耗占营收比：{s['loss_rate']:.1f}%",
    ]
    if s["all_time_equipment"] > 0:
        lines.append(
            f"- 累计设备投入回本进度：{s['equipment_payback_pct']:.1f}%（累计设备 {s['all_time_equipment']:.2f} 元，累计经营净利 {s['all_time_operating_profit']:.2f} 元，预计还需卖出约 {s['est_nests_to_payback']} 个巢回本）"
        )

    if analytics["expense_by_category"]:
        exp_str = "、".join(
            f"{x['category']} {x['amount']:.2f}元({x['ratio']}%)"
            for x in analytics["expense_by_category"]
        )
        lines.append(f"- 支出分类明细：{exp_str}")

    if analytics["model_ranking"]:
        mod_str = "、".join(
            f"{x['model']}({x['qty']}个/营收{x['revenue']:.2f}元/均价{x['avg_price']:.2f}元)"
            for x in analytics["model_ranking"][:10]
        )
        lines.append(f"- 各款式蚁巢销售排行：{mod_str}")

    if analytics["material_breakdown"]:
        mat_str = "、".join(
            f"{x['material_tag']} {x['amount']:.2f}元"
            for x in analytics["material_breakdown"][:10]
        )
        lines.append(f"- 原材料细分支出：{mat_str}")

    if analytics["channels"]["income"]:
        ch_str = "、".join(
            f"{x['channel']} {x['amount']:.2f}元({x['count']}单)"
            for x in analytics["channels"]["income"]
        )
        lines.append(f"- 销售渠道分布：{ch_str}")

    if recent:
        lines.append("\n【最近账目明细（最多30条）】")
        for r in recent:
            sign = "+" if r["direction"] == "income" else "-"
            extra = []
            if r["product_model"]:
                extra.append(f"款式:{r['product_model']}")
            if r["material_tag"]:
                extra.append(f"原料:{r['material_tag']}")
            if r["shipping_fee"] > 0:
                extra.append(f"含运费:{r['shipping_fee']}")
            if r["channel"]:
                extra.append(r["channel"])
            if r["note"]:
                extra.append(f"备注:{r['note']}")
            extra_s = f" ({' | '.join(extra)})" if extra else ""
            lines.append(
                f"- {r['tx_date']} [{r['category']}] {r['title']} {sign}¥{r['amount']:.2f} ×{r['quantity']}{extra_s}"
            )
    else:
        lines.append("\n（当前统计区间暂无账目记录，请提示用户先记几笔或上传截图，也可先回答通用的蚁巢创业经营问题。）")

    return "\n".join(lines)


async def stream_advisor_chat(
    history_messages: list[dict[str, str]],
    start_date: str | None = None,
    end_date: str | None = None,
    settings: dict[str, Any] | None = None,
) -> AsyncIterator[dict[str, str]]:
    """Yield SSE delta dicts: {'type': 'reasoning'|'content'|'error', 'text': '...'}."""
    cfg = settings or get_settings(mask_keys=False)
    api_key = cfg.get("llm_api_key", "").strip()
    if not api_key:
        yield {"type": "error", "text": "尚未配置 DeepSeek API Key，请先点击左侧/底部的『设置』填入您的 API Key。"}
        return

    base_url = cfg.get("llm_base_url", "https://api.deepseek.com")
    model = cfg.get("llm_model", "deepseek-chat") or "deepseek-chat"
    url = _chat_completions_url(base_url)

    context_text = build_business_context(start_date=start_date, end_date=end_date)
    system_prompt = (
        "你是一位既懂小微手工制造业（自制蚁巢、石膏/亚克力/3D打印手作）财务核算，又懂国内社交电商（闲鱼、小红书、微信私域、淘宝）运营的实战经营顾问。\n"
        "请严格基于下面提供的真实账本数据回答老板的问题，给出具体、量化、可落地的建议（如定价调整、包装运费压缩、原料批量采购、主力款式聚焦、损耗控制、现金流安全等）。\n"
        "回答风格要求：直接给结论和数字依据，条理清晰，使用简洁的 Markdown 列表或表格，不要说空话套话；如果数据量还很少，请坦诚说明样本量不足并给出下一步建议记录的数据。\n\n"
        f"{context_text}"
    )

    api_messages = [{"role": "system", "content": system_prompt}]
    for msg in history_messages[-14:]:
        api_messages.append({"role": msg["role"], "content": msg["content"]})

    payload: dict[str, Any] = {
        "model": model,
        "stream": True,
        "messages": api_messages,
    }
    if "reasoner" not in model:
        payload["temperature"] = 0.4

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            async with client.stream(
                "POST",
                url,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json=payload,
            ) as resp:
                if resp.status_code >= 400:
                    err_body = (await resp.aread()).decode("utf-8", errors="ignore")
                    yield {"type": "error", "text": f"DeepSeek API 调用失败 ({resp.status_code}): {err_body[:300]}"}
                    return

                async for line in resp.aiter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    chunk_str = line[5:].strip()
                    if chunk_str == "[DONE]":
                        break
                    try:
                        chunk = json.loads(chunk_str)
                        delta = chunk["choices"][0].get("delta", {})
                    except Exception:
                        continue
                    if delta.get("reasoning_content"):
                        yield {"type": "reasoning", "text": delta["reasoning_content"]}
                    if delta.get("content"):
                        yield {"type": "content", "text": delta["content"]}
    except Exception as exc:
        yield {"type": "error", "text": f"请求 DeepSeek 接口中断: {exc}"}
