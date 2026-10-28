// Writes data/snapshot.json from MongoDB so cold starts load a local
// file instead of fetching every row. Run at deploy time (Vercel
// buildCommand); the app still refreshes from MongoDB in background.
try { process.loadEnvFile(); } catch { /* env set by host */ }
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Item = require('../src/models/Item');
const { putSnapshot } = require('../src/config/s3');

async function run() {
  if (!process.env.MONGO_URI) {
    console.log('No MONGO_URI, skipping snapshot');
    return;
  }
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  const items = await Item.find({}).select('itemId value searchCount').lean();
  const out = path.join(__dirname, '..', 'data', 'snapshot.json');
  fs.writeFileSync(out, JSON.stringify(items));
  console.log(`Snapshot: ${items.length} items -> ${out}`);
  if (await putSnapshot(items)) console.log('Snapshot uploaded to S3');
  await mongoose.disconnect();
}

run().catch((error) => {
  console.error('Snapshot failed (continuing without it):', error.message);
});
