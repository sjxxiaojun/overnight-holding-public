const BOARD_LABELS = {
  mainboard: "主板10cm",
  cyb: "创业板20cm",
  kc: "科创板20cm",
  bse: "北交所",
};

const TRACK_LABELS = {
  C1: "C1 冰点抗跌",
  C2: "C2 连跌超跌",
  C3: "C3 主板低波",
};

const V4_MODE_META = {
  TRACK_A_C1: { short: "Track A · C1 冰点抗跌", tone: "hot" },
  TRACK_A_C2: { short: "Track A · C2 连跌超跌", tone: "hot" },
  TRACK_A_FUSION: { short: "Track A · C1+C2 融合", tone: "hot" },
  TRACK_B_C3: { short: "Track B · C3 主板低波", tone: "accent" },
  CASH_DEFENSE: { short: "空仓防守 · 逆回购", tone: "cold" },
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function isFiniteNum(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function fmtPct(value, digits = 1) {
  if (!isFiniteNum(value)) return "--";
  return `${(value * 100).toFixed(digits)}%`;
}

export function fmtSignedPct(value, digits = 2) {
  if (!isFiniteNum(value)) return "--";
  const pct = value * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(digits)}%`;
}

export function num(value, digits = 2) {
  if (!isFiniteNum(Number(value))) return "--";
  return Number(value).toFixed(digits);
}

export function formatSyncTime(iso) {
  if (!iso) return "本地快照";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return `同步于 ${iso}`;
  const dt = new Date(parsed + 8 * 3600 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  const hh = String(dt.getUTCHours()).padStart(2, "0");
  const mm = String(dt.getUTCMinutes()).padStart(2, "0");
  return `同步于 ${y}-${m}-${d} ${hh}:${mm} CST`;
}

export function isV4State(state, latest) {
  return (
    state?.schema_version === "v4.0" ||
    state?.params?.strategy_version === "v4_dual_track_fs" ||
    latest?.engine_version === "v4"
  );
}

export function isV4Record(record) {
  return Boolean(
    record &&
      (record.engine_version === "v4" ||
        typeof record.mode === "string" ||
        record.breadth != null ||
        record.sizing != null),
  );
}

export function isV4Verification(record) {
  return Boolean(
    record &&
      (record.verification_version === "v4_close_sell_net" ||
        (Array.isArray(record.verification_details) && isFiniteNum(record.portfolio_net_ret))),
  );
}

export function isLegacyVerification(record) {
  return Boolean(record && isFiniteNum(record.win_rate));
}

export function historyEntries(history) {
  return Object.entries(history || {})
    .filter(([date]) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, record]) => ({ date, ...record }));
}

export function latestVerified(entries) {
  return (
    [...entries]
      .reverse()
      .find((record) => isV4Verification(record) || isLegacyVerification(record)) || null
  );
}

export function legacyModeFor(winRate, pickCount) {
  if (isFiniteNum(winRate) && winRate < 0.5) return "稳健防守";
  if (isFiniteNum(winRate) && winRate >= 0.7) return "激进进攻";
  return pickCount >= 3 ? "激进进攻" : "稳健防守";
}

export function resolveModeInfo(record, fallbackWinRate) {
  if (record?.mode && V4_MODE_META[record.mode]) {
    return {
      code: record.mode,
      label: V4_MODE_META[record.mode].short,
      fullLabel: record.mode_label || V4_MODE_META[record.mode].short,
      tone: V4_MODE_META[record.mode].tone,
    };
  }
  if (record?.circuit_breaker_triggered) {
    return {
      code: "CIRCUIT_BREAKER",
      label: "大盘熔断空仓",
      fullLabel: "旧版大盘熔断空仓",
      tone: "cold",
    };
  }
  const winRate = isFiniteNum(record?.win_rate) ? record.win_rate : fallbackWinRate;
  const legacyLabel = legacyModeFor(winRate, (record?.picks || []).length);
  return {
    code: legacyLabel === "稳健防守" ? "LEGACY_DEFENSE" : "LEGACY_OFFENSE",
    label: legacyLabel,
    fullLabel: legacyLabel,
    tone: legacyLabel === "稳健防守" ? "cold" : "hot",
  };
}

export function boardLabel(board) {
  return BOARD_LABELS[board] || board || "";
}

export function trackLabel(track) {
  return TRACK_LABELS[track] || track || "";
}

export function permissionsSummary(permissions) {
  if (!permissions) return "主板 + 创业板 · 屏蔽 68*/北交所";
  const parts = ["主板"];
  if (permissions.allow_cyb !== false) parts.push("创业板");
  if (permissions.allow_kc) parts.push("科创板");
  const blocked = [];
  if (!permissions.allow_kc) blocked.push("68*");
  blocked.push("北交所");
  return `${parts.join("+")} · 屏蔽 ${blocked.join("/")}`;
}

export function sizingSummary(sizing, pickCount = 0) {
  if (!sizing) return "";
  const maxPos = isFiniteNum(sizing.max_total_pos) ? `${Math.round(sizing.max_total_pos * 100)}%` : "50%";
  const slotPct = isFiniteNum(sizing.slot_weight) ? `${Math.round(sizing.slot_weight * 100)}%` : "10%";
  const modeCn = sizing.position_mode === "full" ? "满仓" : "半仓";
  return `${modeCn} ${maxPos} (${slotPct}/槽 · ${pickCount}/${sizing.max_slots || 5}槽)`;
}

export function parseSlotPosition(pick, sizing) {
  if (typeof pick?.position === "string" && pick.position.trim()) return pick.position.trim();
  if (isFiniteNum(pick?.slot_weight)) return `${Math.round(pick.slot_weight * 100)}%`;
  if (isFiniteNum(sizing?.slot_weight)) return `${Math.round(sizing.slot_weight * 100)}%`;
  return "10%";
}

export function buildBreadthHtml(record) {
  const b = record?.breadth;
  const t = record?.triggers;
  if (!b && !t) return "";

  const cells = [];
  if (b) {
    const advTone = isFiniteNum(b.adv_ratio)
      ? b.adv_ratio < 0.2
        ? "danger"
        : b.adv_ratio > 0.5
          ? "cold"
          : ""
      : "";
    cells.push(`
      <div class="breadth-cell">
        <span>上涨家数占比</span>
        <strong class="${advTone}">${fmtPct(b.adv_ratio, 1)}</strong>
        <small>前日 ${fmtPct(b.prev_adv_ratio, 1)}</small>
      </div>
    `);
    const medTone = isFiniteNum(b.median_ret) ? (b.median_ret >= 0 ? "cold" : "danger") : "";
    cells.push(`
      <div class="breadth-cell">
        <span>个股中位数涨跌</span>
        <strong class="${medTone}">${fmtSignedPct(b.median_ret, 2)}</strong>
        <small>3日累计中位 ${fmtSignedPct(b.median_ret_3d, 2)}</small>
      </div>
    `);
    cells.push(`
      <div class="breadth-cell">
        <span>全市场平均收盘位</span>
        <strong class="accent">${isFiniteNum(b.mean_close_pos) ? b.mean_close_pos.toFixed(3) : "--"}</strong>
        <small>大跌(≤-5%)占比 ${fmtPct(b.big_down_ratio, 2)}</small>
      </div>
    `);
    cells.push(`
      <div class="breadth-cell">
        <span>涨停 / 跌停家数</span>
        <strong><span class="cold">${b.lu_cnt ?? "--"}</span> / <span class="danger">${b.ld_cnt ?? "--"}</span></strong>
        <small>全A有效样本 ${b.sample_count ?? "--"} 只</small>
      </div>
    `);
  }

  let triggersHtml = "";
  if (t) {
    const pills = [
      {
        label: `C1 冰点抗跌 (<20%)`,
        active: Boolean(t.c1_triggered),
        cls: "triggered",
        extra: t.c1_triggered ? `· ${t.c1_count ?? 0}只` : "",
      },
      {
        label: `C2 连跌三日 (3d<-3%)`,
        active: Boolean(t.c2_triggered),
        cls: "triggered",
        extra: t.c2_triggered ? `· ${t.c2_count ?? 0}只` : "",
      },
      {
        label: `C3 T5a 冰点次日修复`,
        active: Boolean(t.c3_t5a_triggered),
        cls: "triggered-defense",
        extra: "",
      },
      {
        label: `C3 T5b 尾盘普涨高收`,
        active: Boolean(t.c3_t5b_triggered),
        cls: "triggered-defense",
        extra: "",
      },
    ];
    triggersHtml = `
      <div class="trigger-strip">
        ${pills
          .map(
            (p) => `
          <span class="trigger-pill ${p.active ? p.cls : ""}">
            ${p.active ? "● 已触发" : "○ 未触发"} · ${escapeHtml(p.label)}${escapeHtml(p.extra)}
          </span>`,
          )
          .join("")}
      </div>`;
  }

  return `
    <div class="breadth-head">
      <h2>全市场宽度与事件触发器</h2>
      <span class="muted">${escapeHtml(record.date || "")}${record.data_source ? ` · 数据源 ${escapeHtml(record.data_source)}` : ""}</span>
    </div>
    ${cells.length ? `<div class="breadth-grid">${cells.join("")}</div>` : ""}
    ${triggersHtml}
  `;
}

function buildSlotPips(filled, total = 5) {
  const count = Math.max(1, Number(total) || 5);
  return Array.from({ length: count }, (_, idx) => `<span class="slot-pip ${idx < filled ? "filled" : ""}"></span>`).join("");
}

export function buildPicksHtml(record) {
  const picks = Array.isArray(record?.picks) ? record.picks : [];
  const v4 = isV4Record(record);

  if (!picks.length) {
    if (record?.mode === "CASH_DEFENSE" || v4) {
      const sizing = record?.sizing || { max_slots: 5, deployed_weight: 0, cash_weight: 1 };
      const maxSlots = sizing.max_slots || 5;
      return `
        <article class="defense-card" data-mode="CASH_DEFENSE">
          <div class="defense-head">
            <span class="chip cold">CASH_DEFENSE · 主动空仓防守</span>
            <div class="slot-pips" aria-label="槽位使用 0/${maxSlots}">${buildSlotPips(0, maxSlots)}</div>
          </div>
          <h3 class="defense-title">${escapeHtml(record?.mode_label || "空仓防守模式（现金 / 国债逆回购）")}</h3>
          <p class="defense-desc">
            今日市场既未进入极端情绪冰点（Track A），也未触发冰点次日修复或尾盘普涨抢筹（Track B），属于非事件常规震荡区间。
            依据 V4 全市场审计纪律，坚决执行 100% 空仓防守，闲置资金可在 14:50 后操作 1 天期国债逆回购（GC001 / R-001）静待下一次高胜率事件。
          </p>
          <div class="stock-footer">
            <span class="chip cold">股票敞口 ${fmtPct(sizing.deployed_weight ?? 0, 0)}</span>
            <span class="chip accent">现金 / 逆回购 ${fmtPct(sizing.cash_weight ?? 1, 0)}</span>
            <span class="chip">已用槽位 0 / ${maxSlots}</span>
            <span class="chip">${escapeHtml(permissionsSummary(record?.permissions))}</span>
          </div>
        </article>`;
    }
    if (record?.circuit_breaker_triggered) {
      return `
        <article class="defense-card circuit" data-mode="CIRCUIT_BREAKER">
          <div class="defense-head">
            <span class="chip hot">CIRCUIT_BREAKER · 大盘熔断</span>
          </div>
          <h3 class="defense-title">大盘熔断空仓避险</h3>
          <p class="defense-desc">当日触发大盘风控熔断阈值，暂停尾盘潜伏开仓，保留现金防守。</p>
        </article>`;
    }
    return `<div class="empty">今日没有满足严格条件的标的，建议空仓。</div>`;
  }

  const parts = [];
  if (v4) {
    const sizing = record?.sizing || {};
    const maxSlots = sizing.max_slots || 5;
    const deployed = isFiniteNum(sizing.deployed_weight)
      ? sizing.deployed_weight
      : picks.reduce((sum, p) => sum + (isFiniteNum(p.slot_weight) ? p.slot_weight : 0.1), 0);
    const cash = isFiniteNum(sizing.cash_weight) ? sizing.cash_weight : Math.max(0, 1 - deployed);
    parts.push(`
      <div class="slot-banner">
        <div>
          <strong>${escapeHtml(record.mode_label || resolveModeInfo(record).fullLabel)}</strong>
          <span class="muted">固定 ${maxSlots} 槽位 · 已启用 ${picks.length}/${maxSlots} 槽 · 实投 ${fmtPct(deployed, 0)} · 留存现金 ${fmtPct(cash, 0)}</span>
        </div>
        <div class="slot-pips" aria-label="槽位使用 ${picks.length}/${maxSlots}">${buildSlotPips(picks.length, maxSlots)}</div>
      </div>
    `);
  }

  for (const pick of picks) {
    const isV4Pick = Boolean(
      v4 || pick.track || pick.exit_plan || pick.exit_rule || isFiniteNum(pick.slot_weight),
    );
    if (isV4Pick) {
      const posText = parseSlotPosition(pick, record?.sizing);
      const exitText = pick.exit_plan || pick.exit_rule || "T+1 14:50 收盘卖出 (close_sell)";
      const guardText = isFiniteNum(pick.black_swan_guard)
        ? `黑天鹅防线 -7% (${num(pick.black_swan_guard)})`
        : "仅设 -7% 黑天鹅防线";
      const trackCls = pick.track === "C3" ? "track-c3" : "";
      const retTone = isFiniteNum(pick.ret1) ? (pick.ret1 >= 0 ? "cold" : "danger") : "";

      let extraLabel = "换手率";
      let extraVal = isFiniteNum(pick.turnover) ? `${num(pick.turnover, 2)}%` : "--";
      let extraTone = "";
      if (pick.track === "C2" && isFiniteNum(pick.ret3)) {
        extraLabel = "3日累计涨跌";
        extraVal = fmtSignedPct(pick.ret3, 2);
        extraTone = pick.ret3 >= 0 ? "cold" : "danger";
      } else if (pick.track === "C3" && isFiniteNum(pick.std_20)) {
        extraLabel = "20日波动率";
        extraVal = fmtPct(pick.std_20, 2);
        extraTone = "accent";
      }

      parts.push(`
        <article class="stock-card" data-track="${escapeHtml(pick.track || "")}">
          <header class="stock-head">
            <div>
              <div class="stock-title-row">
                <h2>${escapeHtml(pick.name)}</h2>
                ${pick.board ? `<span class="chip">${escapeHtml(boardLabel(pick.board))}</span>` : ""}
              </div>
              <span class="stock-code">${escapeHtml(pick.symkey)}</span>
            </div>
            ${pick.track ? `<span class="stock-track-tag ${trackCls}">${escapeHtml(trackLabel(pick.track))}</span>` : ""}
          </header>
          <div class="stock-fields four-col">
            <div class="field"><span>尾盘参考价</span><strong>${num(pick.buy_price)}</strong></div>
            <div class="field"><span>日涨跌 / 收盘位</span><strong class="${retTone}">${fmtSignedPct(pick.ret1, 2)}</strong><small class="muted">收盘位 ${isFiniteNum(pick.close_pos) ? pick.close_pos.toFixed(2) : "--"}</small></div>
            <div class="field"><span>成交额</span><strong>${isFiniteNum(pick.amount_yi) ? `${num(pick.amount_yi, 2)} 亿` : "--"}</strong></div>
            <div class="field"><span>${extraLabel}</span><strong class="${extraTone}">${extraVal}</strong></div>
          </div>
          <p class="plan">${escapeHtml(pick.plan || "")}</p>
          <footer class="stock-footer">
            <span class="chip accent">固定仓位 ${escapeHtml(posText)}</span>
            <span class="chip cold">退出 ${escapeHtml(exitText)}</span>
            <span class="chip danger">${escapeHtml(guardText)}</span>
          </footer>
        </article>
      `);
    } else {
      const range = pick.trigger_range || `${pick.trigger_low} - ${pick.trigger_high}`;
      parts.push(`
        <article class="stock-card">
          <header class="stock-head">
            <div>
              <div class="stock-title-row">
                <h2>${escapeHtml(pick.name)}</h2>
                ${pick.sector ? `<span class="chip">${escapeHtml(pick.sector)}</span>` : ""}
              </div>
              <span class="stock-code">${escapeHtml(pick.symkey)}</span>
            </div>
            <div class="stock-score">${escapeHtml(pick.score ?? "--")}</div>
          </header>
          <div class="stock-fields">
            <div class="field"><span>信号价</span><strong>${num(pick.buy_price)}</strong></div>
            <div class="field"><span>触发区间</span><strong>${escapeHtml(range)}</strong></div>
          </div>
          <p class="plan">${escapeHtml(pick.plan || "")}</p>
          <footer class="stock-footer">
            <span class="chip">仓位 ${escapeHtml(pick.position || "8%")}</span>
            <span class="chip danger">止损 ${num(pick.stop_loss)}</span>
            <span class="chip cold">止盈 ${num(pick.take_profit)}</span>
          </footer>
        </article>
      `);
    }
  }

  return parts.join("");
}

export function buildAvoidHtml(items) {
  if (!Array.isArray(items) || !items.length) {
    return `<div class="empty">暂无避险名单。</div>`;
  }
  return items
    .map(
      (item) => `
    <article class="avoid-card">
      <div class="avoid-head">
        <strong>${escapeHtml(item.name)}</strong>
        <span class="chip">${escapeHtml(item.symkey)}</span>
        ${item.board ? `<span class="chip">${escapeHtml(boardLabel(item.board))}</span>` : ""}
      </div>
      <p>${escapeHtml(item.reason)}</p>
    </article>
  `,
    )
    .join("");
}

export function buildParamsHtml(params) {
  const p = params || {};
  if (p.strategy_version === "v4_dual_track_fs") {
    return `
      <div><dt>策略架构</dt><dd>V4 双轨事件狙击</dd></div>
      <div><dt>槽位 / 双边成本</dt><dd>固定 ${p.max_slots ?? 5} 槽 · ${fmtPct(p.cost_rate ?? 0.0015, 2)}</dd></div>
      <div><dt>基础流动门槛</dt><dd>成交 ≥ ${num((p.min_amount_base ?? 1.5e8) / 1e8, 2)} 亿 · ≥ ${num(p.min_price ?? 2, 1)} 元</dd></div>
      <div><dt>C1 冰点抗跌</dt><dd>上涨 &lt; ${fmtPct(p.c1_adv_ratio_th ?? 0.2, 0)} · 收盘位 ≥ ${num(p.c1_close_pos_min ?? 0.55, 2)}</dd></div>
      <div><dt>C2 连跌超跌</dt><dd>3日中位 &lt; ${fmtSignedPct(p.c2_median_ret_3d_th ?? -0.03, 1)} · 3日 ≤ ${fmtSignedPct(p.c2_ret3_max ?? -0.05, 0)}</dd></div>
      <div><dt>C3 低波防守</dt><dd>前&lt;${fmtPct(p.c3_prev_adv_th ?? 0.3, 0)}今&gt;${fmtPct(p.c3_now_adv_th ?? 0.5, 0)} 或 收盘位&gt;${num(p.c3_mean_close_pos_th ?? 0.65, 2)}</dd></div>
      <div><dt>退出纪律</dt><dd>T+1 14:50 收盘卖出</dd></div>
    `;
  }
  return `
    <div><dt>最小成交额</dt><dd>${num((p.min_turnover || 0) / 100000000, 2)} 亿</dd></div>
    <div><dt>MA10 偏离</dt><dd>${num((p.max_dist_ma10 || 0) * 100, 1)}%</dd></div>
    <div><dt>最大振幅</dt><dd>${num((p.max_amplitude || 0) * 100, 1)}%</dd></div>
    <div><dt>5 日跌幅阈值</dt><dd>${num((p.min_drop_5d || 0) * 100, 1)}%</dd></div>
  `;
}

export function buildBarsHtml(verifiedEntries) {
  if (!verifiedEntries.length) {
    return `<div class="empty">暂无已验证数据。</div>`;
  }
  return verifiedEntries
    .slice(-15)
    .map((record) => {
      if (isV4Verification(record)) {
        const netRet = record.portfolio_net_ret ?? 0;
        const wrPct = Math.round((record.win_rate_net ?? 0) * 100);
        const height = Math.min(100, Math.max(Math.round(Math.abs(netRet) * 1800), 12));
        const cls = netRet >= 0 ? "bar-v4-pos" : "bar-v4-neg";
        const title = `${record.date} V4收盘核验：组合净收益 ${fmtSignedPct(netRet, 2)}，净胜率 ${wrPct}%`;
        return `
          <div class="bar ${cls}" title="${escapeHtml(title)}">
            <span>${fmtSignedPct(netRet, 1)}</span>
            <i style="height:${height}%"></i>
            <b>${escapeHtml(record.date.slice(5))}</b>
          </div>`;
      }
      const pct = Math.round((record.win_rate ?? 0) * 100);
      return `
        <div class="bar" title="${escapeHtml(`${record.date} 旧版次日冲高胜率 ${pct}%`)}">
          <span>${pct}%</span>
          <i style="height:${Math.max(pct, 4)}%"></i>
          <b>${escapeHtml(record.date.slice(5))}</b>
        </div>`;
    })
    .join("");
}

function legacyResultLabel(pick, perf, recordVerified) {
  if (pick.reached_target === true || perf?.passed === true) return "是";
  if (pick.reached_target === false || perf?.passed === false) return "否";
  return recordVerified ? "汇总已验证" : "待验证";
}

export function buildHistoryCardHtml(record) {
  const v4Rec = isV4Record(record);
  const v4Ver = isV4Verification(record);
  const legacyVer = isLegacyVerification(record);
  const modeInfo = resolveModeInfo(record);
  const picks = Array.isArray(record.picks) ? record.picks : [];
  const verBadge = v4Rec
    ? `<span class="tag-ver v4">V4</span>`
    : `<span class="tag-ver v3">V3</span>`;

  let statusHtml = `<span class="muted">待验证</span>`;
  if (v4Ver) {
    const tone = (record.portfolio_net_ret ?? 0) >= 0 ? "cold" : "danger";
    statusHtml = `<span class="${tone}">净收益 ${fmtSignedPct(record.portfolio_net_ret, 2)} · 净胜率 ${fmtPct(record.win_rate_net, 1)}</span>`;
  } else if (record.mode === "CASH_DEFENSE" || (record.circuit_breaker_triggered && !picks.length)) {
    statusHtml = `<span class="cold">空仓 0.00%</span>`;
  } else if (legacyVer) {
    statusHtml = `<span>${fmtPct(record.win_rate, 1)}</span>`;
  }

  let breadthStrip = "";
  if (record.breadth) {
    const b = record.breadth;
    breadthStrip = `
      <div class="history-breadth">
        <span>上涨占比 ${fmtPct(b.adv_ratio, 1)}</span>
        <span>中位 ${fmtSignedPct(b.median_ret, 2)}</span>
        <span>3日中位 ${fmtSignedPct(b.median_ret_3d, 2)}</span>
        <span>收盘位 ${isFiniteNum(b.mean_close_pos) ? b.mean_close_pos.toFixed(2) : "--"}</span>
        <span>涨跌停 ${b.lu_cnt ?? "--"}/${b.ld_cnt ?? "--"}</span>
      </div>`;
  }

  let bodyHtml = "";
  if (v4Ver && Array.isArray(record.verification_details) && record.verification_details.length) {
    const legacyNote = legacyVer
      ? `<p class="aggregate-note">已按 V4 T+1 收盘扣 ${fmtPct(record.cost_rate ?? 0.0015, 2)} 成本真实核验（核验日 ${escapeHtml(record.verified_on || "--")}；旧版次日冲高口径胜率为 ${fmtPct(record.win_rate, 1)}）。</p>`
      : `<p class="aggregate-note">V4 T+1 收盘净收益核验（核验日 ${escapeHtml(record.verified_on || "--")} · 实投 ${fmtPct(record.deployed_weight, 0)} · 已扣 ${fmtPct(record.cost_rate ?? 0.0015, 2)} 成本）。</p>`;
    const headerRow = `
      <div class="history-row history-row-header v4-cols">
        <span>标的</span><span>买入价</span><span>T+1收盘</span><span>净收益</span><span>仓位/贡献</span><span>状态</span>
      </div>`;
    const rows = record.verification_details
      .map((row) => {
        const tone = (row.net_ret ?? 0) >= 0 ? "cold" : "danger";
        const trackTag = picks.find((p) => p.symkey === row.symkey)?.track;
        return `
          <div class="history-row v4-cols">
            <span><b>${escapeHtml(row.name)}</b><small class="muted">${escapeHtml(row.symkey)}${trackTag ? ` · ${escapeHtml(trackTag)}` : ""}</small></span>
            <span>${num(row.buy_price)}</span>
            <span>${num(row.next_close)}</span>
            <span class="${tone}">${fmtSignedPct(row.net_ret, 2)}</span>
            <span>${fmtPct(row.slot_weight, 0)} / <b class="${tone}">${fmtSignedPct(row.contrib, 2)}</b></span>
            <span class="${row.win ? "cold" : "danger"}">${row.win ? "净盈利" : "净亏损"}</span>
          </div>`;
      })
      .join("");
    bodyHtml = legacyNote + headerRow + rows;
  } else if (record.mode === "CASH_DEFENSE" && !picks.length) {
    bodyHtml = `<p class="aggregate-note">非事件震荡日主动空仓防守：股票敞口 0%，留存 100% 现金 / 国债逆回购。</p>`;
  } else if (record.circuit_breaker_triggered && !picks.length) {
    bodyHtml = `<p class="aggregate-note">触发旧版大盘熔断机制，当日空仓避险。</p>`;
  } else if (v4Rec && picks.length) {
    const headerRow = `
      <div class="history-row history-row-header">
        <span>标的</span><span>尾盘价</span><span>日涨跌</span><span>仓位</span><span>状态</span>
      </div>`;
    const rows = picks
      .map(
        (pick) => `
      <div class="history-row">
        <span><b>${escapeHtml(pick.name)}</b><small class="muted">${escapeHtml(pick.symkey)}${pick.track ? ` · ${escapeHtml(pick.track)}` : ""}</small></span>
        <span>${num(pick.buy_price)}</span>
        <span class="${isFiniteNum(pick.ret1) ? (pick.ret1 >= 0 ? "cold" : "danger") : ""}">${fmtSignedPct(pick.ret1, 2)}</span>
        <span>${escapeHtml(parseSlotPosition(pick, record.sizing))}</span>
        <span class="muted">待 T+1 核验</span>
      </div>`,
      )
      .join("");
    bodyHtml = headerRow + rows;
  } else {
    const perfMap = new Map(
      (Array.isArray(record.picks_performance) ? record.picks_performance : []).map((item) => [
        item.symkey,
        item,
      ]),
    );
    const hasPerPick =
      picks.some((pick) => pick.reached_target != null) || perfMap.size > 0;
    const aggregateOnly = legacyVer && !hasPerPick;
    const rows = picks
      .map((pick) => {
        const perf = perfMap.get(pick.symkey);
        const highVal = pick.today_high || (isFiniteNum(perf?.high_today) ? num(perf.high_today) : "--");
        const chgVal =
          pick.price_change_str ||
          (isFiniteNum(perf?.profit) ? fmtSignedPct(perf.profit, 2) : "--");
        return `
          <div class="history-row">
            <span><b>${escapeHtml(pick.name)}</b><small class="muted">${escapeHtml(pick.symkey)}</small></span>
            <span>${num(pick.buy_price)}</span>
            <span>${escapeHtml(highVal)}</span>
            <span>${escapeHtml(chgVal)}</span>
            <span>${escapeHtml(legacyResultLabel(pick, perf, legacyVer))}</span>
          </div>`;
      })
      .join("");
    bodyHtml = `${aggregateOnly ? `<p class="aggregate-note">本地快照已保存汇总胜率，未保存逐票最高价明细。</p>` : ""}${rows}`;
  }

  return `
    <article class="history-card ${v4Rec || v4Ver ? "is-v4" : ""}" data-date="${escapeHtml(record.date)}">
      <div class="history-head">
        <div class="history-head-left">
          <strong>${escapeHtml(record.date)}</strong>
          ${verBadge}
          <span class="${modeInfo.tone}">${escapeHtml(modeInfo.label)}</span>
        </div>
        <div class="history-head-right">
          ${statusHtml}
        </div>
      </div>
      ${breadthStrip}
      ${bodyHtml}
    </article>`;
}

export function filterHistoryEntries(entries, filterKey) {
  const reversed = [...entries].reverse();
  if (filterKey === "v4") {
    return reversed.filter((r) => isV4Record(r) || isV4Verification(r));
  }
  if (filterKey === "verified") {
    return reversed.filter((r) => isV4Verification(r) || isLegacyVerification(r));
  }
  if (filterKey === "defense") {
    return reversed.filter((r) => r.mode === "CASH_DEFENSE" || r.circuit_breaker_triggered);
  }
  return reversed;
}

export function buildDashboardModel(state, meta = {}) {
  const entries = historyEntries(state?.history);
  const latest = entries.at(-1) || null;
  const v4 = isV4State(state, latest);
  const verifiedAll = entries.filter((r) => isV4Verification(r) || isLegacyVerification(r));
  const v4Verified = entries.filter((r) => isV4Verification(r));
  const legacyVerified = entries.filter((r) => isLegacyVerification(r));
  const lastVerified = latestVerified(entries);

  const modeInfo = resolveModeInfo(latest, lastVerified?.win_rate);
  const legacyAvg = legacyVerified.length
    ? legacyVerified.reduce((sum, r) => sum + r.win_rate, 0) / legacyVerified.length
    : 0;
  const v4AvgPortRet = v4Verified.length
    ? v4Verified.reduce((sum, r) => sum + (r.portfolio_net_ret ?? 0), 0) / v4Verified.length
    : null;
  const v4AvgWinNet = v4Verified.length
    ? v4Verified.reduce((sum, r) => sum + (r.win_rate_net ?? 0), 0) / v4Verified.length
    : null;

  return {
    v4,
    entries,
    latest,
    verifiedAll,
    v4Verified,
    legacyVerified,
    lastVerified,
    modeInfo,
    legacyAvg,
    v4AvgPortRet,
    v4AvgWinNet,
    meta,
  };
}

function byId(id) {
  return document.getElementById(id);
}

function renderHistoryList(entries, filterKey = "all") {
  const filtered = filterHistoryEntries(entries, filterKey);
  const container = byId("historyList");
  if (!filtered.length) {
    container.innerHTML = `<div class="empty">当前筛选条件下暂无历史记录。</div>`;
    return;
  }
  container.innerHTML = filtered.map((record) => buildHistoryCardHtml(record)).join("");
}

function renderFilters(entries, hasV4) {
  const host = byId("historyFilters");
  const counts = {
    all: entries.length,
    v4: entries.filter((r) => isV4Record(r) || isV4Verification(r)).length,
    verified: entries.filter((r) => isV4Verification(r) || isLegacyVerification(r)).length,
    defense: entries.filter((r) => r.mode === "CASH_DEFENSE" || r.circuit_breaker_triggered).length,
  };
  const buttons = [
    { key: "all", label: `全部 (${counts.all})` },
    ...(hasV4 || counts.v4 > 0 ? [{ key: "v4", label: `V4 记录 (${counts.v4})` }] : []),
    { key: "verified", label: `已核验 (${counts.verified})` },
    { key: "defense", label: `空仓防守 (${counts.defense})` },
  ];

  let activeKey = "all";
  const paint = () => {
    host.innerHTML = buttons
      .map(
        (btn) =>
          `<button type="button" class="filter-btn ${btn.key === activeKey ? "active" : ""}" data-filter="${btn.key}">${escapeHtml(btn.label)}</button>`,
      )
      .join("");
    renderHistoryList(entries, activeKey);
  };

  host.addEventListener("click", (event) => {
    const target = event.target.closest("button[data-filter]");
    if (!target) return;
    activeKey = target.dataset.filter || "all";
    paint();
  });

  paint();
}

export async function main() {
  const [state, meta] = await Promise.all([
    fetch("./data/state.json").then((response) => response.json()),
    fetch("./data/meta.json").then((response) => response.json()).catch(() => ({})),
  ]);

  const model = buildDashboardModel(state, meta);
  const {
    v4,
    entries,
    latest,
    verifiedAll,
    v4Verified,
    legacyVerified,
    lastVerified,
    modeInfo,
    legacyAvg,
    v4AvgPortRet,
    v4AvgWinNet,
  } = model;

  byId("versionBadge").textContent = v4 ? "V4.0 双轨狙击" : "V3 兼容快照";
  byId("subtitle").textContent = v4
    ? "全A事件驱动双轨潜伏 · 固定5槽位 · T+1 收盘净收益核验"
    : "尾盘潜伏名单 · 次日冲高验证 · 本地 skill 快照";
  byId("syncTime").textContent = formatSyncTime(meta.generatedAt);

  byId("latestDate").textContent = latest?.date || "--";
  byId("latestSub").textContent = latest
    ? isV4Record(latest)
      ? `V4 全A扫描 · 样本 ${latest.breadth?.sample_count ?? "--"} 只`
      : "V3 历史记录"
    : "暂无交易日";

  const modeEl = byId("mode");
  modeEl.textContent = modeInfo.label;
  modeEl.className = modeInfo.tone;
  byId("modeSub").textContent = latest?.sizing
    ? `实投 ${fmtPct(latest.sizing.deployed_weight, 0)} · 现金 ${fmtPct(latest.sizing.cash_weight, 0)}`
    : `${(latest?.picks || []).length} 只入选标的`;

  const winEl = byId("winRate");
  if (lastVerified && isV4Verification(lastVerified)) {
    byId("winRateLabel").textContent = "最近 T+1 收盘净收益";
    winEl.textContent = fmtSignedPct(lastVerified.portfolio_net_ret, 2);
    winEl.className = (lastVerified.portfolio_net_ret ?? 0) >= 0 ? "cold" : "danger";
    byId("winRateSub").textContent = `${lastVerified.date} · 净胜率 ${fmtPct(lastVerified.win_rate_net, 1)} (扣0.15%)`;
  } else if (lastVerified && isLegacyVerification(lastVerified)) {
    byId("winRateLabel").textContent = "昨日验证胜率";
    winEl.textContent = fmtPct(lastVerified.win_rate, 1);
    winEl.className = lastVerified.win_rate >= 0.5 ? "cold" : "danger";
    byId("winRateSub").textContent = `${lastVerified.date} · 旧版次日冲高口径`;
  } else {
    winEl.textContent = "待验证";
    winEl.className = "muted";
    byId("winRateSub").textContent = "暂无已核验交易日";
  }

  if (v4 && (latest?.sizing || latest?.permissions)) {
    byId("sourceLabel").textContent = "仓位与权限";
    byId("sourceValue").textContent = latest?.sizing
      ? sizingSummary(latest.sizing, (latest.picks || []).length)
      : "半仓 50% (10%/槽)";
    byId("sourceSub").textContent = permissionsSummary(latest?.permissions);
  } else {
    byId("sourceLabel").textContent = "数据来源";
    byId("sourceValue").textContent = meta.source === "github-actions" ? "GitHub Actions" : "本地 skill";
    byId("sourceSub").textContent = meta.strategy || "legacy";
  }

  const breadthEl = byId("breadthSection");
  const breadthHtml = buildBreadthHtml(latest);
  if (breadthHtml) {
    breadthEl.innerHTML = breadthHtml;
    breadthEl.hidden = false;
  } else {
    breadthEl.innerHTML = "";
    breadthEl.hidden = true;
  }

  if (lastVerified && isV4Verification(lastVerified)) {
    byId("todayNote").textContent = `最近核验：${lastVerified.date}（T+1 收盘组合净贡献 ${fmtSignedPct(lastVerified.portfolio_net_ret, 2)}，净盈利胜率 ${fmtPct(lastVerified.win_rate_net, 1)}）。`;
  } else if (lastVerified && isLegacyVerification(lastVerified)) {
    byId("todayNote").textContent = `最近一次验证：${lastVerified.date}，胜率 ${fmtPct(lastVerified.win_rate, 1)}。`;
  } else {
    byId("todayNote").textContent = "暂无验证数据。";
  }

  byId("totalDays").textContent = String(entries.length);
  byId("totalDaysSub").textContent = entries.length
    ? `${entries[0].date} ~ ${entries.at(-1).date}`
    : "--";
  byId("verifiedDays").textContent = String(verifiedAll.length);
  byId("verifiedDaysSub").textContent = v4Verified.length
    ? `含 V4 收盘核验 ${v4Verified.length} 日`
    : "全部为旧版冲高核验";

  const summaryGrid = byId("historySummary");
  const v4Card = byId("v4SummaryCard");
  if (v4Verified.length) {
    v4Card.hidden = false;
    summaryGrid.classList.remove("three-col");
    const v4Val = byId("v4VerifiedValue");
    v4Val.textContent = fmtSignedPct(v4AvgPortRet, 2);
    v4Val.className = (v4AvgPortRet ?? 0) >= 0 ? "cold" : "danger";
    byId("v4VerifiedSub").textContent = `${v4Verified.length} 日均值 · 净胜率 ${fmtPct(v4AvgWinNet, 1)}`;
    byId("avgRateLabel").textContent = "历史 V3 均值胜率";
    byId("avgRateSub").textContent = `旧版冲高 ≥2% 口径 (${legacyVerified.length} 日)`;
  } else {
    v4Card.hidden = true;
    summaryGrid.classList.add("three-col");
    byId("avgRateLabel").textContent = "平均胜率";
    byId("avgRateSub").textContent = `${legacyVerified.length} 个已验证交易日`;
  }
  byId("avgRate").textContent = fmtPct(legacyAvg, 1);

  byId("paramTitle").textContent =
    state.params?.strategy_version === "v4_dual_track_fs" ? "V4 审计策略参数" : "当前参数";

  byId("stockList").innerHTML = buildPicksHtml(latest);
  byId("avoidList").innerHTML = buildAvoidHtml(latest?.avoid_buys || []);
  byId("paramList").innerHTML = buildParamsHtml(state.params || {});
  byId("bars").innerHTML = buildBarsHtml(verifiedAll);
  renderFilters(entries, v4);
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  main().catch((error) => {
    document.body.innerHTML = `<main class="shell"><div class="empty">页面载入失败：${escapeHtml(error.message)}</div></main>`;
  });
}
