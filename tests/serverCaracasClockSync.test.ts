import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCaracasTime12hFromUtcMs,
  formatCaracasTime24hFromUtcMs,
  formatCaracasYmdFromUtcMs,
  getOfficialCaracasTodayYmd,
  getServerClockDriftInfo,
  resetServerClockForTests,
  setServerClockOffsetForTests,
  subscribeServerClock,
  syncOfficialServerClock,
} from '../src/utils/serverCaracasClock';
import { getCaracasTodayYmd } from '../src/types/attendanceEvidences';
import { getCaracasTodayYmd as getCaracasWeekTodayYmd } from '../src/utils/caracasWeekCycle';
import { getCaracasIsoDate } from '../src/utils/bimonetaryPriceMath';
import { getCaracasClockAndPunctuality } from '../src/services/promotoraCampoService';

test('formatCaracasYmdFromUtcMs mantiene 2026-12-16 entre 8:00 PM y 11:59 PM hora Venezuela (00:00-03:59 UTC)', () => {
  // 2026-12-16 20:20:00 VET = 2026-12-17T00:20:00Z (escenario exacto de captura Camila)
  const eightTwentyPmVe = Date.UTC(2026, 11, 17, 0, 20, 0);
  assert.equal(formatCaracasYmdFromUtcMs(eightTwentyPmVe), '2026-12-16');
  assert.equal(formatCaracasTime24hFromUtcMs(eightTwentyPmVe), '20:20');
  assert.equal(formatCaracasTime12hFromUtcMs(eightTwentyPmVe), '08:20 p. m.');

  // 2026-12-16 23:59:59 VET = 2026-12-17T03:59:59Z
  const justBeforeMidnightVe = Date.UTC(2026, 11, 17, 3, 59, 59);
  assert.equal(formatCaracasYmdFromUtcMs(justBeforeMidnightVe), '2026-12-16');

  // 2026-12-17 00:00:00 VET = 2026-12-17T04:00:00Z
  const exactMidnightVe = Date.UTC(2026, 11, 17, 4, 0, 0);
  assert.equal(formatCaracasYmdFromUtcMs(exactMidnightVe), '2026-12-17');
});

test('Sincronización de reloj corrige teléfono iOS adelantado +12h / día siguiente (2026-12-17 -> 2026-12-16)', () => {
  resetServerClockForTests();
  try {
    // Simular dispositivo adelantado +24 horas (offset del servidor = -24h)
    const realTodayYmd = formatCaracasYmdFromUtcMs(Date.now());
    const realMinus24hYmd = formatCaracasYmdFromUtcMs(Date.now() - 24 * 60 * 60 * 1000);

    let notifiedCount = 0;
    const unsub = subscribeServerClock(() => {
      notifiedCount += 1;
    });

    setServerClockOffsetForTests(-24 * 60 * 60 * 1000, true);
    unsub();

    assert.equal(notifiedCount, 1);
    assert.equal(getOfficialCaracasTodayYmd(), realMinus24hYmd);
    assert.equal(getCaracasTodayYmd(), realMinus24hYmd);
    assert.equal(getCaracasWeekTodayYmd(), realMinus24hYmd);
    assert.equal(getCaracasIsoDate(), realMinus24hYmd);
    assert.notEqual(getCaracasTodayYmd(), realTodayYmd);

    const drift = getServerClockDriftInfo();
    assert.equal(drift.synced, true);
    assert.equal(drift.hasSignificantDrift, true);
    assert.equal(drift.driftMinutes, -1440);

    // Un argumento explícito `Date` sigue siendo 100% determinístico (ignora offset)
    const explicitInstant = new Date('2026-12-17T00:20:00.000Z');
    assert.equal(getCaracasTodayYmd(explicitInstant), '2026-12-16');
    const explicitClock = getCaracasClockAndPunctuality(explicitInstant);
    assert.equal(explicitClock.formattedDate, '16/12/2026');
    assert.equal(explicitClock.formattedTime, '08:20 p. m.');
    assert.equal(explicitClock.status, 'retardo');
  } finally {
    resetServerClockForTests();
  }
});

test('syncOfficialServerClock calibra offset desde /api/server-time en entorno navegador simulado', async () => {
  resetServerClockForTests();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = globalThis.fetch;

  try {
    const storageMap = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
    };

    // Servidor reporta que en realidad son 12 horas MENOS que el reloj del iPhone
    const simulatedDriftMs = -12 * 60 * 60 * 1000;
    const expectedServerMs = Date.now() + simulatedDriftMs;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.startsWith('/api/server-time'), `URL inesperada: ${url}`);
      return new Response(
        JSON.stringify({
          serverEpochMs: expectedServerMs,
          serverIso: new Date(expectedServerMs).toISOString(),
          caracasDateYmd: formatCaracasYmdFromUtcMs(expectedServerMs),
          timeZone: 'America/Caracas',
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Server-Time-Ms': String(expectedServerMs),
          },
        }
      );
    }) as typeof fetch;

    const info = await syncOfficialServerClock({ force: true });
    assert.equal(info.synced, true);
    assert.equal(info.hasSignificantDrift, true);
    assert.ok(
      Math.abs(info.offsetMs - simulatedDriftMs) < 5_000,
      `Offset esperado ~${simulatedDriftMs}, obtenido ${info.offsetMs}`
    );
    assert.equal(getCaracasTodayYmd(), formatCaracasYmdFromUtcMs(expectedServerMs));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    resetServerClockForTests();
  }
});
