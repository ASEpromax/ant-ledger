import {
  apiJson,
  exportBackupJson,
  exportCsvRecords,
  importBackupJson,
  isStandaloneApp,
  resolveImageUrl,
  streamAdvisorChat,
  uploadScanImage,
} from './api.js';
import { escHtml, fmtMoney, renderDonutChart, renderRankingBars, renderTrendChart } from './charts.js';

const VIEW_TITLES = {
  dashboard: '经营看板',
  scan: '拍图记账',
  ledger: '账本流水',
  advisor: 'AI 顾问',
  settings: 'API 与设置',
};

const state = {
  view: 'dashboard',
  settings: null,
  analytics: null,
  dashPreset: '30d',
  dashStart: '',
  dashEnd: '',
  mixTab: 'sales_channel',
  photoHint: 'auto',
  textHint: 'auto',
  drafts: [],
  nextDraftId: 1,
  transactions: [],
  sessions: [],
  activeSessionId: null,
  chatStreaming: false,
  networkInfo: null,
};

// ---------------- Helpers ----------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shiftDaysISO(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function calcPresetRange(preset) {
  const now = new Date();
  const end = todayISO();
  if (preset === '30d') return { start: shiftDaysISO(-29), end };
  if (preset === 'month') {
    const start = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    return { start, end };
  }
  if (preset === 'quarter') {
    const qMonth = Math.floor(now.getMonth() / 3) * 3 + 1;
    const start = `${now.getFullYear()}-${String(qMonth).padStart(2, '0')}-01`;
    return { start, end };
  }
  if (preset === 'year') {
    return { start: `${now.getFullYear()}-01-01`, end };
  }
  return { start: '', end: '' };
}

function toast(msg, type = 'default') {
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? 'ok' : type === 'err' ? 'err' : ''}`;
  el.textContent = msg;
  $('#toastStack').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function renderMarkdown(md) {
  const safe = escHtml(md || '');
  const lines = safe.split('\n');
  let html = '';
  let inUl = false;
  let inOl = false;
  let inTable = false;

  const inlineFmt = (s) =>
    s
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

  const closeLists = () => {
    if (inUl) { html += '</ul>'; inUl = false; }
    if (inOl) { html += '</ol>'; inOl = false; }
    if (inTable) { html += '</tbody></table>'; inTable = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      closeLists();
      continue;
    }

    // Markdown table
    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^[-:]+$/.test(c))) continue;
      if (!inTable) {
        closeLists();
        inTable = true;
        const nextLine = (lines[i + 1] || '').trim();
        const isHeader = nextLine.startsWith('|') && nextLine.includes('---');
        if (isHeader) {
          html += `<table><thead><tr>${cells.map((c) => `<th>${inlineFmt(c)}</th>`).join('')}</tr></thead><tbody>`;
          continue;
        }
        html += '<table><tbody>';
      }
      html += `<tr>${cells.map((c) => `<td>${inlineFmt(c)}</td>`).join('')}</tr>`;
      continue;
    }

    if (inTable) {
      html += '</tbody></table>';
      inTable = false;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeLists();
      const lvl = Math.min(4, hMatch[1].length);
      html += `<h${lvl}>${inlineFmt(hMatch[2])}</h${lvl}>`;
      continue;
    }

    const ulMatch = line.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { html += '</ol>'; inOl = false; }
      if (!inUl) { html += '<ul>'; inUl = true; }
      html += `<li>${inlineFmt(ulMatch[1])}</li>`;
      continue;
    }

    const olMatch = line.match(/^\d+[.、]\s+(.+)$/);
    if (olMatch) {
      if (inUl) { html += '</ul>'; inUl = false; }
      if (!inOl) { html += '<ol>'; inOl = true; }
      html += `<li>${inlineFmt(olMatch[1])}</li>`;
      continue;
    }

    closeLists();
    html += `<p>${inlineFmt(line)}</p>`;
  }
  closeLists();
  return html || '<p></p>';
}

// ---------------- Reusable Transaction Form ----------------

function getCategories(dir) {
  if (!state.settings) return [];
  return dir === 'income' ? state.settings.income_categories : state.settings.expense_categories;
}

function buildTxFormHtml(tx, opts = {}) {
  const dir = tx.direction === 'income' ? 'income' : 'expense';
  const cats = getCategories(dir);
  const curCat = cats.includes(tx.category) ? tx.category : cats[0] || '';
  const models = state.settings?.product_models || [];
  const materials = state.settings?.material_tags || [];
  const channels = state.settings?.channels || [];
  const uid = opts.uid || `f${Math.random().toString(36).slice(2, 8)}`;

  return `
    <form class="tx-form" data-form-uid="${uid}">
      <input type="hidden" name="direction" value="${dir}" />
      <input type="hidden" name="image_path" value="${escHtml(tx.image_path || '')}" />
      <input type="hidden" name="ocr_raw" value="${escHtml(tx.ocr_raw || '')}" />

      <div class="dir-toggle">
        <button type="button" class="dir-btn ${dir === 'expense' ? 'active-expense' : ''}" data-set-dir="expense">支出 / 采购成本</button>
        <button type="button" class="dir-btn ${dir === 'income' ? 'active-income' : ''}" data-set-dir="income">收入 / 蚁巢售出</button>
      </div>

      <div class="field-row-3">
        <div class="field">
          <label>实付 / 实收金额 (元)*</label>
          <input type="number" step="0.01" min="0" name="amount" required value="${tx.amount ?? ''}" placeholder="0.00" />
        </div>
        <div class="field">
          <label>分类*</label>
          <select name="category">
            ${cats.map((c) => `<option value="${escHtml(c)}" ${c === curCat ? 'selected' : ''}>${escHtml(c)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>日期*</label>
          <input type="date" name="tx_date" required value="${escHtml(tx.tx_date || todayISO())}" />
        </div>
      </div>

      <div class="field-row-2">
        <div class="field">
          <label>标题 / 商品明细*</label>
          <input type="text" name="title" required value="${escHtml(tx.title || '')}" placeholder="如：高强石膏粉 5kg / 迷你石膏巢" />
        </div>
        <div class="field">
          <label>交易渠道</label>
          <input type="text" name="channel" list="${uid}-ch" value="${escHtml(tx.channel || '')}" placeholder="闲鱼 / 微信 / 1688 / 淘宝..." />
          <datalist id="${uid}-ch">${channels.map((c) => `<option value="${escHtml(c)}"></option>`).join('')}</datalist>
        </div>
      </div>

      <div class="field-row-3">
        <div class="field">
          <label>数量</label>
          <input type="number" step="0.5" min="0.1" name="quantity" value="${tx.quantity ?? 1}" />
        </div>
        <div class="field">
          <label>单价 (元)</label>
          <input type="number" step="0.01" min="0" name="unit_price" value="${tx.unit_price ?? ''}" placeholder="自动算" />
        </div>
        <div class="field">
          <label>其中含运费 (元)</label>
          <input type="number" step="0.01" min="0" name="shipping_fee" value="${tx.shipping_fee ?? 0}" />
        </div>
      </div>

      <div class="field-row-2">
        <div class="field" data-role="model-field" ${dir === 'income' ? '' : 'hidden'}>
          <label>蚁巢款式（用于款式排行）</label>
          <input type="text" name="product_model" list="${uid}-mod" value="${escHtml(tx.product_model || '')}" placeholder="选择或输入款式名" />
          <datalist id="${uid}-mod">${models.map((m) => `<option value="${escHtml(m)}"></option>`).join('')}</datalist>
        </div>
        <div class="field" data-role="material-field" ${dir === 'expense' ? '' : 'hidden'}>
          <label>原材料类型（采购支出可选）</label>
          <input type="text" name="material_tag" list="${uid}-mat" value="${escHtml(tx.material_tag || '')}" placeholder="如：石膏粉 / 亚克力板" />
          <datalist id="${uid}-mat">${materials.map((m) => `<option value="${escHtml(m)}"></option>`).join('')}</datalist>
        </div>
        <div class="field">
          <label>备注</label>
          <input type="text" name="note" value="${escHtml(tx.note || '')}" placeholder="满减、规格、包邮说明等" />
        </div>
      </div>

      <div class="form-footer">
        ${opts.extraButtons || ''}
        <button type="submit" class="btn btn-primary">${escHtml(opts.submitLabel || '确认入账')}</button>
      </div>
    </form>
  `;
}

function wireTxForm(formEl, onSubmit) {
  const dirInput = formEl.querySelector('input[name="direction"]');
  const catSelect = formEl.querySelector('select[name="category"]');
  const modelField = formEl.querySelector('[data-role="model-field"]');
  const matField = formEl.querySelector('[data-role="material-field"]');
  const amtInput = formEl.querySelector('input[name="amount"]');
  const qtyInput = formEl.querySelector('input[name="quantity"]');
  const upInput = formEl.querySelector('input[name="unit_price"]');

  const syncDirectionUI = (newDir) => {
    dirInput.value = newDir;
    formEl.querySelectorAll('.dir-btn').forEach((btn) => {
      const bDir = btn.dataset.setDir;
      btn.classList.toggle('active-expense', bDir === 'expense' && newDir === 'expense');
      btn.classList.toggle('active-income', bDir === 'income' && newDir === 'income');
    });
    const cats = getCategories(newDir);
    const prev = catSelect.value;
    catSelect.innerHTML = cats
      .map((c) => `<option value="${escHtml(c)}" ${c === prev ? 'selected' : ''}>${escHtml(c)}</option>`)
      .join('');
    modelField.hidden = newDir !== 'income';
    matField.hidden = newDir !== 'expense';
  };

  formEl.querySelectorAll('.dir-btn').forEach((btn) => {
    btn.addEventListener('click', () => syncDirectionUI(btn.dataset.setDir));
  });

  const recalcUnit = () => {
    const a = parseFloat(amtInput.value);
    const q = parseFloat(qtyInput.value);
    if (!Number.isNaN(a) && !Number.isNaN(q) && q > 0) {
      upInput.value = (a / q).toFixed(2);
    }
  };
  amtInput.addEventListener('change', recalcUnit);
  qtyInput.addEventListener('change', recalcUnit);

  formEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = readTxFormData(formEl);
    await onSubmit(data, formEl);
  });
}

function readTxFormData(formEl) {
  const fd = new FormData(formEl);
  const amount = parseFloat(fd.get('amount') || '0') || 0;
  const quantity = Math.max(parseFloat(fd.get('quantity') || '1') || 1, 0.01);
  const unitPrice = parseFloat(fd.get('unit_price') || '') || Number((amount / quantity).toFixed(2));
  const shippingFee = parseFloat(fd.get('shipping_fee') || '0') || 0;
  return {
    direction: fd.get('direction'),
    category: fd.get('category'),
    tx_date: fd.get('tx_date') || todayISO(),
    title: String(fd.get('title') || '').trim(),
    channel: String(fd.get('channel') || '').trim(),
    quantity,
    unit_price: unitPrice,
    shipping_fee: shippingFee,
    amount,
    product_model: fd.get('direction') === 'income' ? String(fd.get('product_model') || '').trim() : '',
    material_tag: fd.get('direction') === 'expense' ? String(fd.get('material_tag') || '').trim() : '',
    note: String(fd.get('note') || '').trim(),
    image_path: String(fd.get('image_path') || '').trim(),
    ocr_raw: String(fd.get('ocr_raw') || '').trim(),
  };
}

// ---------------- Navigation ----------------

function switchView(viewName) {
  state.view = viewName;
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
  $$('.nav-item, .bn-item').forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
  $('#mobileTitle').textContent = VIEW_TITLES[viewName] || '蚁巢工坊记账';

  if (viewName === 'dashboard') loadDashboard();
  if (viewName === 'ledger') loadLedger();
  if (viewName === 'advisor') loadAdvisorSessions();
  if (viewName === 'settings') populateSettingsForm();
  if (viewName === 'scan') renderManualForm();
}

// ---------------- Settings ----------------

