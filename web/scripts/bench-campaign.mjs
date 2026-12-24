// Comprehensive 영걸전 Campaign Archetype Simulator & Stress Benchmark.
// Simulates 14 genuinely distinct special-case campaign battle archetypes with full live StageIntel
// scripting (duels, battle-ending/multi-rout events, persuasion/defection, dual victory exits,
// escape-only gauntlets, VIP defeat guards, turn reinforcements, area ambushes, sleeping garrisons,
// treasures, weather, asymmetric terrain, and healing items).

import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const posArgs = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const onlyArg = process.argv.slice(2).find((a) => a.startsWith('--only='))?.slice(7);
const onlySet = onlyArg ? new Set(onlyArg.split(',')) : null;
const traceMode = process.argv.includes('--trace');
const verboseMode = process.argv.includes('--verbose');
const budgetMs = Number(posArgs[0] ?? 320);
const maxDepth = Number(posArgs[1] ?? 3);
const seedsArg = posArgs[2];
const seeds = seedsArg ? seedsArg.split(',').map(Number) : [7, 19, 31, 47];

const dir = mkdtempSync(join(tmpdir(), 'hero-campaign-bench-'));
const outfile = join(dir, 'bundle.mjs');

try {
  await build({
    stdin: {
      contents: `
        export { EVOLVED_STRATEGY, decide, decideActions, decideItemActions, hasMpOverflowRisk, MODE_MOVE, MODE_HOLD, MODE_WAIT } from './src/commander.ts';
        export { planTurn } from './src/planner.ts';
        export { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from './src/engine/battle/ai.ts';
        export { castTactic, unitLeaves, useHealingItem } from './src/engine/battle/combat.ts';
        export { gainExp, maxHp, maxMp, nextWeather, regenerate, Rng, setMorale, tryCure } from './src/engine/battle/rules.ts';
        export { isInExitZone, isInTreasureZone, isInAmbushZone } from './src/stageintel.ts';
        export {
          CLASS_BAND, CLASS_COUNT, NONE, PLAYER_SLOTS, Status, TACTIC_COUNT,
          TERRAIN_BARRACKS, TERRAIN_FOREST, TERRAIN_FORTRESS, TERRAIN_VILLAGE,
          UNIT_SLOTS, UnitFlag, newUnit,
        } from './src/engine/battle/types.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
  });

  const m = await import(pathToFileURL(outfile).href);
  const {
    EVOLVED_STRATEGY,
    planTurn,
    actionOrder,
    aiTakeTurn,
    createAiState,
    rebuildUnitMap,
    castTactic,
    unitLeaves,
    useHealingItem,
    gainExp,
    maxHp,
    maxMp,
    nextWeather,
    regenerate,
    Rng,
    setMorale,
    tryCure,
    isInExitZone,
    isInTreasureZone,
    isInAmbushZone,
    CLASS_BAND,
    CLASS_COUNT,
    NONE,
    PLAYER_SLOTS,
    Status,
    TACTIC_COUNT,
    TERRAIN_BARRACKS,
    TERRAIN_FOREST,
    TERRAIN_FORTRESS,
    TERRAIN_VILLAGE,
    UNIT_SLOTS,
    UnitFlag,
    newUnit,
  } = m;

  const TERRAIN_PLAIN = 0;
  const TERRAIN_MOUNTAIN = 2;
  const TERRAIN_RIVER = 4;
  const TERRAIN_WALL = 9;
  const TERRAIN_BRIDGE = 7;

  function makeLearnTable() {
    const t = new Uint8Array(TACTIC_COUNT * CLASS_COUNT).fill(0xff);
    const set = (tactic, cls, lvl) => {
      t[tactic * CLASS_COUNT + cls] = lvl;
    };
    for (const cls of [12, 18]) {
      set(21, cls, 1);
      set(24, cls, 1);
      set(27, cls, 8);
      set(30, cls, 10);
      set(33, cls, 12);
    }
    for (const cls of [15, 0, 1, 2]) {
      set(15, cls, 1);
      set(18, cls, 1);
    }
    for (const cls of [0, 1, 2]) {
      set(21, cls, 5);
    }
    for (const cls of [15, 3, 4]) {
      set(0, cls, 1);
      set(5, cls, 1);
      set(6, cls, 6);
      set(10, cls, 4);
    }
    for (const cls of [15]) {
      set(24, cls, 3);
      set(30, cls, 6);
      set(33, cls, 10);
    }
    set(24, 14, 1);
    for (const cls of [6, 7, 8]) {
      set(18, cls, 1); // 기병 견제
      set(21, cls, 5); // 기병 격려
    }
    for (const cls of [9, 10, 11]) {
      set(18, cls, 3); // 산적 견제
      set(21, cls, 6); // 산적 격려
    }
    return t;
  }

  const LEARN = makeLearnTable();
  const BEAN_ITEMS = [0x3c, 0x3c, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]; // 2x 콩 (+600 HP)

  function makeGrid(w, h, marks, fill = TERRAIN_PLAIN) {
    const t = new Uint8Array(w * h).fill(fill);
    for (const [x, y, v] of marks) {
      if (x >= 0 && y >= 0 && x < w && y < h) t[y * w + x] = v;
    }
    return t;
  }

  function rect(x1, y1, x2, y2, v) {
    const out = [];
    for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) out.push([x, y, v]);
    return out;
  }

  // ---- 14 Distinct 영걸전 Campaign Special-Case Archetypes ----
  const ARCHETYPES = [
    {
      id: 'boss_duel_sweep',
      desc: '총대장 일기토 + 잔여 장수 소탕 (사수관·호로관·장사형)',
      width: 14,
      height: 12,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [6, 3, TERRAIN_FOREST],
        [6, 8, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 0, level: 10, lead: 90, force: 75, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '일기토장수', x: 5, y: 5, cls: 6, level: 11, lead: 95, force: 97, intel: 75, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '돌격장수', x: 4, y: 3, cls: 6, level: 10, lead: 86, force: 96, intel: 40, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '책사', x: 3, y: 7, cls: 15, level: 10, lead: 68, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '군악대', x: 2, y: 6, cls: 12, level: 10, lead: 65, force: 40, intel: 78 },
        // Boss at (8,5) intentionally close enough that naive AI rushes duel on Turn 1-2!
        { slot: 15, officer: 50, name: '적총대장', x: 8, y: 5, cls: 7, level: 12, lead: 84, force: 86, intel: 55, mode: 3 },
        { slot: 16, officer: 51, name: '적부장1', x: 6, y: 2, cls: 0, level: 9, lead: 65, force: 66, intel: 45 },
        { slot: 17, officer: 52, name: '적부장2', x: 6, y: 8, cls: 0, level: 9, lead: 65, force: 66, intel: 45 },
        { slot: 18, officer: 53, name: '적궁병1', x: 9, y: 2, cls: 3, level: 9, lead: 60, force: 62, intel: 44 },
        { slot: 19, officer: 54, name: '적궁병2', x: 9, y: 8, cls: 3, level: 9, lead: 60, force: 62, intel: 44 },
      ],
      intel: {
        duels: [{ actorOfficer: 2, enemyOfficer: 50, givesItem: false, defeatsEnemy: true, endsBattle: true, removesCount: 1 }],
        victoryOfficer: 50,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'sub_and_boss_duel',
      desc: '선봉 부장 일기토 + 총대장 마무리 일기토 이중전',
      width: 14,
      height: 12,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [6, 5, TERRAIN_FOREST],
        [11, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 12, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 4, y: 4, cls: 6, level: 12, lead: 94, force: 96, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 4, y: 6, cls: 6, level: 12, lead: 88, force: 98, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '책사', x: 3, y: 7, cls: 15, level: 12, lead: 66, force: 44, intel: 86, items: BEAN_ITEMS },
        { slot: 15, officer: 60, name: '적총대장', x: 11, y: 5, cls: 7, level: 14, lead: 86, force: 88, intel: 60, mode: 3 },
        { slot: 16, officer: 61, name: '적선봉장', x: 7, y: 4, cls: 6, level: 13, lead: 82, force: 86, intel: 55 },
        { slot: 17, officer: 62, name: '적보병1', x: 7, y: 7, cls: 0, level: 10, lead: 60, force: 62, intel: 42 },
        { slot: 18, officer: 63, name: '적궁병1', x: 9, y: 3, cls: 3, level: 10, lead: 58, force: 60, intel: 42 },
        { slot: 19, officer: 64, name: '적보병2', x: 9, y: 7, cls: 0, level: 10, lead: 60, force: 62, intel: 42 },
      ],
      intel: {
        duels: [
          { actorOfficer: 2, enemyOfficer: 61, givesItem: true, defeatsEnemy: true, endsBattle: false, removesCount: 1 },
          { actorOfficer: 3, enemyOfficer: 60, givesItem: false, defeatsEnemy: true, endsBattle: true, removesCount: 1 },
        ],
        victoryOfficer: 60,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'xiapi_dual_front',
      desc: '하비 원형: 5턴 증원 + 남쪽 대기군 + 보물 + 복수승리 + 산지 + 부장일기토',
      width: 18,
      height: 16,
      turnLimit: 30,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(18, 16, [
        ...rect(11, 2, 13, 6, TERRAIN_MOUNTAIN),
        [10, 4, TERRAIN_FOREST],
        [10, 5, TERRAIN_FOREST],
        [9, 5, TERRAIN_VILLAGE],
        [14, 2, TERRAIN_VILLAGE], // treasure
        [9, 13, TERRAIN_FORTRESS], // boss fort
        [8, 12, TERRAIN_BARRACKS],
        [10, 12, TERRAIN_BARRACKS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 9, y: 5, cls: 1, level: 14, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 8, y: 4, cls: 6, level: 15, lead: 95, force: 97, intel: 78, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 8, y: 6, cls: 6, level: 15, lead: 86, force: 98, intel: 38, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '산적', x: 10, y: 4, cls: 10, level: 13, lead: 74, force: 82, intel: 48, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '궁병책사', x: 10, y: 6, cls: 3, level: 13, lead: 72, force: 74, intel: 76, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '주술사', x: 9, y: 6, cls: 15, level: 13, lead: 68, force: 44, intel: 86, items: BEAN_ITEMS },
        { slot: 6, officer: 7, name: '군악대', x: 9, y: 4, cls: 12, level: 13, lead: 65, force: 40, intel: 80 },
        // Initial northern vanguard (mobile)
        { slot: 16, officer: 71, name: '선봉1', x: 6, y: 2, cls: 0, level: 12, lead: 66, force: 68, intel: 45 },
        { slot: 17, officer: 72, name: '선봉2', x: 7, y: 1, cls: 3, level: 12, lead: 62, force: 64, intel: 48 },
        // Southern sleeping garrison (HOLD/WAIT until approached!)
        { slot: 15, officer: 70, name: '남부대장', x: 9, y: 13, cls: 7, level: 15, lead: 86, force: 84, intel: 62, mode: 3 },
        { slot: 18, officer: 73, name: '남부보병1', x: 8, y: 12, cls: 1, level: 13, lead: 68, force: 70, intel: 45, mode: 3 },
        { slot: 19, officer: 74, name: '남부보병2', x: 10, y: 12, cls: 1, level: 13, lead: 68, force: 70, intel: 45, mode: 3 },
        { slot: 20, officer: 75, name: '남부궁병', x: 9, y: 11, cls: 4, level: 13, lead: 64, force: 68, intel: 48, mode: 3 },
      ],
      turnSpawns: [
        {
          turn: 4,
          units: [
            { slot: 21, officer: 76, name: '북부원군장', x: 5, y: 1, cls: 7, level: 15, lead: 86, force: 88, intel: 65 },
            { slot: 22, officer: 77, name: '북부기병1', x: 4, y: 2, cls: 6, level: 13, lead: 74, force: 78, intel: 45 },
            { slot: 23, officer: 78, name: '북부기병2', x: 6, y: 0, cls: 6, level: 13, lead: 74, force: 78, intel: 45 },
            { slot: 24, officer: 79, name: '북부책사', x: 5, y: 0, cls: 15, level: 13, lead: 70, force: 45, intel: 82 },
          ],
        },
      ],
      intel: {
        duels: [{ actorOfficer: 2, enemyOfficer: 76, givesItem: false, defeatsEnemy: true, endsBattle: false, removesCount: 1 }],
        victoryOfficer: 70,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [{ officer: 1, x1: 1, y1: 0, x2: 2, y2: 0, teamBonusExp: 20 }],
        preferredVictory: 'combat-team-exp',
        treasures: [{ officer: 0x400, x1: 14, y1: 2, x2: 14, y2: 2, itemIds: [0x3d] }],
        ambushes: [{ kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 5, spawnCount: 4 }],
      },
    },
    {
      id: 'escape_gauntlet',
      desc: '탈출 전용 호위전 (장판파·맥성·여남형)',
      width: 16,
      height: 10,
      turnLimit: 18,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(16, 10, [
        ...rect(7, 0, 7, 3, TERRAIN_RIVER),
        ...rect(7, 6, 7, 9, TERRAIN_RIVER),
        [7, 4, TERRAIN_BRIDGE],
        [7, 5, TERRAIN_BRIDGE],
        [5, 4, TERRAIN_FOREST],
        [5, 5, TERRAIN_FOREST],
        [10, 4, TERRAIN_FOREST],
        [10, 5, TERRAIN_FOREST],
        [14, 4, TERRAIN_VILLAGE],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 5, y: 4, cls: 1, level: 14, lead: 90, force: 74, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '호위1', x: 4, y: 4, cls: 7, level: 16, lead: 92, force: 96, intel: 70, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '호위2', x: 4, y: 5, cls: 7, level: 16, lead: 90, force: 95, intel: 60, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '수송대', x: 6, y: 5, cls: 18, level: 14, lead: 70, force: 40, intel: 76, items: BEAN_ITEMS },
        // Overwhelming pursuers from west + light bridge guard
        { slot: 15, officer: 80, name: '추격총대장', x: 0, y: 4, cls: 8, level: 24, lead: 95, force: 90, intel: 88 },
        { slot: 16, officer: 81, name: '추격기병1', x: 1, y: 3, cls: 7, level: 20, lead: 86, force: 88, intel: 55 },
        { slot: 17, officer: 82, name: '추격기병2', x: 1, y: 5, cls: 7, level: 20, lead: 86, force: 88, intel: 55 },
        { slot: 18, officer: 83, name: '추격기병3', x: 2, y: 2, cls: 7, level: 19, lead: 82, force: 84, intel: 50 },
        { slot: 19, officer: 84, name: '추격기병4', x: 2, y: 6, cls: 7, level: 19, lead: 82, force: 84, intel: 50 },
        { slot: 20, officer: 85, name: '추격책사', x: 1, y: 4, cls: 15, level: 20, lead: 78, force: 45, intel: 90 },
        { slot: 21, officer: 86, name: '교량수비', x: 8, y: 4, cls: 0, level: 11, lead: 62, force: 64, intel: 42 },
      ],
      intel: {
        duels: [],
        victoryOfficer: null,
        defeatOfficer: 1,
        combatVictoryBonusExp: 0,
        hasCombatVictory: false,
        exits: [{ officer: 1, x1: 14, y1: 4, x2: 15, y2: 5, teamBonusExp: 50 }],
        preferredVictory: 'exit',
      },
    },
    {
      id: 'vip_escort_battle',
      desc: '별도 VIP 패배조건 장수 보호전',
      width: 13,
      height: 11,
      turnLimit: 22,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(13, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [4, 5, TERRAIN_FOREST],
        [4, 6, TERRAIN_FOREST],
        [9, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 1, level: 14, lead: 90, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '맹장', x: 5, y: 4, cls: 7, level: 15, lead: 94, force: 96, intel: 70, items: BEAN_ITEMS },
        { slot: 2, officer: 9, name: '보호VIP', x: 5, y: 6, cls: 0, level: 7, lead: 55, force: 52, intel: 55, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '책사', x: 3, y: 6, cls: 15, level: 14, lead: 68, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '수송대', x: 2, y: 6, cls: 18, level: 13, lead: 68, force: 40, intel: 75, items: BEAN_ITEMS },
        { slot: 15, officer: 90, name: '적대장', x: 9, y: 5, cls: 7, level: 14, lead: 82, force: 82, intel: 58 },
        { slot: 16, officer: 91, name: '적기병1', x: 7, y: 6, cls: 6, level: 12, lead: 72, force: 76, intel: 45 },
        { slot: 17, officer: 92, name: '적궁병1', x: 8, y: 7, cls: 3, level: 12, lead: 65, force: 68, intel: 45 },
        { slot: 18, officer: 93, name: '적보병', x: 7, y: 4, cls: 1, level: 12, lead: 66, force: 68, intel: 42 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 90,
        defeatOfficer: 9, // VIP officer!
        combatVictoryBonusExp: 45,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'persuasion_recruit',
      desc: '설득 영입(비사살) + 잔여 적 소탕 후 총대장 설득 마무리 (태산·성도·장사형)',
      width: 14,
      height: 11,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [6, 5, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 1, level: 12, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 4, y: 4, cls: 6, level: 12, lead: 94, force: 96, intel: 74, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 4, y: 6, cls: 6, level: 12, lead: 88, force: 95, intel: 45, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '책사', x: 2, y: 6, cls: 15, level: 12, lead: 65, force: 44, intel: 86, items: BEAN_ITEMS },
        { slot: 15, officer: 100, name: '적총대장', x: 10, y: 5, cls: 1, level: 13, lead: 80, force: 78, intel: 60, mode: 3 },
        { slot: 16, officer: 101, name: '설득대상', x: 6, y: 4, cls: 10, level: 11, lead: 74, force: 78, intel: 50 },
        { slot: 17, officer: 102, name: '적보병1', x: 7, y: 7, cls: 0, level: 10, lead: 60, force: 62, intel: 42 },
        { slot: 18, officer: 103, name: '적궁병1', x: 9, y: 7, cls: 3, level: 10, lead: 58, force: 60, intel: 42 },
        { slot: 19, officer: 104, name: '적보병2', x: 9, y: 3, cls: 0, level: 10, lead: 60, force: 62, intel: 42 },
      ],
      intel: {
        duels: [],
        adjEvents: [
          { actorOfficer: 1, enemyOfficer: 101, kind: 'defect', endsBattle: false, removesCount: 1 },
          { actorOfficer: 1, enemyOfficer: 100, kind: 'remove', endsBattle: true, removesCount: 1 },
        ],
        victoryOfficer: 100,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'multi_area_ambush',
      desc: '영역 매복 증원 + 2단계 돌파전 (박망파·공안형)',
      width: 16,
      height: 12,
      turnLimit: 26,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(16, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [5, 4, TERRAIN_FOREST],
        [5, 6, TERRAIN_FOREST],
        [9, 4, TERRAIN_FOREST],
        [9, 6, TERRAIN_FOREST],
        [13, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 14, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 3, y: 4, cls: 6, level: 14, lead: 94, force: 96, intel: 74, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 3, y: 6, cls: 6, level: 14, lead: 88, force: 96, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '책사', x: 2, y: 6, cls: 15, level: 14, lead: 68, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '군악대', x: 1, y: 5, cls: 12, level: 13, lead: 65, force: 40, intel: 80 },
        { slot: 15, officer: 110, name: '적대장', x: 13, y: 5, cls: 7, level: 15, lead: 84, force: 84, intel: 60, mode: 3 },
        { slot: 16, officer: 111, name: '선봉1', x: 6, y: 4, cls: 0, level: 12, lead: 64, force: 66, intel: 44 },
        { slot: 17, officer: 112, name: '선봉2', x: 6, y: 6, cls: 3, level: 12, lead: 60, force: 64, intel: 44 },
      ],
      areaSpawns: [
        {
          x1: 8,
          y1: 0,
          x2: 11,
          y2: 11,
          units: [
            { slot: 18, officer: 113, name: '매복기병1', x: 9, y: 2, cls: 6, level: 13, lead: 74, force: 78, intel: 45 },
            { slot: 19, officer: 114, name: '매복기병2', x: 9, y: 9, cls: 6, level: 13, lead: 74, force: 78, intel: 45 },
            { slot: 20, officer: 115, name: '매복책사', x: 11, y: 3, cls: 15, level: 13, lead: 70, force: 44, intel: 82 },
          ],
        },
      ],
      intel: {
        duels: [],
        victoryOfficer: 110,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
        ambushes: [{ kind: 'area', officer: 0x400, x1: 8, y1: 0, x2: 11, y2: 11, turn: 0, spawnCount: 3 }],
      },
    },
    {
      id: 'fortress_regen_siege',
      desc: '성채(+30%·매턴회복) 초강력 보스 + 궁병/책사 화망 공성전 (업성·허창형)',
      width: 15,
      height: 11,
      turnLimit: 22,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(15, 11, [
        [2, 5, TERRAIN_VILLAGE],
        ...rect(9, 0, 9, 3, TERRAIN_WALL),
        ...rect(9, 7, 9, 10, TERRAIN_WALL),
        [9, 4, TERRAIN_BARRACKS],
        [9, 6, TERRAIN_BARRACKS],
        [12, 5, TERRAIN_FORTRESS],
        [11, 4, TERRAIN_BARRACKS],
        [11, 6, TERRAIN_BARRACKS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 2, level: 22, lead: 92, force: 78, intel: 70, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '친위기병1', x: 4, y: 4, cls: 7, level: 22, lead: 95, force: 97, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '친위기병2', x: 4, y: 6, cls: 7, level: 22, lead: 88, force: 98, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '무도가', x: 5, y: 5, cls: 14, level: 22, lead: 86, force: 92, intel: 55, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 3, y: 6, cls: 15, level: 22, lead: 74, force: 48, intel: 90, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '군악대', x: 2, y: 5, cls: 12, level: 20, lead: 68, force: 42, intel: 82 },
        { slot: 15, officer: 120, name: '성주', x: 12, y: 5, cls: 2, level: 25, lead: 90, force: 86, intel: 74, mode: 3 },
        { slot: 16, officer: 121, name: '성문창병1', x: 9, y: 4, cls: 2, level: 20, lead: 74, force: 76, intel: 48, mode: 3 },
        { slot: 17, officer: 122, name: '성문창병2', x: 9, y: 6, cls: 2, level: 20, lead: 74, force: 76, intel: 48, mode: 3 },
        { slot: 18, officer: 123, name: '성내연노1', x: 11, y: 4, cls: 4, level: 20, lead: 70, force: 74, intel: 50, mode: 3 },
        { slot: 19, officer: 124, name: '성내책사', x: 11, y: 6, cls: 15, level: 20, lead: 74, force: 46, intel: 86, mode: 3 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 120,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'rainy_caster_gauntlet',
      desc: '폭우(화계불가) + 적 수계 책사 3인방 집중전 (적벽·강하형)',
      width: 14,
      height: 11,
      turnLimit: 24,
      weather: 4, // rain
      leaderSlot: 0,
      terrain: makeGrid(14, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [4, 3, TERRAIN_FOREST],
        [4, 7, TERRAIN_FOREST],
        [6, 4, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [7, 5, TERRAIN_VILLAGE],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 16, lead: 91, force: 76, intel: 70, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 4, y: 4, cls: 7, level: 16, lead: 94, force: 96, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '무도가', x: 4, y: 6, cls: 14, level: 16, lead: 86, force: 92, intel: 58, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 16, lead: 70, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '수송대', x: 2, y: 6, cls: 18, level: 15, lead: 68, force: 40, intel: 78, items: BEAN_ITEMS },
        { slot: 15, officer: 130, name: '수군대장', x: 10, y: 5, cls: 15, level: 17, lead: 84, force: 60, intel: 88 },
        { slot: 16, officer: 131, name: '적책사1', x: 8, y: 3, cls: 15, level: 15, lead: 72, force: 45, intel: 86 },
        { slot: 17, officer: 132, name: '적책사2', x: 8, y: 7, cls: 15, level: 15, lead: 72, force: 45, intel: 86 },
        { slot: 18, officer: 133, name: '적호위1', x: 7, y: 4, cls: 1, level: 14, lead: 68, force: 70, intel: 48 },
        { slot: 19, officer: 134, name: '적호위2', x: 7, y: 6, cls: 1, level: 14, lead: 68, force: 70, intel: 48 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 130,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'mountain_ridge_asymmetry',
      desc: '산악 협곡 + 산적/무도가 비대칭 지형전 (한중·정군산형)',
      width: 14,
      height: 12,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        ...rect(5, 1, 7, 4, TERRAIN_MOUNTAIN),
        ...rect(5, 7, 7, 10, TERRAIN_MOUNTAIN),
        [6, 5, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [2, 5, TERRAIN_VILLAGE],
        [11, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 14, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '산적1', x: 4, y: 4, cls: 10, level: 14, lead: 80, force: 86, intel: 50, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '무도가', x: 4, y: 7, cls: 14, level: 14, lead: 84, force: 90, intel: 55, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 14, lead: 68, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '궁병', x: 3, y: 4, cls: 4, level: 14, lead: 74, force: 78, intel: 55, items: BEAN_ITEMS },
        { slot: 15, officer: 140, name: '산악대장', x: 11, y: 5, cls: 7, level: 15, lead: 84, force: 86, intel: 60 },
        { slot: 16, officer: 141, name: '적기병1', x: 8, y: 5, cls: 6, level: 13, lead: 72, force: 76, intel: 45 },
        { slot: 17, officer: 142, name: '적기병2', x: 8, y: 6, cls: 6, level: 13, lead: 72, force: 76, intel: 45 },
        { slot: 18, officer: 143, name: '적보병', x: 9, y: 4, cls: 1, level: 13, lead: 68, force: 70, intel: 45 },
        { slot: 19, officer: 144, name: '적궁병', x: 9, y: 7, cls: 3, level: 13, lead: 66, force: 68, intel: 45 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 140,
        defeatOfficer: 1,
        combatVictoryBonusExp: 45,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'cavalry_plains_defense',
      desc: '적 기병 대군 평원 돌격 + 숲 거점 방어전 (관도·계교형)',
      width: 14,
      height: 12,
      turnLimit: 22,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        [3, 4, TERRAIN_FOREST],
        [3, 5, TERRAIN_FOREST],
        [3, 6, TERRAIN_FOREST],
        [4, 5, TERRAIN_FOREST],
        [2, 5, TERRAIN_VILLAGE],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 15, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '보병1', x: 4, y: 4, cls: 1, level: 15, lead: 86, force: 88, intel: 55, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '보병2', x: 4, y: 6, cls: 1, level: 15, lead: 86, force: 88, intel: 55, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '궁병', x: 3, y: 4, cls: 4, level: 15, lead: 76, force: 80, intel: 60, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 3, y: 6, cls: 15, level: 15, lead: 70, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 15, officer: 150, name: '기병대장', x: 11, y: 5, cls: 7, level: 16, lead: 86, force: 88, intel: 58 },
        { slot: 16, officer: 151, name: '적기병1', x: 9, y: 3, cls: 6, level: 14, lead: 74, force: 78, intel: 44 },
        { slot: 17, officer: 152, name: '적기병2', x: 9, y: 4, cls: 6, level: 14, lead: 74, force: 78, intel: 44 },
        { slot: 18, officer: 153, name: '적기병3', x: 9, y: 5, cls: 6, level: 14, lead: 74, force: 78, intel: 44 },
        { slot: 19, officer: 154, name: '적기병4', x: 9, y: 6, cls: 6, level: 14, lead: 74, force: 78, intel: 44 },
        { slot: 20, officer: 155, name: '적기병5', x: 9, y: 7, cls: 6, level: 14, lead: 74, force: 78, intel: 44 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 150,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'tight_turn_rush',
      desc: '극한 10턴 제한 원거리 보스 속공 돌파전 (강릉 7턴·야습형)',
      width: 16,
      height: 10,
      turnLimit: 10,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(16, 10, [
        [2, 4, TERRAIN_VILLAGE],
        [7, 4, TERRAIN_FOREST],
        [13, 4, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 4, cls: 1, level: 16, lead: 91, force: 78, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 3, y: 3, cls: 7, level: 17, lead: 95, force: 97, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 3, y: 5, cls: 7, level: 17, lead: 88, force: 98, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '기병3', x: 4, y: 4, cls: 7, level: 16, lead: 88, force: 94, intel: 62, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 2, y: 5, cls: 15, level: 16, lead: 70, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 15, officer: 160, name: '속공보스', x: 13, y: 4, cls: 1, level: 16, lead: 82, force: 80, intel: 58, mode: 3 },
        { slot: 16, officer: 161, name: '방어병1', x: 9, y: 4, cls: 1, level: 13, lead: 66, force: 68, intel: 44, mode: 3 },
        { slot: 17, officer: 162, name: '방어병2', x: 11, y: 3, cls: 3, level: 13, lead: 62, force: 66, intel: 44, mode: 3 },
        { slot: 18, officer: 163, name: '방어병3', x: 11, y: 5, cls: 3, level: 13, lead: 62, force: 66, intel: 44, mode: 3 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 160,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'confusion_attrition',
      desc: '적 혼란/사기저하 책사 난무 + 회복도구/치유 역전전 (황건적·책사전형)',
      width: 13,
      height: 11,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(13, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [5, 4, TERRAIN_FOREST],
        [5, 6, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 1, level: 16, lead: 91, force: 76, intel: 70, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '맹장1', x: 4, y: 4, cls: 7, level: 16, lead: 94, force: 96, intel: 74, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '맹장2', x: 4, y: 6, cls: 14, level: 16, lead: 86, force: 94, intel: 50, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 2, y: 4, cls: 15, level: 16, lead: 72, force: 45, intel: 90, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '군악대', x: 2, y: 6, cls: 12, level: 15, lead: 68, force: 42, intel: 82, items: BEAN_ITEMS },
        { slot: 15, officer: 170, name: '대현량사', x: 10, y: 5, cls: 15, level: 18, lead: 84, force: 55, intel: 92 },
        { slot: 16, officer: 171, name: '적도사1', x: 8, y: 3, cls: 15, level: 16, lead: 72, force: 45, intel: 88 },
        { slot: 17, officer: 172, name: '적도사2', x: 8, y: 7, cls: 15, level: 16, lead: 72, force: 45, intel: 88 },
        { slot: 18, officer: 173, name: '적도사3', x: 9, y: 5, cls: 15, level: 15, lead: 70, force: 45, intel: 86 },
        { slot: 19, officer: 174, name: '적호위', x: 7, y: 5, cls: 1, level: 15, lead: 72, force: 74, intel: 50 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 170,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'multi_wave_reinforcement',
      desc: '3턴 & 7턴 연속 2파 증원전 (양평관·업성 증원형)',
      width: 16,
      height: 12,
      turnLimit: 26,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(16, 12, [
        [3, 5, TERRAIN_VILLAGE],
        [5, 4, TERRAIN_FOREST],
        [5, 6, TERRAIN_FOREST],
        [6, 5, TERRAIN_BARRACKS],
        [13, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 1, level: 15, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 4, y: 4, cls: 7, level: 15, lead: 94, force: 96, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 4, y: 6, cls: 7, level: 15, lead: 88, force: 97, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 15, lead: 70, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '수송대', x: 2, y: 5, cls: 18, level: 14, lead: 68, force: 40, intel: 78, items: BEAN_ITEMS },
        { slot: 15, officer: 180, name: '적총대장', x: 13, y: 5, cls: 7, level: 16, lead: 86, force: 86, intel: 62, mode: 3 },
        { slot: 16, officer: 181, name: '초기병1', x: 7, y: 4, cls: 0, level: 12, lead: 66, force: 68, intel: 44 },
        { slot: 17, officer: 182, name: '초기병2', x: 7, y: 6, cls: 3, level: 12, lead: 62, force: 66, intel: 44 },
      ],
      turnSpawns: [
        {
          turn: 3,
          units: [
            { slot: 18, officer: 183, name: '1파기병1', x: 8, y: 1, cls: 6, level: 13, lead: 74, force: 76, intel: 44 },
            { slot: 19, officer: 184, name: '1파기병2', x: 9, y: 1, cls: 6, level: 13, lead: 74, force: 76, intel: 44 },
          ],
        },
        {
          turn: 7,
          units: [
            { slot: 20, officer: 185, name: '2파기병', x: 9, y: 10, cls: 6, level: 14, lead: 76, force: 78, intel: 46 },
            { slot: 21, officer: 186, name: '2파책사', x: 10, y: 10, cls: 15, level: 14, lead: 72, force: 45, intel: 84 },
          ],
        },
      ],
      intel: {
        duels: [],
        victoryOfficer: 180,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
        ambushes: [
          { kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 4, spawnCount: 2 },
          { kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 8, spawnCount: 2 },
        ],
      },
    },
    {
      id: 'underdog_outnumbered',
      desc: '열세 수적 방어전: Lv.12 아군 5명 vs Lv.13~15 적 10명',
      width: 14,
      height: 12,
      turnLimit: 28,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        [2, 5, TERRAIN_FORTRESS],
        [3, 4, TERRAIN_FOREST],
        [3, 6, TERRAIN_FOREST],
        [4, 5, TERRAIN_BARRACKS],
        [2, 3, TERRAIN_MOUNTAIN],
        [2, 7, TERRAIN_MOUNTAIN],
        [11, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 12, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '맹장1', x: 4, y: 5, cls: 6, level: 13, lead: 95, force: 97, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '무도가', x: 3, y: 4, cls: 14, level: 12, lead: 86, force: 92, intel: 55, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 12, lead: 70, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '수송대', x: 1, y: 5, cls: 18, level: 12, lead: 68, force: 40, intel: 78, items: BEAN_ITEMS },
        { slot: 15, officer: 190, name: '적총대장', x: 11, y: 5, cls: 7, level: 15, lead: 86, force: 86, intel: 64, mode: 3 },
        { slot: 16, officer: 191, name: '선봉1', x: 7, y: 4, cls: 1, level: 13, lead: 70, force: 72, intel: 46 },
        { slot: 17, officer: 192, name: '선봉2', x: 7, y: 6, cls: 1, level: 13, lead: 70, force: 72, intel: 46 },
        { slot: 18, officer: 193, name: '기병1', x: 8, y: 3, cls: 6, level: 13, lead: 72, force: 76, intel: 44 },
        { slot: 19, officer: 194, name: '기병2', x: 8, y: 7, cls: 6, level: 13, lead: 72, force: 76, intel: 44 },
        { slot: 20, officer: 195, name: '궁병1', x: 9, y: 4, cls: 3, level: 13, lead: 66, force: 68, intel: 45 },
        { slot: 21, officer: 196, name: '궁병2', x: 9, y: 6, cls: 3, level: 13, lead: 66, force: 68, intel: 45 },
        { slot: 22, officer: 197, name: '책사1', x: 10, y: 3, cls: 15, level: 13, lead: 70, force: 45, intel: 84, mode: 3 },
        { slot: 23, officer: 198, name: '수비1', x: 10, y: 5, cls: 1, level: 14, lead: 74, force: 76, intel: 48, mode: 3 },
        { slot: 24, officer: 199, name: '수비2', x: 10, y: 7, cls: 3, level: 13, lead: 68, force: 70, intel: 45, mode: 3 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 190,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'multi_gate_castle_siege',
      desc: '이중 성벽 마라톤 공성전 (업성·허창·낙양형, 20x12)',
      width: 20,
      height: 12,
      turnLimit: 30,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(20, 12, [
        [2, 5, TERRAIN_VILLAGE],
        // Outer wall at x=9 with narrow gate at y=5,6
        ...rect(9, 0, 9, 4, TERRAIN_WALL),
        ...rect(9, 7, 9, 11, TERRAIN_WALL),
        [9, 5, TERRAIN_BARRACKS],
        [9, 6, TERRAIN_BARRACKS],
        // Inner wall at x=15 with gate at y=5,6
        ...rect(15, 0, 15, 4, TERRAIN_WALL),
        ...rect(15, 7, 15, 11, TERRAIN_WALL),
        [15, 5, TERRAIN_BARRACKS],
        [15, 6, TERRAIN_BARRACKS],
        [18, 5, TERRAIN_FORTRESS],
        [17, 4, TERRAIN_BARRACKS],
        [17, 7, TERRAIN_BARRACKS],
        [5, 4, TERRAIN_FOREST],
        [5, 7, TERRAIN_FOREST],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 2, level: 26, lead: 92, force: 78, intel: 72, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '친위기병1', x: 4, y: 4, cls: 8, level: 27, lead: 95, force: 98, intel: 78, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '친위기병2', x: 4, y: 6, cls: 8, level: 27, lead: 88, force: 99, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '무도가', x: 5, y: 5, cls: 14, level: 26, lead: 88, force: 94, intel: 58, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 3, y: 6, cls: 15, level: 26, lead: 76, force: 48, intel: 92, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '군악대', x: 2, y: 6, cls: 12, level: 25, lead: 70, force: 42, intel: 84 },
        { slot: 6, officer: 7, name: '수송대', x: 1, y: 5, cls: 18, level: 25, lead: 72, force: 40, intel: 80, items: BEAN_ITEMS },
        // Outer gate defenders (HOLD/WAIT)
        { slot: 16, officer: 201, name: '외성창병1', x: 9, y: 5, cls: 2, level: 24, lead: 76, force: 78, intel: 48, mode: 3 },
        { slot: 17, officer: 202, name: '외성창병2', x: 9, y: 6, cls: 2, level: 24, lead: 76, force: 78, intel: 48, mode: 3 },
        { slot: 18, officer: 203, name: '외성연노', x: 11, y: 5, cls: 5, level: 24, lead: 72, force: 76, intel: 50, mode: 3 },
        // Inner gate defenders
        { slot: 19, officer: 204, name: '내성창병1', x: 15, y: 5, cls: 2, level: 26, lead: 80, force: 82, intel: 50, mode: 3 },
        { slot: 20, officer: 205, name: '내성창병2', x: 15, y: 6, cls: 2, level: 26, lead: 80, force: 82, intel: 50, mode: 3 },
        { slot: 21, officer: 206, name: '내성책사', x: 17, y: 4, cls: 15, level: 26, lead: 76, force: 46, intel: 88, mode: 3 },
        { slot: 22, officer: 207, name: '내성궁병', x: 17, y: 7, cls: 5, level: 25, lead: 74, force: 76, intel: 50, mode: 3 },
        { slot: 15, officer: 200, name: '대성주', x: 18, y: 5, cls: 8, level: 29, lead: 92, force: 90, intel: 78, mode: 3 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 200,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'bridge_dual_victory_trap',
      desc: '교량 협로 + 대기 본대 + 4턴 배후 증원 + 보물 + 조기탈출 함정',
      width: 18,
      height: 14,
      turnLimit: 28,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(18, 14, [
        // River cutting horizontally at y=7 with 2 bridges at x=7 and x=12
        ...rect(0, 7, 17, 7, TERRAIN_RIVER),
        [7, 7, TERRAIN_BRIDGE],
        [12, 7, TERRAIN_BRIDGE],
        [5, 4, TERRAIN_FOREST],
        [6, 4, TERRAIN_FOREST],
        [7, 5, TERRAIN_VILLAGE],
        [15, 2, TERRAIN_VILLAGE], // treasure
        [9, 12, TERRAIN_FORTRESS], // boss
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 7, y: 5, cls: 1, level: 16, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 6, y: 5, cls: 7, level: 17, lead: 95, force: 97, intel: 78, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 8, y: 5, cls: 7, level: 17, lead: 88, force: 98, intel: 40, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '무도가', x: 7, y: 4, cls: 14, level: 16, lead: 86, force: 92, intel: 55, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 6, y: 4, cls: 15, level: 16, lead: 72, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '군악대', x: 8, y: 4, cls: 12, level: 15, lead: 66, force: 40, intel: 80 },
        // North vanguard
        { slot: 16, officer: 211, name: '북부선봉1', x: 4, y: 2, cls: 6, level: 15, lead: 74, force: 78, intel: 46 },
        { slot: 17, officer: 212, name: '북부선봉2', x: 5, y: 1, cls: 4, level: 15, lead: 70, force: 74, intel: 48 },
        // South sleeping garrison across river
        { slot: 15, officer: 210, name: '강남총대장', x: 9, y: 12, cls: 7, level: 18, lead: 88, force: 88, intel: 68, mode: 3 },
        { slot: 18, officer: 213, name: '강남수비1', x: 7, y: 9, cls: 1, level: 16, lead: 74, force: 76, intel: 46, mode: 3 },
        { slot: 19, officer: 214, name: '강남수비2', x: 12, y: 9, cls: 1, level: 16, lead: 74, force: 76, intel: 46, mode: 3 },
        { slot: 20, officer: 215, name: '강남책사', x: 9, y: 10, cls: 15, level: 16, lead: 74, force: 46, intel: 86, mode: 3 },
      ],
      turnSpawns: [
        {
          turn: 4,
          units: [
            { slot: 21, officer: 216, name: '배후기병1', x: 2, y: 1, cls: 7, level: 16, lead: 80, force: 84, intel: 50 },
            { slot: 22, officer: 217, name: '배후기병2', x: 3, y: 0, cls: 7, level: 16, lead: 80, force: 84, intel: 50 },
            { slot: 23, officer: 218, name: '배후궁병', x: 1, y: 2, cls: 4, level: 15, lead: 72, force: 74, intel: 50 },
          ],
        },
      ],
      intel: {
        duels: [],
        victoryOfficer: 210,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [{ officer: 1, x1: 0, y1: 0, x2: 1, y2: 0, teamBonusExp: 20 }],
        preferredVictory: 'combat-team-exp',
        treasures: [{ officer: 0x400, x1: 15, y1: 2, x2: 15, y2: 2, itemIds: [0x3d] }],
        ambushes: [{ kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 5, spawnCount: 3 }],
      },
    },
    {
      id: 'high_level_boss_regen',
      desc: '고레벨 성채 보스 + 적 수송대 치유 연계 공성 (Lv.32+ 후반전)',
      width: 14,
      height: 11,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [5, 4, TERRAIN_FOREST],
        [5, 6, TERRAIN_FOREST],
        [11, 5, TERRAIN_FORTRESS],
        [10, 4, TERRAIN_BARRACKS],
        [10, 6, TERRAIN_BARRACKS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 2, level: 32, lead: 94, force: 80, intel: 74, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '대장군1', x: 4, y: 4, cls: 8, level: 33, lead: 96, force: 98, intel: 80, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '대장군2', x: 4, y: 6, cls: 8, level: 33, lead: 90, force: 99, intel: 45, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '무도가', x: 5, y: 5, cls: 14, level: 32, lead: 88, force: 95, intel: 60, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 3, y: 6, cls: 15, level: 32, lead: 78, force: 48, intel: 92, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '군악대', x: 2, y: 6, cls: 12, level: 30, lead: 72, force: 42, intel: 86 },
        { slot: 15, officer: 220, name: '최강보스', x: 11, y: 5, cls: 8, level: 36, lead: 96, force: 94, intel: 86, mode: 3 },
        { slot: 16, officer: 221, name: '적수송대', x: 12, y: 5, cls: 18, level: 32, lead: 76, force: 44, intel: 86, mode: 3 },
        { slot: 17, officer: 222, name: '친위창병1', x: 10, y: 4, cls: 2, level: 32, lead: 82, force: 84, intel: 54, mode: 3 },
        { slot: 18, officer: 223, name: '친위창병2', x: 10, y: 6, cls: 2, level: 32, lead: 82, force: 84, intel: 54, mode: 3 },
        { slot: 19, officer: 224, name: '친위연노', x: 11, y: 3, cls: 5, level: 31, lead: 76, force: 80, intel: 52, mode: 3 },
        { slot: 20, officer: 225, name: '친위책사', x: 11, y: 7, cls: 15, level: 31, lead: 76, force: 48, intel: 90, mode: 3 },
      ],
      intel: {
        duels: [],
        victoryOfficer: 220,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'multi_rout_sub_duel',
      desc: '연쇄 퇴각 부장 일기토(removesCount=3) — 익측 부대 소탕 후 일기토 검증',
      width: 14,
      height: 12,
      turnLimit: 24,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(14, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [6, 4, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [11, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 13, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '일기토기병', x: 4, y: 4, cls: 6, level: 14, lead: 95, force: 97, intel: 75, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '돌격기병', x: 4, y: 6, cls: 6, level: 13, lead: 88, force: 96, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 13, lead: 68, force: 44, intel: 88, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '군악대', x: 2, y: 6, cls: 12, level: 12, lead: 65, force: 40, intel: 80 },
        { slot: 15, officer: 230, name: '적총대장', x: 11, y: 5, cls: 7, level: 15, lead: 86, force: 86, intel: 60, mode: 2 },
        // Sub-general whose duel routs his 2 wing escorts too (removesCount=3) -> must sweep escorts first!
        { slot: 16, officer: 231, name: '익측부장', x: 7, y: 4, cls: 6, level: 13, lead: 80, force: 82, intel: 50, mode: 3 },
        { slot: 17, officer: 232, name: '익측호위1', x: 7, y: 2, cls: 0, level: 11, lead: 64, force: 66, intel: 44 },
        { slot: 18, officer: 233, name: '익측호위2', x: 8, y: 7, cls: 3, level: 11, lead: 62, force: 64, intel: 44 },
        { slot: 19, officer: 234, name: '성내보병', x: 10, y: 5, cls: 1, level: 12, lead: 68, force: 70, intel: 46, mode: 3 },
      ],
      intel: {
        duels: [
          {
            actorOfficer: 2,
            enemyOfficer: 231,
            givesItem: false,
            defeatsEnemy: true,
            endsBattle: false,
            removesCount: 3,
            routsOfficers: [232, 233],
          },
        ],
        victoryOfficer: 230,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'changsha_low_morale_duel',
      desc: '장사형: 저사기 시작 + 부장 설득(위연형) + 총대장 마무리 일기토(황충형) + 성채수비',
      width: 15,
      height: 12,
      turnLimit: 26,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(15, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [6, 4, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [10, 4, TERRAIN_BARRACKS],
        [10, 6, TERRAIN_BARRACKS],
        [12, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 2, y: 5, cls: 1, level: 18, lead: 92, force: 78, intel: 70, morale: 72, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '관우형', x: 4, y: 4, cls: 7, level: 20, lead: 96, force: 98, intel: 80, morale: 75, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '맹장', x: 4, y: 6, cls: 7, level: 19, lead: 88, force: 97, intel: 45, morale: 70, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 18, lead: 72, force: 46, intel: 90, morale: 75, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '군악대', x: 2, y: 6, cls: 12, level: 17, lead: 68, force: 42, intel: 82, morale: 85 },
        { slot: 15, officer: 240, name: '황충형대장', x: 12, y: 5, cls: 5, level: 21, lead: 92, force: 96, intel: 68, mode: 2 },
        { slot: 16, officer: 241, name: '위연형부장', x: 8, y: 4, cls: 1, level: 18, lead: 84, force: 92, intel: 55, mode: 3 },
        { slot: 17, officer: 242, name: '성문창병', x: 10, y: 4, cls: 2, level: 17, lead: 72, force: 74, intel: 46, mode: 3 },
        { slot: 18, officer: 243, name: '성문궁병', x: 10, y: 6, cls: 4, level: 17, lead: 68, force: 72, intel: 46, mode: 3 },
        { slot: 19, officer: 244, name: '선봉도사', x: 7, y: 6, cls: 15, level: 17, lead: 70, force: 44, intel: 84 },
      ],
      intel: {
        duels: [{ actorOfficer: 2, enemyOfficer: 240, givesItem: false, defeatsEnemy: true, endsBattle: true, removesCount: 1 }],
        adjEvents: [{ actorOfficer: 1, enemyOfficer: 241, kind: 'defect', endsBattle: false, removesCount: 1 }],
        victoryOfficer: 240,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [],
        preferredVictory: 'combat-team-exp',
      },
    },
    {
      id: 'gongan_ambush_dual_exit',
      desc: '공안형: 복수승리(성채탈출 vs 적전멸) + 중앙숲 영역매복 + 4턴증원 + 보물',
      width: 16,
      height: 12,
      turnLimit: 28,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(16, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [1, 1, TERRAIN_FORTRESS], // dual exit trap
        [13, 1, TERRAIN_VILLAGE], // treasure
        ...rect(6, 4, 8, 7, TERRAIN_FOREST),
        [13, 8, TERRAIN_FORTRESS], // boss fort
      ]),
      units: [
        { slot: 0, officer: 1, name: '주군', x: 3, y: 5, cls: 1, level: 16, lead: 92, force: 78, intel: 70, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병1', x: 4, y: 4, cls: 7, level: 17, lead: 95, force: 97, intel: 76, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '기병2', x: 4, y: 6, cls: 7, level: 17, lead: 88, force: 98, intel: 42, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '궁병', x: 3, y: 4, cls: 4, level: 16, lead: 74, force: 76, intel: 72, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '주술사', x: 2, y: 6, cls: 15, level: 16, lead: 72, force: 45, intel: 88, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '군악대', x: 2, y: 4, cls: 12, level: 15, lead: 68, force: 42, intel: 82 },
        { slot: 15, officer: 250, name: '적총대장', x: 13, y: 8, cls: 7, level: 18, lead: 88, force: 86, intel: 76, mode: 2 },
        { slot: 16, officer: 251, name: '선봉창병', x: 7, y: 3, cls: 1, level: 14, lead: 68, force: 70, intel: 46 },
        { slot: 17, officer: 252, name: '선봉궁병', x: 7, y: 8, cls: 4, level: 14, lead: 64, force: 68, intel: 46 },
        { slot: 18, officer: 253, name: '성채호위', x: 12, y: 8, cls: 2, level: 16, lead: 76, force: 78, intel: 50, mode: 3 },
      ],
      turnSpawns: [
        {
          turn: 4,
          units: [
            { slot: 19, officer: 254, name: '강동증원1', x: 11, y: 2, cls: 6, level: 15, lead: 76, force: 80, intel: 50 },
            { slot: 20, officer: 255, name: '강동증원2', x: 12, y: 2, cls: 15, level: 15, lead: 72, force: 44, intel: 84 },
          ],
        },
      ],
      areaSpawns: [
        {
          x1: 6,
          y1: 4,
          x2: 8,
          y2: 7,
          units: [
            { slot: 21, officer: 256, name: '숲매복1', x: 9, y: 5, cls: 10, level: 15, lead: 74, force: 80, intel: 48 },
            { slot: 22, officer: 257, name: '숲매복2', x: 9, y: 6, cls: 10, level: 15, lead: 74, force: 80, intel: 48 },
          ],
        },
      ],
      intel: {
        duels: [],
        victoryOfficer: 250,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [{ officer: 1, x1: 1, y1: 1, x2: 1, y2: 1, teamBonusExp: 0 }],
        preferredVictory: 'combat-team-exp',
        treasures: [{ officer: 0x400, x1: 13, y1: 1, x2: 13, y2: 1, itemIds: [0x3c] }],
        ambushes: [
          { kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 5, spawnCount: 2 },
          { kind: 'area', officer: 0x400, x1: 6, y1: 4, x2: 8, y2: 7, turn: 0, spawnCount: 2 },
        ],
      },
    },
    {
      id: 'multi_front_pincer_9v15',
      desc: '9대15 양면 협공 스트레스: 6턴 중장 증원(책사·일기토) + 남쪽 대기군 + 저지력 기병 + 산지·숲',
      width: 22,
      height: 18,
      turnLimit: 30,
      weather: 0,
      leaderSlot: 0,
      terrain: makeGrid(22, 18, [
        ...rect(14, 2, 16, 7, TERRAIN_MOUNTAIN),
        [12, 4, TERRAIN_FOREST],
        [13, 4, TERRAIN_FOREST],
        [12, 5, TERRAIN_FOREST],
        [13, 5, TERRAIN_FOREST],
        [11, 6, TERRAIN_VILLAGE],
        [13, 6, TERRAIN_VILLAGE],
        [18, 2, TERRAIN_VILLAGE], // treasure
        [11, 15, TERRAIN_FORTRESS], // southern boss fort
        [10, 14, TERRAIN_BARRACKS],
        [12, 14, TERRAIN_BARRACKS],
      ]),
      units: [
        // 9-unit player army (mixed classes, including low-intel high-move cavalry!)
        { slot: 0, officer: 1, name: '주군', x: 11, y: 6, cls: 1, level: 15, lead: 91, force: 76, intel: 68, items: BEAN_ITEMS },
        { slot: 1, officer: 2, name: '기병장1', x: 10, y: 5, cls: 6, level: 16, lead: 95, force: 98, intel: 78, items: BEAN_ITEMS },
        { slot: 2, officer: 3, name: '저지력기병', x: 10, y: 7, cls: 6, level: 16, lead: 86, force: 98, intel: 38, items: BEAN_ITEMS },
        { slot: 3, officer: 4, name: '산적장', x: 13, y: 5, cls: 10, level: 14, lead: 76, force: 84, intel: 48, items: BEAN_ITEMS },
        { slot: 4, officer: 5, name: '궁병장', x: 12, y: 5, cls: 4, level: 14, lead: 74, force: 76, intel: 76, items: BEAN_ITEMS },
        { slot: 5, officer: 6, name: '주술사1', x: 12, y: 6, cls: 15, level: 14, lead: 68, force: 44, intel: 86, items: BEAN_ITEMS },
        { slot: 6, officer: 7, name: '보병장', x: 11, y: 5, cls: 1, level: 14, lead: 80, force: 82, intel: 62, items: BEAN_ITEMS },
        { slot: 7, officer: 8, name: '군악대', x: 12, y: 7, cls: 12, level: 14, lead: 65, force: 40, intel: 80, items: BEAN_ITEMS },
        { slot: 8, officer: 9, name: '수송대', x: 13, y: 6, cls: 18, level: 14, lead: 68, force: 42, intel: 78, items: BEAN_ITEMS },
        // Initial northern mobile vanguard (4 units)
        { slot: 16, officer: 271, name: '북선봉1', x: 7, y: 3, cls: 1, level: 14, lead: 72, force: 74, intel: 48 },
        { slot: 17, officer: 272, name: '북선봉2', x: 8, y: 2, cls: 6, level: 14, lead: 74, force: 78, intel: 46 },
        { slot: 18, officer: 273, name: '북궁병', x: 6, y: 4, cls: 4, level: 13, lead: 66, force: 70, intel: 48 },
        { slot: 19, officer: 274, name: '북무도가', x: 9, y: 2, cls: 14, level: 14, lead: 76, force: 82, intel: 54 },
        // Sleeping southern garrison (6 units, MODE_WAIT = 3 — must NOT be woken before Turn 6 wave is cleared!)
        { slot: 15, officer: 270, name: '남부총대장', x: 11, y: 15, cls: 7, level: 17, lead: 86, force: 88, intel: 62, mode: 3 },
        { slot: 20, officer: 275, name: '남부기병1', x: 10, y: 13, cls: 6, level: 15, lead: 76, force: 80, intel: 46, mode: 3 },
        { slot: 21, officer: 276, name: '남부기병2', x: 12, y: 13, cls: 6, level: 15, lead: 76, force: 80, intel: 46, mode: 3 },
        { slot: 22, officer: 277, name: '남부보병1', x: 10, y: 14, cls: 1, level: 14, lead: 72, force: 74, intel: 45, mode: 3 },
        { slot: 23, officer: 278, name: '남부보병2', x: 12, y: 14, cls: 1, level: 14, lead: 72, force: 74, intel: 45, mode: 3 },
        { slot: 24, officer: 279, name: '남부궁병', x: 11, y: 13, cls: 4, level: 14, lead: 68, force: 72, intel: 48, mode: 3 },
      ],
      turnSpawns: [
        {
          // Fires at start of Turn 6 (0-based turn 5) — 5 strong enemies including high-intel sorcerer & duel rival!
          turn: 5,
          units: [
            { slot: 25, officer: 280, name: '원군맹장', x: 6, y: 2, cls: 7, level: 17, lead: 90, force: 92, intel: 68 },
            { slot: 26, officer: 281, name: '원군책사', x: 5, y: 1, cls: 15, level: 16, lead: 76, force: 48, intel: 88 },
            { slot: 27, officer: 282, name: '원군기병1', x: 5, y: 3, cls: 7, level: 15, lead: 80, force: 84, intel: 50 },
            { slot: 28, officer: 283, name: '원군기병2', x: 7, y: 1, cls: 7, level: 15, lead: 80, force: 84, intel: 50 },
            { slot: 29, officer: 284, name: '원군무도가', x: 8, y: 1, cls: 14, level: 15, lead: 78, force: 84, intel: 55 },
          ],
        },
      ],
      intel: {
        duels: [{ actorOfficer: 2, enemyOfficer: 280, givesItem: false, defeatsEnemy: true, endsBattle: false, removesCount: 1 }],
        victoryOfficer: 270,
        defeatOfficer: 1,
        combatVictoryBonusExp: 50,
        hasCombatVictory: true,
        exits: [{ officer: 1, x1: 1, y1: 0, x2: 2, y2: 0, teamBonusExp: 20 }],
        preferredVictory: 'combat-team-exp',
        treasures: [{ officer: 0x400, x1: 18, y1: 2, x2: 18, y2: 2, itemIds: [0x3d] }],
        ambushes: [{ kind: 'turn', officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 6, spawnCount: 5 }],
      },
    },
  ];

  const NO_ITEMS = () => undefined;

  function toBattleState(units, officers, names, officerIds, sc, turn, weather) {
    const ours = [];
    const enemies = [];
    const bySlot = new Map();
    for (let slot = 0; slot < UNIT_SLOTS; slot++) {
      const u = units[slot];
      if (u.status !== Status.Field) continue;
      const o = officers[u.officer];
      const bu = {
        slot,
        officer: officerIds[u.officer],
        name: names[u.officer] ?? `#${slot}`,
        x: u.x,
        y: u.y,
        tx: u.tx,
        ty: u.ty,
        target: u.target,
        mode: u.mode,
        status: u.status,
        flags: u.flags,
        mp: u.mp,
        morale: u.morale,
        troops: o.hp,
        maxTroops: maxHp(o),
        cls: o.cls,
        level: o.level,
        exp: o.exp,
        lead: o.lead,
        force: o.force,
        intel: o.intel,
        items: [...o.items],
      };
      bySlot.set(slot, bu);
      if (slot < PLAYER_SLOTS) ours.push(bu);
      else enemies.push(bu);
    }
    return {
      map: 0,
      turn,
      turnLimit: sc.turnLimit,
      weather,
      width: sc.width,
      height: sc.height,
      leader: sc.leaderSlot,
      ours,
      enemies,
      bySlot,
      learnTable: LEARN,
    };
  }

  function simulateCampaignBattle(sc, seed) {
    const rng = new Rng(seed);
    const units = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
    const officers = [];
    const names = [];
    const officerIds = [];
    const initTotal = new Map();
    const playerSlots = [];

    const addUnit = (su) => {
      const idx = officers.length;
      const o = {
        lead: su.lead,
        force: su.force,
        intel: su.intel,
        hp: 0,
        cls: su.cls,
        level: su.level,
        exp: su.exp ?? 0,
        items: su.items ? [...su.items] : new Array(8).fill(0xff),
      };
      o.hp = maxHp(o);
      officers.push(o);
      names.push(su.name);
      officerIds.push(su.officer);

      const u = units[su.slot];
      u.officer = idx;
      // Find free cell if spawn cell occupied
      let sx = su.x;
      let sy = su.y;
      const isOccupied = (x, y) =>
        units.some((ou, s2) => s2 !== su.slot && ou.status === Status.Field && ou.x === x && ou.y === y);
      if (isOccupied(sx, sy)) {
        outer: for (let r = 1; r <= 3; r++) {
          for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
              const nx = sx + dx;
              const ny = sy + dy;
              if (nx >= 0 && ny >= 0 && nx < sc.width && ny < sc.height && !isOccupied(nx, ny)) {
                sx = nx;
                sy = ny;
                break outer;
              }
            }
          }
        }
      }
      u.x = sx;
      u.y = sy;
      u.status = Status.Field;
      u.flags = UnitFlag.Visible;
      u.morale = su.morale ?? 100;
      u.mp = su.mp ?? (maxMp(o) & 0xff);
      u.mode = su.mode ?? (su.slot < PLAYER_SLOTS ? 7 : 1);
      if (su.slot < PLAYER_SLOTS) {
        playerSlots.push(su.slot);
        initTotal.set(su.slot, o.level * 100 + o.exp);
      }
    };

    for (const su of sc.units) addUnit(su);

    const field = {
      width: sc.width,
      height: sc.height,
      terrain: sc.terrain.slice(),
      unitAt: new Uint8Array(sc.width * sc.height).fill(NONE),
      units,
      officers,
    };
    rebuildUnitMap(field);

    const aiState = createAiState(field, rng, NO_ITEMS, LEARN, sc.weather);
    const state = Object.assign(aiState, { closeup: false, officerIds });

    const triggeredDuels = new Set();
    const triggeredAdj = new Set();
    const collectedTreasures = new Set();
    const firedTurnSpawns = new Set();
    const firedAreaSpawns = new Set();

    let won = false;
    let lost = false;
    let wonViaExit = false;
    let prematureEnds = 0;
    let duelsTriggered = 0;
    let bossDuelDone = false;
    let adjTriggered = 0;
    let treasuresGot = 0;
    let nonBossRemainingAtWin = 0;
    let leaderMinHp = 1;
    let vipDied = false;
    let turn = 0;
    let totalPlanMs = 0;
    let totalTurns = 0;

    const vipOff = sc.intel.defeatOfficer ?? null;
    const vipSlot =
      vipOff !== null
        ? playerSlots.find((ps) => officerIds[units[ps].officer] === vipOff) ?? sc.leaderSlot
        : sc.leaderSlot;
    const victoryOff = sc.intel.victoryOfficer;

    const getVictorySlot = () => {
      if (victoryOff === null) return NONE;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        if (units[i].status === Status.Field && officerIds[units[i].officer] === victoryOff) return i;
      }
      return 15;
    };

    const countOtherEnemies = (excludeSlot) => {
      let n = 0;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        if (i !== excludeSlot && units[i].status === Status.Field) n++;
      }
      return n;
    };

    const updateStatus = () => {
      const lu = units[sc.leaderSlot];
      if (lu.status !== Status.Field) {
        leaderMinHp = 0;
        lost = true;
      } else {
        const lo = officers[lu.officer];
        leaderMinHp = Math.min(leaderMinHp, Math.max(0, lo.hp / Math.max(1, maxHp(lo))));
      }
      if (vipSlot !== NONE && units[vipSlot].status !== Status.Field) {
        vipDied = true;
        lost = true;
      }
      if (sc.intel.hasCombatVictory) {
        const vs = getVictorySlot();
        const alive = units.slice(PLAYER_SLOTS).filter((u) => u.status === Status.Field);
        const bossDead = vs !== NONE && units[vs].status !== Status.Field;
        if (alive.length === 0 || bossDead) {
          if (!won) nonBossRemainingAtWin = alive.filter((u) => u.slot !== vs).length;
          won = true;
        }
      }
    };

    const checkEventsForPlayer = (actorSlot) => {
      const u = units[actorSlot];
      if (u.status !== Status.Field) return;
      const actorOff = officerIds[u.officer];

      // Duels
      const duels = sc.intel.duels ?? [];
      for (let di = 0; di < duels.length; di++) {
        if (triggeredDuels.has(di)) continue;
        const d = duels[di];
        if (d.actorOfficer !== 0x400 && d.actorOfficer !== actorOff) continue;
        for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
          const eu = units[es];
          if (eu.status !== Status.Field || officerIds[eu.officer] !== d.enemyOfficer) continue;
          if (Math.abs(u.x - eu.x) + Math.abs(u.y - eu.y) === 1) {
            triggeredDuels.add(di);
            duelsTriggered++;
            const other = countOtherEnemies(es);
            if (d.endsBattle) {
              bossDuelDone = true;
              if (other > 0) prematureEnds++;
            }
            const ao = officers[u.officer];
            gainExp(ao, actorOff, ao.exp + 100);
            if (d.defeatsEnemy || d.endsBattle) {
              unitLeaves(state, es);
              if (d.routsOfficers?.length) {
                let routedAlive = 0;
                for (let rs = PLAYER_SLOTS; rs < UNIT_SLOTS; rs++) {
                  const ru = units[rs];
                  if (ru.status === Status.Field && d.routsOfficers.includes(officerIds[ru.officer])) {
                    routedAlive++;
                    unitLeaves(state, rs);
                  }
                }
                if (routedAlive > 0) prematureEnds++;
              }
              if (d.endsBattle) {
                nonBossRemainingAtWin = other;
                won = true;
              }
            }
            updateStatus();
            break;
          }
        }
      }

      // Adjacency events (persuasion / defection / halve)
      const adjs = sc.intel.adjEvents ?? [];
      for (let ai = 0; ai < adjs.length; ai++) {
        if (triggeredAdj.has(ai)) continue;
        const ev = adjs[ai];
        if (ev.actorOfficer !== 0x400 && ev.actorOfficer !== actorOff) continue;
        for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
          const eu = units[es];
          if (eu.status !== Status.Field || officerIds[eu.officer] !== ev.enemyOfficer) continue;
          if (Math.abs(u.x - eu.x) + Math.abs(u.y - eu.y) === 1) {
            triggeredAdj.add(ai);
            adjTriggered++;
            const other = countOtherEnemies(es);
            if (ev.endsBattle && other > 0) prematureEnds++;
            if (ev.kind === 'defect' || ev.kind === 'remove') {
              unitLeaves(state, es);
              if (ev.endsBattle) {
                nonBossRemainingAtWin = other;
                won = true;
              }
            } else if (ev.kind === 'halve') {
              officers[eu.officer].hp = Math.max(1, Math.floor(officers[eu.officer].hp / 2));
            }
            updateStatus();
            break;
          }
        }
      }

      // Treasures
      const treasures = sc.intel.treasures ?? [];
      for (let ti = 0; ti < treasures.length; ti++) {
        if (collectedTreasures.has(ti)) continue;
        const tr = treasures[ti];
        if ((tr.officer === 0x400 || tr.officer === actorOff) && u.x >= tr.x1 && u.x <= tr.x2 && u.y >= tr.y1 && u.y <= tr.y2) {
          collectedTreasures.add(ti);
          treasuresGot++;
        }
      }

      // Area ambush spawns
      for (let ai = 0; ai < (sc.areaSpawns?.length ?? 0); ai++) {
        if (firedAreaSpawns.has(ai)) continue;
        const asp = sc.areaSpawns[ai];
        if (u.x >= asp.x1 && u.x <= asp.x2 && u.y >= asp.y1 && u.y <= asp.y2) {
          firedAreaSpawns.add(ai);
          for (const su of asp.units) addUnit(su);
          rebuildUnitMap(field);
        }
      }

      // Exit zones
      if (sc.intel.exits?.length && isInExitZone(sc.intel, actorOff, u.x, u.y)) {
        won = true;
        wonViaExit = true;
        nonBossRemainingAtWin = units.slice(PLAYER_SLOTS).filter((e) => e.status === Status.Field).length;
      }
    };

    const buildLiveIntel = () => {
      const aliveEnemyOffs = new Set(
        units.slice(PLAYER_SLOTS).filter((u) => u.status === Status.Field).map((u) => officerIds[u.officer]),
      );
      return {
        ...sc.intel,
        duels: (sc.intel.duels ?? []).filter((d, i) => !triggeredDuels.has(i) && aliveEnemyOffs.has(d.enemyOfficer)),
        adjEvents: (sc.intel.adjEvents ?? []).filter((ev, i) => !triggeredAdj.has(i) && aliveEnemyOffs.has(ev.enemyOfficer)),
        treasures: (sc.intel.treasures ?? []).filter((_, i) => !collectedTreasures.has(i)),
        ambushes: (sc.intel.ambushes ?? []).filter((am) => {
          if (am.kind === 'turn') return am.turn > turn + 1;
          if (am.kind === 'area') return firedAreaSpawns.size === 0;
          return true;
        }),
      };
    };

    const runRegen = (isPlayer) => {
      const lo = isPlayer ? 0 : PLAYER_SLOTS;
      const hi = isPlayer ? PLAYER_SLOTS : UNIT_SLOTS;
      for (let i = lo; i < hi; i++) {
        const u = units[i];
        const onField = u.status === Status.Field;
        const o = onField ? officers[u.officer] : { lead: 50, hp: 0, cls: 0, level: 1, exp: 0, force: 0, intel: 0, items: [] };
        const terr = onField ? state.terrain[u.y * state.width + u.x] : 0;
        const bandLvl = onField && o.cls === CLASS_BAND ? o.level : undefined;
        const r = regenerate(rng, o, u.morale, onField, terr, bandLvl);
        if (!onField) continue;
        o.hp = r.hp;
        if (r.morale !== null) setMorale(rng, u, o.lead, r.morale);
        if (r.bandMp > 0) {
          for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
            const nx = u.x + dx;
            const ny = u.y + dy;
            if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) continue;
            const adjSlot = state.unitAt[ny * state.width + nx];
            if (adjSlot !== NONE && adjSlot < PLAYER_SLOTS) {
              const adjU = units[adjSlot];
              const adjMax = maxMp(officers[adjU.officer]) & 0xff;
              adjU.mp = Math.min(adjMax, adjU.mp + r.bandMp);
            }
          }
        }
        tryCure(rng, u, o.lead);
      }
    };

    while (turn < sc.turnLimit && !won && !lost) {
      // Turn-based reinforcements
      for (let si = 0; si < (sc.turnSpawns?.length ?? 0); si++) {
        if (firedTurnSpawns.has(si)) continue;
        const sp = sc.turnSpawns[si];
        if (turn >= sp.turn) {
          firedTurnSpawns.add(si);
          for (const su of sp.units) addUnit(su);
          rebuildUnitMap(field);
        }
      }

      if (sc.weather !== 4) state.weather = nextWeather(rng, state.weather);
      for (const u of units) u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);

      runRegen(true);
      const bs = toBattleState(units, officers, names, officerIds, sc, turn, state.weather);
      const liveIntel = buildLiveIntel();
      const res = planTurn(bs, state.terrain, EVOLVED_STRATEGY, { budgetMs, maxDepth, stageIntel: liveIntel });
      totalPlanMs += res.elapsedMs;
      totalTurns++;
      if (verboseMode) {
        const allyStr = bs.ours.map((u) => `${u.name}(${u.x},${u.y} ${Math.round((u.troops / u.maxTroops) * 100)}%${u.flags & UnitFlag.Confused ? ' 혼란' : ''})`).join(' ');
        const foeStr = bs.enemies.map((e) => `${e.name}(${e.x},${e.y} ${Math.round((e.troops / e.maxTroops) * 100)}%)`).join(' ');
        console.log(`    T${turn + 1}/${sc.turnLimit} | ${res.reason}`);
        console.log(`      OUR: ${allyStr}`);
        console.log(`      FOE: ${foeStr}`);
        console.log(`      ACT: ${res.orders.map((o) => o.text).join(' | ')}${res.itemActions.length ? ' || ITEM: ' + res.itemActions.map((i) => i.text).join(', ') : ''}`);
      }

      for (const o of res.orders) {
        const u = units[o.slot];
        if (u.status !== Status.Field) continue;
        u.target = o.target;
        u.tx = o.tx;
        u.ty = o.ty;
        u.mode = o.mode;
      }
      for (const a of res.actions) {
        const u = units[a.slot];
        if (u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
        const r = castTactic(state, a.slot, a.tactic, a.target);
        for (const leftSlot of r.left) unitLeaves(state, leftSlot);
        updateStatus();
        if (!won && !lost) checkEventsForPlayer(a.slot);
        if (won || lost) break;
      }
      if (!won && !lost) {
        for (const ia of res.itemActions) {
          useHealingItem(state, ia.slot, ia.itemIdx, ia.target);
        }
      }
      if (!won && !lost) {
        for (const slot of actionOrder(state, true)) {
          const u = units[slot];
          if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
          const out = aiTakeTurn(state, u);
          if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
          if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
          updateStatus();
          if (!won && !lost) checkEventsForPlayer(slot);
          if (won || lost) break;
        }
      }
      if (!won && !lost) {
        runRegen(false);
        for (const slot of actionOrder(state, false)) {
          const u = units[slot];
          if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
          const out = aiTakeTurn(state, u);
          if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
          if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
          updateStatus();
          if (won || lost) break;
        }
      }
      turn++;
    }

    const timeout = !won && !lost;
    if (won) {
      const bonus = wonViaExit
        ? (sc.intel.exits?.[0]?.teamBonusExp ?? 0)
        : (sc.intel.combatVictoryBonusExp ?? 0);
      if (bonus > 0) {
        for (const ps of playerSlots) {
          if (units[ps].status !== Status.Field) continue;
          const o = officers[units[ps].officer];
          gainExp(o, officerIds[units[ps].officer], o.exp + bonus);
        }
      }
    }

    let totalExp = 0;
    let totalLv = 0;
    let survivors = 0;
    for (const ps of playerSlots) {
      const o = officers[units[ps].officer];
      if (units[ps].status === Status.Field) survivors++;
      const delta = o.level * 100 + o.exp - (initTotal.get(ps) ?? 0);
      totalExp += Math.max(0, delta);
      totalLv += Math.max(0, o.level - Math.floor((initTotal.get(ps) ?? 0) / 100));
    }

    return {
      won,
      timeout,
      lost,
      vipDied,
      wonViaExit,
      turns: turn,
      leaderMinHp,
      survivors,
      totalAllies: playerSlots.length,
      totalExp,
      totalLv,
      duelsTriggered,
      bossDuelDone,
      adjTriggered,
      treasuresGot,
      prematureEnds,
      nonBossRemainingAtWin,
      avgMs: Math.round(totalPlanMs / Math.max(1, totalTurns)),
    };
  }

  const activeArchetypes = onlySet ? ARCHETYPES.filter((a) => onlySet.has(a.id)) : ARCHETYPES;
  console.log(`=== CAMPAIGN ARCHETYPE BENCHMARK (${activeArchetypes.length} special battle types x ${seeds.length} seeds = ${activeArchetypes.length * seeds.length} battles | budget=${budgetMs}ms, depth=${maxDepth}) ===\n`);

  let gWin = 0, gTo = 0, gLost = 0, gVip = 0, gPrem = 0, gExp = 0, gLv = 0, gSurv = 0, gAll = 0, gLhp = 0, gMs = 0, gN = 0;

  for (const sc of activeArchetypes) {
    let w = 0, to = 0, l = 0, vip = 0, prem = 0, remNB = 0, duel = 0, bDuel = 0, adj = 0, tr = 0, exitW = 0;
    let exp = 0, lv = 0, surv = 0, lhp = 0, turns = 0, ms = 0;
    for (const seed of seeds) {
      const r = simulateCampaignBattle(sc, seed);
      if (traceMode) {
        console.log(
          `  [seed=${seed}] won=${r.won} lost=${r.lost} lhp=${Math.round(r.leaderMinHp * 100)}% surv=${r.survivors}/${r.totalAllies} t=${r.turns}/${sc.turnLimit} duel=${r.duelsTriggered} bDuel=${r.bossDuelDone} tr=${r.treasuresGot} remNB=${r.nonBossRemainingAtWin}`,
        );
      }
      if (r.won) w++;
      if (r.timeout) to++;
      if (r.lost) l++;
      if (r.vipDied) vip++;
      prem += r.prematureEnds;
      remNB += r.nonBossRemainingAtWin;
      duel += r.duelsTriggered;
      if (r.bossDuelDone) bDuel++;
      adj += r.adjTriggered;
      tr += r.treasuresGot;
      if (r.wonViaExit) exitW++;
      exp += r.totalExp;
      lv += r.totalLv;
      surv += r.survivors;
      lhp += r.leaderMinHp;
      turns += r.turns;
      ms += r.avgMs;

      gWin += r.won ? 1 : 0;
      gTo += r.timeout ? 1 : 0;
      gLost += r.lost ? 1 : 0;
      gVip += r.vipDied ? 1 : 0;
      gPrem += r.prematureEnds;
      gExp += r.totalExp;
      gLv += r.totalLv;
      gSurv += r.survivors;
      gAll += r.totalAllies;
      gLhp += r.leaderMinHp;
      gMs += r.avgMs;
      gN++;
    }
    const n = seeds.length;
    const totalAllies = sc.units.filter((u) => u.slot < PLAYER_SLOTS).length;
    const extras = [];
    if ((sc.intel.duels?.length ?? 0) > 0) extras.push(`duel=${(duel / n).toFixed(1)}/${sc.intel.duels.length}`);
    if (sc.intel.duels?.some((d) => d.endsBattle)) extras.push(`bossDuel=${bDuel}/${n}`);
    if ((sc.intel.adjEvents?.length ?? 0) > 0) extras.push(`adj=${(adj / n).toFixed(1)}/${sc.intel.adjEvents.length}`);
    if ((sc.intel.treasures?.length ?? 0) > 0) extras.push(`tr=${tr}/${n}`);
    if (sc.intel.exits?.length) extras.push(`exit=${exitW}/${n}`);
    if (sc.intel.hasCombatVictory) extras.push(`remNB=${(remNB / n).toFixed(1)}`);
    if (prem > 0) extras.push(`PREMATURE=${prem}`);
    if (vip > 0) extras.push(`VIP_DIED=${vip}`);
    console.log(
      `  ${sc.id.padEnd(24)} win=${String(Math.round((w / n) * 100)).padStart(3)}% to=${to} lost=${l} lhp=${String(Math.round((lhp / n) * 100)).padStart(3)}% surv=${(surv / n).toFixed(2)}/${totalAllies} exp=+${String(Math.round(exp / n)).padStart(4)} lv=+${(lv / n).toFixed(2)} t=${(turns / n).toFixed(1)}/${sc.turnLimit} | ${extras.join(' ')}`,
    );
  }

  console.log(`\n=== CAMPAIGN OVERALL (${gN} BATTLES) ===`);
  console.log(
    `Win: ${((gWin / gN) * 100).toFixed(1)}% (${gWin}/${gN}) | Timeouts: ${gTo} | Losses: ${gLost} | VIP Deaths: ${gVip} | Premature Ends: ${gPrem} | Avg Leader MinHP: ${Math.round((gLhp / gN) * 100)}% | Ally Survival: ${((gSurv / gAll) * 100).toFixed(1)}% | Avg EXP: +${Math.round(gExp / gN)} | Avg Lv: +${(gLv / gN).toFixed(2)} | Avg Turn: ${Math.round(gMs / gN)}ms`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
