; Page faults taken from compiled 64-bit code, at addresses above 4 GiB.
;
; A loop hot enough to be compiled works on two pages in the high half of the address space. Every
; 2000 iterations it unmaps the second one, so that the next access to it faults; the handler counts
; the fault, maps the page again and returns, and the access is retried. Most of those faults
; happen after the loop has been compiled, so they are delivered from generated code - which must
; leave every register and the stack as they were before the faulting instruction, and the
; instruction itself not yet begun. The loads, stores and read-modify-writes take their addresses
; through the high, tagged half of the tlb, which is also what this is about.
;
; Tables above the three the prologue builds at 0x10000..0x13000:
;   0x13000  pdpt for the high address, entry 5
;   0x14000  page directory
;   0x15000  page table: entry 0 mapped to 0x30000, entry 1 to 0x31000 when present
;   0x9000   idt
%include "long-mode.inc"

HIGH_VA   equ 0x8140000000
PTE1      equ 0x15000 + 1 * 8
IDT       equ 0x9000

BITS 64
DEFAULT ABS
long_mode:
    mov rsp, 0x7000

    mov rdi, 0x10000 + 1 * 8                ; pml4[1] -> pdpt
    mov dword [rdi], 0x13000 | 3
    mov rdi, 0x13000 + 5 * 8                ; pdpt[5] -> pd
    mov dword [rdi], 0x14000 | 3
    mov rdi, 0x14000                        ; pd[0] -> pt
    mov dword [rdi], 0x15000 | 3
    mov rdi, 0x15000                        ; pt[0] -> physical 0x30000; pt[1] not yet
    mov dword [rdi], 0x30000 | 3
    mov rax, cr3
    mov cr3, rax

    ; an idt with a handler for #pf, which is vector 14
    mov rdi, IDT + 14 * 16
    mov rax, pf_handler
    mov [rdi], ax
    mov word [rdi + 2], 0x08
    mov byte [rdi + 4], 0
    mov byte [rdi + 5], 0x8E
    shr rax, 16
    mov [rdi + 6], ax
    shr rax, 16
    mov [rdi + 8], eax
    mov dword [rdi + 12], 0
    mov rdi, 0x7300
    mov word [rdi], 0xFFF
    mov rax, IDT
    mov [rdi + 2], rax
    lidt [rdi]

    mov r15, 20000                          ; iterations
    xor r12, r12                            ; faults taken
    xor r13, r13                            ; checksum
    xor r14, r14                            ; cr2 of the last fault
    mov rbx, HIGH_VA

.loop:
    ; every 2000 iterations, take the second page away again
    mov rax, r15
    xor edx, edx
    mov ecx, 2000
    div rcx
    test rdx, rdx
    jnz .mapped
    mov qword [PTE1], 0
    invlpg [rbx + 0x1000]
.mapped:

    mov rcx, r15
    and ecx, 0x1FF
    mov [rbx + rcx * 8], r15                ; first page, always there
    mov rax, [rbx + rcx * 8]
    add r13, rax
    mov rdx, [rbx + rcx * 8 + 0x1000]       ; second page: faults right after an unmap
    add r13, rdx
    mov [rbx + rcx * 8 + 0x1000], r13
    add [rbx + 0x1008], rcx
    xor r13, [rbx + 0x1008]
    push r13
    pop rsi
    add r13, rsi
    dec r15
    jnz .loop

    mov rax, [rbx + 0x1008]
    hlt

pf_handler:
    inc r12
    mov r14, cr2
    mov qword [PTE1], 0x31000 | 3
    invlpg [r14]
    add rsp, 8                              ; the error code
    iretq

%include "long-mode-epilogue.inc"
