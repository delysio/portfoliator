// Pamięć modułów HPC-104 sprawdzona bajt po bajcie.
//
// Dwie części:
//   1. szyna — machine.read8/write8, czyli dokładnie ta droga, którą idzie
//      procesor: każdy z 524 288 bajtów od 1F000h do 9EFFFh dostaje wartość
//      zależną od całego adresu, dopiero potem wszystko jest czytane, raz
//      prosto, raz w negacji. Każdy bajt ma trafić w swoją komórkę właściwego
//      modułu, a powyżej 9EFFFh nie ma pamięci;
//   2. procesor — tools/memtest.com (budowany z tools/build-memtest.mjs)
//      uruchomiony w DIP-DOS z karty A:, przy każdym układzie modułów, oraz na
//      modułach z wstrzykniętą usterką, żeby było widać, że test ją wykrywa
//      i wskazuje właściwy adres. Po teście zawartość pamięci modułów (dysk C:)
//      ma być nietknięta.

import { boot, run, press, type, screen, romsAvailable } from '../pofo-headless.mjs';
import { HPC104, HPC104_RAM_SIZE } from '../../js/emu/hpc104.js';
import { CPU_CLOCK } from '../../js/emu/machine.js';
import { formatCard, addFile } from '../../js/ui/fat12.js';
import { buildMemtest } from '../build-memtest.mjs';
import fs from 'node:fs';

if (!romsAvailable()) {
  console.log('POMINIĘTE — brak plików ROM w rom/ (patrz README)');
  process.exit(0);
}

