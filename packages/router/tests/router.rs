//! Behaviour tests on small synthetic boards. Distances are measured with the exact helpers in
//! this file, which share no code with the crate's geometry or its grid.

use flamingo_router::model::{OutTrack, Response};
use flamingo_router::route_json;
use serde_json::{json, Value};

// ---------------------------------------------------------------------------------------------
// Independent exact geometry
// ---------------------------------------------------------------------------------------------

type P = (f64, f64);

fn pt_seg(p: P, a: P, b: P) -> f64 {
    let (vx, vy) = (b.0 - a.0, b.1 - a.1);
    let l2 = vx * vx + vy * vy;
    let t = if l2 == 0.0 { 0.0 } else { (((p.0 - a.0) * vx + (p.1 - a.1) * vy) / l2).max(0.0).min(1.0) };
    ((p.0 - a.0 - t * vx).powi(2) + (p.1 - a.1 - t * vy).powi(2)).sqrt()
}

fn side(a: P, b: P, c: P) -> f64 {
    (b.0 - a.0) * (c.1 - a.1) - (b.1 - a.1) * (c.0 - a.0)
}

fn seg_seg(a: P, b: P, c: P, d: P) -> f64 {
    if side(a, b, c) * side(a, b, d) < 0.0 && side(c, d, a) * side(c, d, b) < 0.0 {
        return 0.0;
    }
    pt_seg(a, c, d).min(pt_seg(b, c, d)).min(pt_seg(c, a, b)).min(pt_seg(d, a, b))
}

/// Distance from segment a-b to the polygon's area (0 when it touches or enters it).
fn seg_poly(a: P, b: P, poly: &[P]) -> f64 {
    let inside = |p: P| {
        let mut c = false;
        let n = poly.len();
        for i in 0..n {
            let (p1, p2) = (poly[i], poly[(i + 1) % n]);
            if (p1.1 > p.1) != (p2.1 > p.1) && p.0 < (p2.0 - p1.0) * (p.1 - p1.1) / (p2.1 - p1.1) + p1.0 {
                c = !c;
            }
        }
        c
    };
    if inside(a) || inside(b) {
        return 0.0;
    }
    (0..poly.len()).map(|i| seg_seg(a, b, poly[i], poly[(i + 1) % poly.len()])).fold(f64::INFINITY, f64::min)
}

fn rect(cx: f64, cy: f64, w: f64, h: f64) -> Vec<P> {
    vec![(cx - w / 2.0, cy - h / 2.0), (cx + w / 2.0, cy - h / 2.0), (cx + w / 2.0, cy + h / 2.0), (cx - w / 2.0, cy + h / 2.0)]
}

fn ends(t: &OutTrack) -> (P, P) {
    ((t.seg.start.x, t.seg.start.y), (t.seg.end.x, t.seg.end.y))
}

// ---------------------------------------------------------------------------------------------
// Board builders
// ---------------------------------------------------------------------------------------------

fn board(layers: u32, w: f64, h: f64) -> Value {
    let c = [(0.0, 0.0), (w, 0.0), (w, h), (0.0, h)];
    let outline: Vec<Value> = (0..4).map(|i| json!({"type":"line","start":{"x":c[i].0,"y":c[i].1},"end":{"x":c[(i+1)%4].0,"y":c[(i+1)%4].1}})).collect();
    json!({
        "formatVersion": 1, "name": "t", "copperLayers": layers, "outline": outline,
        "keepouts": [], "holes": [], "components": [], "nets": [], "tracks": [], "vias": [], "zones": [],
        "netClasses": [{"name":"default","trackWidth":0.25,"clearance":0.2,"viaDrill":0.3,"viaDiameter":0.6}],
        "rules": "jlcpcb-4l"
    })
}

/// One-pad component. shape "rect" SMD, or a round through-hole pad when drill > 0.
fn part(b: &mut Value, refdes: &str, x: f64, y: f64, w: f64, h: f64, side: &str, drill: f64) {
    let mut pad = json!({"number":"1","shape": if drill > 0.0 {"circle"} else {"rect"},"at":{"x":0,"y":0},"rotation":0,
        "size":{"w":w,"h":h},"layer": if drill > 0.0 {"through"} else {"top"}});
    if drill > 0.0 {
        pad["drill"] = json!({"diameter": drill, "plated": true});
    }
    b["components"].as_array_mut().unwrap().push(json!({"refdes":refdes,"lcsc":"","at":{"x":x,"y":y},"rotation":0,"side":side,
        "fields":{},"footprint":{"name":"p","lcsc":"","pads":[pad],"silk":[],"courtyard":[]}}));
}

