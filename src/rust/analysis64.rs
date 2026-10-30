//! Decoding 64-bit code for the jit: how long each instruction is, and what it does to control flow.
//!
//! The 16- and 32-bit analyzer is generated from x86_table.js, which knows nothing of rex prefixes,
//! rip-relative addressing or 64-bit immediates. This is the same job done by hand for 64-bit mode.
//!
//! Most instructions are compiled as a call back into the interpreter for that one instruction
//! (see jit64.rs), which then reports whether execution went where the analysis expected. A length
//! got wrong here therefore costs speed rather than correctness: the call reports the surprise and
//! the module exits. That is why the tables below can be written from the architecture manual
//! rather than checked against the interpreter opcode by opcode. Only the instructions that are
//! compiled natively depend on being decoded exactly, and those are a short list.

use crate::analysis::{Analysis, AnalysisType};
use crate::cpu_context::CpuContext;
use crate::prefix::{PREFIX_66, PREFIX_67, PREFIX_F2, PREFIX_F3};

/// What the jit makes of one instruction, beyond its length.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    /// Falls through to the next instruction, or faults.
    Normal,
    /// jcc or jmp with a relative displacement, which the module turns into its own branches.
    Relative { offset: i32, condition: Option<u8> },
    /// call rel32: a push of the return address, which is generated, then a relative jump the
    /// module makes itself. Execution comes back to the next instruction.
    Call { offset: i32 },
    /// Changes something the module was compiled against - the mode, the privilege level, the
    /// address space, whether interrupts are open - or goes somewhere computed at run time. It runs
    /// through the interpreter and the module exits straight after it. `returns` says whether
    /// execution normally comes back to the next instruction, which makes that one an entry point.
    Exit { returns: bool },
    /// Not compiled at all: the block ends before it and the interpreter takes it from there.
    /// Used for anything not understood, and for sti and mov ss, whose one-instruction interrupt
    /// shadow the jit's exits would not respect.
    Unsupported,
}

pub struct Decoded {
    pub kind: Kind,
    pub prefixes: u8,
    pub rex: u8,
    /// 0x0F-escaped opcodes are 0x100 | second byte; 0x0F 0x38 and 0x0F 0x3A are 0x200 and 0x300
    /// with the third byte.
    pub opcode: u32,
    /// The modrm byte, if the instruction has one, and the sib byte and displacement after it
    /// (zero where there are none).
    pub modrm: Option<u8>,
    pub sib: u8,
    pub disp: i32,
    /// The last immediate, sign extended from its encoded width - except a 64-bit one, which is
    /// taken whole.
    pub imm: i64,
    /// An fs or gs override, as the segment number plus one, or 0. The other four are ignored in
    /// 64-bit mode.
    pub segment: u8,
}

const REX_W: u8 = 8;

pub fn analyze_step64(cpu: &mut CpuContext) -> Analysis {
    let d = decode(cpu);
    let mut analysis = Analysis {
        no_next_instruction: false,
        absolute_jump: false,
        ty: AnalysisType::Normal,
        // sti and mov ss are left to the interpreter (`Kind::Unsupported`), so no compiled
        // instruction holds interrupts off for the next
        inhibits_interrupts: false,
    };
    match d.kind {
        Kind::Normal => {},
        Kind::Relative { offset, condition } => {
            analysis.ty = AnalysisType::Jump {
                offset,
                is_32: true,
                condition,
            };
            analysis.no_next_instruction = condition.is_none();
        },
        Kind::Call { offset } => {
            analysis.ty = AnalysisType::Jump {
                offset,
                is_32: true,
                condition: None,
            };
        },
        Kind::Exit { returns } => {
            analysis.ty = AnalysisType::BlockBoundary;
            analysis.absolute_jump = true;
            analysis.no_next_instruction = !returns;
        },
        Kind::Unsupported => {
            analysis.ty = AnalysisType::Unsupported;
        },
    }
    analysis
}