let fails = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`);
  if (!ok) fails++;
};
const same = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);
const hex = (v) => v.toString(16).toUpperCase();

const LOW = 0x1F000, MID = 0x5F000, TOP = 0x9F000;

function chain(kind) {
  if (kind === 'none') return { head: null };
  if (kind === 'one') { const a = new HPC104({ unit: 1 }); return { head: a, a }; }
  if (kind === 'second-alone') { const b = new HPC104({ unit: 2, slot: false }); return { head: b, b }; }
  const a = new HPC104({ unit: 1 });
  const b = new HPC104({ unit: 2, slot: false });
  a.attachNext(b);
  return { head: a, a, b };
}

// ---- 1. szyna ----------------------------------------------------------------

/** Wartość zależna od wszystkich bitów adresu, żeby żadne dwa sąsiednie nie wyglądały tak samo. */
const pattern = (addr) => (addr ^ (addr >> 8) ^ (addr >> 13) ^ 0x5A) & 0xFF;

for (const kind of ['two', 'one', 'second-alone', 'none']) {
  const { machine } = boot();
  const c = chain(kind);
  if (c.head) machine.attachExpansion(c.head);
  const hasLow = !!c.a, hasHigh = !!c.b;
  const label = { two: 'dwa moduły', one: 'jeden moduł', 'second-alone': 'sam drugi moduł', none: 'bez modułów' }[kind];

  const inside = (addr) => (addr < MID ? hasLow : hasHigh);
  const internal = machine.ram.slice(0, LOW);

  for (const invert of [false, true]) {
    for (let addr = LOW; addr < TOP; addr++) machine.write8(addr, invert ? ~pattern(addr) & 0xFF : pattern(addr));
    let bad = 0, first = '';
    for (let addr = LOW; addr < TOP; addr++) {
      const want = inside(addr) ? (invert ? ~pattern(addr) & 0xFF : pattern(addr)) : 0;
      const got = machine.read8(addr);
      if (got !== want && !bad++) first = `${hex(addr)}: zapis ${hex(want)}, odczyt ${hex(got)}`;
    }
    check(`szyna, ${label}${invert ? ', w negacji' : ''}: każdy bajt 1F000h–9EFFFh tam, gdzie powinien`, bad === 0,
          bad ? `${bad} błędów, pierwszy ${first}` : '');
  }

  // Każdy adres w swojej komórce: zawartość tablic modułów to dokładnie wzór (w negacji).
  if (c.a) check(`szyna, ${label}: pamięć pierwszego modułu to 1F000h–5EFFFh co do bajta`,
                 c.a.ram.every((v, i) => v === (~pattern(LOW + i) & 0xFF)));
  if (c.b) check(`szyna, ${label}: pamięć drugiego modułu to 5F000h–9EFFFh co do bajta`,
                 c.b.ram.every((v, i) => v === (~pattern(MID + i) & 0xFF)));

  // Powyżej nie ma nic, a zapis tam niczego nie psuje.
  const before = [c.a && c.a.ram.slice(), c.b && c.b.ram.slice()];
  let alive = 0;
  for (let addr = TOP; addr < 0xB0000; addr++) { machine.write8(addr, 0xA5); if (machine.read8(addr) !== 0) alive++; }
  check(`szyna, ${label}: 9F000h–AFFFFh bez pamięci`, alive === 0, alive ? `${alive} bajtów odpowiada` : '');
  check(`szyna, ${label}: zapis powyżej nie dotyka modułów`,
        (!c.a || same(c.a.ram, before[0])) && (!c.b || same(c.b.ram, before[1])));
  check(`szyna, ${label}: pamięć pokładowa poniżej 1F000h nietknięta`, same(machine.ram.slice(0, LOW), internal));
}

// Słowo zapisane w poprzek granicy modułów: 8088 zapisuje je dwoma cyklami bajtowymi.
{
  const { machine, cpu } = boot();
  const { head, a, b } = chain('two');
  machine.attachExpansion(head);
  // mov ax,0A55Ah / mov [es:000Fh],ax z ES = 5EFFh / mov bx,[es:000Fh] / hlt
  const code = [0xB8, 0x5A, 0xA5, 0x26, 0xA3, 0x0F, 0x00, 0x26, 0x8B, 0x1E, 0x0F, 0x00, 0xF4];
  code.forEach((v, i) => machine.write8(0x1000 + i, v));
  cpu.sregs[1] = 0x0100; cpu.ip = 0; cpu.sregs[0] = 0x5EFF; cpu.halted = false;
  for (let i = 0; i < 100 && !cpu.halted; i++) machine.advance(cpu.step());
  check('procesor: słowo pod 5EFFFh dzieli się między moduły (5Ah w pierwszym, A5h w drugim)',
        a.ram[HPC104_RAM_SIZE - 1] === 0x5A && b.ram[0] === 0xA5 && cpu.regs[3] === 0xA55A,
        `${hex(a.ram[HPC104_RAM_SIZE - 1])} ${hex(b.ram[0])} BX=${hex(cpu.regs[3])}`);
}

// ---- 2. MEMTEST.COM w DIP-DOS --------------------------------------------------

const { com } = buildMemtest();
const onDisk = fs.readFileSync(new URL('../memtest.com', import.meta.url));
check('tools/memtest.com zgadza się ze źródłem (node tools/build-memtest.mjs)', same(new Uint8Array(onDisk), com));

function bootPatiently(machine, cpu) {
  for (let step = 0; step < 60; step++) {
    run(machine, cpu, 500);
    const scr = screen(machine).join(' | ');
    if (/c>\s*$/i.test(scr)) return true;
    if (/New date|New time/.test(scr)) press(machine, cpu, 'Enter');
    else if (/keyboard|English/i.test(scr)) press(machine, cpu, 'KeyE');
    else press(machine, cpu, 'Space');
  }
  return false;
}

/**
 * Zimny start z danym łańcuchem, MEMTEST z karty A:, ekran i czas testu.
 * Usterkę wstrzykuje się dopiero po rozruchu: BIOS przy zimnym starcie sam
 * sprawdza pamięć wzorcem 55AAh i na uszkodzonej staje (HLT, pusty ekran).
 */
function runMemtest(head, label, injectFault = null) {
  const { machine, cpu } = boot();
  if (head) machine.attachExpansion(head);
  const card = formatCard(32768);
  addFile(card, 'MEMTEST.COM', com, new Date(2026, 11, 6));
  machine.insertCardA(card, false);
  machine.reset(); cpu.reset();
  const booted = bootPatiently(machine, cpu);
  if (injectFault) injectFault();

  const ramBefore = [];
  for (let d = head; d; d = d.next) if (d.ram) ramBefore.push(d.ram.slice());

  type(machine, cpu, 'a:memtest');
  press(machine, cpu, 'Enter');
  const t0 = cpu.cycles;
  let text = '';
  for (let i = 0; i < 240; i++) {
    run(machine, cpu, 500);
    text = screen(machine).join('\n');
    if (/Wynik: |Brak pamieci|lezy w badanej/.test(text) && /c>\s*$/i.test(text)) break;
  }
  const seconds = (cpu.cycles - t0) / CPU_CLOCK;

  const ramAfter = [];
  for (let d = head; d; d = d.next) if (d.ram) ramAfter.push(d.ram);
  const untouched = ramBefore.every((r, i) => same(r, ramAfter[i]));
  const lines = text.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const from = lines.findIndex((l) => /MEMTEST/.test(l));
  const out = lines.slice(from >= 0 ? from : 0).join(' | ');
  console.log(`      ${label}: ${out}  [${seconds.toFixed(1)} s czasu Portfolio]`);
  return { booted, text, out, seconds, untouched, memKb: machine.ram[0x413] | (machine.ram[0x414] << 8) };
}

{
  const r = runMemtest(chain('two').head, 'dwa moduły');
  check('MEMTEST, dwa moduły: zakres 1F000-9EFFF, 512 KB', r.booted && /Zakres: 1F000-9EFFF, 512 KB/.test(r.text));
  check('MEMTEST, dwa moduły: adresy OK', /Adresy:\s+OK/.test(r.text));
  check('MEMTEST, dwa moduły: komórki OK, 16 kropek po 32 KB', /Komorki: \.{16} OK/.test(r.text));
  check('MEMTEST, dwa moduły: 0 błędów, wynik OK', /Bledow: 0/.test(r.text) && /Wynik: OK/.test(r.text));
  check('MEMTEST, dwa moduły: pamięć obu modułów (z dyskiem C:) po teście co do bajta taka jak przed', r.untouched);
}
{
  const r = runMemtest(chain('one').head, 'jeden moduł');
  check('MEMTEST, jeden moduł: 1F000-5EFFF, 256 KB, wynik OK',
        /Zakres: 1F000-5EFFF, 256 KB/.test(r.text) && /Adresy:\s+OK/.test(r.text) &&
        /Komorki: \.{8} OK/.test(r.text) && /Wynik: OK/.test(r.text));
  check('MEMTEST, jeden moduł: pamięć modułu nietknięta', r.untouched);
}
{
  const r = runMemtest(null, 'bez modułów');
  check('MEMTEST, bez modułów: nie ma czego sprawdzać', /Brak pamieci ponad 124 KB/.test(r.text) && !/Wynik/.test(r.text));
}
{
  const r = runMemtest(chain('second-alone').head, 'sam drugi moduł');
  check('MEMTEST, sam drugi moduł: BIOS go nie liczy, więc i MEMTEST nie', r.memKb === 124 && /Brak pamieci ponad 124 KB/.test(r.text));
}

// Usterki wstrzyknięte w moduł: test ma je znaleźć i wskazać.

/** Bit 4 zawsze jedynką pod jednym adresem drugiego modułu. */
{
  const c = chain('two');
  const read = c.b.busRead.bind(c.b);
  const r = runMemtest(c.head, 'usterka: bit 4 pod 7A123h', () => {
    c.b.busRead = (addr) => { const v = read(addr); return addr === 0x7A123 && v !== null ? v | 0x10 : v; };
  });
  check('MEMTEST wykrywa przyklejony bit: komórki BLAD, adresy OK', /Adresy:\s+OK/.test(r.text) && /Komorki: \.* BLAD/.test(r.text));
  check('MEMTEST wskazuje 7A123, zapis 00, odczyt 10', /Pierwszy: 7A123 zapis 00 odczyt 10/.test(r.text) && /Wynik: BLAD/.test(r.text));
  check('MEMTEST liczy jedną usterkę jako jeden błąd', /Bledow: 1\b/.test(r.text));
}

/** Drugi moduł nie dekoduje linii A17: jego górne 128 KB to odbicie dolnych. */
{
  const c = chain('two');
  const fold = (addr) => (addr >= MID && addr < TOP && ((addr - MID) & 0x20000) ? addr - 0x20000 : addr);
  const read = c.b.busRead.bind(c.b), write = c.b.busWrite.bind(c.b);
  const r = runMemtest(c.head, 'usterka: bez linii A17', () => {
    c.b.busRead = (addr) => read(fold(addr));
    c.b.busWrite = (addr, v) => write(fold(addr), v);
  });
  check('MEMTEST wykrywa odbicie adresów: adresy BLAD', /Adresy:\s+BLAD/.test(r.text) && /Wynik: BLAD/.test(r.text));
  check('MEMTEST wskazuje 5F000: zapis 00 (blok 256), odczyt 80 (blok 384)', /Pierwszy: 5F000 zapis 00 odczyt 80/.test(r.text));
  check('a komórki każdego bloku z osobna są w porządku', /Komorki: \.{16} OK/.test(r.text));
}

/** Pierwszy moduł nie dekoduje linii A5: w każdym kilobajcie co 32 bajty odbicie. */
{
  const c = chain('two');
  const fold = (addr) => (addr >= LOW && addr < MID ? addr & ~0x20 : addr);
  const read = c.a.busRead.bind(c.a), write = c.a.busWrite.bind(c.a);
  const r = runMemtest(c.head, 'usterka: bez linii A5', () => {
    c.a.busRead = (addr) => read(fold(addr));
    c.a.busWrite = (addr, v) => write(fold(addr), v);
  });
  check('MEMTEST wykrywa odbicie wewnątrz bloku: komórki BLAD pod 1F020, zapis 00, odczyt FF',
        /Komorki: \.* BLAD/.test(r.text) && /Pierwszy: 1F020 zapis 00 odczyt FF/.test(r.text), r.out);
}

process.exit(fails ? 1 : 0);
