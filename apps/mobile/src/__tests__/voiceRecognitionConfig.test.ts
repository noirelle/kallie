import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getAndroidSpeechOptions,
  getGeminiVadConfig,
  getOpenAiAudioConfig,
  resolveWithAlternatives,
} from '../features/calling/lib/voiceRecognitionConfig.ts';

describe('voiceRecognitionConfig', () => {
  it('uses END_SENSITIVITY_HIGH for Gemini Live to prevent noisy-room turn hangs', () => {
    const snappy = getGeminiVadConfig('snappy');
    const balanced = getGeminiVadConfig('balanced');
    const patient = getGeminiVadConfig('patient');

    assert.equal(snappy.endOfSpeechSensitivity, 'END_SENSITIVITY_HIGH');
    assert.equal(balanced.endOfSpeechSensitivity, 'END_SENSITIVITY_HIGH');
    assert.equal(patient.endOfSpeechSensitivity, 'END_SENSITIVITY_HIGH');
    assert.ok(snappy.silenceDurationMs < balanced.silenceDurationMs);
    assert.ok(balanced.silenceDurationMs < patient.silenceDurationMs);
  });

  it('configures OpenAI Realtime with gpt-4o-transcribe, semantic_vad, and dynamic far/near field', () => {
    const speakerCfg = getOpenAiAudioConfig({
      speed: 'snappy',
      languageMode: 'auto',
      useFarField: true,
    });
    assert.equal(speakerCfg.input_audio_noise_reduction.type, 'far_field');
    assert.equal(speakerCfg.input_audio_transcription.model, 'gpt-4o-transcribe');
    assert.match(speakerCfg.input_audio_transcription.prompt || '', /Taglish/i);
    assert.equal(speakerCfg.turn_detection.type, 'semantic_vad');
    assert.equal(speakerCfg.turn_detection.eagerness, 'high');

    const headsetCfg = getOpenAiAudioConfig({
      speed: 'patient',
      languageMode: 'en-US',
      useFarField: false,
    });
    assert.equal(headsetCfg.input_audio_noise_reduction.type, 'near_field');
    assert.equal(headsetCfg.turn_detection.eagerness, 'low');
  });

  it('builds Android SpeechRecognizer options with locale, silence tuning, and deduped biasing', () => {
    const opts = getAndroidSpeechOptions({
      speed: 'balanced',
      languageMode: 'auto',
      extraBiasing: ['Messenger', 'Grab', 'Shopee'],
    });
    assert.equal(opts.localeTag, 'en-PH');
    assert.equal(opts.silenceMs, 550);
    assert.equal(opts.preferOnDevice, true);
    assert.ok(opts.biasingStrings.includes('Grab'));
    assert.ok(opts.biasingStrings.includes('Shopee'));
    assert.equal(
      opts.biasingStrings.filter((s) => s.toLowerCase() === 'messenger').length,
      1,
    );
  });

  it('resolves confirmations across top-N speech alternatives', () => {
    const matched = resolveWithAlternatives(
      'sea gay',
      ['sige', 'see gay'],
      (c) => /\bsige\b/i.test(c),
    );
    assert.equal(matched, true);

    const missed = resolveWithAlternatives('hello', ['world'], (c) => /\bsige\b/i.test(c));
    assert.equal(missed, false);
  });
});
