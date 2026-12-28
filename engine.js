/**
 * PF × CFD 对冲配比与挂单计算引擎
 *
 * 严格遵循以下核心规则：
 * 1. CFD 品种默认 NAS ($1/点，0 手续费，最小手数步进 0.1 向上取整)
 * 2. 考试/出金阶段默认点差 d = 1.5；日盈阶段整体点差统一 d = 1.0
 * 3. CFD 建议手数 = ceil_0.1(当前累计成本 ÷ (PF 止损点数 - d))
 * 4. 提前 1 tick (0.25 点) 强平校验：若 手数 × (PF 止损点数 - 0.25 - d) < 累计成本，
 *    开启缓冲时自动 +0.1 手并标记缓冲状态
 * 5. CFD 挂单价（吃点差对齐，精确到小数点后两位）：
 *    - CFD 做多 (PF空): TP = E + (SL - d), SL = E - (TP + d)
 *    - CFD 做空 (PF多): TP = E - (SL - d), SL = E + (TP + d)
 */

export const CONTRACT_SPECS = {
  NQ: { symbol: 'NQ', pointValue: 20, tickSize: 0.25, label: 'NQ ($20/点)' },
  MNQ: { symbol: 'MNQ', pointValue: 2, tickSize: 0.25, label: 'MNQ ($2/点)' },
  ES: { symbol: 'ES', pointValue: 50, tickSize: 0.25, label: 'ES ($50/点)' },
  MES: { symbol: 'MES', pointValue: 5, tickSize: 0.25, label: 'MES ($5/点)' },
};

export const STAGE_META = {
  exam: { label: '考试', defaultSpread: 1.5 },
  payout: { label: '出金目标', defaultSpread: 1.5 },
  daily: { label: '日盈', defaultSpread: 1.0 },
};

export const EARLY_LIQ_TICK_PTS = 0.25;
export const CFD_POINT_VALUE = 1; // NAS: $1 / pt

export function round2(value) {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100 + 1e-9)) / 100;
}

export function round1(value) {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 10 + 1e-9)) / 10;
}

export function ceilLots(rawLots) {
  if (!Number.isFinite(rawLots) || rawLots <= 0) return 0;
  return Math.ceil(rawLots * 10 - 1e-9) / 10;
}

export function formatMoney(value, withSign = false) {
  if (!Number.isFinite(value)) return '$0.00';
  const abs = Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (value < -0.004) return `-$${abs}`;
  if (withSign && value > 0.004) return `+$${abs}`;
  return `$${abs}`;
}

export function formatNum(value, decimals = 2) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(decimals);
}

/**
 * 计算单轮 CFD 手数、爆仓兜底校验、提前 1 tick 强平校验与止盈滚存成本
 */
export function calculateRound({
  cumulativeCost,
  pfSlPts,
  pfTpPts,
  spread = 1.5,
  tickBufferEnabled = true,
  manualLots = null,
}) {
  const cost = Number(cumulativeCost);
  const sl = Number(pfSlPts);
  const tp = Number(pfTpPts);
  const d = Number(spread);

  const valid =
    Number.isFinite(cost) &&
    cost >= 0 &&
    Number.isFinite(sl) &&
    Number.isFinite(tp) &&
    tp >= 0 &&
    Number.isFinite(d) &&
    d >= 0 &&
    sl - d > 0;

  if (!valid) {
    return {
      valid: false,
      error: sl - d <= 0 ? 'PF 止损点数必须大于点差' : '请输入有效的正数参数',
      netWinPts: 0,
      netLossPts: 0,
      baseLots: 0,
      bufferedLots: 0,
      effectiveLots: 0,
      tickBufferApplied: false,
      needsTickBuffer: false,
      blowupPayout: 0,
      blowupNet: 0,
      earlyLiqWinPts: 0,
      earlyLiqPayout: 0,
      earlyLiqNet: 0,
      earlyLiqCovered: false,
      tpCfdLoss: 0,
      nextCumulativeCost: Number.isFinite(cost) ? round2(cost) : 0,
    };
  }

  const netWinPts = round2(sl - d);
  const netLossPts = round2(tp + d);
  const earlyLiqWinPts = round2(sl - EARLY_LIQ_TICK_PTS - d);

  const rawLots = cost / (netWinPts * CFD_POINT_VALUE);
  const baseLots = ceilLots(rawLots);

  const baseEarlyLiqPayout = round2(baseLots * earlyLiqWinPts * CFD_POINT_VALUE);
  const needsTickBuffer =
    baseLots > 0 && earlyLiqWinPts > 0 && baseEarlyLiqPayout + 1e-9 < cost;

  const bufferedLots = needsTickBuffer ? round1(baseLots + 0.1) : baseLots;

  let effectiveLots = tickBufferEnabled ? bufferedLots : baseLots;
  let tickBufferApplied = tickBufferEnabled && needsTickBuffer;
  const isManualLots =
    manualLots !== null && manualLots !== '' && Number.isFinite(Number(manualLots)) && Number(manualLots) > 0;

  if (isManualLots) {
    effectiveLots = round1(Number(manualLots));
    tickBufferApplied = false;
  }

  const blowupPayout = round2(effectiveLots * netWinPts * CFD_POINT_VALUE);
  const blowupNet = round2(blowupPayout - cost);

  const earlyLiqPayout = round2(effectiveLots * Math.max(0, earlyLiqWinPts) * CFD_POINT_VALUE);
  const earlyLiqNet = round2(earlyLiqPayout - cost);
  const earlyLiqCovered = earlyLiqNet >= -0.005;

  const tpCfdLoss = round2(effectiveLots * netLossPts * CFD_POINT_VALUE);
  const nextCumulativeCost = round2(cost + tpCfdLoss);

  return {
    valid: true,
    error: null,
    cumulativeCost: round2(cost),
    pfSlPts: round2(sl),
    pfTpPts: round2(tp),
    spread: round2(d),
    netWinPts,
    netLossPts,
    rawLots,
    baseLots,
    bufferedLots,
    effectiveLots,
    isManualLots,
    needsTickBuffer,
    tickBufferApplied,
    baseEarlyLiqShortfall: needsTickBuffer ? round2(cost - baseEarlyLiqPayout) : 0,
    blowupPayout,
    blowupNet,
    blowupCovered: blowupNet >= -0.005,
    earlyLiqWinPts,
    earlyLiqPayout,
    earlyLiqNet,
    earlyLiqCovered,
    tpCfdLoss,
    nextCumulativeCost,
  };
}

