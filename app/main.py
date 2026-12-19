from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import socket
from contextlib import asynccontextmanager
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import segno
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.ai_service import (
    parse_image_with_vision_llm,
    parse_text_with_llm,
    stream_advisor_chat,
    test_llm_connection,
)
from app.db import (
    BASE_DIR,
    EXPENSE_CATEGORIES,
    INCOME_CATEGORIES,
    UPLOAD_DIR,
    append_chat_message,
    create_chat_session,
    create_transaction,
    delete_chat_session,
    delete_transaction,
    ensure_dirs,
    get_analytics,
    get_chat_messages,
    get_settings,
    get_transaction,
    init_db,
    list_chat_sessions,
    list_transactions,
    update_settings,
    update_transaction,
)
from app.ocr_service import (
    heuristic_parse_text,
    image_bytes_to_data_url,
    run_local_ocr,
    save_uploaded_image,
)

STATIC_DIR = BASE_DIR / "static"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_dirs()
    init_db()
    yield


app = FastAPI(title="蚁巢工坊记账", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------- Pydantic Models ----------------

class TransactionIn(BaseModel):
    tx_date: str = Field(default_factory=lambda: date.today().isoformat())
    direction: str = Field(pattern="^(income|expense)$")
    category: str = Field(min_length=1, max_length=32)
    title: str = Field(min_length=1, max_length=80)
    product_model: str = ""
    material_tag: str = ""
    quantity: float = 1.0
    unit_price: float = 0.0
    shipping_fee: float = 0.0
    amount: float = Field(ge=0.0)
    channel: str = ""
    note: str = ""
    image_path: str = ""
    ocr_raw: str = ""


class TransactionUpdate(BaseModel):
    tx_date: str | None = None
    direction: str | None = Field(default=None, pattern="^(income|expense)$")
    category: str | None = None
    title: str | None = None
    product_model: str | None = None
    material_tag: str | None = None
    quantity: float | None = None
    unit_price: float | None = None
    shipping_fee: float | None = None
    amount: float | None = None
    channel: str | None = None
    note: str | None = None


class BatchTransactionIn(BaseModel):
    items: list[TransactionIn]


class TextParseIn(BaseModel):
    text: str = Field(min_length=1)
    hint_direction: str = "auto"


class SettingsUpdate(BaseModel):
    studio_name: str | None = None
    llm_api_key: str | None = None
    llm_base_url: str | None = None
    llm_model: str | None = None
    recognition_mode: str | None = None
    vision_api_key: str | None = None
    vision_base_url: str | None = None
    vision_model: str | None = None
    product_models: list[str] | None = None
    channels: list[str] | None = None
    material_tags: list[str] | None = None


class TestLLMIn(BaseModel):
    api_key: str = ""
    base_url: str = "https://api.deepseek.com"
    model: str = "deepseek-chat"
    use_saved_key: bool = False


class ChatStreamIn(BaseModel):
    session_id: int | None = None
    message: str = Field(min_length=1)
    start_date: str | None = None
    end_date: str | None = None


# ---------------- LAN & QR Helpers ----------------

def _ip_priority(ip: str) -> tuple[int, str]:
    """Rank real Wi-Fi/Ethernet LAN IPs ahead of VPN TUN (198.18.x) and VMware/WSL (.1) adapters."""
    parts = ip.split(".")
    if len(parts) != 4:
        return (99, ip)
    a, b, _c, d = (int(p) for p in parts)
    # Deprioritize TUN / fake-IP / benchmark ranges (e.g. Clash 198.18.0.1)
    if a == 198 and b in (18, 19):
        return (90, ip)
    is_virtual_gw = d == 1
    if a == 192 and b == 168:
        return (10 if not is_virtual_gw else 60, ip)
    if a == 10:
        return (20 if not is_virtual_gw else 65, ip)
    if a == 172 and 16 <= b <= 31:
        return (30 if not is_virtual_gw else 70, ip)
    if a == 100 and 64 <= b <= 127:
        return (40, ip)
    return (50, ip)


def _detect_lan_ips() -> list[str]:
    ips: list[str] = []
    for target in (("223.5.5.5", 80), ("8.8.8.8", 80)):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(target)
                ip = s.getsockname()[0]
                if ip and not ip.startswith("127.") and ip not in ips:
                    ips.append(ip)
                    break
        except Exception:
            continue

    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass

    if not ips:
        return ["127.0.0.1"]
    ips.sort(key=_ip_priority)
    return ips


def _make_qr_svg(url: str) -> str:
    qr = segno.make(url, error="m")
    buf = io.BytesIO()
    qr.save(buf, kind="svg", scale=6, border=2, dark="#1F1D1A", light="#FFFFFF", xmldecl=False)
    return buf.getvalue().decode("utf-8")


@app.get("/api/health")
def health():
    return {"status": "ok", "version": "1.0.0"}


@app.get("/api/network-info")
def network_info(request: Request, ip: str | None = Query(default=None)):
    port = int(os.environ.get("ANT_LEDGER_PORT", request.url.port or 8765))
    lan_ips = _detect_lan_ips()
    selected_ip = ip if (ip and ip in lan_ips) else lan_ips[0]
    lan_url = f"http://{selected_ip}:{port}"
    return {
        "port": port,
        "selected_ip": selected_ip,
        "lan_ips": lan_ips,
        "lan_url": lan_url,
        "local_url": f"http://127.0.0.1:{port}",
        "qr_svg": _make_qr_svg(lan_url),
    }


# ---------------- Settings ----------------

@app.get("/api/settings")
def api_get_settings():
    return get_settings(mask_keys=True)


@app.put("/api/settings")
def api_update_settings(body: SettingsUpdate):
    return update_settings(body.model_dump(exclude_none=True))


@app.post("/api/settings/test-llm")
async def api_test_llm(body: TestLLMIn):
    key = body.api_key.strip()
    if (not key or "•" in key or body.use_saved_key):
        saved = get_settings(mask_keys=False)
        key = saved.get("llm_api_key", "")
    return await test_llm_connection(key, body.base_url, body.model)


# ---------------- Scan & AI Parsing ----------------

@app.post("/api/scan/image")
async def api_scan_image(
    file: UploadFile = File(...),
    hint_direction: str = Form("auto"),
):
    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="上传的图片为空")
    if len(raw_bytes) > 20 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="单张图片不能超过 20MB")

    try:
        rel_path, abs_path, processed_bytes = await asyncio.to_thread(
            save_uploaded_image, raw_bytes, file.filename or "upload.jpg"
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"图片无法解析，请确认是常见图片格式: {exc}")

    cfg = get_settings(mask_keys=False)
    mode = cfg.get("recognition_mode", "ocr_llm")
    warning = ""
    ocr_text = ""
    ocr_score = 0.0
    used_engine = mode

    if mode == "vision_llm":
        try:
            data_url = image_bytes_to_data_url(processed_bytes)
            parsed = await parse_image_with_vision_llm(data_url, hint_direction, cfg)
            return {
                "image_path": rel_path,
                "image_url": f"/uploads/{rel_path}",
                "ocr_raw": "",
                "ocr_score": 1.0,
                "engine": "vision_llm",
                "warning": "",
                "parsed": parsed,
            }
        except Exception as exc:
            warning = f"视觉直读失败（{exc}），已自动回退至本地 OCR。"
            mode = "ocr_llm"

    # Default mode: Local free RapidOCR + DeepSeek semantic parsing
    try:
        ocr_res = await asyncio.to_thread(run_local_ocr, abs_path)
        ocr_text = ocr_res["text"]
        ocr_score = ocr_res["avg_score"]
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"本地 OCR 识别失败: {exc}")

    if not ocr_text.strip():
        parsed = heuristic_parse_text("", hint_direction)
        parsed["ai_reason"] = "图片中未识别到清晰文字，请手动核对填写金额与分类。"
        return {
            "image_path": rel_path,
            "image_url": f"/uploads/{rel_path}",
            "ocr_raw": "",
            "ocr_score": 0.0,
            "engine": "ocr_empty",
            "warning": "未在图片中识别到文字，建议裁剪订单价格区域后重试或手动填写。",
            "parsed": parsed,
        }

    if cfg.get("llm_api_key", "").strip():
        try:
            parsed = await parse_text_with_llm(ocr_text, hint_direction, cfg)
            used_engine = f"rapidocr+{cfg.get('llm_model', 'deepseek-chat')}"
        except Exception as exc:
            warning = f"DeepSeek 解析失败（{exc}），已改用本地规则预填，请核对。"
            parsed = heuristic_parse_text(ocr_text, hint_direction)
            used_engine = "rapidocr+heuristic"
    else:
        warning = "未填写 DeepSeek API Key，当前使用本地规则预填；去『设置』填好 Key 后准确率会大幅提升。"
        parsed = heuristic_parse_text(ocr_text, hint_direction)
        used_engine = "rapidocr+heuristic"

    return {
        "image_path": rel_path,
        "image_url": f"/uploads/{rel_path}",
        "ocr_raw": ocr_text,
        "ocr_score": ocr_score,
        "engine": used_engine,
        "warning": warning,
        "parsed": parsed,
    }


