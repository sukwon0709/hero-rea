// Classic mode: AI auto-battle ("자동전투") for the original MAIN.EXE.
//
// The engine already has a zero-player mode (0인 플레이, docs/BATTLE.md "Turn structure"): debug
// command 2 at 1cb6:414b sets DS:0x3a3c bit 0 and gives every player unit in mode 7 (player-controlled)
// mode 1 (attack nearest). The player phase (1cb6:44de) is skipped when no unit on the field is in
// mode 7, so the computer pass 0 (1cb6:3f32) moves the player's units with the same AI as the enemy.
// While bit 0 is set, the computer phase checks for input before every unit (1cb6:3fa4); when it
// finds some, it clears the bit and puts every player unit back in mode 7 ("0인 플레이를 나갑니다"),
// so the player gets the next turn. Bit 0 is cleared at every battle start (1cb6:3acc), so
// the mode lasts for the current battle only.
//
// The Korean release hides the DEBUG entry of the battle menu (9 of the 10 entries are shown). The
// patches show a 10th entry named 자동전투 and make the debug command it opens (1cb6:4072) go straight
// to the zero-player case instead of showing the debug menu. The other debug cases (1cb6:40b5..4149)
// can no longer be reached, and their bytes hold the two small routines below.
//
// The original input check (0cf5:10d6) only reads whether the right mouse button is down at that
// instant, and the battle messages wait for the button to be released, so it is hard to hit. The
// patches add a check of the BIOS keyboard buffer first: any key pressed during the computer's moves
// is kept until the next unit and then ends the mode. The buffer is emptied when the mode starts, so
// keys pressed earlier in the game do not end it at once. The right-button check still works.
//
// The patch is applied to the copy of MAIN.EXE handed to the emulator; the stored file is untouched.
// Bytes that DOS relocates at load (far-call segments) are never overwritten.

interface Patch {
  what: string;
  /** Offset in the load image (file offset minus the MZ header). */
  at: number;
  expect: number[];
  put: number[];
}

const CODE = 0x1cb60; // segment 1cb6
const DGROUP = 0x313a0;

/** "자동전투" in EUC-KR, NUL-terminated (9 bytes; the debug string it replaces has 11). */
const LABEL = [0xc0, 0xda, 0xb5, 0xbf, 0xc0, 0xfc, 0xc5, 0xf5, 0x00];

