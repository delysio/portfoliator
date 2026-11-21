// Rodzaje restartu, maska NMI i odczyt rejestrów sterujących ASIC-a.
//
// Źródło: „Undocumented Atari Portfolio — Technical Reference Supplement”
// (x86vet, 2025), rozdział o portach ASIC, sprawdzony potem w kodzie ROM-u.
//
// 8051h bit 7 to „ASIC zainicjowany”: BIOS ustawia go sam (OUT 8051h,82h
// w E000:0316), kasuje go tylko reset ASIC-a (przycisk Reset, utrata zasilania),
// a impuls MRST przy wybudzaniu go nie rusza. Kod startowy (E000:0010–0162)
// rozróżnia po nim rodzaje restartu i zapisuje wynik w 0040:0124h:
//   80h zimny start, 40h przycisk Reset, 20h Ctrl-Alt-Del,
//   10h skok programu na FFFF:0000 (programowy zimny start).
// Do 1.02 emulator brał ten bit z zatrzasku wybudzenia, więc Ctrl-Alt-Del szło
// ścieżką przycisku Reset: E000:0403 czekało na następne NMI (do 128 s) i zerowało
// zegar.
//
// 8050h bit 3 przy zapisie zezwala na NMI. BIOS wyłącza go wokół odczytu czasu
// (E000:2B79 / E000:2B8A), bo samo CLI przed NMI nie chroni. NMI, które przyjdzie
// przy wyłączonym bicie, czeka i odpala po jego włączeniu.
//
// Odczyt 8050h oddaje rejestr sterujący (bit 3 = jest napęd B:), nie bity
// oczekujących przerwań; ROM robi na nim odczyt-modyfikację-zapis (E000:053C,
// E000:3D6F). W 8051h bit 0 włącza kartę, bit 1 to rozmiar 128 KB, bit 2 wybiera
// A: albo B:.

import { boot, run, type, bootToPrompt, screen, romsAvailable } from '../pofo-headless.mjs';
import { DEFAULT_KEYMAP } from '../../js/emu/keyboard.js';
import { CPU_CLOCK } from '../../js/emu/machine.js';

if (!romsAvailable()) {
  console.log('POMINIĘTE — brak plików ROM w rom/ (patrz README)');
  process.exit(0);
}

let fails = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!ok) fails++; };
const hx = (v) => (v === null || v === undefined ? '—' : v.toString(16).toUpperCase() + 'h');

const slowo = (m, a) => m.ram[a] | (m.ram[a + 1] << 8);
// Czas dnia w półsekundach, tak jak liczy go BIOS w E000:2B08 (tryb wolny).
const teraz = (m) => slowo(m, 0x544) + slowo(m, 0x546) * 65536 + m.tickCount - slowo(m, 0x54A);

/** Zapamiętuje rodzaj restartu, który BIOS ustalił, gdy dojdzie do E000:0442. */
function rodzajRestartu(machine, cpu) {
  const r = { kind: null };
  const krok = cpu.step.bind(cpu);
  cpu.step = () => {
    if (cpu.sregs[1] === 0xE000 && cpu.ip === 0x0442 && r.kind === null) r.kind = machine.ram[0x524];
    return krok();
  };
  return r;
}

/** Czeka, aż na wyczyszczonym ekranie pojawi się pytanie o datę; zwraca ms albo null. */
function czekajNaDate(machine, cpu, limitMs) {
  for (let ms = 0; ms <= limitMs; ms += 50) {
    if (screen(machine).some((l) => /Date:/.test(l))) return ms;
    run(machine, cpu, 50);
  }
  return null;
}

const wyczyscEkran = (m) => m.ram.fill(0x20, m.ram.length - 0x1000);

// ---- Ctrl-Alt-Del ---------------------------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  check('BIOS ustawił bit 7 portu 8051h (ASIC zainicjowany)', (machine.in8(0x8051) & 0x80) !== 0,
        hx(machine.in8(0x8051)));
  run(machine, cpu, 20000);
  const przed = teraz(machine);
  const r = rodzajRestartu(machine, cpu);
  const k = (c) => DEFAULT_KEYMAP[c];
  machine.keyboard.keyDown(k('ControlLeft')); run(machine, cpu, 60);
  machine.keyboard.keyDown(k('AltLeft')); run(machine, cpu, 60);
  wyczyscEkran(machine);
  machine.keyboard.keyDown(k('Delete')); run(machine, cpu, 60);
  machine.keyboard.keyUp(k('Delete')); machine.keyboard.keyUp(k('AltLeft')); machine.keyboard.keyUp(k('ControlLeft'));
  const ms = czekajNaDate(machine, cpu, 5000);
  check('Ctrl-Alt-Del idzie ścieżką restartu użytkownika (20h)', r.kind === 0x20, hx(r.kind));
  check('pytanie o datę pojawia się od razu, bez czekania na NMI', ms !== null && ms < 1000,
        ms === null ? 'brak po 5 s' : ms + ' ms');
  const po = teraz(machine);
  check('zegar biegnie dalej, nie zeruje się', po >= przed, `przed ${przed}, po ${po} półsekund`);
}

// ---- skok na FFFF:0000 ----------------------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  const r = rodzajRestartu(machine, cpu);
  // At the prompt the CPU sits in the BIOS's HLT, waiting for a key.
  cpu.sregs[1] = 0xFFFF; cpu.ip = 0x0000; cpu.halted = false;
  run(machine, cpu, 10000);
  check('skok programu na FFFF:0000 to programowy zimny start (10h)', r.kind === 0x10, hx(r.kind));
}

