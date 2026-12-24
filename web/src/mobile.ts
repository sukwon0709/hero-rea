// Android / touch-friendly controls for Classic DOS mode (js-dos).
// Adds:
//  - Direct touch + Trackpad (precision cursor) modes
//  - Two-finger tap & one-shot right-click tap for cancel / inspect / menu close
//  - Quick action dock (우클, 우클 탭, 확인 Enter, 취소 ESC, 수동 전환 Space, D-Pad, 전체화면)
//  - One-tap auto-typing for the Korean DOS startup copy-protection code
//  - Immersive fullscreen mode that collapses top chrome in landscape on phones

export const DOS_KEY = {
  DIGIT_0: 48,
  ESC: 256,
  ENTER: 257,
  BACKSPACE: 259,
  SPACE: 32,
  RIGHT: 262,
  LEFT: 263,
  DOWN: 264,
  UP: 265,
} as const;

export interface MobileCI {
  sendKeyEvent?(code: number, pressed: boolean): void;
  simulateKeyPress?(...codes: number[]): void;
  sendMouseMotion?(x: number, y: number): void;
  sendMouseRelativeMotion?(dx: number, dy: number): void;
  sendMouseButton?(button: number, pressed: boolean): void;
  width?(): number;
  height?(): number;
}

export type TouchMode = 'direct' | 'trackpad';

const TOUCH_MODE_KEY = 'hero_touch_mode';
const DOCK_PREF_KEY = 'hero_mobile_dock';
const EDGE_SNAP = 0.01;

/**
 * Converts client coordinates into normalized [0, 1] x [0, 1] coordinates inside
 * the 4:3 (or given aspect) letterboxed DOS screen rectangle.
 */
export function clientToDosNormalized(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  aspect = 4 / 3,
): { x: number; y: number } {
  const rw = Math.max(1, rect.width);
  const rh = Math.max(1, rect.height);
  let w = rw;
  let h = rw / aspect;
  if (h > rh) {
    h = rh;
    w = rh * aspect;
  }
  const padX = (rw - w) / 2;
  const padY = (rh - h) / 2;
  let x = Math.max(0, Math.min(1, (clientX - rect.left - padX) / w));
  let y = Math.max(0, Math.min(1, (clientY - rect.top - padY) / h));
  if (x <= EDGE_SNAP) x = 0;
  if (x >= 1 - EDGE_SNAP) x = 1;
  if (y <= EDGE_SNAP) y = 0;
  if (y >= 1 - EDGE_SNAP) y = 1;
  return { x, y };
}

/**
 * Computes the next normalized cursor position for a relative trackpad drag.
 */
export function computeTrackpadStep(
  curX: number,
  curY: number,
  dx: number,
  dy: number,
  width: number,
  height: number,
  sensitivity = 1.35,
): { x: number; y: number } {
  const nx = curX + (dx / Math.max(1, width)) * sensitivity;
  const ny = curY + (dy / Math.max(1, height)) * sensitivity;
  return {
    x: Math.max(0, Math.min(1, nx)),
    y: Math.max(0, Math.min(1, ny)),
  };
}

/** Sends a short key press (down + up) into DOSBox. */
export function tapDosKey(ci: MobileCI | null, code: number, holdMs = 45): void {
  if (!ci) return;
  if (ci.sendKeyEvent) {
    ci.sendKeyEvent(code, true);
    window.setTimeout(() => ci.sendKeyEvent?.(code, false), holdMs);
  } else if (ci.simulateKeyPress) {
    ci.simulateKeyPress(code);
  }
}

/** Sends a short mouse button click (0 = left, 1 = right in js-dos). */
export function clickDosMouse(ci: MobileCI | null, button: 0 | 1, pos?: { x: number; y: number }, holdMs = 60): void {
  if (!ci) return;
  if (pos && ci.sendMouseMotion) ci.sendMouseMotion(pos.x, pos.y);
  if (ci.sendMouseButton) {
    ci.sendMouseButton(button, true);
    window.setTimeout(() => ci.sendMouseButton?.(button, false), holdMs);
  }
}

/**
 * Types a decimal string (e.g. startup copy-protection code "417") directly into DOSBox
 * followed optionally by Enter — no mobile soft keyboard required.
 */
