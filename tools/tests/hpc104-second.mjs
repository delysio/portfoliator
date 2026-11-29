// Drugi HPC-104: pamięć do 636 KB.
//
// Moduł HPC-104 ma przełącznik położenia. W pozycji 1 jego 256 KB leży od 1F000h,
// w pozycji 2 — od 5F000h, czyli dokładnie za pamięcią pierwszego. Dwa moduły
// w łańcuchu dają BIOS-owi 124 + 256 + 256 = 636 KB. Emulowana jest sama pamięć
// drugiego modułu; jego slot kart odpowiadałby na ten sam zatrzask 807Ch i to samo
// okno C0000h co slot pierwszego, a jak dwa sloty dzielą je na prawdziwej szynie,
// tego nie wiadomo.
//
// Zestaw ma dwie części:
//   1. rdzeń — co liczy BIOS przy zimnym starcie, czy napęd B: dalej działa, czy
//      dysk C: w pamięci drugiego modułu da się odczytać, czy zrzut stanu ją niesie;
//   2. worker — prawdziwy js/emu/worker.js z podstawionym `self`, jak w
//      state-worker.mjs: przełącznik, zapis pamięci w przeglądarce, zrzut stanu.

import fs from 'node:fs';
import { boot, run, press, chord, type, screen, romsAvailable, ROMS } from '../pofo-headless.mjs';
import { HPC104, HPC104_RAM_SIZE } from '../../js/emu/hpc104.js';
import { HPC102 } from '../../js/emu/hpc102.js';
import { CPU_CLOCK } from '../../js/emu/machine.js';
import { formatCard, addFile } from '../../js/ui/fat12.js';
import { ramDiskImage, readPermdata, findRamDisk } from '../../js/ui/permdata.js';
import { encode as encodeState, decode as decodeState } from '../../js/ui/statefile.js';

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

/** Rozruch prowadzony ekranem: z rozszerzeniem liczenie pamięci trwa dłużej. */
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

function command(machine, cpu, line, ms = 3000) {
  type(machine, cpu, line);
  press(machine, cpu, 'Enter');
  run(machine, cpu, ms);
  return screen(machine).join('\n');
}

const totalMemory = (s) => { const m = /(\d+) bytes total memory/.exec(s); return m ? Number(m[1]) : -1; };

/** Zimny start z danym łańcuchem modułów i CHKDSK C: na koniec. */
function coldWith(chain) {
  const { machine, cpu } = boot();
  if (chain) machine.attachExpansion(chain);
  machine.reset(); cpu.reset();
  const ok = bootPatiently(machine, cpu);
  const s = command(machine, cpu, 'chkdsk c:', 4000);
  return { machine, cpu, ok, total: totalMemory(s), memKb: machine.ram[0x413] | (machine.ram[0x414] << 8) };
}

// ---- 1. rdzeń ---------------------------------------------------------------

{
  const none = coldWith(null);
  const one = coldWith(new HPC104({ unit: 1 }));
  const a = new HPC104({ unit: 1 });
  const b = new HPC104({ unit: 2, slot: false });
  a.attachNext(b);
  const two = coldWith(a);
  const alone = coldWith(new HPC104({ unit: 2, slot: false }));

  check('bez rozszerzeń: 124 KB, CHKDSK 126 976 B', none.ok && none.memKb === 124 && none.total === 126976,
        `${none.memKb} KB, ${none.total} B`);
  check('jeden moduł: 380 KB, CHKDSK 389 120 B (jak dotąd)', one.ok && one.memKb === 380 && one.total === 389120,
        `${one.memKb} KB, ${one.total} B`);
  check('dwa moduły: 636 KB, CHKDSK 651 264 B', two.ok && two.memKb === 636 && two.total === 651264,
        `${two.memKb} KB, ${two.total} B`);
  check('sam drugi moduł: BIOS kończy liczenie na dziurze, 124 KB',
        alone.ok && alone.memKb === 124 && alone.total === 126976, `${alone.memKb} KB, ${alone.total} B`);

  // Dysk C: ląduje w pamięci drugiego modułu; czytnik PERMDATA musi ją dołączyć.
  const { machine, cpu } = two;
  chord(machine, cpu, 'Backquote', 'KeyE');
  run(machine, cpu, 2000);
  press(machine, cpu, 'Escape');
  run(machine, cpu, 3000);
  check('dysk C: nie leży w pamięci pokładowej', findRamDisk(machine.ram) < 0);
  check('z pamięcią obu modułów wolumin się znajduje', ramDiskImage(machine.ram, a.ram, b.ram) !== null);
  const r = readPermdata(machine.ram, a.ram, b.ram);
  check('i PERMDATA.DAT daje się odczytać', r.ok === true, r.ok ? '' : r.why);
  check('pamięć drugiego modułu faktycznie zapisana', b.ramDirty && b.ram.some((x) => x !== 0));
}

