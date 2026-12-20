//! plugin-glm 0.10.2 Rust scheduler core (napi-rs).
//! - schedulerPreflight: multi-threaded single-pass read + SHA-256 + KB rectification scan.
//! - schedulerPlan: priority aging / queue metrics / selection plan for the scheduler tick.

use napi_derive::napi;

pub mod core;

#[napi(js_name = "schedulerPreflight")]
pub fn scheduler_preflight(input: String) -> napi::Result<String> {
    crate::core::preflight(&input).map_err(napi::Error::from_reason)
}

#[napi(js_name = "schedulerPlan")]
pub fn scheduler_plan(input: String) -> napi::Result<String> {
    crate::core::plan_schedule(&input).map_err(napi::Error::from_reason)
}
