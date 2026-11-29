// Builds MEMTEST.COM - a DOS program that tests the memory of the HPC-104
// expansion modules, from 1F000h up to the top the BIOS reports through INT 12h
// (9EFFFh with two modules, 5EFFFh with one).
//
// The test does not destroy anything: drive C: lives at the top of that memory,
// so every byte it touches is saved first and put back afterwards. Maskable
// interrupts stay off while a block is out of place.
//
//   1. Addresses: every 1 KB block gets its own number in its first four bytes
//      (n, then NOT n), and only once all of them are written are they read
//      back. A block that answers for another one - a module decoding too few
//      address lines, two modules on the same switch position - shows up here.
//   2. Cells, one 1 KB block at a time (saved to a buffer, then restored):
//        March C- with 00h/FFh  {w0} {r0,w1} {r1,w0} {r0,w1}down {r1,w0}down {r0}
//        55h and AAh fills      neighbouring data lines shorted together
//        address in address     byte i holds lo(i)+hi(i)+block, then the
//                               complement - any of A0-A9 decoded wrongly
//
// It prints one line per phase and the first failing address with what was
// written and what came back. Exit code 0 means no errors, 1 errors, 2 the
// program itself was loaded above 1F000h and could not run.
//
// Assembled by the small label-resolving assembler below, because the project
// has no toolchain; the listing is the source. Regenerate with:
//   node tools/build-memtest.mjs

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAX_BLOCKS = 520;     // 640 KB - 124 KB = 516, with room to spare

// ---- a very small assembler ----------------------------------------------

const AX = 0, CX = 1, DX = 2, BX = 3, SP = 4, SI = 6, DI = 7;
const AL = 0, CL = 1, DL = 2, BL = 3, AH = 4, CH = 5;
const ES = 0, CS = 1, DS = 3;

class Asm {
  constructor(org) { this.org = org; this.out = []; this.labels = {}; this.fixups = []; }
  get pc() { return this.org + this.out.length; }
  label(name) {
    if (name in this.labels) throw new Error(`etykieta ${name} dwa razy`);
    this.labels[name] = this.pc;
  }
  /** Numbers are bytes; {w} a 16-bit constant; {abs} a 16-bit address; {rel8}/{rel16} jump targets. */
  emit(...items) {
    for (const it of items) {
      if (typeof it === 'number') { this.out.push(it & 0xFF); continue; }
      if ('w' in it) { this.out.push(it.w & 0xFF, (it.w >> 8) & 0xFF); continue; }
      const at = this.out.length;
      if ('rel8' in it) { this.out.push(0); this.fixups.push({ at, kind: 'rel8', name: it.rel8 }); }
      else if ('rel16' in it) { this.out.push(0, 0); this.fixups.push({ at, kind: 'rel16', name: it.rel16 }); }
      else if ('abs' in it) { this.out.push(0, 0); this.fixups.push({ at, kind: 'abs', name: it.abs, add: it.add || 0 }); }
      else throw new Error('nieznany element ' + JSON.stringify(it));
    }
  }
  text(s) { for (const ch of s) this.out.push(ch.charCodeAt(0)); }
  link(extra = {}) {
    const labels = { ...this.labels, ...extra };
    for (const f of this.fixups) {
      if (!(f.name in labels)) throw new Error(`brak etykiety ${f.name}`);
      const target = labels[f.name];
      if (f.kind === 'abs') {
        const v = target + f.add;
        this.out[f.at] = v & 0xFF; this.out[f.at + 1] = (v >> 8) & 0xFF;
      } else if (f.kind === 'rel8') {
        const d = target - (this.org + f.at + 1);
        if (d < -128 || d > 127) throw new Error(`skok krótki do ${f.name} za daleko (${d})`);
        this.out[f.at] = d & 0xFF;
      } else {
        const d = target - (this.org + f.at + 2);
        this.out[f.at] = d & 0xFF; this.out[f.at + 1] = (d >> 8) & 0xFF;
      }
    }
    return Uint8Array.from(this.out);
  }

  // Instruction forms, named after what they assemble.
  movRI(r, imm) { this.emit(0xB8 + r, typeof imm === 'number' ? { w: imm } : imm); }   // r16 <- imm
  movR8I(r, imm) { this.emit(0xB0 + r, imm); }                                          // r8 <- imm
  movRR(dst, src) { this.emit(0x89, 0xC0 | (src << 3) | dst); }
  movR8R8(dst, src) { this.emit(0x88, 0xC0 | (src << 3) | dst); }
  movSR(sreg, r) { this.emit(0x8E, 0xC0 | (sreg << 3) | r); }                           // sreg <- r16
  movRS(r, sreg) { this.emit(0x8C, 0xC0 | (sreg << 3) | r); }                           // r16 <- sreg
  movRM(r, name) { this.emit(0x8B, (r << 3) | 6, { abs: name }); }                      // r16 <- [name]
  movMR(name, r) { this.emit(0x89, (r << 3) | 6, { abs: name }); }                      // [name] <- r16
  movR8M(r, name) { this.emit(0x8A, (r << 3) | 6, { abs: name }); }                     // r8 <- [name]
  movMR8(name, r) { this.emit(0x88, (r << 3) | 6, { abs: name }); }                     // [name] <- r8
  movMI(name, imm) { this.emit(0xC7, 0x06, { abs: name }, { w: imm }); }                // word [name] <- imm
  movRBx(r, name, add = 0) { this.emit(0x8B, 0x80 | (r << 3) | 7, { abs: name, add }); } // r16 <- [bx+name]
  movBxR(name, r, add = 0) { this.emit(0x89, 0x80 | (r << 3) | 7, { abs: name, add }); } // [bx+name] <- r16
  movREs(r, disp) { this.emit(0x26, 0x8B, (r << 3) | 6, { w: disp }); }                // r16 <- es:[disp]
  movEsR(disp, r) { this.emit(0x26, 0x89, (r << 3) | 6, { w: disp }); }                // es:[disp] <- r16
  movR8EsDi(r) { this.emit(0x26, 0x8A, (r << 3) | 5); }                                 // r8 <- es:[di]
  movEsDiR8(r) { this.emit(0x26, 0x88, (r << 3) | 5); }                                 // es:[di] <- r8
  cmpEsDiR8(r) { this.emit(0x26, 0x38, (r << 3) | 5); }                                 // cmp es:[di], r8
  alu(op, dst, src) { this.emit(op | 1, 0xC0 | (src << 3) | dst); }                     // r16 op= r16
  alu8(op, dst, src) { this.emit(op, 0xC0 | (src << 3) | dst); }                        // r8 op= r8
  aluI(n, r, imm) { this.emit(0x81, 0xC0 | (n << 3) | r, { w: imm }); }                 // r16 op= imm16
  aluI8(n, r, imm) { this.emit(0x80, 0xC0 | (n << 3) | r, imm); }                       // r8 op= imm8
  cmpMI(name, imm) { this.emit(0x81, 0x3E, { abs: name }, { w: imm }); }                // cmp word [name], imm
  cmpRM(r, name) { this.emit(0x3B, (r << 3) | 6, { abs: name }); }                      // cmp r16, [name]
  incM(name) { this.emit(0xFF, 0x06, { abs: name }); }                                  // inc word [name]
  not16(r) { this.emit(0xF7, 0xD0 | r); }
  not8(r) { this.emit(0xF6, 0xD0 | r); }
  test8I(r, imm) { this.emit(0xF6, 0xC0 | r, imm); }
  shlCl(r) { this.emit(0xD3, 0xE0 | r); }
  shrCl(r) { this.emit(0xD3, 0xE8 | r); }
  shr8Cl(r) { this.emit(0xD2, 0xE8 | r); }
  divR(r) { this.emit(0xF7, 0xF0 | r); }
  inc(r) { this.emit(0x40 + r); }
  dec(r) { this.emit(0x48 + r); }
  push(r) { this.emit(0x50 + r); }
  pop(r) { this.emit(0x58 + r); }
  jmp(name) { this.emit(0xE9, { rel16: name }); }
  jmps(name) { this.emit(0xEB, { rel8: name }); }
  jcc(cc, name) { this.emit(0x70 + cc, { rel8: name }); }
  loop(name) { this.emit(0xE2, { rel8: name }); }
  call(name) { this.emit(0xE8, { rel16: name }); }
  ret() { this.emit(0xC3); }
  int(n) { this.emit(0xCD, n); }
}

const OR = 0x08, XOR = 0x30, CMP = 0x38, ADD = 0x00;
const I_ADD = 0, I_ADC = 2, I_AND = 4, I_SUB = 5, I_CMP = 7;
const JB = 0x2, JAE = 0x3, JE = 0x4, JNE = 0x5, JBE = 0x6, JA = 0x7;
const CLD = 0xFC, CLI = 0xFA, STI = 0xFB, CLC = 0xF8, STC = 0xF9;
const PUSH_CS = 0x0E, POP_DS = 0x1F, POP_ES = 0x07;
const REP = 0xF3, MOVSW = 0xA5, STOSB = 0xAA, SCASB = 0xAE;

// ---- the program -----------------------------------------------------------

export function buildMemtest() {
  const a = new Asm(0x100);
  const print = (msg) => { a.movRI(DX, { abs: msg }); a.call('print'); };
  const exit = (code) => { a.movRI(AX, 0x4C00 | code); a.int(0x21); };

  a.emit(CLD);
  a.movRI(SP, { abs: 'stack_top' });
  print('m_title');

  // The program, its buffers and its stack must all sit below the memory under test.
  a.movRS(AX, CS);
  a.aluI(I_ADD, AX, 0);               // patched below with the image size in paragraphs
  const parasAt = a.out.length - 2;
  a.aluI(I_CMP, AX, 0x1F00);
  a.jcc(JBE, 'placed_ok');
  print('m_high');
  exit(2);

  a.label('placed_ok');
  a.int(0x12);                        // AX = memory size in KB
  a.aluI(I_CMP, AX, 124);
  a.jcc(JA, 'have_expansion');
  print('m_none');
  exit(0);

  a.label('have_expansion');
  a.aluI(I_SUB, AX, 124);
  a.aluI(I_CMP, AX, MAX_BLOCKS);
  a.jcc(JBE, 'blocks_ok');
  a.movRI(AX, MAX_BLOCKS);
  a.label('blocks_ok');
  a.movMR('nblk', AX);

  print('m_range');                   // "Zakres: 1F000-"
  a.movRM(AX, 'nblk');
  a.movR8I(CL, 6);
  a.shlCl(AX);                        // blocks * 64 paragraphs
  a.aluI(I_ADD, AX, 0x1F00 - 1);      // last paragraph under test
  a.movRR(BX, AX);
  a.movRI(DI, 0x0F);
  a.call('print_phys');
  print('m_comma');
  a.movRM(AX, 'nblk');
  a.call('print_dec');
  print('m_kb');

  // ---- phase 1: one signature per block, all written before any is read ----
  print('m_addr');
  a.emit(CLI);
  a.alu(XOR, BX, BX);
  a.alu(XOR, CX, CX);
  a.movRI(DX, 0x1F00);
  a.label('p1_write');
  a.cmpRM(CX, 'nblk');
  a.jcc(JAE, 'p1_written');
  a.movSR(ES, DX);
  a.movREs(AX, 0); a.movBxR('save', AX);
  a.movREs(AX, 2); a.movBxR('save', AX, 2);
  a.movEsR(0, CX);
  a.movRR(AX, CX); a.not16(AX); a.movEsR(2, AX);
  a.aluI(I_ADD, BX, 4);
  a.aluI(I_ADD, DX, 0x40);
  a.inc(CX);
  a.jmps('p1_write');

  a.label('p1_written');
  a.alu(XOR, CX, CX);
  a.movRI(DX, 0x1F00);
  a.label('p1_verify');
  a.cmpRM(CX, 'nblk');
  a.jcc(JAE, 'p1_verified');
  a.movSR(ES, DX);
  a.alu(XOR, DI, DI);
  a.movR8R8(AH, CL); a.call('check');
  a.inc(DI); a.movR8R8(AH, CH); a.call('check');
  a.inc(DI); a.movR8R8(AH, CL); a.not8(AH); a.call('check');
  a.inc(DI); a.movR8R8(AH, CH); a.not8(AH); a.call('check');
  a.aluI(I_ADD, DX, 0x40);
  a.inc(CX);
  a.jmps('p1_verify');

  a.label('p1_verified');
  a.alu(XOR, BX, BX);
  a.alu(XOR, CX, CX);
  a.movRI(DX, 0x1F00);
  a.label('p1_restore');
  a.cmpRM(CX, 'nblk');
  a.jcc(JAE, 'p1_done');
  a.movSR(ES, DX);
  a.movRBx(AX, 'save'); a.movEsR(0, AX);
  a.movRBx(AX, 'save', 2); a.movEsR(2, AX);
  a.aluI(I_ADD, BX, 4);
  a.aluI(I_ADD, DX, 0x40);
  a.inc(CX);
  a.jmps('p1_restore');
  a.label('p1_done');
  a.emit(STI);
  a.call('phase_result');

  // ---- phase 2: every cell, one block at a time -----------------------------
  print('m_cells');
  a.alu(XOR, CX, CX);
  a.movRI(DX, 0x1F00);
  a.label('p2_loop');
  a.cmpRM(CX, 'nblk');
  a.jcc(JB, 'p2_body');
  a.jmp('p2_done');
  a.label('p2_body');
  a.push(CX); a.push(DX);
  a.movMR('curb', CX);
  a.emit(CLI);
  a.emit(PUSH_CS, POP_ES);            // save the block: seg:0 -> cs:buf
  a.movRI(DI, { abs: 'buf' });
  a.alu(XOR, SI, SI);
  a.movSR(DS, DX);
  a.movRI(CX, 512);
  a.emit(REP, MOVSW);
  a.emit(PUSH_CS, POP_DS);
  a.movSR(ES, DX);
  a.call('block_tests');
  a.movRI(SI, { abs: 'buf' });        // and put it back: cs:buf -> seg:0
  a.alu(XOR, DI, DI);
  a.movRI(CX, 512);
  a.emit(REP, MOVSW);
  a.emit(STI);
  a.pop(DX); a.pop(CX);
  a.inc(CX);
  a.test8I(CL, 0x1F);
  a.jcc(JNE, 'p2_next');
  a.push(CX); a.push(DX);
  a.movR8I(AH, 2); a.movR8I(DL, 0x2E); a.int(0x21);   // a dot every 32 KB
  a.pop(DX); a.pop(CX);
  a.label('p2_next');
  a.aluI(I_ADD, DX, 0x40);
  a.jmp('p2_loop');
  a.label('p2_done');
  a.call('phase_result');

  // ---- summary ---------------------------------------------------------------
  print('m_errors');
  a.movRM(AX, 'errs');
  a.call('print_dec');
  print('m_crlf');
  a.cmpMI('errs', 0);
  a.jcc(JE, 'all_ok');
  print('m_first');
  a.movRM(BX, 'fseg');
  a.movRM(DI, 'foff');
  a.call('print_phys');
  print('m_wrote');
  a.movR8M(AL, 'fexp'); a.call('print_hex2');
  print('m_read');
  a.movR8M(AL, 'fgot'); a.call('print_hex2');
  print('m_crlf');
  print('m_bad');
  exit(1);
  a.label('all_ok');
  print('m_ok');
  exit(0);

  // ---- block tests: ES = block; a failure leaves DI, AH = expected, AL = read
  a.label('block_tests');
  a.alu(XOR, DI, DI); a.movRI(CX, 1024); a.alu8(XOR, AL, AL); a.emit(REP, STOSB);   // {w0}
  a.movRI(AX, 0xFF00); a.call('march_up'); a.jcc(JB, 'bt_fail');                     // {r0,w1}
  a.movRI(AX, 0x00FF); a.call('march_up'); a.jcc(JB, 'bt_fail');                     // {r1,w0}
  a.movRI(AX, 0xFF00); a.call('march_down'); a.jcc(JB, 'bt_fail');                   // {r0,w1} down
  a.movRI(AX, 0x00FF); a.call('march_down'); a.jcc(JB, 'bt_fail');                   // {r1,w0} down
  a.movR8I(AL, 0x00); a.call('verify'); a.jcc(JB, 'bt_fail');                        // {r0}
  a.movR8I(AL, 0x55); a.call('fill'); a.call('verify'); a.jcc(JB, 'bt_fail');
  a.movR8I(AL, 0xAA); a.call('fill'); a.call('verify'); a.jcc(JB, 'bt_fail');
  a.jmps('bt_address');
  a.label('bt_fail');
  a.call('record_err');
  a.ret();

  // Address in address: lo(i) + hi(i) + block, then the same complemented.
  a.label('bt_address');
  a.movR8M(BL, 'curb');
  for (const complement of [false, true]) {
    const tag = complement ? 'n' : 'p';
    a.alu(XOR, DI, DI); a.movRI(CX, 1024);
    a.label(`aw_${tag}`);
    a.movRR(AX, DI); a.alu8(ADD, AL, AH); a.alu8(ADD, AL, BL);
    if (complement) a.not8(AL);
    a.movEsDiR8(AL);
    a.inc(DI);
    a.loop(`aw_${tag}`);
    a.alu(XOR, DI, DI); a.movRI(CX, 1024);
    a.label(`ar_${tag}`);
    a.movRR(AX, DI); a.alu8(ADD, AL, AH); a.alu8(ADD, AL, BL);
    if (complement) a.not8(AL);
    a.movR8R8(AH, AL);
    a.movR8EsDi(AL);
    a.alu8(CMP, AL, AH);
    a.jcc(JNE, 'bt_fail');
    a.inc(DI);
    a.loop(`ar_${tag}`);
  }
  a.ret();

  // AL = value every cell must hold, AH = value to leave behind; upwards.
  a.label('march_up');
  a.alu(XOR, DI, DI); a.movRI(CX, 1024); a.movR8R8(BL, AL);
  a.label('mu');
  a.cmpEsDiR8(BL); a.jcc(JNE, 'm_fail');
  a.movEsDiR8(AH);
  a.inc(DI);
  a.loop('mu');
  a.emit(CLC); a.ret();
  a.label('m_fail');
  a.movR8R8(AH, BL); a.movR8EsDi(AL); a.emit(STC); a.ret();

  // The same, downwards.
  a.label('march_down');
  a.movRI(DI, 1023); a.movRI(CX, 1024); a.movR8R8(BL, AL);
  a.label('md');
  a.cmpEsDiR8(BL); a.jcc(JNE, 'm_fail');
  a.movEsDiR8(AH);
  a.dec(DI);
  a.loop('md');
  a.emit(CLC); a.ret();

  a.label('fill');                    // AL into the whole block
  a.alu(XOR, DI, DI); a.movRI(CX, 1024); a.emit(REP, STOSB); a.ret();

  a.label('verify');                  // the whole block must hold AL
  a.alu(XOR, DI, DI); a.movRI(CX, 1024); a.emit(REP, SCASB);
  a.jcc(JNE, 'v_bad');
  a.emit(CLC); a.ret();
  a.label('v_bad');
  a.dec(DI); a.movR8R8(AH, AL); a.movR8EsDi(AL); a.emit(STC); a.ret();

  // Phase 1: es:[di] must hold AH.
  a.label('check');
  a.movR8EsDi(AL);
  a.alu8(CMP, AL, AH);
  a.jcc(JE, 'check_ok');
  a.call('record_err');
  a.label('check_ok');
  a.ret();

  // Counts an error; the first one is kept: ES:DI, AH written, AL read.
  a.label('record_err');
  a.push(BX);
  a.movRM(BX, 'errs');
  a.incM('errs');
  a.incM('perr');
  a.alu(OR, BX, BX);
  a.jcc(JNE, 're_done');
  a.movRS(BX, ES); a.movMR('fseg', BX);
  a.movMR('foff', DI);
  a.movMR8('fexp', AH);
  a.movMR8('fgot', AL);
  a.label('re_done');
  a.pop(BX);
  a.ret();

  a.label('phase_result');
  a.movRI(DX, { abs: 'm_pok' });
  a.cmpMI('perr', 0);
  a.jcc(JE, 'pr_print');
  a.movRI(DX, { abs: 'm_pbad' });
  a.label('pr_print');
  a.call('print');
  a.movMI('perr', 0);
  a.ret();

  a.label('print');                   // DS:DX, '$'-terminated
  a.movR8I(AH, 9); a.int(0x21); a.ret();

  a.label('print_hex2');              // AL
  a.push(AX);
  a.movR8I(CL, 4); a.shr8Cl(AL);
  a.call('hexdig');
  a.pop(AX);
  a.aluI8(I_AND, AL, 0x0F);
  a.call('hexdig');
  a.ret();

  a.label('hexdig');                  // AL = 0..15
  a.aluI8(I_CMP, AL, 10);
  a.jcc(JB, 'hd_digit');
  a.aluI8(I_ADD, AL, 7);
  a.label('hd_digit');
  a.aluI8(I_ADD, AL, 0x30);
  a.movR8R8(DL, AL); a.movR8I(AH, 2); a.int(0x21);
  a.ret();

  a.label('print_phys');              // BX:DI as five hex digits
  a.movRR(AX, BX); a.movRR(DX, BX);
  a.movR8I(CL, 4); a.shlCl(AX);
  a.movR8I(CL, 12); a.shrCl(DX);
  a.alu(ADD, AX, DI);
  a.aluI(I_ADC, DX, 0);
  a.push(AX);
  a.movR8R8(AL, DL); a.call('hexdig');
  a.pop(AX);
  a.push(AX);
  a.movR8R8(AL, AH); a.call('print_hex2');
  a.pop(AX);
  a.call('print_hex2');
  a.ret();

  a.label('print_dec');               // AX, unsigned
  a.alu(XOR, CX, CX);
  a.movRI(BX, 10);
  a.label('pd_div');
  a.alu(XOR, DX, DX);
  a.divR(BX);
  a.push(DX);
  a.inc(CX);
  a.alu(OR, AX, AX);
  a.jcc(JNE, 'pd_div');
  a.label('pd_out');
  a.pop(DX);
  a.aluI8(I_ADD, DL, 0x30);
  a.movR8I(AH, 2); a.int(0x21);
  a.loop('pd_out');
  a.ret();

  // ---- messages: the Portfolio has no Polish letters, 40 columns -----------
  const msg = (name, s) => { a.label(name); a.text(s + '$'); };
  msg('m_title', 'MEMTEST - pamiec modulow HPC-104\r\n');
  msg('m_high', 'Program lezy w badanej pamieci.\r\n');
  msg('m_none', 'Brak pamieci ponad 124 KB.\r\n');
  msg('m_range', 'Zakres: 1F000-');
  msg('m_comma', ', ');
  msg('m_kb', ' KB\r\n');
  msg('m_addr', 'Adresy: ');
  msg('m_cells', 'Komorki: ');
  msg('m_pok', ' OK\r\n');
  msg('m_pbad', ' BLAD\r\n');
  msg('m_errors', 'Bledow: ');
  msg('m_crlf', '\r\n');
  msg('m_first', 'Pierwszy: ');
  msg('m_wrote', ' zapis ');
  msg('m_read', ' odczyt ');
  msg('m_ok', 'Wynik: OK\r\n');
  msg('m_bad', 'Wynik: BLAD\r\n');

  // ---- variables, part of the file so they start at zero -------------------
  for (const v of ['nblk', 'errs', 'perr', 'curb', 'fseg', 'foff']) { a.label(v); a.emit({ w: 0 }); }
  a.label('fexp'); a.emit(0);
  a.label('fgot'); a.emit(0);

  // ---- buffers past the end of the file ------------------------------------
  const save = (a.pc + 1) & ~1;
  const buf = save + MAX_BLOCKS * 4;
  const stackTop = buf + 1024 + 256;
  const com = a.link({ save, buf, stack_top: stackTop });
  const paras = (stackTop + 15) >> 4;
  com[parasAt] = paras & 0xFF; com[parasAt + 1] = paras >> 8;
  return { com, labels: { ...a.labels, save, buf, stack_top: stackTop } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { com } = buildMemtest();
  fs.writeFileSync(new URL('memtest.com', import.meta.url), com);
  console.log(`memtest.com: ${com.length} bajtów`);
}
