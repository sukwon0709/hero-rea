; The custom-AI bridge, loaded by hook.asm from the file AI to image 0000:a9a0 (at most 0x7c0 bytes).
; Assemble: nasm -f bin aiblob.asm -o aiblob.bin
;
; Far-called at the start of every computer pass of 1cb6:3f32, with DS = DGROUP and BP = that
; function's frame ([bp-3] = pass: 0 player side, 1 enemy). It only acts in pass 0 while the
; zero-player mode is on (DS:0x3a3c bit 0), and only when the page has turned the custom AI on:
;
;   AIORDER.BIN  written by the page:
;     legacy:   byte 0 = seq (0xff = off), bytes 1..210 = 15 player unit records (DS:0xe2a2)
;     extended: + tacticCount (0..15), tacticCount * 12 bytes (pure DGROUP, no unverified far calls):
;                 { u8 casterSlot (0..14, or 0xfe = area continuation),
;                   u8 mpCost, u8 expAdd, u8 targetSlot (0..44),
;                   u16 hpAdd, u16 maxHp, u8 moraleAdd, u8 moraleSub, u8 flagSet, u8 flagClr }
;               + optional itemCount (0..15), itemCount * 10 bytes:
;                 { u8 userSlot (0..14, or 0xfe = area continuation),
;                   u8 itemIdx (0..7), u8 itemId, u8 targetSlot (0..14),
;                   u16 hpAdd, u16 maxHp, u8 moraleAdd, u8 flags (bit 0 = cure confuse) }
;               + optional moveCount (0..15), moveCount * 3 bytes (executed BEFORE tactics & items):
;                 { u8 slot (0..14), u8 destX, u8 destY }
;   AISTATE.BIN  written here: byte 0 = sequence number (1..127), then DGROUP:0000..fff0.
;
; Execution order after copying the 15 player unit records into DGROUP:
;   1) Pre-moves: validate bounds & empty mapSeg:0x12c0[destY*W+destX] == 0xff, update unit x/y,
;      mapSeg:unitAt, and Moved flag (0x40). Enables move-then-heal / move-then-item / exact tiles.
;   2) Direct tactics: validate caster MP/status/flags, deduct MP, mark Acted (0x80), add EXP with
;      level-up carry (<99), and apply ally-only heals/cures (target<15) or enemy-only debuffs
;      (target>=15) directly in DGROUP — hardware-enforcing zero friendly-fire!
;   3) Direct healing items: validate inventory slot == itemId, consume (0xff), mark Acted (0x80),
;      and apply clamped HP/morale/confusion recovery directly in DGROUP.

bits 16
org 0

UNITS       equ 0xe2a2
UNITBYTES   equ 14 * 15
OFFICERS    equ 0x7a94
OFF_SIZE    equ 0x2c
OFF_CNT     equ 384
MAP_W       equ 0xe194             ; DS:0xe194 = map width (u8)
MAP_H       equ 0xe195             ; DS:0xe195 = map height (u8)
MAP_SEG_VAR equ 0x677a             ; DS:0x677a = map scratch segment word
UNITAT_OFF  equ 0x12c0             ; mapSeg:0x12c0 = unitAt[y * width + x]
ACT_OFF     equ 1 + UNITBYTES      ; offset 211 in buf
MAX_ACT     equ 15
ACT_REC     equ 12
ACT_MAXB    equ 1 + MAX_ACT * ACT_REC   ; 181 bytes max
MAX_ITEM    equ 10
ITEM_REC    equ 10
ITEM_MAXB   equ 1 + MAX_ITEM * ITEM_REC ; 101 bytes max
MAX_MOVE    equ 12
MOVE_REC    equ 3
MOVE_MAXB   equ 1 + MAX_MOVE * MOVE_REC ; 37 bytes max
MAX_PKT     equ 1 + UNITBYTES + ACT_MAXB + ITEM_MAXB + MOVE_MAXB
TIMEOUT     equ 655                ; timer ticks (18.2/s -> ~36s, supports up to 30s lookahead)

entry:
    test byte [0x3a3c], 1
    jz .ret
    call init_speed
    cmp byte [bp-3], 0
    jne .ret
    push si
    push di
    push es
    push ds
    push cs
    pop es
    call read_orders               ; page off -> nothing to do
    cmp byte [cs:buf], 0xff
    je .done
    inc byte [cs:seq]
    jns .seqok
    mov byte [cs:seq], 1
.seqok:
    ; AISTATE.BIN
    push cs
    pop ds
    mov ah, 0x3c
    xor cx, cx
    mov dx, sname
    int 0x21
    jc .done
    xchg bx, ax
    mov ah, 0x40
    mov cx, 1
    mov dx, seq
    int 0x21
    pop ds
    push ds
    mov ah, 0x40
    mov cx, 0xfff0
    xor dx, dx
    int 0x21
    mov ah, 0x3e
    int 0x21
    ; wait for the answer
    mov si, TIMEOUT
.wait:
    sti
    hlt                            ; until the next interrupt (the timer at the latest)
    call read_orders
    jc .next
    mov al, [cs:buf]
    cmp al, [cs:seq]
    jne .next
    ; accept legacy length (1 + UNITBYTES)
    cmp cx, 1 + UNITBYTES
    je .copy_legacy
    ; extended: 1 + UNITBYTES + (1 + act*12) [+ (1 + item*10) [+ (1 + move*3)]]
    cmp cx, 1 + UNITBYTES + 1
    jb .next
    xor ax, ax
    mov al, [cs:buf + ACT_OFF]
    cmp al, MAX_ACT
    ja .next
    mov dl, ACT_REC
    mul dl                         ; AX = actCount * 12
    add ax, 1 + UNITBYTES + 1      ; AX = end of tactic queue
    cmp cx, ax
    je .copy_tactics_only
    ; parse item queue
    mov bx, ax                     ; BX = item_off
    inc ax
    cmp cx, ax
    jb .next
    xor dx, dx
    mov dl, [cs:buf + bx]          ; DL = itemCount
    cmp dl, MAX_ITEM
    ja .next
    push ax                        ; save BX + 1
    mov al, dl
    mov ah, ITEM_REC
    mul ah                         ; AX = itemCount * 10
    pop dx                         ; DX = BX + 1
    add ax, dx                     ; AX = end of item queue
    mov [cs:item_off], bx
    cmp cx, ax
    je .copy_no_moves
    ; parse optional pre-move queue
    mov bx, ax                     ; BX = move_off
    inc ax
    cmp cx, ax
    jb .next
    xor dx, dx
    mov dl, [cs:buf + bx]          ; DL = moveCount
    cmp dl, MAX_MOVE
    ja .next
    push ax                        ; save BX + 1
    mov al, dl
    mov ah, MOVE_REC
    mul ah                         ; AX = moveCount * 3
    pop dx                         ; DX = BX + 1
    add ax, dx                     ; AX = expected total length
    cmp cx, ax
    jne .next
    mov [cs:move_off], bx
    jmp short .copy_ext
.copy_legacy:
    mov byte [cs:buf + ACT_OFF], 0
.copy_tactics_only:
    mov word [cs:item_off], 0
.copy_no_moves:
    mov word [cs:move_off], 0
.copy_ext:
    pop es                         ; ES = DGROUP
    push es
    push cs
    pop ds
    mov si, buf + 1
    mov di, UNITS
    mov cx, UNITBYTES
    cld
    rep movsb

    ; 1) Execute optional pre-moves (pure DGROUP + mapSeg:unitAt, BEFORE tactics & items!)
    mov bx, [cs:move_off]
    or bx, bx
    jz .exec_tactics
    xor cx, cx
    mov cl, [cs:buf + bx]          ; moveCount
    or cx, cx
    jz .exec_tactics
    lea si, [buf + bx + 1]
    push es
    pop ds                         ; DS = DGROUP
.move_loop:
    push cx
    push si
    xor ax, ax
    mov al, [cs:si]                ; slot
    cmp al, 15
    jae .skip_move
    mov dl, [cs:si + 1]            ; destX
    cmp dl, [MAP_W]
    jae .skip_move
    mov dh, [cs:si + 2]            ; destY
    cmp dh, [MAP_H]
    jae .skip_move
    ; locate units[slot]
    push ax                        ; save slot
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[slot]
    pop ax                         ; AL = slot
    cmp byte [di + 9], 2           ; status == Field
    jne .skip_move
    test byte [di + 0x0a], 0x82    ; neither Confused nor Acted
    jnz .skip_move
    ; skip if already on destination
    cmp byte [di + 3], dl
    jne .do_move
    cmp byte [di + 4], dh
    je .skip_move
