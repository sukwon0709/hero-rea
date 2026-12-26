// Lightweight Self-Play Learned Value Function V(s) (Stockfish-NNUE / 2-layer MLP style).
//
// Predicts full-battle win probability P(win | state) in (0, 1) from 24 completely general,
// normalized tactical & strategic observables (ZERO stage/officer/coordinate hardcoding).
//
// Trained offline via real MAIN.EXE self-play trajectories (`web/scripts/train-value-fn.mjs`)
// across diverse seeds, prep modes (casual/none), and battles. Runs in <0.01ms per beam leaf
// with zero runtime dependencies (browser, Web Worker, Node).

export const VALUE_FEATURE_DIM = 24;
export const VALUE_HIDDEN_DIM = 16;

export interface ValueFeatureInput {
  /** Surviving controllable ally count. */
  aliveOurs: number;
  /** Initial controllable ally count at start of search turn. */
  initOurs: number;
  /** Surviving enemy count. */
  aliveEnemies: number;
  /** Initial enemy count at start of search turn. */
  initEnemies: number;
  /** Lanchester combat power sum of surviving allies: sum(hp * (atk + def) / 1000). */
  allyPower: number;
  /** Lanchester combat power sum of surviving enemies. */
  enemyPower: number;
  /** Scheduled upcoming enemy reinforcement count from StageIntel (kind === 'turn'). */
  upcomingReinforcements: number;
  /** Average concave HP sqrt(hp/maxHp) of surviving allies. */
  allyConcaveHpAvg: number;
  /** Fraction of initial allies lost during rollout. */
  allyLossFrac: number;
  /** Fraction of initial enemies killed during rollout. */
  enemyKilledFrac: number;
  /** Fraction of initial enemy HP bars removed during rollout. */
  enemyHpRemovedFrac: number;
  /** 1 if a living non-rout victory boss exists, else 0. */
  hasBoss: number;
  /** Boss current HP / maxHP (0 if no boss or dead). */
  bossHpRatio: number;
  /** 1 if battle requires routing all enemies (no single boss kill win), else 0. */
  isRoutOnly: number;
  /** VIP current HP / maxHP. */
  vipHpRatio: number;
  /** Minimum VIP HP ratio observed across rollout. */
  vipMinHpRatio: number;
  /** Immediate worst-case incoming damage on VIP / VIP current HP. */
  vipThreatRatio: number;
  /** Number of enemies able to reach VIP cell right now. */
  vipAttackers: number;
  /** Open passable exits adjacent to VIP (0..4; catches corner trapping). */
  vipOpenExits: number;
  /** Average Manhattan distance from VIP to nearest 2 non-VIP allies. */
  vipDistToEscorts: number;
  /** (vipLevel - avgEnemyLevel) / 10 clamped to [-1, 1] (campaign survival value). */
  vipLevelAdvantage: number;
  /** Remaining battle turns. */
  remTurns: number;
  /** Estimated turns needed to finish objective (combat or escape). */
  estFinishTurns: number;
  /** Total remaining team HP healing items (beans/barley/rice). */
  totalTeamHpItems: number;
  /** Average terrain defense bonus (0..30) of surviving allies. */
  avgTerrainDef: number;
  /** Fraction of surviving allies within 3 tiles of >= 2 teammates (squad cohesion). */
  squadCohesion: number;
  /** 1 if escape exit is reachable, else 0. */
  hasEscapeExit: number;
  /** Turns needed for VIP to reach escape exit (999 if none). */
  escapeTurnsNeeded: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Maps general battle observables to a normalized Float32Array(24) for the value MLP. */
export function extractValueFeatures(inp: ValueFeatureInput): Float32Array {
  const f = new Float32Array(VALUE_FEATURE_DIM);
  const avgEnemyPow = inp.aliveEnemies > 0 ? inp.enemyPower / inp.aliveEnemies : 150;
  const reinfPower = Math.max(0, inp.upcomingReinforcements) * avgEnemyPow;

  // 0..3: Force & Lanchester balance (including scheduled reinforcements!)
  f[0] = clamp(inp.aliveOurs / 10, 0, 1.5);
  f[1] = clamp(inp.aliveEnemies / 24, 0, 1.5);
  f[2] = (inp.allyPower - inp.enemyPower) / (inp.allyPower + inp.enemyPower + 1);
  f[3] = (inp.allyPower - (inp.enemyPower + reinfPower)) / (inp.allyPower + inp.enemyPower + reinfPower + 1);

  // 4..7: Material health & attrition
  f[4] = clamp(inp.allyConcaveHpAvg, 0, 1);
  f[5] = clamp(inp.allyLossFrac, 0, 1);
  f[6] = clamp(inp.enemyKilledFrac, 0, 1);
  f[7] = clamp(inp.enemyHpRemovedFrac, 0, 1);

  // 8..10: Objective structure
  f[8] = inp.hasBoss > 0 ? 1 : 0;
  f[9] = clamp(inp.bossHpRatio, 0, 1);
  f[10] = inp.isRoutOnly > 0 ? 1 : 0;

  // 11..17: VIP safety, corner-trap geometry, escort cohesion, and campaign level advantage
  f[11] = clamp(inp.vipHpRatio, 0, 1);
  f[12] = clamp(inp.vipMinHpRatio, 0, 1);
  f[13] = clamp(inp.vipThreatRatio / 2, 0, 1);
  f[14] = clamp(inp.vipAttackers / 4, 0, 1);
  f[15] = clamp(inp.vipOpenExits / 4, 0, 1);
  f[16] = clamp(inp.vipDistToEscorts / 12, 0, 1);
  f[17] = clamp(inp.vipLevelAdvantage, -1, 1);

  // 18..23: Tempo, resource shadow price, terrain, squad cohesion, escape feasibility
  f[18] = clamp(inp.remTurns / 30, 0, 1.5);
  f[19] = clamp(inp.estFinishTurns / Math.max(1, inp.remTurns) / 2, 0, 1.5);
  f[20] = clamp(inp.totalTeamHpItems / Math.max(1, inp.remTurns * 0.45), 0, 1.5);
  f[21] = clamp(inp.avgTerrainDef / 30, 0, 1);
  f[22] = clamp(inp.squadCohesion, 0, 1);
  f[23] =
    inp.hasEscapeExit > 0
      ? clamp((inp.remTurns - inp.escapeTurnsNeeded) / 12, -1, 1)
      : -0.25;

  return f;
}

export interface ValueModelWeights {
  trained: boolean;
  /** Number of self-play battle states used to train these weights. */
  samples: number;
  /** Held-out validation Brier score (lower is better; 0.25 = random). */
  valBrier: number;
  /** Held-out validation accuracy (0..1). */
  valAcc: number;
  /** Input -> Hidden weight matrix, row-major [VALUE_HIDDEN_DIM * VALUE_FEATURE_DIM]. */
  w1: readonly number[];
  /** Hidden bias [VALUE_HIDDEN_DIM]. */
  b1: readonly number[];
  /** Hidden -> Output weights [VALUE_HIDDEN_DIM]. */
  w2: readonly number[];
  /** Output bias. */
  b2: number;
}

// VALUE_MODEL_START
export const VALUE_MODEL: ValueModelWeights = {
  trained: true,
  samples: 4327,
  valBrier: 0.13052,
  valAcc: 0.81655,
  w1: [
    0.40852, -0.22592, -0.16891, -0.02795, -0.0281, 0, 0, 0, -0.04677, -0.03587, -0.00949, -0.01442, -0.01518, -0.02118, 0.19919, 0.09021, -0.0095, -0.23271, 0.22121, 0.39566, -0.24551, 0.02879, 0.15372, 0.06351,
    -0.00006, -0.00006, 0.00007, 0.00007, -0.0001, 0, 0, 0, -0.00012, -0.00012, -0.00002, -0.00011, -0.00011, -0.00003, -0.00006, -0.0001, 0.00001, 0.00005, -0.00009, -0.00002, 0.00001, 0, -0.00009, -0.00011,
    0.15056, -0.03814, -0.08512, -0.04722, 0.03041, 0, 0, 0, 0.01916, 0.0318, -0.00138, 0.01925, 0.01927, 0.01025, 0.07749, 0.05933, -0.00335, -0.11381, 0.11345, 0.12024, -0.06155, 0.01601, 0.09395, 0.03929,
    -0.39088, -0.18534, 0.35494, 0.56614, -0.20268, 0, 0, 0, -0.30269, -0.21413, 0.36036, 0.11893, 0.11867, 0.10808, -0.0484, 0.14394, 0.20252, 0.74759, -0.24822, -0.29947, 0.06518, -0.01458, -0.05852, 0.14934,
    -0.11419, 0.01926, -0.63963, -0.87942, -0.05125, 0, 0, 0, -0.40541, -0.11659, 0.36428, -0.26493, -0.25987, 0.07997, 0.47954, -0.04294, -0.28935, 0.14656, 0.00772, 0.3739, -0.65312, -0.14086, -0.00266, 0.30841,
    0.33402, -0.15835, -0.1506, -0.04327, -0.00068, 0, 0, 0, -0.02076, 0.0052, -0.00948, -0.00418, -0.00483, -0.00929, 0.16197, 0.09971, -0.01655, -0.20706, 0.20832, 0.29228, -0.17849, 0.02762, 0.154, 0.07333,
    -0.35768, 0.1783, 0.15753, 0.03987, 0.00518, 0, 0, 0, 0.02507, 0.00718, 0.01022, 0.00903, 0.00421, 0.01255, -0.17408, -0.10173, 0.0167, 0.21636, -0.21479, -0.31965, 0.19752, -0.0284, -0.15771, -0.07267,
    -0.01688, 0.00012, 0.00752, 0.0051, -0.00905, 0, 0, 0, -0.00782, -0.00844, -0.00092, -0.00921, -0.00921, -0.00227, -0.00675, -0.01307, -0.00169, 0.0122, -0.01713, -0.00921, 0.00303, -0.00211, -0.01471, -0.0032,
    -0.13404, 0.02497, -0.66716, -0.94644, -0.02729, 0, 0, 0, -0.42324, -0.09553, 0.3766, -0.26635, -0.27071, 0.04969, 0.47457, -0.02599, -0.30976, 0.14661, -0.04653, 0.43413, -0.71239, -0.16764, 0.01373, 0.33141,
    -0.60778, 0.45238, 0.05852, -0.09364, 0.01007, 0, 0, 0, 0.32752, 0.18657, -0.15675, 0.04138, 0.03512, 0.54518, 0.43858, -0.25445, -0.0614, 0.55725, -0.40258, -0.55068, -0.04878, -0.19697, -0.1678, 0.44752,
    -0.94296, 0.48665, -0.31074, -0.56422, 0.103, 0, 0, 0, -0.02714, -0.01448, 0.57759, -0.17083, -0.17274, 0.32878, 0.22484, -0.14669, -0.11319, 0.25711, -0.77466, -0.03844, -0.20152, -0.14437, -0.06789, 0.03503,
    -0.71855, 0.28882, 0.21027, 0.04343, 0.09952, 0, 0, 0, 0.10997, 0.2271, -0.08121, -0.14383, -0.1582, -0.02643, -0.40559, -0.02326, -0.18872, 0.27564, -0.09746, -0.96769, 0.60088, -0.16012, -0.02169, 0.23102,
    0.59878, -0.30061, 0.18816, 0.31239, -0.04286, 0, 0, 0, 0.03813, 0.07841, -0.34785, 0.11369, 0.11345, -0.29535, -0.16262, 0.16449, -0.00023, -0.21769, 0.33629, 0.23525, 0.05117, 0.06197, 0.12324, 0.02516,
    0.26862, 0.19434, -0.37218, -0.67242, 0.27058, 0, 0, 0, 0.43502, 0.29004, -0.43708, -0.1901, -0.18668, -0.14405, -0.00745, -0.12291, -0.24429, -0.77509, 0.27653, 0.2812, -0.04415, -0.02342, 0.01948, -0.22348,
    0.24956, -0.06536, -0.13464, -0.07738, 0.03538, 0, 0, 0, 0.02217, 0.04004, -0.01564, 0.01647, 0.01696, 0.00486, 0.1213, 0.06546, -0.01408, -0.19207, 0.15972, 0.20337, -0.10735, 0.02783, 0.1332, 0.04226,
    -0.37404, 0.18572, 0.16203, 0.04165, 0.00785, 0, 0, 0, 0.0234, -0.00469, 0.01681, 0.00711, 0.01206, 0.01734, -0.17941, -0.0996, 0.02134, 0.22703, -0.23022, -0.33153, 0.20357, -0.03084, -0.16777, -0.07889,
  ],
  b1: [-0.53262, 0.00118, -0.23675, 0.53504, -0.38921, -0.56893, 0.58384, 0.17626, -0.40162, 0.93595, 1.96255, 0.51042, -1.40606, -0.35023, -0.48722, 0.63499],
  w2: [-0.7711, 0.00009, -0.27394, 1.28252, -1.59236, -0.62, 0.66668, 0.01169, -1.71186, 1.3338, 1.70325, 1.42897, -0.9464, -1.4171, -0.46051, 0.69606],
  b2: -0.31505,
};
// VALUE_MODEL_END

/** Forward pass of the 24 -> 16 (tanh) -> 1 (sigmoid) MLP. Returns P(win | state) in (0, 1). */
export function evaluateValueModel(features: Float32Array, model: ValueModelWeights = VALUE_MODEL): number {
  if (!model.trained) return 0.5;
  const { w1, b1, w2, b2 } = model;
  let out = b2;
  for (let h = 0; h < VALUE_HIDDEN_DIM; h++) {
    let sum = b1[h];
    const row = h * VALUE_FEATURE_DIM;
    for (let i = 0; i < VALUE_FEATURE_DIM; i++) {
      sum += w1[row + i] * features[i];
    }
    out += w2[h] * Math.tanh(sum);
  }
  if (out > 20) return 1;
  if (out < -20) return 0;
  return 1 / (1 + Math.exp(-out));
}
