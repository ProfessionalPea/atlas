function normalizeAdsId(value) {
  const trimmed = String(value || "").trim();
  return trimmed ? trimmed : null;
}

function normalizeAccountName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function isPlaceholderCompetitorName(name, adsId = null) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return true;
  const cleanAdsId = normalizeAdsId(adsId);
  if (cleanAdsId && trimmed.toLowerCase() === cleanAdsId.toLowerCase()) return true;
  return /^unsaved\s*\(/i.test(trimmed);
}

function pickCanonicalCompetitor(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => {
    const aReal = isPlaceholderCompetitorName(a.name, a.ads_id) ? 0 : 1;
    const bReal = isPlaceholderCompetitorName(b.name, b.ads_id) ? 0 : 1;
    if (bReal !== aReal) return bReal - aReal;

    const aAccounts = Number(a.account_count || 0);
    const bAccounts = Number(b.account_count || 0);
    if (bAccounts !== aAccounts) return bAccounts - aAccounts;

    return Number(b.id) - Number(a.id);
  });
  return sorted[0];
}

async function runInSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const res = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return res;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await client.query(`RELEASE SAVEPOINT ${name}`);
    throw err;
  }
}

async function mergePlayListRow(client, sourceListId, targetListId) {
  await client.query(
    `INSERT INTO play_list_publishers (list_id, publisher_id)
     SELECT $1, publisher_id
     FROM play_list_publishers
     WHERE list_id = $2
     ON CONFLICT DO NOTHING`,
    [targetListId, sourceListId]
  );
  await client.query(`DELETE FROM play_lists WHERE id = $1`, [sourceListId]);
}

async function syncCompetitorNameToPlayLists(client, competitorId, name, adsId) {
  const cleanName = String(name || "").trim();
  if (!cleanName || isPlaceholderCompetitorName(cleanName, adsId)) return 0;
  const cleanAdsId = normalizeAdsId(adsId);

  let renamed = 0;
  try {
    await runInSavepoint(client, "sp_sync_play_lists", async () => {
      const { rows: linkedLists } = await client.query(
        `SELECT id, name, ads_id, competitor_id
         FROM play_lists
         WHERE competitor_id = $1
            OR ($2::text IS NOT NULL AND LOWER(TRIM(ads_id)) = LOWER(TRIM($2)))
         ORDER BY id ASC`,
        [competitorId, cleanAdsId]
      );

      for (const pl of linkedLists) {
        const nameConflictRes = await client.query(
          `SELECT id, competitor_id, ads_id
           FROM play_lists
           WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
             AND id <> $2
           ORDER BY id ASC
           LIMIT 1`,
          [cleanName, pl.id]
        );
        const existingNamedList = nameConflictRes.rows[0] || null;

        if (existingNamedList) {
          await mergePlayListRow(client, pl.id, existingNamedList.id);
          await client.query(
            `UPDATE play_lists
             SET competitor_id = COALESCE(competitor_id, $2),
                 ads_id = COALESCE(ads_id, $3),
                 updated_at = now()
             WHERE id = $1`,
            [existingNamedList.id, competitorId, cleanAdsId]
          );
          renamed += 1;
        } else if (
          isPlaceholderCompetitorName(pl.name, pl.ads_id || cleanAdsId) ||
          pl.name !== cleanName ||
          Number(pl.competitor_id) !== Number(competitorId)
        ) {
          await client.query(
            `UPDATE play_lists
             SET name = $2,
                 competitor_id = $3,
                 ads_id = COALESCE(ads_id, $4),
                 updated_at = now()
             WHERE id = $1`,
            [pl.id, cleanName, competitorId, cleanAdsId]
          );
          renamed += 1;
        }
      }
    });
  } catch (_) {
    // play_lists table may not exist in isolated unit tests or partial schemas
  }
  return renamed;
}

