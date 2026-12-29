const { isConnectivityError } = require('./DatabasePool');

// The existing scan row is a durable checkpoint. The lock, result rows,
// restoration and complete marker commit together. An unknown COMMIT outcome
// is checked on a new client before deciding whether the write needs replay.
async function persistCountryScan(pool, scanId, write, { sleep = ms => new Promise(r => setTimeout(r, ms)), attempts = 3 } = {}) {
  for (let n = 0; n < attempts; n++) {
    const client = await pool.connect();
    let failure;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT status FROM package_country_scans WHERE id = $1 FOR UPDATE', [scanId]);
      if (!rows.length) throw new Error('Country scan checkpoint no longer exists.');
      if (rows[0].status !== 'complete') await write(client);
      await client.query('COMMIT');
      return;
    } catch (error) {
      failure = error;
      // A dead socket cannot safely roll back; discarding it ends the transaction.
      if (!isConnectivityError(error)) { try { await client.query('ROLLBACK'); } catch {} }
      if (!isConnectivityError(error) || n + 1 >= attempts) throw error;
    } finally {
      client.release(failure);
    }
    await sleep(1000 * (n + 1));
  }
}
module.exports = { persistCountryScan };
