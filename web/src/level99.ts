// Extreme 99-leveling (2099+) intelligence:
// - Exact tactic-book item decoding (0x22..0x2a: 낙석서/소용돌이서/초열서 등)
// - General officer growth urgency & last-hit yielding weights (prioritizing scarce-turn,
//   +4-only, under-leveled, and user-pinned heroes while surplus 유비/Lv.95+ yield kills)
// - Live 2099+ Campaign Coach summary (roster EXP tracker, branch guide, conversion & book tips)

import type { BattleState, BattleUnit } from './commander';
import { CLASS_ATTACK_TYPE, CLASS_COUNT } from './engine/battle/types';

export const CLASS_BAND_ID = 12;
export const CLASS_SUPPLY_ID = 18;
export const CLASS_SORCERER_ID = 15;

export interface TacticBookSpec {
  id: number;
  /** 0 = fire (초열서..), 1 = water (소용돌이서..), 2 = rock (낙석서..). */
  element: 0 | 1 | 2;
  /** 0..2 power tier (range = power | 0x80). */
  power: 0 | 1 | 2;
  rangeShape: number;
  defaultName: string;
}

const TACTIC_BOOK_NAMES: Record<number, string> = {
  0x22: '낙석서',
  0x23: '산사태서',
  0x24: '산붕서',
  0x25: '소용돌이서',
  0x26: '탁류서',
  0x27: '해일서',
  0x28: '초열서',
  0x29: '화룡서',
  0x2a: '맹화서',
};

/** Decodes battle offensive tactic books (docs/BATTLE.md 1cb6:ab86, 0x22..0x2a: kind 3, 100% hit, combatExp). */
export function tacticBookSpec(id: number): TacticBookSpec | null {
  if (id < 0x22 || id > 0x2a) return null;
  const element = (2 - Math.trunc((id - 0x22) / 3)) as 0 | 1 | 2;
  const power = ((id - 0x22) % 3) as 0 | 1 | 2;
  return {
    id,
    element,
    power,
    rangeShape: power | 0x80,
    defaultName: TACTIC_BOOK_NAMES[id] ?? `병법서#${id}`,
  };
}

/** True when a class has a native +8/+12 EXP tactic (heals, morale-drop, confusion) at or below level 99. */
export function classFarmTier(cls: number, learnTable?: Uint8Array): { expPerTurn: 4 | 8 | 12; label: string } {
  if (cls === CLASS_BAND_ID) return { expPerTurn: 12, label: '+12 군악' };
  if (cls === CLASS_SUPPLY_ID) return { expPerTurn: 12, label: '+12 수송' };
  if (learnTable && learnTable.length >= 36 * CLASS_COUNT) {
    for (let t = 15; t <= 35; t++) {
      if (learnTable[t * CLASS_COUNT + cls] <= 99) {
        return { expPerTurn: 8, label: '+8 책략' };
      }
    }
    return { expPerTurn: 4, label: '+4 대계열·반격' };
  }
  // Fallback when learnTable is absent: martial artist (13), beast (17), barbarian (16) lack +8 tactics
  if (cls === 13 || cls === 16 || cls === 17) return { expPerTurn: 4, label: '+4 대계열·반격' };
  return { expPerTurn: 8, label: '+8 책략' };
}

export interface OfficerUrgencyInput {
  slot: number;
  officer: number;
  cls: number;
  level: number;
  exp: number;
  intel: number;
}

export interface OfficerUrgencyContext {
  leaderSlot: number;
  squadAvgLevel: number;
  squadNeedsExpCount: number;
  learnTable?: Uint8Array;
  priorityOfficers?: ReadonlySet<number>;
}

export interface OfficerUrgencyResult {
  /** Multiplier applied to EXP/level gains in lookahead evaluation (0 when capped/guard, up to 2.3). */
  weight: number;
  /** Exact EXP points left to reach Lv.99 (100 per level). */
  remainingExp: number;
  tier: 4 | 8 | 12;
  tag: string;
  /** True when this officer has surplus EXP capacity and should yield +32/+48 last-hits to urgent teammates. */
  isYielding: boolean;
}

/**
 * Computes general 2099+ growth urgency for an officer (zero stage hardcoding).
 * Prioritizes:
 *  - User-pinned priority officers
 *  - +4-only classes (martial artists/barbarians/beasts) that need AoE/counter/last-hit EXP
 *  - Under-leveled officers catching up to the squad
 *  - Band/supply early milestones (Lv.20 / Lv.40 MP recharge jumps)
 * Yields kills from:
 *  - Lv.99 capped units or intel=94 Lv.98 MP-overflow-guarded units
 *  - Mandatory leader (유비) when already at or above squad average while teammates need EXP
 *  - Lv.95+ veterans nearing cap while teammates lag behind
 */
