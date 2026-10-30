//! Code generation for 64-bit instructions.
//!
//! The 16- and 32-bit code generator is mostly produced from x86_table.js and keeps the eight
//! general purpose registers in wasm locals for the whole module. Neither carries over: the table
//! knows nothing of rex prefixes, and the locals are 32 bits wide, so a 64-bit module keeps every
//! register in memory and reads and writes it there.
//!
//! An instruction with no generator of its own here is compiled as a call to the interpreter for
//! that one instruction (`jit_interpret64`), which reports whether execution carried on where the
//! analysis said it would. When it did not - a fault was delivered, rep stopped part way, the
//! instruction jumped, or it wrote to code - the module exits and the main loop takes over from
//! wherever the interpreter left the instruction pointer.

use crate::analysis64::{self, Kind};
use crate::codegen;
use crate::jit::JitContext;

pub fn jit_instruction64(ctx: &mut JitContext, _instr_flags: &mut u32) {
    let start = ctx.cpu.eip;
    let decoded = analysis64::decode(ctx.cpu);
    let end = ctx.cpu.eip;
    match decoded.kind {
        // The block this ends does the branching itself, from the analysis
        Kind::Relative { .. } => {},
        Kind::Unsupported => {
            dbg_assert!(false, "an unsupported instruction made it into a block");
        },
        Kind::Normal | Kind::Exit { .. } => gen_interpret(ctx, start, end),
    }
}

/// Run the instruction between these two physical addresses through the interpreter, and leave
/// the module unless it ended up at `end`.
fn gen_interpret(ctx: &mut JitContext, start: u32, end: u32) {
    ctx.builder.const_i32(start as i32 & 0xFFF);
    ctx.builder.const_i32(end as i32 & 0xFFF);
    ctx.builder.call_fn2_ret("jit_interpret64");
    if cfg!(feature = "profiler") {
        ctx.builder.if_void();
        codegen::gen_debug_track_jit_exit(ctx.builder, start);
        ctx.builder.br(ctx.exit_label);
        ctx.builder.block_end();
    }
    else {
        ctx.builder.br_if(ctx.exit_label);
    }
}
