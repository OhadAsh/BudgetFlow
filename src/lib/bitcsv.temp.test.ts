import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseBankIncomeFile } from './excelParser';

describe('real Discount CSV', () => {
  it('keeps both Hapoalim Bit credits on their November dates', async () => {
    const bytes = readFileSync('/home/ohad/Downloads/עובר ושב_19122026_1446.csv');
    const file = new File([bytes], 'עובר ושב.csv', { type: 'text/csv' });
    const result = await parseBankIncomeFile(file);
    const bit = result.incomes.filter((row) => row.description.includes('הפועלים-ביט'));
    expect(bit.map((row) => `${row.date}|${row.amount}`).sort()).toEqual([
      '2026-11-01|68',
      '2026-11-10|1000',
    ]);
    expect(result.expenses.some((row) => row.description.includes('ויזה'))).toBe(false);
    expect(result.expenses.some((row) => row.description.includes('כ.א.ל'))).toBe(false);
  });
});
