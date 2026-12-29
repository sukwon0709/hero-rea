//! Bit-exact port of `web/src/engine/battle/hex.ts` (grid geometry, range shapes, ZOC floodMove, walkPath).

use super::types::*;

pub const BFS_REACH: u8 = 2;
pub const BFS_EVALUATE: u8 = 4;
pub const BFS_FIND_FOE: u8 = 8;

/// Immutable map/rules tables shared across all simulation clones (zero-copy!).
#[derive(Clone, Debug)]
pub struct StaticData {
    pub width: usize,
    pub height: usize,
    pub terrain: Vec<u8>,
    pub learn: Vec<u8>,
    pub items: [ItemInfo; 256],
    pub officer_ids: Vec<u16>,
    pub controllable_mask: u16,
    pub closeup: bool,
}

impl StaticData {
    #[inline]
    pub fn terrain_at(&self, x: usize, y: usize) -> u8 {
        self.terrain[y * self.width + x]
    }

    #[inline]
    pub fn in_bounds(&self, x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && (x as usize) < self.width && (y as usize) < self.height
    }

    #[inline]
    pub fn is_controllable(&self, slot: u8) -> bool {
        (slot as usize) < PLAYER_SLOTS && ((self.controllable_mask >> slot) & 1) != 0
    }
}

/// Mutable battle state — small & fast to clone (~2 KB).
#[derive(Clone, Debug)]
pub struct SimState {
    pub units: [Unit; UNIT_SLOTS],
    pub officers: Vec<Officer>,
    pub unit_at: Vec<u8>,
    pub rng: super::rules::Rng,
    pub weather: u8,
    /// Dynamic MAP_CHIP terrain overrides (tile_idx, new_terrain); empty on 95%+ turns (0 heap allocs!).
    pub terrain_overrides: Vec<(u16, u8)>,
}

impl SimState {
    #[inline]
    pub fn terrain_idx(&self, st: &StaticData, idx: usize) -> u8 {
        if !self.terrain_overrides.is_empty() {
            for &(ti, tv) in &self.terrain_overrides {
                if ti as usize == idx {
                    return tv;
                }
            }
        }
        st.terrain[idx]
    }

    #[inline]
    pub fn terrain_at(&self, st: &StaticData, x: usize, y: usize) -> u8 {
        self.terrain_idx(st, y * st.width + x)
    }

    #[inline]
    pub fn set_terrain_override(&mut self, st: &StaticData, x: usize, y: usize, terr: u8) {
        if x >= st.width || y >= st.height {
            return;
        }
        let idx = (y * st.width + x) as u16;
        for entry in &mut self.terrain_overrides {
            if entry.0 == idx {
                entry.1 = terr;
                return;
            }
        }
        self.terrain_overrides.push((idx, terr));
    }

    #[inline]
    pub fn unit_at(&self, st: &StaticData, x: usize, y: usize) -> u8 {
        self.unit_at[y * st.width + x]
    }

    #[inline]
    pub fn officer_of(&self, slot: u8) -> &Officer {
        &self.officers[self.units[slot as usize].officer as usize]
    }

    #[inline]
    pub fn officer_of_mut(&mut self, slot: u8) -> &mut Officer {
        let oid = self.units[slot as usize].officer as usize;
        &mut self.officers[oid]
    }

    pub fn rebuild_unit_map(&mut self, st: &StaticData) {
        self.unit_at.fill(NONE);
        for u in &self.units {
            if u.status == status::FIELD {
                self.unit_at[u.y as usize * st.width + u.x as usize] = u.slot;
            }
        }
    }

    #[inline]
    pub fn enemy_adjacent(&self, st: &StaticData, player_side: bool, x: usize, y: usize) -> bool {
        let w = st.width;
        let h = st.height;
        let idx = y * w + x;
        if y > 0 {
            let s = self.unit_at[idx - w];
            if s != NONE && side_of(s) != player_side {
                return true;
            }
        }
        if x + 1 < w {
            let s = self.unit_at[idx + 1];
            if s != NONE && side_of(s) != player_side {
                return true;
            }
        }
        if y + 1 < h {
            let s = self.unit_at[idx + w];
            if s != NONE && side_of(s) != player_side {
                return true;
            }
        }
        if x > 0 {
            let s = self.unit_at[idx - 1];
            if s != NONE && side_of(s) != player_side {
                return true;
            }
        }
        false
    }

