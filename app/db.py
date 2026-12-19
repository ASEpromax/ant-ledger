from __future__ import annotations

import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Any, Iterator

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("ANT_LEDGER_DATA_DIR", str(BASE_DIR / "data")))
UPLOAD_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "ledger.db"

INCOME_CATEGORIES = [
    "蚁巢售出",
    "配件/耗材售出",
    "定制加价",
    "其他收入",
]

EXPENSE_CATEGORIES = [
    "原材料采购",
    "快递物流",
    "包装耗材",
    "设备模具",
    "售后损耗",
    "推广平台费",
    "其他支出",
]

DEFAULT_SETTINGS: dict[str, str] = {
    "studio_name": "蚁巢工坊记账",
    "llm_api_key": "",
    "llm_base_url": "https://api.deepseek.com",
    "llm_model": "deepseek-chat",
    "recognition_mode": "ocr_llm",  # ocr_llm | vision_llm
    "vision_api_key": "",
    "vision_base_url": "",
    "vision_model": "",
    "product_models": json.dumps(
        [
            "迷你石膏巢",
            "标准石膏巢",
            "亚克力平面巢",
            "3D打印立体巢",
            "石膏亚克力套巢",
            "定制款蚁巢",
        ],
        ensure_ascii=False,
    ),
    "channels": json.dumps(
        ["闲鱼", "微信", "小红书", "淘宝", "1688", "拼多多", "抖音", "线下/其他"],
        ensure_ascii=False,
    ),
    "material_tags": json.dumps(
        ["石膏粉", "亚克力板", "3D打印耗材", "磁铁/五金", "保湿棉/试管", "硅胶/模具", "纸箱/气泡膜", "胶水/颜料"],
        ensure_ascii=False,
    ),
}


def ensure_dirs(db_path: Path | None = None) -> Path:
    target = db_path or DB_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    return target


