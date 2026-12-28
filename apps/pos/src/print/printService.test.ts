import { paperRuler } from '@bikri/printer';
import { createFakeRasterRenderer } from '@bikri/printer/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  logDrawerOpen,
  type PrinterKv,
  queueSalePrint,
} from '../data/receipt.ts';
import { completeSale } from '../data/sale.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from '../data/testShop.ts';
import {
  type AgentClient,
  type AgentHealth,
  type AgentJob,
  type AgentPrintRequest,
  AgentRequestError,
} from './agent.ts';
import { prepareRasterFonts } from './canvasRaster.ts';
import { fakeSerial, fakeUsb, joined } from './fakePrinters.ts';
import {
  blocksNeedRaster,
  kickDrawer,
  type PrintDeps,
  printA4PagesWithAgent,
  printBlocks,
  printTestPage,
  processQueue,
  runJob,
} from './printService.ts';
import {
  chunks,
  clampBaudRate,
  JOB_TIMEOUT_MS,
  PrintError,
  sendSerial,
  sendUsb,
  usbJobTimeoutMs,
  withTimeout,
} from './transports.ts';

afterEach(dropTestDbs);

const usbPrinter = (extra: PrinterKv = {}): PrinterKv => ({
  transport: 'usb',
  paper_mm: 80,
  usb: { vendorId: 0x0416, productId: 0x5011, serialNumber: 'P1' },
  ...extra,
});
const serialPrinter = (extra: PrinterKv = {}): PrinterKv => ({
  transport: 'serial',
  paper_mm: 80,
  serial: {
    usbVendorId: 0x1a86,
    usbProductId: 0x7523,
    baudRate: 9600,
    flowControl: 'none',
  },
  ...extra,
});
const agentPrinter = (extra: PrinterKv = {}): PrinterKv => ({
  transport: 'agent',
  paper_mm: 80,
  agent: {
    url: 'http://127.0.0.1:17890',
    token: 'test-token',
    agentId: 'agent-1',
    printerName: 'Bixolon',
    mode: 'raw',
  },
  ...extra,
});

const agentJob = (status: AgentJob['status'], error?: string): AgentJob => ({
  jobId: 'job-1',
  status,
  error,
  createdAt: NOW,
  updatedAt: NOW,
});

function fakeAgent(
  overrides: Partial<AgentClient> = {},
  requests: AgentPrintRequest[] = [],
): AgentClient {
  const healthy: AgentHealth = {
    app: 'bikri-print-agent',
    version: 'test',
    protocol: 1,
    platform: 'linux/amd64',
    paired: true,
    printers: 1,
  };
  const base: AgentClient = {
    health: async () => healthy,
    pair: async () => ({ token: 't', agentId: 'a' }),
    printers: async () => [{ name: 'Bixolon', isDefault: true }],
    print: async (_url, _token, request) => {
      requests.push(request);
      return agentJob('done');
    },
    job: async () => agentJob('done'),
    cancel: async () => agentJob('canceled'),
    unpair: async () => undefined,
    diagnostics: async () => ({}),
  };
  return { ...base, ...overrides };
}

async function soldShop(
  prefix: string,
  rows = [{ method: 'cash' as const, amount: 5000000 }],
) {
  const fx = await shopWithStock(prefix);
  await addShop(fx.db);
  const input = sale(t2Cart(fx.phone, fx.buds), rows, { print: true });
  await completeSale(fx.db, input, fx.ctx, NOW);
  return { ...fx, saleId: input.saleId };
}

const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');
const latin = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
const DRAWER = '1b 70 00 19 fa';
const renderer = createFakeRasterRenderer();

function recordingRenderer() {
  const texts: string[] = [];
  const base = createFakeRasterRenderer();
  return {
    texts,
    renderer: {
      renderLine(text: string, options: Parameters<typeof base.renderLine>[1]) {
        texts.push(text);
        return base.renderLine(text, options);
      },
    },
  };
}

