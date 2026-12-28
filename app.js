import {
  CONTRACT_SPECS,
  STAGE_META,
  round2,
  calculateRound,
  calculateOrderPrices,
  calculatePlanSchedule,
  calculateWeightedAverage,
  calculateLiquidationPoints,
  calculate3MnqDailyRatio,
  computePackBuyTotal,
  recommendSizingTiers,
  isSpecReady,
  generatePlanFromSpec,
  formatMoney,
  formatNum,
} from './engine.js?v=18';
import {
  STORAGE_KEY,
  PREFS_KEY,
  createBlankSpec,
  createBuiltinPlans,
  createTopstepCopyPlan,
} from './presets.js?v=18';

const DRAFT_SPEC_KEY = 'pf_cfd_draft_spec_v1';
const LEGS_KEY = 'pf_cfd_hedge_legs_v2';
const FEE_PRESETS_KEY = 'pf_cfd_fee_presets_v1';
const ACCOUNTS_KEY = 'pf_cfd_accounts_v1';
const LEGACY_TS_COPY_IDS = ['preset-topstep-150k-2x', 'preset-topstep-150k-3x'];

function normalizeTopstepPlanId(id) {
  return LEGACY_TS_COPY_IDS.includes(id) ? 'preset-topstep-150k' : id;
}

// ==================== Storage Helpers ====================

function loadAccounts() {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((a) => ({
          ...a,
          planId: normalizeTopstepPlanId(a.planId),
        }));
      }
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

function saveAccounts(accounts) {
  try {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  } catch {
    // ignore quota errors
  }
}

function loadDraftSpec() {
  try {
    const raw = localStorage.getItem(DRAFT_SPEC_KEY);
    if (raw) {
      return { ...createBlankSpec(), ...JSON.parse(raw) };
    }
  } catch {
    // ignore storage errors
  }
  return createBlankSpec();
}

function saveDraftSpec(spec) {
  try {
    localStorage.setItem(DRAFT_SPEC_KEY, JSON.stringify(spec));
  } catch {
    // ignore quota errors
  }
}

function loadPlans() {
  const builtins = createBuiltinPlans();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // 清理旧版本拆分的 2x/3x 独立计划，统一归并到 preset-topstep-150k
        const cleaned = parsed.filter((p) => !LEGACY_TS_COPY_IDS.includes(p.id));
        const existingIds = new Set(cleaned.map((p) => p.id));
        const missingBuiltins = builtins.filter((b) => !existingIds.has(b.id));
        const migrated = cleaned.map((p) => {
          const matchedBuiltin = builtins.find((b) => b.id === p.id);
          if (p.id === 'preset-topstep-150k' && matchedBuiltin) {
            return matchedBuiltin;
          }
          let spec = p.spec || matchedBuiltin?.spec || extractSpecFromPlan(p);
          if (
            p.id === 'preset-boxcarflex-50k' &&
            Number(spec.buyPrice) === 655.5 &&
            Number(spec.packCount) === 5
          ) {
            spec = { ...spec, buyPrice: 131.1 };
          }
          const rounds =
            p.id === 'preset-boxcarflex-50k' && Array.isArray(p.rounds)
              ? p.rounds.map((r) =>
                  r.id === 'bf-payout' && r.label === '单号出金 $3,400'
                    ? { ...r, label: '单号盈利+$3,400' }
                    : r
                )
              : p.rounds;
          return {
            activationFee: 0,
            copyCount: matchedBuiltin?.copyCount || 1,
            ...p,
            rounds,
            spec,
          };
        });
        return missingBuiltins.length > 0 ? [...missingBuiltins, ...migrated] : migrated;
      }
    }
  } catch {
    // ignore storage errors
  }
  return builtins;
}

function savePlans(plans) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(plans));
  } catch {
    // ignore quota errors
  }
}

function createDefaultFeePresets() {
  return [
    { id: 'fee-ts-mnq', name: 'TS MNQ', contract: 'MNQ', feePerSide: 0.61, isBuiltin: true },
  ];
}

