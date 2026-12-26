#!/usr/bin/env bun
/// <reference types="bun" />

// SP Funds (Sharia-Compliant ETFs) static feed. Bun-only, zero runtime dependencies.
// Console/reporting shape, config-file precedence and the N-PORT/Python-free helpers follow
// the shared family conventions; the holdings-CSV contract matches the other TidalFG-hosted brands.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// --- TLS trust store (identical in every ETF repo) ---
const SYSTEM_CA_MARKER = 'ETF_UPDATER_SYSTEM_CA';
const CERT_ERROR = /UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_HAS_EXPIRED|unable to get (?:local )?issuer certificate|self[- ]signed certificate|certificate has expired/i;

export function isCertError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  return CERT_ERROR.test(`${String(e?.code ?? '')} ${String(e?.message ?? '')}`) || (e?.cause ? isCertError(e.cause) : false);
}

export function systemCaActive(env: Record<string, string | undefined> = process.env, execArgv: string[] = process.execArgv): boolean {
  return execArgv.includes('--use-system-ca') || env.NODE_USE_SYSTEM_CA === '1' || env[SYSTEM_CA_MARKER] === '1';
}

export function reexecWithSystemCa(): never {
  const child = Bun.spawnSync([process.execPath, '--use-system-ca', ...process.argv.slice(1)], {
    env: { ...process.env, [SYSTEM_CA_MARKER]: '1' },
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  process.exit(child.exitCode ?? 1);
}

/** mode: auto (restart once on an untrusted-certificate error), true (restart now), false (never). */
export function installSystemCa(mode: string, reexec: () => never = reexecWithSystemCa, active: boolean = systemCaActive()): void {
  if (mode === 'false' || active) return;
  if (mode === 'true') reexec();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    try { return await realFetch(...args); }
    catch (error) {
      if (!isCertError(error)) throw error;
      console.error('[ notice    ] TLS certificate not trusted; restarting once with --use-system-ca');
      return reexec();
    }
  }) as typeof fetch;
}

export type JsonRecord = Record<string, unknown>;
export type SheetRow = Record<string, string>;
export type Sheet = { headers: string[]; rows: SheetRow[]; asOfDate: string | null };

export type OfficialReturnRow = {
  asOfDate: string | null;
  ytd: number | null;
  yr1: number | null;
  yr3: number | null;
  yr5: number | null;
  yr10: number | null;
  sinceInception: number | null;
};
export type NumericReturnKey = Exclude<keyof OfficialReturnRow, 'asOfDate'>;
export const emptyReturns = (): OfficialReturnRow => ({
  asOfDate: null, ytd: null, yr1: null, yr3: null, yr5: null, yr10: null, sinceInception: null,
});

export type CatalogFund = {
  ticker: string;
  name: string | null;
  category: string | null;
  fundPage: string;
  inceptionDate: string | null;
  terValue: number | null;
  netTerValue: number | null;
  aumValue: number | null;
  officialReturns: OfficialReturnRow;
};

export type FundDetails = CatalogFund & {
  cusip: string | null;
  isin: string | null;
  indexTicker: string | null;
  exchange: string | null;
  navValue: number | null;
  navAsOfDate: string | null;
  secYield: number | null;
  distributionRate: number | null;
  frequency: string | null;
  midpoint: number | null;
  premiumDiscount: number | null;
  /** Gross expense ratio when the page publishes one; `terValue` is the net (or only) figure. */
  terGrossValue?: number | null;
  closePriceValue?: number | null;
};

export type Dividend = {
  epoch: number;
  amount: number;
  exDate: string;
  recordDate: string | null;
  payDate: string | null;
};

// adjCloseRaw: Yahoo's unrounded value, only used to tell float noise from a real change (never persisted).
export type ChartDay = { date: string; close: number; adjClose: number; volume: number; adjCloseRaw?: number };
export type ParsedChart = {
  days: ChartDay[];
  dividends: Dividend[];
  exchange: string | null;
  firstTradeDate: string | null;
  longName: string | null;
};

export const HOLDINGS_HEADERS = ['Name', 'Ticker', 'Identifier', 'Weight', 'Market Value', 'Shares Held', 'Asset Category'];
/** Funds whose holdings legitimately fail a holdingsGuard check (geared, futures, look-through, top-N lists): ticker, or '*' for every fund -> relaxed checks. */
export const HOLDINGS_GUARD_RELAX: Record<string, string[]> = {};
/** Funds the issuer closed, each confirmed from an SEC filing or the issuer notice (`source`): never fetched or guarded, last published data kept, index row marked closed. */
export const CLOSED_FUNDS: ClosedFund[] = [];
export const HISTORY_HEADERS = ['Date', 'Close', 'Adj Close', 'Volume'];

export const SPFUNDS_SITE = 'https://www.sp-funds.com';
export const SPFUNDS_LINEUP_URL = `${SPFUNDS_SITE}/`;
export const holdingsCsvUrl = (ticker: string): string =>
  `${SPFUNDS_SITE}/wp-content/uploads/data/TidalFG_Holdings_${sanitizeTicker(ticker)}.csv`;
export const holdingsCsvProvenanceUrl = (ticker: string): string =>
  `${SPFUNDS_SITE}/wp-content/uploads/data/TidalFG_Holdings_${sanitizeTicker(ticker)}.csv`;
export const fundPageUrl = (ticker: string): string => `${SPFUNDS_SITE}/${sanitizeTicker(ticker).toLowerCase()}/`;
/**
 * Explicit period1/period2 (a `range=` parameter is ignored next to them): `max` starts at
 * the epoch, `<N>y` starts N years before now, so HISTORY_RANGE really limits the window.
 */
export const yahooChartUrl = (ticker: string, range: string = 'max', nowMs: number = Date.now()): string => {
  // +1 day: Yahoo excludes the final bar when period2 is exactly now.
  const nowSec = Math.floor(nowMs / 1000);
  const period2 = nowSec + 86_400;
  const years = /^(\d+)y$/i.exec(range.trim());
  const period1 = years ? Math.max(0, Math.floor(nowSec - Number(years[1]) * 365.25 * 86_400)) : 0;
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sanitizeTicker(ticker))}` +
    `?period1=${period1}&period2=${period2}&interval=1d&events=div%7Csplit&includeAdjustedClose=true`;
};
export const yahooChartProvenanceUrl = (ticker: string): string =>
  `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sanitizeTicker(ticker))}`;

// Two registrants file the SP Funds ETFs' Form N-PORT-P filings.
export const TIDAL_TRUST = { name: 'Tidal Trust I', cik: '0001742912', formerName: 'Tidal ETF Trust', fileNumber: '811-23472' };
export const SPFUNDS_TRUST = { name: 'SP Funds Trust', cik: '0001989916', fileNumber: '811-23770' };
export const SPFUNDS_TICKERS = ['SPUS', 'SPRE', 'SPSK', 'SPTE', 'SPWO'] as const;
export const trustForTicker = (ticker: string): { name: string; cik: string } =>
  ['SPTE', 'SPWO'].includes(sanitizeTicker(ticker)) ? SPFUNDS_TRUST : TIDAL_TRUST;

export const SEC_FUND_TICKERS_URL = 'https://www.sec.gov/files/company_tickers_mf.json';
export const SEC_COMPANY_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function decodeXml(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

/** Strip markup/entities and normalise whitespace. */
export function cleanText(raw: unknown): string {
  if (raw === null || raw === undefined || typeof raw === 'object') return '';
  return decodeXml(String(raw).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function sanitizeTicker(raw: unknown): string {
  return cleanText(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function numberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  let text = cleanText(raw).replace(/[$,%\s]/g, '').replace(/\u2212/g, '-');
  if (!text || /^(?:-|—|–|N\/?A|--|null|nan)$/i.test(text)) return null;
  if (/^\(.+\)$/.test(text)) text = '-' + text.slice(1, -1);
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * Prices on the fund pages are published with a magnitude suffix ("$3274.89m",
 * "$3.28B"); numberOrNull would drop them, so money parsing understands K/M/B/T.
 */
export function parseMoneyNumber(raw: unknown): number | null {
  const text = cleanText(raw).replace(/[$,\s]/g, '');
  if (!text) return null;
  const match = /^([+-]?[\d.]+)\s*([KMBT])?$/i.exec(text);
  if (!match) return numberOrNull(raw);
  const suffix = match[2] ? AMOUNT_SUFFIXES[match[2].toUpperCase()] ?? 1 : 1;
  const value = Number(match[1]) * suffix;
  return Number.isFinite(value) ? value : null;
}

export function round(value: number, digits = 6): number {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

/** `10/01/2026`, `2026-10-01`, `Oct 1 2026` -> `2026-10-01`; null when unparseable. Pure calendar text (shared calendar-dates block), the same day in every time zone. */
export function toIsoDate(raw: unknown): string | null {
  return calendarIso(cleanText(raw)) ?? null;
}

/** `10/01/2026` -> `Oct 1 2026` (the display format the shared feed publishes). */
export function formatUsDate(raw: unknown): string | null {
  const iso = toIsoDate(raw);
  if (!iso) return null;
  const [year, month, day] = iso.split('-');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[Number(month) - 1]} ${Number(day)} ${year}`;
}

/** `Sep 30 2026` (zero-padded day, UTC) from an ISO date; the date text the sibling feeds publish. */
export function formatSheetDate(raw: unknown): string {
  const iso = toIsoDate(raw);
  if (!iso) return cleanText(raw);
  const [year, month, day] = iso.split('-');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[Number(month) - 1]} ${day} ${year}`;
}

/** ISO timestamp without milliseconds (`2026-10-01T12:00:00Z`). */
export function isoStamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function epochToIsoDate(epoch: number): string {
  return new Date(epoch * 1000).toISOString().slice(0, 10);
}

export function formatAumDisplay(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e12) return `$${(value / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(2)}K`;
  return `$${value.toFixed(2)}`;
}

export function formatMoneyText(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(2)}`;
}

export function formatMoney(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `$${Math.round(value).toLocaleString('en-US')}`;
}

export function formatPercentText(value: number | null, digits = 2): string {
  return value === null ? '—' : `${value.toFixed(digits)}%`;
}

/** Weight as a plain percent number text, the provider's own precision: `14.14%` -> `14.14`. */
export function normalizeWeightText(raw: unknown): string {
  const text = cleanText(raw);
  if (!text || text === '—') return '';
  const value = numberOrNull(text);
  if (value === null) return text;
  return String(value);
}

/** Plain numeric text of a money cell (`$30956597.21` -> `30956597.21`), empty when there is none. */
export function normalizeMoneyCell(raw: unknown): string {
  const value = numberOrNull(raw);
  return value === null ? '' : String(value);
}

/** Holdings rows in the plain-numeric sibling shape (also converts rows published by older runs). */
export function normalizeHoldingsRow(row: SheetRow): SheetRow {
  return { ...row, Weight: normalizeWeightText(row['Weight']), 'Market Value': normalizeMoneyCell(row['Market Value']) };
}

// ---------------------------------------------------------------------------
// Configuration: checked-in JSON defaults, nonblank ENV always wins
// ---------------------------------------------------------------------------

type Range = { min: number; max: number };
export type ReturnPeriod = 'YTD' | '1Y' | '3Y' | '5Y' | '10Y';
const RETURN_PERIODS: readonly ReturnPeriod[] = ['YTD', '1Y', '3Y', '5Y', '10Y'];
type RangeMap = Partial<Record<ReturnPeriod, Range>>;

export type UpdaterConfig = {
  concurrency: number;
  requestSleep: number;
  maxFetches: number;
  holdingsPageSize: number;
  historyPageSize: number;
  maxRetries: number;
  tickers: string[];
  historyRange: string;
  edgarFallback: boolean;
  skipSpFunds: boolean;
  skipYahoo: boolean;
  secUa: string;
  aumRange?: Range & { source?: string };
  terRange?: Range;
  dividendYieldRange?: Range;
  secYieldRange?: Range;
  performanceRanges: RangeMap;
  totalReturnRanges: RangeMap;
};

export const AUM_PRESET_BOUNDS = {
  nano: { min: 0, max: 10_000_000 },
  micro: { min: 10_000_000, max: 300_000_000 },
  small: { min: 300_000_000, max: 2_000_000_000 },
  mid: { min: 2_000_000_000, max: 10_000_000_000 },
  large: { min: 10_000_000_000, max: undefined },
} as const;
type AumPreset = keyof typeof AUM_PRESET_BOUNDS;
export const AMOUNT_SUFFIXES: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

export const SEC_UA_DEFAULT = '';

// File defaults and explicit overrides, resolved identically by the CLI and the workflow.
// Precedence: config file < advanced JSON < nonblank named inputs < environment (an explicitly
// set environment variable wins even when empty) < protected Actions variables (workflow only,
// passed as the environment layer). Allowlisted scalar controls only, strictly validated.
export const CONTROL_NAMES = [
  'MAX_FETCHES', 'REQUEST_SLEEP', 'CONCURRENCY', 'TICKERS', 'AUM', 'TER', 'DIVIDEND_YIELD', 'SEC_YIELD',
  'HOLDINGS_PAGE_SIZE', 'HISTORY_PAGE_SIZE', 'MAX_RETRIES', 'HISTORY_RANGE',
  ...['PERFORMANCE', 'TOTAL_RETURN'].flatMap((prefix) => ['YTD', '1Y', '3Y', '5Y', '10Y'].map((period) => `${prefix}_${period}`)),
  'SEC_UA', 'SKIP_SPFUNDS', 'SKIP_YAHOO', 'EDGAR_FALLBACK', 'VERBOSE', 'USE_SYSTEM_CA',
] as const;
export type ControlName = (typeof CONTROL_NAMES)[number];
export const CONFIG_FILE_URL = new URL('./update-data.config.json', pathToFileURL(__filename).href);
/** Environment aliases accepted next to the canonical control name. */
const CONTROL_ALIASES: Partial<Record<ControlName, string[]>> = { SKIP_SPFUNDS: ['SKIP_SP_FUNDS'] };

export function resolveControls(
  file: unknown = {},
  advanced: unknown = {},
  inputs: unknown = {},
  env: Record<string, string | undefined> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  const known = new Set<string>(CONTROL_NAMES);
  const apply = (value: unknown, skipEmpty = false): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Configuration must be a JSON object');
    for (const [key, raw] of Object.entries(value)) {
      if (!known.has(key)) throw new Error(`Unknown updater control: ${key}`);
      if (skipEmpty && (raw === '' || raw === undefined || raw === null)) continue;
      if (!['string', 'number', 'boolean'].includes(typeof raw)) throw new Error(`${key}: expected string, number or boolean`);
      const text = String(raw);
      if (/[\r\n\0]/.test(text)) throw new Error(`${key}: multiline/control characters are not allowed`);
      result[key] = text;
    }
  };
  apply(file);
  apply(advanced);
  apply(inputs, true);
  for (const key of CONTROL_NAMES) {
    const value = [key, ...(CONTROL_ALIASES[key] ?? [])].map((name) => env[name]).find((candidate) => candidate !== undefined);
    if (value !== undefined) apply({ [key]: value });
  }
  readConfig(result); // validate every control before any request or write
  return result;
}

export async function runtimeControls(env: Record<string, string | undefined> = process.env): Promise<Record<string, string>> {
  let file: unknown = {};
  try {
    file = JSON.parse(await readFile(CONFIG_FILE_URL, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return resolveControls(file, {}, {}, env);
}

function parseInteger(controls: Record<string, string | undefined>, name: string, min: number, fallback: number): number {
  const raw = (controls[name] ?? '').trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) throw new Error(`${name}: expected integer >= ${min}`);
  return Number(raw);
}

function parseFlag(controls: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const raw = (controls[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (/^(1|true|yes|y|on)$/.test(raw)) return true;
  if (/^(0|false|no|n|off)$/.test(raw)) return false;
  throw new Error(`${name}: expected boolean`);
}

/** USE_SYSTEM_CA: auto (default, also when blank) | true | false, case-insensitive. */
export function parseSystemCaMode(controls: Record<string, string | undefined>): 'auto' | 'true' | 'false' {
  const raw = (controls['USE_SYSTEM_CA'] ?? '').trim().toLowerCase();
  if (!raw) return 'auto';
  if (raw === 'auto' || raw === 'true' || raw === 'false') return raw;
  throw new Error('USE_SYSTEM_CA: expected auto, true or false');
}

function parseBound(name: string, text: string, aum: boolean): number | undefined {
  const bound = text.trim().toLowerCase();
  if (!bound) return undefined;
  if (aum && bound in AUM_PRESET_BOUNDS) return AUM_PRESET_BOUNDS[bound as AumPreset].min;
  const match = (aum ? /^(\d+(?:\.\d+)?|\.\d+)\s*([kmbt])?$/ : /^(-?(?:\d+(?:\.\d+)?|\.\d+))$/).exec(bound);
  if (!match) throw new Error(`${name}: invalid bound "${text.trim()}"`);
  const value = Number(match[1]) * (match[2] ? AMOUNT_SUFFIXES[match[2].toUpperCase()] ?? 1 : 1);
  if (!Number.isFinite(value)) throw new Error(`${name}: invalid bound "${text.trim()}"`);
  return value;
}

function parseRangeStrict(name: string, raw: string, aum: boolean): (Range & { source?: string }) | undefined {
  const text = cleanText(raw);
  if (!text || text === ':') return undefined;
  if (aum && text.toLowerCase() in AUM_PRESET_BOUNDS) {
    const preset = AUM_PRESET_BOUNDS[text.toLowerCase() as AumPreset];
    return { min: preset.min, max: preset.max ?? Number.POSITIVE_INFINITY, source: text.toLowerCase() };
  }
  const parts = text.split(':');
  if (parts.length !== 2) throw new Error(`${name}: expected min:max`);
  const min = parseBound(name, parts[0], aum) ?? (aum ? 0 : Number.NEGATIVE_INFINITY);
  const max = parseBound(name, parts[1], aum) ?? Number.POSITIVE_INFINITY;
  if (min > max) throw new Error(`${name}: min must not exceed max`);
  return aum ? { min, max, source: text } : { min, max };
}

export const parseAumRange = (raw: string): (Range & { source?: string }) | undefined => parseRangeStrict('AUM', raw, true);
export const parseRange = (raw: string, name = 'range'): Range | undefined => parseRangeStrict(name, raw, false);

function parseRanges(controls: Record<string, string | undefined>, prefix: 'PERFORMANCE' | 'TOTAL_RETURN'): RangeMap {
  const ranges: RangeMap = {};
  for (const period of RETURN_PERIODS) {
    const range = parseRange(controls[`${prefix}_${period}`] ?? '', `${prefix}_${period}`);
    if (range) ranges[period] = range;
  }
  return ranges;
}

/** Turns resolved (string) controls into the typed config; every invalid value is an error, never a fallback. */
export function readConfig(controls: Record<string, string | undefined> = {}): UpdaterConfig {
  const requestSleepRaw = (controls['REQUEST_SLEEP'] ?? '').trim();
  if (requestSleepRaw && (!/^\d+(?:\.\d+)?$/.test(requestSleepRaw) || !Number.isFinite(Number(requestSleepRaw)))) {
    throw new Error('REQUEST_SLEEP: expected nonnegative seconds');
  }
  const historyRange = (controls['HISTORY_RANGE'] ?? '').trim().toLowerCase() || 'max';
  if (!/^(max|\d+y)$/.test(historyRange)) throw new Error('HISTORY_RANGE: expected max or <N>y');
  if (/^0+y$/.test(historyRange)) throw new Error('HISTORY_RANGE: expected max or <N>y with N >= 1');
  parseFlag(controls, 'VERBOSE', false); // validated here; applied through process.env in main()
  parseSystemCaMode(controls);
  const tickersRaw = controls['TICKERS'] ?? '';
  return {
    concurrency: parseInteger(controls, 'CONCURRENCY', 1, 2),
    requestSleep: requestSleepRaw ? Number(requestSleepRaw) : 1,
    maxFetches: parseInteger(controls, 'MAX_FETCHES', 0, 0),
    holdingsPageSize: parseInteger(controls, 'HOLDINGS_PAGE_SIZE', 1, 250),
    historyPageSize: parseInteger(controls, 'HISTORY_PAGE_SIZE', 1, 1000),
    maxRetries: parseInteger(controls, 'MAX_RETRIES', 1, 2),
    tickers: tickersRaw.split(/[\s,;]+/).map(sanitizeTicker).filter(Boolean),
    historyRange,
    edgarFallback: parseFlag(controls, 'EDGAR_FALLBACK', true),
    skipSpFunds: parseFlag(controls, 'SKIP_SPFUNDS', false),
    skipYahoo: parseFlag(controls, 'SKIP_YAHOO', false),
    // EDGAR requires a declared identity with a reachable contact ("Company Name email").
    secUa: (controls['SEC_UA'] ?? '').trim() || SEC_UA_DEFAULT,
    aumRange: parseAumRange(controls['AUM'] ?? ''),
    terRange: parseRange(controls['TER'] ?? '', 'TER'),
    dividendYieldRange: parseRange(controls['DIVIDEND_YIELD'] ?? '', 'DIVIDEND_YIELD'),
    secYieldRange: parseRange(controls['SEC_YIELD'] ?? '', 'SEC_YIELD'),
    performanceRanges: parseRanges(controls, 'PERFORMANCE'),
    totalReturnRanges: parseRanges(controls, 'TOTAL_RETURN'),
  };
}

export const USAGE = `
SP Funds static feed updater (Bun, zero runtime dependencies).

Usage:
  ./scripts/update-data.ts [--help]        (or: bun ./scripts/update-data.ts)

Controls come from scripts/update-data.config.json (flat JSON of strings). An explicitly
set environment variable wins over the file, even when empty. The workflow resolves the
same way: file < advanced JSON < nonblank inputs < protected Actions variable.
Invalid values are errors, never silent fallbacks.

Controls:

  MAX_FETCHES        0 = process every selected fund; N > 0 = at most N funds per run,
                     resuming after the ticker cursor in api/spfunds/update-state.json
  REQUEST_SLEEP      Seconds between request starts inside one worker lane (default 1)
  CONCURRENCY        Independent worker lanes / parallel funds, integer >= 1 (default 2)
  TICKERS            Space/comma/semicolon separated subset of the catalog, e.g. "SPUS SPSK SPWO"
  AUM                AUM min:max (K/M/B/T suffixes or nano/micro/small/mid/large)
  TER                Expense-ratio percentage range: min:max
  DIVIDEND_YIELD     Derived distribution-rate percentage range: min:max
  SEC_YIELD          Official 30-day SEC yield percentage range: min:max
                     (range filters are evaluated per fund against freshly parsed facts)
  HOLDINGS_PAGE_SIZE Rows per generated holdings JSON page (default 250)
  HISTORY_PAGE_SIZE  Rows per generated history JSON page (default 1000)
  MAX_RETRIES        Retries after the initial request for 408/425/429/5xx, integer >= 1 (default 2)
  HISTORY_RANGE      Yahoo history window: max or <N>y, e.g. 5y (default max)
  PERFORMANCE_<P>    Official month-end NAV return range for P in YTD,1Y,3Y,5Y,10Y
  TOTAL_RETURN_<P>   Derived cumulative total-return range for the same periods
  SEC_UA             Declared SEC contact string (EDGAR requires an identity; redacted in logs)
  SKIP_SPFUNDS       true = keep the previously published issuer data (catalog/meta/holdings)
  SKIP_YAHOO         true = keep the previously published Yahoo history/distributions
  EDGAR_FALLBACK     true = use SEC N-PORT-P holdings when the issuer CSV is unavailable
  VERBOSE            true = print per-request retry/fallback notices
  USE_SYSTEM_CA      auto (default) = restart once with Bun --use-system-ca on an untrusted-certificate error; true = always; false = never
`;

// ---------------------------------------------------------------------------
// Official HTML: catalog cards, fund-page tables, documents
// ---------------------------------------------------------------------------

/** Split a fragment into its `<tr>` bodies (nested tables are not used by this site). */
export function tableRows(tableHtml: string): string[][] {
  const rows: string[][] = [];
  for (const row of Array.from(tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi))) {
    const cells: string[] = [];
    for (const cell of Array.from(row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi))) cells.push(cleanText(cell[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

export type HtmlTable = { start: number; id: string; headers: string[]; rows: string[][] };

/** Every `<table>` with its absolute offset, so callers can scope tables to a section. */
export function parseHtmlTables(html: string): HtmlTable[] {
  const tables: HtmlTable[] = [];
  const re = /<table\b([^>]*)>([\s\S]*?)<\/table>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const idMatch = /\bid=["']([^"']+)["']/.exec(match[1]);
    const rows = tableRows(match[2]);
    tables.push({ start: match.index, id: idMatch ? idMatch[1] : '', headers: rows[0] ?? [], rows: rows.slice(1) });
  }
  return tables;
}

/** Convert a two-column `Name | Value` table into a lookup map. */
export function nameValueMap(rows: string[][]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    const name = cleanText(row[0]);
    if (!name) continue;
    if (!map.has(name)) map.set(name, cleanText(row[1] ?? ''));
  }
  return map;
}

/** The first map entry whose key matches the pattern (the site appends `*`/as-of text to labels). */
export function lookupPattern(map: Map<string, string>, pattern: RegExp): string | null {
  for (const [key, value] of Array.from(map)) if (pattern.test(key)) return value;
  return null;
}

export type CatalogCard = { ticker: string; name: string | null; description: string | null; fundPage: string };

/** Homepage "Sharia-compliant, Values-Driven ETFs" cards (ticker + blurb + link). */
export function parseCatalogCards(html: string): CatalogCard[] {
  const cards: CatalogCard[] = [];
  const blockRe = /<div\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-content[^"]*"[^>]*>([\s\S]*?)(?=<div\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-content|$)/gi;
  for (const block of Array.from(html.matchAll(blockRe))) {
    const body = block[1];
    const tickerMatch = /<h3\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(body);
    const ticker = sanitizeTicker(tickerMatch ? cleanText(tickerMatch[1]) : '');
    if (!ticker || !/^[A-Z]{4,5}$/.test(ticker)) continue;
    const descriptionMatch = /<div\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(body);
    const linkMatch = /<a\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-readmore[^"]*"[^>]*href="([^"]+)"/i.exec(body);
    const href = linkMatch ? cleanText(linkMatch[1]) : '';
    const fundPage = /^https?:\/\//.test(href)
      ? (href.startsWith(SPFUNDS_SITE) ? href : null)
      : (/^\/[a-z0-9-]+\/?$/.test(href) ? `${SPFUNDS_SITE}${href}` : null);
    if (!fundPage) continue;
    cards.push({
      ticker,
      name: null,
      description: descriptionMatch ? cleanText(descriptionMatch[1]) : null,
      fundPage,
    });
  }
  return cards;
}

/**
 * The header "Our ETFs" sub-menu is the authoritative, structurally separate fund
 * lineup: the sibling menu ("Target Date Funds") holds the mutual funds, so the
 * parser never has to guess by ticker length. Note that a homepage card can point
 * at a section page (SPRE -> /spre-2/), so the menu link wins.
 */
export function parseCatalogMenu(html: string): CatalogCard[] {
  const menu = /<li\b[^>]*>\s*<a\b[^>]*>\s*<span[^>]*>\s*Our ETFs\s*<\/span>\s*<\/a>\s*<ul\b[^>]*class="[^"]*sub-menu[^"]*"[^>]*>([\s\S]*?)<\/ul>/i.exec(html);
  const body = menu ? menu[1] : '';
  if (!body) return [];
  const entries: CatalogCard[] = [];
  for (const item of Array.from(body.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi))) {
    const raw = cleanText(item[1]);
    const href = /^https?:\/\//.test(raw) ? raw : (/^\/[a-z0-9-]+\/?$/.test(raw) ? `${SPFUNDS_SITE}${raw}` : '');
    // Section pages (for example /spre-2/) still resolve to the fund page once the
    // menu link for the ticker is known, so cards only fill the gap.
    const ticker = sanitizeTicker(item[2]);
    if (!/^[A-Z]{4,5}$/.test(ticker) || !href) continue;
    if (entries.some((entry) => entry.ticker === ticker)) continue;
    entries.push({ ticker, name: null, description: null, fundPage: href });
  }
  return entries;
}

/** The tickers the live homepage lists (the "Our ETFs" menu, else the cards), null when it lists none (not read, or redesigned). */
export function liveLineup(html: string): string[] | null {
  const menu = parseCatalogMenu(html);
  const tickers = (menu.length ? menu : parseCatalogCards(html)).map((entry) => entry.ticker);
  return tickers.length ? tickers : null;
}

/**
 * The whole live lineup as catalog funds; the known SP Funds ETFs when the homepage lists none. A TICKERS selection never
 * adds a fund here: an entry outside the lineup and the published feed is an error (assertKnownTickers, open-items etfs Q27).
 */
export function buildCatalog(html: string): CatalogFund[] {
  const menu = parseCatalogMenu(html);
  const cards = parseCatalogCards(html);
  const byTicker = new Map<string, CatalogFund>();
  const add = (entry: CatalogCard, name: string | null): void => {
    if (byTicker.has(entry.ticker)) return;
    byTicker.set(entry.ticker, {
      ticker: entry.ticker,
      name,
      category: null,
      fundPage: entry.fundPage,
      inceptionDate: null,
      terValue: null,
      netTerValue: null,
      aumValue: null,
      officialReturns: emptyReturns(),
    });
  };
  for (const entry of menu.length ? menu : cards) {
    const card = cards.find((candidate) => candidate.ticker === entry.ticker);
    add({ ...entry, description: card?.description ?? entry.description }, card?.name ?? null);
  }
  if (!byTicker.size) {
    // The site layout changed under us: keep the last known SP Funds lineup
    // instead of failing the whole run on a markup change.
    outputNote('[ catalog   ] fund lineup not found on the homepage; using the known SP Funds ETFs');
    for (const fund of FALLBACK_CATALOG) byTicker.set(fund.ticker, fund);
  }
  return Array.from(byTicker.values()).sort((a, b) => a.ticker.localeCompare(b.ticker));
}

export type FundPage = {
  ticker: string;
  name: string | null;
  details: Map<string, string>;
  pricing: Map<string, string>;
  pricingAsOf: string | null;
  holdingsAsOf: string | null;
  monthEnd: { tickerRow: string; returns: OfficialReturnRow } | null;
  quarterEnd: { tickerRow: string; returns: OfficialReturnRow } | null;
  benchmark: string | null;
  benchmarkName: string | null;
  distributions: { exDate: string; recordDate: string | null; payDate: string | null; amount: number | null }[];
  documents: Record<string, string | null>;
  holdingsCsvUrl: string | null;
  premiumDiscountUrl: string | null;
  performanceRows: Array<{ label: string; values: string[] }>;
};

/**
 * Official fund page. Every table is selected by its own header row rather than
 * by a table id: the ids differ per fund, the headers do not.
 */
export function parseFundPage(html: string, expectedTicker: string): FundPage {
  const ticker = sanitizeTicker(expectedTicker);
  const tables = parseHtmlTables(html);
  const byHeaders = (...names: string[]): HtmlTable[] =>
    tables.filter((table) => names.every((name) => table.headers.some((header) => header.toLowerCase() === name.toLowerCase())));

  const pairTables = byHeaders('Name', 'Value');
  const details = pairTables.length ? nameValueMap(pairTables[0].rows) : new Map<string, string>();
  const pricing = pairTables.length > 1 ? nameValueMap(pairTables[1].rows) : new Map<string, string>();

  const singleColumn = tables.filter((table) => table.headers.length === 1 && table.headers[0].toLowerCase() === 'name');
  const pricingAsOf = singleColumn.length ? toIsoDate(singleColumn[0].rows[0]?.[0]) : null;
  const holdingsAsOf = singleColumn.length > 1 ? toIsoDate(singleColumn[singleColumn.length - 1].rows[0]?.[0]) : null;

  const performance = byHeaders('Fund Name', 'Fund Ticker');
  const inception = toIsoDate(lookupPattern(details, /fund inception/i) ?? '');
  const readReturns = (table: HtmlTable | undefined): { tickerRow: string; fundName: string | null; returns: OfficialReturnRow } | null => {
    if (!table) return null;
    const indexOf = (header: string): number => table.headers.findIndex((value) => value.toLowerCase() === header.toLowerCase());
    const slotToKey: Record<string, NumericReturnKey> = {
      ytd: 'ytd', '1 year': 'yr1', '3 year': 'yr3', '5 year': 'yr5', '10 year': 'yr10',
    };
    const pickRow = (wanted: RegExp): string[] | null => table.rows.find((row) => wanted.test(cleanText(row[1] ?? ''))) ?? null;
    const row = pickRow(new RegExp(`^${ticker}\\s+NAV$`, 'i')) ?? pickRow(new RegExp(`^${ticker}\\s+MKT$`, 'i')) ?? pickRow(new RegExp(`^${ticker}\\b`, 'i'));
    if (!row) return null;
    const returns = emptyReturns();
    const asOf = row[indexOf('Date')] ?? '';
    returns.asOfDate = toIsoDate(asOf);
    for (const [header, key] of Object.entries(slotToKey)) returns[key] = numberOrNull(row[indexOf(header)]);
    returns.sinceInception = numberOrNull(row[indexOf('Since Inception (Annualized)')]);
    const tickerRow = cleanText(row[1] ?? '');
    const fundName = cleanText(row[0] ?? '') || null;
    // A tenor longer than the fund's age at the table date is not published as a number (shared "younger than" rule):
    // the site prints 0.00% for it, which must never become a real zero return.
    return { tickerRow, fundName, returns: withoutYoungReturns(returns, inception, returns.asOfDate, { yr1: 1, yr3: 3, yr5: 5, yr10: 10, sinceInception: 1 }) };
  };
  const monthEnd = readReturns(performance[0]);
  const quarterEnd = readReturns(performance[1] ?? performance[0]);
  const performanceRows = (performance[0]?.rows ?? []).map((row) => ({ label: cleanText(row[1] ?? ''), values: row }));

  // The benchmark rows are whichever rows are not the fund's own MKT/NAV lines:
  // the first one is the fund's declared index, later ones are extra comparisons.
  let benchmark: string | null = null;
  let benchmarkName: string | null = null;
  for (const row of performance[0]?.rows ?? []) {
    const label = cleanText(row[1] ?? '');
    if (!label || new RegExp(`^${ticker}\\b`, 'i').test(label)) continue;
    benchmark = label;
    benchmarkName = cleanText(row[0] ?? '') || null;
    break;
  }

  const distributionTable = byHeaders('EX Date', 'Record Date', 'Payable Date');
  const distributions = (distributionTable[0]?.rows ?? [])
    .map((row) => ({
      exDate: toIsoDate(row[0]) ?? '',
      recordDate: toIsoDate(row[1]),
      payDate: toIsoDate(row[2]),
      amount: numberOrNull(row[3]),
    }))
    .filter((row) => row.exDate);

  const documents: Record<string, string | null> = {};
  // Document tiles carry the PDF in a data-ep-wrapper-link JSON attribute; the
  // visible label is the h3 that follows it inside the same tile.
  for (const match of Array.from(html.matchAll(/data-ep-wrapper-link="([^"]+)"/gi))) {
    const raw = decodeXml(match[1]).replace(/&quot;/g, '"');
    const urlMatch = /"url":"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (!urlMatch) continue;
    const url = urlMatch[1].replace(/\\\//g, '/');
    const tail = html.slice(match.index, match.index + 6000);
    const labelMatch = /<h3\b[^>]*class="[^"]*bdt-ep-advanced-icon-box-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(tail);
    const label = labelMatch ? cleanText(labelMatch[1]) : '';
    if (!label || !url) continue;
    const key = labelKey(label);
    if (key && !documents[key]) documents[key] = url;
  }

  const holdingsLink = /href="([^"]*TidalFG_Holdings_[^"]*\.csv)"/i.exec(html);
  const premiumLink = /href="([^"]*premium-discount[^"]*)"/i.exec(html);
  // The fund page H1 is the ticker; the official legal name is the first column
  // of the performance tables (fallback: the longest heading mentioning the ticker).
  let name = monthEnd?.fundName ?? null;
  if (!name) {
    for (const heading of Array.from(html.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi))) {
      const text = cleanText(heading[1]);
      if (text && text.toUpperCase() !== ticker && text.length > ticker.length) { name = text; break; }
    }
  }

  return {
    ticker,
    name,
    details,
    pricing,
    pricingAsOf,
    holdingsAsOf,
    monthEnd,
    quarterEnd,
    distributions,
    benchmark,
    benchmarkName,
    documents,
    holdingsCsvUrl: holdingsLink ? holdingsLink[1] : null,
    premiumDiscountUrl: premiumLink ? premiumLink[1] : null,
    performanceRows,
  };
}

/** Map a document tile label to the shared documents contract, mirroring the sibling keys. */
export function labelKey(label: string): string | null {
  const text = cleanText(label).toLowerCase();
  if (!text) return null;
  if (/^prospectus/.test(text)) return 'prospectus';
  if (/summary prospectus/.test(text)) return 'summaryProspectus';
  if (/^sai$/.test(text) || /statement of additional information/.test(text)) return 'sai';
  if (/^factsheet/.test(text)) return 'factsheet';
  if (/^annual report/.test(text) || /annual financial statements/.test(text)) return 'annualReport';
  if (/semi[- ]?annual financial/.test(text) || /^semi[- ]?annual report/.test(text)) return 'semiAnnualReport';
  if (/investment case/.test(text)) return 'investmentCase';
  if (/esg/.test(text)) return 'esgWhitepaper';
  if (/fiscal q1/.test(text)) return 'fiscalQ1Holdings';
  if (/fiscal q3/.test(text)) return 'fiscalQ3Holdings';
  if (/form 8937/.test(text)) return 'form8937';
  if (/certificate of sharia/.test(text)) return 'certificateOfShariaAccreditation';
  if (/sharia auditor/.test(text)) return 'shariaAuditorReport';
  if (/annual tsr/.test(text)) return 'annualTsr';
  if (/semi[- ]?annual tsr/.test(text)) return 'semiAnnualTsr';
  if (/proxy/.test(text)) return 'proxyVotes';
  return null;
}

// ---------------------------------------------------------------------------
// Official daily holdings CSV (TidalFG format)
// ---------------------------------------------------------------------------

/** RFC-4180-ish reader that tolerates a UTF-8 BOM, CRLF and quoted fields with commas. */
export function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quoted) {
      if (char === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') field += char;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

export const SPFUNDS_HOLDINGS_CSV_HEADERS = [
  'Date', 'Account', 'StockTicker', 'CUSIP', 'SecurityName', 'Shares',
  'Price', 'MarketValue', 'Weightings', 'NetAssets', 'SharesOutstanding', 'CreationUnits',
] as const;

/** `SPXW  261001P07075000` — an OCC option symbol (root, padded date, C/P, strike). */
const OCC_OPTION = /^[A-Z0-9]{1,6}\s+\d{6}[CP]\d{8}$/;

/**
 * The CSV publishes no asset-class column, so the Watchlist's category is derived
 * from the row's own identifying fields (documented as derived in the README). Cash balances and currency lines are Cash, exchange-traded
 * fund/trust units are Fund, option contracts are Option, everything else Equity.
 */
export function spFundsAssetCategory(stockTicker: string, securityName: string): string {
  const ticker = cleanText(stockTicker);
  const name = cleanText(securityName);
  if (/^cash\s*&\s*other$/i.test(ticker) || /^cash/i.test(ticker)) return 'Cash';
  if (OCC_OPTION.test(ticker)) return 'Option';
  if (/^cash\s*&\s*other$/i.test(name)) return 'Cash';
  if (/treasury|t-bill|t bill|sukuk/i.test(name)) return 'Fixed Income';
  if (/\betf\b|exchange[- ]traded|\breit\b|\bfund\b|\btrust\b/i.test(name)) return 'Fund';
  return 'Equity';
}

export type ParsedHoldings = {
  headers: string[];
  rows: SheetRow[];
  asOfDate: string | null;
  netAssets: number | null;
  sharesOutstanding: number | null;
  creationUnits: number | null;
  totalRows: number;
};

/**
 * Map the official daily CSV onto the shared holdings contract. The provider's
 * own Weightings/MarketValue/Shares strings are preserved (including the negative
 * currency and cash lines), exactly like the sibling CSV parser.
 */
export function parseSpFundsHoldingsCsv(text: string): ParsedHoldings {
  const table = parseCsv(text);
  if (!table.length) {
    return { headers: [...HOLDINGS_HEADERS], rows: [], asOfDate: null, netAssets: null, sharesOutstanding: null, creationUnits: null, totalRows: 0 };
  }
  const header = table[0].map((cell) => cleanText(cell));
  const indexOf = (name: string): number => header.findIndex((cell) => cell.toLowerCase() === name.toLowerCase());
  const at = {
    date: indexOf('Date'),
    ticker: indexOf('StockTicker'),
    cusip: indexOf('CUSIP'),
    name: indexOf('SecurityName'),
    shares: indexOf('Shares'),
    marketValue: indexOf('MarketValue'),
    weight: indexOf('Weightings'),
    netAssets: indexOf('NetAssets'),
    sharesOutstanding: indexOf('SharesOutstanding'),
    creationUnits: indexOf('CreationUnits'),
  };
  if (at.ticker < 0 && at.name < 0) {
    throw new Error('holdings CSV: no StockTicker/SecurityName column (is this the SP Funds TidalFG download?)');
  }

  const rows: SheetRow[] = [];
  let asOfDate: string | null = null;
  let netAssets: number | null = null;
  let sharesOutstanding: number | null = null;
  let creationUnits: number | null = null;
  for (let index = 1; index < table.length; index += 1) {
    const cells = table[index];
    const pick = (position: number): string => (position >= 0 && position < cells.length ? cleanText(cells[position]) : '');
    const ticker = pick(at.ticker);
    const name = pick(at.name);
    if (!ticker && !name) continue;
    if (!asOfDate) asOfDate = toIsoDate(pick(at.date));
    if (netAssets === null) netAssets = numberOrNull(pick(at.netAssets));
    if (sharesOutstanding === null) sharesOutstanding = numberOrNull(pick(at.sharesOutstanding));
    if (creationUnits === null) creationUnits = numberOrNull(pick(at.creationUnits));
    const marketValue = numberOrNull(pick(at.marketValue));
    rows.push({
      Name: name,
      Ticker: ticker,
      Identifier: pick(at.cusip) || ticker,
      Weight: normalizeWeightText(pick(at.weight)),
      'Market Value': marketValue === null ? '' : String(marketValue),
      'Shares Held': pick(at.shares),
      'Asset Category': spFundsAssetCategory(ticker, name),
    });
  }
  return { headers: [...HOLDINGS_HEADERS], rows, asOfDate, netAssets, sharesOutstanding, creationUnits, totalRows: rows.length };
}

// ---------------------------------------------------------------------------
// Yahoo Finance chart feed
// ---------------------------------------------------------------------------

export function parseYahooChart(json: unknown): ParsedChart {
  const result = (json as JsonRecord | undefined)?.['chart']
    ? (((json as JsonRecord)['chart'] as JsonRecord)['result'] as JsonRecord[] | undefined)?.[0]
    : undefined;
  if (!result) throw new Error('chart: empty result');
  const meta = (result['meta'] ?? {}) as JsonRecord;
  const timestamps = (result['timestamp'] as number[] | undefined) ?? [];
  const quote = (((result['indicators'] as JsonRecord | undefined)?.['quote'] as JsonRecord[] | undefined)?.[0] ?? {}) as JsonRecord;
  const adjClose = (((result['indicators'] as JsonRecord | undefined)?.['adjclose'] as JsonRecord[] | undefined)?.[0]?.['adjclose'] as Array<number | null> | undefined) ?? [];
  const days: ChartDay[] = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const close = numberOrNull(((quote['close'] as Array<number | null> | undefined) ?? [])[index]);
    const adjusted = numberOrNull(adjClose[index]);
    if (close === null && adjusted === null) continue;
    days.push({
      date: epochToIsoDate(timestamps[index]),
      close: round(close ?? adjusted ?? 0, 2),
      // Yahoo recomputes the adjusted series on every request: round it, or the
      // published file would churn forever on a last-digit difference.
      adjClose: round(adjusted ?? close ?? 0, 2),
      volume: numberOrNull(((quote['volume'] as Array<number | null> | undefined) ?? [])[index]) ?? 0,
      adjCloseRaw: adjusted ?? close ?? 0,
    });
  }
  days.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const dividends: Dividend[] = [];
  const events = ((result['events'] as JsonRecord | undefined)?.['dividends'] ?? {}) as Record<string, JsonRecord>;
  for (const key of Object.keys(events)) {
    const amount = numberOrNull(events[key]?.['amount']);
    const epoch = numberOrNull(events[key]?.['date']);
    if (amount === null || epoch === null) continue;
    dividends.push({ epoch, amount, exDate: epochToIsoDate(epoch), recordDate: null, payDate: null });
  }
  dividends.sort((a, b) => b.epoch - a.epoch);

  const exchange = cleanText(meta['fullExchangeName'] ?? meta['exchangeName'] ?? '') || null;
  const firstTradeDate = numberOrNull(meta['firstTradeDate']);
  const longName = cleanText(meta['longName'] ?? meta['shortName'] ?? '') || null;
  return {
    days,
    dividends,
    exchange,
    firstTradeDate: firstTradeDate === null ? null : epochToIsoDate(firstTradeDate),
    longName,
  };
}

export function historyRow(day: ChartDay): SheetRow {
  return { Date: formatSheetDate(day.date), Close: String(day.close), 'Adj Close': String(day.adjClose), Volume: String(day.volume) };
}

/** History sheet rows: oldest first, `Sep 30 2026` dates, like the sibling feeds. */
export function historyRowsFromDays(days: ChartDay[]): SheetRow[] {
  return [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).map(historyRow);
}

/** A published history row (any date style, any order) back as a chart day, or null when it has no date. */
export function dayFromHistoryRow(row: SheetRow): ChartDay | null {
  const date = toIsoDate(row['Date']);
  if (!date) return null;
  return {
    date,
    close: numberOrNull(row['Close']) ?? 0,
    adjClose: numberOrNull(row['Adj Close']) ?? 0,
    volume: numberOrNull(row['Volume']) ?? 0,
  };
}

// Yahoo's adjusted close is float32 and its last digits move with the request's period2, so a value
// sitting on a cent boundary (31.544998 vs 31.545001) flips between runs. Within that noise the
// published cent is kept: a rerun with the same source data changes nothing.
export const ADJ_CLOSE_NOISE = 1e-4;

/**
 * A shorter HISTORY_RANGE window must not erase what is already published: fresh days win
 * inside the window, published days older than the window are kept.
 */
export function mergeHistoryDays(fresh: ChartDay[], published: ChartDay[]): ChartDay[] {
  if (!fresh.length) return published;
  const oldest = fresh.reduce((min, day) => (day.date < min ? day.date : min), fresh[0].date);
  const publishedAdj = new Map(published.map((day) => [day.date, day.adjClose]));
  const merged = fresh.map((day) => {
    const prior = publishedAdj.get(day.date);
    const raw = day.adjCloseRaw ?? day.adjClose;
    return prior !== undefined && prior !== day.adjClose && Math.abs(raw - prior) <= 0.005 + ADJ_CLOSE_NOISE ? { ...day, adjClose: prior } : day;
  });
  return [...merged, ...published.filter((day) => day.date < oldest)];
}

/** Fold Yahoo dividends into the official distribution calendar (official rows win). */
export function mergeDividends(
  official: FundPage['distributions'],
  yahoo: Dividend[],
): Dividend[] {
  const merged = new Map<string, Dividend>();
  for (const row of official) {
    if (!row.exDate || row.amount === null) continue;
    merged.set(row.exDate, {
      epoch: Math.floor(Date.parse(`${row.exDate}T00:00:00Z`) / 1000),
      amount: row.amount,
      exDate: row.exDate,
      recordDate: row.recordDate,
      payDate: row.payDate,
    });
  }
  for (const dividend of yahoo) {
    if (!dividend.exDate || merged.has(dividend.exDate)) continue;
    merged.set(dividend.exDate, dividend);
  }
  return Array.from(merged.values()).sort((a, b) => b.epoch - a.epoch);
}

// ---------------------------------------------------------------------------
// SEC EDGAR Form N-PORT-P (holdings fallback): the shared nport-reader block at the end of this file finds, reads and checks
// the filing (the fund's own series, newest report period first, strictly newer than the published holdings)
// ---------------------------------------------------------------------------

export type NportFallbackResult = { rows: SheetRow[]; asOfDate: string | null; source: string; accession: string };
/** The published holdings an N-PORT report must be strictly newer than: ISO as-of date and row count. */
export type NportPublished = { asOf: string | null; rows: number };
export type EdgarFallback = (ticker: string, name: string | null, published: NportPublished) => Promise<NportFallbackResult | null>;

/**
 * The SP Funds holdings sheet of an N-PORT filing (HOLDINGS_HEADERS), heaviest weight first. A missing number stays empty
 * (never 0), a missing text is '—'; identifiers are the position's own, tickers come from nportTickers (U.S. equities only).
 */
export function nportHoldingsSheet(filing: NportFiling, tickers: ReadonlyArray<string>): SheetRow[] {
  const rows: SheetRow[] = filing.positions.map((position, index) => ({
    Name: position.name || '—',
    Ticker: tickers[index] || '—',
    Identifier: nportIdentifier(position) || '—',
    Weight: nportCell(position.weight),
    'Market Value': nportCell(position.value, 2),
    'Shares Held': nportCell(position.balance),
    'Asset Category': position.assetCat || '—',
  }));
  const weight = (row: SheetRow): number => numberOrNull(row['Weight']) ?? 0;
  return rows.sort((a, b) => weight(b) - weight(a) || a['Identifier'].localeCompare(b['Identifier']) || a['Name'].localeCompare(b['Name']));
}

/**
 * Holdings fallback for one run (runUpdater creates it once per run: this closure is the run's SEC state). The fund is
 * identified by the series id SEC lists for its ticker in company_tickers_mf.json (registrant CIK from the same row, one of
 * the two verified SP Funds trusts); only when SEC lists no series is the fund's name matched in its trust's filings.
 */
export function createEdgarFallback(config: UpdaterConfig, transport: Transport, output: (message: string) => void = outputNote): EdgarFallback {
  const state: { funds: Promise<Map<string, NportSeriesRef>> | null; names: Promise<Map<string, string>> | null; reader: Map<string, unknown> } = { funds: null, names: null, reader: new Map() };
  const getText = async (url: string, label: string): Promise<string> => (await transport(url, label, { headers: secHeaders(config) })).text();
  const getJson = async (url: string, label: string): Promise<unknown> => (await transport(url, label, { headers: secHeaders(config) })).json();
  // Each SEC table is loaded once per run; a failed load is asked again by the next fund.
  const fundTable = (): Promise<Map<string, NportSeriesRef>> => {
    if (!state.funds) {
      const loading = getJson(SEC_FUND_TICKERS_URL, 'fund ticker table').then((payload) => parseSecFundTickers(payload));
      state.funds = loading;
      loading.catch(() => { if (state.funds === loading) state.funds = null; });
    }
    return state.funds;
  };
  const companyNames = (): Promise<Map<string, string>> => {
    if (!state.names) {
      const loading = getJson(SEC_COMPANY_TICKERS_URL, 'company ticker table').then((payload) => parseSecCompanyNames(payload));
      state.names = loading;
      loading.catch(() => { if (state.names === loading) state.names = null; });
    }
    return state.names;
  };
  // Nasdaq Trader symbol directories (shared nport-reader readUsListings), once per run: a row with a foreign ISIN keeps a ticker
  // only for the company's own U.S. listing in U.S. dollars (Q33); null when either directory failed
  let usListings: Promise<Map<string, string> | null> | null = null;
  const loadUsListings = (): Promise<Map<string, string> | null> => {
    if (!usListings) usListings = readUsListings(getText);
    return usListings;
  };

  return async (ticker: string, name: string | null, published: NportPublished): Promise<NportFallbackResult | null> => {
    let ref: NportSeriesRef | null = null;
    try {
      ref = (await fundTable()).get(sanitizeTicker(ticker)) ?? null;
    } catch (error) {
      output(`[ ${'edgar'.padEnd(9)} ] fund ticker table: ${errorMessage(error)}`);
    }
    // The registrants are verified: never silently publish another trust's filing.
    if (ref && ![TIDAL_TRUST.cik, SPFUNDS_TRUST.cik].some((cik) => Number(cik) === Number(ref!.cik))) {
      output(`[ ${'edgar'.padEnd(9)} ] ${ticker}: SEC lists registrant CIK ${ref.cik}, not an SP Funds trust`);
      return null;
    }
    const fund = ref ? { ticker, cik: ref.cik, seriesId: ref.seriesId } : { ticker, cik: trustForTicker(ticker).cik, name };
    const read = await readNportHoldings(fund, published, getText, { cache: state.reader });
    if ('problem' in read) {
      output(`[ ${'nport'.padEnd(9)} ] ${read.problem}`);
      return null;
    }
    if (read.loose) output(`[ ${'nport'.padEnd(9)} ] ${ticker}: series "${read.filing.seriesName}" matched the fund name loosely`);
    const names = await companyNames().catch((error: unknown) => { output(`[ ${'edgar'.padEnd(9)} ] company ticker table: ${errorMessage(error)}`); return null; });
    return {
      rows: nportHoldingsSheet(read.filing, nportTickers(read.filing.positions, names, await loadUsListings())),
      asOfDate: read.filing.repPdDate || null,
      source: read.url,
      accession: read.candidate.accession,
    };
  };
}

// ---------------------------------------------------------------------------
// Derived metrics
// ---------------------------------------------------------------------------

export function cumulativeFromAnnualized(annualized: number | null, years: number): number | null {
  if (annualized === null) return null;
  if (years <= 1) return annualized;
  return round(((1 + annualized / 100) ** years - 1) * 100, 2);
}

export function annualizedFromCumulative(cumulative: number | null, years: number): number | null {
  if (cumulative === null) return null;
  if (years <= 1) return cumulative;
  const base = 1 + cumulative / 100;
  if (base <= 0) return null;
  return round((base ** (1 / years) - 1) * 100, 2);
}

/** Provider label -> payments per year. */
export function paymentsPerYear(frequency: string | null | undefined): number | null {
  const text = cleanText(frequency).toLowerCase().replace(/[‐‑‒–—]/g, '-');
  if (!text) return null;
  if (text === 'monthly') return 12;
  if (text === 'quarterly') return 4;
  if (text === 'semi-annually' || text === 'semiannually' || text === 'semi-annual' || text === 'semiannual') return 2;
  if (text === 'annually' || text === 'annual') return 1;
  if (text === 'weekly') return 52;
  if (text === 'bi-monthly') return 6;
  return null;
}

/**
 * Distribution frequency derived from the fund's own published ex-dates. SP Funds
 * publishes a payment calendar, not a frequency label; this only ever reports
 * what the dates themselves show and is documented as derived.
 */
export function inferDistributionFrequency(exDates: string[], now: Date = new Date()): string | null {
  const cutoff = new Date(now.getTime() - 400 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const recent = exDates.map((value) => toIsoDate(value)).filter((value): value is string => Boolean(value) && value! >= cutoff).sort();
  if (recent.length < 3) return null;
  const unique = Array.from(new Set(recent)).slice(-12);
  if (unique.length <= 1) return null;
  const gaps: number[] = [];
  for (let index = 1; index < unique.length; index += 1) {
    const days = (Date.parse(unique[index]) - Date.parse(unique[index - 1])) / 86_400_000;
    if (days > 0) gaps.push(days);
  }
  if (!gaps.length) return null;
  const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
  if (mean >= 20 && mean <= 40) return 'Monthly';
  if (mean >= 70 && mean <= 110) return 'Quarterly';
  if (mean >= 150 && mean <= 215) return 'Semi-annually';
  if (mean >= 330 && mean <= 400) return 'Annually';
  return null;
}

/** The date of the provider performance table the returns come from (never the NAV date), or null. */
export function performanceAsOf(returns: OfficialReturnRow): string | null {
  const value = returns.asOfDate;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export type DerivedMetrics = {
  ytd: number | null;
  tr1y: number | null;
  tr3y: number | null;
  tr5y: number | null;
  tr10y: number | null;
  cagr3y: number | null;
  cagr5y: number | null;
  cagr10y: number | null;
  siAnn: number | null;
  dividendYield: number | null;
  dividendYieldText: string;
  /** Which definition stands behind dividendYield; null exactly when dividendYield is null. */
  dividendYieldBasis: YieldBasis | null;
  secYield: number | null;
  secYieldText: string;
  returnsBasis: string;
  performanceAsOf: string | null;
};

export type YieldBasis = 'official-trailing-12m' | 'official-distribution-rate' | 'official-other' | 'computed-trailing-12m' | 'indicated';

/**
 * SP Funds publishes no distribution yield, so every non-null dividendYield is
 * the updater's own estimate (latest distribution x inferred payments per year / NAV).
 */
export function dividendYieldBasisFor(dividendYield: number | null): YieldBasis | null {
  return dividendYield === null ? null : 'indicated';
}

/** Metrics from a published meta/index: the basis code always follows the yield it describes (legacy rows get it derived). */
export function metricsWithYieldBasis(metrics: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(metrics)) {
    out[key] = value;
    if (key === 'dividendYieldText' && !('dividendYieldBasis' in metrics)) out['dividendYieldBasis'] = null;
  }
  out['dividendYieldBasis'] = dividendYieldBasisFor(numberOrNull(metrics['dividendYield']));
  return out;
}

/**
 * The published catalog metrics. Official returns come straight from the fund
 * page performance tables (NAV row) and are never re-derived; the distribution
 * rate is the indicated latest distribution annualised over NAV, exactly as the
 * sibling feeds document their derived yield.
 */
export function deriveMetrics(
  returns: OfficialReturnRow,
  dividendFrequency: string | null,
  latestDistribution: number | null,
  navValue: number | null,
  secYield: number | null,
): DerivedMetrics {
  const payments = paymentsPerYear(dividendFrequency);
  const dividendYield = latestDistribution !== null && latestDistribution > 0 && navValue !== null && navValue > 0 && payments !== null
    ? round((latestDistribution * payments * 100) / navValue, 2)
    : null;
  return {
    ytd: returns.ytd,
    tr1y: returns.yr1,
    tr3y: cumulativeFromAnnualized(returns.yr3, 3),
    tr5y: cumulativeFromAnnualized(returns.yr5, 5),
    tr10y: cumulativeFromAnnualized(returns.yr10, 10),
    cagr3y: returns.yr3,
    cagr5y: returns.yr5,
    cagr10y: returns.yr10,
    siAnn: returns.sinceInception,
    dividendYield,
    dividendYieldText: formatPercentText(dividendYield),
    dividendYieldBasis: dividendYieldBasisFor(dividendYield),
    secYield,
    secYieldText: secYield === null ? '—' : `${secYield.toFixed(2)}%`,
    returnsBasis: 'official SP Funds month-end NAV total returns (fund page Performance Statistics table, fund NAV row); cumulative 3/5/10-year figures derived exactly from the published annualized returns',
    performanceAsOf: performanceAsOf(returns),
  };
}

// ---------------------------------------------------------------------------
// Request pacing, retries and transport
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * One independent paced lane per worker slot. A single shared timestamp would cap
 * the whole run at one request per REQUEST_SLEEP no matter how high CONCURRENCY
 * is; each lane reserves its own slot synchronously before awaiting the sleep.
 */
export function createRequestGate(concurrency: number, sleepMs: number, now = Date.now, wait = sleep) {
  const lanes = new Array(Math.max(1, concurrency)).fill(0);
  let reserved = 0;
  return async (): Promise<void> => {
    const timestamp = now();
    const lane = reserved % lanes.length;
    reserved += 1;
    const start = Math.max(timestamp, lanes[lane]);
    lanes[lane] = start + sleepMs;
    const delay = start - timestamp;
    if (delay > 0) await wait(delay);
  };
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export type Transport = (url: string, label: string, init?: RequestInit) => Promise<Response>;

export function browserHeaders(): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (compatible; SP-Funds static feed; https://github.com/daggerok/SP-Funds)',
    Accept: 'text/html,application/xhtml+xml,application/json,text/csv,*/*;q=0.8',
  };
}

export function yahooHeaders(): Record<string, string> {
  return { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
}

export function secHeaders(config: UpdaterConfig): Record<string, string> {
  return { 'User-Agent': config.secUa, Accept: 'application/json,application/xml,text/xml,*/*' };
}

export function createTransport(config: UpdaterConfig, gate: () => Promise<void>, fetcher: Fetcher = fetch, wait = sleep): Transport {
  return async (url: string, label: string, init: RequestInit = {}): Promise<Response> => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
      await gate();
      let response: Response | null = null;
      try {
        response = await fetcher(url, { ...init, signal: AbortSignal.timeout(45_000) });
      } catch (error) {
        lastError = error;
      }
      if (response) {
        if (response.ok) return response;
        // A permanent status (403/404/...) is never retried: only transient ones are.
        if (!RETRY_STATUS.has(response.status)) throw new Error(`${label}: HTTP ${response.status}`);
        lastError = new Error(`${label}: HTTP ${response.status}`);
      }
      if (attempt === config.maxRetries) break;
      outputNote(`[ ${'retry'.padEnd(9)} ] ${label}: ${errorMessage(lastError)}, retry ${attempt + 1}/${config.maxRetries}`);
      await wait(500 * 2 ** attempt);
    }
    throw lastError instanceof Error ? lastError : new Error(`${label}: request failed`);
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Deterministic writes
// ---------------------------------------------------------------------------

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Compare the published content ignoring run timestamps, so a no-op run keeps `git diff` clean. */
export function samePublishedContent(previous: string, value: unknown): boolean {
  const strip = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(strip);
    if (input && typeof input === 'object') {
      const out: JsonRecord = {};
      for (const [key, entry] of Object.entries(input as JsonRecord)) {
        if (key === 'generatedAt' || key === 'catalogReadAt') continue;
        out[key] = strip(entry);
      }
      return out;
    }
    return input;
  };
  try {
    return stableStringify(strip(JSON.parse(previous))) === stableStringify(strip(value));
  } catch {
    return false;
  }
}

export async function writeIfChanged(file: URL | string, value: unknown): Promise<boolean> {
  const target = file instanceof URL ? file : new URL(file);
  const content = stableStringify(value);
  try {
    const previous = await readFile(target, 'utf8');
    if (samePublishedContent(previous, value)) return false;
  } catch {
    // Missing file: write it.
  }
  await mkdir(dirname(target.pathname), { recursive: true });
  // tmp file + rename: a crash never leaves a half-written JSON behind.
  const tmp = `${target.pathname}.tmp-${process.pid}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, target);
  return true;
}

export function splitPages<T>(rows: T[], pageSize: number): T[][] {
  const pages: T[][] = [];
  for (let index = 0; index < rows.length; index += pageSize) pages.push(rows.slice(index, index + pageSize));
  return pages;
}

export function pageFileName(index: number): string {
  return `${String(index).padStart(3, '0')}.json`;
}

export type PageManifest = { pages: string[]; pageSize: number; totalRows: number; asOfDate: string | null };

export function buildPages(
  ticker: string,
  kind: 'holdings' | 'history',
  headers: string[],
  rows: SheetRow[],
  pageSize: number,
  asOfDate: string | null = null,
): Array<{ name: string; payload: JsonRecord }> {
  return splitPages(rows, pageSize).map((page, index) => ({
    name: pageFileName(index + 1),
    payload: {
      ticker,
      kind,
      page: index + 1,
      pageSize,
      totalRows: rows.length,
      headers,
      // Header-keyed objects, exactly like the sibling feeds: the client maps
      // every row through `header -> String(row[header] ?? '')`.
      rows: page,
      asOfDate,
    },
  }));
}

export async function writePages(
  dir: URL,
  ticker: string,
  kind: 'holdings' | 'history',
  headers: string[],
  rows: SheetRow[],
  pageSize: number,
  asOfDate: string | null,
  prune = true,
): Promise<PageManifest> {
  const pages = buildPages(ticker, kind, headers, rows, pageSize, asOfDate);
  for (const page of pages) await writeIfChanged(new URL(page.name, dir), page.payload);
  const manifest: PageManifest = { pages: pages.map((page) => `${kind}/${page.name}`), pageSize, totalRows: rows.length, asOfDate };
  // updateFund passes prune=false and prunes only AFTER the new meta.json is written.
  if (prune) await prunePages(dir, manifest);
  return manifest;
}

/** Remove page files beyond the freshly written count so a shrinking fund leaves no orphans. */
export async function prunePages(dir: URL, manifest: PageManifest): Promise<void> {
  const expected = new Set(manifest.pages.map((page) => page.slice(page.lastIndexOf('/') + 1)));
  try {
    for (const name of await readdir(dir)) {
      if (/^\d{3}\.json$/.test(name) && !expected.has(name)) await rm(new URL(name, dir), { force: true });
    }
  } catch {
    // Directory does not exist yet; nothing to prune.
  }
}

export async function readPreviousPages(
  dir: URL,
  manifest: PageManifest | null = null,
): Promise<{ headers: string[]; rows: SheetRow[]; manifest: PageManifest | null }> {
  const headers: string[] = [];
  const rows: SheetRow[] = [];
  try {
    for (const name of (await readdir(dir)).filter((entry) => /^\d{3}\.json$/.test(entry)).sort()) {
      const payload = JSON.parse(await readFile(new URL(name, dir), 'utf8')) as JsonRecord;
      const pageHeaders = (payload['headers'] as string[] | undefined) ?? [];
      if (!headers.length) headers.push(...pageHeaders);
      for (const row of (payload['rows'] as Array<unknown> | undefined) ?? []) {
        const record: SheetRow = {};
        if (Array.isArray(row)) {
          pageHeaders.forEach((header, index) => { record[header] = row[index] ?? ''; });
        } else {
          const object = (row ?? {}) as SheetRow;
          pageHeaders.forEach((header) => { record[header] = object[header] ?? ''; });
        }
        rows.push(record);
      }
    }
  } catch {
    // No previous pages.
  }
  return { headers, rows, manifest };
}

// ---------------------------------------------------------------------------
// Selection / filters
// ---------------------------------------------------------------------------

export function matchesRange(value: number | null | undefined, range: Range | undefined): boolean {
  if (!range) return true;
  if (value === null || value === undefined) return false;
  return value >= range.min && value <= range.max;
}

export type SelectionEntry = {
  ticker: string;
  aumValue: number | null;
  terValue: number | null;
  secYield: number | null;
  dividendYield: number | null;
  returns: OfficialReturnRow;
  metrics: DerivedMetrics | null;
};

export function fundFilterReasons(entry: SelectionEntry, config: UpdaterConfig): string[] {
  const reasons: string[] = [];
  if (!matchesRange(entry.aumValue, config.aumRange)) reasons.push('aum');
  if (!matchesRange(entry.terValue, config.terRange)) reasons.push('ter');
  if (!matchesRange(entry.secYield, config.secYieldRange)) reasons.push('sec_yield');
  if (!matchesRange(entry.dividendYield, config.dividendYieldRange)) reasons.push('dividend_yield');
  for (const period of RETURN_PERIODS) {
    const range = config.performanceRanges[period];
    if (range && !matchesRange(entry.returns[periodKey(period)], range)) reasons.push(`performance_${period.toLowerCase()}`);
  }
  for (const period of RETURN_PERIODS) {
    const range = config.totalReturnRanges[period];
    if (range) {
      const value = entry.metrics ? entry.metrics[totalReturnKey(period)] : null;
      if (!matchesRange(value, range)) reasons.push(`total_return_${period.toLowerCase()}`);
    }
  }
  return reasons;
}

/** The previously published catalog, used to evaluate the selection filters. */
export async function readPreviousIndex(apiRoot: URL): Promise<Map<string, JsonRecord>> {
  try {
    const payload = JSON.parse(await readFile(new URL('index.json', apiRoot), 'utf8')) as JsonRecord;
    const map = new Map<string, JsonRecord>();
    for (const entry of (payload['funds'] as JsonRecord[] | undefined) ?? []) {
      const ticker = sanitizeTicker(entry['ticker']);
      if (ticker) map.set(ticker, entry);
    }
    return map;
  } catch {
    return new Map<string, JsonRecord>();
  }
}

/**
 * Selection filters run against the previously published facts, because a fund
 * page has to be fetched before its fresh AUM/TER/yields exist. A fund with no
 * published entry yet is never filtered out: the first run must be able to
 * publish the facts a later run filters on.
 */
export function selectionEntryFromIndex(entry: JsonRecord | undefined): SelectionEntry | null {
  if (!entry) return null;
  const monthEnd = ((entry['returns'] as JsonRecord | undefined)?.['monthEnd'] ?? {}) as JsonRecord;
  const returns = emptyReturns();
  returns.asOfDate = (monthEnd['asOfDate'] as string | null) ?? null;
  returns.ytd = numberOrNull(monthEnd['ytd']);
  returns.yr1 = numberOrNull(monthEnd['yr1']);
  returns.yr3 = numberOrNull(monthEnd['yr3']);
  returns.yr5 = numberOrNull(monthEnd['yr5']);
  returns.yr10 = numberOrNull(monthEnd['yr10']);
  returns.sinceInception = numberOrNull(monthEnd['sinceInception']);
  const metrics = (entry['metrics'] ?? null) as DerivedMetrics | null;
  return {
    ticker: sanitizeTicker(entry['ticker']),
    aumValue: numberOrNull(entry['aumValue']),
    terValue: numberOrNull(entry['terValue']),
    secYield: metrics ? numberOrNull(metrics.secYield) : null,
    dividendYield: metrics ? numberOrNull(metrics.dividendYield) : null,
    returns,
    metrics,
  };
}

/** Key of the derived total return of a period in `metrics` (the official returns use periodKey: yr1 vs tr1y). */
export function totalReturnKey(period: ReturnPeriod): 'ytd' | 'tr1y' | 'tr3y' | 'tr5y' | 'tr10y' {
  if (period === 'YTD') return 'ytd';
  if (period === '1Y') return 'tr1y';
  if (period === '3Y') return 'tr3y';
  if (period === '5Y') return 'tr5y';
  return 'tr10y';
}

export function periodKey(period: ReturnPeriod): NumericReturnKey {
  if (period === 'YTD') return 'ytd';
  if (period === '1Y') return 'yr1';
  if (period === '3Y') return 'yr3';
  if (period === '5Y') return 'yr5';
  return 'yr10';
}

export function batchSelection(funds: CatalogFund[], maxFetches: number, cursor: string | null): CatalogFund[] {
  // Always a copy: the worker pool shifts this array, the catalog must survive.
  if (!maxFetches || maxFetches <= 0) return [...funds];
  if (!cursor) return funds.slice(0, maxFetches);
  const start = funds.findIndex((fund) => fund.ticker === cursor);
  const ordered = start >= 0 ? [...funds.slice(start + 1), ...funds.slice(0, start + 1)] : funds;
  return ordered.slice(0, maxFetches);
}

// ---------------------------------------------------------------------------
// Console contract
// ---------------------------------------------------------------------------

/** Presentation only: no requests, writes or filtering happen in this block. */
export function outputClean(value: unknown): string {
  return String(value ?? 'null').replace(/[\r\n\t]+/g, ' ');
}

export function outputVerbose(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env['VERBOSE'] ?? ''));
}

export function outputNote(message: string): void {
  if (outputVerbose()) console.warn(message);
}
/** Presentation only: run as the main script (not for --help), every console line starts with the repo column, the name padded
 *  to OUTPUT_REPO_WIDTH and one space, no brackets (owner 2026-12-15, one space between columns 2026-12-16), so a repo run alone prints the same columns as the
 *  workspace runs, where only the aggregator columns come in front (owner 2026-12-14).
 *  OUTPUT_REPO_WIDTH is the longest repo name of the hub updaters (Northern-Trust), etf-std blocks.test.ts keeps it so. */
const OUTPUT_REPO_WIDTH = 14;
/** Every line has the same columns after the repo column (owner 2026-12-14), printed without brackets (owner 2026-12-15): the
 *  progress `n/N` (n right-aligned to 4, N left-aligned to 4, so the slash keeps its column; blank when the line has none) and one
 *  space, TICKER (7), status (10), then the text. The updater itself keeps its 13-wide tags (`[   25/51   ]`, `[ done      ]`,
 *  check-log-tags.ts); only here the brackets go: a word tag is a status and moves into the status column, a line without a tag
 *  gets blank columns. The hub and workspace scripts do the same for the lines a repo did not put in columns (repo_column). */
function outputColumns(line: string): string {
  const tag = /^\[[^\]]*\]/.exec(line);
  if (tag && tag[0].length === 13) {
    const inner = tag[0].slice(1, -1).trim(), rest = line.slice(13).replace(/^ /, '');
    const count = /^(\d+)\/(\d+)$/.exec(inner);
    if (count) return `${count[1].padStart(4)}/${count[2].padEnd(4)} ${rest}`;
    return `${' '.repeat(10)}${inner ? `${' '.repeat(7)}${inner.padEnd(10)}` : ''}${rest}`;
  }
  return `${' '.repeat(27)}${line}`;
}
function outputPrefixConsole(repo: string): void {
  const column = `${repo.padEnd(OUTPUT_REPO_WIDTH)} `;
  const format: (...args: any[]) => string = require('node:util').format;
  (['log', 'info', 'warn', 'error'] as const).forEach((level) => {
    const write = console[level].bind(console);
    console[level] = (...args: any[]) => write(format(...args).split('\n').map((line) => (line ? column + outputColumns(line) : column.trimEnd())).join('\n'));
  });
}
if (typeof require !== 'undefined' && require.main === module && !process.argv.slice(2).some((arg) => ['-h', '--help', 'help'].includes(arg))) outputPrefixConsole(String(__dirname).split(/[\\/]/).slice(-2, -1)[0] ?? '');
// <cli-flags> shared block of .claude/tools/etfs/etf-std/cli-flags.block.ts, applied by apply-block.ts: never edit it in one repo
/** Flags of every updater (owner 2026-12-15): each flag is a short way to its env var and beats it */
export const CLI_FLAGS_HELP = [
  'Flags (each one sets its env var, a flag beats the env var):',
  '  -h, --help            this help',
  '  -l N, --limit N       for tests: at most N funds or stocks per run (MAX_FETCHES=N)',
  '  -p N, --parallel N    N funds or stocks at the same time (CONCURRENCY=N)',
].join('\n');
/** Pure: -l N, --limit N, --limit=N, -lN -> MAX_FETCHES; -p N, --parallel N, --parallel=N, -pN -> CONCURRENCY; -h, --help,
 *  help -> help. Every other argument is left to the updater. A missing or non-positive value is an error */
export function cliFlags(argv: readonly string[]): { env: Record<string, string>; help: boolean; error: string | null } {
  const env: Record<string, string> = {};
  const names: Record<string, [string, string]> = { l: ['-l', 'MAX_FETCHES'], limit: ['-l', 'MAX_FETCHES'], p: ['-p', 'CONCURRENCY'], parallel: ['-p', 'CONCURRENCY'] };
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help' || arg === 'help') { help = true; continue; }
    const m = /^(?:-(l|p)(.*)|--(limit|parallel)(?:=(.*))?)$/.exec(arg);
    if (!m) continue;
    const name = names[m[1] ?? m[3] ?? ''];
    const inline = m[1] ? m[2] : m[4];
    const value = inline !== undefined && inline !== '' ? inline : m[3] !== undefined && m[4] !== undefined ? '' : argv[++i] ?? '';
    if (!/^[1-9][0-9]*$/.test(value)) return { env, help, error: `${name[0]} needs a positive number, got '${value}'` };
    env[name[1]] = value;
  }
  return { env, help, error: null };
}
if (typeof require !== 'undefined' && require.main === module) {
  const cliFlagsRun = cliFlags(process.argv.slice(2));
  if (cliFlagsRun.error) { console.error(`update-data: ${cliFlagsRun.error}`); process.exit(2); }
  Object.assign(process.env, cliFlagsRun.env);
  if (cliFlagsRun.help) console.log(CLI_FLAGS_HELP);
}
// </cli-flags>

function envNameFor(key: string): string {
  const aliases: Record<string, string> = {
    requestSleep: 'REQUEST_SLEEP', skipSpFunds: 'SKIP_SPFUNDS', categories: 'CATEGORY',
    aumRange: 'AUM', terRange: 'TER', dividendYieldRange: 'DIVIDEND_YIELD', secYieldRange: 'SEC_YIELD',
    performanceRanges: 'PERFORMANCE', totalReturnRanges: 'TOTAL_RETURN',
  };
  return aliases[key] ?? key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

export function outputConfigEntries(config: JsonRecord): Array<[string, string]> {
  const values = new Map<string, string>();
  const range = (value: unknown): string => {
    const record = (value ?? {}) as JsonRecord;
    if (record['source']) return String(record['source']);
    const min = Number(record['min']);
    const max = Number(record['max']);
    return `${Number.isFinite(min) ? min : ''}:${Number.isFinite(max) ? max : ''}`;
  };
  for (const [key, value] of Object.entries(config)) {
    const name = envNameFor(key);
    if (name === 'PERFORMANCE' || name === 'TOTAL_RETURN') {
      for (const period of RETURN_PERIODS) values.set(`${name}_${period}`, range((value as RangeMap | undefined)?.[period]));
    } else if (['AUM', 'TER', 'DIVIDEND_YIELD', 'SEC_YIELD'].includes(name)) {
      values.set(name, range(value));
    } else {
      values.set(name, Array.isArray(value) ? value.join(',') || 'all' : outputClean(value));
    }
  }
  const first = ['MAX_FETCHES', 'REQUEST_SLEEP', 'CONCURRENCY'];
  return Array.from(values).sort(([a], [b]) => {
    const ai = first.indexOf(a);
    const bi = first.indexOf(b);
    return (ai < 0 ? first.length : ai) - (bi < 0 ? first.length : bi) || a.localeCompare(b);
  });
}

export function outputConfigValue(key: string, value: string): string {
  if (/TOKEN|PASSWORD|SECRET|COOKIE|SEC_UA/i.test(key)) return '<redacted>';
  if (key === 'TICKERS' && ['', 'null', 'undefined'].includes(value)) return 'all';
  return outputClean(value);
}

export function outputPrintConfig(brand: string, config: JsonRecord, env: Record<string, string | undefined> = process.env): void {
  const entries: Array<[string, string]> = [...outputConfigEntries(config), ['VERBOSE', String(outputVerbose(env))]];
  console.log(`[ config    ] ${brand} updater:\n${entries
    .map(([key, value]) => `               ${key}=${outputConfigValue(key, value)}`)
    .join('\n')}`);
}

export function outputPrintFilter(selected: number, total: number): void {
  console.log(`[ filter    ] ${selected} of ${total} funds pass filters`);
}

export function outputCount(value: unknown): unknown {
  if (typeof value === 'number') return value;
  if (Array.isArray(value)) return value.length;
  const record = (value ?? {}) as JsonRecord;
  return record['totalRows'] ?? (Array.isArray(record['rows']) ? (record['rows'] as unknown[]).length : null) ?? null;
}

export function outputScalar(value: unknown): unknown {
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return record['display'] ?? record['value'] ?? null;
  }
  return value;
}

/** Monetary display for the console line; the string `'null'` means unavailable. */
const OUTPUT_UNITS: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12, THOUSAND: 1e3, MILLION: 1e6, BILLION: 1e9, TRILLION: 1e12 };

export function outputMoney(value: unknown): string {
  const numeric = value && typeof value === 'object' ? (value as JsonRecord)['value'] : undefined;
  const raw = typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : outputScalar(value);
  if (raw === null || raw === undefined || raw === '—' || raw === '--') return 'null';
  const text = String(raw).replace(/[$,\s]/g, '');
  const match = /^([+-]?[\d.]+)(K|M|B|T|Thousand|Million|Billion|Trillion)?$/i.exec(text);
  if (!match) return outputClean(raw);
  const number = Number(match[1]) * (OUTPUT_UNITS[match[2]?.toUpperCase() ?? ''] ?? 1);
  if (!Number.isFinite(number)) return 'null';
  for (const [unit, scale] of [['T', 1e12], ['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) {
    if (Math.abs(number) >= scale) return `$${(number / scale).toFixed(1)}${unit}`;
  }
  return `$${number.toFixed(2)}`;
}

/** Yields: rounded to 2 decimals without trailing zeros; placeholders are omitted like null. */
export function outputPercent(value: unknown): unknown {
  const raw = outputScalar(value);
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Number(raw.toFixed(2)) : null;
  const text = String(raw).trim().replace(/%$/, '').trim();
  if (['', '-', '—', '--', 'n/a'].includes(text.toLowerCase())) return null;
  const number = Number(text.replace(/,/g, ''));
  return Number.isFinite(number) ? Number(number.toFixed(2)) : outputClean(raw);
}

export function outputFundLine(index: number, total: number, ticker: string, status: string, data: any = {}, reason?: unknown): string {
  const metrics = data.metrics ?? {};
  // Presentation only. Keep valid zero/false values; omit unavailable fields.
  // outputMoney returns the string 'null' for an unavailable monetary value.
  const field = (key: string, value: unknown): string =>
    value === null || value === undefined || value === 'null' ? '' : `${key}=${outputClean(value)}`;
  const sources = [
    field('official', data.officialHistoryCount),
    field('yahoo', data.yahooHistoryCount),
  ].filter(part => part !== '').join(' ');
  const detail = [
    field('port', data.portId ?? data.portfolioId),
    field('history', outputCount(data.history ?? data.historyCount)),
    sources ? `(${sources})` : '',
    field('holdings', outputCount(data.holdings ?? data.holdingsCount)),
    field('divs', outputCount(data.worksheets?.Distributions ?? data.distributions)),
    field('netAssets', outputMoney(data.netAssets ?? data.aum)),
    field('total', outputMoney(data.totalFundNetAssets ?? data.totalNetAssets)),
    field('div', outputPercent(data.trailingYield ?? data.yields?.effectiveYield ?? data.yields?.dividendYield ?? data.dividendYield ?? metrics.dividendYield)),
    field('sec', outputPercent(data.secYield ?? data.yields?.secYield ?? metrics.secYield)),
    field('wp', data.workplaceRaw),
    field('changed', data.changed || null),
  ].filter(part => part !== '').join(' ');
  // The slash always sits in the same column: n right-aligned to 4, N left-aligned to 4 (Stocks counts up to 7670/7670).
  return `[ ${String(index).padStart(4)}/${String(total).padEnd(4)} ] ${outputClean(ticker).padEnd(6)} ${status.padEnd(9)}${detail ? ` ${detail}` : ''}${reason ? ` reason=${outputClean(reason)}` : ''}`;
}
/** SP-Funds reads its funds itself: the parsed meta.json and the content of every other json file by its path
 *  (the rest is the changed= part of etf-std/output-block.ts, verbatim) */
type OutputFund = { meta?: any; files?: Record<string, string> };
const outputContentKey = (value: unknown): string => stableContentKey(value) ?? 'null';
async function outputReadFund(apiRoot: URL, ticker: string): Promise<OutputFund> {
  const files: Record<string, string> = {};
  let meta: any = {};
  const visit = async (base: URL, prefix: string): Promise<void> => {
    for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await visit(new URL(`${entry.name}/`, base), `${prefix}${entry.name}/`);
      else if (entry.name.endsWith('.json')) {
        const text = await readFile(new URL(entry.name, base), 'utf8').catch(() => '');
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        if (prefix + entry.name === 'meta.json') meta = parsed;
        else files[prefix + entry.name] = outputContentKey(parsed);
      }
    }
  };
  await visit(new URL(`funds/${ticker}/`, apiRoot), '');
  return { meta, files };
}
/** The groups of `changed=` in print order, and the group of every meta.json key, worksheet and data folder (not listed: other) */
const OUTPUT_GROUPS = ['price', 'nav', 'dividends', 'holdings', 'history', 'returns', 'other'];
const OUTPUT_GROUP_KEYS: Record<string, string> = Object.fromEntries(Object.entries({
  price: 'marketPrice closePrice closePriceValue closePriceAsOfDate pricing bidAskSpread bidAskSpreadValue midpoint',
  nav: 'nav navValue aum aumValue netAssets totalNetAssets netAssetsAsOf premiumDiscount premiumDiscountValue premiumDiscountAsOfDate premiumDiscountDerivedValue premiumDiscountHistory premium-discount sharesOutstanding shares',
  dividends: 'distributions Distributions distributionEvents distributionCount distributionFrequency yields dividendYield secYield secYieldText secYieldValue secYieldAsOf',
  holdings: 'holdings Holdings holdingsCount topHoldings',
  history: 'history Historical historyCount',
  returns: 'returns officialReturns officialMarketPriceReturns performance Performance metrics',
}).flatMap(([group, keys]) => keys.split(' ').map((key) => [key, group])));
/** The yield figures the dividend pass writes into meta.json after the fund line is printed (dividends block,
 *  dividendSetIndicated): until then the file holds the fund loop's own interim figure, so they are not compared. The plain
 *  dividendYield family only when the published one is the updater's indicated yield, an official yield counts */
const OUTPUT_DIVIDEND_FIGURE = /^indicated(Dividend)?Yield(Text)?$/;
const OUTPUT_DIVIDEND_FIGURE_ALL = /^(indicatedYield|indicatedDividendYield|dividendYield|effectiveYield)(Text|Basis|BasisText|Kind)?$|^(distributionRate|dividendYieldSource|effectiveYieldBasisCode|dividendYieldComputed|effectiveYieldComputed)$/;
/** Which field groups of one fund differ, as `price,holdings(3)`: the number counts the holdings or history rows that are new
 *  or changed (or gone, when more). Empty for a fund that was not published before. Clock stamps never count */
function outputChanged(before: OutputFund, after: OutputFund): string {
  if (!before.meta || !Object.keys(before.meta).length || !before.files) return '';
  const rows: Record<string, number> = {};
  const mark = (key: string): string => {
    const group = OUTPUT_GROUP_KEYS[key] ?? 'other';
    rows[group] = rows[group] ?? 0;
    return group;
  };
  const compare = (a: any, b: any, found: (key: string) => void): void => {
    Object.keys({ ...a, ...b }).forEach((key) => { if (outputContentKey(a?.[key]) !== outputContentKey(b?.[key])) found(key); });
  };
  const computed = [before.meta, before.meta.yields, before.meta.metrics].some((part) => part?.dividendYieldBasis === 'indicated');
  const skip = computed ? OUTPUT_DIVIDEND_FIGURE_ALL : OUTPUT_DIVIDEND_FIGURE;
  const clean = (meta: any): any => JSON.parse(JSON.stringify(meta ?? {}, (key, value) => (skip.test(key) ? undefined : value)));
  const published = clean(before.meta), fresh = clean(after.meta);
  compare(published, fresh, (key) => {
    if (key === 'worksheets') compare(published.worksheets, fresh.worksheets, mark);
    else if (key !== 'generatedAt' && key !== 'catalogReadAt') mark(key);
  });
  const old: Record<string, string[]> = {};
  const now: Record<string, string[]> = {};
  const collect = (into: Record<string, string[]>, group: string, content: string | undefined): void => {
    let page: any;
    try { page = JSON.parse(content ?? 'null'); } catch { return; }
    if (Array.isArray(page?.rows)) into[group] = (into[group] ?? []).concat(page.rows.map(outputContentKey));
  };
  const files = { ...before.files, ...after.files };
  Object.keys(files).forEach((name) => {
    const folder = name.split(/[\\/]/).filter(Boolean);
    const group = OUTPUT_GROUP_KEYS[folder.length > 1 ? folder[0] : ''] ?? 'other';
    collect(old, group, before.files?.[name]);
    collect(now, group, after.files?.[name]);
    if (before.files?.[name] !== after.files?.[name]) rows[group] = rows[group] ?? 0;
  });
  const missing = (from: string[], other: string[]): number => {
    const left: Record<string, number> = {};
    other.forEach((row) => { left[row] = (left[row] ?? 0) + 1; });
    return from.filter((row) => (left[row] ? (left[row]--, false) : true)).length;
  };
  ['holdings', 'history'].forEach((group) => {
    if (rows[group] === undefined) return;
    const a = old[group] ?? [], b = now[group] ?? [];
    rows[group] = Math.max(missing(b, a), missing(a, b));
  });
  return OUTPUT_GROUPS.filter((group) => rows[group] !== undefined).map((group) => (rows[group] ? `${group}(${rows[group]})` : group)).join(',');
}
function outputCreateReporter(total: number) {
  let completed = 0;
  const tally = new Map<string, number>();
  return {
    result(ticker: string, status: string, data: JsonRecord = {}, reason?: unknown): void {
      tally.set(status, (tally.get(status) ?? 0) + 1);
      console.log(outputFundLine(++completed, total, ticker, status, data, reason));
    },
    /** First [ done ] line: the statuses of every fund line this reporter printed. */
    summary(startedAt: number, now: number = Date.now()): string {
      const order = ['updated', 'unchanged', 'kept', 'skipped', 'failed'];
      const statuses = [...order, ...Array.from(tally.keys()).filter((status) => !order.includes(status))];
      return `[ done      ] ${completed} fund${completed === 1 ? '' : 's'}: ${statuses.map((status) => `${tally.get(status) ?? 0} ${status}`).join(', ')} in ${((now - startedAt) / 1000).toFixed(1)}s`;
    },
  };
}

/** Second [ done ] line: published totals. */
export function outputCounts(funds: number, holdings: number, history: number): string {
  return `[ done      ] counts: ${funds.toLocaleString('en-US')} funds / ${holdings.toLocaleString('en-US')} holdings rows / ${history.toLocaleString('en-US')} history rows`;
}

export async function outputWriteSummary(lines: string[], env: Record<string, string | undefined> = process.env): Promise<void> {
  const path = env['GITHUB_STEP_SUMMARY'];
  if (!path) return;
  await appendFile(path, `${lines.join('\n')}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Per-fund processing
// ---------------------------------------------------------------------------

export const API_ROOT = new URL('../api/spfunds/', pathToFileURL(__filename).href);
export const STATE_FILE = 'update-state.json';

/** Built-in catalog used when the issuer page cannot be read (name comes from the fund page). */
export const FALLBACK_CATALOG: CatalogFund[] = SPFUNDS_TICKERS.map((ticker) => ({
  ticker,
  name: null,
  category: null,
  fundPage: fundPageUrl(ticker),
  inceptionDate: null,
  terValue: null,
  netTerValue: null,
  aumValue: null,
  officialReturns: emptyReturns(),
}));

export type ProviderState = { spFunds: boolean; yahoo: boolean; edgar: boolean; retained: string[] };

export type UpdateStatus = 'updated' | 'unchanged' | 'skipped';
export type FundOutcome = {
  entry: JsonRecord;
  providers: ProviderState;
  reason?: string;
  written: boolean;
  status: UpdateStatus;
  /** Sources that failed for this fund; non-empty means the fund was kept as published. */
  failedSources?: string[];
};

export const RETURNS_BASIS = 'official SP Funds month-end NAV total returns (fund page Performance Statistics table, fund NAV row); cumulative 3/5/10-year figures derived exactly from the published annualized returns';

/** A metrics object with every key present and nothing known yet (null, never 0). */
export function emptyMetrics(): DerivedMetrics {
  return {
    ytd: null, tr1y: null, tr3y: null, tr5y: null, tr10y: null, cagr3y: null, cagr5y: null, cagr10y: null, siAnn: null,
    dividendYield: null, dividendYieldText: '—', dividendYieldBasis: null, secYield: null, secYieldText: '—',
    returnsBasis: RETURNS_BASIS, performanceAsOf: null,
  };
}

/** Rebuild a catalog row from a published meta.json (skipped/retained funds). */
export function entryFromMeta(ticker: string, meta: JsonRecord): JsonRecord {
  const distributions = (meta['distributions'] ?? {}) as JsonRecord;
  const exchange = (meta['exchange'] as string | null) ?? null;
  const aumValue = numberOrNull(meta['aumValue']);
  return {
    ticker,
    name: (meta['name'] as string | null) ?? null,
    category: (meta['category'] as string | null) ?? null,
    fundPage: (meta['fundPage'] as string | null) ?? fundPageUrl(ticker),
    dataFile: (meta['dataFile'] as string | null) ?? `funds/${ticker}/meta.json`,
    ter: meta['ter'] ?? null,
    terValue: meta['terValue'] ?? null,
    terGrossValue: meta['terGrossValue'] ?? null,
    nav: meta['nav'] ?? null,
    navValue: meta['navValue'] ?? null,
    aum: meta['aum'] ?? null,
    aumValue: aumValue === null ? null : round(aumValue, 2),
    asOfDate: meta['asOfDate'] ?? null,
    inceptionDate: meta['inceptionDate'] ?? null,
    exchange,
    closePrice: meta['closePrice'] ?? null,
    closePriceValue: meta['closePriceValue'] !== undefined ? meta['closePriceValue'] : parseMoneyNumber(meta['closePrice']),
    closePriceAsOfDate: (meta['closePriceAsOfDate'] as string | null) ?? null,
    premiumDiscount: meta['premiumDiscount'] ?? null,
    premiumDiscountValue: meta['premiumDiscountValue'] !== undefined ? meta['premiumDiscountValue'] : numberOrNull(meta['premiumDiscount']),
    cusip: (meta['cusip'] as string | null) ?? null,
    isin: (meta['isin'] as string | null) ?? null,
    distributions: { frequency: distributions['frequency'] ?? null, exDate: distributions['exDate'] ?? null, dividend: distributions['dividend'] ?? null },
    returns: (meta['returns'] as JsonRecord | undefined) ?? { monthEnd: emptyReturns(), quarterEnd: emptyReturns() },
    metrics: meta['metrics'] ? metricsWithYieldBasis(meta['metrics'] as JsonRecord) : { ...emptyMetrics() },
    holdings: Number((meta['holdings'] as JsonRecord | undefined)?.['totalRows'] ?? 0),
    history: Number((meta['history'] as JsonRecord | undefined)?.['totalRows'] ?? 0),
  };
}

/** A catalog row for a fund that has no funds/<T>/meta.json yet: `dataFile: null`, full empty metrics. */
export function placeholderEntry(ticker: string, fundPage: string | null): JsonRecord {
  return { ...entryFromMeta(ticker, { fundPage }), dataFile: null };
}

/**
 * The published distribution calendar: the freshly parsed one, or the previously
 * published rows when a transient failure left nothing to parse.
 */
export function publishDistributions(
  mergedDividends: Dividend[],
  frequency: string | null,
  latest: Dividend | null,
  previousMeta: JsonRecord,
): JsonRecord {
  const previous = (previousMeta['distributions'] ?? {}) as JsonRecord;
  const headers = ['Ex-Date', 'Record Date', 'Payable Date', 'Amount'];
  const rows = mergedDividends.length
    ? mergedDividends.slice(0, 60).map((row) => [row.exDate, row.recordDate ?? '', row.payDate ?? '', row.amount === null ? '' : String(row.amount)])
    : ((previous['rows'] as string[][] | undefined) ?? []);
  return {
    // Previous values stand in only when there is no calendar at all (source failed), never for an honest null.
    frequency: mergedDividends.length ? frequency : (frequency ?? (previous['frequency'] as string | null) ?? null),
    exDate: latest?.exDate ?? (previous['exDate'] as string | null) ?? null,
    dividend: latest ? String(latest.amount) : ((previous['dividend'] as string | null) ?? null),
    paymentsPerYear: paymentsPerYear(mergedDividends.length ? frequency : (frequency ?? (previous['frequency'] as string | null) ?? null)),
    headers: (previous['headers'] as string[] | undefined) ?? headers,
    rows,
  };
}

/** Content digest of a published fund directory, timestamps ignored (updated vs unchanged). */
export async function fundDigest(apiRoot: URL, ticker: string): Promise<string> {
  const dir = new URL(`funds/${ticker}/`, apiRoot);
  const hash = createHash('sha256');
  const collect = async (base: URL, prefix: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.map((item) => ({ name: item.name, isDirectory: () => item.isDirectory() })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await collect(new URL(`${entry.name}/`, base), `${path}/`);
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      hash.update(path);
      try {
        hash.update(stableContentKey(JSON.parse(await readFile(new URL(entry.name, base), 'utf8'))));
      } catch {
        hash.update('unparseable');
      }
    }
  };
  await collect(dir, '');
  return hash.digest('hex');
}

/** JSON key sorted, timestamps stripped: the byte-churn-free identity of a document. */
export function stableContentKey(value: unknown): string {
  const stable = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(stable);
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.keys(input as JsonRecord).sort()
        .filter((key) => key !== 'generatedAt' && key !== 'catalogReadAt')
        .map((key) => [key, stable((input as JsonRecord)[key])]));
    }
    return input;
  };
  return JSON.stringify(stable(value)) ?? 'null';
}

type PreviousFund = { meta: JsonRecord | null; holdings: { headers: string[]; rows: SheetRow[]; asOfDate: string | null }; history: { rows: SheetRow[]; asOfDate: string | null } };

async function readPreviousFund(apiRoot: URL, ticker: string): Promise<PreviousFund> {
  const dir = new URL(`funds/${ticker}/`, apiRoot);
  let meta: JsonRecord | null = null;
  try {
    meta = JSON.parse(await readFile(new URL('meta.json', dir), 'utf8')) as JsonRecord;
  } catch {
    meta = null;
  }
  const holdings = await readPreviousPages(new URL('holdings/', dir), (meta?.['holdings'] as PageManifest | undefined) ?? null);
  const history = await readPreviousPages(new URL('history/', dir), (meta?.['history'] as PageManifest | undefined) ?? null);
  return {
    meta,
    holdings: { headers: holdings.headers, rows: holdings.rows, asOfDate: holdings.manifest?.asOfDate ?? null },
    history: { rows: history.rows, asOfDate: history.manifest?.asOfDate ?? null },
  };
}

/** Fold a fund page's two-column tables into the shared details shape. */
export function detailsFromPage(page: FundPage, ticker: string): FundDetails {
  const inception = toIsoDate(lookupPattern(page.details, /fund inception/i) ?? '');
  const gross = numberOrNull(lookupPattern(page.details, /gross expense/i));
  // terValue is the NET (or the only published) expense ratio, terGrossValue the gross one when published.
  const ter = numberOrNull(lookupPattern(page.details, /net expense/i))
    ?? numberOrNull(lookupPattern(new Map(Array.from(page.details).filter(([key]) => !/gross/i.test(key))), /expense ratio/i));
  const cusip = cleanText(lookupPattern(page.details, /cusip/i)) || null;
  const exchange = cleanText(lookupPattern(page.details, /primary exchange/i)) || null;
  const secYield = numberOrNull(lookupPattern(page.details, /sec yield/i));
  const indexTicker = cleanText(lookupPattern(page.details, /index/i)) ?? ''; // not published by SP Funds
  const nav = parseMoneyNumber(lookupPattern(page.pricing, /^nav$/i));
  const netAssets = parseMoneyNumber(lookupPattern(page.pricing, /net assets/i));
  const shares = parseMoneyNumber(lookupPattern(page.pricing, /shares outstanding/i));
  const premiumDiscount = numberOrNull(lookupPattern(page.pricing, /premium\/?discount/i));
  const close = parseMoneyNumber(lookupPattern(page.pricing, /closing price/i));
  return {
    ticker,
    name: page.name,
    category: null,
    fundPage: fundPageUrl(ticker),
    inceptionDate: inception,
    terValue: ter,
    netTerValue: ter,
    terGrossValue: gross,
    closePriceValue: close,
    aumValue: netAssets === null ? null : round(netAssets, 2),
    officialReturns: page.monthEnd?.returns ?? emptyReturns(),
    cusip,
    isin: null,
    indexTicker: indexTicker || null,
    exchange,
    navValue: nav,
    navAsOfDate: page.pricingAsOf ?? null,
    secYield,
    distributionRate: null,
    frequency: inferDistributionFrequency(page.distributions.map((row) => row.exDate)),
    midpoint: shares !== null && nav !== null ? round(shares * nav, 6) : null,
    premiumDiscount,
  } as FundDetails & { closePrice?: number | null };
}

/** The published distribution rows of a meta.json ([Ex-Date, Record Date, Payable Date, Amount] text cells), [] when none. */
export function publishedDistributionRows(meta: JsonRecord | null): string[][] {
  const rows = ((meta?.['distributions'] ?? {}) as JsonRecord)['rows'];
  return Array.isArray(rows) ? rows.filter(Array.isArray).map((row: unknown[]) => row.map((cell) => String(cell ?? ''))) : [];
}

/** A dividend the HISTORY_RANGE window kept from the published rows carries only epoch and amount: give it its ex-date. */
export function dividendFromWindow(dividend: Dividend): Dividend {
  return dividend.exDate ? dividend : { epoch: dividend.epoch, amount: dividend.amount, exDate: epochToIsoDate(dividend.epoch), recordDate: null, payDate: null };
}

/** Previously published official distribution rows as dividends (used when the page lost its table). */
export function dividendsFromPublished(rows: unknown): FundPage['distributions'] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [];
    return { exDate: toIsoDate(cells[0]) ?? '', recordDate: toIsoDate(cells[1]), payDate: toIsoDate(cells[2]), amount: numberOrNull(cells[3]) };
  }).filter((row) => row.exDate);
}

/** Days after inception during which a fund with no published history may lack a Yahoo chart (Capital-Group CGBI and CGMI, launched 2026-11-17, had no issuer history). */
export const NEW_FUND_HISTORY_DAYS = 60;
/**
 * A just-launched fund may have no daily history at its source yet: a failed history request is then not a failed source, the
 * fund is published from its page and holdings and picks up the history once the source has it.
 * Only when nothing is published in history yet: a failure for a fund with published history stays an outage.
 */
export function tooNewForHistory(inception: unknown, today: unknown, publishedHistoryRows: number): boolean {
  const start = calendarIso(inception), end = calendarIso(today);
  if (publishedHistoryRows > 0 || !start || !end) return false;
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
  return days >= 0 && days <= NEW_FUND_HISTORY_DAYS;
}
export async function updateFund(
  catalogFund: CatalogFund,
  config: UpdaterConfig,
  apiRoot: URL,
  transport: Transport,
  edgar: EdgarFallback | null,
  now: Date,
): Promise<FundOutcome> {
  const ticker = sanitizeTicker(catalogFund.ticker);
  const dir = new URL(`funds/${ticker}/`, apiRoot);
  const previous = await readPreviousFund(apiRoot, ticker);
  const providers: ProviderState = { spFunds: false, yahoo: false, edgar: false, retained: [] };
  // Sources that were attempted and failed. With a published fund this keeps the fund as it was:
  // every fund is either fully updated or fully kept, never a new column next to stale ones.
  const failedSources: string[] = [];

  // Both issuer switches off with something already published: keep every byte.
  if (config.skipSpFunds && config.skipYahoo && previous.meta) {
    return {
      entry: entryFromMeta(ticker, previous.meta),
      providers: { ...providers, retained: ['issuer page (SKIP_SPFUNDS)', 'holdings', 'history'] },
      reason: 'retained: SKIP_SPFUNDS+SKIP_YAHOO',
      written: false,
      status: 'unchanged',
    };
  }

  // 1) Official fund page: details, pricing, returns, distributions, documents.
  let page: FundPage | null = null;
  if (!config.skipSpFunds) {
    try {
      const response = await transport(catalogFund.fundPage || fundPageUrl(ticker), `${ticker} fund page`, { headers: browserHeaders() });
      page = parseFundPage(await response.text(), ticker);
      providers.spFunds = true;
    } catch (error) {
      providers.retained.push('issuer page');
      failedSources.push('issuer page');
      outputNote(`[ ${'issuer'.padEnd(9)} ] ${ticker}: fund page unavailable (${errorMessage(error)}), keeping the published data`);
    }
  } else {
    providers.retained.push('issuer page (SKIP_SPFUNDS)');
  }

  // 2) Official daily holdings CSV, then the SEC N-PORT-P fallback, then previous pages.
  let holdingsRows: SheetRow[] | null = null;
  let holdingsAsOf: string | null = null;
  let holdingsSource: string | null = null;
  let holdingsFresh = false; // false while holdingsRows are the published pages re-read
  let csvTotals: { netAssets: number | null; sharesOutstanding: number | null } = { netAssets: null, sharesOutstanding: null };
  if (!config.skipSpFunds) {
    try {
      const response = await transport(holdingsCsvUrl(ticker), `${ticker} holdings CSV`, { headers: browserHeaders() });
      const parsed = parseSpFundsHoldingsCsv(await response.text());
      if (parsed.rows.length === 0) throw new Error('holdings CSV contained no positions');
      holdingsRows = parsed.rows;
      holdingsAsOf = parsed.asOfDate;
      holdingsSource = holdingsCsvProvenanceUrl(ticker);
      holdingsFresh = true;
      csvTotals = { netAssets: parsed.netAssets, sharesOutstanding: parsed.sharesOutstanding };
      providers.spFunds = true;
    } catch (error) {
      outputNote(`[ ${'holdings'.padEnd(9)} ] ${ticker}: official holdings CSV unavailable (${errorMessage(error)}), trying EDGAR`);
      if (config.edgarFallback && edgar) {
        try {
          // N-PORT-P is quarterly and lags: the reader takes the fund's own newest filing only when its report period is strictly
          // newer than the published holdings (the issuer CSV's as-of day, or the report period of an earlier N-PORT sheet).
          const published = { asOf: calendarIso(previous.holdings.asOfDate), rows: previous.holdings.rows.length };
          const fallback = await edgar(ticker, catalogFund.name ?? ((previous.meta?.['name'] as string | null | undefined) ?? null), published);
          if (fallback && fallback.rows.length) {
            holdingsRows = fallback.rows;
            holdingsAsOf = fallback.asOfDate;
            holdingsSource = `${trustForTicker(ticker).name} Form N-PORT-P (EDGAR accession ${fallback.accession}, report period ${fallback.asOfDate ?? 'n/a'})`;
            holdingsFresh = true;
            providers.edgar = true;
          }
        } catch (nportError) {
          outputNote(`[ ${'edgar'.padEnd(9)} ] ${ticker}: N-PORT-P fallback failed (${errorMessage(nportError)})`);
        }
      }
      if (!holdingsRows) failedSources.push('holdings');
    }
  }
  if (!holdingsRows || !holdingsRows.length) {
    holdingsRows = previous.holdings.rows;
    holdingsAsOf = previous.holdings.asOfDate;
    holdingsSource = typeof previous.meta?.['source'] === 'object'
      ? String(((previous.meta['source'] as JsonRecord)['holdingsSource'] ?? '') || '') || null
      : null;
    providers.retained.push('holdings');
  }
  holdingsRows = holdingsRows.map(normalizeHoldingsRow);
  // Fresh holdings (official CSV or N-PORT-P, never the published pages re-read) that look broken (no weight column, non-numeric
  // weights, a bad weight sum, half the rows gone) never replace the published ones: the fund fails like any other failure,
  // nothing is written, so a published fund keeps its files and index row and a new fund keeps its catalog-only row.
  // No relax lets an all-blank weight sheet replace published numeric weights (5th argument, Q24).
  const publishedWeights = holdingsFresh ? holdingsWeightCount(previous.holdings.headers.length ? previous.holdings.headers : HOLDINGS_HEADERS, previous.holdings.rows) : null;
  const holdingsProblem = holdingsFresh
    ? holdingsGuard([...HOLDINGS_HEADERS], holdingsRows, numberOrNull((previous.meta?.['holdings'] as JsonRecord | undefined)?.['totalRows']), HOLDINGS_GUARD_RELAX[ticker] ?? HOLDINGS_GUARD_RELAX['*'] ?? [], publishedWeights)
    : null;
  if (holdingsProblem) throw new Error(`holdings guard: ${holdingsProblem}; ${previous.meta ? 'the fund stays exactly as published' : 'no data published for this fund yet'}`);

  // 3) Yahoo Finance daily history + dividends.
  let days: ChartDay[] = [];
  let dividends: Dividend[] = [];
  let yahooExchange: string | null = null;
  let yahooName: string | null = null;
  const publishedDays = previous.history.rows.map(dayFromHistoryRow).filter((day): day is ChartDay => day !== null);
  if (!config.skipYahoo) {
    try {
      const response = await transport(yahooChartUrl(ticker, config.historyRange, now.getTime()), `${ticker} Yahoo chart`, { headers: yahooHeaders() });
      const fetched = parseYahooChart(await response.json());
      // A fresh chart never shrinks the published history (shared windowed-chart block): the published days older than the
      // chart go in front, Adj Close rescaled by the overlapping days; a chart that does not join keeps the fund as published.
      // This covers a HISTORY_RANGE window and a truncated `max` answer; a full `max` answer starts at inception: unchanged.
      // The published distribution rows are [Ex-Date, Record Date, Payable Date, Amount]: the block reads [date, amount].
      // A chart that still does not join keeps the published history and the fund is updated from the issuer (joinWindowedChart, 2026-12-09)
      // The brand's firstTradeDate is an ISO date, the block wants Yahoo's epoch seconds (listing restart): converted for the join
      const windowOf = (parsed: ReturnType<typeof parseYahooChart>) => ({
        ...parsed,
        days: [...parsed.days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
        firstTradeDate: parsed.firstTradeDate === null ? null : Date.parse(`${parsed.firstTradeDate}T00:00:00Z`) / 1000,
      });
      const { chart } = await joinWindowedChart(ticker, windowOf(fetched), previous.history.rows,
        publishedDistributionRows(previous.meta).map((cells) => [cells[0], cells[3]]),
        async (from) => windowOf(parseYahooChart(await (await transport(windowedChartUrl(yahooChartUrl(ticker, config.historyRange, now.getTime()), from), `${ticker} Yahoo chart`, { headers: yahooHeaders() })).json())));
      // The cent noise of Yahoo's float32 adjusted close keeps the published cent (ADJ_CLOSE_NOISE)
      days = mergeHistoryDays(chart.days, publishedDays);
      dividends = chart.dividends.map((dividend) => dividendFromWindow(dividend));
      yahooExchange = chart.exchange;
      yahooName = chart.longName;
      providers.yahoo = true;
    } catch (error) {
      const launched = (page ? detailsFromPage(page, ticker).inceptionDate : null) ?? ((previous.meta?.['inceptionDate'] as string | null | undefined) ?? null);
      if (tooNewForHistory(launched, now.toISOString().slice(0, 10), previous.history.rows.length)) {
        outputNote(`[ ${'chart'.padEnd(9)} ] ${ticker}: launched ${launched}, no Yahoo history yet (${errorMessage(error)}) - published without it`);
      } else {
        failedSources.push('Yahoo history');
        outputNote(`[ ${'chart'.padEnd(9)} ] ${ticker}: Yahoo chart unavailable (${errorMessage(error)}), keeping the published history`);
      }
    }
  }
  if (!days.length) {
    days = publishedDays;
    providers.retained.push('history');
  }

  if (failedSources.length && previous.meta) {
    outputNote(`[ ${'keep'.padEnd(9)} ] ${ticker}: ${failedSources.join(' + ')} failed, the fund stays exactly as published`);
    return {
      entry: entryFromMeta(ticker, previous.meta),
      providers: { ...providers, retained: Array.from(new Set([...providers.retained, 'all published files'])) },
      reason: `retained: ${failedSources.join('+')} failed, fund kept as published`,
      written: false,
      status: 'unchanged',
      failedSources,
    };
  }
  // A new fund that no source answered (issuer page down, skipped or a block page; no holdings CSV or N-PORT-P; Yahoo down
  // or skipped) is never published as an empty meta.json: it fails and keeps its catalog-only index row (dataFile null).
  const pageAnswered = Boolean(page && (page.details.size || page.pricing.size || page.monthEnd || page.distributions.length));
  if (!previous.meta && !pageAnswered && !holdingsFresh && !providers.yahoo) throw new Error('no source answered; no data published for this fund yet');

  const details = page ? detailsFromPage(page, ticker) : null;
  const previousMeta = previous.meta ?? {};
  const previousDetails = previousMeta as JsonRecord;
  const previousReturnsBlock = (previousDetails['returns'] ?? {}) as JsonRecord;
  const previousMonthEnd = (previousReturnsBlock['monthEnd'] ?? emptyReturns()) as OfficialReturnRow;
  const previousQuarterEnd = (previousReturnsBlock['quarterEnd'] ?? previousMonthEnd) as OfficialReturnRow;
  const previousMetrics = (previousDetails['metrics'] ?? {}) as JsonRecord;
  const previousIdentifiers = (previousDetails['identifiers'] ?? {}) as JsonRecord;
  const previousDistributions = (previousDetails['distributions'] ?? {}) as JsonRecord;

  // Section units of the issuer page. A section the page no longer carries keeps the
  // published values as ONE unit (returns travel with their date and basis); a section that is
  // present with an honest blank publishes the blank.
  const hasDetails = Boolean(page && page.details.size > 0);
  const hasPricing = Boolean(page && page.pricing.size > 0);
  const hasReturns = Boolean(page && page.monthEnd);
  const fromPrevious: FundDetails = {
    ticker,
    name: (previousDetails['name'] as string | null) ?? null,
    category: null,
    fundPage: fundPageUrl(ticker),
    inceptionDate: (previousDetails['inceptionDate'] as string | null) ?? null,
    terValue: numberOrNull(previousDetails['terValue']),
    netTerValue: numberOrNull(previousDetails['netTerValue']),
    terGrossValue: numberOrNull(previousDetails['terGrossValue']),
    aumValue: numberOrNull(previousDetails['aumValue']),
    officialReturns: previousMonthEnd,
    cusip: (previousDetails['cusip'] as string | null) ?? null,
    isin: (previousDetails['isin'] as string | null) ?? null,
    indexTicker: (previousIdentifiers['indexTicker'] as string | null) ?? null,
    exchange: (previousDetails['exchange'] as string | null) ?? null,
    navValue: numberOrNull(previousDetails['navValue']),
    navAsOfDate: (previousDetails['asOfDate'] as string | null) ?? null,
    secYield: numberOrNull(previousMetrics['secYield']),
    distributionRate: numberOrNull(previousMetrics['dividendYield']),
    frequency: (previousDistributions['frequency'] as string | null) ?? null,
    midpoint: numberOrNull(previousDetails['midpoint']),
    premiumDiscount: numberOrNull(previousDetails['premiumDiscountValue'] ?? previousDetails['premiumDiscount']),
    closePriceValue: numberOrNull(previousDetails['closePriceValue'] ?? previousDetails['closePrice']),
  };
  const merged: FundDetails = details === null ? fromPrevious : {
    ...fromPrevious,
    name: details.name ?? fromPrevious.name,
    ...(hasDetails ? {
      inceptionDate: details.inceptionDate, terValue: details.terValue, netTerValue: details.netTerValue, terGrossValue: details.terGrossValue,
      cusip: details.cusip, exchange: details.exchange, secYield: details.secYield, indexTicker: details.indexTicker,
    } : {}),
    ...(hasPricing ? {
      aumValue: details.aumValue, navValue: details.navValue, navAsOfDate: details.navAsOfDate, premiumDiscount: details.premiumDiscount,
      midpoint: details.midpoint, closePriceValue: details.closePriceValue,
    } : {}),
    ...(hasReturns ? { officialReturns: details.officialReturns } : {}),
    frequency: details.frequency,
  };

  const closePriceValue = merged.closePriceValue ?? null;

  // The official holdings CSV carries the same NetAssets / SharesOutstanding
  // totals as the Pricing table; use them only when the page did not load.
  const officialNetAssets = parseMoneyNumber(lookupPattern(page?.pricing ?? new Map(), /net assets/i)) ?? csvTotals.netAssets;
  const officialShares = parseMoneyNumber(lookupPattern(page?.pricing ?? new Map(), /shares outstanding/i)) ?? csvTotals.sharesOutstanding;
  const aumRaw = merged.aumValue ?? officialNetAssets;
  const aumValue = aumRaw === null ? null : round(aumRaw, 2);
  const sharesValue = officialShares;
  const midpointValue = merged.midpoint
    ?? (sharesValue !== null && merged.navValue !== null ? round(sharesValue * merged.navValue, 6) : null);
  const name = merged.name ?? yahooName;

  const officialDistributions = page && page.distributions.length ? page.distributions : dividendsFromPublished(previousDistributions['rows']);
  const mergedDividends = mergeDividends(officialDistributions, dividends);
  const officialDistribution = mergedDividends.find((row) => row.amount !== null) ?? null;
  const frequency = merged.frequency
    ?? inferDistributionFrequency(mergedDividends.map((row) => row.exDate))
    ?? (mergedDividends.length ? null : (previousDistributions['frequency'] as string | null) ?? null);
  // The shared "younger than" rule on the final metrics: no horizon the fund is too young for on the performance table date
  // (calendar anniversary of the inception, inclusive), also when the returns or the inception were kept from the published meta.
  const metrics = withoutYoungReturns(deriveMetrics(
    merged.officialReturns ?? emptyReturns(),
    frequency,
    officialDistribution?.amount ?? null,
    merged.navValue,
    merged.secYield,
  ), merged.inceptionDate, (merged.officialReturns ?? emptyReturns()).asOfDate, { tr1y: 1, tr3y: 3, tr5y: 5, tr10y: 10, cagr3y: 3, cagr5y: 5, cagr10y: 10, siAnn: 1 });
  if (!hasReturns && typeof previousMetrics['returnsBasis'] === 'string' && previousMetrics['returnsBasis']) {
    metrics.returnsBasis = previousMetrics['returnsBasis'];
  }
  if (!hasReturns && details !== null) providers.retained.push('returns (table missing on the page)');
  if (!hasPricing && details !== null) providers.retained.push('pricing (table missing on the page)');
  if (!hasDetails && details !== null) providers.retained.push('fund details (table missing on the page)');

  // Data-dependent selection filters run on the freshly published facts; a fund
  // that has nothing published yet always writes once so later runs can filter it.
  const filterReasons = fundFilterReasons({
    ticker,
    aumValue,
    terValue: merged.terValue,
    secYield: merged.secYield,
    dividendYield: metrics.dividendYield,
    returns: merged.officialReturns ?? emptyReturns(),
    metrics,
  }, config);
  if (filterReasons.length && previous.meta) {
    return {
      entry: entryFromMeta(ticker, previous.meta),
      providers: { ...providers, retained: [...providers.retained, 'all published files'] },
      reason: `filter: ${filterReasons.join('+')}`,
      written: false,
      status: 'skipped',
    };
  }

  // Write order: pages first, then meta.json, then (in runUpdater) the index row; stale pages go last.
  const holdingsManifest = await writePages(
    new URL('holdings/', dir), ticker, 'holdings', [...HOLDINGS_HEADERS], holdingsRows, config.holdingsPageSize, holdingsAsOf, false,
  );
  const newestDay = days.reduce<string | null>((max, day) => (max === null || day.date > max ? day.date : max), null);
  const historyManifest = await writePages(
    new URL('history/', dir), ticker, 'history', [...HISTORY_HEADERS], historyRowsFromDays(days), config.historyPageSize, newestDay, false,
  );

  const trust = trustForTicker(ticker);
  const meta: JsonRecord = {
    ticker,
    name,
    category: null,
    fundPage: fundPageUrl(ticker),
    dataFile: `funds/${ticker}/meta.json`,
    ter: merged.terValue === null ? '—' : `${merged.terValue.toFixed(2)}%`,
    terValue: merged.terValue,
    terGross: merged.terGrossValue == null ? '—' : `${merged.terGrossValue.toFixed(2)}%`,
    terGrossValue: merged.terGrossValue ?? null,
    nav: merged.navValue === null ? '—' : `$${merged.navValue.toFixed(2)}`,
    navValue: merged.navValue,
    aum: aumValue === null ? '—' : formatAumDisplay(aumValue),
    aumValue,
    asOfDate: merged.navAsOfDate,
    inceptionDate: merged.inceptionDate,
    exchange: merged.exchange ?? yahooExchange,
    closePrice: closePriceValue === null ? '—' : `$${closePriceValue.toFixed(2)}`,
    closePriceValue,
    closePriceAsOfDate: merged.navAsOfDate,
    premiumDiscount: merged.premiumDiscount === null ? '—' : `${merged.premiumDiscount.toFixed(2)}%`,
    premiumDiscountValue: merged.premiumDiscount,
    sharesOutstanding: sharesValue,
    midpoint: midpointValue,
    cusip: merged.cusip,
    isin: merged.isin,
    distributions: publishDistributions(mergedDividends, frequency, officialDistribution, previousMeta),
    returns: {
      monthEnd: hasReturns ? page!.monthEnd!.returns : previousMonthEnd,
      quarterEnd: hasReturns ? (page!.quarterEnd?.returns ?? page!.monthEnd!.returns) : previousQuarterEnd,
    },
    metrics,
    holdings: holdingsManifest,
    history: historyManifest,
    generatedAt: isoStamp(now),
    netTerValue: merged.netTerValue ?? merged.terValue,
    source: {
      provider: 'SP Funds (Sharia-compliant ETFs)',
      site: `${SPFUNDS_SITE}/`,
      catalog: SPFUNDS_LINEUP_URL,
      details: fundPageUrl(ticker),
      holdingsSource: holdingsSource ?? holdingsCsvProvenanceUrl(ticker),
      historySource: `${yahooChartProvenanceUrl(ticker)} (daily market price history)`,
      distributionsSource: page && page.distributions.length ? `${fundPageUrl(ticker)} Distribution Details table` : yahooChartProvenanceUrl(ticker),
      yahoo: yahooChartProvenanceUrl(ticker),
      trust: trust.name,
      trustCik: trust.cik,
    },
    identifiers: {
      cusip: merged.cusip,
      isin: merged.isin,
      // The performance table's first non-fund row is the fund's declared index:
      // indexTicker keeps the provider nickname (SPSIEUT, ...) and benchmark the
      // index's own published name.
      indexTicker: merged.indexTicker ?? (hasReturns ? page!.benchmark : (previousIdentifiers['indexTicker'] as string | null)) ?? null,
      benchmark: hasReturns ? (page!.benchmarkName ?? null) : ((previousIdentifiers['benchmark'] as string | null) ?? null),
    },
    yields: {
      dividendYield: metrics.dividendYield,
      dividendYieldText: metrics.dividendYieldText,
      dividendYieldBasis: metrics.dividendYieldBasis,
      dividendYieldKind: metrics.dividendYield === null
        ? null
        : 'derived: latest official distribution x inferred payments per year / official NAV',
      distributionRate: metrics.dividendYield,
      secYield: metrics.secYield,
      secYieldText: metrics.secYieldText,
      secYieldKind: metrics.secYield === null ? null : 'official SP Funds 30-day SEC yield (fund page Fund Details)',
    },
    documents: page && Object.keys(page.documents).length ? page.documents : ((previousMeta['documents'] as JsonRecord | undefined) ?? {}),
    performance: hasReturns
      ? { benchmark: page!.benchmark, benchmarkName: page!.benchmarkName, rows: page!.performanceRows }
      : (previousMeta['performance'] ?? null),
  };
  const written = await writeIfChanged(new URL('meta.json', dir), await dividendHeldMeta(new URL('meta.json', dir), meta));
  await prunePages(new URL('holdings/', dir), holdingsManifest);
  await prunePages(new URL('history/', dir), historyManifest);
  const reason = providers.retained.length ? `retained: ${Array.from(new Set(providers.retained)).join(', ')}` : undefined;
  return { entry: entryFromMeta(ticker, meta), providers, reason, written, status: written ? 'updated' : 'unchanged' };
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export function buildCatalogIndex(brand: string, funds: CatalogFund[], holdings: number, history: number, generatedAt: string): JsonRecord {
  return {
    generatedAt,
    provider: 'SP Funds',
    source: {
      catalog: SPFUNDS_LINEUP_URL,
      catalogSource: `${SPFUNDS_LINEUP_URL} (Sharia-compliant ETF lineup)` ,
      sitemap: `${SPFUNDS_SITE}/wp-sitemap.xml`,
      site: `${SPFUNDS_SITE}/`,
      trust: TIDAL_TRUST.name,
      trustCik: TIDAL_TRUST.cik,
      nportTrust: `${TIDAL_TRUST.name} / ${SPFUNDS_TRUST.name}`,
      nportTrustCik: `${TIDAL_TRUST.cik} / ${SPFUNDS_TRUST.cik}`,
    },
    counts: { funds: funds.length, holdings, history },
    funds,
  };
}

export function catalogIndexEntry(outcome: FundOutcome): JsonRecord {
  return outcome.entry;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

export type RunSummary = {
  brand: string;
  generatedAt: string;
  funds: number;
  holdings: number;
  history: number;
  written: number;
  failures: string[];
  skipped: string[];
  /** Funds kept as published because a required source failed. */
  degraded: string[];
  newFunds: string[];
  deadlineHit: boolean;
};

/** The run stops taking new funds after this long (the workflow timeout is 30 minutes) and still writes the index. */
export const SOFT_DEADLINE_MS = 25 * 60 * 1000;

export async function runUpdater(
  config: UpdaterConfig,
  options: {
    apiRoot?: URL;
    fetcher?: Fetcher;
    now?: Date;
    catalogHtml?: string;
    transport?: Transport;
    summary?: (summary: RunSummary) => Promise<void> | void;
    deadlineMs?: number;
    clock?: () => number;
  } = {},
): Promise<RunSummary> {
  const apiRoot = options.apiRoot ?? API_ROOT;
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? new Date();
  const generatedAt = isoStamp(now);
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const deadlineMs = options.deadlineMs ?? SOFT_DEADLINE_MS;
  const gate = createRequestGate(config.concurrency, config.requestSleep * 1000);
  const transport = options.transport ?? createTransport(config, gate, fetcher);
  const edgar = config.edgarFallback ? createEdgarFallback(config, transport) : null;
  await mkdir(apiRoot, { recursive: true });

  outputPrintConfig('SP Funds', config as unknown as JsonRecord);

  // 1) Catalog tickers: the official "Our ETFs" lineup, unioned with everything
  //    already published so a bounded or filtered run never shrinks the feed.
  let catalogHtml: string | undefined = options.catalogHtml;
  if (catalogHtml === undefined && !config.skipSpFunds) {
    try {
      const response = await transport(SPFUNDS_LINEUP_URL, 'lineup homepage', { headers: browserHeaders() });
      catalogHtml = await response.text();
    } catch (error) {
      outputNote(`[ ${'catalog'.padEnd(9)} ] homepage unavailable (${errorMessage(error)}), using the known SP Funds tickers`);
      catalogHtml = '';
    }
  }
  const previousIndex = await readPreviousIndex(apiRoot);
  const previousRows = Array.from(previousIndex.values());
  // The live lineup (null when the homepage was not read or lists no fund): a catalog-only row it no longer lists is dropped.
  const live = liveLineup(catalogHtml ?? '');
  const catalog = new Map<string, CatalogFund>();
  for (const fund of buildCatalog(catalogHtml ?? '')) catalog.set(fund.ticker, fund);
  previousIndex.forEach((entry, ticker) => {
    if (!catalog.has(ticker) && (!live || entry['dataFile'])) catalog.set(ticker, catalogFromPrevious(ticker, entry));
  });
  if (!catalog.size) throw new Error('catalog: no SP Funds ETFs selected');
  // Q27: a TICKERS entry outside the live lineup and the published funds stops the run before any fund request (without a
  // live lineup the built-in SP Funds tickers count as known too)
  assertKnownTickers(config.tickers, live ? knownTickers(live, previousRows) : knownTickers(null, previousRows).concat(SPFUNDS_TICKERS), 'the SP Funds lineup or published feed');
  const universe = Array.from(catalog.values()).sort((a, b) => a.ticker.localeCompare(b.ticker));
  console.log(`[ catalog   ] ${universe.length} SP Funds ETFs (${catalogHtml ? 'spfunds.com lineup' : 'known SP Funds tickers'}${previousIndex.size ? ' + published index' : ''})`);
  // Closed funds leave the run here, before the MAX_FETCHES batch and any request: never fetched, guarded or reported failed.
  const filtered = withoutClosedFunds(universe.filter((fund) => !config.tickers.length || config.tickers.includes(fund.ticker)), (fund) => fund.ticker, CLOSED_FUNDS);
  const deferred = Boolean(
    config.aumRange || config.terRange || config.dividendYieldRange || config.secYieldRange
    || Object.keys(config.performanceRanges).length || Object.keys(config.totalReturnRanges).length,
  );
  outputPrintFilter(filtered.length, universe.length);
  if (deferred) console.log(`[ ${'filter'.padEnd(9)} ] range filters are evaluated per fund against freshly parsed facts`);

  // 2) Bounded batches resume from a cursor that is only valid for the same scope.
  const scope = stableContentKey({
    tickers: [...config.tickers].sort(), aum: config.aumRange ?? null, ter: config.terRange ?? null,
    dividend: config.dividendYieldRange ?? null, sec: config.secYieldRange ?? null,
    performance: config.performanceRanges, totalReturn: config.totalReturnRanges,
  });
  const cursor = config.maxFetches > 0 ? await readCursor(apiRoot, scope) : null;
  const batch = batchSelection(filtered, config.maxFetches, cursor);
  if (config.maxFetches > 0) console.log(`[ ${'cursor'.padEnd(9)} ] ${batch.length} selected for this batch; after ${cursor ?? 'start'}`);
  const queue = [...batch];

  // Filtered, bounded, skipped and failed funds keep their published row; a stale catalog-only row is dropped (Q27).
  const rows = new Map<string, JsonRecord>(withoutStalePlaceholders(previousRows, live).map((row) => [String(row['ticker']), row] as [string, JsonRecord]));
  for (const fund of universe) {
    if (!rows.has(fund.ticker)) rows.set(fund.ticker, placeholderEntry(fund.ticker, fund.fundPage));
  }

  const reporter = outputCreateReporter(batch.length);
  const summary: RunSummary = { brand: 'SP Funds', generatedAt, funds: batch.length, holdings: 0, history: 0, written: 0, failures: [], skipped: [], degraded: [], newFunds: [], deadlineHit: false };
  const outcomes: Array<{ ticker: string; status: string; reason?: string }> = [];
  // the funds that got a fresh row this run (not skipped by a filter, not kept as published), for the dividends block
  const refreshed: string[] = [];
  const workers = new Array(Math.max(1, Math.min(config.concurrency, queue.length))).fill(null).map(async () => {
    for (;;) {
      if (clock() - startedAt > deadlineMs && queue.length) {
        summary.deadlineHit = true;
        outputNote(`[ ${'deadline'.padEnd(9)} ] soft deadline reached, ${queue.length} fund(s) left for the next run`);
        queue.length = 0;
      }
      const fund = queue.shift();
      if (!fund) return;
      const before = await fundDigest(apiRoot, fund.ticker);
      const published = await outputReadFund(apiRoot, fund.ticker);
      try {
        const outcome = await updateFund(fund, config, apiRoot, transport, edgar, now);
        const changed = (await fundDigest(apiRoot, fund.ticker)) !== before;
        rows.set(fund.ticker, outcome.entry);
        if (outcome.failedSources?.length) summary.degraded.push(fund.ticker);
        if (outcome.status !== 'skipped' && !outcome.failedSources?.length && !outcome.reason?.startsWith('retained')) refreshed.push(fund.ticker);
        outcomes.push({ ticker: fund.ticker, status: outcome.status === 'updated' && !changed ? 'unchanged' : outcome.status, reason: outcome.reason });
        summary.written += changed ? 1 : 0;
        const lineStatus = outcome.status === 'updated' && !changed ? 'unchanged' : outcome.status;
        const changedGroups = lineStatus === 'updated' ? outputChanged(published, await outputReadFund(apiRoot, fund.ticker)) : '';
        reporter.result(fund.ticker, lineStatus, {
          changed: changedGroups,
          history: outcome.entry['history'],
          holdings: outcome.entry['holdings'],
          distributions: (outcome.entry['distributions'] as JsonRecord | undefined)?.['frequency'],
          netAssets: outcome.entry['aumValue'],
          yields: outcome.entry['metrics'],
        }, outcome.reason);
      } catch (error) {
        outputNote(`[ ${'error'.padEnd(9)} ] ${fund.ticker}: ${errorMessage(error)}`);
        outcomes.push({ ticker: fund.ticker, status: 'failed', reason: errorMessage(error) });
        summary.failures.push(fund.ticker);
        reporter.result(fund.ticker, 'failed', {}, errorMessage(error));
      }
    }
  });
  await Promise.all(workers);

  // 3) Publish the catalog: every fund keeps its row, processed funds get fresh facts.
  // the 52-week range and the swing metrics of every row from its published history pages (shared range-52w and swing blocks),
  // the dividend and the benchmark metrics, the price ranges of ranges.json and the candles of candles.json from one Yahoo daily chart per fund this run
  // updated (shared dividends, benchmark, price-ranges and candles blocks); the SPY and QQQ charts are read once per run before any fund chart
  const chartFetch = async (url: string, ticker: string) => (await transport(url, `[ dividend  ] ${ticker}`, { headers: yahooHeaders() })).text();
  const benchmarks = config.skipYahoo ? {} : await benchmarkLoad(chartFetch, (ticker, error) => outputNote(`[ bench     ] ${ticker}: ${errorMessage(error)}; published ${ticker} benchmark metrics kept`));
  const candleRows = candlesTap(chartFetch);
  const rangeRows = priceRangesTap(candleRows.fetchChart);
  const benchRows = benchmarkTap(rangeRows.fetchChart, benchmarks);
  const funds = await withBenchmark(apiRoot, await withDividends(apiRoot, await withSwing(apiRoot, await withRange52w(apiRoot, markClosedFunds(Array.from(rows.values()).sort((a, b) => String(a['ticker']).localeCompare(String(b['ticker']))), CLOSED_FUNDS))), {
    fetchChart: benchRows.fetchChart,
    tickers: config.skipYahoo ? [] : refreshed,
    previous: previousRows, concurrency: config.concurrency,
    onError: (ticker, error) => outputNote(`[ dividend  ] ${ticker}: ${errorMessage(error)}; published dividend metrics kept`),
  }), {
    rows: config.skipYahoo ? {} : benchRows.seen, previous: previousRows,
    onError: (ticker, error) => outputNote(`[ bench     ] ${ticker}: ${errorMessage(error)}; published benchmark metrics kept`),
  });
  const holdingsTotal = funds.reduce((sum, row) => sum + (numberOrNull(row['holdings']) ?? 0), 0);
  const historyTotal = funds.reduce((sum, row) => sum + (numberOrNull(row['history']) ?? 0), 0);
  const index = buildCatalogIndex('SP Funds', [], holdingsTotal, historyTotal, generatedAt);
  index['funds'] = funds;
  index['counts'] = { funds: funds.length, holdings: holdingsTotal, history: historyTotal };
  const indexWritten = await writeIfChanged(new URL('index.json', apiRoot), index);
  await writePriceRanges(apiRoot, funds, { rows: config.skipYahoo ? {} : rangeRows.seen, onError: (ticker, error) => outputNote(`[ ranges    ] ${ticker}: ${errorMessage(error)}; published price ranges kept`) });
  await writeCandles(apiRoot, funds, { rows: config.skipYahoo ? {} : candleRows.seen, onError: (ticker, error) => outputNote(`[ candles   ] ${ticker}: ${errorMessage(error)}; published candles kept`) });
  summary.holdings = holdingsTotal;
  summary.history = historyTotal;
  summary.written += indexWritten ? 1 : 0;
  await reportStaleNav(funds); // stale-nav block: a brand whose newest NAV date stands still is a warning in the run
  // Q28: a fund is announced on its first successful publish (a catalog-only row is not published), new catalog-only rows as pending
  const report = newFundsReport(previousRows, funds);
  const newFunds = newFundsLines(report);
  summary.newFunds = report.published;
  for (const line of newFunds) console.log(line);

  // 4) Progress: only a clean bounded batch advances the cursor, a full pass clears it.
  let progressWritten = false;
  if (!summary.failures.length && !summary.deadlineHit) {
    if (config.maxFetches > 0 && batch.length) progressWritten = await writeIfChanged(new URL(STATE_FILE, apiRoot), { scope, cursor: batch[batch.length - 1].ticker });
    else if (config.maxFetches === 0) progressWritten = await clearCursor(apiRoot);
  }

  const failures = summary.failures.length;
  const updated = outcomes.filter((outcome) => outcome.status === 'updated').length;
  const skipped = outcomes.filter((outcome) => outcome.status === 'skipped').length;
  summary.skipped = outcomes.filter((outcome) => outcome.status === 'skipped').map((outcome) => outcome.ticker);
  if (failures) console.log(`[ ${'failed'.padEnd(9)} ] ${summary.failures.join(', ')}`);
  console.log(reporter.summary(startedAt, clock()));
  console.log(outputCounts(funds.length, holdingsTotal, historyTotal));
  await outputWriteSummary([
    `### SP Funds data update`,
    ``,
    `- Funds processed: ${outcomes.length} (updated ${updated}, skipped ${skipped}, failed ${failures})`,
    `- Catalog: ${funds.length} funds, ${formatCount(holdingsTotal)} holdings rows, ${formatCount(historyTotal)} history rows`,
    `- Files written: ${formatCount(summary.written)}`,
    `- Ticker cursor: ${config.maxFetches > 0 ? (batch[batch.length - 1]?.ticker ?? '(none)') : '(full pass)'}`,
    failures ? `- Failures: ${summary.failures.join(', ')}` : `- Failures: none`,
    ...(summary.degraded.length ? [`- Kept as published (a source failed): ${summary.degraded.join(', ')}`] : []),
    ...(summary.deadlineHit ? [`- Soft deadline reached: remaining funds were left for the next run`] : []),
  ]);
  if (newFunds.length && process.env['GITHUB_STEP_SUMMARY']) await appendFile(process.env['GITHUB_STEP_SUMMARY'], `### NEW FUNDS\n\n${newFunds.join('\n')}\n`, 'utf8');
  if (options.summary) await options.summary(summary);
  return summary;
}

/** A previously published fund that the live catalog no longer advertises. */
export function catalogFromPrevious(ticker: string, entry: JsonRecord): CatalogFund {
  return {
    ticker,
    name: (entry['name'] as string | null) ?? null,
    category: (entry['category'] as string | null) ?? null,
    fundPage: (entry['fundPage'] as string | null) ?? fundPageUrl(ticker),
    inceptionDate: (entry['inceptionDate'] as string | null) ?? null,
    terValue: numberOrNull(entry['terValue']),
    netTerValue: numberOrNull(entry['terValue']),
    aumValue: numberOrNull(entry['aumValue']),
    officialReturns: emptyReturns(),
  };
}

/** Bounded-run progress marker; only valid for the same selection scope. */
export async function readCursor(apiRoot: URL, scope: string | null = null): Promise<string | null> {
  try {
    const payload = JSON.parse(await readFile(new URL(STATE_FILE, apiRoot), 'utf8')) as JsonRecord;
    if (scope !== null && payload['scope'] !== scope) return null;
    return sanitizeTicker(payload['cursor'] ?? '') || null;
  } catch {
    return null;
  }
}

export async function writeCursor(apiRoot: URL, cursor: string | null, scope: string | null = null): Promise<void> {
  await writeIfChanged(new URL(STATE_FILE, apiRoot), { scope, cursor: cursor ?? null });
}

/** A full pass republishes every fund, so the cursor file is removed. */
export async function clearCursor(apiRoot: URL): Promise<boolean> {
  const file = new URL(STATE_FILE, apiRoot);
  try {
    await readFile(file);
  } catch {
    return false;
  }
  await rm(file, { force: true });
  return true;
}

export async function main(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE.trim());
    return 0;
  }
  if (argv.length) throw new Error(`unsupported argument(s): ${argv.join(' ')}. Use --help for usage.`);
  const controls = await runtimeControls(env);
  installSystemCa(parseSystemCaMode(controls));
  globalThis.fetch = guardSecContact(globalThis.fetch); // etf-std sec-contact block: no SEC request without the SEC_UA contact
  if (controls['VERBOSE'] !== undefined && env === process.env) process.env['VERBOSE'] = controls['VERBOSE'];
  const summary = await runUpdater(readConfig(controls));
  // Non-zero when a fund threw, or when every processed fund had to be kept because its sources failed.
  const everyFundDegraded = summary.funds > 0 && summary.degraded.length >= summary.funds;
  return summary.failures.length || everyFundDegraded ? 1 : 0;
}

if (require.main === module) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`[ ${'error'.padEnd(9)} ] ${errorMessage(error)}`);
      process.exitCode = 1;
    });
}

// <holdings-guard> shared block of .claude/tools/etfs/etf-std/holdings-guard.block.ts, applied by apply-holdings-guard.ts: never edit it in one repo
/**
 * Sanity check of a fund's new holdings before they replace the published ones. Returns why they must be rejected
 * (the caller then keeps the fund's previous state and reports it as failed), or null when they may be written.
 * An empty sheet passes only when nothing was published before. Otherwise a Name and a weight column (Weight,
 * Weight (%) or Market Weight) are required, >= 80% of the rows carry a numeric weight, the weights add up to
 * 50..150 and the sheet keeps >= 50% of the previously published rows. `relax` switches off the checks a fund
 * legitimately fails: 'numeric' and 'sum' (geared, inverse, futures, look-through, top-N lists) and 'count'. No relax lets
 * a sheet without a single numeric weight replace a published sheet that had numeric weights (`previousWeights`: how many
 * rows of the published sheet carry a numeric weight, see holdingsWeightCount, which counts them only when they are at least
 * half of its rows; open-items etfs Q24, review B6).
 * Rows are arrays in header order or objects keyed by the header text. A fund in the brand's CLOSED_FUNDS never reaches the guard.
 */
export function holdingsGuard(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>, previousRows: number | null | undefined, relax: ReadonlyArray<string> = [], previousWeights: number | null = null): string | null {
  const previous = Number(previousRows) > 0 ? Number(previousRows) : 0;
  if (!rows.length) return previous ? `no holdings rows (${previous} published)` : null;
  const names = headers.map((header) => String(header).trim().toLowerCase());
  const nameAt = names.indexOf('name');
  let weightAt = names.indexOf('weight');
  if (weightAt < 0) weightAt = names.indexOf('weight (%)');
  if (weightAt < 0) weightAt = names.indexOf('market weight');
  if (nameAt < 0 || weightAt < 0) return `no ${nameAt < 0 ? 'Name' : 'weight'} column (headers: ${headers.join(', ') || 'none'})`;
  const weights = holdingsGuardWeights(headers, rows, weightAt);
  const numeric = weights.count;
  const sum = weights.sum;
  if (numeric === 0 && Number(previousWeights) > 0) return `no row has a numeric weight, the published sheet had ${Number(previousWeights)}`;
  if (relax.indexOf('numeric') < 0 && numeric < rows.length * 0.8) return `only ${numeric} of ${rows.length} rows have a numeric weight`;
  if (relax.indexOf('sum') < 0 && (sum < 50 || sum > 150)) return `weights add up to ${sum.toFixed(2)}, outside 50..150`;
  if (relax.indexOf('count') < 0 && previous && rows.length < previous * 0.5) return `${rows.length} rows, less than half of the ${previous} published`;
  return null;
}

/**
 * How many rows carry a numeric weight (Weight, Weight (%) or Market Weight column): pass it for the published sheet as
 * holdingsGuard's previousWeights. 0 without such a column and when fewer than half of the rows carry one: a stray weight in a
 * sheet that has none by design (ProShares IQMM, a money market fund: 1 of 13 rows, failed every run from 2026-10-28; review
 * B6) is no weighted sheet the next one must match.
 */
export function holdingsWeightCount(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>): number {
  const names = headers.map((header) => String(header).trim().toLowerCase());
  let weightAt = names.indexOf('weight');
  if (weightAt < 0) weightAt = names.indexOf('weight (%)');
  if (weightAt < 0) weightAt = names.indexOf('market weight');
  const count = weightAt < 0 ? 0 : holdingsGuardWeights(headers, rows, weightAt).count;
  return count * 2 >= rows.length ? count : 0;
}

/** Count and sum of the numeric weights in column weightAt; rows are arrays in header order or objects keyed by the header text. */
function holdingsGuardWeights(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>, weightAt: number): { count: number; sum: number } {
  let count = 0;
  let sum = 0;
  for (let i = 0; i < rows.length; i++) {
    const row: any = rows[i];
    const weight = holdingsGuardNumber(Array.isArray(row) ? row[weightAt] : row && typeof row === 'object' ? row[headers[weightAt]] : undefined);
    if (weight !== null) {
      count++;
      sum += weight;
    }
  }
  return { count, sum };
}

/** A weight cell as a number: %, $, commas and spaces are ignored, (x) is negative; null when it is no plain number (a zero-width character inside counts as broken). */
function holdingsGuardNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = String(value === null || value === undefined ? '' : value).replace(/[ \t ,%$]/g, '').replace(/−/g, '-');
  const negative = /^\(.*\)$/.test(text);
  if (negative) text = text.slice(1, -1);
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) return null;
  return negative ? -Number(text) : Number(text);
}

/** A fund its issuer closed (liquidated, delisted or merged away), confirmed from an official source: an SEC filing or the issuer's notice. */
export type ClosedFund = { ticker: string; closed: string; source: string };

/**
 * The brand's CLOSED_FUNDS entry for a ticker, or null. A closed fund is never fetched, never guarded and never reported failed: it keeps
 * its last published data and its index row carries `status: 'closed'`, `closedDate` and `closedSource`. A malformed entry throws, so a
 * typo (no ISO date, no https source) never ships.
 */
export function closedFund(list: ReadonlyArray<ClosedFund>, ticker: unknown): ClosedFund | null {
  const wanted = String(ticker === null || ticker === undefined ? '' : ticker).trim().toUpperCase();
  let found: ClosedFund | null = null;
  for (let i = 0; i < list.length; i++) {
    const fund = list[i];
    if (!/^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(fund.ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(fund.closed) || !/^https:\/\/\S+$/.test(fund.source)) throw new Error(`CLOSED_FUNDS: ${fund.ticker} needs an upper-case ticker, an ISO closing date and an https source`);
    if (fund.ticker === wanted) found = fund;
  }
  return found;
}

/** The index rows with every closed fund marked (`status: 'closed'`, `closedDate`, `closedSource`); other rows are returned as they are. */
export function markClosedFunds<T extends object>(rows: ReadonlyArray<T>, list: ReadonlyArray<ClosedFund>): T[] {
  return rows.map((row) => {
    const fund = closedFund(list, (row as { ticker?: unknown }).ticker);
    return fund ? ({ ...row, status: 'closed', closedDate: fund.closed, closedSource: fund.source } as T) : row;
  });
}

/** A run's queue without the closed funds, which are named once in the log: they are neither fetched nor counted as failed. */
export function withoutClosedFunds<T>(queue: ReadonlyArray<T>, tickerOf: (item: T) => string, list: ReadonlyArray<ClosedFund>): T[] {
  const closed: string[] = [];
  const open: T[] = [];
  for (let i = 0; i < queue.length; i++) {
    if (closedFund(list, tickerOf(queue[i]))) closed.push(tickerOf(queue[i]));
    else open.push(queue[i]);
  }
  if (closed.length) console.log(`[ closed    ] ${closed.join(', ')}: closed by the issuer, published data kept`);
  return open;
}
// </holdings-guard>

// <nport-reader> shared block of .claude/tools/etfs/etf-std/nport-reader.block.ts, applied by apply-block.ts: never edit it in one repo
/**
 * SEC EDGAR Form N-PORT-P holdings reader (open-items etfs ETF-H2), one copy for every brand. Pure functions plus one reader
 * that takes the brand's own `getText(url, label)` (its SEC User-Agent, timeout, retries and pacing). Rules it enforces:
 * - identifiers come from the position itself: `<cusip>` text (or a `value` attribute), `<isin value>`, `<ticker value>`,
 *   `<other value>`; a derivative's reference instrument (inside `<derivativeInfo>`) never lends its identifiers to the position
 * - CUSIP `000000000` and `N/A` are missing; a missing weight or value is null (an empty cell), never 0
 * - a ticker only for a common-stock row (assetCat EC, not a CVR, right, warrant or escrow line) traded in USD with a U.S.
 *   ISIN or none, or with a foreign ISIN when the Nasdaq Trader directories list that ticker for the same company (a U.S.
 *   listing such as Linde, NXP, IMAX); renamed issuers through `nportRenamedIssuers`; an abbreviated or reordered name the
 *   exact key misses through a looser key that must name one company (`nportLooseKey`, Q35: `Lowe's Cos` = `LOWES COMPANIES`,
 *   `SCHWAB CHARLES CORP`); never one ticker on two different securities (`nportTickers`)
 * - identity: the filing must name the fund's own series id, or, with no series id known, the fund's name (`nportIdentity`)
 * - freshness: the report period must be strictly newer than the published holdings (`nportIsFresh`)
 * - filings come newest report period first from the registrant's own archive folder, never from the filer agent's CIK
 *   (the accession number prefix)
 */
export type NportPosition = {
  name: string;
  title: string;
  lei: string;
  cusip: string;
  isin: string;
  ticker: string;
  other: string;
  otherDesc: string;
  balance: number | null;
  units: string;
  currency: string;
  /** valUSD, null when the filing has none */
  value: number | null;
  /** pctVal: percent of net assets (0.5 = 0.5%), null when the filing has none */
  weight: number | null;
  payoff: string;
  assetCat: string;
  issuerCat: string;
  country: string;
  /** derivCat of the position's derivativeInfo (FUT, FWD, SWP, OPT, ...), empty for a security */
  derivative: string;
  /** debtSec annualizedRt and maturityDt (ISO), null and '' for a non-debt row */
  coupon: number | null;
  maturity: string;
};

export type NportFiling = {
  seriesId: string;
  seriesName: string;
  regName: string;
  regCik: string;
  /** report period end (genInfo repPdDate) as ISO, '' when missing */
  repPdDate: string;
  netAssets: number | null;
  totalAssets: number | null;
  positions: NportPosition[];
};

export type NportCandidate = { accession: string; filed: string; period: string; cik: string };
export type NportSeriesRef = { cik: string; seriesId: string; classId: string };

/** XML text: entities decoded, tags dropped, whitespace collapsed. */
function nportText(raw: string): string {
  return String(raw)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m: string, dec: string) => String.fromCharCode(Number(dec)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[\s ]+/g, ' ')
    .trim();
}

/** Text of the first `<tag>` (any namespace prefix) in `xml`, '' when absent. */
function nportTag(xml: string, tag: string): string {
  const match = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`, 'i').exec(xml);
  return match ? nportText(match[1]) : '';
}

/** The `attribute` of the first `<tag ...>` (any namespace prefix) in `xml`, '' when absent. */
function nportAttr(xml: string, tag: string, attribute: string): string {
  const match = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}\\s[^>]*?\\b${attribute}\\s*=\\s*"([^"]*)"`, 'i').exec(xml);
  return match ? nportText(match[1]) : '';
}

/** A plain decimal or exponent number, null for an empty, N/A or broken cell. */
function nportNumber(raw: string): number | null {
  const text = String(raw).replace(/[\s,]/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** An identifier code, '' for N/A, NONE and all zeros (CUSIP 000000000 means "no CUSIP"). */
function nportCode(raw: string): string {
  const text = String(raw).trim().toUpperCase();
  return !text || /^(N\/?A|NONE|-+|0+)$/.test(text) ? '' : text;
}

/** ISO date of an N-PORT date (YYYY-MM-DD, possibly with a time), '' otherwise. */
function nportIso(raw: unknown): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw === null || raw === undefined ? '' : raw).trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

/** One N-PORT-P primary_doc.xml (or the full submission .txt that embeds it) as series facts and positions. */
export function parseNportFiling(xml: string): NportFiling {
  const text = String(xml === null || xml === undefined ? '' : xml);
  const genInfo = /<(?:[A-Za-z0-9_.-]+:)?genInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?genInfo>/i.exec(text);
  const fundInfo = /<(?:[A-Za-z0-9_.-]+:)?fundInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?fundInfo>/i.exec(text);
  const gen = genInfo ? genInfo[1] : '';
  const fund = fundInfo ? fundInfo[1].replace(/<(?:[A-Za-z0-9_.-]+:)?returnInfo\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?returnInfo>/gi, ' ') : '';
  const positions: NportPosition[] = [];
  const blocks = /<(?:[A-Za-z0-9_.-]+:)?invstOrSec\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?invstOrSec>/gi;
  let block: RegExpExecArray | null;
  while ((block = blocks.exec(text)) !== null) {
    const raw = block[1];
    const derivativeInfo = /<(?:[A-Za-z0-9_.-]+:)?derivativeInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?derivativeInfo>/i.exec(raw);
    // The reference instrument of a derivative (SPY for a SPY option, a bond for a CDS) is another security: drop it first.
    const own = raw.replace(/<(?:[A-Za-z0-9_.-]+:)?derivativeInfo\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?derivativeInfo>/gi, ' ');
    const identifiers = /<(?:[A-Za-z0-9_.-]+:)?identifiers\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?identifiers>/i.exec(own);
    const ids = identifiers ? identifiers[1] : '';
    const debt = /<(?:[A-Za-z0-9_.-]+:)?debtSec\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?debtSec>/i.exec(own);
    const name = nportTag(own, 'name');
    positions.push({
      name: name && !/^N\/?A$/i.test(name) ? name : nportTag(own, 'title'),
      title: nportTag(own, 'title'),
      lei: nportCode(nportTag(own, 'lei')),
      cusip: nportCode(nportTag(own, 'cusip') || nportAttr(ids, 'cusip', 'value')),
      isin: nportCode(nportAttr(ids, 'isin', 'value')),
      ticker: nportCode(nportAttr(ids, 'ticker', 'value')),
      other: nportCode(nportAttr(ids, 'other', 'value')),
      otherDesc: nportAttr(ids, 'other', 'otherDesc'),
      balance: nportNumber(nportTag(own, 'balance')),
      units: nportTag(own, 'units'),
      currency: (nportTag(own, 'curCd') || nportAttr(own, 'currencyConditional', 'curCd')).toUpperCase(),
      value: nportNumber(nportTag(own, 'valUSD')),
      weight: nportNumber(nportTag(own, 'pctVal')),
      payoff: nportTag(own, 'payoffProfile'),
      assetCat: (nportTag(own, 'assetCat') || nportAttr(own, 'assetConditional', 'assetCat')).toUpperCase(),
      issuerCat: (nportTag(own, 'issuerCat') || nportAttr(own, 'issuerConditional', 'issuerCat')).toUpperCase(),
      country: nportTag(own, 'invCountry').toUpperCase(),
      derivative: derivativeInfo ? (/\bderivCat\s*=\s*"([^"]*)"/i.exec(derivativeInfo[1]) || ['', 'OTHER'])[1].toUpperCase() : '',
      coupon: debt ? nportNumber(nportTag(debt[1], 'annualizedRt')) : null,
      maturity: debt ? nportIso(nportTag(debt[1], 'maturityDt')) : '',
    });
  }
  return {
    seriesId: nportTag(gen, 'seriesId').toUpperCase(),
    seriesName: nportTag(gen, 'seriesName'),
    regName: nportTag(gen, 'regName'),
    regCik: nportTag(gen, 'regCik').replace(/\D/g, ''),
    repPdDate: nportIso(nportTag(gen, 'repPdDate')),
    netAssets: nportNumber(nportTag(fund, 'netAssets')),
    totalAssets: nportNumber(nportTag(fund, 'totAssets')),
    positions,
  };
}

/**
 * A number as sheet text: '' for null, no exponent, at most `digits` decimals (trailing zeros dropped), and no binary float
 * artifact: `115797518.01` stays `115797518.01`, not the `115797518.01000001` of `toFixed(8)`.
 */
export function nportCell(value: number | null, digits = 8): string {
  if (value === null || !Number.isFinite(value)) return '';
  const fixed = value.toFixed(digits);
  // the shortest text of the rounded number; toFixed only where that text would be an exponent (very small or large numbers)
  const shortest = String(Number(fixed));
  if (!/e/i.test(shortest)) return shortest;
  return fixed.indexOf('.') < 0 ? fixed : fixed.replace(/0+$/, '').replace(/\.$/, '');
}

/** The position's own identifier for a sheet: CUSIP, else ISIN, else the "other" code (a Bloomberg or internal id), else ''. */
export function nportIdentifier(position: NportPosition): string {
  return position.cusip || position.isin || position.other;
}

/**
 * A company name as a lookup key: upper case, punctuation and legal suffixes dropped, `CLASS A` -> `CL A`. Initials are one
 * word whether written with dots, spaces or a slash (`N.V.` = `N V` = `NV`, `C.H. ROBINSON` = `C H ROBINSON`, `A/S` = `A S`,
 * `S.A.B. de C.V.` = `SAB DE CV`), `PUBLIC LIMITED COMPANY` is `plc`, and a leading `US` stays (`U.S. BANCORP` is not
 * `BANCORP, INC.`), so both spellings of one issuer give one key.
 */
export function nportNameKey(value: unknown): string {
  // EDGAR adds a state or qualifier suffix to company titles ("COSTCO WHOLESALE CORP /NEW", "BANK OF AMERICA CORP /DE/",
  // "US BANCORP \DE\", "ACUITY INC. (DE)"): drop a trailing one
  const raw = String(value === null || value === undefined ? '' : value).replace(/(?:\s*(?:[\/\\]\s*[A-Za-z]{2,3}\s*[\/\\]?|\(\s*[A-Za-z]{2,3}\s*\)))+\s*$/, '');
  let text = nportText(raw).toUpperCase().replace(/['’]/g, '').replace(/&/g, ' AND ').replace(/[^A-Z0-9]+/g, ' ').trim();
  text = text.replace(/\bCLASS\s+([A-Z])\b/g, 'CL $1').replace(/\bCL\s+([A-Z])\b/g, 'CL $1');
  // a run of single letters is one word, never the class letter after CL
  const words: string[] = [];
  let joining = false;
  text.split(' ').forEach((word) => {
    const letter = /^[A-Z]$/.test(word);
    if (letter && joining) words[words.length - 1] += word;
    else words.push(word);
    joining = letter && (joining || words[words.length - 2] !== 'CL');
  });
  text = words.join(' ').replace(/\bPUBLIC (?:(?:LIMITED|LTD)(?: (?:COMP[A-Z]*|CO))?|(?:COMPANY|CO) (?:LIMITED|LTD))\b/g, 'PLC').replace(/\b(?:S DE RL )?DE CV\b/g, ' ');
  const share = /\bCL [A-Z]\b/.exec(text);
  text = text.replace(/\b(THE|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|PLC|SA|SAB|NV|AG|SE|SPA|AS|ASA|ORDINARY|COMMON|STOCK|SHS|SHARES|ADR|DEPOSITARY|RECEIPT|USD|US|REG|REGISTERED)\b/g, (word: string, _name: string, at: number) => (word === 'US' && at === 0 ? word : ' ')).replace(/\s+/g, ' ').trim();
  if (share && !/\bCL [A-Z]\b/.test(text)) text = `${text} ${share[0]}`;
  return text;
}

/**
 * Abbreviated words of issuer names (open-items etfs Q35) -> one spelling, each seen in N-PORT-P filings of the brands against
 * the SEC company_tickers.json title of the same CUSIP issuer (2026-10-26): `LOWES COS` / `LOWES COMPANIES`, `AMERIPRISE FINL`,
 * `VICI PPTYS`, `TAIWAN SEMICONDUCTOR MFG`, `ZIONS BANCORP NA` / `ZIONS BANCORPORATION NATIONAL ASSOCIATION`. '' drops the word.
 */
function nportLooseWords(): Record<string, string> {
  return {
    COS: '', COMPANIES: '', AND: '', OF: '', NA: '', NATIONAL_ASSOCIATION: '', INCORPORATION: '', REIT: '',
    BANCORPORATION: 'BANCORP', FINL: 'FINANCIAL', PPTYS: 'PROPERTIES', PPTY: 'PROPERTY', MFG: 'MANUFACTURING', GRP: 'GROUP',
    HLDGS: 'HOLDINGS', HLDG: 'HOLDING', INTL: 'INTERNATIONAL', SVCS: 'SERVICES', TECH: 'TECHNOLOGIES', TECHNOLOGY: 'TECHNOLOGIES',
    SYS: 'SYSTEMS', NATL: 'NATIONAL', RES: 'RESOURCES', RLTY: 'REALTY', INDS: 'INDUSTRIES', INS: 'INSURANCE', BROS: 'BROTHERS', SVGS: 'SAVINGS',
  };
}

/**
 * The second, looser company key (open-items etfs Q35), used only for a row the exact key (`nportNameKey`) left without a
 * ticker: a Bloomberg location or article after a slash dropped (`Charles Schwab Corp/The`, `Energy Fuels Inc/canada`; never a
 * one-word start like `RE/MAX`), abbreviations read as one word (`nportLooseWords`), the share class dropped (the caller picks
 * the class) and the words sorted, so EDGAR's reordered titles meet the usual order: `SCHWAB CHARLES CORP` = `Charles Schwab
 * Corp`, `HORTON D R INC` = `DR Horton Inc`, `PRICE T ROWE GROUP INC` = `T Rowe Price Group Inc`. Several companies can share a
 * loose key: `parseSecCompanyNames` and `parseUsListings` keep such a key empty, so it never gives a ticker.
 */
export function nportLooseKey(value: unknown): string {
  let raw = String(value === null || value === undefined ? '' : value).trim();
  const slash = /^(.*\s\S*[A-Za-z]{2}[.,]?)\s*\/\s*([A-Za-z][A-Za-z .,']*)$/.exec(raw);
  if (slash) raw = slash[1];
  // a trailing EDGAR or Bloomberg qualifier after the legal form: `CHEVRON CORP NEW`, `US BANCORP DEL`, `PROGRESSIVE CORP OHIO`
  raw = raw.replace(/\b(CORP(?:ORATION)?|INC(?:ORPORATED)?|CO(?:MPANY)?|LTD|BANCORP|GROUP|GRP|TRUST|HOLDINGS?)\.?,?\s+(?:NEW|DEL|REINCORPORATION|OHIO|AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\.?$/i, '$1');
  const words = nportLooseWords();
  const key = nportNameKey(raw).replace(/ CL [A-Z]$/, '').replace(/\bNATIONAL ASSOCIATION\b/g, 'NATIONAL_ASSOCIATION');
  return key.split(' ').map((word) => (Object.prototype.hasOwnProperty.call(words, word) ? words[word] : word)).filter(Boolean).sort().join(' ');
}

/**
 * SEC company_tickers.json -> name key -> ticker (the first, largest company wins a shared key; the class-less key is added too).
 * Each loose key (`nportLooseKey`) is added as `\u0001<loose key>` -> the company's tickers, space-separated in the table's
 * order, or '' when two companies (CIKs) share it; `nportTickers` reads them for rows the exact key misses.
 */
export function parseSecCompanyNames(payload: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const loose = new Map<string, { cik: string; tickers: string[] } | null>();
  const rows = payload && typeof payload === 'object' ? Object.keys(payload as object).map((key) => (payload as Record<string, unknown>)[key]) : [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as { ticker?: unknown; title?: unknown; cik_str?: unknown } | null;
    if (!row || typeof row !== 'object') continue;
    const ticker = String(row.ticker === null || row.ticker === undefined ? '' : row.ticker).trim().toUpperCase();
    const key = nportNameKey(row.title);
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker) || !key) continue;
    if (!names.has(key)) names.set(key, ticker);
    const core = key.replace(/ CL [A-Z]$/, '');
    if (core && !names.has(core)) names.set(core, ticker);
    const looseKey = nportLooseKey(row.title);
    const cik = String(row.cik_str === null || row.cik_str === undefined ? '' : row.cik_str).replace(/\D/g, '');
    if (!looseKey || !Number(cik)) continue;
    const seen = loose.get(looseKey);
    if (seen === undefined) loose.set(looseKey, { cik: String(Number(cik)), tickers: [ticker] });
    else if (seen && seen.cik === String(Number(cik))) { if (seen.tickers.indexOf(ticker) < 0) seen.tickers.push(ticker); }
    else loose.set(looseKey, null);
  }
  loose.forEach((seen, looseKey) => names.set(`\u0001${looseKey}`, seen ? seen.tickers.join(' ') : ''));
  return names;
}

/** SEC company_tickers_mf.json -> fund ticker -> registrant CIK (10 digits), series id, class id. */
export function parseSecFundTickers(payload: unknown): Map<string, NportSeriesRef> {
  const map = new Map<string, NportSeriesRef>();
  const record = (payload && typeof payload === 'object' ? payload : {}) as { fields?: unknown; data?: unknown };
  const fields = Array.isArray(record.fields) ? record.fields.map(String) : [];
  const rows = Array.isArray(record.data) ? record.data : [];
  const at = (row: unknown[], field: string): string => (fields.indexOf(field) < 0 ? '' : String(row[fields.indexOf(field)] === null || row[fields.indexOf(field)] === undefined ? '' : row[fields.indexOf(field)]).trim());
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const ticker = at(row, 'symbol').toUpperCase();
    const cik = at(row, 'cik').replace(/\D/g, '');
    const seriesId = at(row, 'seriesId').toUpperCase();
    if (!ticker || !Number(cik) || !/^S\d{9}$/.test(seriesId) || map.has(ticker)) continue;
    map.set(ticker, { cik: `0000000000${Number(cik)}`.slice(-10), seriesId, classId: at(row, 'classId').toUpperCase() });
  }
  return map;
}

/**
 * Is the row a contingent value right, a right, a warrant or an escrow line filed as equity? A placeholder CUSIP or ISIN
 * (`436CVR021`, `US009CVR0445`, `549ESC028`, `866CNT017`) says so; so does the name or title (`NOVO NORDISK A/S - CVR`,
 * `XYZ INC RIGHTS`, `... WARRANT FEB 2026`, `Luby's Inc Escrow`), except on a CUSIP with the common-stock issue number 10
 * (Schwab titles Enovix common stock 293594107 "Enovix Corp Warrants"). `CVR` as the first word is a company (CVR Energy).
 */
function nportIsRight(position: NportPosition): boolean {
  if (/^[0-9A-Z]{3}(?:CVR|ESC|CNT)/.test(position.cusip) || /^US[0-9A-Z]{3}(?:CVR|ESC|CNT)/.test(position.isin)) return true;
  if (/^[0-9A-Z]{6}10[0-9]$/.test(position.cusip)) return false;
  return [position.name, position.title].some((text) => /\S\s*\bCVRS?\b|\bCONTINGENT\b|\bRIGHTS?\b|\bRTS\b|\bWARRANTS?\b|\bWTS\b|\bESCROW\b/i.test(text));
}

/**
 * Renamed issuers (open-items etfs Q33): N-PORT filers keep an issuer's old name for months while SEC's company_tickers.json
 * titles only the new one, so the name match misses (JPMorgan JEPI's Exxon). Old name key (`nportNameKey`) -> [ticker, CUSIP
 * issuer number (the first six characters)]. Used only when the SEC table has no such key, the row's CUSIP (or U.S. ISIN) has
 * that issuer number and the SEC table still lists the ticker. Each entry was confirmed on 2026-10-26: an EC row without a
 * ticker in the N-PORT-P filings of large U.S. equity funds (VTI, SCHB, ITOT, JEPI, IWB, VB, SCHA, FNDX, FNDA, ...) whose name
 * is a former EDGAR name of the CIK that has the ticker today (data.sec.gov submissions `formerNames`, the date the old name
 * ended), the ticker the CIK's only common stock in the Nasdaq Trader directories. Add an entry only with the same evidence.
 * A function, not a const: blocks sit at the end of update-data.ts, below the top-level run, so only declarations are hoisted.
 */
export function nportRenamedIssuers(): Array<[string, string, string]> {
  return [
    ['AADI BIOSCIENCE', 'WHWK', '00032Q'], // CIK 1422142 Whitehawk Therapeutics, Inc., former EDGAR name until 2025-03-18
    ['ABACUS LIFE', 'ABX', '00258Y'], // CIK 1814287 Abacus Global Management, Inc., former EDGAR name until 2025-02-04
    ['ACUITY BRANDS', 'AYI', '00508Y'], // CIK 1144215 ACUITY INC. (DE), former EDGAR name until 2025-04-17
    ['AEROVATE THERAPEUTICS', 'JBIO', '008064'], // CIK 1798749 Jade Biosciences, Inc., former EDGAR name until 2025-04-30
    ['AILERON THERAPEUTICS', 'RNTX', '00887A'], // CIK 1420565 Rein Therapeutics, Inc., former EDGAR name until 2024-12-09
    ['ALLOVIR', 'KLRS', '482929'], // CIK 1754068 Kalaris Therapeutics, Inc., former EDGAR name until 2025-03-12
    ['AMC NETWORKS', 'AMCX', '00164V'], // CIK 1514991 AMC Global Media Inc., former EDGAR name until 2026-04-03
    ['AMMO', 'POWW', '00175J'], // CIK 1015383 Outdoor Holding Co, former EDGAR name until 2025-04-24
    ['ARDENT HEALTH PARTNERS', 'ARDT', '03980N'], // CIK 1756655 Ardent Health, Inc., former EDGAR name until 2025-05-23
    ['ARENA GROUP HOLDINGS', 'PAAI', '040044'], // CIK 894871 Paradium.AI, Inc., former EDGAR name until 2026-08-13
    ['ATEGRITY SPECIALTY HOLDINGS LLC', 'ASIC', '04681Y'], // CIK 2040491 Ategrity Specialty Insurance Co Holdings, former EDGAR name until 2025-06-11
    ['BAKKT HOLDINGS', 'BKKT', '05759B'], // CIK 1820302 Bakkt, Inc., former EDGAR name until 2026-01-20
    ['BED BATH AND BEYOND', 'NXH', '690370'], // CIK 1130713 NEIGHBORHOOD INTELLIGENCE, INC., former EDGAR name until 2026-08-14
    ['BLACKROCK FUNDING', 'BLK', '09290D'], // CIK 2012383 BlackRock, Inc., former EDGAR name until 2024-10-01
    ['BRIGHTSPHERE INVESTMENT GROUP', 'AAMI', '10948W'], // CIK 1748824 Acadian Asset Management Inc., former EDGAR name until 2024-11-14
    ['CARA THERAPEUTICS', 'TVRD', '140755'], // CIK 1346830 Tvardi Therapeutics, Inc., former EDGAR name until 2025-04-11
    ['CEA INDUSTRIES', 'BNC', '86887P'], // CIK 1482541 BNB Standard Corp, former EDGAR name until 2026-09-21
    ['CHROMADEX', 'NAGE', '171077'], // CIK 1386570 Niagen Bioscience, Inc., former EDGAR name until 2025-03-10
    ['CLEANCORE SOLUTIONS', 'ZONE', '184492'], // CIK 1956741 Zone Frontier Inc., former EDGAR name until 2026-08-20
    ['CORPORATE OFFICE PROPERTIES TRUST', 'CDP', '22002T'], // CIK 860546 COPT DEFENSE PROPERTIES, former EDGAR name until 2023-09-14
    ['CULLINAN ONCOLOGY', 'CGEM', '230031'], // CIK 1789972 Cullinan Therapeutics, Inc., former EDGAR name until 2024-04-02
    ['DIME COMMUNITY BANCSHARES', 'DCOM', '25432X'], // CIK 846617 Dime Commercial Bancshares, Inc. /NY/, former EDGAR name until 2026-05-27
    ['DOMO', 'HUCK', '257554'], // CIK 1505952 Huckleberry.ai, Inc., former EDGAR name until 2026-09-03
    ['EASTSIDE DISTILLING', 'BLNE', '277802'], // CIK 1534708 Beeline Holdings, Inc., former EDGAR name until 2025-03-11
    ['EQUITY RESIDENTIAL', 'VMRK', '29476L'], // CIK 906107 VIVMARK RESIDENTIAL, former EDGAR name until 2026-08-12
    ['EXP WORLD HOLDINGS', 'AGNT', '30212W'], // CIK 1495932 AGNT, Inc., former EDGAR name until 2026-06-01
    ['EXXON MOBIL', 'XOM', '30231G'], // holding company reorganization: XOM is CIK 2115436 ExxonMobil Holdings Corp since 2026, the old Exxon Mobil Corp is CIK 34088
    ['EYEPOINT PHARMACEUTICALS', 'EYPT', '30233G'], // CIK 1314102 EyePoint, Inc., former EDGAR name until 2025-12-08
    ['EZFILL HOLDINGS', 'NXXT', '652941'], // CIK 1817004 NEXTNRG, INC., former EDGAR name until 2025-02-14
    ['FORTUNE BRANDS HOME AND SECURITY', 'FBIN', '34964C'], // CIK 1519751 Fortune Brands Innovations, Inc., former EDGAR name until 2022-12-14
    ['FRANKLIN RESOURCES', 'BEN', '354613'], // CIK 38777 FRANKLIN TEMPLETON INC, former EDGAR name until 2026-08-14
    ['FREYR BATTERY', 'TE', '35834F'], // CIK 1992243 T1 Energy Inc., former EDGAR name until 2025-02-14
    ['GALLAGHER ARTHUR J AND', 'AJG', '363576'], // CIK 354190 Arthur J. Gallagher & Co., former EDGAR name until 2019-08-14
    ['GRAINGER WW', 'GWW', '384802'], // CIK 277135 W.W. GRAINGER, INC., former EDGAR name until 2019-10-15
    ['GRAY TELEVISION', 'GTN', '389375'], // CIK 43196 GRAY MEDIA, INC, former EDGAR name until 2025-02-24
    ['GREAT AJAX', 'RPT', '38983D'], // CIK 1614806 Rithm Property Trust Inc., former EDGAR name until 2024-11-13
    ['GREENIDGE GENERATION HOLDINGS', 'VIP', '39531G'], // CIK 1844971 Vulcan Infrastructure & Power Inc., former EDGAR name until 2026-07-09
    ['HANNON ARMSTRONG SUSTAINABLE INFRASTRUCTURE CAPITAL', 'HASI', '41068X'], // CIK 1561894 HA Sustainable Infrastructure Capital, Inc., former EDGAR name until 2024-07-02
    ['HARTFORD FINANCIAL SERVICES GROUP', 'HIG', '416515'], // CIK 874766 HARTFORD INSURANCE GROUP, INC., former EDGAR name until 2025-01-30
    ['HELIX ENERGY SOLUTIONS GROUP', 'HOS', '42330P'], // CIK 866829 HORNBECK OFFSHORE SERVICES, INC., former EDGAR name until 2026-08-31
    ['HYSTER YALE MATERIALS HANDLING', 'HY', '449172'], // CIK 1173514 HYSTER-YALE, INC., former EDGAR name until 2024-05-30
    ['IAC', 'PPLI', '44891N'], // CIK 1800227 People Inc, former EDGAR name until 2026-06-02
    ['IDENTIV', 'INVE', '45170X'], // CIK 1036044 INVE Technologies, Inc., former EDGAR name until 2026-08-25
    ['IRHYTHM TECHNOLOGIES', 'IRTC', '450056'], // CIK 1388658 iRhythm Holdings, Inc., former EDGAR name until 2026-01-12
    ['ISSUER DIRECT', 'ACCS', '46520M'], // CIK 843006 ACCESS Newswire Inc., former EDGAR name until 2025-01-16
    ['JANOVER', 'DFDV', '47100L'], // CIK 1805526 DeFi Development Corp., former EDGAR name until 2025-04-15
    ['JOHN BEAN TECHNOLOGIES', 'JBTM', '477839'], // CIK 1433660 JBT MAREL Corp, former EDGAR name until 2024-12-20
    ['LENDINGCLUB', 'HAPN', '52603A'], // CIK 1409970 Happen, Inc., former EDGAR name until 2026-06-18
    ['LIXTE BIOTECHNOLOGY HOLDINGS', 'NMAD', '539319'], // CIK 1335105 NOMAD POWER SOLUTIONS, INC., former EDGAR name until 2026-07-02
    ['MKS INSTRUMENTS', 'MKSI', '55306N'], // CIK 1049502 MKS INC, former EDGAR name until 2025-05-15
    ['MONTANA TECHNOLOGIES', 'AIRJ', '612160'], // CIK 1855474 AirJoule Technologies Corp., former EDGAR name until 2024-10-21
    ['MULTIPLAN', 'CTEV', '62548M'], // CIK 1793229 Claritev Corp, former EDGAR name until 2025-02-07
    ['NEWPARK RESOURCES', 'NPKI', '651718'], // CIK 71829 NPK International Inc., former EDGAR name until 2024-12-03
    ['ONCOLOGY INSTITUTE', 'STLN', '68236X'], // CIK 1799191 Starling Oncology, Inc., former EDGAR name until 2026-08-03
    ['OREILLY AUTOMOTIVE', 'ORLY', '67103H'], // CIK 898173 O REILLY AUTOMOTIVE INC, former EDGAR name until 1998-04-10
    ['ORION OFFICE REIT', 'ONL', '68629Y'], // CIK 1873923 Orion Properties Inc., former EDGAR name until 2025-03-07
    ['PALTALK', 'IPM', '69764K'], // CIK 1355839 INTELLIGENT PROTECTION MANAGEMENT CORP., former EDGAR name until 2025-01-02
    ['PARAMOUNT SKYDANCE', 'SKYD', '69932A'], // CIK 2041610 Skydance Corp, former EDGAR name until 2026-10-06
    ['PIEDMONT OFFICE REALTY TRUST', 'PDM', '720190'], // CIK 1042776 Piedmont Realty Trust, Inc., former EDGAR name until 2025-06-02
    ['PIERIS PHARMACEUTICALS', 'PVLA', '697947'], // CIK 1583648 PALVELLA THERAPEUTICS, INC., former EDGAR name until 2024-12-12
    ['PLUS THERAPEUTICS', 'CNSY', '72941H'], // CIK 1095981 CERENOME, INC., former EDGAR name until 2026-07-01
    ['RUMBLE', 'RUM', '78137L'], // CIK 1830081 RUM Group Inc., former EDGAR name until 2026-06-17
    ['SCHWEITZER MAUDUIT INTERNATIONAL', 'MATV', '808541'], // CIK 1000623 Mativ Holdings, Inc., former EDGAR name until 2022-07-01
    ['SEQLL', 'CIRC', '048592'], // CIK 1605888 CIRCLE8 GROUP INC, former EDGAR name until 2024-06-06
    ['SHOE CARNIVAL', 'SHOE', '824889'], // CIK 895447 SHOE STATION GROUP INC, former EDGAR name until 2026-06-11
    ['TANGER FACTORY OUTLET CENTERS', 'SKT', '875465'], // CIK 899715 TANGER INC., former EDGAR name until 2023-11-15
    ['TECNOGLASS', 'TGLS', '87877F'], // CIK 1534675 Tecnoglass Holdings Inc., former EDGAR name until 2026-07-07
    ['TEMPUR SEALY INTERNATIONAL', 'SGI', '88023U'], // CIK 1206264 SOMNIGROUP INTERNATIONAL INC., former EDGAR name until 2025-02-14
    ['TEVOGEN BIO HOLDINGS', 'TVGN', '88165K'], // CIK 1860871 Tevogen Inc., former EDGAR name until 2026-07-30
    ['TORO COMBINECO', 'TTGT', '87874R'], // CIK 2018064 TechTarget, Inc., former EDGAR name until 2024-11-20
    ['VIAD', 'PRSU', '92552R'], // CIK 884219 Pursuit Attractions & Hospitality, Inc., former EDGAR name until 2024-12-31
    ['WELLGISTICS HEALTH', 'MEDS', '949503'], // CIK 2030763 DataMeds AI, Inc., former EDGAR name until 2026-07-21
    ['ZOOM VIDEO COMMUNICATIONS', 'ZM', '98980L'], // CIK 1585521 Zoom Communications, Inc., former EDGAR name until 2024-11-12
    ['ZYMEWORKS DELAWARE', 'ZYME', '98985Y'], // CIK 1937653 Zymeworks Inc., former EDGAR name until 2022-10-13
  ];
}

/** Nasdaq Trader symbol directories: Nasdaq listings, and NYSE, NYSE American, NYSE Arca, Cboe and IEX listings. */
export function nportUsListingsUrls(): string[] {
  return ['https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt', 'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'];
}

/**
 * The Nasdaq Trader symbol directories (the texts of `nportUsListingsUrls()`, in any order) as U.S.-listed symbol -> security
 * name; test issues and ETFs left out, CQS class dots as SEC dashes (`BRK.B` -> `BRK-B`). An issuer listed under several
 * symbols (Liberty Global LBTYA, LBTYB, LBTYK) also gets the entry `\u0000<name key>` -> its symbols, which `nportUsListed` reads
 * to require the share class. null unless every text is a whole directory (a header with Security Name and the File Creation
 * Time footer), so a failed or cut download changes nothing.
 */
export function parseUsListings(texts: ReadonlyArray<string>): Map<string, string> | null {
  const listings = new Map<string, string>();
  if (!texts.length) return null;
  for (let t = 0; t < texts.length; t++) {
    const lines = String(texts[t] === null || texts[t] === undefined ? '' : texts[t]).split(/\r?\n/).filter((line) => line.trim());
    const header = (lines[0] || '').split('|').map((cell) => cell.trim().toUpperCase());
    const nameAt = header.indexOf('SECURITY NAME'), testAt = header.indexOf('TEST ISSUE'), etfAt = header.indexOf('ETF');
    if (nameAt < 0 || !/^FILE CREATION TIME/i.test(lines[lines.length - 1] || '')) return null;
    for (let i = 1; i < lines.length - 1; i++) {
      const cells = lines[i].split('|');
      const symbol = String(cells[0] || '').trim().toUpperCase().replace(/[./ ]/g, '-');
      if (!symbol || String(cells[testAt] || '').trim() === 'Y' || String(cells[etfAt] || '').trim() === 'Y' || listings.has(symbol)) continue;
      listings.set(symbol, String(cells[nameAt] || '').trim());
    }
  }
  const issuers = new Map<string, string[]>();
  const loose = new Map<string, string[]>();
  listings.forEach((name, symbol) => {
    const key = nportNameKey(nportIssuerName(name));
    if (key) issuers.set(key, (issuers.get(key) || []).concat(symbol));
    const looseKey = nportLooseKey(nportIssuerName(name));
    if (looseKey && nportListedCommon(name)) loose.set(looseKey, (loose.get(looseKey) || []).concat(symbol));
  });
  issuers.forEach((symbols, key) => { if (symbols.length > 1) listings.set(`\u0000${key}`, symbols.join(' ')); });
  loose.forEach((symbols, looseKey) => listings.set(`\u0001${looseKey}`, symbols.join(' ')));
  return listings;
}

/** Is a symbol directory security name a company's own common or ordinary shares (not preferred, depositary, notes, warrants, units, rights)? */
function nportListedCommon(name: string): boolean {
  return !/\bDEPOSITARY\b|\bADSS?\b|\bADRS?\b|\bREGISTRY\b|\bPREFERRED\b|\bPREF\b|\bPFD\b|\bNOTES?\b|\bDEBENTURES?\b|\bWARRANTS?\b|\bUNITS?\b|\bRIGHTS?\b|%|\bDUE\s+\d{4}\b|\bPERPETUAL\b|\bCUMULATIVE\b|\bSUBORDINATED\b|\bTRUST\s+(?:SECURITIES|CERTIFICATES)\b|\bETNS?\b|\bEXCHANGE[- ]TRADED\b/i.test(name);
}

/** The share class a name or title states (`Class C`, `CL C`, `Series A`, `LIBERTY GLOBAL-C`), '' for none. */
function nportShareClass(...texts: unknown[]): string {
  for (let i = 0; i < texts.length; i++) {
    const text = String(texts[i] === null || texts[i] === undefined ? '' : texts[i]);
    const match = /\b(?:CLASS|CL|SERIES|SER)\.?\s+([A-Z])\b/i.exec(text) || /[A-Z]-\s?([A-Z])(?:\s|$)/i.exec(text);
    if (match) return match[1].toUpperCase();
  }
  return '';
}

/** Both symbol directories through the brand's `getText`, null when one fails (`parseUsListings`); load once per run. */
export async function readUsListings(getText: (url: string, label: string) => Promise<string>): Promise<Map<string, string> | null> {
  try {
    return parseUsListings(await Promise.all(nportUsListingsUrls().map((url) => getText(url, `Nasdaq Trader ${url.replace(/^.*\//, '')}`))));
  } catch {
    return null;
  }
}

/** A security or sheet name without its share description: `Accenture plc Class A Ordinary Shares (Ireland)` -> `Accenture plc`. */
function nportIssuerName(value: unknown): string {
  return String(value === null || value === undefined ? '' : value).split(' - ')[0]
    .replace(/\s+(?:\(|(?:CLASS|SERIES)\s+[A-Z]\b|COMMON\b|ORDINARY\b|SUBORDINATE\b|SUB\.?\s+VOT|(?:LIMITED|RESTRICTED)\s+VOTING\b|VOTING\b|SHARES?\b|STOCK\b|AMERICAN\s+DEPOSITARY\b|TRADING\s+UNDER\b)[\s\S]*$/i, '');
}

/**
 * Is `ticker` the company's own U.S. listing? The Nasdaq Trader directories (`parseUsListings`) list it under the same company
 * (same name key, or one key the start of the other: `BUNGE GLOBAL` and the directory's `BUNGE`, a name cut short after two words
 * or more: `CHECK POINT SOFTWARE TECH`), and not as depositary or New York registry shares, which are another security than
 * the foreign line (Shell's SHEL ADR, ASML's New York shares). When the issuer has several listed classes, the name or title
 * must state the listed class (Liberty Latin America Class C is LILAK, not LILA). False without listings. Callers check that
 * the line trades in U.S. dollars: a Toronto or London line of the same company in its own currency never gets the U.S. ticker.
 */
export function nportUsListed(listings: Map<string, string> | null, ticker: string, name: unknown, title: unknown = ''): boolean {
  if (!listings) return false;
  const listed = listings.get(String(ticker).trim().toUpperCase().replace(/[./ ]/g, '-'));
  if (listed === undefined || /\bDEPOSITARY\b|\bADSS?\b|\bADRS?\b|\bREGISTRY\b/i.test(listed)) return false;
  const a = nportNameKey(nportIssuerName(listed)), b = nportNameKey(nportIssuerName(name));
  if (!a || !b) return false;
  const short = a.length < b.length ? a : b, long = a.length < b.length ? b : a;
  if (a !== b && !(short.length >= 4 && long.indexOf(`${short} `) === 0) && !(short.split(' ').length >= 2 && long.indexOf(short) === 0)) return false;
  const listedClass = nportShareClass(listed);
  return !listedClass || !listings.has(`\u0000${a}`) || nportShareClass(name, title) === listedClass;
}

/**
 * Exchange tickers for the positions, in their order ('' for none). A ticker is given only to a common-stock row (assetCat
 * EC; a preferred EP, a CVR, right, warrant or escrow line gets none, a name match would give it the issuer's common ticker):
 * - U.S. ISIN or none, traded in USD (or with no currency): the filer's own `<ticker value>`, else the SEC issuer-name table
 *   (`names`) when the row has a CUSIP or a U.S. ISIN, else a renamed issuer (`nportRenamedIssuers`)
 * - foreign ISIN (Linde IE, NXP NL, IMAX CA): only traded in USD and only when the symbol directories (`listings`,
 *   `parseUsListings`) confirm the filer's or the name-matched ticker for the same company (`nportUsListed`); a local line in
 *   another currency, and every foreign row without listings, gets none
 * A ticker that lands on two different securities (Alphabet A and C, an ordinary share and its ADR) is dropped from the
 * name-matched rows; when the filer itself gave it to two securities it is dropped from all of them. Rows still without a
 * ticker get the second, looser name match (`nportLooseTickers`), which never changes a ticker given here. Bonds, cash, funds
 * and derivatives stay identifier-keyed.
 */
export function nportTickers(positions: ReadonlyArray<NportPosition>, names: Map<string, string> | null = null, listings: Map<string, string> | null = null): string[] {
  const fromFiler: boolean[] = [];
  const secTickers = new Set<string>();
  if (names) names.forEach((ticker, key) => { if (key.charAt(0) !== '\u0001') secTickers.add(ticker); });
  const renames = nportRenamedIssuers();
  const renamed = (position: NportPosition, key: string): string => {
    const issuer = (position.cusip || (/^US[0-9A-Z]{10}$/.test(position.isin) ? position.isin.slice(2, 11) : '')).slice(0, 6);
    const hit = renames.filter((entry) => entry[0] === key && entry[2] === issuer && secTickers.has(entry[1]))[0];
    return hit ? hit[1] : '';
  };
  const tickers = positions.map((position, index) => {
    fromFiler[index] = false;
    const equity = position.assetCat === 'EC' && !position.derivative && !nportIsRight(position);
    const foreign = Boolean(position.isin) && position.isin.slice(0, 2) !== 'US';
    const usd = foreign ? position.currency === 'USD' && Boolean(listings) : !position.currency || position.currency === 'USD';
    if (!equity || !usd) return '';
    const filer = /^[A-Z][A-Z0-9.-]{0,9}$/.test(position.ticker) ? position.ticker : '';
    const key = nportNameKey(position.name);
    const named = names && (/^[0-9A-Z]{9}$/.test(position.cusip) || /^[A-Z]{2}[0-9A-Z]{10}$/.test(position.isin)) ? names.get(key) || names.get(key.replace(/ CL [A-Z]$/, '')) || '' : '';
    if (!foreign) {
      fromFiler[index] = Boolean(filer);
      return filer || named || (names ? renamed(position, key) : '');
    }
    if (filer && nportUsListed(listings, filer, position.name, position.title)) {
      fromFiler[index] = true;
      return filer;
    }
    return named && nportUsListed(listings, named, position.name, position.title) ? named : '';
  });
  const securities = new Map<string, { keys: string[]; filer: string[] }>();
  tickers.forEach((ticker, index) => {
    if (!ticker) return;
    const position = positions[index];
    const key = position.cusip || position.isin || position.other || nportNameKey(position.name);
    const seen = securities.get(ticker) || { keys: [], filer: [] };
    if (seen.keys.indexOf(key) < 0) seen.keys.push(key);
    if (fromFiler[index] && seen.filer.indexOf(key) < 0) seen.filer.push(key);
    securities.set(ticker, seen);
  });
  const exact = tickers.map((ticker, index) => {
    const seen = ticker ? securities.get(ticker) : undefined;
    if (!seen || seen.keys.length < 2) return ticker;
    return seen.filer.length === 1 && fromFiler[index] ? ticker : '';
  });
  return nportLooseTickers(positions, exact, names, listings);
}

/**
 * The second name match (open-items etfs Q35) for the common-stock rows `nportTickers` left without a ticker; the tickers it
 * already gave never change. The row's loose key (`nportLooseKey`) must name one company: in the SEC table (`\u0001` entries of
 * `parseSecCompanyNames`, one CIK) and/or in the symbol directories (`\u0001` entries of `parseUsListings`, common shares only),
 * and when both know the key they must agree on the company. Of that company's tickers only its listed common shares count
 * (with one SEC ticker and no listing, that ticker); several of them (Fox, Lennar, Zillow) need the class the row states in its
 * name or title, matched to the listed security name, else no ticker. A foreign ISIN needs the directory listing of the same
 * key (its own U.S. shares, never depositary ones). A ticker that a row of `exact` holds for another security, or that this pass
 * finds for two securities, is dropped.
 */
function nportLooseTickers(positions: ReadonlyArray<NportPosition>, exact: string[], names: Map<string, string> | null, listings: Map<string, string> | null): string[] {
  if (!names) return exact;
  const companyOf = new Map<string, string>();
  names.forEach((tickers, key) => { if (key.charAt(0) === '\u0001' && tickers) tickers.split(' ').forEach((ticker) => companyOf.set(ticker, key)); });
  const securityOf = (position: NportPosition): string => position.cusip || position.isin || position.other || nportNameKey(position.name);
  const listedClass = (symbol: string): string => nportShareClass(listings ? listings.get(symbol) : '');
  const found = positions.map((position, index) => {
    if (exact[index] || position.assetCat !== 'EC' || position.derivative || nportIsRight(position)) return '';
    const foreign = Boolean(position.isin) && position.isin.slice(0, 2) !== 'US';
    if (foreign ? position.currency !== 'USD' || !listings : position.currency && position.currency !== 'USD') return '';
    if (!/^[0-9A-Z]{9}$/.test(position.cusip) && !/^[A-Z]{2}[0-9A-Z]{10}$/.test(position.isin)) return '';
    const key = nportLooseKey(position.name);
    if (!key) return '';
    const sec = names.get(`\u0001${key}`);
    const listed = listings ? listings.get(`\u0001${key}`) : undefined;
    if (sec === '' || (sec === undefined && listed === undefined) || (foreign && !listed)) return '';
    const listedSymbols = listed ? listed.split(' ') : [];
    // the company: the SEC entry of the key, else the one SEC entry every listed symbol of the key belongs to
    const company = sec !== undefined ? `\u0001${key}` : companyOf.get(listedSymbols[0]) || '';
    if (!company || listedSymbols.some((symbol) => companyOf.get(symbol) !== company)) return '';
    const tickers = String(names.get(company) || '').split(' ').filter(Boolean);
    const common = tickers.filter((ticker) => listings && listings.has(ticker) && nportListedCommon(String(listings.get(ticker))));
    const candidates = common.length ? common : tickers.length === 1 && !foreign ? tickers : [];
    if (foreign && candidates.some((ticker) => listedSymbols.indexOf(ticker) < 0)) return '';
    const wanted = nportShareClass(position.name, position.title);
    if (candidates.length === 1) return !wanted || !listings || !listings.has(candidates[0]) || !listedClass(candidates[0]) || listedClass(candidates[0]) === wanted ? candidates[0] : '';
    const classed = wanted ? candidates.filter((ticker) => listedClass(ticker) === wanted) : [];
    return classed.length === 1 ? classed[0] : '';
  });
  const taken = new Map<string, string[]>();
  exact.forEach((ticker, index) => { if (ticker) taken.set(ticker, (taken.get(ticker) || []).concat(securityOf(positions[index]))); });
  found.forEach((ticker, index) => {
    if (!ticker) return;
    const seen = taken.get(ticker) || [];
    if (seen.indexOf(securityOf(positions[index])) < 0) taken.set(ticker, seen.concat(securityOf(positions[index])));
  });
  return exact.map((ticker, index) => ticker || (found[index] && (taken.get(found[index]) || []).length === 1 ? found[index] : ''));
}

/** The browse-edgar Atom feed of one series' NPORT-P filings. */
export function nportSeriesFeedUrl(seriesId: string, count = 10): string {
  return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(String(seriesId).toUpperCase())}&type=NPORT-P&dateb=&owner=include&count=${count}&output=atom`;
}

/** The registrant's submissions JSON (report periods of its recent filings). */
export function nportSubmissionsUrl(cik: string): string {
  return `https://data.sec.gov/submissions/CIK${`0000000000${Number(String(cik).replace(/\D/g, '')) || 0}`.slice(-10)}.json`;
}

/** primary_doc.xml of a filing in the registrant's own folder. Throws without a registrant CIK: the accession prefix is the filer agent. */
export function nportDocumentUrl(registrantCik: string, accession: string): string {
  const cik = Number(String(registrantCik).replace(/\D/g, ''));
  if (!cik) throw new Error(`N-PORT ${accession}: no registrant CIK (the accession prefix is the filer agent, never used as the folder)`);
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${String(accession).replace(/-/g, '')}/primary_doc.xml`;
}

/** NPORT-P entries of a browse-edgar Atom feed (amendments and other forms skipped), with the registrant CIK of the filing link. */
export function parseNportFeed(atom: string): NportCandidate[] {
  const out: NportCandidate[] = [];
  const entries = /<entry>([\s\S]*?)<\/entry>/gi;
  let entry: RegExpExecArray | null;
  while ((entry = entries.exec(String(atom === null || atom === undefined ? '' : atom))) !== null) {
    const body = entry[1];
    const form = (nportTag(body, 'filing-type') || nportAttr(body, 'category', 'term')).toUpperCase();
    const accession = nportTag(body, 'accession-number');
    if (form !== 'NPORT-P' || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    const folder = /\/Archives\/edgar\/data\/(\d+)\//i.exec(nportTag(body, 'filing-href'));
    out.push({ accession, filed: nportIso(nportTag(body, 'filing-date')), period: nportIso(nportTag(body, 'period')), cik: folder ? folder[1] : '' });
  }
  return out;
}

/** NPORT-P filings of a registrant's submissions JSON (`filings.recent`), with report periods; the registrant is the JSON's own CIK. */
export function parseNportSubmissions(payload: unknown): NportCandidate[] {
  const record = (payload && typeof payload === 'object' ? payload : {}) as { cik?: unknown; filings?: { recent?: Record<string, unknown> } };
  const recent = record.filings && record.filings.recent ? record.filings.recent : {};
  const column = (name: string): unknown[] => (Array.isArray(recent[name]) ? (recent[name] as unknown[]) : []);
  const forms = column('form'), accessions = column('accessionNumber'), filed = column('filingDate'), periods = column('reportDate');
  const cik = String(record.cik === null || record.cik === undefined ? '' : record.cik).replace(/\D/g, '');
  const out: NportCandidate[] = [];
  for (let i = 0; i < forms.length; i++) {
    const accession = String(accessions[i] === null || accessions[i] === undefined ? '' : accessions[i]);
    if (String(forms[i]).toUpperCase() !== 'NPORT-P' || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    out.push({ accession, filed: nportIso(filed[i]), period: nportIso(periods[i]), cik });
  }
  return out;
}

/**
 * Candidates newest report period first, then newest filing: a late filing for an older period never wins. A missing
 * period is taken from `known` (the registrant's submissions) by accession; candidates still without one go last.
 */
export function nportNewestFirst(candidates: ReadonlyArray<NportCandidate>, known: ReadonlyArray<NportCandidate> = []): NportCandidate[] {
  const periods = new Map<string, string>();
  for (let i = 0; i < known.length; i++) if (known[i].period) periods.set(known[i].accession, known[i].period);
  return candidates
    .map((candidate) => (candidate.period ? candidate : { ...candidate, period: periods.get(candidate.accession) || '' }))
    .sort((a, b) => (a.period && b.period ? b.period.localeCompare(a.period) : a.period ? -1 : b.period ? 1 : 0) || b.filed.localeCompare(a.filed));
}

/**
 * Does the filing belong to the fund? With a series id: only the same series id. Without one: the normalized series name
 * equals the fund name, or (`loose`, reported to the caller) one contains the other. Returns the problem, or null.
 */
export function nportIdentity(filing: Pick<NportFiling, 'seriesId' | 'seriesName'>, fund: { seriesId?: string | null; name?: string | null }): { problem: string | null; loose: boolean } {
  const wantedSeries = String(fund.seriesId || '').trim().toUpperCase();
  if (wantedSeries) return { problem: filing.seriesId === wantedSeries ? null : `names series ${filing.seriesId || 'none'}, not ${wantedSeries}`, loose: false };
  const filed = nportNameKey(filing.seriesName), wanted = nportNameKey(fund.name);
  if (!filed || !wanted) return { problem: 'no series id and no fund name to match', loose: false };
  if (filed === wanted) return { problem: null, loose: false };
  if (filed.indexOf(wanted) >= 0 || wanted.indexOf(filed) >= 0) return { problem: null, loose: true };
  return { problem: `names series "${filing.seriesName}", not "${String(fund.name)}"`, loose: false };
}

/**
 * May a filing replace the published holdings? Nothing published (no rows): any dated or undated report. Otherwise only a
 * report period strictly newer than the published holdings date; both must be ISO dates (convert the brand's display
 * date first), an unknown date on either side keeps the published sheet.
 */
export function nportIsFresh(repPdDate: unknown, publishedAsOf: unknown, publishedRows: unknown): boolean {
  if (!(Number(publishedRows) > 0)) return true;
  const report = nportIso(repPdDate), published = nportIso(publishedAsOf);
  return Boolean(report && published && String(publishedAsOf).trim().length === 10 && report > published);
}

export type NportRead = { filing: NportFiling; candidate: NportCandidate; url: string; loose: boolean } | { problem: string };

/**
 * The newest N-PORT-P filing of one fund, or why there is none. Candidates: the series' Atom feed (when a series id is known;
 * an empty feed means no filing yet) with periods from the registrant's submissions, else (no series id, or the feed failed)
 * the registrant's NPORT-P filings themselves; newest period first.
 * Documents are read until one passes the identity check (at most `maxDocuments`); that newest own filing is returned only
 * when it is fresh against the published holdings (`published.asOf` ISO, `published.rows`). Errors of the optional
 * submissions request are tolerated; others come back as `problem`. `cache` (one Map per run) keeps the submissions and
 * the parsed documents, so funds of one registrant share requests.
 */
export async function readNportHoldings(
  fund: { ticker: string; cik: string; seriesId?: string | null; name?: string | null },
  published: { asOf?: unknown; rows?: unknown },
  getText: (url: string, label: string) => Promise<string>,
  options: { maxDocuments?: number; cache?: Map<string, unknown> } = {},
): Promise<NportRead> {
  const cache = options.cache || new Map<string, unknown>();
  const once = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!cache.has(key)) cache.set(key, load().catch((error: unknown) => { cache.delete(key); throw error; }));
    return (await cache.get(key)) as T;
  };
  const cik = String(fund.cik || '').replace(/\D/g, '');
  if (!Number(cik)) return { problem: `${fund.ticker}: no registrant CIK` };
  let known: NportCandidate[] = [];
  try {
    known = await once(`submissions:${Number(cik)}`, async () => parseNportSubmissions(JSON.parse(await getText(nportSubmissionsUrl(cik), `${fund.ticker} N-PORT periods`))));
  } catch {
    known = [];
  }
  // null: no series feed (no series id, or the feed failed), so the registrant's own NPORT-P filings are scanned instead
  let candidates: NportCandidate[] | null = null;
  try {
    if (fund.seriesId) candidates = parseNportFeed(await getText(nportSeriesFeedUrl(fund.seriesId), `${fund.ticker} N-PORT filings`));
  } catch (error) {
    if (!known.length) return { problem: `${fund.ticker}: N-PORT filings unavailable (${error instanceof Error ? error.message : String(error)})` };
  }
  const sorted = nportNewestFirst(candidates || known, known);
  if (!sorted.length) return { problem: `${fund.ticker}: no NPORT-P filing yet` };
  const limit = Math.max(1, options.maxDocuments || (candidates ? 3 : 12));
  const misses: string[] = [];
  for (let i = 0; i < sorted.length && i < limit; i++) {
    const candidate = sorted[i];
    const url = nportDocumentUrl(Number(candidate.cik) ? candidate.cik : cik, candidate.accession);
    let filing: NportFiling;
    try {
      filing = await once(`document:${url}`, async () => parseNportFiling(await getText(url, `${fund.ticker} N-PORT ${candidate.accession}`)));
    } catch (error) {
      misses.push(`${candidate.accession} unreadable (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const identity = nportIdentity(filing, fund);
    if (identity.problem) {
      misses.push(`${candidate.accession} ${identity.problem}`);
      continue;
    }
    if (!filing.positions.length) return { problem: `${fund.ticker}: ${candidate.accession} has no positions` };
    if (!nportIsFresh(filing.repPdDate, published.asOf, published.rows)) return { problem: `${fund.ticker}: N-PORT ${filing.repPdDate || 'undated'} is not newer than the published holdings (${String(published.asOf || 'undated')})` };
    return { filing, candidate, url, loose: identity.loose };
  }
  return { problem: `${fund.ticker}: no N-PORT-P filing of its own${misses.length ? `: ${misses.join('; ')}` : ''}` };
}
// </nport-reader>

// <calendar-dates> shared block of .claude/tools/etfs/etf-std/calendar-dates.block.ts, applied by apply-block.ts: never edit it in one repo
/**
 * A calendar date as ISO `YYYY-MM-DD`, or null. Pure text work, never `Date.parse` or local getters, so a run in Tokyo
 * publishes the same day as CI (open-items etfs ETF-H4). Accepts ISO (`2026-10-24`, with a time the date part is kept as
 * written), `2026/10/24`, U.S. `10/24/2026` and `10-24-26` (two-digit years up to 69 are 20xx), month names in either order
 * (`Oct 24, 2026`, `October 24 2026`, `Sept. 30, 2026`, `24 Oct 2026`, `24-Oct-26`), an optional weekday or `as of` in front.
 * A day that does not exist (`02/30/2026`) is null.
 */
export function calendarIso(value: unknown): string | null {
  const text = String(value === null || value === undefined ? '' : value).replace(/[\s ]+/g, ' ').trim()
    .replace(/^as of:? /i, '').replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,? /i, '');
  const year = (raw: string): number => (raw.length === 2 ? (Number(raw) <= 69 ? 2000 : 1900) + Number(raw) : Number(raw));
  const month = (raw: string): number => {
    const word = raw.toLowerCase();
    const names = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    for (let i = 0; i < names.length; i++) if (word.length >= 3 && names[i].indexOf(word) === 0) return i + 1;
    return 0;
  };
  let y = 0, m = 0, d = 0, match: RegExpExecArray | null;
  if ((match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text)) || (match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text))) {
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3]);
  } else if ((match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/.exec(text))) {
    y = year(match[3]); m = Number(match[1]); d = Number(match[2]);
  } else if ((match = /^([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(text))) {
    y = Number(match[3]); m = month(match[1]); d = Number(match[2]);
  } else if ((match = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([A-Za-z]{3,9})\.?,?[ -](\d{4}|\d{2})$/.exec(text))) {
    y = year(match[3]); m = month(match[2]); d = Number(match[1]);
  } else {
    return null;
  }
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > days[m - 1]) return null;
  return `${y}-${m < 10 ? '0' : ''}${m}-${d < 10 ? '0' : ''}${d}`;
}

/**
 * Is the fund at least `years` old on `asOf`? Calendar anniversary, inclusive: a fund started 2025-10-24 is one year old on
 * 2026-10-24 (a 29 February start on 1 March). Unknown or unreadable dates answer true, so a value is never dropped for want
 * of a date. The shared "younger than one year" rule: since-inception returns are annualized only from one year on.
 */
export function fundAgeAtLeast(inception: unknown, asOf: unknown, years: number): boolean {
  const start = calendarIso(inception), end = calendarIso(asOf);
  if (!start || !end) return true;
  return end >= `${Number(start.slice(0, 4)) + years}${start.slice(4)}`;
}

/**
 * The returns with every horizon the fund is too young for set to null: `horizons` maps a key of `returns` to the years it
 * needs (`{ yr1: 1, cagr3y: 3, siAnn: 1 }`). Keys that are absent or already null stay as they are; the object is copied.
 */
export function withoutYoungReturns<T extends object>(returns: T, inception: unknown, asOf: unknown, horizons: Record<string, number>): T {
  const out: Record<string, unknown> = { ...(returns as Record<string, unknown>) };
  const keys = Object.keys(horizons);
  for (let i = 0; i < keys.length; i++) {
    if (out[keys[i]] !== undefined && out[keys[i]] !== null && !fundAgeAtLeast(inception, asOf, horizons[keys[i]])) out[keys[i]] = null;
  }
  return out as T;
}
// </calendar-dates>

// <windowed-chart> shared block of .claude/tools/etfs/etf-std/windowed-chart.block.ts, applied by apply-block.ts: never edit it in one repo
export type WindowedChartDay = { date: string; close: number; adjClose: number; volume: number; adjCloseRaw?: number };
export type WindowedChartDividend = { epoch: number; amount: number };

/**
 * A HISTORY_RANGE window (`period1` N years back) never shrinks the published history, and with it the 3y, 5y, 10y and
 * since-inception returns (open-items etfs Q25; was a byte-identical copy in Fidelity, Invesco and JPMorgan). The published
 * rows older than the first fresh day are put in front of the fresh days; their Adj Close is rescaled by the ratio measured on
 * the overlapping days (Yahoo re-adjusts the whole series after each distribution). Published distributions older than the
 * window are kept as well. Returns the chart unchanged when nothing published is older, and null when the window cannot be
 * joined safely (no overlap, Close changed, inconsistent or implausible ratio): the caller then keeps the fund as published.
 * `published` rows carry `Date` (any calendarIso form), `Close`, `Adj Close`, `Volume`; distribution rows are
 * [date, amount, ...] arrays. The chart's days must be sorted by ISO date.
 */
export function mergeWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[] }>(chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = []): C | null {
  if (!chart.days.length || !published.length) return chart;
  const firstFresh = chart.days[0].date;
  const parsed = windowedChartPublished(published, publishedDistributions);
  const rows = parsed.rows;
  const older = rows.filter((row) => row.date < firstFresh);
  if (!older.length) return chart;
  const byDate = new Map<string, { close: number; adjClose: number }>();
  for (let i = 0; i < rows.length; i++) byDate.set(rows[i].date, rows[i]);
  const adjRatios: number[] = [];
  const closeRatios: number[] = [];
  for (let i = 0; i < chart.days.length; i++) {
    const day = chart.days[i];
    const prior = byDate.get(day.date);
    if (!prior) continue;
    adjRatios.push((day.adjCloseRaw === undefined ? day.adjClose : day.adjCloseRaw) / prior.adjClose);
    if (prior.close > 0) closeRatios.push(day.close / prior.close);
  }
  if (!adjRatios.length) return null;
  const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
  if (closeRatios.length && Math.abs(mean(closeRatios) - 1) > 1e-3) return null;
  if (Math.max.apply(null, adjRatios) / Math.min.apply(null, adjRatios) - 1 > 5e-3) return null;
  const measured = mean(adjRatios);
  if (measured < 0.5 || measured > 1.001) return null;
  const factor = Math.abs(measured - 1) < 1e-4 ? 1 : measured;
  const days: WindowedChartDay[] = older.map((row) => {
    const raw = row.adjClose * factor;
    return { date: row.date, close: row.close, adjClose: factor === 1 ? row.adjClose : Math.round(raw * 100) / 100, volume: row.volume, adjCloseRaw: raw };
  });
  const firstFreshEpoch = Date.UTC(Number(firstFresh.slice(0, 4)), Number(firstFresh.slice(5, 7)) - 1, Number(firstFresh.slice(8, 10))) / 1000;
  const kept = parsed.dividends.filter((dividend) => dividend.epoch < firstFreshEpoch);
  return { ...chart, days: days.concat(chart.days), dividends: kept.concat(chart.dividends.filter((dividend) => dividend.epoch >= firstFreshEpoch)) };
}

/** The usable published history rows (date order) and distributions (epoch order) of mergeWindowedChart and joinWindowedChart. */
function windowedChartPublished(published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown>): { rows: Array<{ date: string; close: number; adjClose: number; volume: number }>; dividends: WindowedChartDividend[] } {
  const num = (value: unknown): number | null => {
    const text = String(value === null || value === undefined ? '' : value).replace(/[\s,$]/g, '');
    return text && Number.isFinite(Number(text)) ? Number(text) : null;
  };
  const rows: Array<{ date: string; close: number; adjClose: number; volume: number }> = [];
  for (let i = 0; i < published.length; i++) {
    const date = calendarIso(published[i].Date), close = num(published[i].Close), adjClose = num(published[i]['Adj Close']);
    if (date && close !== null && adjClose !== null && adjClose > 0) rows.push({ date, close, adjClose, volume: num(published[i].Volume) || 0 });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const dividends: WindowedChartDividend[] = [];
  for (let i = 0; i < publishedDistributions.length; i++) {
    const cells = publishedDistributions[i];
    const date = Array.isArray(cells) ? calendarIso(cells[0]) : null;
    const amount = Array.isArray(cells) ? num(cells[1]) : null;
    if (!date || amount === null || amount <= 0) continue;
    dividends.push({ epoch: Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 1000, amount });
  }
  dividends.sort((a, b) => a.epoch - b.epoch);
  return { rows, dividends };
}

/**
 * The fresh Yahoo chart of one fund settled against its published history, never null (`kept` is true only in step 3), so a
 * chart that does not join no longer fails the fund every run (2026-12-09: Franklin DVAL, MULT, USFI since 2026-10-23 and
 * Goldman-Sachs GSCZ since 2026-11-20 were locked out with their issuer data, review B2). In order:
 * 1. `mergeWindowedChart` joins it: the merged chart, no line
 * 2. listing restart: the chart starts on or before Yahoo's `firstTradeDate` (the answer is complete since the listing), every
 *    published day is older than its first day and the oldest is at most 31 days older (a pre-listing stub, GSCZ: two bars of
 *    Nov 19 and 20 2026, Yahoo lists the fund from Nov 25): the fresh chart replaces the stub
 * 3. otherwise the published history is kept (`kept: true`): the chart has only the published days (each marked with
 *    `adjCloseRaw`, as the older days of a window) and the published distributions, every other field from the fresh chart.
 *    The brand writes its published history unchanged (this chart, or its own "Yahoo skipped" path) and still publishes its
 *    fresh issuer data: never a failed fund for it
 * Steps 2 and 3 print one `[ chart     ]` line through `log` (console.warn, visible without VERBOSE); `note` is appended to the
 * step 3 line (joinWindowedChart's retry). `published` and `publishedDistributions` as in mergeWindowedChart. Synchronous: for
 * a brand helper that has no request at hand; with one, use joinWindowedChart.
 */
export function settleWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[]; firstTradeDate?: number | null }>(ticker: string, chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = [], log: (line: string) => void = (line) => console.warn(line), note = ''): { chart: C; kept: boolean } {
  const merged = mergeWindowedChart(chart, published, publishedDistributions);
  if (merged) return { chart: merged, kept: false };
  const parsed = windowedChartPublished(published, publishedDistributions);
  const dates = parsed.rows.map((row) => row.date);
  const last = dates[dates.length - 1] ?? '';
  const epochOf = (iso: string): number => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 1000;
  const span = chart.days.length ? `${chart.days.length} days ${chart.days[0].date}..${chart.days[chart.days.length - 1].date}` : '0 days';
  const first = chart.days.length ? chart.days[0].date : '';
  const listed = typeof chart.firstTradeDate === 'number' && Number.isFinite(chart.firstTradeDate) ? new Date(chart.firstTradeDate * 1000).toISOString().slice(0, 10) : '';
  if (first && listed && first <= listed && dates.length && last < first && epochOf(first) - epochOf(dates[0]) <= 31 * 86_400) {
    log(`[ ${'chart'.padEnd(9)} ] ${ticker}: Yahoo lists the fund from ${listed}: the chart (${span}) replaces the ${dates.length} published days ${dates[0]}..${last}`);
    return { chart, kept: false };
  }
  const days: WindowedChartDay[] = parsed.rows.map((row) => ({ date: row.date, close: row.close, adjClose: row.adjClose, volume: row.volume, adjCloseRaw: row.adjClose }));
  log(`[ ${'chart'.padEnd(9)} ] ${ticker}: the chart (${span}) does not join the published history (${dates.length} days until ${last || 'none'})${note}: kept the published history, the issuer data is updated`);
  return { chart: { ...chart, days, dividends: parsed.dividends }, kept: true };
}

/**
 * settleWindowedChart with one more request first: when no fresh day is a published day, `refetch(period1)` asks again from
 * the last published day minus 10 days (epoch seconds), so the answer can overlap; the retry chart is used when it joins (one
 * `[ chart     ]` line), else the first chart is settled (listing restart or kept, the retry's outcome in the line).
 */
export async function joinWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[]; firstTradeDate?: number | null }>(ticker: string, chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = [], refetch: ((period1: number) => Promise<C>) | null = null, log: (line: string) => void = (line) => console.warn(line)): Promise<{ chart: C; kept: boolean }> {
  const merged = mergeWindowedChart(chart, published, publishedDistributions);
  if (merged) return { chart: merged, kept: false };
  const dates = windowedChartPublished(published, []).rows.map((row) => row.date);
  const last = dates[dates.length - 1] ?? '';
  let note = '';
  if (refetch && last && !chart.days.some((day) => dates.indexOf(day.date) >= 0)) {
    const period1 = Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 1, Number(last.slice(8, 10))) / 1000 - 10 * 86_400;
    const from = new Date(period1 * 1000).toISOString().slice(0, 10);
    try {
      const again = await refetch(period1);
      const joined = mergeWindowedChart(again, published, publishedDistributions);
      const span = (days: WindowedChartDay[]): string => (days.length ? `${days.length} days ${days[0].date}..${days[days.length - 1].date}` : '0 days');
      if (joined) {
        log(`[ ${'chart'.padEnd(9)} ] ${ticker}: the chart (${span(chart.days)}) did not join the published history (until ${last}); the request from ${from} joined it`);
        return { chart: joined, kept: false };
      }
      note = `, nor the request from ${from} (${span(again.days)})`;
    } catch (error) {
      note = `, the request from ${from} failed (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  return settleWindowedChart(ticker, chart, published, publishedDistributions, log, note);
}

/** A Yahoo chart URL with `period1` set to the given epoch seconds (added when the URL has none): the request of joinWindowedChart's retry. */
export function windowedChartUrl(url: string, period1: number): string {
  const value = `period1=${Math.max(0, Math.floor(period1))}`;
  return /[?&]period1=\d*/.test(url) ? url.replace(/([?&])period1=\d*/, (_match: string, separator: string) => `${separator}${value}`) : `${url}${url.indexOf('?') >= 0 ? '&' : '?'}${value}`;
}
// </windowed-chart>

// <fund-selection> shared block of .claude/tools/etfs/etf-std/fund-selection.block.ts, applied by apply-block.ts: never edit it in one repo
/** An index row as far as these helpers read it: the ticker and whether it has published data (`dataFile`, null for a catalog-only row). */
export type FundSelectionRow = { ticker?: unknown; dataFile?: unknown };

function fundSelectionTicker(row: FundSelectionRow): string {
  return String(row.ticker === null || row.ticker === undefined ? '' : row.ticker).trim().toUpperCase();
}

/**
 * The tickers a TICKERS entry may name: the live catalog plus every fund with published data (closed funds included). When
 * the live catalog could not be read (`live` null) every previous index row counts, since nothing tells a real catalog-only
 * row from a stale one. A catalog-only row from an earlier mistyped TICKERS run is therefore not "known" (open-items etfs Q27).
 */
export function knownTickers(live: ReadonlyArray<string> | null, previous: ReadonlyArray<FundSelectionRow>): string[] {
  const out: string[] = [];
  const add = (ticker: string): void => { if (ticker && out.indexOf(ticker) < 0) out.push(ticker); };
  if (live) for (let i = 0; i < live.length; i++) add(String(live[i]).trim().toUpperCase());
  for (let i = 0; i < previous.length; i++) if (!live || previous[i].dataFile) add(fundSelectionTicker(previous[i]));
  return out;
}

/** Throws before any fund request when TICKERS names a fund outside `known` (see knownTickers): a clear error, nothing fetched or written. */
export function assertKnownTickers(selected: ReadonlyArray<string> | null, known: ReadonlyArray<string>, where: string): void {
  const unknown = (selected || []).map((ticker) => String(ticker).trim().toUpperCase()).filter((ticker) => ticker && known.indexOf(ticker) < 0);
  if (unknown.length) throw new Error(`TICKERS: ${unknown.join(', ')} not in ${where}; nothing was fetched or written`);
}

/**
 * The index rows without stale catalog-only rows: a row with no published data whose ticker the live catalog no longer lists
 * (an earlier mistyped TICKERS entry, a fund withdrawn before launch). Rows with data always stay; nothing is dropped when the
 * live catalog could not be read (`live` null).
 */
export function withoutStalePlaceholders<T extends FundSelectionRow>(rows: ReadonlyArray<T>, live: ReadonlyArray<string> | null): T[] {
  if (!live) return rows.slice();
  const listed = live.map((ticker) => String(ticker).trim().toUpperCase());
  return rows.filter((row) => Boolean(row.dataFile) || listed.indexOf(fundSelectionTicker(row)) >= 0);
}

/**
 * New funds of a run (open-items etfs Q28): `published` - first published in this run (the previous index had no row for it,
 * or only a catalog-only one), so a fund whose first read failed is announced when it finally succeeds; `pending` - new in the
 * catalog this run but not published yet. Nothing is reported on a first run (empty previous index).
 */
export function newFundsReport(previous: ReadonlyArray<FundSelectionRow>, next: ReadonlyArray<FundSelectionRow>): { published: string[]; pending: string[] } {
  const report = { published: [] as string[], pending: [] as string[] };
  if (!previous.length) return report;
  const before = new Map<string, boolean>();
  for (let i = 0; i < previous.length; i++) before.set(fundSelectionTicker(previous[i]), Boolean(previous[i].dataFile));
  for (let i = 0; i < next.length; i++) {
    const ticker = fundSelectionTicker(next[i]);
    if (!ticker || before.get(ticker)) continue;
    if (next[i].dataFile) report.published.push(ticker);
    else if (!before.has(ticker)) report.pending.push(ticker);
  }
  report.published.sort();
  report.pending.sort();
  return report;
}

/** The log and step-summary lines of a newFundsReport: `NEW FUNDS: A, B` and `NEW FUNDS (not published yet): C`; none when empty. */
export function newFundsLines(report: { published: ReadonlyArray<string>; pending: ReadonlyArray<string> }): string[] {
  const lines: string[] = [];
  if (report.published.length) lines.push(`NEW FUNDS: ${report.published.join(', ')}`);
  if (report.pending.length) lines.push(`NEW FUNDS (not published yet): ${report.pending.join(', ')}`);
  return lines;
}
// </fund-selection>

// <range-52w> shared block of .claude/tools/etfs/etf-std/range-52w.block.ts, applied by apply-block.ts: never edit it in one repo
export type Range52w = {
  week52Low: number | null; week52High: number | null; range52w: number | null; range52wClose: number | null; range52wAsOf: string | null;
  range52wSince: string | null; range52wBasis: string | null;
};

/**
 * The price columns of a history sheet, tried in this order: the market close first, NAV only when no market price is
 * published. A function, not a const: the block sits at the end of update-data.ts, after the top-level `await main()`.
 */
export function range52wColumns(): string[] {
  return ['Close', 'Market Price', 'NAV', 'NAV per Share'];
}

/** The split-adjusted 1Y range of one fund in ranges.json (price-ranges block) */
export type Range52wAdjusted = { asOf: string; close: number; low: number; high: number };

/** The 1Y window of `ticker` in a parsed ranges.json; null without the file, the entry or a full year of bars */
export function range52wAdjusted(doc: unknown, ticker: unknown): Range52wAdjusted | null {
  const file = doc && typeof doc === 'object' ? (doc as { windows?: unknown; ranges?: unknown }) : {};
  const at = Array.isArray(file.windows) ? file.windows.indexOf('1Y') : -1;
  const ranges = file.ranges && typeof file.ranges === 'object' ? (file.ranges as Record<string, unknown>) : {};
  const entry = typeof ticker === 'string' && Object.prototype.hasOwnProperty.call(ranges, ticker) ? (ranges[ticker] as Record<string, unknown> | null) : null;
  if (at < 0 || !entry || !Array.isArray(entry.low) || !Array.isArray(entry.high)) return null;
  const asOf = calendarIso(entry.asOf), close = entry.close, low: unknown = entry.low[at], high: unknown = entry.high[at];
  if (!asOf || typeof close !== 'number' || typeof low !== 'number' || typeof high !== 'number' || !(close > 0 && low > 0 && high >= low)) return null;
  return { asOf, close, low, high };
}

/** The seven `metrics` keys of the 52-week range, all null: a catalog-only row and a fund without history carry this. */
export function range52wEmpty(): Range52w {
  return { week52Low: null, week52High: null, range52w: null, range52wClose: null, range52wAsOf: null, range52wSince: null, range52wBasis: null };
}

/**
 * The 52-week range from the closes of a fund's published history sheet (owner, 2026-10-29: closes, not intraday highs and
 * lows; no extra requests). `headers` are the sheet headers, `rows` objects keyed by header or arrays in header order.
 * - Price column: the first of range52wColumns() with at least two numeric values (`$1,234.50` reads as 1234.5); the date
 *   column is `Date`, else `As Of`, else the first header. Dates go through calendarIso, so every published format works
 * - Window: the last dated close and every close up to 52 weeks (364 days) before it. `week52Low` and `week52High` are the
 *   lowest and highest close of the window, `range52w` the position of the last close between them in percent
 *   (0 = at the low, 100 = at the high, 2 decimals). The last close is part of the window, so it never falls outside;
 *   `range52wClose` and `range52wAsOf` are that close and its date (it can differ from the row's closePrice source)
 * - A fund with less than 52 weeks of history gets the range since its first published close, and `range52wSince` names
 *   that date (owner: "alternative" - the range since launch with a note); a full window has `range52wSince: null`
 * - `range52wBasis` names the column used. Fewer than two closes give range52wEmpty(); a flat window (high = low) keeps
 *   low and high but `range52w: null`, never a made-up 0 or 50
 * - Splits (review B-7, IWF 4 for 1 in October 2025): a provider history keeps the prices before a split as they were, so
 *   the window mixes two scales. `adjusted` is the split-adjusted 1Y range of ranges.json (range52wAdjusted); it is asked
 *   only when two neighbour closes of the window differ 1.4 times or more. The same low and high there (within 1.2 times):
 *   a real price move, the history stays. Else its close is on the scale of the last close and at most 14 days away: the
 *   whole range, close and date come from it (basis `Close`). Else (no entry, a fund under a year old, or on the split day
 *   an entry from before the split): a jump of more than 3 times leaves the days on the scale of the last close
 *   (onOneScale, review B-21) and `range52wSince` names the first of them; a jump of 1.8 times or more that is still there
 *   (a split of 2 for 1 and up) makes low, high and position null, never a mix, and the close and its date stay; a
 *   smaller one is left as a real move (young leveraged funds)
 */
export function range52wMetrics(headers: string[], rows: unknown[], adjusted?: Range52wAdjusted | null): Range52w {
  const list = Array.isArray(headers) ? headers.map((h) => String(h)) : [];
  const dateHeader = list.indexOf('Date') >= 0 ? 'Date' : list.indexOf('As Of') >= 0 ? 'As Of' : list[0];
  const cell = (row: unknown, header: string): unknown => {
    if (Array.isArray(row)) return row[list.indexOf(header)];
    return row && typeof row === 'object' ? (row as Record<string, unknown>)[header] : undefined;
  };
  const price = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
    const text = String(value === null || value === undefined ? '' : value).replace(/[$,\s]/g, '');
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    const number = Number(text);
    return number > 0 ? number : null;
  };
  const all = Array.isArray(rows) ? rows : [], columns = range52wColumns();
  for (let c = 0; c < columns.length; c++) {
    const column = columns[c];
    if (list.indexOf(column) < 0 || !dateHeader) continue;
    const points: Array<{ date: string; close: number }> = [];
    for (let i = 0; i < all.length; i++) {
      const date = calendarIso(cell(all[i], dateHeader)), close = price(cell(all[i], column));
      if (date && close !== null) points.push({ date, close });
    }
    if (points.length < 2) continue;
    points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const last = points[points.length - 1];
    const end = Date.UTC(Number(last.date.slice(0, 4)), Number(last.date.slice(5, 7)) - 1, Number(last.date.slice(8, 10)));
    const start = new Date(end - 364 * 86400000).toISOString().slice(0, 10);
    let window = points.filter((p) => p.date >= start);
    if (window.length < 2) continue;
    let low = 0, high = 0, jump = 1, since = points[0].date > start ? points[0].date : null;
    const round = (value: number, digits: number): number => Number(value.toFixed(digits));
    const apart = (a: number, b: number): number => Math.max(a, b) / Math.min(a, b);
    const measure = (): void => {
      low = high = window[0].close;
      jump = 1;
      for (let i = 1; i < window.length; i++) {
        low = Math.min(low, window[i].close); high = Math.max(high, window[i].close);
        jump = Math.max(jump, apart(window[i].close, window[i - 1].close));
      }
    };
    measure();
    if (jump >= 1.4 && !(adjusted && apart(low, adjusted.low) < 1.2 && apart(high, adjusted.high) < 1.2)) {
      const usable = adjusted && apart(last.close, adjusted.close) < 1.2 && Math.abs(Date.parse(`${adjusted.asOf}T00:00:00Z`) - end) <= 14 * 86400000 ? adjusted : null;
      const kept = !usable && jump > 3 ? onOneScale(points) : [];
      if (kept.length > 1) {
        window = kept.filter((p) => p.date >= start);
        since = kept[0].date > start ? kept[0].date : null;
        measure();
      }
      if (!usable && jump >= 1.8) return { ...range52wEmpty(), range52wClose: round(last.close, 4), range52wAsOf: last.date, range52wBasis: column };
      if (usable) return {
        week52Low: usable.low, week52High: usable.high,
        range52w: usable.high > usable.low ? round(((usable.close - usable.low) / (usable.high - usable.low)) * 100, 2) : null,
        range52wClose: usable.close, range52wAsOf: usable.asOf, range52wSince: null, range52wBasis: 'Close',
      };
    }
    return {
      week52Low: round(low, 4), week52High: round(high, 4),
      range52w: high > low ? round(((last.close - low) / (high - low)) * 100, 2) : null, range52wClose: round(last.close, 4), range52wAsOf: last.date,
      range52wSince: since,
      range52wBasis: column,
    };
  }
  return range52wEmpty();
}
/**
 * The index rows with the five 52-week keys in every `metrics`, computed from each fund's published history pages
 * (`funds/<T>/history/*.json` under `feedRoot`, the folder of index.json). Call it on the final rows right before
 * index.json is written: updated, unchanged and kept funds all get the range of the history they publish, a row without
 * `dataFile` or without history pages gets range52wEmpty(). A row without a `metrics` object is left as it is. The seven
 * keys go in front of `returnsBasis` and `performanceAsOf`, so those two stay the last keys of `metrics`. The published
 * ranges.json of `feedRoot` (written by the run before, writePriceRanges comes later) settles a split inside the window.
 */
export async function withRange52w<T>(feedRoot: URL | string, funds: T[]): Promise<T[]> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href); // global URL, also with older @types/node (Amplify)
  const adjusted: unknown = await fs.readFile(new URL('ranges.json', root), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
  const out: T[] = [];
  for (const fund of Array.isArray(funds) ? funds : []) {
    const row = fund as unknown as Record<string, unknown>;
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(fund); continue; }
    let range = range52wEmpty();
    const dataFile = typeof row.dataFile === 'string' ? row.dataFile : '';
    if (dataFile) {
      const dir = new URL(`${dataFile.replace(/^\.\//, '').replace(/[^/]*$/, '')}history/`, root);
      const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /\.json$/.test(name)).sort();
      let headers: string[] = [];
      const rows: unknown[] = [];
      for (const name of names) {
        const page = await fs.readFile(new URL(name, dir), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
        if (!page || !Array.isArray(page.rows)) continue;
        if (!headers.length && Array.isArray(page.headers)) headers = page.headers;
        for (const item of page.rows) rows.push(item);
      }
      range = range52wMetrics(headers, rows, range52wAdjusted(adjusted, row.ticker));
    }
    // the range keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    for (const key of Object.keys(old)) if (tail.indexOf(key) < 0 && !(key in range)) metrics[key] = old[key];
    Object.assign(metrics, range);
    for (const key of tail) if (key in old) metrics[key] = old[key];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </range-52w>

// <swing> shared block of .claude/tools/etfs/etf-std/swing.block.ts, applied by apply-block.ts: never edit it in one repo
// The formulas are those of investments/Stocks/scripts/metrics/swing.ts (screener plan 1.5 and 1.6), rewritten without
// top-level consts: the block sits after the top-level `await main()` of update-data.ts, so a const would not exist yet
// while main() runs. etf-std/blocks.test.ts runs both on one price set and expects identical output.
export type SwingDay = { date: string; close: number };

export type SwingMetrics = {
  athPrice: number | null; // highest close of the series
  athDate: string | null; // date of that close (the earliest one on a tie)
  athBasis: string | null; // which history the ATH covers: `daily closes since <first date>`
  pctFromAth: number | null; // (price / athPrice - 1) × 100
  volatility1y: number | null; // sample stdev of the last 252 daily log returns × √252 × 100
  sigmaFromMean60d: number | null; // (price - mean of the last 60 closes) / sample stdev of those closes
  high60d: number | null; // highest of the last 60 closes
  low60d: number | null; // lowest of the last 60 closes
};

/** The nine swing keys of an index row's `metrics`: pctFrom52wHigh plus SwingMetrics */
export type SwingRow = { pctFrom52wHigh: number | null } & SwingMetrics;

/** Sessions in a trading year: volatility1y uses this many daily returns (one more close) */
export function swingYearSessions(): number {
  return 252;
}

/** Closes behind sigmaFromMean60d, high60d and low60d */
export function swingWindow(): number {
  return 60;
}

function swingRoundTo(value: number, digits: number): number | null {
  if (!Number.isFinite(value)) return null;
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function swingIsPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Sample standard deviation (n - 1); null below 2 values or when every value is equal */
export function sampleStdev(values: number[]): number | null {
  if (values.length < 2) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  const mean = sum / values.length;
  let squares = 0;
  for (let i = 0; i < values.length; i += 1) squares += (values[i] - mean) * (values[i] - mean);
  const sd = Math.sqrt(squares / (values.length - 1));
  return sd > 0 && Number.isFinite(sd) ? sd : null;
}

/** (price / reference - 1) × 100, 2 decimals; null when a value is missing or not positive */
export function pctFrom(price: unknown, reference: unknown): number | null {
  return swingIsPositive(price) && swingIsPositive(reference) ? swingRoundTo((price / reference - 1) * 100, 2) : null;
}

/** pctFrom52wHigh = (price / week52High - 1) × 100 */
export function pctFrom52wHigh(price: unknown, week52High: unknown): number | null {
  return pctFrom(price, week52High);
}

/** Highest close and its first date; null for an empty series */
export function allTimeHigh(days: SwingDay[]): { price: number; date: string } | null {
  let best: SwingDay | null = null;
  for (let i = 0; i < days.length; i += 1) if (swingIsPositive(days[i].close) && (!best || days[i].close > best.close)) best = days[i];
  return best ? { price: best.close, date: best.date } : null;
}

/** Annualized volatility in percent from the last 252 daily log returns (253 closes); null with fewer closes */
export function volatility1y(closes: number[]): number | null {
  const sessions = swingYearSessions();
  if (closes.length < sessions + 1) return null;
  const tail = closes.slice(closes.length - sessions - 1);
  const returns: number[] = [];
  for (let i = 1; i < tail.length; i += 1) {
    if (!swingIsPositive(tail[i]) || !swingIsPositive(tail[i - 1])) return null;
    returns.push(Math.log(tail[i] / tail[i - 1]));
  }
  const sd = sampleStdev(returns);
  return sd === null ? null : swingRoundTo(sd * Math.sqrt(sessions) * 100, 2);
}

/** Distance of the price from the mean of the last 60 closes in sample standard deviations; null with fewer closes or no spread */
export function sigmaFromMean(price: unknown, closes: number[], window?: number): number | null {
  const size = window === undefined ? swingWindow() : window;
  if (!swingIsPositive(price) || closes.length < size) return null;
  const tail = closes.slice(closes.length - size);
  const sd = sampleStdev(tail);
  if (sd === null) return null;
  let sum = 0;
  for (let i = 0; i < tail.length; i += 1) sum += tail[i];
  return swingRoundTo((price - sum / tail.length) / sd, 2);
}

/** Every swing metric of one security. `price` is the last price (the last close when the quote has none) */
export function swingMetrics(days: SwingDay[], price: unknown): SwingMetrics {
  const closes = days.map((d) => d.close);
  const ath = allTimeHigh(days);
  const size = swingWindow();
  const tail = closes.length >= size ? closes.slice(closes.length - size) : [];
  return {
    athPrice: ath ? swingRoundTo(ath.price, 4) : null,
    athDate: ath ? ath.date : null,
    athBasis: ath ? `daily closes since ${days[0].date}` : null,
    pctFromAth: ath ? pctFrom(price, ath.price) : null,
    volatility1y: volatility1y(closes),
    sigmaFromMean60d: sigmaFromMean(price, closes),
    high60d: tail.length ? swingRoundTo(Math.max.apply(null, tail), 4) : null,
    low60d: tail.length ? swingRoundTo(Math.min.apply(null, tail), 4) : null,
  };
}

/** The nine swing keys, all null: a catalog-only row, a fund without a close series and a too short series carry this. */
export function swingEmpty(): SwingRow {
  return { pctFrom52wHigh: null, athPrice: null, athDate: null, athBasis: null, pctFromAth: null, volatility1y: null, sigmaFromMean60d: null, high60d: null, low60d: null };
}

/**
 * The days on the price scale of the last one, in date order (review B-21): Yahoo leaves some old prices unadjusted for a
 * split (Amplify TACK: 308.46 on 2026-04-17, 30.77 on 2026-04-20) and serves bad days (Tema CANC: 3.64 and 3.04, then
 * 24.71). Two neighbour closes more than 3 times apart are a change of scale, read from the last day back:
 * - prices that are back within 31 days are bad days: only those days go (VanEck HAP: 31.77, 7.73, 31.71)
 * - prices that do not come back are another scale: every day before the jump goes
 * - February 5 and 6 2018 stay: the inverse volatility funds really lost over 80% (ProShares SVXY)
 * - a gap of more than 31 days without prices is no jump, whatever the two closes are
 * Checked on 2026-12-24 on the Yahoo chart of all 2,733 funds: it changes XDEF, TACK, IBCA and CANC, each on a wrong price
 */
export function onOneScale<T extends { date: string; close: number }>(days: T[]): T[] {
  const list = (Array.isArray(days) ? days : []).filter((d) => d && typeof d.date === 'string' && swingIsPositive(d.close));
  list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const kept: T[] = [];
  let next: T | null = null, away = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const day = list[i];
    if (next) {
      const real = next.date === '2018-02-05' || next.date === '2018-02-06';
      const late = Date.parse(`${next.date}T00:00:00Z`) - Date.parse(`${day.date}T00:00:00Z`) > 31 * 86400000;
      if (away && late) break;
      const far = !real && !late && Math.max(day.close, next.close) / Math.min(day.close, next.close) > 3;
      away = far;
      if (far) continue;
    }
    kept.push(day);
    next = day;
  }
  return kept.reverse();
}

/** False when onOneScale cut more than 31 days off the start: a return since the first kept day is not one since inception */
export function scaleReachesStart(days: Array<{ date: string }>, kept: Array<{ date: string }>): boolean {
  return days.length > 0 && kept.length > 0 && Date.parse(`${kept[0].date}T00:00:00Z`) - Date.parse(`${days[0].date}T00:00:00Z`) <= 31 * 86400000;
}

/** Sorted by date, one close per date (the last one read wins), positive closes only. */
function swingSorted(days: SwingDay[]): SwingDay[] {
  const byDate: Record<string, number> = {};
  const dates: string[] = [];
  for (let i = 0; i < days.length; i += 1) {
    const day = days[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !swingIsPositive(day.close)) continue;
    if (!(day.date in byDate)) dates.push(day.date);
    byDate[day.date] = day.close;
  }
  dates.sort();
  return dates.map((date) => ({ date, close: byDate[date] }));
}

/**
 * The swing keys of one fund from its daily closes (any order). The price is the last close: every brand reads the same
 * kind of series, so a rerun on the same closes publishes the same values. pctFrom52wHigh compares it with the highest
 * close of the last 52 weeks (364 days up to the last close, the window of the range-52w block) of the same series.
 * Only the days on the price scale of the last close count (onOneScale), `athBasis` names the first of them.
 */
export function swingRow(days: SwingDay[]): SwingRow {
  const sorted = onOneScale(swingSorted(days));
  if (!sorted.length) return swingEmpty();
  const last = sorted[sorted.length - 1];
  const end = Date.UTC(Number(last.date.slice(0, 4)), Number(last.date.slice(5, 7)) - 1, Number(last.date.slice(8, 10)));
  const start = new Date(end - 364 * 86400000).toISOString().slice(0, 10);
  let high = 0;
  for (let i = 0; i < sorted.length; i += 1) if (sorted[i].date >= start && sorted[i].close > high) high = sorted[i].close;
  const metrics = swingMetrics(sorted, last.close);
  return {
    pctFrom52wHigh: pctFrom52wHigh(last.close, high), athPrice: metrics.athPrice, athDate: metrics.athDate, athBasis: metrics.athBasis, pctFromAth: metrics.pctFromAth,
    volatility1y: metrics.volatility1y, sigmaFromMean60d: metrics.sigmaFromMean60d, high60d: metrics.high60d, low60d: metrics.low60d,
  };
}

/**
 * The daily closes of a published history sheet: the `Close` column only (the split-adjusted, not dividend-adjusted Yahoo
 * close the history brands publish), the date column `Date`, else `As Of`, else the first header, read with calendarIso.
 * `rows` are objects keyed by header or arrays in header order. No `Close` column gives an empty list: NAV and issuer
 * market prices are not split-adjusted, those brands read the Yahoo chart instead (swingDaysFromChart).
 */
export function swingDaysFromHistory(headers: string[], rows: unknown[]): SwingDay[] {
  const list = Array.isArray(headers) ? headers.map((h) => String(h)) : [];
  if (list.indexOf('Close') < 0) return [];
  const dateHeader = list.indexOf('Date') >= 0 ? 'Date' : list.indexOf('As Of') >= 0 ? 'As Of' : list[0];
  const cell = (row: unknown, header: string): unknown => {
    if (Array.isArray(row)) return row[list.indexOf(header)];
    return row && typeof row === 'object' ? (row as Record<string, unknown>)[header] : undefined;
  };
  const out: SwingDay[] = [];
  const all = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < all.length; i += 1) {
    const raw = cell(all[i], 'Close');
    const text = typeof raw === 'number' ? String(raw) : String(raw === null || raw === undefined ? '' : raw).replace(/[$,\s]/g, '');
    const date = calendarIso(cell(all[i], dateHeader));
    if (!date || !/^\d+(\.\d+)?(e[-+]?\d+)?$/i.test(text)) continue;
    const close = Number(text);
    if (close > 0) out.push({ date, close });
  }
  return out;
}

/**
 * The daily closes of a Yahoo chart answer (swingChartUrl): `indicators.quote[0].close`, which Yahoo adjusts for splits
 * and not for dividends, dated by the UTC day of the timestamp (as in Stocks). Null when the answer has no result (unknown
 * ticker, error payload, not JSON) or bars other than daily (`meta.dataGranularity` not `1d`); missing closes are skipped.
 */
export function swingDaysFromChart(payload: unknown): SwingDay[] | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  const indicators = result.indicators as { quote?: Array<{ close?: unknown[] }> } | undefined;
  const quote = indicators && Array.isArray(indicators.quote) && indicators.quote[0] ? indicators.quote[0] : {};
  const closes = Array.isArray(quote.close) ? quote.close : [];
  const out: SwingDay[] = [];
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i], close = closes[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || !swingIsPositive(close)) continue;
    out.push({ date: new Date(stamp * 1000).toISOString().slice(0, 10), close });
  }
  return out;
}

/**
 * The Yahoo chart request of one fund: the whole daily history since listing. Explicit period1=0 and period2 (tomorrow), never
 * `range=max`: Yahoo answers `range=max&interval=1d` with weekly bars for a long history. The answer also carries the dividend
 * events (`events=div%7Csplit`) for the dividends block, so a tap on the same request serves both blocks.
 */
export function swingChartUrl(ticker: string, nowMs?: number): string {
  const period2 = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000) + 86400;
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=0&period2=${period2}&interval=1d&includePrePost=false&events=div%7Csplit`;
}

export type SwingOptions = {
  /**
   * Yahoo mode (brands whose history has no `Close` column): GETs swingChartUrl(ticker) through the brand's own fetch helper
   * (its timeouts, retries and headers) and returns the body text or parsed JSON. Without it the block reads the `Close`
   * column of the published history pages (history mode, no requests).
   */
  fetchChart?: (url: string, ticker: string) => Promise<unknown>;
  /** Yahoo mode: the tickers this run updated. Other rows keep their published swing keys. Default: every row with `dataFile` */
  tickers?: string[] | null;
  /** Yahoo mode: the previously published index rows; a fund whose chart failed or was not requested keeps their swing keys */
  previous?: unknown[] | null;
  /** Yahoo mode: parallel chart requests (the brand's CONCURRENCY), default 4 */
  concurrency?: number;
  /** Yahoo mode: one call per failed chart, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
};

/**
 * The index rows with the nine swing keys in every `metrics`. Call it on the final rows right after withRange52w, right
 * before index.json is written. The keys go in front of `returnsBasis` and `performanceAsOf`, which stay the last two keys.
 * - History mode (no `fetchChart`): from the `Close` column of each fund's published history pages
 *   (`funds/<T>/history/*.json` under `feedRoot`, the folder of index.json), so kept funds get the same values again
 * - Yahoo mode: from swingChartUrl for the funds of `tickers`; a failed or empty chart, a chart that starts more than 31
 *   days after the published `athBasis` date (a truncated `max` answer) and a fund not requested keep the swing keys
 *   published before (`previous`, else the row's own), so a failed source never changes a published fund
 * - A row without `dataFile` gets swingEmpty(); a row without a `metrics` object is left as it is
 */
export async function withSwing<T>(feedRoot: URL | string, funds: T[], options?: SwingOptions): Promise<T[]> {
  const opts: SwingOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const rows = list.map((fund) => fund as unknown as Record<string, unknown>);
  const keys = Object.keys(swingEmpty());
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const hasData = (row: Record<string, unknown>): boolean => !!row && typeof row === 'object' && !!row.metrics && typeof row.metrics === 'object' && typeof row.dataFile === 'string' && row.dataFile !== '';
  const published = (row: unknown): SwingRow | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    if (!metrics || typeof metrics !== 'object') return null;
    const out = swingEmpty() as unknown as Record<string, unknown>;
    for (let k = 0; k < keys.length; k += 1) {
      if (!(keys[k] in (metrics as Record<string, unknown>))) return null;
      out[keys[k]] = (metrics as Record<string, unknown>)[keys[k]];
    }
    return out as unknown as SwingRow;
  };
  const computed: Array<SwingRow | null> = rows.map(() => null);
  if (opts.fetchChart) {
    const fetchChart = opts.fetchChart;
    const before: Record<string, unknown> = {};
    const previous = Array.isArray(opts.previous) ? opts.previous : [];
    for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
    const wanted = Array.isArray(opts.tickers) ? opts.tickers.map((t) => String(t)) : null;
    const queue: number[] = [];
    for (let i = 0; i < rows.length; i += 1) if (hasData(rows[i]) && (!wanted || wanted.indexOf(tickerOf(rows[i])) >= 0)) queue.push(i);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const index = queue[next];
        next += 1;
        const ticker = tickerOf(rows[index]);
        try {
          const days = swingDaysFromChart(await fetchChart(swingChartUrl(ticker), ticker));
          if (!days || !days.length) throw new Error('Yahoo chart returned no daily closes');
          if (days.length > 1 && onOneScale(days).length < 2) throw new Error('Yahoo chart has one close on the current price scale');
          const row = swingRow(days);
          // a truncated `max` answer (Yahoo served 2 bars on 2026-10-29) never shrinks the ATH history: a series that starts
          // more than 31 days after the published one is a failed source
          const old = published(before[ticker]) || published(rows[index]);
          const since = old && typeof old.athBasis === 'string' ? /(\d{4}-\d{2}-\d{2})$/.exec(old.athBasis) : null;
          const first = days[0].date;
          if (since && first && Date.parse(`${first}T00:00:00Z`) - Date.parse(`${since[1]}T00:00:00Z`) > 31 * 86400000) throw new Error(`Yahoo chart starts ${first}, after the published history since ${since[1]}`);
          computed[index] = row;
        } catch (error) {
          if (opts.onError) opts.onError(ticker, error);
        }
      }
    };
    const lanes = Math.max(1, Math.min(queue.length || 1, Math.floor(Number(opts.concurrency) || 4)));
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < lanes; i += 1) workers.push(worker());
    await Promise.all(workers);
    for (let i = 0; i < rows.length; i += 1) {
      if (computed[i] || !hasData(rows[i])) continue;
      computed[i] = published(before[tickerOf(rows[i])]) || published(rows[i]);
    }
  } else {
    const fs = await import('node:fs/promises');
    const { pathToFileURL } = await import('node:url');
    const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
    for (let i = 0; i < rows.length; i += 1) {
      if (!hasData(rows[i])) continue;
      const dir = new URL(`${String(rows[i].dataFile).replace(/^\.\//, '').replace(/[^/]*$/, '')}history/`, root);
      const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /\.json$/.test(name)).sort();
      let headers: string[] = [];
      const sheet: unknown[] = [];
      for (const name of names) {
        const page = await fs.readFile(new URL(name, dir), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
        if (!page || !Array.isArray(page.rows)) continue;
        if (!headers.length && Array.isArray(page.headers)) headers = page.headers;
        for (const item of page.rows) sheet.push(item);
      }
      const days = swingDaysFromHistory(headers, sheet);
      // one close on the current price scale (a bad last day): the row keeps its published keys
      computed[i] = days.length > 1 && onOneScale(days).length < 2 ? published(rows[i]) : swingRow(days);
    }
  }
  const out: T[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(list[i]); continue; }
    const swing = (computed[i] || swingEmpty()) as unknown as Record<string, unknown>;
    // the swing keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    for (const key of Object.keys(old)) if (tail.indexOf(key) < 0 && keys.indexOf(key) < 0) metrics[key] = old[key];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = swing[keys[k]];
    for (const key of tail) if (key in old) metrics[key] = old[key];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </swing>

// <dividends> shared block of .claude/tools/etfs/etf-std/dividends.block.ts, applied by apply-block.ts: never edit it in one repo
// The formulas are those of investments/Stocks/scripts/update-data.ts `dividendMetrics` and scripts/metrics/dividends.ts
// `dividendHistory` and `forwardDividend` (since 2026-12-09: dividendRate = the last N regular payments, specials out, a cut at
// its new level; since 2026-12-24 a large payment of every year is in, review B-26), rewritten without top-level consts (the block sits after `await main()`). Two ETF differences: the listing
// year (year of `meta.firstTradeDate`) is dropped from the yearly sums, and the cut tolerance is 20% instead of 10% (also in the
// cut test of dividendForward).
// Source: the dividend events of the Yahoo daily chart (swingChartUrl, split adjusted), never the brand distributions.
// etf-std/blocks.test.ts runs this block and the Stocks functions on the same data and expects identical output.
export type DividendEvent = { date: string; amount: number };

/** A payment far above the `usual` one; yearly: as large about a year earlier too */
export type DividendSpecial = { date: string; amount: number; usual: number; yearly: boolean };

/** asOf: last daily bar; firstDay: first daily bar; listed: meta.firstTradeDate (null only in tests, then no year is dropped) */
export type DividendsChart = { asOf: string; firstDay: string; listed: string | null; events: DividendEvent[] };

/** The eight dividend keys of an index row's `metrics`, in key order */
export type DividendRow = {
  dividendRate: number | null; // the last N regular payments, specials out, a cut at its new level (dividendForward), 4 decimals
  dividendGrowth: number | null; // last complete calendar year against the year before, percent
  dividendGrowth3y: number | null; // yearly rate over 3 years, percent
  dividendGrowth5y: number | null; // yearly rate over 5 years, percent
  dividendStreak: number | null; // complete calendar years in a row with a higher sum than the base year
  dividendCut10y: boolean | null; // a confirmed cut in the last 10 complete calendar years
  paymentsPerYear: number | null; // the regular payments summed in dividendRate
  payFrequency: string | null; // weekly, monthly, quarterly, semiannual, annual or irregular (dividendPayFrequency)
};

/** A drop smaller than this share of the base year is ordinary fluctuation, not a cut (Stocks: 0.1) */
export function dividendCutTolerance(): number {
  return 0.2;
}

/** A year more than this factor above both neighbours is a special dividend or a shifted payment */
export function dividendSpikeFactor(): number {
  return 1.2;
}

/** Window of the cut flag in complete calendar years */
export function dividendCutWindowYears(): number {
  return 10;
}

/** Complete calendar years kept for the streak (plus the current partial year) */
export function dividendAnnualYears(): number {
  return 30;
}

/** The eight dividend keys, all null: a catalog-only row and a fund that never paid carry this */
export function dividendsEmpty(): DividendRow {
  return { dividendRate: null, dividendGrowth: null, dividendGrowth3y: null, dividendGrowth5y: null, dividendStreak: null, dividendCut10y: null, paymentsPerYear: null, payFrequency: null };
}

/** The first six keys: a row published before 2026-11-15 has only these, and still counts as published */
function dividendCoreKeys(): string[] {
  return ['dividendRate', 'dividendGrowth', 'dividendGrowth3y', 'dividendGrowth5y', 'dividendStreak', 'dividendCut10y'];
}

/** Calendar month index (year × 12 + month - 1) of an ISO date */
function dividendMonthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/**
 * Payments in the 365.25 days up to asOf and the payment frequency, first rule that matches:
 * no event in the window -> null; 40 events or more -> weekly; 11 calendar months or more, or the last 4 events of the whole
 * history in 4 consecutive calendar months with the newest in the window -> monthly; first bar less than 365 days before asOf
 * -> null (too young to tell); 3 to 5 months and 6 events or fewer -> quarterly; 2 months -> semiannual; 1 month -> annual;
 * else irregular. Months, not events, are counted: supplemental payments keep a monthly payer monthly, a December special
 * keeps a quarterly payer quarterly. `events` sorted by date (dividendsFromChart order)
 */
export function dividendPayFrequency(events: DividendEvent[], asOf: string, firstDay: string): { paymentsPerYear: number | null; payFrequency: string | null } {
  const list: DividendEvent[] = [];
  const all = Array.isArray(events) ? events : [];
  for (let i = 0; i < all.length; i += 1) {
    const event = all[i];
    if (event && typeof event.date === 'string' && typeof event.amount === 'number' && Number.isFinite(event.amount) && event.amount > 0) list.push(event);
  }
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const cutoff = new Date(asOfMs - 365.25 * 86400000).toISOString().slice(0, 10);
  const seen: Record<string, boolean> = {};
  let count = 0, months = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (!(list[i].date > cutoff)) continue;
    count += 1;
    const month = list[i].date.slice(0, 7);
    if (!seen[month]) { seen[month] = true; months += 1; }
  }
  if (!count) return { paymentsPerYear: null, payFrequency: null };
  let frequency: string | null;
  let lastFour = false;
  if (list.length >= 4 && list[list.length - 1].date > cutoff) {
    lastFour = true;
    for (let i = list.length - 3; i < list.length; i += 1) if (dividendMonthIndex(list[i].date) - dividendMonthIndex(list[i - 1].date) !== 1) lastFour = false;
  }
  const firstMs = Date.parse(`${firstDay}T00:00:00Z`);
  if (count >= 40) frequency = 'weekly';
  else if (months >= 11 || lastFour) frequency = 'monthly';
  else if (!Number.isFinite(firstMs) || asOfMs - firstMs < 365 * 86400000) frequency = null;
  else if (months >= 3 && months <= 5 && count <= 6) frequency = 'quarterly';
  else if (months === 2) frequency = 'semiannual';
  else if (months === 1) frequency = 'annual';
  else frequency = 'irregular';
  return { paymentsPerYear: count, payFrequency: frequency };
}

/** A payment above this factor times the median of the regular payments before it is a special dividend */
export function dividendSpecialFactor(): number {
  return 3;
}

/** The special test looks at up to this many regular payments before the event */
export function dividendSpecialLookback(): number {
  return 8;
}

/** Under this many regular payments before an event nothing is special */
export function dividendSpecialMinBase(): number {
  return 3;
}

/** Regular payments a year of a frequency (0 for irregular or unknown): the forward rate sums the payments of this many periods */
export function dividendPaymentsByFrequency(frequency: string | null): number {
  if (frequency === 'weekly') return 52;
  if (frequency === 'monthly') return 12;
  if (frequency === 'quarterly') return 4;
  if (frequency === 'semiannual') return 2;
  if (frequency === 'annual') return 1;
  return 0;
}

/** ISO date n calendar months before `iso`, the day clamped to the month's last day (Stocks scripts/metrics/ranges.ts minusMonths) */
export function dividendMinusMonths(iso: string, n: number): string {
  const parts = iso.split('-');
  const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
  const target = new Date(Date.UTC(y, m - 1 - n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function dividendDayMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function dividendByDate(a: DividendEvent, b: DividendEvent): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

/**
 * The payments split into regular ones and specials, both sorted by date (Stocks scripts/metrics/dividends.ts splitDividends).
 * A special is above dividendSpecialFactor() times `usual`, the median of the up to dividendSpecialLookback() regular payments
 * before it, and above that factor times the last regular payment, while neither neighbour event is above the first line too
 * (two in a row are a new level). Under dividendSpecialMinBase() regular payments before it nothing is special.
 * `yearly` (review B-26, 2026-12-24): a payment about a year earlier (within 31 days) was above that line too and at least the
 * special / the factor: a large payment of every December (VEA, VWO), counted in full by dividendForward, never a one-off
 */
export function dividendSplit(events: DividendEvent[]): { regular: DividendEvent[]; specials: DividendSpecial[] } {
  const list: DividendEvent[] = [];
  const all = Array.isArray(events) ? events : [];
  for (let i = 0; i < all.length; i += 1) {
    const event = all[i];
    if (event && typeof event.date === 'string' && typeof event.amount === 'number' && Number.isFinite(event.amount) && event.amount > 0) list.push(event);
  }
  list.sort(dividendByDate);
  const factor = dividendSpecialFactor();
  const regular: DividendEvent[] = [];
  const specials: DividendSpecial[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const event = list[i];
    const base = regular.slice(-dividendSpecialLookback()).map((e) => e.amount).sort((a, b) => a - b);
    if (base.length >= dividendSpecialMinBase()) {
      const mid = Math.floor(base.length / 2);
      const usual = base.length % 2 ? base[mid] : (base[mid - 1] + base[mid]) / 2;
      const above = (e: DividendEvent | undefined): boolean => !!e && e.amount > factor * usual;
      if (above(event) && event.amount > factor * regular[regular.length - 1].amount && !above(list[i - 1]) && !above(list[i + 1])) {
        const yearly = list.some((e) => Math.abs(dividendDayMs(event.date) - dividendDayMs(e.date) - 365.25 * 86400000) <= 31 * 86400000 && above(e) && event.amount <= factor * e.amount);
        specials.push({ date: event.date, amount: event.amount, usual, yearly });
        continue;
      }
    }
    regular.push(event);
  }
  return { regular, specials };
}

/**
 * The date the forward rate is counted at: asOf, or the last day a payment up to 31 days past the 12 calendar months was still
 * inside them while its successor (a payment about a year later, within 31 days) is not in the data yet (review B-26,
 * 2026-12-24: VEA pays most of the year on 2025-12-19 and the chart of 2026-12-24 has no December 2026). Without it the rate
 * falls for the days between the anniversary and the new payment. An irregular payer has no season to wait for, and
 * a payer silent for over 31 days more than its longest gap of the last year has stopped or skipped (ALIT, CVR): asOf
 */
export function dividendHeldAsOf(events: DividendEvent[], asOf: string, firstDay: string): string {
  const list = (Array.isArray(events) ? events : []).filter((e) => e && typeof e.date === 'string' && typeof e.amount === 'number' && Number.isFinite(e.amount) && e.amount > 0).sort(dividendByDate);
  const day = 86400000;
  const from = dividendMinusMonths(asOf, 12);
  const held = list.filter((e) => e.date <= from && dividendDayMs(from) - dividendDayMs(e.date) < 31 * day)[0];
  if (!held || dividendDayMs(list[list.length - 1].date) - dividendDayMs(held.date) >= (365.25 - 31) * day) return asOf;
  if (dividendPayFrequency(list, asOf, firstDay).payFrequency === 'irregular') return asOf;
  const last = dividendDayMs(list[list.length - 1].date);
  let gap = 0;
  for (let i = 1; i < list.length; i += 1) if (last - dividendDayMs(list[i].date) < (365.25 + 31) * day) gap = Math.max(gap, dividendDayMs(list[i].date) - dividendDayMs(list[i - 1].date));
  if (dividendDayMs(asOf) - last > gap + 31 * day) return asOf;
  return new Date(dividendDayMs(dividendMinusMonths(held.date, -12)) - day).toISOString().slice(0, 10);
}

/**
 * The yearly dividend per share behind dividendRate (Stocks scripts/metrics/dividends.ts forwardDividend, line by line; Q34 a,
 * 2026-12-09), from the regular payments: frequency from dividendPayFrequency of all payments, N by dividendPaymentsByFrequency;
 * a special with no regular payment within half a period counts as one of `usual`; while the newest regular payment is within
 * 1.5 periods of asOf the payments of the last N periods counted back from it (dates after newest - (N - 0.5) periods, never
 * before the 12 calendar months), and for quarterly and slower payers a cut (more than `tolerance` below the payment before it
 * and the same-season one a year earlier, every later payment still below its year-ago one) caps the older payments of the
 * window at the cut amount, except one above dividendSpecialFactor() times the payment before it whose year-ago payment was that
 * large too (VEA 2024-12 0.713 after 0.144, 2025-12 1.04 after 0.287: its December is large every year). A quarterly or
 * semiannual payer has such a cut only when it was steady: none of the last 3 years dipped (lower than both neighbours: more than
 * `tolerance` below the smaller one for a quarterly payer, below the larger one for a semiannual payer), and for a semiannual one
 * the payment before has a year-ago one: the small December of EZU (0.035
 * after 1.231, 0.326 after 1.043 two years earlier) says nothing about its June, the April of IBIE (0.062, then 0.670, 0.100)
 * nothing about its July (2026-12-25). An uneven payer has a cut only at a new level: its last two or more payments are all more
 * than `tolerance` below every payment of the 3 years before them (TACK 0.131, 0.096 after 0.68 to 1.61), the first of them is
 * the cut. Else (irregular, young, stopped) the regular payments in the exclusive 12 calendar months. The yearly
 * specials of the exclusive 12 calendar months come on top in full (less the `usual` already counted for one in place of a
 * regular payment), only the newer of two a year apart; the cut test never sees them. All of it is counted at dividendHeldAsOf
 */
export function dividendForward(events: DividendEvent[], lastDay: string, firstDay: string, tolerance?: number): { rate: number; paymentsPerYear: number | null; payFrequency: string | null } {
  const cutTolerance = tolerance === undefined ? dividendCutTolerance() : tolerance;
  const asOf = dividendHeldAsOf(events, lastDay, firstDay);
  const day = 86400000;
  const split = dividendSplit(events);
  const frequency = dividendPayFrequency(Array.isArray(events) ? events.slice().sort(dividendByDate) : [], asOf, firstDay).payFrequency;
  const n = dividendPaymentsByFrequency(frequency);
  const period = n ? (365.25 / n) * day : 0;
  const regular = split.regular.slice();
  const filled: Record<string, boolean> = {};
  if (n) {
    for (let s = 0; s < split.specials.length; s += 1) {
      const special = split.specials[s];
      let near = false;
      for (let i = 0; i < split.regular.length; i += 1) if (Math.abs(dividendDayMs(split.regular[i].date) - dividendDayMs(special.date)) <= period / 2) near = true;
      if (!near) { regular.push({ date: special.date, amount: special.usual }); filled[special.date] = true; }
    }
    regular.sort(dividendByDate);
  }
  const from = dividendMinusMonths(asOf, 12);
  const withYearly = (sum: number, counted: DividendEvent[]): { rate: number; paymentsPerYear: number | null; payFrequency: string | null } => {
    let rate = sum, count = counted.length;
    const yearly = split.specials.filter((e) => e.yearly && e.date > from && (!filled[e.date] || counted.some((c) => c.date === e.date)));
    for (let i = 0; i < yearly.length; i += 1) {
      if (yearly.some((e) => dividendDayMs(e.date) - dividendDayMs(yearly[i].date) > 300 * day)) continue;
      rate += yearly[i].amount - (filled[yearly[i].date] ? yearly[i].usual : 0);
      if (!filled[yearly[i].date]) count += 1;
    }
    return { rate, paymentsPerYear: count || null, payFrequency: frequency };
  };
  const newest = regular[regular.length - 1];
  if (n && newest && dividendDayMs(asOf) - dividendDayMs(newest.date) <= 1.5 * period) {
    const start = Math.max(dividendDayMs(newest.date) - (n - 0.5) * period, dividendDayMs(from));
    let first = regular.length - 1;
    while (first > 0 && dividendDayMs(regular[first - 1].date) > start) first -= 1;
    let cut = -1;
    if (n <= 4) {
      const below = (amount: number, base: number): boolean => amount < (1 - cutTolerance) * base - 1e-9;
      const paired = (i: number): boolean => i - n >= 0 && Math.abs(dividendDayMs(regular[i].date) - dividendDayMs(regular[i - n].date) - 365.25 * day) <= period / 2;
      const lower = (i: number): boolean => paired(i) && below(regular[i].amount, regular[i - n].amount);
      const dip = (i: number): boolean => regular[i].amount < Math.min(regular[i - 1].amount, regular[i + 1].amount) && below(regular[i].amount, (n === 4 ? Math.min : Math.max)(regular[i - 1].amount, regular[i + 1].amount));
      const steady = (i: number): boolean => {
        if (n === 1) return true;
        for (let j = Math.max(1, i - 3 * n + 1); j < i - 1; j += 1) if (dip(j)) return false;
        return n === 4 || paired(i - 1);
      };
      const level = (): number => {
        for (let j = regular.length - 2; j >= first && paired(j); j -= 1) {
          let low = Infinity, high = 0;
          for (let k = Math.max(0, j - 3 * n); k < j; k += 1) low = Math.min(low, regular[k].amount);
          for (let k = j; k < regular.length; k += 1) high = Math.max(high, regular[k].amount);
          if (below(high, low)) return j;
        }
        return -1;
      };
      for (let i = regular.length - 1; i >= first && i >= 1; i -= 1) {
        if (filled[regular[i].date]) continue;
        if (!lower(i)) break;
        if (below(regular[i].amount, regular[i - 1].amount)) { cut = steady(i) ? i : level(); break; }
      }
    }
    let rate = 0;
    const jump = (i: number): boolean => i >= 1 && regular[i].amount > dividendSpecialFactor() * regular[i - 1].amount;
    const seasonal = (i: number): boolean => jump(i) && jump(i - n) && Math.abs(dividendDayMs(regular[i].date) - dividendDayMs(regular[i - n].date) - 365.25 * day) <= period / 2;
    for (let i = first; i < regular.length; i += 1) rate += i < cut && !seasonal(i) ? Math.min(regular[i].amount, regular[cut].amount) : regular[i].amount;
    return withYearly(rate, regular.slice(first));
  }
  const recent = regular.filter((e) => e.date > from);
  return withYearly(recent.reduce((sum, e) => sum + e.amount, 0), recent);
}

function dividendRoundTo(value: number, digits: number): number | null {
  if (!Number.isFinite(value)) return null;
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function dividendIsoDay(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** Unrounded sums by calendar year, years after `listedYear` only; `years` newest first */
function dividendYearSums(events: DividendEvent[], listedYear?: number | null): { years: number[]; sums: Record<number, number> } {
  const sums: Record<number, number> = {};
  const years: number[] = [];
  const list = Array.isArray(events) ? events : [];
  for (let i = 0; i < list.length; i += 1) {
    const event = list[i];
    if (!event || typeof event.date !== 'string' || typeof event.amount !== 'number' || !Number.isFinite(event.amount) || event.amount <= 0) continue;
    const year = Number(event.date.slice(0, 4));
    if (!Number.isFinite(year)) continue;
    if (typeof listedYear === 'number' && Number.isFinite(listedYear) && year <= listedYear) continue;
    if (!(year in sums)) { sums[year] = 0; years.push(year); }
    sums[year] += event.amount;
  }
  years.sort((a, b) => b - a);
  return { years, sums };
}

/**
 * The Yahoo daily chart answer (text or parsed JSON) as dividend events. Null (a failed source) when there is no result, the
 * bars are not daily, there is no finite timestamp, `meta.firstTradeDate` is missing (completeness unproven) or the first bar
 * is more than 31 days after it (a truncated answer). Missing `events.dividends` is an honest empty list
 */
export function dividendsFromChart(payload: unknown): DividendsChart | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  let first = Infinity, last = -Infinity;
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp)) continue;
    if (stamp < first) first = stamp;
    if (stamp > last) last = stamp;
  }
  if (first === Infinity) return null;
  const listed = meta.firstTradeDate;
  if (typeof listed !== 'number' || !Number.isFinite(listed)) return null;
  if (first - listed > 31 * 86400) return null;
  const events: DividendEvent[] = [];
  const raw = result.events && typeof result.events === 'object' ? (result.events as Record<string, unknown>).dividends : null;
  if (raw && typeof raw === 'object') {
    const keys = Object.keys(raw);
    for (let i = 0; i < keys.length; i += 1) {
      const item = (raw as Record<string, unknown>)[keys[i]];
      if (!item || typeof item !== 'object') continue;
      const amount = (item as Record<string, unknown>).amount, when = (item as Record<string, unknown>).date;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue;
      const seconds = typeof when === 'number' && Number.isFinite(when) ? when : Number(keys[i]);
      if (!Number.isFinite(seconds)) continue;
      events.push({ date: dividendIsoDay(seconds), amount });
    }
  }
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { asOf: dividendIsoDay(last), firstDay: dividendIsoDay(first), listed: dividendIsoDay(listed), events };
}

/** Calendar-year sums newest first, years after the listing year and within the last 30 complete years, 4 decimals (the current partial year included) */
export function dividendAnnual(events: DividendEvent[], asOf: string, listedYear?: number | null): Array<{ year: number; dps: number }> {
  const complete = Number(String(asOf).slice(0, 4)) - 1;
  const totals = dividendYearSums(events, listedYear);
  const out: Array<{ year: number; dps: number }> = [];
  for (let i = 0; i < totals.years.length; i += 1) {
    const year = totals.years[i];
    if (year > complete - dividendAnnualYears()) out.push({ year, dps: dividendRoundTo(totals.sums[year], 4) || 0 });
  }
  return out;
}

/**
 * Streak of yearly increases and the 10-year cut flag (Stocks scripts/metrics/dividends.ts, line by line): a year is compared
 * with its base (the year before, or the year before a spike), a cut is a drop of more than `tolerance` that the next complete
 * year does not recover, a year without payment after a paying year is a cut, years before the first payment are unknown
 */
export function dividendHistory(annual: Array<{ year: number; dps: number }>, asOf: string, tolerance?: number): { dividendStreak: number | null; dividendCut10y: boolean | null } {
  const cutTolerance = tolerance === undefined ? dividendCutTolerance() : tolerance;
  const spike = dividendSpikeFactor();
  const none = { dividendStreak: null, dividendCut10y: null };
  const lastYear = Number(String(asOf).slice(0, 4));
  if (!Number.isFinite(lastYear) || !annual.length) return none;
  const complete = lastYear - 1; // the current calendar year is partial
  const byYear: Record<number, number> = {};
  let first = Infinity;
  annual.forEach((a) => {
    if (!Number.isFinite(a.year) || !Number.isFinite(a.dps) || a.dps <= 0 || a.year > complete) return;
    byYear[a.year] = (byYear[a.year] === undefined ? 0 : byYear[a.year]) + a.dps;
    first = Math.min(first, a.year);
  });
  if (first === Infinity) return none;
  /** dps of a year, 0 for a year without payments after the first one, null before it */
  const dps = (y: number): number | null => (y < first ? null : byYear[y] === undefined ? 0 : byYear[y]);
  const base = (y: number): number | null => {
    const prev = dps(y - 1), before = dps(y - 2), cur = dps(y);
    if (prev === null) return null;
    if (before !== null && before > 0 && cur !== null && prev > spike * before && prev > spike * cur) return before;
    return prev;
  };
  const isCut = (y: number): boolean => {
    const b = base(y), cur = dps(y);
    if (b === null || cur === null || b <= 0 || cur >= (1 - cutTolerance) * b) return false;
    const next = y < complete ? dps(y + 1) : null;
    return next === null || next < (1 - cutTolerance) * b;
  };
  let paidInWindow = false;
  let cut = false;
  for (let y = complete - dividendCutWindowYears() + 1; y <= complete; y += 1) {
    const now = dps(y), prev = dps(y - 1);
    if ((now === null ? 0 : now) > 0 || (prev === null ? 0 : prev) > 0) paidInWindow = true;
    if (isCut(y)) cut = true;
  }
  let streak: number | null = null;
  const last = dps(complete);
  if ((last === null ? 0 : last) > 0) {
    streak = 0;
    for (let y = complete; ; y -= 1) {
      const b = base(y), cur = dps(y);
      if (b === null || cur === null || !(b > 0) || !(cur > b)) break;
      streak += 1;
    }
  }
  return { dividendStreak: streak, dividendCut10y: paidInWindow ? cut : null };
}

/**
 * The chart of one fund with `listed` set to the day the listing year rule works from: the earlier of meta.firstTradeDate and
 * the first bar. When that day is in the first five days of January and a date the provider knows (`inceptionDate`,
 * `inceptionDateFundPage`) is in an earlier calendar year, the fund traded before and the year is complete, so it is kept.
 * A fund converted or moved mid-year still loses that year: the chart has only a part of it
 */
export function dividendListedChart(chart: DividendsChart, row: unknown): DividendsChart {
  if (!chart.listed) return chart;
  const day = chart.firstDay && chart.firstDay < chart.listed ? chart.firstDay : chart.listed;
  const year = Number(day.slice(0, 4));
  const source = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
  // the date is ISO in two brands and text such as `Dec 31 2018` in the others: only its year is read
  const older = [source.inceptionDate, source.inceptionDateFundPage].some((known) => {
    const match = typeof known === 'string' ? /\b(?:19|20)\d{2}\b/.exec(known) : null;
    return match !== null && Number(match[0]) < year;
  });
  return { ...chart, listed: older && day.slice(5) <= '01-05' ? `${year - 1}-12-31` : day };
}

/** The eight keys of one fund from its chart: no wall clock, so a rerun on the same answer gives the same values */
export function dividendRow(chart: DividendsChart, tolerance?: number): DividendRow {
  const listedYear = chart.listed ? Number(chart.listed.slice(0, 4)) : null;
  const events = Array.isArray(chart.events) ? chart.events : [];
  const complete = Number(String(chart.asOf).slice(0, 4)) - 1; // the current calendar year is partial
  const totals = dividendYearSums(events, listedYear);
  const dps = (y: number): number | null => (y in totals.sums ? totals.sums[y] : null);
  const growth = (back: number): number | null => {
    const a = dps(complete), b = dps(complete - back);
    if (a === null || b === null || b <= 0) return null;
    return dividendRoundTo((back === 1 ? a / b - 1 : Math.pow(a / b, 1 / back) - 1) * 100, 2);
  };
  const history = dividendHistory(dividendAnnual(events, chart.asOf, listedYear), chart.asOf, tolerance);
  const payments = dividendForward(events, chart.asOf, chart.firstDay, tolerance);
  return {
    dividendRate: payments.rate > 0 ? dividendRoundTo(payments.rate, 4) : null,
    dividendGrowth: growth(1), dividendGrowth3y: growth(3), dividendGrowth5y: growth(5),
    dividendStreak: history.dividendStreak, dividendCut10y: history.dividendCut10y,
    paymentsPerYear: payments.paymentsPerYear, payFrequency: payments.payFrequency,
  };
}

/**
 * Wraps the brand fetch that withSwing uses (Yahoo-mode brands): every answer also fills `seen[ticker]` with its parsed
 * dividend events (null for an incomplete chart), the payload goes back untouched; a rejected fetch stores nothing
 */
export function dividendsTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, DividendsChart | null> } {
  const seen: Record<string, DividendsChart | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      seen[ticker] = dividendsFromChart(payload);
      return payload;
    },
  };
}

/** Own-request mode: the run stops taking new funds this long after it started (the soft deadline of every brand, etf-updater-contract) */
export function dividendSoftDeadlineMs(): number {
  return 25 * 60000;
}

/** Own-request mode: the requests get at least this long, also when the fund loop already reached the soft deadline (old fixed budget: 150 s) */
export function dividendMinBudgetMs(): number {
  return 60000;
}

/**
 * The published refresh date of each fund's Yahoo chart: `asOf` of its ranges.json entry, else of its candles.json entry (both
 * are written from the same request as the dividends in own-request mode); a fund in neither file is absent. A missing or
 * broken file counts as empty
 */
export async function dividendRefreshDates(feedRoot: URL | string): Promise<Record<string, string>> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const out: Record<string, string> = {};
  const files = [['ranges.json', 'ranges'], ['candles.json', 'candles']];
  for (let f = 0; f < files.length; f += 1) {
    const text = await fs.readFile(new URL(files[f][0], root), 'utf8').catch(() => '');
    let doc: unknown = null;
    try { doc = text ? JSON.parse(text) : null; } catch (_) { doc = null; }
    const entries = doc && typeof doc === 'object' ? (doc as Record<string, unknown>)[files[f][1]] : null;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const tickers = Object.keys(entries);
    for (let i = 0; i < tickers.length; i += 1) {
      const entry = (entries as Record<string, unknown>)[tickers[i]];
      const asOf = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).asOf : null;
      if (!(tickers[i] in out) && typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) out[tickers[i]] = asOf;
    }
  }
  return out;
}

/**
 * Own-request mode: the order of the requests, oldest refresh first (dividendRefreshDates; a fund without a date before every
 * dated one), equal dates in row order. A budget cut then leaves the most recently refreshed funds for the next run, so every
 * fund is reached within a few runs (review EB3: "dividend keys null first" put the non-paying funds in front of every run
 * and Goldman-Sachs read the same 77 of 200 funds run after run)
 */
export function dividendQueueOrder(tickers: string[], refreshed: Record<string, string>): number[] {
  const order: number[] = [];
  for (let i = 0; i < tickers.length; i += 1) order.push(i);
  const dateOf = (i: number): string => (Object.prototype.hasOwnProperty.call(refreshed, tickers[i]) ? refreshed[tickers[i]] : '');
  order.sort((a, b) => {
    const da = dateOf(a), db = dateOf(b);
    return da < db ? -1 : da > db ? 1 : a - b;
  });
  return order;
}

/**
 * The indicated yield in % (review B-20, 2026-12-24): the yearly regular payments per share (`dividendRate`) / the last close, both
 * from the same split adjusted Yahoo history, so one special or old payment is never multiplied by a frequency. A yearly payer
 * whose newest payment is not in that history yet (no rate, or a `held` one of dividendHeldAsOf): the brand's own latest payment,
 * as paid. Null without a close, without a payment in the 12 months before `feedDay` (the newest bar of the feed) or when the
 * fund's own last bar is older than that
 */
export function dividendIndicatedYield(row: Record<string, unknown>, feedDay: string, held?: boolean): number | null {
  const metrics = (row.metrics && typeof row.metrics === 'object' ? row.metrics : {}) as Record<string, unknown>;
  const close = metrics.range52wClose, asOf = calendarIso(metrics.range52wAsOf);
  if (typeof close !== 'number' || !Number.isFinite(close) || close <= 0 || !calendarIso(feedDay)) return null;
  const from = dividendMinusMonths(feedDay, 12);
  if (asOf && asOf <= from) return null;
  let rate = typeof metrics.dividendRate === 'number' && metrics.dividendRate > 0 ? metrics.dividendRate : null;
  const own = row.distributions && typeof row.distributions === 'object' ? row.distributions as Record<string, unknown> : null;
  if ((rate === null || held) && own &&/^(annual|yearly)/i.test(String(own.frequency || ''))) {
    const date = calendarIso(own.exDate), amount = Number(String(own.dividend === null || own.dividend === undefined ? '' : own.dividend).replace(/[$,\s]/g, ''));
    if (date && date > from && Number.isFinite(amount) && amount > 0) rate = amount;
  }
  return rate === null ? null : dividendRoundTo((rate / close) * 100, 2);
}

/** What stands behind an indicated yield; it starts with "indicated", which the brands map to the code of the basis */
export function dividendIndicatedKind(value: number | null): string {
  return value === null ? 'indicated yield not computable: no regular distribution in the last 12 months of the price history'
    : 'indicated yield computed by the updater: regular distributions of a year / last close (special and old distributions left out)';
}

/**
 * Puts the indicated yield into one published object (an index row, its `metrics`, a meta.json or its `yields`): the figure under
 * each name the brands use, its text, code and kind. Only a number is replaced. `official`: the fund has an official yield, so
 * only the separate indicated figure (ProShares, VanEck, SPDR) changes
 */
export function dividendSetIndicated(target: unknown, value: number | null, official: boolean): void {
  if (!target || typeof target !== 'object') return;
  const item = target as Record<string, unknown>;
  const before = item.dividendYield, effective = item.effectiveYield;
  const names = official ? ['indicatedYield', 'indicatedDividendYield'] : ['indicatedYield', 'indicatedDividendYield', 'dividendYield', 'effectiveYield'];
  // SP-Funds and WisdomTree publish the same figure as distributionRate
  if (!official && typeof before === 'number' && item.distributionRate === before) item.distributionRate = value;
  for (let i = 0; i < names.length; i += 1) {
    if (typeof item[names[i]] !== 'number') continue;
    item[names[i]] = value;
    if (`${names[i]}Text` in item) item[`${names[i]}Text`] = value === null ? '—' : `${value.toFixed(2)}%`;
  }
  if (official) return;
  if (typeof before === 'number') {
    if (typeof item.dividendYieldKind === 'string') item.dividendYieldKind = dividendIndicatedKind(value);
    if (typeof item.dividendYieldBasisText === 'string') item.dividendYieldBasisText = dividendIndicatedKind(value);
  }
  if (typeof effective === 'number' && typeof item.effectiveYieldBasis === 'string') item.effectiveYieldBasis = dividendIndicatedKind(value);
  if (value !== null) return;
  const codes = ['dividendYieldBasis', 'dividendYieldSource', 'effectiveYieldBasisCode'];
  for (let i = 0; i < codes.length; i += 1) if (item[codes[i]] === 'indicated') item[codes[i]] = null;
  const flags = ['dividendYieldComputed', 'effectiveYieldComputed'];
  for (let i = 0; i < flags.length; i += 1) if (item[flags[i]] === true) item[flags[i]] = false;
}

/**
 * Fresh meta.json objects that dividendHeldMeta kept back from the fund loop's write, by file URL; dividendWriteIndicated uses them
 * up. Kept on the function itself: a top-level const would not exist yet while the `await main()` above this block runs
 */
function dividendHeld(): Record<string, Record<string, unknown>> {
  const store = dividendHeld as unknown as { files?: Record<string, Record<string, unknown>> };
  if (!store.files) store.files = {};
  return store.files;
}

/** Sorted JSON of a meta.json without its time stamps: equal texts mean the same published content */
function dividendMetaText(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === 'generatedAt' || key === 'catalogReadAt' || key === 'savedAt') return undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const sorted: Record<string, unknown> = {}, names = Object.keys(item).sort();
    for (let i = 0; i < names.length; i += 1) sorted[names[i]] = (item as Record<string, unknown>)[names[i]];
    return sorted;
  });
}

/** The indicated figure in every part of a meta.json that can carry it */
function dividendSetMeta(meta: Record<string, unknown>, value: number | null, official: boolean): void {
  dividendSetIndicated(meta, value, official);
  dividendSetIndicated(meta.yields, value, official);
  dividendSetIndicated(meta.metrics, value, official);
}

/**
 * Wraps the meta in the fund loop's write: `writeIfChanged(file, await dividendHeldMeta(file, meta))`. The loop knows only its own
 * indicated figure, withDividends puts the final one in later; without this every run would write the file twice and give an
 * unchanged fund a new time stamp. When the published file differs from `meta` in that figure alone, the published content is
 * returned (nothing to write) and `meta` waits for dividendWriteIndicated, which writes it if the final figure moved
 */
export async function dividendHeldMeta<T>(file: URL | string, meta: T): Promise<T> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const url = file instanceof URL ? file : pathToFileURL(file);
  delete dividendHeld()[url.href];
  let published: Record<string, unknown> | null = null;
  try { published = JSON.parse(await fs.readFile(url, 'utf8')); } catch (_) { published = null; }
  if (!published || typeof published !== 'object' || Array.isArray(published)) return meta;
  const text = dividendMetaText(published);
  if (dividendMetaText(meta) === text) return meta;
  const parts = [published.yields, published.metrics, published];
  const names = ['indicatedYield', 'indicatedDividendYield', 'dividendYield', 'effectiveYield'];
  for (let n = 0; n < names.length; n += 1) {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] as Record<string, unknown> | null | undefined;
      if (!part || typeof part !== 'object' || !(names[n] in part)) continue;
      const value = part[names[n]];
      if (value !== null && typeof value !== 'number') continue;
      for (let k = 0; k < 2; k += 1) {
        const settled = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
        dividendSetMeta(settled, value, k === 1);
        if (dividendMetaText(settled) !== text) continue;
        dividendHeld()[url.href] = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
        return published as unknown as T;
      }
    }
  }
  return meta;
}

/**
 * The same figure in the fund's published meta.json (`dataFile` under `feedRoot`), which the fund loop wrote before the rate was
 * known, or the meta that dividendHeldMeta kept back. The file keeps its indent and is written only when its content changes; a
 * missing or broken file is left alone
 */
export async function dividendWriteIndicated(feedRoot: URL | string, dataFile: string, value: number | null, official: boolean): Promise<boolean> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL(dataFile, root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let meta: Record<string, unknown> | null = null;
  try { meta = text ? JSON.parse(text) : null; } catch (_) { meta = null; }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const held = dividendHeld()[file.href];
  delete dividendHeld()[file.href];
  const published = held ? dividendMetaText(meta) : '';
  if (held) meta = held;
  dividendSetMeta(meta, value, official);
  if (held && dividendMetaText(meta) === published) return false;
  const indent = /^\{\r?\n( +)/.exec(text);
  const next = JSON.stringify(meta, null, indent ? indent[1].length : 0) + (text.slice(-1) === '\n' ? '\n' : '');
  if (next === text) return false;
  const temporary = new URL(`${file.href}.tmp-${process.pid}`);
  await fs.writeFile(temporary, next);
  await fs.rename(temporary, file);
  return true;
}

export type DividendsOptions = {
  /** Tap mode: `dividendsTap(...).seen` of the swing request */
  charts?: Record<string, DividendsChart | null>;
  /** Own-request mode: GETs swingChartUrl(ticker) through the brand's own Yahoo fetch, returns the body text or parsed JSON */
  fetchChart?: (url: string, ticker: string) => Promise<unknown>;
  /** Own-request mode: the funds this run updated; always pass it (`[]` under SKIP_YAHOO) */
  tickers?: string[] | null;
  /** The previously published index rows: a fund that is not recomputed keeps their dividend keys */
  previous?: unknown[] | null;
  /** Own-request mode: parallel chart requests, default 4 */
  concurrency?: number;
  /** Own-request mode: time for all requests (tests); default the time left to `deadlineAt`, at least dividendMinBudgetMs() */
  budgetMs?: number;
  /** Own-request mode: epoch ms of the run's soft deadline; default process start + dividendSoftDeadlineMs() */
  deadlineAt?: number;
  /** One call per failed chart, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** The budget line, printed whenever the budget leaves funds unread (default console.warn: visible without VERBOSE) */
  log?: (line: string) => void;
};

/**
 * The index rows with the eight dividend keys in every `metrics`, after the swing keys and before `returnsBasis` and
 * `performanceAsOf`. Wired once: `withDividends(feedRoot, await withSwing(...), options)`.
 * - Tap mode (`charts`): a fund with a complete chart gets fresh keys, an incomplete chart is reported and keeps the published keys
 * - Own-request mode (`fetchChart`): one swingChartUrl request per fund of `tickers`, oldest refresh first (dividendQueueOrder over
 *   the published ranges.json and candles.json of `feedRoot`), until the soft deadline (`deadlineAt`, at least dividendMinBudgetMs());
 *   funds left unread keep their published keys and are named in one `[ dividend  ]` budget line through `log`
 * - A fund whose dividendYieldBasis is `indicated` gets dividendIndicatedYield in the row and in its meta.json
 * - A failed source never changes a published fund (`previous`, else the row's own keys); a row without `dataFile` gets
 *   dividendsEmpty(); a row without a `metrics` object is left as it is
 */
export async function withDividends<T>(feedRoot: URL | string, funds: T[], options?: DividendsOptions): Promise<T[]> {
  const opts: DividendsOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const rows = list.map((fund) => fund as unknown as Record<string, unknown>);
  const keys = Object.keys(dividendsEmpty());
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const hasData = (row: Record<string, unknown>): boolean => !!row && typeof row === 'object' && !!row.metrics && typeof row.metrics === 'object' && typeof row.dataFile === 'string' && row.dataFile !== '';
  const core = dividendCoreKeys();
  // published = the six keys of 2026-11-14 present; paymentsPerYear and payFrequency are null until a fresh chart fills them
  const own = (row: unknown): DividendRow | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    if (!metrics || typeof metrics !== 'object') return null;
    for (let k = 0; k < core.length; k += 1) if (!(core[k] in (metrics as Record<string, unknown>))) return null;
    const out = dividendsEmpty() as unknown as Record<string, unknown>;
    for (let k = 0; k < keys.length; k += 1) {
      if (keys[k] in (metrics as Record<string, unknown>)) out[keys[k]] = (metrics as Record<string, unknown>)[keys[k]];
    }
    return out as unknown as DividendRow;
  };
  const before: Record<string, unknown> = {};
  const previous = Array.isArray(opts.previous) ? opts.previous : [];
  for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
  const published = (row: Record<string, unknown>): DividendRow => own(before[tickerOf(row)]) || own(row) || dividendsEmpty();
  const computed: Array<DividendRow | null> = rows.map(() => null);
  const held: boolean[] = [];
  const isHeld = (chart: DividendsChart): boolean => dividendHeldAsOf(chart.events, chart.asOf, chart.firstDay) !== chart.asOf;
  const report = (ticker: string, error: unknown): void => { if (opts.onError) opts.onError(ticker, error); };
  if (opts.charts && typeof opts.charts === 'object') {
    const charts = opts.charts;
    for (let i = 0; i < rows.length; i += 1) {
      if (!hasData(rows[i])) continue;
      const ticker = tickerOf(rows[i]);
      if (!Object.prototype.hasOwnProperty.call(charts, ticker)) continue;
      const chart = charts[ticker];
      if (chart) { computed[i] = dividendRow(dividendListedChart(chart, rows[i])); held[i] = isHeld(chart); }
      else report(ticker, new Error('Yahoo chart is not a complete daily history'));
    }
  } else if (opts.fetchChart) {
    const fetchChart = opts.fetchChart;
    const wanted = Array.isArray(opts.tickers) ? opts.tickers.map((t) => String(t)) : null;
    const picked: number[] = [];
    for (let i = 0; i < rows.length; i += 1) if (hasData(rows[i]) && !(wanted && wanted.indexOf(tickerOf(rows[i])) < 0)) picked.push(i);
    const refreshed = await dividendRefreshDates(feedRoot);
    const queue = dividendQueueOrder(picked.map((i) => tickerOf(rows[i])), refreshed).map((k) => picked[k]);
    const started = Date.now();
    const deadlineAt = opts.deadlineAt !== undefined && Number.isFinite(Number(opts.deadlineAt)) ? Number(opts.deadlineAt) : started - process.uptime() * 1000 + dividendSoftDeadlineMs();
    const budget = opts.budgetMs !== undefined && Number.isFinite(Number(opts.budgetMs)) ? Math.max(0, Number(opts.budgetMs)) : Math.max(dividendMinBudgetMs(), deadlineAt - started);
    let next = 0, spent = false;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        if (Date.now() - started >= budget) { spent = true; return; }
        const index = queue[next];
        next += 1;
        const ticker = tickerOf(rows[index]);
        try {
          const chart = dividendsFromChart(await fetchChart(swingChartUrl(ticker), ticker));
          if (!chart) throw new Error('Yahoo chart is not a complete daily history');
          computed[index] = dividendRow(dividendListedChart(chart, rows[index]));
          held[index] = isHeld(chart);
        } catch (error) {
          report(ticker, error);
        }
      }
    };
    const lanes = Math.max(1, Math.min(queue.length || 1, Math.floor(Number(opts.concurrency) || 4)));
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < lanes; i += 1) workers.push(worker());
    await Promise.all(workers);
    if (spent) {
      const left = queue.slice(next).map((i) => tickerOf(rows[i]));
      const line = `[ ${'dividend'.padEnd(9)} ] budget of ${Math.round(budget / 1000)} s reached: ${left.length} of ${queue.length} funds not read this run (oldest refresh first next run), their published dividend metrics and chart data kept: ${left.slice(0, 10).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''}`;
      (opts.log || ((text: string) => console.warn(text)))(line);
    }
  }
  const out: T[] = [];
  let feedDay = '';
  for (let i = 0; i < rows.length; i += 1) {
    const bars = rows[i] && typeof rows[i] === 'object' ? rows[i].metrics as Record<string, unknown> | null : null;
    const day = bars && typeof bars === 'object' ? calendarIso(bars.range52wAsOf) : null;
    if (day && day > feedDay) feedDay = day;
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(list[i]); continue; }
    const values = (hasData(row) ? computed[i] || published(row) : dividendsEmpty()) as unknown as Record<string, unknown>;
    // the dividend keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    const oldKeys = Object.keys(old);
    for (let k = 0; k < oldKeys.length; k += 1) if (tail.indexOf(oldKeys[k]) < 0 && keys.indexOf(oldKeys[k]) < 0) metrics[oldKeys[k]] = old[oldKeys[k]];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = values[keys[k]];
    for (let k = 0; k < tail.length; k += 1) if (tail[k] in old) metrics[tail[k]] = old[tail[k]];
    const done: Record<string, unknown> = { ...row, metrics };
    if (hasData(row)) {
      const official = metrics.dividendYieldBasis !== 'indicated';
      const indicated = dividendIndicatedYield(done, feedDay, held[i]);
      dividendSetIndicated(metrics, indicated, official);
      dividendSetIndicated(done, indicated, official);
      await dividendWriteIndicated(feedRoot, String(row.dataFile), indicated, official);
    }
    out.push(done as unknown as T);
  }
  return out;
}
// </dividends>

// <benchmark> shared block of .claude/tools/etfs/etf-std/benchmark.block.ts, applied by apply-block.ts: never edit it in one repo
// Fund against SPY and QQQ from the Yahoo daily chart the swing and dividends blocks already request (plan
// .claude/docs/open-items/etf-benchmark-screeners-plan.md, section 3.1): `close` (split adjusted) for price metrics,
// `adjclose` (dividend and split adjusted) for total-return metrics. Two benchmark requests per run, kept in memory.
// No top-level consts (the block sits after `await main()`), no wall clock in any formula: a rerun on the same answers
// gives the same values. Horizons start on the calendar date H years before the last bar (Feb 29 -> Feb 28); Stocks
// `priceReturns` steps back H × 365.25 days, so the two pick the same bar unless a bar sits on the day in between.
// `fromStart: false`: days on another price scale were cut off the start (onOneScale), so there is no return since inception.
export type BenchSeries = { dates: string[]; close: number[]; adj: number[]; fromStart?: boolean };

/** The 32 benchmark keys of an index row's `metrics`, in key order; a key left out means "keep the published value" */
export type BenchmarkRow = Record<string, number | string | null>;

/** { SPY, QQQ }: null for a benchmark whose chart failed this run */
export type Benchmarks = Record<string, BenchSeries | null>;

export function benchmarkTickers(): string[] {
  return ['SPY', 'QQQ'];
}

/** 'SPY' -> 'Spy', 'QQQ' -> 'Qqq': the key suffix of a benchmark */
export function benchmarkSuffix(ticker: string): string {
  const t = String(ticker).toUpperCase();
  return t.charAt(0) + t.slice(1).toLowerCase();
}

/** Horizons in years of perf, maxDrawdown and vs */
function benchHorizons(): number[] {
  return [1, 3, 5, 10];
}

/** The eleven keys of one benchmark, in key order */
function benchKeysOf(ticker: string): string[] {
  const b = benchmarkSuffix(ticker);
  return [`vs${b}1y`, `vs${b}3y`, `vs${b}5y`, `vs${b}10y`, `beta1y${b}`, `corr1y${b}`, `upCapture3y${b}`, `downCapture3y${b}`, `relStrength3m${b}`, `stressReturn${b}`, `stressBasis${b}`];
}

/** The 32 keys in key order: perf, perfSi, maxDrawdown, the eleven of SPY, the eleven of QQQ, benchmarkAsOf */
export function benchmarkKeys(): string[] {
  const out: string[] = [];
  const horizons = benchHorizons();
  for (let i = 0; i < horizons.length; i += 1) out.push(`perf${horizons[i]}y`);
  out.push('perfSi');
  for (let i = 0; i < horizons.length; i += 1) out.push(`maxDrawdown${horizons[i]}y`);
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const keys = benchKeysOf(tickers[i]);
    for (let k = 0; k < keys.length; k += 1) out.push(keys[k]);
  }
  out.push('benchmarkAsOf');
  return out;
}

/** 32 nulls: a catalog-only row and a fund without a chart carry this */
export function benchmarkEmpty(): BenchmarkRow {
  const out: BenchmarkRow = {};
  const keys = benchmarkKeys();
  for (let k = 0; k < keys.length; k += 1) out[keys[k]] = null;
  return out;
}

/** 2 decimals, null for a non-finite value, never -0 */
function benchRound(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r;
}

function benchPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function benchDayMs(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

/** The calendar date `years` before an ISO date, Feb 29 -> Feb 28 */
function benchYearsBack(iso: string, years: number): string {
  const year = String(Number(iso.slice(0, 4)) - years);
  const rest = iso.slice(4);
  return `${'0000'.slice(year.length)}${year}${rest === '-02-29' ? '-02-28' : rest}`;
}

/** Index of the last date on or before `iso`, -1 when every date is after it */
function benchOnOrBefore(dates: string[], iso: string): number {
  let lo = 0, hi = dates.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= iso) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** start(H) on `dates` up to its last date: null when the series starts after the anchor or the bar is more than 7 days before it */
function benchStart(dates: string[], years: number): number | null {
  if (!dates.length) return null;
  const anchor = benchYearsBack(dates[dates.length - 1], years);
  if (dates[0] > anchor) return null;
  const i = benchOnOrBefore(dates, anchor);
  if (i < 0 || benchDayMs(anchor) - benchDayMs(dates[i]) > 7 * 86400000) return null;
  return i;
}

/**
 * The Yahoo daily chart answer (text or parsed JSON, swingChartUrl) as a close and adjusted-close series. Null (a failed
 * source) under the rules of dividendsFromChart: no result, bars other than daily, no finite `meta.firstTradeDate`, first bar
 * more than 31 days after it; and when `indicators.adjclose[0].adjclose` is missing or fewer than 2 bars have both closes
 * finite and positive. The date of a bar is the UTC day of its timestamp; a repeated day keeps the later bar. Only the days
 * on the price scale of the last close are kept (onOneScale), fewer than 2 of them are a failed source too
 */
export function benchSeriesFromChart(payload: unknown): BenchSeries | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  let first = Infinity;
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i];
    if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp < first) first = stamp;
  }
  if (first === Infinity) return null;
  const listed = meta.firstTradeDate;
  if (typeof listed !== 'number' || !Number.isFinite(listed)) return null;
  if (first - listed > 31 * 86400) return null;
  const indicators = result.indicators && typeof result.indicators === 'object' ? (result.indicators as Record<string, unknown>) : {};
  const quotes = Array.isArray(indicators.quote) ? (indicators.quote as unknown[]) : [];
  const quote = quotes[0] && typeof quotes[0] === 'object' ? (quotes[0] as Record<string, unknown>) : {};
  const adjusted = Array.isArray(indicators.adjclose) ? (indicators.adjclose as unknown[]) : [];
  const adjBlock = adjusted[0] && typeof adjusted[0] === 'object' ? (adjusted[0] as Record<string, unknown>) : {};
  if (!Array.isArray(adjBlock.adjclose)) return null;
  const adjs = adjBlock.adjclose as unknown[];
  const closes = Array.isArray(quote.close) ? (quote.close as unknown[]) : [];
  const out: BenchSeries = { dates: [], close: [], adj: [] };
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i], close = closes[i], adj = adjs[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || !benchPositive(close) || !benchPositive(adj)) continue;
    const date = new Date(stamp * 1000).toISOString().slice(0, 10);
    const n = out.dates.length;
    if (n && out.dates[n - 1] === date) { out.close[n - 1] = close; out.adj[n - 1] = adj; continue; }
    if (n && out.dates[n - 1] > date) continue; // out of order: never rewrite the past
    out.dates.push(date); out.close.push(close); out.adj.push(adj);
  }
  const days = out.dates.map((date, i) => ({ date, close: out.close[i], adj: out.adj[i] }));
  const kept = onOneScale(days);
  if (kept.length < 2) return null;
  if (kept.length === days.length) return out;
  const cut: BenchSeries = { dates: kept.map((day) => day.date), close: kept.map((day) => day.close), adj: kept.map((day) => day.adj) };
  if (!scaleReachesStart(days, kept)) cut.fromStart = false;
  return cut;
}

/** The dates present in both series, with both closes of each */
function benchCommon(fund: BenchSeries, bench: BenchSeries): { dates: string[]; fc: number[]; fa: number[]; bc: number[]; ba: number[] } {
  const at: Record<string, number> = {};
  for (let i = 0; i < bench.dates.length; i += 1) at[bench.dates[i]] = i;
  const out = { dates: [] as string[], fc: [] as number[], fa: [] as number[], bc: [] as number[], ba: [] as number[] };
  for (let i = 0; i < fund.dates.length; i += 1) {
    const k = at[fund.dates[i]];
    if (k === undefined) continue;
    out.dates.push(fund.dates[i]); out.fc.push(fund.close[i]); out.fa.push(fund.adj[i]); out.bc.push(bench.close[k]); out.ba.push(bench.adj[k]);
  }
  return out;
}

/**
 * The benchmark's latest fall of 10% or more on its closes inside the last 5 years up to its last bar: the running peak
 * starts as the highest close of the whole series up to the window start, an episode runs from a peak to the lowest close
 * before the close gets back to that peak (or the series ends); the one with the latest trough wins. Null when none
 */
export function benchmarkStress(bench: BenchSeries): { peak: string; trough: string; fall: number } | null {
  const c = bench.close, d = bench.dates;
  if (d.length < 2) return null;
  let from = benchOnOrBefore(d, benchYearsBack(d[d.length - 1], 5));
  if (from < 0) from = 0;
  let peak = 0;
  for (let i = 0; i <= from; i += 1) if (c[i] >= c[peak]) peak = i;
  let best: { p: number; t: number } | null = null, cur: { p: number; t: number } | null = null;
  for (let i = from; i < d.length; i += 1) {
    if (c[i] >= c[peak]) {
      if (cur && c[cur.t] / c[cur.p] - 1 <= -0.1) best = cur;
      peak = i; cur = null;
      continue;
    }
    if (!cur || c[i] < c[cur.t]) cur = { p: peak, t: i };
  }
  if (cur && c[cur.t] / c[cur.p] - 1 <= -0.1) best = cur;
  return best ? { peak: d[best.p], trough: d[best.t], fall: (c[best.t] / c[best.p] - 1) * 100 } : null;
}

/** pow(product of (1 + r), 1 / n) - 1 of the fund over the benchmark's, × 100; null below 6 months or a flat benchmark */
function benchCapture(fund: number, bench: number, months: number): number | null {
  if (months < 6) return null;
  const b = Math.pow(bench, 1 / months) - 1;
  return b === 0 ? null : benchRound(((Math.pow(fund, 1 / months) - 1) / b) * 100);
}

/** The eleven keys of one benchmark plus the asOf of the common series (empty object for a stale fund chart) */
function benchAgainst(fund: BenchSeries, bench: BenchSeries, ticker: string): { values: BenchmarkRow; asOf: string | null } {
  const keys = benchKeysOf(ticker);
  const values: BenchmarkRow = {};
  const fundEnd = fund.dates[fund.dates.length - 1], benchEnd = bench.dates[bench.dates.length - 1];
  // a fund chart more than 7 days older than the benchmark's: stale, its keys keep the published values
  if (benchDayMs(benchEnd) - benchDayMs(fundEnd) > 7 * 86400000) return { values, asOf: null };
  for (let k = 0; k < keys.length; k += 1) values[keys[k]] = null;
  const m = benchCommon(fund, bench);
  const n = m.dates.length;
  if (n < 2) return { values, asOf: n ? m.dates[n - 1] : null };
  const e = n - 1;
  const horizons = benchHorizons();
  for (let h = 0; h < horizons.length; h += 1) {
    const years = horizons[h];
    const s = fund.dates[0] > benchYearsBack(m.dates[e], years) ? null : benchStart(m.dates, years);
    if (s === null) continue;
    const growth = (x: number[]): number => (Math.pow(x[e] / x[s], 1 / years) - 1) * 100;
    values[keys[h]] = benchRound(growth(m.fa) - growth(m.ba));
  }
  // beta and correlation of daily log returns of adjclose over the last 252 returns
  if (n >= 253) {
    const x: number[] = [], y: number[] = [];
    for (let i = n - 252; i < n; i += 1) { x.push(Math.log(m.ba[i] / m.ba[i - 1])); y.push(Math.log(m.fa[i] / m.fa[i - 1])); }
    let mx = 0, my = 0;
    for (let i = 0; i < x.length; i += 1) { mx += x[i]; my += y[i]; }
    mx /= x.length; my /= y.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < x.length; i += 1) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) * (x[i] - mx); syy += (y[i] - my) * (y[i] - my); }
    if (sxx > 0) {
      values[keys[4]] = benchRound(sxy / sxx);
      if (syy > 0) values[keys[5]] = benchRound(sxy / Math.sqrt(sxx * syy));
    }
  }
  // up and down capture over the last 36 complete calendar months (month ends = last common bar of each month)
  const lastMonth = m.dates[e].slice(0, 7);
  const ends: number[] = [];
  for (let i = 0; i < e; i += 1) {
    if (m.dates[i].slice(0, 7) === lastMonth) break;
    if (m.dates[i + 1].slice(0, 7) !== m.dates[i].slice(0, 7)) ends.push(i);
  }
  if (ends.length >= 37) {
    const used = ends.slice(ends.length - 37);
    let fu = 1, bu = 1, nu = 0, fd = 1, bd = 1, nd = 0;
    for (let k = 1; k < used.length; k += 1) {
      const fr = m.fa[used[k]] / m.fa[used[k - 1]], br = m.ba[used[k]] / m.ba[used[k - 1]];
      if (br > 1) { fu *= fr; bu *= br; nu += 1; } else if (br < 1) { fd *= fr; bd *= br; nd += 1; }
    }
    values[keys[6]] = benchCapture(fu, bu, nu);
    values[keys[7]] = benchCapture(fd, bd, nd);
  }
  // relative strength: 63-bar price change of the fund minus the benchmark's, on the common series
  if (n >= 64) values[keys[8]] = benchRound((m.fc[e] / m.fc[e - 63] - m.bc[e] / m.bc[e - 63]) * 100);
  // the fund in the benchmark's latest 10% fall: total return from the peak date to the trough date
  const stress = benchmarkStress(bench);
  if (stress) {
    const p = benchOnOrBefore(fund.dates, stress.peak), t = benchOnOrBefore(fund.dates, stress.trough);
    if (p >= 0 && t >= 0 && fund.dates[p] === stress.peak && fund.dates[t] === stress.trough) {
      values[keys[9]] = benchRound((fund.adj[t] / fund.adj[p] - 1) * 100);
      values[keys[10]] = `${String(ticker).toUpperCase()} ${Math.round(stress.fall)}% ${stress.peak} to ${stress.trough}`;
    }
  }
  return { values, asOf: m.dates[e] };
}

/**
 * The 32 keys of one fund: perf (price, `close`), perfSi, maxDrawdown (total return, `adj`), then per benchmark vs, beta,
 * correlation, captures, relative strength and the stress pair, then benchmarkAsOf. `null`, never 0, where a rule says so;
 * the keys of a benchmark that is null in `benchmarks` (failed chart) or of a stale fund chart are left out (keep published)
 */
export function benchmarkRow(fund: BenchSeries, benchmarks: Benchmarks): BenchmarkRow {
  const all: BenchmarkRow = {};
  const d = fund.dates, end = d.length - 1;
  const horizons = benchHorizons();
  for (let h = 0; h < horizons.length; h += 1) {
    const s = end >= 0 ? benchStart(d, horizons[h]) : null;
    all[`perf${horizons[h]}y`] = s === null ? null : benchRound((fund.close[end] / fund.close[s] - 1) * 100);
    let dd: number | null = null;
    if (s !== null) {
      let peak = 0, low = 0;
      for (let i = s; i <= end; i += 1) {
        if (fund.adj[i] > peak) peak = fund.adj[i];
        const fall = fund.adj[i] / peak - 1;
        if (fall < low) low = fall;
      }
      dd = benchRound(low * 100);
    }
    all[`maxDrawdown${horizons[h]}y`] = dd;
  }
  all.perfSi = d.length >= 253 && fund.fromStart !== false ? benchRound((fund.close[end] / fund.close[0] - 1) * 100) : null;
  let asOf: string | null = null;
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const bench = benchmarks ? benchmarks[tickers[i]] : null;
    if (!bench || !bench.dates || bench.dates.length < 2 || end < 0) continue;
    const against = benchAgainst(fund, bench, tickers[i]);
    const keys = benchKeysOf(tickers[i]);
    for (let k = 0; k < keys.length; k += 1) if (keys[k] in against.values) all[keys[k]] = against.values[keys[k]];
    if (asOf === null && against.asOf) asOf = against.asOf;
  }
  all.benchmarkAsOf = asOf || (end >= 0 ? d[end] : null);
  const out: BenchmarkRow = {};
  const keys = benchmarkKeys();
  for (let k = 0; k < keys.length; k += 1) if (keys[k] in all) out[keys[k]] = all[keys[k]];
  return out;
}

/**
 * The SPY and QQQ daily charts through the brand's own Yahoo fetch, once per run and before any fund chart. A failed or
 * incomplete chart is null (its eleven keys keep the published values for every fund) and is reported once
 */
export async function benchmarkLoad(fetchChart: (url: string, ticker: string) => Promise<unknown>, onError?: (ticker: string, error: unknown) => void): Promise<Benchmarks> {
  const out: Benchmarks = {};
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    try {
      const series = benchSeriesFromChart(await fetchChart(swingChartUrl(ticker), ticker));
      if (!series) throw new Error('Yahoo chart is not a complete daily history with adjusted closes');
      out[ticker] = series;
    } catch (error) {
      out[ticker] = null;
      if (onError) onError(ticker, error);
    }
  }
  return out;
}

/**
 * Wraps the fetch of the swing request (Yahoo-mode brands) or of the dividends request (history-mode brands): every answer
 * also fills `seen[ticker]` with the fund's 32 values (null for an incomplete chart), the payload goes back untouched; only
 * the values are kept, never the series; a rejected fetch stores nothing and rethrows
 */
export function benchmarkTap(fetchChart: (url: string, ticker: string) => Promise<unknown>, benchmarks: Benchmarks): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, BenchmarkRow | null> } {
  const seen: Record<string, BenchmarkRow | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const series = benchSeriesFromChart(payload);
      seen[ticker] = series ? benchmarkRow(series, benchmarks) : null;
      return payload;
    },
  };
}

export type BenchmarkOptions = {
  /** `benchmarkTap(...).seen`; `{}` under SKIP_YAHOO */
  rows?: Record<string, BenchmarkRow | null>;
  /** The previously published index rows: a fund without fresh values keeps their benchmark keys */
  previous?: unknown[] | null;
  /** One call per fund whose chart was incomplete, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
};

/**
 * The index rows with the 32 benchmark keys in every `metrics`, after the dividend keys and before `returnsBasis` and
 * `performanceAsOf`. Wired once: `withBenchmark(feedRoot, await withDividends(...), options)`.
 * - A fund in `rows` with values gets them key by key (a key left out keeps the published value); in `rows` with null is
 *   reported and keeps the published keys; absent keeps the published keys silently
 * - Published keys: `previous` (by ticker) first, else the row's own, else null; a row without `dataFile` gets
 *   benchmarkEmpty(); a row without a `metrics` object is left as it is
 */
export async function withBenchmark<T>(feedRoot: URL | string, funds: T[], options?: BenchmarkOptions): Promise<T[]> {
  const opts: BenchmarkOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const keys = benchmarkKeys();
  const tail = ['returnsBasis', 'performanceAsOf'];
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const metricsOf = (row: unknown): Record<string, unknown> | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    return metrics && typeof metrics === 'object' ? (metrics as Record<string, unknown>) : null;
  };
  const before: Record<string, unknown> = {};
  const previous = Array.isArray(opts.previous) ? opts.previous : [];
  for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const out: T[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as unknown as Record<string, unknown>;
    const old = metricsOf(row);
    if (!old) { out.push(list[i]); continue; }
    const values: Record<string, unknown> = benchmarkEmpty();
    if (typeof row.dataFile === 'string' && row.dataFile !== '') {
      const ticker = tickerOf(row);
      const earlier = metricsOf(before[ticker]);
      const published = earlier && keys.some((key) => key in earlier) ? earlier : old;
      for (let k = 0; k < keys.length; k += 1) if (keys[k] in published) values[keys[k]] = published[keys[k]];
      if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
        const fresh = rows[ticker];
        if (fresh) {
          for (let k = 0; k < keys.length; k += 1) if (fresh[keys[k]] !== undefined) values[keys[k]] = fresh[keys[k]];
        } else if (opts.onError) {
          opts.onError(ticker, new Error('Yahoo chart is not a complete daily history with adjusted closes'));
        }
      }
    }
    // the benchmark keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {};
    const oldKeys = Object.keys(old);
    for (let k = 0; k < oldKeys.length; k += 1) if (tail.indexOf(oldKeys[k]) < 0 && keys.indexOf(oldKeys[k]) < 0) metrics[oldKeys[k]] = old[oldKeys[k]];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = values[keys[k]];
    for (let k = 0; k < tail.length; k += 1) if (tail[k] in old) metrics[tail[k]] = old[tail[k]];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </benchmark>

// <price-ranges> shared block of .claude/tools/etfs/etf-std/price-ranges.block.ts, applied by apply-block.ts: never edit it in one repo
// `api/<feed>/ranges.json`: the lowest and highest daily close of nine windows (1W to 10Y) per fund, read by the accounts
// app (workspace pattern .claude/docs/patterns/price-ranges-feed, plan .claude/docs/plans/price-ranges.md section 7). The
// rules and the file text are those of Stocks scripts/metrics/ranges.ts; etf-std/blocks.test.ts runs both on the shared
// test vector and on one price set and expects identical output. Source: the split-adjusted `close` of the Yahoo daily
// chart the brand already requests (swing request in Yahoo-mode brands, dividends request in history-mode brands), read by
// a tap: no extra request. No top-level consts (the block sits after `await main()`), no wall clock in any range.

/** One symbol of ranges.json: the last bar, the first bar and low and high per window (null = history too short) */
export type PriceRangesEntry = { asOf: string; close: number; since: string; low: Array<number | null>; high: Array<number | null> };

/** Window names in file order; a reader finds a window by its name, never by its index */
export function priceRangeWindows(): string[] {
  return ['1W', '1M', '1Q', '6M', '1Y', '2Y', '3Y', '5Y', '10Y'];
}

/** First day of a window ending on `lastDate` (the day is inside): 1W = 7 days back, the others calendar months back, the day clipped to a shorter month */
export function priceRangeStart(lastDate: string, window: string): string {
  if (window === '1W') return new Date(Date.parse(`${lastDate}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const months: Record<string, number> = { '1M': 1, '1Q': 3, '6M': 6, '1Y': 12, '2Y': 24, '3Y': 36, '5Y': 60, '10Y': 120 };
  if (!(window in months)) throw new Error(`unknown price range window ${window}`);
  const y = Number(lastDate.slice(0, 4)), m = Number(lastDate.slice(5, 7)), d = Number(lastDate.slice(8, 10));
  const target = new Date(Date.UTC(y, m - 1 - months[window], 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function priceRangesRound(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * The nine windows of one daily close series (any order; a repeated date keeps the last bar read, bars without an ISO date
 * or a finite positive close are dropped). A window is every bar on or after its start; it is covered only when the
 * history has a bar on or before the start, else null in low and high. Null under 2 bars
 */
export function priceRangesOf(days: Array<{ date: string; close: number }>): PriceRangesEntry | null {
  const byDate: Record<string, number> = {};
  const list = Array.isArray(days) ? days : [];
  for (let i = 0; i < list.length; i += 1) {
    const day = list[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) continue;
    if (typeof day.close !== 'number' || !Number.isFinite(day.close) || day.close <= 0) continue;
    byDate[day.date] = day.close;
  }
  const dates = Object.keys(byDate).sort();
  if (dates.length < 2) return null;
  const first = dates[0], last = dates[dates.length - 1];
  const low: Array<number | null> = [], high: Array<number | null> = [];
  const windows = priceRangeWindows();
  for (let w = 0; w < windows.length; w += 1) {
    const start = priceRangeStart(last, windows[w]);
    if (first > start) { low.push(null); high.push(null); continue; }
    let min = Infinity, max = -Infinity;
    for (let i = dates.length - 1; i >= 0 && dates[i] >= start; i -= 1) {
      const close = byDate[dates[i]];
      if (close < min) min = close;
      if (close > max) max = close;
    }
    low.push(priceRangesRound(min));
    high.push(priceRangesRound(max));
  }
  return { asOf: last, close: priceRangesRound(byDate[last]), since: first, low, high };
}

/**
 * Wraps the brand's Yahoo daily chart fetch (the swing request in Yahoo mode, the dividends request in history mode):
 * every answer also fills `seen[ticker]` with the fund's entry, null for an answer that is no daily series (weekly bars, no
 * result, not JSON, under 2 closes) or a truncated one (first bar more than 31 days after `meta.firstTradeDate` when the
 * answer has it). The payload goes back untouched; only the entry is kept, never the series; a rejected fetch stores
 * nothing and rethrows. Days on another price scale than the last close (onOneScale) are left out with one `[ scale     ]`
 * line (console.warn, visible without VERBOSE); `since` stays the first bar of the chart, a window before the change is null
 */
export function priceRangesTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, PriceRangesEntry | null> } {
  const seen: Record<string, PriceRangesEntry | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const days = swingDaysFromChart(payload);
      const kept = days ? onOneScale(days) : [];
      let entry = days ? priceRangesOf(kept) : null;
      if (days && kept.length < days.length) {
        const gone = days.filter((day) => kept.indexOf(day) < 0);
        const bad = gone[gone.length - 1], after = kept.filter((day) => day.date > bad.date)[0];
        console.warn(`[ ${'scale'.padEnd(9)} ] ${ticker}: ${gone.length} days from ${gone[0].date} to ${bad.date} are on another price scale (${bad.close.toFixed(2)}, then ${after.close.toFixed(2)} on ${after.date}): left out of the metrics`);
        if (entry) entry.since = days[0].date;
      }
      if (entry) {
        let json: unknown = payload;
        if (typeof payload === 'string') {
          try { json = JSON.parse(payload); } catch (_) { json = null; }
        }
        const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
        const result = chart && Array.isArray(chart.result) && chart.result[0] && typeof chart.result[0] === 'object' ? (chart.result[0] as Record<string, unknown>) : {};
        const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
        const listed = meta.firstTradeDate;
        if (typeof listed === 'number' && Number.isFinite(listed) && Date.parse(`${entry.since}T00:00:00Z`) - listed * 1000 > 31 * 86400000) entry = null;
      }
      seen[ticker] = entry;
      return payload;
    },
  };
}

/** The file text of ranges.json: one top-level key per line, `ranges` with one symbol per line, a newline at the end */
export function priceRangesText(doc: Record<string, unknown>): string {
  const keys = Object.keys(doc);
  const lines: string[] = [];
  for (let k = 0; k < keys.length; k += 1) {
    const key = keys[k];
    if (key !== 'ranges') { lines.push(`${JSON.stringify(key)}: ${JSON.stringify(doc[key])}`); continue; }
    const ranges = doc.ranges && typeof doc.ranges === 'object' ? (doc.ranges as Record<string, unknown>) : {};
    const symbols = Object.keys(ranges).map((symbol) => `${JSON.stringify(symbol)}: ${JSON.stringify(ranges[symbol])}`);
    lines.push(symbols.length ? `"ranges": {\n${symbols.join(',\n')}\n}` : '"ranges": {}');
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

export type PriceRangesOptions = {
  /** `priceRangesTap(...).seen`; `{}` when no chart was read this run (SKIP_YAHOO, deadline) */
  rows?: Record<string, PriceRangesEntry | null>;
  /** One call per fund whose chart gave no usable series (or a truncated one), for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** Clock of `generatedAt` (tests) */
  now?: () => Date;
};

/**
 * Writes `<feedRoot>/ranges.json` (feedRoot = the folder of index.json) after the index rows are final. Entries: every
 * fund of `funds` with a `dataFile`, sorted by ticker; a fund with a fresh entry in `rows` gets it, a fund with null in
 * `rows`, with a fresh entry that starts more than 31 days after its published `since` (a truncated answer) or not in
 * `rows` keeps its published entry (the first two are reported); a fund that left the index or has no `dataFile` loses
 * it. The file is written atomically (tmp file plus rename) and only when its text changed with `generatedAt` left out;
 * no file is created while there is no entry. Returns true when it wrote
 */
export async function writePriceRanges(feedRoot: URL | string, funds: unknown[], options?: PriceRangesOptions): Promise<boolean> {
  const opts: PriceRangesOptions = options || {};
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL('ranges.json', root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let published: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) published = parsed as Record<string, unknown>;
  } catch (_) { published = null; }
  const old = published && published.ranges && typeof published.ranges === 'object' && !Array.isArray(published.ranges) ? (published.ranges as Record<string, unknown>) : {};
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const tickers: string[] = [];
  const list = Array.isArray(funds) ? funds : [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || typeof row.ticker !== 'string' || !row.ticker || typeof row.dataFile !== 'string' || row.dataFile === '') continue;
    if (tickers.indexOf(row.ticker) < 0) tickers.push(row.ticker);
  }
  tickers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ranges: Record<string, unknown> = {};
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    const before = old[ticker] && typeof old[ticker] === 'object' ? (old[ticker] as Record<string, unknown>) : null;
    let entry: unknown = before;
    if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
      const fresh = rows[ticker];
      const since = before && typeof before.since === 'string' ? Date.parse(`${before.since}T00:00:00Z`) : NaN;
      if (!fresh) {
        if (opts.onError) opts.onError(ticker, new Error('Yahoo chart is not a complete daily close series'));
      } else if (Number.isFinite(since) && Date.parse(`${fresh.since}T00:00:00Z`) - since > 31 * 86400000) {
        if (opts.onError) opts.onError(ticker, new Error(`Yahoo chart starts ${fresh.since}, after the published price ranges since ${String(before ? before.since : '')}`));
      } else {
        entry = fresh;
      }
    }
    if (entry) ranges[ticker] = entry;
  }
  const count = Object.keys(ranges).length;
  if (!published && !count) return false;
  const stamp = (opts.now ? opts.now() : new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const doc: Record<string, unknown> = {
    schemaVersion: 1, generatedAt: stamp, basis: 'Close', source: 'Yahoo Finance public chart API (split-adjusted daily close)',
    windows: priceRangeWindows(), counts: { symbols: count }, ranges,
  };
  const withoutStamp = (value: Record<string, unknown>): string => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) if (key !== 'generatedAt') copy[key] = value[key];
    return JSON.stringify(copy);
  };
  if (published && typeof published.generatedAt === 'string' && withoutStamp(published) === withoutStamp(doc)) doc.generatedAt = published.generatedAt;
  const next = priceRangesText(doc);
  if (next === text) return false;
  await fs.mkdir(root, { recursive: true });
  const tmp = new URL(`ranges.json.${process.pid}.tmp`, root);
  await fs.writeFile(tmp, next, 'utf8');
  await fs.rename(tmp, file);
  return true;
}
// </price-ranges>

// <candles> shared block of .claude/tools/etfs/etf-std/candles.block.ts, applied by apply-block.ts: never edit it in one repo
// `api/<feed>/candles.json`: the last three candles of D W M Q Y by daily closes and the highest close before the previous
// and before the current month per fund, read by the accounts app (workspace pattern .claude/docs/patterns/candles-feed,
// plan .claude/docs/plans/swing-low-screener-84a94096.md section 0). The rules and the file text are those of the pattern;
// etf-std/blocks.test.ts runs this block on the shared test vector of the pattern. Source: the split-adjusted `close` of
// the Yahoo daily chart the brand already requests (swing request in Yahoo-mode brands, dividends request in history-mode
// brands), read by a tap in front of the price ranges tap: no extra request. No top-level consts (the block sits after
// `await main()`), no wall clock in any candle: everything is counted from the date of the last bar.

/** One candle: [period start, lowest daily close, highest daily close, close of its last bar] */
export type CandlesCandle = [string, number, number, number];

/** One symbol of candles.json: the last bar, the first bar, three candles per timeframe (oldest first, null = no bars) and the ATH before the previous and the current month; `chartSince` is never published */
export type CandlesEntry = { asOf: string; close: number; since: string; D: Array<CandlesCandle | null>; W: Array<CandlesCandle | null>; M: Array<CandlesCandle | null>; Q: Array<CandlesCandle | null>; Y: Array<CandlesCandle | null>; ath: Array<[number, string] | null>; chartSince?: string };

/** Timeframe names in file order */
export function candleTimeframes(): string[] {
  return ['D', 'W', 'M', 'Q', 'Y'];
}

/** Start of the period that holds `date`: D the date, W its Monday, M the first of its month, Q of its quarter, Y January 1 */
export function candlePeriodStart(timeframe: string, date: string): string {
  if (timeframe === 'D') return date;
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)), d = Number(date.slice(8, 10));
  if (timeframe === 'W') {
    const at = Date.UTC(y, m - 1, d);
    return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
  }
  if (timeframe === 'M') return new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10);
  if (timeframe === 'Q') return new Date(Date.UTC(y, Math.floor((m - 1) / 3) * 3, 1)).toISOString().slice(0, 10);
  if (timeframe === 'Y') return new Date(Date.UTC(y, 0, 1)).toISOString().slice(0, 10);
  throw new Error(`unknown candle timeframe ${timeframe}`);
}

/** The period start `periods` periods after (negative: before) a period start: W 7 days a period, M Q Y 1, 3, 12 calendar months */
export function candlePeriodShift(timeframe: string, start: string, periods: number): string {
  const y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)), d = Number(start.slice(8, 10));
  if (timeframe === 'W') return new Date(Date.UTC(y, m - 1, d) + periods * 7 * 86400000).toISOString().slice(0, 10);
  const months: Record<string, number> = { M: 1, Q: 3, Y: 12 };
  if (!(timeframe in months)) throw new Error(`no period shift for candle timeframe ${timeframe}`);
  return new Date(Date.UTC(y, m - 1 + months[timeframe] * periods, 1)).toISOString().slice(0, 10);
}

function candlesRound(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * The candles of one daily close series (any order; a repeated date keeps the last bar read, bars without an ISO date or
 * a finite positive close are dropped). D: the last three bars; W M Q Y: the period of the last bar, the one before it and
 * one more back, each holding every bar with start <= date < the next period start (null when it has none). ath: the
 * highest close before the previous and before the current month (the earliest date of equal closes; null when no bar is
 * that old). Null under 2 bars
 */
export function candlesOf(days: Array<{ date: string; close: number }>): CandlesEntry | null {
  const byDate: Record<string, number> = {};
  const list = Array.isArray(days) ? days : [];
  for (let i = 0; i < list.length; i += 1) {
    const day = list[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) continue;
    if (typeof day.close !== 'number' || !Number.isFinite(day.close) || day.close <= 0) continue;
    byDate[day.date] = day.close;
  }
  const dates = Object.keys(byDate).sort();
  if (dates.length < 2) return null;
  const first = dates[0], last = dates[dates.length - 1];
  const daily: Array<CandlesCandle | null> = [];
  for (let k = 3; k >= 1; k -= 1) {
    const i = dates.length - k;
    if (i < 0) { daily.push(null); continue; }
    const close = candlesRound(byDate[dates[i]]);
    daily.push([dates[i], close, close, close]);
  }
  const periods: Record<string, Array<CandlesCandle | null>> = {};
  const timeframes = ['W', 'M', 'Q', 'Y'];
  for (let t = 0; t < timeframes.length; t += 1) {
    const timeframe = timeframes[t];
    const current = candlePeriodStart(timeframe, last);
    const candles: Array<CandlesCandle | null> = [];
    for (let back = 2; back >= 0; back -= 1) {
      const start = candlePeriodShift(timeframe, current, -back);
      const next = candlePeriodShift(timeframe, current, 1 - back);
      let min = Infinity, max = -Infinity, close = 0, found = false;
      for (let i = 0; i < dates.length; i += 1) {
        if (dates[i] < start) continue;
        if (dates[i] >= next) break;
        const value = byDate[dates[i]];
        if (value < min) min = value;
        if (value > max) max = value;
        close = value;
        found = true;
      }
      candles.push(found ? [start, candlesRound(min), candlesRound(max), candlesRound(close)] : null);
    }
    periods[timeframe] = candles;
  }
  const month = candlePeriodStart('M', last);
  const ath: Array<[number, string] | null> = [];
  const limits = [candlePeriodShift('M', month, -1), month];
  for (let a = 0; a < limits.length; a += 1) {
    let best: [number, string] | null = null;
    for (let i = 0; i < dates.length && dates[i] < limits[a]; i += 1) {
      if (!best || byDate[dates[i]] > best[0]) best = [byDate[dates[i]], dates[i]];
    }
    ath.push(best ? [candlesRound(best[0]), best[1]] : null);
  }
  return { asOf: last, close: candlesRound(byDate[last]), since: first, D: daily, W: periods.W, M: periods.M, Q: periods.Q, Y: periods.Y, ath };
}

/**
 * Wraps the brand's Yahoo daily chart fetch (the swing request in Yahoo mode, the dividends request in history mode):
 * every answer also fills `seen[ticker]` with the fund's entry, null for an answer that is no daily series (weekly bars, no
 * result, not JSON, under 2 closes) or a truncated one (first bar more than 31 days after `meta.firstTradeDate` when the
 * answer has it). The payload goes back untouched; only the entry is kept, never the series; a rejected fetch stores
 * nothing and rethrows. Days on another price scale than the last close are left out (onOneScale), `chartSince`
 * then holds the first bar of the chart
 */
export function candlesTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, CandlesEntry | null> } {
  const seen: Record<string, CandlesEntry | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const days = swingDaysFromChart(payload);
      let entry = days ? candlesOf(onOneScale(days)) : null;
      if (entry && days && entry.since > days[0].date) entry.chartSince = days[0].date;
      if (entry) {
        let json: unknown = payload;
        if (typeof payload === 'string') {
          try { json = JSON.parse(payload); } catch (_) { json = null; }
        }
        const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
        const result = chart && Array.isArray(chart.result) && chart.result[0] && typeof chart.result[0] === 'object' ? (chart.result[0] as Record<string, unknown>) : {};
        const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
        const listed = meta.firstTradeDate;
        if (typeof listed === 'number' && Number.isFinite(listed) && Date.parse(`${entry.chartSince || entry.since}T00:00:00Z`) - listed * 1000 > 31 * 86400000) entry = null;
      }
      seen[ticker] = entry;
      return payload;
    },
  };
}

/** The file text of candles.json: one top-level key per line, `candles` with one symbol per line, a newline at the end */
export function candlesText(doc: Record<string, unknown>): string {
  const keys = Object.keys(doc);
  const lines: string[] = [];
  for (let k = 0; k < keys.length; k += 1) {
    const key = keys[k];
    if (key !== 'candles') { lines.push(`${JSON.stringify(key)}: ${JSON.stringify(doc[key])}`); continue; }
    const candles = doc.candles && typeof doc.candles === 'object' ? (doc.candles as Record<string, unknown>) : {};
    const symbols = Object.keys(candles).map((symbol) => `${JSON.stringify(symbol)}: ${JSON.stringify(candles[symbol])}`);
    lines.push(symbols.length ? `"candles": {\n${symbols.join(',\n')}\n}` : '"candles": {}');
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

export type CandlesOptions = {
  /** `candlesTap(...).seen`; `{}` when no chart was read this run (SKIP_YAHOO, deadline) */
  rows?: Record<string, CandlesEntry | null>;
  /** One call per fund whose chart gave no usable series (or a truncated one), for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** Clock of `generatedAt` (tests) */
  now?: () => Date;
};

/**
 * Writes `<feedRoot>/candles.json` (feedRoot = the folder of index.json) after the index rows are final. Entries: every
 * fund of `funds` with a `dataFile`, sorted by ticker; a fund with a fresh entry in `rows` gets it, a fund with null in
 * `rows`, with a fresh entry that starts more than 31 days after its published `since` (a truncated answer) or not in
 * `rows` keeps its published entry (the first two are reported); a fund that left the index or has no `dataFile` loses
 * it. The file is written atomically (tmp file plus rename) and only when its text changed with `generatedAt` left out;
 * no file is created while there is no entry. Returns true when it wrote
 */
export async function writeCandles(feedRoot: URL | string, funds: unknown[], options?: CandlesOptions): Promise<boolean> {
  const opts: CandlesOptions = options || {};
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL('candles.json', root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let published: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) published = parsed as Record<string, unknown>;
  } catch (_) { published = null; }
  const old = published && published.candles && typeof published.candles === 'object' && !Array.isArray(published.candles) ? (published.candles as Record<string, unknown>) : {};
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const tickers: string[] = [];
  const list = Array.isArray(funds) ? funds : [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || typeof row.ticker !== 'string' || !row.ticker || typeof row.dataFile !== 'string' || row.dataFile === '') continue;
    if (tickers.indexOf(row.ticker) < 0) tickers.push(row.ticker);
  }
  tickers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const candles: Record<string, unknown> = {};
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    const before = old[ticker] && typeof old[ticker] === 'object' ? (old[ticker] as Record<string, unknown>) : null;
    let entry: unknown = before;
    if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
      const fresh = rows[ticker];
      const since = before && typeof before.since === 'string' ? Date.parse(`${before.since}T00:00:00Z`) : NaN;
      if (!fresh) {
        if (opts.onError) opts.onError(ticker, new Error('Yahoo chart is not a complete daily close series'));
      } else if (Number.isFinite(since) && Date.parse(`${fresh.chartSince || fresh.since}T00:00:00Z`) - since > 31 * 86400000) {
        if (opts.onError) opts.onError(ticker, new Error(`Yahoo chart starts ${fresh.since}, after the published candles since ${String(before ? before.since : '')}`));
      } else {
        const { chartSince: _chart, ...rest } = fresh; // the start of the chart only settles the check above
        entry = rest;
      }
    }
    if (entry) candles[ticker] = entry;
  }
  const count = Object.keys(candles).length;
  if (!published && !count) return false;
  const stamp = (opts.now ? opts.now() : new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const doc: Record<string, unknown> = {
    schemaVersion: 1, generatedAt: stamp, basis: 'Close', source: 'Yahoo Finance public chart API (split-adjusted daily close)',
    timeframes: candleTimeframes(), counts: { symbols: count }, candles,
  };
  const withoutStamp = (value: Record<string, unknown>): string => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) if (key !== 'generatedAt') copy[key] = value[key];
    return JSON.stringify(copy);
  };
  if (published && typeof published.generatedAt === 'string' && withoutStamp(published) === withoutStamp(doc)) doc.generatedAt = published.generatedAt;
  const next = candlesText(doc);
  if (next === text) return false;
  await fs.mkdir(root, { recursive: true });
  const tmp = new URL(`candles.json.${process.pid}.tmp`, root);
  await fs.writeFile(tmp, next, 'utf8');
  await fs.rename(tmp, file);
  return true;
}
// </candles>

// <sec-contact> shared block of .claude/tools/etfs/etf-std/sec-contact.block.ts, applied by apply-block.ts: never edit it in one repo
import * as secContactFs from 'node:fs';
import * as secContactPath from 'node:path';
/**
 * ~/.config/daggerok/sec-ua: the owner's SEC contact, one line, outside every repo (investments/scripts/update-data.sh asks for it
 * once). Only from $HOME, never the account's home directory: a test child started with a bare env (PATH, TZ) reads no file
 */
export function secContactFile(): string | null {
  const home = process.env.HOME ?? '';
  return home ? secContactPath.join(home, '.config', 'daggerok', 'sec-ua') : null;
}
/**
 * The default of SEC_UA when the environment has none (env SEC_UA > this file > blank): the file trimmed, '' when it is missing.
 * Never read under bun test (NODE_ENV=test): tests pass a path. A second line or a NUL is an error, like the CR/LF/NUL check of
 * every control. Function declarations only: the brand calls it at module load, before the rest of this block runs.
 */
export function secContactFromFile(path: string | null = process.env.NODE_ENV === 'test' ? null : secContactFile()): string {
  if (!path) return '';
  let text = '';
  try { text = secContactFs.readFileSync(path, 'utf8'); } catch { return ''; }
  const value = text.trim();
  if (/[\r\n\0]/.test(value)) throw new Error(`${path}: one line expected (the SEC contact: your name and email)`);
  return value;
}
/**
 * The SEC contact when the run has none: the line of ~/.config/daggerok/sec-ua, '' without it. Under bun test (NODE_ENV=test)
 * a fixed dummy contact instead, so the mocked SEC paths of the brand tests run as before and no test reads the real file
 */
export function secContactDefault(): string {
  return process.env.NODE_ENV === 'test' ? 'Test Agent test@invalid.test' : secContactFromFile(secContactFile());
}
/**
 * SEC contact guard (2026-12-09, recipe etf-std/rollout-sec-ua-env.md). No repo file holds the contact: the brand's config
 * default and code fallback are '', SEC_UA comes from the environment (the owner's shell, the repository secret SEC_UA in CI).
 * This guard adds the default of the local machine, so every brand gets it whatever its config plumbing. Wired once in main(),
 * right after installSystemCa(...): `globalThis.fetch = guardSecContact(globalThis.fetch);`
 * - the contact goes to sec.gov only: there a blank or missing User-Agent gets secContactDefault() (read once per run)
 * - still blank on sec.gov: the request never leaves the machine, one notice line per run, then it fails at once as a failed
 *   source, so the EDGAR fallback is skipped and the published data of the fund is kept
 * - elsewhere a User-Agent that is blank or carries the contact (an email address, or the value of SEC_UA) becomes the plain tool
 *   name: the Vanguard sites answer 403 to an email address there (2026-12-24, B-2); every other request passes unchanged
 */
// texts as functions: the brand's main() runs before this block's consts are initialized (the block sits at the end of the file)
function secContactMissingText(): string { return 'SEC_UA is blank: SEC EDGAR requests are skipped (set SEC_UA or ~/.config/daggerok/sec-ua, see README)'; }
function secContactGenericUaText(): string { return 'daggerok ETF feed'; }
export const SEC_CONTACT_MISSING = secContactMissingText();
export const SEC_CONTACT_GENERIC_UA = secContactGenericUaText();
export function secContactHost(url: string): boolean {
  try { return /(^|\.)sec\.gov$/i.test(new URL(url).hostname); } catch { return false; }
}
/** A User-Agent that carries the SEC contact: any email address, or the SEC_UA of the environment as it is */
export function secContactInAgent(agent: string): boolean {
  const contact = (process.env.SEC_UA ?? '').trim();
  return agent.includes('@') || (contact !== '' && agent.trim() === contact);
}
export function guardSecContact(fetchImpl: typeof fetch, log: (line: string) => void = console.warn, fallback: () => string = secContactDefault): typeof fetch {
  if ('secContactGuard' in fetchImpl) return fetchImpl; // a second main() in the same process wraps nothing twice
  let noticed = false;
  let local: string | null = null;
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof input === 'object' && 'url' in input && 'headers' in input ? input : null;
    const url = typeof input === 'string' ? input : request ? request.url : String(input);
    const headers = new Headers(init && init.headers ? init.headers : request ? request.headers : undefined);
    const agent = headers.get('User-Agent');
    if (!secContactHost(url)) {
      if (agent === null || (agent.trim() && !secContactInAgent(agent))) return fetchImpl(input, init);
      headers.set('User-Agent', secContactGenericUaText());
      return fetchImpl(input, Object.assign({}, init, { headers }));
    }
    if (agent !== null && agent.trim()) return fetchImpl(input, init);
    if (local === null) local = fallback().trim();
    if (!local) {
      if (!noticed) { noticed = true; log(`[ notice    ] ${secContactMissingText()}`); }
      throw new Error(secContactMissingText());
    }
    headers.set('User-Agent', local);
    return fetchImpl(input, Object.assign({}, init, { headers }));
  };
  Object.defineProperty(guarded, 'secContactGuard', { value: true });
  return guarded as unknown as typeof fetch;
}
// </sec-contact>

// <stale-nav> shared block of .claude/tools/etfs/etf-std/stale-nav.block.ts, applied by apply-block.ts: never edit it in one repo
/** An index row as far as this block reads it: the date of its NAV. */
export type StaleNavRow = { asOfDate?: unknown };

/** The weekdays after `from` and before `today` (both ISO, `today` itself is not over yet). An exchange holiday counts as a weekday. */
export function weekdaysBetween(from: string, today: string): number {
  let count = 0;
  for (let at = Date.parse(`${from}T00:00:00Z`) + 86400000; at < Date.parse(`${today}T00:00:00Z`); at += 86400000) {
    const day = new Date(at).getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

/**
 * The newest NAV date of the whole brand and whether the brand stands still: more than 3 weekdays without a newer NAV of any
 * fund (review B-22: Global-X stood still from 2026-12-15 and Sprott from 2026-12-17 while every run was green). One newest
 * date for all funds on purpose: closed and thinly updated funds are old in a healthy feed. An issuer that is one day late
 * around an exchange holiday stays under the limit. A date more than 7 days ahead is a typo of the site and is not read
 * (Themes dates its files a day or two ahead).
 */
export function staleNav(rows: ReadonlyArray<StaleNavRow>, now: Date): { newest: string | null; weekdays: number; stale: boolean } {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  let newest: string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const day = calendarIso(rows[i].asOfDate);
    if (day && day <= limit && (!newest || day > newest)) newest = day;
  }
  const weekdays = newest ? weekdaysBetween(newest, today) : 0;
  return { newest, weekdays, stale: rows.length > 0 && (!newest || weekdays > 3) };
}

/**
 * Prints the newest NAV date of the run; when the brand stands still, a warning in the log, in the step summary and as an
 * annotation of the GitHub run. The run stays green: the published data is old, not wrong. Under bun test only with an
 * explicit `now`, since the mocked feeds carry fixed old dates.
 */
export async function reportStaleNav(rows: ReadonlyArray<StaleNavRow>, now?: Date, env: Record<string, string | undefined> = process.env): Promise<void> {
  if (!now && process.env.NODE_ENV === 'test') return;
  const found = staleNav(rows, now ?? new Date());
  if (!found.stale) {
    if (found.newest) console.log(`[ source    ] newest NAV date ${found.newest}`);
    return;
  }
  const text = found.newest
    ? `STALE NAV: the newest NAV date of all ${rows.length} funds is ${found.newest}, ${found.weekdays} weekdays without a newer one: the source is blocked, stopped or changed its layout`
    : `STALE NAV: none of the ${rows.length} funds has a readable NAV date: the source changed its layout`;
  console.warn(`[ stale     ] WARNING ${text}`);
  if (env.GITHUB_ACTIONS === 'true') console.log(`::warning title=Stale NAV::${text}`);
  if (env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs/promises');
    await fs.appendFile(env.GITHUB_STEP_SUMMARY, `### STALE NAV\n\n${text}\n\n`, 'utf8').catch(() => undefined);
  }
}
// </stale-nav>
