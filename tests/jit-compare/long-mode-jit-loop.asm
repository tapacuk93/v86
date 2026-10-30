; A loop hot enough to be compiled, through a broad mix of 64-bit instructions.
;
; The other long mode fixtures are straight-line code that runs once, so it is always interpreted
; and run.js compares the interpreter with itself. This one goes round a few thousand times: the
; first iterations are interpreted, the page gets hot, and the rest run as compiled code. Every
; iteration folds what it computed into r8-r14, so a single wrong result anywhere in the run shows
; up in the final registers of the compiled run and not the interpreted one.
%include "long-mode.inc"

BITS 64
long_mode:
    mov rsp, 0x8000
    mov r15, 4000                   ; iterations
    xor r8, r8
    xor r9, r9
    xor r10, r10
    xor r11, r11
    xor r12, r12
    xor r13, r13
    mov r14, 0x0123456789ABCDEF
    mov rbp, data

.loop:
    ; 64-bit and 32-bit arithmetic, the 32-bit forms zero extending
    mov rax, r15
    imul rax, rax, 0x1E3779B1
    add r8, rax
    mov ecx, eax
    add ecx, 0x7FFFFFFF
    adc r9, rcx
    sub r10, rax
    sbb r10d, 3
    xor r11, rax
    rol r11, 7
    and eax, 0xFFFF
    or r12, rax
    shr r12, 1

    ; memory: base + index * scale + displacement, rip-relative, byte and word sizes
    mov rbx, r15
    and rbx, 15
    mov [rbp + rbx * 8], rax
    add rax, [rbp + rbx * 8]
    mov [abs scratch], rax
    movzx edx, byte [abs scratch + 3]
    movsx rsi, word [abs scratch + 1]
    add r13, rdx
    add r13, rsi
    mov byte [rbp + rbx], dl
    inc qword [abs counter]
    dec dword [abs counter + 8]

    ; flags: every condition, through jcc, setcc and cmovcc
    cmp rax, r8
    seta dl
    setl dh
    cmovb rdi, r9
    add r14, rdx
    test r15, 3
    jz .multiple_of_4
    jp .parity
    jmp .after_flags
.multiple_of_4:
    add r14, 0x101
    jmp .after_flags
.parity:
    sub r14, 0x11
.after_flags:
    mov rcx, r15
    neg rcx
    jo .never
    js .negative
    jmp .never
.negative:
    bt rcx, 5
    jnc .bit_clear
    add r14, 5
.bit_clear:
    cmp ecx, -100
    jle .le
    jg .g
.le:
    add r14, 7
.g:

    ; division, multiplication into rdx:rax, shifts by cl
    mov rax, r8
    xor edx, edx
    mov rcx, r15
    or rcx, 1
    div rcx
    add r9, rdx
    mov rax, r10
    mul r11
    xor r12, rdx
    mov cl, al
    shl r13, cl
    sar r10, cl

    ; the stack, a call and a return, which leave the compiled code and come back to it
    push rax
    push r15
    call .function
    pop rcx
    pop rax
    add r11, rcx

    ; strings
    mov esi, scratch
    lea rdi, [rbp + 128]
    mov ecx, 8
    rep movsb
    mov rax, [rbp + 128]
    add r12, rax

    ; sse
    movq xmm0, r8
    movq xmm1, r9
    paddq xmm0, xmm1
    movq rax, xmm0
    xor r13, rax

    ; byte registers, legacy high bytes and rex low bytes
    mov eax, r15d
    mov ah, al
    add ah, 3
    movzx esi, ah
    mov sil, al
    add esi, 1
    add r14, rsi

    dec r15
    jnz .loop

    mov rax, [abs counter]
    mov rbx, [abs counter + 8]
    hlt

.function:
    mov rax, [rsp + 8]
    lea rax, [rax * 4 + 1]
    xchg rax, r9
    ret

.never:
    ud2

; Data lives on its own page: a store to the page the loop is on would count as self-modifying
; code and throw the compiled module away every iteration.
scratch equ 0x20000
counter equ 0x20008
data equ 0x20100

%include "long-mode-epilogue.inc"
