from __future__ import annotations

import io
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir = tmp_path / "data"
    monkeypatch.setenv("ANT_LEDGER_DATA_DIR", str(data_dir))
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)

    # Rebind module-level paths so tests stay fully isolated from real user data
    import app.db as db_mod
    import app.main as main_mod
    import app.ocr_service as ocr_mod

    monkeypatch.setattr(db_mod, "DATA_DIR", data_dir)
    monkeypatch.setattr(db_mod, "UPLOAD_DIR", data_dir / "uploads")
    monkeypatch.setattr(db_mod, "DB_PATH", data_dir / "ledger.db")
    monkeypatch.setattr(ocr_mod, "UPLOAD_DIR", data_dir / "uploads")
    monkeypatch.setattr(main_mod, "UPLOAD_DIR", data_dir / "uploads")

    db_mod.init_db()
    with TestClient(main_mod.app) as c:
        yield c


def _make_receipt_image_bytes(lines: list[str]) -> bytes:
    img = Image.new("RGB", (680, 420), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    font = None
    for candidate in (
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "C:/Windows/Fonts/simsun.ttc",
    ):
        if os.path.exists(candidate):
            font = ImageFont.truetype(candidate, 28)
            break
    if font is None:
        font = ImageFont.load_default()

    y = 32
    for line in lines:
        draw.text((36, y), line, fill=(20, 20, 20), font=font)
        y += 52

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def test_health_and_network_qr(client: TestClient):
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    net = client.get("/api/network-info")
    assert net.status_code == 200
    body = net.json()
    assert "<svg" in body["qr_svg"]
    assert body["lan_url"].startswith("http://")


def test_settings_masking_and_update(client: TestClient):
    r = client.put(
        "/api/settings",
        json={
            "studio_name": "测试蚁巢屋",
            "llm_api_key": "sk-1234567890abcdef",
            "llm_model": "deepseek-reasoner",
            "product_models": ["石膏A款", "亚克力B款"],
        },
    )
    assert r.status_code == 200
    s = r.json()
    assert s["studio_name"] == "测试蚁巢屋"
    assert s["llm_api_key_configured"] is True
    assert "••••" in s["llm_api_key"]
    assert s["product_models"] == ["石膏A款", "亚克力B款"]

    # Updating other fields with masked key must NOT overwrite the real key
    r2 = client.put(
        "/api/settings",
        json={"llm_api_key": s["llm_api_key"], "llm_model": "deepseek-chat"},
    )
    assert r2.status_code == 200
    import app.db as db_mod

    unmasked = db_mod.get_settings(mask_keys=False)
    assert unmasked["llm_api_key"] == "sk-1234567890abcdef"
    assert unmasked["llm_model"] == "deepseek-chat"


def test_transactions_analytics_and_csv(client: TestClient):
    # Create equipment, material, shipping, loss, and sales
    txs = [
        {"tx_date": "2026-12-01", "direction": "expense", "category": "设备模具", "title": "硅胶模具", "amount": 200, "quantity": 1, "channel": "淘宝"},
        {"tx_date": "2026-12-02", "direction": "expense", "category": "原材料采购", "title": "石膏粉10kg", "material_tag": "石膏粉", "amount": 60, "shipping_fee": 6, "quantity": 2, "channel": "1688"},
        {"tx_date": "2026-12-05", "direction": "income", "category": "蚁巢售出", "title": "迷你石膏巢", "product_model": "迷你石膏巢", "amount": 180, "shipping_fee": 8, "quantity": 3, "channel": "闲鱼"},
        {"tx_date": "2026-12-06", "direction": "expense", "category": "售后损耗", "title": "运输破损补发", "amount": 20, "quantity": 1, "channel": "闲鱼"},
    ]
    batch = client.post("/api/transactions/batch", json={"items": txs})
    assert batch.status_code == 200
    assert batch.json()["created_count"] == 4

    ana = client.get("/api/analytics").json()
    s = ana["summary"]
    assert s["total_income"] == 180.0
    assert s["total_expense"] == 280.0
    assert s["equipment_expense"] == 200.0
    assert s["operating_expense"] == 80.0
    assert s["operating_profit"] == 100.0
    assert s["net_cashflow"] == -100.0
    assert s["nest_sold_qty"] == 3.0
    assert s["avg_nest_price"] == 60.0
    assert s["equipment_payback_pct"] == 50.0
    assert s["est_nests_to_payback"] == 3
    assert ana["model_ranking"][0]["model"] == "迷你石膏巢"

    # CSV export includes UTF-8 BOM and Chinese fields
    csv_resp = client.get("/api/export/csv")
    assert csv_resp.status_code == 200
    text = csv_resp.content.decode("utf-8-sig")
    assert "迷你石膏巢" in text
    assert "石膏粉10kg" in text

    # Edit & delete
    first_id = batch.json()["items"][0]["id"]
    upd = client.put(f"/api/transactions/{first_id}", json={"amount": 220})
    assert upd.status_code == 200
    assert upd.json()["amount"] == 220.0

    dl = client.delete(f"/api/transactions/{first_id}")
    assert dl.status_code == 200
    assert client.get("/api/transactions").json()["total"] == 3


def test_local_ocr_receipt_scan_and_text_parse(client: TestClient):
    img_bytes = _make_receipt_image_bytes(
        [
            "拼多多 订单详情",
            "高强度建筑石膏粉 5kg",
            "运费: ¥6.00",
            "实付款: ¥36.80",
            "2026-12-18 14:20",
        ]
    )
    resp = client.post(
        "/api/scan/image",
        files={"file": ("pdd_order.jpg", img_bytes, "image/jpeg")},
        data={"hint_direction": "auto"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["image_url"].startswith("/uploads/")
    assert body["ocr_raw"]  # RapidOCR actually extracted text
    parsed = body["parsed"]
    assert parsed["direction"] == "expense"
    assert parsed["amount"] == pytest.approx(36.8, abs=0.05)
    assert parsed["shipping_fee"] == pytest.approx(6.0, abs=0.05)
    assert parsed["channel"] == "拼多多"
    assert parsed["tx_date"] == "2026-12-18"

    # Also verify uploaded image is served back
    img_get = client.get(body["image_url"])
    assert img_get.status_code == 200

    # Text parse fallback
    t_resp = client.post(
        "/api/scan/text",
        json={"text": "今天闲鱼收到买家转账 +138.00元，卖出一个石膏亚克力套巢", "hint_direction": "auto"},
    )
    assert t_resp.status_code == 200
    tp = t_resp.json()["parsed"]
    assert tp["direction"] == "income"
    assert tp["amount"] == pytest.approx(138.0, abs=0.05)
    assert tp["channel"] == "闲鱼"


def test_demo_seed_and_business_context(client: TestClient):
    res = client.post("/api/demo/seed")
    assert res.status_code == 200
    assert res.json()["created_count"] == 15

    from app.ai_service import build_business_context

    ctx = build_business_context()
    assert "经营数据快照" in ctx
    assert "迷你石膏巢" in ctx
    assert "累计设备投入回本进度" in ctx