/**
 * 计算 CFD 实盘止盈/止损挂单价格（吃点差对齐）
 * - direction === 'long'  => CFD 做多 (对冲 PF 做空): TP = E + (SL - d), SL = E - (TP + d)
 * - direction === 'short' => CFD 做空 (对冲 PF 做多): TP = E - (SL - d), SL = E + (TP + d)
 */
export function calculateOrderPrices({ direction, entryPrice, pfSlPts, pfTpPts, spread = 1.5 }) {
  const e = Number(entryPrice);
  const sl = Number(pfSlPts);
  const tp = Number(pfTpPts);
  const d = Number(spread);

  if (
    !Number.isFinite(e) ||
    e <= 0 ||
    !Number.isFinite(sl) ||
    !Number.isFinite(tp) ||
    !Number.isFinite(d) ||
    sl - d <= 0
  ) {
    return {
      valid: false,
      tpPrice: null,
      slPrice: null,
      tpDist: null,
      slDist: null,
    };
  }

  const tpDist = round2(sl - d);
  const slDist = round2(tp + d);

  if (direction === 'long') {
    return {
      valid: true,
      tpPrice: round2(e + tpDist),
      slPrice: round2(e - slDist),
      tpDist,
      slDist,
      tpSign: '+',
      slSign: '-',
    };
  }

  return {
    valid: true,
    tpPrice: round2(e - tpDist),
    slPrice: round2(e + slDist),
    tpDist,
    slDist,
    tpSign: '-',
    slSign: '+',
  };
}

/**
 * 计算完整方案的全流程多轮滚存速查表
 * 支持：买号折扣、多号打包考试后自动拆单、出金重置单命均摊、日盈余额递增动态反推爆仓点数
 */
export function calculatePlanSchedule(plan, options = {}) {
  const tickBufferEnabled =
    options.tickBufferEnabled !== undefined ? Boolean(options.tickBufferEnabled) : true;

  const buyPrice = Math.max(0, Number(plan.buyPrice) || 0);
  const discountPct = Math.min(100, Math.max(0, Number(plan.discountPct) || 0));
  const packCount = Math.max(1, Math.round(Number(plan.packCount) || 1));
  const activationFee = Math.max(0, Number(plan.activationFee) || 0);
  const resetCount = Math.max(0, Math.round(Number(plan.resetCount) || 0));
  const resetFee = Math.max(0, Number(plan.resetFee) || 0);

  const netBuyCost = round2(buyPrice * (1 - discountPct / 100));
  const singleNetBuyCost = round2(netBuyCost / packCount);

  const rounds = Array.isArray(plan.rounds) ? plan.rounds : [];
  const hasExamRounds = rounds.some((r) => r.stage === 'exam');
  const lastExamIdx = rounds.reduce((acc, r, i) => (r.stage === 'exam' ? i : acc), -1);

  let currentCost = netBuyCost;
  let examPassTotalCost = netBuyCost;
  let singlePassCost = singleNetBuyCost;
  let singlePassWithActivation = round2(singleNetBuyCost + activationFee);
  let amortizedFundedStartCost = singlePassWithActivation;
  let currentPfBalance = Number(plan.initialFundedBalance) || 0;
  let transitionApplied = false;

  const transitions = [];
  const rows = [];

  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const stage = r.stage || 'exam';

    // 如果进入非考试阶段，先完成拆单 -> 加激活费 -> 重置单命均摊过渡
    if (!transitionApplied && stage !== 'exam') {
      if (hasExamRounds) {
        examPassTotalCost = currentCost;
        singlePassCost = round2(examPassTotalCost / packCount);
      } else {
        examPassTotalCost = netBuyCost;
        singlePassCost = singleNetBuyCost;
      }

      if (packCount > 1) {
        transitions.push({
          beforeIndex: i,
          type: 'split',
          title: `考过拆单（÷ ${packCount} 号）`,
          detail: `${formatMoney(examPassTotalCost)} ÷ ${packCount} = 单号拿号 ${formatMoney(singlePassCost)}`,
          costAfter: singlePassCost,
        });
      }

      singlePassWithActivation = round2(singlePassCost + activationFee);
      if (activationFee > 0) {
        transitions.push({
          beforeIndex: i,
          type: 'activation',
          title: `激活费 (+${formatMoney(activationFee)})`,
          detail: `${formatMoney(singlePassCost)} + ${formatMoney(activationFee)} = ${formatMoney(singlePassWithActivation)}`,
          costAfter: singlePassWithActivation,
        });
      }

      if (resetCount > 0 && resetFee > 0) {
        const totalLives = 1 + resetCount;
        amortizedFundedStartCost = round2((singlePassWithActivation + resetCount * resetFee) / totalLives);
        transitions.push({
          beforeIndex: i,
          type: 'reset',
          title: `单命均摊（含 ${resetCount} 次重置 · 共 ${totalLives} 条命）`,
          detail: `(${formatMoney(singlePassWithActivation)} + ${resetCount} × ${formatMoney(resetFee)}) ÷ ${totalLives} = ${formatMoney(amortizedFundedStartCost)}`,
          costAfter: amortizedFundedStartCost,
        });
        currentCost = amortizedFundedStartCost;
      } else {
        amortizedFundedStartCost = singlePassWithActivation;
        currentCost = singlePassWithActivation;
      }
      transitionApplied = true;
    }

    const spec = CONTRACT_SPECS[r.contract] || CONTRACT_SPECS.NQ;
    const qty = Math.max(0.1, Number(r.qty) || 1);
    const dollarPerPt = round2(qty * spec.pointValue);
    const defaultSpread = STAGE_META[stage]?.defaultSpread ?? 1.5;
    const spread = r.spread !== undefined && r.spread !== '' ? Number(r.spread) : defaultSpread;

    // 日盈阶段：自动按当前 PF 余额反推爆仓点数
    let resolvedSlPts = Number(r.pfSlPts) || 0;
    const isDynamicBalanceSl = Boolean(r.autoBalanceSl) && currentPfBalance > 0 && dollarPerPt > 0;
    if (isDynamicBalanceSl) {
      resolvedSlPts = round2(currentPfBalance / dollarPerPt);
    }

    const pfTpPts = Number(r.pfTpPts) || 0;
    const roundTickBuffer =
      r.tickBufferOverride !== undefined && r.tickBufferOverride !== null
        ? Boolean(r.tickBufferOverride)
        : tickBufferEnabled;

    const calc = calculateRound({
      cumulativeCost: currentCost,
      pfSlPts: resolvedSlPts,
      pfTpPts,
      spread,
      tickBufferEnabled: roundTickBuffer,
    });

    const startBalance = currentPfBalance;
    let endBalance = currentPfBalance;
    if (stage === 'payout') {
      if (Number(r.targetBalanceAfter) > 0) {
        endBalance = Number(r.targetBalanceAfter);
      } else {
        endBalance = round2(currentPfBalance + pfTpPts * dollarPerPt);
      }
    } else if (stage === 'daily') {
      const dailyNet =
        r.dailyNetProfit !== undefined && r.dailyNetProfit !== ''
          ? Number(r.dailyNetProfit)
          : round2(pfTpPts * dollarPerPt - 3);
      endBalance = round2(currentPfBalance + dailyNet);
    }

    rows.push({
      index: i,
      id: r.id,
      label: r.label || `第 ${i + 1} 轮`,
      stage,
      stageLabel: STAGE_META[stage]?.label || stage,
      contract: spec.symbol,
      qty,
      dollarPerPt,
      isDynamicBalanceSl,
      startBalance,
      endBalance,
      startCost: currentCost,
      ...calc,
    });

    currentCost = calc.nextCumulativeCost;
    currentPfBalance = endBalance;

    if (i === lastExamIdx && lastExamIdx === rounds.length - 1) {
      examPassTotalCost = currentCost;
      singlePassCost = round2(examPassTotalCost / packCount);
      singlePassWithActivation = round2(singlePassCost + activationFee);
      amortizedFundedStartCost = singlePassWithActivation;
    }
  }

  return {
    netBuyCost,
    singleNetBuyCost,
    packCount,
    activationFee,
    resetCount,
    resetFee,
    totalLives: 1 + resetCount,
    examPassTotalCost,
    singlePassCost,
    singlePassWithActivation,
    amortizedFundedStartCost,
    finalCost: currentCost,
    finalPfBalance: round2(currentPfBalance),
    expectedProfitIfPass:
      currentPfBalance > 0 ? round2(currentPfBalance - currentCost) : null,
    transitions,
    rows,
  };
}