async function loadSettings() {
  state.settings = await apiJson('/api/settings');
  $('#brandName').textContent = state.settings.studio_name || '蚁巢工坊记账';
  document.title = state.settings.studio_name || '蚁巢工坊记账';

  const statusEl = $('#sidebarApiStatus');
  if (state.settings.llm_api_key_configured) {
    statusEl.classList.add('ok');
    statusEl.querySelector('.api-pill-text').textContent = `DeepSeek 已就绪 · ${state.settings.llm_model}`;
  } else {
    statusEl.classList.remove('ok');
    statusEl.querySelector('.api-pill-text').textContent = '待填入 DeepSeek API Key';
  }

  // Populate ledger filter selects
  const catSel = $('#ledgerCat');
  const prevCat = catSel.value;
  catSel.innerHTML =
    '<option value="">全部分类</option>' +
    '<optgroup label="收入">' +
    state.settings.income_categories.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('') +
    '</optgroup><optgroup label="支出">' +
    state.settings.expense_categories.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('') +
    '</optgroup>';
  catSel.value = prevCat;

  const chSel = $('#ledgerChannel');
  const prevCh = chSel.value;
  chSel.innerHTML =
    '<option value="">全部渠道</option>' +
    state.settings.channels.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
  chSel.value = prevCh;
}

function populateSettingsForm() {
  const s = state.settings;
  if (!s) return;
  $('#setApiKey').value = s.llm_api_key || '';
  $('#setBaseUrl').value = s.llm_base_url || 'https://api.deepseek.com';
  const modelSel = $('#setModel');
  if (!Array.from(modelSel.options).some((o) => o.value === s.llm_model)) {
    const opt = document.createElement('option');
    opt.value = s.llm_model;
    opt.textContent = s.llm_model;
    modelSel.appendChild(opt);
  }
  modelSel.value = s.llm_model || 'deepseek-chat';
  $('#apiKeyStatusHint').textContent = s.llm_api_key_configured
    ? '已保存 API Key（如无需更改可留空或保持现状）。仅存在你的本地数据库中。'
    : '请粘贴你的 DeepSeek API Key（sk-...），保存后即可自动高精度识价并启用 AI 顾问。';

  const mode = s.recognition_mode || 'ocr_llm';
  $$('input[name="recognition_mode"]').forEach((r) => {
    r.checked = r.value === mode;
  });
  $('#visionConfigBox').hidden = mode !== 'vision_llm';
  $('#setVisionBaseUrl').value = s.vision_base_url || '';
  $('#setVisionModel').value = s.vision_model || '';
  $('#setVisionKey').value = s.vision_api_key || '';

  $('#setStudioName').value = s.studio_name || '';
  $('#setModels').value = (s.product_models || []).join('\n');
  $('#setMaterials').value = (s.material_tags || []).join('，');
  $('#setChannels').value = (s.channels || []).join('，');
}