fn net(b: &mut Value, name: &str, pins: &[&str]) {
    b["nets"].as_array_mut().unwrap().push(json!({"name":name,"class":"default","pins":pins}));
}

fn track(b: &mut Value, net: &str, layer: &str, a: P, c: P, w: f64) {
    b["tracks"].as_array_mut().unwrap().push(json!({"id":"t","layer":layer,"width":w,"net":net,
        "seg":{"type":"line","start":{"x":a.0,"y":a.1},"end":{"x":c.0,"y":c.1}}}));
}

fn via(b: &mut Value, net: &str, at: P) {
    b["vias"].as_array_mut().unwrap().push(json!({"id":"v","at":{"x":at.0,"y":at.1},"drill":0.3,"diameter":0.6,"net":net}));
}

fn keepout(b: &mut Value, poly: &[P], copper: bool, via: bool) {
    let pts: Vec<Value> = poly.iter().map(|p| json!({"x":p.0,"y":p.1})).collect();
    b["keepouts"].as_array_mut().unwrap().push(json!({"id":"k","layers":"all","polygon":pts,"keepout":{"copper":copper,"via":via,"pour":false}}));
}

fn run(req: Value) -> Response {
    route_json(&req.to_string()).expect("request accepted")
}

fn status<'a>(r: &'a Response, net: &str) -> &'a str {
    &r.nets.iter().find(|n| n.net == net).unwrap().status
}

const L4: [&str; 4] = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"];

// ---------------------------------------------------------------------------------------------
// 1. Clearance to pad, track, via, hole and keepout, on every layer
// ---------------------------------------------------------------------------------------------

#[test]
fn clearance_to_every_obstacle_kind_on_every_layer() {
    // One obstacle at a time, dead centre between two through-hole pads, so the shortest route
    // has to graze it. Each case gives the measured gap (copper edge to obstacle) and what it must be.
    for layer in L4 {
        for kind in ["pad", "track", "via", "hole", "keepout"] {
            let mut b = board(4, 12.0, 8.0);
            part(&mut b, "A1", 2.0, 4.0, 1.2, 1.2, "top", 0.6);
            part(&mut b, "A2", 10.0, 4.0, 1.2, 1.2, "top", 0.6);
            net(&mut b, "A", &["A1.1", "A2.1"]);
            net(&mut b, "B", &["B1.1"]);
            let ko = rect(6.0, 4.0, 1.0, 1.6);
            let pad = rect(6.0, 4.0, 0.8, 1.4);
            match kind {
                // An SMD pad is on one outer layer only; a through pad is on all of them.
                "pad" if layer == "F.Cu" => part(&mut b, "B1", 6.0, 4.0, 0.8, 1.4, "top", 0.0),
                "pad" if layer == "B.Cu" => part(&mut b, "B1", 6.0, 4.0, 0.8, 1.4, "bottom", 0.0),
                "pad" => part(&mut b, "B1", 6.0, 4.0, 1.0, 1.0, "top", 0.5),
                "track" => track(&mut b, "B", layer, (6.0, 3.3), (6.0, 4.7), 0.3),
                "via" => via(&mut b, "B", (6.0, 4.0)),
                "hole" => b["holes"] = json!([{"id":"h","at":{"x":6.0,"y":4.0},"drill":1.0,"padDiameter":1.0,"plated":false}]),
                _ => keepout(&mut b, &ko, true, true),
            }
            let r = run(json!({"board": b, "nets": ["A"], "layers": [layer]}));
            assert_eq!(status(&r, "A"), "complete", "{kind} on {layer}: {:?}", r.nets);
            assert!(r.vias.is_empty());
            assert!(r.tracks.len() >= 2, "{kind} on {layer}: the route has to bend round the obstacle");
            let hw = 0.125;
            let mut gap = f64::INFINITY;
            for t in &r.tracks {
                assert_eq!((t.layer.as_str(), t.width), (layer, 0.25));
                let (a, c) = ends(t);
                let d = match kind {
                    "pad" if layer == "F.Cu" || layer == "B.Cu" => seg_poly(a, c, &pad),
                    "pad" => pt_seg((6.0, 4.0), a, c) - 0.5,
                    "track" => seg_seg(a, c, (6.0, 3.3), (6.0, 4.7)) - 0.15,
                    "via" => pt_seg((6.0, 4.0), a, c) - 0.3,
                    "hole" => pt_seg((6.0, 4.0), a, c) - 0.5,
                    _ => seg_poly(a, c, &ko),
                };
                gap = gap.min(d - hw);
            }
            let need = if kind == "keepout" { 0.0 } else { 0.2 };
            assert!(gap >= need - 1e-9, "{kind} on {layer}: gap {gap}, need {need}");
            assert!(gap < need + 0.2, "{kind} on {layer}: the route should graze the obstacle, gap {gap}");
        }
    }
}

#[test]
fn tracks_on_other_layers_do_not_block() {
    // The other net's track is on In1.Cu; a route on F.Cu goes straight over it.
    let mut b = board(4, 20.0, 10.0);
    part(&mut b, "A1", 2.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "A2", 18.0, 5.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "A", &["A1.1", "A2.1"]);
    net(&mut b, "B", &[]);
    track(&mut b, "B", "In1.Cu", (10.0, 1.0), (10.0, 9.0), 0.3);
    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu"]}));
    assert_eq!(status(&r, "A"), "complete");
    assert_eq!(r.tracks.len(), 1, "{:?}", r.tracks);
}

// ---------------------------------------------------------------------------------------------
// 2. Vias: inner-layer copper of another net, via keepouts
// ---------------------------------------------------------------------------------------------

fn via_board(slab: bool) -> Value {
    let mut b = board(4, 20.0, 10.0);
    part(&mut b, "A1", 3.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "A2", 16.0, 5.0, 1.0, 1.0, "bottom", 0.0);
    net(&mut b, "A", &["A1.1", "A2.1"]);
    net(&mut b, "B", &[]);
    if slab {
        // A 4 mm wide In2.Cu track of another net: covers x 0..10, y 3..7 under the top pad.
        track(&mut b, "B", "In2.Cu", (2.0, 5.0), (8.0, 5.0), 4.0);
    }
    b
}

#[test]
fn via_is_kept_off_inner_layer_copper_of_another_net() {
    let free = run(json!({"board": via_board(false), "nets": ["A"], "layers": ["F.Cu", "B.Cu"]}));
    assert_eq!(status(&free, "A"), "complete");
    assert_eq!(free.vias.len(), 1);
    let v0 = free.vias[0].at;
    let over_slab = pt_seg((v0.x, v0.y), (2.0, 5.0), (8.0, 5.0)) < 2.0;
    assert!(over_slab, "without the slab the via is dropped by the pad, at {v0:?}");

    let r = run(json!({"board": via_board(true), "nets": ["A"], "layers": ["F.Cu", "B.Cu"]}));
    assert_eq!(status(&r, "A"), "complete");
    assert_eq!(r.vias.len(), 1);
    let v = r.vias[0].at;
    let gap = pt_seg((v.x, v.y), (2.0, 5.0), (8.0, 5.0)) - 2.0 - 0.3;
    assert!(gap >= 0.2 - 1e-9, "via copper is {gap} mm from the In2.Cu track of another net");
    // The tracks themselves are free to cross above and below the slab.
    assert!(r.tracks.iter().all(|t| t.layer == "F.Cu" || t.layer == "B.Cu"));
}

#[test]
fn via_keepouts_are_respected() {
    let mut b = via_board(true);
    // Vias banned (tracks allowed) over the whole right part of the board.
    let ko = [(9.5, -1.0), (21.0, -1.0), (21.0, 11.0), (9.5, 11.0)];
    keepout(&mut b, &ko, false, true);
    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu", "B.Cu"]}));
    assert_eq!(status(&r, "A"), "complete", "{:?}", r.nets);
    assert_eq!(r.vias.len(), 1);
    let v = r.vias[0].at;
    assert!(v.x + 0.3 <= 9.5 + 1e-9, "via at {v:?} is in the via keepout");
    assert!(pt_seg((v.x, v.y), (2.0, 5.0), (8.0, 5.0)) - 2.0 - 0.3 >= 0.2 - 1e-9);

    // With vias banned everywhere there is no way down: an honest failure with a nearest approach.
    let mut b = via_board(false);
    keepout(&mut b, &[(-1.0, -1.0), (21.0, -1.0), (21.0, 11.0), (-1.0, 11.0)], false, true);
    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu", "B.Cu"]}));
    let n = &r.nets[0];
    assert_eq!(n.status, "incomplete");
    assert!(r.tracks.is_empty() && r.vias.is_empty());
    assert_eq!(n.failures.len(), 1);
    assert_eq!(n.failures[0].reason, "no-path");
    assert!(n.failures[0].nearest.distance < 1.0, "the search reaches the spot above the pad: {:?}", n.failures[0]);
}