/// Decode one instruction at cpu.eip, leaving cpu.eip after it.
pub fn decode(cpu: &mut CpuContext) -> Decoded {
    let mut prefixes = 0u8;
    let mut rex = 0u8;
    let mut segment = 0u8;
    let mut byte;
    loop {
        byte = cpu.read_imm8();
        match byte {
            0x66 => prefixes |= PREFIX_66,
            0x67 => prefixes |= PREFIX_67,
            0xF2 => prefixes |= PREFIX_F2,
            0xF3 => prefixes |= PREFIX_F3,
            0xF0 | 0x26 | 0x2E | 0x36 | 0x3E => {},
            0x64 => segment = crate::regs::FS as u8 + 1,
            0x65 => segment = crate::regs::GS as u8 + 1,
            0x40..=0x4F => {
                rex = byte;
                byte = cpu.read_imm8();
                // A rex prefix only counts directly before the opcode. A legacy prefix after it
                // is legal and voids it, but nothing emits that, and it is not worth modelling.
                if matches!(byte, 0x66 | 0x67 | 0xF2 | 0xF3 | 0xF0 | 0x26 | 0x2E | 0x36 | 0x3E
                    | 0x64 | 0x65 | 0x40..=0x4F)
                {
                    return unsupported(prefixes, rex, byte as u32, segment);
                }
                break;
            },
            _ => break,
        }
        // Fifteen bytes is the architectural limit, and the block finder never starts an
        // instruction closer than that to the end of a page, so this cannot read past it.
    }

    let osize16 = prefixes & PREFIX_66 != 0;
    let w = rex & REX_W != 0;
    let asize32 = prefixes & PREFIX_67 != 0;
    // Iz: a 16-bit immediate under 0x66, otherwise 32 bits - sign extended under rex.w, never 64
    let iz = if osize16 && !w { 2 } else { 4 };

    let mut d = Decoded {
        kind: Kind::Normal,
        prefixes,
        rex,
        opcode: byte as u32,
        modrm: None,
        sib: 0,
        disp: 0,
        imm: 0,
        segment,
    };

    macro_rules! modrm {
        () => {{
            let m = cpu.read_imm8();
            let (sib, disp) = skip_modrm(cpu, m);
            d.modrm = Some(m);
            d.sib = sib;
            d.disp = disp;
            m
        }};
    }

    match byte {
        // the eight arithmetic operations, each in six forms
        0x00..=0x3F if byte & 7 < 6 => match byte & 7 {
            0..=3 => {
                modrm!();
            },
            4 => d.imm = read_imm(cpu, 1),
            _ => d.imm = read_imm(cpu, iz),
        },
        0x0F => return decode_0f(cpu, d, iz),

        0x50..=0x5F => {},
        0x63 => {
            modrm!();
        },
        0x68 => d.imm = read_imm(cpu, iz),
        0x69 => {
            modrm!();
            d.imm = read_imm(cpu, iz);
        },
        0x6A => d.imm = read_imm(cpu, 1),
        0x6B => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        // ins and outs: the port is a device, and a device can do anything
        0x6C..=0x6F => d.kind = Kind::Exit { returns: true },

        0x70..=0x7F => {
            let offset = cpu.read_imm8s() as i32;
            if osize16 {
                // a 16-bit branch truncates rip on amd and is ignored on intel
                d.kind = Kind::Unsupported;
            }
            else {
                d.kind = Kind::Relative {
                    offset,
                    condition: Some(byte & 0xF),
                };
            }
        },

        0x80 | 0x83 => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0x81 => {
            modrm!();
            d.imm = read_imm(cpu, iz);
        },
        0x84..=0x8B | 0x8D => {
            modrm!();
        },
        0x8C => {
            modrm!();
        },
        0x8E => {
            let m = modrm!();
            // mov ss holds off interrupts for one instruction; the others load fs or gs bases or
            // nothing that matters, but a segment load is rare enough to leave to the interpreter
            d.kind = if m >> 3 & 7 == 2 { Kind::Unsupported } else { Kind::Exit { returns: true } };
        },
        0x8F => {
            let m = modrm!();
            if m >> 3 & 7 != 0 {
                d.kind = Kind::Unsupported;
            }
        },
        0x90..=0x99 | 0x9B | 0x9C | 0x9E | 0x9F => {},
        // popf can open interrupts
        0x9D => d.kind = Kind::Exit { returns: true },
        0xA0..=0xA3 => d.imm = read_imm(cpu, if asize32 { 4 } else { 8 }),
        0xA4..=0xA7 | 0xAA..=0xAF => {},
        0xA8 => d.imm = read_imm(cpu, 1),
        0xA9 => d.imm = read_imm(cpu, iz),
        0xB0..=0xB7 => d.imm = read_imm(cpu, 1),
        0xB8..=0xBF => d.imm = read_imm(cpu, if w { 8 } else if osize16 { 2 } else { 4 }),
        0xC0 | 0xC1 => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0xC2 => {
            d.imm = read_imm(cpu, 2);
            d.kind = Kind::Exit { returns: false };
        },
        0xC3 => d.kind = Kind::Exit { returns: false },
        0xC6 | 0xC7 => {
            let m = modrm!();
            d.imm = read_imm(cpu, if byte == 0xC6 { 1 } else { iz });
            if m >> 3 & 7 != 0 {
                // xabort and xbegin
                d.kind = Kind::Unsupported;
            }
        },
        0xC8 => d.imm = read_imm(cpu, 3),
        0xC9 => {},
        0xCA => {
            d.imm = read_imm(cpu, 2);
            d.kind = Kind::Exit { returns: false };
        },
        0xCB => d.kind = Kind::Exit { returns: false },
        // int3 and int n return to the next instruction; iret goes wherever its frame says
        0xCC => d.kind = Kind::Exit { returns: true },
        0xCD => {
            d.imm = read_imm(cpu, 1);
            d.kind = Kind::Exit { returns: true };
        },
        0xCF => d.kind = Kind::Exit { returns: false },
        0xD0..=0xD3 => {
            modrm!();
        },
        0xD7 => {},
        0xD8..=0xDF => {
            modrm!();
        },
        // loop, loopz, loopnz and jrcxz: relative but counted on rcx, so for now they take the
        // interpreter's word for where they went
        0xE0..=0xE3 => {
            d.imm = read_imm(cpu, 1);
            d.kind = Kind::Exit { returns: true };
        },
        0xE4..=0xE7 => {
            d.imm = read_imm(cpu, 1);
            d.kind = Kind::Exit { returns: true };
        },
        0xE8 => {
            let offset = cpu.read_imm32() as i32;
            d.kind = if osize16 { Kind::Unsupported } else { Kind::Call { offset } };
        },
        0xE9 => {
            let offset = cpu.read_imm32() as i32;
            d.kind = if osize16 {
                Kind::Unsupported
            }
            else {
                Kind::Relative {
                    offset,
                    condition: None,
                }
            };
        },
        0xEB => {
            let offset = cpu.read_imm8s() as i32;
            d.kind = if osize16 {
                Kind::Unsupported
            }
            else {
                Kind::Relative {
                    offset,
                    condition: None,
                }
            };
        },
        0xEC..=0xEF => d.kind = Kind::Exit { returns: true },
        0xF1 => d.kind = Kind::Exit { returns: true },
        0xF4 => d.kind = Kind::Exit { returns: true },
        0xF5 => {},
        0xF6 | 0xF7 => {
            let m = modrm!();
            if m >> 3 & 7 < 2 {
                d.imm = read_imm(cpu, if byte == 0xF6 { 1 } else { iz });
            }
        },
        0xF8 | 0xF9 | 0xFC | 0xFD => {},
        // cli closes interrupts, which is harmless to the module but rare; sti opens them after a
        // one-instruction shadow that only the interpreter's loop respects
        0xFA => d.kind = Kind::Exit { returns: true },
        0xFB => d.kind = Kind::Unsupported,
        0xFE => {
            let m = modrm!();
            if m >> 3 & 7 >= 2 {
                d.kind = Kind::Unsupported;
            }
        },
        0xFF => {
            let m = modrm!();
            d.kind = match m >> 3 & 7 {
                0 | 1 | 6 => Kind::Normal,
                2 | 3 => Kind::Exit { returns: true },
                4 | 5 => Kind::Exit { returns: false },
                _ => Kind::Unsupported,
            };
        },
        // invalid in 64-bit mode (push/pop of es/cs/ss/ds, daa and friends, pusha, bound, the
        // far immediate forms, aam/aad/salc, into), and the vex prefixes
        _ => d.kind = Kind::Unsupported,
    }
    d
}