describe('transports (06 §10)', () => {
  it('USB and Serial send identical bytes for the same job at 48 and 32 chars/line', async () => {
    for (const paper_mm of [80, 58] as const) {
      const { db } = await soldShop(`ps${paper_mm}`);
      const usb = fakeUsb();
      const serial = fakeSerial();
      const rec = recordingRenderer();
      const deps: PrintDeps = { usb, serial, renderer: rec.renderer };
      const [job] = await db.print_jobs.toArray();
      if (!job) throw new Error('no job');
      await db.kv.put({ key: 'printer', value: usbPrinter({ paper_mm }) });
      expect(await runJob(db, job, deps)).toMatchObject({ status: 'done' });
      expect(rec.texts).toContain('SALE RECEIPT');
      expect(rec.texts.some((text) => text.includes('A-A-1'))).toBe(true);
      await db.kv.put({
        key: 'printer',
        value: serialPrinter({
          paper_mm,
          serial: {
            usbVendorId: 0x1a86,
            usbProductId: 0x7523,
            baudRate: 115200,
            flowControl: 'none',
          },
        }),
      });
      await runJob(db, job, deps);
      const a = joined(usb.device.sent);
      const b = joined(serial.port.sent);
      expect(a.length).toBeGreaterThan(200);
      expect(hex(a)).toContain('1d 76 30');
      expect(hex(a)).toContain(DRAWER);
      expect(latin(a)).not.toContain('SALE RECEIPT');
      // Serial at 115200 defaults to text-mode ASCII (H1), not full raster.
      expect(latin(b)).toContain('SALE RECEIPT');
      // Explicit opt-in restores raster serial bytes identical to USB.
      await db.kv.put({
        key: 'printer',
        value: serialPrinter({
          paper_mm,
          serial_raster_text: true,
          serial: {
            usbVendorId: 0x1a86,
            usbProductId: 0x7523,
            baudRate: 115200,
            flowControl: 'none',
          },
        }),
      });
      serial.port.sent.length = 0;
      await runJob(db, job, deps);
      const c = joined(serial.port.sent);
      expect(hex(c)).toBe(hex(a));
      expect(serial.port.openedWith).toMatchObject({
        baudRate: 115200,
        flowControl: 'none',
      });
      // test page ruler fits exactly chars_per_line
      rec.texts.length = 0;
      usb.device.sent.length = 0;
      await printTestPage(db, usbPrinter({ paper_mm }), deps);
      const chars = paper_mm === 80 ? 48 : 32;
      expect(rec.texts).toContain(paperRuler(chars));
      expect(rec.texts).not.toContain(paperRuler(chars + 1));
    }
  });

  it('keeps low-baud Serial ASCII receipts in text mode for throughput', async () => {
    const { db } = await soldShop('psSerialSlow');
    const serial = fakeSerial();
    const rec = recordingRenderer();
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    await db.kv.put({ key: 'printer', value: serialPrinter() });
    await runJob(db, job, {
      usb: null,
      serial,
      renderer: rec.renderer,
    });
    const bytes = joined(serial.port.sent);
    const text = latin(bytes);
    expect(text).toContain('SALE RECEIPT');
    expect(text).toContain('A-A-1');
    expect(rec.texts).not.toContain('SALE RECEIPT');
    expect(hex(bytes)).toContain('1d 76 30');
    expect(bytes.length).toBeLessThan(12_000);
  });

  it('rasterises the setup test page even for an Urdu shop', async () => {
    const { db } = await soldShop('psTestUr');
    await db.shop.update('shop', { receipt_language: 'ur' });
    const usb = fakeUsb();
    const rec = recordingRenderer();
    await printTestPage(db, usbPrinter(), {
      usb,
      serial: null,
      renderer: rec.renderer,
    });
    expect(rec.texts).toContain(paperRuler(48));
    expect(hex(joined(usb.device.sent))).toContain('1d 76 30');
  });

  it('can print a smaller statement logo without changing receipt defaults', async () => {
    const { db } = await soldShop('psSmallLogo');
    await db.kv.put({
      key: 'logo_bitmap',
      value: {
        width: 400,
        height: 100,
        data: new Uint8Array(400 * 100).fill(255),
        format: 'gray',
      },
    });
    let seenWidth = 0;
    await printBlocks(
      db,
      [{ t: 'logo' }, { t: 'text', text: 'Statement' }],
      { transport: 'system', paper_mm: 80 },
      {
        usb: null,
        serial: null,
        logoUrl: (logo) => {
          seenWidth = logo.width;
          return null;
        },
        system: async () => ({ ok: true }),
      },
      1,
      undefined,
      undefined,
      { logoWidthPct: 0.3, logoMaxHeight: 96 },
    );
    // 80 mm / 576 dots × 30% = 173 dots.
    expect(seenWidth).toBeGreaterThan(0);
    expect(seenWidth).toBeLessThanOrEqual(173);
  });

  it('caps the system-print logo at the receipt height', async () => {
    const { db } = await soldShop('psSystemLogo');
    await db.kv.put({
      key: 'logo_bitmap',
      value: {
        width: 400,
        height: 400,
        data: new Uint8Array(400 * 400).fill(255),
        format: 'gray',
      },
    });
    let seenWidth = 0;
    let seenHeight = 0;
    await printBlocks(
      db,
      [{ t: 'logo' }, { t: 'text', text: 'Receipt' }],
      { transport: 'system', paper_mm: 80 },
      {
        usb: null,
        serial: null,
        logoUrl: (logo) => {
          seenWidth = logo.width;
          seenHeight = logo.height;
          return null;
        },
        system: async () => ({ ok: true }),
      },
    );
    expect(seenWidth).toBeLessThanOrEqual(230);
    expect(seenHeight).toBe(80);
  });

  it('caps the system-print logo height in mm for statements', async () => {
    const { db } = await soldShop('psSystemLogoMm');
    await db.kv.put({
      key: 'logo_bitmap',
      value: {
        width: 400,
        height: 400,
        data: new Uint8Array(400 * 400).fill(255),
        format: 'gray',
      },
    });
    let html = '';
    await printBlocks(
      db,
      [{ t: 'logo' }, { t: 'text', text: 'Statement' }],
      { transport: 'system', paper_mm: 80 },
      {
        usb: null,
        serial: null,
        logoUrl: () => 'data:image/png;base64,AA==',
        system: async (doc) => {
          html = doc;
          return { ok: true };
        },
      },
      1,
      undefined,
      undefined,
      { logoWidthPct: 0.25, logoMaxHeight: 64 },
    );
    expect(html).toContain('max-width:25%');
    expect(html).toContain('max-height:8mm');
  });

  it('chunks USB writes at 4096 bytes', async () => {
    const big = new Uint8Array(10_000).fill(7);
    expect(chunks(big).map((c) => c.length)).toEqual([4096, 4096, 1808]);
    const { db } = await soldShop('psChunk');
    await db.kv.put({
      key: 'logo_bitmap',
      value: {
        width: 576,
        height: 160,
        data: new Uint8Array(576 * 160),
        format: 'gray',
      },
    });
    const usb = fakeUsb();
    await printTestPage(db, usbPrinter(), { usb, serial: null, renderer });
    expect(usb.device.sent.length).toBeGreaterThan(1);
    expect(usb.device.sent.every((c) => c.length <= 4096)).toBe(true);
  });

  it('chunks serial writes at 4096 bytes with the same deadline', async () => {
    const serial = fakeSerial();
    const big = new Uint8Array(10_000).fill(7);
    await sendSerial(
      serial.port,
      big,
      { baudRate: 115200, flowControl: 'none' },
      5000,
    );
    expect(serial.port.sent.map((chunk) => chunk.length)).toEqual([
      4096, 4096, 1808,
    ]);
    expect(joined(serial.port.sent)).toEqual(big);
    // A successful chunked send still leaves the port open and unlocked.
    expect(serial.port.locked).toBe(false);
    expect(serial.port.events).not.toContain('abort');
    expect(serial.port.events).not.toContain('close');
  });

  it('serializes concurrent sends to one USB device', async () => {
    const usb = fakeUsb();
    let active = 0;
    let peak = 0;
    usb.device.transferOut = async (_endpoint, data) => {
      active += 1;
      peak = Math.max(peak, active);
      usb.device.sent.push(new Uint8Array(data as unknown as Uint8Array));
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { status: 'ok' };
    };
    const first = new Uint8Array(5000).fill(1);
    const second = new Uint8Array(5000).fill(2);
    await Promise.all([
      sendUsb(usb.device, first),
      sendUsb(usb.device, second),
    ]);
    // Chunks of one send never interleave with the other (`GS v 0` raster bands).
    expect(peak).toBe(1);
    expect(usb.device.sent.map((chunk) => chunk[0])).toEqual([1, 1, 2, 2]);
    expect(joined(usb.device.sent)).toEqual(joined([first, second]));
  });

  it('does not make one USB device wait for another', async () => {
    const slow = fakeUsb();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    slow.device.transferOut = async () => {
      reached();
      await gate;
      return { status: 'ok' };
    };
    const other = fakeUsb({ serialNumber: 'P2' });
    const pending = sendUsb(slow.device, new Uint8Array([1]));
    await waiting;
    await sendUsb(other.device, new Uint8Array([2]));
    expect(joined(other.device.sent)).toEqual(new Uint8Array([2]));
    openGate();
    await pending;
  });

  it('serializes concurrent sends to one serial port', async () => {
    const serial = fakeSerial({ strictLock: true });
    await Promise.all([
      sendSerial(
        serial.port,
        new Uint8Array([1]),
        { baudRate: 9600, flowControl: 'none' },
        1000,
      ),
      sendSerial(
        serial.port,
        new Uint8Array([2]),
        { baudRate: 9600, flowControl: 'none' },
        1000,
      ),
    ]);
    // The second send waits for the writer lock; the port opens only once.
    expect(serial.port.events.filter((event) => event === 'open')).toHaveLength(
      1,
    );
    expect(
      serial.port.events.filter((event) => event === 'writer'),
    ).toHaveLength(2);
    expect(serial.port.events).not.toContain('abort');
    expect(serial.port.events).not.toContain('close-locked');
    expect(joined(serial.port.sent)).toEqual(new Uint8Array([1, 2]));
  });

  it('clamps an unsupported serial baud rate before opening the port', async () => {
    expect(clampBaudRate(12345)).toBe(9600);
    expect(clampBaudRate(0)).toBe(9600);
    expect(clampBaudRate(115200)).toBe(115200);
    const serial = fakeSerial();
    await sendSerial(
      serial.port,
      new Uint8Array([1]),
      { baudRate: 12345, flowControl: 'none' },
      1000,
    );
    expect(serial.port.openedWith).toMatchObject({ baudRate: 9600 });
  });

  it('reopens serial for a config change and releases a timed-out write', async () => {
    const serial = fakeSerial();
    await sendSerial(
      serial.port,
      new Uint8Array([1]),
      { baudRate: 9600, flowControl: 'none' },
      100,
    );
    expect(serial.port.openedWith).toMatchObject({ baudRate: 9600 });
    await sendSerial(
      serial.port,
      new Uint8Array([2]),
      { baudRate: 19200, flowControl: 'none' },
      100,
    );
    expect(serial.port.openedWith).toMatchObject({ baudRate: 19200 });
    expect(joined(serial.port.sent)).toEqual(new Uint8Array([1, 2]));
    // A successful send releases the writer lock but leaves the port open.
    expect(serial.port.locked).toBe(false);
    expect(serial.port.events).not.toContain('close-locked');

    const hanging = fakeSerial({ hang: true });
    await expect(
      sendSerial(
        hanging.port,
        new Uint8Array([3]),
        { baudRate: 9600, flowControl: 'none' },
        10,
        10,
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(hanging.port.aborted).toBe(true);
    expect(hanging.port.writable).toBeNull();
  });

  it('aborts and releases the serial writer before closing the port', async () => {
    // Chrome rejects close() with "Cannot cancel a locked stream" while the
    // writer still holds the lock; the old order leaked the physical port.
    const hanging = fakeSerial({ hang: true });
    await expect(
      sendSerial(
        hanging.port,
        new Uint8Array([3]),
        { baudRate: 9600, flowControl: 'none' },
        10,
        10,
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(hanging.port.events).toEqual([
      'open',
      'writer',
      'abort',
      'release',
      'close',
    ]);
    expect(hanging.port.events).not.toContain('close-locked');
    expect(hanging.port.locked).toBe(false);
  });

  it('times out a wedged serial open and closes the port', async () => {
    const stuck = fakeSerial({ hangOpen: true });
    await expect(
      sendSerial(
        stuck.port,
        new Uint8Array([1]),
        { baudRate: 9600, flowControl: 'none' },
        10,
        10,
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(stuck.port.events).toEqual(['open', 'close']);
  });

  it('does not hang when a serial close never answers', async () => {
    const stuck = fakeSerial({ hang: true, hangClose: true });
    await expect(
      sendSerial(
        stuck.port,
        new Uint8Array([1]),
        { baudRate: 9600, flowControl: 'none' },
        10,
        10,
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(stuck.port.events).toContain('close');
  });

  it('bounds WebUSB cleanup for a wedged IRP', async () => {
    const usb = fakeUsb();
    usb.device.fail = 'NotFoundError';
    usb.device.closeHang = true;
    await expect(
      sendUsb(usb.device, new Uint8Array([1]), 250, 10),
    ).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });

  it('scales the default USB timeout for long transfers', () => {
    expect(usbJobTimeoutMs(0)).toBe(JOB_TIMEOUT_MS);
    expect(usbJobTimeoutMs(10_000)).toBe(JOB_TIMEOUT_MS);
    expect(usbJobTimeoutMs(250_000)).toBe(14_000);
    expect(usbJobTimeoutMs(250_000, 20)).toBe(20);
  });

  it('scans only printed strings for non-ASCII text', () => {
    expect(blocksNeedRaster([{ t: 'text', text: 'SALE RECEIPT' }])).toBe(false);
    expect(blocksNeedRaster([{ t: 'text', text: 'رسید' }])).toBe(true);
    // The image block is test-only; its bytes must never be serialised to look
    // for text (the old JSON.stringify walked the whole buffer).
    expect(
      blocksNeedRaster([
        {
          t: 'image',
          source: {
            width: 1,
            height: 1,
            data: new Uint8Array([200]),
            format: 'gray',
          },
        },
      ]),
    ).toBe(false);
  });

  it('loads the Inter face before rasterising', async () => {
    const loads: string[] = [];
    const doc = {
      fonts: {
        load: async (font: string) => {
          loads.push(font);
          return [];
        },
      },
    } as unknown as Document;
    await prepareRasterFonts(doc);
    expect(loads.filter((font) => font.includes('Inter'))).toHaveLength(2);
  });

  it('retries failed raster font loads instead of caching the rejection', async () => {
    const loads: string[] = [];
    let fail = true;
    const doc = {
      fonts: {
        load: async (font: string) => {
          loads.push(font);
          if (fail) throw new Error('offline');
          return [];
        },
      },
    } as unknown as Document;
    await prepareRasterFonts(doc, false);
    expect(loads).toHaveLength(2);
    fail = false;
    await prepareRasterFonts(doc, false);
    expect(loads).toHaveLength(4);
    await prepareRasterFonts(doc, false);
    expect(loads).toHaveLength(4);
  });

  it('timeout → TIMEOUT; claim refused → PERMISSION; cable out → DISCONNECTED; the sale is kept', async () => {
    await expect(
      withTimeout(new Promise(() => undefined), 10),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    const { db, saleId } = await soldShop('psFail');
    await db.kv.put({ key: 'printer', value: usbPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const usb = fakeUsb();
    usb.device.hang = true;
    expect(
      await runJob(db, job, { usb, serial: null, renderer, timeoutMs: 20 }),
    ).toMatchObject({ status: 'failed', error: 'TIMEOUT' });
    // The timed-out interface is released and the device closed for the retry.
    expect(usb.device.opened).toBe(false);
    const refused = fakeUsb();
    refused.device.claimFail = 'SecurityError';
    expect(
      await runJob(db, job, { usb: refused, serial: null, renderer }),
    ).toMatchObject({ error: 'PERMISSION' });
    const pulled = fakeUsb();
    pulled.device.fail = 'NotFoundError';
    expect(
      await runJob(db, job, { usb: pulled, serial: null, renderer }),
    ).toMatchObject({
      error: 'DISCONNECTED',
    });
    expect(await db.print_jobs.get(job.id)).toMatchObject({
      status: 'failed',
      error: 'DISCONNECTED',
    });
    expect(await db.sales.get(saleId)).toMatchObject({
      status: 'paid',
      total: 4300000,
    });
    expect(await db.payments.where('sale_id').equals(saleId).count()).toBe(1);
    // no device granted / no WebUSB at all / no printer set up
    const none = { ...fakeUsb(), getDevices: async () => [] };
    expect(
      await runJob(db, job, { usb: none, serial: null, renderer }),
    ).toMatchObject({
      error: 'DISCONNECTED',
    });
    expect(
      await runJob(db, job, { usb: null, serial: null, renderer }),
    ).toMatchObject({
      error: 'UNSUPPORTED',
    });
    await db.kv.delete('printer');
    expect(
      await runJob(db, job, { usb, serial: null, renderer }),
    ).toMatchObject({
      error: 'NO_PRINTER',
    });
    expect(new PrintError('FAILED').message).toBe('FAILED');
  });

  it('a vendor-class printer (0xFF) uses its first bulk OUT endpoint', async () => {
    const { db } = await soldShop('psVendor');
    const usb = fakeUsb({ interfaceClass: 0xff });
    await printTestPage(db, usbPrinter(), { usb, serial: null, renderer });
    expect(usb.device.sent.length).toBeGreaterThan(0);
  });
});

describe('print queue (06 §9)', () => {
  it('waits for a printer, then prints oldest first; reprints never open the drawer', async () => {
    const { db, saleId } = await soldShop('psQueue');
    const reprint = await queueSalePrint(db, saleId, {
      reprint: true,
      now: NOW + 1000,
    });
    const usb = fakeUsb();
    const seen: string[] = [];
    const rec = recordingRenderer();
    await processQueue(db, { usb, serial: null, renderer: rec.renderer }, (j) =>
      seen.push(j.id),
    );
    expect(seen).toEqual([]);
    expect(await db.print_jobs.where('status').equals('queued').count()).toBe(
      2,
    );
    await db.kv.put({ key: 'printer', value: usbPrinter({ copies: 1 }) });
    await processQueue(db, { usb, serial: null, renderer: rec.renderer }, (j) =>
      seen.push(j.id),
    );
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(reprint);
    expect(
      (await db.print_jobs.toArray()).every((j) => j.status === 'done'),
    ).toBe(true);
    // second job (reprint) alone
    usb.device.sent.length = 0;
    rec.texts.length = 0;
    const job = await db.print_jobs.get(reprint);
    if (!job) throw new Error('no job');
    await runJob(db, job, { usb, serial: null, renderer: rec.renderer });
    const bytes = joined(usb.device.sent);
    expect(rec.texts).toContain('REPRINT');
    expect(hex(bytes)).not.toContain(DRAWER);
  });

  it('card-only sale: no drawer; copies repeat the receipt; system printing gets the HTML', async () => {
    const { db } = await soldShop('psCard', [
      { method: 'card', amount: 4300000 },
    ] as never);
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const usb = fakeUsb();
    const rec = recordingRenderer();
    await db.kv.put({ key: 'printer', value: usbPrinter({ copies: 2 }) });
    await runJob(db, job, { usb, serial: null, renderer: rec.renderer });
    expect(hex(joined(usb.device.sent)).split('1b 40 1b 74 00')).toHaveLength(
      3,
    );
    expect(hex(joined(usb.device.sent))).not.toContain(DRAWER);
    const pages: string[] = [];
    await db.kv.put({
      key: 'printer',
      value: { transport: 'system', paper_mm: 58 },
    });
    await db.kv.put({
      key: 'logo_bitmap',
      value: { width: 4, height: 2, data: new Uint8Array(8), format: 'gray' },
    });
    expect(
      await runJob(db, job, {
        usb: null,
        serial: null,
        renderer,
        logoUrl: () => 'data:image/png;base64,AA==',
        system: async (html, w) => {
          pages.push(`${w}:${html}`);
          return { ok: true };
        },
      }),
    ).toMatchObject({ status: 'done' });
    expect(pages[0]?.startsWith('58:')).toBe(true);
    expect(pages[0]).toContain('SALE RECEIPT');
    expect(pages[0]).toContain('data:image/png;base64,AA==');
    expect(
      await runJob(db, job, {
        usb: null,
        serial: null,
        renderer,
        system: async () => ({ ok: false, code: 'NO_PRINT' }),
      }),
    ).toMatchObject({ error: 'UNSUPPORTED' });
    expect(
      await runJob(db, job, {
        usb: null,
        serial: null,
        renderer,
        system: async () => ({ ok: false, code: 'TIMEOUT' }),
      }),
    ).toMatchObject({ error: 'TIMEOUT' });
  });

  it('Urdu receipts are rasterised (GS v 0)', async () => {
    const { db } = await soldShop('psUrdu');
    await db.shop.update('shop', { receipt_language: 'ur' });
    await db.kv.put({ key: 'printer', value: serialPrinter() });
    const serial = fakeSerial();
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    await runJob(db, job, {
      usb: null,
      serial,
      renderer: createFakeRasterRenderer(),
    });
    expect(hex(joined(serial.port.sent))).toContain('1d 76 30');
  });

  it('drawer kick: bytes, audit row, not over system printing', async () => {
    const { db, ctx } = await soldShop('psDrawer');
    const usb = fakeUsb();
    await kickDrawer(db, usbPrinter({ drawer_pin: 5 }), {
      usb,
      serial: null,
      renderer,
    });
    expect(hex(joined(usb.device.sent))).toContain('1b 70 01 19 fa');
    await expect(
      kickDrawer(db, { transport: 'system' }, { usb, serial: null, renderer }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(
      kickDrawer(db, null, { usb, serial: null, renderer }),
    ).rejects.toMatchObject({ code: 'NO_PRINTER' });
    await logDrawerOpen(
      db,
      { device_id: ctx.device_id, staff_id: 'st-1' },
      NOW,
    );
    const audit = await db.audit_log.toArray();
    expect(audit.filter((a) => a.action === 'drawer_open')).toHaveLength(1);
  });

  it('isolation: a shop’s queue never prints another shop’s jobs', async () => {
    const a = await soldShop('psIsoA');
    const b = await soldShop('psIsoB');
    await b.db.print_jobs.clear();
    await b.db.kv.put({ key: 'printer', value: usbPrinter() });
    const usb = fakeUsb();
    await processQueue(b.db, { usb, serial: null, renderer });
    expect(usb.device.sent).toEqual([]);
    expect(await a.db.print_jobs.where('status').equals('queued').count()).toBe(
      1,
    );
    await a.db.kv.put({ key: 'printer', value: usbPrinter() });
    await processQueue(a.db, { usb, serial: null, renderer });
    expect(await a.db.print_jobs.where('status').equals('done').count()).toBe(
      1,
    );
    expect(await b.db.print_jobs.count()).toBe(0);
  });
});

it('leaves thermal jobs queued while an A4 profile is active', async () => {
  const { db } = await soldShop('psA4Queue');
  await db.kv.put({
    key: 'printer',
    value: { kind: 'a4', transport: 'system' },
  });
  await processQueue(db, { usb: null, serial: null, renderer });
  expect(await db.print_jobs.where('status').equals('queued').count()).toBe(1);
});

describe('print agent transport (docs/14)', () => {
  it('sends each A4 page as a 210 mm driver job', async () => {
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    await printA4PagesWithAgent(
      agentPrinter({
        kind: 'a4',
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Office',
          mode: 'driver',
        },
      }),
      [
        new Blob([new Uint8Array([1])], { type: 'image/png' }),
        new Blob([new Uint8Array([2])], { type: 'image/png' }),
      ],
      { usb: null, serial: null, agent, renderer },
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      mode: 'driver',
      encoding: 'png',
      paperMm: 210,
      widthDots: 1240,
    });
    expect(requests[0]?.jobId).not.toBe(requests[1]?.jobId);
  });

  it('resumes A4 pages with stable ids after a failed page', async () => {
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    const seen: number[] = [];
    await printA4PagesWithAgent(
      agentPrinter({
        kind: 'a4',
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Office',
          mode: 'driver',
        },
      }),
      [
        new Blob([new Uint8Array([1])], { type: 'image/png' }),
        new Blob([new Uint8Array([2])], { type: 'image/png' }),
        new Blob([new Uint8Array([3])], { type: 'image/png' }),
      ],
      { usb: null, serial: null, agent, renderer },
      {
        jobId: 'preview-1',
        startPage: 1,
        onPage: (index) => seen.push(index),
      },
    );
    expect(requests.map((request) => request.jobId)).toEqual([
      'preview-1-p2',
      'preview-1-p3',
    ]);
    expect(seen).toEqual([1, 2]);
  });

  it('stops A4 pages when the preview is cancelled', async () => {
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    const controller = new AbortController();
    controller.abort();
    await expect(
      printA4PagesWithAgent(
        agentPrinter({
          kind: 'a4',
          agent: {
            url: 'http://127.0.0.1:17890',
            token: 'test-token',
            agentId: 'agent-1',
            printerName: 'Office',
            mode: 'driver',
          },
        }),
        [new Blob([new Uint8Array([1])], { type: 'image/png' })],
        { usb: null, serial: null, agent, renderer },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(0);
  });

  it('aborts an in-flight agent print request when the preview closes', async () => {
    let seenSignal: AbortSignal | undefined;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const agent = fakeAgent({
      print: (_url, _token, _request, signal) =>
        new Promise((_resolve, reject) => {
          seenSignal = signal;
          const onAbort = () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
          entered();
        }),
    });
    const controller = new AbortController();
    const pending = printA4PagesWithAgent(
      agentPrinter({
        kind: 'a4',
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Office',
          mode: 'driver',
        },
      }),
      [new Blob([new Uint8Array([1])], { type: 'image/png' })],
      { usb: null, serial: null, agent, renderer },
      { signal: controller.signal },
    );
    await started;
    expect(seenSignal).toBe(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('stops polling an agent job when the preview closes', async () => {
    let printed!: () => void;
    const printStarted = new Promise<void>((resolve) => {
      printed = resolve;
    });
    let jobCalls = 0;
    const agent = fakeAgent({
      print: async () => {
        printed();
        return agentJob('spooled');
      },
      job: async () => {
        jobCalls += 1;
        return agentJob('spooled');
      },
    });
    const controller = new AbortController();
    const pending = printA4PagesWithAgent(
      agentPrinter({
        kind: 'a4',
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Office',
          mode: 'driver',
        },
      }),
      [new Blob([new Uint8Array([1])], { type: 'image/png' })],
      { usb: null, serial: null, agent, renderer },
      { signal: controller.signal },
    );
    await printStarted;
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(jobCalls).toBe(0);
  });

  it('batches multi-page A4 jobs when the agent advertises multiPage', async () => {
    const requests: AgentPrintRequest[] = [];
    const seen: number[] = [];
    const agent = fakeAgent(
      {
        health: async () => ({
          app: 'bikri-print-agent',
          version: '0.1.14',
          protocol: 1,
          platform: 'linux/amd64',
          paired: true,
          printers: 1,
          multiPage: true,
        }),
      },
      requests,
    );
    await printA4PagesWithAgent(
      agentPrinter({
        kind: 'a4',
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Office',
          mode: 'driver',
        },
      }),
      [
        new Blob([new Uint8Array([1])], { type: 'image/png' }),
        new Blob([new Uint8Array([2])], { type: 'image/png' }),
        new Blob([new Uint8Array([3])], { type: 'image/png' }),
      ],
      { usb: null, serial: null, agent, renderer },
      { jobId: 'multi-1', onPage: (index) => seen.push(index) },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pages).toHaveLength(3);
    expect(requests[0]?.data).toBeUndefined();
    expect(seen).toEqual([0, 1, 2]);
  });

  it('sends one raw ESC/POS job through the agent, with the drawer once', async () => {
    const { db } = await soldShop('psAgentRaw');
    await db.kv.put({ key: 'printer', value: agentPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    const rec = recordingRenderer();
    expect(
      await runJob(db, job, {
        usb: null,
        serial: null,
        agent,
        renderer: rec.renderer,
      }),
    ).toMatchObject({ status: 'done' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      jobId: job.id,
      printer: 'Bixolon',
      mode: 'raw',
      encoding: 'escpos',
      copies: 1,
      paperMm: 80,
      widthDots: 576,
    });
    const bytes = Uint8Array.from(atob(requests[0]?.data ?? ''), (c) =>
      c.charCodeAt(0),
    );
    expect(rec.texts).toContain('SALE RECEIPT');
    expect(hex(bytes)).toContain('1d 76 30');
    expect(hex(bytes)).toContain(DRAWER);
  });

  it('sends body copies to the agent and the drawer once as a separate final job', async () => {
    const { db } = await soldShop('psAgentCopiesDrawer');
    await db.kv.put({
      key: 'printer',
      value: agentPrinter({ copies: 2 }),
    });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    const rec = recordingRenderer();
    expect(
      await runJob(db, job, {
        usb: null,
        serial: null,
        agent,
        renderer: rec.renderer,
      }),
    ).toMatchObject({ status: 'done' });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ copies: 2, jobId: job.id });
    expect(requests[1]).toMatchObject({
      copies: 1,
      jobId: `${job.id}-drawer`,
    });
    const body = Uint8Array.from(atob(requests[0]?.data ?? ''), (c) =>
      c.charCodeAt(0),
    );
    const drawer = Uint8Array.from(atob(requests[1]?.data ?? ''), (c) =>
      c.charCodeAt(0),
    );
    expect(hex(body)).not.toContain(DRAWER);
    expect(hex(drawer)).toContain(DRAWER);
  });

  it('centres a 58 mm print area on 80 mm paper', async () => {
    const { db } = await soldShop('psAgentCentre');
    await db.kv.put({
      key: 'printer',
      value: agentPrinter({ paper_mm: 80, chars_per_line: 32, dots: 384 }),
    });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'done' });
    expect(requests[0]).toMatchObject({
      paperMm: 80,
      widthDots: 384,
    });
    const bytes = Uint8Array.from(atob(requests[0]?.data ?? ''), (c) =>
      c.charCodeAt(0),
    );
    expect(hex(bytes)).toContain('1d 4c 60 00 1d 57 80 01');
  });

  it('leaves a true 58 mm profile on the printer native geometry', async () => {
    const { db } = await soldShop('psAgent58Native');
    await db.kv.put({
      key: 'printer',
      value: agentPrinter({ paper_mm: 58, chars_per_line: 32, dots: 384 }),
    });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({}, requests);
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'done' });
    const bytes = Uint8Array.from(atob(requests[0]?.data ?? ''), (c) =>
      c.charCodeAt(0),
    );
    const out = hex(bytes);
    expect(out).not.toContain('1d 4c');
    expect(out).not.toContain('1d 57');
  });

  it('maps an agent failure to the print job error', async () => {
    const { db } = await soldShop('psAgentFail');
    await db.kv.put({ key: 'printer', value: agentPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const agent = fakeAgent({
      print: async () => agentJob('failed', 'PAPER_OUT'),
    });
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'failed', error: 'PAPER_OUT' });
  });

  it('reports a revoked agent token as a re-pair error', async () => {
    const { db } = await soldShop('psAgentAuth');
    await db.kv.put({ key: 'printer', value: agentPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const agent = fakeAgent({
      print: async () => {
        throw new AgentRequestError('UNAUTHORIZED', 'pair again', 401);
      },
    });
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'failed', error: 'AGENT_AUTH' });
  });

  it('reports a stopped agent as disconnected', async () => {
    const { db } = await soldShop('psAgentDown');
    await db.kv.put({ key: 'printer', value: agentPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const agent = fakeAgent({
      print: async () => {
        throw new AgentRequestError('UNAVAILABLE', 'not running');
      },
    });
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'failed', error: 'DISCONNECTED' });
  });

  it('reports an agent request timeout as TIMEOUT, not disconnected', async () => {
    const { db } = await soldShop('psAgentSlow');
    await db.kv.put({ key: 'printer', value: agentPrinter() });
    const [job] = await db.print_jobs.toArray();
    if (!job) throw new Error('no job');
    const agent = fakeAgent({
      print: async () => {
        throw new AgentRequestError('TIMEOUT', 'no answer');
      },
    });
    expect(
      await runJob(db, job, { usb: null, serial: null, agent, renderer }),
    ).toMatchObject({ status: 'failed', error: 'TIMEOUT' });
  });

  it('refuses a drawer kick in driver mode', async () => {
    const { db } = await soldShop('psAgentDrawer');
    const printer = agentPrinter({
      agent: {
        url: 'http://127.0.0.1:17890',
        token: 't',
        agentId: 'a',
        printerName: 'Bixolon',
        mode: 'driver',
      },
    });
    await expect(
      kickDrawer(db, printer, { usb: null, serial: null, agent: fakeAgent() }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});

describe('A4 retry identity (R13)', () => {
  const a4AgentPrinter = (): PrinterKv =>
    agentPrinter({
      kind: 'a4',
      agent: {
        url: 'http://127.0.0.1:17890',
        token: 'test-token',
        agentId: 'agent-1',
        printerName: 'Office',
        mode: 'driver',
      },
    });
  const multiPageHealth: AgentHealth = {
    app: 'bikri-print-agent',
    version: '0.1.14',
    protocol: 1,
    platform: 'linux/amd64',
    paired: true,
    printers: 1,
    multiPage: true,
  };

  function lossyAgent(
    failOnCall: number,
    requests: AgentPrintRequest[],
  ): AgentClient {
    let call = 0;
    return fakeAgent({
      health: async () => multiPageHealth,
      print: async (_url, _token, request) => {
        requests.push(request);
        call += 1;
        if (call === failOnCall)
          throw new AgentRequestError('UNAVAILABLE', 'lost');
        return agentJob('done');
      },
    });
  }

  it('keeps the same absolute-range id for an unconfirmed batch and resumes monotonically', async () => {
    const requests: AgentPrintRequest[] = [];
    const agent = lossyAgent(2, requests);
    const pages = Array.from(
      { length: 14 },
      () => new Blob([new Uint8Array([1])], { type: 'image/png' }),
    );
    const seen: number[] = [];
    await expect(
      printA4PagesWithAgent(
        a4AgentPrinter(),
        pages,
        { usb: null, serial: null, agent, renderer },
        {
          jobId: 'preview',
          agentHealth: multiPageHealth,
          onPage: (index) => seen.push(index),
        },
      ),
    ).rejects.toThrow();
    expect(requests.map((r) => r.jobId)).toEqual([
      'preview-p1-12',
      'preview-p13-14',
    ]);
    expect(seen.at(-1)).toBe(11);
    const beforeRetry = seen.length;
    await printA4PagesWithAgent(
      a4AgentPrinter(),
      pages,
      { usb: null, serial: null, agent, renderer },
      {
        jobId: 'preview',
        startPage: 12,
        agentHealth: multiPageHealth,
        onPage: (index) => seen.push(index),
      },
    );
    expect(requests.map((r) => r.jobId)).toEqual([
      'preview-p1-12',
      'preview-p13-14',
      'preview-p13-14',
    ]);
    expect(seen.slice(beforeRetry)).toEqual([12, 13]);
    expect(seen).toEqual(Array.from({ length: 14 }, (_, i) => i));
  });

  it('keeps the same range id when a byte-split batch response is lost', async () => {
    const requests: AgentPrintRequest[] = [];
    const agent = lossyAgent(2, requests);
    const big = () =>
      new Blob([new Uint8Array(8 * 1024 * 1024)], { type: 'image/png' });
    const pages = [big(), big()];
    await expect(
      printA4PagesWithAgent(
        a4AgentPrinter(),
        pages,
        { usb: null, serial: null, agent, renderer },
        {
          jobId: 'large',
          agentHealth: multiPageHealth,
        },
      ),
    ).rejects.toThrow();
    expect(requests.map((r) => r.jobId)).toEqual(['large-p1', 'large-p2']);
    await printA4PagesWithAgent(
      a4AgentPrinter(),
      pages,
      { usb: null, serial: null, agent, renderer },
      {
        jobId: 'large',
        startPage: 1,
        agentHealth: multiPageHealth,
      },
    );
    expect(requests.map((r) => r.jobId)).toEqual([
      'large-p1',
      'large-p2',
      'large-p2',
    ]);
  });

  it('uses a 120 s default poll timeout for async driver jobs', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      let polls = 0;
      const agent = fakeAgent({
        print: async () => agentJob('queued'),
        job: async () => {
          polls += 1;
          return Date.now() - start >= 35_000
            ? agentJob('done')
            : agentJob('printing');
        },
      });
      const done = printA4PagesWithAgent(
        a4AgentPrinter(),
        [new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })],
        { usb: null, serial: null, agent, renderer },
        { jobId: 'slow-gdi', agentHealth: multiPageHealth },
      );
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
      expect(polls).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
