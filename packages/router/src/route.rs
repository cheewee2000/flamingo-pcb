//! The join scheduler: plans each net's next join (shortest gap first), runs batches of joins
//! whose search boxes cannot interact in parallel, and commits results in a fixed order.

use crate::geom::{dist, in_fill, pt_seg_dist, r3, Shape};
use crate::model::*;
use crate::search::{search, JobSpec, Outcome, Params, Route, HOLE_TO_HOLE};
use crate::world::{Drill, Group, Item, Kind, NetConn, NodeKind, World};
use rayon::prelude::*;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// Margin of the first search box round the source and its nearest target, mm.
pub const BOX_MARGIN: f64 = 6.0;

#[derive(Clone, Debug)]
struct Job {
    key: Vec<usize>,
    gap: f64,
    w: f64,
    sources: Vec<usize>,
    targets: Vec<usize>,
    zones: Vec<usize>,
    /// Search box in mm.
    bx: [f64; 4],
    /// Rung of the retry ladder: 0 box, 1 box at half the grid pitch, 2 whole board, 3 whole
    /// board at half pitch.
    level: u8,
    grid: f64,
    whole: bool,
    pin: String,
    from: Pt,
    from_layer: usize,
}

struct Run {
    name: String,
    id: u32,
    conn: NetConn,
    width: f64,
    via_d: f64,
    via_drill: f64,
    clr: f64,
    groups_before: usize,
    joins: usize,
    failures: Vec<Failure>,
    failed: BTreeSet<Vec<usize>>,
    level: BTreeMap<Vec<usize>, u8>,
    zdist: BTreeMap<(usize, usize), f64>,
    done: bool,
    job: Option<Job>,
    tracks: Vec<OutTrack>,
    vias: Vec<OutVia>,
}

struct Cfg {
    allowed: Vec<usize>,
    allowed_mask: u8,
    slack: f64,
    edge: f64,
    grid: f64,
    node_limit: u64,
    /// The board's bounding box plus a millimetre: x0, y0, x1, y1.
    ext: [f64; 4],
}

fn pad_groups(conn: &NetConn) -> Vec<Group> {
    conn.groups().into_iter().filter(|g| g.pads > 0).collect()
}

fn group_key(conn: &NetConn, g: &Group) -> Vec<usize> {
    g.nodes.iter().copied().filter(|&n| conn.nodes[n].kind == NodeKind::Pad).collect()
}

fn mm(v: f64) -> String {
    format!("{}", r3(v))
}

impl Run {
    fn zone_dist(zdist: &mut BTreeMap<(usize, usize), f64>, conn: &NetConn, w: &World, zi: usize, node: usize) -> f64 {
        if let Some(&d) = zdist.get(&(zi, node)) {
            return d;
        }
        let z = &w.zones[zi];
        let p = conn.nodes[node].p;
        let d = if in_fill(&z.rings, p) { 0.0 } else { z.edges.iter().map(|&(a, b)| pt_seg_dist(p, a, b)).fold(f64::INFINITY, f64::min) };
        zdist.insert((zi, node), d);
        d
    }

    fn fail(&mut self, w: &World, job: &Job, reason: &str, detail: String, near: Option<(Pt, usize, f64)>) {
        let (q, l, d) = near.unwrap_or((job.from, job.from_layer, job.gap));
        self.failures.push(Failure {
            pin: job.pin.clone(),
            from: Pt { x: r3(job.from.x), y: r3(job.from.y) },
            reason: reason.to_string(),
            detail,
            nearest: Nearest { x: r3(q.x), y: r3(q.y), layer: w.layers[l].clone(), distance: r3(if d.is_finite() { d } else { job.gap }) },
        });
    }

