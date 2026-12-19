// Standalone on-device engine for Android APK (IndexedDB + ML Kit Native OCR + Direct DeepSeek API)
// Keeps full feature parity with the Python FastAPI backend without needing a PC!

const DB_NAME = 'ant_ledger_standalone_v1';
const DB_VERSION = 1;

export const INCOME_CATEGORIES = ['蚁巢售出', '配件/耗材售出', '定制加价', '其他收入'];
export const EXPENSE_CATEGORIES = ['原材料采购', '快递物流', '包装耗材', '设备模具', '售后损耗', '推广平台费', '其他支出'];

const DEFAULT_SETTINGS = {
  studio_name: '蚁巢工坊记账',
  llm_api_key: '',
  llm_base_url: 'https://api.deepseek.com',
  llm_model: 'deepseek-chat',
  recognition_mode: 'ocr_llm',
  vision_api_key: '',
  vision_base_url: '',
  vision_model: '',
  product_models: ['迷你石膏巢', '标准石膏巢', '亚克力平面巢', '3D打印立体巢', '石膏亚克力套巢', '定制款蚁巢'],
  channels: ['闲鱼', '微信', '小红书', '淘宝', '1688', '拼多多', '抖音', '线下/其他'],
  material_tags: ['石膏粉', '亚克力板', '3D打印耗材', '磁铁/五金', '保湿棉/试管', '硅胶/模具', '纸箱/气泡膜', '胶水/颜料'],
};

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('transactions')) {
        db.createObjectStore('transactions', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('chat_sessions')) {
        db.createObjectStore('chat_sessions', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('chat_messages')) {
        const s = db.createObjectStore('chat_messages', { keyPath: 'id', autoIncrement: true });
        s.createIndex('session_id', 'session_id', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function idbAll(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(storeName, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).put(value);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbAdd(storeName, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).add(value);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, 'readwrite').objectStore(storeName).delete(key);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

function nowIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function todayIso() {
  return nowIso().slice(0, 10);
}

function maskSecret(secret) {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}••••••${secret.slice(-4)}`;
}

// ---------------- Settings ----------------

export async function localGetSettings(maskKeys = true) {
  const rows = await idbAll('settings');
  const raw = { ...DEFAULT_SETTINGS };
  for (const r of rows) raw[r.key] = r.value;

  const llmKey = String(raw.llm_api_key || '').trim();
  const visionKey = String(raw.vision_api_key || '').trim();
  return {
    studio_name: raw.studio_name || '蚁巢工坊记账',
    llm_api_key: maskKeys ? maskSecret(llmKey) : llmKey,
    llm_api_key_configured: Boolean(llmKey),
    llm_base_url: String(raw.llm_base_url || 'https://api.deepseek.com').trim(),
    llm_model: String(raw.llm_model || 'deepseek-chat').trim(),
    recognition_mode: raw.recognition_mode || 'ocr_llm',
    vision_api_key: maskKeys ? maskSecret(visionKey) : visionKey,
    vision_api_key_configured: Boolean(visionKey),
    vision_base_url: String(raw.vision_base_url || '').trim(),
    vision_model: String(raw.vision_model || '').trim(),
    product_models: Array.isArray(raw.product_models) ? raw.product_models : DEFAULT_SETTINGS.product_models,
    channels: Array.isArray(raw.channels) ? raw.channels : DEFAULT_SETTINGS.channels,
    material_tags: Array.isArray(raw.material_tags) ? raw.material_tags : DEFAULT_SETTINGS.material_tags,
    income_categories: INCOME_CATEGORIES,
    expense_categories: EXPENSE_CATEGORIES,
  };
}

export async function localUpdateSettings(payload) {
  const scalarKeys = new Set([
    'studio_name',
    'llm_api_key',
    'llm_base_url',
    'llm_model',
    'recognition_mode',
    'vision_api_key',
    'vision_base_url',
    'vision_model',
  ]);
  const listKeys = new Set(['product_models', 'channels', 'material_tags']);

  for (const [k, v] of Object.entries(payload || {})) {
    if (v === undefined || v === null) continue;
    if (scalarKeys.has(k)) {
      const s = String(v).trim();
      if ((k === 'llm_api_key' || k === 'vision_api_key') && s.includes('•')) continue;
      await idbPut('settings', { key: k, value: s });
    } else if (listKeys.has(k) && Array.isArray(v)) {
      const cleaned = v.map((x) => String(x).trim()).filter(Boolean);
      await idbPut('settings', { key: k, value: cleaned });
    }
  }
  return localGetSettings(true);
}

// ---------------- Transactions ----------------

export async function localCreateTransaction(data) {
  const ts = nowIso();
  const qty = Math.max(Number(data.quantity || 1), 0.01);
  const amount = Number(Number(data.amount || 0).toFixed(2));
  const shipping = Number(Math.max(Number(data.shipping_fee || 0), 0).toFixed(2));
  const unitPrice = Number((Number(data.unit_price) || (qty > 0 ? amount / qty : amount)).toFixed(2));

  const rec = {
    tx_date: String(data.tx_date || todayIso()).slice(0, 10),
    direction: data.direction === 'income' ? 'income' : 'expense',
    category: String(data.category || '').trim() || (data.direction === 'income' ? INCOME_CATEGORIES[0] : EXPENSE_CATEGORIES[0]),
    title: String(data.title || '').trim() || String(data.category || '账目'),
    product_model: String(data.product_model || '').trim(),
    material_tag: String(data.material_tag || '').trim(),
    quantity: qty,
    unit_price: unitPrice,
    shipping_fee: shipping,
    amount,
    channel: String(data.channel || '').trim(),
    note: String(data.note || '').trim(),
    image_path: String(data.image_path || '').trim(),
    ocr_raw: String(data.ocr_raw || '').trim(),
    created_at: ts,
    updated_at: ts,
  };
  const id = await idbAdd('transactions', rec);
  return { ...rec, id };
}

export async function localUpdateTransaction(id, patch) {
  const existing = await idbGet('transactions', Number(id));
  if (!existing) throw new Error('记录不存在');
  const next = { ...existing };
  for (const k of ['tx_date', 'direction', 'category', 'title', 'product_model', 'material_tag', 'quantity', 'unit_price', 'shipping_fee', 'amount', 'channel', 'note']) {
    if (patch[k] !== undefined && patch[k] !== null) {
      if (['amount', 'shipping_fee', 'unit_price'].includes(k)) next[k] = Number(Number(patch[k]).toFixed(2));
      else if (k === 'quantity') next[k] = Math.max(Number(patch[k]), 0.01);
      else if (k === 'tx_date') next[k] = String(patch[k]).slice(0, 10);
      else next[k] = String(patch[k]).trim();
    }
  }
  next.updated_at = nowIso();
  await idbPut('transactions', next);
  return next;
}

export async function localDeleteTransaction(id) {
  await idbDelete('transactions', Number(id));
  return { ok: true, id: Number(id) };
}

export async function localListTransactions(filters = {}) {
  let rows = await idbAll('transactions');
  if (filters.start_date) rows = rows.filter((r) => r.tx_date >= filters.start_date.slice(0, 10));
  if (filters.end_date) rows = rows.filter((r) => r.tx_date <= filters.end_date.slice(0, 10));
  if (filters.direction) rows = rows.filter((r) => r.direction === filters.direction);
  if (filters.category) rows = rows.filter((r) => r.category === filters.category);
  if (filters.channel) rows = rows.filter((r) => r.channel === filters.channel);
  if (filters.product_model) rows = rows.filter((r) => r.product_model === filters.product_model);
  if (filters.search) {
    const q = filters.search.trim().toLowerCase();
    rows = rows.filter((r) =>
      [r.title, r.note, r.product_model, r.material_tag, r.channel].some((f) => String(f || '').toLowerCase().includes(q))
    );
  }
  rows.sort((a, b) => (b.tx_date === a.tx_date ? b.id - a.id : b.tx_date.localeCompare(a.tx_date)));
  const total = rows.length;
  const limit = Number(filters.limit || 300);
  const offset = Number(filters.offset || 0);
  return { total, items: rows.slice(offset, offset + limit) };
}

// ---------------- Analytics Engine ----------------

export async function localGetAnalytics(startDate = '', endDate = '') {
  const allRows = await idbAll('transactions');
  let rows = allRows.slice();
  if (startDate) rows = rows.filter((r) => r.tx_date >= startDate.slice(0, 10));
  if (endDate) rows = rows.filter((r) => r.tx_date <= endDate.slice(0, 10));
  rows.sort((a, b) => (a.tx_date === b.tx_date ? a.id - b.id : a.tx_date.localeCompare(b.tx_date)));

  let totalIncome = 0, totalExpense = 0, equipmentExpense = 0, materialExpense = 0, packagingExpense = 0, lossExpense = 0, logisticsTotal = 0;
  let incomeCount = 0, expenseCount = 0, nestSoldQty = 0, nestSalesRevenue = 0;

  const expByCat = {}, incByCat = {}, modelStats = {}, incChannels = {}, expChannels = {}, matStats = {}, trendMap = {};

  const datesSeen = rows.map((r) => r.tx_date).filter(Boolean);
  let groupMonthly = false;
  if (datesSeen.length >= 2) {
    const d0 = new Date(datesSeen[0]);
    const d1 = new Date(datesSeen[datesSeen.length - 1]);
    groupMonthly = (d1 - d0) / 86400000 > 92;
  }

  for (const r of rows) {
    const amt = Number(r.amount || 0);
    const ship = Number(r.shipping_fee || 0);
    const qty = Number(r.quantity || 1);
    const cat = r.category;
    const ch = r.channel || '未标注';
    const period = groupMonthly ? r.tx_date.slice(0, 7) : r.tx_date.slice(0, 10);
    const bucket = (trendMap[period] ||= { income: 0, expense: 0, operating_expense: 0 });

    if (r.direction === 'income') {
      totalIncome += amt;
      incomeCount += 1;
      bucket.income += amt;

      const cObj = (incByCat[cat] ||= { category: cat, amount: 0, count: 0 });
      cObj.amount += amt; cObj.count += 1;

      const chObj = (incChannels[ch] ||= { channel: ch, amount: 0, count: 0 });
      chObj.amount += amt; chObj.count += 1;

      if (cat === '蚁巢售出' || cat === '定制加价' || r.product_model) {
        if (cat === '蚁巢售出' || cat === '定制加价') {
          nestSoldQty += qty;
          nestSalesRevenue += amt;
        }
        const mName = r.product_model || '未标注款式';
        const mObj = (modelStats[mName] ||= { model: mName, revenue: 0, qty: 0, orders: 0 });
        mObj.revenue += amt; mObj.qty += qty; mObj.orders += 1;
      }
    } else {
      totalExpense += amt;
      expenseCount += 1;
      bucket.expense += amt;
      if (cat === '设备模具') equipmentExpense += amt;
      else bucket.operating_expense += amt;

      if (cat === '原材料采购') {
        materialExpense += amt;
        const tag = r.material_tag || '通用原材料';
        const mObj = (matStats[tag] ||= { material_tag: tag, amount: 0, count: 0 });
        mObj.amount += amt; mObj.count += 1;
      } else if (cat === '包装耗材') packagingExpense += amt;
      else if (cat === '售后损耗') lossExpense += amt;

      if (cat === '快递物流') logisticsTotal += amt;
      else if (ship > 0) logisticsTotal += ship;

      const cObj = (expByCat[cat] ||= { category: cat, amount: 0, count: 0 });
      cObj.amount += amt; cObj.count += 1;

      const chObj = (expChannels[ch] ||= { channel: ch, amount: 0, count: 0 });
      chObj.amount += amt; chObj.count += 1;
    }
  }

  const operatingExpense = totalExpense - equipmentExpense;
  const operatingProfit = totalIncome - operatingExpense;
  const netCashflow = totalIncome - totalExpense;
  const grossMargin = totalIncome > 0 ? Number(((operatingProfit / totalIncome) * 100).toFixed(1)) : 0;
  const avgOrderValue = incomeCount > 0 ? Number((totalIncome / incomeCount).toFixed(2)) : 0;
  const avgNestPrice = nestSoldQty > 0 ? Number((nestSalesRevenue / nestSoldQty).toFixed(2)) : 0;
  const lossRate = totalIncome > 0 ? Number(((lossExpense / totalIncome) * 100).toFixed(1)) : 0;
  const logisticsRatio = totalIncome > 0 ? Number(((logisticsTotal / totalIncome) * 100).toFixed(1)) : 0;

  let allInc = 0, allEquip = 0, allOpex = 0, allNestQty = 0;
  for (const r of allRows) {
    const a = Number(r.amount || 0);
    if (r.direction === 'income') {
      allInc += a;
      if (r.category === '蚁巢售出' || r.category === '定制加价') allNestQty += Number(r.quantity || 1);
    } else if (r.category === '设备模具') allEquip += a;
    else allOpex += a;
  }
  const allOpProfit = allInc - allOpex;
  const avgProfitPerNest = allNestQty > 0 && allOpProfit > 0 ? allOpProfit / allNestQty : 0;
  const paybackPct = allEquip > 0 ? Number(((allOpProfit / allEquip) * 100).toFixed(1)) : 0;
  const remEquip = Math.max(allEquip - allOpProfit, 0);
  const estNests = remEquip > 0 && avgProfitPerNest > 0 ? Math.ceil(remEquip / avgProfitPerNest) : 0;

  let cumProfit = 0;
  const trend = Object.keys(trendMap)
    .sort()
    .map((period) => {
      const b = trendMap[period];
      const pProfit = b.income - b.operating_expense;
      cumProfit += pProfit;
      return {
        period,
        income: Number(b.income.toFixed(2)),
        expense: Number(b.expense.toFixed(2)),
        operating_expense: Number(b.operating_expense.toFixed(2)),
        profit: Number(pProfit.toFixed(2)),
        cumulative_profit: Number(cumProfit.toFixed(2)),
      };
    });

  const finalize = (obj, denom) =>
    Object.values(obj)
      .sort((a, b) => b.amount - a.amount)
      .map((it) => ({
        ...it,
        amount: Number(it.amount.toFixed(2)),
        ratio: denom > 0 ? Number(((it.amount / denom) * 100).toFixed(1)) : 0,
      }));

  const modelRanking = Object.values(modelStats)
    .sort((a, b) => b.revenue - a.revenue)
    .map((m) => ({
      ...m,
      revenue: Number(m.revenue.toFixed(2)),
      qty: Number(m.qty.toFixed(2)),
      avg_price: m.qty > 0 ? Number((m.revenue / m.qty).toFixed(2)) : 0,
    }));

  return {
    range: { start_date: startDate, end_date: endDate, granularity: groupMonthly ? 'month' : 'day' },
    summary: {
      total_income: Number(totalIncome.toFixed(2)),
      total_expense: Number(totalExpense.toFixed(2)),
      operating_expense: Number(operatingExpense.toFixed(2)),
      equipment_expense: Number(equipmentExpense.toFixed(2)),
      material_expense: Number(materialExpense.toFixed(2)),
      packaging_expense: Number(packagingExpense.toFixed(2)),
      logistics_total: Number(logisticsTotal.toFixed(2)),
      loss_expense: Number(lossExpense.toFixed(2)),
      operating_profit: Number(operatingProfit.toFixed(2)),
      net_cashflow: Number(netCashflow.toFixed(2)),
      gross_margin: grossMargin,
      income_count: incomeCount,
      expense_count: expenseCount,
      nest_sold_qty: Number(nestSoldQty.toFixed(1)),
      avg_order_value: avgOrderValue,
      avg_nest_price: avgNestPrice,
      loss_rate: lossRate,
      logistics_ratio: logisticsRatio,
      all_time_count: allRows.length,
      all_time_equipment: Number(allEquip.toFixed(2)),
      all_time_operating_profit: Number(allOpProfit.toFixed(2)),
      equipment_payback_pct: paybackPct,
      est_nests_to_payback: estNests,
    },
    trend,
    expense_by_category: finalize(expByCat, totalExpense),
    income_by_category: finalize(incByCat, totalIncome),
    model_ranking: modelRanking,
    material_breakdown: finalize(matStats, materialExpense),
    channels: {
      income: finalize(incChannels, totalIncome),
      expense: finalize(expChannels, totalExpense),
    },
  };
}

// ---------------- Image Resize, Native ML Kit OCR & AI Parsing ----------------

async function fileToResizedJpegDataUrl(file, maxSide = 1600, quality = 0.85) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  return canvas.toDataURL('image/jpeg', quality);
}

function chatCompletionsUrl(baseUrl) {
  const base = String(baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  if (base.endsWith('/chat/completions')) return base;
  if (/(\/v\d+|\/openai)$/.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

async function postJsonCrossOrigin(url, headers, bodyObj) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`API 返回错误 (${res.status}): ${text.slice(0, 260)}`);
    return JSON.parse(text);
  } catch (err) {
    // Fallback to Capacitor native HTTP plugin if a custom third-party relay blocks WebView CORS
    const capHttp = window.Capacitor?.Plugins?.CapacitorHttp;
    if (capHttp && err instanceof TypeError) {
      const resp = await capHttp.post({ url, headers, data: bodyObj });
      if (resp.status >= 400) {
        const msg = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
        throw new Error(`API 返回错误 (${resp.status}): ${msg.slice(0, 260)}`);
      }
      return typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data;
    }
    throw err;
  }
}

function buildParsePrompt(cfg, hintDirection) {
  const today = todayIso();
  const hint =
    hintDirection === 'income'
      ? '用户明确提示：这是一笔【卖出/收入】账单。'
      : hintDirection === 'expense'
        ? '用户明确提示：这是一笔【采购/支出】账单。'
        : '请自动判断是【卖出/收入(income)】还是【采购/支出(expense)】。';

  return `你是一位专门服务“自制蚁巢手工作坊主”的精准记账解析助手。今天是 ${today}。${hint}
请提取准确结构化记账信息，严格返回 JSON 对象（不要输出 Markdown 代码块）：
1. direction: "income" 或 "expense"
2. category: income 选 ${JSON.stringify(INCOME_CATEGORIES)}；expense 选 ${JSON.stringify(EXPENSE_CATEGORIES)}
3. amount: 最终实付/实收总金额（数字，扣除优惠后，包含同单支付的运费）
4. shipping_fee: 其中含有的邮费/运费（数字，没有填 0）
5. quantity: 数量（默认 1）；unit_price: 单价
6. product_model: 卖出蚁巢时优先匹配 ${JSON.stringify(cfg.product_models)}，否则 ""
7. material_tag: 原材料采购时优先匹配 ${JSON.stringify(cfg.material_tags)}，否则 ""
8. channel: 优先匹配 ${JSON.stringify(cfg.channels)}
9. tx_date: YYYY-MM-DD（无日期填 ${today}）
10. title: 简洁商品标题；note: 备注；confidence: "high"|"medium"|"low"；ai_reason: 一句话说明判断依据。`;
}

function extractJsonObj(raw) {
  let text = String(raw || '').trim();
  const fence = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  if (fence) text = fence[1];
  else {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s !== -1 && e > s) text = text.slice(s, e + 1);
  }
  return JSON.parse(text);
}

function sanitizeParsed(data, hintDirection) {
  let dir = hintDirection === 'income' || hintDirection === 'expense' ? hintDirection : data.direction;
  if (dir !== 'income' && dir !== 'expense') dir = 'expense';
  const validCats = dir === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
  const category = validCats.includes(data.category) ? data.category : validCats[0];
  const toNum = (v, def = 0) => {
    const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? Number(Math.abs(n).toFixed(2)) : def;
  };
  const amount = toNum(data.amount, 0);
  const qty = Math.max(toNum(data.quantity, 1), 0.01);
  const shipping = toNum(data.shipping_fee, 0);
  const unitPrice = toNum(data.unit_price, 0) || (amount > 0 ? Number((amount / qty).toFixed(2)) : 0);
  const rawDate = String(data.tx_date || '').slice(0, 10);
  const txDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayIso();
  const conf = ['high', 'medium', 'low'].includes(String(data.confidence).toLowerCase()) ? String(data.confidence).toLowerCase() : 'medium';

  return {
    direction: dir,
    category,
    title: String(data.title || category).trim().slice(0, 60),
    product_model: String(data.product_model || '').trim().slice(0, 40),
    material_tag: String(data.material_tag || '').trim().slice(0, 30),
    quantity: qty,
    unit_price: unitPrice,
    shipping_fee: shipping,
    amount,
    channel: String(data.channel || '').trim().slice(0, 24),
    tx_date: txDate,
    note: String(data.note || '').trim().slice(0, 200),
    confidence: conf,
    ai_reason: String(data.ai_reason || '').trim().slice(0, 160),
  };
}

export function heuristicParseText(rawText, hintDirection = 'auto') {
  const text = String(rawText || '');
  const low = text.toLowerCase();
  let dir = hintDirection === 'income' || hintDirection === 'expense' ? hintDirection : 'expense';
  if (hintDirection === 'auto') {
    const incScore = ['收款', '已收钱', '收入', '买家已付款', '卖出', '到账', '转账给你', '确认收货'].filter((k) => text.includes(k)).length + (/\+\s*\d+/.test(text) ? 2 : 0);
    const expScore = ['实付款', '实付', '应付', '拼多多', '1688', '阿里巴巴', '采购', '石膏', '亚克力', '耗材'].filter((k) => text.includes(k)).length;
    dir = incScore > expScore ? 'income' : 'expense';
  }

  let amount = 0;
  const pats = [
    /(?:实付款|实付|合计|总计|应付|支付金额|收款金额|订单金额|成交价)[^\d]{0,8}[¥￥]?\s*(\d+(?:\.\d{1,2})?)/g,
    /[¥￥]\s*(\d+(?:\.\d{1,2})?)/g,
    /[+-]\s*(\d+\.\d{2})/g,
    /(\d+\.\d{2})\s*元/g,
  ];
  for (let i = 0; i < pats.length; i++) {
    const vals = [...text.matchAll(pats[i])].map((m) => Number(m[1])).filter((v) => v >= 0.01 && v <= 500000);
    if (vals.length) {
      amount = i === 0 ? vals[vals.length - 1] : Math.max(...vals);
      break;
    }
  }
  const shipM = text.match(/(?:运费|邮费|快递费)[^\d]{0,6}[¥￥]?\s*(\d+(?:\.\d{1,2})?)/);
  const shipping = shipM ? Number(shipM[1]) : 0;

  let txDate = todayIso();
  const dm = text.match(/(202\d)[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (dm) txDate = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}`;

  let channel = '';
  for (const [name, kws] of [['闲鱼', ['闲鱼']], ['拼多多', ['拼多多', 'pdd']], ['1688', ['1688', '阿里巴巴']], ['淘宝', ['淘宝', '天猫']], ['微信', ['微信', '转账', '收钱']], ['小红书', ['小红书']], ['抖音', ['抖音']]]) {
    if (kws.some((k) => low.includes(k))) { channel = name; break; }
  }

  let category = dir === 'income' ? '蚁巢售出' : '原材料采购';
  if (dir === 'expense') {
    if (['顺丰', '中通', '圆通', '韵达', '极兔', '菜鸟', '寄件'].some((k) => text.includes(k))) category = '快递物流';
    else if (['纸箱', '气泡膜', '飞机盒', '胶带', '包装'].some((k) => text.includes(k))) category = '包装耗材';
    else if (['打印机', '模具', '激光', '雕刻机'].some((k) => text.includes(k))) category = '设备模具';
    else if (['退款', '补发', '破损', '赔付'].some((k) => text.includes(k))) category = '售后损耗';
  }

  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length >= 3)?.slice(0, 28) || `${channel}${category}`;
  return {
    direction: dir,
    category,
    title: firstLine,
    product_model: '',
    material_tag: '',
    quantity: 1,
    unit_price: Number(amount.toFixed(2)),
    shipping_fee: Number(shipping.toFixed(2)),
    amount: Number(amount.toFixed(2)),
    channel,
    tx_date: txDate,
    note: '',
    confidence: amount > 0 ? 'medium' : 'low',
    ai_reason: '本机规则预填（在设置中填入 DeepSeek API Key 后识别更精准）',
  };
}

async function callLlmParseText(text, hintDirection, cfg) {
  const baseUrl = cfg.llm_base_url || 'https://api.deepseek.com';
  const model = cfg.llm_model === 'deepseek-reasoner' && baseUrl.includes('deepseek') ? 'deepseek-chat' : cfg.llm_model || 'deepseek-chat';
  const payload = {
    model,
    temperature: 0.1,
    messages: [
      { role: 'system', content: buildParsePrompt(cfg, hintDirection) },
      { role: 'user', content: `以下是票据/订单截图识别出的内容，请提取账单 JSON：\n\n${text}` },
    ],
  };
  if (!model.includes('reasoner')) payload.response_format = { type: 'json_object' };
  const body = await postJsonCrossOrigin(
    chatCompletionsUrl(baseUrl),
    { Authorization: `Bearer ${cfg.llm_api_key}`, 'Content-Type': 'application/json' },
    payload
  );
  return sanitizeParsed(extractJsonObj(body.choices[0].message.content), hintDirection);
}

async function callVisionLlmParse(dataUrl, hintDirection, cfg) {
  const key = (cfg.vision_api_key || cfg.llm_api_key || '').trim();
  const baseUrl = (cfg.vision_base_url || cfg.llm_base_url || '').trim();
  const model = (cfg.vision_model || '').trim();
  if (!key || !baseUrl || !model) throw new Error('视觉直读模式需在设置中填写视觉模型地址、Key 和模型名');

  const body = await postJsonCrossOrigin(
    chatCompletionsUrl(baseUrl),
    { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    {
      model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: buildParsePrompt(cfg, hintDirection) },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请识别这张订单/转账/票据图片并严格返回 JSON 账单结构。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    }
  );
  return sanitizeParsed(extractJsonObj(body.choices[0].message.content), hintDirection);
}

export async function localScanImage(file, hintDirection = 'auto') {
  const dataUrl = await fileToResizedJpegDataUrl(file, 1600, 0.84);
  const thumbUrl = await fileToResizedJpegDataUrl(file, 900, 0.72);
  const cfg = await localGetSettings(false);
  let warning = '';

  if (cfg.recognition_mode === 'vision_llm') {
    try {
      const parsed = await callVisionLlmParse(dataUrl, hintDirection, cfg);
      return { image_path: thumbUrl, image_url: thumbUrl, ocr_raw: '', engine: 'vision_llm', warning: '', parsed };
    } catch (err) {
      warning = `视觉直读失败（${err.message}），已尝试手机本地离线 OCR。`;
    }
  }

  // Native Android offline ML Kit Chinese OCR plugin
  const nativeOcr = window.Capacitor?.Plugins?.LocalOcr;
  let ocrText = '';
  if (nativeOcr) {
    const res = await nativeOcr.recognize({ base64: dataUrl });
    ocrText = res?.text || '';
  } else {
    throw new Error('当前环境未检测到手机离线 OCR 插件，请在设置中切换到「多模态视觉大模型直读」或使用安卓 APK。');
  }

  if (!ocrText.trim()) {
    const parsed = heuristicParseText('', hintDirection);
    parsed.ai_reason = '图中未识别到清晰文字，请手动填写金额与分类。';
    return { image_path: thumbUrl, image_url: thumbUrl, ocr_raw: '', engine: 'mlkit_empty', warning: '未识别到文字，建议裁剪价格区域重试。', parsed };
  }

  if (cfg.llm_api_key) {
    try {
      const parsed = await callLlmParseText(ocrText, hintDirection, cfg);
      return { image_path: thumbUrl, image_url: thumbUrl, ocr_raw: ocrText, engine: `mlkit+${cfg.llm_model}`, warning, parsed };
    } catch (err) {
      warning = `DeepSeek 解析失败（${err.message}），已改用本机规则预填。`;
    }
  } else {
    warning = '未填写 DeepSeek API Key，当前用本机规则预填；去「设置」填入 Key 后识别更精准。';
  }

  return {
    image_path: thumbUrl,
    image_url: thumbUrl,
    ocr_raw: ocrText,
    engine: 'mlkit+heuristic',
    warning,
    parsed: heuristicParseText(ocrText, hintDirection),
  };
}

export async function localScanText(text, hintDirection = 'auto') {
  const cfg = await localGetSettings(false);
  if (cfg.llm_api_key) {
    try {
      const parsed = await callLlmParseText(text, hintDirection, cfg);
      return { parsed, engine: cfg.llm_model, warning: '' };
    } catch (err) {
      return { parsed: heuristicParseText(text, hintDirection), engine: 'heuristic', warning: `DeepSeek 解析失败（${err.message}），已用本机规则提取。` };
    }
  }
  return { parsed: heuristicParseText(text, hintDirection), engine: 'heuristic', warning: '未填写 DeepSeek API Key，已用本机规则预填。' };
}

export async function localTestLlm(body) {
  const cfg = await localGetSettings(false);
  const key = !body.api_key || body.api_key.includes('•') || body.use_saved_key ? cfg.llm_api_key : body.api_key.trim();
  if (!key) return { ok: false, message: '请先填写 API Key' };
  try {
    const resp = await postJsonCrossOrigin(
      chatCompletionsUrl(body.base_url || cfg.llm_base_url),
      { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      { model: body.model || 'deepseek-chat', max_tokens: 16, messages: [{ role: 'user', content: '请仅回复：OK' }] }
    );
    const reply = resp?.choices?.[0]?.message?.content?.trim() || 'OK';
    return { ok: true, message: `连接成功！模型回复：${reply}` };
  } catch (err) {
    return { ok: false, message: `连接失败：${err.message}` };
  }
}

// ---------------- Chat & Streaming Advisor ----------------

export async function localListChatSessions() {
  const rows = await idbAll('chat_sessions');
  rows.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '') || b.id - a.id);
  return { items: rows.slice(0, 30) };
}

export async function localCreateChatSession(title = '新经营对话') {
  const ts = nowIso();
  const rec = { title: title.slice(0, 40), created_at: ts, updated_at: ts };
  const id = await idbAdd('chat_sessions', rec);
  return { ...rec, id };
}

export async function localDeleteChatSession(sessionId) {
  const sid = Number(sessionId);
  await idbDelete('chat_sessions', sid);
  const msgs = await idbAll('chat_messages');
  for (const m of msgs) {
    if (m.session_id === sid) await idbDelete('chat_messages', m.id);
  }
  return { ok: true };
}

export async function localGetChatMessages(sessionId) {
  const sid = Number(sessionId);
  const msgs = (await idbAll('chat_messages')).filter((m) => m.session_id === sid);
  msgs.sort((a, b) => a.id - b.id);
  return { items: msgs };
}

async function localAppendMessage(sessionId, role, content, reasoning = '', newTitle = null) {
  const ts = nowIso();
  await idbAdd('chat_messages', { session_id: sessionId, role, content, reasoning, created_at: ts });
  const sess = await idbGet('chat_sessions', sessionId);
  if (sess) {
    sess.updated_at = ts;
    if (newTitle) sess.title = newTitle.slice(0, 40);
    await idbPut('chat_sessions', sess);
  }
}

async function buildLocalBusinessContext(startDate, endDate) {
  const a = await localGetAnalytics(startDate || '', endDate || '');
  const recent = (await localListTransactions({ start_date: startDate || '', end_date: endDate || '', limit: 30 })).items;
  const s = a.summary;
  const rangeLbl = startDate || endDate ? `${startDate || '起始'} 至 ${endDate || '至今'}` : '全部历史';
  const lines = [
    `【经营数据快照（区间：${rangeLbl}）】`,
    `- 总营收：${s.total_income.toFixed(2)} 元（收入 ${s.income_count} 笔，售出蚁巢 ${s.nest_sold_qty} 个，单均客单价 ${s.avg_order_value.toFixed(2)} 元，蚁巢均价 ${s.avg_nest_price.toFixed(2)} 元）`,
    `- 经营支出（不含设备）：${s.operating_expense.toFixed(2)} 元（原料 ${s.material_expense.toFixed(2)}、物流 ${s.logistics_total.toFixed(2)}、包装 ${s.packaging_expense.toFixed(2)}、损耗 ${s.loss_expense.toFixed(2)}）`,
    `- 经营净利润：${s.operating_profit.toFixed(2)} 元，毛利率：${s.gross_margin}%；设备模具投入：${s.equipment_expense.toFixed(2)} 元；真实净现金流：${s.net_cashflow.toFixed(2)} 元`,
    `- 物流占比：${s.logistics_ratio}%；售后损耗率：${s.loss_rate}%`,
  ];
  if (s.all_time_equipment > 0) {
    lines.push(`- 累计设备回本进度：${s.equipment_payback_pct}%（累计设备 ${s.all_time_equipment.toFixed(2)} 元，预计还需卖约 ${s.est_nests_to_payback} 个巢回本）`);
  }
  if (a.model_ranking.length) {
    lines.push('- 款式销售排行：' + a.model_ranking.slice(0, 10).map((x) => `${x.model}(${x.qty}个/¥${x.revenue}/均价¥${x.avg_price})`).join('、'));
  }
  if (recent.length) {
    lines.push('\n【最近账目明细】');
    for (const r of recent) {
      lines.push(`- ${r.tx_date} [${r.category}] ${r.title} ${r.direction === 'income' ? '+' : '-'}¥${r.amount.toFixed(2)} ×${r.quantity}${r.product_model ? ` 款式:${r.product_model}` : ''}${r.channel ? ` ${r.channel}` : ''}`);
    }
  }
  return lines.join('\n');
}

export async function localStreamAdvisorChat(payload, handlers = {}) {
  let sid = payload.session_id;
  let isNew = false;
  if (!sid) {
    const sess = await localCreateChatSession(payload.message.slice(0, 28));
    sid = sess.id;
    isNew = true;
  }
  const existing = (await localGetChatMessages(sid)).items;
  await localAppendMessage(sid, 'user', payload.message, '', isNew || !existing.length ? payload.message.slice(0, 28) : null);
  handlers.onMeta?.({ session_id: sid });

  const cfg = await localGetSettings(false);
  if (!cfg.llm_api_key) {
    handlers.onError?.('尚未配置 DeepSeek API Key，请先到「设置」页填入。');
    handlers.onDone?.({ session_id: sid });
    return;
  }

  const history = (await localGetChatMessages(sid)).items;
  const ctx = await buildLocalBusinessContext(payload.start_date, payload.end_date);
  const systemPrompt =
    '你是一位既懂小微手工制造业（自制蚁巢）财务核算，又懂国内闲鱼/小红书/微信私域运营的实战经营顾问。请基于真实账本数据给出具体、量化、可落地的建议，简洁条理清晰。\n\n' +
    ctx;

  const model = cfg.llm_model || 'deepseek-chat';
  const reqBody = {
    model,
    stream: true,
    messages: [{ role: 'system', content: systemPrompt }, ...history.slice(-14).map((m) => ({ role: m.role, content: m.content }))],
  };
  if (!model.includes('reasoner')) reqBody.temperature = 0.4;

  let fullContent = '';
  let fullReasoning = '';
  try {
    const res = await fetch(chatCompletionsUrl(cfg.llm_base_url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.llm_api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    if (!res.ok || !res.body) {
      const errText = await res.text();
      handlers.onError?.(`DeepSeek API 失败 (${res.status}): ${errText.slice(0, 260)}`);
      handlers.onDone?.({ session_id: sid });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const chunkStr = line.slice(5).trim();
        if (!chunkStr || chunkStr === '[DONE]') continue;
        try {
          const delta = JSON.parse(chunkStr).choices?.[0]?.delta || {};
          if (delta.reasoning_content) {
            fullReasoning += delta.reasoning_content;
            handlers.onReasoning?.(delta.reasoning_content);
          }
          if (delta.content) {
            fullContent += delta.content;
            handlers.onContent?.(delta.content);
          }
        } catch { /* ignore partial chunk */ }
      }
    }
    if (fullContent.trim()) {
      await localAppendMessage(sid, 'assistant', fullContent.trim(), fullReasoning.trim());
    }
  } catch (err) {
    handlers.onError?.(`请求 DeepSeek 中断：${err.message}`);
  }
  handlers.onDone?.({ session_id: sid });
}

// ---------------- Demo Seed & Backup / Export ----------------

export async function localSeedDemo() {
  const shift = (d) => {
    const dt = new Date();
    dt.setDate(dt.getDate() + d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  };
  const samples = [
    [-22, 'expense', '设备模具', '定制硅胶蚁巢浇筑模具 3套', '', '硅胶/模具', 3, 120, 0, 360, '淘宝', '预计可灌注150+个'],
    [-20, 'expense', '原材料采购', '高强度建筑石膏粉 10kg', '', '石膏粉', 2, 28, 6, 62, '1688', '含运费6元'],
    [-19, 'expense', '原材料采购', '3mm高透亚克力切割板 20片', '', '亚克力板', 20, 4.8, 8, 104, '1688', '激光切孔'],
    [-18, 'expense', '原材料采购', '强力钕铁硼磁铁 + 保湿试管', '', '磁铁/五金', 1, 45.5, 0, 45.5, '拼多多', '包邮'],
    [-17, 'expense', '包装耗材', '加厚飞机盒50个 + 气泡柱卷', '', '纸箱/气泡膜', 1, 58, 0, 58, '1688', ''],
    [-15, 'income', '蚁巢售出', '迷你石膏巢（磁吸盖板）', '迷你石膏巢', '', 2, 58, 6, 116, '闲鱼', '包邮'],
    [-14, 'expense', '快递物流', '中通寄件 2单', '', '', 2, 6, 12, 12, '线下/其他', ''],
    [-12, 'income', '蚁巢售出', '标准石膏巢 + 活动区套巢', '石膏亚克力套巢', '', 1, 138, 8, 138, '小红书', ''],
    [-10, 'income', '蚁巢售出', '亚克力平面巢 6室款', '亚克力平面巢', '', 2, 79, 6, 158, '闲鱼', ''],
    [-8, 'expense', '售后损耗', '运输碎裂补发石膏巢', '迷你石膏巢', '', 1, 22, 7, 29, '闲鱼', '后续加厚气泡膜'],
    [-6, 'income', '定制加价', '双层石膏套巢（定制刻字）', '定制款蚁巢', '', 1, 198, 10, 198, '微信', ''],
    [-4, 'expense', '原材料采购', 'PLA哑光灰3D打印耗材 2卷', '', '3D打印耗材', 2, 42, 0, 84, '拼多多', ''],
    [-3, 'income', '蚁巢售出', '3D打印立体巢 现货', '3D打印立体巢', '', 2, 118, 8, 236, '微信', ''],
    [-2, 'expense', '快递物流', '菜鸟裹裹寄出 4单', '', '', 4, 7.5, 30, 30, '线下/其他', ''],
    [-1, 'income', '蚁巢售出', '标准石膏巢 经典款', '标准石膏巢', '', 3, 88, 6, 264, '小红书', ''],
  ];
  for (const [d, direction, category, title, product_model, material_tag, quantity, unit_price, shipping_fee, amount, channel, note] of samples) {
    await localCreateTransaction({ tx_date: shift(d), direction, category, title, product_model, material_tag, quantity, unit_price, shipping_fee, amount, channel, note });
  }
  return { ok: true, created_count: samples.length };
}

export async function localBuildCsvBlob(filters = {}) {
  const { items } = await localListTransactions({ ...filters, limit: 5000 });
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['ID', '日期', '收支方向', '分类', '标题/品名', '蚁巢款式', '原材料类型', '数量', '单价(元)', '含运费(元)', '实付/实收金额(元)', '渠道', '备注'];
  const rows = items.map((r) =>
    [r.id, r.tx_date, r.direction === 'income' ? '收入' : '支出', r.category, r.title, r.product_model, r.material_tag, r.quantity, r.unit_price, r.shipping_fee, r.amount, r.channel, r.note]
      .map(esc)
      .join(',')
  );
  return new Blob(['\ufeff' + header.join(',') + '\n' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
}

export async function localExportJsonBackup() {
  const transactions = await idbAll('transactions');
  const settings = await localGetSettings(false);
  return new Blob(
    [JSON.stringify({ version: 1, exported_at: nowIso(), settings, transactions }, null, 2)],
    { type: 'application/json;charset=utf-8' }
  );
}

export async function localImportJsonBackup(jsonText) {
  const data = JSON.parse(jsonText);
  if (!Array.isArray(data.transactions)) throw new Error('备份文件格式不正确');
  let count = 0;
  for (const tx of data.transactions) {
    await localCreateTransaction(tx);
    count++;
  }
  return { ok: true, imported_count: count };
}
