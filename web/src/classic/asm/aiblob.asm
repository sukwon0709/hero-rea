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
;   AISTATE.BIN  written here: byte 0 = sequence number (1..127), then DGROUP:0000..fff0.
;
; Execution order after copying the 15 player unit records into DGROUP:
;   NOTE: Unit movement is ALWAYS left to MAIN.EXE's native path-walk & sprite redraw engine so
;   VRAM sprite layers and mapSeg:unitAt never desync (no ghost afterimages or invisible units!).
;   1) Direct tactics: validate caster MP/status/flags, deduct MP, mark Acted (0x80), add EXP with
;      level-up carry (<99), and apply ally-only heals/cures (target<15) or enemy-only debuffs
;      (target>=15) directly in DGROUP — hardware-enforcing zero friendly-fire!
;   2) Direct healing items: validate inventory slot == itemId, consume (0xff), mark Acted (0x80),
;      and apply clamped HP/morale/confusion recovery directly in DGROUP.

bits 16
org 0

UNITS       equ 0xe2a2
UNITBYTES   equ 14 * 15
OFFICERS    equ 0x7a94
OFF_SIZE    equ 0x2c
OFF_CNT     equ 384
BOPT        equ 0x7a84             ; battleOptions word: bits 0..3 speed (4=5속), 0x10 closeup off, 0x1000 skip enemy walk
ACT_OFF     equ 1 + UNITBYTES      ; offset 211 in buf
MAX_ACT     equ 15
ACT_REC     equ 12
ACT_MAXB    equ 1 + MAX_ACT * ACT_REC   ; 181 bytes max
MAX_ITEM    equ 15
ITEM_REC    equ 10
ITEM_MAXB   equ 1 + MAX_ITEM * ITEM_REC ; 151 bytes max
MAX_PKT     equ 1 + UNITBYTES + ACT_MAXB + ITEM_MAXB
TIMEOUT     equ 655                ; timer ticks (18.2/s -> ~36s, supports up to 30s lookahead)

entry:
    mov [cs:dgroup_seg], ds
    test byte [0x3a3c], 1
    jnz .ai_on
    call restore_bopt              ; manual play: immediately restore original DS:0x7a84
    retf
.ai_on:
    call init_speed
    call apply_bopt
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
    ; extended: 1 + UNITBYTES + (1 + act*12) [+ (1 + item*10)]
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

    ; 1) Execute direct tactic effects purely in DGROUP (NO unverified far calls, NO silent RAM moves!)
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
    mov al, [cs:si + 3]            ; targetSlot
    call chk_field
    jc .skip_act
    ; verify caster status == Field, not Confused/Acted, and MP >= mpCost
    mov al, [cs:si]                ; casterSlot
    call chk_field
    jc .skip_act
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
    call add_exp
    jmp short .apply_act
.act_cont:
    cmp byte [cs:act_ok], 1
    jne .skip_act
.apply_act:
    mov al, [cs:si + 3]            ; targetSlot
    mov dl, al                     ; DL = targetSlot
    call chk_field
    jc .skip_act
    cmp dl, 15
    jae .act_enemy_only
    ; --- Ally target (slot < 15): ONLY positive heals/cures allowed (zero friendly-fire!) ---
    call apply_hp_morale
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

    ; 3) Execute direct items purely in DGROUP (ally heals OR hardware-clamped non-lethal enemy tactic books)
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
    mov al, [cs:si]                ; userSlot (0..14) or 0xfe (area continuation)
    cmp al, 0xfe
    je .item_cont
    mov byte [cs:item_ok], 0
    cmp al, 15
    jae .skip_item
    ; verify targetSlot < 45 & status == Field, and direction matches flags bit 1 (0=ally <15, 2=enemy 15..44)
    mov al, [cs:si + 3]            ; targetSlot
    call chk_field
    jc .skip_item
    test byte [cs:si + 9], 2
    jnz .ic_en
    cmp al, 15
    jae .skip_item
    jmp short .ic_usr
.ic_en:
    cmp al, 15
    jb .skip_item
