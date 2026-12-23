//! Exact 2-D geometry: points, segment distances, and the one obstacle shape the router uses
//! (a polyline or filled polygon swollen by a radius). Units mm, y-up, degrees CCW.

use crate::model::{PathSeg, Pt};

pub fn pt(x: f64, y: f64) -> Pt {
    Pt { x, y }
}

pub fn dist(a: Pt, b: Pt) -> f64 {
    (b.x - a.x).hypot(b.y - a.y)
}

/// Rotate about the origin by `deg` degrees CCW.
pub fn rotate(p: Pt, deg: f64) -> Pt {
    let r = deg.to_radians();
    let (s, c) = r.sin_cos();
    pt(p.x * c - p.y * s, p.x * s + p.y * c)
}

/// Round to micrometres, never "-0".
pub fn r3(v: f64) -> f64 {
    let r = (v * 1000.0).round() / 1000.0;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

pub fn r3p(p: Pt) -> Pt {
    pt(r3(p.x), r3(p.y))
}

pub fn pt_seg_dist(p: Pt, a: Pt, b: Pt) -> f64 {
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let len2 = dx * dx + dy * dy;
    if len2 < 1e-18 {
        return dist(p, a);
    }
    let t = (((p.x - a.x) * dx + (p.y - a.y) * dy) / len2).clamp(0.0, 1.0);
    (p.x - a.x - t * dx).hypot(p.y - a.y - t * dy)
}

fn orient(a: Pt, b: Pt, c: Pt) -> f64 {
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/// Closest distance between two segments (0 when they cross).
pub fn seg_seg_dist(p1: Pt, p2: Pt, p3: Pt, p4: Pt) -> f64 {
    let d1 = orient(p3, p4, p1);
    let d2 = orient(p3, p4, p2);
    let d3 = orient(p1, p2, p3);
    let d4 = orient(p1, p2, p4);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0)) && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0)) {
        return 0.0;
    }
    pt_seg_dist(p1, p3, p4)
        .min(pt_seg_dist(p2, p3, p4))
        .min(pt_seg_dist(p3, p1, p2))
        .min(pt_seg_dist(p4, p1, p2))
}