// ---------------------------------------------------------------------------------------------
// 3. Pours count as connections
// ---------------------------------------------------------------------------------------------

fn pour_board() -> Value {
    let mut b = board(2, 20.0, 10.0);
    part(&mut b, "P1", 2.0, 2.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "P2", 8.0, 8.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "GND", &["P1.1", "P2.1"]);
    // Fill: a 10 x 10 square with a knockout square round (5, 5), as winding-encoded rings.
    b["zones"] = json!([{"id":"z","layer":"F.Cu","net":"GND","polygon":[],"clearance":0.2,"minWidth":0.2,"thermal":{"gap":0.2,"spokeWidth":0.3},
        "fill":[[{"x":0.5,"y":0.5},{"x":10,"y":0.5},{"x":10,"y":9.5},{"x":0.5,"y":9.5}],
                [{"x":4,"y":4},{"x":4,"y":6},{"x":6,"y":6},{"x":6,"y":4}]]}]);
    b
}

fn in_pour(p: P, inset: f64) -> bool {
    let outer = p.0 >= 0.5 + inset && p.0 <= 10.0 - inset && p.1 >= 0.5 + inset && p.1 <= 9.5 - inset;
    let knock = p.0 > 4.0 - inset && p.0 < 6.0 + inset && p.1 > 4.0 - inset && p.1 < 6.0 + inset;
    outer && !knock
}

#[test]
fn pads_joined_by_a_pour_are_already_complete() {
    let r = run(json!({"board": pour_board(), "nets": ["GND"]}));
    assert_eq!(status(&r, "GND"), "already-complete");
    assert_eq!((r.nets[0].groups_before, r.nets[0].groups_after, r.nets[0].joins), (1, 1, 0));
    assert!(r.tracks.is_empty() && r.vias.is_empty());

    // The same zone with no fill joins nothing.
    let mut b = pour_board();
    b["zones"][0].as_object_mut().unwrap().remove("fill");
    let r = run(json!({"board": b, "nets": ["GND"]}));
    assert_eq!(r.nets[0].groups_before, 2);
    assert_eq!(status(&r, "GND"), "complete");
}

#[test]
fn two_islands_of_one_pour_are_two_conductors() {
    // The same zone, its fill cut into a left and a right island (as a track
    // across the pour leaves it): a pad in each is NOT joined by the pour.
    let mut b = board(2, 20.0, 10.0);
    part(&mut b, "P1", 2.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "P2", 12.0, 5.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "GND", &["P1.1", "P2.1"]);
    b["zones"] = json!([{"id":"z","layer":"F.Cu","net":"GND","polygon":[],"clearance":0.2,"minWidth":0.2,"thermal":{"gap":0.2,"spokeWidth":0.3},
        "fill":[[{"x":0.5,"y":0.5},{"x":6,"y":0.5},{"x":6,"y":9.5},{"x":0.5,"y":9.5}],
                [{"x":8,"y":0.5},{"x":19.5,"y":0.5},{"x":19.5,"y":9.5},{"x":8,"y":9.5}]]}]);
    let r = run(json!({"board": b, "nets": ["GND"]}));
    assert_eq!(r.nets[0].groups_before, 2);
    assert_eq!(status(&r, "GND"), "complete");
    assert!(!r.tracks.is_empty());
}

#[test]
fn a_pad_outside_the_fill_is_joined_into_it() {
    let mut b = pour_board();
    part(&mut b, "P3", 15.0, 5.0, 1.0, 1.0, "top", 0.0);
    b["nets"][0]["pins"] = json!(["P1.1", "P2.1", "P3.1"]);
    let r = run(json!({"board": b, "nets": ["GND"]}));
    assert_eq!(status(&r, "GND"), "complete");
    assert_eq!((r.nets[0].groups_before, r.nets[0].groups_after), (2, 1));
    let last = ends(r.tracks.last().unwrap()).1;
    let on_node = [(2.0, 2.0), (8.0, 8.0)].iter().any(|n| (n.0 - last.0).hypot(n.1 - last.1) <= 0.01);
    assert!(on_node || in_pour(last, 0.125 + 0.1 - 1e-9), "the join ends at {last:?}: neither a node nor safely inside the fill");
    assert_eq!(ends(&r.tracks[0]).0, (15.0, 5.0));
}