.ic_usr:
    ; check user status == Field (2) and neither Confused (0x02) nor Acted (0x80)
    mov al, [cs:si]                ; userSlot
    call chk_field
    jc .skip_item
    test byte [di + 0x0a], 0x82
    jnz .skip_item
    ; check itemIdx < 8 and verify DS[userOff + 0x23 + itemIdx] == itemId
    xor dx, dx
    mov dl, [cs:si + 1]            ; itemIdx
    cmp dl, 8
    jae .skip_item
    call off_ptr
    jc .skip_item
    add bx, 0x23
    add bx, dx                     ; BX = &officers[user].items[itemIdx]
    mov al, [cs:si + 2]            ; expected itemId
    cmp byte [bx], al
    jne .skip_item
    ; consume item and mark user Acted (0x80)
    mov byte [bx], 0xff
    or byte [di + 0x0a], 0x80
    mov byte [cs:item_ok], 1
    ; if enemy book chip (flags bit 1), award expAdd ([cs:si+6]) to user
    test byte [cs:si + 9], 2
    jz .apply_item
    mov dl, [cs:si + 6]            ; expAdd
    call add_exp
    jmp short .apply_item
.item_cont:
    cmp byte [cs:item_ok], 1
    jne .skip_item
.apply_item:
    mov al, [cs:si + 3]            ; targetSlot
    call chk_field
    jc .skip_item
    test byte [cs:si + 9], 2
    jnz .apply_book
    cmp al, 15
    jae .skip_item
    call apply_hp_morale
    test byte [cs:si + 9], 1       ; bit 0 = clear Confused
    jz .skip_item
    and byte [di + 0x0a], 0xfd
    jmp short .skip_item
.apply_book:
    ; --- Enemy target (slot 15..44): hardware-clamped non-lethal HP/morale chip (>= 1) ---
    cmp al, 15
    jb .skip_item
    call off_ptr
    jc .ab_mor
    mov ax, [bx + 0x1e]
    sub ax, [cs:si + 4]            ; hpSub
    ja .ab_hsto
    mov ax, 1                      ; clamp >= 1 (never kills in DGROUP!)
.ab_hsto:
    mov [bx + 0x1e], ax
.ab_mor:
    mov al, [cs:si + 8]            ; moraleSub
    or al, al
    jz .skip_item
    mov bl, [di + 0x0c]
    sub bl, al
    ja .ab_msto
    mov bl, 1                      ; clamp >= 1 (never routs in DGROUP!)
.ab_msto:
    mov [di + 0x0c], bl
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

; Helper: AL = unit slot (<45) -> DI = &units[AL], CF=0 if status == Field (2), else CF=1. Preserves AL, CX, DX, SI, DS, ES.
chk_field:
    cmp al, 45
    jae .cf_bad
    push ax
    mov ah, 14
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

; Helper: DI = &units[slot], DS = DGROUP -> BX = &officers[id] (CF=1 if id >= OFF_CNT).
; Preserves CX, DX, SI, DI, DS, ES.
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

; Helper: adds DL expAdd to officers[DI] with <99 level-up carry. Preserves CX, SI, DI, DS, ES.
add_exp:
    or dl, dl
    jz .ae_ret
    call off_ptr
    jc .ae_ret
    cmp byte [bx + 0x21], 99       ; level >= 99 -> no EXP
    jae .ae_ret
    mov al, [bx + 0x22]            ; curExp
    add al, dl
    cmp al, 100
    jb .ae_sto
    sub al, 100
    inc byte [bx + 0x21]           ; level++
.ae_sto:
    mov [bx + 0x22], al
.ae_ret:
    ret

; Helper: applies clamped u16 hpAdd ([cs:si+4]/[cs:si+6]) and u8 moraleAdd ([cs:si+8]) to target DI.
apply_hp_morale:
    call off_ptr
    jc .ahm_mor
    mov dx, [cs:si + 4]            ; hpAdd
    or dx, dx
    jz .ahm_mor
    mov cx, [cs:si + 6]            ; maxHp
    mov ax, [bx + 0x1e]
    add ax, dx
    jc .ahm_hcap
    cmp ax, cx
    jbe .ahm_hsto
.ahm_hcap:
    mov ax, cx
.ahm_hsto:
    mov [bx + 0x1e], ax
