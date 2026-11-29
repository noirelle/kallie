import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildUniversalVoiceGreeting,
  buildVoiceGreetingPrompt,
} from '../features/ai/lib/kalliePersona.ts';

describe('Wake-word greeting & keywords config', () => {
  it('generates loving wake-word greeting prompt for Direct Voice', () => {
    const prompt = buildVoiceGreetingPrompt({
      isWakeWord: true,
      wakePhrase: 'Hello Kallie',
    });
    assert.match(prompt, /Hello Kallie/i);
    assert.match(prompt, /Hello love, what can I help you with\?/i);
  });

  it('generates loving wake-word greeting for Universal Voice TTS', () => {
    const greeting = buildUniversalVoiceGreeting({
      isWakeWord: true,
      wakePhrase: 'Hey Kallie',
    });
    assert.equal(greeting, 'Hello love, what can I help you with?');
  });

  it('bundles valid BPE keywords.txt containing both Hello Kallie and Hey Kallie labels', () => {
    const keywordsPath = path.resolve(
      import.meta.dirname,
      '../../plugins/android/wakeWord/assets/keywords.txt',
    );
    const content = fs.readFileSync(keywordsPath, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    assert.ok(lines.length >= 4, 'Expected phonetic variants in keywords.txt');
    assert.ok(lines.some((l) => l.endsWith('@Hello_Kallie')));
    assert.ok(lines.some((l) => l.endsWith('@Hey_Kallie')));
    for (const line of lines) {
      assert.match(line, /^▁HE\s+(LL O|Y)\s+.*:[0-9.]+\s+#[0-9.]+\s+@(Hello|Hey)_Kallie$/);
    }
  });
});