    #[inline]
    pub fn move_type_of(&self, u: &Unit) -> usize {
        CLASS_MOVE_TYPE[self.officers[u.officer as usize].cls as usize] as usize
    }
}

#[inline]
pub fn neighbour(st: &StaticData, x: usize, y: usize, dir: usize) -> Option<(usize, usize)> {
    let (dx, dy) = DIRS[dir];
    let nx = x as i32 + dx;
    let ny = y as i32 + dy;
    if st.in_bounds(nx, ny) {
        Some((nx as usize, ny as usize))
    } else {
        None
    }
}

/// Exact 1cb6:c018 range-shape visit order, zero heap allocation (max 25 offsets).
pub fn range_offsets_into(range_type: u8, include_self: bool, out: &mut [(i8, i8); 28]) -> usize {
    let keep_orth = (range_type & 0x80) != 0;
    let r_raw = (range_type & 0x7f) + if keep_orth { 1 } else { 0 };
    let r = r_raw.min(4);
    let mut n = 0usize;
    if include_self {
        out[n] = (0, 0);
        n += 1;
    }
    if r <= 1 || keep_orth {
        out[n] = (0, -1); n += 1;
        out[n] = (1, 0); n += 1;
        out[n] = (0, 1); n += 1;
        out[n] = (-1, 0); n += 1;
    }
    if r >= 1 {
        out[n] = (1, -1); n += 1;
        out[n] = (1, 1); n += 1;
        out[n] = (-1, 1); n += 1;
        out[n] = (-1, -1); n += 1;
    }
    if r == 2 {
        out[n] = (2, 0); n += 1;
        out[n] = (-2, 0); n += 1;
        out[n] = (0, 2); n += 1;
        out[n] = (0, -2); n += 1;
    }
    if r >= 3 {
        for i in 0..3i8 {
            out[n] = (i - 1, -2); n += 1;
            out[n] = (i - 1, 2); n += 1;
        }
        for i in 0..3i8 {
            out[n] = (2, i - 1); n += 1;
            out[n] = (-2, i - 1); n += 1;
        }
    }
    if r == 4 {
        out[n] = (3, 0); n += 1;
        out[n] = (-3, 0); n += 1;
        out[n] = (0, 3); n += 1;
        out[n] = (0, -3); n += 1;
        out[n] = (2, -2); n += 1;
        out[n] = (2, 2); n += 1;
        out[n] = (-2, 2); n += 1;
        out[n] = (-2, -2); n += 1;
    }
    n
}

/// Lists units in `range_type` around `(x, y)` into stack buffer `out` (returns count).
pub fn units_in_range_into(
    st: &StaticData,
    sim: &SimState,
    unit_slot: u8,
    range_type: u8,
    x: usize,
    y: usize,
    allies: bool,
    mut mark: Option<&mut [u8]>,
    out: &mut [u8; 28],
) -> usize {
    if range_type == NONE {
        return 0;
    }
    let side = side_of(unit_slot);
    let mut offs = [(0i8, 0i8); 28];
    let n_offs = range_offsets_into(range_type, allies, &mut offs);
    let w = st.width as i32;
    let h = st.height as i32;
    let mut cnt = 0usize;
    for i in 0..n_offs {
        let cx = x as i32 + offs[i].0 as i32;
        let cy = y as i32 + offs[i].1 as i32;
        if cx < 0 || cy < 0 || cx >= w || cy >= h {
            continue;
        }
        let idx = (cy as usize) * st.width + (cx as usize);
        if let Some(ref mut m) = mark {
            m[idx] = unit_slot;
        }
        let s = sim.unit_at[idx];
        if s != NONE && (side_of(s) == side) == allies {
            out[cnt] = s;
            cnt += 1;
        }
    }
    cnt
}

#[inline]
pub fn pick_target(list: &[u8], previous: u8) -> u8 {
    if list.is_empty() {
        return NONE;
    }
    for &s in list {
        if s == previous {
            return previous;
        }
    }
    list[list.len() - 1]
}

/// Bit-exact port of `1cb6:c9bc` (`floodMove`), including its exact pass-by-pass quirks.
pub fn flood_move<F: FnMut(usize, usize)>(
    st: &StaticData,
    sim: &SimState,
    unit_slot: u8,
    start: (usize, usize),
    grid: &mut [u8],
    flags: u8,
    max_cost: u8,
    target: Option<(usize, usize)>,
    foe_map: Option<&[u8]>,
    mut on_eval_start: Option<&mut dyn FnMut()>,
    mut evaluate: F,
) -> u8 {
    let u = &sim.units[unit_slot as usize];
    let mt = sim.move_type_of(u);
    let side = side_of(unit_slot);
    let scripted = (u.flags & unit_flag::SCRIPTED) != 0;
    let (sx, sy) = start;
    let (tx, ty) = target.unwrap_or((NONE as usize, NONE as usize));
    if sx == tx && sy == ty {
        return NONE;
    }
    let w = st.width;
    let h = st.height;
    grid[..w * h].fill(NONE);
    grid[sy * w + sx] = 0;

    let check_zoc = (flags & 3) == 0 && !scripted;
    let find_foe = (flags & BFS_FIND_FOE) != 0 && foe_map.is_some();
    let check_reach = (flags & BFS_REACH) != 0;
    let do_eval = (flags & BFS_EVALUATE) != 0;

    if do_eval {
        if let Some(ref mut cb) = on_eval_start {
            cb();
        }
        if !scripted {
            evaluate(sx, sy);
        }
    }
    if move_cost(mt, sim.terrain_idx(st, sy * w + sx)) == 0xff {
        return NONE;
    }

    const EMPTY: u16 = 0xffff;
    const MAX_STACK_CELLS: usize = 2048;
    let total_cells = w * h;

    if total_cells <= MAX_STACK_CELLS && max_cost > 0 {
        let mut head = [EMPTY; 256];
        let mut next_node = [EMPTY; MAX_STACK_CELLS];
        let mut cur_list = [0u16; 512];

        let start_idx = (sy * w + sx) as u16;
        head[0] = start_idx;
        next_node[start_idx as usize] = EMPTY;

        let mut d: u8 = 0;
        loop {
            if d >= max_cost {
                return NONE;
            }
            // Drain bucket[d] and sort in ascending idx order to preserve 100% bit-exact row-major (y, x) visit order!
            let mut cur_len = 0usize;
            let mut cur = head[d as usize];
            head[d as usize] = EMPTY;
            while cur != EMPTY {
                if cur_len < cur_list.len() {
                    cur_list[cur_len] = cur;
                    cur_len += 1;
                }
                cur = next_node[cur as usize];
            }
            if cur_len == 0 {
                return NONE;
            }
            if cur_len > 1 {
                // Fast insertion sort on tiny frontier (typically 4..32 cells)
                for i in 1..cur_len {
                    let key = cur_list[i];
                    let mut j = i;
                    while j > 0 && cur_list[j - 1] > key {
                        cur_list[j] = cur_list[j - 1];
                        j -= 1;
                    }
                    cur_list[j] = key;
                }
            }

            let mut changed = false;
            let mut next: u8 = 0xff;
            for ci in 0..cur_len {
                let idx = cur_list[ci] as usize;
                let y = idx / w;
                let x = idx - y * w;
                if check_zoc && (x != sx || y != sy) && sim.enemy_adjacent(st, side, x, y) {
                    continue;
                }
                for dir in 0..4usize {
                    let (nx, ny, ni) = match dir {
                        0 => {
                            if y == 0 { continue; }
                            (x, y - 1, idx - w)
                        }
                        1 => {
                            if x + 1 >= w { continue; }
                            (x + 1, y, idx + 1)
                        }
                        2 => {
                            if y + 1 >= h { continue; }
                            (x, y + 1, idx + w)
                        }
                        _ => {
                            if x == 0 { continue; }
                            (x - 1, y, idx - 1)
                        }
                    };
                    if grid[ni] != NONE {
                        continue;
                    }
                    let c = move_cost(mt, sim.terrain_idx(st, ni));
                    if c == 0xff || (c as u16) + (d as u16) > (max_cost as u16) {
                        continue;
                    }
                    let occ = sim.unit_at[ni];
                    if occ != NONE && side_of(occ) != side {
                        continue;
                    }
                    let nv = c + d;
                    grid[ni] = nv;
                    next_node[ni] = head[nv as usize];
                    head[nv as usize] = ni as u16;
                    changed = true;
                    if nv < next {
                        next = nv;
                    }
                    if find_foe {
                        let foe = foe_map.unwrap()[ni];
                        if foe != NONE && (sim.units[foe as usize].flags & unit_flag::VISIBLE) != 0 {
                            return foe;
                        }
                    }
                    if check_reach && nx == tx && ny == ty {
                        return 1;
                    }
                    if do_eval {
                        evaluate(nx, ny);
                    }
                }
            }
            d = next;
            if !changed {
                return NONE;
            }
        }
    }

    let mut d: u8 = 0;
    loop {
        if d >= max_cost {
            return NONE;
        }
        let mut changed = false;
        let mut next: u8 = 0xff;
        let du = d as usize;
        let min_y = sy.saturating_sub(du);
        let max_y = (sy + du).min(h - 1);
        let min_x = sx.saturating_sub(du);
        let max_x = (sx + du).min(w - 1);

        for y in min_y..=max_y {
            let row = y * w;
            for x in min_x..=max_x {
                let idx = row + x;
                let v = grid[idx];
                if v != d {
                    continue;
                }
                if check_zoc && (x != sx || y != sy) && sim.enemy_adjacent(st, side, x, y) {
                    continue;
                }
                for dir in 0..4usize {
                    let (nx, ny, ni) = match dir {
                        0 => {
                            if y == 0 { continue; }
                            (x, y - 1, idx - w)
                        }
                        1 => {
                            if x + 1 >= w { continue; }
                            (x + 1, y, idx + 1)
                        }
                        2 => {
                            if y + 1 >= h { continue; }
                            (x, y + 1, idx + w)
                        }
                        _ => {
                            if x == 0 { continue; }
                            (x - 1, y, idx - 1)
                        }
                    };
                    if grid[ni] != NONE {
                        continue;
                    }
                    let c = move_cost(mt, sim.terrain_idx(st, ni));
                    if c == 0xff || (c as u16) + (v as u16) > (max_cost as u16) {
                        continue;
                    }
                    let occ = sim.unit_at[ni];
                    if occ != NONE && side_of(occ) != side {
                        continue;
                    }
                    let nv = c + v;
                    grid[ni] = nv;
                    changed = true;
                    if nv < next {
                        next = nv;
                    }
                    if find_foe {
                        let foe = foe_map.unwrap()[ni];
                        if foe != NONE && (sim.units[foe as usize].flags & unit_flag::VISIBLE) != 0 {
                            return foe;
                        }
                    }
                    if check_reach && nx == tx && ny == ty {
                        return 1;
                    }
                    if do_eval {
                        evaluate(nx, ny);
                    }
                }
            }
        }
        d = next;
        if !changed {
            return NONE;
        }
    }
}