.do_move:
    ; verify mapSeg != 0 and destination cell is empty (0xff)
    mov bx, [MAP_SEG_VAR]
    or bx, bx
    jz .skip_move
    push es
    mov es, bx                     ; ES = mapSeg
    push ax                        ; save AL = slot
    mov al, dh                     ; destY
    mul byte [MAP_W]               ; AX = destY * width
    xor bh, bh
    mov bl, dl                     ; destX
    add bx, ax                     ; BX = destIdx
    cmp byte [es:bx + UNITAT_OFF], 0xff
    jne .move_abort
    ; clear old cell if it holds our slot
    mov al, [di + 4]               ; oldY
    mul byte [MAP_W]
    xor ch, ch
    mov cl, [di + 3]               ; oldX
    add ax, cx                     ; AX = oldIdx
    push bx                        ; save destIdx
    mov bx, ax
    pop cx                         ; CX = destIdx
    pop ax                         ; AL = slot
    cmp byte [es:bx + UNITAT_OFF], al
    jne .old_ok
    mov byte [es:bx + UNITAT_OFF], 0xff
.old_ok:
    mov bx, cx                     ; BX = destIdx
    mov [es:bx + UNITAT_OFF], al
    mov [di + 3], dl               ; units[slot].x = destX
    mov [di + 4], dh               ; units[slot].y = destY
    or byte [di + 0x0a], 0x40      ; set Moved flag
    pop es                         ; restore ES = DGROUP
    jmp short .skip_move
.move_abort:
    pop ax
    pop es
.skip_move:
    pop si
    pop cx
    add si, MOVE_REC
    dec cx
    jnz .move_loop

    ; 2) Execute direct tactic effects purely in DGROUP (NO unverified MAIN.EXE far calls!)
.exec_tactics:
    xor cx, cx
    mov cl, [cs:buf + ACT_OFF]     ; tacticCount
    or cx, cx
    jz .exec_items
    mov si, buf + ACT_OFF + 1
    mov byte [cs:act_ok], 0
    push es
    pop ds                         ; DS = DGROUP
.act_loop:
    push cx
    push si
    xor ax, ax
    mov al, [cs:si]                ; casterSlot (0..14) or 0xfe (area continuation)
    cmp al, 0xfe
    je .act_cont
    mov byte [cs:act_ok], 0
    cmp al, 15
    jae .skip_act
    ; verify targetSlot < 45 and target status == Field before spending MP
    xor dx, dx
    mov dl, [cs:si + 3]            ; targetSlot
    cmp dl, 45
    jae .skip_act
    push ax                        ; save casterSlot
    mov ax, dx
    mov cl, 14
    mul cl
    add ax, UNITS
    mov bx, ax                     ; BX = &units[targetSlot]
    pop ax                         ; restore casterSlot
    cmp byte [bx + 9], 2
    jne .skip_act
    ; verify caster status == Field, not Confused/Acted, and MP >= mpCost
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[casterSlot]
    cmp byte [di + 9], 2
    jne .skip_act
    test byte [di + 0x0a], 0x82
    jnz .skip_act
    mov bl, [cs:si + 1]            ; mpCost
    cmp byte [di + 0x0d], bl
    jb .skip_act
    ; deduct MP and mark caster Acted (0x80)
    sub byte [di + 0x0d], bl
    or byte [di + 0x0a], 0x80
    mov byte [cs:act_ok], 1
    ; add expAdd with level-up carry (<99) to officers[caster]
    mov dl, [cs:si + 2]            ; expAdd
    or dl, dl
    jz .apply_act
    mov ax, [di]                   ; u16 caster officer id
    cmp ax, OFF_CNT
    jae .apply_act
    push dx
    mov cx, OFF_SIZE
    mul cx
    pop dx
    add ax, OFFICERS
    mov bx, ax                     ; BX = &officers[caster]
    cmp byte [bx + 0x21], 99       ; level >= 99 -> no EXP
    jae .apply_act
    mov al, [bx + 0x22]            ; curExp
    add al, dl
    cmp al, 100
    jb .store_exp
    sub al, 100
    inc byte [bx + 0x21]           ; level++
.store_exp:
    mov [bx + 0x22], al
    jmp short .apply_act
.act_cont:
    cmp byte [cs:act_ok], 1
    jne .skip_act
.apply_act:
    xor ax, ax
    mov al, [cs:si + 3]            ; targetSlot
    cmp al, 45
    jae .skip_act
    push ax                        ; save targetSlot for side check
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[targetSlot]
    pop dx                         ; DL = targetSlot
    cmp byte [di + 9], 2
    jne .skip_act
    cmp dl, 15
    jae .act_enemy_only
    ; --- Ally target (slot < 15): ONLY positive heals/cures allowed (zero friendly-fire!) ---
    mov ax, [di]                   ; u16 target officer id
    cmp ax, OFF_CNT
    jae .act_ally_morale
    mov cx, OFF_SIZE
    mul cx
    add ax, OFFICERS
    mov bx, ax                     ; BX = &officers[target]
    mov dx, [cs:si + 4]            ; hpAdd
    or dx, dx
    jz .act_ally_morale
    mov cx, [cs:si + 6]            ; maxHp
    mov ax, [bx + 0x1e]
    add ax, dx
    jc .act_hp_cap
    cmp ax, cx
    jbe .act_hp_store