async function mergeCompetitorInto(client, secondaryId, canonicalId, canonicalName, canonicalAdsId) {
  if (!secondaryId || !canonicalId || Number(secondaryId) === Number(canonicalId)) return;

  // 1. Re-home or deduplicate accounts
  const { rows: secondaryAccounts } = await client.query(
    `SELECT id, publisher_name, normalized_name
     FROM accounts
     WHERE competitor_id = $1
     ORDER BY id ASC`,
    [secondaryId]
  );

  for (const acc of secondaryAccounts) {
    const norm = acc.normalized_name || normalizeAccountName(acc.publisher_name);
    const existingRes = await client.query(
      `SELECT id, competitor_id
       FROM accounts
       WHERE normalized_name = $1
         AND id <> $2
       ORDER BY CASE WHEN competitor_id = $3 THEN 0 ELSE 1 END, id ASC
       LIMIT 1`,
      [norm, acc.id, canonicalId]
    );
    const survivor = existingRes.rows[0] || null;

    if (survivor) {
      await client.query(
        `INSERT INTO account_games (account_id, game_id)
         SELECT $1, game_id
         FROM account_games
         WHERE account_id = $2
         ON CONFLICT DO NOTHING`,
        [survivor.id, acc.id]
      );
      await client.query(`DELETE FROM account_games WHERE account_id = $1`, [acc.id]);
      if (Number(survivor.competitor_id) !== Number(canonicalId)) {
        await client.query(`UPDATE accounts SET competitor_id = $2 WHERE id = $1`, [
          survivor.id,
          canonicalId
        ]);
      }
      try {
        await runInSavepoint(client, "sp_del_dup_acc", async () => {
          await client.query(`DELETE FROM accounts WHERE id = $1`, [acc.id]);
        });
      } catch (_) {
        await client.query(`UPDATE accounts SET competitor_id = $2 WHERE id = $1`, [
          acc.id,
          canonicalId
        ]);
      }
    } else {
      await client.query(`UPDATE accounts SET competitor_id = $2 WHERE id = $1`, [
        acc.id,
        canonicalId
      ]);
    }
  }

  // 2. Re-home ad_creatives
  await client.query(`UPDATE ad_creatives SET competitor_id = $1 WHERE competitor_id = $2`, [
    canonicalId,
    secondaryId
  ]);

  // 3. Re-home ad_video_links (optional table)
  try {
    await runInSavepoint(client, "sp_video_links", async () => {
      await client.query(`UPDATE ad_video_links SET competitor_id = $1 WHERE competitor_id = $2`, [
        canonicalId,
        secondaryId
      ]);
    });
  } catch (_) {}

  // 4. Merge competitor_history
  await client.query(
    `INSERT INTO competitor_history (competitor_id, total_ads, scan_date)
     SELECT $1, total_ads, scan_date
     FROM competitor_history
     WHERE competitor_id = $2
     ON CONFLICT (competitor_id, scan_date)
     DO UPDATE SET total_ads = GREATEST(competitor_history.total_ads, EXCLUDED.total_ads)`,
    [canonicalId, secondaryId]
  );
  await client.query(`DELETE FROM competitor_history WHERE competitor_id = $1`, [secondaryId]);

  // 5. Merge competitor_group_members (optional table)
  try {
    await runInSavepoint(client, "sp_comp_groups", async () => {
      await client.query(
        `INSERT INTO competitor_group_members (group_id, competitor_id)
         SELECT group_id, $1
         FROM competitor_group_members
         WHERE competitor_id = $2
         ON CONFLICT (competitor_id) DO NOTHING`,
        [canonicalId, secondaryId]
      );
      await client.query(`DELETE FROM competitor_group_members WHERE competitor_id = $1`, [
        secondaryId
      ]);
    });
  } catch (_) {}

  // 6. Merge play_lists (optional table)
  try {
    await runInSavepoint(client, "sp_play_lists", async () => {
      const { rows: canonicalLists } = await client.query(
        `SELECT id, name, ads_id FROM play_lists WHERE competitor_id = $1 ORDER BY id ASC`,
        [canonicalId]
      );
      const { rows: secondaryLists } = await client.query(
        `SELECT id, name, ads_id FROM play_lists WHERE competitor_id = $1 ORDER BY id ASC`,
        [secondaryId]
      );

      let targetList = canonicalLists[0] || null;
      const cleanCanonicalName = String(canonicalName || "").trim();
      const cleanAdsId = normalizeAdsId(canonicalAdsId);

      if (targetList) {
        for (const secList of secondaryLists) {
          await mergePlayListRow(client, secList.id, targetList.id);
        }
        if (
          isPlaceholderCompetitorName(targetList.name, targetList.ads_id || cleanAdsId) &&
          cleanCanonicalName &&
          !isPlaceholderCompetitorName(cleanCanonicalName, cleanAdsId)
        ) {
          const conflictRes = await client.query(
            `SELECT id FROM play_lists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND id <> $2 LIMIT 1`,
            [cleanCanonicalName, targetList.id]
          );
          if (conflictRes.rows.length === 0) {
            await client.query(
              `UPDATE play_lists
               SET name = $2,
                   ads_id = COALESCE(ads_id, $3),
                   updated_at = now()
               WHERE id = $1`,
              [targetList.id, cleanCanonicalName, cleanAdsId]
            );
          }
        }
      } else if (secondaryLists.length > 0) {
        const firstSec = secondaryLists[0];
        const desiredName =
          cleanCanonicalName && !isPlaceholderCompetitorName(cleanCanonicalName, cleanAdsId)
            ? cleanCanonicalName
            : firstSec.name;

        const existingByNameRes = await client.query(
          `SELECT id FROM play_lists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND id <> $2 LIMIT 1`,
          [desiredName, firstSec.id]
        );
        const existingByName = existingByNameRes.rows[0] || null;

        if (existingByName) {
          for (const secList of secondaryLists) {
            await mergePlayListRow(client, secList.id, existingByName.id);
          }
          await client.query(
            `UPDATE play_lists
             SET competitor_id = COALESCE(competitor_id, $2),
                 ads_id = COALESCE(ads_id, $3),
                 updated_at = now()
             WHERE id = $1`,
            [existingByName.id, canonicalId, cleanAdsId]
          );
        } else {
          await client.query(
            `UPDATE play_lists
             SET competitor_id = $2,
                 name = $3,
                 ads_id = COALESCE(ads_id, $4),
                 updated_at = now()
             WHERE id = $1`,
            [firstSec.id, canonicalId, desiredName, cleanAdsId]
          );
          for (let i = 1; i < secondaryLists.length; i++) {
            await mergePlayListRow(client, secondaryLists[i].id, firstSec.id);
          }
        }
      }
    });
  } catch (_) {}

  // 7. Re-home amazon_lists (optional table)
  try {
    await runInSavepoint(client, "sp_amazon_lists", async () => {
      await client.query(`UPDATE amazon_lists SET competitor_id = $1 WHERE competitor_id = $2`, [
        canonicalId,
        secondaryId
      ]);
    });
  } catch (_) {}

  // 8. Delete the secondary competitor row
  await client.query(`DELETE FROM competitors WHERE id = $1`, [secondaryId]);
}

async function reconcileCompetitorsByAdsId(pool) {
  const summary = {
    mergedCompetitors: 0,
    renamedPlayLists: 0,
    renamedCompetitors: 0,
    mergedAccounts: 0
  };

  // 1. Merge duplicate competitors sharing the same ads_id (case-insensitive)
  const { rows: dupGroups } = await pool.query(`
    SELECT LOWER(TRIM(ads_id)) AS norm_ads_id
    FROM competitors
    WHERE ads_id IS NOT NULL AND TRIM(ads_id) <> ''
    GROUP BY LOWER(TRIM(ads_id))
    HAVING COUNT(*) > 1
  `);

  for (const grp of dupGroups) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT c.id, c.name, c.ads_id, c.country,
                (SELECT COUNT(*)::int FROM accounts a WHERE a.competitor_id = c.id) AS account_count
         FROM competitors c
         WHERE LOWER(TRIM(c.ads_id)) = $1
         ORDER BY c.id ASC`,
        [grp.norm_ads_id]
      );
      if (rows.length > 1) {
        const canonical = pickCanonicalCompetitor(rows);
        for (const row of rows) {
          if (Number(row.id) === Number(canonical.id)) continue;
          await mergeCompetitorInto(
            client,
            row.id,
            canonical.id,
            canonical.name,
            canonical.ads_id
          );
          summary.mergedCompetitors += 1;
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
      console.warn(`[Reconcile] Failed merging ads_id "${grp.norm_ads_id}":`, err.message);
    } finally {
      client.release();
    }
  }

  // 2. Bidirectional placeholder sync between competitors and play_lists
  try {
    const { rows: regRows } = await pool.query(
      `SELECT to_regclass('public.play_lists') AS reg`
    );
    if (regRows[0]?.reg) {
      // 2a. Real competitor name -> placeholder play_lists row
      const { rows: compsWithNamedRows } = await pool.query(`
        SELECT DISTINCT c.id, c.name, c.ads_id
        FROM competitors c
        JOIN play_lists pl
          ON pl.competitor_id = c.id
          OR (c.ads_id IS NOT NULL AND pl.ads_id IS NOT NULL AND LOWER(TRIM(pl.ads_id)) = LOWER(TRIM(c.ads_id)))
        WHERE (pl.name ILIKE 'Unsaved (%' OR (pl.ads_id IS NOT NULL AND LOWER(TRIM(pl.name)) = LOWER(TRIM(pl.ads_id))))
      `);

      for (const comp of compsWithNamedRows) {
        if (isPlaceholderCompetitorName(comp.name, comp.ads_id)) continue;
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          summary.renamedPlayLists += await syncCompetitorNameToPlayLists(
            client,
            comp.id,
            comp.name,
            comp.ads_id
          );
          await client.query("COMMIT");
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
        } finally {
          client.release();
        }
      }

      // 2b. Real play_lists name -> placeholder competitor row
      const { rows: listsForPlaceholderComps } = await pool.query(`
        SELECT pl.id AS list_id, pl.name AS list_name, pl.ads_id AS list_ads_id,
               c.id AS competitor_id, c.name AS comp_name, c.ads_id AS comp_ads_id
        FROM play_lists pl
        JOIN competitors c
          ON c.id = pl.competitor_id
          OR (pl.ads_id IS NOT NULL AND c.ads_id IS NOT NULL AND LOWER(TRIM(c.ads_id)) = LOWER(TRIM(pl.ads_id)))
        WHERE (c.name ILIKE 'Unsaved (%' OR (c.ads_id IS NOT NULL AND LOWER(TRIM(c.name)) = LOWER(TRIM(c.ads_id))))
      `);

      for (const row of listsForPlaceholderComps) {
        if (isPlaceholderCompetitorName(row.list_name, row.list_ads_id || row.comp_ads_id)) {
          continue;
        }
        await pool.query(`UPDATE competitors SET name = $2 WHERE id = $1`, [
          row.competitor_id,
          String(row.list_name).trim()
        ]);
        await pool.query(
          `UPDATE play_lists SET competitor_id = COALESCE(competitor_id, $2) WHERE id = $1`,
          [row.list_id, row.competitor_id]
        );
        summary.renamedCompetitors += 1;
      }
    }
  } catch (err) {
    console.warn("[Reconcile] Play list sync skipped:", err.message);
  }

  // 3. Deduplicate duplicate accounts rows under the same competitor_id & normalized_name
  try {
    const { rows: dupAccountGroups } = await pool.query(`
      SELECT COALESCE(competitor_id, -1) AS comp_key, normalized_name
      FROM accounts
      WHERE normalized_name IS NOT NULL AND TRIM(normalized_name) <> ''
      GROUP BY COALESCE(competitor_id, -1), normalized_name
      HAVING COUNT(*) > 1
    `);

    for (const grp of dupAccountGroups) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: accRows } = await client.query(
          `SELECT id FROM accounts
           WHERE COALESCE(competitor_id, -1) = $1 AND normalized_name = $2
           ORDER BY id ASC`,
          [grp.comp_key, grp.normalized_name]
        );
        if (accRows.length > 1) {
          const keepId = accRows[0].id;
          for (let i = 1; i < accRows.length; i++) {
            const dropId = accRows[i].id;
            await client.query(
              `INSERT INTO account_games (account_id, game_id)
               SELECT $1, game_id FROM account_games WHERE account_id = $2
               ON CONFLICT DO NOTHING`,
              [keepId, dropId]
            );
            await client.query(`DELETE FROM account_games WHERE account_id = $1`, [dropId]);
            try {
              await runInSavepoint(client, "sp_drop_dup_acc", async () => {
                await client.query(`DELETE FROM accounts WHERE id = $1`, [dropId]);
              });
              summary.mergedAccounts += 1;
            } catch (_) {}
          }
        }
        await client.query("COMMIT");
      } catch (_) {
        try {
          await client.query("ROLLBACK");
        } catch (_) {}
      } finally {
        client.release();
      }
    }
  } catch (_) {}

  return summary;
}

module.exports = {
  normalizeAdsId,
  normalizeAccountName,
  isPlaceholderCompetitorName,
  pickCanonicalCompetitor,
  mergeCompetitorInto,
  syncCompetitorNameToPlayLists,
  reconcileCompetitorsByAdsId
};
