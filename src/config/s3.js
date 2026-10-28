// Optional AWS S3 snapshot storage. Active only when S3_SNAPSHOT_BUCKET
// is set; otherwise the app uses the bundled snapshot file / MongoDB.
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');

const bucket = process.env.S3_SNAPSHOT_BUCKET;
const key = process.env.S3_SNAPSHOT_KEY || 'snapshot.json';
const client = bucket
  ? new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' })
  : null;

async function getSnapshot() {
  if (!client) return null;
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return JSON.parse(await res.Body.transformToString());
}

async function putSnapshot(items) {
  if (!client) return false;
  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: JSON.stringify(items),
    ContentType: 'application/json',
  }));
  return true;
}

module.exports = { getSnapshot, putSnapshot, s3Enabled: () => Boolean(client) };
