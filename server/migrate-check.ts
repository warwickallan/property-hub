// CLI used by the portable updater:  node --import tsx ./server/migrate-check.ts <data folder>
// Prints one line "MIGRATE_CHECK {json}" and exits 0 when the upgrade rehearsal passed.
import { rehearseUpgrade } from './upgrade-check.js';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: migrate-check.ts <data folder containing propertyhub.db>');
  process.exit(2);
}
const result = rehearseUpgrade(dir);
console.log('MIGRATE_CHECK ' + JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