/**
 * 计算 CFD 多笔独立加仓后的加权平均成本价与总手数
 * @param {Array<{id?: string, lots: number|string, price: number|string}>} rawLegs
 * @param {'long'|'short'} direction
 */
export function calculateWeightedAverage(rawLegs, direction = 'short') {
  const list = Array.isArray(rawLegs) ? rawLegs : [];
  let totalLotsRaw = 0;
  let totalNotional = 0;
  const parsed = list.map((leg, index) => {
    const lots = Number(leg?.lots);
    const price = Number(leg?.price);
    const isValid = Number.isFinite(lots) && lots > 0 && Number.isFinite(price) && price > 0;
    if (isValid) {
      totalLotsRaw += lots;
      totalNotional += lots * price;
    }
    return {
      index,
      id: leg?.id ?? `leg-${index}`,
      lots: Number.isFinite(lots) ? lots : 0,
      price: Number.isFinite(price) ? price : 0,
      valid: isValid,
    };
  });

  const validCount = parsed.filter((l) => l.valid).length;
  if (validCount === 0 || totalLotsRaw <= 0) {
    return {
      valid: false,
      validCount: 0,
      totalLots: 0,
      avgPrice: null,
      exactAvgPrice: null,
      legs: parsed.map((l) => ({ ...l, sharePct: 0, diffPts: null, pnlAtAvg: null })),
    };
  }

  const exactAvgPrice = totalNotional / totalLotsRaw;
  const avgPrice = round2(exactAvgPrice);
  const totalLots = round2(totalLotsRaw);

  const legs = parsed.map((l) => {
    if (!l.valid) {
      return { ...l, sharePct: 0, diffPts: null, pnlAtAvg: null };
    }
    const sharePct = round1((l.lots / totalLotsRaw) * 100);
    const diffPts =
      direction === 'long' ? round2(avgPrice - l.price) : round2(l.price - avgPrice);
    const pnlAtAvg = round2(diffPts * l.lots * CFD_POINT_VALUE);
    return { ...l, sharePct, diffPts, pnlAtAvg };
  });

  return {
    valid: true,
    validCount,
    totalLots,
    avgPrice,
    exactAvgPrice,
    legs,
  };
}

/**
 * 按 0.1 手步进把总手数均匀拆分为 N 笔（总和严格相等）
 */