    /// Choose this net's next join: the stray group with the shortest gap to any other group.
    fn plan(&mut self, w: &World, cfg: &Cfg) {
        self.job = None;
        loop {
            // Every group can be landed on, pad-less copper included (a drawn bus that no pad
            // touches yet is the usual target); only groups with pads are joined from, and the
            // net is done when its pads are in one group.
            let groups = self.conn.groups();
            if groups.iter().filter(|g| g.pads > 0).count() <= 1 {
                self.done = true;
                return;
            }
            let mut main = usize::MAX;
            for (i, g) in groups.iter().enumerate() {
                if g.pads > 0 && (main == usize::MAX || g.nodes.len() > groups[main].nodes.len()) {
                    main = i;
                }
            }
            let mut best: Option<Job> = None;
            let mut dead: Option<Job> = None;
            for (ai, a) in groups.iter().enumerate() {
                if ai == main || a.pads == 0 {
                    continue;
                }
                let key = group_key(&self.conn, a);
                if self.failed.contains(&key) {
                    continue;
                }
                let first_pad = key[0];
                let pin_of = |n: usize| w.nets[self.id as usize].pins[self.conn.nodes[n].pin].clone();
                // How wide a track each source can take: a pad its short side, a track about its width.
                let cap = |n: usize| -> f64 {
                    let nd = &self.conn.nodes[n];
                    match nd.kind {
                        NodeKind::Pad => w.items[nd.item].minw,
                        NodeKind::TrackEnd => w.items[nd.item].minw / 0.8,
                        NodeKind::Via => f64::INFINITY,
                    }
                };
                let on_allowed: Vec<usize> = a.nodes.iter().copied().filter(|&n| self.conn.nodes[n].layers & cfg.allowed_mask != 0).collect();
                if on_allowed.is_empty() {
                    let p = self.conn.nodes[first_pad].p;
                    dead = Some(Job { key, gap: 0.0, w: self.width, sources: vec![], targets: vec![], zones: vec![], bx: cfg.ext, level: 3, grid: cfg.grid, whole: true, pin: pin_of(first_pad), from: p, from_layer: cfg.allowed[0] });
                    break;
                }
                let wmax = on_allowed.iter().map(|&n| cap(n)).fold(0.0, f64::max);
                let wj = self.width.min(wmax);
                let sources: Vec<usize> = on_allowed.into_iter().filter(|&n| cap(n) >= wj - 1e-9).collect();
                let mut targets: Vec<usize> = Vec::new();
                let mut zones: Vec<usize> = Vec::new();
                for (bi, b) in groups.iter().enumerate() {
                    if bi == ai {
                        continue;
                    }
                    // A wide join may only land on copper about as wide, unless the group has none.
                    let wide = |n: usize| self.conn.nodes[n].kind == NodeKind::Via || w.items[self.conn.nodes[n].item].minw >= 0.8 * wj - 1e-9;
                    let any_wide = b.nodes.iter().any(|&n| wide(n)) || !b.zones.is_empty();
                    targets.extend(b.nodes.iter().copied().filter(|&n| !any_wide || wide(n)));
                    zones.extend(b.zones.iter().copied());
                }
                let mut gap = f64::INFINITY;
                let mut pair = (sources[0], self.conn.nodes[sources[0]].p);
                for &s in &sources {
                    let sp = self.conn.nodes[s].p;
                    for &t in &targets {
                        let d = dist(sp, self.conn.nodes[t].p);
                        if d < gap {
                            gap = d;
                            pair = (s, self.conn.nodes[t].p);
                        }
                    }
                }
                for &zi in &zones {
                    for &s in &sources {
                        let d = Run::zone_dist(&mut self.zdist, &self.conn, w, zi, s);
                        if d < gap {
                            gap = d;
                            pair = (s, self.conn.nodes[s].p);
                        }
                    }
                }
                if best.as_ref().map_or(true, |b| gap < b.gap) {
                    let sp = self.conn.nodes[pair.0].p;
                    let tp = pair.1;
                    let mut bx = [
                        (sp.x.min(tp.x) - BOX_MARGIN).max(cfg.ext[0]),
                        (sp.y.min(tp.y) - BOX_MARGIN).max(cfg.ext[1]),
                        (sp.x.max(tp.x) + BOX_MARGIN).min(cfg.ext[2]),
                        (sp.y.max(tp.y) + BOX_MARGIN).min(cfg.ext[3]),
                    ];
                    let mut level = self.level.get(&key).copied().unwrap_or(0);
                    if level >= 2 {
                        bx = cfg.ext;
                    }
                    let whole = bx == cfg.ext;
                    if whole && level < 2 {
                        level += 2;
                    }
                    let grid = if level % 2 == 1 { cfg.grid / 2.0 } else { cfg.grid };
                    // Report the group's pad nearest the target.
                    let mut pad = first_pad;
                    for &n in &key {
                        if dist(self.conn.nodes[n].p, tp) < dist(self.conn.nodes[pad].p, tp) {
                            pad = n;
                        }
                    }
                    let from_layer = cfg.allowed.iter().copied().find(|&l| self.conn.nodes[pair.0].layers & (1 << l) != 0).unwrap_or(cfg.allowed[0]);
                    best = Some(Job { key, gap, w: wj, sources, targets, zones, bx, level, grid, whole, pin: pin_of(pad), from: self.conn.nodes[pad].p, from_layer });
                }
            }
            if let Some(job) = dead {
                self.failed.insert(job.key.clone());
                let detail = format!("{} has no copper on an allowed layer to start from", job.pin);
                self.fail(w, &job, "start-blocked", detail, None);
                continue;
            }
            match best {
                Some(j) => self.job = Some(j),
                None => self.done = true,
            }
            return;
        }
    }
}

