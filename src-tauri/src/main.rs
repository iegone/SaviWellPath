#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct StationPair {
    pub md1: f64, pub inc1: f64, pub az1: f64,
    pub md2: f64, pub inc2: f64, pub az2: f64,
}
#[derive(Debug, Serialize)]
pub struct MinCurvResult { pub dogleg_deg: f64, pub dls_deg_per_30m: f64, pub rf: f64 }

fn deg2rad(x:f64)->f64{x*std::f64::consts::PI/180.0}
fn rad2deg(x:f64)->f64{x*180.0/std::f64::consts::PI}

fn min_curvature(p:&StationPair)->MinCurvResult{
  let dmd = p.md2 - p.md1;
  let (i1,i2,a1,a2) = (deg2rad(p.inc1),deg2rad(p.inc2),deg2rad(p.az1),deg2rad(p.az2));
  let ct = (i1.cos()*i2.cos()) + (i1.sin()*i2.sin()*(a2-a1).cos());
  let theta = ct.clamp(-1.0,1.0).acos();
  let rf = if theta.abs()<1e-12 {1.0} else {(2.0/theta)*(theta/2.0).tan()};
  let dls = if dmd.abs()<1e-9 {0.0} else { theta/dmd };
  MinCurvResult{ dogleg_deg: rad2deg(theta), dls_deg_per_30m: rad2deg(dls)*30.0, rf }
}

#[tauri::command]
fn compute_min_curvature(pair: StationPair)->MinCurvResult{ min_curvature(&pair) }

fn main() {
  tauri::Builder::default()
    .invoke_handler(tauri::generate_handler![compute_min_curvature])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
