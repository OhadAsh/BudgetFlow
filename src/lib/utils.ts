import type {
  CategoryKind,
  CategoryType,
  CustomCategory,
  Expense,
  MerchantMemory,
  MonthData,
} from '../types';
import {
  BUILT_IN_CATEGORIES,
  CATEGORIES,
  CATEGORY_COLORS,
  CATEGORY_ICONS,
  HEBREW_MONTHS,
  SAVINGS_RATE_THRESHOLDS,
  SHORT_MONTHS,
} from './constants';

export interface CategoryOption {
  name: string;
  emoji: string;
  color: string;
  kind: CategoryKind;
}

/** Built-in + user-defined categories for Selects and badges. */
export function getAllCategories(customCategories: CustomCategory[]): CategoryOption[] {
  const builtIn = BUILT_IN_CATEGORIES.map((entry) => ({
    name: entry.name,
    emoji: entry.emoji,
    color: entry.color,
    kind: entry.kind,
  }));
  const custom = customCategories.map((entry) => ({
    name: entry.name,
    emoji: entry.emoji,
    color: entry.color,
    kind: entry.kind ?? 'spending',
  }));
  return [...builtIn, ...custom];
}

export function resolveCategoryMeta(
  category: string,
  customCategories: CustomCategory[] = []
): CategoryOption {
  const match = getAllCategories(customCategories).find((entry) => entry.name === category);
  if (match) return match;
  return {
    name: category.length > 0 ? category : 'אחר',
    emoji: CATEGORY_ICONS['אחר'] ?? '📦',
    color: CATEGORY_COLORS['אחר'] ?? '#94a3b8',
    kind: 'spending',
  };
}

/**
 * Category names grouped by the kinds that are excluded from spending statistics.
 * Passed into the aggregation helpers so they never need the whole category list.
 */
export interface CategoryKindMap {
  readonly savings: ReadonlySet<string>;
  readonly outOfFlow: ReadonlySet<string>;
}

/**
 * Built-in kinds only. Aggregations called without a map behave exactly as they did
 * before category kinds existed — savings excluded, nothing else.
 */
export const DEFAULT_CATEGORY_KINDS: CategoryKindMap = {
  savings: new Set(
    BUILT_IN_CATEGORIES.filter((entry) => entry.kind === 'savings').map((entry) => entry.name)
  ),
  outOfFlow: new Set<string>(),
};

export function buildCategoryKindMap(customCategories: CustomCategory[]): CategoryKindMap {
  const savings = new Set<string>(DEFAULT_CATEGORY_KINDS.savings);
  const outOfFlow = new Set<string>();

  customCategories.forEach((entry) => {
    const name = entry.name.trim();
    if (name.length === 0) return;
    if (entry.kind === 'savings') {
      savings.add(name);
    } else if (entry.kind === 'outOfFlow') {
      outOfFlow.add(name);
    }
  });

  return { savings, outOfFlow };
}

export function resolveCategoryKind(
  category: string,
  customCategories: CustomCategory[] = []
): CategoryKind {
  return resolveCategoryMeta(category, customCategories).kind;
}

/** Narrows a raw UI value (SegmentedControl, Select) to a kind — unknown values stay regular. */
export function toCategoryKind(value: string): CategoryKind {
  return value === 'savings' || value === 'outOfFlow' ? value : 'spending';
}

/** True when the category is a planned project / investment kept out of the cash flow. */
export function isOutOfFlowCategory(category: string, kinds: CategoryKindMap): boolean {
  return kinds.outOfFlow.has(category);
}

/** True when the category should never contribute to spending totals or averages. */
export function isExcludedFromSpending(category: string, kinds: CategoryKindMap): boolean {
  return kinds.savings.has(category) || kinds.outOfFlow.has(category);
}

/** Normalize merchant keys for merchantMemory lookups. */
export function normalizeMerchantName(merchant: string): string {
  return merchant.trim().toLowerCase();
}

export function lookupMerchant(
  memory: MerchantMemory,
  merchantName: string
): string | undefined {
  const normalized = normalizeMerchantName(merchantName);
  if (normalized.length === 0) return undefined;
  if (memory[normalized]) return memory[normalized];

  const match = Object.keys(memory).find(
    (key) => normalized.includes(key) || key.includes(normalized)
  );
  return match !== undefined ? memory[match] : undefined;
}

/**
 * Re-applies merchant memory categories onto every existing expense whose
 * description matches a remembered merchant. Unchanged rows stay as-is.
 */
