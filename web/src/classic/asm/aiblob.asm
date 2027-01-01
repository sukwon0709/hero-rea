; Custom-AI bridge routine for Classic mode (loaded from file AI into an 8 KB DOS AH=48h block by hook.asm).
; Assemble: nasm -f bin aiblob.asm -o aiblob.bin  (total size incl. buf MUST be <= 0x2000 = 8192 B)
;
; Two entry points dispatched via AL:
;   AL == 0 (from 1cb6:3f8e via stub at 1cb6:418f, right after 1cb6:3e12 actionOrder):
;     - Installs INT 66h + GRPDRV AH=1Ah AI turbo speed-up hooks once and reads 1-byte AISPEED.
;     - On pass 0 ([bp-3]==0) with DS:0x3a3c bit 0 set: writes AISTATE.BIN
;       (seq + DGROUP:0000..fff0 + live map terrain [DS:0x677a]:0x0f00, 960 B)
;       and polls AIORDER.BIN (up to ~36s) until seq matches.
;     - Reads Format v3 Direct Action Queue (3 + count*6 B, max 93 B):
;         [seq, 0xfe, count(0..15)] + count * [slot, destX, destY, kind, id, targetSlot]
;       Overrides unit[slot].order (+0x08) to AI-chosen order 0..count-1 (unlisted allied NPCs
;       keep sequential orders after count) and activates direct_exec for pass 0.
;   AL == 1 (from 1cb6:cedf inside 1cb6:ce50 via stub2 at 1cb6:41b0):
;     - Runs for player units in pass 0 when direct_on == 1 (enemies/scripted/NPCs return AX=0).
;     - Validates legal destination via MAIN.EXE's own 1cb6:bd7e (occupancy), 1cb6:c9bc (ZOC BFS,
;       flags=0, exact move points [bp-1]), and 1cb6:c772 (path reachability).
;     - Executes 100% natively via MAIN.EXE routines (ZERO sprite ghosting, ZERO DGROUP hacks):
;         kind 0 (WAIT):   sets mode=4, tx=0xff, dest -> AX=1 (c3f4 walk + events, no attack)
;         kind 1 (ATTACK): validates enemy target -> sets e520=0xff, e51c=target -> AX=1 (c3f4 + cd4a)
;         kind 2 (TACTIC): validates MP & target side -> sets e520=id, e51c=target -> AX=1 (c3f4 + b2d6)
;         kind 3 (ITEM):   runs c3f4 walk + native b8c0/baf6/e91a + consumes item -> AX=2 (events + redraw)
;         kind 4 (PASS):   runs c3f4 walk + transfers item to adjacent ally -> AX=2 (events + redraw)
;         kind 5 (AUTO):   returns AX=0 (fallback to original ce50 AI)

bits 16
org 0

UNITS       equ 0xe2a2          ; 45 * 14-byte battle unit records in DGROUP
UNIT_SIZE   equ 14
PLAYER_END  equ 0xe2a2 + 15 * 14
OFFICERS    equ 0x7a94          ; 384 * 0x2c-byte officer records in DGROUP
OFF_SIZE    equ 0x2c
OFF_CNT     equ 384
TACTIC_PWR  equ 0x44c8          ; DS:0x44c8[0..35] tactic power table
TACTIC_MP   equ 0x44ec          ; DS:0x44ec[0..35] tactic MP cost table
LEARN_TBL   equ 0x4510          ; DS:0x4510[36 * 19] tactic learn level table
TACTIC_TERR equ 0x47bc          ; DS:0x47bc[3 * 4] allowed terrains per element
WEATHER_B   equ 0xe19a          ; DS:0xe196 + 4 battle weather (0..5; >=4 is RAIN)
MAP_W       equ 0xe194          ; DS:0xe194 map width
BOPT        equ 0x7a84          ; battleOptions word in DGROUP
MAP_SEG_PTR equ 0x677a          ; DS:0x677a live map segment (+0x0f00 = W*H live terrain)
TERRAIN_OFF equ 0x0f00
TERRAIN_LEN equ 0x03c0          ; 960 B (0x12c0 - 0x0f00)
SEG_DELTA   equ 0x313a - 0x1cb6 ; DGROUP - 1cb6 segment delta (0x1484)
SEG_0CF5_D  equ 0x313a - 0x0cf5 ; DGROUP - 0cf5 segment delta (0x2445)
DIR_REC     equ 6               ; [slot, destX, destY, kind, id, target]
MAX_PKT     equ 96              ; Format v3 packet is <= 93 B (3 + 15*6)
DIRECT_TBL  equ buf + MAX_PKT   ; 90 B (buf+96..185): disjoint from v3 packet (buf+0..92)
BUF_TOTAL   equ MAX_PKT + 15 * DIR_REC ; 186 B total scratch buffer

start:
    test al, al
    jnz direct_exec

    mov [cs:dgroup_seg], ds
    mov ax, ds
    sub ax, SEG_DELTA
    mov [cs:seg1cb6], ax
    mov ax, ds
    sub ax, SEG_0CF5_D
    mov [cs:seg0cf5], ax
    mov byte [cs:direct_on], 0

    test byte [0x3a3c], 1          ; 0인 플레이 (자동전투) active?
    jnz .ai_active
    call restore_bopt
    retf

.ai_active:
    call init_speed
    call apply_bopt
    cmp byte [bp-3], 0             ; pass 0 = player side; pass 1 = enemy side
    je .player_pass
    retf

.player_pass:
    push si
    push di
    push es
    push ds

    push cs
    pop es
    call read_orders               ; quick check: 0xff means custom AI is off
    cmp byte [cs:buf], 0xff
    je .done

    ; Seed seq from BIOS PIT tick on first turn after AI load (prevents reload seq=1 collision)
    cmp byte [cs:seq], 0
    jne .inc_seq
    push ds
    xor ax, ax
    mov ds, ax
    mov al, [0x46c]
    pop ds
    and al, 0x7f
    jnz .seq_set
    mov al, 1
.seq_set:
    mov [cs:seq], al
    jmp short .seqok
.inc_seq:
    inc byte [cs:seq]              ; next sequence number, 1..127
    jns .seqok
    mov byte [cs:seq], 1
.seqok:
    push cs
    pop ds
    ; Invalidate any stale AIORDER.BIN (write 1-byte 0x00 pending marker) BEFORE dumping AISTATE.BIN
    ; so a leftover order from a prior turn or reloaded battle can NEVER match seq!
    mov ah, 0x3c
    xor cx, cx
    mov dx, oname
    int 0x21
    jc .write_state
    xchg bx, ax
    mov ah, 0x40
    mov cx, 1
    mov dx, zero_byte
    int 0x21
    mov ah, 0x3e
    int 0x21
.write_state:
    mov ah, 0x3c                   ; create/truncate AISTATE.BIN
    xor cx, cx
    mov dx, sname
    int 0x21
    jc .done
    xchg bx, ax
    mov ah, 0x40                   ; write 1-byte seq
    mov cx, 1
    mov dx, seq
    int 0x21
    pop ds                         ; restore DGROUP
    push ds
    mov ah, 0x40                   ; write DGROUP:0000..fff0
    mov cx, 0xfff0
    xor dx, dx
    int 0x21
    mov ax, [MAP_SEG_PTR]          ; live map segment handle ([DS:0x677a])
    test ax, ax
    jz .close_state
    push ds
    mov ds, ax
    mov ah, 0x40                   ; append live terrain [mapSeg:0x0f00] (960 B)
    mov cx, TERRAIN_LEN
    mov dx, TERRAIN_OFF
    int 0x21
    pop ds
.close_state:
    mov ah, 0x3e                   ; close AISTATE.BIN
    int 0x21

    mov si, 655                    ; wait up to ~36s (18.2 ticks/s) for AIORDER.BIN
.wait:
    sti
    hlt
    mov ah, 1                      ; peek BIOS key buffer: abort wait immediately on keypress
    int 0x16                       ; (leaves key queued for MAIN.EXE 1cb6:3fab exit check)
    jnz .done
    call read_orders               ; CX = bytes read (0 on error or mid-truncation)
    jc .next
    test cx, cx                    ; 0-byte read mid-write: never treat buf[0]=0xff sentinel as ORDERS_OFF
    jz .next
    mov al, [cs:buf]
    cmp al, 0xff                   ; Custom AI turned off mid-wait -> exit immediately
    je .done
    cmp al, [cs:seq]
    jne .next

    ; --- Format v3: [seq, 0xfe, count(<=15)] + count * 6 bytes ---
    cmp cx, 3
    jb .next
    cmp byte [cs:buf + 1], 0xfe
    jne .next
    xor ax, ax
    mov al, [cs:buf + 2]           ; count
    cmp al, 15
    ja .next
    mov dl, DIR_REC
    mul dl
    add ax, 3
    cmp cx, ax
    jne .next

    ; Clear DIRECT_TBL (90 B -> 0xff) and player unit orders (+8 -> 0xff)
    mov di, DIRECT_TBL
    mov cx, 15 * DIR_REC
    mov al, 0xff
    cld
    rep stosb                      ; ES = CS
    mov bx, UNITS + 8
    mov cx, 15
