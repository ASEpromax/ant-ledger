// Zero-dependency crisp interactive SVG charts for desktop & mobile

const PALETTE = [
  '#C65529', // terracotta
  '#1C7C54', // forest jade
  '#D98A2B', // warm ochre
  '#4A6FA5', // slate blue
  '#8B5E83', // plum clay
  '#5A8F7B', // sage
  '#B85D68', // rosewood
];

export function fmtMoney(v) {
  const n = Number(v || 0);
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderTrendChart(container, data) {
  if (!data || !data.length) {
    container.innerHTML = '<div class="chart-empty">当前时间段暂无收支趋势数据</div>';
    return;
  }

  const width = Math.max(container.clientWidth || 640, 320);
  const height = 236;
  const pad = { top: 20, right: 16, bottom: 32, left: 54 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxBar = Math.max(
    ...data.map((d) => Math.max(d.income, d.operating_expense)),
    10
  );
  const minVal = Math.min(0, ...data.map((d) => d.cumulative_profit));
  const maxVal = Math.max(maxBar, ...data.map((d) => d.cumulative_profit), 10);
  const range = Math.max(maxVal - minVal, 1);

  const yOf = (val) => pad.top + plotH - ((val - minVal) / range) * plotH;
  const zeroY = yOf(0);
  const stepX = plotW / data.length;
  const barW = Math.max(4, Math.min(18, stepX * 0.3));

  // Y grid ticks
  const ticks = 4;
  let gridSvg = '';
  for (let i = 0; i <= ticks; i++) {
    const val = minVal + (range * i) / ticks;
    const y = yOf(val);
    gridSvg += `
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}"
        stroke="${Math.abs(val) < 0.01 ? '#D6CFC2' : '#EFECE5'}" stroke-width="1" />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8C857A" font-size="11">
        ${Math.abs(val) >= 1000 ? (val / 1000).toFixed(1) + 'k' : Math.round(val)}
      </text>`;
  }

  let barsSvg = '';
  const linePts = [];
  const labelStride = Math.max(1, Math.ceil(data.length / 7));

  data.forEach((d, i) => {
    const cx = pad.left + stepX * i + stepX / 2;
    const incTop = yOf(d.income);
    const incH = Math.max(0, zeroY - incTop);
    const expTop = yOf(d.operating_expense);
    const expH = Math.max(0, zeroY - expTop);

    barsSvg += `
      <g class="trend-col" data-idx="${i}">
        <rect x="${(cx - barW - 1).toFixed(1)}" y="${incTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${incH.toFixed(1)}" rx="3" fill="#1C7C54" opacity="0.88" />
        <rect x="${(cx + 1).toFixed(1)}" y="${expTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${expH.toFixed(1)}" rx="3" fill="#DC7B67" opacity="0.85" />
        <rect class="hover-hit" x="${(pad.left + stepX * i).toFixed(1)}" y="${pad.top}" width="${stepX.toFixed(1)}" height="${plotH}" fill="transparent" />
      </g>`;

    const py = yOf(d.cumulative_profit);
    linePts.push(`${cx.toFixed(1)},${py.toFixed(1)}`);

    if (i % labelStride === 0 || i === data.length - 1) {
      const shortLbl = d.period.length === 10 ? d.period.slice(5) : d.period;
      barsSvg += `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="#8C857A" font-size="11">${shortLbl}</text>`;
    }
  });

  const dotsSvg = data
    .map((d, i) => {
      const cx = pad.left + stepX * i + stepX / 2;
      const py = yOf(d.cumulative_profit);
      return `<circle cx="${cx.toFixed(1)}" cy="${py.toFixed(1)}" r="3.2" fill="#1F1D1A" stroke="#fff" stroke-width="1.4" />`;
    })
    .join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="收支趋势图">
      ${gridSvg}
      ${barsSvg}
      <polyline fill="none" stroke="#1F1D1A" stroke-width="2" stroke-linejoin="round" points="${linePts.join(' ')}" />
      ${dotsSvg}
    </svg>
    <div class="svg-tooltip" hidden></div>
  `;

  const tip = container.querySelector('.svg-tooltip');
  container.querySelectorAll('.trend-col').forEach((col) => {
    const show = () => {
      const idx = Number(col.dataset.idx);
      const d = data[idx];
      const cx = pad.left + stepX * idx + stepX / 2;
      const pctX = Math.max(16, Math.min(84, (cx / width) * 100));
      tip.innerHTML = `
        <strong>${escHtml(d.period)}</strong><br/>
        收入：${fmtMoney(d.income)}<br/>
        经营支出：${fmtMoney(d.operating_expense)}<br/>
        累计净利：${fmtMoney(d.cumulative_profit)}
      `;
      tip.style.left = `${pctX}%`;
      tip.style.top = '34px';
      tip.hidden = false;
    };
    col.addEventListener('mouseenter', show);
    col.addEventListener('click', show);
  });
  container.addEventListener('mouseleave', () => {
    tip.hidden = true;
  });
}

export function renderDonutChart(container, items, totalLabel = '总支出') {
  if (!items || !items.length) {
    container.innerHTML = '<div class="chart-empty">暂无支出数据</div>';
    return;
  }

  const total = items.reduce((acc, x) => acc + Number(x.amount || 0), 0);
  const size = 166;
  const r = 60;
  const cx = size / 2;
  const cy = size / 2;
  const circ = 2 * Math.PI * r;

  let offset = 0;
  const segs = items
    .map((item, idx) => {
      const frac = total > 0 ? item.amount / total : 0;
      const len = frac * circ;
      const color = PALETTE[idx % PALETTE.length];
      const svg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="22"
        stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}"
        stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 ${cx} ${cy})" />`;
      offset += len;
      return svg;
    })
    .join('');

  const legend = items
    .map((item, idx) => {
      const color = PALETTE[idx % PALETTE.length];
      return `
        <div class="donut-row">
          <div class="donut-row-l">
            <span class="donut-dot" style="background:${color}"></span>
            <span>${escHtml(item.category)}</span>
          </div>
          <div class="num">
            <strong>${fmtMoney(item.amount)}</strong>
            <span style="color:#8C857A;font-size:12px;margin-left:4px">${item.ratio}%</span>
          </div>
        </div>`;
    })
    .join('');

  container.innerHTML = `
    <div class="donut-wrap">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="flex-shrink:0">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#F1EEE7" stroke-width="22" />
        ${segs}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="#8C857A" font-size="11">${totalLabel}</text>
        <text x="${cx}" y="${cy + 15}" text-anchor="middle" fill="#1F1D1A" font-size="14" font-weight="700">¥${Math.round(total).toLocaleString()}</text>
      </svg>
      <div class="donut-legend">${legend}</div>
    </div>
  `;
}

export function renderRankingBars(container, items, config) {
  if (!items || !items.length) {
    container.innerHTML = `<div class="chart-empty">${escHtml(config.emptyText || '暂无数据')}</div>`;
    return;
  }

  const maxVal = Math.max(...items.map((x) => Number(x[config.valueKey] || 0)), 1);
  const html = items
    .slice(0, 7)
    .map((item, idx) => {
      const val = Number(item[config.valueKey] || 0);
      const pct = Math.max(4, Math.round((val / maxVal) * 100));
      const color = config.color || PALETTE[idx % PALETTE.length];
      return `
        <div class="rank-item">
          <div class="rank-item-head">
            <strong>${escHtml(item[config.labelKey] || '未分类')}</strong>
            <span class="rank-item-meta">${config.metaFn(item)}</span>
          </div>
          <div class="rank-bar-bg">
            <div class="rank-bar-fg" style="width:${pct}%;background:${color}"></div>
          </div>
        </div>`;
    })
    .join('');

  container.innerHTML = `<div class="rank-list">${html}</div>`;
}
