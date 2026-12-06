#!/usr/bin/env node
/**
 * Repeatable telemetry stress runner (local/dev only).
 * Usage:
 *   node apps/api/scripts/stress-telemetry.mjs --base http://localhost:4000 --junction j-1 --count 100 --mode mixed
 */
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}

const base = arg('base', 'http://localhost:4000');
const junctionId = arg('junction', 'junction-stress');
const count = Number(arg('count', '100'));
const mode = arg('mode', 'arrivals'); // arrivals | mixed

const directions = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const types = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

function event(i, eventType) {
  const vehicleType = types[i % types.length];
  return {
    event_id: `stress-${Date.now()}-${i}-${eventType}`,
    junction_id: junctionId,
    vehicle_id: `veh-${i}`,
    vehicle_type: vehicleType,
    direction: directions[i % directions.length],
    sequence_no: eventType === 'VEHICLE_CLEARED' ? 2 : 1,
    event_type: eventType,
    timestamp: new Date(Date.now() + i).toISOString(),
  };
}

async function post(path, body) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}

async function main() {
  console.log(`Stress test: base=${base} junction=${junctionId} count=${count} mode=${mode}`);
  // ensure junction exists
  const created = await post('/api/junctions', { id: junctionId, name: `Stress ${junctionId}` });
  console.log(`Create junction: status=${created.status} ${created.ok ? 'ok' : '(may already exist)'}`);

  const started = Date.now();
  const arrivals = await Promise.all(Array.from({ length: count }, (_, i) => post('/api/telemetry/events', event(i, 'VEHICLE_ARRIVED'))));
  const arrivalOk = arrivals.filter((r) => r.ok).length;
  const arrivalFail = arrivals.length - arrivalOk;

  let clearOk = 0;
  let clearFail = 0;
  if (mode === 'mixed') {
    const clears = await Promise.all(Array.from({ length: count }, (_, i) => post('/api/telemetry/events', event(i, 'VEHICLE_CLEARED'))));
    clearOk = clears.filter((r) => r.ok).length;
    clearFail = clears.length - clearOk;
  }

  const durationMs = Date.now() - started;
  const queues = await fetch(`${base}/api/junctions/${encodeURIComponent(junctionId)}/queues`).then((r) => r.json()).catch((e) => ({ error: String(e) }));

  console.log(JSON.stringify({
    durationMs,
    arrivals: { total: arrivals.length, ok: arrivalOk, fail: arrivalFail },
    clears: mode === 'mixed' ? { total: count, ok: clearOk, fail: clearFail } : undefined,
    finalQueue: queues?.data ?? queues,
    note: 'Failures may include expected validation/conflict responses depending on scenario.',
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
