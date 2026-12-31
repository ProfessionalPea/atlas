const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabaseTraffic } = require('./DatabaseTraffic');
test('diagnostics estimate bounded samples, retain no result contents, and expire old hours', () => {
  let time = 10 * 3600000;
  const meter = createDatabaseTraffic({now:()=>time});
  const row={secret:'not stored'};
  meter.record({rows:Array(10000).fill(row)});
  const stats=meter.snapshot();
  assert.equal(stats.rows,10000);
  assert.equal(stats.estimatedBytes,Buffer.byteLength(JSON.stringify(row))*10000);
  assert.doesNotMatch(JSON.stringify(stats),/secret|not stored/);
  time += 24*3600000;
  assert.equal(meter.snapshot().rows,0);
});
