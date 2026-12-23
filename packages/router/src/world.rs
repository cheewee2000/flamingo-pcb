//! The board as the router sees it: obstacle items with exact shapes, drilled holes, keepouts,
//! zone fills, and per-net connectivity that mirrors the engine's netIslands().

use crate::geom::{dist, in_fill, outline_polygon, pt, pt_seg_dist, rotate, tessellate_seg, Shape};
use crate::model::{Board, Pt};
use std::collections::BTreeMap;

/// Net id of copper that belongs to no net (unconnected pads, holes): foreign to everything.
pub const NONE: u32 = u32::MAX;
/// The engine's contact tolerance (connectivity.ts EPSILON_MM).
pub const EPS_JOIN: f64 = 0.01;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Pad,
    Track,
    Via,
    Hole,
}

#[derive(Clone, Debug)]
pub struct Item {
    pub net: u32,
    /// Bit i set: on board copper layer i.
    pub layers: u8,
    pub shape: Shape,
    /// Clearance its own net class asks for.
    pub clr: f64,
    pub kind: Kind,
    /// Narrowest dimension of the copper (pad short side, track width, via diameter).
    pub minw: f64,
    /// World rotation of a pad's axes, degrees.
    pub rot: f64,
}

/// A drilled feature as hole-to-hole spacing sees it: centreline and drill diameter.
#[derive(Clone, Copy, Debug)]
pub struct Drill {
    pub a: Pt,
    pub b: Pt,
    pub d: f64,
}

#[derive(Clone, Debug)]
pub struct Ko {
    pub poly: Vec<Pt>,
    pub layers: u8,
    pub copper: bool,
    pub via: bool,
}

#[derive(Clone, Debug)]
pub struct ZoneFill {
    pub net: u32,
    pub layer: usize,
    pub rings: Vec<Vec<Pt>>,
    pub edges: Vec<(Pt, Pt)>,
}

#[derive(Clone, Debug)]
pub struct NetInfo {
    pub name: String,
    pub pins: Vec<String>,
    pub width: f64,
    pub clr: f64,
    pub via_drill: f64,
    pub via_dia: f64,
}

pub struct World {
    pub layers: Vec<String>,
    pub items: Vec<Item>,
    pub drills: Vec<Drill>,
    pub kos: Vec<Ko>,
    pub zones: Vec<ZoneFill>,
    pub nets: Vec<NetInfo>,
    pub net_ids: BTreeMap<String, u32>,
    /// "REFDES.PAD" -> (item index, pad centre). First match wins, like the engine's find().
    pub pads: BTreeMap<String, (usize, Pt)>,
    pub outline: Vec<Pt>,
    /// minx, miny, maxx, maxy of the board.
    pub bbox: [f64; 4],
    pub all_layers: u8,
}

pub fn copper_layers(n: u32) -> Vec<String> {
    let names: &[&str] = match n {
        6 => &["F.Cu", "In1.Cu", "In2.Cu", "In3.Cu", "In4.Cu", "B.Cu"],
        4 => &["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"],
        _ => &["F.Cu", "B.Cu"],
    };
    names.iter().map(|s| s.to_string()).collect()
}

fn slot_line(at: Pt, drill: f64, slot: Option<f64>, rot: f64) -> (Pt, Pt) {
    let half = match slot {
        Some(s) if s > drill => (s - drill) / 2.0,
        _ => 0.0,
    };
    let d = rotate(pt(1.0, 0.0), rot);
    (pt(at.x - d.x * half, at.y - d.y * half), pt(at.x + d.x * half, at.y + d.y * half))
}

impl World {
    pub fn layer_index(&self, name: &str) -> Option<usize> {
        self.layers.iter().position(|l| l == name)
    }

    pub fn build(b: &Board) -> World {
        let layers = copper_layers(b.copper_layers.unwrap_or(2));
        let nl = layers.len();
        let all: u8 = ((1u16 << nl) - 1) as u8;
        let bottom: u8 = 1 << (nl - 1);
        let lidx = |name: &str| layers.iter().position(|l| l == name);

        let mut classes: BTreeMap<&str, &crate::model::NetClass> = BTreeMap::new();
        for c in &b.net_classes {
            classes.entry(c.name.as_str()).or_insert(c);
        }
        let mut nets = Vec::new();
        let mut net_ids = BTreeMap::new();
        let mut pin_net: BTreeMap<&str, u32> = BTreeMap::new();
        for n in &b.nets {
            if net_ids.contains_key(&n.name) {
                continue;
            }
            let id = nets.len() as u32;
            let c = classes.get(n.class.as_str()).or_else(|| classes.get("default"));
            nets.push(NetInfo {
                name: n.name.clone(),
                pins: n.pins.clone(),
                width: c.and_then(|c| c.track_width).unwrap_or(0.25),
                clr: c.and_then(|c| c.clearance).unwrap_or(0.2),
                via_drill: c.and_then(|c| c.via_drill).unwrap_or(0.3),
                via_dia: c.and_then(|c| c.via_diameter).unwrap_or(0.6),
            });
            net_ids.insert(n.name.clone(), id);
            for p in &n.pins {
                pin_net.insert(p.as_str(), id);
            }
        }
        let clr_of = |net: u32| if net == NONE { 0.0 } else { nets[net as usize].clr };
        let net_of = |name: &str| net_ids.get(name).copied().unwrap_or(NONE);

        let mut items: Vec<Item> = Vec::new();
        let mut drills: Vec<Drill> = Vec::new();
        let mut pads: BTreeMap<String, (usize, Pt)> = BTreeMap::new();

        for c in &b.components {
            let mirror = c.side == "bottom";
            let tf = |p: Pt| {
                let m = if mirror { pt(-p.x, p.y) } else { p };
                let r = rotate(m, c.rotation);
                pt(r.x + c.at.x, r.y + c.at.y)
            };
            for pad in &c.footprint.pads {
                let (w, h) = (pad.size.w, pad.size.h);
                let (local, r, closed, minw): (Vec<Pt>, f64, bool, f64) = match pad.shape.as_str() {
                    "circle" => (vec![pt(0.0, 0.0)], w / 2.0, false, w),
                    "oval" => {
                        let hw = w.min(h) / 2.0;
                        let long = (w.max(h) - w.min(h)) / 2.0;
                        if long < 1e-9 {
                            (vec![pt(0.0, 0.0)], hw, false, w.min(h))
                        } else if w >= h {
                            (vec![pt(-long, 0.0), pt(long, 0.0)], hw, false, h)
                        } else {
                            (vec![pt(0.0, -long), pt(0.0, long)], hw, false, w)
                        }
                    }
                    "polygon" if pad.polygon.as_ref().map_or(false, |p| p.len() >= 3) => {
                        let poly = pad.polygon.clone().unwrap();
                        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
                        for p in &poly {
                            x0 = x0.min(p.x);
                            y0 = y0.min(p.y);
                            x1 = x1.max(p.x);
                            y1 = y1.max(p.y);
                        }
                        (poly, 0.0, true, (x1 - x0).min(y1 - y0))
                    }
                    _ => (
                        vec![pt(-w / 2.0, -h / 2.0), pt(w / 2.0, -h / 2.0), pt(w / 2.0, h / 2.0), pt(-w / 2.0, h / 2.0)],
                        0.0,
                        true,
                        w.min(h),
                    ),
                };
                let world: Vec<Pt> = local
                    .iter()
                    .map(|p| {
                        let q = rotate(*p, pad.rotation);
                        tf(pt(q.x + pad.at.x, q.y + pad.at.y))
                    })
                    .collect();
                let at = tf(pad.at);
                let rot = (if mirror { -pad.rotation } else { pad.rotation }) + c.rotation;
                let through = pad.layer == "through" || (pad.layer.is_empty() && pad.drill.is_some());
                let lm = if through {
                    all
                } else {
                    let top = (pad.layer != "bottom") != mirror;
                    if top {
                        1
                    } else {
                        bottom
                    }
                };
                let pin = format!("{}.{}", c.refdes, pad.number);
                let net = pin_net.get(pin.as_str()).copied().unwrap_or(NONE);
                let idx = items.len();
                items.push(Item { net, layers: lm, shape: Shape::new(world, r, closed), clr: clr_of(net), kind: Kind::Pad, minw, rot });
                pads.entry(pin).or_insert((idx, at));
                if let Some(d) = &pad.drill {
                    if d.diameter > 0.0 {
                        // A slot is taken to run along the pad's long side.
                        let axis = if h > w { 90.0 } else { 0.0 };
                        let (a, bb) = slot_line(at, d.diameter, d.slot_length, rot + axis);
                        drills.push(Drill { a, b: bb, d: d.diameter });
                        if d.plated == Some(false) {
                            items.push(Item {
                                net: NONE,
                                layers: all,
                                shape: Shape::capsule(a, bb, d.diameter / 2.0),
                                clr: 0.0,
                                kind: Kind::Hole,
                                minw: d.diameter,
                                rot: 0.0,
                            });
                        }
                    }
                }
            }
            for fh in &c.footprint.holes {
                let at = tf(fh.at);
                let lr = fh.rotation.unwrap_or(0.0);
                let rot = (if mirror { -lr } else { lr }) + c.rotation;
                let (a, bb) = slot_line(at, fh.drill, fh.slot_length, rot);
                drills.push(Drill { a, b: bb, d: fh.drill });
                items.push(Item { net: NONE, layers: all, shape: Shape::capsule(a, bb, fh.drill / 2.0), clr: 0.0, kind: Kind::Hole, minw: fh.drill, rot: 0.0 });
            }
        }
        for h in &b.holes {
            let (a, bb) = slot_line(h.at, h.drill, h.slot_length, h.rotation.unwrap_or(0.0));
            drills.push(Drill { a, b: bb, d: h.drill });
            let d = h.pad_diameter.max(h.drill);
            items.push(Item { net: NONE, layers: all, shape: Shape::capsule(a, bb, d / 2.0), clr: 0.0, kind: Kind::Hole, minw: d, rot: 0.0 });
        }
        for t in &b.tracks {
            let Some(li) = lidx(&t.layer) else { continue };
            let net = net_of(&t.net);
            items.push(Item {
                net,
                layers: 1 << li,
                shape: Shape::new(tessellate_seg(&t.seg), t.width / 2.0, false),
                clr: clr_of(net),
                kind: Kind::Track,
                minw: t.width,
                rot: 0.0,
            });
        }
        for v in &b.vias {
            let net = net_of(&v.net);
            items.push(Item { net, layers: all, shape: Shape::disc(v.at, v.diameter / 2.0), clr: clr_of(net), kind: Kind::Via, minw: v.diameter, rot: 0.0 });
            drills.push(Drill { a: v.at, b: v.at, d: v.drill });
        }

        let mut kos = Vec::new();
        for k in &b.keepouts {
            if k.polygon.len() < 3 {
                continue;
            }
            let lm = match &k.layers {
                serde_json::Value::Array(a) => {
                    let mut m = 0u8;
                    for v in a {
                        if let Some(i) = v.as_str().and_then(|s| lidx(s)) {
                            m |= 1 << i;
                        }
                    }
                    m
                }
                _ => all,
            };
            kos.push(Ko { poly: k.polygon.clone(), layers: lm, copper: k.keepout.copper.unwrap_or(true), via: k.keepout.via.unwrap_or(true) });
        }

        let mut zones = Vec::new();
        for z in &b.zones {
            let (Some(fill), Some(li)) = (&z.fill, lidx(&z.layer)) else { continue };
            let net = net_of(&z.net);
            if fill.is_empty() || net == NONE {
                continue;
            }
            // The fill is winding-encoded (the engine's groupFillRings): a CCW
            // ring opens an island, the CW rings after it are its holes. Each
            // island is its own conductor -- a pour cut in two by a track does
            // not join its halves -- so each becomes its own ZoneFill.
            let mut islands: Vec<Vec<Vec<Pt>>> = Vec::new();
            for ring in fill {
                if ring.len() < 3 {
                    continue;
                }
                let mut a2 = 0.0;
                for i in 0..ring.len() {
                    let (p, q) = (ring[i], ring[(i + 1) % ring.len()]);
                    a2 += p.x * q.y - q.x * p.y;
                }
                if a2 > 0.0 {
                    islands.push(vec![ring.clone()]);
                } else if a2 < 0.0 {
                    if let Some(last) = islands.last_mut() {
                        last.push(ring.clone());
                    }
                }
            }
            for rings in islands {
                let mut edges = Vec::new();
                for ring in &rings {
                    for i in 0..ring.len() {
                        edges.push((ring[i], ring[(i + 1) % ring.len()]));
                    }
                }
                zones.push(ZoneFill { net, layer: li, rings, edges });
            }
        }

        let outline = if b.outline.is_empty() { Vec::new() } else { outline_polygon(&b.outline) };
        let mut bbox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        if outline.len() >= 3 {
            for p in &outline {
                bbox = [bbox[0].min(p.x), bbox[1].min(p.y), bbox[2].max(p.x), bbox[3].max(p.y)];
            }
        } else {
            for it in &items {
                bbox = [bbox[0].min(it.shape.bb[0]), bbox[1].min(it.shape.bb[1]), bbox[2].max(it.shape.bb[2]), bbox[3].max(it.shape.bb[3])];
            }
        }
        if !bbox[0].is_finite() {
            bbox = [0.0, 0.0, 0.0, 0.0];
        }
        let outline = if outline.len() >= 3 { outline } else { Vec::new() };
        World { layers, items, drills, kos, zones, nets, net_ids, pads, outline, bbox, all_layers: all }
    }