@app.post("/api/scan/text")
async def api_scan_text(body: TextParseIn):
    cfg = get_settings(mask_keys=False)
    warning = ""
    if cfg.get("llm_api_key", "").strip():
        try:
            parsed = await parse_text_with_llm(body.text, body.hint_direction, cfg)
            engine = cfg.get("llm_model", "deepseek-chat")
        except Exception as exc:
            warning = f"DeepSeek 解析失败（{exc}），已改用本地规则提取。"
            parsed = heuristic_parse_text(body.text, body.hint_direction)
            engine = "heuristic"
    else:
        warning = "尚未配置 DeepSeek API Key，已使用本地规则预填。"
        parsed = heuristic_parse_text(body.text, body.hint_direction)
        engine = "heuristic"

    return {"parsed": parsed, "engine": engine, "warning": warning}


# ---------------- Transactions CRUD & Export ----------------

@app.get("/api/transactions")
def api_list_transactions(
    start_date: str | None = None,
    end_date: str | None = None,
    direction: str | None = None,
    category: str | None = None,
    channel: str | None = None,
    product_model: str | None = None,
    search: str | None = None,
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
):
    return list_transactions(
        start_date=start_date,
        end_date=end_date,
        direction=direction,
        category=category,
        channel=channel,
        product_model=product_model,
        search=search,
        limit=limit,
        offset=offset,
    )


