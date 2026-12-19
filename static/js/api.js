// Unified API router: automatically switches between Python FastAPI backend (PC/LAN)
// and on-device Standalone Engine (Android APK via Capacitor + IndexedDB + ML Kit OCR).

import {
  localBuildCsvBlob,
  localCreateChatSession,
  localCreateTransaction,
  localDeleteChatSession,
  localDeleteTransaction,
  localExportJsonBackup,
  localGetAnalytics,
  localGetChatMessages,
  localGetSettings,
  localImportJsonBackup,
  localListChatSessions,
  localListTransactions,
  localScanImage,
  localScanText,
  localSeedDemo,
  localStreamAdvisorChat,
  localTestLlm,
  localUpdateSettings,
  localUpdateTransaction,
} from './local_engine.js';

export function isStandaloneApp() {
  if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()) {
    return true;
  }
  return typeof location !== 'undefined' && location.protocol === 'file:';
}

export function resolveImageUrl(imagePath) {
  if (!imagePath) return '';
  if (imagePath.startsWith('data:') || imagePath.startsWith('http') || imagePath.startsWith('/')) {
    return imagePath;
  }
  return `/uploads/${imagePath}`;
}

export async function shareOrDownloadBlob(blob, filename) {
  try {
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return;
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function parseQuery(urlStr) {
  const idx = urlStr.indexOf('?');
  if (idx === -1) return {};
  const obj = {};
  for (const [k, v] of new URLSearchParams(urlStr.slice(idx + 1))) {
    obj[k] = v;
  }
  return obj;
}

async function dispatchStandalone(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const path = url.split('?')[0];
  const q = parseQuery(url);
  const body = options.body && typeof options.body === 'string' ? JSON.parse(options.body) : options.body;

  if (path === '/api/settings' && method === 'GET') return localGetSettings(true);
  if (path === '/api/settings' && method === 'PUT') return localUpdateSettings(body);
  if (path === '/api/settings/test-llm' && method === 'POST') return localTestLlm(body);

  if (path === '/api/analytics' && method === 'GET') {
    return localGetAnalytics(q.start_date || '', q.end_date || '');
  }
  if (path === '/api/transactions' && method === 'GET') return localListTransactions(q);
  if (path === '/api/transactions' && method === 'POST') return localCreateTransaction(body);
  if (path === '/api/transactions/batch' && method === 'POST') {
    const items = [];
    for (const it of body.items || []) items.push(await localCreateTransaction(it));
    return { created_count: items.length, items };
  }
  const txMatch = path.match(/^\/api\/transactions\/(\d+)$/);
  if (txMatch) {
    if (method === 'PUT') return localUpdateTransaction(txMatch[1], body);
    if (method === 'DELETE') return localDeleteTransaction(txMatch[1]);
  }

  if (path === '/api/scan/text' && method === 'POST') {
    return localScanText(body.text, body.hint_direction || 'auto');
  }
  if (path === '/api/demo/seed' && method === 'POST') return localSeedDemo();

  if (path === '/api/chat/sessions' && method === 'GET') return localListChatSessions();
  if (path === '/api/chat/sessions' && method === 'POST') return localCreateChatSession();
  const sessDel = path.match(/^\/api\/chat\/sessions\/(\d+)$/);
  if (sessDel && method === 'DELETE') return localDeleteChatSession(sessDel[1]);
  const sessMsgs = path.match(/^\/api\/chat\/sessions\/(\d+)\/messages$/);
  if (sessMsgs && method === 'GET') return localGetChatMessages(sessMsgs[1]);

  throw new Error(`单机模式暂不支持该接口: ${method} ${path}`);
}

export async function apiJson(url, options = {}) {
  if (isStandaloneApp()) {
    return dispatchStandalone(url, options);
  }
  const res = await fetch(url, {
    headers: options.body instanceof FormData
      ? undefined
      : { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { detail: text };
  }
  if (!res.ok) {
    throw new Error(data?.detail || data?.message || `请求失败 (${res.status})`);
  }
  return data;
}

export async function uploadScanImage(file, hintDirection = 'auto') {
  if (isStandaloneApp()) {
    return localScanImage(file, hintDirection);
  }
  const fd = new FormData();
  fd.append('file', file);
  fd.append('hint_direction', hintDirection);
  return apiJson('/api/scan/image', { method: 'POST', body: fd });
}

export async function streamAdvisorChat(payload, handlers = {}) {
  if (isStandaloneApp()) {
    return localStreamAdvisorChat(payload, handlers);
  }
  const res = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok || !res.body) {
    const err = await res.text();
    throw new Error(err || `请求失败 (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      const line = part.trim();
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr) continue;
      let ev;
      try {
        ev = JSON.parse(jsonStr);
      } catch {
        continue;
      }
      if (ev.type === 'meta') handlers.onMeta?.(ev);
      else if (ev.type === 'reasoning') handlers.onReasoning?.(ev.text);
      else if (ev.type === 'content') handlers.onContent?.(ev.text);
      else if (ev.type === 'error') handlers.onError?.(ev.text);
      else if (ev.type === 'done') handlers.onDone?.(ev);
    }
  }
}

export async function exportCsvRecords(filters = {}) {
  const filename = `ant-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
  if (isStandaloneApp()) {
    const blob = await localBuildCsvBlob(filters);
    await shareOrDownloadBlob(blob, filename);
    return;
  }
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([k, v]) => {
    if (v) params.set(k, v);
  });
  window.location.href = `/api/export/csv?${params.toString()}`;
}

export async function exportBackupJson() {
  const filename = `ant-ledger-backup-${new Date().toISOString().slice(0, 10)}.json`;
  if (isStandaloneApp()) {
    const blob = await localExportJsonBackup();
    await shareOrDownloadBlob(blob, filename);
    return;
  }
  const res = await apiJson('/api/transactions?limit=1000');
  const blob = new Blob([JSON.stringify({ version: 1, transactions: res.items }, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  await shareOrDownloadBlob(blob, filename);
}

export async function importBackupJson(jsonText) {
  if (isStandaloneApp()) {
    return localImportJsonBackup(jsonText);
  }
  const data = JSON.parse(jsonText);
  if (!Array.isArray(data.transactions)) throw new Error('备份文件格式不正确');
  const items = data.transactions.map((t) => ({
    tx_date: t.tx_date,
    direction: t.direction,
    category: t.category,
    title: t.title,
    product_model: t.product_model || '',
    material_tag: t.material_tag || '',
    quantity: Number(t.quantity || 1),
    unit_price: Number(t.unit_price || 0),
    shipping_fee: Number(t.shipping_fee || 0),
    amount: Number(t.amount || 0),
    channel: t.channel || '',
    note: t.note || '',
  }));
  const res = await apiJson('/api/transactions/batch', {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
  return { ok: true, imported_count: res.created_count };
}
