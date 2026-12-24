import { describe, it, expect } from 'vitest';
import {
  DOS_KEY,
  clientToDosNormalized,
  computeTrackpadStep,
  typeDigitsToDos,
  type MobileCI,
} from '../src/mobile';

describe('mobile touch helpers', () => {
  it('maps client coordinates onto 4:3 letterboxed DOS viewport accurately', () => {
    // Landscape phone container 800x400 -> 4:3 DOS screen is 533.33x400 centered at padX=133.33
    const landscapeRect = { left: 0, top: 0, width: 800, height: 400 };
    const center = clientToDosNormalized(400, 200, landscapeRect, 4 / 3);
    expect(center.x).toBeCloseTo(0.5, 4);
    expect(center.y).toBeCloseTo(0.5, 4);

    // Tapping inside the left black pillarbox clamps cleanly to x = 0
    const leftBar = clientToDosNormalized(50, 200, landscapeRect, 4 / 3);
    expect(leftBar.x).toBe(0);
    expect(leftBar.y).toBeCloseTo(0.5, 4);

    // Portrait phone container 390x600 -> 4:3 DOS screen is 390x292.5 centered at padY=153.75
    const portraitRect = { left: 0, top: 100, width: 390, height: 600 };
    const pCenter = clientToDosNormalized(195, 400, portraitRect, 4 / 3);
    expect(pCenter.x).toBeCloseTo(0.5, 4);
    expect(pCenter.y).toBeCloseTo(0.5, 4);
  });

  it('moves trackpad cursor smoothly and clamps to [0, 1]', () => {
    const moved = computeTrackpadStep(0.5, 0.5, 100, -50, 500, 400, 1.0);
    expect(moved.x).toBeCloseTo(0.7, 4);
    expect(moved.y).toBeCloseTo(0.375, 4);

    const clamped = computeTrackpadStep(0.95, 0.05, 400, -400, 400, 400, 1.35);
    expect(clamped.x).toBe(1);
    expect(clamped.y).toBe(0);
  });

  it('types startup copy-protection digits and Enter directly into DOSBox CI', async () => {
    const events: Array<[number, boolean]> = [];
    const fakeCI: MobileCI = {
      sendKeyEvent(code, pressed) {
        events.push([code, pressed]);
      },
    };
    const ok = await typeDigitsToDos(fakeCI, '417', true, 1);
    expect(ok).toBe(true);
    expect(events).toEqual([
      [DOS_KEY.DIGIT_0 + 4, true],
      [DOS_KEY.DIGIT_0 + 4, false],
      [DOS_KEY.DIGIT_0 + 1, true],
      [DOS_KEY.DIGIT_0 + 1, false],
      [DOS_KEY.DIGIT_0 + 7, true],
      [DOS_KEY.DIGIT_0 + 7, false],
      [DOS_KEY.ENTER, true],
      [DOS_KEY.ENTER, false],
    ]);
  });
});