.ahm_mor:
    mov al, [cs:si + 8]            ; moraleAdd
    or al, al
    jz .ahm_ret
    add al, [di + 0x0c]
    jc .ahm_mcap
    cmp al, 100
    jbe .ahm_msto
.ahm_mcap:
    mov al, 100
.ahm_msto:
    mov [di + 0x0c], al
.ahm_ret:
    ret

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

; Installs INT 66h F0h/F1h + GRPDRV AH=1Ah speed-up wrappers once and reads 1-byte AISPEED (1..10; 1 = normal).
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
    jz .try_grp                    ; no sound/timer driver installed
    mov [cs:orig66_off], bx
    mov [cs:orig66_seg], es
    push ds
    push cs
    pop ds
    mov ax, 0x2566                 ; DOS set INT 66h vector -> CS:int66_hook
    mov dx, int66_hook
    int 0x21
    pop ds
.try_grp:
    mov ax, 0x3518                 ; DOS get INT 18h vector (GRPDRV base) -> ES:BX
    int 0x21
    mov ax, es
    or ax, bx
    jz .no_grp
    cmp byte [es:bx + 5], 0xea     ; vector + 5 must be jmp far <off>:<seg>
    jne .no_grp
    cmp word [es:bx + 10], 0x5247  ; 'GR' of "GRAPHIC DRIVER"
    jne .no_grp
    cmp word [es:bx + 12], 0x5041  ; 'AP' of "GRAPHIC DRIVER"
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

; Boosts in-game battleOptions (DS:0x7a84) during AI turbo and restores original options on 1x or manual play:
;   speed_mul >= 2 -> move speed 5속 (low nibble = 4)
;   speed_mul >= 3 -> closeup scenes OFF (bits 4..7 = 0x10)
;   speed_mul >= 5 -> skip enemy walking animation (bit 12 = 0x1000)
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
    or al, 0x04                    ; 5속 (2 sub-steps/tile)
    cmp byte [cs:speed_mul], 3
    jb .store_bopt
    and al, 0x0f
    or al, 0x10                    ; 전투 화면 안 본다
    cmp byte [cs:speed_mul], 5
    jb .store_bopt
    or ah, 0x10                    ; 적의 이동 안 본다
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

; Scales BX by [cs:speed_mul] using fractional remainder word at [cs:si] ONLY while AI auto-battle is on.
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
    div cx                         ; AX = (BX + rem) / speed_mul, DX = new rem
    mov [cs:si], dx
    mov bx, ax
    pop dx
    pop cx
    pop ax
.sb_ret:
    ret

; INT 66h wrapper: divides game wait countdowns (AH=F0h/F1h, AL!=0, BX=ticks) by speed_mul
; ONLY while AI auto-battle (DS:0x3a3c bit 0) is active, and immediately restores DS:0x7a84 on exit.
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
    test al, al                    ; AL == 0 reads remaining countdown; AL != 0 sets BX ticks
    jz .chain
    push si
    mov si, spd_rem
    call scale_bx
    pop si
.chain:
    jmp far [cs:orig66_off]

; GRPDRV wrapper (patched at INT 18h vector + 5):
;   - AH = 01h (MAIN.EXE terminate): cleanly unhooks GRPDRV + INT 66h & restores DS:0x7a84!
;   - AH = 1Ah (wait BX vertical retraces): scales BX by speed_mul during AI auto-battle,
;     skipping vblank completely (retf) when quotient is 0 so unit movement runs at true 3x..10x speed!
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
    retf                           ; skip vertical retrace wait completely!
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

seq:         db 0
tick:        dw 0
item_off:    dw 0
act_ok:      db 0
item_ok:     db 0
hooked:      db 0
speed_mul:   db 1
bopt_saved:  db 0
orig_bopt:   dw 0
dgroup_seg:  dw 0
orig66_off:  dw 0
orig66_seg:  dw 0
spd_rem:     dw 0
grp_vec_off: dw 0
grp_vec_seg: dw 0
orig_grp_off: dw 0
orig_grp_seg: dw 0
grp_rem:     dw 0
sname:       db 'AISTATE.BIN', 0
oname:       db 'AIORDER.BIN', 0
spname:      db 'AISPEED', 0
buf:         times MAX_PKT + 1 db 0