/// Ray-casting point-in-polygon, the same test the engine uses (geometry.ts pointInPolygon).
pub fn point_in_polygon(p: Pt, poly: &[Pt]) -> bool {
    let n = poly.len();
    let mut inside = false;
    let mut j = n.wrapping_sub(1);
    for i in 0..n {
        let (xi, yi, xj, yj) = (poly[i].x, poly[i].y, poly[j].x, poly[j].y);
        if (yi > p.y) != (yj > p.y) && p.x < (xj - xi) * (p.y - yi) / (yj - yi) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Even-odd membership over a zone fill's rings (connectivity.ts inFill).
pub fn in_fill(rings: &[Vec<Pt>], p: Pt) -> bool {
    let mut c = 0;
    for r in rings {
        if point_in_polygon(p, r) {
            c += 1;
        }
    }
    c % 2 == 1
}

const CHORD_ERROR_MM: f64 = 0.05;
const MIN_CIRCLE_SEGMENTS: f64 = 16.0;

fn steps_for_chord_error(r: f64, sweep: f64) -> usize {
    let cap = 2.0 * std::f64::consts::PI / MIN_CIRCLE_SEGMENTS;
    let mut step = cap;
    if r > 1e-9 {
        let cos_half = (1.0 - CHORD_ERROR_MM / r).clamp(-1.0, 1.0);
        step = cap.min(2.0 * cos_half.acos());
    }
    ((sweep.abs() / step).ceil() as usize).max(1)
}

/// Polyline for a path segment, start to end inclusive (geometry.ts tessellateSeg).
pub fn tessellate_seg(s: &PathSeg) -> Vec<Pt> {
    let center = match (s.kind.as_str(), s.center) {
        ("arc", Some(c)) => c,
        _ => return vec![s.start, s.end],
    };
    let cw = s.cw.unwrap_or(false);
    let r = dist(center, s.start);
    let a0 = (s.start.y - center.y).atan2(s.start.x - center.x);
    let a1 = (s.end.y - center.y).atan2(s.end.x - center.x);
    let two_pi = 2.0 * std::f64::consts::PI;
    let mut sweep = if !cw { (a1 - a0).rem_euclid(two_pi) } else { (a0 - a1).rem_euclid(two_pi) };
    if sweep < 1e-12 {
        sweep = two_pi;
    }
    let n = steps_for_chord_error(r, sweep);
    let mut pts = Vec::with_capacity(n + 1);
    for i in 0..=n {
        let t = i as f64 / n as f64;
        let a = if !cw { a0 + sweep * t } else { a0 - sweep * t };
        pts.push(pt(center.x + r * a.cos(), center.y + r * a.sin()));
    }
    // Keep the exact end points: they are connectivity nodes.
    pts[0] = s.start;
    pts[n] = s.end;
    pts
}

/// A closed loop of path segments as a polygon (arcs tessellated).
pub fn outline_polygon(outline: &[PathSeg]) -> Vec<Pt> {
    let mut pts = Vec::new();
    for s in outline {
        let t = tessellate_seg(s);
        pts.extend_from_slice(&t[..t.len() - 1]);
    }
    pts
}

/// Copper (or a hole) as geometry: the points within `r` of a polyline (`closed == false`;
/// one point makes a disc, two a capsule) or of a filled polygon (`closed == true`).
#[derive(Clone, Debug)]
pub struct Shape {
    pub pts: Vec<Pt>,
    pub r: f64,
    pub closed: bool,
    /// minx, miny, maxx, maxy, radius included.
    pub bb: [f64; 4],
}

impl Shape {
    pub fn new(pts: Vec<Pt>, r: f64, closed: bool) -> Shape {
        let mut bb = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        for p in &pts {
            bb[0] = bb[0].min(p.x - r);
            bb[1] = bb[1].min(p.y - r);
            bb[2] = bb[2].max(p.x + r);
            bb[3] = bb[3].max(p.y + r);
        }
        let closed = closed && pts.len() >= 3;
        Shape { pts, r, closed, bb }
    }

    pub fn disc(c: Pt, r: f64) -> Shape {
        Shape::new(vec![c], r, false)
    }

    pub fn capsule(a: Pt, b: Pt, r: f64) -> Shape {
        if dist(a, b) < 1e-9 {
            Shape::disc(a, r)
        } else {
            Shape::new(vec![a, b], r, false)
        }
    }

    fn edge_count(&self) -> usize {
        if self.closed {
            self.pts.len()
        } else {
            self.pts.len().saturating_sub(1)
        }
    }

    fn edge(&self, i: usize) -> (Pt, Pt) {
        (self.pts[i], self.pts[(i + 1) % self.pts.len()])
    }

    /// Distance from a point to the shape, 0 inside.
    pub fn dist_pt(&self, p: Pt) -> f64 {
        if self.pts.is_empty() {
            return f64::INFINITY;
        }
        if self.closed && point_in_polygon(p, &self.pts) {
            return 0.0;
        }
        let mut d = f64::INFINITY;
        if self.pts.len() == 1 {
            d = dist(p, self.pts[0]);
        }
        for i in 0..self.edge_count() {
            let (a, b) = self.edge(i);
            d = d.min(pt_seg_dist(p, a, b));
        }
        (d - self.r).max(0.0)
    }

    /// Distance from the segment a-b to the shape, 0 when they touch or overlap.
    pub fn dist_seg(&self, a: Pt, b: Pt) -> f64 {
        if self.pts.is_empty() {
            return f64::INFINITY;
        }
        if self.closed && point_in_polygon(a, &self.pts) {
            return 0.0;
        }
        let mut d = f64::INFINITY;
        if self.pts.len() == 1 {
            d = pt_seg_dist(self.pts[0], a, b);
        }
        for i in 0..self.edge_count() {
            let (c, e) = self.edge(i);
            d = d.min(seg_seg_dist(a, b, c, e));
        }
        (d - self.r).max(0.0)
    }

    /// Distance between two shapes, 0 when they touch or overlap.
    pub fn dist_shape(&self, o: &Shape) -> f64 {
        if self.pts.is_empty() || o.pts.is_empty() {
            return f64::INFINITY;
        }
        if (self.closed && point_in_polygon(o.pts[0], &self.pts)) || (o.closed && point_in_polygon(self.pts[0], &o.pts)) {
            return 0.0;
        }
        let mut d = f64::INFINITY;
        if self.pts.len() == 1 {
            return (o.dist_pt(self.pts[0]) - self.r).max(0.0);
        }
        for i in 0..self.edge_count() {
            let (a, b) = self.edge(i);
            d = d.min(o.dist_seg(a, b));
        }
        (d - self.r).max(0.0)
    }

    /// Does the shape's bounding box, grown by `m`, reach the box (x0, y0, x1, y1)?
    pub fn near_box(&self, m: f64, b: [f64; 4]) -> bool {
        !(self.bb[2] + m < b[0] || self.bb[0] - m > b[2] || self.bb[3] + m < b[1] || self.bb[1] - m > b[3])
    }
}
