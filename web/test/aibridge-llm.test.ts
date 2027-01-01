import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLM_PRESETS, resolveLlmBridgeConfig, stateFingerprint } from '../src/aibridge';
import { STATE_SIZE_WITH_TERRAIN } from '../src/commander';
import { testGeminiApiKey } from '../src/llm/hybrid-commander';

describe('Classic Mode LLM Bridge config & API probe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves neon, flash25, pro25, and custom presets with safe defaults', () => {
    const def = resolveLlmBridgeConfig({});
    expect(def).toEqual({
      enabled: false,
      apiKey: '',
      preset: 'neon',
      plannerModel: LLM_PRESETS.neon.plannerModel,
      turnModel: LLM_PRESETS.neon.plannerModel,
      fastModel: LLM_PRESETS.neon.fastModel,
      thinkingLevel: 'LOW',
    });

    const flash = resolveLlmBridgeConfig({ enabled: true, apiKey: '  AIzaTest123  ', preset: 'flash25' });
    expect(flash.enabled).toBe(true);
    expect(flash.apiKey).toBe('AIzaTest123');
    expect(flash.plannerModel).toBe('gemini-2.5-flash');
    expect(flash.fastModel).toBe('gemini-2.5-flash');

    const pro = resolveLlmBridgeConfig({ enabled: true, apiKey: 'key', preset: 'pro25' });
    expect(pro.plannerModel).toBe('gemini-2.5-pro');
    expect(pro.fastModel).toBe('gemini-2.5-flash');

    const custom = resolveLlmBridgeConfig({
      enabled: true,
      apiKey: 'key',
      preset: 'custom',
      customPlanner: 'gemini-3-pro',
      customFast: 'gemini-3-flash',
      customThinking: 'MEDIUM',
    });
    expect(custom.plannerModel).toBe('gemini-3-pro');
    expect(custom.fastModel).toBe('gemini-3-flash');
    expect(custom.thinkingLevel).toBe('MEDIUM');

    // Invalid preset falls back cleanly to neon
    const fallback = resolveLlmBridgeConfig({ preset: 'unknown-id' });
    expect(fallback.preset).toBe('neon');
    expect(fallback.plannerModel).toBe('gemini-4-neon');
  });

  it('stateFingerprint distinguishes same-seq states across battle/save reloads', () => {
    const mkDump = (seq: number, map: number, turn: number, seed: number) => {
      const buf = new Uint8Array(STATE_SIZE_WITH_TERRAIN);
      buf[0] = seq;
      const ds = buf.subarray(1);
      ds[0xe196] = map;
      ds[0xe196 + 2] = turn;
      ds[0x0cc8] = seed & 0xff;
      ds[0x0cc8 + 1] = (seed >>> 8) & 0xff;
      ds[0x0cc8 + 2] = (seed >>> 16) & 0xff;
      ds[0x0cc8 + 3] = (seed >>> 24) & 0xff;
      return buf;
    };
    const b1t1 = mkDump(1, 0, 0, 0x12345678);
    const b1t1Dup = mkDump(1, 0, 0, 0x12345678);
    const b2t1SameSeq = mkDump(1, 1, 0, 0x12345678);
    const b1t2SameSeq = mkDump(1, 0, 1, 0x12345678);
    const reloadSameMapDiffSeed = mkDump(1, 0, 0, 0xdeadbeef);

    expect(stateFingerprint(b1t1)).toBe(stateFingerprint(b1t1Dup));
    expect(stateFingerprint(b1t1)).not.toBe(stateFingerprint(b2t1SameSeq));
    expect(stateFingerprint(b1t1)).not.toBe(stateFingerprint(b1t2SameSeq));
    expect(stateFingerprint(b1t1)).not.toBe(stateFingerprint(reloadSameMapDiffSeed));
  });

  it('testGeminiApiKey validates empty input, 200 OK, 404 model hint, and 403 key errors', async () => {
    const empty = await testGeminiApiKey('   ', 'gemini-2.5-flash');
    expect(empty.ok).toBe(false);
    expect(empty.status).toBe(0);

    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ displayName: 'Gemini 2.5 Flash' }),
    } as Response);
    const okRes = await testGeminiApiKey('AIzaFake', 'gemini-2.5-flash');
    expect(okRes.ok).toBe(true);
    expect(okRes.displayName).toBe('Gemini 2.5 Flash');

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: { message: 'models/gemini-4-neon is not found' } }),
    } as Response);
    const notFound = await testGeminiApiKey('AIzaFake', 'gemini-4-neon');
    expect(notFound.ok).toBe(false);
    expect(notFound.status).toBe(404);
    expect(notFound.message).toContain('gemini-2.5-flash');

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: { message: 'API key not valid' } }),
    } as Response);
    const forbidden = await testGeminiApiKey('bad-key', 'gemini-2.5-flash');
    expect(forbidden.ok).toBe(false);
    expect(forbidden.status).toBe(403);
    expect(forbidden.message).toContain('API 키');
  });
});
