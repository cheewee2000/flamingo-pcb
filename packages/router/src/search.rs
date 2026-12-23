//! One join: rasterise the obstacles of a search box, then A* from the stray group's node
//! points to any legal landing point of the net's other groups.
//!
//! A search is a pure function of (world snapshot, job): no clocks, no shared state, integer
//! costs, and a heap whose entries are totally ordered. That is what makes the output the same
//! on any thread count.

use crate::geom::{dist, pt, pt_seg_dist, r3p, rotate};
use crate::model::Pt;
use crate::world::{Item, Kind, NetConn, World};
use std::cmp::Reverse;
use std::collections::BinaryHeap;

pub const STRAIGHT: u32 = 1000;
pub const DIAG: u32 = 1414;
pub const TURN: u32 = 400;
pub const VIA: u32 = 8000;
/// Hole-to-hole spacing kept between a new via's drill and every other drill (ruleset value).
pub const HOLE_TO_HOLE: f64 = 0.5;
/// How far inside a pour's edge a track or via must end to count as landed in it, beyond its radius.
pub const POUR_INSET: f64 = 0.1;
/// How far from a node point an entry/exit stub may run along an axis before turning onto the grid.
const STUB_REACH: f64 = 3.0;

const DX: [i32; 8] = [1, -1, 0, 0, 1, 1, -1, -1];
const DY: [i32; 8] = [0, 0, 1, -1, 1, -1, 1, -1];

#[derive(Clone, Debug)]
pub struct Params {
    pub net: u32,
    /// Half the track width of this join.
    pub hw: f64,
    pub via_r: f64,
    pub via_drill: f64,
    pub clr: f64,
    pub slack: f64,
    pub edge: f64,
    pub grid: f64,
    /// Board layer indices new copper may use, ascending.
    pub allowed: Vec<usize>,
    pub node_limit: u64,
}

pub struct JobSpec<'a> {
    pub conn: &'a NetConn,
    /// Node indices of the stray group to start from.
    pub sources: &'a [usize],
    /// Node indices the join may end on.
    pub targets: &'a [usize],
    /// World zone indices (other groups' pours) the join may end in.
    pub zones: &'a [usize],
    /// Search box in grid cells: x0, y0, x1, y1 inclusive.
    pub bx: [i32; 4],
}

#[derive(Clone, Debug, Default)]
pub struct Route {
    /// Polylines (board layer index, points, track width), already simplified and rounded.
    pub runs: Vec<(usize, Vec<Pt>, f64)>,
    pub vias: Vec<Pt>,
}

#[derive(Clone, Debug)]
pub enum Outcome {
    Path(Route),
    Fail {
        reason: &'static str,
        /// Closest the search got: point, board layer index, remaining distance in mm.
        near: Option<(Pt, usize, f64)>,
    },
}

/// Margin to rasterise at so that a track of exact margin `m` keeps it between grid points too:
/// a disc sliding one diagonal step past a corner dips by at most m - sqrt(m^2 - g^2/2).
fn infl(m: f64, slack: f64, g: f64) -> f64 {
    (m + slack).max((m * m + g * g / 2.0).sqrt())
}

fn cell_range(lo: f64, hi: f64, c0: i32, c1: i32, g: f64) -> (i32, i32) {
    (((lo / g).floor() as i32).max(c0), ((hi / g).ceil() as i32).min(c1))
}

struct Grid {
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    bw: usize,
    bh: usize,
    g: f64,
}

impl Grid {
    fn cell(&self, gx: i32, gy: i32) -> usize {
        (gy - self.y0) as usize * self.bw + (gx - self.x0) as usize
    }
    fn has(&self, gx: i32, gy: i32) -> bool {
        gx >= self.x0 && gx <= self.x1 && gy >= self.y0 && gy <= self.y1
    }
    fn pt(&self, gx: i32, gy: i32) -> Pt {
        pt(gx as f64 * self.g, gy as f64 * self.g)
    }
    /// Call f(cell index, point) for every cell within `m` of the box bb.
    fn each_in<F: FnMut(usize, Pt)>(&self, bb: [f64; 4], m: f64, mut f: F) {
        let (ax, bx) = cell_range(bb[0] - m, bb[2] + m, self.x0, self.x1, self.g);
        let (ay, by) = cell_range(bb[1] - m, bb[3] + m, self.y0, self.y1, self.g);
        for gy in ay..=by {
            for gx in ax..=bx {
                f(self.cell(gx, gy), self.pt(gx, gy));
            }
        }
    }
    /// Call f(cell index, point) for cells that may lie within `m` of the shape: row spans for a
    /// disc or a polyline (a long diagonal track has a huge bounding box and a thin footprint),
    /// the bounding box for a polygon. A cell may be visited more than once.
    fn each_near<F: FnMut(usize, Pt)>(&self, s: &crate::geom::Shape, m: f64, mut f: F) {
        if s.closed || s.pts.is_empty() {
            return self.each_in(s.bb, m, f);
        }
        let reach = s.r + m;
        let n = s.pts.len();
        for i in 0..n.max(2) - 1 {
            let (a, b) = (s.pts[i], s.pts[(i + 1).min(n - 1)]);
            let (ay, by) = cell_range(a.y.min(b.y) - reach, a.y.max(b.y) + reach, self.y0, self.y1, self.g);
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            for gy in ay..=by {
                let y = gy as f64 * self.g;
                // The part of the segment within reach of this row, widened by the reach in x.
                let (mut lo, mut hi) = (a.x.min(b.x), a.x.max(b.x));
                if dy.abs() > 1e-12 {
                    let (t0, t1) = ((y - reach - a.y) / dy, (y + reach - a.y) / dy);
                    let (t0, t1) = (t0.min(t1).max(0.0), t0.max(t1).min(1.0));
                    if t0 > t1 {
                        continue;
                    }
                    let (x0, x1) = (a.x + dx * t0, a.x + dx * t1);
                    lo = x0.min(x1);
                    hi = x0.max(x1);
                }
                let (ax, bx) = cell_range(lo - reach, hi + reach, self.x0, self.x1, self.g);
                for gx in ax..=bx {
                    f(self.cell(gx, gy), self.pt(gx, gy));
                }
            }
        }
    }
    /// Even-odd scanline fill: out[cell] = true for cells inside the edge set.
    fn scan_fill(&self, edges: &[(Pt, Pt)], out: &mut [bool]) {
        let mut xs: Vec<f64> = Vec::new();
        for gy in self.y0..=self.y1 {
            let y = gy as f64 * self.g;
            xs.clear();
            for &(a, b) in edges {
                if (a.y > y) != (b.y > y) {
                    xs.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
                }
            }
            xs.sort_by(|a, b| a.total_cmp(b));
            let row = (gy - self.y0) as usize * self.bw;
            for pair in xs.chunks_exact(2) {
                let lo = ((pair[0] / self.g).ceil() as i32).max(self.x0);
                let hi = ((pair[1] / self.g).floor() as i32).min(self.x1);
                for gx in lo..=hi {
                    out[row + (gx - self.x0) as usize] = true;
                }
            }
        }
    }
    /// Clear out[cell] for cells within `m` of any edge.
    fn erode(&self, edges: &[(Pt, Pt)], m: f64, out: &mut [bool]) {
        for &(a, b) in edges {
            let bb = [a.x.min(b.x), a.y.min(b.y), a.x.max(b.x), a.y.max(b.y)];
            self.each_in(bb, m, |c, p| {
                if out[c] && pt_seg_dist(p, a, b) < m {
                    out[c] = false;
                }
            });
        }
    }
}

fn poly_edges(poly: &[Pt]) -> Vec<(Pt, Pt)> {
    (0..poly.len()).map(|i| (poly[i], poly[(i + 1) % poly.len()])).collect()
}

#[derive(Clone, Copy)]
struct Stub {
    cost: u32,
    /// The node point, and where the stub turns onto the grid (may equal p).
    p: Pt,
    q: Pt,
    /// Half width of the stub: a landing on a pad narrower than the join necks down to the pad.
    hw: f64,
}

/// Exact checks for the short off-grid pieces that tie a node point to the grid.
struct StubCtx<'a> {
    w: &'a World,
    p: &'a Params,
    foreign: &'a [&'a Item],
    edges: &'a [(Pt, Pt)],
}

struct Local<'a> {
    own: &'a Item,
    near: Vec<&'a Item>,
    /// Edge clearance this stub must keep, or None when the node is far from the edge.
    edge_req: Option<f64>,
    kos: Vec<usize>,
}

impl<'a> StubCtx<'a> {
    fn local(&self, own: &'a Item, at: Pt, layer: usize) -> Local<'a> {
        let reach = STUB_REACH + self.p.grid + self.p.hw + self.p.clr + self.p.slack + 0.3;
        let bx = [at.x - reach, at.y - reach, at.x + reach, at.y + reach];
        let near: Vec<&Item> = self.foreign.iter().copied().filter(|f| f.layers & (1 << layer) != 0 && f.shape.near_box(0.0, bx)).collect();
        let mut edge_req = None;
        if !self.edges.is_empty() {
            let de = self.w.edge_dist(at);
            if de < reach + self.p.edge {
                // No closer to the edge than the copper already there, if that is closer than the rule.
                edge_req = Some(self.p.edge.min(de - own.minw / 2.0));
            }
        }
        let mut kos = Vec::new();
        for (i, k) in self.w.kos.iter().enumerate() {
            if !k.copper || k.layers & (1 << layer) == 0 {
                continue;
            }
            let inside = crate::geom::point_in_polygon(at, &k.poly);
            let d = poly_edges(&k.poly).iter().map(|&(a, b)| pt_seg_dist(at, a, b)).fold(f64::INFINITY, f64::min);
            if inside || d <= own.minw / 2.0 + 1e-6 {
                continue; // the copper is already in this keepout: not this stub's doing
            }
            if d < reach {
                kos.push(i);
            }
        }
        Local { own, near, edge_req, kos }
    }

    /// May a track piece a-b of this join's width exist? Against other nets' copper it must keep
    /// the clearance, or at least come no closer than the copper it grows out of already is.
    fn seg_ok(&self, l: &Local, a: Pt, b: Pt, hw: f64) -> bool {
        for f in &l.near {
            let need = self.p.clr.max(f.clr) + self.p.slack;
            let d = f.shape.dist_seg(a, b) - hw;
            if d >= need {
                continue;
            }
            if d < need.min(l.own.shape.dist_shape(&f.shape)) - 1e-6 {
                return false;
            }
        }
        if l.edge_req.is_some() || !l.kos.is_empty() {
            let len = dist(a, b);
            let n = ((len / (self.p.grid / 2.0)).ceil() as usize).max(1);
            for i in 0..=n {
                let t = i as f64 / n as f64;
                let s = pt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
                if let Some(req) = l.edge_req {
                    if !crate::geom::point_in_polygon(s, &self.w.outline) || self.w.edge_dist(s) - hw < req - 1e-6 {
                        return false;
                    }
                }
                for &ki in &l.kos {
                    let k = &self.w.kos[ki];
                    if crate::geom::point_in_polygon(s, &k.poly) {
                        return false;
                    }
                    for (c, e) in poly_edges(&k.poly) {
                        if pt_seg_dist(s, c, e) < hw {
                            return false;
                        }
                    }
                }
            }
        }
        true
    }

    /// Ways to tie node point `at` to free grid cells on `layer`: straight to a neighbouring
    /// cell, or out along one of the copper's axes (so a fine-pitch pin is left square) and then
    /// onto the nearest cell. `free(gx, gy)` says whether a cell is routable.
    fn stubs<F: Fn(i32, i32) -> bool>(&self, own: &'a Item, at: Pt, layer: usize, hw: f64, free: F) -> Vec<(i32, i32, Stub)> {
        let g = self.p.grid;
        let l = self.local(own, at, layer);
        let per_mm = STRAIGHT as f64 / g;
        let mut out: Vec<(i32, i32, Stub)> = Vec::new();
        let (cx, cy) = ((at.x / g).round() as i32, (at.y / g).round() as i32);
        for dy in -1..=1 {
            for dx in -1..=1 {
                let (gx, gy) = (cx + dx, cy + dy);
                if !free(gx, gy) {
                    continue;
                }
                let c = pt(gx as f64 * g, gy as f64 * g);
                if self.seg_ok(&l, at, c, hw) {
                    out.push((gx, gy, Stub { cost: (dist(at, c) * per_mm).round() as u32, p: at, q: at, hw }));
                }
            }
        }
        let mut dirs: Vec<Pt> = Vec::new();
        let mut angles: Vec<f64> = (0..8).map(|i| i as f64 * 45.0).collect();
        if own.kind == Kind::Pad {
            for i in 0..4 {
                angles.push(own.rot + 90.0 * i as f64);
            }
        }
        for a in angles {
            let d = rotate(pt(1.0, 0.0), a);
            if !dirs.iter().any(|e| (e.x - d.x).abs() < 1e-6 && (e.y - d.y).abs() < 1e-6) {
                dirs.push(d);
            }
        }
        let steps = (STUB_REACH / g).round() as i32;
        for d in dirs {
            let mut prev = at;
            for k in 1..=steps {
                let q = pt(at.x + d.x * g * k as f64, at.y + d.y * g * k as f64);
                if !self.seg_ok(&l, prev, q, hw) {
                    break;
                }
                prev = q;
                let (gx, gy) = ((q.x / g).round() as i32, (q.y / g).round() as i32);
                if !free(gx, gy) {
                    continue;
                }
                let c = pt(gx as f64 * g, gy as f64 * g);
                if self.seg_ok(&l, q, c, hw) {
                    // Keep walking: the first free cell can be a dead-end pocket between
                    // neighbours' fan-out, with the way out further along the axis.
                    out.push((gx, gy, Stub { cost: ((dist(at, q) + dist(q, c)) * per_mm).round() as u32, p: at, q, hw }));
                }
            }
        }
        out
    }
}

fn simplify(pts: &[Pt]) -> Vec<Pt> {
    let mut out: Vec<Pt> = Vec::new();
    for &p in pts {
        if let Some(&l) = out.last() {
            if dist(l, p) < 1e-9 {
                continue;
            }
        }
        while out.len() >= 2 {
            let (a, b) = (out[out.len() - 2], out[out.len() - 1]);
            let cross = (b.x - a.x) * (p.y - b.y) - (b.y - a.y) * (p.x - b.x);
            let dot = (b.x - a.x) * (p.x - b.x) + (b.y - a.y) * (p.y - b.y);
            if cross.abs() < 1e-9 && dot > 0.0 {
                out.pop();
            } else {
                break;
            }
        }
        out.push(p);
    }
    out
}

/// Run one join search. Returns the outcome and the number of nodes expanded.
pub fn search(w: &World, p: &Params, j: &JobSpec) -> (Outcome, u64) {
    let g = p.grid;
    let grid = Grid { x0: j.bx[0], y0: j.bx[1], x1: j.bx[2], y1: j.bx[3], bw: (j.bx[2] - j.bx[0] + 1) as usize, bh: (j.bx[3] - j.bx[1] + 1) as usize, g };
    let cells = grid.bw * grid.bh;
    let nl = p.allowed.len();
    if (cells as u64) * (nl as u64) * 9 >= (u32::MAX / 2) as u64 {
        return (Outcome::Fail { reason: "no-path", near: None }, 0);
    }
    let wbox = [grid.x0 as f64 * g, grid.y0 as f64 * g, grid.x1 as f64 * g, grid.y1 as f64 * g];
    let mut blocked = vec![false; nl * cells];
    let mut viab = vec![false; cells];
    let mut tmp = vec![false; cells];

    // Board edge.
    let outline_edges = poly_edges(&w.outline);
    if !outline_edges.is_empty() {
        grid.scan_fill(&outline_edges, &mut tmp);
        for c in 0..cells {
            if !tmp[c] {
                viab[c] = true;
                for li in 0..nl {
                    blocked[li * cells + c] = true;
                }
            }
        }
        let mt = infl(p.edge + p.hw, p.slack, g);
        let mv = p.edge + p.via_r + p.slack;
        for &(a, b) in &outline_edges {
            let bb = [a.x.min(b.x), a.y.min(b.y), a.x.max(b.x), a.y.max(b.y)];
            grid.each_in(bb, mt.max(mv), |c, q| {
                let d = pt_seg_dist(q, a, b);
                if d < mv {
                    viab[c] = true;
                }
                if d < mt {
                    for li in 0..nl {
                        blocked[li * cells + c] = true;
                    }
                }
            });
        }
    }

    // Keepouts. A via is copper on every layer, so a copper keepout on any layer stops it too.
    for k in &w.kos {
        if !k.copper && !k.via {
            continue;
        }
        let edges = poly_edges(&k.poly);
        tmp.iter_mut().for_each(|t| *t = false);
        grid.scan_fill(&edges, &mut tmp);
        let mt = infl(p.hw, p.slack, g);
        let mv = p.via_r + p.slack;
        for &(a, b) in &edges {
            let bb = [a.x.min(b.x), a.y.min(b.y), a.x.max(b.x), a.y.max(b.y)];
            grid.each_in(bb, mt.max(mv), |c, q| {
                let d = pt_seg_dist(q, a, b);
                if d < mv {
                    viab[c] = true;
                }
                if d < mt && k.copper {
                    for (li, &l) in p.allowed.iter().enumerate() {
                        if k.layers & (1 << l) != 0 {
                            blocked[li * cells + c] = true;
                        }
                    }
                }
            });
        }
        for c in 0..cells {
            if tmp[c] {
                viab[c] = true;
                if k.copper {
                    for (li, &l) in p.allowed.iter().enumerate() {
                        if k.layers & (1 << l) != 0 {
                            blocked[li * cells + c] = true;
                        }
                    }
                }
            }
        }
    }

    // Other nets' copper and holes: tracks on the layers they are on, vias against every layer.
    let reach = p.clr.max(1.0) + p.hw.max(p.via_r) + p.slack + g + STUB_REACH;
    let mut foreign: Vec<&Item> = Vec::new();
    for it in &w.items {
        if !it.shape.near_box(reach, wbox) {
            continue;
        }
        if it.net == p.net {
            // No via in a surface pad of the net's own (solder wicks down the hole).
            if it.kind == Kind::Pad && it.layers != w.all_layers {
                grid.each_in(it.shape.bb, p.via_r, |c, q| {
                    if it.shape.dist_pt(q) < p.via_r {
                        viab[c] = true;
                    }
                });
            }
            continue;
        }
        foreign.push(it);
        let c0 = p.clr.max(it.clr);
        let mt = infl(c0 + p.hw, p.slack, g);
        let mv = c0 + p.slack + p.via_r;
        let mut lis: Vec<usize> = Vec::new();
        for (li, &l) in p.allowed.iter().enumerate() {
            if it.layers & (1 << l) != 0 {
                lis.push(li);
            }
        }
        grid.each_near(&it.shape, mt.max(mv), |c, q| {
            let d = it.shape.dist_pt(q);
            if d < mv {
                viab[c] = true;
            }
            if d < mt {
                for &li in &lis {
                    blocked[li * cells + c] = true;
                }
            }
        });
    }
    // Hole-to-hole: every other drill, this net's included.
    for d in &w.drills {
        let m = d.d / 2.0 + p.via_drill / 2.0 + HOLE_TO_HOLE + 1e-6;
        let bb = [d.a.x.min(d.b.x), d.a.y.min(d.b.y), d.a.x.max(d.b.x), d.a.y.max(d.b.y)];
        grid.each_in(bb, m, |c, q| {
            if pt_seg_dist(q, d.a, d.b) < m {
                viab[c] = true;
            }
        });
    }

    // Goals: 0 none, 1 inside a pour, n >= 2 stub n - 2.
    let mut goal = vec![0u32; nl * cells];
    let mut viagoal = vec![false; cells];
    let mut gstubs: Vec<Stub> = Vec::new();
    let mut have_pour = false;
    for &zi in j.zones {
        let z = &w.zones[zi];
        tmp.iter_mut().for_each(|t| *t = false);
        grid.scan_fill(&z.edges, &mut tmp);
        let mut via_in = tmp.clone();
        grid.erode(&z.edges, p.via_r + POUR_INSET, &mut via_in);
        for c in 0..cells {
            if via_in[c] && !viab[c] {
                viagoal[c] = true;
                have_pour = true;
            }
        }
        if let Some(li) = p.allowed.iter().position(|&l| l == z.layer) {
            grid.erode(&z.edges, p.hw + POUR_INSET, &mut tmp);
            for c in 0..cells {
                if tmp[c] && !blocked[li * cells + c] {
                    goal[li * cells + c] = 1;
                    have_pour = true;
                }
            }
        }
    }
    let ctx = StubCtx { w, p, foreign: &foreign, edges: &outline_edges };
    for &ti in j.targets {
        let nd = &j.conn.nodes[ti];
        if nd.p.x < wbox[0] || nd.p.x > wbox[2] || nd.p.y < wbox[1] || nd.p.y > wbox[3] {
            continue;
        }
        for (li, &l) in p.allowed.iter().enumerate() {
            if nd.layers & (1 << l) == 0 {
                continue;
            }
            let free = |gx: i32, gy: i32| grid.has(gx, gy) && !blocked[li * cells + grid.cell(gx, gy)];
            let own = &w.items[nd.item];
            let hw = if own.kind == Kind::Pad { p.hw.min(own.minw / 2.0) } else { p.hw };
            for (gx, gy, s) in ctx.stubs(own, nd.p, l, hw, free) {
                let gi = li * cells + grid.cell(gx, gy);
                match goal[gi] {
                    0 => {
                        gstubs.push(s);
                        goal[gi] = gstubs.len() as u32 + 1;
                    }
                    1 => {}
                    n => {
                        if s.cost < gstubs[n as usize - 2].cost {
                            gstubs[n as usize - 2] = s;
                        }
                    }
                }
            }
        }
    }

    // Heuristic: octile distance to the nearest goal cell when there are few, else to their box.
    let mut gcells: Vec<(i32, i32)> = Vec::new();
    let mut gbox = [i32::MAX, i32::MAX, i32::MIN, i32::MIN];
    for gy in grid.y0..=grid.y1 {
        for gx in grid.x0..=grid.x1 {
            let c = grid.cell(gx, gy);
            if viagoal[c] || (0..nl).any(|li| goal[li * cells + c] != 0) {
                if gcells.len() <= 16 {
                    gcells.push((gx, gy));
                }
                gbox = [gbox[0].min(gx), gbox[1].min(gy), gbox[2].max(gx), gbox[3].max(gy)];
            }
        }
    }
    let nearest_goal = |q: Pt| -> f64 {
        let mut best = f64::INFINITY;
        for s in &gstubs {
            best = best.min(dist(q, s.p));
        }
        if have_pour {
            for gy in grid.y0..=grid.y1 {
                for gx in grid.x0..=grid.x1 {
                    let c = grid.cell(gx, gy);
                    if viagoal[c] || (0..nl).any(|li| goal[li * cells + c] == 1) {
                        best = best.min(dist(q, grid.pt(gx, gy)));
                    }
                }
            }
        }
        best
    };

    // Starts.
    let idx = |li: usize, gx: i32, gy: i32, d: usize| -> usize { (li * cells + grid.cell(gx, gy)) * 9 + d };
    let mut starts: Vec<(usize, Stub)> = Vec::new();
    for &si in j.sources {
        let nd = &j.conn.nodes[si];
        for (li, &l) in p.allowed.iter().enumerate() {
            if nd.layers & (1 << l) == 0 {
                continue;
            }
            let free = |gx: i32, gy: i32| grid.has(gx, gy) && !blocked[li * cells + grid.cell(gx, gy)];
            for (gx, gy, s) in ctx.stubs(&w.items[nd.item], nd.p, l, p.hw, free) {
                starts.push((idx(li, gx, gy, 8), s));
            }
        }
    }
    starts.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cost.cmp(&b.1.cost)));
    starts.dedup_by(|b, a| a.0 == b.0);
    let src_pt = j.sources.first().map(|&s| j.conn.nodes[s].p).unwrap_or(pt(0.0, 0.0));
    let src_layer = j
        .sources
        .first()
        .and_then(|&s| p.allowed.iter().copied().find(|&l| j.conn.nodes[s].layers & (1 << l) != 0))
        .unwrap_or(p.allowed[0]);
    if gcells.is_empty() {
        return (Outcome::Fail { reason: "no-target", near: None }, 0);
    }
    if starts.is_empty() {
        return (Outcome::Fail { reason: "start-blocked", near: Some((src_pt, src_layer, nearest_goal(src_pt))) }, 0);
    }
    let few = gcells.len() <= 16;
    let h = |gx: i32, gy: i32| -> u32 {
        let oct = |dx: i32, dy: i32| -> u32 {
            let (a, b) = (dx.max(dy) as u32, dx.min(dy) as u32);
            a * STRAIGHT + b * (DIAG - STRAIGHT)
        };
        if few {
            gcells.iter().map(|&(x, y)| oct((gx - x).abs(), (gy - y).abs())).min().unwrap()
        } else {
            oct((gbox[0] - gx).max(0).max(gx - gbox[2]), (gbox[1] - gy).max(0).max(gy - gbox[3]))
        }
    };

    // A* over (layer, cell, incoming direction). cost holds g + 1, 0 = unseen.
    let nstates = nl * cells * 9;
    let mut cost = vec![0u32; nstates];
    // Cheapest arrival at each (layer, cell) in any direction. A state costing TURN more than
    // that is dominated (the cheaper one can copy any continuation for at most one extra turn),
    // so it is never queued or expanded. This is exact and cuts the states per cell several-fold.
    let mut cellbest = vec![u32::MAX; nl * cells];
    let mut parent = vec![0u8; nstates];
    // Among equal f the deeper node (larger g) goes first, then the older one.
    // Entries are (f, !g, state): a total order, so no insertion counter is needed. States at
    // or past nstates are finishes, indexing `sinks` = (last state, how it ends: 1 in a pour,
    // 2 with a via into a pour, n >= 3 on stub n - 3).
    let mut heap: BinaryHeap<Reverse<(u32, u32, u32)>> = BinaryHeap::new();
    let mut sinks: Vec<(u32, u32)> = Vec::new();
    for (st, s) in &starts {
        let c = st / 9 % cells;
        let (gx, gy) = (grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32);
        cost[*st] = s.cost + 1;
        parent[*st] = 255;
        cellbest[st / 9] = cellbest[st / 9].min(s.cost);
        heap.push(Reverse((s.cost + h(gx, gy), !s.cost, *st as u32)));
    }
    let mut pops = 0u64;
    let mut best: (u32, usize) = (u32::MAX, 0);
    let mut end: Option<(usize, u32)> = None;
    let mut reason = "no-path";
    while let Some(Reverse((f, ng_, st))) = heap.pop() {
        let gc = !ng_;
        let st = st as usize;
        if st >= nstates {
            let (last, tag) = sinks[st - nstates];
            end = Some((last as usize, tag));
            break;
        }
        if cost[st] != gc + 1 || gc >= cellbest[st / 9].saturating_add(TURN) {
            continue;
        }
        pops += 1;
        if pops > p.node_limit {
            reason = "node-limit";
            break;
        }
        let d = st % 9;
        let lc = st / 9;
        let (li, c) = (lc / cells, lc % cells);
        let (gx, gy) = (grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32);
        let hh = f - gc;
        if hh < best.0 {
            best = (hh, st);
        }
        match goal[lc] {
            0 => {}
            1 => {
                heap.push(Reverse((gc, !gc, (nstates + sinks.len()) as u32)));
                sinks.push((st as u32, 1));
            }
            n => {
                let e = gc + gstubs[n as usize - 2].cost;
                heap.push(Reverse((e, !e, (nstates + sinks.len()) as u32)));
                sinks.push((st as u32, n + 1));
            }
        }
        if viagoal[c] {
            heap.push(Reverse((gc + VIA, !(gc + VIA), (nstates + sinks.len()) as u32)));
            sinks.push((st as u32, 2));
        }
        for m in 0..8 {
            let (nx, ny) = (gx + DX[m], gy + DY[m]);
            if !grid.has(nx, ny) {
                continue;
            }
            let nc = grid.cell(nx, ny);
            if blocked[li * cells + nc] {
                continue;
            }
            let ng = gc + if m < 4 { STRAIGHT } else { DIAG } + if d < 8 && d != m { TURN } else { 0 };
            let ns = (li * cells + nc) * 9 + m;
            if ng >= cellbest[li * cells + nc].saturating_add(TURN) {
                continue;
            }
            if cost[ns] == 0 || ng + 1 < cost[ns] {
                cellbest[li * cells + nc] = cellbest[li * cells + nc].min(ng);
                cost[ns] = ng + 1;
                parent[ns] = d as u8;
                heap.push(Reverse((ng + h(nx, ny), !ng, ns as u32)));
            }
        }
        if nl > 1 && !viab[c] {
            for l2 in 0..nl {
                if l2 == li || blocked[l2 * cells + c] {
                    continue;
                }
                let ng = gc + VIA;
                let ns = (l2 * cells + c) * 9 + 8;
                if ng >= cellbest[l2 * cells + c].saturating_add(TURN) {
                    continue;
                }
                if cost[ns] == 0 || ng + 1 < cost[ns] {
                    cellbest[l2 * cells + c] = cellbest[l2 * cells + c].min(ng);
                    cost[ns] = ng + 1;
                    parent[ns] = (16 + li * 9 + d) as u8;
                    heap.push(Reverse((ng + hh, !ng, ns as u32)));
                }
            }
        }
    }

    let Some((last, tag)) = end else {
        // The closest any reached cell came to a landing point, measured exactly when the
        // landing points are few (the heuristic's own minimum is only a box distance then).
        let mut tps: Vec<Pt> = Vec::new();
        for s in &gstubs {
            if !tps.iter().any(|t| t.x == s.p.x && t.y == s.p.y) {
                tps.push(s.p);
            }
        }
        let near = if best.0 == u32::MAX {
            Some((src_pt, src_layer, nearest_goal(src_pt)))
        } else if !have_pour && tps.len() <= 64 {
            let mut bd = (f64::INFINITY, 0usize);
            for lc in 0..nl * cells {
                if cellbest[lc] != u32::MAX {
                    let c = lc % cells;
                    let q = grid.pt(grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32);
                    let d = tps.iter().map(|&t| dist(q, t)).fold(f64::INFINITY, f64::min);
                    if d < bd.0 {
                        bd = (d, lc);
                    }
                }
            }
            let c = bd.1 % cells;
            Some((grid.pt(grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32), p.allowed[bd.1 / cells], bd.0))
        } else {
            let lc = best.1 / 9;
            let c = lc % cells;
            let q = grid.pt(grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32);
            Some((q, p.allowed[lc / cells], nearest_goal(q)))
        };
        return (Outcome::Fail { reason, near }, pops);
    };

    // Walk back to the start.
    let mut rev: Vec<(usize, Pt)> = Vec::new();
    let mut st = last;
    let first = loop {
        let d = st % 9;
        let lc = st / 9;
        let (li, c) = (lc / cells, lc % cells);
        let (gx, gy) = (grid.x0 + (c % grid.bw) as i32, grid.y0 + (c / grid.bw) as i32);
        rev.push((li, grid.pt(gx, gy)));
        let par = parent[st] as usize;
        if par == 255 {
            break st;
        }
        st = if d < 8 { idx(li, gx - DX[d], gy - DY[d], par) } else { idx((par - 16) / 9, gx, gy, (par - 16) % 9) };
    };
    rev.reverse();
    let s0 = starts.iter().find(|s| s.0 == first).map(|s| s.1).unwrap();
    let mut runs: Vec<(usize, Vec<Pt>, f64)> = vec![(rev[0].0, vec![s0.p, s0.q], p.hw)];
    let mut vias: Vec<Pt> = Vec::new();
    for &(li, q) in &rev {
        if runs.last().unwrap().0 != li {
            vias.push(q);
            runs.push((li, Vec::new(), p.hw));
        }
        runs.last_mut().unwrap().1.push(q);
    }
    match tag {
        1 => {}
        2 => vias.push(rev.last().unwrap().1),
        n => {
            let s = gstubs[n as usize - 3];
            if s.hw < p.hw - 1e-9 {
                let (li, c) = *rev.last().unwrap();
                runs.push((li, vec![c], s.hw)); // neck down to the pad
            }
            let r = &mut runs.last_mut().unwrap().1;
            r.push(s.q);
            r.push(s.p);
        }
    }
    let route = Route {
        runs: runs
            .into_iter()
            .map(|(li, pts, hw)| (p.allowed[li], simplify(&pts.iter().map(|&q| r3p(q)).collect::<Vec<_>>()), 2.0 * hw))
            .filter(|(_, pts, _)| pts.len() >= 2)
            .collect(),
        vias: vias.into_iter().map(r3p).collect(),
    };
    (Outcome::Path(route), pops)
}
