import { describe, expect, it } from 'vitest';
import {
  extractInstallment,
  isCalSheet,
  isDiscountSheet,
  isMaxSheet,
  parseCalChargePeriod,
  parseCalDate,
  parseCalRows,
  detectDiscountDateOrder,
  parseBankIncomeFile,
  parseDiscountDate,
  parseDiscountExpenseRows,
  parseDiscountIncomeRows,
  parseMaxDate,
  parseMaxRows,
  sanitizeBankCsvText,
  shouldExcludeBankExpense,
  shouldExcludeBankRow,
} from './excelParser';
import {
  buildTransactionFingerprint,
  isDuplicateFingerprint,
} from './transactionIdentity';

describe('parseCalDate / parseMaxDate variants', () => {
  it('parses dd/MM/yyyy, dots, dashes, two-digit year, and trailing time', () => {
    expect(parseCalDate('10/01/2026')).toBe('2026-01-10');
    expect(parseCalDate('10.01.2026')).toBe('2026-01-10');
    expect(parseCalDate('10-01-26')).toBe('2026-01-10');
    expect(parseCalDate('10/01/2026 14:30:00')).toBe('2026-01-10');
    expect(parseCalDate('2026-01-10')).toBe('2026-01-10');
    expect(parseCalDate('2026-01-10T08:00:00')).toBe('2026-01-10');
  });

  it('parses Excel serial numbers and rejects garbage', () => {
    // 2026-01-10 ≈ serial 46032 from the 1899-12-30 epoch used by Excel.
    expect(parseCalDate(46032)).toBe('2026-01-10');
    expect(parseCalDate('לא תאריך')).toBe('');
    expect(parseCalDate('')).toBe('');
  });

  it('parses Max DD-MM-YYYY and falls back to Cal formats', () => {
    expect(parseMaxDate('10-01-2026')).toBe('2026-01-10');
    expect(parseMaxDate('10-01-26')).toBe('2026-01-10');
    expect(parseMaxDate('10/01/2026')).toBe('2026-01-10');
  });
});

describe('Cal parser — header aliases & edge rows', () => {
  it('accepts alternate Cal column titles (שם בית העסק / סכום לחיוב)', () => {
    const rows = parseCalRows(
      [
        ['עסקאות לחיוב ב-01/03/2026'],
        ['תאריך החיוב', 'שם בית העסק', 'סכום לחיוב', 'קטגוריה', 'הערה'],
        ['15/03/2026', 'סופר שכונתי', 120.5, 'מזון', ''],
        ['', '', '', '', ''],
        ['את המידע המלא מופיע באתר'],
        [null, null, null],
        ['לא תאריך', '', 'abc', '', ''],
      ],
      { year: 2026, month: 3 },
      { source: 'cal' }
    );

    expect(isCalSheet([
      ['תאריך החיוב', 'שם בית העסק', 'סכום לחיוב'],
    ])).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].merchant).toBe('סופר שכונתי');
    expect(rows[0].chargeAmount).toBe(120.5);
    expect(rows[0].date).toBe('2026-03-15');
    expect(rows[0].category).toBe('מזון');
  });

  it('keeps installment notes and marks pending empty charge cells', () => {
    const rows = parseCalRows(
      [
        ['תאריך עסקה', 'שם בית עסק', 'סכום עסקה', 'סכום חיוב', 'ענף', 'הערות'],
        ['01/02/2026', 'חנות רהיטים', 1200, 100, '', 'תשלום 1 מתוך 12'],
        ['02/02/2026', 'ממתין', 50, '', 'אחר', ''],
        ['03/02/2026', 'גם', 50, 50, 'אחר', 'תשלום 2 / 12'],
      ],
      { year: 2026, month: 2 },
      { source: 'cal' }
    );

    expect(rows).toHaveLength(3);
    expect(rows[0].installment).toBe('תשלום 1 מתוך 12');
    expect(rows[1].isPending).toBe(true);
    expect(rows[1].chargeAmount).toBe(0);
    expect(extractInstallment('תשלום 2 / 12')).toBe('תשלום 2 מתוך 12');
    expect(rows[2].installment).toBe('תשלום 2 מתוך 12');
  });

  it('parses charge period from Hebrew month text', () => {
    expect(parseCalChargePeriod('עסקאות לחיוב במרץ 2026')).toEqual({
      year: 2026,
      month: 3,
    });
  });
});

