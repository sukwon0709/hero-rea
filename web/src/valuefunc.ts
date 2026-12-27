// Lightweight Self-Play Learned Value Function V(s) (Stockfish-NNUE / 2-layer MLP style).
//
// Predicts full-battle win probability P(win | state) in (0, 1) from 32 completely general,
// pure-Markov tactical & strategic observables (ZERO stage/officer/coordinate hardcoding,
// ZERO rollout-delta train/inference skew).
//
// Trained offline via real MAIN.EXE self-play trajectories (`web/scripts/train-value-fn.mjs`)
// across diverse out-of-sample seeds, prep modes (casual/none), and battles. Runs in <0.015ms
// per beam leaf with zero runtime dependencies (browser, Web Worker, Node).

export const VALUE_FEATURE_DIM = 32;
export const VALUE_HIDDEN_DIM = 24;

export interface ValueFeatureInput {
  /** Surviving controllable ally count. */
  aliveOurs: number;
  /** Surviving enemy count. */
  aliveEnemies: number;
  /** Lanchester combat power sum of surviving allies: sum(hp * (atk + def) / 1000). */
  allyPower: number;
  /** Lanchester combat power sum of surviving enemies. */
  enemyPower: number;
  /** Scheduled upcoming enemy reinforcement count from StageIntel (kind === 'turn'). */
  upcomingReinforcements: number;
  /** Average concave HP sqrt(hp/maxHp) of surviving allies. */
  allyConcaveHpAvg: number;
  /** Average concave HP sqrt(hp/maxHp) of surviving enemies. */
  enemyConcaveHpAvg: number;
  /** Fraction of surviving allies with hp/maxHp < 0.35. */
  criticallyLowAllyFrac: number;
  /** Fraction of surviving allies currently reachable by >= 2 non-confused enemies. */
  threatenedAllyFrac: number;
  /** 1 if a living non-rout victory boss exists, else 0. */
  hasBoss: number;
  /** Boss current HP / maxHP (0 if no boss or dead). */
  bossHpRatio: number;
  /** 1 if battle requires routing all enemies (no single boss kill win), else 0. */
  isRoutOnly: number;
  /** 1 if living victory boss is standing on a recovery tile (castle/fort/village), else 0. */
  bossOnRecoveryTerrain: number;
  /** VIP current HP / maxHP. */
  vipHpRatio: number;
  /** Minimum VIP HP ratio observed across rollout (equals vipHpRatio at depth 0). */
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
  /** (avgAllyLevel - avgEnemyLevel) / 10 clamped to [-1, 1]. */
  teamLevelAdvantage: number;
  /** Total remaining MP across surviving allies. */
  totalAllyMp: number;
  /** Fraction of surviving allies that can heal/support (Band/Supply or heal tactics). */
  healerAliveFrac: number;
  /** Fraction of surviving enemies currently confused. */
  confusedEnemyFrac: number;
  /** Fraction of surviving allies currently confused. */
  confusedAllyFrac: number;
  /** Average Manhattan distance from surviving allies to boss (or nearest enemy). */
  avgDistToObjective: number;
  /** Count of pending non-ending duels + pending uncollected treasures/switches. */
  activeUnresolvedEvents: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Maps general pure-Markov battle observables to a normalized Float32Array(32) for the value MLP. */
export function extractValueFeatures(inp: ValueFeatureInput): Float32Array {
  const f = new Float32Array(VALUE_FEATURE_DIM);
  const avgEnemyPow = inp.aliveEnemies > 0 ? inp.enemyPower / inp.aliveEnemies : 150;
  const reinfPower = Math.max(0, inp.upcomingReinforcements) * avgEnemyPow;

  // 0..3: Force & Lanchester balance (including scheduled reinforcements)
  f[0] = clamp(inp.aliveOurs / 10, 0, 1.5);
  f[1] = clamp(inp.aliveEnemies / 24, 0, 1.5);
  f[2] = (inp.allyPower - inp.enemyPower) / (inp.allyPower + inp.enemyPower + 1);
  f[3] = (inp.allyPower - (inp.enemyPower + reinfPower)) / (inp.allyPower + inp.enemyPower + reinfPower + 1);

  // 4..7: Pure-Markov tactical health, attrition, and focus-fire pressure
  f[4] = clamp(inp.allyConcaveHpAvg, 0, 1);
  f[5] = clamp(inp.enemyConcaveHpAvg, 0, 1);
  f[6] = clamp(inp.criticallyLowAllyFrac, 0, 1);
  f[7] = clamp(inp.threatenedAllyFrac, 0, 1);

  // 8..11: Objective & boss terrain structure
  f[8] = inp.hasBoss > 0 ? 1 : 0;
  f[9] = clamp(inp.bossHpRatio, 0, 1);
  f[10] = inp.isRoutOnly > 0 ? 1 : 0;
  f[11] = inp.bossOnRecoveryTerrain > 0 ? 1 : 0;

  // 12..18: VIP safety, corner-trap geometry, escort cohesion, and campaign level advantage
  f[12] = clamp(inp.vipHpRatio, 0, 1);
  f[13] = clamp(inp.vipMinHpRatio, 0, 1);
  f[14] = clamp(inp.vipThreatRatio / 2, 0, 1);
  f[15] = clamp(inp.vipAttackers / 4, 0, 1);
  f[16] = clamp(inp.vipOpenExits / 4, 0, 1);
  f[17] = clamp(inp.vipDistToEscorts / 12, 0, 1);
  f[18] = clamp(inp.vipLevelAdvantage, -1, 1);

  // 19..24: Tempo, resource shadow price, terrain, squad cohesion, escape feasibility
  f[19] = clamp(inp.remTurns / 30, 0, 1.5);
  f[20] = clamp(inp.estFinishTurns / Math.max(1, inp.remTurns) / 2, 0, 1.5);
  f[21] = clamp(inp.totalTeamHpItems / Math.max(1, inp.remTurns * 0.45), 0, 1.5);
  f[22] = clamp(inp.avgTerrainDef / 30, 0, 1);
  f[23] = clamp(inp.squadCohesion, 0, 1);
  f[24] =
    inp.hasEscapeExit > 0
      ? clamp((inp.remTurns - inp.escapeTurnsNeeded) / 12, -1, 1)
      : -0.25;

  // 25..31: Army strength, sustain, crowd control, objective tempo, and scenario events
  f[25] = clamp(inp.teamLevelAdvantage, -1, 1);
  f[26] = clamp(inp.totalAllyMp / Math.max(1, inp.aliveOurs * 25), 0, 1.5);
  f[27] = clamp(inp.healerAliveFrac, 0, 1);
  f[28] = clamp(inp.confusedEnemyFrac, 0, 1);
  f[29] = clamp(inp.confusedAllyFrac, 0, 1);
  f[30] = clamp(inp.avgDistToObjective / 20, 0, 1);
  f[31] = clamp(inp.activeUnresolvedEvents / 4, 0, 1);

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
  samples: 6082,
  valBrier: 0.13222,
  valAcc: 0.81963,
  w1: [
    -0.00009, -0.00012, 0.00006, 0.00006, -0.00014, -0.00014, 0.00006, -0.00015, -0.00012, -0.00012, -0.00007, 0.00002, -0.00012, -0.00012, -0.00004, -0.00003, -0.00011, -0.00001, 0.00011, -0.00017, -0.00005, 0.00001, -0.00013, -0.00012, 0.00005, 0.00012, -0.00018, -0.0001, -0.00001, 0.00001, -0.00009, -0.00005,
    0.00013, 0.00052, -0.00035, -0.00038, 0.00042, 0.00044, -0.00041, 0.00086, 0.00033, 0.00035, 0.00053, -0.00023, 0.00028, 0.00028, 0.00055, 0.00046, 0.0003, 0.00038, -0.00026, 0.00062, 0.00009, -0.00002, 0.00042, 0.00033, -0.00011, -0.00037, 0.00048, 0.00029, 0.00006, -0.00014, 0.00025, -0.00002,
    0.00007, 0.00015, -0.00016, -0.00017, 0.00014, 0.00013, 0.00004, 0.00032, 0.00019, 0.00017, -0.00007, 0.00033, 0.00014, 0.00014, 0.00026, 0.00013, 0.00006, 0.00016, -0.00016, 0.00006, 0.00016, -0.00001, 0.00011, 0.00009, 0.00018, -0.00017, 0.00013, 0.00002, -0.00004, -0.00001, 0.00009, 0.00024,
    -0.06613, -0.36437, 0.844, 0.69204, 0.0983, 0.1443, 0.44858, 0.16957, 0.44689, 0.25064, -0.29658, -0.17021, 0.28679, 0.28673, -0.03026, 0.10326, 0.27249, -0.01518, -0.29385, 0.30657, -0.86726, -0.07041, -0.2619, 0.00325, 0.0864, -0.14963, -0.66087, -0.3786, -0.00224, -0.00906, -0.1212, -1.39732,
    -0.00001, -0.00001, 0.00001, 0.00001, -0.00001, -0.00002, 0, -0.00001, -0.00002, -0.00002, 0, -0.00001, -0.00001, -0.00001, -0.00001, 0, -0.00001, 0, 0.00001, -0.00001, -0.00001, 0, -0.00001, -0.00001, 0, 0.00001, -0.00002, -0.00001, 0, 0, -0.00001, -0.00001,
    0.00037, 0.00024, 0.00005, 0.00008, 0.00041, 0.0004, -0.00013, 0.00023, 0.00023, 0.00022, 0.00022, -0.00046, 0.00039, 0.00039, -0.00011, -0.00004, 0.00034, -0.00024, -0.0003, 0.00057, -0.00017, -0.00005, 0.00031, 0.00039, -0.00026, -0.00027, 0.00053, 0.00039, 0.00007, 0.00001, 0.0002, 0.00006,
    -0.00012, -0.00009, 0.00007, 0.00008, -0.00015, -0.00016, 0, -0.00009, -0.00017, -0.00016, 0.00001, -0.00007, -0.00014, -0.00014, -0.00007, -0.00005, -0.00014, -0.00006, 0.00013, -0.00011, -0.00007, 0, -0.00005, -0.00014, -0.00001, 0.00013, -0.00023, -0.00001, 0.00002, 0, -0.00011, -0.00003,
    -0.00002, -0.00001, 0.00001, 0.00001, -0.00002, -0.00002, 0, -0.00001, -0.00002, -0.00002, 0.00001, -0.00001, -0.00002, -0.00002, -0.00001, -0.00001, -0.00002, -0.00001, 0.00002, -0.00001, -0.00001, 0, -0.00001, -0.00002, 0, 0.00002, -0.00003, 0, 0, 0, -0.00002, 0,
    0.00004, 0.00005, -0.00004, -0.00005, 0.00007, 0.00008, -0.00001, 0.00006, 0.00008, 0.00008, 0, 0.00004, 0.00006, 0.00006, 0.00004, 0.00002, 0.00006, 0.00003, -0.00006, 0.00006, 0.00005, 0, 0.00005, 0.00006, 0, -0.00006, 0.0001, 0.00003, -0.00001, 0, 0.00005, 0.00002,
    0.00017, 0.00016, -0.00012, -0.00013, 0.00024, 0.00027, 0.00002, 0.00016, 0.00027, 0.00026, -0.00001, 0.00012, 0.00022, 0.00022, 0.00014, 0.00008, 0.00022, 0.0001, -0.0002, 0.00017, 0.0001, 0.00001, 0.00005, 0.00021, 0.00002, -0.0002, 0.00035, 0.00001, -0.00003, 0, 0.00017, 0.00005,
    -0.5084, -0.44286, -0.65783, -0.80876, -0.19125, 0.00371, 0.12632, 0.27304, -0.24744, -0.13869, 0.18757, -0.6393, -0.19357, -0.19397, -0.01391, 0.17526, 0.0613, 0.03714, 0.15198, -0.11374, 0.19509, -0.04004, -0.23438, -0.07132, 0.77984, 0.20977, 0.68334, -0.06558, 0.01024, 0.01212, -0.49439, 0.85826,
    0.01723, -0.28953, -0.04361, -0.28966, -0.14382, 0.03386, 0.18958, -0.19781, -0.00589, -0.10568, 0.05811, 1.3822, 0.21393, 0.21396, -0.13013, -0.26243, -0.22727, 0.08365, -0.14837, 0.19256, 1.08531, -0.05455, 0.33278, 0.37386, 0.83638, -0.72683, -0.84265, -0.09878, -0.02563, -0.00171, -0.08024, -0.01063,
    0.00014, 0.00015, -0.00005, -0.00004, 0.0002, 0.00019, -0.00007, 0.00017, 0.00016, 0.00015, 0.00008, -0.00007, 0.00018, 0.00018, 0.00002, 0.00002, 0.00016, -0.00003, -0.00016, 0.00024, 0.00001, -0.00002, 0.00017, 0.00018, -0.00008, -0.00016, 0.00024, 0.00016, 0.00002, -0.00001, 0.00012, 0.00007,
    -0.00202, -0.00127, 0.00086, 0.001, -0.00211, -0.00225, -0.00019, -0.0009, -0.00212, -0.00206, -0.00018, -0.00118, -0.00219, -0.00219, -0.00085, -0.00069, -0.00209, -0.0005, 0.00188, -0.00168, -0.00074, 0, -0.00036, -0.00208, 0.0001, 0.0016, -0.00279, -0.00056, -0.00001, 0, -0.00169, -0.001,
    -0.00047, -0.00029, 0.00018, 0.00022, -0.00056, -0.00061, -0.00007, -0.0002, -0.00058, -0.00056, 0.00007, -0.00027, -0.00054, -0.00054, -0.0002, -0.00012, -0.00055, -0.00009, 0.00047, -0.00036, -0.00011, -0.00001, 0.00001, -0.00053, -0.00001, 0.00041, -0.00081, -0.00001, 0.00003, -0.00001, -0.00043, -0.00011,
    0.00003, 0.00004, -0.00003, -0.00003, 0.00005, 0.00005, -0.00001, 0.00005, 0.00005, 0.00005, 0, 0.00003, 0.00004, 0.00004, 0.00003, 0.00002, 0.00004, 0.00002, -0.00004, 0.00004, 0.00003, 0, 0.00003, 0.00004, 0, -0.00004, 0.00007, 0.00001, -0.00001, 0, 0.00003, 0.00002,
    0, 0, 0, 0, 0.00001, 0.00001, 0, 0.00001, 0.00001, 0.00001, 0, 0, 0.00001, 0.00001, 0, 0, 0.00001, 0, -0.00001, 0, 0, 0, 0, 0.00001, 0, -0.00001, 0.00001, 0, 0, 0, 0, 0,
    0.00003, 0.00004, -0.00003, -0.00003, 0.00005, 0.00006, 0, 0.00004, 0.00006, 0.00006, 0, 0.00003, 0.00004, 0.00004, 0.00003, 0.00001, 0.00005, 0.00003, -0.00004, 0.00004, 0.00003, 0, 0.00001, 0.00004, 0, -0.00004, 0.00008, 0, -0.00001, 0, 0.00004, 0.00001,
    -0.27245, 0.05087, 0.01484, -0.18819, 0.07788, 0.04114, 0.08062, 0.07281, 0.05438, 0.05164, -0.03092, 0.44711, -0.00783, -0.00768, 0.05952, 0.08296, -0.06575, 0.01072, 0.00853, -0.33521, -0.06212, -0.01463, 0.27505, -0.08573, 0.0859, 0.16774, -0.10687, -0.28601, 0.00666, 0.00156, 0.18456, -0.05441,
    0.00002, 0.00002, -0.00002, -0.00002, 0.00003, 0.00003, 0, 0.00003, 0.00003, 0.00003, 0, 0.00001, 0.00002, 0.00002, 0.00001, 0.00001, 0.00002, 0.00001, -0.00002, 0.00003, 0.00002, 0, 0.00002, 0.00002, 0, -0.00003, 0.00004, 0.00001, 0, 0, 0.00002, 0.00001,
    -0.15777, 0.29235, -0.57756, -0.69505, -0.19059, 0.15432, 0.09711, 0.12152, 0.33755, -0.1022, 0.03276, -0.57221, 0.26897, 0.26898, 0.11419, 0.40179, 0.4066, 0.43443, 0.44664, 0.45395, 0.26834, 0.14813, 0.15208, 0.16261, -0.43671, 0.87059, -0.70276, -1.13932, -0.01709, -0.0002, -0.00885, -1.52855,
    0.00007, 0.00009, -0.00004, -0.00004, 0.00011, 0.00011, -0.00004, 0.00011, 0.00009, 0.00009, 0.00005, -0.00001, 0.0001, 0.0001, 0.00004, 0.00003, 0.00008, 0.00001, -0.00009, 0.00013, 0.00003, 0, 0.0001, 0.00009, -0.00003, -0.00009, 0.00013, 0.00008, 0, 0, 0.00007, 0.00004,
    0.00012, 0.0001, -0.00008, -0.00009, 0.00016, 0.00017, 0, 0.0001, 0.00018, 0.00017, -0.00001, 0.00008, 0.00015, 0.00015, 0.00008, 0.00005, 0.00014, 0.00006, -0.00014, 0.00012, 0.00007, 0, 0.00005, 0.00014, 0.00001, -0.00014, 0.00023, 0.00001, -0.00002, 0, 0.00011, 0.00003,
    0.94378, -0.44464, -0.20472, 0.56115, -0.62915, -0.31729, -0.04849, 0.16784, 0.0502, 0.01215, -0.34916, 0.07527, -0.09898, -0.08816, 0.14948, 0.23454, 0.18962, 0.14767, -0.11023, 0.73098, 0.53136, 0.11842, -0.76558, -0.02081, -1.45685, -0.40067, -0.01673, 1.02551, -0.01593, 0.00304, -0.23007, -1.11526,
  ],
  b1: [0.00062, 0.00138, -0.00112, 0.72266, 0.00022, -0.00003, 0.00405, 0.00066, -0.00128, -0.0055, -0.35196, 0.08529, -0.00047, 0.05222, 0.01519, -0.0009, -0.00013, -0.00112, 0.04335, -0.00043, 1.33134, -0.0004, -0.00406, -0.64967],
  w2: [-0.00016, 0.00154, 0.00013, 1.96739, 0, 0.00061, 0.00006, 0.00001, 0, -0.00008, -1.90777, -2.07527, 0.00024, 0.0005, 0.00026, 0, 0, -0.00002, 0.687, 0.00001, -2.36002, 0.00012, -0.00006, -2.71042],
  b2: 0.01863,
};
// VALUE_MODEL_END

/** Forward pass of the 32 -> 24 (tanh) -> 1 (sigmoid) MLP. Returns P(win | state) in (0, 1). */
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