// Napęd B: zostaje na pierwszym module, drugi go nie zasłania.
{
  const card = formatCard(32768);
  addFile(card, 'NAB.TXT', new TextEncoder().encode('B\r\n'), new Date(2026, 10, 29));
  const a = new HPC104({ unit: 1 });
  const b = new HPC104({ unit: 2, slot: false });
  a.attachNext(b);
  a.insertCard(card, true);
  b.insertCard(formatCard(32768), true);
  check('drugi moduł nie przyjmuje karty', b.cardB === null);
  check('drugi moduł sam nie zgłasza napędu B: (NMD1 nieaktywne)', b.nmd1() === 1);
  b.ioWrite(0x807C, 1, false);
  check('drugi moduł nie łapie zatrzasku 807Ch', b.ncc1Out === false);

  const { machine, cpu } = boot();
  machine.attachExpansion(a);
  machine.reset(); cpu.reset();
  bootPatiently(machine, cpu);
  const s = command(machine, cpu, 'dir b:', 3000);
  check('z dwoma modułami DIR B: widzi kartę ze slotu pierwszego', /NAB\s+TXT/i.test(s), s.split('\n').slice(-6).join(' | '));
}

// Drugi moduł przepuszcza dalej: drukarka czy port szeregowy za nim działają.
{
  const a = new HPC104({ unit: 1 });
  const b = new HPC104({ unit: 2, slot: false });
  const serial = new HPC102(CPU_CLOCK, () => {});
  a.attachNext(b);
  b.attachNext(serial);
  check('PDET przechodzi przez oba moduły do portu szeregowego', a.pdet() === serial.pdet() && a.pdet() === true);
  check('NMD1 dalej z pierwszego modułu', a.nmd1() === 0);
}

// Zrzut stanu niesie pamięć drugiego modułu.
{
  const a = new HPC104({ unit: 1 });
  const b = new HPC104({ unit: 2, slot: false });
  a.attachNext(b);
  for (let i = 0; i < HPC104_RAM_SIZE; i += 997) b.ram[i] = (i >> 3) & 0xFF;
  b.ram[HPC104_RAM_SIZE - 1] = 0xA5;
  const snap = structuredClone(a.snapshot());   // tak, jak niesie go postMessage

  const a2 = new HPC104({ unit: 1 });
  const b2 = new HPC104({ unit: 2, slot: false });
  a2.attachNext(b2);
  a2.restore(snap);
  check('zrzut i odtworzenie oddają pamięć drugiego modułu co do bajta', same(b2.ram, b.ram));
  check('drugi moduł po odtworzeniu dalej w pozycji 2', b2.unit === 2 && b2.base === 0x5F000);
  check('odczyt magistrali spod 9EFFFh trafia w drugi moduł', a2.busRead(0x9EFFF) === 0xA5);
  check('a spod 9F000h już w nic', a2.busRead(0x9F000) === null);

  // Plik stanu (Pobierz stan) koduje tablice bajtów sam; pamięć drugiego modułu
  // siedzi w nim zagnieżdżona pod expansion.next.
  const fromFile = decodeState(encodeState({ version: 1, machine: { expansion: a.snapshot() } }));
  const a3 = new HPC104({ unit: 1 });
  const b3 = new HPC104({ unit: 2, slot: false });
  a3.attachNext(b3);
  a3.restore(fromFile.machine.expansion);
  check('pamięć drugiego modułu przechodzi przez plik stanu', same(b3.ram, b.ram));
}

// ---- 2. worker --------------------------------------------------------------