describe('Max parser — header aliases & edge rows', () => {
  it('accepts Max sheet without מטבע חיוב when קטגוריה is present', () => {
    const rows = parseMaxRows(
      [
        ['06-2026'],
        ['תאריך עסקה', 'שם העסק', 'קטגוריה', 'סכום חיוב', 'הערות'],
        ['10-01-2026', 'קפה', 'מסעדות, קפה וברים', '₪ 45.00', ''],
        ['סך הכל', '', '', 45, ''],
        ['', '', '', '', ''],
      ],
      { year: 2026, month: 6 },
      { source: 'max' }
    );

    expect(
      isMaxSheet([
        ['תאריך עסקה', 'שם העסק', 'קטגוריה', 'סכום חיוב', 'הערות'],
      ])
    ).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].merchant).toBe('קפה');
    expect(rows[0].chargeAmount).toBe(45);
    expect(rows[0].category).toBe('בילויים');
  });

  it('does not classify a classic Cal sheet as Max', () => {
    const calHeader = [
      'תאריך עסקה',
      'שם בית עסק',
      'סכום עסקה',
      'סכום חיוב',
      'סוג עסקה',
      'ענף',
      'הערות',
    ];
    expect(isMaxSheet([calHeader])).toBe(false);
    expect(isCalSheet([calHeader])).toBe(true);
  });

  it('marks Max transaction-type installments', () => {
    const rows = parseMaxRows(
      [
        ['תאריך עסקה', 'שם בית העסק', 'קטגוריה', 'סכום חיוב', 'מטבע חיוב', 'סוג עסקה', 'הערות'],
        ['05-03-2026', 'חנות', 'ביגוד והנעלה', 200, '₪', 'תשלומים', ''],
      ],
      { year: 2026, month: 3 },
      { source: 'max' }
    );
    expect(rows[0].installment).toBe('תשלומים');
  });
});