export function applyMerchantMemoryToMonths(
  months: MonthData[],
  memory: MerchantMemory
): { months: MonthData[]; updatedCount: number } {
  if (Object.keys(memory).length === 0) {
    return { months, updatedCount: 0 };
  }

  let updatedCount = 0;
  const nextMonths = months.map((month) => ({
    ...month,
    expenses: month.expenses.map((expense) => {
      const remembered = lookupMerchant(memory, expense.description);
      if (remembered === undefined || remembered === expense.category) {
        return expense;
      }
      updatedCount += 1;
      return { ...expense, category: remembered };
    }),
  }));

  return { months: nextMonths, updatedCount };
}

export function buildCategorySelectOptions(
  customCategories: CustomCategory[]
): Array<{ value: string; label: string }> {
  return getAllCategories(customCategories).map((entry) => ({
    value: entry.name,
    label: `${entry.emoji} ${entry.name}`,
  }));
}

const numberFormatter = new Intl.NumberFormat('he-IL', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/**
 * ₪12,345 — rounded to whole shekels. The symbol is prefixed manually because
 * Intl currency style for he-IL appends "₪" and injects bidi control marks.
 */
export function formatCurrency(value: number): string {
  const rounded = Math.round(Number.isFinite(value) ? value : 0);
  const sign = rounded < 0 ? '-' : '';
  return `${sign}₪${numberFormatter.format(Math.abs(rounded))}`;
}

/** Signed currency, used for deltas: +₪3,000 / -₪500. */
export function formatSignedCurrency(value: number): string {
  const rounded = Math.round(Number.isFinite(value) ? value : 0);
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : '';
  return `${sign}${formatCurrency(Math.abs(rounded))}`;
}

/** Compact axis label: ₪12K / ₪-3K / ₪0. */
export function formatCompactCurrency(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (safe === 0) return '₪0';
  const abs = Math.abs(safe);
  const sign = safe < 0 ? '-' : '';
  if (abs >= 1000) {
    const thousands = abs / 1000;
    const text = thousands >= 10 ? Math.round(thousands).toString() : trimZero(thousands.toFixed(1));
    return `${sign}₪${text}K`;
  }
  return `${sign}₪${Math.round(abs)}`;
}

function trimZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

export function formatPercent(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `${Math.round(safe)}%`;
}

/** Display an ISO date as DD/MM/YYYY (he-IL convention). Empty → "—". */
export function formatDisplayDate(iso: string | undefined): string {
  if (iso === undefined || iso.length === 0) return '—';
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return iso;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

/** "ינואר 2026" */
export function formatMonthYear(year: number, month: number): string {
  return `${getMonthName(month)} ${year}`;
}

export function getMonthName(month: number): string {
  return HEBREW_MONTHS[clampMonth(month) - 1];
}

export function getShortMonthName(month: number): string {
  return SHORT_MONTHS[clampMonth(month) - 1];
}

export function clampMonth(month: number): number {
  if (!Number.isFinite(month)) return 1;
  return Math.min(12, Math.max(1, Math.round(month)));
}

/** Previous month, rolling the year over at January. */
export function previousPeriod(year: number, month: number): { year: number; month: number } {
  const safeMonth = clampMonth(month);
  return safeMonth === 1 ? { year: year - 1, month: 12 } : { year, month: safeMonth - 1 };
}

/** Next month, rolling the year over at December. */
export function nextPeriod(year: number, month: number): { year: number; month: number } {
  const safeMonth = clampMonth(month);
  return safeMonth === 12 ? { year: year + 1, month: 1 } : { year, month: safeMonth + 1 };
}

export function isCategoryType(value: unknown): value is CategoryType {
  return typeof value === 'string' && value.trim().length > 0;
}

/** True when the name collides with a built-in or another custom category. */
export function isCategoryNameTaken(
  name: string,
  customCategories: CustomCategory[],
  excludeId?: string
): boolean {
  const normalized = name.trim();
  if (normalized.length === 0) return true;
  if (CATEGORIES.includes(normalized)) return true;
  return customCategories.some(
    (entry) => entry.name === normalized && entry.id !== excludeId
  );
}

/** Mantine color name for a savings rate, per SAVINGS_RATE_THRESHOLDS. */
export function getSavingsRateColor(rate: number): 'emerald' | 'yellow' | 'red' {
  if (rate >= SAVINGS_RATE_THRESHOLDS.GOOD) return 'emerald';
  if (rate >= SAVINGS_RATE_THRESHOLDS.OK) return 'yellow';
  return 'red';
}

export function getSavingsRateLabel(rate: number): string {
  if (rate >= SAVINGS_RATE_THRESHOLDS.GOOD) return 'שיעור חיסכון מעולה';
  if (rate >= SAVINGS_RATE_THRESHOLDS.OK) return 'שיעור חיסכון סביר';
  if (rate > SAVINGS_RATE_THRESHOLDS.POOR) return 'שיעור חיסכון נמוך';
  return 'אין חיסכון החודש';
}

/** Parses free text / Excel cell values into a non-negative number. */
export function parseAmount(value: unknown): number {
  return Math.abs(parseSignedAmount(value));
}

/**
 * Parses free text / Excel cell values while preserving sign.
 * Supports leading minus, trailing minus (1,234-), and accounting parentheses (1,234).
 */
export function parseSignedAmount(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return 0;

    const parenMatch = text.match(/^\((.*)\)$/);
    const isParenNegative = parenMatch !== null;
    const body = parenMatch ? parenMatch[1] : text;
    const isTrailingMinus = !isParenNegative && /-$/.test(body);
    const cleaned = body.replace(/[^\d.,-]/g, '').replace(/,/g, '').replace(/-/g, '');
    if (cleaned.length === 0) return 0;

    const parsed = Number.parseFloat(cleaned);
    if (!Number.isFinite(parsed)) return 0;

    if (isParenNegative || isTrailingMinus || /^\s*-/.test(text)) {
      return -Math.abs(parsed);
    }
    return parsed;
  }
  return 0;
}

export function toSafeString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return value.toString();
  return '';
}