    /// Distance from a point to the board outline (infinite when the board has none).
    pub fn edge_dist(&self, p: Pt) -> f64 {
        let n = self.outline.len();
        let mut d = f64::INFINITY;
        for i in 0..n {
            d = d.min(pt_seg_dist(p, self.outline[i], self.outline[(i + 1) % n]));
        }
        d
    }
}

// ---------------------------------------------------------------------------------------------
// Connectivity
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum NodeKind {
    Pad,
    TrackEnd,
    Via,
}

#[derive(Clone, Debug)]
pub struct Node {
    pub p: Pt,
    pub layers: u8,
    pub item: usize,
    pub kind: NodeKind,
    /// Index into NetInfo.pins for a pad.
    pub pin: usize,
    /// The other end of the same track.
    pub mate: usize,
}

/// One net's connectivity nodes. Append-only while routing, so point-in-fill results are cached.
#[derive(Clone, Debug)]
pub struct NetConn {
    pub net: u32,
    pub nodes: Vec<Node>,
    /// World zone indices of this net's filled zones.
    pub zones: Vec<usize>,
    /// infill[k][node]: node point inside zone k's fill, on the zone's layer.
    infill: Vec<Vec<bool>>,
}

#[derive(Clone, Debug, Default)]
pub struct Group {
    pub nodes: Vec<usize>,
    pub pads: usize,
    /// World zone indices glued to this group.
    pub zones: Vec<usize>,
}