function loadFeePresets() {
  try {
    const raw = localStorage.getItem(FEE_PRESETS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return createDefaultFeePresets();
}

function saveFeePresets(presets) {
  try {
    localStorage.setItem(FEE_PRESETS_KEY, JSON.stringify(presets));
  } catch {
    // ignore
  }
}

function createDefaultLegs() {
  return [
    { id: 'leg-1', lots: '', price: '' },
    { id: 'leg-2', lots: '', price: '' },
    { id: 'leg-3', lots: '', price: '' },
  ];
}

function loadLegs() {
  try {
    const raw = localStorage.getItem(LEGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return createDefaultLegs();
}

function saveLegs(legs) {
  try {
    localStorage.setItem(LEGS_KEY, JSON.stringify(legs));
  } catch {
    // ignore
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return {};
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

function extractSpecFromPlan(plan) {
  const blank = createBlankSpec();
  if (!plan) return blank;
  if (plan.spec) return { ...blank, ...plan.spec };

  const rounds = Array.isArray(plan.rounds) ? plan.rounds : [];
  const examRounds = rounds.filter((r) => r.stage === 'exam');
  const payoutRound = rounds.find((r) => r.stage === 'payout');
  const dailyRounds = rounds.filter((r) => r.stage === 'daily');
  const pack = Math.max(1, Number(plan.packCount) || 1);

  const firstExam = examRounds[0];
  const examContract = firstExam?.contract || 'NQ';
  const examPv = CONTRACT_SPECS[examContract]?.pointValue || 20;
  const examQtyPerAcc = firstExam ? Math.max(1, Math.round((Number(firstExam.qty) || 1) / pack)) : '';
  const drawdown = firstExam ? Math.round((Number(firstExam.pfSlPts) || 0) * (Number(examQtyPerAcc) || 1) * examPv) : '';
  const examTarget =
    examRounds.length > 0
      ? Math.round(
          examRounds.reduce(
            (sum, r) => sum + (Number(r.pfTpPts) || 0) * ((Number(r.qty) || 1) / pack) * (CONTRACT_SPECS[r.contract]?.pointValue || 20),
            0
          )
        )
      : '';

  const consistency = examRounds.length >= 3 ? 40 : examRounds.length === 1 ? 100 : 50;
  const payoutContract = payoutRound?.contract || examContract;
  const payoutQty = payoutRound?.qty || '';
  const payoutTarget = payoutRound?.targetBalanceAfter || '';

  return {
    ...blank,
    name: plan.name || '',
    buyPrice: plan.buyPrice ? round2(Number(plan.buyPrice) / pack) : '',
    discountPct: plan.discountPct || '',
    packCount: plan.packCount > 1 ? plan.packCount : '',
    activationFee: plan.activationFee || '',
    consistency,
    drawdown,
    payoutDrawdown: '',
    examTarget,
    examContract,
    examQty: examQtyPerAcc,
    payoutTarget,
    payoutContract,
    payoutQty,
    resetCount: plan.resetCount || '',
    resetFee: plan.resetFee || '',
    examSpread: firstExam?.spread ?? '',
    dailySpread: dailyRounds[0]?.spread ?? '',
  };
}

// ==================== App State ====================

const savedPrefs = loadPrefs();
const loadedPlans = loadPlans();
const normalizedSavedActiveSource = normalizeTopstepPlanId(savedPrefs.activeSource);
const normalizedSavedCalcPlanId = normalizeTopstepPlanId(savedPrefs.calcPlanId);

const initialSource =
  normalizedSavedActiveSource &&
  (normalizedSavedActiveSource === '__draft__' ||
    loadedPlans.some((p) => p.id === normalizedSavedActiveSource))
    ? normalizedSavedActiveSource
    : '__draft__';

const initialTopstepCopyCount =
  savedPrefs.topstepCopyCount === 3 || savedPrefs.calcPlanId === 'preset-topstep-150k-3x' ? 3 : 2;

const initialCalcPlanId =
  normalizedSavedCalcPlanId &&
  (normalizedSavedCalcPlanId === '__draft__' ||
    loadedPlans.some((p) => p.id === normalizedSavedCalcPlanId))
    ? normalizedSavedCalcPlanId
    : 'preset-topstep-150k';

const state = {
  activeTab: 'plan', // 'plan' | 'calc' | 'board' | 'preview'
  plans: loadedPlans,
  activeSource: initialSource, // Tab 1 对冲计划独立状态：'__draft__' or plan.id
  draftSpec: loadDraftSpec(),
  cardEditing: {
    discount: false,
    activation: false,
    reset: false,
    payoutDd: false,
    spread: false,
  },

  // Topstep 150K 同一平台内复制模式（2 = 两号复制，3 = 三号复制，默认两号复制）
  topstepCopyCount: initialTopstepCopyCount,

  // Tab 2: 计算模式 (独立选计划，默认 Topstep 150K)
  calcPlanId: initialCalcPlanId,
  calcMode: savedPrefs.calcMode === 'daily' ? 'daily' : 'round', // 'round' | 'daily'
  selectedRoundId: String(savedPrefs.selectedRoundId || '').replace(/^ts(?:2x|3x)-/, 'ts-'),
  direction: savedPrefs.direction === 'long' ? 'long' : 'short',
  entryPrice: savedPrefs.entryPrice || '',
  tickBufferEnabled: savedPrefs.tickBufferEnabled !== undefined ? Boolean(savedPrefs.tickBufferEnabled) : true,
  isCustomOverride: false,
  calcParamsOpen: false,
  calcParams: {
    cumulativeCost: 0,
    pfSlPts: 0,
    pfTpPts: 0,
    spread: 1.5,
    stage: 'exam',
  },

  // Tab 2: 日盈子视图
  legs: loadLegs(),
  liqBalance: savedPrefs.liqBalance ?? '',
  liqQty: savedPrefs.liqQty ?? 3,
  liqContract: savedPrefs.liqContract || 'MNQ',
  liqIncludeFee: savedPrefs.liqIncludeFee !== undefined ? Boolean(savedPrefs.liqIncludeFee) : false,
  liqFeePerSide: savedPrefs.liqFeePerSide !== undefined ? savedPrefs.liqFeePerSide : 0.61,
  liqFeeSides: savedPrefs.liqFeeSides === 1 ? 1 : 2,
  feePresets: loadFeePresets(),
  feeAddingOpen: false,

  // Tab 3: 进度看板（多号管理）
  accounts: loadAccounts(),
  boardFilter: 'all', // 'all' | 'exam' | 'payout' | 'daily' | 'done'
  boardAddOpen: false,

  // Tab 4: 计划预览
  previewSource: initialSource,
  editorOpen: false,
};

// ==================== DOM Elements ====================

const el = {
  tabPlan: document.getElementById('tab-plan'),
  tabCalc: document.getElementById('tab-calc'),
  tabBoard: document.getElementById('tab-board'),
  tabPreview: document.getElementById('tab-preview'),
  navBtns: document.querySelectorAll('.nav-btn'),

  // Tab 1: 对冲计划
  planQuickLoader: document.getElementById('plan-quick-loader'),
  btnClearSpec: document.getElementById('btn-clear-spec'),
  planSpecCard: document.getElementById('plan-spec-card'),
  specCardSize: document.getElementById('spec-card-size'),
  specName: document.getElementById('spec-name'),
  specBuyTotalHint: document.getElementById('spec-buy-total-hint'),
  specSaveHint: document.getElementById('spec-save-hint'),
  specBuyPrice: document.getElementById('spec-buy-price'),
  specPackCount: document.getElementById('spec-pack-count'),
  specPromoHint: document.getElementById('spec-promo-hint'),
  specPromoStatus: document.getElementById('spec-promo-status'),
  btnTogglePackPromo: document.getElementById('btn-toggle-pack-promo'),
  wrapPackPromo: document.getElementById('wrap-pack-promo'),
  promoTypeBtns: document.querySelectorAll('.pf-promo-tab[data-promo-type]'),
  specPromoPrefix: document.getElementById('spec-promo-prefix'),
  specPackPromoVal: document.getElementById('spec-pack-promo-val'),
  specPromoSuffix: document.getElementById('spec-promo-suffix'),
  btnPillDiscount: document.getElementById('btn-pill-discount'),
  wrapDiscountInput: document.getElementById('wrap-discount-input'),
  specDiscount: document.getElementById('spec-discount'),
  specExamTarget: document.getElementById('spec-exam-target'),
  specDrawdown: document.getElementById('spec-drawdown'),
  specConsSub: document.getElementById('spec-cons-sub'),
  btnCons40: document.getElementById('btn-cons-40'),
  btnConsTrack: document.getElementById('btn-cons-track'),
  btnCons50: document.getElementById('btn-cons-50'),
  btnCons100: document.getElementById('btn-cons-100'),
  specExamQty: document.getElementById('spec-exam-qty'),
  specExamContract: document.getElementById('spec-exam-contract'),
  specPayoutTarget: document.getElementById('spec-payout-target'),
  specPayoutQty: document.getElementById('spec-payout-qty'),
  specPayoutContract: document.getElementById('spec-payout-contract'),
  btnPillActivation: document.getElementById('btn-pill-activation'),
  wrapActivationInput: document.getElementById('wrap-activation-input'),
  specActivationFee: document.getElementById('spec-activation-fee'),
  btnPillReset: document.getElementById('btn-pill-reset'),
  wrapResetInputs: document.getElementById('wrap-reset-inputs'),
  specResetCount: document.getElementById('spec-reset-count'),
  specResetFee: document.getElementById('spec-reset-fee'),
  btnPillPayoutDd: document.getElementById('btn-pill-payout-dd'),
  wrapPayoutDdInput: document.getElementById('wrap-payout-dd-input'),
  specPayoutDd: document.getElementById('spec-payout-dd'),
  btnPillSpread: document.getElementById('btn-pill-spread'),
  wrapSpreadInputs: document.getElementById('wrap-spread-inputs'),
  specExamSpread: document.getElementById('spec-exam-spread'),
  specDailySpread: document.getElementById('spec-daily-spread'),
  specResultEmpty: document.getElementById('spec-result-empty'),
  specResultFilled: document.getElementById('spec-result-filled'),
  specAlgoSection: document.getElementById('spec-algo-section'),
  specAlgoGrid: document.getElementById('spec-algo-grid'),
  specResFundedLabel: document.getElementById('spec-res-funded-label'),
  specResFundedCost: document.getElementById('spec-res-funded-cost'),
  specResFundedSub: document.getElementById('spec-res-funded-sub'),
  specResPayoutLabel: document.getElementById('spec-res-payout-label'),
  specResPayoutCost: document.getElementById('spec-res-payout-cost'),
  specResPayoutSub: document.getElementById('spec-res-payout-sub'),
  specResDailySub: document.getElementById('spec-res-daily-sub'),
  specResDailyLots: document.getElementById('spec-res-daily-lots'),
  specStageWrap: document.getElementById('spec-stage-wrap'),
  specStageTable: document.getElementById('spec-stage-table'),
  specResBuyNote: document.getElementById('spec-res-buy-note'),
  btnGoCalcMode: document.getElementById('btn-go-calc-mode'),
  btnSavePlan: document.getElementById('btn-save-plan'),

  // Tab 2: 计算模式
  calcPlanSelect: document.getElementById('calc-plan-select'),
  calcTsCopySwitch: document.getElementById('calc-ts-copy-switch'),
  calcResetOverride: document.getElementById('calc-reset-override'),
  calcModePills: document.getElementById('calc-mode-pills'),
  calcEmptyGuide: document.getElementById('calc-empty-guide'),
  calcEmptyActions: document.getElementById('calc-empty-actions'),
  calcOrderView: document.getElementById('calc-order-view'),
  btnDirLong: document.getElementById('btn-dir-long'),
  btnDirShort: document.getElementById('btn-dir-short'),
  inputEntryPrice: document.getElementById('input-entry-price'),
  btnClearEntry: document.getElementById('btn-clear-entry'),
  cardCopyLots: document.getElementById('card-copy-lots'),
  cardCopyTp: document.getElementById('card-copy-tp'),
  cardCopySl: document.getElementById('card-copy-sl'),
  outLots: document.getElementById('out-lots'),
  outLotsAcctHint: document.getElementById('out-lots-acct-hint'),
  outBufferBadge: document.getElementById('out-buffer-badge'),
  outTpPrice: document.getElementById('out-tp-price'),
  outTpSub: document.getElementById('out-tp-sub'),
  outSlPrice: document.getElementById('out-sl-price'),
  outSlSub: document.getElementById('out-sl-sub'),
  calcParamSummary: document.getElementById('calc-param-summary'),
  btnToggleCalcParams: document.getElementById('btn-toggle-calc-params'),
  calcParamBody: document.getElementById('calc-param-body'),
  calcRolloverHint: document.getElementById('calc-rollover-hint'),
  toggleTickBuffer: document.getElementById('toggle-tick-buffer'),
  inputCost: document.getElementById('input-cost'),
  inputSl: document.getElementById('input-sl'),
  inputTp: document.getElementById('input-tp'),
  inputSpread: document.getElementById('input-spread'),

  // Tab 2: 日盈子视图
  calcDailyView: document.getElementById('calc-daily-view'),
  btnAvgDirLong: document.getElementById('btn-avg-dir-long'),
  btnAvgDirShort: document.getElementById('btn-avg-dir-short'),
  cardCopyAvgPrice: document.getElementById('card-copy-avg-price'),
  cardCopyAvgLots: document.getElementById('card-copy-avg-lots'),
  outAvgPrice: document.getElementById('out-avg-price'),
  outAvgSub: document.getElementById('out-avg-sub'),
  outAvgLots: document.getElementById('out-avg-lots'),
  outAvgLotsSub: document.getElementById('out-avg-lots-sub'),
  avgLegList: document.getElementById('avg-leg-list'),
  btnAddLeg: document.getElementById('btn-add-leg'),
  btnClearLegs: document.getElementById('btn-clear-legs'),
  liqPointValueHint: document.getElementById('liq-point-value-hint'),
  btnToggleLiqFee: document.getElementById('btn-toggle-liq-fee'),
  inputLiqBalance: document.getElementById('input-liq-balance'),
  inputLiqQty: document.getElementById('input-liq-qty'),
  selectLiqContract: document.getElementById('select-liq-contract'),
  liqFeeBox: document.getElementById('liq-fee-box'),
  feePresetsRow: document.getElementById('fee-presets-row'),
  inputFeePerSide: document.getElementById('input-fee-per-side'),
  outFeeTotalTag: document.getElementById('out-fee-total-tag'),
  btnFeeSide2: document.getElementById('btn-fee-side-2'),
  btnFeeSide1: document.getElementById('btn-fee-side-1'),
  feeAddRow: document.getElementById('fee-add-row'),
  inputNewFeeName: document.getElementById('input-new-fee-name'),
  btnSaveFeePreset: document.getElementById('btn-save-fee-preset'),
  btnCancelFeePreset: document.getElementById('btn-cancel-fee-preset'),
  cardCopyLiqPts: document.getElementById('card-copy-liq-pts'),
  outLiqPts: document.getElementById('out-liq-pts'),
  outLiqPtsSub: document.getElementById('out-liq-pts-sub'),

  // Tab 3: 进度看板
  boardFilterPills: document.getElementById('board-filter-pills'),
  btnOpenBoardAdd: document.getElementById('btn-open-board-add'),
  boardAddPanel: document.getElementById('board-add-panel'),
  btnBoardCancel: document.getElementById('btn-board-cancel'),
  boardAddPlan: document.getElementById('board-add-plan'),
  boardAddName: document.getElementById('board-add-name'),
  boardAddCount: document.getElementById('board-add-count'),
  boardAddStage: document.getElementById('board-add-stage'),
  boardAddDailyDays: document.getElementById('board-add-daily-days'),
  btnBoardCreate: document.getElementById('btn-board-create'),
  boardEmpty: document.getElementById('board-empty'),
  btnBoardEmptyAdd: document.getElementById('btn-board-empty-add'),
  boardList: document.getElementById('board-list'),

  // Tab 4: 计划预览
  planTabsBar: document.getElementById('plan-tabs-bar'),
  btnEditInCard: document.getElementById('btn-edit-in-card'),
  btnDuplicatePlan: document.getElementById('btn-duplicate-plan'),
  btnToggleEditor: document.getElementById('btn-toggle-editor'),
  btnDeletePlan: document.getElementById('btn-delete-plan'),
  btnResetBuiltins: document.getElementById('btn-reset-builtins'),
  previewEmptyGuide: document.getElementById('preview-empty-guide'),
  btnPreviewGoPlan: document.getElementById('btn-preview-go-plan'),
  previewContent: document.getElementById('preview-content'),
  previewTsCopyBar: document.getElementById('preview-ts-copy-bar'),
  planKpiStrip: document.getElementById('plan-kpi-strip'),
  planEditorPanel: document.getElementById('plan-editor-panel'),
  btnCloseEditor: document.getElementById('btn-close-editor'),
  editPlanName: document.getElementById('edit-plan-name'),
  editPlanTag: document.getElementById('edit-plan-tag'),
  editBuyPrice: document.getElementById('edit-buy-price'),
  editDiscount: document.getElementById('edit-discount'),
  editPackCount: document.getElementById('edit-pack-count'),
  editActivationFee: document.getElementById('edit-activation-fee'),
  editResetCount: document.getElementById('edit-reset-count'),
  editResetFee: document.getElementById('edit-reset-fee'),
  roundEditorList: document.getElementById('round-editor-list'),
  addRoundBtns: document.querySelectorAll('[data-add-stage]'),
  toggleTickBufferPlans: document.getElementById('toggle-tick-buffer-plans'),
  scheduleList: document.getElementById('schedule-list'),

  toast: document.getElementById('toast'),
};

// ==================== Common Helpers ====================

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.remove('show');
  }, 1700);
}

async function copyText(text, label) {
  if (!text || text === '—') {
    showToast('请先输入有效数字');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制 ${label}：${text}`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(`已复制 ${label}：${text}`);
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatLotsClean(lots) {
  if (!Number.isFinite(lots)) return '0.0';
  return Math.abs(lots * 10 - Math.round(lots * 10)) < 1e-6 ? lots.toFixed(1) : lots.toFixed(2);
}

function getPlanById(id) {
  return state.plans.find((p) => p.id === id) || null;
}

function persistPrefs() {
  savePrefs({
    activeSource: state.activeSource,
    calcPlanId: state.calcPlanId,
    topstepCopyCount: state.topstepCopyCount,
    calcMode: state.calcMode,
    selectedRoundId: state.selectedRoundId,
    direction: state.direction,
    entryPrice: state.entryPrice,
    tickBufferEnabled: state.tickBufferEnabled,
    liqBalance: state.liqBalance,
    liqQty: state.liqQty,
    liqContract: state.liqContract,
    liqIncludeFee: state.liqIncludeFee,
    liqFeePerSide: state.liqFeePerSide,
    liqFeeSides: state.liqFeeSides,
  });
}

/**
 * 获取当前 Tab 1 卡片对应的 spec 对象（用于显示）
 */
function getActiveCardSpec() {
  if (state.activeSource === '__draft__') {
    return state.draftSpec;
  }
  const plan = resolvePlanForSource(state.activeSource);
  if (!plan) return state.draftSpec;
  return plan.spec || extractSpecFromPlan(plan);
}

/**
 * 获取指定 source ('__draft__' 或 planId) 对应的可执行 plan 对象；
 * 若是草稿且核心必填项未填完，返回 null
 */
function resolvePlanForSource(sourceId) {
  if (sourceId === '__draft__') {
    if (!isSpecReady(state.draftSpec)) return null;
    return generatePlanFromSpec({ ...state.draftSpec, planId: '__draft__' });
  }
  if (sourceId === 'preset-topstep-150k') {
    return createTopstepCopyPlan(state.topstepCopyCount);
  }
  return getPlanById(sourceId);
}

function getMainOrderRows(schedule) {
  const nonDaily = schedule.rows.filter((r) => r.stage !== 'daily');
  return nonDaily.length > 0 ? nonDaily : schedule.rows;
}

/**
 * 更新 Tab 1 卡片中的单个字段（完全独立于 Tab 2 计算模式）：
 * - 若当前为内置模板，自动分离为草稿（不污染内置基准）
 * - 若当前为自定义已存计划，实时同步更新该计划
 * - 若当前为草稿，更新草稿并保存到 localStorage
 */
function updateActiveSpecField(mutator) {
  if (state.activeSource === '__draft__') {
    mutator(state.draftSpec);
    saveDraftSpec(state.draftSpec);
  } else {
    const plan = getPlanById(state.activeSource);
    if (!plan || plan.isBuiltin) {
      const clonedSpec = { ...createBlankSpec(), ...getActiveCardSpec() };
      if (plan?.isBuiltin && clonedSpec.name === plan.name) {
        clonedSpec.name = `${plan.name} 自定义`;
      }
      mutator(clonedSpec);
      state.draftSpec = clonedSpec;
      state.activeSource = '__draft__';
      state.previewSource = '__draft__';
      saveDraftSpec(state.draftSpec);
      persistPrefs();
    } else {
      const spec = { ...createBlankSpec(), ...(plan.spec || extractSpecFromPlan(plan)) };
      mutator(spec);
      plan.spec = spec;
      if (isSpecReady(spec)) {
        const regen = generatePlanFromSpec({ ...spec, planId: plan.id });
        Object.assign(plan, {
          name: regen.name,
          tag: regen.tag,
          buyPrice: regen.buyPrice,
          discountPct: regen.discountPct,
          packCount: regen.packCount,
          activationFee: regen.activationFee,
          resetCount: regen.resetCount,
          resetFee: regen.resetFee,
          initialFundedBalance: regen.initialFundedBalance,
          rounds: regen.rounds,
        });
      }
      savePlans(state.plans);
    }
  }

  renderPlanTab();
}

// ==================== Tab 1: 对冲计划 Rendering ====================

function syncCardInputValuesFromSpec(spec) {
  const toVal = (v) => (v === undefined || v === null || v === '' ? '' : String(v));
  el.specName.value = toVal(spec.name);
  el.specBuyPrice.value = toVal(spec.buyPrice);
  el.specDiscount.value = toVal(spec.discountPct);
  el.specPackCount.value = toVal(spec.packCount);
  el.specPackPromoVal.value = toVal(spec.packPromoValue);
  el.specExamTarget.value = toVal(spec.examTarget);
  el.specDrawdown.value = toVal(spec.drawdown);
  el.specExamQty.value = toVal(spec.examQty);
  el.specExamContract.value = CONTRACT_SPECS[spec.examContract] ? spec.examContract : 'NQ';
  el.specPayoutTarget.value = toVal(spec.payoutTarget);
  el.specPayoutQty.value = toVal(spec.payoutQty);
  el.specPayoutContract.value = CONTRACT_SPECS[spec.payoutContract] ? spec.payoutContract : 'NQ';
  el.specActivationFee.value = toVal(spec.activationFee);
  el.specResetCount.value = toVal(spec.resetCount);
  el.specResetFee.value = toVal(spec.resetFee);
  el.specPayoutDd.value = toVal(spec.payoutDrawdown);
  el.specExamSpread.value = toVal(spec.examSpread);
  el.specDailySpread.value = toVal(spec.dailySpread);
}

function renderPlanLoaderSelect() {
  const customPlans = state.plans.filter((p) => !p.isBuiltin);
  const builtinPlans = state.plans.filter((p) => p.isBuiltin);

  const opts = [
    `<option value="__draft__" ${state.activeSource === '__draft__' ? 'selected' : ''}>✦ 空白自定义计划（当前草稿）</option>`,
  ];

  if (customPlans.length > 0) {
    opts.push('<optgroup label="已保存计划">');
    customPlans.forEach((p) => {
      opts.push(
        `<option value="${escapeHtml(p.id)}" ${state.activeSource === p.id ? 'selected' : ''}>${escapeHtml(p.name)}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</option>`
      );
    });
    opts.push('</optgroup>');
  }

  if (builtinPlans.length > 0) {
    opts.push('<optgroup label="内置主力模板">');
    builtinPlans.forEach((p) => {
      opts.push(
        `<option value="${escapeHtml(p.id)}" ${state.activeSource === p.id ? 'selected' : ''}>模板：${escapeHtml(p.name)}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</option>`
      );
    });
    opts.push('</optgroup>');
  }

  el.planQuickLoader.innerHTML = opts.join('');
}

function renderPlanTab() {
  renderPlanLoaderSelect();

  const spec = getActiveCardSpec();
  const activePlan = resolvePlanForSource(state.activeSource);
  const isSavedCustom = state.activeSource !== '__draft__' && activePlan && !activePlan.isBuiltin;

  // Card header size badge (e.g., 3000 -> 50K, 9000 -> 150K)
  const targetNum = Number(spec.examTarget) || 0;
  const estK = targetNum > 0 ? Math.round(targetNum / 60) : 0;
  el.specCardSize.textContent = estK >= 10 ? `${estK}K` : 'NEW';

  // Buy price total + 「一组号优惠」 + Aff discount savings
  const packCalc = computePackBuyTotal(spec);
  const promoOn = Boolean(spec.packPromoEnabled);
  const promoType = spec.packPromoType || 'total';
  const discPct = Math.min(100, Math.max(0, Number(spec.discountPct) || 0));
  const netTotalBuy = round2(packCalc.effectiveTotal * (1 - discPct / 100));
  const savedAmt = round2(packCalc.effectiveTotal - netTotalBuy);

  // Render 「一组号优惠」 toggle switch & bar
  el.btnTogglePackPromo.classList.toggle('is-right', promoOn);
  el.btnTogglePackPromo.classList.toggle('is-gold', promoOn);
  el.btnTogglePackPromo.setAttribute('aria-checked', String(promoOn));
  el.specPromoStatus.textContent = promoOn ? '已开启' : '关';
  el.specPromoStatus.classList.toggle('is-on', promoOn);
  el.wrapPackPromo.classList.toggle('hidden', !promoOn);

  el.promoTypeBtns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.promoType === promoType);
  });

  if (promoType === 'pct') {
    el.specPromoPrefix.classList.add('hidden');
    el.specPromoSuffix.classList.remove('hidden');
    el.specPackPromoVal.placeholder = '15';
  } else if (promoType === 'amount') {
    el.specPromoPrefix.textContent = '-$';
    el.specPromoPrefix.classList.remove('hidden');
    el.specPromoSuffix.classList.add('hidden');
    el.specPackPromoVal.placeholder = '100';
  } else {
    el.specPromoPrefix.textContent = '$';
    el.specPromoPrefix.classList.remove('hidden');
    el.specPromoSuffix.classList.add('hidden');
    el.specPackPromoVal.placeholder = '655.5';
  }

  if (promoOn && packCalc.promoApplied) {
    const promoParts = [];
    if (packCalc.promoSavings > 0.01) promoParts.push(`省 ${formatMoney(packCalc.promoSavings)}`);
    promoParts.push(`折合 ${formatMoney(packCalc.effectiveUnitPrice)}/号`);
    el.specPromoHint.textContent = promoParts.join(' · ');
    el.specPromoHint.classList.remove('hidden');
  } else {
    el.specPromoHint.classList.add('hidden');
  }

  if (packCalc.effectiveTotal > 0 && (packCalc.packCount > 1 || packCalc.promoApplied || discPct > 0)) {
    const parts = [];
    if (packCalc.packCount > 1 || packCalc.promoApplied) {
      parts.push(`${packCalc.packCount}号共 ${formatMoney(packCalc.effectiveTotal)}`);
    }
    if (discPct > 0) parts.push(`折后 ${formatMoney(netTotalBuy)}`);
    el.specBuyTotalHint.textContent = parts.join(' · ');
    el.specBuyTotalHint.classList.remove('hidden');
  } else {
    el.specBuyTotalHint.classList.add('hidden');
  }

  if (savedAmt > 0.01) {
    el.specSaveHint.textContent = `SAVE ${formatMoney(savedAmt)}`;
    el.specSaveHint.classList.remove('hidden');
  } else {
    el.specSaveHint.classList.add('hidden');
  }

  // Consistency 40% / 50% / 100%
  const cons = Number(spec.consistency) || 50;
  const is40 = cons === 40;
  const is50 = cons === 50;
  const is100 = cons >= 100;
  el.btnCons40.classList.toggle('active', is40);
  el.btnCons50.classList.toggle('active', is50);
  el.btnCons100.classList.toggle('active', is100);
  el.btnConsTrack.classList.toggle('is-right', is50);
  el.btnConsTrack.classList.toggle('is-gold', !is100);
  el.specConsSub.textContent = is40
    ? '3天 EOD（第3天白嫖回撤）'
    : is100
      ? '1天打满（无一致性限制）'
      : '2天各50%';

  // Progressive disclosure pills (discount, activation, reset, payoutDd, spread)
  const showDiscount = state.cardEditing.discount || Number(spec.discountPct) > 0;
  el.btnPillDiscount.classList.toggle('hidden', showDiscount);
  el.wrapDiscountInput.classList.toggle('hidden', !showDiscount);

  const showActivation = state.cardEditing.activation || Number(spec.activationFee) > 0;
  el.btnPillActivation.classList.toggle('hidden', showActivation);
  el.wrapActivationInput.classList.toggle('hidden', !showActivation);

  const showReset =
    state.cardEditing.reset || Number(spec.resetCount) > 0 || Number(spec.resetFee) > 0;
  el.btnPillReset.classList.toggle('hidden', showReset);
  el.wrapResetInputs.classList.toggle('hidden', !showReset);

  const showPayoutDd = state.cardEditing.payoutDd || Number(spec.payoutDrawdown) > 0;
  el.btnPillPayoutDd.classList.toggle('hidden', showPayoutDd);
  el.wrapPayoutDdInput.classList.toggle('hidden', !showPayoutDd);

  const effExamSpread =
    String(spec.examSpread ?? '').trim() !== '' && Number.isFinite(Number(spec.examSpread))
      ? Number(spec.examSpread)
      : 1.5;
  const effDailySpread =
    String(spec.dailySpread ?? '').trim() !== '' && Number.isFinite(Number(spec.dailySpread))
      ? Number(spec.dailySpread)
      : 1.0;
  const isCustomSpread = Math.abs(effExamSpread - 1.5) > 1e-6 || Math.abs(effDailySpread - 1.0) > 1e-6;
  el.btnPillSpread.textContent = `${formatNum(effExamSpread, 1)} / ${formatNum(effDailySpread, 1)}`;
  el.btnPillSpread.classList.toggle('is-muted', !isCustomSpread);
  el.btnPillSpread.classList.toggle('hidden', state.cardEditing.spread);
  el.wrapSpreadInputs.classList.toggle('hidden', !state.cardEditing.spread);

  // Action button copy
  el.btnSavePlan.textContent = isSavedCustom ? '另存为新计划' : '保存为常用计划';

  // Bottom result box: 变成出金号成本 + 出金达标成本 + 3 MNQ 日盈配比
  if (!activePlan) {
    el.specResultEmpty.classList.remove('hidden');
    el.specResultFilled.classList.add('hidden');
    return;
  }

  el.specResultEmpty.classList.add('hidden');
  el.specResultFilled.classList.remove('hidden');

  const schedule = calculatePlanSchedule(activePlan, {
    tickBufferEnabled: state.tickBufferEnabled,
  });

  // 0. 算法推荐 2~3 档 PF 手数对比卡片
  const tiers = recommendSizingTiers(spec, { tickBufferEnabled: state.tickBufferEnabled });
  const firstExamRow = schedule.rows.find((r) => r.stage === 'exam');
  const payoutRow = schedule.rows.find((r) => r.stage === 'payout');
  const activeExamContract = firstExamRow?.contract || spec.examContract || 'NQ';
  const activeExamQtyPerAcc = firstExamRow
    ? Math.max(1, Math.round(firstExamRow.qty / Math.max(1, schedule.packCount)))
    : Number(spec.examQty) || 1;
  const activePayoutContract = payoutRow?.contract || spec.payoutContract || activeExamContract;
  const activePayoutQty = payoutRow?.qty || Number(spec.payoutQty) || activeExamQtyPerAcc;

  // 若用户未手动填写开仓手数，动态在 placeholder 提示算法当前自动套用的手数
  el.specExamQty.placeholder = String(activeExamQtyPerAcc);
  el.specPayoutQty.placeholder = String(activePayoutQty);

  if (tiers.length > 0) {
    el.specAlgoSection.classList.remove('hidden');
    el.specAlgoGrid.style.gridTemplateColumns = `repeat(${tiers.length}, minmax(0, 1fr))`;
    el.specAlgoGrid.innerHTML = tiers
      .map((t) => {
        const isMatch =
          t.examContract === activeExamContract &&
          t.examQty === activeExamQtyPerAcc &&
          (!t.hasPayout ||
            (t.payoutContract === activePayoutContract && t.payoutQty === activePayoutQty));
        const sizingHtml = t.hasPayout
          ? `<span>考 ${t.examQty}${escapeHtml(t.examContract)}</span><br/><span>出 ${t.payoutQty}${escapeHtml(t.payoutContract)}</span>`
          : `<span>考 ${t.examQty}${escapeHtml(t.examContract)}</span><br/><span>SL ${t.examSlPts}点</span>`;
        let diffText = `SL ${t.examSlPts}点`;
        let diffClass = '';
        if (t.isRecommended) {
          diffText = t.hasPayout ? `出金 ${t.payoutTpPts}点` : `SL ${t.examSlPts}点`;
        } else if (t.costDiffVsBalanced < -0.5) {
          diffText = `省 ${formatMoney(Math.abs(t.costDiffVsBalanced))}`;
          diffClass = 'is-save';
        } else if (t.costDiffVsBalanced > 0.5) {
          diffText = `+${formatMoney(t.costDiffVsBalanced)}`;
          diffClass = 'is-more';
        }
        return `
          <button
            type="button"
            class="pf-algo-card ${isMatch ? 'active' : ''}"
            data-apply-tier="${escapeHtml(t.id)}"
            data-exam-contract="${escapeHtml(t.examContract)}"
            data-exam-qty="${t.examQty}"
            data-payout-contract="${escapeHtml(t.payoutContract)}"
            data-payout-qty="${t.payoutQty}"
          >
            <div class="pf-algo-card-top">
              <span class="pf-algo-name">${escapeHtml(t.title)}</span>
              ${t.isRecommended ? '<span class="pf-algo-star">推荐</span>' : ''}
            </div>
            <div class="pf-algo-sizing">${sizingHtml}</div>
            <div class="pf-algo-cost">${formatMoney(t.targetCost)}</div>
            <div class="pf-algo-diff ${diffClass}">${escapeHtml(diffText)}</div>
          </button>
        `;
      })
      .join('');
  } else {
    el.specAlgoSection.classList.add('hidden');
  }

  // 1. 变成出金号成本
  if (schedule.resetCount > 0 && schedule.resetFee > 0) {
    el.specResFundedLabel.textContent = `变成出金号 (${schedule.totalLives}命均摊)`;
    el.specResFundedCost.textContent = formatMoney(schedule.amortizedFundedStartCost);
    el.specResFundedSub.textContent =
      schedule.activationFee > 0
        ? `单号拿号 ${formatMoney(schedule.singlePassCost)} + 激活 ${formatMoney(schedule.activationFee)}`
        : `单号拿号 ${formatMoney(schedule.singlePassCost)} → 均摊起步`;
  } else if (schedule.activationFee > 0) {
    el.specResFundedLabel.textContent = '变成出金号成本';
    el.specResFundedCost.textContent = formatMoney(schedule.singlePassWithActivation);
    el.specResFundedSub.textContent = `拿号 ${formatMoney(schedule.singlePassCost)} + 激活费 ${formatMoney(schedule.activationFee)}`;
  } else {
    el.specResFundedLabel.textContent = '变成出金号成本';
    el.specResFundedCost.textContent = formatMoney(schedule.singlePassCost);
    el.specResFundedSub.textContent =
      schedule.packCount > 1
        ? `${schedule.packCount}号考过拆单（总 ${formatMoney(schedule.examPassTotalCost)}）`
        : '考试通关累计成本';
  }

  // 2. 出金号打成设置目标所需的成本
  if (payoutRow) {
    const targetFmt = formatMoney(payoutRow.endBalance).replace(/\.00$/, '');
    const netProfit = round2(payoutRow.endBalance - payoutRow.nextCumulativeCost);
    el.specResPayoutLabel.textContent = `打成 ${targetFmt} 目标成本`;
    el.specResPayoutCost.textContent = formatMoney(payoutRow.nextCumulativeCost);
    el.specResPayoutSub.textContent = `出金 ${formatNum(payoutRow.effectiveLots, 1)} NAS · 净利 ${formatMoney(netProfit, true)}`;
  } else {
    el.specResPayoutLabel.textContent = '出金达标总成本';
    el.specResPayoutCost.textContent = '—';
    el.specResPayoutSub.textContent = '填入出金大目标后测算';
  }

  // 3. 3 MNQ 日盈配比（基于打完出金目标后的成本与余额）
  const basisCost = payoutRow ? payoutRow.nextCumulativeCost : schedule.amortizedFundedStartCost;
  const rawPayoutDd = Number(spec.payoutDrawdown);
  const fallbackDd = Number.isFinite(rawPayoutDd) && rawPayoutDd > 0 ? rawPayoutDd : Number(spec.drawdown) || 0;
  const basisBalance = payoutRow && payoutRow.endBalance > 0 ? payoutRow.endBalance : fallbackDd;
  const dailyRatio = calculate3MnqDailyRatio({
    cumulativeCost: basisCost,
    balance: basisBalance,
    spread: effDailySpread,
    pfTpPts: 27,
    tickBufferEnabled: state.tickBufferEnabled,
  });

  if (dailyRatio.valid) {
    const balFmt = formatMoney(basisBalance).replace(/\.00$/, '');
    el.specResDailyLots.textContent = `${formatNum(dailyRatio.lots, 1)} NAS`;
    el.specResDailySub.textContent = `余额 ${balFmt} · 爆仓 ${formatNum(dailyRatio.slPts, 2)} 点 · 27点约 +${formatMoney(dailyRatio.dailyCfdCost)}/天`;
  } else {
    el.specResDailyLots.textContent = '—';
    el.specResDailySub.textContent = '填入出金目标或回撤后计算';
  }

  // 4. 首页卡片直接展开：每阶段手数速查表
  const stageRowsHtml = [];
  const mainRows = schedule.rows.filter((r) => r.stage !== 'daily');
  mainRows.forEach((row) => {
    const trans = schedule.transitions.filter((t) => t.beforeIndex === row.index);
    trans.forEach((t) => {
      stageRowsHtml.push(`
        <div class="pf-stage-trans">
          <span>${escapeHtml(t.title)}</span>
          <span>${formatMoney(t.costAfter)}</span>
        </div>
      `);
    });
    stageRowsHtml.push(`
      <button type="button" class="pf-stage-row" data-stage-jump-round="${escapeHtml(row.id)}">
        <div class="pf-stage-left">
          <span class="pf-stage-name">${escapeHtml(row.label)}</span>
          <span class="pf-stage-pts">${row.qty} ${escapeHtml(row.contract)} · -${formatNum(row.pfSlPts, 2)} / +${formatNum(row.pfTpPts, 2)}</span>
        </div>
        <div class="pf-stage-right">
          <span class="pf-stage-lots">${formatNum(row.effectiveLots, 1)} NAS</span>
          <span class="pf-stage-cost">${formatMoney(row.nextCumulativeCost)}</span>
        </div>
      </button>
    `);
  });

  if (dailyRatio.valid) {
    stageRowsHtml.push(`
      <button type="button" class="pf-stage-row is-daily" data-stage-jump-daily="${basisBalance}">
        <div class="pf-stage-left">
          <span class="pf-stage-name">3 MNQ 日盈</span>
          <span class="pf-stage-pts">3 MNQ · 爆仓 ${formatNum(dailyRatio.slPts, 2)} / +27</span>
        </div>
        <div class="pf-stage-right">
          <span class="pf-stage-lots is-daily">${formatNum(dailyRatio.lots, 1)} NAS</span>
          <span class="pf-stage-cost">+${formatMoney(dailyRatio.dailyCfdCost)}/天</span>
        </div>
      </button>
    `);
  }

  el.specStageWrap.classList.toggle('hidden', stageRowsHtml.length === 0);
  el.specStageTable.innerHTML = stageRowsHtml.join('');

  // Footer buy cost summary
  if (schedule.packCount > 1) {
    el.specResBuyNote.innerHTML = `买号成本 ${formatMoney(schedule.singleNetBuyCost)}/号 × ${schedule.packCount} = <strong>${formatMoney(schedule.netBuyCost)}</strong>`;
  } else {
    el.specResBuyNote.innerHTML = `买号净成本 <strong>${formatMoney(schedule.netBuyCost)}</strong>`;
  }
}

// ==================== Tab 2: 计算模式 Sync & Rendering ====================

let lastCalcResult = null;
let lastOrderResult = null;
let lastAvgResult = null;
let lastLiqResult = null;

function ensureValidCalcPlanId() {
  if (state.calcPlanId === '__draft__') {
    if (!isSpecReady(state.draftSpec)) {
      state.calcPlanId = state.plans[0]?.id || '__draft__';
    }
  } else if (!state.plans.some((p) => p.id === state.calcPlanId)) {
    state.calcPlanId = state.plans[0]?.id || '__draft__';
  }
}

function syncCalculatorFromActive(resetOverride = true) {
  ensureValidCalcPlanId();
  const plan = resolvePlanForSource(state.calcPlanId);
  if (!plan) return;
  const schedule = calculatePlanSchedule(plan, {
    tickBufferEnabled: state.tickBufferEnabled,
  });
  const rows = getMainOrderRows(schedule);
  if (rows.length === 0) return;

  let row = rows.find((r) => r.id === state.selectedRoundId);
  if (!row) {
    row = rows[0];
    state.selectedRoundId = row.id;
  }

  if (resetOverride || !state.isCustomOverride) {
    state.calcParams = {
      cumulativeCost: row.startCost,
      pfSlPts: row.pfSlPts,
      pfTpPts: row.pfTpPts,
      spread: row.spread,
      stage: row.stage,
    };
    state.isCustomOverride = false;
    syncParamInputs();
  }
}

function syncParamInputs() {
  el.inputCost.value = state.calcParams.cumulativeCost;
  el.inputSl.value = state.calcParams.pfSlPts;
  el.inputTp.value = state.calcParams.pfTpPts;
  el.inputSpread.value = state.calcParams.spread;
}

function renderCalcPlanSelect() {
  ensureValidCalcPlanId();
  const customPlans = state.plans.filter((p) => !p.isBuiltin);
  const builtinPlans = state.plans.filter((p) => p.isBuiltin);
  const draftReady = isSpecReady(state.draftSpec);
  const opts = [];

  if (customPlans.length > 0) {
    opts.push('<optgroup label="已保存计划">');
    customPlans.forEach((p) => {
      opts.push(
        `<option value="${escapeHtml(p.id)}" ${state.calcPlanId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</option>`
      );
    });
    opts.push('</optgroup>');
  }

  if (builtinPlans.length > 0) {
    opts.push('<optgroup label="内置主力模板">');
    builtinPlans.forEach((p) => {
      const label =
        p.id === 'preset-topstep-150k'
          ? p.name
          : `${p.name}${p.tag ? ` · ${p.tag}` : ''}`;
      opts.push(
        `<option value="${escapeHtml(p.id)}" ${state.calcPlanId === p.id ? 'selected' : ''}>${escapeHtml(label)}</option>`
      );
    });
    opts.push('</optgroup>');
  }

  if (draftReady) {
    const draftName = state.draftSpec.name?.trim() || '未命名草稿';
    opts.push('<optgroup label="对冲计划草稿">');
    opts.push(
      `<option value="__draft__" ${state.calcPlanId === '__draft__' ? 'selected' : ''}>草稿：${escapeHtml(draftName)}</option>`
    );
    opts.push('</optgroup>');
  }

  el.calcPlanSelect.innerHTML = opts.join('');
}

function renderCalcModeBar() {
  renderCalcPlanSelect();
  const plan = resolvePlanForSource(state.calcPlanId);

  const isTopstepCopy = state.calcPlanId === 'preset-topstep-150k';
  el.calcTsCopySwitch.classList.toggle('hidden', !isTopstepCopy);
  if (isTopstepCopy) {
    el.calcTsCopySwitch.querySelectorAll('.ts-copy-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.tsCopy) === state.topstepCopyCount);
    });
  }

  const showReset = state.calcMode === 'round' && Boolean(plan) && state.isCustomOverride;
  el.calcResetOverride.classList.toggle('hidden', !showReset);

  const pillsHtml = [];
  if (plan) {
    const schedule = calculatePlanSchedule(plan, {
      tickBufferEnabled: state.tickBufferEnabled,
    });
    const rows = getMainOrderRows(schedule);
    if (rows.length > 0 && !rows.some((r) => r.id === state.selectedRoundId)) {
      state.selectedRoundId = rows[0].id;
    }
    rows.forEach((row) => {
      const isActive = state.calcMode === 'round' && row.id === state.selectedRoundId;
      pillsHtml.push(
        `<button type="button" class="mode-pill ${isActive ? 'active' : ''}" data-calc-round="${escapeHtml(row.id)}">${escapeHtml(row.label)}</button>`
      );
    });
  } else {
    const isActive = state.calcMode === 'round';
    pillsHtml.push(
      `<button type="button" class="mode-pill ${isActive ? 'active' : ''}" data-calc-mode="round">考试 / 出金</button>`
    );
  }

  const isDailyActive = state.calcMode === 'daily';
  pillsHtml.push(
    `<button type="button" class="mode-pill is-daily ${isDailyActive ? 'active' : ''}" data-calc-mode="daily">日盈</button>`
  );
  el.calcModePills.innerHTML = pillsHtml.join('');
}

function renderCalcTab() {
  renderCalcModeBar();

  const plan = resolvePlanForSource(state.calcPlanId);
  const isDaily = state.calcMode === 'daily';

  el.calcDailyView.classList.toggle('hidden', !isDaily);
  el.calcEmptyGuide.classList.toggle('hidden', isDaily || Boolean(plan));
  el.calcOrderView.classList.toggle('hidden', isDaily || !plan);

  if (isDaily) {
    renderAverageOutputs();
    return;
  }

  if (!plan) {
    const quickButtons = [
      `<button type="button" class="btn btn-primary btn-sm" data-empty-go-plan="1">去「对冲计划」填写 →</button>`,
      ...state.plans.slice(0, 4).map(
        (p) =>
          `<button type="button" class="btn btn-sm" data-empty-load-plan="${escapeHtml(p.id)}">载入 ${escapeHtml(p.name)}</button>`
      ),
    ];
    el.calcEmptyActions.innerHTML = quickButtons.join('');
    return;
  }

  renderOrderOutputs();
}

function renderOrderOutputs() {
  el.btnDirLong.className = `dir-btn ${state.direction === 'long' ? 'active-long' : ''}`;
  el.btnDirShort.className = `dir-btn ${state.direction === 'short' ? 'active-short' : ''}`;
  el.btnClearEntry.classList.toggle('hidden', !String(state.entryPrice).trim());
  el.toggleTickBuffer.checked = state.tickBufferEnabled;
  el.toggleTickBufferPlans.checked = state.tickBufferEnabled;

  el.calcParamBody.classList.toggle('hidden', !state.calcParamsOpen);
  el.btnToggleCalcParams.textContent = state.calcParamsOpen ? '收起' : '微调';
  el.calcParamSummary.textContent = `成本 ${formatMoney(Number(state.calcParams.cumulativeCost) || 0)} · SL ${state.calcParams.pfSlPts} / TP ${state.calcParams.pfTpPts} · d=${state.calcParams.spread}`;

  const roundRes = calculateRound({
    cumulativeCost: state.calcParams.cumulativeCost,
    pfSlPts: state.calcParams.pfSlPts,
    pfTpPts: state.calcParams.pfTpPts,
    spread: state.calcParams.spread,
    tickBufferEnabled: state.tickBufferEnabled,
  });
  lastCalcResult = roundRes;

  const parsedEntry = parseFloat(String(state.entryPrice).replace(/,/g, '').trim());
  const orderRes = calculateOrderPrices({
    direction: state.direction,
    entryPrice: parsedEntry,
    pfSlPts: state.calcParams.pfSlPts,
    pfTpPts: state.calcParams.pfTpPts,
    spread: state.calcParams.spread,
  });
  lastOrderResult = orderRes;

  const activeCalcPlan = resolvePlanForSource(state.calcPlanId);
  const copyCount = Math.max(1, Math.round(Number(activeCalcPlan?.copyCount) || 1));
  const packCount = Math.max(1, Math.round(Number(activeCalcPlan?.packCount) || 1));
  const matchedRound = activeCalcPlan?.rounds?.find((r) => r.id === state.selectedRoundId);
  const roundStage = matchedRound?.stage || state.calcParams.stage || 'exam';
  const pfPosText = matchedRound ? ` · ${matchedRound.qty} ${matchedRound.contract}` : '';
  if (copyCount > 1) {
    const copyModeText = copyCount === 3 ? '三号复制' : '两号复制';
    el.outLotsAcctHint.textContent = `对应 ${copyCount} 个账号（${copyModeText}${pfPosText}）`;
  } else if (packCount > 1 && roundStage === 'exam') {
    el.outLotsAcctHint.textContent = `对应 ${packCount} 个账号（跟单合计${pfPosText}）`;
  } else if (packCount > 1) {
    el.outLotsAcctHint.textContent = `对应 1 个账号（已拆单${pfPosText}）`;
  } else {
    el.outLotsAcctHint.textContent = `对应 1 个账号${pfPosText}`;
  }

  if (!roundRes.valid) {
    el.outLots.textContent = '—';
    el.outBufferBadge.classList.add('hidden');
    el.outTpPrice.textContent = '—';
    el.outTpSub.textContent = roundRes.error || '检查参数';
    el.outSlPrice.textContent = '—';
    el.outSlSub.textContent = '检查参数';
    el.calcRolloverHint.textContent = '';
    return;
  }

  el.outLots.textContent = `${formatNum(roundRes.effectiveLots, 1)} NAS`;
  el.outBufferBadge.classList.toggle('hidden', !roundRes.tickBufferApplied);

  if (orderRes.valid) {
    el.outTpPrice.textContent = formatNum(orderRes.tpPrice, 2);
    el.outTpSub.textContent = `${orderRes.tpSign}${formatNum(orderRes.tpDist, 2)} 点`;
    el.outSlPrice.textContent = formatNum(orderRes.slPrice, 2);
    el.outSlSub.textContent = `${orderRes.slSign}${formatNum(orderRes.slDist, 2)} 点`;
  } else {
    el.outTpPrice.textContent = '—';
    el.outTpSub.textContent = `${state.direction === 'long' ? '+' : '-'}${formatNum(roundRes.netWinPts, 2)} 点`;
    el.outSlPrice.textContent = '—';
    el.outSlSub.textContent = `${state.direction === 'long' ? '-' : '+'}${formatNum(roundRes.netLossPts, 2)} 点`;
  }

  el.calcRolloverHint.textContent = `爆仓 ${formatMoney(roundRes.blowupNet, true)} · 止盈滚存 ${formatMoney(roundRes.nextCumulativeCost)}`;
}

// ==================== Tab 2: 日盈子视图 Rendering ====================

function renderAverageLegsDOM() {
  el.avgLegList.innerHTML = state.legs
    .map(
      (leg, idx) => `
      <div class="leg-row" data-leg-index="${idx}">
        <div class="leg-inputs-line">
          <span class="leg-idx">#${idx + 1}</span>
          <input
            class="input-control"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            data-leg-field="lots"
            placeholder="手数"
            value="${escapeHtml(leg.lots)}"
            aria-label="第 ${idx + 1} 笔手数"
          />
          <input
            class="input-control"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            data-leg-field="price"
            placeholder="开仓价"
            value="${escapeHtml(leg.price)}"
            aria-label="第 ${idx + 1} 笔开仓价"
          />
          <button
            type="button"
            class="leg-del-btn"
            data-del-leg="${idx}"
            aria-label="删除第 ${idx + 1} 笔"
            ${state.legs.length <= 1 ? 'disabled style="opacity:0.35;cursor:not-allowed"' : ''}
          >
            ×
          </button>
        </div>
      </div>
    `
    )
    .join('');

  renderAverageOutputs();
}

function renderAverageOutputs() {
  el.btnAvgDirLong.className = `dir-btn ${state.direction === 'long' ? 'active-long' : ''}`;
  el.btnAvgDirShort.className = `dir-btn ${state.direction === 'short' ? 'active-short' : ''}`;

  const parsedLegs = state.legs.map((l) => ({
    id: l.id,
    lots: parseFloat(String(l.lots).replace(/,/g, '').trim()),
    price: parseFloat(String(l.price).replace(/,/g, '').trim()),
  }));

  const avgRes = calculateWeightedAverage(parsedLegs, state.direction);
  lastAvgResult = avgRes;

  if (!avgRes.valid) {
    el.outAvgPrice.textContent = '—';
    el.outAvgSub.textContent = '填入下方手数与开仓价';
    el.outAvgLots.textContent = '0.0';
    el.outAvgLotsSub.textContent = '共 0 笔';
  } else {
    el.outAvgPrice.textContent = formatNum(avgRes.avgPrice, 2);
    el.outAvgSub.textContent = state.direction === 'long' ? 'CFD 做多均价' : 'CFD 做空均价';
    el.outAvgLots.textContent = `${formatLotsClean(avgRes.totalLots)}`;
    el.outAvgLotsSub.textContent = `共 ${avgRes.validCount} 笔`;
  }

  renderLiquidationPoints();
}

function renderFeePresets() {
  const currentFee = parseFloat(state.liqFeePerSide);
  const chipsHtml = state.feePresets
    .map((p) => {
      const isMatch =
        Math.abs(currentFee - Number(p.feePerSide)) < 1e-6 &&
        (!p.contract || p.contract === state.liqContract);
      const delHtml = p.isBuiltin
        ? ''
        : `<span class="fee-preset-del" data-del-fee-preset="${escapeHtml(p.id)}" title="删除预设">×</span>`;
      return `
        <button type="button" class="fee-preset-chip ${isMatch ? 'active' : ''}" data-fee-preset="${escapeHtml(p.id)}">
          <span>${escapeHtml(p.name)}</span>
          <span class="mono">$${formatNum(Number(p.feePerSide), 2)}</span>
          ${delHtml}
        </button>
      `;
    })
    .join('');

  el.feePresetsRow.innerHTML =
    chipsHtml +
    `<button type="button" id="btn-open-add-fee" class="fee-preset-chip">+ 存为预设</button>`;
}

function renderLiquidationPoints() {
  const spec = CONTRACT_SPECS[state.liqContract] || CONTRACT_SPECS.MNQ;
  const qty = Math.max(0, parseFloat(state.liqQty) || 0);
  const dollarPerPt = round2(qty * spec.pointValue);
  el.liqPointValueHint.textContent = `${qty} ${spec.symbol} = $${dollarPerPt}/点`;

  el.btnToggleLiqFee.classList.toggle('active', state.liqIncludeFee);
  el.btnToggleLiqFee.textContent = state.liqIncludeFee ? '✓ 已扣手续费' : '+ 扣手续费';
  el.liqFeeBox.classList.toggle('hidden', !state.liqIncludeFee);
  el.btnFeeSide2.classList.toggle('active', state.liqFeeSides === 2);
  el.btnFeeSide1.classList.toggle('active', state.liqFeeSides === 1);
  el.feeAddRow.classList.toggle('hidden', !state.feeAddingOpen);

  const feePerSide = Math.max(0, parseFloat(state.liqFeePerSide) || 0);
  const previewFee = round2(qty * feePerSide * (state.liqFeeSides === 1 ? 1 : 2));
  el.outFeeTotalTag.textContent = `-${formatMoney(previewFee)}`;

  if (state.liqIncludeFee) {
    renderFeePresets();
  }

  const bal = parseFloat(String(state.liqBalance).replace(/,/g, '').trim());
  const res = calculateLiquidationPoints({
    balance: bal,
    qty,
    contract: state.liqContract,
    includeFee: state.liqIncludeFee,
    feePerSide,
    feeSides: state.liqFeeSides,
  });

  if (!res.valid) {
    lastLiqResult = null;
    el.outLiqPts.textContent = '—';
    el.outLiqPtsSub.textContent = '输入余额自动计算';
    return;
  }

  lastLiqResult = res;
  el.outLiqPts.textContent = `${formatNum(res.liqPts, 2)} 点`;

  if (state.liqIncludeFee && res.totalFee > 0) {
    el.outLiqPtsSub.textContent = `(${formatMoney(bal)} - ${formatMoney(res.totalFee)} 手续费) ÷ $${res.dollarPerPt}/点 · 少 ${formatNum(res.feePtsImpact, 2)} 点`;
  } else {
    el.outLiqPtsSub.textContent = `${formatMoney(bal)} ÷ $${res.dollarPerPt}/点`;
  }
}

// ==================== Tab 3: 计划预览 Rendering ====================

function renderPreviewTab(skipEditorDom = false) {
  if (
    state.previewSource !== '__draft__' &&
    !state.plans.some((p) => p.id === state.previewSource)
  ) {
    state.previewSource = state.plans[0]?.id || '__draft__';
  }

  const draftReady = isSpecReady(state.draftSpec);
  const pills = [];
  if (state.activeSource === '__draft__' || draftReady) {
    const draftName = state.draftSpec.name?.trim() || '当前草稿';
    pills.push(`
      <button type="button" class="plan-pill ${state.previewSource === '__draft__' ? 'active' : ''}" data-preview-source="__draft__">
        <span class="plan-pill-name">${escapeHtml(draftName)}</span>
        <span class="plan-pill-tag">${draftReady ? '实时草稿' : '未填完'}</span>
      </button>
    `);
  }

  state.plans.forEach((p) => {
    const pillTag =
      p.id === 'preset-topstep-150k'
        ? '两号 / 三号复制'
        : p.tag || (p.isBuiltin ? '内置基准' : '自定义');
    pills.push(`
      <button type="button" class="plan-pill ${state.previewSource === p.id ? 'active' : ''}" data-preview-source="${escapeHtml(p.id)}">
        <span class="plan-pill-name">${escapeHtml(p.name)}</span>
        <span class="plan-pill-tag">${escapeHtml(pillTag)}</span>
      </button>
    `);
  });

  el.planTabsBar.innerHTML = pills.join('');

  const isDraft = state.previewSource === '__draft__';
  const activePlan = resolvePlanForSource(state.previewSource);

  el.btnDuplicatePlan.classList.toggle('hidden', isDraft);
  el.btnToggleEditor.classList.toggle('hidden', isDraft);
  el.btnDeletePlan.classList.toggle('hidden', isDraft || state.plans.length <= 1);
  el.btnToggleEditor.textContent = state.editorOpen ? '收起高级微调' : '高级单轮微调';
  el.planEditorPanel.classList.toggle('hidden', isDraft || !state.editorOpen);

  if (!activePlan) {
    el.previewEmptyGuide.classList.remove('hidden');
    el.previewContent.classList.add('hidden');
    return;
  }

  el.previewEmptyGuide.classList.add('hidden');
  el.previewContent.classList.remove('hidden');

  // Topstep 150K 同一页面内切换「两号复制 / 三号复制」并直观展示总成本对比
  const isTopstepPreview = state.previewSource === 'preset-topstep-150k';
  el.previewTsCopyBar.classList.toggle('hidden', !isTopstepPreview);
  if (isTopstepPreview) {
    const copyOptions = [2, 3].map((n) => {
      const variant = createTopstepCopyPlan(n);
      const vSched = calculatePlanSchedule(variant, {
        tickBufferEnabled: state.tickBufferEnabled,
      });
      const perAcc = round2(vSched.finalCost / n);
      const isAct = state.topstepCopyCount === n;
      return `
        <button type="button" class="preview-copy-opt ${isAct ? 'active' : ''}" data-ts-copy="${n}">
          <div class="preview-copy-head">
            <span class="preview-copy-title">${n === 3 ? '三号复制' : '两号复制'}</span>
            <span class="preview-copy-pos">${3 * n} NQ / ${3 * n} MNQ</span>
          </div>
          <div class="preview-copy-cost">总成本 ${formatMoney(vSched.finalCost)} · 均摊 ${formatMoney(perAcc)}/号</div>
        </button>
      `;
    });
    el.previewTsCopyBar.innerHTML = copyOptions.join('');
  } else {
    el.previewTsCopyBar.innerHTML = '';
  }

  const schedule = calculatePlanSchedule(activePlan, {
    tickBufferEnabled: state.tickBufferEnabled,
  });

  const hasExtraStart =
    schedule.packCount > 1 || schedule.activationFee > 0 || schedule.resetCount > 0;
  let startLabel = '单号拿号成本';
  let startSub = '进入出金阶段起点';
  if (schedule.resetCount > 0 && schedule.resetFee > 0) {
    startLabel = `${schedule.totalLives} 命均摊起步`;
    startSub =
      schedule.activationFee > 0
        ? `拿号+激活 ${formatMoney(schedule.singlePassWithActivation)} + ${schedule.resetCount}×${formatMoney(schedule.resetFee)}`
        : `拿号 ${formatMoney(schedule.singlePassCost)} + ${schedule.resetCount}×${formatMoney(schedule.resetFee)}`;
  } else if (schedule.activationFee > 0) {
    startLabel = '拿号 + 激活费';
    startSub = `拿号 ${formatMoney(schedule.singlePassCost)} + 激活 ${formatMoney(schedule.activationFee)}`;
  }

  const copyCount = Math.max(1, Math.round(Number(activePlan.copyCount) || 1));
  const payoutRow = schedule.rows.find((r) => r.stage === 'payout');
  const firstDailyRow = schedule.rows.find((r) => r.stage === 'daily');
  const hasDailyRows = Boolean(firstDailyRow);
  const payoutEndCost = payoutRow ? payoutRow.nextCumulativeCost : schedule.finalCost;
  const ratioBal = payoutRow && payoutRow.endBalance > 0 ? payoutRow.endBalance : activePlan.initialFundedBalance || Number(activePlan.spec?.drawdown) || 0;
  const ratioSpread =
    activePlan.spec && String(activePlan.spec.dailySpread ?? '').trim() !== '' && Number.isFinite(Number(activePlan.spec.dailySpread))
      ? Number(activePlan.spec.dailySpread)
      : 1.0;
  const dailyRatio = calculate3MnqDailyRatio({
    cumulativeCost: payoutEndCost,
    balance: ratioBal,
    spread: ratioSpread,
    pfTpPts: 27,
    tickBufferEnabled: state.tickBufferEnabled,
  });

  const dailyKpiLabel =
    copyCount > 1 && firstDailyRow
      ? `${firstDailyRow.qty} ${firstDailyRow.contract} 日盈配比`
      : '3 MNQ 日盈配比';
  const dailyKpiVal =
    copyCount > 1 && firstDailyRow
      ? `${formatNum(firstDailyRow.effectiveLots, 1)} NAS`
      : dailyRatio.valid
        ? `${formatNum(dailyRatio.lots, 1)} NAS`
        : '—';
  const dailyKpiSub =
    copyCount > 1 && firstDailyRow
      ? `爆仓 ${formatNum(firstDailyRow.pfSlPts, 2)} 点 · 27点约 +${formatMoney(round2(firstDailyRow.effectiveLots * (firstDailyRow.pfTpPts + firstDailyRow.spread)))}/天`
      : dailyRatio.valid
        ? `爆仓 ${formatNum(dailyRatio.slPts, 2)} 点 · 27点约 +${formatMoney(dailyRatio.dailyCfdCost)}/天`
        : '按实际出金目标核算';

  el.planKpiStrip.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">买号净成本</div>
      <div class="kpi-value">${formatMoney(schedule.netBuyCost)}</div>
      <div class="kpi-sub">${copyCount > 1 ? `单号 ${formatMoney(round2(schedule.netBuyCost / copyCount))} × ${copyCount}` : schedule.packCount > 1 ? `单号 ${formatMoney(schedule.singleNetBuyCost)} × ${schedule.packCount}` : `原价 ${formatMoney(activePlan.buyPrice)}`}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${startLabel}</div>
      <div class="kpi-value text-sky">${formatMoney(hasExtraStart ? schedule.amortizedFundedStartCost : schedule.singlePassCost)}</div>
      <div class="kpi-sub">${startSub}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${hasDailyRows ? '全流程最终成本' : '出金达标总成本'}</div>
      <div class="kpi-value text-amber">${formatMoney(schedule.finalCost)}</div>
      <div class="kpi-sub">${payoutRow ? `打成目标 ${formatMoney(payoutRow.nextCumulativeCost)} · ${schedule.rows.length} 轮` : `共 ${schedule.rows.length} 轮推进`}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${dailyKpiLabel}</div>
      <div class="kpi-value text-emerald">${dailyKpiVal}</div>
      <div class="kpi-sub">${dailyKpiSub}</div>
    </div>
  `;

  const itemsHtml = [];
  schedule.rows.forEach((row, idx) => {
    const trans = schedule.transitions.filter((t) => t.beforeIndex === idx);
    trans.forEach((t) => {
      itemsHtml.push(`
        <div class="transition-banner">
          <span class="transition-title">${escapeHtml(t.title)}</span>
          <span class="transition-detail">${escapeHtml(t.detail)}</span>
        </div>
      `);
    });

    const stageBadgeClass =
      row.stage === 'exam' ? 'badge-neutral' : row.stage === 'payout' ? 'badge-sky' : 'badge-emerald';

    let tickStatusBadge = `<span class="badge badge-emerald">1 tick 强平安全 (${formatMoney(row.earlyLiqNet, true)})</span>`;
    if (row.tickBufferApplied) {
      tickStatusBadge = `<span class="badge badge-amber">已含 1 tick 缓冲 (+0.1 手 · 余 ${formatMoney(row.earlyLiqNet, true)})</span>`;
    } else if (!row.earlyLiqCovered) {
      tickStatusBadge = `<span class="badge badge-rose">1 tick 强平差 ${formatMoney(Math.abs(row.earlyLiqNet))} · 建议 ${formatNum(row.bufferedLots, 1)} 手</span>`;
    }

    const goLinkLabel = row.stage === 'daily' ? '进「计算模式 · 日盈」 →' : '进「计算模式」挂单 →';

    itemsHtml.push(`
      <article class="schedule-row" data-jump-source="${escapeHtml(state.previewSource)}" data-jump-round="${escapeHtml(row.id)}">
        <div class="schedule-row-top">
          <div class="schedule-row-title">
            <span class="badge ${stageBadgeClass}">${escapeHtml(row.stageLabel)}</span>
            <span class="row-name">${escapeHtml(row.label)}</span>
            <span class="badge badge-neutral mono">${row.qty} ${escapeHtml(row.contract)}</span>
          </div>
          <span class="row-lots-pill">${formatNum(row.effectiveLots, 1)} NAS</span>
        </div>
        <div class="schedule-row-metrics">
          <div class="metric-pair">
            <span class="metric-k">PF 止损 / 止盈 / 点差</span>
            <span class="metric-v">-${formatNum(row.pfSlPts, 2)} / +${formatNum(row.pfTpPts, 2)} · d=${formatNum(row.spread, 1)}</span>
          </div>
          <div class="metric-pair">
            <span class="metric-k">本轮前累计成本</span>
            <span class="metric-v">${formatMoney(row.startCost)}</span>
          </div>
          <div class="metric-pair">
            <span class="metric-k">PF 爆仓兜底结果</span>
            <span class="metric-v ${row.blowupCovered ? 'text-emerald' : 'text-rose'}">${formatMoney(row.blowupPayout)} (${formatMoney(row.blowupNet, true)})</span>
          </div>
          <div class="metric-pair">
            <span class="metric-k">PF 止盈后滚存成本</span>
            <span class="metric-v text-amber">${formatMoney(row.nextCumulativeCost)}</span>
          </div>
        </div>
        <div class="schedule-row-footer">
          ${tickStatusBadge}
          <span class="go-calc-link">${goLinkLabel}</span>
        </div>
      </article>
    `);
  });

  if (itemsHtml.length === 0) {
    itemsHtml.push('<p class="entry-hint">暂无轮次，请返回「对冲计划」填写或点击“高级单轮微调”添加。</p>');
  }
  el.scheduleList.innerHTML = itemsHtml.join('');

  if (!isDraft && state.editorOpen && !skipEditorDom) {
    renderPlanEditor(activePlan);
  }
}

function renderPlanEditor(plan) {
  el.editPlanName.value = plan.name || '';
  el.editPlanTag.value = plan.tag || '';
  el.editBuyPrice.value = plan.buyPrice ?? 0;
  el.editDiscount.value = plan.discountPct ?? 0;
  el.editPackCount.value = plan.packCount ?? 1;
  el.editActivationFee.value = plan.activationFee ?? 0;
  el.editResetCount.value = plan.resetCount ?? 0;
  el.editResetFee.value = plan.resetFee ?? 0;

  el.roundEditorList.innerHTML = plan.rounds
    .map(
      (r, idx) => `
      <div class="round-editor-item" data-round-index="${idx}">
        <div class="round-editor-head">
          <strong class="mono" style="font-size:12px;color:var(--text-secondary)">#${idx + 1} · ${escapeHtml(STAGE_META[r.stage]?.label || r.stage)}</strong>
          <div class="plan-actions-group">
            <button type="button" class="btn btn-ghost" data-move-round="${idx}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="btn btn-ghost" data-move-round="${idx}" data-dir="1" ${idx === plan.rounds.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="btn btn-ghost text-rose" data-remove-round="${idx}">删除</button>
          </div>
        </div>
        <div class="round-editor-fields">
          <div class="field">
            <label class="field-label">轮次名称</label>
            <input class="input-control text-input" data-rfield="label" value="${escapeHtml(r.label)}" />
          </div>
          <div class="field">
            <label class="field-label">阶段</label>
            <select class="select-control" data-rfield="stage" style="padding:8px 28px 8px 10px;font-size:13px">
              <option value="exam" ${r.stage === 'exam' ? 'selected' : ''}>考试 (d=1.5)</option>
              <option value="payout" ${r.stage === 'payout' ? 'selected' : ''}>出金目标 (d=1.5)</option>
              <option value="daily" ${r.stage === 'daily' ? 'selected' : ''}>日盈 (d=1.0)</option>
            </select>
          </div>
          <div class="field">
            <label class="field-label">合约</label>
            <select class="select-control" data-rfield="contract" style="padding:8px 28px 8px 10px;font-size:13px">
              ${Object.values(CONTRACT_SPECS)
                .map(
                  (c) =>
                    `<option value="${c.symbol}" ${r.contract === c.symbol ? 'selected' : ''}>${c.symbol}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label class="field-label">PF 手数</label>
            <input class="input-control" type="number" step="1" min="1" data-rfield="qty" value="${r.qty}" />
          </div>
          <div class="field">
            <label class="field-label">点差 d</label>
            <input class="input-control" type="number" step="0.1" min="0" data-rfield="spread" value="${r.spread}" />
          </div>
          <div class="field">
            <label class="field-label">PF 止损点 ${r.autoBalanceSl ? '(按余额自动)' : ''}</label>
            <input class="input-control" type="number" step="0.01" min="0.5" data-rfield="pfSlPts" value="${r.pfSlPts}" ${r.autoBalanceSl ? 'disabled' : ''} />
          </div>
          <div class="field">
            <label class="field-label">PF 止盈点</label>
            <input class="input-control" type="number" step="0.01" min="0" data-rfield="pfTpPts" value="${r.pfTpPts}" />
          </div>
          ${
            r.stage === 'payout'
              ? `<div class="field">
                  <label class="field-label">达标后余额 ($)</label>
                  <input class="input-control" type="number" step="1" min="0" data-rfield="targetBalanceAfter" value="${r.targetBalanceAfter ?? ''}" placeholder="自动推算" />
                </div>`
              : ''
          }
          ${
            r.stage === 'daily'
              ? `<div class="field">
                  <label class="field-label">当日净利 ($)</label>
                  <input class="input-control" type="number" step="1" min="0" data-rfield="dailyNetProfit" value="${r.dailyNetProfit ?? 159}" />
                </div>
                <div class="field" style="justify-content:flex-end">
                  <label class="checkbox-inline" style="padding:8px 0">
                    <input type="checkbox" data-rfield="autoBalanceSl" ${r.autoBalanceSl ? 'checked' : ''} />
                    <span>按余额动态抗爆仓</span>
                  </label>
                </div>`
              : ''
          }
        </div>
      </div>
    `
    )
    .join('');
}

// ==================== Tab 3: 进度看板 Rendering ====================

const BOARD_STAGE_LABELS = {
  exam: '考试中',
  payout: '出金冲目标',
  daily: '刷日盈',
  done: '已出金',
};

function renderBoardAddPlanSelect() {
  const customPlans = state.plans.filter((p) => !p.isBuiltin);
  const builtinPlans = state.plans.filter((p) => p.isBuiltin);
  const opts = [];

  if (customPlans.length > 0) {
    opts.push('<optgroup label="已保存计划">');
    customPlans.forEach((p) => {
      opts.push(
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</option>`
      );
    });
    opts.push('</optgroup>');
  }
  if (builtinPlans.length > 0) {
    opts.push('<optgroup label="内置主力模板">');
    builtinPlans.forEach((p) => {
      opts.push(
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</option>`
      );
    });
    opts.push('</optgroup>');
  }

  const prev = el.boardAddPlan.value;
  el.boardAddPlan.innerHTML = opts.join('');
  if (prev && state.plans.some((p) => p.id === prev)) {
    el.boardAddPlan.value = prev;
  }
}

function getAccountStageComputation(acct) {
  const plan = getPlanById(acct.planId) || state.plans[0];
  const schedule = plan
    ? calculatePlanSchedule(plan, { tickBufferEnabled: state.tickBufferEnabled })
    : null;
  const examRows = schedule ? schedule.rows.filter((r) => r.stage === 'exam') : [];
  const payoutRow = schedule ? schedule.rows.find((r) => r.stage === 'payout') : null;
  const dailySpread =
    plan?.spec &&
    String(plan.spec.dailySpread ?? '').trim() !== '' &&
    Number.isFinite(Number(plan.spec.dailySpread))
      ? Number(plan.spec.dailySpread)
      : 1.0;

  const cost = Math.max(0, Number(acct.cumulativeCost) || 0);
  const balance = Math.max(0, Number(acct.balance) || 0);

  if (acct.stage === 'exam') {
    const stepIdx = Math.min(Math.max(0, Number(acct.examStep) || 0), Math.max(0, examRows.length - 1));
    const row = examRows[stepIdx] || null;
    if (row) {
      const calc = calculateRound({
        cumulativeCost: cost,
        pfSlPts: row.pfSlPts,
        pfTpPts: row.pfTpPts,
        spread: row.spread,
        tickBufferEnabled: state.tickBufferEnabled,
      });
      return {
        plan,
        schedule,
        examRows,
        payoutRow,
        stageText: `${row.label} (${stepIdx + 1}/${examRows.length})`,
        roundId: row.id,
        nextLotsText: calc.valid ? `${formatNum(calc.effectiveLots, 1)} NAS` : '—',
        nextLotsNum: calc.valid ? calc.effectiveLots : 0,
        nextCostIfWin: calc.valid ? calc.nextCumulativeCost : cost,
        dailyRatio: null,
      };
    }
  }

  if (acct.stage === 'payout' && payoutRow) {
    const calc = calculateRound({
      cumulativeCost: cost,
      pfSlPts: payoutRow.pfSlPts,
      pfTpPts: payoutRow.pfTpPts,
      spread: payoutRow.spread,
      tickBufferEnabled: state.tickBufferEnabled,
    });
    return {
      plan,
      schedule,
      examRows,
      payoutRow,
      stageText: payoutRow.label || '出金冲目标',
      roundId: payoutRow.id,
      nextLotsText: calc.valid ? `${formatNum(calc.effectiveLots, 1)} NAS` : '—',
      nextLotsNum: calc.valid ? calc.effectiveLots : 0,
      nextCostIfWin: calc.valid ? calc.nextCumulativeCost : cost,
      dailyRatio: null,
    };
  }

  const dailyRatio = calculate3MnqDailyRatio({
    cumulativeCost: cost,
    balance: balance > 0 ? balance : payoutRow?.endBalance || Number(plan?.spec?.drawdown) || 0,
    spread: dailySpread,
    pfTpPts: 27,
    tickBufferEnabled: state.tickBufferEnabled,
  });

  const checks = Array.isArray(acct.dailyChecks) ? acct.dailyChecks : [];
  const checkedCount = checks.filter(Boolean).length;
  const totalDays = Math.max(1, Number(acct.dailyTotalDays) || checks.length || 5);

  return {
    plan,
    schedule,
    examRows,
    payoutRow,
    stageText: acct.stage === 'done' ? '已出金结案' : `刷日盈 ${checkedCount}/${totalDays}`,
    roundId: null,
    nextLotsText: acct.stage === 'done' ? '已完成' : dailyRatio.valid ? `${formatNum(dailyRatio.lots, 1)} NAS` : '—',
    nextLotsNum: dailyRatio.valid ? dailyRatio.lots : 0,
    nextCostIfWin: cost,
    dailyRatio,
    checkedCount,
    totalDays,
  };
}

function renderBoardTab() {
  renderBoardAddPlanSelect();
  el.boardAddPanel.classList.toggle('hidden', !state.boardAddOpen);

  // Filter pill counts & active state
  const counts = {
    all: state.accounts.length,
    exam: state.accounts.filter((a) => a.stage === 'exam').length,
    payout: state.accounts.filter((a) => a.stage === 'payout').length,
    daily: state.accounts.filter((a) => a.stage === 'daily').length,
    done: state.accounts.filter((a) => a.stage === 'done').length,
  };
  el.boardFilterPills.querySelectorAll('.board-filter-pill').forEach((btn) => {
    const f = btn.dataset.boardFilter;
    btn.classList.toggle('active', f === state.boardFilter);
    const baseLabel =
      f === 'all'
        ? '全部'
        : f === 'exam'
          ? '考试中'
          : f === 'payout'
            ? '出金冲目标'
            : f === 'daily'
              ? '刷日盈'
              : '已出金';
    btn.textContent = counts[f] > 0 ? `${baseLabel} ${counts[f]}` : baseLabel;
  });

  const filtered =
    state.boardFilter === 'all'
      ? state.accounts
      : state.accounts.filter((a) => a.stage === state.boardFilter);

  const isCompletelyEmpty = state.accounts.length === 0;
  el.boardEmpty.classList.toggle('hidden', !isCompletelyEmpty);

  if (isCompletelyEmpty) {
    el.boardList.innerHTML = '';
    return;
  }

  if (filtered.length === 0) {
    el.boardList.innerHTML =
      '<div class="empty-guide-card"><p class="empty-guide-desc" style="margin:0">当前筛选下暂无账号</p></div>';
    return;
  }

  el.boardList.innerHTML = filtered
    .map((acct) => {
      const info = getAccountStageComputation(acct);
      const planName = info.plan?.name || '自定义计划';
      const checks = Array.isArray(acct.dailyChecks)
        ? acct.dailyChecks
        : Array.from({ length: Math.max(1, Number(acct.dailyTotalDays) || 5) }, () => false);
      const checkedCount = checks.filter(Boolean).length;
      const showDailyGrid = acct.stage === 'daily' || acct.stage === 'done' || checkedCount > 0;

      const dailyGridHtml = showDailyGrid
        ? `
          <div class="acct-daily-box">
            <div class="acct-daily-head">
              <span class="acct-daily-title">日盈打卡（${checkedCount}/${checks.length} 天）</span>
              <span class="acct-daily-meta" data-acct-daily-meta="${escapeHtml(acct.id)}">${
                info.dailyRatio?.valid
                  ? `3 MNQ 爆仓 ${formatNum(info.dailyRatio.slPts, 2)} 点 · 约 +${formatMoney(info.dailyRatio.dailyCfdCost)}/天`
                  : '填入 PF 余额自动算 3 MNQ 爆仓点'
              }</span>
            </div>
            <div class="daily-check-grid" style="grid-template-columns: repeat(${Math.min(5, checks.length)}, minmax(0, 1fr))">
              ${checks
                .map(
                  (isDone, dayIdx) => `
                  <button
                    type="button"
                    class="daily-check-cell ${isDone ? 'checked' : ''}"
                    data-acct-check="${escapeHtml(acct.id)}"
                    data-day-idx="${dayIdx}"
                  >
                    <span class="daily-check-mark">${isDone ? '✓' : '○'}</span>
                    <span>D${dayIdx + 1}</span>
                  </button>
                `
                )
                .join('')}
            </div>
          </div>
        `
        : '';

      const advanceLabel =
        acct.stage === 'exam'
          ? Number(acct.examStep) + 1 < info.examRows.length
            ? '止盈 → 下一考试日'
            : '考过 → 出金冲目标'
          : acct.stage === 'payout'
            ? '达标 → 刷日盈'
            : acct.stage === 'daily'
              ? '标记已出金'
              : '恢复刷日盈';

      return `
        <article class="acct-card ${acct.stage === 'done' ? 'is-done' : ''}" data-acct-id="${escapeHtml(acct.id)}">
          <div class="acct-head">
            <div class="acct-title-group">
              <div class="acct-name-line">
                <span class="acct-name">${escapeHtml(acct.name)}</span>
                <span class="acct-stage-badge stage-${escapeHtml(acct.stage)}">${escapeHtml(info.stageText)}</span>
              </div>
              <div class="acct-plan-sub">${escapeHtml(planName)}</div>
            </div>
            ${
              acct.stage !== 'done'
                ? `<button type="button" class="acct-go-btn" data-acct-go="${escapeHtml(acct.id)}">去挂单 →</button>`
                : ''
            }
          </div>

          <div class="acct-metrics-row">
            <div class="acct-metric-box">
              <div class="acct-metric-label">累计成本</div>
              <div class="acct-metric-input-wrap">
                <span class="acct-metric-prefix">$</span>
                <input
                  class="acct-inline-num"
                  type="number"
                  step="0.01"
                  min="0"
                  value="${acct.cumulativeCost ?? 0}"
                  data-acct-field="cumulativeCost"
                  data-acct-edit-id="${escapeHtml(acct.id)}"
                  aria-label="${escapeHtml(acct.name)} 累计成本"
                />
              </div>
            </div>
            <div class="acct-metric-box">
              <div class="acct-metric-label">当前 PF 余额</div>
              <div class="acct-metric-input-wrap">
                <span class="acct-metric-prefix">$</span>
                <input
                  class="acct-inline-num"
                  type="number"
                  step="1"
                  min="0"
                  value="${acct.balance ?? 0}"
                  data-acct-field="balance"
                  data-acct-edit-id="${escapeHtml(acct.id)}"
                  aria-label="${escapeHtml(acct.name)} 当前 PF 余额"
                />
              </div>
            </div>
            <div class="acct-metric-box">
              <div class="acct-metric-label">${acct.stage === 'daily' ? '3 MNQ 配比' : '下一轮 CFD'}</div>
              <div class="acct-metric-val ${acct.stage === 'daily' ? 'text-emerald' : 'text-sky'}" data-acct-lots="${escapeHtml(acct.id)}">${escapeHtml(info.nextLotsText)}</div>
            </div>
          </div>

          ${dailyGridHtml}

          <div class="acct-footer">
            <div class="acct-footer-left">
              <select class="acct-stage-select" data-acct-stage-select="${escapeHtml(acct.id)}" aria-label="切换阶段">
                <option value="exam" ${acct.stage === 'exam' ? 'selected' : ''}>考试中</option>
                <option value="payout" ${acct.stage === 'payout' ? 'selected' : ''}>出金冲目标</option>
                <option value="daily" ${acct.stage === 'daily' ? 'selected' : ''}>刷日盈</option>
                <option value="done" ${acct.stage === 'done' ? 'selected' : ''}>已出金</option>
              </select>
              <button type="button" class="btn btn-sm" data-acct-advance="${escapeHtml(acct.id)}">
                ${escapeHtml(advanceLabel)}
              </button>
            </div>
            <div class="acct-footer-right">
              <button type="button" class="btn btn-ghost text-rose" data-acct-delete="${escapeHtml(acct.id)}">删除</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

// ==================== Navigation ====================

function switchTab(tabName) {
  state.activeTab = tabName;
  el.tabPlan.classList.toggle('active', tabName === 'plan');
  el.tabCalc.classList.toggle('active', tabName === 'calc');
  el.tabBoard.classList.toggle('active', tabName === 'board');
  el.tabPreview.classList.toggle('active', tabName === 'preview');
  el.navBtns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  if (tabName === 'plan') {
    syncCardInputValuesFromSpec(getActiveCardSpec());
    renderPlanTab();
  } else if (tabName === 'calc') {
    syncCalculatorFromActive(false);
    renderCalcTab();
  } else if (tabName === 'board') {
    renderBoardTab();
  } else {
    state.previewSource = state.activeSource;
    renderPreviewTab();
  }
}

el.navBtns.forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// ==================== Tab 1 Events: 对冲计划 ====================

el.planQuickLoader.addEventListener('change', (e) => {
  const val = e.target.value;
  state.activeSource = val;
  state.previewSource = val;
  state.cardEditing = { discount: false, activation: false, reset: false, payoutDd: false, spread: false };
  syncCardInputValuesFromSpec(getActiveCardSpec());
  persistPrefs();
  renderPlanTab();
});

el.btnClearSpec.addEventListener('click', () => {
  state.draftSpec = createBlankSpec();
  state.activeSource = '__draft__';
  state.previewSource = '__draft__';
  state.cardEditing = { discount: false, activation: false, reset: false, payoutDd: false, spread: false };
  saveDraftSpec(state.draftSpec);
  persistPrefs();
  syncCardInputValuesFromSpec(state.draftSpec);
  renderPlanTab();
  showToast('已清空对冲计划卡片');
});

function bindSpecTextField(inputEl, key) {
  inputEl.addEventListener('input', () => {
    updateActiveSpecField((s) => {
      s[key] = inputEl.value;
    });
  });
}

function bindSpecSelectField(selectEl, key) {
  selectEl.addEventListener('change', () => {
    updateActiveSpecField((s) => {
      s[key] = selectEl.value;
    });
  });
}

bindSpecTextField(el.specName, 'name');
bindSpecTextField(el.specBuyPrice, 'buyPrice');
bindSpecTextField(el.specDiscount, 'discountPct');
bindSpecTextField(el.specPackCount, 'packCount');
bindSpecTextField(el.specPackPromoVal, 'packPromoValue');
bindSpecTextField(el.specExamTarget, 'examTarget');

el.btnTogglePackPromo.addEventListener('click', () => {
  const next = !Boolean(getActiveCardSpec().packPromoEnabled);
  updateActiveSpecField((s) => {
    s.packPromoEnabled = next;
    if (!s.packPromoType) s.packPromoType = 'total';
  });
  if (next) {
    setTimeout(() => el.specPackPromoVal.focus(), 40);
  }
});

el.promoTypeBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const type = btn.dataset.promoType;
    updateActiveSpecField((s) => {
      s.packPromoType = type;
    });
    el.specPackPromoVal.focus();
  });
});
bindSpecTextField(el.specDrawdown, 'drawdown');
bindSpecTextField(el.specExamQty, 'examQty');
bindSpecSelectField(el.specExamContract, 'examContract');
bindSpecTextField(el.specPayoutTarget, 'payoutTarget');
bindSpecTextField(el.specPayoutQty, 'payoutQty');
bindSpecSelectField(el.specPayoutContract, 'payoutContract');
bindSpecTextField(el.specActivationFee, 'activationFee');
bindSpecTextField(el.specResetCount, 'resetCount');
bindSpecTextField(el.specResetFee, 'resetFee');
bindSpecTextField(el.specPayoutDd, 'payoutDrawdown');
bindSpecTextField(el.specExamSpread, 'examSpread');
bindSpecTextField(el.specDailySpread, 'dailySpread');

// Consistency switches
el.btnCons40.addEventListener('click', () => {
  updateActiveSpecField((s) => {
    s.consistency = 40;
  });
});

el.btnCons50.addEventListener('click', () => {
  updateActiveSpecField((s) => {
    s.consistency = 50;
  });
});

el.btnCons100.addEventListener('click', () => {
  updateActiveSpecField((s) => {
    s.consistency = 100;
  });
});

el.btnConsTrack.addEventListener('click', () => {
  updateActiveSpecField((s) => {
    s.consistency = Number(s.consistency) === 40 ? 50 : 40;
  });
});

// Progressive-disclosure pills
el.btnPillDiscount.addEventListener('click', () => {
  state.cardEditing.discount = true;
  renderPlanTab();
  el.specDiscount.focus();
});

el.specDiscount.addEventListener('blur', () => {
  if (!Number(el.specDiscount.value)) {
    state.cardEditing.discount = false;
    if (String(el.specDiscount.value).trim() !== '') {
      el.specDiscount.value = '';
      updateActiveSpecField((s) => {
        s.discountPct = '';
      });
    } else {
      renderPlanTab();
    }
  }
});

el.btnPillActivation.addEventListener('click', () => {
  state.cardEditing.activation = true;
  renderPlanTab();
  el.specActivationFee.focus();
});

el.specActivationFee.addEventListener('blur', () => {
  if (!Number(el.specActivationFee.value)) {
    state.cardEditing.activation = false;
    if (String(el.specActivationFee.value).trim() !== '') {
      el.specActivationFee.value = '';
      updateActiveSpecField((s) => {
        s.activationFee = '';
      });
    } else {
      renderPlanTab();
    }
  }
});

el.btnPillReset.addEventListener('click', () => {
  state.cardEditing.reset = true;
  renderPlanTab();
  el.specResetCount.focus();
});

function handleResetBlur() {
  setTimeout(() => {
    if (
      document.activeElement === el.specResetCount ||
      document.activeElement === el.specResetFee
    ) {
      return;
    }
    if (!Number(el.specResetCount.value) && !Number(el.specResetFee.value)) {
      state.cardEditing.reset = false;
      renderPlanTab();
    }
  }, 40);
}

el.specResetCount.addEventListener('blur', handleResetBlur);
el.specResetFee.addEventListener('blur', handleResetBlur);

el.btnPillPayoutDd.addEventListener('click', () => {
  state.cardEditing.payoutDd = true;
  renderPlanTab();
  el.specPayoutDd.focus();
});

el.specPayoutDd.addEventListener('blur', () => {
  if (!Number(el.specPayoutDd.value)) {
    state.cardEditing.payoutDd = false;
    if (String(el.specPayoutDd.value).trim() !== '') {
      el.specPayoutDd.value = '';
      updateActiveSpecField((s) => {
        s.payoutDrawdown = '';
      });
    } else {
      renderPlanTab();
    }
  }
});

el.btnPillSpread.addEventListener('click', () => {
  state.cardEditing.spread = true;
  renderPlanTab();
  el.specExamSpread.focus();
});

function handleSpreadBlur() {
  setTimeout(() => {
    if (
      document.activeElement === el.specExamSpread ||
      document.activeElement === el.specDailySpread
    ) {
      return;
    }
    state.cardEditing.spread = false;
    renderPlanTab();
  }, 40);
}

el.specExamSpread.addEventListener('blur', handleSpreadBlur);
el.specDailySpread.addEventListener('blur', handleSpreadBlur);

// Algorithm tier click: apply recommended PF exam & payout sizing immediately
el.specAlgoGrid.addEventListener('click', (e) => {
  const card = e.target.closest('.pf-algo-card[data-apply-tier]');
  if (!card) return;
  const examContract = card.dataset.examContract;
  const examQty = Number(card.dataset.examQty);
  const payoutContract = card.dataset.payoutContract;
  const payoutQty = Number(card.dataset.payoutQty);

  updateActiveSpecField((s) => {
    s.examContract = examContract;
    s.examQty = examQty;
    if (Number(s.payoutTarget) > 0) {
      s.payoutContract = payoutContract;
      s.payoutQty = payoutQty;
    }
  });
  syncCardInputValuesFromSpec(getActiveCardSpec());
  const titleEl = card.querySelector('.pf-algo-name');
  showToast(`已切换「${titleEl ? titleEl.textContent : '推荐手数'}」`);
});

// Inline stage table click: jump directly to Tab 2 计算模式 on that round or 日盈
el.specStageTable.addEventListener('click', (e) => {
  const dailyBtn = e.target.closest('[data-stage-jump-daily]');
  if (dailyBtn) {
    const bal = dailyBtn.dataset.stageJumpDaily;
    if (Number(bal) > 0) {
      state.liqBalance = String(bal);
      el.inputLiqBalance.value = state.liqBalance;
    }
    state.liqQty = 3;
    state.liqContract = 'MNQ';
    el.inputLiqQty.value = 3;
    el.selectLiqContract.value = 'MNQ';
    state.calcMode = 'daily';
    persistPrefs();
    switchTab('calc');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast('已带入 3 MNQ 日盈余额，直接算均价/爆仓点');
    return;
  }

  const roundBtn = e.target.closest('[data-stage-jump-round]');
  if (!roundBtn) return;
  state.calcPlanId = state.activeSource;
  state.selectedRoundId = roundBtn.dataset.stageJumpRound;
  state.calcMode = 'round';
  syncCalculatorFromActive(true);
  persistPrefs();
  switchTab('calc');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => el.inputEntryPrice.focus(), 160);
  showToast('已带入该阶段手数与点数，直接输入开仓价');
});

// Bottom dual action buttons
el.btnGoCalcMode.addEventListener('click', () => {
  const plan = resolvePlanForSource(state.activeSource);
  if (!plan) {
    showToast('请先填入买号价格、通过需要与最大回撤');
    if (!Number(el.specBuyPrice.value)) el.specBuyPrice.focus();
    else if (!Number(el.specExamTarget.value)) el.specExamTarget.focus();
    else el.specDrawdown.focus();
    return;
  }
  state.calcPlanId = state.activeSource;
  state.selectedRoundId = '';
  state.calcMode = 'round';
  syncCalculatorFromActive(true);
  persistPrefs();
  switchTab('calc');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => el.inputEntryPrice.focus(), 160);
});

el.btnSavePlan.addEventListener('click', () => {
  const spec = { ...createBlankSpec(), ...getActiveCardSpec() };
  if (!isSpecReady(spec)) {
    showToast('请先填入买号价格、通过需要与最大回撤');
    return;
  }
  const generated = generatePlanFromSpec({ ...spec, planId: `plan-${Date.now()}` });
  if (!spec.name || !spec.name.trim()) {
    const k = Math.round((Number(spec.examTarget) || 3000) / 60);
    const consLabel = Number(spec.consistency) >= 100 ? '无限制' : `${Number(spec.consistency) || 50}%`;
    generated.name = `自定义 ${k >= 10 ? `${k}K` : ''} (${consLabel})`.trim();
    generated.spec.name = generated.name;
  }
  state.plans.push(generated);
  savePlans(state.plans);
  state.activeSource = generated.id;
  state.previewSource = generated.id;
  syncCardInputValuesFromSpec(generated.spec);
  persistPrefs();
  renderPlanTab();
  showToast(`已保存常用计划「${generated.name}」，可在计算模式中选用`);
});

// ==================== Tab 2 Events: 计算模式（独立选计划） ====================

el.calcPlanSelect.addEventListener('change', (e) => {
  state.calcPlanId = e.target.value;
  state.selectedRoundId = '';
  state.isCustomOverride = false;
  syncCalculatorFromActive(true);
  persistPrefs();
  renderCalcTab();
});

function setTopstepCopyCount(count) {
  const nextCount = Number(count) === 3 ? 3 : 2;
  if (nextCount === state.topstepCopyCount) return;
  state.topstepCopyCount = nextCount;
  state.isCustomOverride = false;
  if (state.calcPlanId === 'preset-topstep-150k') {
    syncCalculatorFromActive(true);
  }
  persistPrefs();
  if (state.activeTab === 'calc') renderCalcTab();
  if (state.activeTab === 'preview') renderPreviewTab();
  if (state.activeTab === 'board') renderBoardTab();
}

el.calcTsCopySwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ts-copy]');
  if (!btn) return;
  setTopstepCopyCount(btn.dataset.tsCopy);
});