describe('Discount parser — aliases, filters, bad rows', () => {
  it('parses alternate Discount headers and M/D date text', () => {
    expect(parseDiscountDate('3/15/26')).toBe('2026-03-15');
    expect(parseDiscountDate('15/03/2026')).toBe('2026-03-15');
    expect(parseDiscountDate('2026-03-15')).toBe('2026-03-15');

    const sheet = [
      ['תאריך ערך', 'תיאור', 'זכות/חובה'],
      ['3/10/2026', 'משכורת חברה', 15000],
      ['3/11/2026', 'שכר דירה', -4200],
      ['3/12/2026', 'כ.א.ל חיוב', -900],
      ['3/13/2026', 'עמלת פעולה', -5],
      ['', '', ''],
      ['סה"כ', '', 0],
      ['3/14/2026', '', -10],
      ['3/15/2026', 'העברה מחשבון אחר', 100],
    ];

    expect(isDiscountSheet('עובר ושב', sheet)).toBe(true);
    expect(isDiscountSheet('גיליון1', sheet)).toBe(true);

    const incomes = parseDiscountIncomeRows(sheet);
    const expenses = parseDiscountExpenseRows(sheet);

    expect(incomes).toHaveLength(1);
    expect(incomes[0].label).toBe('משכורת');
    expect(incomes[0].amount).toBe(15000);

    expect(expenses).toHaveLength(1);
    expect(expenses[0].description).toBe('שכר דירה');
    expect(expenses[0].category).toBe('דיור');
    expect(expenses[0].amount).toBe(4200);

    expect(shouldExcludeBankExpense('כ.א.ל חיוב')).toBe(true);
    expect(shouldExcludeBankExpense('חיוב לכרטיס ויזה 1234')).toBe(true);
    expect(shouldExcludeBankRow('עמלת פעולה')).toBe(true);
    expect(shouldExcludeBankRow('העברה מחשבון אחר')).toBe(true);
    expect(shouldExcludeBankRow('העברה מחשבון ביטוח')).toBe(true);
    expect(
      shouldExcludeBankRow(
        'העברה מדני כהן חשבון ב.הפועלים-ביט Withdrawal to bank account'
      )
    ).toBe(false);
    expect(
      shouldExcludeBankExpense('העברה אל לקוח חשבון ב.הפועלים-ביט תשלום')
    ).toBe(false);
  });

  it('keeps Hapoalim Bit credits and reads the website CSV as day/month', () => {
    expect(detectDiscountDateOrder(['13/12/26', '10/11/26', '01/11/26'])).toBe('dmy');
    expect(detectDiscountDateOrder(['3/15/26', '3/10/2026'])).toBe('mdy');
    expect(parseDiscountDate('10/11/26', 'dmy')).toBe('2026-11-10');
    expect(parseDiscountDate('10/11/26', 'mdy')).toBe('2026-10-11');

    const sheet = [
      ['תאריך', 'יום ערך', 'תיאור התנועה', 'זכות/חובה ₪'],
      ['13/12/26', '13/12/26', 'חברת דוגמה משכורת', '12,345.67'],
      ['02/12/26', '02/12/26', 'כ.א.ל חיוב', '-15,000.5'],
      ['02/12/26', '02/12/26', 'חיוב לכרטיס ויזה 1234', '-5,000.25'],
      [
        '10/11/26',
        '10/11/26',
        'העברה מדני כהן חשבון ב.הפועלים-ביט Withdrawal to bank account',
        '500',
      ],
      ['01/11/26', '01/11/26', 'הו"ק ליוסי מזרחי לסניף 12-345', '-3,000'],
      [
        '08/10/26',
        '08/10/26',
        'העברה ממיכל אברהם חשבון 12-345-0000-000012345 כרטיס טיסה',
        '800',
      ],
    ];

    expect(isDiscountSheet('Sheet1', sheet)).toBe(true);

    const incomes = parseDiscountIncomeRows(sheet);
    expect(incomes.map((row) => row.amount).sort((a, b) => a - b)).toEqual([500, 12345.67]);
    const bit = incomes.find((row) => row.amount === 500);
    expect(bit?.date).toBe('2026-11-10');
    expect(bit?.label).toBe('העברה נכנסת');
    expect(bit?.needsReview).toBe(true);

    const expenses = parseDiscountExpenseRows(sheet);
    expect(expenses).toHaveLength(1);
    expect(expenses[0].description).toContain('הו"ק');
    expect(expenses[0].amount).toBe(3000);
    expect(expenses[0].date).toBe('2026-11-01');
  });

  it('reads a Discount website CSV without turning Bit dates into month/day', async () => {
    const csv = [
      'תאריך,יום ערך,תיאור התנועה,זכות/חובה ₪',
      '"13/12/26","13/12/26","חברת דוגמה משכורת","12,345.67"',
      '"10/11/26","10/11/26","העברה מדני כהן חשבון ב.הפועלים-ביט Withdrawal to bank account","500"',
      '"02/12/26","02/12/26","כ.א.ל חיוב","-15,000.5"',
      '"02/12/26","02/12/26","חיוב לכרטיס ויזה 1234","-5,000.25"',
      '"01/11/26","01/11/26","העברה מרונית לוי חשבון ב.הפועלים-ביט Withdrawal to Bank Account","75"',
    ].join('\n');
    const file = new File([`\uFEFF${csv}`], 'עובר ושב.csv', { type: 'text/csv' });
    const result = await parseBankIncomeFile(file);

    expect(result.incomes.map((row) => `${row.date}|${row.amount}`).sort()).toEqual([
      '2026-11-01|75',
      '2026-11-10|500',
      '2026-12-13|12345.67',
    ]);
    expect(result.expenses).toHaveLength(0);
  });
});