export function officerUrgency(u: OfficerUrgencyInput, ctx: OfficerUrgencyContext): OfficerUrgencyResult {
  const tierInfo = classFarmTier(u.cls, ctx.learnTable);
  const mpOverflowGuard = u.intel === 94 && u.level >= 98;
  const remainingExp = u.level >= 99 ? 0 : Math.max(0, (99 - u.level) * 100 - u.exp);
  if (u.level >= 99 || mpOverflowGuard) {
    return {
      weight: 0,
      remainingExp,
      tier: tierInfo.expPerTurn,
      tag: mpOverflowGuard ? 'MP오버플로우 보호(Lv.98)' : 'Lv.99 완료',
      isYielding: true,
    };
  }

  let weight = 1.0;
  let tag = tierInfo.label;
  let isYielding = false;
  const pinned = Boolean(ctx.priorityOfficers?.has(u.officer));

  if (pinned) {
    weight += 0.85;
    tag = '★ 최우선 육성';
  }
  if (tierInfo.expPerTurn === 4) {
    weight += 0.4;
    if (!pinned) tag = '+4 병과(막타·대계열 우선)';
  } else if (CLASS_ATTACK_TYPE[u.cls] === 0 && u.cls !== CLASS_BAND_ID && u.cls !== CLASS_SUPPLY_ID) {
    // Bandits / martial artists benefit strongly from counterattack EXP
    weight += 0.15;
  }

  const levelGap = ctx.squadAvgLevel - u.level;
  if (levelGap > 1) {
    weight += Math.min(0.45, levelGap * 0.08);
    if (!pinned && tierInfo.expPerTurn !== 4 && levelGap >= 3) tag = '저레벨 집중 육성';
  }

  // Band early milestones: Lv.20 and Lv.40 jump MP recharge rate across the entire squad!
  if (u.cls === CLASS_BAND_ID && u.level < 40) {
    weight += u.level < 20 ? 0.25 : 0.15;
    if (!pinned) tag = u.level < 20 ? '군악대 Lv.20 조기 달성' : '군악대 Lv.40 조기 달성';
  }
  // Class promotion thresholds (Lv.15 / Lv.30)
  if (u.level === 14 || u.level === 29) {
    weight += 0.15;
  }

  // Surplus-EXP yielding: leader (유비, deployed in nearly every battle + story level-ups)
  // and Lv.95+ veterans yield kills to teammates who have fewer remaining deployment turns.
  if (!pinned && ctx.squadNeedsExpCount >= 2) {
    if (u.slot === ctx.leaderSlot && u.level >= ctx.squadAvgLevel - 1) {
      weight -= 0.35;
      isYielding = true;
      tag = '유비(막타 양보·지원)';
    } else if (u.level >= 95 && ctx.squadAvgLevel < 90) {
      weight -= 0.3;
      isYielding = true;
      tag = 'Lv.95+ 막타 양보';
    }
  }

  const clamped = Math.max(0.45, Math.min(2.3, Math.round(weight * 100) / 100));
  return { weight: clamped, remainingExp, tier: tierInfo.expPerTurn, tag, isYielding };
}

export interface CampaignBranchTip {
  chapter: number;
  title: string;
  choice: string;
  reason: string;
}