el.previewTsCopyBar.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ts-copy]');
  if (!btn) return;
  setTopstepCopyCount(btn.dataset.tsCopy);
});

el.calcModePills.addEventListener('click', (e) => {
  const roundBtn = e.target.closest('[data-calc-round]');
  if (roundBtn) {
    state.calcMode = 'round';
    state.selectedRoundId = roundBtn.dataset.calcRound;
    syncCalculatorFromActive(true);
    persistPrefs();
    renderCalcTab();
    return;
  }
  const modeBtn = e.target.closest('[data-calc-mode]');
  if (modeBtn) {
    state.calcMode = modeBtn.dataset.calcMode;
    persistPrefs();
    renderCalcTab();
  }
});

el.calcEmptyActions.addEventListener('click', (e) => {
  if (e.target.closest('[data-empty-go-plan]')) {
    switchTab('plan');
    setTimeout(() => el.specBuyPrice.focus(), 120);
    return;
  }
  const loadBtn = e.target.closest('[data-empty-load-plan]');
  if (loadBtn) {
    const planId = loadBtn.dataset.emptyLoadPlan;
    if (getPlanById(planId)) {
      state.calcPlanId = planId;
      state.selectedRoundId = '';
      state.calcMode = 'round';
      syncCalculatorFromActive(true);
      persistPrefs();
      renderCalcTab();
      showToast(`已选用「${getPlanById(planId).name}」`);
    }
  }
});