/** True when the file looks like an Excel workbook by extension (MIME is unreliable on Windows). */
export function isExcelFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.xlsx') || name.endsWith('.xls');
}

/** Discount's website exports the current account as UTF-8 CSV. */
export function isCsvFile(file: File): boolean {
  return file.name.toLowerCase().endsWith('.csv');
}

/** Bank statement the import modal accepts: Excel or the website CSV. */
export function isBankStatementFile(file: File): boolean {
  return isExcelFile(file) || isCsvFile(file);
}

/** Upper bound for Excel imports via the dropzone (10 MB). */
export const EXCEL_MAX_BYTES = 10 * 1024 * 1024;

/** Native file-picker filter — avoids MIME-only accept checks that break drag-and-drop. */
export const EXCEL_INPUT_ACCEPT = '.xlsx,.xls';

/** Bank current-account picker — Excel plus the Discount website CSV. */
export const BANK_STATEMENT_INPUT_ACCEPT = '.xlsx,.xls,.csv';

export function currentYear(): number {
  return new Date().getFullYear();
}

export function currentMonth(): number {
  return new Date().getMonth() + 1;
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Case-insensitive Hebrew/Latin substring match for search boxes. */
export function matchesSearchQuery(haystack: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return haystack.toLowerCase().includes(needle);
}

/** True when a card charge is a refund/credit (negative amount). */
export function isCreditAmount(amount: number): boolean {
  return Number.isFinite(amount) && amount < 0;
}

/** Display-only expense list sort — does not affect stored order or aggregations. */
export type ExpenseSortColumn = 'amount' | 'date' | 'category';
export type SortDirection = 'asc' | 'desc';

function safeAmount(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/**
 * Sorts a filtered expense list for the monthly table UI.
 * Empty dates always sink to the bottom regardless of direction.
 */
export function sortExpensesForDisplay(
  expenses: Expense[],
  column: ExpenseSortColumn,
  direction: SortDirection
): Expense[] {
  const dir = direction === 'asc' ? 1 : -1;

  return [...expenses].sort((a, b) => {
    let primary = 0;

    if (column === 'amount') {
      primary = safeAmount(a.amount) - safeAmount(b.amount);
    } else if (column === 'date') {
      const dateA = a.date ?? '';
      const dateB = b.date ?? '';
      if (dateA.length === 0 && dateB.length === 0) {
        primary = 0;
      } else if (dateA.length === 0) {
        return 1;
      } else if (dateB.length === 0) {
        return -1;
      } else {
        primary = dateA.localeCompare(dateB);
      }
    } else {
      primary = a.category.localeCompare(b.category, 'he');
    }

    if (primary !== 0) {
      return primary * dir;
    }

    // Stable-ish tie-breakers: date desc, then amount desc, then description.
    const dateA = a.date ?? '';
    const dateB = b.date ?? '';
    if (dateA.length > 0 && dateB.length > 0 && dateA !== dateB) {
      return dateB.localeCompare(dateA);
    }
    if (dateA.length === 0 && dateB.length > 0) return 1;
    if (dateB.length === 0 && dateA.length > 0) return -1;

    const amountDiff = safeAmount(b.amount) - safeAmount(a.amount);
    if (amountDiff !== 0) return amountDiff;

    return a.description.localeCompare(b.description, 'he');
  });
}
