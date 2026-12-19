import * as XLSX from 'xlsx';
import type {
  BankExpenseTransaction,
  BankImportResult,
  BankIncomeImportResult,
  BankIncomeTransaction,
  BankSource,
  BankTransaction,
  CategoryKind,
  CategoryTargets,
  CategoryType,
  CustomCategory,
  ExcelParseResult,
  Expense,
  ImportPreviewRow,
  IncomeSource,
  MerchantMemory,
  MonthData,
  SettingsImportCategory,
  SettingsImportMerchant,
  SettingsImportTarget,
  SettingsParseResult,
} from '../types';
import {
  CATEGORY_KIND_LABELS,
  COLOR_OPTIONS,
  EMOJI_OPTIONS,
  EXCEL_HEADERS,
  HEBREW_MONTHS,
} from './constants';
import {
  buildCategoryKindMap,
  formatMonthYear,
  isCategoryType,
  isCsvFile,
  parseAmount,
  parseSignedAmount,
  toSafeString,
} from './utils';
import { sumExpenses, sumIncome } from './calculations';
import {
  buildLegacyTransactionHash,
  buildTransactionFingerprint,
  extractAnyInstallmentMarker,
  extractCardLast4FromHeaderRows,
  fingerprintKeysForExpense,
  fingerprintKeysForInput,
  normalizeCardLast4,
} from './transactionIdentity';
type Cell = string | number | boolean | null | undefined;
type SheetRow = Cell[];

const SHEET_NAME_LIMIT = 31;
/** Suffix on an outlier month tab, e.g. "מאי 2026 · חריג". */
const OUTLIER_SHEET_SUFFIX = ' · חריג';

/** Soft caps after XLSX.read — byte size alone cannot stop a dense small workbook. */
export const MAX_SHEETS_PER_WORKBOOK = 20;
export const MAX_ROWS_PER_SHEET = 50_000;
export const MAX_CELLS_PER_WORKBOOK = 500_000;

const WORKBOOK_TOO_DENSE_ERROR =
  'הקובץ גדול או צפוף מדי לייבוא (יותר מדי גיליונות, שורות או תאים). נסה קובץ קטן יותר.';

/**
 * Rejects workbooks that exceed sheet / row / cell caps.
 * Call immediately after XLSX.read, before row processing.
 */
export function assertWorkbookWithinImportLimits(workbook: XLSX.WorkBook): void {
  const sheetNames = workbook.SheetNames;
  if (sheetNames.length > MAX_SHEETS_PER_WORKBOOK) {
    throw new Error(WORKBOOK_TOO_DENSE_ERROR);
  }

  let totalCells = 0;
  for (const name of sheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;

    const ref = sheet['!ref'];
    if (ref === undefined || ref.length === 0) continue;

    const range = XLSX.utils.decode_range(ref);
    const rows = range.e.r - range.s.r + 1;
    const cols = range.e.c - range.s.c + 1;

    if (rows > MAX_ROWS_PER_SHEET) {
      throw new Error(WORKBOOK_TOO_DENSE_ERROR);
    }

    totalCells += rows * cols;
    if (totalCells > MAX_CELLS_PER_WORKBOOK) {
      throw new Error(WORKBOOK_TOO_DENSE_ERROR);
    }
  }
}

/**
 * Reads an ArrayBuffer into a workbook and enforces import density caps.
 * `raw` keeps CSV date cells as text. SheetJS otherwise reads `10/11/26`
 * as month/day and turns a 10 November Bit credit into 11 October.
 * Excel workbooks still yield numeric cells.
 */
function readWorkbookWithLimits(buffer: ArrayBuffer): XLSX.WorkBook {
  const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', raw: true });
  assertWorkbookWithinImportLimits(workbook);
  return workbook;
}

/**
 * The bank's website CSV writes descriptions such as `הו"ק` and `מט"י` with an
 * unescaped inner quote. A CSV reader then ends the quoted field early, the row's
 * columns shift, and an amount like "-4,250" is cut at its comma — the amount
 * column ends up holding `250"`, which imports as a +250 credit.
 * A structural quote always touches a comma or a line edge; a quote with a
 * regular character on both sides is part of the text, so it is doubled ("").
 * Already-valid CSV is returned unchanged.
 */