export async function typeDigitsToDos(
  ci: MobileCI | null,
  digits: string,
  pressEnter = true,
  stepMs = 75,
): Promise<boolean> {
  if (!ci) return false;
  const clean = digits.replace(/\D/g, '');
  if (!clean) return false;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  for (const ch of clean) {
    const code = DOS_KEY.DIGIT_0 + (ch.charCodeAt(0) - 48);
    if (ci.sendKeyEvent) {
      ci.sendKeyEvent(code, true);
      await wait(35);
      ci.sendKeyEvent(code, false);
    } else if (ci.simulateKeyPress) {
      ci.simulateKeyPress(code);
    }
    await wait(stepMs);
  }
  if (pressEnter) {
    if (ci.sendKeyEvent) {
      ci.sendKeyEvent(DOS_KEY.ENTER, true);
      await wait(40);
      ci.sendKeyEvent(DOS_KEY.ENTER, false);
    } else if (ci.simulateKeyPress) {
      ci.simulateKeyPress(DOS_KEY.ENTER);
    }
  }
  return true;
}

export interface MobileControlsOptions {
  dosEl: HTMLElement;
  dockEl: HTMLElement;
  dpadEl: HTMLElement;
  dockToggleBtn: HTMLButtonElement | null;
  fullscreenBtn: HTMLButtonElement | null;
  hudRestoreBtn: HTMLButtonElement | null;
  getCI: () => MobileCI | null;
}

export function isLikelyMobile(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    window.matchMedia?.('(max-width: 820px)').matches ||
    'ontouchstart' in window
  );
}

