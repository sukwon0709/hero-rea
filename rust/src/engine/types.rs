//! Tactical battle record layouts and exact MAIN.EXE engine constant tables.
//! Mirrors `web/src/engine/battle/types.ts` byte-for-byte.

pub const UNIT_SLOTS: usize = 45;
pub const PLAYER_SLOTS: usize = 15;
pub const NONE: u8 = 0xff;
pub const NONE_U16: u16 = 0xffff;

pub mod status {
    pub const EMPTY: u8 = 0;
    pub const RESERVE: u8 = 1;
    pub const FIELD: u8 = 2;
    pub const RETREATED: u8 = 4;
    pub const KILLED: u8 = 5;
}

pub mod unit_flag {
    pub const CONFUSED: u8 = 0x02;
    pub const SCRIPTED: u8 = 0x04;
    pub const FACING: u8 = 0x10;
    pub const VISIBLE: u8 = 0x20;
    pub const MOVED: u8 = 0x40;
    pub const ACTED: u8 = 0x80;
}

pub mod ai_mode {
    pub const MOVE_TO: u8 = 0;
    pub const ATTACK_NEAREST: u8 = 1;
    pub const HOLD: u8 = 2;
    pub const WAIT: u8 = 3;
    pub const MOVE_NO_ATTACK: u8 = 4;
    pub const CONFUSED: u8 = 5;
    pub const PARALYSED: u8 = 6;
    pub const PLAYER: u8 = 7;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unit {
    pub officer: u16,
    pub slot: u8,
    pub x: u8,
    pub y: u8,
    pub target: u8,
    pub tx: u8,
    pub ty: u8,
    pub order: u8,
    pub status: u8,
    pub flags: u8,
    pub mode: u8,
    pub morale: u8,
    pub mp: u8,
}

impl Unit {
    pub const fn empty(slot: u8) -> Self {
        Self {
            officer: NONE_U16,
            slot,
            x: 0,
            y: 0,
            target: NONE,
            tx: 0,
            ty: 0,
            order: NONE,
            status: status::EMPTY,
            flags: unit_flag::VISIBLE,
            mode: ai_mode::PLAYER,
            morale: 100,
            mp: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Officer {
    pub lead: u8,
    pub force: u8,
    pub intel: u8,
    pub hp: u16,
    pub cls: u8,
    pub level: u8,
    pub exp: u8,
    pub items: [u8; 8],
}

impl Officer {
    pub const fn empty() -> Self {
        Self {
            lead: 50,
            force: 50,
            intel: 50,
            hp: 500,
            cls: 0,
            level: 1,
            exp: 0,
            items: [NONE; 8],
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ItemInfo {
    pub value: u8,
    pub item_type: u8,
}

pub const TERRAIN_COUNT: usize = 20;
pub const TERRAIN_DEFENCE: [u8; TERRAIN_COUNT] = [
    0, 20, 30, 255, 0, 255, 0, 5, 5, 255, 255, 0, 255, 30, 10, 0, 0, 255, 255, 255,
];

pub const MOVE_COST: [[u8; TERRAIN_COUNT]; 4] = [
    [1, 1, 255, 255, 1, 255, 1, 1, 2, 255, 255, 1, 255, 2, 2, 2, 2, 255, 255, 255],
    [1, 255, 255, 255, 1, 255, 1, 1, 2, 255, 255, 2, 255, 3, 3, 3, 3, 255, 255, 255],
    [1, 2, 255, 255, 1, 255, 1, 1, 2, 255, 255, 2, 255, 2, 2, 2, 2, 255, 255, 255],
    [1, 1, 1, 255, 1, 255, 1, 1, 2, 255, 255, 1, 255, 2, 2, 2, 2, 255, 255, 255],
];

const TERRAIN_255_MOVE: [u8; 4] = [0xc0, 0xc2, 0xd9, 0xae];
const TERRAIN_255_DEFENCE: u8 = 0x20;

#[inline]
pub fn move_cost(move_type: usize, terrain: u8) -> u8 {
    let t = terrain as usize;
    if t < TERRAIN_COUNT {
        MOVE_COST[move_type][t]
    } else if terrain == 255 {
        TERRAIN_255_MOVE[move_type]
    } else {
        0xff
    }
}

#[inline]
pub fn terrain_defence(terrain: u8) -> u8 {
    let t = terrain as usize;
    if t < TERRAIN_COUNT {
        TERRAIN_DEFENCE[t]
    } else if terrain == 255 {
        TERRAIN_255_DEFENCE
    } else {
        0xff
    }
}

pub const TERRAIN_VILLAGE: u8 = 8;
pub const TERRAIN_FORTRESS: u8 = 13;
pub const TERRAIN_BARRACKS: u8 = 14;
pub const TERRAIN_FOREST: u8 = 1;
pub const TERRAIN_BRIDGE: u8 = 4;

pub const TACTIC_TERRAIN: [[u8; 4]; 3] = [
    [1, 7, 0, 6],
    [4, 0, 0xff, 0xff],
    [2, 11, 0xff, 0xff],
];

pub const CLASS_COUNT: usize = 19;
pub const CLASS_MOVE: [u8; CLASS_COUNT] = [4, 4, 5, 4, 4, 3, 6, 5, 6, 4, 4, 4, 4, 4, 5, 4, 5, 3, 3];
pub const CLASS_ATTACK_TYPE: [u8; CLASS_COUNT] = [
    0xff, 0xff, 0xff, 1, 1, 1, 2, 2, 2, 0, 0, 0, 0xff, 5, 0, 6, 2, 0xff, 0xff,
];
pub const CLASS_RANGE: [u8; CLASS_COUNT] = [
    0, 1, 1, 2, 3, 4, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 1, 0xff, 1,
];
pub const CLASS_MOVE_TYPE: [u8; CLASS_COUNT] = [
    0, 0, 0, 0, 0, 0, 1, 1, 1, 3, 3, 3, 2, 3, 3, 0, 3, 0, 2,
];
pub const CLASS_HP_BASE: [u16; CLASS_COUNT] = [
    5, 5, 5, 5, 5, 5, 5, 5, 5, 8, 8, 8, 3, 4, 6, 3, 7, 5, 3,
];
pub const CLASS_HP_GROWTH: [u16; CLASS_COUNT] = [
    5, 5, 5, 4, 4, 4, 6, 6, 6, 4, 4, 4, 4, 5, 5, 5, 6, 5, 4,
];
pub const CLASS_ATTACK: [u16; CLASS_COUNT] = [
    40, 60, 60, 30, 60, 80, 60, 70, 80, 50, 60, 70, 20, 80, 70, 20, 70, 20, 20,
];
pub const CLASS_DEFENCE: [u16; CLASS_COUNT] = [
    40, 60, 80, 40, 40, 50, 30, 50, 60, 40, 50, 60, 20, 30, 60, 20, 80, 20, 20,
];

pub const CLASS_BAND: u8 = 12;
pub const CLASS_SORCERER: u8 = 15;
pub const CLASS_SUPPLY: u8 = 18;

#[inline]
pub fn resists_tactics(cls: u8) -> bool {
    cls == 12 || cls == 18 || cls == 15
}

pub const TACTIC_COUNT: usize = 36;
pub const TACTIC_POWER: [u8; TACTIC_COUNT] = [
    0, 1, 2, 0, 1, 0, 1, 2, 0, 1, 0, 1, 2, 0, 1, 0, 2, 0, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 3, 3,
    3, 3, 3, 3,
];
pub const TACTIC_MP: [u8; TACTIC_COUNT] = [
    4, 8, 12, 16, 20, 6, 10, 14, 18, 22, 8, 12, 16, 20, 24, 8, 16, 24, 4, 8, 16, 4, 8, 12, 6, 10,
    14, 12, 20, 28, 16, 24, 32, 24, 32, 40,
];

pub const WEATHER_TYPE: [u8; 6] = [0, 0, 0, 1, 2, 2];
pub const RAIN: u8 = 2;

pub const DIRS: [(i32, i32); 4] = [(0, -1), (1, 0), (0, 1), (-1, 0)];

#[inline]
pub fn side_of(slot: u8) -> bool {
    (slot as usize) < PLAYER_SLOTS
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum DirectKind {
    Wait = 0,
    Attack = 1,
    Tactic = 2,
    Item = 3,
    Pass = 4,
    Auto = 5,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirectAction {
    pub slot: u8,
    pub dest_x: u8,
    pub dest_y: u8,
    pub kind: DirectKind,
    pub id: u8,
    pub target: u8,
}