impl NetConn {
    pub fn build(w: &World, net: u32) -> NetConn {
        let mut c = NetConn { net, nodes: Vec::new(), zones: Vec::new(), infill: Vec::new() };
        for (zi, z) in w.zones.iter().enumerate() {
            if z.net == net {
                c.zones.push(zi);
                c.infill.push(Vec::new());
            }
        }
        for (pi, pin) in w.nets[net as usize].pins.iter().enumerate() {
            if let Some(&(item, at)) = w.pads.get(pin) {
                c.push(w, Node { p: at, layers: w.items[item].layers, item, kind: NodeKind::Pad, pin: pi, mate: usize::MAX });
            }
        }
        for (i, it) in w.items.iter().enumerate() {
            if it.net != net {
                continue;
            }
            match it.kind {
                Kind::Track => c.add_track(w, i),
                Kind::Via => c.add_via(w, i),
                _ => {}
            }
        }
        c
    }

    fn push(&mut self, w: &World, n: Node) {
        for (k, &zi) in self.zones.iter().enumerate() {
            let z = &w.zones[zi];
            self.infill[k].push(n.layers & (1 << z.layer) != 0 && in_fill(&z.rings, n.p));
        }
        self.nodes.push(n);
    }

    pub fn add_track(&mut self, w: &World, item: usize) {
        let it = &w.items[item];
        let (a, b) = (it.shape.pts[0], *it.shape.pts.last().unwrap());
        let n = self.nodes.len();
        self.push(w, Node { p: a, layers: it.layers, item, kind: NodeKind::TrackEnd, pin: usize::MAX, mate: n + 1 });
        self.push(w, Node { p: b, layers: it.layers, item, kind: NodeKind::TrackEnd, pin: usize::MAX, mate: n });
    }

