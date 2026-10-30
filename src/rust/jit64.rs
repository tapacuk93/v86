//! Code generation for 64-bit instructions.
//!
//! The 16- and 32-bit code generator is mostly produced from x86_table.js and keeps the eight
//! general purpose registers in wasm locals for the whole module. Neither carries over: the table
//! knows nothing of rex prefixes, and the locals are 32 bits wide, so a 64-bit module keeps every
//! register in memory and reads and writes it there.
//!
//! The common instructions are generated here. Anything else is compiled as a call to the
//! interpreter for that one instruction (`jit_interpret64`), which reports whether execution
//! carried on where the analysis said it would. When it did not - a fault was delivered, rep
//! stopped part way, the instruction jumped, or it wrote to code - the module exits and the main
//! loop takes over from wherever the interpreter left the instruction pointer.
//!
//! Memory is reached through an inline tlb lookup that handles 64-bit addresses (`gen_translate`).
//! Whatever that cannot do - a miss, a fault, memory-mapped io, an access across a page boundary, a
//! write to a page with code - goes to `jit64_translate_slow`, which either answers with the host
//! address after all, or delivers the fault, or runs the whole instruction in the interpreter; in
//! the last two cases the module exits. That is safe only because generated code changes no
//! architectural state until every address an instruction uses has been translated, so an
//! instruction handed over part way has not done any of itself yet. Every generator below keeps to
//! that order.

use crate::analysis64::{self, Decoded, Kind};
use crate::codegen;
use crate::cpu::cpu::{
    tlb_data, tlb_high_tags, FLAGS_ALL, FLAG_ADJUST, FLAG_CARRY, FLAG_OVERFLOW, FLAG_SUB,
    OPSIZE_32, OPSIZE_64, OPSIZE_8, TLB_GLOBAL, TLB_HAS_CODE, TLB_HIGH_SLOTS, TLB_LOW_SLOTS,
    TLB_NO_EXEC, TLB_NO_USER, TLB_READONLY, TLB_VALID,
};
use crate::cpu::global_pointers;
use crate::jit::JitContext;
use crate::prefix::{PREFIX_66, PREFIX_67, PREFIX_F2, PREFIX_F3};
use crate::regs::ESP as RSP;
use crate::wasmgen::wasm_builder::{WasmLocal, WasmLocalI64};

const REX_W: u8 = 8;
const REX_R: u8 = 4;
const REX_X: u8 = 2;
const REX_B: u8 = 1;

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
        Kind::Call { .. } => gen_call_rel(ctx, start, end),
        Kind::Normal | Kind::Exit { .. } => {
            let i = Insn {
                d: &decoded,
                start,
                end,
            };
            if !gen_native(ctx, &i) {
                gen_interpret(ctx, start, end);
            }
        },
    }
}

/// Run the instruction between these two physical addresses through the interpreter, and leave
/// the module unless it ended up at `end`.
fn gen_interpret(ctx: &mut JitContext, start: u32, end: u32) {
    ctx.builder.const_i32(start as i32 & 0xFFF);
    ctx.builder.const_i32(end as i32 & 0xFFF);
    ctx.builder.call_fn2_ret("jit_interpret64");
    gen_exit_if(ctx, start);
}

/// Leave the module if the value on the stack is non-zero. The instruction pointer must already
/// say where execution goes next.
fn gen_exit_if(ctx: &mut JitContext, start: u32) {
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

struct Insn<'a> {
    d: &'a Decoded,
    start: u32,
    end: u32,
}

impl Insn<'_> {
    fn osize(&self) -> u32 {
        if self.d.rex & REX_W != 0 {
            64
        }
        else if self.d.prefixes & PREFIX_66 != 0 {
            16
        }
        else {
            32
        }
    }
    fn modrm(&self) -> u8 { self.d.modrm.unwrap() }
    fn is_reg_form(&self) -> bool { self.modrm() >> 6 == 3 }
    /// The modrm reg field, extended by rex.r
    fn reg(&self) -> u32 { (self.modrm() >> 3 & 7) as u32 | if self.d.rex & REX_R != 0 { 8 } else { 0 } }
    /// The modrm rm field as a register, extended by rex.b
    fn rm_reg(&self) -> u32 { (self.modrm() & 7) as u32 | if self.d.rex & REX_B != 0 { 8 } else { 0 } }
    fn group(&self) -> u8 { self.modrm() >> 3 & 7 }
    /// Where the next instruction starts, which is what rip-relative addresses count from
    fn end_low(&self) -> i32 { self.end as i32 & 0xFFF }
    /// An address size override, or a repeat prefix on something it does not belong to. Neither
    /// is generated here.
    fn has_odd_prefix(&self) -> bool {
        self.d.prefixes & (PREFIX_67 | PREFIX_F2 | PREFIX_F3) != 0
    }
}

fn gen_native(ctx: &mut JitContext, i: &Insn) -> bool {
    let d = i.d;
    if i.has_odd_prefix() {
        return false;
    }
    let wide = i.osize() != 16;
    match d.opcode {
        // add, or, and, sub, xor, cmp: r/m, r and r, r/m
        0x01 | 0x09 | 0x21 | 0x29 | 0x31 | 0x39 | 0x03 | 0x0B | 0x23 | 0x2B | 0x33 | 0x3B
            if wide =>
        {
            let op = alu_op(d.opcode >> 3);
            if d.opcode & 2 == 0 {
                gen_alu_rm_src(ctx, i, op, Src::Reg(i.reg()), true);
            }
            else {
                gen_alu_reg_dst(ctx, i, op, i.reg());
            }
            true
        },
        // test r/m, r
        0x85 if wide => {
            gen_alu_rm_src(ctx, i, Alu::Test, Src::Reg(i.reg()), false);
            true
        },
        // op rax, imm32
        0x05 | 0x0D | 0x25 | 0x2D | 0x35 | 0x3D if wide => {
            gen_alu_reg_imm(ctx, i, alu_op(d.opcode >> 3), 0, d.imm);
            true
        },
        0xA9 if wide => {
            gen_alu_reg_imm(ctx, i, Alu::Test, 0, d.imm);
            true
        },
        // group 1 with an immediate, less adc and sbb
        0x81 | 0x83 if wide && !matches!(i.group(), 2 | 3) => {
            let op = alu_op(i.group() as u32);
            gen_alu_rm_src(ctx, i, op, Src::Imm(d.imm), op != Alu::Cmp);
            true
        },
        0xF7 if wide && i.group() == 0 => {
            gen_alu_rm_src(ctx, i, Alu::Test, Src::Imm(d.imm), false);
            true
        },
        // the byte forms that compare and test, which are the common ones
        0x38 | 0x3A | 0x84 => {
            gen_alu8(ctx, i, if d.opcode == 0x84 { Alu::Test } else { Alu::Cmp });
            true
        },
        0x80 if i.group() == 7 => {
            gen_alu8(ctx, i, Alu::Cmp);
            true
        },
        0x3C | 0xA8 => {
            gen_alu8_al_imm(ctx, i, if d.opcode == 0xA8 { Alu::Test } else { Alu::Cmp });
            true
        },

        // mov
        0x89 if wide => {
            gen_mov_rm_reg(ctx, i);
            true
        },
        0x8B if wide => {
            gen_mov_reg_rm(ctx, i);
            true
        },
        0xC7 if wide && i.group() == 0 => {
            gen_mov_rm_imm(ctx, i);
            true
        },
        0xB8..=0xBF if wide => {
            let r = (d.opcode & 7) | if d.rex & REX_B != 0 { 8 } else { 0 };
            let value = if i.osize() == 64 { d.imm } else { d.imm & 0xFFFF_FFFF };
            ctx.builder.const_i32(0);
            ctx.builder.const_i64(value);
            ctx.builder.store_aligned_i64(reg_offset(r));
            true
        },
        0x88 => {
            gen_mov8_rm_reg(ctx, i);
            true
        },
        0x8A => {
            gen_mov8_reg_rm(ctx, i);
            true
        },
        0xC6 if i.group() == 0 => {
            gen_mov8_rm_imm(ctx, i);
            true
        },
        0x8D if wide && !i.is_reg_form() => {
            gen_ea(ctx, i, false);
            let size = i.osize();
            let value = ctx.builder.set_new_local_i64();
            set_reg(ctx, i.reg(), &value, size);
            ctx.builder.free_local_i64(value);
            true
        },
        // movsxd
        0x63 if i.osize() == 64 => {
            gen_read_rm(ctx, i, 4, Read::Signed);
            let value = ctx.builder.set_new_local_i64();
            set_reg(ctx, i.reg(), &value, 64);
            ctx.builder.free_local_i64(value);
            true
        },
        // movzx and movsx
        0x1B6 | 0x1B7 | 0x1BE | 0x1BF if wide => {
            let bytes = if d.opcode & 1 == 0 { 1 } else { 2 };
            let signed = d.opcode & 8 != 0;
            if bytes == 1 && i.is_reg_form() {
                get_reg8(ctx, i, i.rm_reg());
                ctx.builder.extend_unsigned_i32_to_i64();
                if signed {
                    sign_extend(ctx, 8);
                }
            }
            else {
                gen_read_rm(ctx, i, bytes, if signed { Read::Signed } else { Read::Unsigned });
            }
            let value = ctx.builder.set_new_local_i64();
            set_reg(ctx, i.reg(), &value, i.osize());
            ctx.builder.free_local_i64(value);
            true
        },

        // inc and dec
        0xFF if wide && i.group() < 2 => {
            gen_inc_dec(ctx, i, i.group() == 1);
            true
        },

        // push and pop
        0x50..=0x57 if d.prefixes & PREFIX_66 == 0 => {
            let r = (d.opcode & 7) | if d.rex & REX_B != 0 { 8 } else { 0 };
            ctx.builder.load_fixed_i64(reg_offset(r));
            let value = ctx.builder.set_new_local_i64();
            gen_push(ctx, i, &value);
            ctx.builder.free_local_i64(value);
            true
        },
        0x58..=0x5F if d.prefixes & PREFIX_66 == 0 => {
            let r = (d.opcode & 7) | if d.rex & REX_B != 0 { 8 } else { 0 };
            let value = gen_pop(ctx, i);
            set_reg(ctx, r, &value, 64);
            ctx.builder.free_local_i64(value);
            true
        },
        // ret
        0xC3 => {
            let target = gen_pop(ctx, i);
            ctx.builder.const_i32(0);
            ctx.builder.get_local_i64(&target);
            ctx.builder
                .store_aligned_i64(global_pointers::instruction_pointer as u32);
            ctx.builder.free_local_i64(target);
            true
        },

        // cmovcc, which in 64-bit mode writes a 32-bit destination - clearing its top half - whether
        // or not the condition holds, and reads a memory source either way
        0x140..=0x14F if wide => {
            gen_read_rm(ctx, i, i.osize() / 8, Read::Unsigned);
            let source = ctx.builder.set_new_local_i64();
            ctx.builder.const_i32((d.opcode & 0xF) as i32);
            ctx.builder.call_fn1_ret("jit_test_condition64");
            ctx.builder.if_i64();
            ctx.builder.get_local_i64(&source);
            ctx.builder.else_();
            ctx.builder.load_fixed_i64(reg_offset(i.reg()));
            ctx.builder.block_end();
            ctx.builder.set_local_i64(&source);
            set_reg(ctx, i.reg(), &source, i.osize());
            ctx.builder.free_local_i64(source);
            true
        },
        // setcc
        0x190..=0x19F => {
            let target = rm8_target(ctx, i);
            ctx.builder.const_i32((d.opcode & 0xF) as i32);
            ctx.builder.call_fn1_ret("jit_test_condition64");
            let value = ctx.builder.set_new_local();
            store8(ctx, i, target, &value);
            ctx.builder.free_local(value);
            true
        },

        // nop, and the hinting nops with a modrm that never touch memory
        0x90 if d.rex & REX_B == 0 => true,
        0x11F => true,

        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Alu {
    Add,
    Or,
    And,
    Sub,
    Xor,
    Cmp,
    Test,
}

/// The operation encoded in bits 3-5 of an arithmetic opcode or a group 1 modrm. adc and sbb are
/// never asked for.
fn alu_op(n: u32) -> Alu {
    match n & 7 {
        0 => Alu::Add,
        1 => Alu::Or,
        4 => Alu::And,
        5 => Alu::Sub,
        6 => Alu::Xor,
        7 => Alu::Cmp,
        _ => {
            dbg_assert!(false);
            Alu::Cmp
        },
    }
}

enum Src {
    Reg(u32),
    Imm(i64),
}

fn reg_offset(r: u32) -> u32 {
    dbg_assert!(r < 16);
    global_pointers::reg64 as u32 + 8 * r
}

/// Store a 64-bit value to a register at an operand size: a 32-bit write clears the top half, a
/// 64-bit one replaces the lot. 16-bit writes are not generated.
fn set_reg(ctx: &mut JitContext, r: u32, value: &WasmLocalI64, size: u32) {
    ctx.builder.const_i32(0);
    ctx.builder.get_local_i64(value);
    if size == 32 {
        ctx.builder.const_i64(0xFFFF_FFFF);
        ctx.builder.and_i64();
    }
    else {
        dbg_assert!(size == 64);
    }
    ctx.builder.store_aligned_i64(reg_offset(r));
}

/// Push a register's value at an operand size, zero extended to 64 bits
fn get_reg(ctx: &mut JitContext, r: u32, size: u32) {
    if size == 32 {
        ctx.builder.load_fixed_i32(reg_offset(r));
        ctx.builder.extend_unsigned_i32_to_i64();
    }
    else {
        ctx.builder.load_fixed_i64(reg_offset(r));
    }
}

/// Where a byte register lives. Without a rex prefix, 4 to 7 are ah, ch, dh and bh, the second
/// byte of the first four registers; with one they are spl, bpl, sil and dil.
fn reg8_offset(i: &Insn, r: u32) -> u32 {
    if i.d.rex == 0 && r >= 4 && r < 8 {
        reg_offset(r - 4) + 1
    }
    else {
        reg_offset(r)
    }
}

fn get_reg8(ctx: &mut JitContext, i: &Insn, r: u32) {
    ctx.builder.load_fixed_u8(reg8_offset(i, r));
}

fn sign_extend(ctx: &mut JitContext, bits: i64) {
    ctx.builder.const_i64(64 - bits);
    ctx.builder.shl_i64();
    ctx.builder.const_i64(64 - bits);
    ctx.builder.shr_s_i64();
}

/// Push the effective address of the instruction's memory operand, as an i64. `segment` adds the
/// fs or gs base when the instruction names one, which every access does and lea does not.
fn gen_ea(ctx: &mut JitContext, i: &Insn, segment: bool) {
    let d = i.d;
    let modrm = i.modrm();
    let md = modrm >> 6;
    let rm = modrm & 7;
    dbg_assert!(md != 3);
    dbg_assert!(d.prefixes & PREFIX_67 == 0);
    let b = &mut *ctx.builder;

    if md == 0 && rm == 5 {
        // rip-relative, from the end of the instruction. The page is the one the instruction
        // pointer is on, which is the one this module is.
        b.load_fixed_i64(global_pointers::instruction_pointer as u32);
        b.const_i64(!0xFFF);
        b.and_i64();
        b.const_i64(i.end_low() as i64 + d.disp as i64);
        b.add_i64();
    }
    else {
        let mut have_value = false;
        let base = if rm == 4 {
            let sib_base = d.sib & 7;
            if md == 0 && sib_base == 5 {
                None
            }
            else {
                Some(sib_base as u32 | if d.rex & REX_B != 0 { 8 } else { 0 })
            }
        }
        else {
            Some(rm as u32 | if d.rex & REX_B != 0 { 8 } else { 0 })
        };
        if let Some(base) = base {
            b.load_fixed_i64(reg_offset(base));
            have_value = true;
        }
        if rm == 4 {
            let index = (d.sib >> 3 & 7) as u32 | if d.rex & REX_X != 0 { 8 } else { 0 };
            // index 4 without rex.x is "none"; with it, r12 is a real index
            if index != 4 {
                b.load_fixed_i64(reg_offset(index));
                let scale = d.sib >> 6;
                if scale != 0 {
                    b.const_i64(scale as i64);
                    b.shl_i64();
                }
                if have_value {
                    b.add_i64();
                }
                have_value = true;
            }
        }
        if !have_value {
            b.const_i64(d.disp as i64);
        }
        else if d.disp != 0 {
            b.const_i64(d.disp as i64);
            b.add_i64();
        }
    }

    if segment && d.segment != 0 {
        let base = if d.segment as u32 - 1 == crate::regs::FS {
            global_pointers::fs_base
        }
        else {
            global_pointers::gs_base
        };
        ctx.builder.load_fixed_i64(base as u32);
        ctx.builder.add_i64();
    }
}

/// Translate the address in `addr` for an access of `bytes`, leaving the host address of the
/// first byte in the returned local. On the slow path, if the access is not one generated code can
/// make - or it faulted - the module exits from here.
fn gen_translate(
    ctx: &mut JitContext,
    i: &Insn,
    addr: &WasmLocalI64,
    bytes: u32,
    for_write: bool,
) -> WasmLocal {
    let cpl3 = ctx.cpu.cpl3();
    let b = &mut *ctx.builder;
    b.const_i32(0);
    let host = b.set_new_local();

    let done = b.block_void();
    let slow = b.block_void();

    // the entry: a low slot is the page number itself; a high one is a fold of it, and only
    // counts if its tag says it holds this page
    b.get_local_i64(addr);
    b.const_i64(12);
    b.shr_u_i64();
    let page = b.tee_new_local_i64();
    b.const_i64(TLB_LOW_SLOTS as i64);
    b.ltu_i64();
    b.if_i32();
    {
        b.get_local_i64(&page);
        b.wrap_i64_to_i32();
        b.const_i32(2);
        b.shl_i32();
        b.load_aligned_i32(&raw const tlb_data as u32);
    }
    b.else_();
    {
        b.get_local_i64(&page);
        b.get_local_i64(&page);
        b.const_i64(13);
        b.shr_u_i64();
        b.xor_i64();
        b.get_local_i64(&page);
        b.const_i64(26);
        b.shr_u_i64();
        b.xor_i64();
        b.wrap_i64_to_i32();
        b.const_i32(TLB_HIGH_SLOTS as i32 - 1);
        b.and_i32();
        let slot = b.tee_new_local();
        b.const_i32(3);
        b.shl_i32();
        b.load_aligned_i64(&raw const tlb_high_tags as u32);
        b.get_local_i64(&page);
        b.eq_i64();
        b.if_i32();
        b.get_local(&slot);
        b.const_i32(2);
        b.shl_i32();
        b.load_aligned_i32(&raw const tlb_data as u32 + 4 * TLB_LOW_SLOTS as u32);
        b.else_();
        b.const_i32(0);
        b.block_end();
        b.free_local(slot);
    }
    b.block_end();
    b.free_local_i64(page);
    let entry = b.tee_new_local();

    // The bits that must be clear besides valid: no io, not a supervisor page from user mode,
    // and for a write, neither read only nor holding code
    let mask = 0xFFF
        & !TLB_GLOBAL
        & !TLB_NO_EXEC
        & !(if cpl3 { 0 } else { TLB_NO_USER })
        & !(if for_write { 0 } else { TLB_READONLY | TLB_HAS_CODE });
    b.const_i32(mask);
    b.and_i32();
    b.const_i32(TLB_VALID);
    b.ne_i32();
    if bytes > 1 {
        b.get_local_i64(addr);
        b.wrap_i64_to_i32();
        b.const_i32(0xFFF);
        b.and_i32();
        b.const_i32(0x1000 - bytes as i32);
        b.gtu_i32();
        b.or_i32();
    }
    b.br_if(slow);

    b.get_local(&entry);
    b.const_i32(!0xFFF);
    b.and_i32();
    b.get_local_i64(addr);
    b.wrap_i64_to_i32();
    b.xor_i32();
    b.set_local(&host);
    b.br(done);
    b.block_end();
    b.free_local(entry);

    // slow
    b.get_local_i64(addr);
    b.const_i32(
        for_write as i32 | (bytes as i32) << 1 | (i.start as i32 & 0xFFF) << 5 | i.end_low() << 17,
    );
    b.call_fn2_i64_i32_ret("jit64_translate_slow");
    b.tee_local(&host);
    b.eqz_i32();
    gen_exit_if(ctx, i.start);

    ctx.builder.block_end();
    host
}

#[derive(Clone, Copy, PartialEq)]
enum Read {
    Unsigned,
    Signed,
}

/// Load `bytes` from a host address, as an i64, zero or sign extended
fn gen_load(ctx: &mut JitContext, host: &WasmLocal, bytes: u32, how: Read) {
    let b = &mut *ctx.builder;
    b.get_local(host);
    match bytes {
        1 => {
            b.load_u8(0);
            b.extend_unsigned_i32_to_i64();
        },
        2 => {
            b.load_unaligned_u16(0);
            b.extend_unsigned_i32_to_i64();
        },
        4 => {
            b.load_unaligned_i32(0);
            b.extend_unsigned_i32_to_i64();
        },
        _ => {
            dbg_assert!(bytes == 8);
            b.load_unaligned_i64(0);
        },
    }
    if how == Read::Signed && bytes < 8 {
        sign_extend(ctx, 8 * bytes as i64);
    }
}

/// Store the low `bytes` of an i64 to a host address
fn gen_store(ctx: &mut JitContext, host: &WasmLocal, value: &WasmLocalI64, bytes: u32) {
    let b = &mut *ctx.builder;
    b.get_local(host);
    b.get_local_i64(value);
    match bytes {
        1 => {
            b.wrap_i64_to_i32();
            b.store_u8(0);
        },
        2 => {
            b.wrap_i64_to_i32();
            b.store_unaligned_u16(0);
        },
        4 => {
            b.wrap_i64_to_i32();
            b.store_unaligned_i32(0);
        },
        _ => {
            dbg_assert!(bytes == 8);
            b.store_unaligned_i64(0);
        },
    }
}

/// Translate the instruction's memory operand, for an access of `bytes`
fn gen_mem_operand(ctx: &mut JitContext, i: &Insn, bytes: u32, for_write: bool) -> WasmLocal {
    gen_ea(ctx, i, true);
    let addr = ctx.builder.set_new_local_i64();
    let host = gen_translate(ctx, i, &addr, bytes, for_write);
    ctx.builder.free_local_i64(addr);
    host
}

/// Push the rm operand, `bytes` wide, as an i64
fn gen_read_rm(ctx: &mut JitContext, i: &Insn, bytes: u32, how: Read) {
    if i.is_reg_form() {
        dbg_assert!(bytes == 4 || bytes == 8 || bytes == 2);
        let r = i.rm_reg();
        match bytes {
            8 => ctx.builder.load_fixed_i64(reg_offset(r)),
            4 => {
                ctx.builder.load_fixed_i32(reg_offset(r));
                ctx.builder.extend_unsigned_i32_to_i64();
            },
            _ => {
                ctx.builder.load_fixed_i32(reg_offset(r));
                ctx.builder.const_i32(0xFFFF);
                ctx.builder.and_i32();
                ctx.builder.extend_unsigned_i32_to_i64();
            },
        }
        if how == Read::Signed && bytes < 8 {
            sign_extend(ctx, 8 * bytes as i64);
        }
    }
    else {
        let host = gen_mem_operand(ctx, i, bytes, false);
        gen_load(ctx, &host, bytes, how);
        ctx.builder.free_local(host);
    }
}

/// Lazy flags for an add or a sub (cmp included) at 32 or 64 bits, from the first operand and the
/// result, as the interpreter's add64/sub64 and add/sub leave them.
fn gen_lazy_arith(ctx: &mut JitContext, size: u32, op1: &WasmLocalI64, result: &WasmLocalI64, is_sub: bool) {
    let b = &mut *ctx.builder;
    let changed = FLAGS_ALL | if is_sub { FLAG_SUB } else { 0 };
    match size {
        64 => {
            b.const_i32(0);
            b.get_local_i64(op1);
            b.store_aligned_i64(global_pointers::last_op1_64 as u32);
            b.const_i32(0);
            b.get_local_i64(result);
            b.store_aligned_i64(global_pointers::last_result_64 as u32);
            gen_size_and_changed(ctx, OPSIZE_64, changed);
        },
        _ => {
            let mask: u32 = if size == 32 { 0xFFFF_FFFF } else { 0xFF };
            b.const_i32(global_pointers::last_op1 as i32);
            b.get_local_i64(op1);
            b.wrap_i64_to_i32();
            b.const_i32(mask as i32);
            b.and_i32();
            b.store_aligned_i32(0);
            b.const_i32(global_pointers::last_result as i32);
            b.get_local_i64(result);
            b.wrap_i64_to_i32();
            b.const_i32(mask as i32);
            b.and_i32();
            b.store_aligned_i32(0);
            gen_size_and_changed(ctx, if size == 32 { OPSIZE_32 } else { OPSIZE_8 }, changed);
        },
    }
}

/// Lazy flags for and, or, xor and test, which clear carry, overflow and adjust outright
fn gen_lazy_logical(ctx: &mut JitContext, size: u32, result: &WasmLocalI64) {
    let b = &mut *ctx.builder;
    match size {
        64 => {
            b.const_i32(0);
            b.get_local_i64(result);
            b.store_aligned_i64(global_pointers::last_result_64 as u32);
        },
        _ => {
            let mask = if size == 32 { 0xFFFF_FFFFu32 } else { 0xFF };
            b.const_i32(global_pointers::last_result as i32);
            b.get_local_i64(result);
            b.wrap_i64_to_i32();
            b.const_i32(mask as i32);
            b.and_i32();
            b.store_aligned_i32(0);
        },
    }
    let cleared = FLAG_CARRY | FLAG_OVERFLOW | FLAG_ADJUST;
    gen_size_and_changed(
        ctx,
        match size {
            64 => OPSIZE_64,
            32 => OPSIZE_32,
            _ => OPSIZE_8,
        },
        FLAGS_ALL & !cleared,
    );
    codegen::gen_clear_flags_bits(ctx.builder, cleared);
}

fn gen_size_and_changed(ctx: &mut JitContext, opsize: i32, changed: i32) {
    let b = &mut *ctx.builder;
    b.const_i32(global_pointers::last_op_size as i32);
    b.const_i32(opsize);
    b.store_aligned_i32(0);
    b.const_i32(global_pointers::flags_changed as i32);
    b.const_i32(changed);
    b.store_aligned_i32(0);
}

/// Compute `dst op src` into a new local and set the flags. Answers None for cmp and test, whose
/// result is only the flags.
fn gen_alu(
    ctx: &mut JitContext,
    op: Alu,
    size: u32,
    dst: &WasmLocalI64,
    src: &WasmLocalI64,
) -> WasmLocalI64 {
    let b = &mut *ctx.builder;
    b.get_local_i64(dst);
    b.get_local_i64(src);
    match op {
        Alu::Add => b.add_i64(),
        Alu::Sub | Alu::Cmp => b.sub_i64(),
        Alu::And | Alu::Test => b.and_i64(),
        Alu::Or => b.or_i64(),
        Alu::Xor => b.xor_i64(),
    }
    if size == 32 {
        b.const_i64(0xFFFF_FFFF);
        b.and_i64();
    }
    else if size == 8 {
        b.const_i64(0xFF);
        b.and_i64();
    }
    let result = b.set_new_local_i64();
    match op {
        Alu::Add => gen_lazy_arith(ctx, size, dst, &result, false),
        Alu::Sub | Alu::Cmp => gen_lazy_arith(ctx, size, dst, &result, true),
        _ => gen_lazy_logical(ctx, size, &result),
    }
    result
}

/// op r/m, src - where the result goes back to r/m unless `writes` is false (cmp, test)
fn gen_alu_rm_src(ctx: &mut JitContext, i: &Insn, op: Alu, src: Src, writes: bool) {
    let size = i.osize();
    let bytes = size / 8;
    let writes = writes && op != Alu::Cmp && op != Alu::Test;

    // the memory operand first: nothing may change before it is known to be reachable
    let host = if i.is_reg_form() { None } else { Some(gen_mem_operand(ctx, i, bytes, writes)) };

    match &host {
        None => get_reg(ctx, i.rm_reg(), size),
        Some(host) => gen_load(ctx, host, bytes, Read::Unsigned),
    }
    let dst = ctx.builder.set_new_local_i64();
    match src {
        Src::Reg(r) => get_reg(ctx, r, size),
        Src::Imm(imm) => ctx.builder.const_i64(if size == 32 { imm & 0xFFFF_FFFF } else { imm }),
    }
    let source = ctx.builder.set_new_local_i64();
    let result = gen_alu(ctx, op, size, &dst, &source);
    if writes {
        match &host {
            None => set_reg(ctx, i.rm_reg(), &result, size),
            Some(host) => gen_store(ctx, host, &result, bytes),
        }
    }
    if let Some(host) = host {
        ctx.builder.free_local(host);
    }
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(source);
    ctx.builder.free_local_i64(dst);
}

/// op r, r/m
fn gen_alu_reg_dst(ctx: &mut JitContext, i: &Insn, op: Alu, r: u32) {
    let size = i.osize();
    gen_read_rm(ctx, i, size / 8, Read::Unsigned);
    let source = ctx.builder.set_new_local_i64();
    get_reg(ctx, r, size);
    let dst = ctx.builder.set_new_local_i64();
    let result = gen_alu(ctx, op, size, &dst, &source);
    if op != Alu::Cmp && op != Alu::Test {
        set_reg(ctx, r, &result, size);
    }
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(dst);
    ctx.builder.free_local_i64(source);
}

/// op r, imm, for the accumulator forms
fn gen_alu_reg_imm(ctx: &mut JitContext, i: &Insn, op: Alu, r: u32, imm: i64) {
    let size = i.osize();
    get_reg(ctx, r, size);
    let dst = ctx.builder.set_new_local_i64();
    ctx.builder.const_i64(if size == 32 { imm & 0xFFFF_FFFF } else { imm });
    let source = ctx.builder.set_new_local_i64();
    let result = gen_alu(ctx, op, size, &dst, &source);
    if op != Alu::Cmp && op != Alu::Test {
        set_reg(ctx, r, &result, size);
    }
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(source);
    ctx.builder.free_local_i64(dst);
}

/// Push the byte rm operand as an i64: a byte register, or memory
fn gen_read_rm8(ctx: &mut JitContext, i: &Insn) {
    if i.is_reg_form() {
        get_reg8(ctx, i, i.rm_reg());
        ctx.builder.extend_unsigned_i32_to_i64();
    }
    else {
        let host = gen_mem_operand(ctx, i, 1, false);
        gen_load(ctx, &host, 1, Read::Unsigned);
        ctx.builder.free_local(host);
    }
}

/// cmp and test on bytes: 38 (r/m8, r8), 3a (r8, r/m8), 84 (test r/m8, r8), 80 /7 (cmp r/m8, imm8)
fn gen_alu8(ctx: &mut JitContext, i: &Insn, op: Alu) {
    let d = i.d;
    gen_read_rm8(ctx, i);
    let rm = ctx.builder.set_new_local_i64();
    if d.opcode == 0x80 {
        ctx.builder.const_i64(d.imm & 0xFF);
    }
    else {
        get_reg8(ctx, i, i.reg());
        ctx.builder.extend_unsigned_i32_to_i64();
    }
    let other = ctx.builder.set_new_local_i64();
    let result = if d.opcode == 0x3A {
        gen_alu(ctx, op, 8, &other, &rm)
    }
    else {
        gen_alu(ctx, op, 8, &rm, &other)
    };
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(other);
    ctx.builder.free_local_i64(rm);
}

/// cmp al, imm8 and test al, imm8
fn gen_alu8_al_imm(ctx: &mut JitContext, i: &Insn, op: Alu) {
    ctx.builder.load_fixed_u8(reg_offset(0));
    ctx.builder.extend_unsigned_i32_to_i64();
    let al = ctx.builder.set_new_local_i64();
    ctx.builder.const_i64(i.d.imm & 0xFF);
    let imm = ctx.builder.set_new_local_i64();
    let result = gen_alu(ctx, op, 8, &al, &imm);
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(imm);
    ctx.builder.free_local_i64(al);
}

fn gen_mov_rm_reg(ctx: &mut JitContext, i: &Insn) {
    let size = i.osize();
    if i.is_reg_form() {
        get_reg(ctx, i.reg(), size);
        let value = ctx.builder.set_new_local_i64();
        set_reg(ctx, i.rm_reg(), &value, size);
        ctx.builder.free_local_i64(value);
    }
    else {
        let host = gen_mem_operand(ctx, i, size / 8, true);
        get_reg(ctx, i.reg(), size);
        let value = ctx.builder.set_new_local_i64();
        gen_store(ctx, &host, &value, size / 8);
        ctx.builder.free_local_i64(value);
        ctx.builder.free_local(host);
    }
}

fn gen_mov_reg_rm(ctx: &mut JitContext, i: &Insn) {
    let size = i.osize();
    gen_read_rm(ctx, i, size / 8, Read::Unsigned);
    let value = ctx.builder.set_new_local_i64();
    set_reg(ctx, i.reg(), &value, size);
    ctx.builder.free_local_i64(value);
}

fn gen_mov_rm_imm(ctx: &mut JitContext, i: &Insn) {
    let size = i.osize();
    let imm = if size == 32 { i.d.imm & 0xFFFF_FFFF } else { i.d.imm };
    if i.is_reg_form() {
        ctx.builder.const_i32(0);
        ctx.builder.const_i64(imm);
        ctx.builder.store_aligned_i64(reg_offset(i.rm_reg()));
    }
    else {
        let host = gen_mem_operand(ctx, i, size / 8, true);
        ctx.builder.const_i64(imm);
        let value = ctx.builder.set_new_local_i64();
        gen_store(ctx, &host, &value, size / 8);
        ctx.builder.free_local_i64(value);
        ctx.builder.free_local(host);
    }
}

/// Where a byte destination is: a register's byte, or a translated host address
enum Target8 {
    Reg(u32),
    Mem(WasmLocal),
}

/// Resolve a byte r/m destination, translating it for writing when it is memory
fn rm8_target(ctx: &mut JitContext, i: &Insn) -> Target8 {
    if i.is_reg_form() {
        Target8::Reg(reg8_offset(i, i.rm_reg()))
    }
    else {
        Target8::Mem(gen_mem_operand(ctx, i, 1, true))
    }
}

/// Store an i32 local's low byte to a byte destination, consuming it
fn store8(ctx: &mut JitContext, _i: &Insn, target: Target8, value: &WasmLocal) {
    match target {
        Target8::Reg(offset) => {
            ctx.builder.const_i32(0);
            ctx.builder.get_local(value);
            ctx.builder.store_u8(offset);
        },
        Target8::Mem(host) => {
            ctx.builder.get_local(&host);
            ctx.builder.get_local(value);
            ctx.builder.store_u8(0);
            ctx.builder.free_local(host);
        },
    }
}

fn gen_mov8_rm_reg(ctx: &mut JitContext, i: &Insn) {
    let target = rm8_target(ctx, i);
    get_reg8(ctx, i, i.reg());
    let value = ctx.builder.set_new_local();
    store8(ctx, i, target, &value);
    ctx.builder.free_local(value);
}

fn gen_mov8_reg_rm(ctx: &mut JitContext, i: &Insn) {
    gen_read_rm8(ctx, i);
    ctx.builder.wrap_i64_to_i32();
    let value = ctx.builder.set_new_local();
    ctx.builder.const_i32(0);
    ctx.builder.get_local(&value);
    ctx.builder.store_u8(reg8_offset(i, i.reg()));
    ctx.builder.free_local(value);
}

fn gen_mov8_rm_imm(ctx: &mut JitContext, i: &Insn) {
    let target = rm8_target(ctx, i);
    ctx.builder.const_i32(i.d.imm as i32 & 0xFF);
    let value = ctx.builder.set_new_local();
    store8(ctx, i, target, &value);
    ctx.builder.free_local(value);
}

/// inc and dec r/m: an add or sub of one that leaves carry as it was
fn gen_inc_dec(ctx: &mut JitContext, i: &Insn, is_dec: bool) {
    let size = i.osize();
    let bytes = size / 8;
    let host = if i.is_reg_form() { None } else { Some(gen_mem_operand(ctx, i, bytes, true)) };

    // the carry going in, which the flags below must keep
    ctx.builder.call_fn0_ret("jit64_getcf");
    let carry = ctx.builder.set_new_local();

    match &host {
        None => get_reg(ctx, i.rm_reg(), size),
        Some(host) => gen_load(ctx, host, bytes, Read::Unsigned),
    }
    let dst = ctx.builder.set_new_local_i64();
    ctx.builder.const_i64(1);
    let one = ctx.builder.set_new_local_i64();
    let result = gen_alu(ctx, if is_dec { Alu::Sub } else { Alu::Add }, size, &dst, &one);

    let b = &mut *ctx.builder;
    b.const_i32(global_pointers::flags_changed as i32);
    b.const_i32(FLAGS_ALL & !FLAG_CARRY | if is_dec { FLAG_SUB } else { 0 });
    b.store_aligned_i32(0);
    b.const_i32(global_pointers::flags as i32);
    codegen::gen_get_flags(b);
    b.const_i32(!FLAG_CARRY);
    b.and_i32();
    b.get_local(&carry);
    b.or_i32();
    b.store_aligned_i32(0);

    match &host {
        None => set_reg(ctx, i.rm_reg(), &result, size),
        Some(host) => gen_store(ctx, host, &result, bytes),
    }
    if let Some(host) = host {
        ctx.builder.free_local(host);
    }
    ctx.builder.free_local_i64(result);
    ctx.builder.free_local_i64(one);
    ctx.builder.free_local_i64(dst);
    ctx.builder.free_local(carry);
}

/// Push a 64-bit value. The store happens before rsp moves, so a fault leaves rsp alone.
fn gen_push(ctx: &mut JitContext, i: &Insn, value: &WasmLocalI64) {
    ctx.builder.load_fixed_i64(reg_offset(RSP));
    ctx.builder.const_i64(8);
    ctx.builder.sub_i64();
    let new_rsp = ctx.builder.set_new_local_i64();
    let host = gen_translate(ctx, i, &new_rsp, 8, true);
    gen_store(ctx, &host, value, 8);
    ctx.builder.free_local(host);
    set_reg(ctx, RSP, &new_rsp, 64);
    ctx.builder.free_local_i64(new_rsp);
}

/// Pop a 64-bit value into a new local, moving rsp up. The caller writes the value after this, so
/// that pop rsp ends with the value popped.
fn gen_pop(ctx: &mut JitContext, i: &Insn) -> WasmLocalI64 {
    ctx.builder.load_fixed_i64(reg_offset(RSP));
    let rsp = ctx.builder.set_new_local_i64();
    let host = gen_translate(ctx, i, &rsp, 8, false);
    gen_load(ctx, &host, 8, Read::Unsigned);
    let value = ctx.builder.set_new_local_i64();
    ctx.builder.free_local(host);
    ctx.builder.get_local_i64(&rsp);
    ctx.builder.const_i64(8);
    ctx.builder.add_i64();
    ctx.builder.set_local_i64(&rsp);
    set_reg(ctx, RSP, &rsp, 64);
    ctx.builder.free_local_i64(rsp);
    value
}

/// call rel32: push where the next instruction is. The jump is the block's.
fn gen_call_rel(ctx: &mut JitContext, start: u32, end: u32) {
    let decoded = Decoded::empty();
    let i = Insn {
        d: &decoded,
        start,
        end,
    };
    ctx.builder
        .load_fixed_i64(global_pointers::instruction_pointer as u32);
    ctx.builder.const_i64(!0xFFF);
    ctx.builder.and_i64();
    ctx.builder.const_i64(i.end_low() as i64);
    ctx.builder.or_i64();
    let return_address = ctx.builder.set_new_local_i64();
    gen_push(ctx, &i, &return_address);
    ctx.builder.free_local_i64(return_address);
}