enum Res {
    Skipped,
    Done(Outcome, u64, u128),
}

pub fn route(req: &Request) -> Result<Response, String> {
    let t0 = Instant::now();
    let board = req.board.as_ref().ok_or("request has no \"board\"")?;
    let names = req.nets.as_ref().ok_or("request has no \"nets\" list")?;
    let mut world = World::build(board);
    let grid = req.grid.unwrap_or(0.1);
    if !(grid > 0.0) || !grid.is_finite() {
        return Err("\"grid\" must be a positive number".into());
    }
    let mut allowed: Vec<usize> = match &req.layers {
        Some(ls) => ls.iter().filter_map(|l| world.layer_index(l)).collect(),
        None => (0..world.layers.len()).collect(),
    };
    allowed.sort();
    allowed.dedup();
    if allowed.is_empty() {
        return Err(format!("none of the requested layers is a copper layer of this board ({})", world.layers.join(", ")));
    }
    let g = grid;
    let cfg = Cfg {
        allowed_mask: allowed.iter().fold(0u8, |m, &l| m | (1 << l)),
        allowed,
        slack: req.slack.unwrap_or(0.02).max(0.0),
        edge: req.edge_clearance.unwrap_or(0.3).max(0.0),
        grid,
        node_limit: req.node_limit.map(|v| v.max(0.0) as u64).unwrap_or(4_000_000),
        ext: [world.bbox[0] - 1.0, world.bbox[1] - 1.0, world.bbox[2] + 1.0, world.bbox[3] + 1.0],
    };
    let limit_ms = req.time_limit_ms.unwrap_or(60_000.0).max(0.0);
    let deadline = t0 + Duration::from_micros((limit_ms * 1000.0) as u64);
    let threads = req.threads.map(|t| t.max(0.0) as usize).unwrap_or(0);
    let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().map_err(|e| format!("thread pool: {e}"))?;

    // One run per distinct requested net, in request order.
    let mut order: Vec<(String, Option<usize>)> = Vec::new();
    let mut runs: Vec<Run> = Vec::new();
    let mut seen = BTreeSet::new();
    for name in names {
        if !seen.insert(name.clone()) {
            continue;
        }
        match world.net_ids.get(name) {
            None => order.push((name.clone(), None)),
            Some(&id) => {
                let ni = &world.nets[id as usize];
                let conn = NetConn::build(&world, id);
                let groups_before = pad_groups(&conn).len();
                order.push((name.clone(), Some(runs.len())));
                runs.push(Run {
                    name: name.clone(),
                    id,
                    conn,
                    width: req.width.unwrap_or(ni.width),
                    via_d: req.via_diameter.unwrap_or(ni.via_dia),
                    via_drill: req.via_drill.unwrap_or(ni.via_drill),
                    clr: req.clearance.unwrap_or(ni.clr),
                    groups_before,
                    joins: 0,
                    failures: Vec::new(),
                    failed: BTreeSet::new(),
                    level: BTreeMap::new(),
                    zdist: BTreeMap::new(),
                    done: false,
                    job: None,
                    tracks: Vec::new(),
                    vias: Vec::new(),
                });
            }
        }
    }

    // Two boxes this far apart cannot hold copper or drills that interact.
    let max_r = runs.iter().map(|r| (r.width / 2.0).max(r.via_d / 2.0)).fold(0.0, f64::max);
    let max_clr = world.nets.iter().map(|n| n.clr).chain(runs.iter().map(|r| r.clr)).fold(0.0, f64::max);
    let max_drill = runs.iter().map(|r| r.via_drill).fold(0.0, f64::max);
    let sep_mm = (2.0 * max_r + max_clr + cfg.slack).max(HOLE_TO_HOLE + max_drill) + 2.0 * g;
    let sep = sep_mm;

    let trace = std::env::var_os("FLAMINGO_ROUTER_TRACE").is_some();
    let mut nodes_expanded = 0u64;
    let mut timed_out = false;
    loop {
        for r in runs.iter_mut() {
            if !r.done && r.job.is_none() {
                r.plan(&world, &cfg);
            }
        }
        let mut pending: Vec<usize> = (0..runs.len()).filter(|&i| !runs[i].done && runs[i].job.is_some()).collect();
        if pending.is_empty() {
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        pending.sort_by(|&a, &b| runs[a].job.as_ref().unwrap().gap.total_cmp(&runs[b].job.as_ref().unwrap().gap).then(a.cmp(&b)));
        // Greedy batch of joins whose boxes are far enough apart; a whole-board search runs alone.
        let mut batch: Vec<usize> = Vec::new();
        for &i in &pending {
            let j = runs[i].job.as_ref().unwrap();
            if j.whole {
                if batch.is_empty() {
                    batch.push(i);
                    break;
                }
                continue;
            }
            let clear = batch.iter().all(|&k| {
                let o = &runs[k].job.as_ref().unwrap().bx;
                j.bx[2] + sep < o[0] || o[2] + sep < j.bx[0] || j.bx[3] + sep < o[1] || o[3] + sep < j.bx[1]
            });
            if clear {
                batch.push(i);
            }
        }
        let results: Vec<Res> = {
            let (world, runs, cfg) = (&world, &runs, &cfg);
            pool.install(|| {
                batch
                    .par_iter()
                    .map(|&i| {
                        if Instant::now() >= deadline {
                            return Res::Skipped;
                        }
                        let r = &runs[i];
                        let j = r.job.as_ref().unwrap();
                        let p = Params {
                            net: r.id,
                            hw: j.w / 2.0,
                            via_r: r.via_d / 2.0,
                            via_drill: r.via_drill,
                            clr: r.clr,
                            slack: cfg.slack,
                            edge: cfg.edge,
                            grid: j.grid,
                            allowed: cfg.allowed.clone(),
                            node_limit: cfg.node_limit,
                        };
                        let gj = j.grid;
                        let bx = [(j.bx[0] / gj).floor() as i32, (j.bx[1] / gj).floor() as i32, (j.bx[2] / gj).ceil() as i32, (j.bx[3] / gj).ceil() as i32];
                        let spec = JobSpec { conn: &r.conn, sources: &j.sources, targets: &j.targets, zones: &j.zones, bx };
                        let ts = Instant::now();
                        let (o, n) = search(world, &p, &spec);
                        Res::Done(o, n, ts.elapsed().as_micros())
                    })
                    .collect()
            })
        };
        for (&i, res) in batch.iter().zip(results) {
            let (outcome, n) = match res {
                Res::Skipped => {
                    timed_out = true;
                    continue;
                }
                Res::Done(o, n, us) => {
                    if trace {
                        eprintln!("trace: search took {} us (batch of {})", us, batch.len());
                    }
                    (o, n)
                }
            };
            nodes_expanded += n;
            let job = runs[i].job.take().unwrap();
            if trace {
                let what = match &outcome {
                    Outcome::Path(_) => "ok",
                    Outcome::Fail { reason, .. } => reason,
                };
                eprintln!("trace: {} {} level {} gap {:.2} box {:.1}x{:.1} nodes {} -> {}", runs[i].name, job.pin, job.level, job.gap, job.bx[2] - job.bx[0], job.bx[3] - job.bx[1], n, what);
            }
            let on = cfg.allowed.iter().map(|&l| world.layers[l].as_str()).collect::<Vec<_>>().join(", ");
            let name = runs[i].name.clone();
            match outcome {
                Outcome::Path(route) => {
                    if !commit(&mut world, &mut runs[i], &job, &route) {
                        runs[i].failed.insert(job.key.clone());
                        let detail = format!("a path was found for {} but the engine's connectivity rule would not count it as joined; nothing was added", job.pin);
                        runs[i].fail(&world, &job, "no-path", detail, None);
                    }
                }
                Outcome::Fail { reason, near } => {
                    if job.level < 3 && reason != "node-limit" {
                        runs[i].level.insert(job.key.clone(), job.level + 1); // next rung of the ladder
                        continue;
                    }
                    runs[i].failed.insert(job.key.clone());
                    let detail = match reason {
                        "node-limit" => format!("the search from {} gave up after {} nodes (nodeLimit) without reaching the rest of {}", job.pin, cfg.node_limit, name),
                        "start-blocked" => format!("{} is boxed in: no clear way out of its copper at width {} mm on {}", job.pin, mm(job.w), on),
                        "no-target" => format!("the rest of {} has no point a {} mm track may land on, on {}", name, mm(job.w), on),
                        _ => match near {
                            Some((_, _, d)) if d.is_finite() => format!("no clear path from {} to the rest of {} at width {} mm on {}; the search got within {} mm", job.pin, name, mm(job.w), on, mm(d)),
                            _ => format!("no clear path from {} to the rest of {} at width {} mm on {}", job.pin, name, mm(job.w), on),
                        },
                    };
                    runs[i].fail(&world, &job, reason, detail, near);
                }
            }
        }
        if timed_out {
            break;
        }
    }
    if timed_out {
        for r in runs.iter_mut() {
            if r.done {
                continue;
            }
            if r.job.is_none() {
                r.plan(&world, &cfg);
            }
            if let Some(job) = r.job.take() {
                let detail = format!("the time limit ran out before {} was joined to the rest of {}", job.pin, r.name);
                r.fail(&world, &job, "time-limit", detail, None);
            }
        }
    }

    let mut out = Response {
        tracks: Vec::new(),
        vias: Vec::new(),
        nets: Vec::new(),
        stats: Stats { ms: 0, nodes_expanded, threads: pool.current_num_threads(), timed_out },
    };
    for (name, ri) in order {
        match ri {
            None => out.nets.push(NetReport { net: name, status: "unknown-net".into(), groups_before: 0, groups_after: 0, joins: 0, failures: vec![] }),
            Some(i) => {
                let r = &mut runs[i];
                let after = pad_groups(&r.conn).len();
                let status = if r.groups_before <= 1 {
                    "already-complete"
                } else if after <= 1 {
                    "complete"
                } else {
                    "incomplete"
                };
                out.tracks.append(&mut r.tracks);
                out.vias.append(&mut r.vias);
                out.nets.push(NetReport { net: name, status: status.into(), groups_before: r.groups_before, groups_after: after, joins: r.joins, failures: std::mem::take(&mut r.failures) });
            }
        }
    }
    out.stats.ms = t0.elapsed().as_millis() as u64;
    Ok(out)
}

/// Add a found route to the board and the net's connectivity. Returns false, leaving everything
/// as it was, if the copper would not reduce the net's group count by the engine's rule.
fn commit(world: &mut World, run: &mut Run, _job: &Job, route: &Route) -> bool {
    let (n_items, n_drills, n_nodes) = (world.items.len(), world.drills.len(), run.conn.nodes.len());
    let before = run.conn.groups().len();
    let clr = world.nets[run.id as usize].clr;
    let mut tracks = Vec::new();
    let mut vias = Vec::new();
    for (layer, pts, width) in &route.runs {
        for s in pts.windows(2) {
            let idx = world.items.len();
            world.items.push(Item { net: run.id, layers: 1 << layer, shape: Shape::new(vec![s[0], s[1]], width / 2.0, false), clr, kind: Kind::Track, minw: *width, rot: 0.0 });
            run.conn.add_track(world, idx);
            tracks.push(OutTrack { layer: world.layers[*layer].clone(), width: r3(*width), net: run.name.clone(), seg: OutSeg { kind: "line", start: s[0], end: s[1] } });
        }
    }
    for &v in &route.vias {
        let idx = world.items.len();
        world.items.push(Item { net: run.id, layers: world.all_layers, shape: Shape::disc(v, run.via_d / 2.0), clr, kind: Kind::Via, minw: run.via_d, rot: 0.0 });
        world.drills.push(Drill { a: v, b: v, d: run.via_drill });
        run.conn.add_via(world, idx);
        vias.push(OutVia { at: v, drill: run.via_drill, diameter: run.via_d, net: run.name.clone() });
    }
    if run.conn.groups().len() >= before {
        world.items.truncate(n_items);
        world.drills.truncate(n_drills);
        run.conn.truncate(n_nodes);
        return false;
    }
    run.tracks.append(&mut tracks);
    run.vias.append(&mut vias);
    run.joins += 1;
    run.level.clear();
    run.failed.clear();
    run.failures.clear();
    true
}

