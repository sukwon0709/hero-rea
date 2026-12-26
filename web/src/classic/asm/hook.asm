; Resident part of the custom-AI bridge, patched into MAIN.EXE by autobattle.ts.
; Assemble: nasm -f bin hook.asm -o hook.bin
; Sections in output order:
;   stub       (30 B at 1cb6:418f..41ac) — pass-start hook called from 1cb6:3f8e (after 3e12 actionOrder)
;   stub2      (19 B at 1cb6:41b0..41c2) — per-unit ce50 hook called from 1cb6:cedf (dead e525&1 branch)
;   stub2_tail (10 B at 1cb6:41c5..41ce) — jump dispatcher (skips 2-byte MZ reloc at 1cb6:41c3..41c4)
;   dgroup     (61 B at DS:0x3ad7..3b13) — far pointer + dynamic AI file loader (runs with CS = DS)
;
; The blob is loaded into an 8 KB block (0x200 paragraphs) allocated via DOS INT 21h AH=48h instead
; of the cramped 1,984-byte copy-protection answer table (0000:a9a0). MAIN.EXE already resizes its
; own block (AH=4Ah) and uses AH=48h/49h for runtime allocations, leaving >300 KB of conventional
; memory free; DOS automatically frees the block when MAIN.EXE exits.

bits 16

CODEPTR   equ 0x3ad7        ; dword: 0000:CODESEG, the far address of the loaded AI blob
CODESEG   equ 0x3ad9        ; 0 = not loaded yet, 1 = load failed, else the blob's segment
BLOBPARAS equ 0x200         ; 512 paragraphs = 8,192 bytes allocated via DOS AH=48h
BLOBMAX   equ 0x2000        ; max bytes read from AI file into the allocated block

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
    dw 0, 0                  ; CODEPTR (3ad7), CODESEG (3ad9)
fname: db 'AI', 0            ; 3adb
loader:                      ; 3ade (preserves exact entry offset for stub/.tramp)
    mov ax, 0x3d00           ; open AI for reading (DS = DGROUP)
    mov dx, fname
    int 0x21
    jc .fail
    push ds                  ; save DGROUP
    push ax                  ; save file handle
    mov ah, 0x48             ; DOS allocate BLOBPARAS paragraphs (8 KB)
    mov bx, BLOBPARAS
    int 0x21
    pop bx                   ; BX = file handle (POP does not modify CF)
    jc .close_fail
    mov ds, ax               ; DS = allocated segment
    mov ah, 0x3f             ; read up to BLOBMAX bytes into DS:0000
    mov cx, BLOBMAX
    xor dx, dx
    int 0x21
    mov ah, 0x3e             ; close AI handle
    int 0x21
    mov ax, ds               ; return allocated segment in AX
    pop ds                   ; restore DGROUP
    jmp short .store
.close_fail:
    mov ah, 0x3e             ; close AI handle before returning failure
    int 0x21
    pop ds                   ; restore DGROUP
.fail:
    mov ax, 1                ; sentinel: load failed -> stay on stock game AI
.store:
    mov [CODESEG], ax
    retf
dgroup_end:
