require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { getDatabasePool } = require('../DatabasePool');

async function main() {
  const pool = getDatabasePool();
  try {
    console.log('Checking and removing retired video triggers, functions, and tables...');
    await pool.query(`
      DROP TRIGGER IF EXISTS trg_atlas_cleanup_competitor_video_data ON competitors;
      DROP FUNCTION IF EXISTS atlas_cleanup_competitor_video_data();
      DROP TABLE IF EXISTS ad_video_links;
      DROP TABLE IF EXISTS video_assets;
    `);
    console.log('Retired video database objects removed cleanly.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