.clr_ord:
    mov byte [bx], 0xff
    add bx, UNIT_SIZE
    loop .clr_ord

    ; Load queued direct actions in exact AI-chosen order 0..count-1
    xor cx, cx
    mov cl, [cs:buf + 2]
    mov si, buf + 3
    xor dl, dl
    jcxz .fill_rest
.load_dir:
    mov al, [cs:si]
    cmp al, 15
    jae .ld_next
    push ax
    mov ah, UNIT_SIZE
    mul ah
    mov bx, ax
    mov [UNITS + bx + 8], dl
    inc dl
    pop ax
    mov ah, DIR_REC
    mul ah
    mov di, DIRECT_TBL
    add di, ax
    push ds
    push cs
    pop ds
    push cx
    mov cx, DIR_REC
    rep movsb                      ; advances SI by 6
    pop cx
    pop ds
    jmp short .ld_loop
.ld_next:
    add si, DIR_REC
.ld_loop:
    loop .load_dir

.fill_rest:
    mov bx, UNITS + 8
    mov cx, 15
.fr_loop:
    cmp byte [bx], 0xff
    jne .fr_skip
    mov [bx], dl
    inc dl
.fr_skip:
    add bx, UNIT_SIZE
    loop .fr_loop
    mov byte [cs:direct_on], 1
    jmp short .done

.next:
    push ds
    xor ax, ax
    mov ds, ax
    mov ax, [0x46c]
    pop ds
    cmp ax, [cs:tick]
    je .wait
    mov [cs:tick], ax
    dec si
    jnz .wait

.done:
    pop ds
    pop es
    pop di
    pop si
    retf

; ============================================================================
; Per-unit direct_exec (called from 1cb6:cedf via stub2 with AL=1):
;   In:  DS = SS = DGROUP, SI = &units[slot], BP = ce50 frame ([bp-1] = mp)
;   Out: AX = 0 -> fallback to original ce50 switch(mode)
;        AX = 1 -> jump to 1cb6:d073 (c3f4 walk + 8a6e + cd4a/b2d6 + 8ad2 + 4abc + 5e0e)
;        AX = 2 -> jump to 1cb6:d0b6 (already walked + item/pass done -> 8ad2 + 4abc + 5e0e)
; ============================================================================
direct_exec:
    push si
    push di
    push es
    push ds

    cmp byte [cs:direct_on], 1
    jne .fb0
    test byte [0x3a3c], 1
    jz .fb0
    cmp si, UNITS
    jb .fb0
    cmp si, PLAYER_END
    jae .fb0
    test byte [si + 0x0a], 0x04    ; confused unit (flag 0x04) -> original ce50
    jnz .fb0

    mov al, [si + 2]               ; unit.slot (0..14)
    cmp al, 15
    jae .fb0
    mov ah, DIR_REC
    mul ah
    mov di, DIRECT_TBL
    add di, ax                     ; CS:DI = [slot, destX, destY, kind, id, target]
    mov al, [cs:di + 3]            ; kind
    cmp al, 5
    jae .fb0
    mov byte [cs:di + 3], 0xff     ; consume once

    ; --- Step 1: Validate & prepare move to (destX, destY) ---
    mov bl, [cs:di + 1]
    mov bh, [cs:di + 2]
    mov [0xe51e], bl
    mov [0xe51f], bh
    cmp bl, [si + 3]
    jne .need_move
    cmp bh, [si + 4]
    je .move_ok

.need_move:
    push ax
    push di
    mov bx, 0xe51e
    mov ax, 0xbd7e                 ; occupancy check
    call call_1cb6
    pop di
    cmp al, 0xff
    pop ax
    jne .fb0

    push ax
    push di
    lea bx, [si + 3]
    push bx                        ; start-pos ptr
    xor bh, bh
    mov bl, [bp - 1]               ; exact DOS move points
    push bx
    push word 0x0000               ; flags = 0 (ZOC respected, ZERO RNG!)
    push word 0x00ff
    push word 0x00ff
    push si
    mov ax, 0xc9bc                 ; legal BFS grid
    call call_1cb6

    lea bx, [si + 3]
    push bx
    push word 0xe51e
    push word 0x00ff
    push word 0x0000
    push si
    mov ax, 0xc772                 ; path reachability check
    call call_1cb6
    mov es, dx
    mov bx, ax
    mov cl, [es:bx]
    pop di
    pop ax
    cmp cl, 0xff
    je .fb0

.move_ok:
    cmp al, 0
    je .do_wait
    cmp al, 1
    je .do_attack
    cmp al, 2
    je .do_tactic
    cmp al, 3
    je .do_item
    cmp al, 4
    je .do_pass
.fb0:
    xor ax, ax
    jmp .dx_out