export function sanitizeBankCsvText(text: string): string {
  return text.replace(/([^,"\r\n])"(?=[^,"\r\n])/g, '$1""');
}

/** Reads a bank statement; CSV text is sanitized first, Excel goes through the normal path. */
async function readBankWorkbook(file: File): Promise<XLSX.WorkBook> {
  if (isCsvFile(file)) {
    const text = sanitizeBankCsvText(await file.text());
    const workbook = XLSX.read(text, { type: 'string', raw: true });
    assertWorkbookWithinImportLimits(workbook);
    return workbook;
  }
  return readWorkbookWithLimits(await file.arrayBuffer());
}

export const SETTINGS_SHEET_NAMES = {
  categories: 'קטגוריות מותאמות',
  merchants: 'זיכרון עסקים',
  targets: 'יעדי קטגוריות',
} as const;

export const SETTINGS_HEADERS = {
  name: 'שם',
  emoji: "אימוג'י",
  color: 'צבע',
  kind: 'סוג',
  merchant: 'שם עסק',
  category: 'קטגוריה',
  monthlyTarget: 'יעד חודשי',
} as const;

export const SETTINGS_EXPORT_FILE_NAME = 'הגדרות-מעקב-הוצאות.xlsx';

/**
 * Builds a workbook with one sheet per month, each holding an income section
 * followed by an expense section.
 * When settings are provided, appends custom-category, merchant-memory, and target sheets.
 */
export function exportToWorkbook(
  months: MonthData[],
  customCategories: CustomCategory[] = [],
  merchantMemory: MerchantMemory = {},
  categoryTargets: CategoryTargets = {}
): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  const kinds = buildCategoryKindMap(customCategories);
  const ordered = [...months].sort((a, b) => a.year - b.year || a.month - b.month);

  if (ordered.length === 0) {
    const empty = XLSX.utils.aoa_to_sheet([[EXCEL_HEADERS.income], [], [EXCEL_HEADERS.expenses]]);
    XLSX.utils.book_append_sheet(workbook, empty, 'ללא נתונים');
  } else {
    ordered.forEach((month) => {
      const rows: SheetRow[] = [];
      const outlierLabel = outlierMonthLabel(month);
      const incomeHeader: SheetRow = [
        EXCEL_HEADERS.category,
        EXCEL_HEADERS.description,
        EXCEL_HEADERS.amount,
        EXCEL_HEADERS.date,
      ];
      const expenseHeader: SheetRow = [
        EXCEL_HEADERS.category,
        EXCEL_HEADERS.description,
        EXCEL_HEADERS.amount,
        EXCEL_HEADERS.date,
        EXCEL_HEADERS.note,
        EXCEL_HEADERS.hash,
        EXCEL_HEADERS.source,
        EXCEL_HEADERS.cardLast4,
      ];

      if (outlierLabel !== null) {
        rows.push([outlierLabel]);
      }

      rows.push([EXCEL_HEADERS.income]);
      rows.push(incomeHeader);
      month.income.forEach((source) => {
        rows.push(['', source.label, source.amount, source.date ?? '']);
      });
      rows.push([EXCEL_HEADERS.total, '', sumIncome(month.income), '']);
      rows.push([]);

      rows.push(
        outlierLabel !== null
          ? [EXCEL_HEADERS.expenses, EXCEL_HEADERS.outlierMonth]
          : [EXCEL_HEADERS.expenses]
      );
      rows.push(expenseHeader);
      month.expenses.forEach((expense) => {
        rows.push([
          expense.category,
          expense.description,
          expense.amount,
          expense.date ?? '',
          expense.note ?? '',
          expense.hash ?? '',
          expense.source ?? '',
          expense.cardLast4 ?? '',
        ]);
      });
      rows.push([EXCEL_HEADERS.total, '', sumExpenses(month.expenses, kinds), '']);

      const sheet = XLSX.utils.aoa_to_sheet(rows);
      sheet['!cols'] = [
        { wch: 14 },
        { wch: 28 },
        { wch: 12 },
        { wch: 14 },
        { wch: 28 },
        { wch: 24 },
        { wch: 10 },
        { wch: 10 },
      ];
      XLSX.utils.book_append_sheet(
        workbook,
        sheet,
        buildSheetName(month.year, month.month, month.isOutlier === true)
      );
    });
  }

  appendSettingsSheets(workbook, customCategories, merchantMemory, categoryTargets);
  return workbook;
}

/** Appends custom-category, merchant-memory, and target sheets to an existing workbook. */
export function appendSettingsSheets(
  workbook: XLSX.WorkBook,
  customCategories: CustomCategory[],
  merchantMemory: MerchantMemory,
  categoryTargets: CategoryTargets = {}
): void {
  // Avoid duplicate sheet names when re-appending to a backup workbook.
  const existing = new Set(workbook.SheetNames.map((name) => normalizeSpaces(name)));
  if (!existing.has(SETTINGS_SHEET_NAMES.categories)) {
    const categoriesSheet = XLSX.utils.aoa_to_sheet(buildCategoriesSheetRows(customCategories));
    categoriesSheet['!cols'] = [{ wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(workbook, categoriesSheet, SETTINGS_SHEET_NAMES.categories);
  }
  if (!existing.has(SETTINGS_SHEET_NAMES.merchants)) {
    const merchantsSheet = XLSX.utils.aoa_to_sheet(buildMerchantsSheetRows(merchantMemory));
    merchantsSheet['!cols'] = [{ wch: 28 }, { wch: 16 }];
    XLSX.utils.book_append_sheet(workbook, merchantsSheet, SETTINGS_SHEET_NAMES.merchants);
  }
  if (!existing.has(SETTINGS_SHEET_NAMES.targets)) {
    const targetsSheet = XLSX.utils.aoa_to_sheet(buildTargetsSheetRows(categoryTargets));
    targetsSheet['!cols'] = [{ wch: 18 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(workbook, targetsSheet, SETTINGS_SHEET_NAMES.targets);
  }
}

/**
 * Full backup before nuclear delete: monthly financial sheets plus settings sheets.
 * When there is no month data, still writes the settings sheets alone.
 */
export function exportBackupWorkbook(
  months: MonthData[],
  customCategories: CustomCategory[],
  merchantMemory: MerchantMemory,
  categoryTargets: CategoryTargets = {}
): XLSX.WorkBook {
  return exportToWorkbook(months, customCategories, merchantMemory, categoryTargets);
}

/** Settings-only workbook (categories + merchant memory + targets) for device transfer. */
export function exportSettingsToWorkbook(
  customCategories: CustomCategory[],
  merchantMemory: MerchantMemory,
  categoryTargets: CategoryTargets = {}
): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  appendSettingsSheets(workbook, customCategories, merchantMemory, categoryTargets);
  return workbook;
}

function buildCategoriesSheetRows(customCategories: CustomCategory[]): SheetRow[] {
  const rows: SheetRow[] = [
    [
      SETTINGS_HEADERS.name,
      SETTINGS_HEADERS.emoji,
      SETTINGS_HEADERS.color,
      SETTINGS_HEADERS.kind,
    ],
  ];
  customCategories.forEach((entry) => {
    rows.push([
      entry.name,
      entry.emoji,
      entry.color,
      CATEGORY_KIND_LABELS[entry.kind] ?? CATEGORY_KIND_LABELS.spending,
    ]);
  });
  return rows;
}

function buildMerchantsSheetRows(merchantMemory: MerchantMemory): SheetRow[] {
  const rows: SheetRow[] = [[SETTINGS_HEADERS.merchant, SETTINGS_HEADERS.category]];
  Object.entries(merchantMemory)
    .sort(([a], [b]) => a.localeCompare(b, 'he'))
    .forEach(([merchant, category]) => {
      rows.push([merchant, category]);
    });
  return rows;
}

function buildTargetsSheetRows(categoryTargets: CategoryTargets): SheetRow[] {
  const rows: SheetRow[] = [[SETTINGS_HEADERS.category, SETTINGS_HEADERS.monthlyTarget]];
  Object.entries(categoryTargets)
    .filter(([, target]) => typeof target === 'number' && Number.isFinite(target) && target >= 0)
    .sort(([a], [b]) => a.localeCompare(b, 'he'))
    .forEach(([category, target]) => {
      rows.push([category, target]);
    });
  return rows;
}

/** Reads a settings Excel file (custom categories + merchant memory sheets). */
export async function parseSettingsFile(file: File): Promise<SettingsParseResult> {
  const buffer = await file.arrayBuffer();
  const workbook = readWorkbookWithLimits(buffer);
  const settings = extractSettingsFromWorkbook(workbook);

  if (settings === null) {
    throw new Error(
      `לא נמצאו גיליונות הגדרות בקובץ. ודא שיש גיליון "${SETTINGS_SHEET_NAMES.categories}" או "${SETTINGS_SHEET_NAMES.merchants}".`
    );
  }

  return settings;
}

function parseCategoriesSheetRows(rows: SheetRow[]): SettingsImportCategory[] {
  const result: SettingsImportCategory[] = [];
  const defaultEmoji = EMOJI_OPTIONS[0];
  const defaultColor = COLOR_OPTIONS[0];

  rows.forEach((row, index) => {
    const name = toSafeString(row[0]).trim();
    const emoji = toSafeString(row[1]).trim();
    const color = toSafeString(row[2]).trim();

    if (index === 0 && name === SETTINGS_HEADERS.name) {
      return;
    }
    if (name.length === 0) {
      return;
    }

    result.push({
      name,
      emoji: emoji.length > 0 ? emoji : defaultEmoji,
      color: color.length > 0 ? color : defaultColor,
      kind: parseCategoryKindLabel(row[3]),
    });
  });

  return result;
}

/** Reads the Hebrew "סוג" cell back into a kind — files without the column stay regular. */
function parseCategoryKindLabel(value: Cell): CategoryKind {
  const label = toSafeString(value).trim();
  const match = (Object.keys(CATEGORY_KIND_LABELS) as CategoryKind[]).find(
    (kind) => CATEGORY_KIND_LABELS[kind] === label
  );
  return match ?? 'spending';
}

function parseMerchantsSheetRows(rows: SheetRow[]): SettingsImportMerchant[] {
  const result: SettingsImportMerchant[] = [];

  rows.forEach((row, index) => {
    const merchant = toSafeString(row[0]).trim();
    const category = toSafeString(row[1]).trim();

    if (index === 0 && merchant === SETTINGS_HEADERS.merchant) {
      return;
    }
    if (merchant.length === 0 || category.length === 0) {
      return;
    }

    result.push({ merchant, category });
  });

  return result;
}

function parseTargetsSheetRows(rows: SheetRow[]): SettingsImportTarget[] {
  const result: SettingsImportTarget[] = [];

  rows.forEach((row, index) => {
    const category = toSafeString(row[0]).trim();
    const rawTarget = row[1];

    if (index === 0 && category === SETTINGS_HEADERS.category) {
      return;
    }
    if (category.length === 0) {
      return;
    }

    const text = toSafeString(rawTarget).trim();
    if (text.length === 0) {
      result.push({ category, monthlyTarget: null });
      return;
    }

    const amount = parseAmount(rawTarget);
    if (!Number.isFinite(amount) || amount < 0) {
      return;
    }
    result.push({ category, monthlyTarget: amount });
  });

  return result;
}

export function downloadWorkbook(workbook: XLSX.WorkBook, fileName: string): void {
  XLSX.writeFile(workbook, fileName);
}

export function buildSheetName(year: number, month: number, isOutlier = false): string {
  const base = formatMonthYear(year, month);
  const name = isOutlier ? `${base}${OUTLIER_SHEET_SUFFIX}` : base;
  return name.slice(0, SHEET_NAME_LIMIT);
}

/** "חודש מוחרג" or "חודש מוחרג: חתונה". Null when this month is not an outlier. */
function outlierMonthLabel(month: MonthData): string | null {
  if (month.isOutlier !== true) return null;
  const note = month.outlierNote?.trim() ?? '';
  return note.length > 0 ? `${EXCEL_HEADERS.outlierMonth}: ${note}` : EXCEL_HEADERS.outlierMonth;
}

export function buildExportFileName(): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now
    .getDate()
    .toString()
    .padStart(2, '0')}`;
  return `מעקב-הוצאות-${stamp}.xlsx`;
}

/** Extracts year + month from a sheet name such as "ינואר 2026". */
export function parseSheetName(sheetName: string): { year: number; month: number } | null {
  const normalized = sheetName.trim();
  const yearMatch = normalized.match(/(19|20)\d{2}/);
  if (!yearMatch) return null;

  const year = Number.parseInt(yearMatch[0], 10);
  const monthIndex = HEBREW_MONTHS.findIndex((name) => normalized.includes(name));
  if (monthIndex === -1) {
    const numericMatch = normalized.match(/(?:^|[^\d])(0?[1-9]|1[0-2])(?:[^\d]|$)/);
    if (!numericMatch) return null;
    return { year, month: Number.parseInt(numericMatch[1], 10) };
  }
  return { year, month: monthIndex + 1 };
}

/** Reads a workbook file into month data plus a preview summary for confirmation. */
export async function parseExcelFile(
  file: File,
  existingMonths: MonthData[]
): Promise<ExcelParseResult> {
  const buffer = await file.arrayBuffer();
  const workbook = readWorkbookWithLimits(buffer);

  const months: MonthData[] = [];
  const skippedSheets: string[] = [];

  workbook.SheetNames.forEach((sheetName) => {
    const normalizedName = normalizeSpaces(sheetName);
    if (
      normalizedName === SETTINGS_SHEET_NAMES.categories ||
      normalizedName === SETTINGS_SHEET_NAMES.merchants ||
      normalizedName === SETTINGS_SHEET_NAMES.targets
    ) {
      return;
    }

    const period = parseSheetName(sheetName);
    const sheet = workbook.Sheets[sheetName];
    if (!period || !sheet) {
      skippedSheets.push(sheetName);
      return;
    }

    const rows = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });

    const parsed = parseSheetRows(rows, period.year, period.month, sheetName);
    if (parsed.income.length === 0 && parsed.expenses.length === 0) {
      skippedSheets.push(sheetName);
      return;
    }
    months.push(parsed);
  });

  if (months.length === 0) {
    throw new Error('לא נמצאו גיליונות תקינים בקובץ. ודא ששם הגיליון בפורמט "ינואר 2026".');
  }

  const settings = extractSettingsFromWorkbook(workbook);

  const preview: ImportPreviewRow[] = months.map((month) => ({
    year: month.year,
    month: month.month,
    incomeCount: month.income.length,
    expenseCount: month.expenses.length,
    creditCount: month.expenses.filter((expense) => expense.amount < 0).length,
    totalIncome: sumIncome(month.income),
    totalExpenses: sumExpenses(month.expenses),
    isOutlier: month.isOutlier === true,
    ...(month.outlierNote !== undefined ? { outlierNote: month.outlierNote } : {}),
    isReplacing: existingMonths.some(
      (existing) => existing.year === month.year && existing.month === month.month
    ),
  }));

  return { months, preview, skippedSheets, settings };
}

/** Pulls optional settings sheets out of any workbook (empty arrays when absent). */
function extractSettingsFromWorkbook(workbook: XLSX.WorkBook): SettingsParseResult | null {
  const categories: SettingsImportCategory[] = [];
  const merchants: SettingsImportMerchant[] = [];
  const targets: SettingsImportTarget[] = [];

  workbook.SheetNames.forEach((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return;

    const rows = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });

    const normalizedName = normalizeSpaces(sheetName);
    if (normalizedName === SETTINGS_SHEET_NAMES.categories) {
      categories.push(...parseCategoriesSheetRows(rows));
      return;
    }
    if (normalizedName === SETTINGS_SHEET_NAMES.merchants) {
      merchants.push(...parseMerchantsSheetRows(rows));
      return;
    }
    if (normalizedName === SETTINGS_SHEET_NAMES.targets) {
      targets.push(...parseTargetsSheetRows(rows));
    }
  });

  if (categories.length === 0 && merchants.length === 0 && targets.length === 0) {
    return null;
  }
  return { categories, merchants, targets };
}

type Section = 'none' | 'income' | 'expenses';

function parseSheetRows(
  rows: SheetRow[],
  year: number,
  month: number,
  sheetName = ''
): MonthData {
  const income: IncomeSource[] = [];
  const expenses: Expense[] = [];
  let section: Section = 'none';
  let isOutlier = sheetName.includes(OUTLIER_SHEET_SUFFIX);
  let outlierNote: string | undefined;

  const applyOutlierCell = (value: string): boolean => {
    const marker = readOutlierMarker(value);
    if (marker === null) return false;
    isOutlier = true;
    if (marker.note !== undefined) outlierNote = marker.note;
    return true;
  };

  rows.forEach((row) => {
    const first = toSafeString(row[0]);
    const second = toSafeString(row[1]);
    const third = row[2];
    const fourth = toSafeString(row[3]);
    const fifth = toSafeString(row[4]);
    const sixth = toSafeString(row[5]);
    const seventh = toSafeString(row[6]);
    const eighth = toSafeString(row[7]);

    if (applyOutlierCell(first)) {
      return;
    }

    if (isSectionHeader(first, EXCEL_HEADERS.income) || isSectionHeader(second, EXCEL_HEADERS.income)) {
      section = 'income';
      return;
    }
    if (
      isSectionHeader(first, EXCEL_HEADERS.expenses) ||
      isSectionHeader(second, EXCEL_HEADERS.expenses)
    ) {
      section = 'expenses';
      row.forEach((cell) => {
        applyOutlierCell(toSafeString(cell));
      });
      return;
    }
    if (isColumnHeaderRow(first, second) || isTotalRow(first)) {
      return;
    }

    if (section === 'income') {
      const amount = parseAmount(third);
      if (amount <= 0) return;
      const label = second || first || 'הכנסה';
      const entry: IncomeSource = {
        id: crypto.randomUUID(),
        label,
        amount,
      };
      if (fourth) {
        entry.date = fourth;
        entry.hash = buildIncomeFingerprint(fourth, label, amount);
      }
      income.push(entry);
      return;
    }

    if (section === 'expenses') {
      // Keep refunds/credits as negative amounts — do not abs or drop them.
      const amount = parseSignedAmount(third);
      if (amount === 0) return;
      expenses.push(
        buildExpense(first, second, amount, fourth, {
          note: fifth.length > 0 ? fifth : undefined,
          hash: sixth.length > 0 ? sixth : undefined,
          source: parseBankSource(seventh),
          cardLast4: normalizeCardLast4(eighth) ?? undefined,
        })
      );
    }
  });

  const parsed: MonthData = { year, month, income, expenses };
  if (isOutlier) {
    parsed.isOutlier = true;
    if (outlierNote !== undefined && outlierNote.length > 0) {
      parsed.outlierNote = outlierNote;
    }
  }
  return parsed;
}

/** "חודש מוחרג" or "חודש מוחרג: <note>". The note is the outlier reason. */
function readOutlierMarker(value: string): { note?: string } | null {
  const text = value.trim();
  const label = EXCEL_HEADERS.outlierMonth;
  if (text === label || text === `${label}:`) return {};
  if (text.startsWith(`${label}:`)) {
    const note = text.slice(label.length + 1).trim();
    return note.length > 0 ? { note } : {};
  }
  return null;
}

function parseBankSource(value: string): BankSource | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'cal' || normalized === 'max' || normalized === 'discount') {
    return normalized;
  }
  return undefined;
}

function buildExpense(
  rawCategory: string,
  description: string,
  amount: number,
  date: string,
  extras: {
    note?: string;
    hash?: string;
    source?: BankSource;
    cardLast4?: string;
  } = {}
): Expense {
  const category: CategoryType = isCategoryType(rawCategory) ? rawCategory : 'אחר';
  const resolvedDescription = description || rawCategory || 'הוצאה';
  const expense: Expense = {
    id: crypto.randomUUID(),
    category,
    description: resolvedDescription,
    amount,
  };
  if (date) {
    expense.date = date;
  }
  if (extras.note !== undefined) {
    expense.note = extras.note;
  }
  if (extras.source !== undefined) {
    expense.source = extras.source;
  }
  if (extras.cardLast4 !== undefined) {
    expense.cardLast4 = extras.cardLast4;
  }

  if (extras.hash !== undefined && extras.hash.length > 0) {
    expense.hash = extras.hash;
  } else if (date) {
    const installment = extractAnyInstallmentMarker(extras.note) ?? undefined;
    const period = periodFromIsoDate(date);
    expense.hash = buildTransactionFingerprint({
      isoDate: date,
      merchant: resolvedDescription,
      chargeAmount: amount,
      installment,
      chargePeriod: installment !== undefined && period !== null ? period : undefined,
      source: extras.source ?? null,
      cardLast4: extras.cardLast4 ?? null,
    });
  }
  return expense;
}

function isSectionHeader(value: string, keyword: string): boolean {
  return value === keyword || value === `${keyword}:`;
}

function isColumnHeaderRow(first: string, second: string): boolean {
  return (
    (first === EXCEL_HEADERS.category && second === EXCEL_HEADERS.description) ||
    first === EXCEL_HEADERS.description ||
    second === EXCEL_HEADERS.amount
  );
}

function isTotalRow(value: string): boolean {
  return value.startsWith(EXCEL_HEADERS.total) || value.startsWith('סה"כ') || value.startsWith('סהכ');
}

/* ------------------------------------------------------------------ *
 * Cal (כאל) credit card statements
 * ------------------------------------------------------------------ */

/** ענף column mapped to app categories — checked before merchant name keywords. */
const BRANCH_TO_CATEGORY: Record<string, CategoryType> = {
  'מזון ומשקאות': 'מזון',
  'מזון מהיר': 'מזון',
  'מסעדות': 'בילויים',
  'ריהוט ובית': 'דיור',
  'תקשורת ומחשבים': 'אחר',
  'רפואה ובריאות': 'בריאות',
  'פנאי בילוי': 'בילויים',
  'רכב ותחבורה': 'תחבורה',
  'ביטוח ופיננסים': 'אחר',
  'מוסדות': 'אחר',
  'אנרגיה': 'דיור',
  'תיירות': 'בילויים',
  'שונות': 'אחר',
};

/**
 * Fallback when ענף is missing or unmapped. The longest matching keyword wins so
 * that "סופר פארם" resolves to בריאות rather than matching "סופר" for מזון.
 * Keywords shorter than three characters are avoided — substring matching on them
 * misfires on unrelated merchant names.
 */
const MERCHANT_KEYWORDS: Array<{ keywords: string[]; category: CategoryType }> = [
  {
    category: 'מזון',
    keywords: ['שופרסל', 'רמי לוי', 'ויקטורי', 'יינות ביתן', 'טיב טעם', 'אושר עד', 'יש חסד', 'סופר', 'מכולת', 'קצביה', 'ירקות'],
  },
  {
    category: 'תחבורה',
    keywords: ['פז ', 'סונול', 'דלק', 'דור אלון', 'רב קו', 'רכבת ישראל', 'אגד', 'פנגו', 'סלופארק', 'yellow', 'חניון', 'טקסי', 'uber', 'גט '],
  },
  {
    category: 'בריאות',
    keywords: ['סופר פארם', 'בית מרקחת', 'מכבי', 'כללית', 'מאוחדת', 'לאומית', 'רופא', 'מרפאה', 'אופטיק', 'שיניים'],
  },
  {
    category: 'בילויים',
    keywords: ['מסעדה', 'מסעדת', 'קפה', 'ארומה', 'לנדוור', 'מקדונלד', 'בורגר', 'פיצה', 'סושי', 'סינמה', 'יס פלאנט', 'תיאטרון', 'הופעה', 'נטפליקס', 'netflix', 'spotify'],
  },
  {
    category: 'ביגוד',
    keywords: ['zara', 'קסטרו', 'רנואר', 'fox', 'h&m', 'אמריקן', 'נעלי', 'אופנה', 'terminal x'],
  },
  {
    category: 'דיור',
    keywords: [
      'שכר דירה',
      'שכירות',
      'שכ"ד',
      'שכ ד',
      'חשמל',
      'תאגיד המים',
      'ארנונה',
      'ועד בית',
      'איקאה',
      'ikea',
      'הום סנטר',
      'אייס',
      'רהיטים',
    ],
  },
  {
    category: 'חינוך',
    keywords: ['ספרים', 'סטימצקי', 'צומת ספרים', 'גן ילדים', 'בית ספר', 'אוניברסיט', 'מכללה', 'קורס', 'חוג '],
  },
];

/** Alternate Cal column titles seen across export versions / Excel re-saves. */
const CAL_HEADER_ALIASES = {
  date: ['תאריך עסקה', 'תאריך החיוב', 'ת. עסקה', 'ת.עסקה', 'תאריך'],
  merchant: ['שם בית עסק', 'שם בית העסק', 'שם העסק', 'בית עסק'],
  transactionAmount: ['סכום עסקה', 'סכום מקורי', 'סכום העסקה'],
  chargeAmount: ['סכום חיוב', 'סכום לחיוב', 'סכום החיוב', 'חיוב'],
  branch: ['ענף', 'קטגוריה', 'סוג ענף'],
  notes: ['הערות', 'הערה', 'פירוט', 'פרטים'],
} as const;

const CAL_DISCLAIMER_PREFIX = 'את המידע המלא';
const CAL_CHARGE_LINE = 'לחיוב';
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86400000;

interface CalColumns {
  date: number;
  merchant: number;
  transactionAmount: number;
  chargeAmount: number;
  branch: number;
  notes: number;
}

/** Cal writes column titles with double spaces, so every comparison is space-normalized. */
function normalizeSpaces(value: unknown): string {
  return toSafeString(value).replace(/\s+/g, ' ').trim();
}

/** First matching column index for any of the known header aliases (exact, space-normalized). */
function indexOfHeaderAlias(headerRow: SheetRow, aliases: readonly string[]): number {
  for (const alias of aliases) {
    const normalizedAlias = normalizeSpaces(alias);
    const index = headerRow.findIndex((cell) => normalizeSpaces(cell) === normalizedAlias);
    if (index !== -1) {
      return index;
    }
  }
  return -1;
}

function rowHasAnyHeaderAlias(row: SheetRow, aliases: readonly string[]): boolean {
  return row.some((cell) => {
    const value = normalizeSpaces(cell);
    return aliases.some((alias) => value === normalizeSpaces(alias));
  });
}

/** True when a sheet carries the Cal transaction table header. */
export function isCalSheet(rows: SheetRow[]): boolean {
  return findCalHeaderRow(rows) !== -1;
}

function findCalHeaderRow(rows: SheetRow[]): number {
  // Prefer specific titles so bare "תאריך" alone does not false-positive other sheets.
  return rows.findIndex(
    (row) =>
      rowHasAnyHeaderAlias(row, CAL_HEADER_ALIASES.merchant) ||
      rowHasAnyHeaderAlias(row, ['תאריך עסקה', 'תאריך החיוב', 'ת. עסקה', 'ת.עסקה'])
  );
}

function mapCalColumns(headerRow: SheetRow): CalColumns | null {
  const columns: CalColumns = {
    date: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.date),
    merchant: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.merchant),
    transactionAmount: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.transactionAmount),
    chargeAmount: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.chargeAmount),
    branch: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.branch),
    notes: indexOfHeaderAlias(headerRow, CAL_HEADER_ALIASES.notes),
  };

  if (columns.merchant === -1 || columns.chargeAmount === -1) {
    return null;
  }
  return columns;
}

/** Excel stores Cal dates as serial numbers counted from 1899-12-30. */
export function excelSerialToISO(serial: number): string {
  if (!Number.isFinite(serial) || serial <= 0) return '';
  const date = new Date(EXCEL_EPOCH_MS + serial * MS_PER_DAY);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

/** Accepts Excel serials, ISO, and common Israeli dd/MM/yyyy variants (with optional time). */
export function parseCalDate(value: unknown): string {
  if (typeof value === 'number') {
    return excelSerialToISO(value);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  let text = toSafeString(value);
  if (text.length === 0) {
    return '';
  }

  // ISO: 2026-01-10 or 2026-01-10T12:00:00 / with space time.
  const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  // Strip trailing time: "10/01/2026 14:30:00" / "10-01-2026 14:30".
  text = text.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?.*$/, '').trim();

  const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (match) {
    const day = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const rawYear = Number.parseInt(match[3], 10);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const date = new Date(Date.UTC(year, month - 1, day));
      if (!Number.isNaN(date.getTime())) {
        return date.toISOString().slice(0, 10);
      }
    }
  }

  const serial = Number.parseFloat(text);
  return Number.isFinite(serial) ? excelSerialToISO(serial) : '';
}

/** dd/MM/yyyy label for display; falls back to the raw cell text. */
function formatDateLabel(iso: string, raw: unknown): string {
  if (!iso) return toSafeString(raw);
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

/**
 * Empty or non-numeric "סכום חיוב" means the charge is still being processed.
 * The sign is preserved so a refund stays a credit rather than becoming a charge.
 * Also handles accounting negatives: (1,234.56) and 1,234.56-
 */
function parseChargeCell(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const text = toSafeString(value);
  if (text.length === 0) return null;

  const parenMatch = text.match(/^\((.*)\)$/);
  const isParenNegative = parenMatch !== null;
  const body = parenMatch ? parenMatch[1] : text;
  const isTrailingMinus = !isParenNegative && /-$/.test(body);
  const cleaned = body.replace(/[^\d.,-]/g, '').replace(/,/g, '').replace(/-/g, '');
  if (cleaned.length === 0) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;
  if (isParenNegative || isTrailingMinus) {
    return -Math.abs(parsed);
  }
  // Preserve a leading minus that survived earlier cleaning
  if (/^\s*-/.test(text)) {
    return -Math.abs(parsed);
  }
  return parsed;
}

/** "תשלום 2 מתוך 12" when the row belongs to an installment plan. */
export function extractInstallment(notes: string): string | null {
  const normalized = normalizeSpaces(notes);
  const hebrew = normalized.match(/תשלום\s*(\d+)\s*מתוך\s*(\d+)/);
  if (hebrew) {
    return `תשלום ${hebrew[1]} מתוך ${hebrew[2]}`;
  }
  const slash = normalized.match(/תשלום\s*(\d+)\s*\/\s*(\d+)/);
  if (slash) {
    return `תשלום ${slash[1]} מתוך ${slash[2]}`;
  }
  const bare = normalized.match(/^(\d+)\s*מתוך\s*(\d+)$/);
  if (bare) {
    return `תשלום ${bare[1]} מתוך ${bare[2]}`;
  }
  return null;
}

export function categoryFromBranch(branch: string): CategoryType | null {
  const normalized = normalizeSpaces(branch);
  return normalized.length > 0 ? (BRANCH_TO_CATEGORY[normalized] ?? null) : null;
}

export function categoryFromMerchant(merchant: string): CategoryType | null {
  // Pad so keywords written with a trailing space (e.g. "פז ") also match at the end.
  const normalized = ` ${normalizeSpaces(merchant).toLowerCase()} `;
  if (normalized.trim().length === 0) return null;

  let best: { category: CategoryType; length: number } | null = null;
  for (const entry of MERCHANT_KEYWORDS) {
    for (const keyword of entry.keywords) {
      const needle = keyword.toLowerCase();
      if (normalized.includes(needle) && (best === null || needle.trim().length > best.length)) {
        best = { category: entry.category, length: needle.trim().length };
      }
    }
  }

  return best?.category ?? null;
}

/** ענף first, merchant keywords second, אחר last. */
export function resolveCalCategory(branch: string, merchant: string): CategoryType {
  return categoryFromBranch(branch) ?? categoryFromMerchant(merchant) ?? 'אחר';
}

/** Stable fingerprint of a card transaction; delegates to the identity module. */
export function buildTransactionHash(
  isoDate: string,
  merchant: string,
  chargeAmount: number,
  installment?: string,
  chargePeriod?: { year: number; month: number },
  source?: BankSource | null,
  cardLast4?: string | null
): string {
  return buildTransactionFingerprint({
    isoDate,
    merchant,
    chargeAmount,
    installment,
    chargePeriod,
    source,
    cardLast4,
  });
}

/** First day of a month as ISO date — used as the stored date for installment charges. */
export function periodToIsoDate(period: { year: number; month: number }): string {
  return `${period.year}-${period.month.toString().padStart(2, '0')}-01`;
}

/** Month bucket for importing a card row — installments use the statement charge month. */
export function resolveCardTransactionPeriod(
  transaction: BankTransaction,
  fallbackPeriod: { year: number; month: number }
): { year: number; month: number } {
  if (transaction.installment !== undefined && transaction.chargePeriod !== undefined) {
    return transaction.chargePeriod;
  }
  return periodFromIsoDate(transaction.date) ?? fallbackPeriod;
}

/** Stored expense date — installments use the charge month, not the original purchase date. */
export function resolveCardExpenseDate(transaction: BankTransaction): string | undefined {
  if (transaction.installment !== undefined && transaction.chargePeriod !== undefined) {
    return periodToIsoDate(transaction.chargePeriod);
  }
  return transaction.date.length > 0 ? transaction.date : undefined;
}

/** Note shown on imported card expenses — keeps installment marker and original purchase date. */
export function buildCardImportNote(transaction: BankTransaction): string | undefined {
  const noteParts: string[] = [];
  if (transaction.chargeAmount < 0) {
    noteParts.push('זיכוי');
  }
  if (transaction.installment !== undefined) {
    const purchaseHint =
      transaction.date.length > 0 ? `רכישה ${transaction.dateLabel}` : null;
    noteParts.push(
      purchaseHint !== null
        ? `${transaction.installment} · ${purchaseHint}`
        : transaction.installment
    );
  }
  return noteParts.length > 0 ? noteParts.join(' · ') : undefined;
}

/** Preview label — installments show charge month plus the original purchase date. */
export function formatCardTransactionDateLabel(transaction: BankTransaction): string {
  if (transaction.installment !== undefined && transaction.chargePeriod !== undefined) {
    return `חיוב ${formatMonthYear(transaction.chargePeriod.year, transaction.chargePeriod.month)} · רכישה ${transaction.dateLabel}`;
  }
  return transaction.dateLabel;
}

/** Charge month from the "עסקאות לחיוב ב-..." header line. */
export function parseCalChargePeriod(text: string): { year: number; month: number } | null {
  const normalized = normalizeSpaces(text);

  const fullDate = normalized.match(/(\d{1,2})[./-](\d{1,2})[./-]((?:19|20)\d{2})/);
  if (fullDate) {
    const month = Number.parseInt(fullDate[2], 10);
    const year = Number.parseInt(fullDate[3], 10);
    if (month >= 1 && month <= 12) {
      return { year, month };
    }
  }

  const monthYear = normalized.match(/(\d{1,2})[./-]((?:19|20)\d{2})/);
  if (monthYear) {
    const month = Number.parseInt(monthYear[1], 10);
    const year = Number.parseInt(monthYear[2], 10);
    if (month >= 1 && month <= 12) {
      return { year, month };
    }
  }

  const yearMatch = normalized.match(/(19|20)\d{2}/);
  const monthIndex = HEBREW_MONTHS.findIndex((name) => normalized.includes(name));
  if (yearMatch && monthIndex !== -1) {
    return { year: Number.parseInt(yearMatch[0], 10), month: monthIndex + 1 };
  }

  return null;
}

function findChargePeriod(rows: SheetRow[], headerIndex: number): { year: number; month: number } | null {
  for (let index = 0; index < headerIndex; index += 1) {
    const line = rows[index].map((cell) => toSafeString(cell)).join(' ');
    const normalized = normalizeSpaces(line);
    if (
      normalized.includes(CAL_CHARGE_LINE) ||
      normalized.includes('חיוב ב') ||
      normalized.includes('לחודש') ||
      normalized.includes('עסקאות ל')
    ) {
      const period = parseCalChargePeriod(line);
      if (period) {
        return period;
      }
    }
  }
  return null;
}

function isCalDisclaimerRow(row: SheetRow): boolean {
  return row.some((cell) => normalizeSpaces(cell).startsWith(CAL_DISCLAIMER_PREFIX));
}

function isBlankRow(row: SheetRow): boolean {
  return row.every((cell) => toSafeString(cell).length === 0);
}

/** Reads the transaction table out of a Cal sheet. */
export function parseCalRows(
  rows: SheetRow[],
  chargePeriod: { year: number; month: number } | null = null,
  sourceMeta: { source: 'cal'; cardLast4?: string } = { source: 'cal' }
): BankTransaction[] {
  const headerIndex = findCalHeaderRow(rows);
  if (headerIndex === -1) return [];

  const columns = mapCalColumns(rows[headerIndex]);
  if (!columns) return [];

  const transactions: BankTransaction[] = [];

  rows.slice(headerIndex + 1).forEach((row) => {
    if (isBlankRow(row) || isCalDisclaimerRow(row)) return;

    const merchant = toSafeString(row[columns.merchant]);
    const rawDate = columns.date === -1 ? '' : row[columns.date];
    const isoDate = parseCalDate(rawDate);
    if (merchant.length === 0 && isoDate.length === 0) return;

    const charge = parseChargeCell(row[columns.chargeAmount]);
    const chargeAmount = charge ?? 0;
    const branch = columns.branch === -1 ? '' : toSafeString(row[columns.branch]);
    const notes = columns.notes === -1 ? '' : toSafeString(row[columns.notes]);
    const installment = extractInstallment(notes);

    const transaction: BankTransaction = {
      id: crypto.randomUUID(),
      date: isoDate,
      dateLabel: formatDateLabel(isoDate, rawDate),
      merchant: merchant.length > 0 ? merchant : 'עסקה ללא שם',
      transactionAmount:
        columns.transactionAmount === -1 ? chargeAmount : parseAmount(row[columns.transactionAmount]),
      chargeAmount,
      branch,
      notes,
      category: resolveCalCategory(branch, merchant),
      isPending: charge === null,
      source: sourceMeta.source,
      hash: buildTransactionHash(
        isoDate,
        merchant,
        chargeAmount,
        installment ?? undefined,
        installment ? chargePeriod ?? undefined : undefined,
        sourceMeta.source,
        sourceMeta.cardLast4 ?? null
      ),
    };
    if (installment) {
      transaction.installment = installment;
    }
    if (chargePeriod) {
      transaction.chargePeriod = chargePeriod;
    }
    if (sourceMeta.cardLast4) {
      transaction.cardLast4 = sourceMeta.cardLast4;
    }

    transactions.push(transaction);
  });

  return transactions;
}

/** Parses a Cal statement file, detecting the format from its column headers. */
export async function parseCalFile(file: File): Promise<BankImportResult> {
  const buffer = await file.arrayBuffer();
  const workbook = readWorkbookWithLimits(buffer);

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const rows = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });
    if (!isCalSheet(rows)) continue;

    const headerIndex = findCalHeaderRow(rows);
    const chargePeriod = findChargePeriod(rows, headerIndex);
    const cardLast4 =
      extractCardLast4FromHeaderRows(rows.slice(0, Math.max(headerIndex, 0))) ?? undefined;
    const transactions = parseCalRows(rows, chargePeriod, { source: 'cal', cardLast4 });
    if (transactions.length === 0) {
      throw new Error('זוהה קובץ כאל אך לא נמצאו בו עסקאות.');
    }

    const result: BankImportResult = {
      source: 'cal',
      sheetName,
      fileCount: 1,
      chargePeriod,
      transactions,
    };
    if (cardLast4) {
      result.cardLast4 = cardLast4;
    }
    return result;
  }

  throw new Error('הקובץ אינו דוח עסקאות של כאל. ודא שהקובץ הורד מאתר כאל ללא שינויים.');
}

/* ------------------------------------------------------------------ *
 * Max (מקס) credit card statements
 * ------------------------------------------------------------------ */

/** Alternate Max column titles across export versions. */
const MAX_HEADER_ALIASES = {
  date: ['תאריך עסקה', 'תאריך החיוב', 'תאריך', 'ת. עסקה'],
  merchant: ['שם בית העסק', 'שם בית עסק', 'שם העסק', 'בית עסק'],
  category: ['קטגוריה', 'ענף', 'סיווג'],
  chargeAmount: ['סכום חיוב', 'סכום לחיוב', 'סכום', 'חיוב'],
  chargeCurrency: ['מטבע חיוב', 'מטבע', 'מטבע הסכום'],
  transactionType: ['סוג עסקה', 'סוג', 'סוג החיוב'],
  notes: ['הערות', 'הערה', 'פירוט', 'פרטים'],
} as const;

const MAX_TOTAL_PREFIX = 'סך הכל';
const MAX_INSTALLMENTS_TYPE = 'תשלומים';

/** Max's own category names mapped to app categories. */
const MAX_CATEGORY_MAP: Record<string, CategoryType> = {
  'מסעדות, קפה וברים': 'בילויים',
  'קוסמטיקה וטיפוח': 'ביגוד',
  'סופרמרקט': 'מזון',
  'קניות באינטרנט': 'אחר',
  'ביגוד והנעלה': 'ביגוד',
  'בריאות ורפואה': 'בריאות',
  'דלק ותחנות שירות': 'תחבורה',
  'תחבורה ציבורית': 'תחבורה',
  'חינוך': 'חינוך',
  'בילויים ופנאי': 'בילויים',
  'ביטוח': 'אחר',
  'תקשורת': 'אחר',
  'שירותים': 'אחר',
};

interface MaxColumns {
  date: number;
  merchant: number;
  category: number;
  chargeAmount: number;
  transactionType: number;
  notes: number;
}

function findMaxHeaderRow(rows: SheetRow[]): number {
  return rows.findIndex((row) => {
    const hasMerchant = rowHasAnyHeaderAlias(row, MAX_HEADER_ALIASES.merchant);
    // Keep detection charge titles relatively specific — bare "סכום"/"חיוב" collide with Cal.
    const hasCharge = rowHasAnyHeaderAlias(row, [
      'סכום חיוב',
      'סכום לחיוב',
      'סכום החיוב',
    ]);
    if (!hasMerchant || !hasCharge) {
      return false;
    }

    const hasCurrency = rowHasAnyHeaderAlias(row, MAX_HEADER_ALIASES.chargeCurrency);
    if (hasCurrency) {
      return true;
    }

    // Newer Max exports may omit currency but still use קטגוריה (Cal uses ענף).
    const hasMaxCategory = rowHasAnyHeaderAlias(row, ['קטגוריה']);
    const hasCalBranch = rowHasAnyHeaderAlias(row, ['ענף']);
    return hasMaxCategory && !hasCalBranch;
  });
}

/** True when a sheet carries the Max transaction table header. */
export function isMaxSheet(rows: SheetRow[]): boolean {
  return findMaxHeaderRow(rows) !== -1;
}

function mapMaxColumns(headerRow: SheetRow): MaxColumns | null {
  const columns: MaxColumns = {
    date: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.date),
    merchant: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.merchant),
    category: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.category),
    chargeAmount: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.chargeAmount),
    transactionType: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.transactionType),
    notes: indexOfHeaderAlias(headerRow, MAX_HEADER_ALIASES.notes),
  };

  if (columns.merchant === -1 || columns.chargeAmount === -1) {
    return null;
  }
  return columns;
}

/** Max writes dates as DD-MM-YYYY text; anything else falls back to the Cal parser. */
export function parseMaxDate(value: unknown): string {
  const text = toSafeString(value).replace(/\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?.*$/, '').trim();
  const match = text.match(/^(\d{1,2})-(\d{1,2})-(\d{2,4})$/);
  if (match) {
    const day = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const rawYear = Number.parseInt(match[3], 10);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
    }
  }
  return parseCalDate(value);
}

export function resolveMaxCategory(rawCategory: string): CategoryType {
  const normalized = normalizeSpaces(rawCategory);
  return MAX_CATEGORY_MAP[normalized] ?? 'אחר';
}

/** Statement month from lines like "06/2026", "06-2026", or Hebrew month + year. */
function findMaxChargePeriod(rows: SheetRow[], headerIndex: number): { year: number; month: number } | null {
  for (let index = 0; index < headerIndex; index += 1) {
    for (const cell of rows[index]) {
      const normalized = normalizeSpaces(cell);
      const slashOrDash = normalized.match(/^(0?[1-9]|1[0-2])[/-]((?:19|20)\d{2})$/);
      if (slashOrDash) {
        return {
          year: Number.parseInt(slashOrDash[2], 10),
          month: Number.parseInt(slashOrDash[1], 10),
        };
      }
      const fromText = parseCalChargePeriod(normalized);
      if (fromText) {
        return fromText;
      }
    }
  }
  return null;
}

function isMaxTotalRow(row: SheetRow): boolean {
  return row.some((cell) => normalizeSpaces(cell).startsWith(MAX_TOTAL_PREFIX));
}

/** Reads the transaction table out of a Max sheet. */
export function parseMaxRows(
  rows: SheetRow[],
  chargePeriod: { year: number; month: number } | null = null,
  sourceMeta: { source: 'max'; cardLast4?: string } = { source: 'max' }
): BankTransaction[] {
  const headerIndex = findMaxHeaderRow(rows);
  if (headerIndex === -1) return [];

  const columns = mapMaxColumns(rows[headerIndex]);
  if (!columns) return [];

  const transactions: BankTransaction[] = [];

  rows.slice(headerIndex + 1).forEach((row) => {
    if (isBlankRow(row) || isMaxTotalRow(row)) return;

    const merchant = toSafeString(row[columns.merchant]);
    const rawDate = columns.date === -1 ? '' : row[columns.date];
    const isoDate = parseMaxDate(rawDate);
    if (merchant.length === 0 && isoDate.length === 0) return;

    // Max may render the amount as "₪ 123.45" text — parseChargeCell strips the symbol.
    const charge = parseChargeCell(row[columns.chargeAmount]);
    const chargeAmount = charge ?? 0;
    const rawCategory = columns.category === -1 ? '' : toSafeString(row[columns.category]);
    const transactionType =
      columns.transactionType === -1 ? '' : toSafeString(row[columns.transactionType]);
    const notes = columns.notes === -1 ? '' : toSafeString(row[columns.notes]);
    const installment =
      extractInstallment(notes) ??
      (transactionType === MAX_INSTALLMENTS_TYPE ? MAX_INSTALLMENTS_TYPE : null);

    const transaction: BankTransaction = {
      id: crypto.randomUUID(),
      date: isoDate,
      dateLabel: formatDateLabel(isoDate, rawDate),
      merchant: merchant.length > 0 ? merchant : 'עסקה ללא שם',
      transactionAmount: chargeAmount,
      chargeAmount,
      branch: rawCategory,
      notes,
      category: resolveMaxCategory(rawCategory),
      isPending: charge === null,
      source: sourceMeta.source,
      hash: buildTransactionHash(
        isoDate,
        merchant,
        chargeAmount,
        installment ?? undefined,
        installment ? chargePeriod ?? undefined : undefined,
        sourceMeta.source,
        sourceMeta.cardLast4 ?? null
      ),
    };
    if (installment) {
      transaction.installment = installment;
    }
    if (chargePeriod) {
      transaction.chargePeriod = chargePeriod;
    }
    if (sourceMeta.cardLast4) {
      transaction.cardLast4 = sourceMeta.cardLast4;
    }

    transactions.push(transaction);
  });

  return transactions;
}

/** Message prefix the import modal uses to show the "unknown format" badge. */
export const UNKNOWN_FORMAT_ERROR = 'פורמט לא מוכר';

/** Parses a credit card statement (Cal or Max), detecting the format per sheet. */
export async function parseCardFile(file: File): Promise<BankImportResult> {
  const buffer = await file.arrayBuffer();
  const workbook = readWorkbookWithLimits(buffer);

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const rows = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });

    // Max shares the "תאריך עסקה" title with Cal, so its stricter check runs first.
    if (isMaxSheet(rows)) {
      const headerIndex = findMaxHeaderRow(rows);
      const chargePeriod = findMaxChargePeriod(rows, headerIndex);
      const cardLast4 =
        extractCardLast4FromHeaderRows(rows.slice(0, Math.max(headerIndex, 0))) ?? undefined;
      const transactions = parseMaxRows(rows, chargePeriod, { source: 'max', cardLast4 });
      if (transactions.length === 0) {
        throw new Error('זוהה קובץ מקס אך לא נמצאו בו עסקאות.');
      }
      const result: BankImportResult = {
        source: 'max',
        sheetName,
        fileCount: 1,
        chargePeriod,
        transactions,
      };
      if (cardLast4) {
        result.cardLast4 = cardLast4;
      }
      return result;
    }

    if (isCalSheet(rows)) {
      const headerIndex = findCalHeaderRow(rows);
      const chargePeriod = findChargePeriod(rows, headerIndex);
      const cardLast4 =
        extractCardLast4FromHeaderRows(rows.slice(0, Math.max(headerIndex, 0))) ?? undefined;
      const transactions = parseCalRows(rows, chargePeriod, { source: 'cal', cardLast4 });
      if (transactions.length === 0) {
        throw new Error('זוהה קובץ כאל אך לא נמצאו בו עסקאות.');
      }
      const result: BankImportResult = {
        source: 'cal',
        sheetName,
        fileCount: 1,
        chargePeriod,
        transactions,
      };
      if (cardLast4) {
        result.cardLast4 = cardLast4;
      }
      return result;
    }
  }

  throw new Error(
    `${UNKNOWN_FORMAT_ERROR}: הקובץ אינו דוח עסקאות של כאל או מקס. ודא שהקובץ הורד מאתר החברה ללא שינויים.`
  );
}

/* ------------------------------------------------------------------ *
 * Bank Discount (דיסקונט) account statements — income + expenses
 * ------------------------------------------------------------------ */

const DISCOUNT_SHEET_NAME = 'עובר ושב';

/** Alternate Discount column titles across export versions / Excel re-saves. */
const DISCOUNT_HEADER_ALIASES = {
  date: ['תאריך', 'תאריך ערך', 'תאריך רישום', 'תאריך התנועה'],
  description: ['תיאור התנועה', 'תיאור', 'פרטים', 'פירוט התנועה', 'תאור התנועה'],
  amount: [
    '₪ זכות/חובה',
    'זכות/חובה',
    'זכות/חובה ₪',
    'חובה/זכות',
    '₪ חובה/זכות',
    'חובה/זכות ₪',
    'סכום',
    'סכום בש"ח',
    'סכום בש״ח',
  ],
} as const;

/**
 * Investment / securities activity — never income and never an imported
 * bank expense (portfolio moves are not household spending).
 */
const BANK_SECURITIES_KEYWORDS = [
  'ני"ע',
  'ניירות ערך',
  'נייר ערך',
  'פק"מ',
  'פקדון',
  'קופת גמל',
  'קרן השתלמות',
  'קרן נאמנות',
  'כספית',
  'ניוד',
  'תעודת סל',
  'תעודות סל',
  'אלטשולר',
  'מיטב',
  'פסגות',
  'אקסלנס',
  'אי.בי.אי',
  'ibi',
  'ברוקר',
  'מסחר בני',
  'רכישת ני',
  'מכירת ני',
];

/** Bank fees — not useful as day-to-day income/expense rows. */
const BANK_FEE_KEYWORDS = ['עמלת', 'עמלה', 'דמי ניהול', 'ריבית חובה', 'ריבית זכות'];

/**
 * Debit rows that settle a credit-card statement — already imported via
 * "ייבוא עסקאות", so they must not land again as a lump-sum bank expense.
 */
const BANK_CARD_SETTLEMENT_KEYWORDS = [
  'כאל',
  'כ.א.ל',
  'מקס',
  'max',
  'ישראכרט',
  'isracard',
  'ויזה',
  'visa',
  'מסטרקארד',
  'mastercard',
  'לאומי קארד',
  'חיוב כרטיס',
  'כרטיס אשראי',
  'פירעון כרטיס',
];

/** Labels that get the "בדוק ידנית" badge in the preview. */
const AMBIGUOUS_INCOME_LABELS = ['הפקדת שיק', 'העברה נכנסת'];

/** Standing-order / housing keywords for bank debit categorization. */
const BANK_HOUSING_KEYWORDS = [
  'שכר דירה',
  'שכירות',
  'שכ"ד',
  'שכ ד',
  'ארנונה',
  'ועד בית',
  'תאגיד המים',
  'חשמל',
  'גז ',
];

/** Cash withdrawal / ATM — import as expense (category אחר). */
const BANK_CASH_KEYWORDS = [
  'משיכת מזומן',
  'משיכת מזמון',
  'כספומט',
  'atm',
  'משיכה ממכשיר',
  'משיכת נל"ן',
];

interface DiscountColumns {
  date: number;
  description: number;
  amount: number;
}

function findDiscountHeaderRow(rows: SheetRow[]): number {
  return rows.findIndex(
    (row) =>
      rowHasAnyHeaderAlias(row, DISCOUNT_HEADER_ALIASES.description) &&
      rowHasAnyHeaderAlias(row, DISCOUNT_HEADER_ALIASES.amount)
  );
}

/** True for a Discount current-account sheet, by name or by column headers. */
export function isDiscountSheet(sheetName: string, rows: SheetRow[]): boolean {
  return normalizeSpaces(sheetName) === DISCOUNT_SHEET_NAME || findDiscountHeaderRow(rows) !== -1;
}

function mapDiscountColumns(headerRow: SheetRow): DiscountColumns | null {
  const columns: DiscountColumns = {
    date: indexOfHeaderAlias(headerRow, DISCOUNT_HEADER_ALIASES.date),
    description: indexOfHeaderAlias(headerRow, DISCOUNT_HEADER_ALIASES.description),
    amount: indexOfHeaderAlias(headerRow, DISCOUNT_HEADER_ALIASES.amount),
  };

  if (columns.description === -1 || columns.amount === -1) {
    return null;
  }
  return columns;
}

/**
 * Strip dots/punctuation so bank labels like "כ.א.ל חיוב" match keywords
 * such as "כאל" (card settlements must not import as bank expenses).
 */
function normalizeForKeywordMatch(value: string): string {
  return normalizeSpaces(value)
    .toLowerCase()
    .replace(/[.\-_/\\'"״׳`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAnyKeyword(description: string, keywords: string[]): boolean {
  const normalized = normalizeForKeywordMatch(description);
  return keywords.some((keyword) => normalized.includes(normalizeForKeywordMatch(keyword)));
}

/**
 * Bank Hapoalim Bit (ביט) transfers land on a Discount statement as
 * "העברה מ… חשבון ב.הפועלים-ביט". That wording contains both "העברה" and
 * "חשבון", but it is money from another person — not a move between the
 * user's own accounts, and not a credit-card settlement.
 * "ביטוח" starts with "ביט", so the match is anchored on "הפועלים" + "ביט".
 */
function isHapoalimBitTransfer(description: string): boolean {
  const normalized = normalizeForKeywordMatch(description);
  return /הפועלים\s*ביט(?!וח)/.test(normalized);
}

/** Internal transfer between the user's own accounts (kept out of income and expenses). */
function isOwnAccountTransfer(description: string): boolean {
  if (isHapoalimBitTransfer(description)) return false;
  const normalized = normalizeSpaces(description);
  return normalized.includes('העברה') && normalized.includes('חשבון');
}

/**
 * True when a credit row must not be imported as income: fees, securities,
 * and internal transfers between the user's own accounts.
 * Hapoalim Bit credits are real incoming transfers and are kept.
 */
export function shouldExcludeBankRow(description: string): boolean {
  const normalized = normalizeSpaces(description);
  if (matchesAnyKeyword(normalized, BANK_SECURITIES_KEYWORDS)) return true;
  if (matchesAnyKeyword(normalized, BANK_FEE_KEYWORDS)) return true;
  return isOwnAccountTransfer(normalized);
}

/**
 * True when a debit must not become a household expense:
 * credit-card settlements (tracked separately) and securities / investments.
 * Standing orders, outgoing checks, ATM cash withdrawals, and Bit transfers are kept.
 */
export function shouldExcludeBankExpense(description: string): boolean {
  if (matchesAnyKeyword(description, BANK_CARD_SETTLEMENT_KEYWORDS)) return true;
  if (matchesAnyKeyword(description, BANK_SECURITIES_KEYWORDS)) return true;
  if (matchesAnyKeyword(description, BANK_FEE_KEYWORDS)) return true;
  return isOwnAccountTransfer(description);
}

/** Maps a bank debit description to an expense category. */
export function mapBankExpenseCategory(description: string): CategoryType {
  const normalized = normalizeSpaces(description);
  const lower = normalized.toLowerCase();

  if (BANK_HOUSING_KEYWORDS.some((keyword) => lower.includes(keyword.toLowerCase().trim()))) {
    return 'דיור';
  }

  // Outgoing checks and ATM cash — real spending without a merchant category.
  if (
    lower.includes('שיק') ||
    lower.includes('שיקים') ||
    BANK_CASH_KEYWORDS.some((keyword) => lower.includes(keyword.toLowerCase()))
  ) {
    return 'אחר';
  }

  let best: { category: CategoryType; length: number } | null = null;
  for (const entry of MERCHANT_KEYWORDS) {
    for (const keyword of entry.keywords) {
      if (lower.includes(keyword.toLowerCase()) && keyword.length >= (best?.length ?? 0)) {
        best = { category: entry.category, length: keyword.length };
      }
    }
  }
  return best?.category ?? 'אחר';
}

/** Short display label for a bank debit. */
export function mapBankExpenseDescription(description: string): string {
  const normalized = normalizeSpaces(description);
  return normalized.length > 0 ? normalized : 'הוצאה בנקאית';
}

/** Maps a bank movement description to an IncomeSource label. */
export function mapIncomeLabel(description: string): string {
  const normalized = normalizeSpaces(description);
  if (normalized.includes('משכורת') || normalized.toUpperCase().includes('HSBC')) {
    return 'משכורת';
  }
  if (normalized.includes('בטוח לאומי') || normalized.includes('ביטוח לאומי')) {
    return 'ביטוח לאומי';
  }
  if (normalized.includes('העברה מ')) {
    return 'העברה נכנסת';
  }
  if (normalized.includes('הפקדת שיק')) {
    return 'הפקדת שיק';
  }
  return normalized;
}

/** Which side of an ambiguous numeric date is the month. */
export type DiscountDateOrder = 'mdy' | 'dmy';

/**
 * Discount's website CSV is day/month (`13/12/26`, `30/11/26`). Its Excel
 * export can stringify serials as month/day. A single unambiguous date in the
 * column decides the file; when every pair is ambiguous, keep month/day.
 */
export function detectDiscountDateOrder(values: readonly unknown[]): DiscountDateOrder {
  let sawDayFirst = false;
  let sawMonthFirst = false;

  values.forEach((value) => {
    if (typeof value === 'number' || value instanceof Date) return;
    const text = toSafeString(value).replace(/\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?.*$/, '').trim();
    const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
    if (!match) return;

    const first = Number.parseInt(match[1], 10);
    const second = Number.parseInt(match[2], 10);
    if (first > 12 && second >= 1 && second <= 12) sawDayFirst = true;
    if (second > 12 && first >= 1 && first <= 12) sawMonthFirst = true;
  });

  if (sawDayFirst && !sawMonthFirst) return 'dmy';
  return 'mdy';
}

/**
 * Discount Excel dates arrive as serial numbers (preferred) or as M/D/YY text
 * when SheetJS stringifies them. Ambiguous numeric pairs (both ≤ 12) follow
 * `order` (month/day unless the sheet proved day/month).
 * Also accepts ISO and a pair that is unambiguous on its own.
 */
export function parseDiscountDate(value: unknown, order: DiscountDateOrder = 'mdy'): string {
  if (typeof value === 'number' || value instanceof Date) {
    return parseCalDate(value);
  }

  const raw = toSafeString(value);
  if (raw.length === 0) {
    return '';
  }

  // ISO first — unambiguous.
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const text = raw.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?.*$/, '').trim();
  const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!match) {
    return parseCalDate(value);
  }

  const first = Number.parseInt(match[1], 10);
  const second = Number.parseInt(match[2], 10);
  const rawYear = Number.parseInt(match[3], 10);
  const year = rawYear < 100 ? 2000 + rawYear : rawYear;

  let month: number;
  let day: number;
  if (first > 12 && second <= 12) {
    day = first;
    month = second;
  } else if (second > 12 && first <= 12) {
    month = first;
    day = second;
  } else if (order === 'dmy') {
    day = first;
    month = second;
  } else {
    month = first;
    day = second;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toISOString().slice(0, 10);
}

/** Year + month from an ISO date; null when the string is missing or invalid. */
export function periodFromIsoDate(iso: string): { year: number; month: number } | null {
  const match = iso.match(/^(\d{4})-(\d{2})-\d{2}/);
  if (!match) return null;

  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  if (!Number.isFinite(year) || month < 1 || month > 12) {
    return null;
  }
  return { year, month };
}

/** Reads credit (זכות) rows that pass the income filters. */
export function parseDiscountIncomeRows(rows: SheetRow[]): BankIncomeTransaction[] {
  const headerIndex = findDiscountHeaderRow(rows);
  if (headerIndex === -1) return [];

  const columns = mapDiscountColumns(rows[headerIndex]);
  if (!columns) return [];

  const dataRows = rows.slice(headerIndex + 1);
  const dateOrder = detectDiscountDateOrder(
    columns.date === -1 ? [] : dataRows.map((row) => row[columns.date])
  );
  const incomes: BankIncomeTransaction[] = [];

  dataRows.forEach((row) => {
    if (isBlankRow(row) || isTotalRow(toSafeString(row[0]))) return;

    const description = toSafeString(row[columns.description]);
    if (description.length === 0 || shouldExcludeBankRow(description)) return;

    // The sign matters here: only credits (positive) are income.
    const amount = parseChargeCell(row[columns.amount]);
    if (amount === null || amount <= 0) return;

    const rawDate = columns.date === -1 ? '' : row[columns.date];
    const isoDate = parseDiscountDate(rawDate, dateOrder);
    const label = mapIncomeLabel(description);

    incomes.push({
      id: crypto.randomUUID(),
      date: isoDate,
      dateLabel: formatDateLabel(isoDate, rawDate),
      description,
      amount,
      label,
      needsReview: AMBIGUOUS_INCOME_LABELS.includes(label),
    });
  });

  return incomes;
}

/** Reads debit (חובה) rows — rent standing orders, utilities, transfers out. */
export function parseDiscountExpenseRows(rows: SheetRow[]): BankExpenseTransaction[] {
  const headerIndex = findDiscountHeaderRow(rows);
  if (headerIndex === -1) return [];

  const columns = mapDiscountColumns(rows[headerIndex]);
  if (!columns) return [];

  const dataRows = rows.slice(headerIndex + 1);
  const dateOrder = detectDiscountDateOrder(
    columns.date === -1 ? [] : dataRows.map((row) => row[columns.date])
  );
  const expenses: BankExpenseTransaction[] = [];

  dataRows.forEach((row) => {
    if (isBlankRow(row) || isTotalRow(toSafeString(row[0]))) return;

    const description = toSafeString(row[columns.description]);
    if (description.length === 0 || shouldExcludeBankExpense(description)) return;

    const signed = parseChargeCell(row[columns.amount]);
    // Debits are negative on Discount statements.
    if (signed === null || signed >= 0) return;

    const amount = Math.abs(signed);
    const rawDate = columns.date === -1 ? '' : row[columns.date];
    const isoDate = parseDiscountDate(rawDate, dateOrder);
    const cleanedDescription = mapBankExpenseDescription(description);

    expenses.push({
      id: crypto.randomUUID(),
      date: isoDate,
      dateLabel: formatDateLabel(isoDate, rawDate),
      description: cleanedDescription,
      amount,
      category: mapBankExpenseCategory(description),
      hash: buildTransactionHash(isoDate, cleanedDescription, amount, undefined, undefined, 'discount'),
    });
  });

  return expenses;
}

/** Parses a Bank Discount statement file into income + expense rows for preview. */
export async function parseBankIncomeFile(file: File): Promise<BankIncomeImportResult> {
  const workbook = await readBankWorkbook(file);

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const rows = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
      header: 1,
      blankrows: false,
      defval: '',
    });
    if (!isDiscountSheet(sheetName, rows)) continue;

    const incomes = parseDiscountIncomeRows(rows);
    const expenses = parseDiscountExpenseRows(rows);
    if (incomes.length === 0 && expenses.length === 0) {
      throw new Error('זוהה דוח עובר ושב אך לא נמצאו בו תנועות לייבוא.');
    }

    return { source: 'discount', sheetName, fileCount: 1, incomes, expenses };
  }

  throw new Error(
    `${UNKNOWN_FORMAT_ERROR}: הקובץ אינו דוח עובר ושב של בנק דיסקונט. ודא שהקובץ הורד מאתר הבנק ללא שינויים.`
  );
}

/** Merges several card-statement parses into one preview, dropping duplicate fingerprints. */
export function mergeCardImportResults(results: BankImportResult[]): BankImportResult {
  if (results.length === 0) {
    throw new Error('לא נמצאו קבצים תקינים לייבוא.');
  }
  if (results.length === 1) {
    return results[0];
  }

  const seenHashes = new Set<string>();
  const transactions: BankTransaction[] = [];
  results.forEach((result) => {
    result.transactions.forEach((transaction) => {
      const keys = fingerprintKeysForInput({
        isoDate: transaction.date,
        merchant: transaction.merchant,
        chargeAmount: transaction.chargeAmount,
        installment: transaction.installment,
        chargePeriod: transaction.chargePeriod,
        source: transaction.source ?? result.source,
        cardLast4: transaction.cardLast4 ?? result.cardLast4 ?? null,
      });
      if (keys.some((key) => seenHashes.has(key))) return;
      keys.forEach((key) => seenHashes.add(key));
      seenHashes.add(transaction.hash);
      transactions.push(transaction);
    });
  });

  const uniqueSources = Array.from(new Set(results.map((result) => result.source)));
  const chargePeriod =
    results.find((result) => result.chargePeriod !== null)?.chargePeriod ?? null;
  const cardLast4 = results.find((result) => result.cardLast4)?.cardLast4;

  const merged: BankImportResult = {
    source: uniqueSources[0],
    sheetName: `${results.length} קבצים`,
    fileCount: results.length,
    chargePeriod,
    transactions,
  };
  if (uniqueSources.length > 1) {
    merged.sources = uniqueSources;
  }
  if (cardLast4) {
    merged.cardLast4 = cardLast4;
  }
  return merged;
}

/** Fingerprint for deduping income rows across statement files and re-imports. */
export function buildIncomeFingerprint(
  date: string,
  descriptionOrLabel: string,
  amount: number
): string {
  return `${date}|${descriptionOrLabel.trim()}|${amount}`;
}

/** Fingerprints of incomes already stored, so a re-imported bank statement can be flagged. */
export function collectImportedIncomeFingerprints(months: MonthData[]): Set<string> {
  const keys = new Set<string>();
  months.forEach((month) => {
    month.income.forEach((entry) => {
      if (entry.hash) {
        keys.add(entry.hash);
      }
      if (entry.date) {
        keys.add(buildIncomeFingerprint(entry.date, entry.label, entry.amount));
      }
    });
  });
  return keys;
}

/** True when a bank income row matches something already in the store. */
export function isBankIncomeDuplicate(
  income: BankIncomeTransaction,
  existingFingerprints: Set<string>,
  existingMonths: MonthData[] = []
): boolean {
  const candidates = [
    buildIncomeFingerprint(income.date, income.description, income.amount),
    buildIncomeFingerprint(income.date, income.label, income.amount),
  ];
  if (candidates.some((key) => existingFingerprints.has(key))) {
    return true;
  }

  // Legacy rows (before date/hash were stored): same label+amount in the same month.
  const period = periodFromIsoDate(income.date);
  if (!period) return false;
  const month = existingMonths.find(
    (entry) => entry.year === period.year && entry.month === period.month
  );
  if (!month) return false;

  return month.income.some(
    (entry) =>
      entry.label === income.label &&
      entry.amount === income.amount &&
      (entry.date === undefined || entry.date === income.date)
  );
}

/** Merges several Discount statement parses into one preview, dropping exact duplicates. */
export function mergeBankIncomeResults(
  results: BankIncomeImportResult[]
): BankIncomeImportResult {
  if (results.length === 0) {
    throw new Error('לא נמצאו קבצים תקינים לייבוא.');
  }
  if (results.length === 1) {
    return {
      ...results[0],
      expenses: results[0].expenses ?? [],
    };
  }

  const seenIncomes = new Set<string>();
  const incomes: BankIncomeTransaction[] = [];
  const seenExpenseHashes = new Set<string>();
  const expenses: BankExpenseTransaction[] = [];

  results.forEach((result) => {
    result.incomes.forEach((income) => {
      const key = buildIncomeFingerprint(income.date, income.description, income.amount);
      if (seenIncomes.has(key)) return;
      seenIncomes.add(key);
      incomes.push(income);
    });
    (result.expenses ?? []).forEach((expense) => {
      if (seenExpenseHashes.has(expense.hash)) return;
      seenExpenseHashes.add(expense.hash);
      expenses.push(expense);
    });
  });

  return {
    source: 'discount',
    sheetName: `${results.length} קבצים`,
    fileCount: results.length,
    incomes,
    expenses,
  };
}

/** Fingerprints of expenses already stored, so a re-imported statement can be flagged. */
export function collectImportedHashes(months: MonthData[]): Set<string> {
  const hashes = new Set<string>();
  months.forEach((month) => {
    month.expenses.forEach((expense) => {
      fingerprintKeysForExpense(expense).forEach((key) => hashes.add(key));
    });
  });
  return hashes;
}

/** @deprecated Prefer buildLegacyTransactionHash / buildTransactionFingerprint. */
export { buildLegacyTransactionHash };