export function setupMobileControls(opts: MobileControlsOptions): void {
  const { dosEl, dockEl, dpadEl, dockToggleBtn, fullscreenBtn, hudRestoreBtn, getCI } = opts;

  let touchMode: TouchMode =
    localStorage.getItem(TOUCH_MODE_KEY) === 'trackpad' ? 'trackpad' : 'direct';
  let oneShotRight = false;
  let dpadOpen = false;
  let immersive = false;
  let cursor = { x: 0.5, y: 0.5 };

  const storedDock = localStorage.getItem(DOCK_PREF_KEY);
  let dockVisible = storedDock === null ? isLikelyMobile() : storedDock === '1';

  const modeBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="mode"]');
  const leftBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="lclick"]');
  const rightBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="rclick"]');
  const rightTapBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="rtap"]');
  const enterBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="enter"]');
  const escBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="esc"]');
  const spaceBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="space"]');
  const dpadBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="dpad"]');
  const fullDockBtn = dockEl.querySelector<HTMLButtonElement>('[data-mobile="fullscreen"]');

  const dosAspect = () => {
    const ci = getCI();
    const w = ci?.width?.() ?? 640;
    const h = ci?.height?.() ?? 480;
    return w > 0 && h > 0 ? w / h : 4 / 3;
  };

  const syncUI = () => {
    dockEl.hidden = !dockVisible;
    dpadEl.hidden = !dockVisible || !dpadOpen;
    if (dockToggleBtn) {
      dockToggleBtn.classList.toggle('is-active', dockVisible);
      dockToggleBtn.setAttribute('aria-pressed', String(dockVisible));
    }
    if (modeBtn) {
      modeBtn.textContent = touchMode === 'trackpad' ? '트랙패드' : '직접터치';
      modeBtn.classList.toggle('is-active', touchMode === 'trackpad');
      modeBtn.setAttribute('aria-pressed', String(touchMode === 'trackpad'));
    }
    if (leftBtn) {
      leftBtn.hidden = touchMode !== 'trackpad';
    }
    if (rightTapBtn) {
      rightTapBtn.classList.toggle('is-active', oneShotRight);
      rightTapBtn.setAttribute('aria-pressed', String(oneShotRight));
    }
    if (dpadBtn) {
      dpadBtn.classList.toggle('is-active', dpadOpen);
      dpadBtn.setAttribute('aria-pressed', String(dpadOpen));
    }
    document.body.classList.toggle('is-immersive', immersive);
    if (hudRestoreBtn) hudRestoreBtn.hidden = !immersive;
    if (fullscreenBtn) {
      fullscreenBtn.classList.toggle('is-active', immersive);
      fullscreenBtn.setAttribute('aria-pressed', String(immersive));
    }
    if (fullDockBtn) {
      fullDockBtn.classList.toggle('is-active', immersive);
      fullDockBtn.setAttribute('aria-pressed', String(immersive));
    }
  };

  let enteredBrowserFullscreen = false;
  let fullscreenEnteredAt = 0;

  const setImmersive = async (on: boolean) => {
    immersive = on;
    syncUI();
    try {
      if (on) {
        if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
          if (document.fullscreenElement) {
            enteredBrowserFullscreen = true;
            fullscreenEnteredAt = Date.now();
          }
        }
        const orient = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        if (isLikelyMobile() && orient?.lock) {
          await orient.lock('landscape').catch(() => undefined);
        }
      } else {
        enteredBrowserFullscreen = false;
        if (document.fullscreenElement && document.exitFullscreen) {
          await document.exitFullscreen().catch(() => undefined);
        }
        const orient = screen.orientation as ScreenOrientation & { unlock?: () => void };
        orient?.unlock?.();
      }
    } catch {
      // Fullscreen / orientation lock is optional; CSS immersive mode still works even if denied.
    }
  };

  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
      enteredBrowserFullscreen = true;
      fullscreenEnteredAt = Date.now();
      return;
    }
    if (enteredBrowserFullscreen && immersive && Date.now() - fullscreenEnteredAt > 400) {
      enteredBrowserFullscreen = false;
      immersive = false;
      syncUI();
    }
  });

  if (dockToggleBtn) {
    dockToggleBtn.onclick = () => {
      dockVisible = !dockVisible;
      localStorage.setItem(DOCK_PREF_KEY, dockVisible ? '1' : '0');
      syncUI();
    };
  }
  if (fullscreenBtn) {
    fullscreenBtn.onclick = () => {
      void setImmersive(!immersive);
    };
  }
  if (hudRestoreBtn) {
    hudRestoreBtn.onclick = () => {
      void setImmersive(false);
    };
  }

  // Dock button bindings (use pointerdown/click carefully to avoid losing DOS focus or double-firing)
  if (modeBtn) {
    modeBtn.onclick = () => {
      touchMode = touchMode === 'direct' ? 'trackpad' : 'direct';
      localStorage.setItem(TOUCH_MODE_KEY, touchMode);
      syncUI();
    };
  }
  if (leftBtn) {
    leftBtn.onclick = () => {
      clickDosMouse(getCI(), 0, cursor);
    };
  }
  if (rightBtn) {
    rightBtn.onclick = () => {
      clickDosMouse(getCI(), 1, cursor);
    };
  }
  if (rightTapBtn) {
    rightTapBtn.onclick = () => {
      oneShotRight = !oneShotRight;
      syncUI();
    };
  }
  if (enterBtn) enterBtn.onclick = () => tapDosKey(getCI(), DOS_KEY.ENTER);
  if (escBtn) escBtn.onclick = () => tapDosKey(getCI(), DOS_KEY.ESC);
  if (spaceBtn) spaceBtn.onclick = () => tapDosKey(getCI(), DOS_KEY.SPACE);
  if (dpadBtn) {
    dpadBtn.onclick = () => {
      dpadOpen = !dpadOpen;
      syncUI();
    };
  }
  if (fullDockBtn) {
    fullDockBtn.onclick = () => {
      void setImmersive(!immersive);
    };
  }

  // D-Pad press-and-hold directional keys (also works for scrolling map & menus)
  const dirKeyMap: Record<string, number> = {
    up: DOS_KEY.UP,
    down: DOS_KEY.DOWN,
    left: DOS_KEY.LEFT,
    right: DOS_KEY.RIGHT,
  };
  for (const btn of dpadEl.querySelectorAll<HTMLButtonElement>('[data-dir]')) {
    const code = dirKeyMap[btn.dataset.dir ?? ''];
    if (!code) continue;
    let activePid: number | null = null;
    const release = () => {
      if (activePid === null) return;
      activePid = null;
      btn.classList.remove('is-pressed');
      getCI()?.sendKeyEvent?.(code, false);
    };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      activePid = e.pointerId;
      btn.setPointerCapture?.(e.pointerId);
      btn.classList.add('is-pressed');
      getCI()?.sendKeyEvent?.(code, true);
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
  }

  // Touch gesture layer on #dos (capture phase, ONLY handles pointerType === 'touch'):
  //  - Tracks active touch pointers to recognize 2-finger right-click tap in ANY mode
  //  - Intercepts 1-finger tap when `oneShotRight` is armed -> sends Right-Click at tapped tile
  //  - Intercepts 1-finger drag/tap in `trackpad` mode -> glides cursor smoothly + tap to click
  const activePointers = new Map<number, { x: number; y: number }>();
  let gestureMode: 'none' | 'passthrough' | 'oneshot-right' | 'trackpad' | 'two-finger' = 'none';
  let primaryId: number | null = null;
  let downTime = 0;
  let movedDist = 0;
  let lastX = 0;
  let lastY = 0;
  let twoFingerTriggered = false;

  const getTargetRect = () => {
    const canvas = dosEl.querySelector('canvas');
    return (canvas ?? dosEl).getBoundingClientRect();
  };

  dosEl.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch') return;
      const ci = getCI();
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // Two-finger tap -> instant right-click anywhere!
      if (activePointers.size >= 2) {
        if (!twoFingerTriggered) {
          twoFingerTriggered = true;
          gestureMode = 'two-finger';
          // Release any left button js-dos might have pressed on finger #1
          ci?.sendMouseButton?.(0, false);
          clickDosMouse(ci, 1, cursor);
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      primaryId = e.pointerId;
      downTime = Date.now();
      movedDist = 0;
      lastX = e.clientX;
      lastY = e.clientY;
      twoFingerTriggered = false;

      if (oneShotRight) {
        gestureMode = 'oneshot-right';
        cursor = clientToDosNormalized(e.clientX, e.clientY, getTargetRect(), dosAspect());
        ci?.sendMouseMotion?.(cursor.x, cursor.y);
        ci?.sendMouseButton?.(1, true);
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      if (touchMode === 'trackpad') {
        gestureMode = 'trackpad';
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      // Direct mode: let js-dos handle the left-click natively, just mirror cursor position
      gestureMode = 'passthrough';
      cursor = clientToDosNormalized(e.clientX, e.clientY, getTargetRect(), dosAspect());
    },
    true,
  );

  dosEl.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType !== 'touch') return;
      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (gestureMode === 'two-finger' || gestureMode === 'oneshot-right') {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      if (gestureMode === 'trackpad' && e.pointerId === primaryId) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        movedDist += Math.hypot(dx, dy);
        const rect = getTargetRect();
        cursor = computeTrackpadStep(cursor.x, cursor.y, dx, dy, rect.width, rect.height);
        getCI()?.sendMouseMotion?.(cursor.x, cursor.y);
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      if (gestureMode === 'passthrough' && e.pointerId === primaryId) {
        cursor = clientToDosNormalized(e.clientX, e.clientY, getTargetRect(), dosAspect());
      }
    },
    true,
  );

  const finishPointer = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    activePointers.delete(e.pointerId);
    const ci = getCI();

    if (gestureMode === 'oneshot-right' && e.pointerId === primaryId) {
      ci?.sendMouseButton?.(1, false);
      oneShotRight = false;
      syncUI();
      e.preventDefault();
      e.stopImmediatePropagation();
    } else if (gestureMode === 'trackpad' && e.pointerId === primaryId) {
      const elapsed = Date.now() - downTime;
      if (elapsed < 280 && movedDist < 12) {
        clickDosMouse(ci, 0, cursor);
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    } else if (gestureMode === 'two-finger') {
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    if (activePointers.size === 0) {
      gestureMode = 'none';
      primaryId = null;
      twoFingerTriggered = false;
    }
  };

  dosEl.addEventListener('pointerup', finishPointer, true);
  dosEl.addEventListener('pointercancel', finishPointer, true);

  // Block native touch scroll/pinch inside #dos so Chrome doesn't pull-to-refresh or zoom while playing
  dosEl.addEventListener(
    'touchmove',
    (e) => {
      if (e.cancelable) e.preventDefault();
    },
    { passive: false },
  );

  syncUI();
}
