import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getSettlementsUrl,
  formatSettlementSummary,
  copySettlementSummary,
  shareSettlementSummary,
} from './shareSettlement';

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('shareSettlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getSettlementsUrl', () => {
    it('builds the settlements URL using fallback origin in non-browser environment', () => {
      const url = getSettlementsUrl('grp-123');
      expect(url).toMatch(/\/group\/grp-123\/settlements$/);
    });
  });

  describe('formatSettlementSummary', () => {
    it('formats English summary with settlements, total spend, and URL', () => {
      const text = formatSettlementSummary({
        groupName: 'Tokyo Trip',
        groupId: 'trip-1',
        settlements: [
          { fromName: 'Alice', toName: 'Bob', amount: 1250 },
          { fromName: 'Charlie', toName: 'Bob', amount: 300 },
        ],
        currencyCode: 'JPY',
        totalSpend: 4500,
        isZh: false,
      });

      expect(text).toContain('🍕 SLICE | "Tokyo Trip" Settlement Summary');
      expect(text).toContain('💰 Total Spend: JPY 4,500');
      expect(text).toContain('📋 Suggested Payments:');
      expect(text).toContain('• Alice ➔ Bob: JPY 1,250');
      expect(text).toContain('• Charlie ➔ Bob: JPY 300');
      expect(text).toContain('🔗 View details:');
      expect(text).toContain('/group/trip-1/settlements');
    });

    it('formats Traditional Chinese summary with settlements', () => {
      const text = formatSettlementSummary({
        groupName: '東京五日遊',
        groupId: 'trip-2',
        settlements: [{ fromName: '小明', toName: '小華', amount: 500 }],
        currencyCode: 'TWD',
        totalSpend: 2000,
        isZh: true,
      });

      expect(text).toContain('🍕 SLICE｜「東京五日遊」結算明細');
      expect(text).toContain('💰 總支出：TWD 2,000');
      expect(text).toContain('📋 建議付款方式：');
      expect(text).toContain('• 小明 ➔ 小華: TWD 500');
      expect(text).toContain('🔗 查看完整明細：');
      expect(text).toContain('/group/trip-2/settlements');
    });

    it('shows all-settled message when there are no pending settlements', () => {
      const zhText = formatSettlementSummary({
        groupName: 'Weekend',
        groupId: 'g-1',
        settlements: [],
        isZh: true,
      });
      const enText = formatSettlementSummary({
        groupName: 'Weekend',
        groupId: 'g-1',
        settlements: [],
        isZh: false,
      });

      expect(zhText).toContain('🎉 所有帳目已結清，無須付款！');
      expect(enText).toContain('🎉 All settled! No payments needed.');
    });

    it('omits URL when includeUrl is false (for native share sheet)', () => {
      const text = formatSettlementSummary({
        groupName: 'Trip',
        groupId: 'g-2',
        settlements: [{ fromName: 'A', toName: 'B', amount: 100 }],
        isZh: false,
        includeUrl: false,
      });

      expect(text).not.toContain('View details:');
      expect(text).not.toContain('/group/g-2/settlements');
    });
  });

  describe('copySettlementSummary', () => {
    it('copies formatted summary to clipboard and returns true', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });

      const ok = await copySettlementSummary({
        groupName: 'Dinner',
        groupId: 'd-1',
        settlements: [{ fromName: 'A', toName: 'B', amount: 250 }],
        currencyCode: 'TWD',
        isZh: false,
      });

      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0][0]).toContain('• A ➔ B: TWD 250');
      expect(writeText.mock.calls[0][0]).toContain('/group/d-1/settlements');
    });

    it('returns false when clipboard write fails', async () => {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'));
      vi.stubGlobal('navigator', { clipboard: { writeText } });

      const ok = await copySettlementSummary({
        groupName: 'Dinner',
        groupId: 'd-1',
        settlements: [],
        isZh: true,
      });

      expect(ok).toBe(false);
    });
  });

  describe('shareSettlementSummary', () => {
    it('uses navigator.share on mobile without duplicating URL in text', async () => {
      const share = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
        share,
        clipboard: { writeText: vi.fn() },
      });

      await shareSettlementSummary({
        groupName: 'Osaka',
        groupId: 'osaka-1',
        settlements: [{ fromName: 'A', toName: 'B', amount: 100 }],
        currencyCode: 'JPY',
        isZh: false,
      });

      expect(share).toHaveBeenCalledTimes(1);
      const payload = share.mock.calls[0][0];
      expect(payload.url).toContain('/group/osaka-1/settlements');
      expect(payload.text).not.toContain('/group/osaka-1/settlements');
      expect(payload.text).toContain('• A ➔ B: JPY 100');
    });

    it('falls back to clipboard copy on desktop', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        clipboard: { writeText },
      });

      await shareSettlementSummary({
        groupName: 'Osaka',
        groupId: 'osaka-1',
        settlements: [{ fromName: 'A', toName: 'B', amount: 100 }],
        currencyCode: 'JPY',
        isZh: false,
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0][0]).toContain('/group/osaka-1/settlements');
    });
  });
});