.do_wait:
    mov byte [si + 0x0b], 4        ; mode 4 -> skip cd4a/b2d6
    mov byte [si + 5], 0xff
    mov byte [si + 6], 0xff        ; prevent 8a6e flipping mode to 3
    mov ax, [0xe51e]
    cmp ax, [si + 3]
    jne .ret1
    or byte [si + 0x0a], 0x80      ; waited in place -> still trigger 8ad2 events
.ret1:
    mov ax, 1
    jmp .dx_out

.do_attack:
    mov al, [cs:di + 5]
    cmp al, 15
    jb .do_wait                    ; NEVER attack an ally
    call chk_field
    jc .do_wait
    mov byte [si + 0x0b], 1
    mov [si + 5], al
    mov byte [0xe520], 0xff
    mov [0xe51c], al
    jmp short .ret1

.do_tactic:
    mov bl, [cs:di + 4]
    cmp bl, 36
    jae .do_wait
    xor bh, bh
    mov al, [TACTIC_MP + bx]
    cmp [si + 0x0d], al
    jb .do_wait
    ; Verify caster actually learned this tactic: LEARN_TBL[tid * 19 + cls] <= level
    push bx
    push di
    mov di, si
    call off_ptr                   ; BX = &officers[caster]
    pop di
    jc .tac_pop_wait
    mov al, [bx + 0x20]            ; caster.cls (0..18)
    mov cl, [bx + 0x21]            ; caster.level
    pop bx                         ; BX = tid (0..35)
    push bx
    push ax
    mov ax, bx
    mov ah, 19
    mul ah                         ; AX = tid * 19
    pop dx                         ; DL = cls
    xor dh, dh
    add ax, dx
    mov bx, ax
    cmp [LEARN_TBL + bx], cl
    pop bx                         ; preserves flags from cmp
    ja .do_wait
    mov al, [cs:di + 5]
    cmp bl, 30
    jae .tac_set
    xor dh, dh                     ; allowSelf = 0 (enemy target)
    cmp bl, 21
    jae .tac_ally
    cmp al, 15
    jb .do_wait
    jmp short .tac_chk
.tac_ally:
    cmp al, 15
    jae .do_wait
    mov dh, 1                      ; allowSelf = 1 (ally target)
.tac_chk:
    call chk_field_cx              ; CX = &units[target], preserves AL, BX, DX, SI, DI
    jc .do_wait
    push ax                        ; save targetSlot
    mov al, [TACTIC_PWR + bx]      ; power (0..2)
    call chk_range_80              ; verify target in 0x80|power range from [0xe51e]
    pop ax
    jc .do_wait
.tac_set:
    mov byte [si + 0x0b], 1
    mov byte [si + 5], 0xff        ; clear stale target from prior turns
    mov [0xe520], bl
    mov [0xe51c], al
    jmp .ret1
.tac_pop_wait:
    pop bx
    jmp .do_wait

.do_item:
    call user_item_ptr             ; BX = &user.items[id], DL = itemId, CF=1 if invalid/empty
    jc .do_wait

    cmp dl, 0x1b
    jb .do_wait
    cmp dl, 0x20
    jbe .item_sheal
    cmp dl, 0x34
    jb .chk_area
    cmp dl, 0x36
    jbe .item_sheal
    jmp .do_wait
.chk_area:
    cmp dl, 0x2e
    jb .chk_bomb
    cmp dl, 0x33
    jbe .item_aheal
    jmp .do_wait
.chk_bomb:
    cmp dl, 0x22
    jb .do_wait
    cmp dl, 0x2a
    jbe .item_bomb
    jmp .do_wait

.item_sheal:
    mov al, [cs:di + 5]
    cmp al, 15
    jae .do_wait
    call chk_field_cx              ; CX = &units[AL], preserves DI, AL, BX, DX, SI
    jc .do_wait
    mov dh, 3                      ; kind
    cmp dl, 0x34
    jae .sh_sub34
    mov dh, 1
    cmp dl, 0x1e
    jae .sh_sub1e
    mov dh, 2
    sub dl, 0x1b
    jmp short .sh_chk
.sh_sub34:
    sub dl, 0x34
    jmp short .sh_chk
.sh_sub1e:
    sub dl, 0x1e