.act_hp_cap:
    mov ax, cx
.act_hp_store:
    mov [bx + 0x1e], ax
.act_ally_morale:
    mov al, [cs:si + 8]            ; moraleAdd
    or al, al
    jz .act_ally_clr
    add al, [di + 0x0c]
    jc .act_m_cap
    cmp al, 100
    jbe .act_m_store
.act_m_cap:
    mov al, 100
.act_m_store:
    mov [di + 0x0c], al
.act_ally_clr:
    mov al, [cs:si + 11]           ; flagClr (e.g. 0x02 = cure Confused)
    or al, al
    jz .skip_act
    not al
    and [di + 0x0a], al
    jmp short .skip_act
.act_enemy_only:
    ; --- Enemy target (slot 15..44): ONLY debuffs (moraleSub, flagSet) allowed ---
    mov al, [cs:si + 9]            ; moraleSub
    or al, al
    jz .act_enemy_flag
    mov bl, [di + 0x0c]
    sub bl, al
    jnc .act_em_store
    xor bl, bl
.act_em_store:
    mov [di + 0x0c], bl
.act_enemy_flag:
    mov al, [cs:si + 10]           ; flagSet (e.g. 0x02 = Confused)
    or al, al
    jz .skip_act
    or [di + 0x0a], al
.skip_act:
    pop si
    pop cx
    add si, ACT_REC
    dec cx
    jnz .act_loop

    ; 3) Execute direct healing items purely in DGROUP
.exec_items:
    mov bx, [cs:item_off]
    or bx, bx
    jz .done
    xor cx, cx
    mov cl, [cs:buf + bx]          ; itemCount
    or cx, cx
    jz .done
    lea si, [buf + bx + 1]
    mov byte [cs:item_ok], 0
    push es
    pop ds                         ; DS = DGROUP
.item_loop:
    push cx
    push si
    xor ax, ax
    mov al, [cs:si]                ; userSlot (0..14) or 0xfe (area continuation)
    cmp al, 0xfe
    je .item_cont
    mov byte [cs:item_ok], 0
    cmp al, 15
    jae .skip_item
    ; verify targetSlot < 15 and target status == Field (2) before consuming item
    xor dx, dx
    mov dl, [cs:si + 3]            ; targetSlot
    cmp dl, 15
    jae .skip_item
    push ax                        ; save userSlot
    mov ax, dx
    mov cl, 14
    mul cl
    add ax, UNITS
    mov bx, ax                     ; BX = &units[targetSlot]
    pop ax                         ; restore userSlot
    cmp byte [bx + 9], 2
    jne .skip_item
    ; check user status == Field (2) and neither Confused (0x02) nor Acted (0x80)
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[userSlot]
    cmp byte [di + 9], 2
    jne .skip_item
    test byte [di + 0x0a], 0x82
    jnz .skip_item
    ; check itemIdx < 8 and verify DS[userOff + 0x23 + itemIdx] == itemId
    xor dx, dx
    mov dl, [cs:si + 1]            ; itemIdx
    cmp dl, 8
    jae .skip_item
    mov ax, [di]                   ; u16 user officer id
    cmp ax, OFF_CNT
    jae .skip_item
    mov cx, OFF_SIZE
    push dx                        ; mul cx clobbers DX
    mul cx
    pop dx
    add ax, OFFICERS + 0x23
    add ax, dx
    mov bx, ax                     ; BX = &officers[user].items[itemIdx]
    mov al, [cs:si + 2]            ; expected itemId
    cmp byte [bx], al
    jne .skip_item
    ; consume item and mark user Acted (0x80)
    mov byte [bx], 0xff
    or byte [di + 0x0a], 0x80
    mov byte [cs:item_ok], 1
    jmp short .apply_heal
.item_cont:
    cmp byte [cs:item_ok], 1
    jne .skip_item
.apply_heal:
    xor ax, ax
    mov al, [cs:si + 3]            ; targetSlot
    cmp al, 15
    jae .skip_item
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[targetSlot]
    cmp byte [di + 9], 2
    jne .skip_item
    mov ax, [di]                   ; u16 target officer id
    cmp ax, OFF_CNT
    jae .skip_item
    mov cx, OFF_SIZE
    mul cx
    add ax, OFFICERS
    mov bx, ax                     ; BX = &officers[target]
    ; add hpAdd clamped to maxHp
    mov dx, [cs:si + 4]            ; hpAdd
    or dx, dx
    jz .do_morale
    mov cx, [cs:si + 6]            ; maxHp
    mov ax, [bx + 0x1e]            ; curHp
    add ax, dx
    jc .hp_cap
    cmp ax, cx
    jbe .hp_store