function splitListText(text) {
  return String(text || '')
    .split(/[\n,，、;；]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

// ---------------- Dashboard ----------------

async function loadDashboard() {
  const params = new URLSearchParams();
  if (state.dashStart) params.set('start_date', state.dashStart);
  if (state.dashEnd) params.set('end_date', state.dashEnd);
  state.analytics = await apiJson(`/api/analytics?${params.toString()}`);
  renderDashboard();
}

function renderDashboard() {
  const a = state.analytics;
  if (!a) return;
  const s = a.summary;
  const isEmpty = s.all_time_count === 0;

  $('#dashEmpty').hidden = !isEmpty;
  $('#dashBody').hidden = isEmpty;
  if (isEmpty) return;

  const profitCls = s.operating_profit >= 0 ? 'inc' : 'exp';
  const cashCls = s.net_cashflow >= 0 ? 'inc' : 'exp';

  $('#kpiGrid').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label"><span>总营收（售出收入）</span><span class="kpi-tag inc">${s.income_count} 笔</span></div>
      <div class="kpi-val inc">${fmtMoney(s.total_income)}</div>
      <div class="kpi-sub">单均客单价 ${fmtMoney(s.avg_order_value)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>经营支出（不含设备）</span><span class="kpi-tag exp">${s.expense_count} 笔总支出</span></div>
      <div class="kpi-val">${fmtMoney(s.operating_expense)}</div>
      <div class="kpi-sub">原料 ${fmtMoney(s.material_expense)} · 包装 ${fmtMoney(s.packaging_expense)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>经营净利 & 毛利率</span><span class="kpi-tag ${profitCls}">${s.gross_margin}% 毛利</span></div>
      <div class="kpi-val ${profitCls}">${fmtMoney(s.operating_profit)}</div>
      <div class="kpi-sub">已排除一次性模具/设备采购干扰</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>含设备真实净现金流</span>${s.equipment_expense > 0 ? `<span class="kpi-tag warn">设备 ${fmtMoney(s.equipment_expense)}</span>` : ''}</div>
      <div class="kpi-val ${cashCls}">${fmtMoney(s.net_cashflow)}</div>
      <div class="kpi-sub">总收入减去区间内全部真实花销</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>售出蚁巢数量</span><span class="kpi-tag inc">均价 ${fmtMoney(s.avg_nest_price)}</span></div>
      <div class="kpi-val">${s.nest_sold_qty} <span style="font-size:14px;font-weight:500;color:var(--ink-muted)">个</span></div>
      <div class="kpi-sub">统计蚁巢售出与定制款件数</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>物流与售后损耗</span><span class="kpi-tag warn">物流占 ${s.logistics_ratio}%</span></div>
      <div class="kpi-val">${fmtMoney(s.logistics_total + s.loss_expense)}</div>
      <div class="kpi-sub">物流 ${fmtMoney(s.logistics_total)} · 破损/补发 ${fmtMoney(s.loss_expense)} (${s.loss_rate}%)</div>
    </div>
  `;

  const pbCard = $('#paybackCard');
  if (s.all_time_equipment > 0) {
    pbCard.hidden = false;
    const pct = Math.min(100, Math.max(0, s.equipment_payback_pct));
    const statusText =
      s.equipment_payback_pct >= 100
        ? `🎉 累计模具/设备投入 ${fmtMoney(s.all_time_equipment)} 已全部回本！`
        : s.est_nests_to_payback > 0
          ? `已回本 ${s.equipment_payback_pct}% · 按当前单均利润预计再卖约 ${s.est_nests_to_payback} 个蚁巢回本`
          : `累计设备投入 ${fmtMoney(s.all_time_equipment)}，已回本 ${Math.max(0, s.equipment_payback_pct)}%`;
    pbCard.innerHTML = `
      <div class="payback-top">
        <strong>模具 / 设备投入回本进度</strong>
        <span>${statusText}</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
    `;
  } else {
    pbCard.hidden = true;
  }

  $('#trendSubtitle').textContent = a.range.granularity === 'month' ? '按月统计' : '按日统计';
  renderTrendChart($('#trendChart'), a.trend);
  renderDonutChart($('#expenseDonut'), a.expense_by_category, '总支出');
  renderRankingBars($('#modelChart'), a.model_ranking, {
    labelKey: 'model',
    valueKey: 'revenue',
    color: '#C65529',
    emptyText: '卖出蚁巢时标注「款式」即可看到各款排行',
    metaFn: (m) => `${m.qty} 个 · 均价 ${fmtMoney(m.avg_price)} · 营收 ${fmtMoney(m.revenue)}`,
  });
  renderMixChart();
}

function renderMixChart() {
  const a = state.analytics;
  if (!a) return;
  const sub = $('#mixChartSub');
  const host = $('#mixChart');
  if (state.mixTab === 'sales_channel') {
    sub.textContent = '销售渠道营收占比';
    renderRankingBars(host, a.channels.income, {
      labelKey: 'channel',
      valueKey: 'amount',
      color: '#1C7C54',
      emptyText: '暂无销售渠道数据',
      metaFn: (c) => `${c.count} 单 · ${fmtMoney(c.amount)} (${c.ratio}%)`,
    });
  } else if (state.mixTab === 'material') {
    sub.textContent = '原材料细分支出';
    renderRankingBars(host, a.material_breakdown, {
      labelKey: 'material_tag',
      valueKey: 'amount',
      color: '#D98A2B',
      emptyText: '暂无原材料采购记录',
      metaFn: (m) => `${m.count} 次 · ${fmtMoney(m.amount)} (${m.ratio}%)`,
    });
  } else {
    sub.textContent = '采购渠道支出分布';
    renderRankingBars(host, a.channels.expense, {
      labelKey: 'channel',
      valueKey: 'amount',
      color: '#4A6FA5',
      emptyText: '暂无采购渠道数据',
      metaFn: (c) => `${c.count} 笔 · ${fmtMoney(c.amount)} (${c.ratio}%)`,
    });
  }
}

// ---------------- Scan & Batch Queue ----------------

function updateQueueBadge() {
  const pending = state.drafts.filter((d) => d.status === 'ready').length;
  const badge = $('#queueBadge');
  badge.hidden = pending === 0;
  badge.textContent = String(pending);
  $('#queueHeader').hidden = state.drafts.length === 0;
  $('#queueCount').textContent = String(pending);
  $('#saveAllQueueBtn').hidden = pending <= 1;
}

async function handleImageFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;

  for (const file of files) {
    const id = state.nextDraftId++;
    const previewUrl = URL.createObjectURL(file);
    const draft = {
      id,
      fileName: file.name || '粘贴截图.jpg',
      previewUrl,
      status: 'scanning',
      image_url: previewUrl,
      image_path: '',
      ocr_raw: '',
      engine: '',
      warning: '',
      parsed: null,
      error: '',
    };
    state.drafts.unshift(draft);
    renderDraftQueue();

    // Scan asynchronously
    uploadScanImage(file, state.photoHint)
      .then((res) => {
        draft.status = 'ready';
        draft.image_url = res.image_url;
        draft.image_path = res.image_path;
        draft.ocr_raw = res.ocr_raw || '';
        draft.engine = res.engine || '';
        draft.warning = res.warning || '';
        draft.parsed = {
          ...res.parsed,
          image_path: res.image_path,
          ocr_raw: res.ocr_raw || '',
        };
        renderDraftQueue();
      })
      .catch((err) => {
        draft.status = 'error';
        draft.error = err.message;
        renderDraftQueue();
      });
  }
}

function renderDraftQueue() {
  updateQueueBadge();
  const host = $('#draftList');
  if (!state.drafts.length) {
    host.innerHTML = '';
    return;
  }

  host.innerHTML = state.drafts
    .map((d) => {
      if (d.status === 'scanning') {
        return `
          <article class="draft-card" data-draft-id="${d.id}">
            <div class="draft-grid">
              <div class="draft-media">
                <img class="draft-thumb" src="${d.previewUrl}" alt="" />
              </div>
              <div class="draft-body">
                <div class="draft-banner">
                  <span class="badge badge-brand"><span class="spinner"></span> 正在本地 OCR 读图并用 DeepSeek 提取价格...</span>
                  <button class="link-btn" data-remove-draft="${d.id}">取消</button>
                </div>
                <p class="subtitle">首次启动本地 OCR 引擎可能需要 2~5 秒热身，之后每张图通常 1~2 秒完成。</p>
              </div>
            </div>
          </article>`;
      }

      if (d.status === 'error') {
        return `
          <article class="draft-card" data-draft-id="${d.id}">
            <div class="draft-grid">
              <div class="draft-media">
                <img class="draft-thumb" src="${d.previewUrl}" alt="" />
              </div>
              <div class="draft-body">
                <div class="draft-banner">
                  <span class="badge badge-err">识别失败</span>
                  <button class="link-btn" data-remove-draft="${d.id}">移除</button>
                </div>
                <div class="warn-banner">${escHtml(d.error)}</div>
              </div>
            </div>
          </article>`;
      }

      if (d.status === 'saved') {
        return `
          <article class="draft-card saved" data-draft-id="${d.id}">
            <div class="draft-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <div>
                <span class="badge badge-ok">✓ 已成功入账</span>
                <strong style="margin-left:8px">${escHtml(d.savedTx?.title || '')}</strong>
                <span class="subtitle" style="margin-left:8px">${d.savedTx?.direction === 'income' ? '+' : '-'}${fmtMoney(d.savedTx?.amount)}</span>
              </div>
              <button class="link-btn" data-remove-draft="${d.id}">隐藏</button>
            </div>
          </article>`;
      }

      const confMap = { high: ['badge-ok', '高置信度'], medium: ['badge-warn', '请核对'], low: ['badge-err', '建议仔细核对'] };
      const [cCls, cText] = confMap[d.parsed?.confidence] || confMap.medium;

      return `
        <article class="draft-card" data-draft-id="${d.id}">
          <div class="draft-grid">
            <div class="draft-media">
              <img class="draft-thumb" src="${d.image_url}" data-zoom-src="${d.image_url}" alt="票据原图" title="点击放大查看" />
              ${
                d.ocr_raw
                  ? `<details class="ocr-details"><summary>查看本地 OCR 原始文字</summary><pre>${escHtml(d.ocr_raw)}</pre></details>`
                  : ''
              }
            </div>
            <div class="draft-body">
              <div class="draft-banner">
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  <span class="badge ${cCls}">${cText}</span>
                  <span class="subtitle">引擎：${escHtml(d.engine)}</span>
                </div>
                <button class="link-btn del" data-remove-draft="${d.id}">丢弃</button>
              </div>
              ${d.warning ? `<div class="warn-banner">${escHtml(d.warning)}</div>` : ''}
              ${d.parsed?.ai_reason ? `<div class="ai-reason-box">AI 判读：${escHtml(d.parsed.ai_reason)}</div>` : ''}
              <div class="draft-form-slot">
                ${buildTxFormHtml(d.parsed, { uid: `draft-${d.id}`, submitLabel: '确认入账' })}
              </div>
            </div>
          </div>
        </article>`;
    })
    .join('');

  // Bind events
  host.querySelectorAll('[data-remove-draft]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.removeDraft);
      state.drafts = state.drafts.filter((x) => x.id !== id);
      renderDraftQueue();
    });
  });

  host.querySelectorAll('[data-zoom-src]').forEach((img) => {
    img.addEventListener('click', () => openLightbox(img.dataset.zoomSrc));
  });

  state.drafts.forEach((d) => {
    if (d.status !== 'ready') return;
    const form = host.querySelector(`[data-draft-id="${d.id}"] form.tx-form`);
    if (!form) return;
    wireTxForm(form, async (payload) => {
      try {
        const created = await apiJson('/api/transactions', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        d.status = 'saved';
        d.savedTx = created;
        toast('入账成功！', 'ok');
        renderDraftQueue();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });
}

function renderManualForm() {
  const host = $('#manualFormHost');
  if (!state.settings) return;
  host.innerHTML = buildTxFormHtml(
    { direction: 'expense', tx_date: todayISO(), quantity: 1, shipping_fee: 0 },
    { uid: 'manual', submitLabel: '保存这笔账目' }
  );
  wireTxForm(host.querySelector('form'), async (payload) => {
    try {
      await apiJson('/api/transactions', { method: 'POST', body: JSON.stringify(payload) });
      toast('已保存账目！', 'ok');
      renderManualForm();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

// ---------------- Ledger View ----------------

async function loadLedger() {
  const params = new URLSearchParams({ limit: '300' });
  const q = $('#ledgerSearch').value.trim();
  const dir = $('#ledgerDir').value;
  const cat = $('#ledgerCat').value;
  const ch = $('#ledgerChannel').value;
  const sd = $('#ledgerStart').value;
  const ed = $('#ledgerEnd').value;
  if (q) params.set('search', q);
  if (dir) params.set('direction', dir);
  if (cat) params.set('category', cat);
  if (ch) params.set('channel', ch);
  if (sd) params.set('start_date', sd);
  if (ed) params.set('end_date', ed);

  const res = await apiJson(`/api/transactions?${params.toString()}`);
  state.transactions = res.items;
  const incSum = res.items.filter((x) => x.direction === 'income').reduce((a, b) => a + b.amount, 0);
  const expSum = res.items.filter((x) => x.direction === 'expense').reduce((a, b) => a + b.amount, 0);
  $('#ledgerMeta').textContent = `共 ${res.total} 条 · 当前筛选收入 ${fmtMoney(incSum)} · 支出 ${fmtMoney(expSum)}`;

  const list = $('#ledgerList');
  if (!res.items.length) {
    list.innerHTML = '<div class="card" style="padding:36px;text-align:center;color:var(--ink-muted)">没有符合条件的账目记录</div>';
    return;
  }

  list.innerHTML = res.items
    .map((tx) => {
      const isInc = tx.direction === 'income';
      const imgUrl = resolveImageUrl(tx.image_path);
      const thumb = imgUrl
        ? `<button class="tx-thumb-btn" data-zoom-src="${escHtml(imgUrl)}" title="查看原图"><img src="${escHtml(imgUrl)}" alt="" /></button>`
        : `<div class="tx-thumb-btn" aria-hidden="true">${isInc ? '收' : '支'}</div>`;
      const extraTags = [
        `<span class="tag ${isInc ? 'tag-inc' : 'tag-exp'}">${escHtml(tx.category)}</span>`,
        tx.product_model ? `<span class="tag">${escHtml(tx.product_model)}</span>` : '',
        tx.material_tag ? `<span class="tag">${escHtml(tx.material_tag)}</span>` : '',
        tx.channel ? `<span class="tag">${escHtml(tx.channel)}</span>` : '',
      ].join('');

      return `
        <article class="tx-row">
          ${thumb}
          <div class="tx-main">
            <div class="tx-title-line">
              <span class="tx-title">${escHtml(tx.title)}</span>
              ${extraTags}
            </div>
            <div class="tx-meta">
              <span>${escHtml(tx.tx_date)}</span>
              <span>数量 ${tx.quantity} · 单价 ${fmtMoney(tx.unit_price)}</span>
              ${tx.shipping_fee > 0 ? `<span>含运费 ${fmtMoney(tx.shipping_fee)}</span>` : ''}
              ${tx.note ? `<span>备注：${escHtml(tx.note)}</span>` : ''}
            </div>
          </div>
          <div class="tx-right">
            <div class="tx-amount ${isInc ? 'inc' : 'exp'}">${isInc ? '+' : '-'}${fmtMoney(tx.amount)}</div>
            <div class="tx-actions">
              <button class="link-btn" data-edit-tx="${tx.id}">编辑</button>
              <button class="link-btn del" data-del-tx="${tx.id}">删除</button>
            </div>
          </div>
        </article>`;
    })
    .join('');

  list.querySelectorAll('[data-zoom-src]').forEach((el) => {
    el.addEventListener('click', () => openLightbox(el.dataset.zoomSrc));
  });
  list.querySelectorAll('[data-edit-tx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tx = state.transactions.find((t) => t.id === Number(btn.dataset.editTx));
      if (tx) openEditModal(tx);
    });
  });
  list.querySelectorAll('[data-del-tx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.delTx);
      if (!confirm('确定删除这条账目记录吗？')) return;
      try {
        await apiJson(`/api/transactions/${id}`, { method: 'DELETE' });
        toast('已删除记录', 'ok');
        loadLedger();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });
}

function openEditModal(tx) {
  const body = $('#editModalBody');
  body.innerHTML = buildTxFormHtml(tx, { uid: `edit-${tx.id}`, submitLabel: '保存修改' });
  wireTxForm(body.querySelector('form'), async (payload) => {
    try {
      await apiJson(`/api/transactions/${tx.id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      toast('修改已保存', 'ok');
      $('#editModal').hidden = true;
      loadLedger();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#editModal').hidden = false;
}

// ---------------- AI Advisor View ----------------

async function loadAdvisorSessions() {
  const res = await apiJson('/api/chat/sessions');
  state.sessions = res.items || [];
  renderSessionList();
  if (state.activeSessionId && state.sessions.some((s) => s.id === state.activeSessionId)) {
    await loadChatMessages(state.activeSessionId);
  } else if (state.sessions.length) {
    state.activeSessionId = state.sessions[0].id;
    renderSessionList();
    await loadChatMessages(state.activeSessionId);
  } else {
    state.activeSessionId = null;
    renderChatMessages([]);
  }
}

function renderSessionList() {
  const host = $('#sessionList');
  const mobSel = $('#mobileSessionSelect');
  if (mobSel) {
    mobSel.innerHTML = state.sessions.length
      ? state.sessions
          .map((s) => `<option value="${s.id}" ${s.id === state.activeSessionId ? 'selected' : ''}>${escHtml(s.title)}</option>`)
          .join('')
      : '<option value="">新对话</option>';
  }
  if (!state.sessions.length) {
    host.innerHTML = '<p class="subtitle" style="padding:10px">暂无历史对话</p>';
    return;
  }
  host.innerHTML = state.sessions
    .map(
      (s) => `
      <div class="session-item ${s.id === state.activeSessionId ? 'active' : ''}" data-sess-id="${s.id}">
        <span class="session-title">${escHtml(s.title)}</span>
        <button class="session-del" data-del-sess="${s.id}" title="删除对话">✕</button>
      </div>`
    )
    .join('');

  host.querySelectorAll('[data-sess-id]').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('[data-del-sess]')) return;
      state.activeSessionId = Number(row.dataset.sessId);
      renderSessionList();
      await loadChatMessages(state.activeSessionId);
    });
  });

  host.querySelectorAll('[data-del-sess]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.delSess);
      await apiJson(`/api/chat/sessions/${id}`, { method: 'DELETE' });
      if (state.activeSessionId === id) state.activeSessionId = null;
      await loadAdvisorSessions();
    });
  });
}