export const AUTO_BATTLE_PATCHES: Patch[] = [
  {
    what: 'battle menu shows 10 entries instead of 9 (1cb6:47b2 push 9)',
    at: CODE + 0x47b2,
    expect: [0x6a, 0x09],
    put: [0x6a, 0x0a],
  },
  {
    what: 'entry 9 label: DS:0x3a9a "DEBUG" -> DS:0x3acc (battle menu table DS:0x3aa0, far pointers)',
    at: DGROUP + 0x3aa0 + 9 * 4,
    expect: [0x9a, 0x3a],
    put: [0xcc, 0x3a],
  },
  {
    what: 'DS:0x3acc: first debug-menu string (no longer shown) -> 자동전투',
    at: DGROUP + 0x3acc,
    expect: [0xdc, 0xb0, 0xcc, 0xdf, 0x4f, 0x4e, 0x2f, 0x4f, 0x46],
    put: LABEL,
  },
  {
    // 1cb6:4087 `mov dx,0x40` (before the debug menu call 0cf5:2c92) becomes `jmp 40dd`.
    // The words already pushed for the menu stay on the stack; the function's `leave` drops them.
    what: 'debug command skips its menu (1cb6:4087)',
    at: CODE + 0x4087,
    expect: [0xba, 0x40],
    put: [0xeb, 0x54],
  },
  {
    // 40dd: mov ah,1 / int 16h / jz 40e9 / xor ah,ah / int 16h / jmp 40dd   (empty the key buffer)
    // 40e9: xor dx,dx / jmp 4114 / nop
    what: 'enable: empty the BIOS key buffer (1cb6:40dd, dead debug code)',
    at: CODE + 0x40dd,
    expect: [0x83, 0xc4, 0x06, 0x80, 0x0e, 0x3c, 0x3a, 0x08, 0xe9, 0x22, 0x01, 0x1e, 0x68, 0xd9, 0x3b, 0x6a, 0x01],
    put: [0xb4, 0x01, 0xcd, 0x16, 0x74, 0x06, 0x32, 0xe4, 0xcd, 0x16, 0xeb, 0xf4, 0x31, 0xd2, 0xeb, 0x27, 0x90],
  },
  // Enable: remember which player units are player-controlled (mode 7) in a 15-bit mask at
  // DS:0x3ad5 (the unused tail of the replaced debug string), so the exit gives back exactly those
  // and leaves allied officers (도겸, 공손찬, ...) under the computer as in normal play.
  {
    // 4114: mov bx,0xe371 (slot 14 mode) / l: mov al,[bx] / sub al,7 / cmp al,1 / rcl dx,1 / jmp 4134
    what: 'enable: mask of mode-7 player units, part 1 (1cb6:4114, dead debug code)',
    at: CODE + 0x4114,
    expect: [0x0a, 0xc0, 0x74, 0x03, 0xe9, 0xef, 0x00, 0x68, 0xdc, 0xd4, 0x9a, 0x2a, 0x84],
    put: [0xbb, 0x71, 0xe3, 0x8a, 0x07, 0x2c, 0x07, 0x3c, 0x01, 0xd1, 0xd2, 0xeb, 0x13],
  },
  {
    // 4134: sub bx,14 / cmp bl,0x9f / jne l / jmp 4140   (stops after slot 0, DS:0xe2ad)
    what: 'enable: mask of mode-7 player units, part 2 (1cb6:4134, dead debug code)',
    at: CODE + 0x4134,
    expect: [0x8b, 0xf0, 0xeb, 0xc9, 0x68, 0xdc, 0xd4, 0x9a, 0xfe, 0x81],
    put: [0x83, 0xeb, 0x0e, 0x80, 0xfb, 0x9f, 0x75, 0xdb, 0xeb, 0x02],
  },
  {
    // 4140: mov [0x3ad5],dx / mov ax,2 / jmp 4095   (switch case 2 = 0인 플레이 at 414b)
    what: 'enable: store the mask, then debug case 2 (1cb6:4140, dead debug code)',
    at: CODE + 0x4140,
    expect: [0x89, 0x46, 0xfe, 0x40, 0x75, 0x03, 0xe9, 0xc1, 0x00, 0xeb],
    put: [0x89, 0x16, 0xd5, 0x3a, 0xb8, 0x02, 0x00, 0xe9, 0x4b, 0xff],
  },
  {
    // 3fab `push 0x64e2` (argument of the right-button check 0cf5:10d6) becomes `call 40c7`.
    what: 'computer phase: check the keyboard before the right button (1cb6:3fab)',
    at: CODE + 0x3fab,
    expect: [0x68, 0xe2, 0x64],
    put: [0xe8, 0x19, 0x01],
  },
  {
    // 40c7: mov ah,1 / int 16h / jz 40b5 / xor ah,ah / int 16h / pop ax / jmp 40fb
    what: 'key pressed: consume it and leave the mode (1cb6:40c7, dead debug code)',
    at: CODE + 0x40c7,
    expect: [0x83, 0xc4, 0x06, 0x80, 0x26, 0x3c, 0x3a, 0xf7, 0xe9, 0x38, 0x01, 0x1e, 0x68],
    put: [0xb4, 0x01, 0xcd, 0x16, 0x74, 0xe8, 0x32, 0xe4, 0xcd, 0x16, 0x58, 0xeb, 0x27],
  },
  {
    // 40b5: pop ax / push 0x64e2 / push ax / ret — push the argument the call replaced and return
    // to 3fae, the original right-button check.
    what: 'no key: fall back to the right-button check (1cb6:40b5, dead debug code)',
    at: CODE + 0x40b5,
    expect: [0xf6, 0x06, 0x3c, 0x3a, 0x08, 0x74],
    put: [0x58, 0x68, 0xe2, 0x64, 0x50, 0xc3],
  },
  // The original exit (1cb6:403b) returns from the computer phase, so every unit that has not
  // acted yet this turn, the enemy's included, loses its move, and it gives every player-side unit
  // mode 7, allies included. The exit below gives mode 7 back only to the units in the mask, clears
  // bit 0, shows the same message and then carries on with the phase, so the enemy still moves and
  // the player gets the next turn.
  {
    // 3fb7 `jmp 403b` (right button pressed) becomes `jmp 40fb`.
    what: 'right button: use the exit below (1cb6:3fb7)',
    at: CODE + 0x3fb7,
    expect: [0xe9, 0x81, 0x00],
    put: [0xe9, 0x41, 0x01],
  },
  {
    // 40fb: mov dx,[0x3ad5] / mov bx,0xe2ad / l: shr dx,1 / jnc m / mov byte [bx],7 /
    //       m: add bx,14 / or dx,dx / jnz l / jmp 4123
    // (unit records DS:0xe2a2, 14 bytes each, mode at +0xb; slots 0..14 are the player's)
    what: 'exit: the remembered units back to mode 7 (1cb6:40fb, dead debug code)',
    at: CODE + 0x40fb,
    expect: [
      0xbe, 0x05, 0x00, 0x8b, 0x7e, 0x06, 0x83, 0xfe, 0x05, 0x74, 0x08, 0x83, 0xfe, 0x06, 0x74, 0x03, 0xe9, 0xfc,
      0x00, 0x57, 0x9a, 0x68, 0x4f,
    ],
    put: [
      0x8b, 0x16, 0xd5, 0x3a, 0xbb, 0xad, 0xe2, 0xd1, 0xea, 0x73, 0x03, 0xc6, 0x07, 0x07, 0x83, 0xc3, 0x0e, 0x0b,
      0xd2, 0x75, 0xf2, 0xeb, 0x11,
    ],
  },
  {
    // 4123: and byte [0x3a3c],0xfe / push ds / push 0x3bb2 / push 0 / jmp 40ee
    // 40ee is the (now unused) debug code's `lcall 0cf5:3c5e` (message box), then `add sp,6`.
    what: 'exit: clear the mode bit and show "0인 플레이를 나갑니다" (1cb6:4123, dead debug code)',
    at: CODE + 0x4123,
    expect: [0x89, 0x46, 0xfe, 0x40, 0x74, 0x0f, 0xff, 0x76, 0xfe, 0x68, 0xdc, 0xd4, 0x9a],
    put: [0x80, 0x26, 0x3c, 0x3a, 0xfe, 0x1e, 0x68, 0xb2, 0x3b, 0x6a, 0x00, 0xeb, 0xbe],
  },
  {
    // 40f6 (after the message call and `add sp,6`): jmp 3fba, the next unit of the phase.
    what: 'exit: continue the computer phase (1cb6:40f6)',
    at: CODE + 0x40f6,
    expect: [0xc7, 0x46, 0xfc],
    put: [0xe9, 0xc1, 0xfe],
  },
  // Custom AI (지휘형, commander.ts): after 1cb6:3e12 (actionOrder) at each computer pass the game
  // far-calls a routine loaded from AI (asm/aiblob.asm). For Format v3 direct-action packets it
  // sets AI-chosen unit action order and hooks 1cb6:cedf inside 1cb6:ce50 so MAIN.EXE natively
  // executes exact per-unit move + wait/attack/tactic/item/pass with zero sprite ghosting.
  // The resident part is asm/hook.asm.
  {
    // 3f8e `mov byte [bp-2],0` (right after 1cb6:3e12 actionOrder) becomes `call 418f / nop`; stub redoes it.
    what: 'computer pass: call the custom-AI stub after actionOrder (1cb6:3f8e)',
    at: CODE + 0x3f8e,
    expect: [0xc6, 0x46, 0xfe, 0x00],
    put: [0xe8, 0xfe, 0x01, 0x90],
  },
  {
    // cedf `test byte [0xe525],1` (dead branch in 1cb6:ce50) becomes `call 41b0 / jmp short cef2`.
    what: 'unit turn: call the custom-AI direct-exec stub (1cb6:cedf)',
    at: CODE + 0xcedf,
    expect: [0xf6, 0x06, 0x25, 0xe5, 0x01],
    put: [0xe8, 0xce, 0x72, 0xeb, 0x0e],
  },
  {
    what: 'custom-AI stub: load the file AI once, then far-call it (1cb6:418f, dead debug code)',
    at: CODE + 0x418f,
    expect: [
      0x83, 0xc6, 0x0e, 0x81, 0xfe, 0x74, 0xe3, 0x72, 0xef, 0x1e, 0x68, 0x13, 0x3c, 0xeb, 0xd9, 0xf6, 0x06, 0x3c,
      0x3a, 0x04, 0x74, 0x15, 0x1e, 0x68, 0x41, 0x3c, 0x6a, 0x00, 0x9a, 0x5e,
    ],
    put: [
      0xa1, 0xd9, 0x3a, 0x09, 0xc0, 0x75, 0x04, 0x0e, 0xe8, 0x0e, 0x00, 0x48, 0x74, 0x06, 0x30, 0xc0, 0xff, 0x1e,
      0xd7, 0x3a, 0xc6, 0x46, 0xfe, 0x00, 0xc3, 0x1e, 0x68, 0xde, 0x3a, 0xcb,
    ],
  },
  {
    what: 'custom-AI stub2: per-unit direct_exec hook (1cb6:41b0, dead debug code before reloc 41c3)',
    at: CODE + 0x41b0,
    expect: [
      0x83, 0xc4, 0x06, 0x80, 0x26, 0x3c, 0x3a, 0xfb, 0xeb, 0x50, 0x1e, 0x68, 0x4f, 0x3c, 0x6a, 0x00, 0x9a, 0x5e,
      0x3c,
    ],
    put: [
      0xa1, 0xd9, 0x3a, 0x83, 0xf8, 0x01, 0x76, 0x0a, 0xb0, 0x01, 0xff, 0x1e, 0xd7, 0x3a, 0x09, 0xc0, 0x75, 0x03,
      0xc3,
    ],
  },
  {
    what: 'custom-AI stub2_tail: direct_exec jump dispatcher (1cb6:41c5, dead debug code after reloc 41c3)',
    at: CODE + 0x41c5,
    expect: [0x83, 0xc4, 0x06, 0x80, 0x0e, 0x3c, 0x3a, 0x04, 0xeb, 0x3b],
    put: [0x59, 0x48, 0x75, 0x03, 0xe9, 0xa7, 0x8e, 0xe9, 0xe7, 0x8e],
  },
  {
    what: 'custom-AI loader and its far pointer (DS:0x3ad7, the unused debug-menu strings)',
    at: DGROUP + 0x3ad7,
    expect: [
      0x82, 0x67, 0x82, 0x64, 0x82, 0x77, 0x8f, 0x9f, 0x97, 0x98, 0x00, 0x82, 0x4f, 0x90, 0x6c, 0xcc, 0xdf, 0xda,
      0xb2, 0x00, 0x50, 0x4c, 0x41, 0x59, 0x45, 0x52, 0x8c, 0x52, 0x91, 0x53, 0x93, 0xfc, 0x97, 0xcd, 0x00, 0x91,
      0xce, 0x90, 0xed, 0x4f, 0x4e, 0x2f, 0x4f, 0x46, 0x46, 0x00, 0xda, 0xcd, 0xde, 0xd9, 0xb1, 0xaf, 0xcc, 0xdf,
      0x2b, 0x35, 0x00, 0xc0, 0xb0, 0xdd, 0x2b,
    ],
    put: [
      0x00, 0x00, 0x00, 0x00, 0x41, 0x49, 0x00, 0xb8, 0x00, 0x3d, 0xba, 0xdb, 0x3a, 0xcd, 0x21, 0x72, 0x25, 0x1e,
      0x50, 0xb4, 0x48, 0xbb, 0x00, 0x02, 0xcd, 0x21, 0x5b, 0x72, 0x14, 0x8e, 0xd8, 0xb4, 0x3f, 0xb9, 0x00, 0x20,
      0x31, 0xd2, 0xcd, 0x21, 0xb4, 0x3e, 0xcd, 0x21, 0x8c, 0xd8, 0x1f, 0xeb, 0x08, 0xb4, 0x3e, 0xcd, 0x21, 0x1f,
      0xb8, 0x01, 0x00, 0xa3, 0xd9, 0x3a, 0xcb,
    ],
  },
];