describe('Discount CSV with unescaped inner quotes (הו"ק, מט"י)', () => {
  it('escapes only quotes that sit inside a word', () => {
    expect(sanitizeBankCsvText('"a","הו"ק","-3,000"')).toBe('"a","הו""ק","-3,000"');
    expect(sanitizeBankCsvText('"x","מט"י, לפי 14 יח\'","-12.95"')).toBe(
      '"x","מט""י, לפי 14 יח\'","-12.95"'
    );
    // Already-valid CSV is left untouched.
    const valid = '"01/12/26","01/12/26","שכר דירה","-3,000"';
    expect(sanitizeBankCsvText(valid)).toBe(valid);
  });

  it('keeps a standing order as a debit and does not invent a +250 credit', async () => {
    // Mirrors the real website export: the inner quote is NOT doubled, rows have a trailing comma.
    const csv = [
      'תאריך,יום ערך,תיאור התנועה,זכות/חובה ₪, יתרה ₪, אסמכתה,עמלה,ערוץ ביצוע',
      '"01/12/26","01/12/26","הו"ק ליוסי מזרחי לסניף 12-345","-3,000","90,000.00","1001      ","ערוץ ישיר","סניף",',
      '"02/12/26","30/11/26","עמלת פעולה בערוץ ישיר-מט"י, לפי 14 יח\'","-12.95","93,000.00","1002      ","","סניף",',
      '"10/11/26","10/11/26","העברה מדני כהן חשבון ב.הפועלים-ביט Withdrawal to bank account","500","93,012.95","1003      ","ערוץ ישיר","יזום מחשב",',
      '"02/11/26","02/11/26","כ.א.ל חיוב","-15,000.5","92,512.95","1004      ","ערוץ ישיר","יזום מחשב",',
    ].join('\n');
    const file = new File([`\uFEFF${csv}`], 'עובר ושב.csv', { type: 'text/csv' });
    const result = await parseBankIncomeFile(file);

    // Only the Bit credit is income — no phantom 250 from a column shift.
    expect(result.incomes.map((row) => `${row.date}|${row.amount}`)).toEqual(['2026-11-10|500']);

    // The standing order is a single 3,000 expense; the fee and the card settlement are filtered.
    expect(result.expenses).toHaveLength(1);
    expect(result.expenses[0].description).toContain('הו"ק');
    expect(result.expenses[0].amount).toBe(3000);
    expect(result.expenses[0].date).toBe('2026-12-01');
  });
});

describe('duplicate fingerprints across re-parse', () => {
  it('same Cal row yields a stable fingerprint for duplicate detection', () => {
    const sheet = [
      ['תאריך עסקה', 'שם בית עסק', 'סכום עסקה', 'סכום חיוב', 'ענף', 'הערות'],
      ['10/01/2026', 'סופר', 50, 50, 'מזון', ''],
    ];
    const first = parseCalRows(sheet, { year: 2026, month: 1 }, { source: 'cal', cardLast4: '1234' });
    const second = parseCalRows(sheet, { year: 2026, month: 1 }, { source: 'cal', cardLast4: '1234' });

    expect(first[0].hash).toBe(second[0].hash);

    const existing = new Set([first[0].hash]);
    const input = {
      isoDate: second[0].date,
      merchant: second[0].merchant,
      chargeAmount: second[0].chargeAmount,
      source: 'cal' as const,
      cardLast4: '1234',
    };
    expect(
      isDuplicateFingerprint(existing, input, buildTransactionFingerprint(input))
    ).toBe(true);
  });
});