#[test]
fn a_pad_in_a_knockout_or_on_the_other_side_is_not_joined_by_the_pour() {
    // Inside the knockout ring: even-odd says not in the fill.
    let mut b = pour_board();
    part(&mut b, "P3", 5.0, 5.0, 0.6, 0.6, "top", 0.0);
    b["nets"][0]["pins"] = json!(["P1.1", "P2.1", "P3.1"]);
    let r = run(json!({"board": b, "nets": ["GND"]}));
    assert_eq!(r.nets[0].groups_before, 2);
    assert_eq!(status(&r, "GND"), "complete");

    // A bottom-side pad under the F.Cu pour: joined by a via dropped into the pour.
    let mut b = pour_board();
    part(&mut b, "P4", 3.0, 7.0, 1.0, 1.0, "bottom", 0.0);
    b["nets"][0]["pins"] = json!(["P1.1", "P2.1", "P4.1"]);
    let r = run(json!({"board": b, "nets": ["GND"]}));
    assert_eq!(r.nets[0].groups_before, 2);
    assert_eq!(status(&r, "GND"), "complete", "{:?}", r.nets);
    assert_eq!(r.vias.len(), 1);
    let v = r.vias[0].at;
    assert!(in_pour((v.x, v.y), 0.3 + 0.1 - 1e-9), "via at {v:?} is not safely inside the fill");
    assert!(r.tracks.iter().all(|t| t.layer == "B.Cu"));
}

// ---------------------------------------------------------------------------------------------
// 4. Same output on any thread count
// ---------------------------------------------------------------------------------------------

fn busy_board() -> (Value, Vec<String>) {
    let mut b = board(4, 60.0, 60.0);
    let mut seed = 12345u64;
    let mut rnd = move || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        ((seed >> 33) % 1000) as f64 / 1000.0
    };
    let mut names = Vec::new();
    let mut used: Vec<P> = Vec::new();
    let mut place = |rnd: &mut dyn FnMut() -> f64| loop {
        let p = (3.0 + (rnd() * 54.0 * 4.0).round() / 4.0, 3.0 + (rnd() * 54.0 * 4.0).round() / 4.0);
        if used.iter().all(|u| (u.0 - p.0).hypot(u.1 - p.1) > 2.5) {
            used.push(p);
            return p;
        }
    };
    for i in 0..14 {
        let name = format!("N{i}");
        let mut pins = Vec::new();
        for k in 0..3 {
            let p = place(&mut rnd);
            let refdes = format!("R{i}_{k}");
            part(&mut b, &refdes, p.0, p.1, 0.9, 0.6, if (i + k) % 5 == 0 { "bottom" } else { "top" }, 0.0);
            pins.push(format!("{refdes}.1"));
        }
        let pins: Vec<&str> = pins.iter().map(|s| s.as_str()).collect();
        net(&mut b, &name, &pins);
        names.push(name);
    }
    (b, names)
}