.sh_chk:                           ; DL = power (0..2), DH = kind (1..3)
    push dx
    mov al, dl                     ; power
    mov dh, 1                      ; allowSelf = 1
    call chk_range_80              ; verify target in 0x80|power range from [0xe51e]
    pop dx
    jc .do_wait
    call chk_heal_useful           ; verify heal is not wasted (mirrors 1cb6:a200 without UI)
    jc .do_wait
    push cx                        ; walk_and_focus preserves BX, DX, DI, SI (not CX)
    call walk_and_focus
    pop cx
    shl dl, 4
    or dl, dh
    xor dh, dh
    push bx
    push dx                        ; (power<<4)|kind
    push word 0x00ff               ; no caster bonus
    push word 0x0000
    push cx                        ; target unit ptr
    mov ax, 0xb8c0                 ; native single heal
    call call_1cb6
    pop bx
    jmp .item_consume

.item_aheal:
    mov al, dl
    sub al, 0x2e
    xor ah, ah
    mov cl, 3
    div cl                         ; AH = areaSub (0..2)
    mov dh, 1
    cmp dl, 0x31
    jb .ah_scan
    inc dh                         ; DH = kind (2 = morale)
.ah_scan:
    mov dl, ah                     ; DL = areaSub (0..2), DH = kind (1..2)
    push bx
    push di
    mov di, UNITS
    mov bx, 15
.ah_lp:
    cmp byte [di + 9], 2           ; Status.Field?
    jne .ah_next
    push dx
    mov cx, di
    mov al, dl                     ; areaSub
    mov dh, 1                      ; allowSelf = 1
    call chk_range_80
    pop dx
    jnc .ah_found
.ah_next:
    add di, UNIT_SIZE
    dec bx
    jnz .ah_lp
    pop di
    pop bx
    jmp .do_wait
.ah_found:
    pop di
    pop bx
    call walk_and_focus
    push bx
    xor ax, ax
    mov al, dl                     ; areaSub
    push ax
    xor ax, ax
    mov al, dh                     ; kind
    push ax
    push word 0x0000
    push si
    mov ax, 0xbaf6                 ; native area heal
    call call_1cb6
    pop bx
    jmp .item_consume

.item_bomb:
    mov al, [cs:di + 5]
    cmp al, 15
    jb .do_wait
    call chk_field_cx              ; verify enemy target is alive on field (preserves DI, AL, BX, DX, SI)
    jc .do_wait
    push ax                        ; preserve targetSlot
    mov al, dl
    sub al, 0x22
    xor ah, ah
    push cx
    mov cl, 3
    div cl                         ; AL = 0..2, AH = power (0..2)
    pop cx
    mov dl, 2
    sub dl, al                     ; DL = element (0=fire, 1=water, 2=rock)
    mov dh, ah                     ; DH = power (0..2)
    test dl, dl
    jnz .bomb_no_rain
    cmp byte [WEATHER_B], 4        ; rain blocks fire books (WEATHER_TYPE[4..5] == RAIN)
    jae .bomb_pop_wait
.bomb_no_rain:
    push dx
    mov al, dh                     ; power
    xor dh, dh                     ; allowSelf = 0
    call chk_range_80              ; verify target in 0x80|power range from [0xe51e]
    pop dx
    jc .bomb_pop_wait
    ; Verify target live terrain matches DS:TACTIC_TERR[element * 4 .. +3]
    push bx
    push dx
    mov bx, cx                     ; BX = &units[target]
    mov al, [bx + 4]               ; target.y
    mul byte [MAP_W]               ; AX = y * width
    mov bl, [bx + 3]               ; target.x
    xor bh, bh
    add bx, ax
    mov ax, [MAP_SEG_PTR]
    test ax, ax
    jz .bomb_terr_bad
    push es
    mov es, ax
    mov al, [es:bx + TERRAIN_OFF]
    pop es
    cmp al, 0xff
    je .bomb_terr_bad
    mov bl, dl                     ; element (0..2)
    xor bh, bh
    shl bx, 2
    add bx, TACTIC_TERR
    cmp al, [bx]
    je .bomb_terr_ok
    cmp al, [bx + 1]
    je .bomb_terr_ok
    cmp al, [bx + 2]
    je .bomb_terr_ok
    cmp al, [bx + 3]
    je .bomb_terr_ok
.bomb_terr_bad:
    pop dx
    pop bx
.bomb_pop_wait:
    pop ax
    jmp .do_wait
.bomb_terr_ok:
    pop dx                         ; DL = element, DH = power
    pop bx                         ; BX = &user.items[id]
    shl dl, 4
    or dl, dh                      ; DL = (element << 4) | power
    xor dh, dh
    call walk_and_focus            ; preserves BX, DX, DI, SI
    pop ax                         ; AL = targetSlot
    push bx
    xor cx, cx
    mov cl, [si + 2]
    push cx                        ; user slot
    xor ah, ah
    push ax                        ; targetSlot
    push word 0x0003               ; kind = 3 (bomb)
    push dx
    push word 0xe52e
    mov ax, 0xe91a                 ; native bomb attack
    call call_1cb6
    pop bx

.item_consume:
    mov byte [bx], 0xff
.ret2:
    or byte [si + 0x0a], 0x80      ; guarantee acted flag so 1cb6:d0b6 always runs 8ad2 + 5e0e
    mov ax, 2
    jmp .dx_out

.do_pass:
    call user_item_ptr             ; BX = &user.items[id], DL = itemId
    jc .do_wait
    mov al, [cs:di + 5]
    cmp al, 15
    jae .do_wait
    cmp al, [si + 2]
    je .do_wait
    call chk_field_cx              ; CX = &units[target]
    jc .do_wait
    ; Verify Manhattan distance == 1 from dest [0xe51e] to target before walking
    push di
    mov di, cx
    mov al, [0xe51e]
    sub al, [di + 3]
    jns .dx_pos
    neg al
.dx_pos:
    mov ah, [0xe51f]
    sub ah, [di + 4]
    jns .dy_pos
    neg ah
.dy_pos:
    add al, ah
    pop di
    cmp al, 1
    jne .do_wait
    push bx
    push di
    mov di, cx
    call off_ptr
    pop di
    jc .pass_fail
    add bx, 0x23
    mov dx, 8
.find_free:
    cmp byte [bx], 0xff
    je .have_free
    inc bx
    dec dx
    jnz .find_free
.pass_fail:
    pop bx
    jmp .do_wait
.have_free:
    mov dx, bx                     ; DX = &target.items[free]
    pop bx                         ; BX = &user.items[id]
    call walk_and_focus            ; native c3f4 walk (preserves BX, DX, DI, SI)
    mov al, [bx]
    mov di, dx
    mov [di], al
    jmp short .item_consume

.dx_out:
    pop ds
    pop es
    pop di
    pop si
    retf

; Helper: far-calls 1cb6:AX preserving exact Pascal stack frame.
call_1cb6:
    pop word [cs:tmp_ret]
    mov [cs:fn_off], ax
    push cs
    push word [cs:tmp_ret]
    jmp far [cs:fn_off]

; Helper: far-calls 0cf5:AX preserving exact Pascal stack frame.
call_0cf5:
    pop word [cs:tmp_ret]
    mov [cs:fn0cf5_off], ax
    push cs
    push word [cs:tmp_ret]
    jmp far [cs:fn0cf5_off]

; Helper: checks whether target unit DS:CX is within range shape (0x80 | AL) from [0xe51e]=(destX,destY).
; DH = allowSelf (0 or 1). Returns CF=0 if in range, CF=1 if out of range. Preserves BX, CX, DX, SI, DI.
chk_range_80:
    push bx
    push dx
    mov bx, cx
    mov dl, [bx + 3]               ; target.x
    sub dl, [0xe51e]
    jns .cr_dx
    neg dl
.cr_dx:
    mov ah, [bx + 4]               ; target.y
    sub ah, [0xe51f]
    jns .cr_dy
    neg ah
.cr_dy:
    mov bl, dl
    add bl, ah                     ; BL = |dx| + |dy|
    jnz .cr_nz
    test dh, dh
    jz .cr_bad
    jmp short .cr_ok
.cr_nz:
    cmp al, 0
    je .cr_p0
    cmp al, 1
    je .cr_p1
    cmp al, 2
    jne .cr_bad
    cmp dl, 2
    ja .cr_bad
    cmp ah, 2
    ja .cr_bad
    cmp bl, 3
    ja .cr_bad
    jmp short .cr_ok
.cr_p0:
    cmp dl, 1
    ja .cr_bad
    cmp ah, 1
    ja .cr_bad
    jmp short .cr_ok
.cr_p1:
    cmp bl, 2
    ja .cr_bad
.cr_ok:
    pop dx
    pop bx
    clc
    ret
.cr_bad:
    pop dx
    pop bx
    stc
    ret

; Helper: checks healUseful(kind=DH, targetUnit=DS:CX) without UI messages (mirrors 1cb6:a200).
; Returns CF=0 if useful, CF=1 if wasted. Preserves BX, CX, DX, SI, DI.
chk_heal_useful:
    push bx
    push cx
    push dx
    push di
    mov di, cx                     ; DI = &units[target]
    test dh, 2                     ; morale/confusion heal?
    jz .hu_hp
    cmp byte [di + 0x0c], 100      ; target.morale < 100?
    jb .hu_ok
    test byte [di + 0x0a], 0x02    ; target confused?
    jnz .hu_ok