pub struct PathResult {
    pub has_route: bool,
    pub stop: (usize, usize),
    pub reached: bool,
}

/// Bit-exact port of `1cb6:c772` (`walkPath`).
pub fn walk_path(
    st: &StaticData,
    sim: &SimState,
    unit_slot: u8,
    grid: &[u8],
    from: (usize, usize),
    to: (usize, usize),
    budget: u8,
) -> PathResult {
    let u = &sim.units[unit_slot as usize];
    let mt = sim.move_type_of(u);
    let side = side_of(unit_slot);
    let scripted = (u.flags & unit_flag::SCRIPTED) != 0;
    let w = st.width;
    let (mut cx, mut cy) = from;
    let mut step_count = 0usize;
    let mut reached = cx == to.0 && cy == to.1;
    let mut left = budget as i32;

    while !reached {
        let mut best: u8 = NONE;
        let mut best_val = grid[cy * w + cx];
        let mut best_cost = 0i32;
        for dir in 0..4usize {
            let Some((nx, ny)) = neighbour(st, cx, cy, dir) else {
                continue;
            };
            let is_to = nx == to.0 && ny == to.1;
            if sim.enemy_adjacent(st, side, nx, ny) && !is_to && !scripted {
                continue;
            }
            let g = grid[ny * w + nx];
            if g >= best_val {
                continue;
            }
            let c = move_cost(mt, sim.terrain_at(st, nx, ny)) as i32;
            if c > left {
                continue;
            }
            best_val = g;
            best = dir as u8;
            best_cost = c;
        }
        if best == NONE {
            break;
        }
        cx = (cx as i32 + DIRS[best as usize].0) as usize;
        cy = (cy as i32 + DIRS[best as usize].1) as usize;
        left -= best_cost;
        step_count += 1;
        reached = cx == to.0 && cy == to.1;
    }
    PathResult {
        has_route: step_count > 0,
        stop: (cx, cy),
        reached,
    }
}
