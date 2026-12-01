// Example: read and write the league state stored in MongoDB.
//
//   node scripts/db-example.js                                   # show teams + match details
//   node scripts/db-example.js set-match 1-6 "Caster нэр" https://youtu.be/VIDEO_ID
//   node scripts/db-example.js clear-match 1-6
//
// Match ids are the two team numbers, smaller first ("1-6", "2-5", ...).
// The server keeps state in memory and overwrites the document on its next save, so stop
// the server (or restart it afterwards) when writing from here.
const path = require('path');
const { MongoClient } = require('mongodb');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch {}
const { MONGODB_URI, MONGODB_DB = 'dotaleague' } = process.env;
if (!MONGODB_URI) {
  console.error('MONGODB_URI is not set (see .env.example)');
  process.exit(1);
}

function youtubeId(link) {
  const id = String(link || '').match(/(?:[?&]v=|youtu\.be\/|\/live\/|\/embed\/)([\w-]{11})/)?.[1];
  if (!id) throw new Error(`Not a YouTube video/live link: ${link}`);
  return id;
}

async function main() {
  const [command, matchId, caster, youtubeUrl] = process.argv.slice(2);
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  try {
    const states = client.db(MONGODB_DB).collection('state');

    if (command === 'set-match') {
      if (!/^\d-\d$/.test(matchId || '')) throw new Error('Match id like 1-6 is required');
      const details = { caster: String(caster || '').trim().slice(0, 80) };
      if (youtubeUrl) details.videoId = youtubeId(youtubeUrl);
      // Dot paths update just this match and keep startedAt and every other field.
      const update = Object.fromEntries(
        Object.entries(details).map(([key, value]) => [`state.matchDetails.${matchId}.${key}`, value]),
      );
      const result = await states.updateOne({ _id: 'main' }, { $set: { ...update, updatedAt: new Date() } });
      if (!result.matchedCount) throw new Error('No state document yet: start the server once first');
      console.log(`Updated ${matchId}:`, details);
    } else if (command === 'clear-match') {
      await states.updateOne({ _id: 'main' }, {
        $unset: { [`state.matchDetails.${matchId}`]: '' },
        $set: { updatedAt: new Date() },
      });
      console.log(`Cleared ${matchId}`);
    } else if (command) {
      throw new Error(`Unknown command: ${command}`);
    }

    const doc = await states.findOne({ _id: 'main' });
    if (!doc) return console.log('No state document yet: start the server once first.');
    const { state, updatedAt } = doc;
    const name = (id) => state.players.find((player) => player.id === id)?.name ?? id;
    console.log(`phase: ${state.phase} · updated: ${updatedAt?.toISOString?.() ?? '-'}`);
    for (const team of state.teams) {
      console.log(`Баг ${team.no}: ${team.players.map(name).join(', ')}`);
    }
    console.log('matchDetails:', JSON.stringify(state.matchDetails ?? {}, null, 2));
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
