import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSpokenConfirmationPrompt,
  classifyTapRisk,
  classifyVoiceConfirmationUtterance,
  detectPreCommitDrift,
  isMessagingPackage,
  isSensitiveTapTarget,
  isTier3TapOnlyTarget,
  normalizeTargetLabel,
} from '../features/phoneControl/lib/safetyClassifier.ts';

describe('phoneSafetyClassifier', () => {
  it('normalizes camelCase, snake_case, and kebab-case view IDs', () => {
    assert.equal(normalizeTargetLabel('btnDeleteItem'), 'btn Delete Item');
    assert.equal(normalizeTargetLabel('composer_send-button'), 'composer send button');
  });

  it('classifies Tier-3 financial, destructive, and permission taps as always-confirmable via voice', () => {
    const cases = [
      'Pay Now',
      'Transfer',
      'btnDelete',
      'uninstall_app',
      'Allow',
      'Grant',
      'Bayaran',
      'Burahin',
      'Place Order',
    ];
    for (const label of cases) {
      const risk = classifyTapRisk({ labelOrQuery: label });
      assert.equal(risk.tier, 3, `expected tier 3 for "${label}"`);
      assert.equal(risk.requiresConfirm, true);
      assert.equal(risk.tapOnly, false);
      assert.equal(isTier3TapOnlyTarget(label), false);
    }
  });

  it('escalates generic commit buttons inside banking/wallet/permission apps to Tier-3', () => {
    const gcashConfirm = classifyTapRisk({
      labelOrQuery: 'Confirm',
      packageName: 'com.globe.gcash.android',
    });
    assert.equal(gcashConfirm.tier, 3);
    assert.equal(gcashConfirm.requiresConfirm, true);
    assert.equal(gcashConfirm.tapOnly, false);

    const permOk = classifyTapRisk({
      labelOrQuery: 'Continue',
      packageName: 'com.google.android.permissioncontroller',
    });
    assert.equal(permOk.tier, 3);
    assert.equal(permOk.requiresConfirm, true);
    assert.equal(permOk.tapOnly, false);

    // Same generic label in a benign app stays Tier-1
    const chromeNext = classifyTapRisk({
      labelOrQuery: 'Continue',
      packageName: 'com.android.chrome',
    });
    assert.equal(chromeNext.tier, 1);
    assert.equal(chromeNext.requiresConfirm, false);
  });

  it('classifies Tier-2 messaging/posting targets as confirmable with voice allowed', () => {
    for (const label of ['Send', 'send_button', 'Post', 'Publish', 'Ipadala', 'i-send']) {
      const risk = classifyTapRisk({ labelOrQuery: label, packageName: 'com.facebook.orca' });
      assert.equal(risk.tier, 2, `expected tier 2 for "${label}"`);
      assert.equal(risk.requiresConfirm, true);
      assert.equal(risk.tapOnly, false);
      assert.equal(isSensitiveTapTarget(label), true);
      assert.equal(isTier3TapOnlyTarget(label), false);
    }
  });

  it('identifies messaging packages for enter-key submit gating', () => {
    assert.equal(isMessagingPackage('com.facebook.orca'), true);
    assert.equal(isMessagingPackage('com.whatsapp'), true);
    assert.equal(isMessagingPackage('org.telegram.messenger'), true);
    assert.equal(isMessagingPackage('com.google.android.apps.messaging'), true);
    assert.equal(isMessagingPackage('com.android.chrome'), false);
    assert.equal(isMessagingPackage(''), false);
  });

  it('enforces safe voice confirmation transcript rules', () => {
    // Partial transcripts can cancel immediately, never approve
    assert.equal(classifyVoiceConfirmationUtterance('wait', false, true), 'cancel');
    assert.equal(classifyVoiceConfirmationUtterance('huwag', false, true), 'cancel');
    assert.equal(classifyVoiceConfirmationUtterance('yes', false, true), 'none');

    // Cancel words beat approve words in mixed utterances
    assert.equal(classifyVoiceConfirmationUtterance("no don't send it", true, true), 'cancel');
    assert.equal(classifyVoiceConfirmationUtterance('wait yes', true, true), 'cancel');

    // Final approve works for Tier-2 (EN + Taglish)
    assert.equal(classifyVoiceConfirmationUtterance('yes send it', true, true), 'approve');
    assert.equal(classifyVoiceConfirmationUtterance('sige', true, true), 'approve');

    // Tier-3 (allowVoiceApproval=false) blocks voice approval but still allows voice cancel
    assert.equal(classifyVoiceConfirmationUtterance('yes confirm', true, false), 'none');
    assert.equal(classifyVoiceConfirmationUtterance('cancel', true, false), 'cancel');
  });

  it('detects pre-commit package and label drift', () => {
    assert.equal(
      detectPreCommitDrift(
        { pkg: 'com.facebook.orca', targetLabel: 'Send' },
        { pkg: 'com.facebook.orca', targetLabel: 'Send' },
      ).drifted,
      false,
    );

    const pkgDrift = detectPreCommitDrift(
      { pkg: 'com.facebook.orca', targetLabel: 'Send' },
      { pkg: 'com.android.systemui', targetLabel: 'Send' },
    );
    assert.equal(pkgDrift.drifted, true);

    const labelDrift = detectPreCommitDrift(
      { pkg: 'com.facebook.orca', targetLabel: 'Send' },
      { pkg: 'com.facebook.orca', targetLabel: 'Delete conversation' },
    );
    assert.equal(labelDrift.drifted, true);
  });

  it('builds concise spoken confirmation prompts for Tier-2 voice-only mode', () => {
    assert.equal(
      buildSpokenConfirmationPrompt({
        title: 'Send to John',
        preview: "I'll be there in 10 minutes",
      }),
      "Send to John: I'll be there in 10 minutes. Say yes or cancel.",
    );
    assert.equal(
      buildSpokenConfirmationPrompt({
        title: 'Confirm screen action',
        preview: 'Tap "Post" on screen?',
      }),
      'Tap "Post" on screen? Say yes or cancel.',
    );
  });
});
