/**
 * useBotStore — LaxPrime bot engine + persistence
 *
 * Settings (stake, strategies, markets, etc.) are persisted to localStorage via
 * Zustand's `persist` middleware.  The bot engine (runScan) registers a single
 * `onTick` listener at module level so execution continues even when the user
 * navigates to another page within the same SPA session.
 *
 * On hard-reload, `isRunning` starts as `false` (safe) but all settings are
 * restored automatically from localStorage.
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { useScannerStore, getScannerInstance } from './useScannerStore';
import { useDerivStore } from './useDerivStore';
import { getActivePageId } from './usePageSettings';
import { tradeWS } from '../lib/deriv/trade-ws';
import { feedRsiSignal, RsiSignalConfig, MaType, resetRsiSignalState, consumeRsiSignal } from '../lib/indicators/rsi-signal';

// ───────────────────────────────────────────────────────────────────────────
// TYPES (exported so page.tsx can import them)
// ───────────────────────────────────────────────────────────────────────────

export interface PatternTrigger {
  token: string;    // E | O | V | U | M | D | SE | SO | R | F | HE | LE | HO | LO
  barrier?: number; // Only for V (Over) and U (Under)
}

export interface PatternBox {
  triggers: PatternTrigger[];
}

export interface Condition {
  id: string;
  type: 'EVEN_PCT' | 'ODD_PCT' | 'LAST_DIGITS' | 'GREEN_BAR' | 'DIGIT_PATTERN' | 'FALL_PCT' | 'RISE_PCT' | 'OVER_PCT' | 'UNDER_PCT' | 'DIGIT_APPEARS' | 'RSI_SIGNAL';
  comparator: string;
  value: number;
  lastN: number;
  digitValue: string;
  barComparator: string;
  barValue: number;
  join: 'AND' | 'OR';
  period: number;
  pattern: string[];
  patternRetrigger: string;
  digitBarrier?: number;
  targetDigits?: number[];
  topCount?: number;            // For TOP/LOWEST () DIGITS ARE: number of ranked digits (1..9)
  rankType?: 'TOP' | 'LOWEST';  // For TOP/LOWEST () DIGITS ARE: 'TOP' (most frequent) or 'LOWEST' (least frequent), defaults to 'TOP'
  allAboveMinPct?: boolean;     // For TOP/LOWEST () DIGITS ARE: whether each digit must pass the % threshold
  pctCompare?: 'ABOVE' | 'BELOW'; // For TOP/LOWEST () DIGITS ARE: 'ABOVE' (>= %) or 'BELOW' (<= %), defaults to 'ABOVE' for TOP, 'BELOW' for LOWEST
  patternBoxes?: PatternBox[];         // Multi-Entry Sequence (OR across boxes, AND within)
  patternBoxMode?: 'OR' | 'THEN' | 'THENALL'; // How boxes relate: OR=any fires, THEN=Box1→lock→Box2, THENALL=Box1→all markets Box2
  thenTimeout?: number;               // THEN/THENALL: ticks to wait for Box2 before resetting (default 20)
  thenTimeouts?: number[];            // THEN/THENALL: per-box timeouts (index 1 = Box2, index 2 = Box3, index 3 = Box4)
  thenMaxTrades?: number;             // THENALL: max trades Box2 fires per round (default 3)
  useCustomContracts?: boolean;        // DIGIT_PATTERN only: override trade contracts per loss step
  customContracts?: { type: string; barrier: number }[]; // Trade contract per loss step

  // RSI_SIGNAL parameters (TradingView "RSI Signal [trade_lexx]")
  rsiTicksPerCandle?: number;   // default 5
  rsiLength?: number;           // default 14
  rsiSignalAction?: 'AUTO' | 'BUY' | 'SELL'; // default 'AUTO'
  rsiSignalHoldTicks?: number;  // default 10 (ticks to keep signal armed for collaborating conditions like F-F)
  rsiMaMode?: boolean;          // default true
  rsiMaType?: 'SMA' | 'EMA' | 'WMA' | 'HMA' | 'KAMA' | 'VWMA' | 'ALMA' | 'TEMA' | 'ZLEMA' | 'LSMA';
  rsiMaLength?: number;         // default 14
  rsiBbMode?: boolean;          // default true
  rsiBbType?: 'SMA' | 'EMA' | 'WMA' | 'HMA' | 'VWMA' | 'ALMA' | 'TEMA' | 'ZLEMA' | 'LSMA';
  rsiBbLength?: number;         // default 14
  rsiBbMult?: number;           // default 2.0
  rsiDivergenceMode?: boolean;  // default true
  rsiFilterEnabled?: boolean;   // default true
  rsiOversoldLow?: number;      // default 20
  rsiOversoldHigh?: number;     // default 40
  rsiOverboughtLow?: number;    // default 60
  rsiOverboughtHigh?: number;   // default 80
  rsiReentryPause?: number;     // default 5
  rsiWaitForOpposite?: boolean; // default false
  rsiAndMode?: boolean;         // default false

  // Eligible-Window: when enabled, once a PCT condition is met the market stays
  // "eligible" for `seconds` seconds even if the raw condition no longer holds.
  eligibleWindow?: {
    enabled: boolean;
    seconds: number; // default 90
  };
}

export interface Strategy {
  id: string;
  conditions: Condition[];
  tradeType: string;
  prediction: number;
  ticks: number;
  enabled: boolean;
  tradePattern: boolean[];
  useTradePattern: boolean;
  noContradiction: boolean;
}

/** Controls the Continuous Lock behaviour (fires from STRATEGY BUILDER panel). */
export interface ContinuousLockConfig {
  enabled: boolean;
  /** 'no_recheck'       – lock market+strategy after first trigger, loop pattern without rechecking conditions
   *  'continuous_check' – lock market+strategy but re-evaluate conditions on every tick before each trade */
  mode: 'no_recheck' | 'continuous_check';
  /** T/S trade pattern used while in locked mode (same shape as Strategy.tradePattern) */
  tradePattern: boolean[];
  /** Whether to apply the tradePattern in locked mode */
  useTradePattern: boolean;
  /** Lock-level Take Profit: when hit, unlock and rescan all markets for the next trigger.
   *  'wins'   → unlock after N wins in this lock session
   *  'profit' → unlock after $N profit in this lock session */
  lockTPEnabled: boolean;
  lockTPMode: 'wins' | 'profit';
  lockTP: number;
  /** Lock-level Stop Loss: when hit, unlock and rescan all markets for the next trigger.
   *  'losses' → unlock after N losses in this lock session
   *  'loss'   → unlock after -$N loss in this lock session */
  lockSLEnabled: boolean;
  lockSLMode: 'losses' | 'loss';
  lockSL: number;
  /** Mode 2 (continuous_check): which 0-based box indices repeat after 1st trigger (e.g. [1, 2] for Box 2 & 3). Defaults to all boxes if undefined. */
  repeatBoxIndices?: number[];
}

export interface SwitcherTradeConfig {
  contractType: string; // e.g. 'DIGITOVER', 'DIGITUNDER', 'DIGITEVEN', 'DIGITODD', etc.
  barrier: number;       // default prediction / barrier
  count: number;         // count of trades to send
  ticks?: number;        // custom tick duration for this contract (e.g. 2 to 5 ticks)
}

export interface AdaptiveSwitchStep {
  contractType?: string; // legacy fallback
  barrier?: number;      // prediction / barrier for digit contracts
  reps: number;         // how many trades to execute at this step
  ticks?: number;       // custom tick duration fallback for step
  trades?: SwitcherTradeConfig[]; // new config for bulk / different contract types
}

export interface AdaptiveContractConfig {
  type: string;
  barrier?: number;
  ticks?: number;
}

export interface VirtualSwitcherRule {
  contractType: string;  // e.g. 'DIGITUNDER', 'DIGITOVER', 'DIGITEVEN', 'CALL', etc.
  barrier?: number;      // barrier digit for OVER/UNDER contracts
  ticks: number;         // tick duration (1 to 100)
  market?: string;       // optional market symbol override (e.g. '1HZ100V')
  threshold: number;     // how many virtual wins/losses before switching to real
  mode: 'consec' | 'total'; // evaluate consecutive streak or total count
}

export interface VirtualSwitcherReturnRule {
  triggerType: 'wins' | 'losses' | 'trades'; // trigger on wins, losses, or total trades in real mode
  mode: 'consec' | 'total';                  // streak or total
  threshold: number;                         // e.g. 1 win, 2 losses, etc.
}

export interface VirtualSwitcherGateBRule {
  enabled: boolean;
  threshold: number;
  mode: 'consec' | 'total';
  triggerType: 'wins' | 'losses' | 'trades';
}

export interface VirtualSwitcherTestContract {
  contractType: string;
  barrier?: number;
  ticks: number;
}

export interface VirtualSwitcherEvalWinningSide {
  enabled: boolean;
  sampleTrades: number; // e.g. 10
  ticks?: number;       // execution ticks for virtual sample and winning trade (default 1)
}

export interface ScalpModeConfig {
  enabled: boolean;
  maxRealWins: number;   // Max consecutive real wins before returning to virtual (default 1)
  maxRealLosses: number; // Max losses before returning to virtual (default 1)
  onLossAfterWin?: 'recover_1win' | 'exit_immediate'; // 'recover_1win': continue until 1 win recovery then virtual. 'exit_immediate': return right on loss.
}

export interface VirtualSwitcherConfig {
  enabled: boolean;
  virtualContract: VirtualSwitcherTestContract; // what contract to simulate while in virtual mode
  onVirtualWins: VirtualSwitcherRule;           // what to trade in real after N virtual wins (Side A)
  onVirtualLosses: VirtualSwitcherRule;         // what to trade in real after N virtual losses (Side B)
  returnToVirtual: VirtualSwitcherReturnRule;   // switch back to virtual after N real wins/losses/trades
  gateB?: VirtualSwitcherGateBRule;             // optional second-stage virtual gate before switching to real
  evalWinningSide?: VirtualSwitcherEvalWinningSide; // auto-switch depending on winning side in set trade amount
  scalpMode?: ScalpModeConfig;                  // scalp mode: smart return-to-virtual after each real session
  // Runtime counters & state (reset on bot start)
  _phase?: 'virtual' | 'gate_b' | 'real';
  _consecWins?: number;
  _consecLosses?: number;
  _totalWins?: number;
  _totalLosses?: number;
  _evalSampleTrades?: number;   // count of trades completed in current sample (0..sampleTrades)
  _evalWinsA?: number;          // wins for Side A in current sample
  _evalWinsB?: number;          // wins for Side B in current sample
  _evalFirstWinSide?: 'A' | 'B' | null; // first side to score a win in this sample (tie-breaker)
  _gateBConsecWins?: number;
  _gateBConsecLosses?: number;
  _gateBTotalWins?: number;
  _gateBTotalLosses?: number;
  _gateBTotalTrades?: number;
  _rConsecWins?: number;
  _rConsecLosses?: number;
  _rTotalWins?: number;
  _rTotalLosses?: number;
  _rTotalTrades?: number;
  _activeRule?: 'wins' | 'losses' | null;
  _activeContract?: { contractType: string; barrier?: number; ticks: number; market?: string } | null;
  _originalMarkets?: string[];
  // Scalp mode runtime state
  _scalpFirstTrade?: 'win' | 'loss' | null;
  _scalpRealWins?: number;
  _scalpRealLosses?: number;
  _scalpRecovering?: boolean;
}

export interface ManualContractItem {
  id: string;
  label: string;
  type: string;
  barrier?: number;
  ticks?: number;
}

export interface ManualContractsConfig {
  contractA: AdaptiveContractConfig;
  contractB: AdaptiveContractConfig;
  activeSide?: string;
  startSide?: string;
  onSwitchVirtualBehavior?: 'stay_virtual' | 'switch_to_real';
  contracts?: ManualContractItem[];
}

export function getManualContractList(mc?: ManualContractsConfig): ManualContractItem[] {
  if (mc?.contracts && mc.contracts.length >= 2) {
    return mc.contracts;
  }
  const a = mc?.contractA || { type: 'DIGITEVEN', barrier: 4, ticks: 1 };
  const b = mc?.contractB || { type: 'DIGITODD', barrier: 4, ticks: 1 };
  return [
    { id: 'A', label: 'Contract A', type: a.type || 'DIGITEVEN', barrier: a.barrier, ticks: a.ticks ?? 1 },
    { id: 'B', label: 'Contract B', type: b.type || 'DIGITODD', barrier: b.barrier, ticks: b.ticks ?? 1 },
    ...(mc?.contracts?.slice(2) || []),
  ];
}

export interface AdaptiveSwitch {
  enabled: boolean;
  dualMode: boolean;  // Fire exactly 2 contracts per entry; martingale only on both-loss
  mode?: 'sequence' | 'adaptive' | 'manual'; // 'sequence' (Step sequence) vs 'adaptive' (Auto-switch on loss) vs 'manual' (Manual HUD switch)
  manualContracts?: ManualContractsConfig;
  adaptiveContracts?: {
    contractA: AdaptiveContractConfig;
    contractB: AdaptiveContractConfig;
    activeSide?: 'A' | 'B';
    startSide?: 'A' | 'B';
  };
  steps: AdaptiveSwitchStep[];
  virtualSwitcher?: VirtualSwitcherConfig;
}

export interface TradeLog {
  id: string;
  time: number;
  symbol: string;
  strategyIndex: number;
  contract: string;
  stake: number;
  result: 'SENT' | 'BUYING...' | 'RUNNING...' | 'WON' | 'LOST' | 'ERROR' | 'RUNNING' | 'VIRTUAL' | 'VIRT WON' | 'VIRT LOST';
  profit: number;
  entrySpot: string;
  exitSpot: string;
  step: number;
  pageId?: string;
}

export interface JournalLog {
  id: string;
  time: string;
  timestamp: number;
  type: 'info' | 'warn' | 'success' | 'error' | 'stop' | 'trade' | 'switcher';
  title: string;
  message: string;
}

interface PerStrategyState {
  currentStake: number;
  lossCount: number;
  totalProfit: number;
  won: number;
  lost: number;
  lastTriggerMarket: string;
  cooldown: boolean;
}

// ───────────────────────────────────────────────────────────────────────────
// CONSTANTS (exported)
// ───────────────────────────────────────────────────────────────────────────

export const ALL_MARKETS = [
  { value: '1HZ10V',  label: 'V10(1s)'  },
  { value: '1HZ15V',  label: 'V15(1s)'  },
  { value: '1HZ25V',  label: 'V25(1s)'  },
  { value: '1HZ30V',  label: 'V30(1s)'  },
  { value: '1HZ50V',  label: 'V50(1s)'  },
  { value: '1HZ75V',  label: 'V75(1s)'  },
  { value: '1HZ90V',  label: 'V90(1s)'  },
  { value: '1HZ100V', label: 'V100(1s)' },
  { value: 'R_10',    label: 'V10'      },
  { value: 'R_25',    label: 'V25'      },
  { value: 'R_50',    label: 'V50'      },
  { value: 'R_75',    label: 'V75'      },
  { value: 'R_100',   label: 'V100'     },
  { value: 'JD10',    label: 'Jump 10'  },
  { value: 'JD25',    label: 'Jump 25'  },
  { value: 'JD50',    label: 'Jump 50'  },
  { value: 'JD75',    label: 'Jump 75'  },
  { value: 'JD100',   label: 'Jump 100' },
];

export const TRADE_OPTIONS = [
  { value: 'DIGITEVEN',  label: 'EVEN'      },
  { value: 'DIGITODD',   label: 'ODD'       },
  { value: 'DIGITOVER',  label: '>(OVER)'   },
  { value: 'DIGITUNDER', label: '<(UNDER)'  },
  { value: 'DIGITMATCH', label: '=(MATCH)'  },
  { value: 'DIGITDIFF',  label: '≠(DIFF)'   },
  { value: 'CALL',       label: 'RISE'      },
  { value: 'PUT',        label: 'FALL'      },
  { value: 'RUNHIGH',    label: '↑ ONLY UPS'  },
  { value: 'RUNLOW',     label: '↓ ONLY DOWNS' },
];

export function normalizeContractType(raw: string | undefined | null): string {
  if (!raw) return 'DIGITEVEN';
  const u = String(raw).toUpperCase().trim();
  if (u === 'EVEN' || u === 'DIGITEVEN') return 'DIGITEVEN';
  if (u === 'ODD' || u === 'DIGITODD') return 'DIGITODD';
  if (u === 'OVER' || u === 'DIGITOVER') return 'DIGITOVER';
  if (u === 'UNDER' || u === 'DIGITUNDER') return 'DIGITUNDER';
  if (u === 'MATCH' || u === 'MATCHES' || u === 'DIGITMATCH') return 'DIGITMATCH';
  if (u === 'DIFF' || u === 'DIFFERS' || u === 'DIGITDIFF') return 'DIGITDIFF';
  if (u === 'RISE' || u === 'CALL') return 'CALL';
  if (u === 'FALL' || u === 'PUT') return 'PUT';
  if (u === 'RUNHIGH' || u === 'ONLY UPS') return 'RUNHIGH';
  if (u === 'RUNLOW' || u === 'ONLY DOWNS') return 'RUNLOW';
  return u;
}

// ───────────────────────────────────────────────────────────────────────────
// FACTORY HELPERS (exported)
// ───────────────────────────────────────────────────────────────────────────

export function createCondition(): Condition {
  return {
    id: Math.random().toString(36).slice(2, 9),
    type: 'LAST_DIGITS',
    comparator: '>',
    value: 60,
    lastN: 4,
    digitValue: 'EVEN',
    barComparator: '>=',
    barValue: 5,
    join: 'AND',
    period: 100,
    topCount: 3,
    rankType: 'TOP',
    allAboveMinPct: true,
    pctCompare: 'ABOVE',
    pattern: ['E', 'E', 'E', 'E'],
    patternRetrigger: 'any',
    patternBoxes: [
      // Box 1: 2-tick sequence — tick before last = Under 7  AND  last tick = Even
      { triggers: [{ token: 'U', barrier: 7 }, { token: 'E' }] },
      // Box 2: single-tick — last digit = Over 2 (alternative trigger)
      { triggers: [{ token: 'V', barrier: 2 }] },
    ],
    useCustomContracts: false,
    customContracts: [
      { type: 'DIGITUNDER', barrier: 7 }, // Loss step 1
      { type: 'DIGITOVER',  barrier: 2 }, // Loss step 2
      { type: 'DIGITMATCH', barrier: 5 }, // Loss step 3
      { type: 'DIGITOVER',  barrier: 0 }, // Loss step 4
    ],
  };
}

export function createStrategy(_index: number): Strategy {
  return {
    id: Math.random().toString(36).slice(2, 9),
    conditions: [createCondition()],
    tradeType: 'DIGITEVEN',
    prediction: 4,
    ticks: 1,
    enabled: true,
    tradePattern: [true, true, true, true],
    useTradePattern: false,
    noContradiction: true,
  };
}

export function needsBarrier(contractType: string): boolean {
  const norm = normalizeContractType(contractType);
  return (
    norm === 'DIGITOVER'  ||
    norm === 'DIGITUNDER' ||
    norm === 'DIGITMATCH' ||
    norm === 'DIGITDIFF'
  );
}

export function checkIsOpposite(contractType: string, prediction: number, digit: number, quote: number, prevQuote: number): boolean {
  const norm = normalizeContractType(contractType);
  switch (norm) {
    // Digit contracts: wait for the OTHER digit outcome before retriggering
    case 'DIGITEVEN':  return digit % 2 !== 0;   // after EVEN → wait for ODD
    case 'DIGITODD':   return digit % 2 === 0;   // after ODD  → wait for EVEN
    case 'DIGITOVER':  return digit <= prediction; // after OVER → wait for UNDER
    case 'DIGITUNDER': return digit > prediction;  // after UNDER → wait for OVER
    case 'DIGITMATCH': return digit !== prediction; // after MATCH → wait for DIFF
    case 'DIGITDIFF':  return digit === prediction; // after DIFF  → wait for MATCH
    // Rise/Fall: wait for the OPPOSITE direction tick
    case 'CALL':
    case 'RUNHIGH':   return quote < prevQuote;  // after RISE → wait for a FALL tick
    case 'PUT':
    case 'RUNLOW':    return quote > prevQuote;  // after FALL → wait for a RISE tick
    default:           return false;
  }
}

export function evaluateContractWin(
  contractType: string,
  barrier: number | undefined,
  exitDigit: number,
  entryPrice?: number,
  exitPrice?: number
): boolean {
  const norm = normalizeContractType(contractType);
  const bar = barrier !== undefined ? Number(barrier) : 4;
  switch (norm) {
    case 'DIGITEVEN':
      return exitDigit % 2 === 0;
    case 'DIGITODD':
      return exitDigit % 2 !== 0;
    case 'DIGITOVER':
      return exitDigit > bar;
    case 'DIGITUNDER':
      return exitDigit < bar;
    case 'DIGITMATCH':
      return exitDigit === bar;
    case 'DIGITDIFF':
      return exitDigit !== bar;
    case 'CALL':
    case 'RUNHIGH':
      return (exitPrice !== undefined && entryPrice !== undefined) ? exitPrice > entryPrice : false;
    case 'PUT':
    case 'RUNLOW':
      return (exitPrice !== undefined && entryPrice !== undefined) ? exitPrice < entryPrice : false;
    default:
      return exitDigit % 2 === 0;
  }
}


// ───────────────────────────────────────────────────────────────────────────
// PURE EVALUATORS (private)
// ───────────────────────────────────────────────────────────────────────────

function compare(a: number, op: string, b: number): boolean {
  switch (op) {
    case '>':  return a > b;
    case '<':  return a < b;
    case '=':  return a === b;
    case '>=': return a >= b;
    case '<=': return a <= b;
    default:   return false;
  }
}

/**
 * Frequency helper for 1000-tick statistical pattern tokens:
 * - HE: Highest Even digit in 1000 ticks (most frequent even digit)
 * - LE: Least Even digit in 1000 ticks (least frequent even digit)
 * - HO: Highest Odd digit in 1000 ticks (most frequent odd digit)
 * - LO: Least Odd digit in 1000 ticks (least frequent odd digit)
 * - HD: Highest Digit in 1000 ticks (most frequent digit 0-9, no parity bias)
 * - LD: Least Digit in 1000 ticks (least frequent digit 0-9, no parity bias)
 */
export function match1000FreqToken(token: string, d: number, digits: number[], idx: number, symbol?: string): boolean {
  if (idx < 0 || idx >= digits.length) return false;

  // Strict parity check upfront: HE/LE must be even; HO/LO must be odd
  if ((token === 'HE' || token === 'LE') && d % 2 !== 0) return false;
  if ((token === 'HO' || token === 'LO') && d % 2 === 0) return false;

  // Window of up to 1000 ticks BEFORE the current tick (exclusive of idx).
  const startIdx = Math.max(0, idx - 1000);
  const windowDigits = digits.slice(startIdx, idx);
  if (windowDigits.length < 20) return false;

  const freq: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < windowDigits.length; i++) {
    const dig = windowDigits[i];
    if (dig >= 0 && dig <= 9) {
      freq[dig]++;
    }
  }

  const evens = [0, 2, 4, 6, 8];
  const odds  = [1, 3, 5, 7, 9];

  if (token === 'LE') {
    let minFreq = Infinity;
    let leDigit = -1;
    for (const e of evens) {
      if (freq[e] < minFreq) {
        minFreq = freq[e];
        leDigit = e;
      }
    }
    return (d === leDigit);
  }

  if (token === 'HE') {
    let maxFreq = -1;
    let heDigit = -1;
    for (const e of [8, 6, 4, 2, 0]) {
      if (freq[e] > maxFreq) {
        maxFreq = freq[e];
        heDigit = e;
      }
    }
    return (maxFreq > 0 && d === heDigit);
  }

  if (token === 'LO') {
    let minFreq = Infinity;
    let loDigit = -1;
    for (const o of odds) {
      if (freq[o] < minFreq) {
        minFreq = freq[o];
        loDigit = o;
      }
    }
    return (d === loDigit);
  }

  if (token === 'HO') {
    let maxFreq = -1;
    let hoDigit = -1;
    for (const o of [9, 7, 5, 3, 1]) {
      if (freq[o] > maxFreq) {
        maxFreq = freq[o];
        hoDigit = o;
      }
    }
    return (maxFreq > 0 && d === hoDigit);
  }

  if (token === 'LD') {
    let minFreq = Infinity;
    let ldDigit = -1;
    for (let dig = 0; dig <= 9; dig++) {
      if (freq[dig] < minFreq) {
        minFreq = freq[dig];
        ldDigit = dig;
      }
    }
    return (d === ldDigit);
  }

  if (token === 'HD') {
    let maxFreq = -1;
    let hdDigit = -1;
    for (let dig = 9; dig >= 0; dig--) {
      if (freq[dig] > maxFreq) {
        maxFreq = freq[dig];
        hdDigit = dig;
      }
    }
    return (maxFreq > 0 && d === hdDigit);
  }

  return false;
}

function matchPatternToken(token: string, digits: number[], quotes: number[], idx: number, symbol?: string): boolean {
  const d    = digits[idx];
  const prev = digits[idx - 1];
  const q    = quotes[idx];
  const pq   = quotes[idx - 1];
  switch (token) {
    case 'E':  return d % 2 === 0;
    case 'O':  return d % 2 !== 0;
    case 'D':  return idx > 0 && d !== prev;
    case 'M':  return idx > 0 && d === prev;
    case 'V':  return d > 4;
    case 'U':  return d <= 4;
    case 'SE': return d % 2 === 0 && idx > 0 && d === prev;
    case 'SO': return d % 2 !== 0 && idx > 0 && d === prev;
    case 'R':  return idx > 0 && q > pq;
    case 'F':  return idx > 0 && q < pq;
    case 'HE': return match1000FreqToken('HE', d, digits, idx, symbol);
    case 'LE': return match1000FreqToken('LE', d, digits, idx, symbol);
    case 'HO': return match1000FreqToken('HO', d, digits, idx, symbol);
    case 'LO': return match1000FreqToken('LO', d, digits, idx, symbol);
    case 'HD': return match1000FreqToken('HD', d, digits, idx, symbol);
    case 'LD': return match1000FreqToken('LD', d, digits, idx, symbol);
    default:   return false;
  }
}

/** Match a single PatternTrigger against the digit/quote at history position idx */
function matchTrigger(
  trig: PatternTrigger,
  digits: number[],
  quotes: number[],
  idx: number,
  symbol?: string
): boolean {
  if (idx < 0 || idx >= digits.length) return false;

  const d  = digits[idx];
  const pd = idx > 0 ? digits[idx - 1] : d;
  const q  = quotes[idx];
  const pq = idx > 0 ? quotes[idx - 1] : q;
  const b  = Number(trig.barrier ?? 4);

  switch (trig.token) {
    case 'E':  return d % 2 === 0;
    case 'O':  return d % 2 !== 0;
    case 'D':  return d !== b;   // Differs barrier
    case 'M':  return d === b;   // Match barrier
    case 'V':  return d > b;     // Over
    case 'U':  return d < b;     // Under
    case 'SE': return d % 2 === 0 && d === pd;
    case 'SO': return d % 2 !== 0 && d === pd;
    case 'R':  return q > pq;
    case 'F':  return q < pq;
    case 'HE': return match1000FreqToken('HE', d, digits, idx, symbol);
    case 'LE': return match1000FreqToken('LE', d, digits, idx, symbol);
    case 'HO': return match1000FreqToken('HO', d, digits, idx, symbol);
    case 'LO': return match1000FreqToken('LO', d, digits, idx, symbol);
    case 'HD': return match1000FreqToken('HD', d, digits, idx, symbol);
    case 'LD': return match1000FreqToken('LD', d, digits, idx, symbol);
    default:   return false;
  }
}