fn decode_0f(cpu: &mut CpuContext, mut d: Decoded, iz: u32) -> Decoded {
    let _ = iz;
    let byte = cpu.read_imm8();
    d.opcode = 0x100 | byte as u32;

    macro_rules! modrm {
        () => {{
            let m = cpu.read_imm8();
            let (sib, disp) = skip_modrm(cpu, m);
            d.modrm = Some(m);
            d.sib = sib;
            d.disp = disp;
            m
        }};
    }

    match byte {
        // descriptor tables, task register, lgdt/invlpg/swapgs and the rest of group 7
        0x00 | 0x01 | 0x02 | 0x03 => {
            modrm!();
            d.kind = Kind::Exit { returns: true };
        },
        0x05 => d.kind = Kind::Exit { returns: true },
        0x06 | 0x08 | 0x09 => d.kind = Kind::Exit { returns: true },
        0x07 => d.kind = Kind::Exit { returns: false },
        0x0B => d.kind = Kind::Exit { returns: false },
        0x0D | 0x10..=0x17 | 0x18..=0x1F | 0x28..=0x2F => {
            modrm!();
        },
        // mov to and from control and debug registers. The mod field is ignored: these always
        // name a register, so there is never a sib byte or a displacement.
        0x20..=0x23 => {
            d.modrm = Some(cpu.read_imm8());
            d.kind = Kind::Exit { returns: true };
        },
        0x30 | 0x32 | 0x33 => d.kind = Kind::Exit { returns: true },
        0x31 => {},
        0x34 => d.kind = Kind::Exit { returns: true },
        0x35 => d.kind = Kind::Exit { returns: false },
        0x38 => {
            let third = cpu.read_imm8();
            d.opcode = 0x200 | third as u32;
            modrm!();
        },
        0x3A => {
            let third = cpu.read_imm8();
            d.opcode = 0x300 | third as u32;
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0x40..=0x6F => {
            modrm!();
        },
        0x70..=0x73 => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0x74..=0x76 => {
            modrm!();
        },
        0x77 => {},
        0x7C..=0x7F => {
            modrm!();
        },
        0x80..=0x8F => {
            let offset = cpu.read_imm32() as i32;
            d.kind = if d.prefixes & PREFIX_66 != 0 {
                Kind::Unsupported
            }
            else {
                Kind::Relative {
                    offset,
                    condition: Some(byte & 0xF),
                }
            };
        },
        0x90..=0x9F => {
            modrm!();
        },
        0xA0 | 0xA8 => {},
        // pop fs and pop gs load a segment
        0xA1 | 0xA9 => d.kind = Kind::Exit { returns: true },
        0xA2 => {},
        0xA3 | 0xA5 | 0xAB | 0xAD | 0xAF => {
            modrm!();
        },
        0xA4 | 0xAC => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0xAE => {
            modrm!();
        },
        0xB0 | 0xB1 | 0xB3 | 0xB6..=0xB8 | 0xBB..=0xBF | 0xC0 | 0xC1 | 0xC3 | 0xC7 => {
            modrm!();
        },
        // lss, lfs, lgs
        0xB2 | 0xB4 | 0xB5 => {
            modrm!();
            d.kind = Kind::Exit { returns: true };
        },
        0xBA | 0xC2 | 0xC4 | 0xC5 | 0xC6 => {
            modrm!();
            d.imm = read_imm(cpu, 1);
        },
        0xC8..=0xCF => {},
        0xD0..=0xFE => {
            modrm!();
        },
        _ => d.kind = Kind::Unsupported,
    }
    d
}

impl Decoded {
    /// Nothing decoded, for generating code that needs no operands
    pub fn empty() -> Decoded { unsupported(0, 0, 0, 0) }
}

fn unsupported(prefixes: u8, rex: u8, opcode: u32, segment: u8) -> Decoded {
    Decoded {
        kind: Kind::Unsupported,
        prefixes,
        rex,
        opcode,
        modrm: None,
        sib: 0,
        disp: 0,
        imm: 0,
        segment,
    }
}

fn skip(cpu: &mut CpuContext, n: u32) {
    dbg_assert!(cpu.eip & 0xFFF <= 0x1000 - n);
    cpu.eip += n;
}

/// Read an immediate of n bytes, sign extended
fn read_imm(cpu: &mut CpuContext, n: u32) -> i64 {
    match n {
        1 => cpu.read_imm8s() as i64,
        2 => cpu.read_imm16() as i16 as i64,
        3 => {
            // enter: a word and a byte, of which only the word is ever wanted
            let v = cpu.read_imm16() as i64;
            cpu.read_imm8();
            v
        },
        4 => cpu.read_imm32() as i32 as i64,
        _ => {
            dbg_assert!(n == 8);
            let low = cpu.read_imm32() as u32 as i64;
            low | (cpu.read_imm32() as i64) << 32
        },
    }
}

/// Step over the sib byte and displacement that follow a modrm byte. 64-bit addressing has no
/// 16-bit form: 0x67 selects 32-bit addresses, which are encoded exactly like 64-bit ones.
fn skip_modrm(cpu: &mut CpuContext, modrm: u8) -> (u8, i32) {
    let md = modrm >> 6;
    let rm = modrm & 7;
    if md == 3 {
        return (0, 0);
    }
    let mut sib = 0;
    let mut disp = 0;
    if rm == 4 {
        sib = cpu.read_imm8();
        if md == 0 && sib & 7 == 5 {
            disp = cpu.read_imm32() as i32;
        }
    }
    else if md == 0 && rm == 5 {
        // rip-relative
        disp = cpu.read_imm32() as i32;
    }
    match md {
        1 => disp = cpu.read_imm8s() as i32,
        2 => disp = cpu.read_imm32() as i32,
        _ => {},
    }
    (sib, disp)
}
