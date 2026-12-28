import { parseArgs } from 'node:util';
import { SERVICES, hostOf, updateName } from '../node/names.mjs';
import { readSettings } from './lib/settings.mjs';

/**
 * Tells a name service the present address of this network, so that a name such as my-server.freemyip.com always leads here.
 *
 *   node server/name.mjs --service freemyip --config freemyip.conf [--say]
 *
 * The file has the lines `name = my-server` and `token = …`. The setup for Linux makes it and runs this every five
 * minutes. It only says something when the address has changed or something is wrong, and always with --say. It ends
 * with 1 if the service refuses the name or the token, and with 2 if it can't be reached.
 */

function end(code, message) {
  console.error(message);
  process.exit(code);
}

let options;
let settings;
try {
  // `url` is for the tests.
  options = parseArgs({ options: { service: { type: 'string', default: '' }, config: { type: 'string', default: '' }, say: { type: 'boolean' }, url: { type: 'string' } } }).values;
  if (!Object.hasOwn(SERVICES, options.service)) throw new Error(`--service has to be one of these: ${Object.keys(SERVICES).join(', ')}.`);
  settings = readSettings(options.config, ['name', 'token']);
} catch (error) { end(1, error.message); }

const named = { service: options.service, ...settings };
try {
  const { address, changed } = await updateName(named, options.url);
  if (options.say) console.log(address ?? 'your home');
  else if (changed) console.log(`${hostOf(named)} leads to ${address ?? 'a new address'} now.`);
} catch (error) { end(error.code === 'refused' ? 1 : 2, error.message); }