const outbox = [];
globalThis.self = {
  postMessage: (m) => outbox.push(m),
  set onmessage(fn) { globalThis.self._handler = fn; },
  get onmessage() { return globalThis.self._handler; },
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => realSetInterval(() => {}, 1e9);

await import('../../js/emu/worker.js');
const send = (msg) => { outbox.length = 0; globalThis.self.onmessage({ data: msg }); return outbox.slice(); };
const find = (msgs, type) => msgs.find((m) => m.type === type);

const rom = (p) => new Uint8Array(fs.readFileSync(p)).buffer;
const sysRom = new Uint8Array(0x40000);
sysRom.set(new Uint8Array(fs.readFileSync(ROMS.app)), 0x00000);
sysRom.set(new Uint8Array(fs.readFileSync(ROMS.bios)), 0x20000);

const marker = new Uint8Array(HPC104_RAM_SIZE);
for (let i = 0; i < marker.length; i++) marker[i] = (i * 7 + 3) & 0xFF;
const marker1 = new Uint8Array(HPC104_RAM_SIZE);
for (let i = 0; i < marker1.length; i++) marker1[i] = (i * 13 + 1) & 0xFF;

send({
  type: 'init',
  sysRom: sysRom.buffer.slice(0), lcdCharRom: rom(ROMS.lcd), cgRom: rom(ROMS.cg),
  nvram: null, card: null, peripheral: 'serial',
  hpc104: true, hpc104Ram: marker1.buffer.slice(0), hpc104b: true, hpc104bRam: marker.buffer.slice(0),
});

{
  let msgs = send({ type: 'saveState' });
  const ram2 = find(msgs, 'hpc104ram2');
  check('worker: pamięć drugiego modułu z init trafia na moduł i wraca przy zapisie',
        !!ram2 && same(new Uint8Array(ram2.data), marker));
  check('worker: pierwszy moduł dalej zapisywana osobno', !!find(msgs, 'hpc104ram'));

  msgs = send({ type: 'snapshot', slot: '1' });
  const state = find(msgs, 'snapshotData').state;
  check('worker: zrzut stanu zapisuje flagę drugiego modułu', state.hpc104 === true && state.hpc104b === true);
  const nested = state.machine.expansion && state.machine.expansion.next;
  check('worker: łańcuch w zrzucie to moduł 1 → moduł 2 → port szeregowy',
        !!nested && nested.unit === 2 && !!nested.next && 'uart' in nested.next);

  msgs = send({ type: 'setHpc104b', enabled: false });
  check('worker: wyjęcie drugiego modułu oddaje jego pamięć stronie',
        !!find(msgs, 'hpc104ram2') && same(new Uint8Array(find(msgs, 'hpc104ram2').data), marker));
  msgs = send({ type: 'saveState' });
  check('worker: bez drugiego modułu nie ma już czego zapisywać', !find(msgs, 'hpc104ram2'));
  msgs = send({ type: 'snapshot', slot: '1' });
  check('worker: zrzut bez drugiego modułu ma flagę false', find(msgs, 'snapshotData').state.hpc104b === false);

  send({ type: 'setHpc104b', enabled: true });
  msgs = send({ type: 'saveState' });
  check('worker: włożona z powrotem ma pamięć taką, jak ją zostawiono',
        !!find(msgs, 'hpc104ram2') && same(new Uint8Array(find(msgs, 'hpc104ram2').data), marker));

  // Bez pierwszego modułu drugi się nie liczy, ale jego przełącznik zostaje.
  send({ type: 'setHpc104', enabled: false });
  msgs = send({ type: 'saveState' });
  check('worker: bez pierwszego modułu drugi nie jest wpięty', !find(msgs, 'hpc104ram2') && !find(msgs, 'hpc104ram'));
  send({ type: 'setHpc104', enabled: true });
  msgs = send({ type: 'saveState' });
  check('worker: po włożeniu pierwszego drugi wraca z pamięcią',
        !!find(msgs, 'hpc104ram2') && same(new Uint8Array(find(msgs, 'hpc104ram2').data), marker));

  // Odtworzenie przestawia sprzęt w obie strony.
  send({ type: 'setHpc104b', enabled: false });
  msgs = send({ type: 'restoreSnapshot', state, genA: 1, genB: 1 });
  const restored = find(msgs, 'stateRestored');
  check('worker: stan z drugim modułem wraca z drugim modułem', !!restored && restored.hpc104b === true);
  msgs = send({ type: 'saveState' });
  check('worker: i z jego pamięcią ze zrzutu',
        !!find(msgs, 'hpc104ram2') && same(new Uint8Array(find(msgs, 'hpc104ram2').data), marker));

  // Zrzut sprzed 1.04 nie ma pola hpc104b.
  const old = JSON.parse(JSON.stringify(state));
  delete old.hpc104b;
  old.machine.expansion.next = old.machine.expansion.next.next;   // moduł 1 → port szeregowy
  msgs = send({ type: 'restoreSnapshot', state: old, genA: 2, genB: 2 });
  const r2 = find(msgs, 'stateRestored');
  const res2 = find(msgs, 'stateResult');
  check('worker: stary zrzut wczytuje się bez drugiego modułu',
        !!r2 && r2.hpc104 === true && r2.hpc104b === false && !(res2 && res2.ok === false),
        res2 ? JSON.stringify(res2) : '');
  msgs = send({ type: 'saveState' });
  check('worker: po starym zrzucie drugi moduł nie jest wpięty', !find(msgs, 'hpc104ram2'));
}

// Do 1.03 worker zapominał pamięć pierwszego modułu przy jego wyjęciu i po
// włożeniu brał tę z chwili wczytania strony (albo zera), a przy najbliższym
// zapisie nadpisywał nią kopię w przeglądarce. Pamięć zmieniona po starcie musi
// przetrwać wyjęcie i włożenie modułu.
{
  send({ type: 'setHpc104b', enabled: true });   // stary zrzut wyżej zostawił ją wyjętą
  const st = find(send({ type: 'snapshot', slot: '1' }), 'snapshotData').state;
  st.machine.expansion.ram[1234] = 0x5A;
  st.machine.expansion.next.ram[4321] = 0xA5;
  send({ type: 'restoreSnapshot', state: st, genA: 3, genB: 3 });
  send({ type: 'setHpc104', enabled: false });
  send({ type: 'setHpc104', enabled: true });
  const msgs = send({ type: 'saveState' });
  const r1 = find(msgs, 'hpc104ram'), r2 = find(msgs, 'hpc104ram2');
  check('worker: pierwszy moduł po wyjęciu i włożeniu ma pamięć sprzed wyjęcia',
        !!r1 && r1.data[1234] === 0x5A && r1.data[0] === marker1[0], r1 ? r1.data[1234].toString(16) : '—');
  check('worker: drugi moduł też', !!r2 && r2.data[4321] === 0xA5, r2 ? r2.data[4321].toString(16) : '—');
}

process.exit(fails ? 1 : 0);
