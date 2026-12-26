; Resident part of the custom-AI bridge, patched into MAIN.EXE by autobattle.ts.
; Assemble: nasm -f bin hook.asm -o hook.bin
; Sections in output order:
;   stub       (30 B at 1cb6:418f..41ac) — pass-start hook called from 1cb6:3f8e (after 3e12 actionOrder)
;   stub2      (19 B at 1cb6:41b0..41c2) — per-unit ce50 hook called from 1cb6:cedf (dead e525&1 branch)
;   stub2_tail (10 B at 1cb6:41c5..41ce) — jump dispatcher (skips 2-byte MZ reloc at 1cb6:41c3..41c4)
;   dgroup     (54 B at DS:0x3ad7..3b0c) — far pointer + AI file loader (runs with CS = DS)
;
; The blob goes to image 0000:a9a0, inside the copy-protection answer table (0000:a997, 1000 words).
; Only the startup code check reads that table (main() 0cf5:aafc -> 0cf5:a3e4 -> 0000:90f8), so it
; is free once the game runs.

bits 16

CODEPTR equ 0x3ad7          ; dword: 0000:CODESEG, the far address of the loaded AI blob
CODESEG equ 0x3ad9          ; 0 = not loaded yet, 1 = load failed, else the blob's segment
BLOBMAX equ 0x7c0           ; bytes free at image 0000:a9a0 (up to the end of the table at 0000:a997)

section stub vstart=0x418f align=1
stub:
    mov ax, [CODESEG]
    or ax, ax
    jnz .have
    push cs                  ; first time: far-call the loader, which returns the new CODESEG in AX
    call .tramp
.have:
    dec ax                   ; AX == 1 (load failed) -> ZF=1; valid segment -> ZF=0
    jz .done
    xor al, al               ; AL = 0: pass-start entry in aiblob
    call far [CODEPTR]
.done:
    mov byte [bp-2], 0       ; redoes the replaced instruction at 1cb6:3f8e
    ret
.tramp:
    push ds
    push loader
    retf
stub_end:

section stub2 vstart=0x41b0 align=1
stub2:
    mov ax, [CODESEG]
    cmp ax, 1
    jbe .s2_ret
    mov al, 1                ; AL = 1: per-unit direct_exec entry in aiblob
    call far [CODEPTR]
    or ax, ax
    jnz short $+5            ; skip .s2_ret (1 B) + reloc word at 41c3..41c4 (2 B) -> 1cb6:41c5
.s2_ret:
    ret                      ; AX == 0: fall back to original ce50 switch(mode) at 1cb6:cef2
stub2_end:

section stub2_tail vstart=0x41c5 align=1
stub2_tail:
    pop cx                   ; discard near return address (1cb6:cee2)
    dec ax                   ; AX == 1: run native c3f4 move + 8a6e + cd4a/b2d6 + 8ad2 + 4abc + 5e0e
    jnz .to_events
    jmp 0xd073
.to_events:                  ; AX == 2: direct_exec already ran c3f4 + native item/pass -> events & redraw
    jmp 0xd0b6
stub2_tail_end:

section dgroup vstart=0x3ad7 align=1
    dw 0, 0                  ; CODEPTR, CODESEG
fname: db 'AI', 0
loader:
    mov ax, 0x3d00           ; open AI for reading
    mov dx, fname
    int 0x21
    jc .fail
    xchg bx, ax
    push ds
    mov ax, ds               ; DGROUP is image segment 0x313a: 0x0a9a is image 0000:a9a0
    sub ax, 0x313a - 0x0a9a
    mov ds, ax
    mov ah, 0x3f
    mov cx, BLOBMAX
    xor dx, dx
    int 0x21
    mov ah, 0x3e
    int 0x21
    mov ax, ds
    pop ds
    mov [CODESEG], ax
    retf
.fail:
    mov ax, 1
    mov [CODESEG], ax
    retf
dgroup_end:
