export type ActionRiskTier = 0 | 1 | 2 | 3;

export interface TapRiskAssessment {
  tier: ActionRiskTier;
  requiresConfirm: boolean;
  tapOnly: boolean;
  reason?: string;
}

const MESSAGING_PACKAGE_PATTERNS = [
  /^com\.facebook\.orca$/i, // Facebook Messenger
  /^com\.facebook\.mlite$/i, // Messenger Lite
  /^com\.whatsapp(\.w4b)?$/i, // WhatsApp / Business
  /^org\.telegram\./i, // Telegram
  /^com\.viber\.voip$/i, // Viber
  /^org\.thoughtcrime\.securesms$/i, // Signal
  /^com\.google\.android\.apps\.messaging$/i, // Google Messages
  /^com\.samsung\.android\.messaging$/i, // Samsung Messages
  /^com\.android\.mms$/i, // AOSP SMS
  /^com\.discord$/i, // Discord
  /^com\.instagram\.android$/i, // Instagram DMs
  /^com\.slack$/i, // Slack
  /^com\.microsoft\.teams$/i, // Teams
  /^jp\.naver\.line\.android$/i, // LINE
  /^com\.tencent\.mm$/i, // WeChat
];

const SENSITIVE_PACKAGE_PATTERNS = [
  /gcash/i,
  /paymaya|com\.maya\./i,
  /bdo|bpi|unionbank|metrobank|landbank|rcbc|chinabank|securitybank|eastwest|seabank|gotyme|tonik|cimb/i,
  /paypal|venmo|cashapp|squareup|revolut|wise|transferwise|stripe|klarna/i,
  /coinbase|binance|kraken|metamask|trust\.wallet|phantom/i,
  /bank|wallet|pay|finance/i,
  /^com\.android\.permissioncontroller$/i,
  /^com\.google\.android\.permissioncontroller$/i,
  /^com\.android\.packageinstaller$/i,
  /^com\.google\.android\.packageinstaller$/i,
];

// Tier-3 irreversible financial, destructive, or OS permission actions -> ALWAYS tap-only on Confirm Card
const TIER3_TAP_ONLY_PATTERN =
  /\b(pay|pay now|pay bills|transfer|send money|cash in|cash out|checkout|purchase|buy now|confirm payment|place order|authorize|delete|remove|uninstall|reset|factory reset|format|erase|wipe|clear data|force stop|deactivate|allow|grant|revoke|burahin|bura|alisin|tanggalin|bayaran|magbayad)\b/i;

// Generic commit labels escalated to Tier-3 when inside banking/wallet/permission-controller apps
const SENSITIVE_APP_COMMIT_PATTERN =
  /\b(confirm|continue|proceed|submit|next|ok|yes|done|accept|approve|verify|kumpirmahin|ituloy|oo)\b/i;

// Tier-2 external communication / public posting actions -> Confirm Card + optional voice approval
const TIER2_SENSITIVE_PATTERN =
  /\b(send|post|publish|tweet|share|comment|reply|submit|call|dial|ipadala|isend|i-send|ipost|i-post|kumpirmahin)\b/i;