el.calcResetOverride.addEventListener('click', () => {
  syncCalculatorFromActive(true);
  renderCalcTab();
  showToast('已恢复该轮次默认参数');
});

el.btnDirLong.addEventListener('click', () => {
  state.direction = 'long';
  persistPrefs();
  renderOrderOutputs();
});

el.btnDirShort.addEventListener('click', () => {
  state.direction = 'short';
  persistPrefs();
  renderOrderOutputs();
});

el.inputEntryPrice.addEventListener('input', (e) => {
  state.entryPrice = e.target.value;
  persistPrefs();
  renderOrderOutputs();
});

el.inputEntryPrice.addEventListener('focus', (e) => {
  e.target.select();
});

el.btnClearEntry.addEventListener('click', () => {
  state.entryPrice = '';
  el.inputEntryPrice.value = '';
  el.inputEntryPrice.focus();
  persistPrefs();
  renderOrderOutputs();
});

el.cardCopyLots.addEventListener('click', () => {
  if (!lastCalcResult?.valid) return showToast('参数无效');
  copyText(formatNum(lastCalcResult.effectiveLots, 1), 'CFD 手数');
});

el.cardCopyTp.addEventListener('click', () => {
  if (!lastOrderResult?.valid) return showToast('请先输入 CFD 开仓价');
  copyText(formatNum(lastOrderResult.tpPrice, 2), 'CFD 止盈价 TP');
});

