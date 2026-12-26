//! Runs the remote mode of the MCP server on Fastly Compute, with QuickJS as the JavaScript engine.
//!
//! The server starts at build time, and its memory is then saved into the module.
//! That way, a request doesn't have to wait for it to start.

mod crypto;
mod engine;
mod fast;
mod host;
mod memory;
mod net;
mod sandbox;
mod text;

#[unsafe(no_mangle)]
pub extern "C" fn compile() {
    engine::compile();
}

#[unsafe(export_name = "wizer-initialize")]
pub extern "C" fn initialize() {
    engine::load();
}

fn main() {
    // Without this, Fastly drops everything we log.
    fastly::init();
    engine::serve();
}