@app.post("/api/transactions")
def api_create_transaction(body: TransactionIn):
    return create_transaction(body.model_dump())


@app.post("/api/transactions/batch")
def api_batch_create_transactions(body: BatchTransactionIn):
    created = [create_transaction(item.model_dump()) for item in body.items]
    return {"created_count": len(created), "items": created}


@app.put("/api/transactions/{tx_id}")
def api_update_transaction(tx_id: int, body: TransactionUpdate):
    updated = update_transaction(tx_id, body.model_dump(exclude_none=True))
    if not updated:
        raise HTTPException(status_code=404, detail="记录不存在")
    return updated


@app.delete("/api/transactions/{tx_id}")
def api_delete_transaction(tx_id: int):
    existing = get_transaction(tx_id)
    if not existing:
        raise HTTPException(status_code=404, detail="记录不存在")
    delete_transaction(tx_id)
    # Remove orphaned image if no other record references it
    img_rel = existing.get("image_path") or ""
    if img_rel:
        img_file = UPLOAD_DIR / img_rel
        if img_file.exists():
            try:
                img_file.unlink()
            except OSError:
                pass
    return {"ok": True, "id": tx_id}


@app.get("/api/export/csv")
def api_export_csv(
    start_date: str | None = None,
    end_date: str | None = None,
    direction: str | None = None,
    category: str | None = None,
):
    data = list_transactions(
        start_date=start_date,
        end_date=end_date,
        direction=direction,
        category=category,
        limit=5000,
    )["items"]

    buf = io.StringIO()
    # UTF-8 BOM for clean Chinese display in Microsoft Excel
    buf.write("\ufeff")
    writer = csv.writer(buf)
    writer.writerow(
        [
            "ID",
            "日期",
            "收支方向",
            "分类",
            "标题/品名",
            "蚁巢款式",
            "原材料类型",
            "数量",
            "单价(元)",
            "含运费(元)",
            "实付/实收金额(元)",
            "渠道",
            "备注",
        ]
    )
    for r in data:
        writer.writerow(
            [
                r["id"],
                r["tx_date"],
                "收入" if r["direction"] == "income" else "支出",
                r["category"],
                r["title"],
                r["product_model"],
                r["material_tag"],
                r["quantity"],
                r["unit_price"],
                r["shipping_fee"],
                r["amount"],
                r["channel"],
                r["note"],
            ]
        )

    filename = f"ant-ledger-{date.today().isoformat()}.csv"
    return StreamingResponse(
        iter([buf.getvalue().encode("utf-8")]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------- Analytics ----------------

@app.get("/api/analytics")
def api_analytics(
    start_date: str | None = None,
    end_date: str | None = None,
):
    return get_analytics(start_date=start_date, end_date=end_date)


# ---------------- Demo Sample Data (Optional) ----------------

@app.post("/api/demo/seed")
def api_seed_demo():
    today = date.today()
    samples = [
        (-22, "expense", "设备模具", "定制硅胶蚁巢浇筑模具 3套", "", "硅胶/模具", 3, 120.0, 0, 360.0, "淘宝", "耐用模具，预计可灌注150+个"),
        (-20, "expense", "原材料采购", "高强度建筑石膏粉 10kg", "", "石膏粉", 2, 28.0, 6.0, 62.0, "1688", "含运费6元"),
        (-19, "expense", "原材料采购", "3mm高透亚克力切割板 20片", "", "亚克力板", 20, 4.8, 8.0, 104.0, "1688", "激光切好孔位"),
        (-18, "expense", "原材料采购", "强力钕铁硼磁铁 100颗 + 保湿试管", "", "磁铁/五金", 1, 45.5, 0, 45.5, "拼多多", "包邮"),
        (-17, "expense", "包装耗材", "加厚飞机盒50个 + 气泡柱卷", "", "纸箱/气泡膜", 1, 58.0, 0, 58.0, "1688", "单套包装约1.16元"),
        (-15, "income", "蚁巢售出", "迷你石膏巢（带磁吸盖板）", "迷你石膏巢", "", 2, 58.0, 6.0, 116.0, "闲鱼", "老客户一次买2个，包邮"),
        (-14, "expense", "快递物流", "中通寄件 2单", "", "", 2, 6.0, 12.0, 12.0, "线下/其他", "江浙沪首重"),
        (-12, "income", "蚁巢售出", "标准石膏巢 + 活动区套巢", "石膏亚克力套巢", "", 1, 138.0, 8.0, 138.0, "小红书", "引流成交"),
        (-10, "income", "蚁巢售出", "亚克力平面巢 6室款", "亚克力平面巢", "", 2, 79.0, 6.0, 158.0, "闲鱼", "自带保湿棉"),
        (-8, "expense", "售后损耗", "快递运输碎裂补发石膏巢", "迷你石膏巢", "", 1, 22.0, 7.0, 29.0, "闲鱼", "气泡膜垫薄了，后续加厚"),
        (-6, "income", "定制加价", "双层石膏套巢（定制刻字）", "定制款蚁巢", "", 1, 198.0, 10.0, 198.0, "微信", "群友定制"),
        (-4, "expense", "原材料采购", "PLA哑光灰3D打印耗材 2卷", "", "3D打印耗材", 2, 42.0, 0, 84.0, "拼多多", "做活动区外框"),
        (-3, "income", "蚁巢售出", "3D打印立体巢 现货", "3D打印立体巢", "", 2, 118.0, 8.0, 236.0, "微信", "蚁友群复购"),
        (-2, "expense", "快递物流", "菜鸟裹裹寄出 4单", "", "", 4, 7.5, 30.0, 30.0, "线下/其他", "外省运费偏高"),
        (-1, "income", "蚁巢售出", "标准石膏巢 经典款", "标准石膏巢", "", 3, 88.0, 6.0, 264.0, "小红书", "笔记爆了来3单"),
    ]
    created = []
    for delta, direction, cat, title, model, mat, qty, up, ship, amt, ch, note in samples:
        d = (today + timedelta(days=delta)).isoformat()
        created.append(
            create_transaction(
                {
                    "tx_date": d,
                    "direction": direction,
                    "category": cat,
                    "title": title,
                    "product_model": model,
                    "material_tag": mat,
                    "quantity": qty,
                    "unit_price": up,
                    "shipping_fee": ship,
                    "amount": amt,
                    "channel": ch,
                    "note": note,
                }
            )
        )
    return {"ok": True, "created_count": len(created)}


# ---------------- AI Advisor Chat ----------------

@app.get("/api/chat/sessions")
def api_list_chat_sessions():
    return {"items": list_chat_sessions()}


@app.post("/api/chat/sessions")
def api_create_chat_session():
    return create_chat_session("新经营对话")


@app.delete("/api/chat/sessions/{session_id}")
def api_delete_chat_session(session_id: int):
    ok = delete_chat_session(session_id)
    if not ok:
        raise HTTPException(status_code=404, detail="对话不存在")
    return {"ok": True}


@app.get("/api/chat/sessions/{session_id}/messages")
def api_get_chat_messages(session_id: int):
    return {"items": get_chat_messages(session_id)}


@app.post("/api/chat/stream")
async def api_chat_stream(body: ChatStreamIn):
    session_id = body.session_id
    is_new_session = False
    if not session_id:
        sess = create_chat_session(body.message[:28])
        session_id = sess["id"]
        is_new_session = True

    existing = get_chat_messages(session_id)
    update_title = body.message[:28] if (is_new_session or not existing) else None
    append_chat_message(session_id, "user", body.message, update_title=update_title)
    history = get_chat_messages(session_id)

    async def event_gen():
        yield f"data: {json.dumps({'type': 'meta', 'session_id': session_id}, ensure_ascii=False)}\n\n"
        full_content: list[str] = []
        full_reasoning: list[str] = []
        had_error = False

        async for chunk in stream_advisor_chat(
            [{"role": m["role"], "content": m["content"]} for m in history],
            start_date=body.start_date,
            end_date=body.end_date,
        ):
            if chunk["type"] == "content":
                full_content.append(chunk["text"])
            elif chunk["type"] == "reasoning":
                full_reasoning.append(chunk["text"])
            elif chunk["type"] == "error":
                had_error = True
            yield f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"

        final_text = "".join(full_content).strip()
        final_reason = "".join(full_reasoning).strip()
        if final_text and not had_error:
            append_chat_message(session_id, "assistant", final_text, reasoning=final_reason)

        yield f"data: {json.dumps({'type': 'done', 'session_id': session_id}, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------- Static & Uploads ----------------

@app.get("/uploads/{subpath:path}")
def serve_upload(subpath: str):
    target = (UPLOAD_DIR / subpath).resolve()
    upload_root = UPLOAD_DIR.resolve()
    if not str(target).startswith(str(upload_root)) or not target.is_file():
        raise HTTPException(status_code=404, detail="图片不存在")
    return FileResponse(target)


STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="root_static")