export function splitLotsEvenly(totalLots, parts) {
  const n = Math.max(1, Math.round(Number(parts) || 1));
  const totalTenths = Math.max(0, Math.round((Number(totalLots) || 0) * 10));
  if (totalTenths === 0) {
    return Array.from({ length: n }, () => 0.1);
  }
  const base = Math.floor(totalTenths / n);
  const rem = totalTenths % n;
  return Array.from({ length: n }, (_, i) => round1((base + (i < rem ? 1 : 0)) / 10));
}

/**
 * 目标均价补仓反推：已有仓位 (currentLots, currentAvg)，在 addPrice 加仓多少手可把均价拉到 targetAvg
 */
export function calculateTargetAvgAddLots({ currentLots, currentAvg, addPrice, targetAvg }) {
  const cLots = Number(currentLots);
  const cAvg = Number(currentAvg);
  const aPrice = Number(addPrice);
  const tAvg = Number(targetAvg);

  if (
    !Number.isFinite(cLots) ||
    cLots <= 0 ||
    !Number.isFinite(cAvg) ||
    cAvg <= 0 ||
    !Number.isFinite(aPrice) ||
    aPrice <= 0 ||
    !Number.isFinite(tAvg) ||
    tAvg <= 0
  ) {
    return { valid: false, reason: '请输入完整的补仓价格与目标均价' };
  }

  if (Math.abs(aPrice - tAvg) < 1e-9) {
    return { valid: false, reason: '目标均价不能等于补仓价（需介于当前均价与补仓价之间）' };
  }

  const rawAddLots = (cLots * (tAvg - cAvg)) / (aPrice - tAvg);
  if (!Number.isFinite(rawAddLots) || rawAddLots <= 0) {
    return { valid: false, reason: '目标均价必须严格介于当前均价与补仓价之间' };
  }

  const neededLots = ceilLots(rawAddLots);
  const newTotalLots = round2(cLots + neededLots);
  const actualNewAvg = round2((cLots * cAvg + neededLots * aPrice) / newTotalLots);

  return {
    valid: true,
    rawAddLots: round2(rawAddLots),
    neededLots,
    newTotalLots,
    actualNewAvg,
  };
}

/**
 * 计算 PF 距离爆仓点数（支持扣除期货手续费，单边或双边开+平）
 */
export function calculateLiquidationPoints({
  balance,
  qty,
  contract = 'MNQ',
  includeFee = false,
  feePerSide = 0,
  feeSides = 2,
}) {
  const bal = Number(balance);
  const q = Number(qty);
  const spec = CONTRACT_SPECS[contract] || CONTRACT_SPECS.MNQ;
  const dollarPerPt = Number.isFinite(q) && q > 0 ? round2(q * spec.pointValue) : 0;

  if (!Number.isFinite(bal) || bal <= 0 || dollarPerPt <= 0) {
    return {
      valid: false,
      dollarPerPt,
      totalFee: 0,
      netBalance: 0,
      liqPts: null,
      rawLiqPts: null,
      feePtsImpact: 0,
    };
  }

  const perSide = Number(feePerSide);
  const sides = Number(feeSides) === 1 ? 1 : 2;
  const totalFee =
    includeFee && Number.isFinite(perSide) && perSide > 0
      ? round2(q * perSide * sides)
      : 0;

  const netBalance = round2(Math.max(0, bal - totalFee));
  const rawLiqPts = round2(bal / dollarPerPt);
  const liqPts = round2(netBalance / dollarPerPt);

  return {
    valid: true,
    dollarPerPt,
    totalFee,
    netBalance,
    rawLiqPts,
    liqPts,
    feePtsImpact: round2(rawLiqPts - liqPts),
  };
}

/**
 * 向上取整到期货最小跳动单位（0.25 点 / 1 tick）
 */
export function ceilTick(pts) {
  if (!Number.isFinite(pts) || pts <= 0) return 0;
  return Math.ceil(pts * 4 - 1e-9) / 4;
}

/**
 * 计算买号总价（支持单价×数量 + 可选「一组号优惠」：打包总价 / 组合立减 / 组合折扣%）
 */
export function computePackBuyTotal(spec = {}) {
  const unitBuyPrice = Math.max(0, Number(spec.buyPrice) || 0);
  const packCount = Math.max(1, Math.round(Number(spec.packCount) || 1));
  const rawTotal = round2(unitBuyPrice * packCount);

  const promoEnabled = Boolean(spec.packPromoEnabled);
  const promoType = spec.packPromoType || 'total'; // 'total' | 'amount' | 'pct'
  const promoVal = Math.max(0, Number(spec.packPromoValue) || 0);

  let effectiveTotal = rawTotal;
  let promoApplied = false;
  let promoSavings = 0;

  if (promoEnabled && promoVal > 0) {
    if (promoType === 'total') {
      effectiveTotal = round2(promoVal);
      promoApplied = true;
      promoSavings = rawTotal > effectiveTotal ? round2(rawTotal - effectiveTotal) : 0;
    } else if (promoType === 'amount' && rawTotal > 0) {
      effectiveTotal = round2(Math.max(0, rawTotal - promoVal));
      promoApplied = true;
      promoSavings = round2(rawTotal - effectiveTotal);
    } else if (promoType === 'pct' && rawTotal > 0) {
      const pct = Math.min(100, promoVal);
      effectiveTotal = round2(rawTotal * (1 - pct / 100));
      promoApplied = true;
      promoSavings = round2(rawTotal - effectiveTotal);
    }
  }

  return {
    unitBuyPrice,
    packCount,
    rawTotal,
    effectiveTotal,
    effectiveUnitPrice: round2(effectiveTotal / packCount),
    promoApplied,
    promoSavings,
  };
}

/**
 * 检查对冲计划卡片是否已填入核心必填项（买号价格或打包价、最大回撤、通过需要）
 */
export function isSpecReady(spec) {
  if (!spec) return false;
  const packCalc = computePackBuyTotal(spec);
  const dd = Number(spec.drawdown);
  const target = Number(spec.examTarget);
  return (
    packCalc.effectiveTotal > 0 &&
    Number.isFinite(dd) &&
    dd > 0 &&
    Number.isFinite(target) &&
    target > 0
  );
}

const SIZING_CANDIDATES = [
  { contract: 'MNQ', qty: 1, dollarPerPt: 2 },
  { contract: 'MNQ', qty: 2, dollarPerPt: 4 },
  { contract: 'MNQ', qty: 3, dollarPerPt: 6 },
  { contract: 'MNQ', qty: 5, dollarPerPt: 10 },
  { contract: 'MNQ', qty: 8, dollarPerPt: 16 },
  { contract: 'NQ', qty: 1, dollarPerPt: 20 },
  { contract: 'NQ', qty: 2, dollarPerPt: 40 },
  { contract: 'NQ', qty: 3, dollarPerPt: 60 },
  { contract: 'NQ', qty: 4, dollarPerPt: 80 },
  { contract: 'NQ', qty: 5, dollarPerPt: 100 },
  { contract: 'NQ', qty: 6, dollarPerPt: 120 },
  { contract: 'NQ', qty: 8, dollarPerPt: 160 },
  { contract: 'NQ', qty: 10, dollarPerPt: 200 },
  { contract: 'NQ', qty: 12, dollarPerPt: 240 },
  { contract: 'NQ', qty: 15, dollarPerPt: 300 },
];

function rangeDistance(val, min, max) {
  if (val < min) return (min - val) / Math.max(min, 1);
  if (val > max) return (val - max) / Math.max(max, 1);
  return 0;
}

function pickBestCandidate({
  drawdown,
  target,
  spread = 1.5,
  slMin,
  slMax,
  tpMin,
  tpMax,
  preferMidSl,
  minDollarPerPt = 0,
  maxDollarPerPt = Infinity,
}) {
  const validPool = SIZING_CANDIDATES.filter((c) => {
    const sl = drawdown / c.dollarPerPt;
    return (
      c.dollarPerPt >= minDollarPerPt &&
      c.dollarPerPt <= maxDollarPerPt &&
      sl > spread + 10
    );
  });
  const pool = validPool.length > 0 ? validPool : SIZING_CANDIDATES;

  let best = pool[0];
  let bestScore = Infinity;

  for (const cand of pool) {
    const sl = drawdown / cand.dollarPerPt;
    const tp = target > 0 ? target / cand.dollarPerPt : sl;
    let score = 0;

    score += rangeDistance(sl, slMin, slMax) * 3.0;
    if (target > 0) {
      score += rangeDistance(tp, tpMin, tpMax) * 2.2;
      if (tp > 240) score += 4.0;
    }
    if (sl < 24) score += 6.0;
    score += Math.abs(sl - preferMidSl) / Math.max(preferMidSl, 1) * 0.45;

    // 偏爱 NQ 整数手（当回撤 >= $1,500 且 NQ 合理时，减少微纳手续费）
    if (drawdown >= 1500 && cand.contract === 'MNQ') {
      score += 0.35;
    }
    if (drawdown < 1500 && cand.contract === 'NQ' && sl < 55) {
      score += 0.5;
    }

    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

function pickBalancedSizing(spec = {}) {
  const drawdown = Math.max(1, Number(spec.drawdown) || 2000);
  const rawPayoutDd = Number(spec.payoutDrawdown);
  const payoutDrawdown = Number.isFinite(rawPayoutDd) && rawPayoutDd > 0 ? rawPayoutDd : drawdown;
  const examTarget = Math.max(1, Number(spec.examTarget) || 3000);
  const consistency = Number(spec.consistency) || 50;
  const dayShare = consistency === 40 ? 0.4 : consistency >= 100 ? 1.0 : 0.5;
  const dayProfit = examTarget * dayShare;
  const payoutTarget = Math.max(0, Number(spec.payoutTarget) || 0);
  const spread =
    spec.examSpread !== undefined && spec.examSpread !== '' ? Number(spec.examSpread) : 1.5;

  const examCand = pickBestCandidate({
    drawdown,
    target: dayProfit,
    spread,
    slMin: 65,
    slMax: 105,
    tpMin: 50,
    tpMax: 100,
    preferMidSl: 85,
  });

  const payoutCand =
    payoutTarget > 0
      ? pickBestCandidate({
          drawdown: payoutDrawdown,
          target: payoutTarget,
          spread,
          slMin: 50,
          slMax: 90,
          tpMin: 70,
          tpMax: 165,
          preferMidSl: 72,
        })
      : examCand;

  return { examCand, payoutCand };
}

/**
 * 根据新平台/新账号原始规则，自动推算完整对冲方案
 * 支持：单价×数量 + 一组号优惠、自定义或自动平衡推荐合约/手数、激活费（考过拆单后加）、独立出金回撤、40% EOD / 50% / 无限制、自定义点差
 */
export function generatePlanFromSpec(spec = {}) {
  const name = String(spec.name || '').trim() || '未命名计划';
  const packCalc = computePackBuyTotal(spec);
  const discountPct = Math.min(100, Math.max(0, Number(spec.discountPct) || 0));
  const packCount = packCalc.packCount;
  const buyPrice = packCalc.effectiveTotal;
  const activationFee = Math.max(0, Number(spec.activationFee) || 0);
  const consistency = Number(spec.consistency) || 50; // 40 | 50 | 100 (无限制)
  const drawdown = Math.max(1, Number(spec.drawdown) || 0);
  const examTarget = Math.max(1, Number(spec.examTarget) || 0);

  const hasExplicitExamQty =
    spec.examQty !== undefined && String(spec.examQty).trim() !== '' && Number(spec.examQty) > 0;
  const hasExplicitPayoutQty =
    spec.payoutQty !== undefined &&
    String(spec.payoutQty).trim() !== '' &&
    Number(spec.payoutQty) > 0;
  const autoSizing = !hasExplicitExamQty || !hasExplicitPayoutQty ? pickBalancedSizing(spec) : null;

  const examContract = hasExplicitExamQty
    ? CONTRACT_SPECS[spec.examContract]
      ? spec.examContract
      : 'NQ'
    : autoSizing.examCand.contract;
  const examQtyPerAcc = hasExplicitExamQty ? Math.max(1, Number(spec.examQty)) : autoSizing.examCand.qty;

  const resetCount = Math.max(0, Math.round(Number(spec.resetCount) || 0));
  const resetFee = Math.max(0, Number(spec.resetFee) || 0);

  const rawPayoutDd = Number(spec.payoutDrawdown);
  const payoutDrawdown = Number.isFinite(rawPayoutDd) && rawPayoutDd > 0 ? rawPayoutDd : drawdown;
  const payoutTarget = Math.max(0, Number(spec.payoutTarget) || 0);
  const payoutContract = hasExplicitPayoutQty
    ? CONTRACT_SPECS[spec.payoutContract]
      ? spec.payoutContract
      : examContract
    : autoSizing.payoutCand.contract;
  const payoutQty = hasExplicitPayoutQty
    ? Math.max(1, Number(spec.payoutQty))
    : autoSizing.payoutCand.qty;

  const dailyContract = CONTRACT_SPECS[spec.dailyContract] ? spec.dailyContract : 'MNQ';
  const dailyQty = Math.max(1, Number(spec.dailyQty) || 3);
  const dailyMinProfit = Math.max(0, Number(spec.dailyMinProfit) || 0);
  const dailyDays = Math.max(0, Math.min(20, Math.round(Number(spec.dailyDays) || 0)));

  const examSpreadRaw =
    spec.examSpread !== undefined && spec.examSpread !== '' ? Number(spec.examSpread) : 1.5;
  const dailySpreadRaw =
    spec.dailySpread !== undefined && spec.dailySpread !== '' ? Number(spec.dailySpread) : 1.0;
  const examSpread = Number.isFinite(examSpreadRaw) && examSpreadRaw >= 0 ? examSpreadRaw : 1.5;
  const dailySpread = Number.isFinite(dailySpreadRaw) && dailySpreadRaw >= 0 ? dailySpreadRaw : 1.0;

  const examSpec = CONTRACT_SPECS[examContract];
  const examDollarPerPtSingle = examQtyPerAcc * examSpec.pointValue;
  const totalExamQty = round1(examQtyPerAcc * packCount);

  const rounds = [];

  // 1. 考试阶段拆天
  let dayShares = [0.5, 0.5];
  if (consistency === 40) {
    dayShares = [0.4, 0.4, 0.2];
  } else if (consistency >= 100) {
    dayShares = [1.0];
  }

  let cumProfit = 0;
  dayShares.forEach((share, idx) => {
    const dayProfit = round2(examTarget * share);
    // EOD 追踪规则：MLL 封顶在初始本金（0），因此次日可用回撤空间 = max(drawdown, 已累计利润)
    const availDrawdown = idx === 0 ? drawdown : Math.max(drawdown, cumProfit);
    const slPts = round2(availDrawdown / examDollarPerPtSingle);
    // 考试每天多留 1 tick (0.25 点) 覆盖期货手续费且不踩一致性红线
    const tpPts = ceilTick(dayProfit / examDollarPerPtSingle + 0.25);

    rounds.push({
      id: `free-exam-${idx + 1}`,
      label: `考试 Day ${idx + 1}`,
      stage: 'exam',
      contract: examContract,
      qty: totalExamQty,
      pfSlPts: slPts,
      pfTpPts: tpPts,
      spread: examSpread,
      autoBalanceSl: false,
    });
    cumProfit = round2(cumProfit + dayProfit);
  });

  // 2. 出金号冲大目标
  if (payoutTarget > 0) {
    const payoutSpec = CONTRACT_SPECS[payoutContract];
    const payoutDollarPerPt = payoutQty * payoutSpec.pointValue;
    const slPts = round2(payoutDrawdown / payoutDollarPerPt);
    const tpPts = ceilTick(payoutTarget / payoutDollarPerPt + 0.3);

    rounds.push({
      id: 'free-payout',
      label: `单号盈利+$${payoutTarget.toLocaleString('en-US')}`,
      stage: 'payout',
      contract: payoutContract,
      qty: payoutQty,
      pfSlPts: slPts,
      pfTpPts: tpPts,
      spread: examSpread,
      autoBalanceSl: false,
      targetBalanceAfter: payoutTarget,
    });
  }

  // 3. 出金号日盈阶段（自定义合约/手数/每日盈利要求，默认 d = 1.0）
  if (dailyMinProfit > 0 && dailyDays > 0) {
    const dailySpec = CONTRACT_SPECS[dailyContract];
    const dailyDollarPerPt = dailyQty * dailySpec.pointValue;
    const isMicro = dailyContract === 'MNQ' || dailyContract === 'MES';
    const estFee = round2(dailyQty * (isMicro ? 1.22 : 5.0));

    let dailyTpPts;
    if (dailyDollarPerPt <= 6) {
      dailyTpPts = Math.ceil((dailyMinProfit + Math.max(6, dailyDollarPerPt + 4)) / dailyDollarPerPt);
    } else {
      dailyTpPts = ceilTick((dailyMinProfit + estFee + 4) / dailyDollarPerPt);
    }
    const feeDeduction = dailyContract === 'MNQ' && dailyQty === 3 ? 3 : round2(estFee);
    const dailyNetProfit = round2(dailyTpPts * dailyDollarPerPt - feeDeduction);
    const baseBalance = payoutTarget > 0 ? payoutTarget : payoutDrawdown;

    for (let d = 1; d <= dailyDays; d++) {
      const estBal = round2(baseBalance + (d - 1) * dailyNetProfit);
      rounds.push({
        id: `free-daily-${d}`,
        label: `日盈 Day ${d}`,
        stage: 'daily',
        contract: dailyContract,
        qty: dailyQty,
        pfSlPts: round2(estBal / dailyDollarPerPt),
        pfTpPts: dailyTpPts,
        spread: dailySpread,
        autoBalanceSl: true,
        dailyNetProfit,
      });
    }
  }

  const consistencyTag = consistency >= 100 ? '无限制' : `${consistency}% 一致性`;
  const tagParts = [consistencyTag];
  if (packCount > 1) tagParts.push(`${packCount}号打包`);
  if (activationFee > 0) tagParts.push(`激活费$${activationFee}`);
  if (resetCount > 0) tagParts.push(`含${resetCount}次重置`);

  return {
    id: spec.planId || `plan-${Date.now()}`,
    name,
    tag: tagParts.join(' · '),
    isBuiltin: false,
    buyPrice,
    discountPct,
    packCount,
    activationFee,
    resetCount,
    resetFee,
    initialFundedBalance: payoutTarget > 0 ? 0 : payoutDrawdown,
    spec: { ...spec },
    rounds,
  };
}

/**
 * 计算 3 MNQ ($6/点) 刷日盈（默认 27 点 TP，d = 1.0）所需的 CFD 配比手数与爆仓点数
 */
export function calculate3MnqDailyRatio({
  cumulativeCost,
  balance,
  spread = 1.0,
  pfTpPts = 27,
  tickBufferEnabled = true,
}) {
  const cost = Number(cumulativeCost);
  const bal = Number(balance);
  const d = Number(spread);
  const dollarPerPt = 3 * CONTRACT_SPECS.MNQ.pointValue; // $6/点

  if (
    !Number.isFinite(cost) ||
    cost < 0 ||
    !Number.isFinite(bal) ||
    bal <= 0 ||
    !Number.isFinite(d) ||
    d < 0
  ) {
    return {
      valid: false,
      lots: 0,
      slPts: 0,
      pfTpPts,
      spread: d,
      dailyCfdCost: 0,
      blowupNet: 0,
      tickBufferApplied: false,
    };
  }

  const slPts = round2(bal / dollarPerPt);
  const calc = calculateRound({
    cumulativeCost: cost,
    pfSlPts: slPts,
    pfTpPts,
    spread: d,
    tickBufferEnabled,
  });

  if (!calc.valid) {
    return {
      valid: false,
      lots: 0,
      slPts,
      pfTpPts,
      spread: d,
      dailyCfdCost: 0,
      blowupNet: 0,
      tickBufferApplied: false,
    };
  }

  return {
    valid: true,
    lots: calc.effectiveLots,
    slPts,
    pfTpPts,
    spread: round2(d),
    dailyCfdCost: calc.tpCfdLoss,
    blowupNet: calc.blowupNet,
    earlyLiqNet: calc.earlyLiqNet,
    tickBufferApplied: calc.tickBufferApplied,
  };
}

/**
 * 智能手数推荐算法：根据账号规则生成 2~3 档 PF 开仓方案对比
 * - 省点差版：拉大点数摊薄 CFD 1.5 点点差，对冲总成本最低
 * - 平衡推荐：把 PF 止损/目标控制在 50~100 点黄金区间（兼顾成本与单日可打性）
 * - 速通版：压小目标点数，方便单日小波段快速通关
 */
export function recommendSizingTiers(spec = {}, options = {}) {
  if (!isSpecReady(spec)) return [];

  const tickBufferEnabled =
    options.tickBufferEnabled !== undefined ? Boolean(options.tickBufferEnabled) : true;
  const drawdown = Math.max(1, Number(spec.drawdown) || 2000);
  const rawPayoutDd = Number(spec.payoutDrawdown);
  const payoutDrawdown = Number.isFinite(rawPayoutDd) && rawPayoutDd > 0 ? rawPayoutDd : drawdown;
  const examTarget = Math.max(1, Number(spec.examTarget) || 3000);
  const consistency = Number(spec.consistency) || 50;
  const dayShare = consistency === 40 ? 0.4 : consistency >= 100 ? 1.0 : 0.5;
  const dayProfit = examTarget * dayShare;
  const payoutTarget = Math.max(0, Number(spec.payoutTarget) || 0);
  const examSpread =
    spec.examSpread !== undefined && spec.examSpread !== '' ? Number(spec.examSpread) : 1.5;
  const dailySpread =
    spec.dailySpread !== undefined && spec.dailySpread !== '' ? Number(spec.dailySpread) : 1.0;

  const { examCand: balExam, payoutCand: balPayout } = pickBalancedSizing(spec);

  // 1. 省点差版：尽量拉大点数减少点差损耗（<= 平衡版手数）
  let lowExam = pickBestCandidate({
    drawdown,
    target: dayProfit,
    spread: examSpread,
    slMin: 100,
    slMax: 165,
    tpMin: 75,
    tpMax: 170,
    preferMidSl: 125,
    maxDollarPerPt: balExam.dollarPerPt,
  });
  let lowPayout =
    payoutTarget > 0
      ? pickBestCandidate({
          drawdown: payoutDrawdown,
          target: payoutTarget,
          spread: examSpread,
          slMin: 80,
          slMax: 145,
          tpMin: 110,
          tpMax: 220,
          preferMidSl: 105,
          maxDollarPerPt: balPayout.dollarPerPt,
        })
      : lowExam;

  // 若省点差版与平衡版完全相同，尝试往下一档退一格（如 1 NQ -> 5 MNQ 或 3 NQ -> 2 NQ）
  const samePair = (aE, aP, bE, bP) =>
    aE.contract === bE.contract &&
    aE.qty === bE.qty &&
    aP.contract === bP.contract &&
    aP.qty === bP.qty;

  if (samePair(lowExam, lowPayout, balExam, balPayout)) {
    const pIdx = SIZING_CANDIDATES.findIndex(
      (c) => c.contract === balPayout.contract && c.qty === balPayout.qty
    );
    const eIdx = SIZING_CANDIDATES.findIndex(
      (c) => c.contract === balExam.contract && c.qty === balExam.qty
    );
    if (payoutTarget > 0 && pIdx > 0 && payoutTarget / SIZING_CANDIDATES[pIdx - 1].dollarPerPt <= 240) {
      lowPayout = SIZING_CANDIDATES[pIdx - 1];
    } else if (eIdx > 0 && dayProfit / SIZING_CANDIDATES[eIdx - 1].dollarPerPt <= 200) {
      lowExam = SIZING_CANDIDATES[eIdx - 1];
      if (payoutTarget <= 0) lowPayout = lowExam;
    }
  }

  // 2. 速通版：缩小目标点数快速打完（>= 平衡版手数，止损底线 >= 28 点）
  let fastExam = pickBestCandidate({
    drawdown,
    target: dayProfit,
    spread: examSpread,
    slMin: 35,
    slMax: 65,
    tpMin: 28,
    tpMax: 60,
    preferMidSl: 48,
    minDollarPerPt: balExam.dollarPerPt,
  });
  let fastPayout =
    payoutTarget > 0
      ? pickBestCandidate({
          drawdown: payoutDrawdown,
          target: payoutTarget,
          spread: examSpread,
          slMin: 28,
          slMax: 48,
          tpMin: 45,
          tpMax: 95,
          preferMidSl: 36,
          minDollarPerPt: balPayout.dollarPerPt,
        })
      : fastExam;

  if (samePair(fastExam, fastPayout, balExam, balPayout)) {
    const pIdx = SIZING_CANDIDATES.findIndex(
      (c) => c.contract === balPayout.contract && c.qty === balPayout.qty
    );
    const eIdx = SIZING_CANDIDATES.findIndex(
      (c) => c.contract === balExam.contract && c.qty === balExam.qty
    );
    if (
      payoutTarget > 0 &&
      pIdx >= 0 &&
      pIdx < SIZING_CANDIDATES.length - 1 &&
      payoutDrawdown / SIZING_CANDIDATES[pIdx + 1].dollarPerPt >= 25
    ) {
      fastPayout = SIZING_CANDIDATES[pIdx + 1];
    }
    if (
      eIdx >= 0 &&
      eIdx < SIZING_CANDIDATES.length - 1 &&
      drawdown / SIZING_CANDIDATES[eIdx + 1].dollarPerPt >= 30
    ) {
      fastExam = SIZING_CANDIDATES[eIdx + 1];
      if (payoutTarget <= 0) fastPayout = fastExam;
    }
  }

  const rawTiers = [
    {
      id: 'low_cost',
      title: '省点差版',
      badge: '成本最低',
      exam: lowExam,
      payout: lowPayout,
    },
    {
      id: 'balanced',
      title: '平衡推荐',
      badge: '推荐',
      isRecommended: true,
      exam: balExam,
      payout: balPayout,
    },
    {
      id: 'fast',
      title: '速通版',
      badge: '点数小',
      exam: fastExam,
      payout: fastPayout,
    },
  ];

  // 去重（保持平衡推荐始终保留）
  const seen = new Set();
  const uniqueTiers = [];
  // 先确保 balanced 的 key 注册优先顺序：如果重复优先保留 balanced
  const balKey = `${balExam.contract}-${balExam.qty}-${payoutTarget > 0 ? `${balPayout.contract}-${balPayout.qty}` : 'none'}`;

  for (const t of rawTiers) {
    const key = `${t.exam.contract}-${t.exam.qty}-${payoutTarget > 0 ? `${t.payout.contract}-${t.payout.qty}` : 'none'}`;
    if (t.id !== 'balanced' && key === balKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);

    const tierSpec = {
      ...spec,
      examContract: t.exam.contract,
      examQty: t.exam.qty,
      payoutContract: t.payout.contract,
      payoutQty: t.payout.qty,
    };
    const plan = generatePlanFromSpec(tierSpec);
    const schedule = calculatePlanSchedule(plan, { tickBufferEnabled });
    const payoutRow = schedule.rows.find((r) => r.stage === 'payout');
    const fundedCost =
      schedule.resetCount > 0 && schedule.resetFee > 0
        ? schedule.amortizedFundedStartCost
        : schedule.singlePassWithActivation;
    const targetCost = payoutRow ? payoutRow.nextCumulativeCost : fundedCost;
    const basisBalance = payoutRow && payoutRow.endBalance > 0 ? payoutRow.endBalance : payoutDrawdown;
    const dailyRatio = calculate3MnqDailyRatio({
      cumulativeCost: targetCost,
      balance: basisBalance,
      spread: dailySpread,
      pfTpPts: 27,
      tickBufferEnabled,
    });

    uniqueTiers.push({
      id: t.id,
      title: t.title,
      badge: t.badge,
      isRecommended: Boolean(t.isRecommended),
      examContract: t.exam.contract,
      examQty: t.exam.qty,
      payoutContract: t.payout.contract,
      payoutQty: t.payout.qty,
      examSlPts: round2(drawdown / t.exam.dollarPerPt),
      payoutSlPts: payoutTarget > 0 ? round2(payoutDrawdown / t.payout.dollarPerPt) : null,
      payoutTpPts: payoutRow ? payoutRow.pfTpPts : null,
      fundedCost,
      targetCost,
      dailyLots: dailyRatio.valid ? dailyRatio.lots : 0,
      hasPayout: Boolean(payoutRow),
    });
  }

  const balancedEntry = uniqueTiers.find((t) => t.id === 'balanced') || uniqueTiers[0];
  if (balancedEntry) {
    uniqueTiers.forEach((t) => {
      t.costDiffVsBalanced = round2(t.targetCost - balancedEntry.targetCost);
    });
  }

  return uniqueTiers;
}


