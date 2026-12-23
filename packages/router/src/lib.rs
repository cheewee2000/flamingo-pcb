//! flamingo-router: joins each requested net's disconnected copper groups on a Flamingo board.
//! See README.md for the JSON contract.

pub mod geom;
pub mod model;
pub mod route;
pub mod search;
pub mod world;

pub use model::{Request, Response};
pub use route::route;

/// Parse a JSON request and run it. Err is a malformed request.
pub fn route_json(input: &str) -> Result<Response, String> {
    let req: Request = serde_json::from_str(input).map_err(|e| format!("invalid request JSON: {e}"))?;
    route(&req)
}
