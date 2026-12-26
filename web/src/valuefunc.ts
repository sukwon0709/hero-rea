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
  samples: 7563,
  valBrier: 0.0565,
  valAcc: 0.93119,
  w1: [
    0.01296, 0.00708, -0.00614, -0.00642, 0.01397, 0.01514, 0.00332, 0.00597, 0.01223, 0.01161, 0.00461, 0.00527, 0.01442, 0.01442, 0.00478, 0.00584, 0.01488, 0.00524, -0.01144, 0.01289, 0.00675, 0.0039, 0.00339, 0.01369, -0.00022, -0.00686, 0.01675, 0.00289, -0.00026, 0.00057, 0.0091, 0.00787,
    -0.3776, 0.31481, 0.14791, 0.04698, 0.0504, 0.0417, -0.11668, 0.11171, 0.09536, 0.07495, -0.02146, 0.25006, 0.08863, 0.08586, 0.14839, -0.09681, -0.10307, -0.02127, 0.20174, -0.34211, -0.2366, 0.57115, -0.02503, 0.00137, -0.18808, 0.53802, -0.05236, -0.37409, 0.00978, -0.07137, 0.28337, -0.23192,
    -0.34289, -0.33677, 0.47089, 0.58355, 0.04042, 0.11935, 0.06182, 0.18707, -0.19174, -0.13003, 0.26373, 0.17603, -0.07836, -0.079, 0.12521, -0.12779, -0.05806, 0.08794, 0.19971, -0.31568, -0.14033, 0.09721, -0.21855, 0.05566, 0.09025, 0.57752, -0.10205, -0.31081, 0.00942, -0.05517, -0.2671, -0.16859,
    -0.15472, 0.07242, 0.00882, -0.01577, -0.00584, 0.00071, -0.02214, 0.0484, -0.00232, -0.00029, 0.01094, 0.00263, -0.00636, -0.00635, 0.04954, -0.00719, -0.05422, -0.00233, 0.08844, -0.05874, -0.10123, 0.0712, -0.00265, -0.0272, -0.01538, 0.14429, -0.05423, -0.08025, 0.01276, -0.02513, 0.06338, -0.04473,
    0.34865, -0.22507, -0.07351, 0.00681, -0.01718, -0.00578, 0.06244, -0.09713, -0.03849, -0.01616, -0.01593, 0.02801, -0.03334, -0.03245, -0.12007, 0.05113, 0.07919, 0.00382, -0.17283, 0.08978, 0.36185, -0.22183, -0.01173, 0.04508, 0.07958, -0.38284, 0.12062, 0.25607, -0.01266, 0.05445, -0.2135, 0.16371,
    0.01661, 0.00706, -0.007, -0.00705, 0.01546, 0.01664, 0.00392, 0.00566, 0.01393, 0.0133, 0.00453, 0.00672, 0.01589, 0.01589, 0.00438, 0.00648, 0.01725, 0.00576, -0.01421, 0.01516, 0.00905, 0.00339, 0.00386, 0.01551, -0.00092, -0.00952, 0.01932, 0.00474, -0.00062, 0.00102, 0.00941, 0.00965,
    0.64598, 0.65129, -0.53944, -0.76351, -0.11195, -0.34188, -0.10058, 0.11473, 0.00874, -0.0888, -0.28071, -0.38586, 0.12074, 0.11871, -0.21388, 0.26732, 0.03568, -0.12228, -0.40178, 0.19811, 0.40399, -0.18454, 0.28943, -0.10901, -0.33565, -0.96578, 0.18927, 0.51231, -0.00572, 0.09198, 0.40886, -0.30758,
    0.01392, 0.00717, -0.00644, -0.00669, 0.01446, 0.01566, 0.00344, 0.00593, 0.01276, 0.01214, 0.00465, 0.00567, 0.01491, 0.01491, 0.00468, 0.00598, 0.01559, 0.00534, -0.01221, 0.01357, 0.00729, 0.00374, 0.00347, 0.01427, -0.0003, -0.00747, 0.01752, 0.00336, -0.00033, 0.00067, 0.0093, 0.00834,
    -0.21485, 0.11235, 0.02363, -0.01458, 0.00164, 0.00616, -0.03373, 0.06962, 0.01085, 0.0077, 0.01246, 0.00091, 0.00506, 0.00498, 0.07439, -0.01299, -0.0647, -0.0012, 0.11813, -0.07181, -0.16215, 0.11212, -0.0007, -0.0295, -0.03077, 0.21262, -0.06999, -0.12678, 0.01246, -0.03305, 0.10176, -0.07122,
    -0.52765, 0.14684, -0.20798, -0.25404, 0.03461, 0.15569, 0.06472, 0.30625, -0.03367, 0.00833, 0.19374, 0.08278, -0.13048, -0.13048, 0.35013, 0.28956, -0.09629, 0.08228, 0.21924, -0.21262, -0.15396, -0.04586, 0.01436, -0.02293, 0.07832, 0.42319, 0.12243, -0.29557, 0.02561, -0.02822, -0.14419, 0.24699,
    0.01154, 0.00676, -0.00567, -0.00591, 0.01295, 0.01402, 0.00317, 0.00599, 0.01123, 0.01063, 0.0045, 0.00466, 0.01339, 0.01339, 0.0049, 0.00569, 0.01359, 0.00514, -0.01024, 0.0117, 0.00606, 0.0041, 0.00324, 0.01259, -0.00004, -0.00617, 0.01536, 0.00212, -0.00011, 0.00038, 0.00852, 0.0072,
    -0.2995, 0.18374, 0.05442, -0.01053, 0.0125, 0.00782, -0.05278, 0.08923, 0.02867, 0.01348, 0.01467, -0.02036, 0.02207, 0.0244, 0.10418, -0.03644, -0.07281, -0.0019, 0.15355, -0.07836, -0.28674, 0.18229, 0.00644, -0.04162, -0.06208, 0.32073, -0.10632, -0.20762, 0.01211, -0.0464, 0.17479, -0.13029,
    0.00197, 0.001, -0.00131, -0.00149, 0.00118, 0.00123, 0.00196, -0.00115, 0.00299, 0.00251, -0.00199, 0.00434, 0.00124, 0.00124, -0.00084, -0.00074, 0.00137, 0.00045, -0.00274, 0.00143, 0.00234, 0.00007, 0.00399, 0.00125, -0.00295, -0.00465, 0.00089, 0.0071, 0.00068, 0.00158, 0.00285, 0.0025,
    -0.33084, -0.31878, 0.45471, 0.55977, 0.03018, 0.10176, 0.05551, 0.17686, -0.19087, -0.13301, 0.24939, 0.16137, -0.08099, -0.08083, 0.11742, -0.12415, -0.06268, 0.08164, 0.19408, -0.30958, -0.14259, 0.09543, -0.20747, 0.04907, 0.08466, 0.55463, -0.10392, -0.29837, 0.00987, -0.05388, -0.25614, -0.16635,
    -0.03369, -0.02397, 0.01252, 0.00666, -0.03662, -0.03673, -0.01038, -0.06104, -0.00638, -0.01181, -0.06101, 0.03018, -0.0343, -0.0343, -0.05214, -0.05413, -0.03686, -0.03725, 0.02052, -0.03513, -0.02046, -0.03439, 0.01352, -0.03634, -0.02335, 0.00568, -0.04565, 0.0666, 0.00469, 0.02224, -0.00898, -0.00297,
    -0.47752, 0.46077, -0.01098, -0.2286, 0.00834, -0.08369, -0.22263, -0.08064, 0.20825, 0.0903, -0.25031, -0.13546, 0.05821, 0.05742, 0.08121, -0.14106, -0.13094, -0.08519, 0.22351, -0.00987, -0.54679, 0.32648, 0.06565, -0.15782, -0.08984, 0.39568, -0.26733, -0.29415, 0.00794, -0.07379, 0.45592, -0.24644,
    -0.0195, -0.01017, -0.0005, -0.00397, -0.01902, -0.01862, -0.00133, -0.04253, -0.00098, -0.00404, -0.03562, 0.02729, -0.0189, -0.0189, -0.0314, -0.03485, -0.01751, -0.01657, 0.00842, -0.017, -0.00522, -0.01809, 0.02072, -0.0197, -0.01043, -0.00878, -0.03007, 0.05953, 0.00619, 0.01944, 0.00152, 0.01037,
    -0.14837, 0.06839, 0.0029, -0.0196, -0.00523, 0.00457, -0.01983, 0.05014, -0.00354, 0.0003, 0.01302, 0.00416, -0.0089, -0.00889, 0.0507, -0.00216, -0.05151, -0.00166, 0.08556, -0.05717, -0.09386, 0.06641, -0.00238, -0.02443, -0.01086, 0.13848, -0.04439, -0.07737, 0.0133, -0.02495, 0.05582, -0.03744,
    -0.5036, 0.49012, -0.03003, -0.27039, 0.01239, -0.08991, -0.25129, -0.11847, 0.23793, 0.10615, -0.3066, -0.14184, 0.05567, 0.05101, 0.07642, -0.15045, -0.15039, -0.10004, 0.23653, -0.00611, -0.56741, 0.32639, 0.07637, -0.16976, -0.07944, 0.38572, -0.29596, -0.29437, 0.00634, -0.07701, 0.48609, -0.23783,
    -0.21592, 0.11806, 0.0286, -0.01233, 0.00506, 0.0052, -0.0356, 0.06766, 0.01507, 0.00912, 0.01141, -0.00284, 0.00984, 0.00979, 0.07242, -0.01838, -0.06173, -0.00122, 0.11713, -0.06669, -0.16972, 0.11797, -0.00011, -0.03015, -0.03538, 0.21577, -0.07341, -0.12838, 0.01209, -0.0332, 0.11151, -0.07804,
    -0.31754, 0.12689, -0.06968, -0.08751, 0.01227, 0.06387, 0.00899, 0.215, 0.02946, 0.04495, 0.04941, 0.02787, -0.03691, -0.03699, 0.24762, 0.16258, -0.07897, 0.0303, 0.17609, -0.0886, -0.19442, 0.07586, 0.01358, -0.0085, 0.01997, 0.30772, 0.01969, -0.19697, 0.0174, -0.03089, 0.01818, 0.03631,
    0.10469, -0.04395, -0.00461, 0.01088, 0.00885, 0.00348, 0.01434, -0.02948, 0.00794, 0.00476, -0.00702, 0.00011, 0.01014, 0.01013, -0.0292, 0.00631, 0.04151, 0.00346, -0.06214, 0.04393, 0.06327, -0.0432, 0.00325, 0.02308, 0.00682, -0.09252, 0.04016, 0.04851, -0.01109, 0.01836, -0.03805, 0.03002,
    -0.02126, -0.00384, 0.00697, 0.00612, -0.01461, -0.0156, -0.00425, -0.00357, -0.01313, -0.01244, -0.00389, -0.00643, -0.01492, -0.01492, -0.00252, -0.00643, -0.01837, -0.00561, 0.01673, -0.01646, -0.01179, -0.00038, -0.00371, -0.01575, 0.00028, 0.01372, -0.02053, -0.00649, 0.00127, -0.00224, -0.0059, -0.01087,
    -0.4254, -0.14143, -0.64849, -0.58212, -0.05996, 0.11001, 0.0865, 0.22308, -0.21602, 0.01558, 0.22363, 0.02268, -0.4168, -0.41565, 0.13873, 0.47659, -0.08717, 0.06299, 0.18865, -0.19662, 0.26783, -0.52556, -0.00095, -0.14242, 0.11956, 0.07967, 0.25003, 0.02735, 0.01068, 0.07109, -0.53949, 0.63766,
  ],
  b1: [-0.24828, 0.45321, 0.82748, 0.4514, -0.48412, -0.38434, -1.14592, -0.27706, 0.43996, 1.06176, -0.20894, 0.44966, -0.00581, 0.84428, -0.03903, 0.2669, 0.00571, 0.46507, 0.26861, 0.39411, 0.63467, -0.43401, 0.35745, -0.41401],
  w2: [-0.00312, 1.08971, 1.16738, 0.20111, -0.70437, -0.00632, -1.94084, -0.00388, 0.32051, 0.94168, -0.00221, 0.55217, -0.00319, 1.11116, -0.06719, 1.20178, -0.0472, 0.19585, 1.28462, 0.32351, 0.54634, -0.1218, 0.01214, -1.64044],
  b2: 0.77068,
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