el.cardCopySl.addEventListener('click', () => {
  if (!lastOrderResult?.valid) return showToast('请先输入 CFD 开仓价');
  copyText(formatNum(lastOrderResult.slPrice, 2), 'CFD 止损价 SL');
});

function handleTickBufferChange(checked) {
  state.tickBufferEnabled = checked;
  persistPrefs();
  if (!state.isCustomOverride) {
    syncCalculatorFromActive(true);
  }
  if (state.activeTab === 'plan') renderPlanTab();
  if (state.activeTab === 'calc') renderCalcTab();
  if (state.activeTab === 'preview') renderPreviewTab();
}

el.toggleTickBuffer.addEventListener('change', (e) => handleTickBufferChange(e.target.checked));
el.toggleTickBufferPlans.addEventListener('change', (e) => handleTickBufferChange(e.target.checked));

function bindParamInput(inputEl, key) {
  inputEl.addEventListener('input', () => {
    const val = parseFloat(inputEl.value);
    state.calcParams[key] = Number.isFinite(val) ? val : 0;
    state.isCustomOverride = true;
    el.calcResetOverride.classList.remove('hidden');
    renderOrderOutputs();
  });
}

bindParamInput(el.inputCost, 'cumulativeCost');
bindParamInput(el.inputSl, 'pfSlPts');
bindParamInput(el.inputTp, 'pfTpPts');
bindParamInput(el.inputSpread, 'spread');