/** Max-battle (48~51 stages) 2099+ campaign route guide by chapter. */
export const CAMPAIGN_2099_BRANCHES: readonly CampaignBranchTip[] = [
  {
    chapter: 1,
    title: '신도 vs 광천',
    choice: '신도(번궁) 또는 광천(곽적)',
    reason: '木之 22.99는 신도(번궁), 重阳 21.99는 광천(곽적) 루트. 둘 다 99 가능하며 신도가 초반 합계 EXP 유리.',
  },
  {
    chapter: 1,
    title: '거록 vs 청하',
    choice: '거록 (관순 합류)',
    reason: '거록에서 합류하는 관순은 후반까지 출전 가능 + 수계/격려 육성 효율 우수.',
  },
  {
    chapter: 1,
    title: '소패 전투 출진',
    choice: '출진 선택 (전투 +1 추가)',
    reason: '자웅일대검 대신 소패 전투를 치르면 초반 관우·주력 +800~900 EXP 확보.',
  },
  {
    chapter: 1,
    title: '태산 · 하구 · 팽성 순서',
    choice: '태산 먼저 → 하구2(관우·장료 대화 +50)',
    reason: '하구2는 우군(조조군)이 약해 경험치 뺏김이 적고 전원 +50 보너스 획득 가능.',
  },
  {
    chapter: 2,
    title: '여남 전투 vs 양양 피신',
    choice: '여남 전투 출진',
    reason: '보물고 고취구(군악대 전직 필수!) + 조운↔허저 일기토 + 전원 +50 EXP + 유벽 합류.',
  },
  {
    chapter: 2,
    title: '박망파 vs 신야1',
    choice: '박망파 선택 (40턴 풀파밍)',
    reason: '신야1은 30턴에 하후돈이 퇴각하지만 박망파는 40턴 끝까지 ~6,000 EXP 착즙 가능.',
  },
  {
    chapter: 2,
    title: '강릉 전투 (진교 7턴)',
    choice: '8~15턴까지 전원 책략 + 조운↔감녕 일기토',
    reason: '7턴 조기 격파(+50)보다 15턴까지 전원 책략 + 일기토(+100)가 팀 합계 EXP 훨씬 높음.',
  },
  {
    chapter: 3,
    title: '형남 3군 (계양 / 영릉 / 무릉)',
    choice: '계양 또는 영릉',
    reason: '무릉은 일기토와 +50 보너스 양립 불가. 계양/영릉에서 전원 +50 + 턴 풀소모 확보.',
  },
  {
    chapter: 3,
    title: '성도 전투 vs 마초 설득',
    choice: '성도 전투 출진',
    reason: '사마가 합류 + 유비 설득 전원 +50 EXP + ~4,500 EXP 파밍.',
  },
  {
    chapter: 4,
    title: '맥성 전투 (관우 생존)',
    choice: '관우 반드시 생존 클리어',
    reason: '관우·관평·주창 생존 + 완2 관우↔하후돈 일기토 및 복귀로 후반 99 인원 +3명 확보.',
  },
  {
    chapter: 4,
    title: '신야2 vs 남사',
    choice: '신야2 선택',
    reason: '10턴 제한 없이 안전하게 턴 풀파밍 + 전원 +50 EXP 보너스 획득.',
  },
  {
    chapter: 4,
    title: '별동대 파견 (진창 → 장안)',
    choice: '파견 → 진창 승리 → 장안 턴오버 패배',
    reason: '장안에서 조진만 남기고 막턴까지 파밍 후 턴오버 패배하면 허창 야전이 추가되어 총 전투 수 극대화!',
  },
];

export interface CoachUnitRow {
  slot: number;
  officer: number;
  name: string;
  cls: number;
  level: number;
  exp: number;
  remainingExp: number;
  tier: 4 | 8 | 12;
  urgencyWeight: number;
  tag: string;
  isPinned: boolean;
  isYielding: boolean;
  bookCount: number;
  hasWeapon: boolean;
}

export interface CampaignCoachReport {
  chapter: number;
  turn: number;
  turnLimit: number;
  remainingTurns: number;
  lv99Count: number;
  totalDeployed: number;
  bandCount: number;
  units: CoachUnitRow[];
  recommendedBossFinisher: CoachUnitRow | null;
  yieldNames: string[];
  estimatedDrainExp: number;
  actionTips: string[];
  branchTips: CampaignBranchTip[];
}