export function evaluatePatternBoxes(boxes: PatternBox[] | undefined, digits: number[], quotes: number[], symbol?: string): boolean {
  if (!boxes || boxes.length === 0) return false;
  for (const box of boxes) {
    const triggers = box.triggers;
    if (!triggers || triggers.length === 0) continue;
    const N = triggers.length;
    if (digits.length < N + 1) continue;

    let boxMatches = true;
    let capturedSE: number | null = null;
    let capturedSO: number | null = null;
    for (let ti = 0; ti < N; ti++) {
      const trig = triggers[ti];
      const digitIdx = digits.length - N + ti;
      if (digitIdx < 0 || digitIdx >= digits.length) { boxMatches = false; break; }
      const d = digits[digitIdx];

      if (trig.token === 'SE') {
        if (d % 2 !== 0) { boxMatches = false; break; }
        if (capturedSE === null) { capturedSE = d; }
        else if (d !== capturedSE) { boxMatches = false; break; }
        continue;
      }
      if (trig.token === 'SO') {
        if (d % 2 === 0) { boxMatches = false; break; }
        if (capturedSO === null) { capturedSO = d; }
        else if (d !== capturedSO) { boxMatches = false; break; }
        continue;
      }

      if (!matchTrigger(trig, digits, quotes, digitIdx, symbol)) {
        boxMatches = false;
        break;
      }
    }
    if (boxMatches) return true;
  }
  return false;
}

export function evaluateOnePatternBox(boxes: PatternBox[] | undefined, boxIndex: number, digits: number[], quotes: number[], symbol?: string): boolean {
  if (!boxes || boxIndex >= boxes.length) return false;
  const box = boxes[boxIndex];
  if (!box || !box.triggers || box.triggers.length === 0) return false;

  const N = box.triggers.length;
  if (digits.length < N + 1) return false;

  let capturedSE: number | null = null;
  let capturedSO: number | null = null;

  for (let ti = 0; ti < N; ti++) {
    const trig = box.triggers[ti];
    const digitIdx = digits.length - N + ti;
    if (digitIdx < 0 || digitIdx >= digits.length) return false;
    const d = digits[digitIdx];

    if (trig.token === 'SE') {
      if (d % 2 !== 0) return false;
      if (capturedSE === null) { capturedSE = d; }
      else if (d !== capturedSE) return false;
      continue;
    }
    if (trig.token === 'SO') {
      if (d % 2 === 0) return false;
      if (capturedSO === null) { capturedSO = d; }
      else if (d !== capturedSO) return false;
      continue;
    }
    if (!matchTrigger(trig, digits, quotes, digitIdx, symbol)) return false;
  }
  return true;
}

