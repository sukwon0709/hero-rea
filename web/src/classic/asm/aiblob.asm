; The custom-AI bridge, loaded by hook.asm from the file AI to image 0000:a9a0 (at most 0x7c0 bytes).
; Assemble: nasm -f bin aiblob.asm -o aiblob.bin
;
; Far-called at the start of every computer pass of 1cb6:3f32, with DS = DGROUP and BP = that
; function's frame ([bp-3] = pass: 0 player side, 1 enemy). It only acts in pass 0 while the
; zero-player mode is on (DS:0x3a3c bit 0), and only when the page has turned the custom AI on:
;
;   AIORDER.BIN  written by the page:
;                  legacy: byte 0 = seq (0xff = off), bytes 1..210 = 15 player unit records (DS:0xe2a2)
;                  extended: byte 0 = seq, bytes 1..210 = player unit records,
;                            byte 211 = actionCount (0..15),
;                            bytes 212.. = actionCount * { u8 casterSlot, u8 tacticId, u8 targetSlot }
;                            optional trailing item queue:
;                            u8 itemCount (0..15),
;                            itemCount * 10 bytes:
;                              { u8 userSlot (0..14, or 0xfe = area continuation),
;                                u8 itemIdx (0..7), u8 itemId, u8 targetSlot (0..14),
;                                u16 hpAdd, u16 maxHp, u8 moraleAdd, u8 flags (bit 0 = cure confuse) }
;   AISTATE.BIN  written here: byte 0 = sequence number (1..127), then DGROUP:0000..fff0.
;
; Every pass with the custom AI on: write AISTATE.BIN, then poll AIORDER.BIN once per timer tick
; until its first byte is the new sequence number and length matches legacy, tactic-extended, or
; tactic+item-extended packet. After copying the unit records into DGROUP:
;   1) Any queued tactics are invoked via 1cb6:b2d6(caster, tactic) with DS:0xe51c = targetSlot.
;   2) Any queued healing items are validated against the officer's live inventory in DGROUP
;      (DS:0x7a94 + officer*0x2c + 0x23 + itemIdx == itemId), consumed (set to 0xff), user marked
;      Acted (flag 0x80), and HP/morale/confusion updated directly in DGROUP clamped to maxHp/100.

bits 16
org 0

UNITS       equ 0xe2a2
UNITBYTES   equ 14 * 15
OFFICERS    equ 0x7a94
OFF_SIZE    equ 0x2c
OFF_CNT     equ 384
ACT_OFF     equ 1 + UNITBYTES      ; offset 211 in buf
MAX_ACT     equ 15
ACT_MAXB    equ 1 + MAX_ACT * 3    ; 46 bytes max for tactic action queue
MAX_ITEM    equ 15
ITEM_REC    equ 10
ITEM_MAXB   equ 1 + MAX_ITEM * ITEM_REC ; 151 bytes max for healing-item queue
MAX_PKT     equ 1 + UNITBYTES + ACT_MAXB + ITEM_MAXB
TACTIC_MP   equ 0x44ec             ; DS:0x44ec = MP cost table (36 bytes)
TACTIC_CNT  equ 36
TARGET_VAR  equ 0xe51c             ; DS:0xe51c = AI target slot read by 1cb6:b2d6
SEGOFF_1CB6 equ 0x313a - 0x1cb6    ; DGROUP -> segment 1cb6 (relocation-safe delta)
TIMEOUT     equ 655                ; timer ticks (18.2 per second -> ~36s, supports up to 30s deep lookahead)

entry:
    cmp byte [bp-3], 0
    jne .ret
    test byte [0x3a3c], 1
    jz .ret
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
    ; or extended length (1 + UNITBYTES + 1 + actionCount * 3 [+ 1 + itemCount * 10])
    cmp cx, 1 + UNITBYTES + 1
    jb .next
    xor ax, ax
    mov al, [cs:buf + ACT_OFF]
    cmp al, MAX_ACT
    ja .next
    mov dl, 3
    mul dl                         ; AX = actionCount * 3
    add ax, 1 + UNITBYTES + 1      ; AX = end of tactic queue
    cmp cx, ax
    je .copy_tactics_only
    mov bx, ax                     ; BX = offset of itemCount byte inside buf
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
    add ax, dx                     ; AX = expected total length
    cmp cx, ax
    jne .next
    mov [cs:item_off], bx
    jmp short .copy_ext
.copy_legacy:
    mov byte [cs:buf + ACT_OFF], 0
.copy_tactics_only:
    mov word [cs:item_off], 0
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
    ; execute optional direct tactic actions
    xor cx, cx
    mov cl, [cs:buf + ACT_OFF]
    or cx, cx
    jz .exec_items
    mov ax, es
    sub ax, SEGOFF_1CB6
    mov [cs:b2d6_seg], ax
    mov si, buf + ACT_OFF + 1
.act_loop:
    push cx
    push si
    xor ax, ax
    mov al, [cs:si]                ; casterSlot
    cmp al, 15
    jae .skip_act
    xor bx, bx
    mov bl, [cs:si + 1]            ; tacticId
    cmp bl, TACTIC_CNT
    jae .skip_act
    xor dx, dx
    mov dl, [cs:si + 2]            ; targetSlot
    push es
    pop ds                         ; DS = DGROUP
    ; check unit status == Field (2) and neither Confused (0x02) nor Acted (0x80)
    push ax
    mov cl, 14
    mul cl
    add ax, UNITS
    mov di, ax                     ; DI = &units[caster]
    pop ax
    cmp byte [di + 9], 2
    jne .skip_act
    test byte [di + 0x0a], 0x82
    jnz .skip_act
    ; check unit MP >= DS:0x44ec[tacticId]
    mov cl, [bx + TACTIC_MP]
    cmp byte [di + 0x0d], cl
    jb .skip_act
    ; set target slot and call 1cb6:b2d6(caster, tactic)
    mov [TARGET_VAR], dl
    push bp
    push es
    push ds
    push ax                        ; arg1: caster (pushed first, pascal)
    push bx                        ; arg2: tactic (pushed second, pascal)
    call far [cs:b2d6_ptr]
    pop ds
    pop es
    pop bp
.skip_act:
    pop si
    pop cx
    add si, 3
    dec cx
    jnz .act_loop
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

seq:      db 0
tick:     dw 0
item_off: dw 0
item_ok:  db 0
b2d6_ptr: dw 0xb2d6
b2d6_seg: dw 0
sname:    db 'AISTATE.BIN', 0
oname:    db 'AIORDER.BIN', 0
buf:      times MAX_PKT + 1 db 0