/** Builds the live 2099+ Extreme Leveling Coach report from the current BattleState. */
export function analyzeCampaignCoach(
  s: BattleState,
  priorityOfficers?: ReadonlySet<number>,
): CampaignCoachReport {
  const chapter = s.scriptContext?.chapter ?? 1;
  const remainingTurns = s.turnLimit > 0 ? Math.max(0, s.turnLimit - (s.turn + 1)) : 0;
  const needsList = s.ours.filter((u) => u.level < 99 && !(u.intel === 94 && u.level >= 98));
  const avgLevel = needsList.length
    ? needsList.reduce((acc, u) => acc + u.level, 0) / needsList.length
    : s.ours.length
      ? s.ours.reduce((acc, u) => acc + u.level, 0) / s.ours.length
      : 1;
  const bandCount = s.ours.filter((u) => u.cls === CLASS_BAND_ID).length;

  const units: CoachUnitRow[] = s.ours.map((u: BattleUnit) => {
    const urg = officerUrgency(
      { slot: u.slot, officer: u.officer, cls: u.cls, level: u.level, exp: u.exp, intel: u.intel },
      {
        leaderSlot: s.leader,
        squadAvgLevel: avgLevel,
        squadNeedsExpCount: needsList.length,
        learnTable: s.learnTable,
        priorityOfficers,
      },
    );
    const inv = u.items ?? [];
    let bookCount = 0;
    let hasWeapon = false;
    for (const id of inv) {
      if (id === 0xff) continue;
      if (tacticBookSpec(id)) bookCount++;
      if (s.itemTable?.[id]?.type === 0) hasWeapon = true;
    }
    return {
      slot: u.slot,
      officer: u.officer,
      name: u.name || `장수#${u.officer}`,
      cls: u.cls,
      level: u.level,
      exp: u.exp,
      remainingExp: urg.remainingExp,
      tier: urg.tier,
      urgencyWeight: urg.weight,
      tag: urg.tag,
      isPinned: Boolean(priorityOfficers?.has(u.officer)),
      isYielding: urg.isYielding,
      bookCount,
      hasWeapon,
    };
  });

  units.sort(
    (a, b) =>
      (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0) ||
      b.urgencyWeight - a.urgencyWeight ||
      b.remainingExp - a.remainingExp,
  );

  const lv99Count = units.filter((u) => u.level >= 99).length;
  const recommendedBossFinisher =
    units.find((u) => !u.isYielding && u.level < 99 && u.cls !== CLASS_BAND_ID && u.cls !== CLASS_SUPPLY_ID) ??
    units.find((u) => !u.isYielding && u.level < 99) ??
    null;
  const yieldNames = units.filter((u) => u.isYielding).map((u) => u.name);

  const avgTierExp = needsList.length
    ? units.filter((u) => u.level < 99).reduce((acc, u) => acc + u.tier, 0) / needsList.length
    : 0;
  const drainTurns = Math.max(0, remainingTurns - 3);
  const estimatedDrainExp = Math.round(needsList.length * drainTurns * avgTierExp);

  const actionTips: string[] = [];
  if (bandCount >= 2) {
    actionTips.push(`다중 군악대 ${bandCount}기 감지: 최대 ${bandCount * 4}명 동시 십자(+) MP 무한 충전 진형 자동 가동`);
  } else if (bandCount === 1 && needsList.length >= 6) {
    actionTips.push('군악대 1기 편성 중: 여남/공안 고취구로 군악대 2~3기 체제를 갖추면 턴당 팀 EXP가 2배 상승합니다.');
  }
  const totalBooks = units.reduce((acc, u) => acc + u.bookCount, 0);
  if (totalBooks > 0) {
    actionTips.push(`병법서 ${totalBooks}개 보유: 책략 불가·빈 턴에 비살상 자동 사용(+4~+16 EXP)`);
  } else if (chapter <= 2 && avgLevel < 28) {
    actionTips.push('초반 도구상에서 초열서·소용돌이서를 넉넉히 사두면 관우·주력의 빈 턴을 +4 EXP로 채웁니다.');
  }
  const lowTierUnits = units.filter((u) => u.tier === 4 && u.level < 99);
  if (lowTierUnits.length > 0) {
    actionTips.push(
      `+4 병과(${lowTierUnits.map((u) => u.name).join('·')}): 대계열 다중 타격·반격 유도 및 청낭서/고취구·검술지침서 변환 권장`,
    );
  }
  const armedEarly = units.filter((u) => u.hasWeapon && u.level < 40);
  if (armedEarly.length >= 2 && chapter <= 2) {
    actionTips.push(`초반 무기 장착(${armedEarly.slice(0, 3).map((u) => u.name).join('·')}): 무기를 빼두면 타격 횟수가 늘어 경험치를 더 뽑습니다.`);
  }
  const mpGuardUnits = units.filter((u) => u.level >= 97 && s.ours.find((o) => o.slot === u.slot)?.intel === 94);
  if (mpGuardUnits.length > 0) {
    actionTips.push(`지력 94 MP 오버플로우 주의(${mpGuardUnits.map((u) => u.name).join('·')}): Lv.98 자동 정지 보호 중`);
  }

  const branchTips = CAMPAIGN_2099_BRANCHES.filter((b) => b.chapter >= chapter && b.chapter <= chapter + 1);

  return {
    chapter,
    turn: s.turn + 1,
    turnLimit: s.turnLimit,
    remainingTurns,
    lv99Count,
    totalDeployed: units.length,
    bandCount,
    units,
    recommendedBossFinisher,
    yieldNames,
    estimatedDrainExp,
    actionTips,
    branchTips: branchTips.length ? branchTips : CAMPAIGN_2099_BRANCHES.slice(-3),
  };
}
