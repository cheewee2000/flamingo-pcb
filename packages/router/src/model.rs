//! The Flamingo board document and the request/response contract, as serde types.
//! Every field is optional on input: older boards lack fields, and unknown fields are ignored.

use serde::{Deserialize, Deserializer, Serialize};

/// Accept `null` as "absent".
fn nd<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

#[derive(Deserialize, Serialize, Clone, Copy, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct PathSeg {
    #[serde(rename = "type", deserialize_with = "nd")]
    pub kind: String,
    pub start: Pt,
    pub end: Pt,
    pub center: Option<Pt>,
    pub cw: Option<bool>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Size {
    pub w: f64,
    pub h: f64,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct PadDrill {
    pub diameter: f64,
    pub slot_length: Option<f64>,
    pub plated: Option<bool>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Pad {
    #[serde(deserialize_with = "nd")]
    pub number: String,
    #[serde(deserialize_with = "nd")]
    pub shape: String,
    pub at: Pt,
    #[serde(deserialize_with = "nd")]
    pub rotation: f64,
    pub size: Size,
    pub polygon: Option<Vec<Pt>>,
    pub drill: Option<PadDrill>,
    #[serde(deserialize_with = "nd")]
    pub layer: String,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct FootprintHole {
    pub at: Pt,
    pub drill: f64,
    pub slot_length: Option<f64>,
    pub rotation: Option<f64>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Footprint {
    #[serde(deserialize_with = "nd")]
    pub pads: Vec<Pad>,
    #[serde(deserialize_with = "nd")]
    pub holes: Vec<FootprintHole>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Component {
    #[serde(deserialize_with = "nd")]
    pub refdes: String,
    pub footprint: Footprint,
    pub at: Pt,
    #[serde(deserialize_with = "nd")]
    pub rotation: f64,
    #[serde(deserialize_with = "nd")]
    pub side: String,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Net {
    #[serde(deserialize_with = "nd")]
    pub name: String,
    #[serde(deserialize_with = "nd")]
    pub class: String,
    #[serde(deserialize_with = "nd")]
    pub pins: Vec<String>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct NetClass {
    #[serde(deserialize_with = "nd")]
    pub name: String,
    pub track_width: Option<f64>,
    pub clearance: Option<f64>,
    pub via_drill: Option<f64>,
    pub via_diameter: Option<f64>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Track {
    #[serde(deserialize_with = "nd")]
    pub layer: String,
    #[serde(deserialize_with = "nd")]
    pub width: f64,
    #[serde(deserialize_with = "nd")]
    pub net: String,
    pub seg: PathSeg,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Via {
    pub at: Pt,
    #[serde(deserialize_with = "nd")]
    pub drill: f64,
    #[serde(deserialize_with = "nd")]
    pub diameter: f64,
    #[serde(deserialize_with = "nd")]
    pub net: String,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Zone {
    #[serde(deserialize_with = "nd")]
    pub layer: String,
    #[serde(deserialize_with = "nd")]
    pub net: String,
    pub fill: Option<Vec<Vec<Pt>>>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct KeepoutFlags {
    pub copper: Option<bool>,
    pub via: Option<bool>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default)]
pub struct Keepout {
    /// "all" or a list of layer names.
    pub layers: serde_json::Value,
    #[serde(deserialize_with = "nd")]
    pub polygon: Vec<Pt>,
    pub keepout: KeepoutFlags,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct MountingHole {
    pub at: Pt,
    #[serde(deserialize_with = "nd")]
    pub drill: f64,
    #[serde(deserialize_with = "nd")]
    pub pad_diameter: f64,
    pub slot_length: Option<f64>,
    pub rotation: Option<f64>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Board {
    pub copper_layers: Option<u32>,
    #[serde(deserialize_with = "nd")]
    pub outline: Vec<PathSeg>,
    #[serde(deserialize_with = "nd")]
    pub keepouts: Vec<Keepout>,
    #[serde(deserialize_with = "nd")]
    pub holes: Vec<MountingHole>,
    #[serde(deserialize_with = "nd")]
    pub components: Vec<Component>,
    #[serde(deserialize_with = "nd")]
    pub nets: Vec<Net>,
    #[serde(deserialize_with = "nd")]
    pub net_classes: Vec<NetClass>,
    #[serde(deserialize_with = "nd")]
    pub tracks: Vec<Track>,
    #[serde(deserialize_with = "nd")]
    pub vias: Vec<Via>,
    #[serde(deserialize_with = "nd")]
    pub zones: Vec<Zone>,
}

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Request {
    pub board: Option<Board>,
    pub nets: Option<Vec<String>>,
    pub layers: Option<Vec<String>>,
    pub width: Option<f64>,
    pub via_drill: Option<f64>,
    pub via_diameter: Option<f64>,
    pub clearance: Option<f64>,
    pub slack: Option<f64>,
    pub edge_clearance: Option<f64>,
    pub grid: Option<f64>,
    pub time_limit_ms: Option<f64>,
    pub node_limit: Option<f64>,
    pub threads: Option<f64>,
}

// ---------------------------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct OutSeg {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub start: Pt,
    pub end: Pt,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct OutTrack {
    pub layer: String,
    pub width: f64,
    pub net: String,
    pub seg: OutSeg,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct OutVia {
    pub at: Pt,
    pub drill: f64,
    pub diameter: f64,
    pub net: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Nearest {
    pub x: f64,
    pub y: f64,
    pub layer: String,
    pub distance: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Failure {
    pub pin: String,
    pub from: Pt,
    pub reason: String,
    pub detail: String,
    pub nearest: Nearest,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetReport {
    pub net: String,
    pub status: String,
    pub groups_before: usize,
    pub groups_after: usize,
    pub joins: usize,
    pub failures: Vec<Failure>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub ms: u64,
    pub nodes_expanded: u64,
    pub threads: usize,
    pub timed_out: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Response {
    pub tracks: Vec<OutTrack>,
    pub vias: Vec<OutVia>,
    pub nets: Vec<NetReport>,
    pub stats: Stats,
}