#[test]
fn output_is_identical_across_thread_counts() {
    let (b, names) = busy_board();
    let mut outs = Vec::new();
    for threads in [1, 2, 8] {
        let mut r = run(json!({"board": b, "nets": names, "threads": threads}));
        assert_eq!(r.stats.threads, threads);
        assert!(!r.stats.timed_out);
        r.stats.ms = 0;
        r.stats.threads = 0;
        outs.push(serde_json::to_string(&r).unwrap());
    }
    assert_eq!(outs[0], outs[1]);
    assert_eq!(outs[0], outs[2]);
    let r: Value = serde_json::from_str(&outs[0]).unwrap();
    let done = r["nets"].as_array().unwrap().iter().filter(|n| n["status"] == "complete").count();
    assert_eq!(done, 14, "{}", r["nets"]);
    assert!(r["tracks"].as_array().unwrap().len() >= 28);
    // Tracks come out grouped by net, in request order.
    let order: Vec<&str> = r["tracks"].as_array().unwrap().iter().map(|t| t["net"].as_str().unwrap()).collect();
    let mut dedup = order.clone();
    dedup.dedup();
    assert_eq!(dedup, names.iter().map(|s| s.as_str()).collect::<Vec<_>>());
    // And no two nets' new copper comes closer than the clearance (they were routed in parallel).
    let tracks = r["tracks"].as_array().unwrap();
    let seg = |t: &Value| ((t["seg"]["start"]["x"].as_f64().unwrap(), t["seg"]["start"]["y"].as_f64().unwrap()), (t["seg"]["end"]["x"].as_f64().unwrap(), t["seg"]["end"]["y"].as_f64().unwrap()));
    for (i, a) in tracks.iter().enumerate() {
        for c in &tracks[..i] {
            if a["net"] != c["net"] && a["layer"] == c["layer"] {
                let (s1, s2) = (seg(a), seg(c));
                let d = seg_seg(s1.0, s1.1, s2.0, s2.1) - 0.25;
                assert!(d >= 0.2 - 1e-9, "{a} and {c} are {d} apart");
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// 5. Ordering, edge, limits, bottom side, widths
// ---------------------------------------------------------------------------------------------

#[test]
fn shortest_gap_is_joined_first() {
    let mut b = board(2, 30.0, 10.0);
    part(&mut b, "A", 2.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "B", 20.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "C", 23.0, 5.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "N", &["A.1", "B.1", "C.1"]);
    let r = run(json!({"board": b, "nets": ["N"], "layers": ["F.Cu"]}));
    assert_eq!(status(&r, "N"), "complete");
    assert_eq!((r.nets[0].groups_before, r.nets[0].groups_after, r.nets[0].joins), (3, 1, 2));
    let (a, c) = ends(&r.tracks[0]);
    let mut xs = [a.0, c.0];
    xs.sort_by(|p, q| p.partial_cmp(q).unwrap());
    assert_eq!(xs, [20.0, 23.0], "the 3 mm gap goes first, then the 18 mm one");
}

#[test]
fn board_edge_clearance_is_kept() {
    // A wall of another net forces the route down along the bottom edge.
    let mut b = board(2, 20.0, 6.0);
    part(&mut b, "A1", 3.0, 3.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "A2", 17.0, 3.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "A", &["A1.1", "A2.1"]);
    net(&mut b, "B", &[]);
    track(&mut b, "B", "F.Cu", (10.0, 1.25), (10.0, 6.5), 0.4);
    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu"], "edgeClearance": 0.4}));
    assert_eq!(status(&r, "A"), "complete", "{:?}", r.nets);
    let mut lowest = f64::INFINITY;
    for t in &r.tracks {
        let (a, c) = ends(t);
        for p in [a, c] {
            let edge = p.0.min(p.1).min(20.0 - p.0).min(6.0 - p.1) - 0.125;
            assert!(edge >= 0.4 - 1e-9, "copper {edge} mm from the board edge");
            lowest = lowest.min(edge);
        }
        assert!(seg_seg(a, c, (10.0, 1.25), (10.0, 6.5)) - 0.2 - 0.125 >= 0.2 - 1e-9);
    }
    assert!(lowest < 0.6, "the route squeezes between the wall and the edge: {lowest}");
}

#[test]
fn node_limit_and_time_limit_are_reported_with_the_nearest_approach() {
    let mut b = board(2, 40.0, 10.0);
    part(&mut b, "A1", 3.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "A2", 37.0, 5.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "A", &["A1.1", "A2.1"]);
    net(&mut b, "B", &[]);
    track(&mut b, "B", "F.Cu", (20.0, 2.0), (20.0, 8.0), 0.4); // a detour, so the search has to spread

    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu"], "nodeLimit": 60}));
    let n = &r.nets[0];
    assert_eq!(n.status, "incomplete");
    assert_eq!((n.groups_before, n.groups_after, n.joins), (2, 2, 0));
    assert_eq!(n.failures.len(), 1);
    let f = &n.failures[0];
    assert_eq!(f.reason, "node-limit");
    assert!(f.pin == "A1.1" || f.pin == "A2.1");
    assert!(f.nearest.distance > 1.0 && f.nearest.distance < 34.0, "{f:?}");
    assert_eq!(f.nearest.layer, "F.Cu");
    assert!(!r.stats.timed_out);
    assert!(r.tracks.is_empty());

    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu"], "timeLimitMs": 0}));
    let n = &r.nets[0];
    assert!(r.stats.timed_out);
    assert_eq!(n.status, "incomplete");
    assert_eq!(n.failures[0].reason, "time-limit");
    assert_eq!(n.failures[0].nearest.distance, 34.0);
    assert!(r.tracks.is_empty());

    // With room to work it completes, and expands more nodes than the limit above.
    let r = run(json!({"board": b, "nets": ["A"], "layers": ["F.Cu"]}));
    assert_eq!(status(&r, "A"), "complete");
    assert!(r.stats.nodes_expanded > 60);
}

#[test]
fn bottom_side_parts_are_mirrored_and_routed_on_the_bottom_layer() {
    let mut b = board(2, 20.0, 10.0);
    // Two-pad bottom-side part at (5, 5) rotated 90: local (+1, 0) mirrors to (-1, 0), turns to (0, -1).
    b["components"] = json!([
        {"refdes":"U1","at":{"x":5,"y":5},"rotation":90,"side":"bottom","footprint":{"pads":[
            {"number":"1","shape":"rect","at":{"x":1,"y":0},"rotation":0,"size":{"w":0.6,"h":0.6},"layer":"top"},
            {"number":"2","shape":"rect","at":{"x":-1,"y":0},"rotation":0,"size":{"w":0.6,"h":0.6},"layer":"top"}]}},
        {"refdes":"U2","at":{"x":15,"y":5},"rotation":0,"side":"bottom","footprint":{"pads":[
            {"number":"1","shape":"oval","at":{"x":1,"y":0.5},"rotation":0,"size":{"w":1.0,"h":0.6},"layer":"top"}]}}
    ]);
    net(&mut b, "N", &["U1.1", "U2.1"]);
    net(&mut b, "M", &["U1.2"]);
    let r = run(json!({"board": b, "nets": ["N"]}));
    assert_eq!(status(&r, "N"), "complete", "{:?}", r.nets);
    assert!(r.vias.is_empty());
    assert!(r.tracks.iter().all(|t| t.layer == "B.Cu"));
    let first = ends(&r.tracks[0]).0;
    let last = ends(r.tracks.last().unwrap()).1;
    let mut got = [first, last];
    got.sort_by(|p, q| p.0.partial_cmp(&q.0).unwrap());
    assert_eq!(got, [(5.0, 4.0), (14.0, 5.5)]);
}

#[test]
fn wide_joins_narrow_to_the_pad_and_land_on_wide_copper() {
    let mut b = board(2, 30.0, 12.0);
    // Stray pad 0.8 across; the rail has a wide pad far away and a thin sense stub close by.
    part(&mut b, "C1", 5.0, 6.0, 0.8, 1.0, "top", 0.0);
    part(&mut b, "J1", 25.0, 6.0, 2.0, 2.0, "top", 0.0);
    net(&mut b, "V", &["C1.1", "J1.1"]);
    track(&mut b, "V", "F.Cu", (25.0, 6.0), (9.0, 6.0), 0.2);
    let r = run(json!({"board": b, "nets": ["V"], "layers": ["F.Cu"], "width": 1.2}));
    assert_eq!(status(&r, "V"), "complete", "{:?}", r.nets);
    assert!(r.tracks.iter().all(|t| t.width == 0.8), "narrowed to the pad's short side");
    assert_eq!(ends(r.tracks.last().unwrap()).1, (25.0, 6.0), "lands on the wide pad, not on the thin stub's end");

    // With nothing wide in the rail, the thin stub is fair game.
    b["components"][1]["footprint"]["pads"][0]["size"] = json!({"w": 0.3, "h": 0.3});
    let r = run(json!({"board": b, "nets": ["V"], "layers": ["F.Cu"], "width": 1.2}));
    assert_eq!(status(&r, "V"), "complete");
    assert_eq!(ends(r.tracks.last().unwrap()).1, (9.0, 6.0));
}

#[test]
fn a_fine_pitch_pin_is_left_square_and_keeps_its_clearance() {
    // Five 0.2 x 1.0 pads at 0.4 pitch, centres off the 0.1 grid; the middle one is joined to a pad 4 mm up.
    let mut b = board(2, 12.0, 12.0);
    let xs: Vec<f64> = (0..5).map(|i| 5.2317 + 0.4 * i as f64).collect();
    for (i, x) in xs.iter().enumerate() {
        part(&mut b, &format!("Q{i}"), *x, 4.0133, 0.2, 1.0, "top", 0.0);
    }
    part(&mut b, "T", 6.0, 9.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "S", &["Q2.1", "T.1"]);
    for i in [0, 1, 3, 4] {
        net(&mut b, &format!("O{i}"), &[&format!("Q{i}.1")]);
    }
    let r = run(json!({"board": b, "nets": ["S"], "layers": ["F.Cu"]}));
    assert_eq!(status(&r, "S"), "complete", "{:?}", r.nets);
    // Whichever end the search starts from, the copper at the pin is no wider than the pin.
    let at_pin = r.tracks.iter().find(|t| [ends(t).0, ends(t).1].iter().any(|e| (e.0 - 6.032).abs() < 1e-9 && (e.1 - 4.013).abs() < 1e-9)).expect("a track ends on Q2");
    assert_eq!(at_pin.width, 0.2);
    for t in &r.tracks {
        let (a, c) = ends(t);
        for i in [0, 1, 3, 4] {
            let d = seg_poly(a, c, &rect(xs[i], 4.0133, 0.2, 1.0)) - t.width / 2.0;
            // The pads are exactly 0.2 apart and output is rounded to the micrometre, hence the 1 um.
            assert!(d >= 0.2 - 1e-3, "track {a:?}-{c:?} is {d} from pad Q{i}");
        }
    }
}

#[test]
fn arcs_slots_and_odd_requests_are_handled() {
    let mut b = board(2, 20.0, 10.0);
    part(&mut b, "A1", 3.0, 5.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "A2", 17.0, 5.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "A", &["A1.1", "A2.1"]);
    net(&mut b, "B", &[]);
    // Another net's half-circle arc track bulging across the direct line, and a slotted hole.
    b["tracks"] = json!([{"id":"a","layer":"F.Cu","width":0.3,"net":"B","locked":true,
        "seg":{"type":"arc","start":{"x":8,"y":3},"end":{"x":8,"y":7},"center":{"x":8,"y":5},"cw":false}}]);
    b["holes"] = json!([{"id":"h","at":{"x":13,"y":5},"drill":1.0,"padDiameter":1.0,"plated":false,"slotLength":3.0,"rotation":90}]);
    let r = run(json!({"board": b, "nets": ["A", "NOPE", "A"], "layers": ["F.Cu", "Bogus.Cu"]}));
    assert_eq!(r.nets.len(), 2);
    assert_eq!(status(&r, "A"), "complete");
    assert_eq!(status(&r, "NOPE"), "unknown-net");
    for t in &r.tracks {
        let (a, c) = ends(t);
        // Arc: radius 2 about (8, 5), the half with x >= 8. Sample it finely.
        let mut d = f64::INFINITY;
        for i in 0..=720 {
            let ang = -std::f64::consts::FRAC_PI_2 + std::f64::consts::PI * i as f64 / 720.0;
            d = d.min(pt_seg((8.0 + 2.0 * ang.cos(), 5.0 + 2.0 * ang.sin()), a, c));
        }
        assert!(d - 0.15 - 0.125 >= 0.2 - 0.01, "track is {} from the arc", d - 0.275);
        // Slot: centreline (13, 4)-(13, 6), radius 0.5.
        assert!(seg_seg(a, c, (13.0, 4.0), (13.0, 6.0)) - 0.5 - 0.125 >= 0.2 - 1e-9);
    }
    assert!(route_json("{\"nets\": []}").is_err());
    assert!(route_json("{\"board\": {}}").is_err());
    assert!(route_json("not json").is_err());
    let empty = run(json!({"board": {}, "nets": ["X"]}));
    assert_eq!(empty.nets[0].status, "unknown-net");
}

#[test]
fn pads_are_joined_to_drawn_copper_that_no_pad_touches_yet() {
    // A hand-drawn bus with no pad on it, and two loose pads: each pad goes to the bus, not to the other pad.
    let mut b = board(2, 30.0, 12.0);
    part(&mut b, "P1", 6.0, 3.0, 1.0, 1.0, "top", 0.0);
    part(&mut b, "P2", 24.0, 3.0, 1.0, 1.0, "top", 0.0);
    net(&mut b, "BUS", &["P1.1", "P2.1"]);
    track(&mut b, "BUS", "F.Cu", (5.0, 8.0), (25.0, 8.0), 0.5);
    let r = run(json!({"board": b, "nets": ["BUS"], "layers": ["F.Cu"]}));
    let n = &r.nets[0];
    assert_eq!((n.status.as_str(), n.groups_before, n.groups_after, n.joins), ("complete", 2, 1, 2));
    let mut landed: Vec<P> = r.tracks.iter().map(|t| ends(t).1).filter(|e| e.1 == 8.0).collect();
    landed.sort_by(|p, q| p.0.partial_cmp(&q.0).unwrap());
    assert_eq!(landed, [(5.0, 8.0), (25.0, 8.0)], "{:?}", r.tracks);
}
