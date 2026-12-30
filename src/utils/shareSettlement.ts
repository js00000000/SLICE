import toast from 'react-hot-toast';

export interface SettlementSummaryItem {
  fromName: string;
  toName: string;
  amount: number;
}

export interface SettlementSummaryOptions {
  groupName?: string;
  groupId: string;
  settlements: SettlementSummaryItem[];
  currencyCode?: string;
  totalSpend?: number;
  isZh: boolean;
  includeUrl?: boolean;
}

export interface ShareSettlementOptions extends SettlementSummaryOptions {
  copiedToastMsg?: string;
  copyErrorMsg?: string;
}

/**
 * Returns the canonical URL for viewing a group's settlements on the web.
 */
export function getSettlementsUrl(groupId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://slice.fusion-labs.cc';
  return `${origin}/group/${groupId}/settlements`;
}

/**
 * Formats a human-readable, chat-ready settlement summary for copying or sharing.
 */
export function formatSettlementSummary({
  groupName = '',
  groupId,
  settlements,
  currencyCode = 'TWD',
  totalSpend,
  isZh,
  includeUrl = true,
}: SettlementSummaryOptions): string {
  const title = groupName.trim() || (isZh ? '未命名旅程' : 'Untitled Group');
  const lines: string[] = [];

  lines.push(
    isZh
      ? `🍕 SLICE｜「${title}」結算明細`
      : `🍕 SLICE | "${title}" Settlement Summary`
  );

  if (totalSpend !== undefined && Number.isFinite(totalSpend)) {
    const formattedTotal = Math.round(totalSpend).toLocaleString(isZh ? 'zh-TW' : 'en-US');
    lines.push(
      isZh
        ? `💰 總支出：${currencyCode} ${formattedTotal}`
        : `💰 Total Spend: ${currencyCode} ${formattedTotal}`
    );
  }

  lines.push('');

  if (settlements.length === 0) {
    lines.push(
      isZh
        ? '🎉 所有帳目已結清，無須付款！'
        : '🎉 All settled! No payments needed.'
    );
  } else {
    lines.push(isZh ? '📋 建議付款方式：' : '📋 Suggested Payments:');
    for (const s of settlements) {
      const formattedAmount = Math.round(s.amount).toLocaleString(isZh ? 'zh-TW' : 'en-US');
      lines.push(`• ${s.fromName} ➔ ${s.toName}: ${currencyCode} ${formattedAmount}`);
    }
  }

  if (includeUrl) {
    lines.push('');
    lines.push(
      isZh
        ? `🔗 查看完整明細：${getSettlementsUrl(groupId)}`
        : `🔗 View details: ${getSettlementsUrl(groupId)}`
    );
  }

  return lines.join('\n');
}

/**
 * Copies the formatted settlement summary (including the web link) to the clipboard.
 */
export async function copySettlementSummary(options: ShareSettlementOptions): Promise<boolean> {
  const text = formatSettlementSummary({ ...options, includeUrl: true });
  try {
    await navigator.clipboard.writeText(text);
    toast.success(
      options.copiedToastMsg ||
        (options.isZh ? '已複製結算明細！' : 'Settlement summary copied!')
    );
    return true;
  } catch {
    toast.error(
      options.copyErrorMsg ||
        (options.isZh ? '複製失敗，請手動複製' : 'Failed to copy')
    );
    return false;
  }
}

/**
 * Shares the settlement summary via the native mobile share sheet when available,
 * falling back to copying the full summary text to the clipboard on desktop or
 * when Web Share API is unavailable.
 */
export async function shareSettlementSummary(options: ShareSettlementOptions): Promise<void> {
  const url = getSettlementsUrl(options.groupId);
  const title = options.groupName?.trim() || (options.isZh ? '未命名旅程' : 'Untitled Group');

  const isMobile =
    typeof navigator !== 'undefined' &&
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  // Native share sheets append `url` separately from `text`, so omit the URL
  // from `text` here to avoid duplicating it.
  if (isMobile && typeof navigator !== 'undefined' && navigator.share) {
    try {
      await navigator.share({
        title: options.isZh ? `${title} 結算明細 - SLICE 🍕` : `${title} Settlement - SLICE 🍕`,
        text: formatSettlementSummary({ ...options, includeUrl: false }),
        url,
      });
      return;
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        return;
      }
    }
  }

  await copySettlementSummary(options);
}
