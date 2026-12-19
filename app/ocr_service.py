from __future__ import annotations

import base64
import io
import re
import threading
import uuid
from datetime import date, datetime
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.db import UPLOAD_DIR

_ocr_lock = threading.Lock()
_ocr_engine: Any = None
_ocr_error: str | None = None


def save_uploaded_image(file_bytes: bytes, filename: str = "upload.jpg") -> tuple[str, Path, bytes]:
    """Fix EXIF orientation, downscale oversized phone photos, and persist as clean JPEG."""
    img = Image.open(io.BytesIO(file_bytes))
    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "L"):
        # Composite alpha onto white background so transparent screenshots OCR cleanly
        bg = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode == "RGBA":
            bg.paste(img, mask=img.split()[3])
        else:
            bg.paste(img.convert("RGB"))
        img = bg
    elif img.mode == "L":
        img = img.convert("RGB")

    max_side = 2048
    if max(img.size) > max_side:
        img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)

    out_buf = io.BytesIO()
    img.save(out_buf, format="JPEG", quality=88, optimize=True)
    processed_bytes = out_buf.getvalue()

    month_dir = datetime.now().strftime("%Y%m")
    target_dir = UPLOAD_DIR / month_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    file_id = f"{uuid.uuid4().hex[:12]}.jpg"
    abs_path = target_dir / file_id
    abs_path.write_bytes(processed_bytes)

    rel_path = f"{month_dir}/{file_id}"
    return rel_path, abs_path, processed_bytes


def image_bytes_to_data_url(image_bytes: bytes) -> str:
    b64 = base64.b64encode(image_bytes).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


def _get_ocr_engine() -> Any:
    global _ocr_engine, _ocr_error
    if _ocr_engine is not None:
        return _ocr_engine
    with _ocr_lock:
        if _ocr_engine is not None:
            return _ocr_engine
        try:
            from rapidocr_onnxruntime import RapidOCR

            _ocr_engine = RapidOCR()
            _ocr_error = None
            return _ocr_engine
        except Exception as exc:
            _ocr_error = f"本地 OCR 初始化失败: {exc}"
            raise RuntimeError(_ocr_error) from exc


def run_local_ocr(image_path_or_bytes: Path | bytes) -> dict[str, Any]:
    """Run local RapidOCR and reconstruct top-to-bottom, left-to-right reading lines."""
    engine = _get_ocr_engine()
    if isinstance(image_path_or_bytes, Path):
        result, _ = engine(str(image_path_or_bytes))
    else:
        result, _ = engine(image_path_or_bytes)

    if not result:
        return {"text": "", "lines": [], "avg_score": 0.0}

    # Each item in RapidOCR result: [box_4pts, text, score]
    items: list[tuple[float, float, str, float]] = []
    for entry in result:
        box, text, score = entry[0], str(entry[1]).strip(), float(entry[2])
        if not text:
            continue
        ys = [pt[1] for pt in box]
        xs = [pt[0] for pt in box]
        cy = sum(ys) / len(ys)
        min_x = min(xs)
        items.append((cy, min_x, text, score))

    # Group nearby Y coordinates onto the same visual line (e.g. label left, price right)
    items.sort(key=lambda x: (x[0], x[1]))
    grouped_lines: list[list[tuple[float, float, str, float]]] = []
    y_tol = 18.0
    for it in items:
        if not grouped_lines or abs(it[0] - grouped_lines[-1][0][0]) > y_tol:
            grouped_lines.append([it])
        else:
            grouped_lines[-1].append(it)

    lines: list[str] = []
    scores: list[float] = []
    for grp in grouped_lines:
        grp.sort(key=lambda x: x[1])
        lines.append("  ".join(x[2] for x in grp))
        scores.extend(x[3] for x in grp)

    avg_score = round(sum(scores) / len(scores), 3) if scores else 0.0
    return {
        "text": "\n".join(lines),
        "lines": lines,
        "avg_score": avg_score,
    }