function headerSize(exe: Uint8Array): number {
  return (exe[8] | (exe[9] << 8)) * 16;
}

/** Whether `exe` is the MAIN.EXE these patches were made for (or already carries them). */
export function canPatchAutoBattle(exe: Uint8Array): boolean {
  if (exe.length < 2 || exe[0] !== 0x4d || exe[1] !== 0x5a) return false;
  const hdr = headerSize(exe);
  return AUTO_BATTLE_PATCHES.every((p) => {
    const at = hdr + p.at;
    if (at + p.put.length > exe.length) return false;
    const has = (bytes: number[]) => bytes.every((b, i) => exe[at + i] === b);
    return has(p.expect) || has(p.put);
  });
}

/**
 * Returns a copy of MAIN.EXE with the 자동전투 battle-menu entry, or null when the file is not the
 * release the patches were made for (then the game should run unpatched).
 */
export function patchAutoBattle(exe: Uint8Array): Uint8Array | null {
  if (!canPatchAutoBattle(exe)) return null;
  const out = exe.slice();
  const hdr = headerSize(exe);
  for (const p of AUTO_BATTLE_PATCHES) out.set(p.put, hdr + p.at);
  return out;
}

/**
 * The file AI: asm/aiblob.asm assembled (`nasm -f bin`), up to the end of its file names. The
 * loader reads it to image 0000:a9a0 (asm/hook.asm); the buffer after the names is not stored.
 */