.hp_cap:
    mov ax, cx
.hp_store:
    mov [bx + 0x1e], ax
.do_morale:
    mov al, [cs:si + 8]            ; moraleAdd
    or al, al
    jz .do_cure
    add al, [di + 0x0c]            ; curMorale + moraleAdd
    jc .morale_cap
    cmp al, 100
    jbe .morale_store
.morale_cap:
    mov al, 100
.morale_store:
    mov [di + 0x0c], al
.do_cure:
    test byte [cs:si + 9], 1       ; bit 0 = clear Confused
    jz .skip_item
    and byte [di + 0x0a], 0xfd
.skip_item:
    pop si
    pop cx
    add si, ITEM_REC
    dec cx
    jnz .item_loop
    jmp short .done
.next:
    push ds
    xor ax, ax
    mov ds, ax
    mov ax, [0x46c]                ; BIOS tick count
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
.ret:
    retf

; Reads AIORDER.BIN into buf. CF set (and buf = 0xff) when it cannot be opened, else CX = bytes read.
; Keeps DS; uses AX, BX, DX.
read_orders:
    push ds
    push cs
    pop ds
    mov byte [buf], 0xff           ; "off" when the file is missing
    mov ax, 0x3d00
    mov dx, oname
    int 0x21
    jc .out
    xchg bx, ax
    mov ah, 0x3f
    mov cx, MAX_PKT + 1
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

; Installs INT 66h F0h/F1h speed-up wrapper once and reads 1-byte AISPEED (1..5; 1 = normal).
; Keeps DS, SI, DI, ES; uses AX, BX, CX, DX.
init_speed:
    mov [cs:dgroup_seg], ds
    cmp byte [cs:hooked], 0
    jne .read_spd
    mov byte [cs:hooked], 1
    push es
    mov ax, 0x3566                 ; DOS get INT 66h vector -> ES:BX
    int 0x21
    mov ax, es
    or ax, bx
    jz .no_hook                    ; no sound/timer driver installed
    mov [cs:orig66_off], bx
    mov [cs:orig66_seg], es
    push ds
    push cs
    pop ds
    mov ax, 0x2566                 ; DOS set INT 66h vector -> CS:int66_hook
    mov dx, int66_hook
    int 0x21
    pop ds
.no_hook:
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
    cmp byte [speed_mul], 8
    jbe .spd_out
.spd_clamp:
    mov byte [speed_mul], 1
.spd_out:
    pop ds
    ret

; INT 66h wrapper: divides game wait countdowns (AH=F0h/F1h, AL!=0, BX=ticks) by speed_mul
; with a fractional remainder accumulator ONLY while AI auto-battle (DS:0x3a3c bit 0) is active.
; BGM/SFX (all other AH) and manual play (bit 0 == 0) chain untouched at normal 1x speed.
int66_hook:
    cmp ah, 0xf0
    je .is_timer
    cmp ah, 0xf1
    jne .chain
.is_timer:
    test al, al                    ; AL == 0 reads remaining countdown; AL != 0 sets BX ticks
    jz .chain
    test bx, bx
    jz .chain
    cmp byte [cs:speed_mul], 1
    jbe .chain
    push ds
    mov ds, [cs:dgroup_seg]
    test byte [0x3a3c], 1          ; active ONLY during AI 자동전투!
    pop ds
    jz .chain
    push ax
    push cx
    push dx
    xor dx, dx
    xor ch, ch
    mov cl, [cs:speed_mul]
    mov ax, bx
    add ax, [cs:spd_rem]
    adc dx, 0
    div cx                         ; AX = (BX + rem) / speed_mul, DX = new rem
    mov [cs:spd_rem], dx
    mov bx, ax
    pop dx
    pop cx
    pop ax
.chain:
    jmp far [cs:orig66_off]

seq:        db 0
tick:       dw 0
item_off:   dw 0
move_off:   dw 0
act_ok:     db 0
item_ok:    db 0
hooked:     db 0
speed_mul:  db 1
dgroup_seg: dw 0
orig66_off: dw 0
orig66_seg: dw 0
spd_rem:    dw 0
sname:      db 'AISTATE.BIN', 0
oname:      db 'AIORDER.BIN', 0
spname:     db 'AISPEED', 0
buf:        times MAX_PKT + 1 db 0
