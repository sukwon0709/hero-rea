import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_BLOB, AUTO_BATTLE_PATCHES, canPatchAutoBattle, patchAutoBattle } from '../src/autobattle';
import { gameFile, hasGame } from './gamedir';

/** Load-image offsets of every word DOS relocates (far-call segments etc.). */
function relocated(exe: Uint8Array): Set<number> {
  const w = (o: number) => exe[o] | (exe[o + 1] << 8);
  const out = new Set<number>();
  for (let i = 0; i < w(6); i++) {
    const at = w(0x18) + 4 * i;
    out.add(w(at + 2) * 16 + w(at));
  }
  return out;
}

describe('auto-battle patch', () => {
  it('leaves files it does not recognise alone', () => {
    expect(patchAutoBattle(new Uint8Array([1, 2, 3]))).toBeNull();
    const fake = new Uint8Array(0x40000);
    fake.set([0x4d, 0x5a, 0, 0, 0, 0, 0, 0, 0x20, 0]);
    expect(canPatchAutoBattle(fake)).toBe(false);
  });

  it('patches regions that do not overlap', () => {
    const spans = AUTO_BATTLE_PATCHES.map((p) => [p.at, p.at + p.put.length]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
  });

  it.skipIf(!hasGame)('patches MAIN.EXE without touching relocated words', () => {
    const exe = gameFile('MAIN.EXE');
    const before = exe.slice();
    const out = patchAutoBattle(exe)!;
    expect(out).not.toBeNull();
    expect(exe).toEqual(before); // the stored file is not modified
    const hdr = (exe[8] | (exe[9] << 8)) * 16;
    const rel = relocated(exe);
    let changed = 0;
    for (let i = 0; i < exe.length; i++) {
      if (exe[i] === out[i]) continue;
      changed++;
      const img = i - hdr;
      expect(rel.has(img) || rel.has(img - 1)).toBe(false);
    }
    expect(changed).toBeGreaterThan(0);
    // Patching again is a no-op (already patched files are accepted, e.g. a patched copy in the zip).
    expect(patchAutoBattle(out)).toEqual(out);
  });

  it.skipIf(!hasGame)('names the new battle-menu entry 자동전투', () => {
    const out = patchAutoBattle(gameFile('MAIN.EXE'))!;
    const hdr = (out[8] | (out[9] << 8)) * 16;
    const ds = hdr + 0x313a0;
    const ptr = out[ds + 0x3aa0 + 36] | (out[ds + 0x3aa0 + 37] << 8);
    const end = out.indexOf(0, ds + ptr);
    expect(new TextDecoder('euc-kr').decode(out.subarray(ds + ptr, end))).toBe('자동전투');
    expect(out[hdr + 0x1cb60 + 0x47b3]).toBe(10); // menu entries
  });
});

// The patch bytes and AI_BLOB are the assembled asm/hook.asm and asm/aiblob.asm. Checked when nasm is installed.
const nasm = (() => {
  try {
    execFileSync('nasm', ['-v']);
    return true;
  } catch {
    return false;
  }
})();

function assemble(name: string): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'hero-asm-'));
  const out = join(dir, 'out.bin');
  execFileSync('nasm', ['-f', 'bin', '-o', out, join(__dirname, '../src/classic/asm', name)]);
  return new Uint8Array(readFileSync(out));
}

describe('custom-AI bridge code', () => {
  const put = (what: string) => AUTO_BATTLE_PATCHES.find((p) => p.what.startsWith(what))!.put;

  it.skipIf(!nasm)('matches asm/hook.asm', () => {
    const bin = assemble('hook.asm');
    const stub = put('custom-AI stub:');
    const stub2 = put('custom-AI stub2:');
    const stub2Tail = put('custom-AI stub2_tail:');
    const loader = put('custom-AI loader');
    let off = 0;
    expect([...bin.subarray(off, off + stub.length)]).toEqual(stub);
    off += stub.length;
    expect([...bin.subarray(off, off + stub2.length)]).toEqual(stub2);
    off += stub2.length;
    expect([...bin.subarray(off, off + stub2Tail.length)]).toEqual(stub2Tail);
    off += stub2Tail.length;
    expect([...bin.subarray(off)]).toEqual(loader);
  });

  it.skipIf(!nasm)('matches asm/aiblob.asm', () => {
    const bin = assemble('aiblob.asm');
    expect(AI_BLOB.length).toBeLessThan(bin.length);
    expect(bin.subarray(0, AI_BLOB.length)).toEqual(AI_BLOB);
    expect(bin.subarray(AI_BLOB.length).every((b) => b === 0)).toBe(true);
    expect(bin.length).toBeLessThanOrEqual(0x2000); // 8 KB block allocated via DOS INT 21h AH=48h
  });

  it('keeps Classic DOS AIORDER.BIN packets strictly <= MAX_PKT (543 B) and never emits ghost-prone preMoves', async () => {
    const { orderFile, parseState, STATE_SIZE, MODE_HOLD } = await import('../src/commander');
    const dump = new Uint8Array(STATE_SIZE);
    dump[0] = 5;
    const ds = dump.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 12;
    ds[0x3ad5] = 0b11;
    // Two player units on field
    for (let slot = 0; slot < 2; slot++) {
      const r = 0xe2a2 + slot * 14;
      ds[r] = slot + 1;
      ds[r + 3] = 3 + slot;
      ds[r + 4] = 5;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = 7;
      ds[r + 0xc] = 80;
      ds[r + 0xd] = 30;
      const o = 0x7a94 + (slot + 1) * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = 200;
      ds[o + 0x20] = 12;
      ds[o + 0x21] = 10;
      ds[o + 0x23] = 0x3c; // 콩
    }
    const s = parseState(dump)!;
    const orders = s.ours.map((u) => ({ slot: u.slot, mode: MODE_HOLD, target: 0xff, tx: u.x, ty: u.y, text: 'hold' }));
    const fakePreMoves = [{ slot: 0, x: 4, y: 5, text: 'forbidden ram teleport' }];
    const pktNoMove = orderFile(s, orders, [], [], []);
    const pktWithPreMove = orderFile(s, orders, [], [], fakePreMoves);
    // Passing preMoves MUST produce the exact same packet (never appends preMove bytes that desync VRAM)
    expect(pktWithPreMove).toEqual(pktNoMove);
    expect(pktNoMove.length).toBe(1 + 15 * 14);
    expect(pktNoMove.length).toBeLessThanOrEqual(543);
  });
});