async function loadChatMessages(sessionId) {
  const res = await apiJson(`/api/chat/sessions/${sessionId}/messages`);
  renderChatMessages(res.items || []);
}

function renderChatMessages(messages) {
  const box = $('#chatMessages');
  if (!messages.length) {
    box.innerHTML = `
      <div class="chat-welcome">
        <h3>问我任何蚁巢经营与成本问题</h3>
        <p>我会自动读取你的最新账本统计和近期明细，基于真实数据帮你复盘毛利、定价、运费损耗与原料采购策略。点击下方快捷问题或直接输入即可开始。</p>
      </div>`;
    return;
  }
  box.innerHTML = messages
    .map((m) => {
      const reasonHtml = m.reasoning
        ? `<details class="reasoning-box"><summary>DeepSeek 思考过程</summary><div style="white-space:pre-wrap;margin-top:6px">${escHtml(m.reasoning)}</div></details>`
        : '';
      const bodyHtml = m.role === 'user' ? escHtml(m.content).replace(/\n/g, '<br/>') : renderMarkdown(m.content);
      return `
        <div class="msg-row ${m.role}">
          <div class="msg-bubble">${reasonHtml}${bodyHtml}</div>
        </div>`;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
}

async function sendAdvisorMessage(text) {
  const msg = String(text || '').trim();
  if (!msg || state.chatStreaming) return;

  state.chatStreaming = true;
  $('#chatSendBtn').disabled = true;
  $('#chatInput').value = '';

  const box = $('#chatMessages');
  box.querySelector('.chat-welcome')?.remove();

  const userDiv = document.createElement('div');
  userDiv.className = 'msg-row user';
  userDiv.innerHTML = `<div class="msg-bubble">${escHtml(msg).replace(/\n/g, '<br/>')}</div>`;
  box.appendChild(userDiv);

  const aiDiv = document.createElement('div');
  aiDiv.className = 'msg-row assistant';
  aiDiv.innerHTML = `<div class="msg-bubble"><span class="spinner"></span> 正在结合账本分析...</div>`;
  box.appendChild(aiDiv);
  box.scrollTop = box.scrollHeight;

  const bubble = aiDiv.querySelector('.msg-bubble');
  let accContent = '';
  let accReason = '';

  const rangeKey = $('#advisorRange').value;
  const range = calcPresetRange(rangeKey);

  const repaint = () => {
    const reasonBlock = accReason
      ? `<details class="reasoning-box" open><summary>DeepSeek 思考过程</summary><div style="white-space:pre-wrap;margin-top:6px">${escHtml(accReason)}</div></details>`
      : '';
    bubble.innerHTML = reasonBlock + (accContent ? renderMarkdown(accContent) : '<span class="spinner"></span> 思考中...');
    box.scrollTop = box.scrollHeight;
  };

  try {
    await streamAdvisorChat(
      {
        session_id: state.activeSessionId,
        message: msg,
        start_date: range.start || null,
        end_date: range.end || null,
      },
      {
        onMeta: (ev) => {
          state.activeSessionId = ev.session_id;
        },
        onReasoning: (t) => {
          accReason += t;
          repaint();
        },
        onContent: (t) => {
          accContent += t;
          repaint();
        },
        onError: (errText) => {
          bubble.innerHTML = `<div class="warn-banner" style="margin:0">${escHtml(errText)}</div>`;
        },
        onDone: async () => {
          const res = await apiJson('/api/chat/sessions');
          state.sessions = res.items || [];
          renderSessionList();
        },
      }
    );
  } catch (err) {
    bubble.innerHTML = `<div class="warn-banner" style="margin:0">${escHtml(err.message)}</div>`;
  } finally {
    state.chatStreaming = false;
    $('#chatSendBtn').disabled = false;
  }
}

// ---------------- QR & Lightbox Modals ----------------

async function openQrModal(selectedIp = '') {
  $('#qrModal').hidden = false;
  try {
    const q = selectedIp ? `?ip=${encodeURIComponent(selectedIp)}` : '';
    const info = await apiJson(`/api/network-info${q}`);
    state.networkInfo = info;
    $('#qrSvgWrap').innerHTML = info.qr_svg;
    $('#qrUrlText').textContent = info.lan_url;

    const ipWrap = $('#qrIpSwitchWrap');
    const ipSel = $('#qrIpSelect');
    if (info.lan_ips && info.lan_ips.length > 1) {
      ipWrap.hidden = false;
      ipSel.innerHTML = info.lan_ips
        .map((ip) => `<option value="${escHtml(ip)}" ${ip === info.selected_ip ? 'selected' : ''}>${escHtml(ip)}</option>`)
        .join('');
    } else {
      ipWrap.hidden = true;
    }
  } catch (err) {
    $('#qrSvgWrap').textContent = `获取局域网地址失败：${err.message}`;
  }
}

function openLightbox(src) {
  $('#lightboxImg').src = src;
  $('#lightboxModal').hidden = false;
}

// ---------------- Init & Event Wiring ----------------

async function init() {
  const initialRange = calcPresetRange('30d');
  state.dashStart = initialRange.start;
  state.dashEnd = initialRange.end;
  $('#dashStart').value = state.dashStart;
  $('#dashEnd').value = state.dashEnd;

  // Navigation buttons
  $$('.nav-item, .bn-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $$('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });
  $('#mobileSettingsBtn').addEventListener('click', () => switchView('settings'));

  // Dashboard presets & dates
  $$('#dashPresets .pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $$('#dashPresets .pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.dashPreset = pill.dataset.preset;
      const r = calcPresetRange(state.dashPreset);
      state.dashStart = r.start;
      state.dashEnd = r.end;
      $('#dashStart').value = r.start;
      $('#dashEnd').value = r.end;
      loadDashboard();
    });
  });

  const onCustomDate = () => {
    $$('#dashPresets .pill').forEach((p) => p.classList.remove('active'));
    state.dashStart = $('#dashStart').value;
    state.dashEnd = $('#dashEnd').value;
    loadDashboard();
  };
  $('#dashStart').addEventListener('change', onCustomDate);
  $('#dashEnd').addEventListener('change', onCustomDate);

  $$('#mixChartTabs .mini-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('#mixChartTabs .mini-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.mixTab = tab.dataset.mix;
      renderMixChart();
    });
  });

  $('#seedDemoBtn').addEventListener('click', async () => {
    try {
      await apiJson('/api/demo/seed', { method: 'POST' });
      toast('已加载 15 条蚁巢示例数据，可随时在流水中编辑或删除', 'ok');
      loadDashboard();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Scan sub-modes
  $$('#scanModeTabs .mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('#scanModeTabs .mode-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const mode = tab.dataset.mode;
      $$('.scan-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${mode}`));
    });
  });

  $$('#hintDirectionPills .pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $$('#hintDirectionPills .pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.photoHint = pill.dataset.hint;
    });
  });

  $$('#textHintPills .pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $$('#textHintPills .pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.textHint = pill.dataset.hint;
    });
  });

  // Photo input, drag & drop, clipboard Ctrl+V
  const photoInput = $('#photoInput');
  const dropzone = $('#dropzone');
  photoInput.addEventListener('change', () => {
    handleImageFiles(photoInput.files);
    photoInput.value = '';
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleImageFiles(e.dataTransfer.files);
  });

  window.addEventListener('paste', (e) => {
    if (state.view !== 'scan') return;
    const files = [];
    for (const item of e.clipboardData?.items || []) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      handleImageFiles(files);
      toast(`已粘贴 ${files.length} 张截图，开始自动识价`, 'ok');
    }
  });

  $('#clearQueueBtn').addEventListener('click', () => {
    state.drafts = [];
    renderDraftQueue();
  });

  $('#saveAllQueueBtn').addEventListener('click', async () => {
    const readyDrafts = state.drafts.filter((d) => d.status === 'ready');
    if (!readyDrafts.length) return;
    const items = [];
    for (const d of readyDrafts) {
      const form = $(`[data-draft-id="${d.id}"] form.tx-form`);
      if (form) items.push({ draft: d, payload: readTxFormData(form) });
    }
    try {
      const res = await apiJson('/api/transactions/batch', {
        method: 'POST',
        body: JSON.stringify({ items: items.map((x) => x.payload) }),
      });
      items.forEach((x, idx) => {
        x.draft.status = 'saved';
        x.draft.savedTx = res.items[idx];
      });
      toast(`已批量入账 ${res.created_count} 条记录！`, 'ok');
      renderDraftQueue();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Text parse
  $('#parseTextBtn').addEventListener('click', async () => {
    const txt = $('#textParseInput').value.trim();
    if (!txt) return toast('请先粘贴订单或交易文字', 'err');
    const btn = $('#parseTextBtn');
    btn.disabled = true;
    btn.textContent = '解析中...';
    try {
      const res = await apiJson('/api/scan/text', {
        method: 'POST',
        body: JSON.stringify({ text: txt, hint_direction: state.textHint }),
      });
      const host = $('#textDraftHost');
      host.innerHTML = `
        <div class="card form-card">
          ${res.warning ? `<div class="warn-banner">${escHtml(res.warning)}</div>` : ''}
          ${res.parsed.ai_reason ? `<div class="ai-reason-box">AI 判读：${escHtml(res.parsed.ai_reason)}</div>` : ''}
          ${buildTxFormHtml(res.parsed, { uid: 'text-draft', submitLabel: '确认入账' })}
        </div>`;
      wireTxForm(host.querySelector('form'), async (payload) => {
        await apiJson('/api/transactions', { method: 'POST', body: JSON.stringify(payload) });
        toast('文字账单已入账！', 'ok');
        $('#textParseInput').value = '';
        host.innerHTML = '';
      });
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'DeepSeek 智能解析';
    }
  });

  // Ledger filters & CSV export
  let searchTimer = null;
  $('#ledgerSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadLedger, 220);
  });
  ['#ledgerDir', '#ledgerCat', '#ledgerChannel', '#ledgerStart', '#ledgerEnd'].forEach((sel) => {
    $(sel).addEventListener('change', loadLedger);
  });

  $('#exportCsvBtn').addEventListener('click', async () => {
    try {
      await exportCsvRecords({
        start_date: $('#ledgerStart').value,
        end_date: $('#ledgerEnd').value,
        direction: $('#ledgerDir').value,
        category: $('#ledgerCat').value,
      });
      toast('CSV 账单已导出', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Advisor events
  const startNewChat = () => {
    state.activeSessionId = null;
    renderSessionList();
    renderChatMessages([]);
    $('#chatInput').focus();
  };
  $('#newChatBtn').addEventListener('click', startNewChat);
  $('#mobileNewChatBtn').addEventListener('click', startNewChat);
  $('#mobileSessionSelect')?.addEventListener('change', async (e) => {
    const id = Number(e.target.value);
    if (!id) return;
    state.activeSessionId = id;
    renderSessionList();
    await loadChatMessages(id);
  });

  $$('.chip-prompt').forEach((chip) => {
    chip.addEventListener('click', () => sendAdvisorMessage(chip.dataset.prompt));
  });

  $('#chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    sendAdvisorMessage($('#chatInput').value);
  });

  $('#chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendAdvisorMessage($('#chatInput').value);
    }
  });

  // Settings events
  $('#toggleKeyBtn').addEventListener('click', () => {
    const inp = $('#setApiKey');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('#toggleKeyBtn').textContent = isPwd ? '隐藏' : '显示';
  });

  $$('input[name="recognition_mode"]').forEach((r) => {
    r.addEventListener('change', () => {
      $('#visionConfigBox').hidden = r.value !== 'vision_llm';
    });
  });

  $('#testLlmBtn').addEventListener('click', async () => {
    const box = $('#testLlmResult');
    box.hidden = false;
    box.className = 'test-result';
    box.textContent = '正在测试连接 DeepSeek API...';
    try {
      const res = await apiJson('/api/settings/test-llm', {
        method: 'POST',
        body: JSON.stringify({
          api_key: $('#setApiKey').value,
          base_url: $('#setBaseUrl').value,
          model: $('#setModel').value,
          use_saved_key: !$('#setApiKey').value || $('#setApiKey').value.includes('•'),
        }),
      });
      box.className = `test-result ${res.ok ? 'ok' : 'err'}`;
      box.textContent = res.message;
    } catch (err) {
      box.className = 'test-result err';
      box.textContent = err.message;
    }
  });

  $('#llmSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = $('input[name="recognition_mode"]:checked')?.value || 'ocr_llm';
    try {
      await apiJson('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          llm_api_key: $('#setApiKey').value,
          llm_base_url: $('#setBaseUrl').value,
          llm_model: $('#setModel').value,
          recognition_mode: mode,
          vision_base_url: $('#setVisionBaseUrl').value,
          vision_model: $('#setVisionModel').value,
          vision_api_key: $('#setVisionKey').value,
        }),
      });
      await loadSettings();
      populateSettingsForm();
      toast('API 设置已保存！', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#studioSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiJson('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          studio_name: $('#setStudioName').value,
          product_models: splitListText($('#setModels').value),
          material_tags: splitListText($('#setMaterials').value),
          channels: splitListText($('#setChannels').value),
        }),
      });
      await loadSettings();
      toast('工坊自定义选项已保存！', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#backupExportBtn')?.addEventListener('click', async () => {
    try {
      await exportBackupJson();
      toast('JSON 备份已导出', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#backupImportInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const res = await importBackupJson(txt);
      toast(`成功导入 ${res.imported_count} 条账目！`, 'ok');
      await loadDashboard();
    } catch (err) {
      toast(`导入失败：${err.message}`, 'err');
    } finally {
      e.target.value = '';
    }
  });

  // Hide LAN QR button when running inside standalone Android APK
  if (isStandaloneApp()) {
    $('#openQrBtnDesktop')?.setAttribute('hidden', '');
    $('#openQrBtnMobile')?.setAttribute('hidden', '');
  }

  // Modals & QR
  $('#openQrBtnDesktop').addEventListener('click', () => openQrModal());
  $('#openQrBtnMobile').addEventListener('click', () => openQrModal());
  $('#qrIpSelect').addEventListener('change', (e) => openQrModal(e.target.value));
  $('#copyQrUrlBtn').addEventListener('click', async () => {
    const url = $('#qrUrlText').textContent;
    try {
      await navigator.clipboard.writeText(url);
      toast('局域网链接已复制', 'ok');
    } catch {
      toast('请手动长按复制上方链接');
    }
  });

  $$('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(`#${btn.dataset.closeModal}`).hidden = true;
    });
  });
  $$('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.hidden = true;
    });
  });

  // Re-render SVG trend chart on resize
  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (state.view === 'dashboard' && state.analytics) {
        renderTrendChart($('#trendChart'), state.analytics.trend);
      }
    }, 180);
  });

  // Initial load
  await loadSettings();
  await loadDashboard();
}

init().catch((err) => {
  console.error(err);
  toast(`初始化失败：${err.message}`, 'err');
});