.hu_hp:
    test dh, 1                     ; HP heal?
    jz .hu_bad
    call off_ptr                   ; BX = &officers[target.officer]
    jc .hu_bad
    push bx                        ; preserve officer ptr across 0cf5:73b8
    push bx                        ; arg0 for 0cf5:73b8(officerPtr)
    mov ax, 0x73b8
    call call_0cf5                 ; AX = maxHp(target)
    pop bx
    cmp ax, [bx + 0x1e]            ; maxHp == hp -> full -> not useful
    je .hu_bad
.hu_ok:
    pop di
    pop dx
    pop cx
    pop bx
    clc
    ret
.hu_bad:
    pop di
    pop dx
    pop cx
    pop bx
    stc
    ret

; Helper: runs native 1cb6:c3f4(si) walk + 1cb6:8e82(si, 2) focus, preserving BX, DX, DI, SI.
walk_and_focus:
    push bx
    push dx
    push di
    push si
    mov ax, 0xc3f4
    call call_1cb6
    push word 0x0002
    push si
    mov ax, 0x8e82
    call call_1cb6
    pop di
    pop dx
    pop bx
    ret

; Helper: looks up &officers[si].items[cs:di+4] -> BX, DL=itemId, CF=1 if bad/empty. Preserves DI, SI.
user_item_ptr:
    xor ax, ax
    mov al, [cs:di + 4]
    cmp al, 8
    jae .uip_bad
    push ax
    push di
    mov di, si
    call off_ptr
    pop di
    pop ax
    jc .uip_bad
    add bx, 0x23
    add bx, ax
    mov dl, [bx]
    cmp dl, 0xff
    je .uip_bad
    clc
    ret
.uip_bad:
    stc
    ret

; Helper: chk_field into CX, preserving DI and AL.
chk_field_cx:
    push di
    call chk_field
    mov cx, di
    pop di
    ret

; Helper: AL = unit slot (<45) -> DI = &units[AL], CF=0 if status == Field (2), else CF=1. Preserves AL, CX, DX, SI, DS, ES.
chk_field:
    cmp al, 45
    jae .cf_bad
    push ax
    mov ah, UNIT_SIZE
    mul ah
    add ax, UNITS
    mov di, ax
    pop ax
    cmp byte [di + 9], 2
    jne .cf_bad
    clc
    ret
.cf_bad:
    stc
    ret

; Helper: DI = &units[slot], DS = DGROUP -> BX = &officers[id] (CF=1 if id >= OFF_CNT). Preserves CX, DX, SI, DI, DS, ES.
off_ptr:
    mov ax, [di]
    cmp ax, OFF_CNT
    jae .op_bad
    push dx
    mov bx, OFF_SIZE
    mul bx
    pop dx
    add ax, OFFICERS
    mov bx, ax
    clc
    ret
.op_bad:
    stc
    ret

; Reads AIORDER.BIN into buf. CF set (and buf = 0xff) when it cannot be opened, else CX = bytes read.
read_orders:
    push ds
    push cs
    pop ds
    mov byte [buf], 0xff
    mov ax, 0x3d00
    mov dx, oname
    int 0x21
    jc .out
    xchg bx, ax
    mov ah, 0x3f
    mov cx, MAX_PKT
    mov dx, buf
    int 0x21
    mov cx, ax
    jnc .close
    xor cx, cx
.close:
    mov ah, 0x3e
    int 0x21
    clc
.out:
    pop ds
    ret

; Installs INT 66h F0h/F1h + GRPDRV AH=1Ah speed-up wrappers once and reads 1-byte AISPEED (1..10).
init_speed:
    mov [cs:dgroup_seg], ds
    cmp byte [cs:hooked], 0
    jne .read_spd
    mov byte [cs:hooked], 1
    push es
    mov ax, 0x3566
    int 0x21
    mov ax, es
    or ax, bx
    jz .try_grp
    mov [cs:orig66_off], bx
    mov [cs:orig66_seg], es
    push ds
    push cs
    pop ds
    mov ax, 0x2566
    mov dx, int66_hook
    int 0x21
    pop ds
.try_grp:
    mov ax, 0x3518
    int 0x21
    mov ax, es
    or ax, bx
    jz .no_grp
    cmp byte [es:bx + 5], 0xea
    jne .no_grp
    cmp word [es:bx + 10], 0x5247
    jne .no_grp
    cmp word [es:bx + 12], 0x5041
    jne .no_grp
    cli
    mov [cs:grp_vec_off], bx
    mov [cs:grp_vec_seg], es
    mov ax, [es:bx + 6]
    mov [cs:orig_grp_off], ax
    mov ax, [es:bx + 8]
    mov [cs:orig_grp_seg], ax
    mov word [es:bx + 6], grp_hook
    mov [es:bx + 8], cs
    sti
.no_grp:
    pop es