@contextmanager
def get_conn(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    target = ensure_dirs(db_path)
    conn = sqlite3.connect(str(target), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path | None = None) -> None:
    with get_conn(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                tx_date TEXT NOT NULL,
                direction TEXT NOT NULL CHECK(direction IN ('income', 'expense')),
                category TEXT NOT NULL,
                title TEXT NOT NULL,
                product_model TEXT NOT NULL DEFAULT '',
                material_tag TEXT NOT NULL DEFAULT '',
                quantity REAL NOT NULL DEFAULT 1,
                unit_price REAL NOT NULL DEFAULT 0,
                shipping_fee REAL NOT NULL DEFAULT 0,
                amount REAL NOT NULL,
                channel TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                image_path TEXT NOT NULL DEFAULT '',
                ocr_raw TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(tx_date);
            CREATE INDEX IF NOT EXISTS idx_tx_direction ON transactions(direction);
            CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category);

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                reasoning TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_chat_session ON chat_messages(session_id);
            """
        )
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
                (k, v),
            )


def now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# ---------------- Settings ----------------

def get_settings(db_path: Path | None = None, mask_keys: bool = False) -> dict[str, Any]:
    with get_conn(db_path) as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    raw = dict(DEFAULT_SETTINGS)
    for row in rows:
        raw[row["key"]] = row["value"]

    # Fallback to environment variable if DB key is empty
    env_ds_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    effective_llm_key = raw.get("llm_api_key", "").strip() or env_ds_key
    effective_vision_key = raw.get("vision_api_key", "").strip()

    result: dict[str, Any] = {
        "studio_name": raw.get("studio_name", "蚁巢工坊记账"),
        "llm_api_key": _mask_secret(effective_llm_key) if mask_keys else effective_llm_key,
        "llm_api_key_configured": bool(effective_llm_key),
        "llm_base_url": raw.get("llm_base_url", "https://api.deepseek.com").strip(),
        "llm_model": raw.get("llm_model", "deepseek-chat").strip(),
        "recognition_mode": raw.get("recognition_mode", "ocr_llm"),
        "vision_api_key": _mask_secret(effective_vision_key) if mask_keys else effective_vision_key,
        "vision_api_key_configured": bool(effective_vision_key),
        "vision_base_url": raw.get("vision_base_url", "").strip(),
        "vision_model": raw.get("vision_model", "").strip(),
        "product_models": _safe_json_list(raw.get("product_models", "[]")),
        "channels": _safe_json_list(raw.get("channels", "[]")),
        "material_tags": _safe_json_list(raw.get("material_tags", "[]")),
        "income_categories": INCOME_CATEGORIES,
        "expense_categories": EXPENSE_CATEGORIES,
    }
    return result


def update_settings(payload: dict[str, Any], db_path: Path | None = None) -> dict[str, Any]:
    allowed_scalar = {
        "studio_name",
        "llm_api_key",
        "llm_base_url",
        "llm_model",
        "recognition_mode",
        "vision_api_key",
        "vision_base_url",
        "vision_model",
    }
    allowed_list = {"product_models", "channels", "material_tags"}

    with get_conn(db_path) as conn:
        for k, v in payload.items():
            if k in allowed_scalar and v is not None:
                val = str(v).strip()
                # Ignore masked placeholder if user didn't change the key
                if k in ("llm_api_key", "vision_api_key") and "•" in val:
                    continue
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (k, val),
                )
            elif k in allowed_list and isinstance(v, list):
                cleaned = [str(x).strip() for x in v if str(x).strip()]
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (k, json.dumps(cleaned, ensure_ascii=False)),
                )
    return get_settings(db_path, mask_keys=True)


def _mask_secret(secret: str) -> str:
    if not secret:
        return ""
    if len(secret) <= 8:
        return "••••••••"
    return f"{secret[:4]}••••••{secret[-4:]}"


def _safe_json_list(raw: str) -> list[str]:
    try:
        data = json.loads(raw)
        return [str(x) for x in data] if isinstance(data, list) else []
    except Exception:
        return []


# ---------------- Transactions ----------------

def create_transaction(data: dict[str, Any], db_path: Path | None = None) -> dict[str, Any]:
    ts = now_iso()
    qty = max(float(data.get("quantity") or 1), 0.0)
    amount = round(float(data.get("amount") or 0), 2)
    shipping = round(max(float(data.get("shipping_fee") or 0), 0.0), 2)
    unit_price = round(float(data.get("unit_price") or (amount / qty if qty > 0 else amount)), 2)

    with get_conn(db_path) as conn:
        cur = conn.execute(
            """
            INSERT INTO transactions (
                tx_date, direction, category, title, product_model, material_tag,
                quantity, unit_price, shipping_fee, amount, channel, note,
                image_path, ocr_raw, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                (data.get("tx_date") or date.today().isoformat())[:10],
                data["direction"],
                data["category"],
                str(data.get("title") or "").strip() or data["category"],
                str(data.get("product_model") or "").strip(),
                str(data.get("material_tag") or "").strip(),
                qty,
                unit_price,
                shipping,
                amount,
                str(data.get("channel") or "").strip(),
                str(data.get("note") or "").strip(),
                str(data.get("image_path") or "").strip(),
                str(data.get("ocr_raw") or "").strip(),
                ts,
                ts,
            ),
        )
        tx_id = cur.lastrowid
        row = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    return dict(row)


def update_transaction(tx_id: int, data: dict[str, Any], db_path: Path | None = None) -> dict[str, Any] | None:
    editable = {
        "tx_date",
        "direction",
        "category",
        "title",
        "product_model",
        "material_tag",
        "quantity",
        "unit_price",
        "shipping_fee",
        "amount",
        "channel",
        "note",
        "image_path",
    }
    updates: list[str] = []
    params: list[Any] = []
    for k, v in data.items():
        if k in editable and v is not None:
            if k in ("amount", "shipping_fee", "unit_price"):
                v = round(float(v), 2)
            elif k == "quantity":
                v = max(float(v), 0.0)
            elif k == "tx_date":
                v = str(v)[:10]
            else:
                v = str(v).strip()
            updates.append(f"{k} = ?")
            params.append(v)

    if not updates:
        return get_transaction(tx_id, db_path)

    updates.append("updated_at = ?")
    params.append(now_iso())
    params.append(tx_id)

    with get_conn(db_path) as conn:
        conn.execute(f"UPDATE transactions SET {', '.join(updates)} WHERE id = ?", params)
        row = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    return dict(row) if row else None


def get_transaction(tx_id: int, db_path: Path | None = None) -> dict[str, Any] | None:
    with get_conn(db_path) as conn:
        row = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    return dict(row) if row else None