// ---- przycisk Reset -------------------------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  const r = rodzajRestartu(machine, cpu);
  machine.reset(); cpu.reset();
  check('reset ASIC-a kasuje bit 7 portu 8051h', (machine.in8(0x8051) & 0x80) === 0, hx(machine.in8(0x8051)));
  run(machine, cpu, 3000);
  check('przycisk Reset idzie ścieżką sprzętowego ciepłego restartu (40h)', r.kind === 0x40, hx(r.kind));
}

// ---- wybudzenie nie resetuje ASIC-a ---------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  machine.masterReset(0x01);
  check('impuls MRST przy wybudzaniu zostawia bit 7 portu 8051h', (machine.in8(0x8051) & 0x80) !== 0,
        hx(machine.in8(0x8051)));
}

// ---- maska NMI ------------------------------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  machine.out8(0x8040, 0x01);                 // szybki zegar: NMI co sekundę
  machine.out8(0x8050, 0x02);                 // klawiatura tak, NMI nie
  cpu.nmiEdge = false;
  machine.advance(3 * CPU_CLOCK);             // sam zegar, procesor stoi
  check('przy wyłączonym bicie 3 NMI nie dociera do procesora', cpu.nmiEdge === false);
  check('NMI czeka w ASIC-u', machine.nmiPending === true);
  machine.out8(0x8050, 0x0A);
  check('włączenie bitu 3 odpala czekające NMI', cpu.nmiEdge === true && machine.nmiPending === false);
}
{
  // Odczyt 8041h potwierdza NMI, także czekające.
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  machine.out8(0x8040, 0x01);
  machine.out8(0x8050, 0x02);
  cpu.nmiEdge = false;
  machine.advance(3 * CPU_CLOCK);
  machine.in8(0x8041);
  machine.out8(0x8050, 0x0A);
  check('odczyt 8041h kasuje czekające NMI', cpu.nmiEdge === false && machine.nmiPending === false);
}
{
  // W trybie OFF maska nie ma znaczenia: BIOS kasuje bit 3 przed wyłączeniem
  // (E000:2063), a zegar i tak budzi maszynę co 128 sekund.
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  const wejscia = { n: 0 };
  const krok = cpu.step.bind(cpu);
  cpu.step = () => { if (cpu.sregs[1] === 0xE000 && cpu.ip === 0x0104) wejscia.n++; return krok(); };
  type(machine, cpu, 'OFF\n');
  run(machine, cpu, 2000);
  check('po OFF bit 3 portu 8050h jest skasowany', machine.poweredOff && (machine.ie & 0x08) === 0,
        `poweredOff=${machine.poweredOff}, ie=${hx(machine.ie)}`);
  run(machine, cpu, 300000);
  check('zegar budzi BIOS w trybie OFF mimo maski', wejscia.n >= 2, `${wejscia.n} wybudzeń w 300 s`);
}

// ---- odczyt rejestrów sterujących -----------------------------------------
{
  const { machine } = boot();
  machine.out8(0x8050, 0x12);
  check('8050h czyta się jako zapisany rejestr sterujący', machine.in8(0x8050) === 0x12, hx(machine.in8(0x8050)));
  machine.triggerInterrupt(1);
  check('oczekujące przerwanie nie zmienia odczytu 8050h', machine.in8(0x8050) === 0x12, hx(machine.in8(0x8050)));

  machine.out8(0x8051, 0x82);
  check('8051h oddaje bity 0–2 tak, jak je zapisano', (machine.in8(0x8051) & 0x07) === 0x02, hx(machine.in8(0x8051)));
  const appByte = machine.sysRom[0];
  check('po OUT 8051h,82h w oknie C000 jest ROM aplikacji', machine.read8(0xC0000) === appByte,
        `${hx(machine.read8(0xC0000))} wobec ${hx(appByte)}`);
  machine.insertCardA(new Uint8Array(0x20000).fill(0x5A), true);
  machine.out8(0x8051, 0x03);
  check('bit 0 z bitem 2 skasowanym wybiera kartę A:', machine.read8(0xC0000) === 0x5A, hx(machine.read8(0xC0000)));
  machine.out8(0x8051, 0x01);
  check('bit 1 (rozmiar) nie decyduje o wyborze karty', machine.read8(0xC0000) === 0x5A, hx(machine.read8(0xC0000)));
  machine.out8(0x8051, 0x06);
  check('bez bitu 0 okno wraca do ROM-u aplikacji', machine.read8(0xC0000) === appByte, hx(machine.read8(0xC0000)));
}

// ---- stare zapisy stanu -----------------------------------------------------
{
  const { machine, cpu } = boot();
  bootToPrompt(machine, cpu);
  const s = machine.snapshot();
  delete s.asicReady; delete s.ctrl1; delete s.nmiPending;
  s.romB = 0b010;                              // dawne „ROM zewnętrzny”
  const { machine: m2, cpu: c2 } = boot();
  m2.restore(s);
  check('stary zapis stanu: ASIC uznany za zainicjowany', (m2.in8(0x8051) & 0x80) !== 0, hx(m2.in8(0x8051)));
  check('stary zapis stanu: dawne „ROM zewnętrzny” to ROM aplikacji', m2.read8(0xC0000) === m2.sysRom[0]);
  void c2;
}

process.exit(fails ? 1 : 0);