const VOICE_CANCEL_PATTERN =
  /\b(no|nope|cancel|stop|huwag|wag|don't|dont|abort|nevermind|never mind|go back|wait)\b/i;

const VOICE_APPROVE_PATTERN =
  /\b(yes|yeah|yep|send it|send now|go ahead|sige|oo|confirm|proceed|approve|do it)\b/i;

export function normalizeTargetLabel(labelOrQuery: string | undefined): string {
  if (!labelOrQuery?.trim()) return '';
  // Normalize camelCase and snake_case / kebab-case viewIds (e.g. send_button, btnDelete)
  return labelOrQuery
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isMessagingPackage(packageName?: string | null): boolean {
  const pkg = packageName?.trim() || '';
  if (!pkg) return false;
  return MESSAGING_PACKAGE_PATTERNS.some((re) => re.test(pkg));
}

export function isSensitiveAppPackage(packageName?: string | null): boolean {
  const pkg = packageName?.trim() || '';
  if (!pkg) return false;
  return SENSITIVE_PACKAGE_PATTERNS.some((re) => re.test(pkg));
}

export function classifyTapRisk(params: {
  labelOrQuery?: string;
  packageName?: string | null;
}): TapRiskAssessment {
  const normalized = normalizeTargetLabel(params.labelOrQuery);
  const pkg = params.packageName?.trim() || '';

  if (normalized && TIER3_TAP_ONLY_PATTERN.test(normalized)) {
    return {
      tier: 3,
      requiresConfirm: true,
      tapOnly: false,
      reason: 'irreversible_or_financial_action',
    };
  }

  if (pkg && isSensitiveAppPackage(pkg) && normalized && SENSITIVE_APP_COMMIT_PATTERN.test(normalized)) {
    return {
      tier: 3,
      requiresConfirm: true,
      tapOnly: false,
      reason: 'sensitive_app_commit',
    };
  }

  if (normalized && TIER2_SENSITIVE_PATTERN.test(normalized)) {
    return {
      tier: 2,
      requiresConfirm: true,
      tapOnly: false,
      reason: 'communication_or_post',
    };
  }

  return {
    tier: 1,
    requiresConfirm: false,
    tapOnly: false,
  };
}

export function isSensitiveTapTarget(
  labelOrQuery: string | undefined,
  packageName?: string | null,
): boolean {
  return classifyTapRisk({ labelOrQuery, packageName }).requiresConfirm;
}

export function isTier3TapOnlyTarget(
  labelOrQuery: string | undefined,
  packageName?: string | null,
): boolean {
  return classifyTapRisk({ labelOrQuery, packageName }).tapOnly;
}

/**
 * Classifies a spoken confirmation transcript:
 * - Any cancel word ALWAYS cancels (even in partial transcripts, and beats approve words).
 * - Partial transcripts can never approve.
 * - Tier-3 (allowVoiceApproval=false) can never approve via voice, only cancel.
 */
export function classifyVoiceConfirmationUtterance(
  transcript: string,
  isFinal = true,
  allowVoiceApproval = true,
): 'approve' | 'cancel' | 'none' {
  const cleaned = transcript.trim();
  if (!cleaned) return 'none';
  if (VOICE_CANCEL_PATTERN.test(cleaned)) {
    return 'cancel';
  }
  if (!isFinal || !allowVoiceApproval) {
    return 'none';
  }
  if (VOICE_APPROVE_PATTERN.test(cleaned)) {
    return 'approve';
  }
  return 'none';
}

export interface ScreenDriftCheck {
  drifted: boolean;
  reason?: string;
}

/**
 * Verifies the active screen has not unexpectedly shifted (e.g. incoming popup,
 * app switch, or replaced target button) between confirmation prompt and execution.
 */
export function detectPreCommitDrift(
  before: { pkg?: string; targetLabel?: string },
  after: { pkg?: string; targetLabel?: string },
): ScreenDriftCheck {
  const beforePkg = before.pkg?.trim().toLowerCase() || '';
  const afterPkg = after.pkg?.trim().toLowerCase() || '';
  if (beforePkg && afterPkg && beforePkg !== afterPkg) {
    return {
      drifted: true,
      reason: `Active app changed from ${before.pkg} to ${after.pkg} during confirmation.`,
    };
  }

  const beforeLabel = normalizeTargetLabel(before.targetLabel).toLowerCase();
  const afterLabel = normalizeTargetLabel(after.targetLabel).toLowerCase();
  if (beforeLabel && afterLabel) {
    const overlaps =
      beforeLabel === afterLabel ||
      beforeLabel.includes(afterLabel) ||
      afterLabel.includes(beforeLabel);
    if (!overlaps) {
      return {
        drifted: true,
        reason: `Target element changed from "${before.targetLabel}" to "${after.targetLabel}" during confirmation.`,
      };
    }
  }

  return { drifted: false };
}

/**
 * Builds a concise spoken confirmation prompt for hands-free Tier-2 voice confirmation
 * (no Confirm Card popup during active voice calls).
 */
export function buildSpokenConfirmationPrompt(params: {
  title: string;
  preview: string;
}): string {
  const title = params.title.trim().replace(/[?.!]+$/, '');
  const rawPreview = params.preview.replace(/\s+/g, ' ').trim();
  const preview =
    rawPreview.length > 90 ? `${rawPreview.slice(0, 87).trimEnd()}…` : rawPreview;

  if (!preview || preview.toLowerCase() === title.toLowerCase()) {
    return `${title || 'Confirm action'}? Say yes or cancel.`;
  }
  if (/^tap\s+"/i.test(preview) || preview.endsWith('?')) {
    return `${preview.replace(/\?+$/, '')}? Say yes or cancel.`;
  }
  return `${title ? `${title}: ` : ''}${preview}. Say yes or cancel.`;
}
