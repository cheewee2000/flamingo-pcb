use std::io::{Read, Write};

fn main() {
    let mut input = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("flamingo-router: cannot read stdin: {e}");
        std::process::exit(2);
    }
    match flamingo_router::route_json(&input) {
        Ok(resp) => {
            for n in &resp.nets {
                eprintln!("flamingo-router: {} {} (groups {} -> {}, {} joins)", n.net, n.status, n.groups_before, n.groups_after, n.joins);
                for f in &n.failures {
                    eprintln!("flamingo-router:   {}: {}", f.reason, f.detail);
                }
            }
            eprintln!(
                "flamingo-router: {} tracks, {} vias, {} nodes, {} ms on {} threads{}",
                resp.tracks.len(),
                resp.vias.len(),
                resp.stats.nodes_expanded,
                resp.stats.ms,
                resp.stats.threads,
                if resp.stats.timed_out { ", TIMED OUT" } else { "" }
            );
            let out = serde_json::to_string(&resp).expect("response serialises");
            let mut so = std::io::stdout().lock();
            let _ = so.write_all(out.as_bytes());
            let _ = so.write_all(b"\n");
        }
        Err(e) => {
            eprintln!("flamingo-router: {e}");
            std::process::exit(2);
        }
    }
}