    pub fn add_via(&mut self, w: &World, item: usize) {
        let it = &w.items[item];
        self.push(w, Node { p: it.shape.pts[0], layers: w.all_layers, item, kind: NodeKind::Via, pin: usize::MAX, mate: usize::MAX });
    }

    pub fn truncate(&mut self, n: usize) {
        self.nodes.truncate(n);
        for f in &mut self.infill {
            f.truncate(n);
        }
    }

    /// Connected groups by the engine's rule: nodes within 0.01 mm on a shared layer join (never
    /// two pads directly), a track joins its ends, and a filled zone joins every node inside it.
    /// Groups come out in order of their first node.
    pub fn groups(&self) -> Vec<Group> {
        let n = self.nodes.len();
        let mut parent: Vec<usize> = (0..n).collect();
        fn find(p: &mut Vec<usize>, mut x: usize) -> usize {
            while p[x] != x {
                p[x] = p[p[x]];
                x = p[x];
            }
            x
        }
        let union = |p: &mut Vec<usize>, a: usize, b: usize| {
            let (ra, rb) = (find(p, a), find(p, b));
            if ra != rb {
                p[ra.max(rb)] = ra.min(rb);
            }
        };
        for (i, nd) in self.nodes.iter().enumerate() {
            if nd.mate != usize::MAX && nd.mate < n {
                union(&mut parent, i, nd.mate);
            }
        }
        let mut order: Vec<usize> = (0..n).collect();
        order.sort_by(|&a, &b| self.nodes[a].p.x.total_cmp(&self.nodes[b].p.x).then(a.cmp(&b)));
        for (oi, &i) in order.iter().enumerate() {
            let a = &self.nodes[i];
            for &j in &order[oi + 1..] {
                let b = &self.nodes[j];
                if b.p.x - a.p.x > EPS_JOIN {
                    break;
                }
                if a.kind == NodeKind::Pad && b.kind == NodeKind::Pad {
                    continue;
                }
                if dist(a.p, b.p) > EPS_JOIN || a.layers & b.layers == 0 {
                    continue;
                }
                union(&mut parent, i, j);
            }
        }
        for f in &self.infill {
            let mut first = usize::MAX;
            for i in 0..n {
                if f[i] {
                    if first == usize::MAX {
                        first = i;
                    } else {
                        union(&mut parent, first, i);
                    }
                }
            }
        }
        let mut gi = vec![usize::MAX; n];
        let mut out: Vec<Group> = Vec::new();
        for i in 0..n {
            let r = find(&mut parent, i);
            if gi[r] == usize::MAX {
                gi[r] = out.len();
                out.push(Group::default());
            }
            let g = &mut out[gi[r]];
            g.nodes.push(i);
            if self.nodes[i].kind == NodeKind::Pad {
                g.pads += 1;
            }
        }
        for (k, f) in self.infill.iter().enumerate() {
            if let Some(i) = f.iter().position(|&x| x) {
                let r = find(&mut parent, i);
                out[gi[r]].zones.push(self.zones[k]);
            }
        }
        out
    }
}