export const AI_BLOB = Uint8Array.from(
  (
    '84c00f85b0012e8c1ea6088cd82d84142ea3aa088cd82d45242ea3ae082ec606a00800f6063c3a017504e88407cbe89106e8' +
    '3d07807efd007401cb5657061e0e07e854062e803ee308ff0f8463012e803e9d080075151e31c08ed8a06c041f247f7502b0' +
    '012ea29d08eb0d2efe069d0879062ec6069d08010e1fb43c31c9bacf08cd21720f93b440b90100bab008cd21b43ecd21b43c' +
    '31c9bac308cd210f82100193b440b90100ba9d08cd211f1eb440b9f0ff31d2cd21a17a6785c0740e1e8ed8b440b9c003ba00' +
    '0fcd211fb43ecd21be8f02fbf4b401cd160f85d400e8b8050f82b20085c90f84ac002ea0e3083cff0f84bd002e3a069d080f' +
    '85990083f9030f8292002e803ee408fe0f85880031c02ea0e5083c0f777eb206f6e283c00339c17573bf4309b95a00b0fffc' +
    'f3aabbaae2b90f00c607ff83c30ee2f831c92e8a0ee508bee60830d2e3302e8a043c0f732450b40ef6e489c38897aae2fec2' +
    '58b406f6e4bf430901c71e0e1f51b90600f3a4591feb0383c606e2d0bbaae2b90f00803fff75048817fec283c30ee2f22ec6' +
    '06a00801eb1b1e31c08ed8a16c041f2e3b069e080f842bff2ea39e084e0f8522ff1f075f5ecb5657061e2e803ea008010f85' +
    'c100f6063c3a010f84b80081fea2e20f82b00081fe74e30f83a800f6440a040f85a0008a44023c0f0f839700b406f6e4bf43' +
    '0901c72e8a45033c050f8384002ec64503ff2e8a5d012e8a7d02881e1ee5883e1fe53a5c0375053a7c04744d5057bb1ee5b8' +
    '7ebde83a035f3cff58755450578d5c035330ff8a5eff536a0068ff0068ff0056b8bcc9e819038d5c0353681ee568ff006a00' +
    '56b872c7e806038ec289c3268a0f5f5880f9ff74183c0074193c0174333c02744d3c030f84cc003c040f84700231c0e9d602' +
    'c6440b04c64405ffc64406ffa11ee53b44037504804c0a80b80100e9b8022e8a45053c0f72dae8b50372d5c6440b01884405' +
    'c60620e5ffa21ce5ebdc2e8a5d0480fb2473bb30ff8a87ec4438440d72b0535789f7e8a0035f72638a47208a4f215b535089' +
    'd8b413f6e45a30f601d089c3388f10455b77892e8a450580fb1e732b30f680fb1573083c0f0f8273ffeb083c0f0f836bffb6' +
    '01e83c030f8262ff508a87c844e85d02580f8255ffc6440b01c64405ff881e20e5a21ce5e95bff5be93fffe8ed020f8238ff' +
    '80fa1b0f8231ff80fa20762b80fa34720880fa367621e91fff80fa2e720880fa337674e912ff80fa220f820bff80fa2a0f86' +
    'bb00e901ff2e8a45053c0f0f83f7fee8ca020f82f0feb60380fa34730eb60180fa1e730cb60280ea1beb0880ea34eb0380ea' +
    '1e5288d0b601e8ce015a0f82c6fee822020f82bffe51e8550259c0e20408f230f6535268ff006a0051b8c0b8e880015be900' +
    '0188d02c2e30e4b103f6f1b60180fa317202fec688e25357bfa2e2bb0f00807d0902750d5289f988d0b601e877015a730b83' +
    'c70e4b75e75f5be966fe5f5be8fb015331c088d05031c088f0506a0056b8f6bae828015be9a8002e8a45053c0f0f823ffee8' +
    '12020f8238fe5088d02c2230e451b103f6f159b20228c288e684d27507803e9ae10473515288f030f6e815015a7246535289' +
    'cb8a4704f62694e18a5f0330ff01c3a17a6785c0742b068ec0268a87000f073cff741e88d330ffc1e30281c3bc473a077415' +
    '3a470174103a4702740b3a470374065a5b58e9c5fd5a5bc0e20408f230f6e85301585331c98a4c025130e4506a0352682ee5' +
    'b81ae9e87d005bc607ff804c0a80b80200eb6be843010f828efd2e8a45053c0f0f8384fd3a44020f847dfde850010f8276fd' +
    '5789cfa01ee52a45037902f6d88a261fe52a65047902f6dc00e05f3c010f8555fd535789cfe845015f720f83c323ba080080' +
    '3fff7408434a75f75be938fd89da5be8cc008a0789d78805eb891f075f5ecb2e8f06b1082ea3a8080e2eff36b1082eff2ea8' +
    '082e8f06b1082ea3ac080e2eff36b1082eff2eac08535289cb8a57032a161ee57902f6da8a67042a261fe57902f6dc88d300' +
    'e3750684f67434eb2e3c0074193c0174213c02752680fa02772180fc02771c80fb037717eb1180fa01771080fc01770beb05' +
    '80fb0277045a5bf8c35a5bf9c35351525789cff6c602740c807d0c64721ef6450a027518f6c6017419e8790072145353b8b8' +
    '73e867ff5b3b471e74065f5a595bf8c35f5a595bf9c353525756b8f4c3e837ff6a0256b8828ee82eff5f5a5bc331c02e8a45' +
    '043c087319505789f7e835005f58720e83c32301c38a1780faff7402f8c3f9c357e8040089f95fc33c2d731350b40ef6e405' +
    'a2e289c758807d09027502f8c3f9c38b053d8001730e52bb2c00f7e35a05947a89c3f8c3f9c31e0e1fc606e308ffb8003dba' +
    'cf08cd21721693b43fb96000bae308cd2189c1730231c9b43ecd21f81fc32e8c1ea6082e803ea1080075712ec606a1080106' +
    'b86635cd218cc009d874162e891eb3082e8c06b5081e0e1fb86625ba0008cd211fb81835cd218cc009d8743d26807f05ea75' +
    '3626817f0a4752752e26817f0c41507526fa2e891eb9082e8c06bb08268b47062ea3bd08268b47082ea3bf0826c747063608' +
    '268c4f08fb071e0e1fb8003dbadb08cd21722293b43fb90100baa208cd21b43ecd21803ea208017207803ea2080a7605c606' +
    'a208011fc32e803ea2080176382e803ea30800750da1847a2ea3a4082ec606a308012ea1a40824f00c042e803ea20803720f' +
    '240f0c102e803ea20805720380cc10a3847ac32e803ea30800740d2ea1a408a3847a2ec606a30800c385db74342e803ea208' +
    '01762c1e2e8e1ea608f6063c3a011f741e50515231d230ed2e8a0ea20889d82e030483d200f7f12e891489c35a5958c32e80' +
    '3ea3080074131e2e8e1ea608f6063c3a01750550e898ff581f80fcf0740580fcf1750c84c0740856beb708e897ff5e2eff2e' +
    'b30880fc01741680fc1a755885db745456bec108e87cff5e85db7548cb5053521e062e8e1ea608e853fffa2ea1bd082e8b16' +
    'bf082ec41eb9082689470626895708fb2e8b16b3082ea1b50809d0740a2e8e1eb508b86625cd212ec606a10800071f5a5b58' +
    '2eff2ebd08000000000001000000000000000000000000000000000000000000000000000000000000000041495354415445' +
    '2e42494e0041494f524445522e42494e004149535045454400'
  ).match(/../g)!,
  (b) => parseInt(b, 16),
);