function evaluateDigitPattern(cond: Condition, digits: number[], quotes: number[], symbol?: string): boolean {
  const boxes = cond.patternBoxes;

  if (boxes && boxes.length > 0) {
    // Try each box as an alternative; return true as soon as one box fully matches.
    for (const box of boxes) {
      const triggers = box.triggers;
      if (!triggers || triggers.length === 0) continue; // Empty box = skip

      const N = triggers.length; // Number of sequential ticks this box needs

      // Need at least N ticks in history (+ 1 extra for relative comparisons like SE/SO/R/F)
      if (digits.length < N + 1) continue;

      let boxMatches = true;
      let capturedSE: number | null = null;
      let capturedSO: number | null = null;
      for (let ti = 0; ti < N; ti++) {
        const trig     = triggers[ti];
        const digitIdx = digits.length - N + ti; // oldest first, newest last
        if (digitIdx < 0 || digitIdx >= digits.length) { boxMatches = false; break; }
        const d = digits[digitIdx];

        if (trig.token === 'SE') {
          if (d % 2 !== 0) { boxMatches = false; break; }      // must be even
          if (capturedSE === null) { capturedSE = d; }         // first SE: capture value
          else if (d !== capturedSE) { boxMatches = false; break; } // subsequent SE: must match
          continue;
        }
        if (trig.token === 'SO') {
          if (d % 2 === 0) { boxMatches = false; break; }      // must be odd
          if (capturedSO === null) { capturedSO = d; }         // first SO: capture value
          else if (d !== capturedSO) { boxMatches = false; break; } // subsequent SO: must match
          continue;
        }

        if (!matchTrigger(trig, digits, quotes, digitIdx, symbol)) {
          boxMatches = false;
          break;
        }
      }

      if (boxMatches) return true; // OR across boxes — one match is enough
    }
    return false; // No box matched
  }

  // ── Legacy string-pattern fallback ────────────────────────────────────────
  const pat = cond.pattern;
  if (!pat || pat.length === 0) return false;
  const n = pat.length;
  if (digits.length < n + 1) return false;

  for (let i = 0; i < n; i++) {
    const token = pat[i];
    const digitIdx = digits.length - n + i;
    const tempTrig: PatternTrigger = { token };
    if (token === 'V') tempTrig.barrier = 4; // Over 4
    if (token === 'U') tempTrig.barrier = 4; // Under 5 (<= 4)
    if (!matchTrigger(tempTrig, digits, quotes, digitIdx, symbol)) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate a single box by index from a condition's patternBoxes array.
 * Returns false if index is out of bounds or box has no triggers.
 */
function evaluateOneBox(cond: Condition, boxIndex: number, digits: number[], quotes: number[], symbol?: string): boolean {
  const boxes = cond.patternBoxes;
  if (!boxes || boxIndex >= boxes.length) return false;
  const box = boxes[boxIndex];
  if (!box || !box.triggers || box.triggers.length === 0) return false;

  const N = box.triggers.length;
  if (digits.length < N + 1) return false;

  let capturedSE: number | null = null;
  let capturedSO: number | null = null;

  for (let ti = 0; ti < N; ti++) {
    const trig = box.triggers[ti];
    const digitIdx = digits.length - N + ti;
    if (digitIdx < 0 || digitIdx >= digits.length) return false;
    const d = digits[digitIdx];

    if (trig.token === 'SE') {
      if (d % 2 !== 0) return false;
      if (capturedSE === null) { capturedSE = d; }
      else if (d !== capturedSE) return false;
      continue;
    }
    if (trig.token === 'SO') {
      if (d % 2 === 0) return false;
      if (capturedSO === null) { capturedSO = d; }
      else if (d !== capturedSO) return false;
      continue;
    }
    if (!matchTrigger(trig, digits, quotes, digitIdx, symbol)) return false;
  }
  return true;
}


/**
 * Eligible-Window helper for PCT conditions.
 *
 * When eligibleWindow is OFF (or not set) the helper is a transparent pass-through
 * that returns `rawResult` unchanged — ZERO behavior change.
 *
 * When ON:
 *  - If `rawResult` is true  → refresh/extend the expiry timestamp and return true.
 *  - If `rawResult` is false → if the expiry hasn't passed yet, return true (still eligible).
 *                              Otherwise clear the entry and return false.
 *
 * The expiry map lives in `eng.eligibilityExpiry` (module-scope, ephemeral).
 * Key = `${condId}:${symbol}` so every market gets its own independent timer.
 */
function applyEligibleWindow(cond: Condition, symbol: string | undefined, rawResult: boolean): boolean {
  const ew = cond.eligibleWindow;
  if (!ew?.enabled) return rawResult;

  const condId = cond.id || 'cond';
  const key = `${condId}:${symbol ?? '__global'}`;
  const now = Date.now();
  const windowMs = Math.max(1, ew.seconds ?? 90) * 1000;

  if (rawResult) {
    // Condition freshly met — set/refresh expiry for this market
    eng.eligibilityExpiry[key] = now + windowMs;
    return true;
  }

  // Condition not currently met — check if we're still within the window for this market
  const expiry = eng.eligibilityExpiry[key];
  if (expiry !== undefined && now < expiry) {
    return true; // still eligible
  }

  // Window expired (or was never set) — clean up and return false
  delete eng.eligibilityExpiry[key];
  return false;
}

function evaluateCondition(
  cond: Condition,
  digits: number[],
  quotes: number[],
  symbol?: string,
  tradeType?: string
): boolean {
  const period = Math.max(1, cond.period || 100);
  switch (cond.type) {
    case 'EVEN_PCT': {
      const sub = digits.slice(-period);
      if (sub.length < period) return false;
      const pct = (sub.filter(d => d % 2 === 0).length / period) * 100;
      const rawResult = compare(pct, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'ODD_PCT': {
      const sub = digits.slice(-period);
      if (sub.length < period) return false;
      const pct = (sub.filter(d => d % 2 !== 0).length / period) * 100;
      const rawResult = compare(pct, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'FALL_PCT': {
      const sub = quotes.slice(-(period + 1));
      if (sub.length < period + 1) return false;
      let falls = 0;
      for (let i = 1; i < sub.length; i++) if (sub[i] < sub[i - 1]) falls++;
      const rawResult = compare((falls / period) * 100, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'RISE_PCT': {
      const sub = quotes.slice(-(period + 1));
      if (sub.length < period + 1) return false;
      let rises = 0;
      for (let i = 1; i < sub.length; i++) if (sub[i] > sub[i - 1]) rises++;
      const rawResult = compare((rises / period) * 100, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'OVER_PCT': {
      const sub = digits.slice(-period);
      if (sub.length < period) return false;
      const pct = (sub.filter(d => d > (cond.digitBarrier ?? 4)).length / period) * 100;
      const rawResult = compare(pct, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'UNDER_PCT': {
      const sub = digits.slice(-period);
      if (sub.length < period) return false;
      const pct = (sub.filter(d => d <= (cond.digitBarrier ?? 4)).length / period) * 100;
      const rawResult = compare(pct, cond.comparator, cond.value);
      return applyEligibleWindow(cond, symbol, rawResult);
    }
    case 'LAST_DIGITS': {
      const n = Math.max(1, cond.lastN);
      const lastN = digits.slice(-n);
      if (lastN.length < n) return false;
      const lastQ = quotes.slice(-(n + 1));
      const moves: ('R' | 'F')[] = [];
      for (let i = 1; i < lastQ.length; i++) moves.push(lastQ[i] > lastQ[i - 1] ? 'R' : 'F');
      switch (cond.digitValue) {
        case 'EVEN':       return lastN.every(d => d % 2 === 0);
        case 'ODD':        return lastN.every(d => d % 2 !== 0);
        case 'OVER':       return lastN.every(d => d > (cond.digitBarrier ?? 4));
        case 'UNDER':      return lastN.every(d => d <= (cond.digitBarrier ?? 4));
        case 'EQUAL':      return lastN.every(d => d === (cond.digitBarrier ?? lastN[0]));
        case 'RISE':
        case 'ONLY_UPS':   return moves.length >= n && moves.slice(-n).every(m => m === 'R');
        case 'FALL':
        case 'ONLY_DOWNS': return moves.length >= n && moves.slice(-n).every(m => m === 'F');
        default:           return false;
      }
    }
    case 'GREEN_BAR': {
      // Legacy fallback for old saved configurations
      if (cond.topCount === undefined && !cond.digitValue && cond.barValue !== undefined) {
        const sub = digits.slice(-period);
        if (sub.length < period) return false;
        const freq = Array(10).fill(0);
        sub.forEach(d => { if (d >= 0 && d <= 9) freq[d]++; });
        let maxFreq = -1, greenBar = -1;
        for (let d = 0; d <= 9; d++) { if (freq[d] > maxFreq) { maxFreq = freq[d]; greenBar = d; } }
        if (greenBar !== cond.barValue) return false;
        return compare((maxFreq / period) * 100, cond.comparator, cond.value);
      }

      // ── TOP / LOWEST (N) DIGITS ARE (EVEN | ODD | OVER | UNDER) ──────────────────
      const p = Math.max(1, cond.period || 100);
      const sub = digits.slice(-p);
      if (sub.length < p && digits.length < p) return false;
      const actualPeriod = sub.length;
      if (actualPeriod === 0) return false;

      const freq = Array(10).fill(0);
      sub.forEach(d => { if (d >= 0 && d <= 9) freq[d]++; });

      const topN = Math.max(1, Math.min(9, cond.topCount ?? 3));
      const rankType = cond.rankType || 'TOP'; // 'TOP' | 'LOWEST'
      const category = cond.digitValue || 'EVEN'; // 'EVEN' | 'ODD' | 'OVER' | 'UNDER'
      const barrier = cond.digitBarrier ?? 4;
      const pctCompare = cond.pctCompare || (rankType === 'LOWEST' ? 'BELOW' : 'ABOVE');

      const isMatching = (d: number): boolean => {
        if (category === 'EVEN') return d % 2 === 0;
        if (category === 'ODD')  return d % 2 !== 0;
        if (category === 'OVER') return d > barrier;
        if (category === 'UNDER') return d <= barrier;
        return false;
      };

      // Sort all 10 digits by frequency:
      // - LOWEST: ascending frequency (least frequent first)
      // - TOP: descending frequency (most frequent first)
      // Tie-breaker: matching category digits come before non-matching digits
      const digitsByRank = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].sort((a, b) => {
        if (freq[a] !== freq[b]) {
          return rankType === 'LOWEST' ? freq[a] - freq[b] : freq[b] - freq[a];
        }
        const aM = isMatching(a);
        const bM = isMatching(b);
        if (aM && !bM) return -1;
        if (!aM && bM) return 1;
        return a - b;
      });

      // The selected N ranked digits (top N most frequent OR lowest N least frequent)
      const selectedDigits = digitsByRank.slice(0, topN);

      // Check 1: Are all selected N digits in the target category?
      const allCategoryMatch = selectedDigits.every(d => isMatching(d));
      if (!allCategoryMatch) return false;

      // Check 2: If percentage threshold is enabled, check each selected digit
      const checkMinPct = cond.allAboveMinPct ?? true;
      if (checkMinPct) {
        const targetPct = cond.value ?? 10;
        const allPctMatch = selectedDigits.every(d => {
          const pct = (freq[d] / actualPeriod) * 100;
          if (pctCompare === 'BELOW') {
            return pct <= (targetPct + 1e-6);
          } else {
            return pct >= (targetPct - 1e-6);
          }
        });
        if (!allPctMatch) return false;
      }

      return true;
    }
    case 'DIGIT_PATTERN':
      return evaluateDigitPattern(cond, digits, quotes, symbol);
    case 'DIGIT_APPEARS': {
      const targetDigits = cond.targetDigits && cond.targetDigits.length > 0
        ? cond.targetDigits
        : [cond.digitBarrier ?? 5];
      const targetCount = cond.value ?? 4;
      const tickPeriod = cond.period ?? 10;
      const sub = digits.slice(-tickPeriod);
      if (sub.length < tickPeriod) return false;
      if (!targetDigits.includes(sub[0])) return false;
      const count = sub.filter(d => targetDigits.includes(d)).length;
      return compare(count, cond.comparator || '>', targetCount);
    }
    case 'RSI_SIGNAL': {
      if (quotes.length < 2) return false;
      const latestPrice = quotes[quotes.length - 1];
      const stateKey = `${symbol || 'default'}__${cond.id}`;
      const cfg: RsiSignalConfig = {
        ticksPerCandle: cond.rsiTicksPerCandle ?? 5,
        rsiLength: cond.rsiLength ?? 14,
        maMode: cond.rsiMaMode ?? true,
        maType: (cond.rsiMaType as MaType) ?? 'SMA',
        maLength: cond.rsiMaLength ?? 14,
        bbMode: cond.rsiBbMode ?? true,
        bbType: (cond.rsiBbType as MaType) ?? 'SMA',
        bbLength: cond.rsiBbLength ?? 14,
        bbMult: cond.rsiBbMult ?? 2.0,
        divergenceMode: cond.rsiDivergenceMode ?? true,
        rsiFilterEnabled: cond.rsiFilterEnabled ?? true,
        oversoldLow: cond.rsiOversoldLow ?? 20,
        oversoldHigh: cond.rsiOversoldHigh ?? 40,
        overboughtLow: cond.rsiOverboughtLow ?? 60,
        overboughtHigh: cond.rsiOverboughtHigh ?? 80,
        reentryPause: cond.rsiReentryPause ?? 5,
        waitForOpposite: cond.rsiWaitForOpposite ?? false,
        andMode: cond.rsiAndMode ?? false,
        signalHoldTicks: cond.rsiSignalHoldTicks ?? 10,
      };

      const result = feedRsiSignal(stateKey, latestPrice, cfg);
      const action = cond.rsiSignalAction || 'AUTO';
      if (action === 'BUY') return result.buySignal;
      if (action === 'SELL') return result.sellSignal;
      // AUTO mode: matches strategy trade direction (Rise / Only Ups vs Fall / Only Downs)
      if (tradeType === 'PUT' || tradeType === 'FALL' || tradeType === 'RUNLOW') {
        return result.sellSignal;
      }
      if (tradeType === 'CALL' || tradeType === 'RISE' || tradeType === 'RUNHIGH') {
        return result.buySignal;
      }
      return result.buySignal;
    }
    default:
      return false;
  }
}

function evalStrategy(s: Strategy, digits: number[], quotes: number[], symbol?: string): boolean {
  if (digits.length < 5) return false;
  if (!s.conditions.length) return false;
  let result = evaluateCondition(s.conditions[0], digits, quotes, symbol, s.tradeType);
  for (let i = 1; i < s.conditions.length; i++) {
    const c = s.conditions[i];
    const v = evaluateCondition(c, digits, quotes, symbol, s.tradeType);
    result = c.join === 'AND' ? result && v : result || v;
  }
  return result;
}

// ───────────────────────────────────────────────────────────────────────────
// MODULE-SCOPE MUTABLE ENGINE STATE
// These live outside React/Zustand so they survive page navigation.
// ───────────────────────────────────────────────────────────────────────────

// Per-strategy THEN/THENALL state (lives outside React so it persists across ticks)
interface ThenState {
  phase: 'scanning_box1' | 'locked_box2' | 'waiting_next_box' | 'waiting_for_lock';
  currentBoxIndex: number;     // 0 = scanning Box 1, 1 = waiting Box 2, 2 = waiting Box 3, 3 = waiting Box 4
  lockedSymbol: string | null; // THEN: market where Box1 was found (and locked onto)
  ticksWaited: number;         // ticks elapsed while waiting for current target box
  tradesThisRound: number;     // THENALL: trades fired this round
  lastTickEpoch: number;       // epoch of last tick where we incremented ticksWaited
  repeatStep: number;          // Mode 2 repeat cycle: current position within repeatBoxIndices array
}

const eng = {
  strategyState: {} as Record<string, PerStrategyState>,
  cooldown:      {} as Record<string, number>,
  activeTrades:  new Map<string, { stratId: string; symbol: string; stake: number; startTime: number; roundId?: string }>(),
  activeVirtual: [] as any[],
  patternPos:    {} as Record<string, number>,
  retrigger:     {} as Record<string, { lastWasTrue: boolean; waitingForOpposite: boolean }>,
  waitingForOpposite: {} as Record<string, any>,
  // Cross-market 1.5s gap: prevents 2 different markets firing at exactly the same time
  lastTradeTime: 0,
  // Adaptive switch live position tracker
  adaptivePos: { stepIndex: 0, repCount: 0 },
  // THEN / THENALL state per strategy
  thenState: {} as Record<string, ThenState>,
  // Round tracker for bulk / multi-contract execution rounds
  roundState: {} as Record<string, {
    totalCount: number;
    finishedCount: number;
    wonCount: number;
    lostCount: number;
    netProfit: number;
    baseStake: number;
    isVirtual: boolean;
    symbol: string;
    dualMode: boolean; // special split-martingale: only both-loss triggers martingale
  }>,
  // Continuous lock state (locks to first market+strategy that hits trigger)
  lockState: {
    locked: false,
    stratId: null as string | null,
    stratIndex: -1,
    symbol: null as string | null,
    patternIndex: 0,
    initialTriggered: false,
    // Per-lock-session counters (reset each time we acquire/release a lock)
    lockWins: 0,
    lockLosses: 0,
    lockProfit: 0,
  },
  // Pattern Switcher state for Virtual -> Real transition
  virtualPatternState: {
    phase: 'scanning_box1' as 'scanning_box1' | 'locked_box2' | 'waiting_next_box' | 'waiting_for_lock' | 'gate_b' | 'gate_b_real',
    currentBoxIndex: 0,
    lockedSymbol: null as string | null,
    ticksWaited: 0,
    lastTickEpoch: 0,
    inGateBCycle: false,
    gateBConsecWins: 0,
    gateBConsecLosses: 0,
    gateBTotalWins: 0,
    gateBTotalLosses: 0,
    gateBTotalTrades: 0,
    gateBHistory: [] as ('W' | 'L')[],
    gateBRealConsecWins: 0,
    gateBRealConsecLosses: 0,
    gateBRealTotalWins: 0,
    gateBRealTotalLosses: 0,
    gateBRealTotalTrades: 0,
  },
  // Eligible-Window expiry timestamps: key = `${condId}:${symbol}`, value = Date.now() ms expiry
  // Set when a PCT condition is met (with window enabled), cleared on expiry.
  eligibilityExpiry: {} as Record<string, number>,
};

// Single onTick subscription handle — registered once, lives forever
let _onTickUnsub: (() => void) | null = null;

function processVirtualSwitcherResult(
  isWin: boolean,
  get: () => any,
  set: (state: any) => void,
  tradeOutcome?: { exitDigit?: number; exitPrice?: number; entryPrice?: number }
) {
  const state = get();
  const aSw = state.adaptiveSwitch;
  if (!aSw?.virtualSwitcher?.enabled) return;

  const vs = aSw.virtualSwitcher;
  // Only process virtual outcome if in virtual phase; gate_b has its own handler
  if (vs._phase === 'real' || vs._phase === 'gate_b') return;

  let consecW = vs._consecWins || 0;
  let consecL = vs._consecLosses || 0;
  let totalW = vs._totalWins || 0;
  let totalL = vs._totalLosses || 0;

  if (isWin) {
    consecW++;
    consecL = 0;
    totalW++;
  } else {
    consecW = 0;
    consecL++;
    totalL++;
  }

  // ── WINNING SIDE AUTO-SWITCH (SAMPLE EVALUATION) ──
  if (vs.evalWinningSide?.enabled) {
    const sampleTarget = Math.max(1, Number(vs.evalWinningSide.sampleTrades) || 10);
    const curSample = (vs._evalSampleTrades || 0) + 1;
    let winsA = vs._evalWinsA || 0;
    let winsB = vs._evalWinsB || 0;
    let firstWinSide = vs._evalFirstWinSide || null;

    const lastQuote = useDerivStore.getState().lastTick?.quote;
    const fallbackDigit = lastQuote !== undefined ? Number(String(lastQuote).slice(-1)) || 0 : 0;
    const exitDigit = tradeOutcome?.exitDigit !== undefined ? tradeOutcome.exitDigit : fallbackDigit;
    const entryPrice = tradeOutcome?.entryPrice;
    const exitPrice = tradeOutcome?.exitPrice;

    const typeA = vs.onVirtualWins?.contractType || 'DIGITUNDER';
    const barA = vs.onVirtualWins?.barrier;
    const typeB = vs.onVirtualLosses?.contractType || 'DIGITOVER';
    const barB = vs.onVirtualLosses?.barrier;

    const sideAWin = evaluateContractWin(typeA, barA, exitDigit, entryPrice, exitPrice);
    const sideBWin = evaluateContractWin(typeB, barB, exitDigit, entryPrice, exitPrice);

    if (sideAWin) {
      winsA++;
      if (!firstWinSide) firstWinSide = 'A';
    }
    if (sideBWin) {
      winsB++;
      if (!firstWinSide) firstWinSide = 'B';
    }

    const labelA = TRADE_OPTIONS.find(o => o.value === typeA)?.label || typeA;
    const labelB = TRADE_OPTIONS.find(o => o.value === typeB)?.label || typeB;
    const barTextA = barA !== undefined && needsBarrier(typeA) ? ` ${barA}` : '';
    const barTextB = barB !== undefined && needsBarrier(typeB) ? ` ${barB}` : '';

    if (curSample >= sampleTarget) {
      // Sample finished! Select winner
      let winner: 'A' | 'B';
      let isDraw = false;
      if (winsA > winsB) {
        winner = 'A';
      } else if (winsB > winsA) {
        winner = 'B';
      } else {
        // Draw: side that had the first win wins
        winner = firstWinSide || 'A';
        isDraw = true;
      }

      const triggeredRule: 'wins' | 'losses' = winner === 'A' ? 'wins' : 'losses';
      const winningRule = winner === 'A' ? vs.onVirtualWins : vs.onVirtualLosses;
      const winningLabel = winner === 'A' ? `${labelA}${barTextA}` : `${labelB}${barTextB}`;
      const normType = normalizeContractType(winningRule?.contractType || (winner === 'A' ? 'DIGITUNDER' : 'DIGITOVER'));
      const activeContract = {
        contractType: normType,
        barrier: needsBarrier(normType) ? (winningRule?.barrier ?? (winner === 'A' ? 4 : 5)) : undefined,
        ticks: Math.max(1, vs.evalWinningSide?.ticks || winningRule?.ticks || 1),
        market: winningRule?.market,
      };
      const newMarket = winningRule?.market ? [winningRule.market] : state.selectedMarkets;
      const gateBEnabled = Boolean(vs.gateB?.enabled);

      const winSummary = `${winningLabel} (${winner === 'A' ? winsA : winsB} vs ${winner === 'A' ? winsB : winsA} wins in ${sampleTarget} sample trades${isDraw ? ' [Draw broken by first win]' : ''})`;

      if (gateBEnabled) {
        const msg = `🏆 Winning Side Selected: ${winSummary}! Gate B active — testing virtually before REAL.`;
        get().addJournal('switcher', 'Winning Side → Gate B', msg);
        set({
          botStatusMsg: msg,
          adaptiveSwitch: {
            ...aSw,
            virtualSwitcher: {
              ...vs,
              _phase: 'gate_b',
              _activeRule: triggeredRule,
              _activeContract: activeContract,
              _originalMarkets: (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : [...state.selectedMarkets],
              _consecWins: 0,
              _consecLosses: 0,
              _totalWins: totalW,
              _totalLosses: totalL,
              _evalSampleTrades: 0,
              _evalWinsA: 0,
              _evalWinsB: 0,
              _evalFirstWinSide: null,
              _gateBConsecWins: 0,
              _gateBConsecLosses: 0,
              _gateBTotalWins: 0,
              _gateBTotalLosses: 0,
              _gateBTotalTrades: 0,
            },
          },
          selectedMarkets: newMarket,
        });
      } else {
        useDerivStore.getState().setVirtualSettings({
          isVirtualMode: false,
          startVirtualToReal: false,
          startRealToVirtual: false,
          isDoubleVirtual: false,
        });
        const msg = `⚡ Winning Side Selected: ${winSummary}! Switched to REAL (${winningLabel})${activeContract.market ? ` on ${activeContract.market}` : ''}.`;
        get().addJournal('switcher', 'Winning Side → REAL', msg);
        set({
          botStatusMsg: msg,
          adaptiveSwitch: {
            ...aSw,
            enabled: true,
            virtualSwitcher: {
              ...vs,
              returnToVirtual: {
                triggerType: (vs.returnToVirtual?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
                mode: (vs.returnToVirtual?.mode || 'consec') as 'consec' | 'total',
                threshold: Math.max(1, Number(vs.returnToVirtual?.threshold) || 3),
              },
              _phase: 'real',
              _activeRule: triggeredRule,
              _activeContract: activeContract,
              _originalMarkets: (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : [...state.selectedMarkets],
              _consecWins: 0,
              _consecLosses: 0,
              _totalWins: totalW,
              _totalLosses: totalL,
              _evalSampleTrades: 0,
              _evalWinsA: 0,
              _evalWinsB: 0,
              _evalFirstWinSide: null,
              _rConsecWins: 0,
              _rConsecLosses: 0,
              _rTotalWins: 0,
              _rTotalLosses: 0,
              _rTotalTrades: 0,
              _scalpFirstTrade: null,
              _scalpRealWins: 0,
              _scalpRealLosses: 0,
              _scalpRecovering: false,
            },
          },
          selectedMarkets: newMarket,
        });
      }
    } else {
      // Sample still in progress
      const statusMsg = `🧪 Evaluating Winning Side (${curSample}/${sampleTarget}): ${labelA}${barTextA} [${winsA}W] vs ${labelB}${barTextB} [${winsB}W]`;
      set({
        botStatusMsg: statusMsg,
        adaptiveSwitch: {
          ...aSw,
          virtualSwitcher: {
            ...vs,
            _phase: 'virtual',
            _consecWins: consecW,
            _consecLosses: consecL,
            _totalWins: totalW,
            _totalLosses: totalL,
            _evalSampleTrades: curSample,
            _evalWinsA: winsA,
            _evalWinsB: winsB,
            _evalFirstWinSide: firstWinSide,
          },
        },
      });
    }
    return;
  }

  const winRule = vs.onVirtualWins;
  const lossRule = vs.onVirtualLosses;
  const winCount = winRule?.mode === 'consec' ? consecW : totalW;
  const lossCount = lossRule?.mode === 'consec' ? consecL : totalL;

  let triggeredRule: 'wins' | 'losses' | null = null;
  let activeContract: { contractType: string; barrier?: number; ticks: number; market?: string } | null = null;
  let newMarket = state.selectedMarkets;

  if (winRule && winCount >= winRule.threshold) {
    triggeredRule = 'wins';
    const normType = normalizeContractType(winRule.contractType || 'DIGITUNDER');
    activeContract = {
      contractType: normType,
      barrier: needsBarrier(normType) ? (winRule.barrier ?? 4) : undefined,
      ticks: Math.max(1, winRule.ticks || 1),
      market: winRule.market,
    };
    if (winRule.market) {
      newMarket = [winRule.market];
    }
  } else if (lossRule && lossCount >= lossRule.threshold) {
    triggeredRule = 'losses';
    const normType = normalizeContractType(lossRule.contractType || 'DIGITOVER');
    activeContract = {
      contractType: normType,
      barrier: needsBarrier(normType) ? (lossRule.barrier ?? 5) : undefined,
      ticks: Math.max(1, lossRule.ticks || 1),
      market: lossRule.market,
    };
    if (lossRule.market) {
      newMarket = [lossRule.market];
    }
  }

  if (triggeredRule && activeContract) {
    const gateBEnabled = Boolean(vs.gateB?.enabled);

    if (gateBEnabled) {
      // ── Gate B enabled: stay VIRTUAL with locked contract (gate_b phase) ──
      const lbl = TRADE_OPTIONS.find(o => o.value === activeContract!.contractType)?.label || activeContract!.contractType;
      const barText = activeContract!.barrier !== undefined && needsBarrier(activeContract!.contractType) ? ` ${activeContract!.barrier}` : '';
      const msg = `🔷 Gate A (${triggeredRule === 'wins' ? winRule!.threshold + ' V-Wins' : lossRule!.threshold + ' V-Losses'}) met! Gate B active — testing ${lbl}${barText} virtually before REAL.`;
      get().addJournal('switcher', 'Gate A Met → Gate B', msg);
      set({
        botStatusMsg: msg,
        adaptiveSwitch: {
          ...aSw,
          virtualSwitcher: {
            ...vs,
            _phase: 'gate_b',
            _activeRule: triggeredRule,
            _activeContract: activeContract,
            _originalMarkets: (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : [...state.selectedMarkets],
            _consecWins: 0,
            _consecLosses: 0,
            _totalWins: totalW,
            _totalLosses: totalL,
            _gateBConsecWins: 0,
            _gateBConsecLosses: 0,
            _gateBTotalWins: 0,
            _gateBTotalLosses: 0,
            _gateBTotalTrades: 0,
          },
        },
        selectedMarkets: newMarket,
      });
    } else {
      // ── No Gate B: switch directly to REAL trading ──
      useDerivStore.getState().setVirtualSettings({
        isVirtualMode: false,
        startVirtualToReal: false,
        startRealToVirtual: false,
        isDoubleVirtual: false,
      });
      const lbl = TRADE_OPTIONS.find(o => o.value === activeContract!.contractType)?.label || activeContract!.contractType;
      const barText = activeContract!.barrier !== undefined && needsBarrier(activeContract!.contractType) ? ` ${activeContract!.barrier}` : '';
      const msg = `⚡ Virtual Switcher: ${triggeredRule === 'wins' ? winRule!.threshold + ' V-Wins' : lossRule!.threshold + ' V-Losses'} met! Switched to REAL (${lbl}${barText})${activeContract!.market ? ` on ${activeContract!.market}` : ''}.`;
      get().addJournal('switcher', 'Gate A Met → REAL', msg);
      set({
        botStatusMsg: msg,
        adaptiveSwitch: {
          ...aSw,
          enabled: true,
          virtualSwitcher: {
            ...vs,
            returnToVirtual: {
              triggerType: (vs.returnToVirtual?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
              mode: (vs.returnToVirtual?.mode || 'consec') as 'consec' | 'total',
              threshold: Math.max(1, Number(vs.returnToVirtual?.threshold) || 3),
            },
            _phase: 'real',
            _activeRule: triggeredRule,
            _activeContract: activeContract,
            _originalMarkets: (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : [...state.selectedMarkets],
            _consecWins: 0,
            _consecLosses: 0,
            _totalWins: totalW,
            _totalLosses: totalL,
            _rConsecWins: 0,
            _rConsecLosses: 0,
            _rTotalWins: 0,
            _rTotalLosses: 0,
            _rTotalTrades: 0,
            _scalpFirstTrade: null,
            _scalpRealWins: 0,
            _scalpRealLosses: 0,
            _scalpRecovering: false,
          },
        },
        selectedMarkets: newMarket,
      });
    }
  } else {
    set({
      adaptiveSwitch: {
        ...aSw,
        virtualSwitcher: {
          ...vs,
          _phase: 'virtual',
          _consecWins: consecW,
          _consecLosses: consecL,
          _totalWins: totalW,
          _totalLosses: totalL,
        },
      },
    });
  }
}
function processGateBResult(isWin: boolean, get: () => any, set: (state: any) => void) {
  const state = get();
  const aSw = state.adaptiveSwitch;
  if (!aSw?.virtualSwitcher?.enabled) return;

  const vs = aSw.virtualSwitcher;
  if (vs._phase !== 'gate_b') return;

  let gbConsecW = vs._gateBConsecWins || 0;
  let gbConsecL = vs._gateBConsecLosses || 0;
  let gbTotalW = vs._gateBTotalWins || 0;
  let gbTotalL = vs._gateBTotalLosses || 0;
  let gbTotalTrades = (vs._gateBTotalTrades || 0) + 1;

  if (isWin) {
    gbConsecW++;
    gbConsecL = 0;
    gbTotalW++;
  } else {
    gbConsecW = 0;
    gbConsecL++;
    gbTotalL++;
  }

  const gbRule = vs.gateB;
  if (!gbRule) return;

  const gbTriggerType = (gbRule.triggerType || 'losses') as 'wins' | 'losses' | 'trades';
  const gbMode = (gbRule.mode || 'consec') as 'consec' | 'total';
  const gbThreshold = Math.max(1, Number(gbRule.threshold) || 2);

  let gbCount = 0;
  if (gbTriggerType === 'wins') {
    gbCount = gbMode === 'consec' ? gbConsecW : gbTotalW;
  } else if (gbTriggerType === 'losses') {
    gbCount = gbMode === 'consec' ? gbConsecL : gbTotalL;
  } else {
    gbCount = gbTotalTrades;
  }

  if (gbCount >= gbThreshold) {
    // ── Gate B condition met: switch to REAL with the locked contract ──
    useDerivStore.getState().setVirtualSettings({
      isVirtualMode: false,
      startVirtualToReal: false,
      startRealToVirtual: false,
      isDoubleVirtual: false,
    });
    const ac = vs._activeContract!;
    const lbl = TRADE_OPTIONS.find(o => o.value === ac.contractType)?.label || ac.contractType;
    const barText = ac.barrier !== undefined && needsBarrier(ac.contractType) ? ` ${ac.barrier}` : '';
    const gbMsg = `⚡ Gate B (${gbThreshold} ${gbMode === 'consec' ? 'consecutive ' : 'total '}${gbTriggerType}) met! Switched to REAL (${lbl}${barText}).`;
    get().addJournal('switcher', 'Gate B Met → REAL', gbMsg);
    set({
      botStatusMsg: gbMsg,
      adaptiveSwitch: {
        ...aSw,
        enabled: true,
        virtualSwitcher: {
          ...vs,
          returnToVirtual: {
            triggerType: (vs.returnToVirtual?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
            mode: (vs.returnToVirtual?.mode || 'consec') as 'consec' | 'total',
            threshold: Math.max(1, Number(vs.returnToVirtual?.threshold) || 3),
          },
          _phase: 'real',
          _rConsecWins: 0,
          _rConsecLosses: 0,
          _rTotalWins: 0,
          _rTotalLosses: 0,
          _rTotalTrades: 0,
          _gateBConsecWins: 0,
          _gateBConsecLosses: 0,
          _gateBTotalWins: 0,
          _gateBTotalLosses: 0,
          _gateBTotalTrades: 0,
          _scalpFirstTrade: null,
          _scalpRealWins: 0,
          _scalpRealLosses: 0,
          _scalpRecovering: false,
        },
      },
    });
  } else {
    // Still accumulating Gate B virtual results
    set({
      adaptiveSwitch: {
        ...aSw,
        virtualSwitcher: {
          ...vs,
          _gateBConsecWins: gbConsecW,
          _gateBConsecLosses: gbConsecL,
          _gateBTotalWins: gbTotalW,
          _gateBTotalLosses: gbTotalL,
          _gateBTotalTrades: gbTotalTrades,
        },
      },
    });
  }
}

function processPatternGateBResult(isWin: boolean, get: () => any, set: (state: any) => void) {
  const vs = useDerivStore.getState().virtualSettings;
  if (!vs.patternSwitcher?.enabled) return;
  const gb = vs.patternSwitcher.gateB;
  if (!gb?.enabled) return;
  const vps = eng.virtualPatternState;
  if (vps.phase !== 'gate_b') return;

  let gbConsecW = vps.gateBConsecWins || 0;
  let gbConsecL = vps.gateBConsecLosses || 0;
  let gbTotalW = vps.gateBTotalWins || 0;
  let gbTotalL = vps.gateBTotalLosses || 0;
  let gbTotalTrades = (vps.gateBTotalTrades || 0) + 1;

  if (isWin) {
    gbConsecW++; gbConsecL = 0; gbTotalW++;
  } else {
    gbConsecW = 0; gbConsecL++; gbTotalL++;
  }

  vps.gateBConsecWins = gbConsecW;
  vps.gateBConsecLosses = gbConsecL;
  vps.gateBTotalWins = gbTotalW;
  vps.gateBTotalLosses = gbTotalL;
  vps.gateBTotalTrades = gbTotalTrades;

  const currentRes: 'W' | 'L' = isWin ? 'W' : 'L';
  const gbHistory: ('W' | 'L')[] = [...(vps.gateBHistory || []), currentRes].slice(-50);
  vps.gateBHistory = gbHistory;

  const gbTriggerType = (gb.triggerType || 'losses') as 'wins' | 'losses' | 'trades';
  const gbMode = (gb.mode || 'consec') as 'consec' | 'total';
  const gbThreshold = Math.max(1, Number(gb.threshold) || 2);
  const isWindow = Boolean(gb.inEnabled);

  let gbPassed = false;
  if (isWindow) {
    const windowSize = Math.max(1, Number(gb.inTrades) || 5);
    const winHist = gbHistory.slice(-windowSize);
    if (gbMode === 'total') {
      const matchCount = winHist.filter(r => (gbTriggerType === 'losses' ? r === 'L' : gbTriggerType === 'wins' ? r === 'W' : true)).length;
      if (matchCount >= gbThreshold) gbPassed = true;
    } else {
      let maxConsec = 0; let curConsec = 0;
      for (const res of winHist) {
        if ((gbTriggerType === 'losses' && res === 'L') || (gbTriggerType === 'wins' && res === 'W')) {
          curConsec++; if (curConsec > maxConsec) maxConsec = curConsec;
        } else {
          curConsec = 0;
        }
      }
      if (maxConsec >= gbThreshold) gbPassed = true;
    }
  } else {
    let count = 0;
    if (gbTriggerType === 'wins') count = gbMode === 'consec' ? gbConsecW : gbTotalW;
    else if (gbTriggerType === 'losses') count = gbMode === 'consec' ? gbConsecL : gbTotalL;
    else count = gbTotalTrades;
    if (count >= gbThreshold) gbPassed = true;
  }

  if (gbPassed) {
    vps.phase = 'gate_b_real';
    vps.inGateBCycle = true;
    vps.gateBConsecWins = 0;
    vps.gateBConsecLosses = 0;
    vps.gateBTotalWins = 0;
    vps.gateBTotalLosses = 0;
    vps.gateBTotalTrades = 0;
    vps.gateBHistory = [];
    vps.gateBRealConsecWins = 0;
    vps.gateBRealConsecLosses = 0;
    vps.gateBRealTotalWins = 0;
    vps.gateBRealTotalLosses = 0;
    vps.gateBRealTotalTrades = 0;

    useDerivStore.getState().setVirtualSettings({
      isVirtualMode: false,
    });

    const successMsg = `⚡ Gate B Confirmed (${gbThreshold} ${gbMode === 'consec' ? 'consecutive ' : 'total '}${gbTriggerType})! Switched to REAL mode.`;
    get().addJournal('switcher', 'Gate B Met → REAL', successMsg);
    set({
      botStatusMsg: successMsg,
      virtualPatternStatus: {
        phase: 'gate_b_real',
        currentBoxIndex: 0,
        lockedSymbol: vps.lockedSymbol || (eng.lockState.locked ? eng.lockState.symbol : null),
        ticksWaited: 0,
        timeout: 0,
        inGateBCycle: true,
        gateBConsecWins: 0,
        gateBConsecLosses: 0,
        gateBTotalWins: 0,
        gateBTotalLosses: 0,
        gateBTotalTrades: 0,
        gateBRealConsecWins: 0,
        gateBRealConsecLosses: 0,
        gateBRealTotalWins: 0,
        gateBRealTotalLosses: 0,
        gateBRealTotalTrades: 0,
      }
    });
  } else {
    const curCount = gbTriggerType === 'wins'
      ? (gbMode === 'consec' ? gbConsecW : gbTotalW)
      : gbTriggerType === 'losses'
      ? (gbMode === 'consec' ? gbConsecL : gbTotalL)
      : gbTotalTrades;
    const inTxt = isWindow ? ` in last ${gb.inTrades || 5} trades` : '';
    const statusMsg = `🔷 Gate B Virtual: Waiting for ${gbThreshold} ${gbMode === 'consec' ? 'streak ' : 'total '}${gbTriggerType}${inTxt} (${curCount}/${gbThreshold}) before REAL`;
    set({
      botStatusMsg: statusMsg,
      virtualPatternStatus: {
        phase: 'gate_b',
        currentBoxIndex: 0,
        lockedSymbol: vps.lockedSymbol || (eng.lockState.locked ? eng.lockState.symbol : null),
        ticksWaited: 0,
        timeout: 0,
        gateBConsecWins: gbConsecW,
        gateBConsecLosses: gbConsecL,
        gateBTotalWins: gbTotalW,
        gateBTotalLosses: gbTotalL,
        gateBTotalTrades: gbTotalTrades,
      }
    });
  }
}

function triggerPatternMatched(
  symbol: string,
  digits: number[],
  get: () => any,
  set: (state: any) => void,
  derivState: any,
  eng: any,
  vpConfig: any
): boolean {
  const vps = eng.virtualPatternState;
  const isGateBEnabled = Boolean(vpConfig.gateB?.enabled);

  if (isGateBEnabled) {
    vps.phase = 'gate_b';
    vps.inGateBCycle = true;
    vps.currentBoxIndex = 0;
    vps.ticksWaited = 0;
    vps.gateBConsecWins = 0;
    vps.gateBConsecLosses = 0;
    vps.gateBTotalWins = 0;
    vps.gateBTotalLosses = 0;
    vps.gateBTotalTrades = 0;
    vps.gateBHistory = [];
    vps.gateBRealConsecWins = 0;
    vps.gateBRealConsecLosses = 0;
    vps.gateBRealTotalWins = 0;
    vps.gateBRealTotalLosses = 0;
    vps.gateBRealTotalTrades = 0;

    const gb = vpConfig.gateB!;
    const gbThresh = Math.max(1, Number(gb.threshold) || 2);
    const gbMode = gb.mode || 'consec';
    const gbType = gb.triggerType || 'losses';
    const inTxt = gb.inEnabled ? ` in last ${gb.inTrades || 5} trades` : '';
    const matchMsg = `⚡ Virtual Pattern Matched on ${symbol}! Gate B Active: Waiting for ${gbThresh} ${gbMode === 'consec' ? 'consecutive ' : 'total '}${gbType}${inTxt} in virtual before REAL.`;
    get().addJournal('switcher', 'Pattern Matched → Gate B Active', matchMsg);
    set({
      botStatusMsg: matchMsg,
      virtualPatternStatus: {
        phase: 'gate_b',
        currentBoxIndex: 0,
        lockedSymbol: vps.lockedSymbol || (eng.lockState.locked ? eng.lockState.symbol : null),
        ticksWaited: 0,
        timeout: 0,
        inGateBCycle: true,
        gateBConsecWins: 0,
        gateBConsecLosses: 0,
        gateBTotalWins: 0,
        gateBTotalLosses: 0,
        gateBTotalTrades: 0,
        gateBRealConsecWins: 0,
        gateBRealConsecLosses: 0,
        gateBRealTotalWins: 0,
        gateBRealTotalLosses: 0,
        gateBRealTotalTrades: 0,
      }
    });
    return false;
  } else {
    vps.currentBoxIndex = 0;
    vps.phase = 'scanning_box1';
    vps.lockedSymbol = null;
    vps.ticksWaited = 0;
    derivState.setVirtualSettings({ isVirtualMode: false });
    const recentDigits = digits.slice(-Math.min(5, digits.length)).join('-');
    const matchMsg = `⚡ Virtual Pattern Matched on ${symbol} (recent: [${recentDigits}])! Switched to REAL mode.`;
    get().addJournal('info', 'Virtual → Real Switched', matchMsg);
    set({
      botStatusMsg: matchMsg,
      virtualPatternStatus: {
        phase: 'scanning_box1',
        currentBoxIndex: 0,
        lockedSymbol: null,
        ticksWaited: 0,
        timeout: 0,
        gateBConsecWins: 0,
        gateBConsecLosses: 0,
        gateBTotalWins: 0,
        gateBTotalLosses: 0,
        gateBTotalTrades: 0,
      }
    });
    return true;
  }
}

function processVirtualSwitcherRealResult(isWin: boolean, get: () => any, set: (state: any) => void) {
  const state = get();
  const aSw = state.adaptiveSwitch;
  if (!aSw?.virtualSwitcher?.enabled) return;

  const vs = aSw.virtualSwitcher;
  if (vs._phase !== 'real') return;

  let rConsecW = vs._rConsecWins || 0;
  let rConsecL = vs._rConsecLosses || 0;
  let rTotalW = vs._rTotalWins || 0;
  let rTotalL = vs._rTotalLosses || 0;
  let rTotalTrades = (vs._rTotalTrades || 0) + 1;

  if (isWin) {
    rConsecW++;
    rConsecL = 0;
    rTotalW++;
  } else {
    rConsecW = 0;
    rConsecL++;
    rTotalL++;
  }

  // ── SCALP MODE LOGIC ────────────────────────────────────────────────────────
  // When Scalp Mode is ON, it overrides the normal return-to-virtual logic.
  if (vs.scalpMode?.enabled) {
    const maxWins = Math.max(1, Number(vs.scalpMode.maxRealWins) || 1);
    const maxLosses = Math.max(1, Number(vs.scalpMode.maxRealLosses) || 1);
    const onLossAfterWin = vs.scalpMode.onLossAfterWin || 'recover_1win';

    // Track first real trade result and recovery state
    const firstTrade = vs._scalpFirstTrade ?? null;
    const newFirstTrade: 'win' | 'loss' = firstTrade !== null ? firstTrade : (isWin ? 'win' : 'loss');
    const newScalpWins = (vs._scalpRealWins || 0) + (isWin ? 1 : 0);
    const newScalpLosses = (vs._scalpRealLosses || 0) + (isWin ? 0 : 1);
    const wasRecovering = Boolean(vs._scalpRecovering);
    let newRecovering = wasRecovering;

    let shouldScalpReturn = false;
    let scalpReason = '';

    if (newFirstTrade === 'loss') {
      // Started with LOSS: wait for any 1 win then switch back (or hit max losses)
      if (isWin) {
        shouldScalpReturn = true;
        scalpReason = '1 win recovery after loss-start';
      } else if (newScalpLosses >= maxLosses) {
        shouldScalpReturn = true;
        scalpReason = `${maxLosses} max losses reached`;
      }
    } else {
      // Started with WIN:
      if (isWin) {
        if (wasRecovering) {
          // We had an intermediate loss and now got 1 win to recover!
          shouldScalpReturn = true;
          scalpReason = '1 win recovery after loss';
        } else if (newScalpWins >= maxWins) {
          shouldScalpReturn = true;
          scalpReason = `${maxWins} max wins reached`;
        }
      } else {
        // A loss occurred after a win
        if (onLossAfterWin === 'exit_immediate') {
          shouldScalpReturn = true;
          scalpReason = 'loss after win-start (immediate exit)';
        } else {
          // 'recover_1win' (default): wait for 1 win to recover loss
          if (newScalpLosses >= maxLosses) {
            shouldScalpReturn = true;
            scalpReason = `${maxLosses} max losses reached`;
          } else {
            newRecovering = true;
            // Do NOT return yet: continue in real mode to recover via martingale/1-win
          }
        }
      }
    }

    if (shouldScalpReturn) {
      // ⚡ SCALP: Return to Virtual
      useDerivStore.getState().setVirtualSettings({
        isVirtualMode: true,
        startVirtualToReal: false,
        startRealToVirtual: false,
        isDoubleVirtual: false,
      });
      const originalMarkets = (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : state.selectedMarkets;
      const vc = vs.virtualContract || { contractType: 'DIGITEVEN', ticks: 1 };
      const virtContract = normalizeContractType(vc.contractType || (vc as any).type || 'DIGITEVEN');
      const virtLabel = TRADE_OPTIONS.find(o => o.value === virtContract)?.label || virtContract;
      const scalpMsg = `⚡ SCALP MODE: ${scalpReason} — Returned to VIRTUAL (${virtLabel}).`;
      get().addJournal('switcher', 'Scalp → Virtual', scalpMsg);
      set({
        selectedMarkets: originalMarkets,
        botStatusMsg: scalpMsg,
        adaptiveSwitch: {
          ...aSw,
          enabled: true,
          virtualSwitcher: {
            ...vs,
            _phase: 'virtual',
            _activeRule: null,
            _activeContract: null,
            _consecWins: 0,
            _consecLosses: 0,
            _totalWins: 0,
            _totalLosses: 0,
            _evalSampleTrades: 0,
            _evalWinsA: 0,
            _evalWinsB: 0,
            _evalFirstWinSide: null,
            _gateBConsecWins: 0,
            _gateBConsecLosses: 0,
            _gateBTotalWins: 0,
            _gateBTotalLosses: 0,
            _gateBTotalTrades: 0,
            _rConsecWins: 0,
            _rConsecLosses: 0,
            _rTotalWins: 0,
            _rTotalLosses: 0,
            _rTotalTrades: 0,
            _scalpFirstTrade: null,
            _scalpRealWins: 0,
            _scalpRealLosses: 0,
            _scalpRecovering: false,
          },
        },
      });
    } else {
      // Still in real, update scalp counters
      set({
        adaptiveSwitch: {
          ...aSw,
          virtualSwitcher: {
            ...vs,
            _rConsecWins: rConsecW,
            _rConsecLosses: rConsecL,
            _rTotalWins: rTotalW,
            _rTotalLosses: rTotalL,
            _rTotalTrades: rTotalTrades,
            _scalpFirstTrade: newFirstTrade,
            _scalpRealWins: newScalpWins,
            _scalpRealLosses: newScalpLosses,
            _scalpRecovering: newRecovering,
          },
        },
      });
    }
    return; // Skip normal return-to-virtual logic
  }
  // ── END SCALP MODE ──────────────────────────────────────────────────────────

  const rawRule = vs.returnToVirtual;
  const retRule = {
    triggerType: (rawRule?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
    mode: (rawRule?.mode || 'consec') as 'consec' | 'total',
    threshold: Math.max(1, Number(rawRule?.threshold) || 3),
  };
  let count = 0;
  if (retRule.triggerType === 'wins') {
    count = retRule.mode === 'consec' ? rConsecW : rTotalW;
  } else if (retRule.triggerType === 'losses') {
    count = retRule.mode === 'consec' ? rConsecL : rTotalL;
  } else {
    count = rTotalTrades;
  }

  if (count >= retRule.threshold) {
    // 🔄 SWITCH BACK TO VIRTUAL TRADING!
    useDerivStore.getState().setVirtualSettings({
      isVirtualMode: true,
      startVirtualToReal: false,
      startRealToVirtual: false,
      isDoubleVirtual: false,
    });
    const originalMarkets = (vs._originalMarkets && vs._originalMarkets.length > 0) ? vs._originalMarkets : state.selectedMarkets;
    const vc = vs.virtualContract || { contractType: 'DIGITEVEN', ticks: 1 };
    const virtContract = normalizeContractType(vc.contractType || (vc as any).type || 'DIGITEVEN');
    const virtLabel = TRADE_OPTIONS.find(o => o.value === virtContract)?.label || virtContract;
    const rMsg = `🎯 Virtual Switcher: Target (${retRule.threshold} ${retRule.mode === 'consec' ? 'consecutive ' : 'total '}${retRule.triggerType}) met! Switched BACK to VIRTUAL (${virtLabel}).`;
    get().addJournal('switcher', 'Returned to Virtual', rMsg);
    set({
      selectedMarkets: originalMarkets,
      botStatusMsg: rMsg,
      adaptiveSwitch: {
        ...aSw,
        enabled: true,
        virtualSwitcher: {
          ...vs,
          returnToVirtual: retRule,
          _phase: 'virtual',
          _activeRule: null,
          _activeContract: null,
          _consecWins: 0,
          _consecLosses: 0,
          _totalWins: 0,
          _totalLosses: 0,
          _evalSampleTrades: 0,
          _evalWinsA: 0,
          _evalWinsB: 0,
          _evalFirstWinSide: null,
          _gateBConsecWins: 0,
          _gateBConsecLosses: 0,
          _gateBTotalWins: 0,
          _gateBTotalLosses: 0,
          _gateBTotalTrades: 0,
          _rConsecWins: 0,
          _rConsecLosses: 0,
          _rTotalWins: 0,
          _rTotalLosses: 0,
          _rTotalTrades: 0,
          _scalpFirstTrade: null,
          _scalpRealWins: 0,
          _scalpRealLosses: 0,
          _scalpRecovering: false,
        },
      },
    });
  } else {
    set({
      adaptiveSwitch: {
        ...aSw,
        virtualSwitcher: {
          ...vs,
          returnToVirtual: retRule,
          _rConsecWins: rConsecW,
          _rConsecLosses: rConsecL,
          _rTotalWins: rTotalW,
          _rTotalLosses: rTotalL,
          _rTotalTrades: rTotalTrades,
        },
      },
    });
  }
}

function resolveRound(roundId: string, stratId: string, get: () => any, set: (state: any) => void) {
  const rs = eng.roundState[roundId];
  if (!rs) return;

  const { wonCount, lostCount, netProfit, baseStake, isVirtual, symbol, dualMode } = rs;

  // If no trades actually settled (e.g. all orders errored or rejected by Deriv),
  // DO NOT treat as a win and DO NOT reset the martingale ladder!
  if (wonCount === 0 && lostCount === 0) {
    delete eng.roundState[roundId];
    return;
  }

  const isRoundWin = netProfit >= 0;

  // ── Dual-mode split result ────────────────────────────────────────────────
  // In dual mode (2 contracts, same entry), only count as a loss when BOTH lose.
  // If exactly one wins and one loses it's a push — no martingale, no win/loss stat.
  const isDualPush = dualMode && wonCount > 0 && lostCount > 0;

  // 1. Martingale / Compounding update (only once per round!)
  const ss = eng.strategyState['__global__'];
  const isCompounding = useDerivStore.getState().compoundProfits;
  if (ss) {
    if (isDualPush) {
      // Push (1W+1L): one contract offset the other — treat as a win for martingale/compounding.
      ss.totalProfit += netProfit;
      if (!isVirtual) {
        ss.lossCount = 0;
        if (isCompounding) {
          // Compound: add profit to current stake
          const raw = ss.currentStake + netProfit;
          ss.currentStake = Math.max(baseStake, Math.round(raw * 100) / 100);
        } else {
          ss.currentStake = Math.round(baseStake * 100) / 100;
        }
      }
    } else if (isRoundWin) {
      if (!isVirtual) {
        ss.won++; ss.totalProfit += netProfit; ss.lossCount = 0;
        if (isCompounding) {
          // Compound: current stake + profit earned becomes next stake
          const raw = ss.currentStake + netProfit;
          ss.currentStake = Math.max(baseStake, Math.round(raw * 100) / 100);
        } else {
          ss.currentStake = Math.round(baseStake * 100) / 100;
        }
        get().strategies.forEach((strat: Strategy) => { eng.patternPos[strat.id] = 0; });
      } else {
        ss.won++; ss.totalProfit += netProfit;
        get().strategies.forEach((strat: Strategy) => { eng.patternPos[strat.id] = 0; });
      }
    } else {
      if (!isVirtual) {
        ss.lost++; ss.totalProfit += netProfit; ss.lossCount++;
        if (isCompounding) {
          // On loss in compounding mode: reset stake to baseStake and reset loss count
          ss.currentStake = Math.round(baseStake * 100) / 100;
          ss.lossCount = 0;
        } else if (get().isMartingaleEnabled !== false && (get().tradingMode === 'continuous' || get().tradingMode === 'target')) {
          const rawNextStake = ss.currentStake * parseFloat(get().martingale || '2.1');
          const maxMartingaleCap = baseStake * Math.pow(parseFloat(get().martingale || '2.1'), 10);
          const nextStake = Math.round(Math.min(rawNextStake, maxMartingaleCap) * 100) / 100;

          // Check if balance is available to support the next martingale stake
          const account = useDerivStore.getState().account;
          const balance = account?.balance;
          // NOTE: balance===0 is transient (reconnect/stake-deduction) — only halt on confirmed positive balance.
          if (balance !== undefined && balance !== null && !isNaN(balance) && balance > 0 && nextStake > balance) {
            ss.currentStake = nextStake; // Preserve accurate stake, DO NOT reset to base!
            delete eng.roundState[roundId];
            get().stopBot(
              `⛔ Max Martingale / Insufficient Balance: Next stake USD ${nextStake.toFixed(2)} exceeds account balance USD ${balance.toFixed(2)}. Bot stopped to protect remaining funds.`
            );
            return;
          }

          ss.currentStake = nextStake;
        } else {
          ss.currentStake = Math.round(baseStake * 100) / 100;
        }
      } else {
        ss.lost++; ss.totalProfit += netProfit;
      }
    }
  }

  // 2. Switcher position advancement (only once per round!)
  const aSwState = get().adaptiveSwitch;
  if (aSwState.enabled && !aSwState.virtualSwitcher?.enabled) {
    if (aSwState.mode === 'adaptive') {
      const ac = aSwState.adaptiveContracts || {
        contractA: { type: 'DIGITEVEN', barrier: 4, ticks: 5 },
        contractB: { type: 'DIGITODD', barrier: 4, ticks: 5 },
        activeSide: 'A',
        startSide: 'A',
      };
      let curSide = ac.activeSide || ac.startSide || 'A';

      if (isRoundWin || isDualPush) {
        // WIN or PUSH: Continue on current winning side!
      } else {
        // LOSS: Instantly inter-switch to opposite side!
        curSide = curSide === 'A' ? 'B' : 'A';
        useBotStore.getState().setAdaptiveSwitch({
          ...aSwState,
          adaptiveContracts: { ...ac, activeSide: curSide },
        });
      }

      const activeCfg = curSide === 'A' ? (ac.contractA || { type: 'DIGITEVEN' }) : (ac.contractB || { type: 'DIGITODD' });
      const lbl = TRADE_OPTIONS.find(o => o.value === activeCfg.type)?.label || activeCfg.type;
      const pushTag = isDualPush ? ' ⇌ PUSH' : '';
      set({ adaptiveLiveStatus: `⚡ ADAPTIVE: ${lbl} (Side ${curSide})${pushTag} [Auto-Switch on Loss]` });
    } else if (aSwState.mode === 'manual') {
      const mc = aSwState.manualContracts || {
        contractA: { type: 'DIGITEVEN', barrier: 4, ticks: 1 },
        contractB: { type: 'DIGITODD', barrier: 4, ticks: 1 },
        activeSide: 'A',
        startSide: 'A',
      };
      const curSide = mc.activeSide || mc.startSide || 'A';
      const list = getManualContractList(mc);
      const activeCfg = list.find(c => c.id === curSide) || (curSide === 'B' ? mc.contractB : mc.contractA) || { type: 'DIGITEVEN' };
      const lbl = TRADE_OPTIONS.find(o => o.value === activeCfg.type)?.label || activeCfg.type;
      const barText = activeCfg.barrier !== undefined && needsBarrier(activeCfg.type) ? ` ${activeCfg.barrier}` : '';
      set({ adaptiveLiveStatus: `🎛️ MANUAL: ${lbl}${barText} [Side ${curSide}]` });
    } else if (aSwState.steps.length > 0) {
      const pos = eng.adaptivePos;
      // Clamp index
      if (pos.stepIndex >= aSwState.steps.length) { pos.stepIndex = 0; pos.repCount = 0; }
      const curStepCfg = aSwState.steps[pos.stepIndex];
      if (curStepCfg) {
        // Advance on a clean win OR a dual-push (push resets to Step 1 like a win)
        if (isRoundWin || isDualPush) {
          if (isDualPush) {
            // Push: reset switcher back to Step 1 (stake already reset to base above)
            pos.stepIndex = 0;
            pos.repCount  = 0;
          } else {
            pos.repCount++;
            if (pos.repCount >= curStepCfg.reps) {
              pos.repCount  = 0;
              pos.stepIndex = (pos.stepIndex + 1) % aSwState.steps.length;
            }
          }
        }
        // On loss: retry same step/rep

        const nextStep  = aSwState.steps[pos.stepIndex] ?? aSwState.steps[0];
        const tradesList = nextStep.trades && nextStep.trades.length > 0 ? nextStep.trades : [{ contractType: nextStep.contractType || 'DIGITEVEN', count: 1 }];
        const nextLabel = tradesList.map((t: any) => {
          const lbl = TRADE_OPTIONS.find(o => o.value === t.contractType)?.label || t.contractType;
          return t.count > 1 ? `${lbl} (x${t.count})` : lbl;
        }).join(' + ');
        const pushTag = isDualPush ? ' ⇌ PUSH' : '';
        set({ adaptiveLiveStatus: `${nextLabel}${pushTag} [Step ${pos.stepIndex + 1}, ${pos.repCount + 1}/${nextStep.reps}]` });
      }
    }
  }

  // 3. Virtual Switcher Real Trade Result Processing
  if (!isVirtual) {
    processVirtualSwitcherRealResult(isRoundWin, get, set);
  }

  // 4. Double Virtual Mode: check real trade completion in Stage B
  const vsV = useDerivStore.getState().virtualSettings;
  if (!isVirtual && vsV.startVirtualToReal && vsV.isDoubleVirtual && vsV.vDoubleStage === 'B' && !aSwState.virtualSwitcher?.enabled) {
    const completedReps = (vsV.vStageBCompletedReps || 0) + 1;
    const targetReps = vsV.vStageBReps || 1;
    if (completedReps < targetReps) {
      useDerivStore.getState().setVirtualSettings({
        isVirtualMode: true,
        vStageBCompletedReps: completedReps,
        vConsecWinsB: 0,
        vConsecLossesB: 0,
        vVirtualWinsB: 0,
        vVirtualLossesB: 0,
        vResultHistoryB: [],
      });
      set({ botStatusMsg: `⚡ Double Virt: Real Trade (${completedReps}/${targetReps}) finished. Returning to Virtual for Stage B Gate.` });
    } else {
      useDerivStore.getState().setVirtualSettings({
        isVirtualMode: true,
        vDoubleStage: 'B', // Perpetual Stage B!
        vStageBCompletedReps: 0,
        vConsecWinsB: 0,
        vConsecLossesB: 0,
        vVirtualWinsB: 0,
        vVirtualLossesB: 0,
        vResultHistoryB: [],
      });
      set({ botStatusMsg: `⚡ Double Virt: Stage B Reps Completed (${completedReps}/${targetReps})! Remaining in Stage B execution cycle.` });
    }
  }

  // 4. Clear roundState
  delete eng.roundState[roundId];

  // If this was real mode, update the status message
  if (!isVirtual) {
    const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
    const resultLabel = isDualPush ? '⇌ PUSH' : isRoundWin ? '✓ WON' : '✕ LOST';
    const logType: JournalLog['type'] = isRoundWin ? 'success' : isDualPush ? 'info' : 'warn';
    const curStats = get().globalStats;
    const curPnl = curStats.totalProfit + netProfit;
    get().addJournal(
      logType,
      isVirtual ? `Virtual Trade ${resultLabel}` : `Real Trade ${resultLabel}`,
      `${mLabel} | Profit: ${netProfit >= 0 ? '+' : ''}$${netProfit.toFixed(2)} USD${!isVirtual ? ` | Total P/L: ${curPnl >= 0 ? '+' : ''}$${curPnl.toFixed(2)} USD` : ''}`
    );
    set({
      botStatusMsg: `Round done on ${mLabel}. ${resultLabel} (${netProfit >= 0 ? '+' : ''}${netProfit.toFixed(2)} USD)`,
    });
  }
}

// Exported set of requestIds placed by the bot — lets the UI read from Deriv store directly (instant)
export const botTradeIds = new Set<string>();

// ───────────────────────────────────────────────────────────────────────────
// STORE INTERFACE
// ───────────────────────────────────────────────────────────────────────────

interface BotStoreState {
  // ── Persisted settings ─────────────────────────────────────────────────────
  stake:          string;
  targetProfit:   string;
  targetProfitMode: 'profit' | 'wins';
  stopLoss:       string;
  stopLossMode:   'loss' | 'losses';
  martingale:     string;
  isMartingaleEnabled?: boolean;
  tradingMode:    string;
  strategies:     Strategy[];
  selectedMarkets: string[];
  theme:          'dark' | 'light';
  crossMarketDelay: string;
  adaptiveSwitch: AdaptiveSwitch;
  adaptiveLiveStatus: string; // e.g. 'Even [Step 1, 1/2]'
  continuousLock: ContinuousLockConfig;

  // ── Session state (NOT persisted) ─────────────────────────────────────────
  isRunning:    boolean;
  botStatusMsg: string;
  lastSignal:   string;
  tradeLogs:    TradeLog[];
  journalLogs:  JournalLog[];
  globalStats:  { won: number; lost: number; totalProfit: number; totalTrades: number };
  signalFlash:  Record<string, number>;
  virtualPatternStatus?: {
    phase: 'scanning_box1' | 'locked_box2' | 'waiting_next_box' | 'waiting_for_lock' | 'gate_b' | 'gate_b_real';
    currentBoxIndex: number;
    lockedSymbol: string | null;
    ticksWaited: number;
    timeout: number;
    inGateBCycle?: boolean;
    gateBConsecWins?: number;
    gateBConsecLosses?: number;
    gateBTotalWins?: number;
    gateBTotalLosses?: number;
    gateBTotalTrades?: number;
    gateBRealConsecWins?: number;
    gateBRealConsecLosses?: number;
    gateBRealTotalWins?: number;
    gateBRealTotalLosses?: number;
    gateBRealTotalTrades?: number;
  };   // symbol → timestamp of last signal

  // ── Settings setters ───────────────────────────────────────────────────────
  setStake:           (v: string) => void;
  setTargetProfit:    (v: string) => void;
  setTargetProfitMode: (mode: 'profit' | 'wins') => void;
  setStopLoss:        (v: string) => void;
  setStopLossMode:    (mode: 'loss' | 'losses') => void;
  setMartingale:      (v: string) => void;
  setIsMartingaleEnabled: (v: boolean) => void;
  setTradingMode:     (v: string) => void;
  setStrategies:      (s: Strategy[] | ((p: Strategy[]) => Strategy[])) => void;
  setSelectedMarkets: (m: string[] | ((p: string[]) => string[])) => void;
  setTheme:           (theme: 'dark' | 'light') => void;
  setCrossMarketDelay: (v: string) => void;
  setAdaptiveSwitch:  (v: AdaptiveSwitch | ((p: AdaptiveSwitch) => AdaptiveSwitch)) => void;
  setContinuousLock:  (v: ContinuousLockConfig) => void;

  // ── Bot controls ───────────────────────────────────────────────────────────
  startBot:   () => void;
  stopBot:    (reason?: string) => void;
  resetAll:   () => void;
  set_status: (msg: string) => void;

  // ── Log helpers ────────────────────────────────────────────────────────────
  addLog:       (log: TradeLog) => void;
  updateLog:    (id: string, patch: Partial<TradeLog>) => void;
  updateTradeLog: (id: string, patch: Partial<TradeLog>) => void;
  addJournal:   (type: JournalLog['type'], title: string, message: string) => void;
  clearJournal: () => void;

  // ── Internal (called by engine / tradeWS listener) ─────────────────────────
  _runScan:           (symbol: string) => void;
  _handleTradeEvent:  (type: string, data: any) => void;
  _flashSignal:       (symbol: string) => void;
}

// ───────────────────────────────────────────────────────────────────────────
// STORE DEFINITION
// ───────────────────────────────────────────────────────────────────────────

export const useBotStore = create<BotStoreState>()(
  persist(
    (set, get) => ({

      // ── Defaults ─────────────────────────────────────────────────────────────
      stake:           '1',
      targetProfit:    '100',
      targetProfitMode: 'profit',
      stopLoss:        '100',
      stopLossMode:    'loss',
      martingale:      '2.1',
      isMartingaleEnabled: true,
      tradingMode:     'continuous',
      strategies:      [createStrategy(0)],
      selectedMarkets: ['1HZ10V', '1HZ100V'],
      theme:           'dark',
      crossMarketDelay: '1.5',
      adaptiveSwitch:  {
        enabled: false,
        dualMode: false,
        mode: 'sequence',
        manualContracts: {
          contractA: { type: 'DIGITEVEN', barrier: 4, ticks: 1 },
          contractB: { type: 'DIGITODD', barrier: 4, ticks: 1 },
          activeSide: 'A',
          startSide: 'A',
          onSwitchVirtualBehavior: 'stay_virtual',
        },
        steps: [
          { contractType: 'DIGITEVEN', reps: 2 },
          { contractType: 'DIGITODD',  reps: 2 },
        ],
      },
      adaptiveLiveStatus: '',
      continuousLock: {
        enabled: false,
        mode: 'no_recheck',
        tradePattern: [true, false, false, false, true, false, false, false],
        useTradePattern: true,
        lockTPEnabled: false,
        lockTPMode: 'wins',
        lockTP: 3,
        lockSLEnabled: false,
        lockSLMode: 'losses',
        lockSL: 3,
        repeatBoxIndices: undefined,
      },

      isRunning:    false,
      botStatusMsg: 'Ready.',
      lastSignal:   '',
      tradeLogs:    [],
      journalLogs:  [],
      globalStats:  { won: 0, lost: 0, totalProfit: 0, totalTrades: 0 },
      signalFlash:  {},

      // ── Setters ───────────────────────────────────────────────────────────────
      setStake:           (v) => set({ stake: v }),
      setTargetProfit:    (v) => set({ targetProfit: v }),
      setTargetProfitMode: (mode) => set({ targetProfitMode: mode }),
      setStopLoss:        (v) => set({ stopLoss: v }),
      setStopLossMode:    (mode) => set({ stopLossMode: mode }),
      setMartingale:      (v) => set({ martingale: v }),
      setIsMartingaleEnabled: (v) => set({ isMartingaleEnabled: v }),
      setTradingMode:     (v) => set({ tradingMode: v }),
      setStrategies: (s) => set(state => ({
        strategies: typeof s === 'function' ? s(state.strategies) : s,
      })),
      setSelectedMarkets: (m) => set(state => ({
        selectedMarkets: typeof m === 'function' ? m(state.selectedMarkets) : m,
      })),
      setTheme:           (theme) => set({ theme }),
      setCrossMarketDelay: (v) => set({ crossMarketDelay: v }),
      setAdaptiveSwitch:  (v) => set(state => ({
        adaptiveSwitch: typeof v === 'function' ? v(state.adaptiveSwitch) : v,
      })),
      setContinuousLock:  (v) => set({ continuousLock: v }),

      addLog: (log) => {
        const pageId = log.pageId || getActivePageId();
        const logWithPage = { ...log, pageId };
        set(state => ({
          tradeLogs: [logWithPage, ...state.tradeLogs].slice(0, 500),
        }));
      },
      updateLog: (id, patch) => set(state => ({
        tradeLogs: state.tradeLogs.map(l => l.id === id ? { ...l, ...patch } : l),
      })),
      // Alias used by trade-ws.ts (which uses store as `any`)
      updateTradeLog: (id: string, patch: any) => set((state: any) => ({
        tradeLogs: state.tradeLogs.map((l: any) => l.id === id ? { ...l, ...patch } : l),
      })),

      addJournal: (type, title, message) => {
        const time = new Date().toLocaleTimeString([], { hour12: false });
        const entry: JournalLog = {
          id: `j_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
          time,
          timestamp: Date.now(),
          type,
          title,
          message,
        };
        set(state => ({
          journalLogs: [entry, ...(state.journalLogs || [])].slice(0, 300),
        }));
      },
      clearJournal: () => set({ journalLogs: [] }),

      _flashSignal: (symbol) => {
        const ts = Date.now();
        set(state => ({ signalFlash: { ...state.signalFlash, [symbol]: ts } }));
      },


      // ── Bot controls ─────────────────────────────────────────────────────────

      startBot: () => {
        if (typeof window !== 'undefined') {
          localStorage.setItem('laxprime_active_session', 'true');
        }
        // Reset mutable engine state on each start
        eng.strategyState = {};
        eng.cooldown      = {};
        eng.activeTrades.clear();
        eng.activeVirtual = [];
        eng.patternPos    = {};
        eng.retrigger     = {};
        eng.virtualPatternState = {
          phase: 'scanning_box1',
          currentBoxIndex: 0,
          lockedSymbol: null,
          ticksWaited: 0,
          lastTickEpoch: 0,
          gateBConsecWins: 0,
          gateBConsecLosses: 0,
          gateBTotalWins: 0,
          gateBTotalLosses: 0,
          gateBTotalTrades: 0,
          gateBHistory: [],
          inGateBCycle: false,
          gateBRealConsecWins: 0,
          gateBRealConsecLosses: 0,
          gateBRealTotalWins: 0,
          gateBRealTotalLosses: 0,
          gateBRealTotalTrades: 0,
        };
        set({ virtualPatternStatus: undefined });
        eng.waitingForOpposite = {};
        eng.adaptivePos   = { stepIndex: 0, repCount: 0 };
        eng.thenState     = {};
        eng.roundState    = {};
        eng.lastTradeTime = 0;
        eng.eligibilityExpiry = {};
        botTradeIds.clear();
        set({ adaptiveLiveStatus: '' });

        // Reset Virtual Switcher runtime counters
        const curASw = get().adaptiveSwitch;
        const isVSActive = Boolean(curASw?.enabled && curASw?.virtualSwitcher?.enabled);
        if (curASw?.virtualSwitcher) {
          const vsRaw = curASw.virtualSwitcher;
          const safeReturnRule = {
            triggerType: (vsRaw.returnToVirtual?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
            mode: (vsRaw.returnToVirtual?.mode || 'consec') as 'consec' | 'total',
            threshold: Math.max(1, Number(vsRaw.returnToVirtual?.threshold) || 3),
          };
          set({
            adaptiveSwitch: {
              ...curASw,
              enabled: isVSActive ? true : curASw.enabled,
              virtualSwitcher: {
                ...vsRaw,
                returnToVirtual: safeReturnRule,
                _phase: 'virtual',
                _consecWins: 0,
                _consecLosses: 0,
                _totalWins: 0,
                _totalLosses: 0,
                _evalSampleTrades: 0,
                _evalWinsA: 0,
                _evalWinsB: 0,
                _evalFirstWinSide: null,
                _gateBConsecWins: 0,
                _gateBConsecLosses: 0,
                _gateBTotalWins: 0,
                _gateBTotalLosses: 0,
                _gateBTotalTrades: 0,
                _rConsecWins: 0,
                _rConsecLosses: 0,
                _rTotalWins: 0,
                _rTotalLosses: 0,
                _rTotalTrades: 0,
                _activeRule: null,
                _activeContract: null,
                _originalMarkets: undefined,
                _scalpFirstTrade: null,
                _scalpRealWins: 0,
                _scalpRealLosses: 0,
                _scalpRecovering: false,
              },
            },
          });
        }

        // Reset Double Virtual stage to A on bot start and initialize virtual mode if any virtual feature is active
        const vsCurrent = useDerivStore.getState().virtualSettings;
        const isVirtActive = isVSActive || vsCurrent.startVirtualToReal || vsCurrent.isDoubleVirtual || vsCurrent.smartSettings?.enabled || vsCurrent.patternSwitcher?.enabled;
        eng.virtualPatternState = {
          phase: 'scanning_box1',
          currentBoxIndex: 0,
          lockedSymbol: null,
          ticksWaited: 0,
          lastTickEpoch: 0,
          gateBConsecWins: 0,
          gateBConsecLosses: 0,
          gateBTotalWins: 0,
          gateBTotalLosses: 0,
          gateBTotalTrades: 0,
          gateBHistory: [],
          inGateBCycle: false,
          gateBRealConsecWins: 0,
          gateBRealConsecLosses: 0,
          gateBRealTotalWins: 0,
          gateBRealTotalLosses: 0,
          gateBRealTotalTrades: 0,
        };
        const cLock = get().continuousLock;
        const isCLockActive = Boolean(cLock?.enabled);
        set({
          virtualPatternStatus: (vsCurrent.patternSwitcher?.enabled && isCLockActive) ? {
            phase: 'waiting_for_lock',
            currentBoxIndex: 0,
            lockedSymbol: null,
            ticksWaited: 0,
            timeout: 0,
          } : (vsCurrent.patternSwitcher?.enabled ? {
            phase: 'scanning_box1',
            currentBoxIndex: 0,
            lockedSymbol: null,
            ticksWaited: 0,
            timeout: 0,
          } : undefined)
        });
        useDerivStore.getState().setVirtualSettings({
          isVirtualMode: isVirtActive ? true : vsCurrent.isVirtualMode,
          startVirtualToReal: isVSActive ? false : vsCurrent.startVirtualToReal,
          startRealToVirtual: isVSActive ? false : vsCurrent.startRealToVirtual,
          isDoubleVirtual: isVSActive ? false : vsCurrent.isDoubleVirtual,
          vDoubleStage: 'A',
          vStageBCompletedReps: 0,
          vConsecWinsB: 0,
          vConsecLossesB: 0,
          vVirtualWinsB: 0,
          vVirtualLossesB: 0,
          vSmartStage: 1,
          vSmartCount: 0,
          virtualWins: 0,
          virtualLosses: 0,
          vConsecWins: 0,
          vConsecLosses: 0,
          realWins: 0,
          realLosses: 0,
          rConsecWins: 0,
          rConsecLosses: 0,
          vResultHistory: [],
          vResultHistoryB: [],
        });

        // Proactively connect/ensure the trade socket is open
        if (typeof window !== 'undefined') {
          tradeWS.connect();
          // Defensively ensure the socket event listener is bound to the latest store
          tradeWS.offEvent(onTradeWSEvent);
          tradeWS.onEvent(onTradeWSEvent);
        }

        const curState = get();
        const activeStrats = curState.strategies.filter(s => (s as any).active !== false);
        const goalText = curState.tradingMode === 'once'
          ? '1 Trade Only'
          : curState.targetProfitMode === 'wins'
          ? `${curState.targetProfit} Wins TP / ${curState.stopLossMode === 'losses' ? curState.stopLoss + ' Losses SL' : '$' + curState.stopLoss + ' SL'}`
          : `$${curState.targetProfit} TP / ${curState.stopLossMode === 'losses' ? curState.stopLoss + ' Losses SL' : '-$' + curState.stopLoss + ' SL'}`;
        const martText = curState.isMartingaleEnabled !== false ? `${curState.martingale}x` : 'OFF';
        get().addJournal('info', 'Bot Started', `Stake: $${curState.stake} | Mode: ${curState.tradingMode} (${goalText}) | Martingale: ${martText} | ${activeStrats.length} strats on ${curState.selectedMarkets.length} mkts`);

        set({
          isRunning: true,
          botStatusMsg: 'Running. Waiting for conditions...',
          lastSignal: '',
          globalStats: { won: 0, lost: 0, totalProfit: 0, totalTrades: 0 },
        });

        eng.lockState = {
          locked: false,
          stratId: null,
          stratIndex: -1,
          symbol: null,
          patternIndex: 0,
          initialTriggered: false,
          lockWins: 0,
          lockLosses: 0,
          lockProfit: 0,
        };
        eng.patternPos = {};

        // Clear RSI Signal engine state so each bot run starts with fresh candle history
        const strats = get().strategies;
        strats.forEach(s => {
          s.conditions.forEach(c => {
            if (c.type === 'RSI_SIGNAL') {
              get().selectedMarkets.forEach((sym: string) => {
                resetRsiSignalState(`${sym}__${c.id}`);
              });
            }
          });
        });

        // Register the onTick listener ONCE (idempotent across navigation)
        if (!_onTickUnsub) {
          _onTickUnsub = useScannerStore.getState().onTick((symbol) => {
            get()._runScan(symbol);
          });
        }
      },

      stopBot: (reason?: string) => {
        eng.lockState = {
          locked: false,
          stratId: null,
          stratIndex: -1,
          symbol: null,
          patternIndex: 0,
          initialTriggered: false,
          lockWins: 0,
          lockLosses: 0,
          lockProfit: 0,
        };
        eng.thenState = {};
        eng.waitingForOpposite = {};
        eng.eligibilityExpiry = {};

        const wasRunning = get().isRunning;
        if (wasRunning || reason) {
          const stopMsg = reason || 'Bot stopped manually by user.';
          const isSuccess = /target|win|tp/i.test(stopMsg);
          const isLoss = /stop\s*loss/i.test(stopMsg);
          const isMart = /martingale|balance|capital/i.test(stopMsg);
          const logType: JournalLog['type'] = isSuccess ? 'success' : isLoss ? 'warn' : isMart ? 'error' : 'stop';
          get().addJournal(logType, 'Bot Stopped', stopMsg);
        }

        if (typeof window !== 'undefined') {
          localStorage.removeItem('laxprime_active_session');
        }
        set({ isRunning: false, botStatusMsg: reason ? `Stopped: ${reason}` : 'Bot stopped.' });
      },

      resetAll: () => {
        if (typeof window !== 'undefined') {
          localStorage.removeItem('laxprime_active_session');
        }
        get().stopBot('Reset clicked');
        get().addJournal('info', 'Session Reset', 'All trade logs and session stats cleared.');
        eng.strategyState = {};
        eng.cooldown      = {};
        eng.activeTrades.clear();
        eng.activeVirtual = [];
        eng.patternPos    = {};
        eng.lockState     = {
          locked: false,
          stratId: null,
          stratIndex: -1,
          symbol: null,
          patternIndex: 0,
          initialTriggered: false,
          lockWins: 0,
          lockLosses: 0,
          lockProfit: 0,
        };
        eng.thenState     = {};
        eng.retrigger     = {};
        eng.eligibilityExpiry = {};

        eng.waitingForOpposite = {};
        eng.lastTradeTime = 0;
        botTradeIds.clear();
        const vsCurrent = useDerivStore.getState().virtualSettings;
        const isVirtActive = Boolean(
          vsCurrent.startVirtualToReal ||
          vsCurrent.isDoubleVirtual ||
          vsCurrent.smartSettings?.enabled ||
          vsCurrent.patternSwitcher?.enabled
        );
        useDerivStore.getState().setVirtualSettings({
          isVirtualMode: isVirtActive ? true : vsCurrent.isVirtualMode,
          vDoubleStage: 'A',
          vStageBCompletedReps: 0,
          vConsecWinsB: 0,
          vConsecLossesB: 0,
          vVirtualWinsB: 0,
          vVirtualLossesB: 0,
          vSmartStage: 1,
          vSmartCount: 0,
          virtualWins: 0,
          virtualLosses: 0,
          vConsecWins: 0,
          vConsecLosses: 0,
          realWins: 0,
          realLosses: 0,
          rConsecWins: 0,
          rConsecLosses: 0,
          vResultHistory: [],
          vResultHistoryB: [],
        });
        eng.virtualPatternState = {
          phase: 'scanning_box1',
          currentBoxIndex: 0,
          lockedSymbol: null,
          ticksWaited: 0,
          lastTickEpoch: 0,
          gateBConsecWins: 0,
          gateBConsecLosses: 0,
          gateBTotalWins: 0,
          gateBTotalLosses: 0,
          gateBTotalTrades: 0,
          gateBHistory: [],
          inGateBCycle: false,
          gateBRealConsecWins: 0,
          gateBRealConsecLosses: 0,
          gateBRealTotalWins: 0,
          gateBRealTotalLosses: 0,
          gateBRealTotalTrades: 0,
        };
        const cLock = get().continuousLock;
        const isCLockActive = Boolean(cLock?.enabled);
        set({
          virtualPatternStatus: (vsCurrent.patternSwitcher?.enabled && isCLockActive) ? {
            phase: 'waiting_for_lock',
            currentBoxIndex: 0,
            lockedSymbol: null,
            ticksWaited: 0,
            timeout: 0,
          } : undefined
        });
        eng.lastTradeTime = 0;
        botTradeIds.clear();
        // Only clear session data — stake, targetProfit, stopLoss, martingale
        // and tradingMode are intentionally preserved across resets.
        set({
          tradeLogs:    [],
          globalStats:  { won: 0, lost: 0, totalProfit: 0, totalTrades: 0 },
          botStatusMsg: 'Ready.',
          lastSignal:   '',
          signalFlash:  {},
        });
      },


      set_status: (msg: string) => set({ botStatusMsg: msg }),

      // ── Core scan engine ─────────────────────────────────────────────────────

      _runScan: (symbol: string) => {
        const state = get();
        if (!state.isRunning) return;
        if (!state.selectedMarkets.includes(symbol)) return;

        const derivState = useDerivStore.getState();
        let isVirtual    = derivState.virtualSettings.isVirtualMode;
        // For real mode: we allow scanning even if not yet authorized — trades queue up
        // and retry until the socket is ready. Only block if we have no token at all.
        if (!isVirtual && !derivState.account?.token && !derivState.token) return;

        const now      = Date.now();
        const baseStake = parseFloat(state.stake) || 0.35;
        const { strategies, martingale, tradingMode, targetProfit, stopLoss } = state;
        const account  = derivState.account;

        // ── Settle pending virtual trades for this symbol ─────────────────────
        const remaining: any[] = [];
        const resolved:  any[] = [];

        for (const vt of eng.activeVirtual) {
          if (vt.symbol !== symbol) { remaining.push(vt); continue; }
          const regime = useScannerStore.getState().marketRegimes[symbol];
          if (!regime) { remaining.push(vt); continue; }
          const lastEpoch = regime.lastEpoch || 0;
          if (lastEpoch <= vt.lastEpoch) { remaining.push(vt); continue; }

          vt.ticksCount++;
          vt.lastEpoch = lastEpoch;

          const _vScanInst = getScannerInstance(symbol);
          const rDigits  = (_vScanInst?.getDigits()  || []) as number[];
          const rQuotes  = (_vScanInst?.getQuotes()  || []) as number[];
          const exitDigit = rDigits[rDigits.length - 1] ?? 0;
          const exitPrice = rQuotes[rQuotes.length - 1] ?? 0;
          const prevPrice = rQuotes[rQuotes.length - 2] ?? vt.entryPrice;

          // Deriv Early Knockout: RUNHIGH loses immediately if tick <= prev; RUNLOW loses immediately if tick >= prev
          let isEarlyKnockout = false;
          if (vt.contractType === 'RUNHIGH' && exitPrice <= prevPrice) {
            isEarlyKnockout = true;
          } else if (vt.contractType === 'RUNLOW' && exitPrice >= prevPrice) {
            isEarlyKnockout = true;
          }

          if (isEarlyKnockout) {
            resolved.push({ ...vt, isWin: false, exitDigit, exitPrice });
            continue;
          }

          if (vt.ticksCount >= vt.duration) {
            let win = false;
            const cType = normalizeContractType(vt.contractType);
            switch (cType) {
              case 'DIGITEVEN':  win = exitDigit % 2 === 0; break;
              case 'DIGITODD':   win = exitDigit % 2 !== 0; break;
              case 'DIGITOVER':  win = exitDigit > (vt.barrier ?? 4); break;
              case 'DIGITUNDER': win = exitDigit <= (vt.barrier ?? 4); break;
              case 'DIGITMATCH': win = exitDigit === (vt.barrier ?? 0); break;
              case 'DIGITDIFF':  win = exitDigit !== (vt.barrier ?? 0); break;
              case 'CALL':       win = exitPrice > vt.entryPrice; break;
              case 'PUT':        win = exitPrice < vt.entryPrice; break;
              case 'RUNHIGH': {
                // Survived all ticks strictly rising
                const priceSlice = rQuotes.slice(-(vt.duration + 1));
                win = priceSlice.length >= vt.duration + 1 &&
                      priceSlice.every((q, i) => i === 0 || q > priceSlice[i - 1]);
                break;
              }
              case 'RUNLOW': {
                // Survived all ticks strictly falling
                const priceSlice = rQuotes.slice(-(vt.duration + 1));
                win = priceSlice.length >= vt.duration + 1 &&
                      priceSlice.every((q, i) => i === 0 || q < priceSlice[i - 1]);
                break;
              }
              default:
                win = exitDigit % 2 === 0;
                break;
            }
            resolved.push({ ...vt, isWin: win, exitDigit, exitPrice });
          } else {
            remaining.push(vt);
          }
        }
        eng.activeVirtual = remaining;

        for (const rt of resolved) {
          const { requestId: vtId, stratId, symbol: vtSym, stake: vtStake, isWin, exitDigit, exitPrice, contractType: vtContractType, roundId } = rt;
          const resultProfit = isWin ? vtStake * 0.95 : -vtStake;

          // For RUNHIGH/RUNLOW and CALL/PUT show full price as exit spot, for digits show last digit
          const isFullSpotVirt = vtContractType === 'RUNHIGH' || vtContractType === 'RUNLOW' ||
                                 vtContractType === 'CALL' || vtContractType === 'PUT';
          const exitSpotDisplay = isFullSpotVirt ? String(exitPrice) : String(exitDigit);

          // Update virtual log with exit spot and final result
          get().updateLog(vtId, {
            result:   isWin ? 'VIRT WON' : 'VIRT LOST',
            profit:   resultProfit,
            exitSpot: exitSpotDisplay,
          });

          if (roundId && eng.roundState[roundId]) {
            const rs = eng.roundState[roundId];
            rs.finishedCount++;
            rs.netProfit += resultProfit;
            if (isWin) rs.wonCount++; else rs.lostCount++;

            if (rs.finishedCount === rs.totalCount) {
              resolveRound(roundId, stratId, get, set);
            }
          } else {
            // Legacy / fallback if no roundId
            const ss = eng.strategyState['__global__'];
            if (ss) {
              if (isWin) {
                ss.won++; ss.totalProfit += resultProfit;
                get().strategies.forEach((strat: Strategy) => { eng.patternPos[strat.id] = 0; });
              } else {
                ss.lost++; ss.totalProfit += resultProfit;
              }
            }
          }

          eng.cooldown[`${stratId}_${vtSym}`] = now;
          eng.lastTradeTime = now;
        }

        // ── Virtual streak tracking & stop-limit checks (once per round) ────────
        // Run AFTER all contracts in each round settle so that dual-mode pushes
        // (1 win + 1 loss in the same round) don't corrupt the streak counters.
        const settledRoundIds = new Set<string>();
        for (const rt of resolved) {
          // A round is fully settled when resolveRound deleted it from eng.roundState
          if (rt.roundId && !eng.roundState[rt.roundId]) {
            settledRoundIds.add(rt.roundId);
          }
        }

        for (const roundId of settledRoundIds) {
          const roundContracts = resolved.filter((r: any) => r.roundId === roundId);
          const roundWon  = roundContracts.filter((r: any) =>  r.isWin).length;
          const roundLost = roundContracts.filter((r: any) => !r.isWin).length;
          // Dual push (1W+1L): treat as a WIN — reset loss streak (mirrors real mode)
          const isDualRoundPush = roundContracts.length >= 2 && roundWon > 0 && roundLost > 0;
          // Dual both-loss: counts as exactly 1 loss, not 2
          const isDualBothLoss  = roundContracts.length >= 2 && roundLost === roundContracts.length;

          const vsV = useDerivStore.getState().virtualSettings;
          let { vConsecWins, vConsecLosses, virtualWins, virtualLosses, vConsecWinsB = 0, vConsecLossesB = 0, vVirtualWinsB = 0, vVirtualLossesB = 0 } = vsV;

          if (isDualRoundPush) {
            vConsecWins++; vConsecLosses = 0; virtualWins++;
          } else if (isDualBothLoss) {
            vConsecWins = 0; vConsecLosses++; virtualLosses++;
          } else if (roundWon >= roundLost) {
            vConsecWins++; vConsecLosses = 0; virtualWins += roundWon;
          } else {
            vConsecWins = 0; vConsecLosses++; virtualLosses += roundLost;
          }

          // Evaluate Smart Analysis Pattern
          let smartMatched = false;
          const smart = vsV.smartSettings;
          const isRoundWinB = isDualRoundPush || roundWon >= roundLost;
          const curPhaseB = get().adaptiveSwitch?.virtualSwitcher?._phase || 'virtual';
          if (curPhaseB === 'virtual') {
            const firstRc = roundContracts[0];
            const tradeOutcome = firstRc ? {
              exitDigit: firstRc.exitDigit,
              exitPrice: firstRc.exitPrice,
              entryPrice: firstRc.entryPrice,
            } : undefined;
            processVirtualSwitcherResult(isRoundWinB, get, set, tradeOutcome);
          } else if (curPhaseB === 'gate_b') {
            processGateBResult(isRoundWinB, get, set);
          }
          processPatternGateBResult(isRoundWinB, get, set);
          const currentRes: 'W' | 'L' = isRoundWinB ? 'W' : 'L';
          const newHistory: ('W' | 'L')[] = [...(vsV.vResultHistory || []), currentRes].slice(-50);

          if (smart?.enabled) {
            if (smart.type === 'sequence' && smart.sequence) {
              const seq = smart.sequence;
              const step1Req = seq.step1Type === 'Wins' ? 'W' : 'L';
              const step2Req = seq.step2Type === 'Wins' ? 'W' : 'L';
              let vSmartStage = vsV.vSmartStage || 1;
              let vSmartCount = vsV.vSmartCount || 0;

              if (vSmartStage === 1) {
                let step1Met = false;
                if (seq.step1Mode === 'consecutive') {
                  const streak = step1Req === 'W' ? vConsecWins : vConsecLosses;
                  if (streak >= seq.step1Qty) step1Met = true;
                } else {
                  if (currentRes === step1Req) vSmartCount++;
                  if (vSmartCount >= seq.step1Qty) step1Met = true;
                }
                if (step1Met) { vSmartStage = 2; vSmartCount = 0; }
              } else {
                let step2Met = false; let step2Failed = false;
                if (seq.step2Mode === 'consecutive') {
                  if (currentRes === step2Req) {
                    vSmartCount++;
                    if (vSmartCount >= seq.step2Qty) step2Met = true;
                  } else { step2Failed = true; }
                } else {
                  if (currentRes === step2Req) vSmartCount++;
                  if (vSmartCount >= seq.step2Qty) step2Met = true;
                  if (currentRes === step1Req) step2Failed = true;
                }
                if (step2Met) {
                  smartMatched = true;
                  vSmartStage = 1;
                  vSmartCount = 0;
                } else if (step2Failed) {
                  vSmartStage = 1;
                  if (seq.step1Mode === 'consecutive') {
                    const streak = step1Req === 'W' ? vConsecWins : vConsecLosses;
                    if (streak >= seq.step1Qty) {
                      vSmartStage = 2;
                      vSmartCount = 0;
                    } else {
                      vSmartCount = 0;
                    }
                  } else {
                    vSmartCount = (currentRes === step1Req) ? 1 : 0;
                  }
                }
              }
              useDerivStore.getState().setVirtualSettings({ vSmartStage, vSmartCount });
            } else if (smart.type === 'alternating' && smart.alternating) {
              const count = smart.alternating.count || 2;
              const reqLength = count * 2;
              if (newHistory.length >= reqLength) {
                const pattern = newHistory.slice(-reqLength);
                let isAlt = true;
                for (let i = 0; i < pattern.length - 1; i++) {
                  if (pattern[i] === pattern[i + 1]) { isAlt = false; break; }
                }
                if (isAlt) smartMatched = true;
              }
            }
          }

          let newVirtMode = vsV.isVirtualMode;
          let vDoubleStage = vsV.vDoubleStage || 'A';
          let vStageBCompletedReps = vsV.vStageBCompletedReps || 0;

          const isVirtSystemActive = (vsV.startVirtualToReal || vsV.isDoubleVirtual || vsV.smartSettings?.enabled) && !(get().adaptiveSwitch?.enabled && get().adaptiveSwitch?.virtualSwitcher?.enabled) && !vsV.patternSwitcher?.enabled;
          if (isVirtSystemActive) {
            if (!vsV.isDoubleVirtual) {
              let thresholdPassed = false;
              if (vsV.startVirtualToReal) {
                const threshold = Math.max(1, Number(vsV.vThreshold) || 1);
                const mode = vsV.vTriggerMode ?? 'consec';
                const type = vsV.vTriggerType ?? 'losses';
                const isWindowEnabled = Boolean(vsV.vInEnabled);
                if (isWindowEnabled) {
                  const windowSize = Math.max(1, Number(vsV.vInTrades) || 5);
                  const windowHistory = newHistory.slice(-windowSize);
                  if (mode === 'total') {
                    const matchCount = windowHistory.filter(r => (type === 'losses' ? r === 'L' : r === 'W')).length;
                    if (matchCount >= threshold) thresholdPassed = true;
                  } else {
                    let maxConsec = 0;
                    let curConsec = 0;
                    for (const res of windowHistory) {
                      if ((type === 'losses' && res === 'L') || (type === 'wins' && res === 'W')) {
                        curConsec++;
                        if (curConsec > maxConsec) maxConsec = curConsec;
                      } else {
                        curConsec = 0;
                      }
                    }
                    if (maxConsec >= threshold) thresholdPassed = true;
                  }
                } else {
                  const streak = type === 'losses' ? vConsecLosses : vConsecWins;
                  const val = mode === 'total' ? (type === 'losses' ? virtualLosses : virtualWins) : streak;
                  if (val >= threshold) thresholdPassed = true;
                }
              }

              if (smartMatched || thresholdPassed) {
                newVirtMode = false;
                set({ botStatusMsg: `Virtual condition met (${smartMatched ? 'Smart Pattern' : `Threshold [${vsV.vThreshold}]`})! Switching to REAL.` });
              }
            } else {
              // ── Double Virtual Mode (2-Stage Cascade) ─────────────────────
              if (vDoubleStage === 'A') {
                let thresholdPassedA = false;
                if (vsV.startVirtualToReal) {
                  const thresholdA = Math.max(1, Number(vsV.vThreshold) || 1);
                  const modeA = vsV.vTriggerMode ?? 'consec';
                  const typeA = vsV.vTriggerType ?? 'losses';
                  const isWindowEnabledA = Boolean(vsV.vInEnabled);
                  if (isWindowEnabledA) {
                    const windowSize = Math.max(1, Number(vsV.vInTrades) || 5);
                    const windowHistory = newHistory.slice(-windowSize);
                    if (modeA === 'total') {
                      const matchCount = windowHistory.filter(r => (typeA === 'losses' ? r === 'L' : r === 'W')).length;
                      if (matchCount >= thresholdA) thresholdPassedA = true;
                    } else {
                      let maxConsec = 0;
                      let curConsec = 0;
                      for (const res of windowHistory) {
                        if ((typeA === 'losses' && res === 'L') || (typeA === 'wins' && res === 'W')) {
                          curConsec++;
                          if (curConsec > maxConsec) maxConsec = curConsec;
                        } else {
                          curConsec = 0;
                        }
                      }
                      if (maxConsec >= thresholdA) thresholdPassedA = true;
                    }
                  } else {
                    const streak = typeA === 'losses' ? vConsecLosses : vConsecWins;
                    const valA = modeA === 'total' ? (typeA === 'losses' ? virtualLosses : virtualWins) : streak;
                    if (valA >= thresholdA) thresholdPassedA = true;
                  }
                }

                if (smartMatched || thresholdPassedA) {
                  vDoubleStage = 'B';
                  vConsecWinsB = 0; vConsecLossesB = 0; vVirtualWinsB = 0; vVirtualLossesB = 0;
                  vStageBCompletedReps = 0;
                  newVirtMode = true; // Stay in virtual for Stage B gate
                  set({ botStatusMsg: `⚡ Double Virt: Stage A Gate Passed ${smartMatched ? '(Smart Pattern)' : `[Stage A Gate]`}! Advanced to Stage B.` });
                }
              } else if (vDoubleStage === 'B') {
                if (isRoundWinB) {
                  vConsecWinsB++; vConsecLossesB = 0; vVirtualWinsB++;
                } else {
                  vConsecWinsB = 0; vConsecLossesB++; vVirtualLossesB++;
                }
                const newHistoryB: ('W' | 'L')[] = [...(vsV.vResultHistoryB || []), currentRes].slice(-50);
                const targetTypeB = vsV.vTriggerTypeB || 'wins';
                const targetModeB = vsV.vTriggerModeB || 'consec';
                const targetB = Math.max(1, Number(vsV.vThresholdB) || 1);
                const isWindowEnabledB = Boolean(vsV.vInEnabledB);

                let stageBPassed = false;
                if (isWindowEnabledB) {
                  const windowSizeB = Math.max(1, Number(vsV.vInTradesB) || 5);
                  const windowHistoryB = newHistoryB.slice(-windowSizeB);
                  if (targetModeB === 'total') {
                    const matchCountB = windowHistoryB.filter(r => (targetTypeB === 'wins' ? r === 'W' : r === 'L')).length;
                    if (matchCountB >= targetB) stageBPassed = true;
                  } else {
                    let maxConsecB = 0;
                    let curConsecB = 0;
                    for (const res of windowHistoryB) {
                      if ((targetTypeB === 'wins' && res === 'W') || (targetTypeB === 'losses' && res === 'L')) {
                        curConsecB++;
                        if (curConsecB > maxConsecB) maxConsecB = curConsecB;
                      } else {
                        curConsecB = 0;
                      }
                    }
                    if (maxConsecB >= targetB) stageBPassed = true;
                  }
                } else {
                  const valB = targetTypeB === 'wins'
                    ? (targetModeB === 'consec' ? vConsecWinsB : vVirtualWinsB)
                    : (targetModeB === 'consec' ? vConsecLossesB : vVirtualLossesB);
                  if (valB >= targetB) stageBPassed = true;
                }

                if (stageBPassed) {
                  newVirtMode = false; // Trigger REAL trade for Stage B
                  set({ botStatusMsg: `⚡ Double Virt: Stage B Gate Passed [Stage B Gate]! Switching to REAL.` });
                }
                useDerivStore.getState().setVirtualSettings({ vResultHistoryB: newHistoryB });
              }
            }
          }
          const isVsActiveSettlement = Boolean(get().adaptiveSwitch?.enabled && get().adaptiveSwitch?.virtualSwitcher?.enabled);
          const isPatternSwitcherActive = Boolean(vsV.patternSwitcher?.enabled);
          const targetVirtMode = (isVsActiveSettlement || isPatternSwitcherActive)
            ? useDerivStore.getState().virtualSettings.isVirtualMode
            : newVirtMode;
          useDerivStore.getState().setVirtualSettings({
            isVirtualMode: targetVirtMode,
            startVirtualToReal: isVsActiveSettlement ? false : vsV.startVirtualToReal,
            startRealToVirtual: isVsActiveSettlement ? false : vsV.startRealToVirtual,
            isDoubleVirtual: isVsActiveSettlement ? false : vsV.isDoubleVirtual,
            vConsecWins, vConsecLosses, virtualWins, virtualLosses,
            vDoubleStage, vConsecWinsB, vConsecLossesB, vVirtualWinsB, vVirtualLossesB, vStageBCompletedReps,
            vResultHistory: newHistory,
          });
        }

        // Legacy (no roundId) streak tracking — one per unsettled contract
        for (const rt of resolved) {
          if (!rt.roundId) {
            const curPhase = get().adaptiveSwitch?.virtualSwitcher?._phase || 'virtual';
            if (curPhase === 'virtual') {
              const tradeOutcome = {
                exitDigit: rt.exitDigit,
                exitPrice: rt.exitPrice,
                entryPrice: rt.entryPrice,
              };
              processVirtualSwitcherResult(rt.isWin, get, set, tradeOutcome);
            } else if (curPhase === 'gate_b') {
              processGateBResult(rt.isWin, get, set);
            }
            processPatternGateBResult(rt.isWin, get, set);
            const vsV = useDerivStore.getState().virtualSettings;
            let { vConsecWins, vConsecLosses, virtualWins, virtualLosses } = vsV;
            if (rt.isWin) { vConsecWins++; vConsecLosses = 0; virtualWins++; }
            else          { vConsecWins = 0; vConsecLosses++; virtualLosses++; }
            const isVsSingle = Boolean(get().adaptiveSwitch?.enabled && get().adaptiveSwitch?.virtualSwitcher?.enabled);
            const isPatternSwitcherActiveSingle = Boolean(vsV.patternSwitcher?.enabled);
            let newVirtMode = (isVsSingle || isPatternSwitcherActiveSingle) ? useDerivStore.getState().virtualSettings.isVirtualMode : vsV.isVirtualMode;
            if (vsV.startVirtualToReal && !isVsSingle && !vsV.patternSwitcher?.enabled) {
              const streak = vsV.vTriggerType === 'losses' ? vConsecLosses : vConsecWins;
              if (streak >= vsV.vThreshold) {
                newVirtMode = false;
                set({ botStatusMsg: `Virtual threshold [${vsV.vThreshold}] hit! Switching to REAL.` });
              }
            }
            useDerivStore.getState().setVirtualSettings({
              isVirtualMode: (isVsSingle || isPatternSwitcherActiveSingle) ? useDerivStore.getState().virtualSettings.isVirtualMode : newVirtMode,
              startVirtualToReal: isVsSingle ? false : vsV.startVirtualToReal,
              startRealToVirtual: isVsSingle ? false : vsV.startRealToVirtual,
              isDoubleVirtual: isVsSingle ? false : vsV.isDoubleVirtual,
              vConsecWins, vConsecLosses, virtualWins, virtualLosses,
            });
          }
        }

        // ── Evaluate new triggers ─────────────────────────────────────────────
        const regime = useScannerStore.getState().marketRegimes[symbol];
        if (!regime || !regime.historyReady) return;

        const _scannerInst = getScannerInstance(symbol);
        if (!_scannerInst || !_scannerInst.historyReady) return;
        const digits = _scannerInst.getDigits() as number[];
        const quotes = _scannerInst.getQuotes() as number[];
        // Each condition handles its own minimum (e.g. LAST_DIGITS needs lastN, EVEN_PCT needs period).
        // Only require 5 digits so that fast conditions (LAST_DIGITS n=4) fire immediately.
        if (digits.length < 5) return;

        // ── Virtual System: Digit Pattern Switcher (Virtual -> Real) ─────────
        // Only evaluates when the bot is running and in Virtual Mode
        const vsCurrentScan = derivState.virtualSettings;
        const cLock = state.continuousLock;

        // Strict Continuous Lock rules:
        // Rule 1: NEVER look for conditions before market is locked!
        // Rule 2: ALWAYS look in that locked market strictly (all other markets bypassed)!
        const isContinuousLockActive = Boolean(cLock?.enabled);
        const isContinuousLockLocked = Boolean(isContinuousLockActive && eng.lockState.locked && eng.lockState.symbol);

        if (isVirtual && vsCurrentScan.isVirtualMode && vsCurrentScan.patternSwitcher?.enabled) {
          if (isContinuousLockActive && !isContinuousLockLocked) {
            // Market is NOT locked yet — strictly do NOT check pattern switcher conditions
            if (state.virtualPatternStatus?.phase !== 'waiting_for_lock') {
              set({
                virtualPatternStatus: {
                  phase: 'waiting_for_lock',
                  currentBoxIndex: 0,
                  lockedSymbol: null,
                  ticksWaited: 0,
                  timeout: 0,
                }
              });
            }
          } else if (!isContinuousLockActive || (isContinuousLockLocked && eng.lockState.symbol === symbol)) {
            // Evaluates ONLY when:
            // - Continuous Lock is OFF (all active markets)
            // - OR Continuous Lock is ON and THIS IS THE LOCKED MARKET!
            const vpConfig = vsCurrentScan.patternSwitcher;
            const vpBoxes = (vpConfig.patternBoxes || []).filter(b => b.triggers && b.triggers.length > 0);
            const vps = eng.virtualPatternState;

            if (vps.inGateBCycle || vps.phase === 'gate_b' || vps.phase === 'gate_b_real') {
              // Gate B cycle is active. Do not re-scan pattern boxes while inside Gate B!
            } else if (vpBoxes.length > 0) {
            const mode = vpConfig.patternBoxMode || 'OR';
            const numBoxes = Math.min(4, vpBoxes.length);
            let didSwitchToReal = false;

            if (mode === 'OR') {
              if (evaluatePatternBoxes(vpBoxes, digits, quotes, symbol)) {
                didSwitchToReal = triggerPatternMatched(symbol, digits, get, set, derivState, eng, vpConfig);
              }
            } else if (mode === 'THEN') {
              if (numBoxes === 1) {
                if (evaluateOnePatternBox(vpBoxes, 0, digits, quotes, symbol)) {
                  didSwitchToReal = triggerPatternMatched(symbol, digits, get, set, derivState, eng, vpConfig);
                }
              } else if (vps.currentBoxIndex === 0) {
                if (evaluateOnePatternBox(vpBoxes, 0, digits, quotes, symbol)) {
                  vps.currentBoxIndex = 1;
                  vps.phase = 'locked_box2';
                  vps.lockedSymbol = symbol;
                  vps.ticksWaited = 0;
                  const box2Timeout = Math.max(1, vpConfig.thenTimeouts?.[1] ?? vpConfig.thenTimeout ?? 20);
                  set({
                    botStatusMsg: `⏳ Virtual Switcher: Box 1 matched on ${symbol} — waiting for Box 2 (${box2Timeout}t timeout)`,
                    virtualPatternStatus: {
                      phase: 'locked_box2',
                      currentBoxIndex: 1,
                      lockedSymbol: symbol,
                      ticksWaited: 0,
                      timeout: box2Timeout,
                    }
                  });
                }
              } else {
                const targetBox = vps.currentBoxIndex;
                const thisTimeout = Math.max(1, vpConfig.thenTimeouts?.[targetBox] ?? vpConfig.thenTimeout ?? 20);

                if (symbol === vps.lockedSymbol) {
                  vps.ticksWaited++;
                  if (vps.ticksWaited >= thisTimeout) {
                    vps.currentBoxIndex = 0;
                    vps.phase = 'scanning_box1';
                    vps.lockedSymbol = null;
                    vps.ticksWaited = 0;
                    set({
                      botStatusMsg: `⌛ Virtual Switcher timeout after ${thisTimeout}t waiting for Box ${targetBox + 1} on ${symbol} — rescanning Box 1`,
                      virtualPatternStatus: {
                        phase: 'scanning_box1',
                        currentBoxIndex: 0,
                        lockedSymbol: null,
                        ticksWaited: 0,
                        timeout: thisTimeout,
                      }
                    });
                  } else {
                    const boxPass = evaluateOnePatternBox(vpBoxes, targetBox, digits, quotes, symbol);
                    if (boxPass) {
                      if (targetBox >= numBoxes - 1) {
                        didSwitchToReal = triggerPatternMatched(symbol, digits, get, set, derivState, eng, vpConfig);
                      } else {
                        const nextBox = targetBox + 1;
                        vps.currentBoxIndex = nextBox;
                        vps.ticksWaited = 0;
                        const nextTimeout = Math.max(1, vpConfig.thenTimeouts?.[nextBox] ?? vpConfig.thenTimeout ?? 20);
                        set({
                          botStatusMsg: `⏳ Virtual Switcher: Box ${targetBox + 1} matched on ${symbol} — waiting for Box ${nextBox + 1} (${nextTimeout}t timeout)`,
                          virtualPatternStatus: {
                            phase: 'waiting_next_box',
                            currentBoxIndex: nextBox,
                            lockedSymbol: symbol,
                            ticksWaited: 0,
                            timeout: nextTimeout,
                          }
                        });
                      }
                    } else {
                      set({
                        virtualPatternStatus: {
                          phase: 'locked_box2',
                          currentBoxIndex: targetBox,
                          lockedSymbol: symbol,
                          ticksWaited: vps.ticksWaited,
                          timeout: thisTimeout,
                        }
                      });
                    }
                  }
                }
              }
            } else if (mode === 'THENALL') {
              if (numBoxes === 1) {
                if (evaluateOnePatternBox(vpBoxes, 0, digits, quotes, symbol)) {
                  didSwitchToReal = triggerPatternMatched(symbol, digits, get, set, derivState, eng, vpConfig);
                }
              } else if (vps.currentBoxIndex === 0) {
                if (evaluateOnePatternBox(vpBoxes, 0, digits, quotes, symbol)) {
                  vps.currentBoxIndex = 1;
                  vps.phase = 'locked_box2';
                  vps.lockedSymbol = symbol;
                  vps.ticksWaited = 0;
                  vps.lastTickEpoch = 0;
                  const box2Timeout = Math.max(1, vpConfig.thenTimeouts?.[1] ?? vpConfig.thenTimeout ?? 20);
                  set({
                    botStatusMsg: `⏳ Virtual Switcher (THENALL): Box 1 matched on ${symbol} — watching ALL markets for Box 2 (${box2Timeout}t timeout)`,
                    virtualPatternStatus: {
                      phase: 'locked_box2',
                      currentBoxIndex: 1,
                      lockedSymbol: symbol,
                      ticksWaited: 0,
                      timeout: box2Timeout,
                    }
                  });
                }
              } else {
                const targetBox = vps.currentBoxIndex;
                const thisTimeout = Math.max(1, vpConfig.thenTimeouts?.[targetBox] ?? vpConfig.thenTimeout ?? 20);
                const thisEpoch = regime?.lastEpoch ?? now;
                if (symbol === vps.lockedSymbol || thisEpoch !== vps.lastTickEpoch) {
                  vps.ticksWaited++;
                  vps.lastTickEpoch = thisEpoch;
                }

                if (vps.ticksWaited >= thisTimeout) {
                  vps.currentBoxIndex = 0;
                  vps.phase = 'scanning_box1';
                  vps.lockedSymbol = null;
                  vps.ticksWaited = 0;
                  set({
                    botStatusMsg: `⌛ Virtual Switcher (THENALL) timeout — rescanning Box 1 across all markets`,
                    virtualPatternStatus: {
                      phase: 'scanning_box1',
                      currentBoxIndex: 0,
                      lockedSymbol: null,
                      ticksWaited: 0,
                      timeout: thisTimeout,
                    }
                  });
                } else {
                  const boxPass = evaluateOnePatternBox(vpBoxes, targetBox, digits, quotes, symbol);
                  if (boxPass) {
                    if (targetBox >= numBoxes - 1) {
                      didSwitchToReal = triggerPatternMatched(symbol, digits, get, set, derivState, eng, vpConfig);
                    } else {
                      const nextBox = targetBox + 1;
                      vps.currentBoxIndex = nextBox;
                      vps.ticksWaited = 0;
                      const nextTimeout = Math.max(1, vpConfig.thenTimeouts?.[nextBox] ?? vpConfig.thenTimeout ?? 20);
                      set({
                        botStatusMsg: `⏳ Virtual Switcher (THENALL): Box ${targetBox + 1} matched on ${symbol} — waiting for Box ${nextBox + 1}`,
                        virtualPatternStatus: {
                          phase: 'waiting_next_box',
                          currentBoxIndex: nextBox,
                          lockedSymbol: symbol,
                          ticksWaited: 0,
                          timeout: nextTimeout,
                        }
                      });
                    }
                  } else {
                    set({
                      virtualPatternStatus: {
                        phase: 'locked_box2',
                        currentBoxIndex: targetBox,
                        lockedSymbol: vps.lockedSymbol,
                        ticksWaited: vps.ticksWaited,
                        timeout: thisTimeout,
                      }
                    });
                  }
                }
              }
            }

            if (didSwitchToReal) {
              isVirtual = false;
            }
          }
          }
        }

        for (let si = 0; si < strategies.length; si++) {
          const s = strategies[si];
          if (!s.enabled || !s.conditions.length) continue;

          const stratId = s.id;
          const ck      = `${stratId}_${symbol}`;

          // If Continuous Lock is enabled and already locked, strictly filter to locked symbol & strategy
          const cLock = state.continuousLock;
          if (cLock?.enabled && eng.lockState.locked) {
            if (eng.lockState.symbol !== symbol || eng.lockState.stratId !== stratId) {
              continue;
            }
          }

          // ── GLOBAL shared martingale state (across ALL strategies and ALL markets) ─
          // Every strategy and every market share ONE stake ladder. A loss on ANY
          // strategy/market advances the global martingale for the NEXT trade,
          // regardless of which strategy fires next. A win resets it for all.
          const GLOBAL_KEY = '__global__';
          if (!eng.strategyState[GLOBAL_KEY]) {
            eng.strategyState[GLOBAL_KEY] = {
              currentStake: baseStake, lossCount: 0, totalProfit: 0,
              won: 0, lost: 0, lastTriggerMarket: '', cooldown: false,
            };
          }
          const ss = eng.strategyState[GLOBAL_KEY];

          // ── 1-second cooldown per strategy+market ─────────────────────────
          // Cooldown ONLY applies when Continuous Lock is NOT active.
          // When Continuous Lock is enabled, the bot scans markets freely and,
          // once locked, executes on every single tick without cooldown delay.
          if (!cLock?.enabled && now - (eng.cooldown[ck] || 0) < 1000) continue;

          // When Continuous Lock is enabled in 'no_recheck' mode and already locked,
          // we bypass ALL entry condition guards (noContradiction, patternRetrigger,
          // THEN/THENALL, and evalStrategy) — initial trigger is already met.
          const isLockNoRecheck = Boolean(cLock?.enabled && eng.lockState.locked && cLock.mode === 'no_recheck');
          const isLockContinuousCheck = Boolean(cLock?.enabled && eng.lockState.locked && cLock.mode === 'continuous_check');

          // ── No Contradiction (Wait for Opposite) guard ─────────────────────
          if (!isLockNoRecheck && !cLock?.enabled) {
            const lock = eng.waitingForOpposite[ck];
            if (s.noContradiction && lock) {
              const currentDigit = digits[digits.length - 1] ?? 0;
              const currentQuote = quotes[quotes.length - 1] ?? 0;
              const prevQuote    = quotes[quotes.length - 2] ?? 0;

              const lType = typeof lock === 'object' && lock !== null ? lock.contractType : s.tradeType;
              const lPred = typeof lock === 'object' && lock !== null ? lock.prediction : s.prediction;

              const isOpposite = checkIsOpposite(lType, lPred, currentDigit, currentQuote, prevQuote);
              if (isOpposite) {
                eng.waitingForOpposite[ck] = null;
              } else {
                continue;
              }
            }
          }

          // ── ONE TRADE AT A TIME GLOBALLY (critical for martingale accuracy) ─
          //
          // All strategies share ONE stake ladder, so if ANY strategy/market
          // has an in-flight trade, we block ALL others. This guarantees:
          //   1. The global martingale state (currentStake / lossCount) is always
          //      fully updated before ANY next trade fires.
          //   2. No two strategies can race to update the ladder with stale stakes.
          // ── Stale in-flight trade watchdog: auto-clear any stuck trades (> 15s) ─
          if (eng.activeTrades.size > 0) {
            for (const [reqId, tr] of eng.activeTrades.entries()) {
              if (now - tr.startTime > 60000) {
                eng.activeTrades.delete(reqId);
              }
            }
          }
          if (eng.activeVirtual.length > 0) {
            eng.activeVirtual = eng.activeVirtual.filter(vt => (now - (vt.lastEpoch || now)) < 30000);
          }

          const hasAnyActiveGlobally = eng.activeTrades.size > 0;
          const hasVirt = eng.activeVirtual.length > 0;
          if (hasAnyActiveGlobally || hasVirt) {
            // ── Mode 1 no_recheck: keep the pattern marching on EVERY real tick ──
            // Without this, ticks consumed while a trade is settling do NOT advance
            // the pattern index, shifting subsequent S/T positions by the number of
            // blocked ticks and causing the wrong tick to be traded.
            if (isLockNoRecheck && cLock?.enabled) {
              const pat = cLock.tradePattern && cLock.tradePattern.length > 0 ? cLock.tradePattern : [true];
              const pos = eng.lockState.patternIndex % pat.length;
              eng.lockState.patternIndex = (pos + 1) % pat.length;
            }
            continue;
          }

          // Digit pattern retrigger guard (bypassed when locked in no_recheck mode, and ONLY applies to normal OR mode)
          const dpCond = s.conditions.find(c => c.type === 'DIGIT_PATTERN');
          const dpBoxMode = dpCond?.patternBoxMode ?? 'OR';
          if (!isLockNoRecheck && !isLockContinuousCheck && dpCond && dpBoxMode === 'OR' && dpCond.patternRetrigger !== 'any') {
            const rtKey = `${stratId}_${symbol}`;
            if (!eng.retrigger[rtKey]) {
              eng.retrigger[rtKey] = { lastWasTrue: false, waitingForOpposite: false };
            }
            const rts          = eng.retrigger[rtKey];
            const patNowTrue   = evaluateDigitPattern(dpCond, digits, quotes, symbol);

            if (dpCond.patternRetrigger === 'no_contra') {
              if (patNowTrue && rts.lastWasTrue) {
                // already fired on this edge
                continue;
              }
              rts.lastWasTrue = patNowTrue;
              if (!patNowTrue) continue;
            } else if (dpCond.patternRetrigger === 'wait_opp') {
              if (patNowTrue) {
                if (rts.waitingForOpposite) {
                  continue;
                }
                rts.waitingForOpposite = true;
              } else {
                rts.waitingForOpposite = false;
                continue;
              }
            }
          }

          // ── THEN / THENALL sequential box gate (supports up to 4 boxes) ───
          // In these modes we bypass normal OR-box evaluation and instead run
          // a sequential multi-stage state machine per strategy (Box 1 → Box 2 → Box 3 → Box 4).
          // Intermediate boxes advancing resets the timeout for the next box.
          // Any timeout along the way reverts back to scanning Box 1.
          // Matching the final box triggers execution & Continuous Lock activation.
          const dpCondForMode = s.conditions.find(c => c.type === 'DIGIT_PATTERN');
          const boxMode = dpCondForMode?.patternBoxMode ?? 'OR';

          if (!isLockNoRecheck && dpCondForMode && (boxMode === 'THEN' || boxMode === 'THENALL')) {
            const numBoxes = Math.min(4, Math.max(1, (dpCondForMode.patternBoxes || []).length));
            const maxTrades = Math.max(1, dpCondForMode.thenMaxTrades ?? 3);

            // Initialise thenState for this strategy if needed
            if (!eng.thenState[stratId]) {
              eng.thenState[stratId] = {
                phase: 'scanning_box1',
                currentBoxIndex: 0,
                lockedSymbol: null,
                ticksWaited: 0,
                tradesThisRound: 0,
                lastTickEpoch: 0,
                repeatStep: 0,
              };
            }
            const ts = eng.thenState[stratId];
            if (ts.currentBoxIndex === undefined) {
              ts.currentBoxIndex = ts.phase === 'locked_box2' ? 1 : 0;
            }

            // ── Mode 2 Repeat-Box Cycle (continuous_check + locked + repeatBoxIndices set) ──
            const isRepeatCycleMode = Boolean(
              cLock?.enabled &&
              cLock.mode === 'continuous_check' &&
              eng.lockState.locked &&
              cLock.repeatBoxIndices &&
              cLock.repeatBoxIndices.length > 0
            );

            if (isRepeatCycleMode) {
              const rIndices = cLock!.repeatBoxIndices!; // e.g. [1, 2]
              const rStep = ts.repeatStep ?? 0;
              const repeatBoxIdx = rIndices[rStep];     // 0-based box index to evaluate
              const repeatTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[repeatBoxIdx] ?? dpCondForMode.thenTimeout ?? 20);

              if (boxMode === 'THEN') {
                // Only operate on the locked market
                if (symbol !== eng.lockState.symbol) continue;
                ts.ticksWaited++;

                if (ts.ticksWaited >= repeatTimeout) {
                  // Timeout — reset repeat cycle from the beginning
                  ts.repeatStep = 0;
                  ts.ticksWaited = 0;
                  const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
                  set({ botStatusMsg: `⌛ Repeat Cycle timeout waiting for Box ${repeatBoxIdx + 1} on ${mLabel} — restarting repeat cycle` });
                  continue;
                }

                // Evaluate the target repeat box on the locked market
                const otherCondsPass = s.conditions
                  .filter(c => c.type !== 'DIGIT_PATTERN')
                  .every(c => evaluateCondition(c, digits, quotes, symbol, s.tradeType));
                const boxPass = otherCondsPass && evaluateOneBox(dpCondForMode, repeatBoxIdx, digits, quotes, symbol);

                if (!boxPass) {
                  const rem = Math.max(0, repeatTimeout - ts.ticksWaited);
                  const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
                  set({ botStatusMsg: `🔄 Repeat [${rStep + 1}/${rIndices.length}] waiting for Box ${repeatBoxIdx + 1} on ${mLabel} (${rem} ticks left)` });
                  continue;
                }

                // Box matched!
                if (rStep >= rIndices.length - 1) {
                  // All repeat boxes passed — fire trade, reset to start of repeat cycle
                  ts.repeatStep = 0;
                  ts.ticksWaited = 0;
                  // Fall through to trade execution below
                } else {
                  // Advance to next repeat box
                  ts.repeatStep = rStep + 1;
                  ts.ticksWaited = 0;
                  const nextBoxIdx = rIndices[rStep + 1];
                  const nextTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[nextBoxIdx] ?? dpCondForMode.thenTimeout ?? 20);
                  const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
                  set({ botStatusMsg: `🔄 Repeat [${rStep + 2}/${rIndices.length}] Box ${repeatBoxIdx + 1} matched → waiting for Box ${nextBoxIdx + 1} on ${mLabel} (${nextTimeout} ticks)` });
                  continue;
                }

              } else {
                // THENALL: watch ALL markets for each repeat box in sequence
                const thisEpoch = regime?.lastEpoch ?? now;
                if (symbol === eng.lockState.symbol || thisEpoch !== ts.lastTickEpoch) {
                  ts.ticksWaited++;
                  ts.lastTickEpoch = thisEpoch;
                }

                if (ts.ticksWaited >= repeatTimeout) {
                  ts.repeatStep = 0;
                  ts.ticksWaited = 0;
                  set({ botStatusMsg: `⌛ Repeat Cycle timeout waiting for Box ${repeatBoxIdx + 1} — restarting repeat cycle` });
                  continue;
                }

                const otherCondsPass = s.conditions
                  .filter(c => c.type !== 'DIGIT_PATTERN')
                  .every(c => evaluateCondition(c, digits, quotes, symbol, s.tradeType));
                const boxPass = otherCondsPass && evaluateOneBox(dpCondForMode, repeatBoxIdx, digits, quotes, symbol);

                if (!boxPass) {
                  const rem = Math.max(0, repeatTimeout - ts.ticksWaited);
                  set({ botStatusMsg: `🔄 Repeat [${rStep + 1}/${rIndices.length}] waiting for Box ${repeatBoxIdx + 1} across markets (${rem} ticks left)` });
                  continue;
                }

                if (rStep >= rIndices.length - 1) {
                  // All repeat boxes passed — fire trade, reset repeat cycle
                  ts.repeatStep = 0;
                  ts.ticksWaited = 0;
                  // Fall through to trade execution
                } else {
                  ts.repeatStep = rStep + 1;
                  ts.ticksWaited = 0;
                  const nextBoxIdx = rIndices[rStep + 1];
                  const nextTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[nextBoxIdx] ?? dpCondForMode.thenTimeout ?? 20);
                  set({ botStatusMsg: `🔄 Repeat [${rStep + 2}/${rIndices.length}] Box ${repeatBoxIdx + 1} matched on ${symbol} → waiting for Box ${nextBoxIdx + 1} across markets (${nextTimeout} ticks)` });
                  continue;
                }
              }

              // If we reach here, all repeat boxes passed → fall through to trade execution

            } else if (ts.currentBoxIndex === 0) {
              // ── Phase 1: scan all markets for Box 1 ──────────────────────
              // Only evaluate other (non-DIGIT_PATTERN) conditions AND Box 1
              const otherCondsPass = s.conditions
                .filter(c => c.type !== 'DIGIT_PATTERN')
                .every(c => evaluateCondition(c, digits, quotes, symbol, s.tradeType));

              const box1Pass = otherCondsPass && evaluateOneBox(dpCondForMode, 0, digits, quotes, symbol);

              if (box1Pass) {
                if (numBoxes > 1) {
                  // Box 1 matched — lock and switch to waiting for Box 2
                  ts.currentBoxIndex = 1;
                  ts.phase = 'locked_box2';
                  ts.lockedSymbol = symbol;
                  ts.ticksWaited = 0;
                  ts.tradesThisRound = 0;
                  ts.lastTickEpoch = 0;
                  const box2Timeout = Math.max(1, dpCondForMode.thenTimeouts?.[1] ?? dpCondForMode.thenTimeout ?? 20);
                  const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
                  set({ botStatusMsg: `⏳ ${boxMode}: Box 1 matched on ${mLabel} — waiting for Box 2 (${box2Timeout} ticks timeout)` });
                  continue; // Wait for Box 2, do not fire trade yet
                } else {
                  // Only 1 box configured, treat as triggered
                  // Fall through to trade execution below
                }
              } else {
                continue; // Box 1 not matched
              }

            } else {
              // ── Phase 2: waiting for Box (targetBox + 1), where targetBox = ts.currentBoxIndex (1, 2, or 3) ──
              const targetBox = ts.currentBoxIndex;
              const thisTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[targetBox] ?? dpCondForMode.thenTimeout ?? 20);

              if (boxMode === 'THEN') {
                // ── THEN: only operate on the locked market ─────────────────
                // Skip all other markets entirely — no tick counting, no evaluation
                if (symbol !== ts.lockedSymbol) continue;

                // Count one real tick on every incoming tick of the locked market
                ts.ticksWaited++;

                // Check timeout on the locked market's ticks
                if (ts.ticksWaited >= thisTimeout) {
                  const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
                  ts.currentBoxIndex = 0;
                  ts.phase = 'scanning_box1';
                  ts.lockedSymbol = null;
                  ts.ticksWaited = 0;
                  ts.tradesThisRound = 0;
                  set({ botStatusMsg: `⌛ THEN timeout after ${thisTimeout} ticks waiting for Box ${targetBox + 1} on ${mLabel} — rescanning Box 1 across all markets` });
                  continue;
                }

                // Evaluate Box (targetBox + 1) on the locked market
                const otherCondsPass = s.conditions
                  .filter(c => c.type !== 'DIGIT_PATTERN')
                  .every(c => evaluateCondition(c, digits, quotes, symbol, s.tradeType));
                const boxPass = otherCondsPass && evaluateOneBox(dpCondForMode, targetBox, digits, quotes, symbol);
                if (!boxPass) {
                  const rem = Math.max(0, thisTimeout - ts.ticksWaited);
                  const mLabel = ALL_MARKETS.find(m => m.value === ts.lockedSymbol)?.label || ts.lockedSymbol;
                  set({ botStatusMsg: `⏳ THEN: waiting for Box ${targetBox + 1} on ${mLabel} (${rem} ticks left)` });
                  continue;
                }

                // Box matched! Is it the final box in the sequence?
                if (targetBox >= numBoxes - 1) {
                  // ✅ FINAL box matched! Complete sequence achieved (Box 1 → ... → Final Box)!
                  ts.currentBoxIndex = 0;
                  ts.phase = 'scanning_box1';
                  ts.lockedSymbol = null;
                  ts.ticksWaited = 0;
                  ts.tradesThisRound = 0;
                  // Fall through to trade-firing and Continuous Lock activation code below!
                } else {
                  // Intermediate box matched! Advance to the next box in the sequence!
                  const nextBox = targetBox + 1;
                  ts.currentBoxIndex = nextBox;
                  ts.ticksWaited = 0;
                  const nextTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[nextBox] ?? dpCondForMode.thenTimeout ?? 20);
                  const mLabel = ALL_MARKETS.find(m => m.value === ts.lockedSymbol)?.label || ts.lockedSymbol;
                  set({ botStatusMsg: `⏳ THEN: Box ${targetBox + 1} matched on ${mLabel} — waiting for Box ${nextBox + 1} (${nextTimeout} ticks timeout)` });
                  continue; // Don't fire trade yet, wait for next box!
                }

              } else {
                // ── THENALL: watch ALL markets for Box (targetBox + 1) ────────
                const thisEpoch = regime?.lastEpoch ?? now;
                if (symbol === ts.lockedSymbol || thisEpoch !== ts.lastTickEpoch) {
                  ts.ticksWaited++;
                  ts.lastTickEpoch = thisEpoch;
                }

                // Timeout check
                if (ts.ticksWaited >= thisTimeout) {
                  ts.currentBoxIndex = 0;
                  ts.phase = 'scanning_box1';
                  ts.lockedSymbol = null;
                  ts.ticksWaited = 0;
                  ts.tradesThisRound = 0;
                  set({ botStatusMsg: `⌛ THENALL timeout after ${thisTimeout} ticks waiting for Box ${targetBox + 1} — rescanning Box 1 across all markets` });
                  continue;
                }

                // Evaluate Box (targetBox + 1) on this market
                const otherCondsPass = s.conditions
                  .filter(c => c.type !== 'DIGIT_PATTERN')
                  .every(c => evaluateCondition(c, digits, quotes, symbol, s.tradeType));
                const boxPass = otherCondsPass && evaluateOneBox(dpCondForMode, targetBox, digits, quotes, symbol);
                if (!boxPass) {
                  const rem = Math.max(0, thisTimeout - ts.ticksWaited);
                  set({ botStatusMsg: `⏳ THENALL: waiting for Box ${targetBox + 1} across markets (${rem} ticks left)` });
                  continue;
                }

                // Box matched! Is it the final box in the sequence?
                if (targetBox >= numBoxes - 1) {
                  // ✅ FINAL Box matched on this market! Fire trade
                  ts.tradesThisRound++;
                  if (cLock?.enabled || ts.tradesThisRound >= maxTrades) {
                    ts.currentBoxIndex = 0;
                    ts.phase = 'scanning_box1';
                    ts.lockedSymbol = null;
                    ts.ticksWaited = 0;
                    ts.tradesThisRound = 0;
                  }
                  // Fall through to trade-firing and Continuous Lock activation code below!
                } else {
                  // Intermediate box matched! Advance to the next box!
                  const nextBox = targetBox + 1;
                  ts.currentBoxIndex = nextBox;
                  ts.ticksWaited = 0;
                  const nextTimeout = Math.max(1, dpCondForMode.thenTimeouts?.[nextBox] ?? dpCondForMode.thenTimeout ?? 20);
                  set({ botStatusMsg: `⏳ THENALL: Box ${targetBox + 1} matched on ${symbol} — waiting for Box ${nextBox + 1} across markets (${nextTimeout} ticks timeout)` });
                  continue; // Don't fire trade yet, wait for next box!
                }
              }
            }

          } else if (!isLockNoRecheck) {
            // ── Normal OR mode ─────────────────────────────────────────────
            // When Continuous Lock is enabled in 'no_recheck' mode and already locked,
            // we bypass condition evaluation — initial trigger is already met.
            if (!evalStrategy(s, digits, quotes, symbol)) {
              // Reset no_contra edge when pattern clears
              if (dpCond && dpCond.patternRetrigger === 'no_contra') {
                const rtKey = `${stratId}_${symbol}`;
                if (eng.retrigger[rtKey]) eng.retrigger[rtKey].lastWasTrue = false;
              }
              continue;
            }
          }

          // ── EARLY LOCK ACTIVATION ──────────────────────────────────────────
          // When the trigger condition fires, lock onto this market & strategy,
          // and immediately execute Step 1 (pos 0) of the trade pattern on this tick.
          if (cLock?.enabled && !eng.lockState.locked) {
            eng.lockState.locked = true;
            eng.lockState.stratId = stratId;
            eng.lockState.stratIndex = si;
            eng.lockState.symbol = symbol;
            eng.lockState.initialTriggered = true;
            eng.lockState.patternIndex = 0;
            const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
            set({ botStatusMsg: `🔒 TRIGGER HIT on ${mLabel}! Locked to Strategy ${si + 1} (${cLock.mode === 'no_recheck' ? 'No Re-check' : 'Check Each Entry'})` });
            // Reset repeat cycle for Mode 2
            if (eng.thenState[stratId]) {
              eng.thenState[stratId].repeatStep = 0;
              eng.thenState[stratId].ticksWaited = 0;
            // Continuous Lock has locked onto this market!
            // Start Pattern Switcher fresh on this locked market from Box 1.
            if (vsCurrentScan.patternSwitcher?.enabled && isVirtual) {
              eng.virtualPatternState = {
                phase: 'scanning_box1',
                currentBoxIndex: 0,
                lockedSymbol: symbol,
                ticksWaited: 0,
                lastTickEpoch: 0,
                gateBConsecWins: 0,
                gateBConsecLosses: 0,
                gateBTotalWins: 0,
                gateBTotalLosses: 0,
                gateBTotalTrades: 0,
                gateBHistory: [],
                inGateBCycle: false,
                gateBRealConsecWins: 0,
                gateBRealConsecLosses: 0,
                gateBRealTotalWins: 0,
                gateBRealTotalLosses: 0,
                gateBRealTotalTrades: 0,
              };
              set({
                virtualPatternStatus: {
                  phase: 'scanning_box1',
                  currentBoxIndex: 0,
                  lockedSymbol: symbol,
                  ticksWaited: 0,
                  timeout: 0,
                }
              });
            }
          }
          }

          // ── TRADE PATTERN EXECUTION ────────────────────────────────────────
          if (cLock?.enabled) {
            // When Continuous Lock is ON, Continuous Lock's trade pattern is the ONLY pattern.
            // Strategy-level trade pattern is strictly ignored.
            const pat = cLock.tradePattern && cLock.tradePattern.length > 0 ? cLock.tradePattern : [true];
            const pos = eng.lockState.patternIndex % pat.length;
            const shouldTrade = pat[pos];
            eng.lockState.patternIndex = (pos + 1) % pat.length;
            if (!shouldTrade) {
              const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
              set({ botStatusMsg: `⏭ Locked Pattern SKIP: Strategy ${si + 1} on ${mLabel} (step ${pos + 1}/${pat.length})` });
              continue;
            }
          } else if (s.useTradePattern && s.tradePattern && s.tradePattern.length > 0) {
            // Normal mode (Continuous Lock is OFF): strategy-level trade pattern applies
            if (eng.patternPos[stratId] === undefined) eng.patternPos[stratId] = 0;
            const pos = eng.patternPos[stratId] % s.tradePattern.length;
            const shouldTrade = s.tradePattern[pos];
            eng.patternPos[stratId] = (pos + 1) % s.tradePattern.length;
            if (!shouldTrade) {
              eng.cooldown[ck] = now;
              const mLabel = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
              set({ botStatusMsg: `⏭ Pattern SKIP: Strategy ${si + 1} on ${mLabel} (pos ${pos + 1})` });
              continue;
            }
          }

          get()._flashSignal(symbol);


          // Disarm/consume any RSI_SIGNAL conditions for this strategy & symbol so it trades once per signal
          s.conditions.forEach(c => {
            if (c.type === 'RSI_SIGNAL') {
              consumeRsiSignal(`${symbol}__${c.id}`);
            }
          });



          // Enforce 2 decimal places strictly on the stake (Virtual strictly uses baseStake; Real uses ss.currentStake)
          const rawStake = isVirtual ? baseStake : Math.max(0.35, ss.currentStake);
          const tradeStake = Math.round(rawStake * 100) / 100;



          const aSwitch = state.adaptiveSwitch;
          let tradesToPlace: { contractType: string; barrier?: number; count: number; ticks?: number }[] = [];

          const isVSActive = Boolean(aSwitch?.enabled && aSwitch?.virtualSwitcher?.enabled);
          if (isVSActive) {
            const vs = aSwitch.virtualSwitcher!;
            const isLockMode1 = Boolean(cLock?.enabled && cLock?.mode === 'no_recheck');

            if (isVirtual && vs._phase !== 'gate_b') {
              // ── Gate A virtual phase: trade the test contract ──
              const vc = vs.virtualContract || { contractType: 'DIGITEVEN', ticks: 1 };
              const targetContract = normalizeContractType(
                (vs.evalWinningSide?.enabled && vs.onVirtualWins?.contractType)
                  ? vs.onVirtualWins.contractType
                  : (vc.contractType || (vc as any).type || 'DIGITEVEN')
              );
              const targetTicks = isLockMode1 ? 1 : Math.max(1, (vs.evalWinningSide?.enabled && vs.evalWinningSide.ticks) ? vs.evalWinningSide.ticks : (vc.ticks || s.ticks || 1));
              const targetBarrier = needsBarrier(targetContract)
                ? ((vs.evalWinningSide?.enabled && vs.onVirtualWins?.barrier !== undefined) ? vs.onVirtualWins.barrier : (vc.barrier ?? 4))
                : undefined;
              tradesToPlace = [{
                contractType: targetContract,
                barrier: targetBarrier,
                count: 1,
                ticks: targetTicks,
              }];
              const lbl = TRADE_OPTIONS.find(o => o.value === targetContract)?.label || targetContract;
              const barText = vc.barrier !== undefined && needsBarrier(targetContract) ? ` ${vc.barrier}` : '';
              if (vs.evalWinningSide?.enabled) {
                const sTarget = Math.max(1, Number(vs.evalWinningSide.sampleTrades) || 10);
                const lA = TRADE_OPTIONS.find(o => o.value === (vs.onVirtualWins?.contractType || 'DIGITUNDER'))?.label || vs.onVirtualWins?.contractType || 'Side A';
                const lB = TRADE_OPTIONS.find(o => o.value === (vs.onVirtualLosses?.contractType || 'DIGITOVER'))?.label || vs.onVirtualLosses?.contractType || 'Side B';
                const barA = vs.onVirtualWins?.barrier !== undefined && needsBarrier(vs.onVirtualWins?.contractType || 'DIGITUNDER') ? ` ${vs.onVirtualWins.barrier}` : '';
                const barB = vs.onVirtualLosses?.barrier !== undefined && needsBarrier(vs.onVirtualLosses?.contractType || 'DIGITOVER') ? ` ${vs.onVirtualLosses.barrier}` : '';
                set({ adaptiveLiveStatus: `🧪 V-SWITCHER [Sample ${vs._evalSampleTrades || 0}/${sTarget}]: ${lA}${barA} (${vs._evalWinsA || 0}W) vs ${lB}${barB} (${vs._evalWinsB || 0}W)` });
              } else {
                const mMode = vs.onVirtualWins?.mode === 'consec' ? 'Streak' : 'Total';
                set({ adaptiveLiveStatus: `🧪 V-SWITCHER [Virtual]: Testing ${lbl}${barText} (${mMode}: ${vs._consecWins || 0}W / ${vs._consecLosses || 0}L)` });
              }

            } else if (isVirtual && vs._phase === 'gate_b') {
              // ── Gate B virtual phase: trade the locked contract (set by Gate A) ──
              const defaultRule = vs._activeRule === 'losses' ? vs.onVirtualLosses : vs.onVirtualWins;
              const ac = vs._activeContract || { contractType: defaultRule?.contractType || (vs._activeRule === 'losses' ? 'DIGITOVER' : 'DIGITUNDER'), barrier: defaultRule?.barrier, ticks: defaultRule?.ticks || 1 };
              const targetContract = normalizeContractType(ac.contractType || (ac as any).type || 'DIGITUNDER');
              const targetTicks = isLockMode1 ? 1 : Math.max(1, ac.ticks || s.ticks || 1);
              tradesToPlace = [{
                contractType: targetContract,
                barrier: needsBarrier(targetContract) ? (ac.barrier ?? 4) : undefined,
                count: 1,
                ticks: targetTicks,
              }];
              const lbl = TRADE_OPTIONS.find(o => o.value === targetContract)?.label || targetContract;
              const barText = ac.barrier !== undefined && needsBarrier(targetContract) ? ` ${ac.barrier}` : '';
              const gbRule = vs.gateB;
              const gbThresh = Math.max(1, Number(gbRule?.threshold) || 2);
              const gbTrigger = gbRule?.triggerType || 'losses';
              const gbMode = gbRule?.mode || 'consec';
              const gbCount = gbTrigger === 'wins' ? (gbMode === 'consec' ? vs._gateBConsecWins || 0 : vs._gateBTotalWins || 0)
                : gbTrigger === 'losses' ? (gbMode === 'consec' ? vs._gateBConsecLosses || 0 : vs._gateBTotalLosses || 0)
                : (vs._gateBTotalTrades || 0);
              set({ adaptiveLiveStatus: `🔷 V-SWITCHER [Gate B]: ${lbl}${barText} virtual (${gbCount}/${gbThresh} ${gbTrigger} to REAL)` });

            } else {
              // ── Real phase: trade the locked contract for real ──
              const defaultRule = vs._activeRule === 'losses' ? vs.onVirtualLosses : vs.onVirtualWins;
              const ac = vs._activeContract || { contractType: defaultRule?.contractType || (vs._activeRule === 'losses' ? 'DIGITOVER' : 'DIGITUNDER'), barrier: defaultRule?.barrier, ticks: defaultRule?.ticks || 1 };
              const targetContract = normalizeContractType(ac.contractType || (ac as any).type || 'DIGITUNDER');
              const targetTicks = isLockMode1 ? 1 : Math.max(1, ac.ticks || s.ticks || 1);
              tradesToPlace = [{
                contractType: targetContract,
                barrier: needsBarrier(targetContract) ? (ac.barrier ?? 4) : undefined,
                count: 1,
                ticks: targetTicks,
              }];
              const lbl = TRADE_OPTIONS.find(o => o.value === targetContract)?.label || targetContract;
              const barText = ac.barrier !== undefined && needsBarrier(targetContract) ? ` ${ac.barrier}` : '';
              const rawRule = vs.returnToVirtual;
              const rRule = {
                triggerType: (rawRule?.triggerType || 'wins') as 'wins' | 'losses' | 'trades',
                mode: (rawRule?.mode || 'consec') as 'consec' | 'total',
                threshold: Math.max(1, Number(rawRule?.threshold) || 3),
              };
              const rCount = rRule.triggerType === 'wins' ? (rRule.mode === 'consec' ? vs._rConsecWins || 0 : vs._rTotalWins || 0)
                : rRule.triggerType === 'losses' ? (rRule.mode === 'consec' ? vs._rConsecLosses || 0 : vs._rTotalLosses || 0)
                : (vs._rTotalTrades || 0);
              set({ adaptiveLiveStatus: `⚡ V-SWITCHER [REAL]: Trading ${lbl}${barText} (${rCount}/${rRule.threshold} ${rRule.triggerType} to Virtual)` });
            }
          } else if (aSwitch.enabled) {
            const isManualMode = aSwitch.mode === 'manual';
            const isAdaptiveMode = aSwitch.mode === 'adaptive';

            if (isManualMode) {
              const mc = aSwitch.manualContracts || {
                contractA: { type: 'DIGITEVEN', barrier: 4, ticks: 1 },
                contractB: { type: 'DIGITODD', barrier: 4, ticks: 1 },
                activeSide: 'A',
                startSide: 'A',
              };
              const activeSide = mc.activeSide || mc.startSide || 'A';
              const list = getManualContractList(mc);
              const activeContract = list.find(c => c.id === activeSide) || (activeSide === 'B' ? mc.contractB : mc.contractA) || { type: 'DIGITEVEN', barrier: 4, ticks: 1 };
              const altContract = list.find(c => c.id !== activeSide) || (activeSide === 'B' ? mc.contractA : mc.contractB) || { type: 'DIGITODD', barrier: 4, ticks: 1 };

              if (aSwitch.dualMode) {
                tradesToPlace = [
                  { contractType: activeContract.type || 'DIGITEVEN', barrier: needsBarrier(activeContract.type || 'DIGITEVEN') ? (activeContract.barrier ?? s.prediction ?? 4) : undefined, count: 1, ticks: activeContract.ticks || s.ticks },
                  { contractType: altContract.type || 'DIGITODD', barrier: needsBarrier(altContract.type || 'DIGITODD') ? (altContract.barrier ?? s.prediction ?? 4) : undefined, count: 1, ticks: altContract.ticks || s.ticks },
                ];
              } else {
                tradesToPlace = [{
                  contractType: activeContract.type || 'DIGITEVEN',
                  barrier: needsBarrier(activeContract.type || 'DIGITEVEN') ? (activeContract.barrier ?? s.prediction ?? 4) : undefined,
                  count: 1,
                  ticks: activeContract.ticks || s.ticks,
                }];
              }

              const lblA = TRADE_OPTIONS.find(o => o.value === (activeContract.type || 'DIGITEVEN'))?.label || activeContract.type;
              const barText = activeContract.barrier !== undefined && needsBarrier(activeContract.type) ? ` ${activeContract.barrier}` : '';
              set({ adaptiveLiveStatus: `🎛️ MANUAL: ${lblA}${barText} (Side ${activeSide})` });
            } else if (isAdaptiveMode) {
              const ac = aSwitch.adaptiveContracts || {
                contractA: { type: 'DIGITEVEN', barrier: 4, ticks: 5 },
                contractB: { type: 'DIGITODD', barrier: 4, ticks: 5 },
                activeSide: 'A',
                startSide: 'A',
              };
              const activeSide = ac.activeSide || ac.startSide || 'A';
              const activeContract = activeSide === 'A' ? (ac.contractA || { type: 'DIGITEVEN', barrier: 4, ticks: 5 }) : (ac.contractB || { type: 'DIGITODD', barrier: 4, ticks: 5 });

              if (aSwitch.dualMode) {
                const altContract = activeSide === 'A' ? (ac.contractB || { type: 'DIGITODD', barrier: 4, ticks: 5 }) : (ac.contractA || { type: 'DIGITEVEN', barrier: 4, ticks: 5 });
                tradesToPlace = [
                  { contractType: activeContract.type || 'DIGITEVEN', barrier: needsBarrier(activeContract.type || 'DIGITEVEN') ? (activeContract.barrier ?? s.prediction ?? 4) : undefined, count: 1, ticks: activeContract.ticks || s.ticks },
                  { contractType: altContract.type || 'DIGITODD', barrier: needsBarrier(altContract.type || 'DIGITODD') ? (altContract.barrier ?? s.prediction ?? 4) : undefined, count: 1, ticks: altContract.ticks || s.ticks },
                ];
              } else {
                tradesToPlace = [{
                  contractType: activeContract.type || 'DIGITEVEN',
                  barrier: needsBarrier(activeContract.type || 'DIGITEVEN') ? (activeContract.barrier ?? s.prediction ?? 4) : undefined,
                  count: 1,
                  ticks: activeContract.ticks || s.ticks,
                }];
              }

              const lblA = TRADE_OPTIONS.find(o => o.value === (activeContract.type || 'DIGITEVEN'))?.label || activeContract.type;
              set({ adaptiveLiveStatus: `⚡ ADAPTIVE: ${lblA} (Side ${activeSide}) [Auto-Switch on Loss]` });
            } else if (aSwitch.steps.length > 0) {
              const pos = eng.adaptivePos;
              if (pos.stepIndex >= aSwitch.steps.length) {
                pos.stepIndex = 0; pos.repCount = 0;
              }
              const curStep = aSwitch.steps[pos.stepIndex];
              if (curStep.trades && curStep.trades.length > 0) {
                tradesToPlace = curStep.trades.map((t: any) => ({
                  contractType: t.contractType,
                  barrier: needsBarrier(t.contractType) ? (t.barrier ?? s.prediction ?? 4) : undefined,
                  count: t.count || 1,
                  ticks: t.ticks || curStep.ticks || s.ticks,
                }));
              } else {
                tradesToPlace = [{
                  contractType: curStep.contractType || 'DIGITEVEN',
                  barrier: needsBarrier(curStep.contractType || 'DIGITEVEN') ? (curStep.barrier ?? s.prediction ?? 4) : undefined,
                  count: 1,
                  ticks: curStep.ticks || s.ticks,
                }];
              }

              const stepLabel = tradesToPlace.map(t => {
                const lbl = TRADE_OPTIONS.find(o => o.value === t.contractType)?.label || t.contractType;
                return t.count > 1 ? `${lbl} (x${t.count})` : lbl;
              }).join(' + ');
              const liveStatus = `${stepLabel} [Step ${pos.stepIndex + 1}, ${pos.repCount + 1}/${curStep.reps}]`;
              set({ adaptiveLiveStatus: liveStatus });
            }
          } else {
            tradesToPlace = [{
              contractType: s.tradeType,
              barrier: needsBarrier(s.tradeType) ? s.prediction : undefined,
              count: 1,
              ticks: s.ticks,
            }];
          }

          const dpCondCC = s.conditions.find(c => c.type === 'DIGIT_PATTERN');
          if (!aSwitch.enabled && dpCondCC?.useCustomContracts && dpCondCC.customContracts && dpCondCC.customContracts.length > 0) {
            const stepIndex = Math.min(ss.lossCount, dpCondCC.customContracts.length - 1);
            const box = dpCondCC.customContracts[stepIndex];
            if (box) {
              tradesToPlace = [{
                contractType: box.type,
                barrier: needsBarrier(box.type) ? box.barrier : undefined,
                count: 1,
                ticks: s.ticks,
              }];
            }
          }

          // ── Dual-mode override: exactly 2 trades, count = 1 each ─────────────
          const isDualMode = aSwitch.enabled && aSwitch.dualMode && !aSwitch.virtualSwitcher?.enabled;
          if (isDualMode) {
            const slotA = tradesToPlace[0] ?? { contractType: 'DIGITEVEN', count: 1, ticks: s.ticks };
            const slotB = tradesToPlace[1] ?? slotA;
            tradesToPlace = [
              { contractType: slotA.contractType, barrier: slotA.barrier, count: 1, ticks: slotA.ticks || s.ticks },
              { contractType: slotB.contractType, barrier: slotB.barrier, count: 1, ticks: slotB.ticks || s.ticks },
            ];
          }

          if (s.noContradiction && !cLock?.enabled) {
            const firstT = tradesToPlace[0] || { contractType: s.tradeType, barrier: s.prediction };
            eng.waitingForOpposite[ck] = { contractType: firstT.contractType, prediction: firstT.barrier ?? 0 };
          }

          const mLabel   = ALL_MARKETS.find(m => m.value === symbol)?.label || symbol;
          const currency = account?.currency || 'USD';

          // Flatten list of orders to send
          const orders: { contractType: string; barrier?: number; ticks: number }[] = [];
          for (const item of tradesToPlace) {
            const cnt = Math.max(1, Math.min(20, item.count || 1));
            const itemTicks = item.ticks || s.ticks || 1;
            const normC = normalizeContractType(item.contractType);
            for (let i = 0; i < cnt; i++) {
              orders.push({ contractType: normC, barrier: item.barrier, ticks: itemTicks });
            }
          }

          // ── Cross-market delay guard (only applies when NOT locked in Continuous Lock) ──
          if (!cLock?.enabled) {
            const delayMs = parseFloat(state.crossMarketDelay || '1.5') * 1000;
            if (now - eng.lastTradeTime < delayMs) {
              continue;
            }
          }

          const roundId = `round_${stratId}_${now}_${Math.floor(Math.random() * 9999)}`;
          eng.roundState[roundId] = {
            totalCount: orders.length,
            finishedCount: 0,
            wonCount: 0,
            lostCount: 0,
            netProfit: 0,
            baseStake: baseStake,
            isVirtual: isVirtual,
            symbol: symbol,
            dualMode: isDualMode,
          };

          if (isVirtual) {
            orders.forEach((order, idx) => {
              const fakeId = `VIRT_${now}_${si}_${idx}_${Math.floor(Math.random() * 9999)}`;
              const entryPrice = quotes[quotes.length - 1] || 0;
              const entryDigit = digits[digits.length - 1] ?? 0;
              const normC = normalizeContractType(order.contractType);

              eng.activeVirtual.push({
                requestId: fakeId, stratId, symbol,
                stake: tradeStake, contractType: normC, barrier: order.barrier,
                entryPrice, duration: order.ticks, ticksCount: 0,
                lastEpoch: regime.lastEpoch || 0,
                roundId,
              });

              const isFullSpotVirt = normC === 'CALL' || normC === 'PUT' ||
                                     normC === 'RUNHIGH' || normC === 'RUNLOW';
              const entrySpotDisplay = isFullSpotVirt ? String(entryPrice) : String(entryDigit);

              get().addLog({
                id: fakeId, time: now, symbol, strategyIndex: si,
                contract: normC, stake: tradeStake,
                result: 'VIRTUAL', profit: 0,
                entrySpot: entrySpotDisplay,
                exitSpot:  '-',
                step: ss.lossCount + 1,
              });
            });

            eng.cooldown[ck] = now;
            eng.lastTradeTime = now;
            const labels = tradesToPlace.map(t => {
              const l = TRADE_OPTIONS.find(o => o.value === t.contractType)?.label || t.contractType;
              return t.count > 1 ? `${l} (x${t.count})` : l;
            }).join(' + ');
            set({
              lastSignal:   `[VIRTUAL] Strategy ${si + 1} on ${mLabel} → ${labels}`,
              botStatusMsg: `[VIRTUAL] ${labels} on ${mLabel}`,
            });

          } else {
            // Guard: check account balance before attempting to place any real trade
            const account = useDerivStore.getState().account;
            const balance = account?.balance;
            const totalRequiredStake = orders.length * tradeStake;
            // NOTE: balance===0 is transient (reconnect/stake-deduction) — only halt on confirmed positive balance.
            if (balance !== undefined && balance !== null && !isNaN(balance) && balance > 0 && (totalRequiredStake > balance || tradeStake > balance)) {
              delete eng.roundState[roundId];
              get().stopBot(
                `⛔ Insufficient Balance: Required stake USD ${tradeStake.toFixed(2)} exceeds account balance USD ${balance.toFixed(2)}. Bot stopped to protect remaining funds.`
              );
              return;
            }

            const entryDigit = digits[digits.length - 1] ?? 0;
            let firstRequestSuccess = false;

            const batchPayloads = orders.map(order => ({
              contract_type: order.contractType,
              stake: tradeStake,
              symbol,
              currency,
              duration: order.ticks,
              duration_unit: 't',
              barrier: order.barrier !== undefined ? order.barrier : undefined,
            }));

            const requestIds = tradeWS.executeBatchTrades(batchPayloads);

            requestIds.forEach((requestId, idx) => {
              const order = orders[idx];
              if (requestId) {
                firstRequestSuccess = true;
                botTradeIds.add(requestId);
                eng.activeTrades.set(requestId, {
                  stratId, symbol, stake: tradeStake, startTime: now, roundId
                });

                get().addLog({
                  id: requestId, time: now, symbol, strategyIndex: si,
                  contract: order.contractType, stake: tradeStake,
                  result: 'SENT', profit: 0,
                  entrySpot: String(entryDigit),
                  exitSpot:  '-',
                  step: ss.lossCount + 1,
                });
              } else {
                const rs = eng.roundState[roundId];
                if (rs) rs.finishedCount++;
              }
            });

            if (firstRequestSuccess) {
              eng.cooldown[ck] = now;
              eng.lastTradeTime = now;
              const labels = tradesToPlace.map(t => {
                const l = TRADE_OPTIONS.find(o => o.value === t.contractType)?.label || t.contractType;
                return t.count > 1 ? `${l} (x${t.count})` : l;
              }).join(' + ');
              set({
                lastSignal:   `Strategy ${si + 1} on ${mLabel} → ${labels}`,
                botStatusMsg: `✓ Sent: ${labels} on ${mLabel} — waiting for result`,
              });
            } else {
              delete eng.roundState[roundId];
              continue;
            }
          }
        }
      },
      // ── Trade event handler (called from tradeWS listener below) ─────────────

      _handleTradeEvent: (type: string, data: any) => {
        if (type === 'TRADE_STARTED') {
          get().updateLog(data.requestId, { result: 'BUYING...' });
          return;
        }
        if (type === 'CONTRACT_UPDATE') {
          // Only update to RUNNING if still showing SENT or BUYING
          const log = get().tradeLogs.find(l => l.id === data.requestId);
          if (log && (log.result === 'SENT' || log.result === 'BUYING...')) {
            get().updateLog(data.requestId, { result: 'RUNNING...' });
          }
          return;
        }
        if (type === 'TRADE_ERROR') {
          const errMsg = String(data?.error || data?.message || '');
          // Recoverable connection errors: keep activeTrades alive so TRADE_RESULT can still be processed
          // after the tradeWS recovery pool re-subscribes the contract on reconnect.
          if (data?.isRecoverable || errMsg === 'Connection Lost' || errMsg === 'Disconnected manually') {
            get().updateLog(data.requestId, { result: 'RUNNING...' });
            return;
          }

          const errTrade = eng.activeTrades.get(data.requestId);
          eng.activeTrades.delete(data.requestId);
          get().updateLog(data.requestId, { result: 'ERROR', profit: 0 });

          const isBalanceError = /insufficient|balance|too low|not enough/i.test(errMsg);

          if (isBalanceError) {
            if (errTrade?.roundId) delete eng.roundState[errTrade.roundId];
            get().stopBot(`⛔ Insufficient Balance: Deriv rejected trade (${errMsg}). Bot stopped to protect remaining funds.`);
            return;
          }

          // Clear cooldown for this strategy+market so next signal fires immediately
          if (errTrade) {
            const ck = `${errTrade.stratId}_${errTrade.symbol}`;
            delete eng.cooldown[ck];
            eng.lastTradeTime = 0;

            if (errTrade.roundId && eng.roundState[errTrade.roundId]) {
              const rs = eng.roundState[errTrade.roundId];
              rs.finishedCount++;
              if (rs.finishedCount === rs.totalCount) {
                // Only resolve if at least one contract actually won or lost
                if (rs.wonCount > 0 || rs.lostCount > 0) {
                  resolveRound(errTrade.roundId, errTrade.stratId, get, set);
                } else {
                  delete eng.roundState[errTrade.roundId];
                }
              }
            }
          }
          // Force tradeWS to reconnect immediately (resets backoff to 0ms) so re-auth happens ASAP
          if (typeof window !== 'undefined') tradeWS.forceReconnect();
          // Don't block with an error status — just stay ready
          set({ botStatusMsg: 'Running. Waiting for conditions...' });
          return;
        }
        if (type !== 'TRADE_RESULT') return;

        const { requestId, profit: rawProfit, poc } = data;
        const trade = eng.activeTrades.get(requestId);
        if (!trade) {
          // Trade may have been temporarily cleared during reconnect (recovery pool scenario).
          // If we still have a log entry for this requestId, still record the final result
          // so the auto-trade page watcher picks it up correctly.
          const existingLog = get().tradeLogs.find((l: any) => l.id === requestId);
          if (existingLog) {
            const isWinFallback = rawProfit > 0;
            get().updateLog(requestId, {
              result: isWinFallback ? 'WON' : 'LOST',
              profit: rawProfit,
            });
            const cur = get().globalStats;
            set({ globalStats: {
              won:         cur.won  + (isWinFallback ? 1 : 0),
              lost:        cur.lost + (isWinFallback ? 0 : 1),
              totalProfit: cur.totalProfit + rawProfit,
              totalTrades: cur.totalTrades + 1,
            }});
          }
          return;
        }

        const { stratId, symbol, stake: tradeStake, roundId } = trade;
        // Global martingale state — one ladder shared by ALL strategies and markets
        const ss = eng.strategyState['__global__'];
        const state      = get();
        const derivState = useDerivStore.getState();
        const baseStake  = parseFloat(state.stake) || 0.35;

        // Determine win directly from the sign of the profit/loss returned by Deriv!
        // If profit is greater than 0, it has a '+' sign (win).
        // If profit is less than 0, it has a '-' sign (loss).
        const isWin = rawProfit > 0;
        const resultProfit = isWin ? rawProfit : -tradeStake;

        // ── Extract exit digit from POC ─────────────────────────────────────
        // trade-ws already calls store.updateTradeLog on the Deriv store (with `exit` field).
        // Here we write to the BOT store log using `exitSpot`.
        const pocData = poc || {};
        const isRiseFall = trade && (s => s === 'CALL' || s === 'PUT')(pocData.contract_type || '');

        // For digit contracts: last character of exit_tick_display_value = the digit
        // For rise/fall: full exit_tick_display_value
        const rawExitDisplay: string =
          pocData.exit_tick_display_value
          ?? (pocData.exit_tick != null ? String(pocData.exit_tick) : null)
          ?? (pocData.exit_spot != null ? String(pocData.exit_spot) : null)
          ?? '-';

        // For digit contracts show just the last digit; for rise/fall show full price
        const exitDisplay = isRiseFall
          ? rawExitDisplay
          : (rawExitDisplay !== '-' ? rawExitDisplay.charAt(rawExitDisplay.length - 1) : '-');

        const entryDisplay: string =
          pocData.entry_spot_display_value
          ?? (pocData.entry_spot != null ? String(pocData.entry_spot) : null)
          ?? '-';
        // Show just last digit for digit contracts
        const entryFinal = isRiseFall
          ? entryDisplay
          : (entryDisplay !== '-' ? entryDisplay.charAt(entryDisplay.length - 1) : '-');

        get().updateLog(requestId, {
          result:    isWin ? 'WON' : 'LOST',
          profit:    resultProfit,
          exitSpot:  exitDisplay,
          entrySpot: entryFinal,
        });

        // Global stats
        const cur = get().globalStats;
        const newStats = {
          won:         cur.won  + (isWin ? 1 : 0),
          lost:        cur.lost + (isWin ? 0 : 1),
          totalProfit: cur.totalProfit + resultProfit,
          totalTrades: cur.totalTrades + 1,
        };
        set({ globalStats: newStats });

        // ── Continuous Lock TP / SL check ─────────────────────────────────────
        // If the bot is locked to a market+strategy, track wins/losses/profit for
        // this lock session. When the configured lockTP or lockSL is hit we UNLOCK
        // (not stop!) so the bot rescans all markets for the next trigger.
        const cLockCfg = get().continuousLock;
        if (cLockCfg?.enabled && eng.lockState.locked) {
          // Accumulate session counters
          if (isWin) {
            eng.lockState.lockWins++;
          } else {
            eng.lockState.lockLosses++;
          }
          eng.lockState.lockProfit = (eng.lockState.lockProfit ?? 0) + resultProfit;

          const lockedMktLabel = ALL_MARKETS.find(m => m.value === eng.lockState.symbol)?.label || eng.lockState.symbol || '?';
          let shouldUnlock = false;
          let unlockReason = '';

          // Check Lock TP
          if (cLockCfg.lockTPEnabled) {
            if (cLockCfg.lockTPMode === 'wins' && eng.lockState.lockWins >= cLockCfg.lockTP) {
              shouldUnlock = true;
              unlockReason = `Lock TP hit (${eng.lockState.lockWins} wins)`;
            } else if (cLockCfg.lockTPMode === 'profit' && eng.lockState.lockProfit >= cLockCfg.lockTP) {
              shouldUnlock = true;
              unlockReason = `Lock TP hit ($${eng.lockState.lockProfit.toFixed(2)} profit)`;
            }
          }

          // Check Lock SL
          if (!shouldUnlock && cLockCfg.lockSLEnabled) {
            if (cLockCfg.lockSLMode === 'losses' && eng.lockState.lockLosses >= cLockCfg.lockSL) {
              shouldUnlock = true;
              unlockReason = `Lock SL hit (${eng.lockState.lockLosses} losses)`;
            } else if (cLockCfg.lockSLMode === 'loss' && eng.lockState.lockProfit <= -cLockCfg.lockSL) {
              shouldUnlock = true;
              unlockReason = `Lock SL hit (-$${Math.abs(eng.lockState.lockProfit).toFixed(2)} loss)`;
            }
          }

          if (shouldUnlock) {
            // Release the lock — bot resumes scanning all markets for a new trigger
            eng.lockState.locked = false;
            eng.lockState.stratId = null;
            eng.lockState.stratIndex = -1;
            eng.lockState.symbol = null;
            eng.lockState.patternIndex = 0;
            eng.lockState.initialTriggered = false;
            eng.lockState.lockWins = 0;
            eng.lockState.lockLosses = 0;
            eng.lockState.lockProfit = 0;
            eng.thenState = {};
            eng.waitingForOpposite = {};
            // If Pattern Switcher is active, reset to waiting for next Continuous Lock market
            const curVS = useDerivStore.getState().virtualSettings;
            if (curVS.patternSwitcher?.enabled) {
              eng.virtualPatternState = {
                phase: 'scanning_box1',
                currentBoxIndex: 0,
                lockedSymbol: null,
                ticksWaited: 0,
                lastTickEpoch: 0,
                gateBConsecWins: 0,
                gateBConsecLosses: 0,
                gateBTotalWins: 0,
                gateBTotalLosses: 0,
                gateBTotalTrades: 0,
                gateBHistory: [],
                inGateBCycle: false,
                gateBRealConsecWins: 0,
                gateBRealConsecLosses: 0,
                gateBRealTotalWins: 0,
                gateBRealTotalLosses: 0,
                gateBRealTotalTrades: 0,
              };
              set({
                virtualPatternStatus: {
                  phase: 'waiting_for_lock',
                  currentBoxIndex: 0,
                  lockedSymbol: null,
                  ticksWaited: 0,
                  timeout: 0,
                }
              });
            }
            set({ botStatusMsg: `🔓 UNLOCKED from ${lockedMktLabel} — ${unlockReason}. Rescanning all markets...` });
          }
        }

        // Update roundState if it exists, otherwise use fallback legacy single-trade logic
        // Capture round outcome BEFORE resolveRound deletes it (needed for streak tracking)
        let roundFinalWon  = -1;  // -1 = not a round trade
        let roundFinalLost = -1;
        if (roundId && eng.roundState[roundId]) {
          const rs = eng.roundState[roundId];
          rs.finishedCount++;
          rs.netProfit += resultProfit;
          if (isWin) rs.wonCount++; else rs.lostCount++;

          if (rs.finishedCount === rs.totalCount) {
            // Capture before deletion
            roundFinalWon  = rs.wonCount;
            roundFinalLost = rs.lostCount;
            resolveRound(roundId, stratId, get, set);
          }
        } else if (!roundId) {
          // Fallback legacy resolution logic (runs if no roundId is present)
          // ── Adaptive Switch position advancement ───────────────────────────
          const aSwState = get().adaptiveSwitch;
          if (aSwState.enabled && aSwState.steps.length > 0) {
            const pos = eng.adaptivePos;
            if (pos.stepIndex >= aSwState.steps.length) { pos.stepIndex = 0; pos.repCount = 0; }
            const curStepCfg = aSwState.steps[pos.stepIndex];
            if (isWin) {
              pos.repCount++;
              if (pos.repCount >= curStepCfg.reps) {
                pos.repCount  = 0;
                pos.stepIndex = (pos.stepIndex + 1) % aSwState.steps.length;
              }
            }
            const nextStep  = aSwState.steps[pos.stepIndex] ?? aSwState.steps[0];
            const nextDisplayType = nextStep.trades?.[0]?.contractType || nextStep.contractType || 'DIGITEVEN';
            const nextLabel = TRADE_OPTIONS.find(t => t.value === nextDisplayType)?.label || nextDisplayType;
            set({ adaptiveLiveStatus: `${nextLabel} [Step ${pos.stepIndex + 1}, ${pos.repCount + 1}/${nextStep.reps}]` });
          }

          if (ss) {
            const isCompounding = useDerivStore.getState().compoundProfits;
            if (isWin) {
              ss.won++; ss.totalProfit += resultProfit; ss.lossCount = 0;
              if (isCompounding) {
                const raw = ss.currentStake + resultProfit;
                ss.currentStake = Math.max(baseStake, Math.round(raw * 100) / 100);
              } else {
                ss.currentStake = Math.round(baseStake * 100) / 100;
              }
              state.strategies.forEach(strat => { eng.patternPos[strat.id] = 0; });
            } else {
              ss.lost++; ss.totalProfit += resultProfit; ss.lossCount++;
              if (isCompounding) {
                ss.currentStake = Math.round(baseStake * 100) / 100;
                ss.lossCount = 0;
              } else if (state.isMartingaleEnabled !== false && (state.tradingMode === 'continuous' || state.tradingMode === 'target')) {
                const rawNextStake = ss.currentStake * parseFloat(state.martingale || '2.1');
                const maxMartingaleCap = baseStake * Math.pow(parseFloat(state.martingale || '2.1'), 10);
                const nextStake = Math.round(Math.min(rawNextStake, maxMartingaleCap) * 100) / 100;

                const account = derivState.account;
                const balance = account?.balance;
                // NOTE: balance===0 is transient — only halt on confirmed positive balance.
                if (balance !== undefined && balance !== null && !isNaN(balance) && balance > 0 && nextStake > balance) {
                  ss.currentStake = nextStake; // Preserve accurate stake, DO NOT reset to base!
                  get().stopBot(
                    `⛔ Max Martingale / Insufficient Balance: Next stake USD ${nextStake.toFixed(2)} exceeds account balance USD ${balance.toFixed(2)}. Bot stopped to protect remaining funds.`
                  );
                  return;
                }

                ss.currentStake = nextStake;
              } else {
                ss.currentStake = Math.round(baseStake * 100) / 100;
              }
            }
          }
        }

        // Real streak tracking → auto-switch to virtual
        // Only runs when a round fully settles (roundFinalWon >= 0) or for
        // legacy single-trade cases (no roundId). Dual pushes (1W+1L) skip
        // streak updates so they don't corrupt rConsecWins/rConsecLosses.
        const roundJustSettled = roundFinalWon >= 0; // true only when resolveRound just fired
        const isRoundPush = roundJustSettled && roundFinalWon > 0 && roundFinalLost > 0;
        const shouldUpdateStreak = !isRoundPush && (roundJustSettled || !roundId);

        if (shouldUpdateStreak) {
          const vsState = derivState.virtualSettings;
          let { rConsecWins, rConsecLosses, realWins, realLosses } = vsState;

          // Determine round outcome: for round trades use final tally, for single use isWin
          const roundIsWin = roundJustSettled ? roundFinalWon > roundFinalLost : isWin;
          if (roundIsWin) { rConsecWins++; rConsecLosses = 0; realWins++; }
          else            { rConsecWins = 0; rConsecLosses++; realLosses++; }

          const isVsActive = Boolean(get().adaptiveSwitch?.enabled && get().adaptiveSwitch?.virtualSwitcher?.enabled);
          if (isVsActive && !roundJustSettled) {
            processVirtualSwitcherRealResult(roundIsWin, get, set);
          }

          let newIsVirtual = isVsActive ? useDerivStore.getState().virtualSettings.isVirtualMode : vsState.isVirtualMode;
          const curPS = vsState.patternSwitcher;
          const isGateBCycleActive = Boolean(curPS?.enabled && curPS.gateB?.enabled && eng.virtualPatternState.inGateBCycle);

          if (!isVsActive) {
            if (isGateBCycleActive) {
              if (roundIsWin) {
                eng.virtualPatternState.gateBRealConsecWins = (eng.virtualPatternState.gateBRealConsecWins || 0) + 1;
                eng.virtualPatternState.gateBRealConsecLosses = 0;
                eng.virtualPatternState.gateBRealTotalWins = (eng.virtualPatternState.gateBRealTotalWins || 0) + 1;
              } else {
                eng.virtualPatternState.gateBRealConsecWins = 0;
                eng.virtualPatternState.gateBRealConsecLosses = (eng.virtualPatternState.gateBRealConsecLosses || 0) + 1;
                eng.virtualPatternState.gateBRealTotalLosses = (eng.virtualPatternState.gateBRealTotalLosses || 0) + 1;
              }
              eng.virtualPatternState.gateBRealTotalTrades = (eng.virtualPatternState.gateBRealTotalTrades || 0) + 1;
            }

            // Check Master Return: Start Real → Switch to Virtual
            let masterReturnHit = false;
            if (vsState.scalpMode?.enabled) {
              // ⚡ SCALP MODE for normal virtual system
              const smMaxWins = Math.max(1, Number(vsState.scalpMode.maxRealWins) || 1);
              const smMaxLosses = Math.max(1, Number(vsState.scalpMode.maxRealLosses) || 1);
              const onLossAfterWin = vsState.scalpMode.onLossAfterWin || 'recover_1win';
              const smFirst = vsState._scalpFirstTrade ?? null;
              const smNewFirst: 'win' | 'loss' = smFirst !== null ? smFirst : (roundIsWin ? 'win' : 'loss');
              const smWins = (vsState._scalpRealWins || 0) + (roundIsWin ? 1 : 0);
              const smLosses = (vsState._scalpRealLosses || 0) + (roundIsWin ? 0 : 1);
              const wasRecovering = Boolean(vsState._scalpRecovering);
              let newRecovering = wasRecovering;

              if (smNewFirst === 'loss') {
                if (roundIsWin || smLosses >= smMaxLosses) masterReturnHit = true;
              } else {
                if (roundIsWin) {
                  if (wasRecovering || smWins >= smMaxWins) masterReturnHit = true;
                } else {
                  if (onLossAfterWin === 'exit_immediate') {
                    masterReturnHit = true;
                  } else {
                    if (smLosses >= smMaxLosses) {
                      masterReturnHit = true;
                    } else {
                      newRecovering = true;
                    }
                  }
                }
              }

              if (!masterReturnHit) {
                useDerivStore.getState().setVirtualSettings({
                  _scalpFirstTrade: smNewFirst,
                  _scalpRealWins: smWins,
                  _scalpRealLosses: smLosses,
                  _scalpRecovering: newRecovering,
                } as any);
              } else {
                useDerivStore.getState().setVirtualSettings({
                  _scalpFirstTrade: null,
                  _scalpRealWins: 0,
                  _scalpRealLosses: 0,
                  _scalpRecovering: false,
                } as any);
              }
            } else if (vsState.startRealToVirtual) {
              const streak = vsState.rTriggerType === 'losses' ? rConsecLosses : rConsecWins;
              const threshold = Math.max(1, Number(vsState.rThreshold) || 1);
              const val = vsState.rTriggerMode === 'total' 
                ? (vsState.rTriggerType === 'losses' ? realLosses : realWins) 
                : streak;
              if (val >= threshold) {
                masterReturnHit = true;
              }
            }

            if (masterReturnHit) {
              // Master Return hit: Full reset back to Gate A (Digit Pattern)
              newIsVirtual = true;
              rConsecWins = 0;
              rConsecLosses = 0;
              realWins = 0;
              realLosses = 0;
              const cLockCur = get().continuousLock;
              const isLockedOn = Boolean(cLockCur?.enabled && eng.lockState.locked && eng.lockState.symbol);
              eng.virtualPatternState = {
                phase: 'scanning_box1',
                currentBoxIndex: 0,
                lockedSymbol: isLockedOn ? eng.lockState.symbol : null,
                ticksWaited: 0,
                lastTickEpoch: 0,
                inGateBCycle: false,
                gateBConsecWins: 0,
                gateBConsecLosses: 0,
                gateBTotalWins: 0,
                gateBTotalLosses: 0,
                gateBTotalTrades: 0,
                gateBHistory: [],
                gateBRealConsecWins: 0,
                gateBRealConsecLosses: 0,
                gateBRealTotalWins: 0,
                gateBRealTotalLosses: 0,
                gateBRealTotalTrades: 0,
              };
              const masterMsg = vsState.scalpMode?.enabled
                ? `⚡ SCALP MODE: Target reached! Returned to Gate A (Digit Pattern Scanning).`
                : `⚡ Master Real Target [${vsState.rThreshold} ${vsState.rTriggerType}] hit! Returned to Gate A (Digit Pattern Scanning).`;
              get().addJournal('switcher', 'Master Return → Gate A', masterMsg);
              set({
                botStatusMsg: masterMsg,
                virtualPatternStatus: {
                  phase: 'scanning_box1',
                  currentBoxIndex: 0,
                  lockedSymbol: isLockedOn ? eng.lockState.symbol : null,
                  ticksWaited: 0,
                  timeout: 0,
                  inGateBCycle: false,
                  gateBConsecWins: 0,
                  gateBConsecLosses: 0,
                  gateBTotalWins: 0,
                  gateBTotalLosses: 0,
                  gateBTotalTrades: 0,
                  gateBRealConsecWins: 0,
                  gateBRealConsecLosses: 0,
                  gateBRealTotalWins: 0,
                  gateBRealTotalLosses: 0,
                  gateBRealTotalTrades: 0,
                }
              });
            } else if (isGateBCycleActive) {
              // Master Return NOT hit yet: check Gate B Real -> Virtual sub-cycle return
              const gb = curPS!.gateB!;
              const retType = (gb.realReturnTriggerType || 'wins') as 'wins' | 'losses' | 'trades';
              const retMode = (gb.realReturnMode || 'consec') as 'consec' | 'total';
              const retThresh = Math.max(1, Number(gb.realReturnThreshold) || 1);

              let subCount = 0;
              if (retType === 'wins') {
                subCount = retMode === 'consec' ? (eng.virtualPatternState.gateBRealConsecWins || 0) : (eng.virtualPatternState.gateBRealTotalWins || 0);
              } else if (retType === 'losses') {
                subCount = retMode === 'consec' ? (eng.virtualPatternState.gateBRealConsecLosses || 0) : (eng.virtualPatternState.gateBRealTotalLosses || 0);
              } else {
                subCount = eng.virtualPatternState.gateBRealTotalTrades || 0;
              }

              if (subCount >= retThresh) {
                // Gate B Real -> Virtual Sub-cycle condition met!
                newIsVirtual = true;
                eng.virtualPatternState.phase = 'gate_b';
                eng.virtualPatternState.inGateBCycle = true;
                eng.virtualPatternState.gateBConsecWins = 0;
                eng.virtualPatternState.gateBConsecLosses = 0;
                eng.virtualPatternState.gateBTotalWins = 0;
                eng.virtualPatternState.gateBTotalLosses = 0;
                eng.virtualPatternState.gateBTotalTrades = 0;
                eng.virtualPatternState.gateBHistory = [];
                eng.virtualPatternState.gateBRealConsecWins = 0;
                eng.virtualPatternState.gateBRealConsecLosses = 0;
                eng.virtualPatternState.gateBRealTotalWins = 0;
                eng.virtualPatternState.gateBRealTotalLosses = 0;
                eng.virtualPatternState.gateBRealTotalTrades = 0;

                const masterProgress = vsState.scalpMode?.enabled
                  ? ` (Scalp: ${vsState._scalpFirstTrade ?? 'start'}|W:${vsState._scalpRealWins || 0}|L:${vsState._scalpRealLosses || 0})`
                  : vsState.startRealToVirtual
                  ? ` (Master: ${vsState.rTriggerMode === 'total' ? (vsState.rTriggerType === 'losses' ? realLosses : realWins) : (vsState.rTriggerType === 'losses' ? rConsecLosses : rConsecWins)}/${vsState.rThreshold} ${vsState.rTriggerType})`
                  : '';
                const cycleMsg = `🔷 Gate B Real Cycle (${retThresh} ${retMode === 'consec' ? 'streak ' : 'total '}${retType}) met! Cycling back to Gate B Virtual${masterProgress}.`;
                get().addJournal('switcher', 'Gate B Real → Gate B Virtual', cycleMsg);
                set({
                  botStatusMsg: cycleMsg,
                  virtualPatternStatus: {
                    phase: 'gate_b',
                    currentBoxIndex: 0,
                    lockedSymbol: eng.virtualPatternState.lockedSymbol || (eng.lockState.locked ? eng.lockState.symbol : null),
                    ticksWaited: 0,
                    timeout: 0,
                    inGateBCycle: true,
                    gateBConsecWins: 0,
                    gateBConsecLosses: 0,
                    gateBTotalWins: 0,
                    gateBTotalLosses: 0,
                    gateBTotalTrades: 0,
                    gateBRealConsecWins: 0,
                    gateBRealConsecLosses: 0,
                    gateBRealTotalWins: 0,
                    gateBRealTotalLosses: 0,
                    gateBRealTotalTrades: 0,
                  }
                });
              } else {
                // Real trade finished, still in Gate B Real
                set({
                  virtualPatternStatus: {
                    phase: 'gate_b_real',
                    currentBoxIndex: 0,
                    lockedSymbol: eng.virtualPatternState.lockedSymbol || (eng.lockState.locked ? eng.lockState.symbol : null),
                    ticksWaited: 0,
                    timeout: 0,
                    inGateBCycle: true,
                    gateBConsecWins: 0,
                    gateBConsecLosses: 0,
                    gateBTotalWins: 0,
                    gateBTotalLosses: 0,
                    gateBTotalTrades: 0,
                    gateBRealConsecWins: eng.virtualPatternState.gateBRealConsecWins || 0,
                    gateBRealConsecLosses: eng.virtualPatternState.gateBRealConsecLosses || 0,
                    gateBRealTotalWins: eng.virtualPatternState.gateBRealTotalWins || 0,
                    gateBRealTotalLosses: eng.virtualPatternState.gateBRealTotalLosses || 0,
                    gateBRealTotalTrades: eng.virtualPatternState.gateBRealTotalTrades || 0,
                  }
                });
              }
            }
          }
          derivState.setVirtualSettings({
            isVirtualMode: isVsActive ? useDerivStore.getState().virtualSettings.isVirtualMode : newIsVirtual,
            startVirtualToReal: isVsActive ? false : vsState.startVirtualToReal,
            startRealToVirtual: isVsActive ? false : vsState.startRealToVirtual,
            isDoubleVirtual: isVsActive ? false : vsState.isDoubleVirtual,
            rConsecWins, rConsecLosses, realWins, realLosses,
          });
        }

        // Stop if limits hit — only check once the full round has settled,
        // or for legacy single-contract trades (no roundId).
        // Running this per-contract causes premature stops in dual mode when
        // one winning leg tips the profit target before the second contract resolves.
        const shouldCheckLimits = roundJustSettled || !roundId;
        if (shouldCheckLimits) {
          const liveStats = get().globalStats;
          const tpMode = state.targetProfitMode || 'profit';
          const slMode = state.stopLossMode || 'loss';

          if (tpMode === 'wins') {
            if (liveStats.won >= parseInt(state.targetProfit)) {
              get().stopBot(`🏆 Target wins reached (${liveStats.won}/${state.targetProfit} wins)!`);
            }
          } else {
            if (liveStats.totalProfit >= parseFloat(state.targetProfit)) {
              get().stopBot(`🏆 Target profit reached (+$${liveStats.totalProfit.toFixed(2)} / Goal: $${state.targetProfit})!`);
            }
          }

          if (slMode === 'losses') {
            if (liveStats.lost >= parseInt(state.stopLoss)) {
              get().stopBot(`🛑 Stop losses reached (${liveStats.lost}/${state.stopLoss} losses)!`);
            }
          } else {
            if (liveStats.totalProfit <= -parseFloat(state.stopLoss)) {
              get().stopBot(`🛑 Stop loss reached (-$${Math.abs(liveStats.totalProfit).toFixed(2)} / Limit: -$${state.stopLoss})!`);
            }
          }

          if (state.tradingMode === 'once') {
            get().stopBot('⚡ Single trade completed (Trade once per signal mode).');
          }
        }

        eng.activeTrades.delete(requestId);
        eng.cooldown[`${stratId}_${symbol}`] = Date.now();
        eng.lastTradeTime = Date.now();
      },

    }),
    {
      name: 'laxprime-bot-v1',
      storage: createJSONStorage(() => {
        // SSR-safe
        if (typeof window === 'undefined') {
          return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
        }
        return localStorage;
      }),
      // Persist settings AND the last 500 trade logs + global stats for long-running sessions
      partialize: (state) => ({
        stake:           state.stake,
        tradeLogs:       (state.tradeLogs || []).slice(0, 500),
        globalStats:     state.globalStats,
        targetProfit:    state.targetProfit,
        targetProfitMode: state.targetProfitMode,
        stopLoss:        state.stopLoss,
        stopLossMode:    state.stopLossMode,
        martingale:      state.martingale,
        isMartingaleEnabled: state.isMartingaleEnabled,
        tradingMode:     state.tradingMode,
        strategies:      state.strategies,
        selectedMarkets: state.selectedMarkets,
        theme:           state.theme,
        crossMarketDelay: state.crossMarketDelay,
        adaptiveSwitch:  state.adaptiveSwitch,
        continuousLock:  state.continuousLock,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        if (typeof window !== 'undefined') {
          const wasActive = localStorage.getItem('laxprime_active_session') === 'true';
          if (!wasActive) {
            // User stopped bot and reloaded/refreshed — start fresh with clean slate
            state.tradeLogs = [];
            state.globalStats = { won: 0, lost: 0, totalProfit: 0, totalTrades: 0 };
          }
        }
      },
    },
  ),
);

// Module-scope singleton callback to delegate to the current Zustand store instance
const onTradeWSEvent = (type: string, data: any) => {
  useBotStore.getState()._handleTradeEvent(type, data);
};

if (typeof window !== 'undefined') {
  const WIN = window as any;
  if (WIN.__laxprime_bot_listener_fn__) {
    tradeWS.offEvent(WIN.__laxprime_bot_listener_fn__);
  }
  WIN.__laxprime_bot_listener_fn__ = onTradeWSEvent;
  tradeWS.onEvent(onTradeWSEvent);
}