.read_spd:
    push ds
    push cs
    pop ds
    mov ax, 0x3d00
    mov dx, spname
    int 0x21
    jc .spd_out
    xchg bx, ax
    mov ah, 0x3f
    mov cx, 1
    mov dx, speed_mul
    int 0x21
    mov ah, 0x3e
    int 0x21
    cmp byte [speed_mul], 1
    jb .spd_clamp
    cmp byte [speed_mul], 10
    jbe .spd_out
.spd_clamp:
    mov byte [speed_mul], 1
.spd_out:
    pop ds
    ret

apply_bopt:
    cmp byte [cs:speed_mul], 1
    jbe restore_bopt
    cmp byte [cs:bopt_saved], 0
    jne .have_orig
    mov ax, [BOPT]
    mov [cs:orig_bopt], ax
    mov byte [cs:bopt_saved], 1
.have_orig:
    mov ax, [cs:orig_bopt]
    and al, 0xf0
    or al, 0x04
    cmp byte [cs:speed_mul], 3
    jb .store_bopt
    and al, 0x0f
    or al, 0x10
    cmp byte [cs:speed_mul], 5
    jb .store_bopt
    or ah, 0x10
.store_bopt:
    mov [BOPT], ax
    ret

restore_bopt:
    cmp byte [cs:bopt_saved], 0
    je .rb_ret
    mov ax, [cs:orig_bopt]
    mov [BOPT], ax
    mov byte [cs:bopt_saved], 0
.rb_ret:
    ret

scale_bx:
    test bx, bx
    jz .sb_ret
    cmp byte [cs:speed_mul], 1
    jbe .sb_ret
    push ds
    mov ds, [cs:dgroup_seg]
    test byte [0x3a3c], 1
    pop ds
    jz .sb_ret
    push ax
    push cx
    push dx
    xor dx, dx
    xor ch, ch
    mov cl, [cs:speed_mul]
    mov ax, bx
    add ax, [cs:si]
    adc dx, 0
    div cx
    mov [cs:si], dx
    mov bx, ax
    pop dx
    pop cx
    pop ax
.sb_ret:
    ret

int66_hook:
    cmp byte [cs:bopt_saved], 0
    je .chk_timer
    push ds
    mov ds, [cs:dgroup_seg]
    test byte [0x3a3c], 1
    jnz .ai_on_66
    push ax
    call restore_bopt
    pop ax
.ai_on_66:
    pop ds
.chk_timer:
    cmp ah, 0xf0
    je .is_timer
    cmp ah, 0xf1
    jne .chain
.is_timer:
    test al, al
    jz .chain
    push si
    mov si, spd_rem
    call scale_bx
    pop si
.chain:
    jmp far [cs:orig66_off]

grp_hook:
    cmp ah, 0x01
    je .grp_term
    cmp ah, 0x1a
    jne .grp_chain
    test bx, bx
    jz .grp_chain
    push si
    mov si, grp_rem
    call scale_bx
    pop si
    test bx, bx
    jnz .grp_chain
    retf
.grp_term:
    push ax
    push bx
    push dx
    push ds
    push es
    mov ds, [cs:dgroup_seg]
    call restore_bopt
    cli
    mov ax, [cs:orig_grp_off]
    mov dx, [cs:orig_grp_seg]
    les bx, [cs:grp_vec_off]
    mov [es:bx + 6], ax
    mov [es:bx + 8], dx
    sti
    mov dx, [cs:orig66_off]
    mov ax, [cs:orig66_seg]
    or ax, dx
    jz .no_un66
    mov ds, [cs:orig66_seg]
    mov ax, 0x2566
    int 0x21
.no_un66:
    mov byte [cs:hooked], 0
    pop es
    pop ds
    pop dx
    pop bx
    pop ax
.grp_chain:
    jmp far [cs:orig_grp_off]

seq:          db 0
tick:         dw 0
direct_on:    db 0
hooked:       db 0
speed_mul:    db 1
bopt_saved:   db 0
orig_bopt:    dw 0
dgroup_seg:   dw 0
fn_off:       dw 0
seg1cb6:      dw 0
fn0cf5_off:   dw 0
seg0cf5:      dw 0
zero_byte:    db 0
tmp_ret:      dw 0
orig66_off:   dw 0
orig66_seg:   dw 0
spd_rem:      dw 0
grp_vec_off:  dw 0
grp_vec_seg:  dw 0
orig_grp_off: dw 0
orig_grp_seg: dw 0
grp_rem:      dw 0
sname:        db 'AISTATE.BIN', 0
oname:        db 'AIORDER.BIN', 0
spname:       db 'AISPEED', 0
buf:          times BUF_TOTAL db 0