el.btnToggleCalcParams.addEventListener('click', () => {
  state.calcParamsOpen = !state.calcParamsOpen;
  renderOrderOutputs();
});

// ==================== Tab 2 Events: 日盈子视图 ====================

el.btnAvgDirLong.addEventListener('click', () => {
  state.direction = 'long';
  persistPrefs();
  renderAverageOutputs();
});

el.btnAvgDirShort.addEventListener('click', () => {
  state.direction = 'short';
  persistPrefs();
  renderAverageOutputs();
});

el.cardCopyAvgPrice.addEventListener('click', () => {
  if (!lastAvgResult?.valid) return showToast('请先填入手数与开仓价');
  copyText(formatNum(lastAvgResult.avgPrice, 2), '当前成本均价');
});

el.cardCopyAvgLots.addEventListener('click', () => {
  if (!lastAvgResult?.valid) return showToast('暂无手数');
  copyText(formatLotsClean(lastAvgResult.totalLots), '总手数');
});

el.avgLegList.addEventListener('input', (e) => {
  const field = e.target.dataset.legField;
  const rowEl = e.target.closest('.leg-row[data-leg-index]');
  if (!field || !rowEl) return;
  const idx = Number(rowEl.dataset.legIndex);
  if (!state.legs[idx]) return;
  state.legs[idx][field] = e.target.value;
  saveLegs(state.legs);
  renderAverageOutputs();
});