def delete_transaction(tx_id: int, db_path: Path | None = None) -> bool:
    with get_conn(db_path) as conn:
        cur = conn.execute("DELETE FROM transactions WHERE id = ?", (tx_id,))
    return cur.rowcount > 0


def list_transactions(
    *,
    start_date: str | None = None,
    end_date: str | None = None,
    direction: str | None = None,
    category: str | None = None,
    channel: str | None = None,
    product_model: str | None = None,
    search: str | None = None,
    limit: int = 200,
    offset: int = 0,
    db_path: Path | None = None,
) -> dict[str, Any]:
    clauses: list[str] = []
    params: list[Any] = []

    if start_date:
        clauses.append("tx_date >= ?")
        params.append(start_date[:10])
    if end_date:
        clauses.append("tx_date <= ?")
        params.append(end_date[:10])
    if direction in ("income", "expense"):
        clauses.append("direction = ?")
        params.append(direction)
    if category:
        clauses.append("category = ?")
        params.append(category)
    if channel:
        clauses.append("channel = ?")
        params.append(channel)
    if product_model:
        clauses.append("product_model = ?")
        params.append(product_model)
    if search:
        like = f"%{search.strip()}%"
        clauses.append("(title LIKE ? OR note LIKE ? OR product_model LIKE ? OR material_tag LIKE ? OR channel LIKE ?)")
        params.extend([like, like, like, like, like])

    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with get_conn(db_path) as conn:
        total = conn.execute(f"SELECT COUNT(*) AS c FROM transactions {where}", params).fetchone()["c"]
        rows = conn.execute(
            f"SELECT * FROM transactions {where} ORDER BY tx_date DESC, id DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()

    return {"total": total, "items": [dict(r) for r in rows]}


# ---------------- Analytics Engine ----------------

def get_analytics(
    start_date: str | None = None,
    end_date: str | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    clauses: list[str] = []
    params: list[Any] = []
    if start_date:
        clauses.append("tx_date >= ?")
        params.append(start_date[:10])
    if end_date:
        clauses.append("tx_date <= ?")
        params.append(end_date[:10])
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""

    with get_conn(db_path) as conn:
        rows = [dict(r) for r in conn.execute(
            f"SELECT * FROM transactions {where} ORDER BY tx_date ASC, id ASC",
            params,
        ).fetchall()]
        all_rows = [dict(r) for r in conn.execute(
            "SELECT direction, category, amount, quantity FROM transactions"
        ).fetchall()]

    total_income = 0.0
    total_expense = 0.0
    equipment_expense = 0.0
    material_expense = 0.0
    packaging_expense = 0.0
    loss_expense = 0.0
    logistics_total = 0.0

    income_count = 0
    expense_count = 0
    nest_sold_qty = 0.0
    nest_sales_revenue = 0.0

    exp_by_cat: dict[str, dict[str, Any]] = {}
    inc_by_cat: dict[str, dict[str, Any]] = {}
    model_stats: dict[str, dict[str, Any]] = {}
    inc_channels: dict[str, dict[str, Any]] = {}
    exp_channels: dict[str, dict[str, Any]] = {}
    mat_stats: dict[str, dict[str, Any]] = {}

    dates_seen = [r["tx_date"] for r in rows if r.get("tx_date")]
    group_monthly = False
    if len(dates_seen) >= 2:
        try:
            d0 = date.fromisoformat(min(dates_seen))
            d1 = date.fromisoformat(max(dates_seen))
            group_monthly = (d1 - d0).days > 92
        except ValueError:
            group_monthly = False

    trend_map: dict[str, dict[str, float]] = {}

    for r in rows:
        amt = float(r["amount"] or 0)
        ship = float(r["shipping_fee"] or 0)
        qty = float(r["quantity"] or 1)
        cat = r["category"]
        direction = r["direction"]
        channel = r["channel"] or "未标注"
        period = r["tx_date"][:7] if group_monthly else r["tx_date"][:10]

        bucket = trend_map.setdefault(
            period,
            {"income": 0.0, "expense": 0.0, "operating_expense": 0.0},
        )

        if direction == "income":
            total_income += amt
            income_count += 1
            bucket["income"] += amt

            entry = inc_by_cat.setdefault(cat, {"category": cat, "amount": 0.0, "count": 0})
            entry["amount"] += amt
            entry["count"] += 1

            ch = inc_channels.setdefault(channel, {"channel": channel, "amount": 0.0, "count": 0})
            ch["amount"] += amt
            ch["count"] += 1

            if cat in ("蚁巢售出", "定制加价") or r["product_model"]:
                if cat in ("蚁巢售出", "定制加价"):
                    nest_sold_qty += qty
                    nest_sales_revenue += amt
                m_name = r["product_model"] or "未标注款式"
                m = model_stats.setdefault(
                    m_name, {"model": m_name, "revenue": 0.0, "qty": 0.0, "orders": 0}
                )
                m["revenue"] += amt
                m["qty"] += qty
                m["orders"] += 1
        else:
            total_expense += amt
            expense_count += 1
            bucket["expense"] += amt

            if cat == "设备模具":
                equipment_expense += amt
            else:
                bucket["operating_expense"] += amt

            if cat == "原材料采购":
                material_expense += amt
                m_tag = r["material_tag"] or "通用原材料"
                mt = mat_stats.setdefault(m_tag, {"material_tag": m_tag, "amount": 0.0, "count": 0})
                mt["amount"] += amt
                mt["count"] += 1
            elif cat == "包装耗材":
                packaging_expense += amt
            elif cat == "售后损耗":
                loss_expense += amt

            if cat == "快递物流":
                logistics_total += amt
            elif ship > 0:
                logistics_total += ship

            entry = exp_by_cat.setdefault(cat, {"category": cat, "amount": 0.0, "count": 0})
            entry["amount"] += amt
            entry["count"] += 1

            ch = exp_channels.setdefault(channel, {"channel": channel, "amount": 0.0, "count": 0})
            ch["amount"] += amt
            ch["count"] += 1

    operating_expense = total_expense - equipment_expense
    operating_profit = total_income - operating_expense
    net_cashflow = total_income - total_expense
    gross_margin = round((operating_profit / total_income * 100.0), 1) if total_income > 0 else 0.0
    avg_order_value = round(total_income / income_count, 2) if income_count > 0 else 0.0
    avg_nest_price = round(nest_sales_revenue / nest_sold_qty, 2) if nest_sold_qty > 0 else 0.0
    loss_rate = round((loss_expense / total_income * 100.0), 1) if total_income > 0 else 0.0
    logistics_ratio = round((logistics_total / total_income * 100.0), 1) if total_income > 0 else 0.0

    # All-time equipment payback calculation
    all_inc = sum(float(r["amount"]) for r in all_rows if r["direction"] == "income")
    all_equip = sum(float(r["amount"]) for r in all_rows if r["direction"] == "expense" and r["category"] == "设备模具")
    all_opex = sum(float(r["amount"]) for r in all_rows if r["direction"] == "expense" and r["category"] != "设备模具")
    all_op_profit = all_inc - all_opex
    all_nest_qty = sum(
        float(r["quantity"] or 1)
        for r in all_rows
        if r["direction"] == "income" and r["category"] in ("蚁巢售出", "定制加价")
    )
    avg_profit_per_nest = (all_op_profit / all_nest_qty) if (all_nest_qty > 0 and all_op_profit > 0) else 0.0
    payback_pct = round((all_op_profit / all_equip * 100.0), 1) if all_equip > 0 else 0.0
    remaining_equip = max(all_equip - all_op_profit, 0.0)
    est_nests_to_payback = (
        int((remaining_equip / avg_profit_per_nest) + 0.999)
        if (remaining_equip > 0 and avg_profit_per_nest > 0)
        else 0
    )

    trend: list[dict[str, Any]] = []
    cum_profit = 0.0
    for period in sorted(trend_map.keys()):
        b = trend_map[period]
        p_profit = b["income"] - b["operating_expense"]
        cum_profit += p_profit
        trend.append(
            {
                "period": period,
                "income": round(b["income"], 2),
                "expense": round(b["expense"], 2),
                "operating_expense": round(b["operating_expense"], 2),
                "profit": round(p_profit, 2),
                "cumulative_profit": round(cum_profit, 2),
            }
        )

    def _finalize_breakdown(d: dict[str, dict[str, Any]], denom: float) -> list[dict[str, Any]]:
        items = sorted(d.values(), key=lambda x: x["amount"], reverse=True)
        for it in items:
            it["amount"] = round(it["amount"], 2)
            it["ratio"] = round((it["amount"] / denom * 100.0), 1) if denom > 0 else 0.0
        return items

    models_list = sorted(model_stats.values(), key=lambda x: x["revenue"], reverse=True)
    for m in models_list:
        m["revenue"] = round(m["revenue"], 2)
        m["qty"] = round(m["qty"], 2)
        m["avg_price"] = round(m["revenue"] / m["qty"], 2) if m["qty"] > 0 else 0.0

    return {
        "range": {"start_date": start_date or "", "end_date": end_date or "", "granularity": "month" if group_monthly else "day"},
        "summary": {
            "total_income": round(total_income, 2),
            "total_expense": round(total_expense, 2),
            "operating_expense": round(operating_expense, 2),
            "equipment_expense": round(equipment_expense, 2),
            "material_expense": round(material_expense, 2),
            "packaging_expense": round(packaging_expense, 2),
            "logistics_total": round(logistics_total, 2),
            "loss_expense": round(loss_expense, 2),
            "operating_profit": round(operating_profit, 2),
            "net_cashflow": round(net_cashflow, 2),
            "gross_margin": gross_margin,
            "income_count": income_count,
            "expense_count": expense_count,
            "nest_sold_qty": round(nest_sold_qty, 1),
            "avg_order_value": avg_order_value,
            "avg_nest_price": avg_nest_price,
            "loss_rate": loss_rate,
            "logistics_ratio": logistics_ratio,
            "all_time_count": len(all_rows),
            "all_time_equipment": round(all_equip, 2),
            "all_time_operating_profit": round(all_op_profit, 2),
            "equipment_payback_pct": payback_pct,
            "est_nests_to_payback": est_nests_to_payback,
        },
        "trend": trend,
        "expense_by_category": _finalize_breakdown(exp_by_cat, total_expense),
        "income_by_category": _finalize_breakdown(inc_by_cat, total_income),
        "model_ranking": models_list,
        "material_breakdown": _finalize_breakdown(mat_stats, material_expense),
        "channels": {
            "income": _finalize_breakdown(inc_channels, total_income),
            "expense": _finalize_breakdown(exp_channels, total_expense),
        },
    }


# ---------------- Chat Sessions ----------------

def list_chat_sessions(db_path: Path | None = None) -> list[dict[str, Any]]:
    with get_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM chat_sessions ORDER BY updated_at DESC, id DESC LIMIT 30"
        ).fetchall()
    return [dict(r) for r in rows]


def create_chat_session(title: str = "新经营对话", db_path: Path | None = None) -> dict[str, Any]:
    ts = now_iso()
    with get_conn(db_path) as conn:
        cur = conn.execute(
            "INSERT INTO chat_sessions (title, created_at, updated_at) VALUES (?, ?, ?)",
            (title[:60], ts, ts),
        )
        row = conn.execute("SELECT * FROM chat_sessions WHERE id = ?", (cur.lastrowid,)).fetchone()
    return dict(row)


def delete_chat_session(session_id: int, db_path: Path | None = None) -> bool:
    with get_conn(db_path) as conn:
        cur = conn.execute("DELETE FROM chat_sessions WHERE id = ?", (session_id,))
    return cur.rowcount > 0


def get_chat_messages(session_id: int, db_path: Path | None = None) -> list[dict[str, Any]]:
    with get_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id ASC",
            (session_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def append_chat_message(
    session_id: int,
    role: str,
    content: str,
    reasoning: str = "",
    update_title: str | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    ts = now_iso()
    with get_conn(db_path) as conn:
        cur = conn.execute(
            "INSERT INTO chat_messages (session_id, role, content, reasoning, created_at) VALUES (?, ?, ?, ?, ?)",
            (session_id, role, content, reasoning, ts),
        )
        if update_title:
            conn.execute(
                "UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?",
                (update_title[:40], ts, session_id),
            )
        else:
            conn.execute(
                "UPDATE chat_sessions SET updated_at = ? WHERE id = ?",
                (ts, session_id),
            )
        row = conn.execute("SELECT * FROM chat_messages WHERE id = ?", (cur.lastrowid,)).fetchone()
    return dict(row)
