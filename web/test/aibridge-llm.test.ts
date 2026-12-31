import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLM_PRESETS, resolveLlmBridgeConfig } from '../src/aibridge';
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