el.avgLegList.addEventListener('focusin', (e) => {
  if (e.target.matches('input[data-leg-field]')) {
    e.target.select();
  }
});

el.avgLegList.addEventListener('click', (e) => {
  const delBtn = e.target.closest('[data-del-leg]');
  if (!delBtn || state.legs.length <= 1) return;
  const idx = Number(delBtn.dataset.delLeg);
  state.legs.splice(idx, 1);
  saveLegs(state.legs);
  renderAverageLegsDOM();
});

el.btnAddLeg.addEventListener('click', () => {
  state.legs.push({
    id: `leg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    lots: '',
    price: '',
  });
  saveLegs(state.legs);
  renderAverageLegsDOM();
  const lotsInputs = el.avgLegList.querySelectorAll('input[data-leg-field="lots"]');
  const lastInput = lotsInputs[lotsInputs.length - 1];
  if (lastInput) lastInput.focus();
});

el.btnClearLegs.addEventListener('click', () => {
  state.legs = createDefaultLegs();
  saveLegs(state.legs);
  renderAverageLegsDOM();
  showToast('已清空');
});

el.inputLiqBalance.addEventListener('input', (e) => {
  state.liqBalance = e.target.value;
  persistPrefs();
  renderLiquidationPoints();
});

el.inputLiqBalance.addEventListener('focus', (e) => {
  e.target.select();
});

el.inputLiqQty.addEventListener('input', (e) => {
  state.liqQty = e.target.value;
  persistPrefs();
  renderLiquidationPoints();
});

el.selectLiqContract.addEventListener('change', (e) => {
  state.liqContract = e.target.value;
  persistPrefs();
  renderLiquidationPoints();
});

el.cardCopyLiqPts.addEventListener('click', () => {
  if (!lastLiqResult) return showToast('请先输入 PF 余额');
  copyText(formatNum(lastLiqResult.liqPts, 2), '爆仓点数');
});

el.btnToggleLiqFee.addEventListener('click', () => {
  state.liqIncludeFee = !state.liqIncludeFee;
  if (!state.liqIncludeFee) state.feeAddingOpen = false;
  persistPrefs();
  renderLiquidationPoints();
});

el.inputFeePerSide.addEventListener('input', (e) => {
  state.liqFeePerSide = e.target.value;
  persistPrefs();
  renderLiquidationPoints();
});

el.inputFeePerSide.addEventListener('focus', (e) => {
  e.target.select();
});

el.btnFeeSide2.addEventListener('click', () => {
  state.liqFeeSides = 2;
  persistPrefs();
  renderLiquidationPoints();
});

el.btnFeeSide1.addEventListener('click', () => {
  state.liqFeeSides = 1;
  persistPrefs();
  renderLiquidationPoints();
});

el.feePresetsRow.addEventListener('click', (e) => {
  const delEl = e.target.closest('[data-del-fee-preset]');
  if (delEl) {
    e.stopPropagation();
    const id = delEl.dataset.delFeePreset;
    state.feePresets = state.feePresets.filter((p) => p.id !== id);
    saveFeePresets(state.feePresets);
    renderLiquidationPoints();
    showToast('已删除手续费预设');
    return;
  }

  if (e.target.closest('#btn-open-add-fee')) {
    state.feeAddingOpen = !state.feeAddingOpen;
    el.feeAddRow.classList.toggle('hidden', !state.feeAddingOpen);
    if (state.feeAddingOpen) {
      el.inputNewFeeName.value = '';
      el.inputNewFeeName.focus();
    }
    return;
  }

  const chip = e.target.closest('[data-fee-preset]');
  if (!chip) return;
  const preset = state.feePresets.find((p) => p.id === chip.dataset.feePreset);
  if (!preset) return;
  state.liqFeePerSide = preset.feePerSide;
  el.inputFeePerSide.value = preset.feePerSide;
  if (preset.contract && CONTRACT_SPECS[preset.contract]) {
    state.liqContract = preset.contract;
    el.selectLiqContract.value = preset.contract;
  }
  persistPrefs();
  renderLiquidationPoints();
  showToast(`已选用 ${preset.name}（单边 $${formatNum(Number(preset.feePerSide), 2)}）`);
});

el.btnSaveFeePreset.addEventListener('click', () => {
  const name = el.inputNewFeeName.value.trim();
  const fee = parseFloat(state.liqFeePerSide);
  if (!name) {
    showToast('请输入预设名称');
    el.inputNewFeeName.focus();
    return;
  }
  if (!Number.isFinite(fee) || fee < 0) {
    showToast('请先输入有效的单边手续费');
    return;
  }
  state.feePresets.push({
    id: `fee-${Date.now()}`,
    name,
    contract: state.liqContract,
    feePerSide: round2(fee),
    isBuiltin: false,
  });
  saveFeePresets(state.feePresets);
  state.feeAddingOpen = false;
  el.inputNewFeeName.value = '';
  renderLiquidationPoints();
  showToast(`已保存预设「${name}」`);
});

el.btnCancelFeePreset.addEventListener('click', () => {
  state.feeAddingOpen = false;
  el.feeAddRow.classList.add('hidden');
});

// ==================== Tab 3 Events: 计划预览 ====================

el.planTabsBar.addEventListener('click', (e) => {
  const pill = e.target.closest('.plan-pill[data-preview-source]');
  if (!pill) return;
  state.previewSource = pill.dataset.previewSource;
  if (state.previewSource === '__draft__') {
    state.editorOpen = false;
  }
  renderPreviewTab();
});

el.btnPreviewGoPlan.addEventListener('click', () => {
  switchTab('plan');
  setTimeout(() => el.specBuyPrice.focus(), 120);
});

el.btnEditInCard.addEventListener('click', () => {
  state.activeSource = state.previewSource;
  state.cardEditing = { discount: false, activation: false, reset: false, payoutDd: false, spread: false };
  persistPrefs();
  switchTab('plan');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

el.btnDuplicatePlan.addEventListener('click', () => {
  const current = getPlanById(state.previewSource);
  if (!current) return;
  const uid = `plan-${Date.now()}`;
  const clone = JSON.parse(JSON.stringify(current));
  clone.id = uid;
  clone.name = `${current.name} (副本)`;
  clone.isBuiltin = false;
  if (clone.spec) clone.spec.name = clone.name;
  clone.rounds = clone.rounds.map((r, i) => ({ ...r, id: `${uid}-r${i + 1}` }));
  state.plans.push(clone);
  state.previewSource = clone.id;
  state.activeSource = clone.id;
  state.editorOpen = true;
  savePlans(state.plans);
  persistPrefs();
  renderPreviewTab();
  showToast('已复制计划');
});

el.btnToggleEditor.addEventListener('click', () => {
  state.editorOpen = !state.editorOpen;
  renderPreviewTab();
});

el.btnCloseEditor.addEventListener('click', () => {
  state.editorOpen = false;
  renderPreviewTab();
});

el.btnDeletePlan.addEventListener('click', () => {
  if (state.plans.length <= 1) return;
  const current = getPlanById(state.previewSource);
  if (!current) return;
  if (!confirm(`确定删除计划「${current.name}」吗？`)) return;
  state.plans = state.plans.filter((p) => p.id !== current.id);
  state.previewSource = state.plans[0].id;
  if (state.activeSource === current.id) {
    state.activeSource = '__draft__';
  }
  if (state.calcPlanId === current.id) {
    state.calcPlanId = state.plans[0].id;
    state.selectedRoundId = '';
  }
  savePlans(state.plans);
  persistPrefs();
  renderPreviewTab();
  showToast('已删除计划');
});

el.btnResetBuiltins.addEventListener('click', () => {
  if (!confirm('将恢复 Topstep 150K 和 BoxcarFlex 50K 的默认参数（不影响自定义计划），继续吗？')) {
    return;
  }
  const builtins = createBuiltinPlans();
  const customOnly = state.plans.filter((p) => !builtins.some((b) => b.id === p.id));
  state.plans = [...builtins, ...customOnly];
  savePlans(state.plans);
  syncCalculatorFromActive(true);
  renderPreviewTab();
  showToast('已恢复内置基准');
});

// Jump from schedule row -> Tab 2 计算模式（不影响 Tab 1 对冲计划）
el.scheduleList.addEventListener('click', (e) => {
  const rowEl = e.target.closest('.schedule-row[data-jump-source]');
  if (!rowEl) return;
  const sourceId = rowEl.dataset.jumpSource;
  const roundId = rowEl.dataset.jumpRound;
  const plan = resolvePlanForSource(sourceId);
  const schedule = plan
    ? calculatePlanSchedule(plan, { tickBufferEnabled: state.tickBufferEnabled })
    : null;
  const matched = schedule?.rows?.find((r) => r.id === roundId);

  if (matched && matched.stage === 'daily') {
    if (matched.startBalance > 0) {
      state.liqBalance = String(matched.startBalance);
      el.inputLiqBalance.value = state.liqBalance;
    }
    state.liqQty = matched.qty;
    state.liqContract = matched.contract;
    el.inputLiqQty.value = state.liqQty;
    el.selectLiqContract.value = state.liqContract;
    state.calcPlanId = sourceId;
    state.calcMode = 'daily';
    persistPrefs();
    switchTab('calc');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast(`已带入 ${matched.label} 余额与合约`);
    return;
  }

  state.calcPlanId = sourceId;
  state.selectedRoundId = roundId;
  state.calcMode = 'round';
  syncCalculatorFromActive(true);
  persistPrefs();
  switchTab('calc');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => el.inputEntryPrice.focus(), 160);
  showToast('已填入该轮参数，直接输入开仓价');
});

// Advanced Plan Editor field bindings
function bindPlanEditorField(inputEl, key, isNumeric = false) {
  inputEl.addEventListener('input', () => {
    const plan = getPlanById(state.previewSource);
    if (!plan) return;
    plan[key] = isNumeric ? parseFloat(inputEl.value) || 0 : inputEl.value;
    if (plan.spec) {
      const pack = Math.max(1, Number(plan.packCount) || 1);
      if (key === 'name') plan.spec.name = plan.name;
      if (key === 'buyPrice' || key === 'packCount') {
        plan.spec.buyPrice = round2((Number(plan.buyPrice) || 0) / pack);
        plan.spec.packCount = plan.packCount;
      }
      if (key === 'discountPct') plan.spec.discountPct = plan.discountPct;
      if (key === 'activationFee') plan.spec.activationFee = plan.activationFee;
      if (key === 'resetCount') plan.spec.resetCount = plan.resetCount;
      if (key === 'resetFee') plan.spec.resetFee = plan.resetFee;
    }
    savePlans(state.plans);
    renderPreviewTab(true);
  });
}

bindPlanEditorField(el.editPlanName, 'name', false);
bindPlanEditorField(el.editPlanTag, 'tag', false);
bindPlanEditorField(el.editBuyPrice, 'buyPrice', true);
bindPlanEditorField(el.editDiscount, 'discountPct', true);
bindPlanEditorField(el.editPackCount, 'packCount', true);
bindPlanEditorField(el.editActivationFee, 'activationFee', true);
bindPlanEditorField(el.editResetCount, 'resetCount', true);
bindPlanEditorField(el.editResetFee, 'resetFee', true);

el.roundEditorList.addEventListener('input', (e) => {
  const item = e.target.closest('.round-editor-item');
  const field = e.target.dataset.rfield;
  if (!item || !field) return;
  const idx = Number(item.dataset.roundIndex);
  const plan = getPlanById(state.previewSource);
  if (!plan || !plan.rounds[idx]) return;

  const round = plan.rounds[idx];
  if (field === 'label' || field === 'contract') {
    round[field] = e.target.value;
  } else if (field === 'stage') {
    round.stage = e.target.value;
    round.spread = STAGE_META[round.stage]?.defaultSpread ?? 1.5;
    round.autoBalanceSl = round.stage === 'daily';
    if (round.stage === 'daily' && round.dailyNetProfit === undefined) {
      round.dailyNetProfit = 159;
    }
    savePlans(state.plans);
    renderPreviewTab(false);
    return;
  } else if (field === 'autoBalanceSl') {
    round.autoBalanceSl = e.target.checked;
    savePlans(state.plans);
    renderPreviewTab(false);
    return;
  } else {
    round[field] = e.target.value === '' ? '' : parseFloat(e.target.value);
  }
  savePlans(state.plans);
  renderPreviewTab(true);
});

el.roundEditorList.addEventListener('click', (e) => {
  const plan = getPlanById(state.previewSource);
  if (!plan) return;

  const removeBtn = e.target.closest('[data-remove-round]');
  if (removeBtn) {
    const idx = Number(removeBtn.dataset.removeRound);
    plan.rounds.splice(idx, 1);
    savePlans(state.plans);
    renderPreviewTab(false);
    return;
  }

  const moveBtn = e.target.closest('[data-move-round]');
  if (moveBtn) {
    const idx = Number(moveBtn.dataset.moveRound);
    const dir = Number(moveBtn.dataset.dir);
    const target = idx + dir;
    if (target < 0 || target >= plan.rounds.length) return;
    const [moved] = plan.rounds.splice(idx, 1);
    plan.rounds.splice(target, 0, moved);
    savePlans(state.plans);
    renderPreviewTab(false);
  }
});

el.addRoundBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const plan = getPlanById(state.previewSource);
    if (!plan) return;
    const stage = btn.dataset.addStage;
    const count = plan.rounds.filter((r) => r.stage === stage).length + 1;
    const uid = `r-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    if (stage === 'exam') {
      plan.rounds.push({
        id: uid,
        label: `考试 Day ${count}`,
        stage: 'exam',
        contract: 'NQ',
        qty: 1,
        pfSlPts: 100,
        pfTpPts: 75.25,
        spread: 1.5,
        autoBalanceSl: false,
      });
    } else if (stage === 'payout') {
      plan.rounds.push({
        id: uid,
        label: `出金目标 ${count}`,
        stage: 'payout',
        contract: 'NQ',
        qty: 2,
        pfSlPts: 50,
        pfTpPts: 85.5,
        spread: 1.5,
        autoBalanceSl: false,
        targetBalanceAfter: 3400,
      });
    } else {
      plan.rounds.push({
        id: uid,
        label: `日盈 Day ${count}`,
        stage: 'daily',
        contract: 'MNQ',
        qty: 3,
        pfSlPts: 566.67,
        pfTpPts: 27,
        spread: 1.0,
        autoBalanceSl: true,
        dailyNetProfit: 159,
      });
    }
    savePlans(state.plans);
    renderPreviewTab(false);
  });
});

