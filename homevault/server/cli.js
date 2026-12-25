import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { hashPassword } from './auth.js';
import { createServer } from './http.js';
import { openVault } from './vault.js';

const HELP = `Homevault

  setup     choose the vault folder and a password
              --vault <folder>  --port 4747  --host 127.0.0.1
  start     run the server in this terminal
  service   install and start it as a systemd user service (Linux)
`;

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const configFile =
  process.env.HOMEVAULT_CONFIG || path.join(configHome, 'homevault', 'config.json');

async function loadConfig() {
  try {
    return JSON.parse(await fs.readFile(configFile, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${configFile}: ${err.message}`);
  }
}

async function ask(question, { hidden = false } = {}) {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  const answer = rl.question(question);
  muted = hidden;
  const value = await answer;
  rl.close();
  if (hidden) process.stdout.write('\n');
  return value;
}

const expand = p => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));

async function setup(options) {
  const old = (await loadConfig()) ?? {};
  const vaultInput =
    options.vault ??
    ((await ask(`Vault folder${old.vault ? ` [${old.vault}]` : ''}: `)) || old.vault);
  if (!vaultInput) throw new Error('A vault folder is needed.');
  const vault = expand(vaultInput);
  const stat = await fs.stat(vault).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`${vault} is not a folder.`);

  const port = Number(options.port ?? old.port ?? 4747);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The port must be between 1 and 65535.');
  }

  let password = process.env.HOMEVAULT_PASSWORD;
  if (!password) {
    password = await ask('Choose a password (at least 8 characters): ', { hidden: true });
    if ((await ask('Again: ', { hidden: true })) !== password) {
      throw new Error('The passwords do not match.');
    }
  }
  if (password.length < 8) throw new Error('Use at least 8 characters.');

  const config = {
    vault,
    port,
    host: options.host ?? old.host ?? '127.0.0.1',
    passwordHash: await hashPassword(password),
    secret: randomBytes(32).toString('hex'),
  };
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  await fs.chmod(configFile, 0o600);
  console.log(`Saved to ${configFile}\nNext: npm run service   (or npm start)`);
}

async function start() {
  const config = await loadConfig();
  if (!config) throw new Error('Not set up yet. Run: npm run setup');
  const vault = await openVault(config.vault);
  const server = createServer({ vault, config });
  server.on('error', err => {
    console.error(`Could not start: ${err.message}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    console.log(`Homevault: ${vault.root} on http://${config.host}:${config.port}`);
  });
  const stop = () => {
    server.close();
    server.closeStreams();
    server.closeIdleConnections();
    // Let a write in progress reach the disk.
    vault.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const quote = s => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

export function unitFile(node, cli, config) {
  return `[Unit]
Description=Homevault notes server

[Service]
Environment=${quote(`HOMEVAULT_CONFIG=${config}`).replaceAll('$$', '$')}
ExecStart=${quote(node)} ${quote(cli)} start
Restart=always
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
}

async function service() {
  if (process.platform !== 'linux') throw new Error('This command is for Linux.');
  if (!(await loadConfig())) throw new Error('Run "npm run setup" first.');
  const dir = path.join(configHome, 'systemd', 'user');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'homevault.service');
  await fs.writeFile(
    file,
    unitFile(process.execPath, fileURLToPath(import.meta.url), path.resolve(configFile)),
  );
  const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });
  run('systemctl', '--user', 'daemon-reload');
  run('systemctl', '--user', 'enable', 'homevault');
  run('systemctl', '--user', 'restart', 'homevault');
  try {
    // Without lingering, user services stop at logout.
    run('loginctl', 'enable-linger', os.userInfo().username);
  } catch {
    console.log('\nTo keep it running while you are logged out, run:');
    console.log(`  sudo loginctl enable-linger ${os.userInfo().username}`);
  }
  console.log('\nRunning. Logs: journalctl --user -u homevault -f');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      vault: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
    },
  });
  const commands = { setup, start, service };
  const command = Object.hasOwn(commands, positionals[0] ?? '') && commands[positionals[0]];
  if (!command) return console.log(HELP);
  await command(values);
}

if (process.argv[1] && (await fs.realpath(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
