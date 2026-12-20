import { runAlmControl } from './lib/alm-control.mjs';
const code = await runAlmControl('resume', process.argv.slice(2));
process.exit(code);