// ==================== Tab 3 Events: 进度看板 ====================

el.boardFilterPills.addEventListener('click', (e) => {
  const pill = e.target.closest('.board-filter-pill[data-board-filter]');
  if (!pill) return;
  state.boardFilter = pill.dataset.boardFilter;
  renderBoardTab();
});

function openBoardAddPanel() {
  state.boardAddOpen = true;
  renderBoardTab();
  el.boardAddName.focus();
}

el.btnOpenBoardAdd.addEventListener('click', () => {
  state.boardAddOpen = !state.boardAddOpen;
  renderBoardTab();
  if (state.boardAddOpen) el.boardAddName.focus();
});

el.btnBoardEmptyAdd.addEventListener('click', openBoardAddPanel);

el.btnBoardCancel.addEventListener('click', () => {
  state.boardAddOpen = false;
  renderBoardTab();
});

el.btnBoardCreate.addEventListener('click', () => {
  const planId = el.boardAddPlan.value || state.plans[0]?.id;
  const plan = getPlanById(planId) || state.plans[0];
  if (!plan) return showToast('请先在「对冲计划」保存一个计划');

  const rawName = el.boardAddName.value.trim() || plan.name;
  const count = Math.max(1, Math.min(20, Math.round(Number(el.boardAddCount.value) || 1)));
  const stage = el.boardAddStage.value || 'exam';
  const dailyTotalDays = Math.max(1, Math.min(15, Math.round(Number(el.boardAddDailyDays.value) || 5)));

  const schedule = calculatePlanSchedule(plan, { tickBufferEnabled: state.tickBufferEnabled });
  const payoutRow = schedule.rows.find((r) => r.stage === 'payout');

  let initCost = schedule.netBuyCost;
  let initBalance = 0;
  if (stage === 'payout') {
    initCost = schedule.amortizedFundedStartCost;
    initBalance = 0;
  } else if (stage === 'daily') {
    initCost = payoutRow ? payoutRow.nextCumulativeCost : schedule.amortizedFundedStartCost;
    initBalance = payoutRow && payoutRow.endBalance > 0 ? payoutRow.endBalance : Number(plan.spec?.drawdown) || 3400;
  }

  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const label = count > 1 ? `${rawName} #${i + 1}` : rawName;
    state.accounts.unshift({
      id: `acct-${now}-${i}`,
      name: label,
      planId: plan.id,
      stage,
      examStep: 0,
      cumulativeCost: round2(initCost),
      balance: round2(initBalance),
      dailyTotalDays,
      dailyChecks: Array.from({ length: dailyTotalDays }, () => false),
      createdAt: now + i,
    });
  }

  saveAccounts(state.accounts);
  state.boardAddOpen = false;
  state.boardFilter = 'all';
  el.boardAddName.value = '';
  el.boardAddCount.value = 1;
  renderBoardTab();
  showToast(count > 1 ? `已批量添加 ${count} 个追踪账号` : `已添加「${rawName}」`);
});

// Inline edit for cumulativeCost / balance without destroying input focus
el.boardList.addEventListener('input', (e) => {
  const field = e.target.dataset.acctField;
  const acctId = e.target.dataset.acctEditId;
  if (!field || !acctId) return;
  const acct = state.accounts.find((a) => a.id === acctId);
  if (!acct) return;
  const val = parseFloat(e.target.value);
  acct[field] = Number.isFinite(val) && val >= 0 ? round2(val) : 0;
  saveAccounts(state.accounts);

  const info = getAccountStageComputation(acct);
  const lotsEl = el.boardList.querySelector(`[data-acct-lots="${CSS.escape(acct.id)}"]`);
  if (lotsEl) lotsEl.textContent = info.nextLotsText;
  const metaEl = el.boardList.querySelector(`[data-acct-daily-meta="${CSS.escape(acct.id)}"]`);
  if (metaEl) {
    metaEl.textContent = info.dailyRatio?.valid
      ? `3 MNQ 爆仓 ${formatNum(info.dailyRatio.slPts, 2)} 点 · 约 +${formatMoney(info.dailyRatio.dailyCfdCost)}/天`
      : '填入 PF 余额自动算 3 MNQ 爆仓点';
  }
});

// Stage dropdown change
el.boardList.addEventListener('change', (e) => {
  const sel = e.target.closest('[data-acct-stage-select]');
  if (!sel) return;
  const acct = state.accounts.find((a) => a.id === sel.dataset.acctStageSelect);
  if (!acct) return;
  acct.stage = sel.value;
  if (acct.stage === 'daily' && (!Number(acct.balance) || Number(acct.balance) <= 0)) {
    const info = getAccountStageComputation(acct);
    if (info.payoutRow?.endBalance > 0) acct.balance = info.payoutRow.endBalance;
  }
  saveAccounts(state.accounts);
  renderBoardTab();
});

// Click delegation: daily check-in, advance stage, go to Tab 2, delete
el.boardList.addEventListener('click', (e) => {
  // 1. Daily check-in cell
  const checkBtn = e.target.closest('[data-acct-check]');
  if (checkBtn) {
    const acct = state.accounts.find((a) => a.id === checkBtn.dataset.acctCheck);
    if (!acct) return;
    const idx = Number(checkBtn.dataset.dayIdx);
    if (!Array.isArray(acct.dailyChecks)) {
      acct.dailyChecks = Array.from({ length: Math.max(1, Number(acct.dailyTotalDays) || 5) }, () => false);
    }
    const nextChecked = !acct.dailyChecks[idx];
    const infoBefore = getAccountStageComputation(acct);
    acct.dailyChecks[idx] = nextChecked;

    if (acct.stage === 'daily') {
      const deltaBal = nextChecked ? 159 : -159;
      acct.balance = round2(Math.max(0, (Number(acct.balance) || 0) + deltaBal));
      if (infoBefore.dailyRatio?.valid && infoBefore.dailyRatio.dailyCfdCost > 0) {
        const deltaCost = nextChecked ? infoBefore.dailyRatio.dailyCfdCost : -infoBefore.dailyRatio.dailyCfdCost;
        acct.cumulativeCost = round2(Math.max(0, (Number(acct.cumulativeCost) || 0) + deltaCost));
      }
    }
    saveAccounts(state.accounts);
    renderBoardTab();
    showToast(nextChecked ? `D${idx + 1} 日盈已打卡（余额与成本已同步，可直接微调）` : `已取消 D${idx + 1} 打卡`);
    return;
  }

  // 2. Advance stage
  const advBtn = e.target.closest('[data-acct-advance]');
  if (advBtn) {
    const acct = state.accounts.find((a) => a.id === advBtn.dataset.acctAdvance);
    if (!acct) return;
    const info = getAccountStageComputation(acct);

    if (acct.stage === 'exam') {
      if (Number(acct.examStep) + 1 < info.examRows.length) {
        acct.examStep = Number(acct.examStep) + 1;
        acct.cumulativeCost = round2(info.nextCostIfWin);
        showToast(`已推进至考试 Day ${acct.examStep + 1}`);
      } else {
        acct.stage = 'payout';
        if (info.schedule) {
          const pack = Math.max(1, info.schedule.packCount);
          const singlePass = round2(info.nextCostIfWin / pack);
          const withAct = round2(singlePass + (info.schedule.activationFee || 0));
          acct.cumulativeCost =
            info.schedule.resetCount > 0 && info.schedule.resetFee > 0
              ? round2((withAct + info.schedule.resetCount * info.schedule.resetFee) / (1 + info.schedule.resetCount))
              : withAct;
        }
        showToast('恭喜考过！已进入出金冲目标阶段');
      }
    } else if (acct.stage === 'payout') {
      acct.stage = 'daily';
      acct.cumulativeCost = round2(info.nextCostIfWin);
      if (info.payoutRow?.endBalance > 0) {
        acct.balance = info.payoutRow.endBalance;
      }
      showToast('出金目标达标！已进入刷日盈阶段');
    } else if (acct.stage === 'daily') {
      acct.stage = 'done';
      showToast(`「${acct.name}」已标记为已出金 🎉`);
    } else {
      acct.stage = 'daily';
      showToast(`已恢复「${acct.name}」为刷日盈`);
    }

    saveAccounts(state.accounts);
    renderBoardTab();
    return;
  }

  // 3. Jump to Tab 2 计算模式
  const goBtn = e.target.closest('[data-acct-go]');
  if (goBtn) {
    const acct = state.accounts.find((a) => a.id === goBtn.dataset.acctGo);
    if (!acct) return;
    const info = getAccountStageComputation(acct);

    if (acct.stage === 'daily') {
      if (Number(acct.balance) > 0) {
        state.liqBalance = String(acct.balance);
        el.inputLiqBalance.value = state.liqBalance;
      }
      state.liqQty = 3;
      state.liqContract = 'MNQ';
      el.inputLiqQty.value = 3;
      el.selectLiqContract.value = 'MNQ';
      state.calcPlanId = acct.planId;
      state.calcMode = 'daily';
      persistPrefs();
      switchTab('calc');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast(`已带入「${acct.name}」余额进日盈计算`);
      return;
    }

    state.calcPlanId = acct.planId;
    if (info.roundId) state.selectedRoundId = info.roundId;
    state.calcMode = 'round';
    syncCalculatorFromActive(true);
    if (Math.abs((Number(acct.cumulativeCost) || 0) - state.calcParams.cumulativeCost) > 0.01) {
      state.calcParams.cumulativeCost = round2(Number(acct.cumulativeCost) || 0);
      state.isCustomOverride = true;
      syncParamInputs();
    }
    persistPrefs();
    switchTab('calc');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => el.inputEntryPrice.focus(), 160);
    showToast(`已带入「${acct.name}」当前成本与轮次`);
    return;
  }

  // 4. Delete account
  const delBtn = e.target.closest('[data-acct-delete]');
  if (delBtn) {
    const acct = state.accounts.find((a) => a.id === delBtn.dataset.acctDelete);
    if (!acct) return;
    if (!confirm(`确定删除追踪账号「${acct.name}」吗？`)) return;
    state.accounts = state.accounts.filter((a) => a.id !== acct.id);
    saveAccounts(state.accounts);
    renderBoardTab();
    showToast('已删除账号');
  }
});

// ==================== Init ====================

el.inputEntryPrice.value = state.entryPrice;
el.inputLiqBalance.value = state.liqBalance;
el.inputLiqQty.value = state.liqQty;
el.selectLiqContract.value = state.liqContract;
el.inputFeePerSide.value = state.liqFeePerSide;
el.toggleTickBuffer.checked = state.tickBufferEnabled;
el.toggleTickBufferPlans.checked = state.tickBufferEnabled;

syncCardInputValuesFromSpec(getActiveCardSpec());
syncCalculatorFromActive(true);
renderPlanTab();
renderAverageLegsDOM();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // ignore SW registration failure in non-HTTPS contexts
    });
  });
}