def heuristic_parse_text(raw_text: str, hint_direction: str = "auto") -> dict[str, Any]:
    """Offline fallback parser when DeepSeek API Key is not configured yet."""
    text = raw_text or ""
    low = text.lower()

    # 1. Direction detection
    direction = hint_direction if hint_direction in ("income", "expense") else "expense"
    if hint_direction == "auto":
        income_kw = ["收款", "已收钱", "收入", "买家已付款", "卖出", "到账", "转账给你", "确认收货", "交易成功"]
        expense_kw = ["实付款", "实付", "应付", "拼多多", "1688", "阿里巴巴", "采购", "向商家付款", "支付成功", "石膏", "亚克力", "耗材"]
        inc_score = sum(1 for k in income_kw if k in text)
        exp_score = sum(1 for k in expense_kw if k in text)
        if re.search(r"\+\s*\d+(?:\.\d{1,2})?", text):
            inc_score += 2
        if inc_score > exp_score:
            direction = "income"
        else:
            direction = "expense"

    # 2. Amount extraction (prefer explicit paid/total labels)
    amount = 0.0
    priority_patterns = [
        r"(?:实付款|实付|合计|总计|应付|支付金额|收款金额|订单金额|共支付|成交价)[^\d]{0,8}[¥￥]?\s*(\d+(?:\.\d{1,2})?)",
        r"[¥￥]\s*(\d+(?:\.\d{1,2})?)",
        r"[+-]\s*(\d+\.\d{2})",
        r"(\d+\.\d{2})\s*元",
    ]
    for pat in priority_patterns:
        matches = re.findall(pat, text)
        if matches:
            vals = [float(m) for m in matches if 0.01 <= float(m) <= 500000]
            if vals:
                amount = vals[-1] if pat == priority_patterns[0] else max(vals)
                break

    # 3. Shipping fee
    shipping_fee = 0.0
    ship_m = re.search(r"(?:运费|邮费|快递费)[^\d]{0,6}[¥￥]?\s*(\d+(?:\.\d{1,2})?)", text)
    if ship_m:
        shipping_fee = float(ship_m.group(1))

    # 4. Date extraction
    tx_date = date.today().isoformat()
    date_m = re.search(r"(202\d)[-/年.](\d{1,2})[-/月.](\d{1,2})", text)
    if date_m:
        y, mo, d = int(date_m.group(1)), int(date_m.group(2)), int(date_m.group(3))
        try:
            tx_date = date(y, mo, d).isoformat()
        except ValueError:
            pass

    # 5. Channel detection
    channel = ""
    channel_map = [
        ("闲鱼", ["闲鱼", "xianyu"]),
        ("拼多多", ["拼多多", "pdd"]),
        ("1688", ["1688", "阿里巴巴", "批发"]),
        ("淘宝", ["淘宝", "天猫", "taobao"]),
        ("微信", ["微信", "转账", "收钱", "微信支付"]),
        ("小红书", ["小红书"]),
        ("抖音", ["抖音"]),
    ]
    for ch_name, kws in channel_map:
        if any(k in low for k in kws):
            channel = ch_name
            break

    # 6. Category & title guess
    category = "蚁巢售出" if direction == "income" else "原材料采购"
    if direction == "expense":
        if any(k in text for k in ["顺丰", "中通", "圆通", "韵达", "申通", "极兔", "菜鸟", "快递单", "寄件"]):
            category = "快递物流"
        elif any(k in text for k in ["纸箱", "气泡膜", "胶带", "泡沫箱", "包装盒"]):
            category = "包装耗材"
        elif any(k in text for k in ["打印机", "激光", "模具", "雕刻机", "电钻", "工具"]):
            category = "设备模具"
        elif any(k in text for k in ["退款", "补发", "破损", "赔付"]):
            category = "售后损耗"

    material_tag = ""
    if category == "原材料采购":
        for tag, kws in [
            ("石膏粉", ["石膏"]),
            ("亚克力板", ["亚克力", "有机玻璃"]),
            ("3D打印耗材", ["pla", "petg", "耗材", "线材", "树脂"]),
            ("磁铁/五金", ["磁铁", "螺丝", "钕铁硼", "合页"]),
            ("保湿棉/试管", ["试管", "保湿", "pva", "海绵", "滤棉"]),
            ("硅胶/模具", ["硅胶", "模具"]),
            ("胶水/颜料", ["胶水", "色精", "颜料", "氯仿"]),
        ]:
            if any(k in low for k in kws):
                material_tag = tag
                break

    first_meaningful = next(
        (line.strip()[:28] for line in text.splitlines() if len(line.strip()) >= 3),
        f"{channel}{category}" if channel else category,
    )

    return {
        "direction": direction,
        "category": category,
        "title": first_meaningful,
        "product_model": "",
        "material_tag": material_tag,
        "quantity": 1,
        "unit_price": round(amount, 2),
        "shipping_fee": round(shipping_fee, 2),
        "amount": round(amount, 2),
        "channel": channel,
        "tx_date": tx_date,
        "note": "",
        "confidence": "low" if amount == 0 else "medium",
        "ai_reason": "本地基础规则提取（未调用 DeepSeek，建议在设置页填入 API Key 获得更精准识别）",
    }
