#!/usr/bin/env node
/**
 * Vendor Offline License CLI for Chanakya AI (`doc-chat-rag`).
 *
 * Commands:
 *   node scripts/license-cli.mjs keygen [--out-dir ../../.secrets]
 *   node scripts/license-cli.mjs machine-id
 *   node scripts/license-cli.mjs issue \
 *     --private-key ../../.secrets/vendor.private.pem \
 *     --customer "Acme Legal LLP" \
 *     --tier enterprise \
 *     --max-users 25 \
 *     --modules chat,rag,docintel,memory,translator \
 *     --deploy-modes local,lan \
 *     --days 365 \
 *     [--machine-id CHK-XXXX-XXXX-XXXX-XXXX] \
 *     [--grace-days 7] \
 *     [--license-id LIC-2026-001] \
 *     [--out ./acme.lic]
 *   node scripts/license-cli.mjs verify \
 *     --public-key ../../.secrets/vendor.public.pem \
 *     --file ./acme.lic
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  generateKeyPair,
  getMachineFingerprint,
  LICENSE_DEPLOY_MODES,
  LICENSE_MODULES,
  LICENSE_TIERS,
  signLicensePayload,
  verifyLicenseDocument,
} from '../src/services/licenseService.js';

function parseArgs(argv) {
  const command = argv[0] || 'help';
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[token.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      flags[token.slice(2)] = 'true';
    }
  }
  return { command, flags };
}

function printHelp() {
  console.log(`Chanakya AI — Offline Ed25519 License Manager

Usage:
  node scripts/license-cli.mjs keygen [--out-dir <dir>]
      Generate a vendor Ed25519 keypair (keep vendor.private.pem strictly secret!).

  node scripts/license-cli.mjs machine-id
      Print this host's deterministic Machine ID for node-locked licenses.

  node scripts/license-cli.mjs issue --private-key <pem> --customer "<name>" [options]
      Sign an offline customer license file (.lic).
      Options:
        --tier <${LICENSE_TIERS.join('|')}>          Default: office
        --max-users <N>                           Default: 10 (0 = unlimited)
        --modules <csv>                           Default: ${LICENSE_MODULES.join(',')}
        --deploy-modes <csv>                      Default: local,lan (starter/pro: local)
        --days <N> | --expires <ISO date>         Default: 365 days
        --grace-days <N>                          Default: 7
        --machine-id <CHK-...>                    Optional node-lock
        --license-id <ID>                         Optional custom license ID
        --notes "<text>"                          Optional customer note
        --out <path>                              Write signed .lic file to disk
        --base64                                  Also print single-line Base64 key

  node scripts/license-cli.mjs verify --public-key <pem> --file <path>
      Verify a signed .lic file offline and print its claims.`);
}

const { command, flags } = parseArgs(process.argv.slice(2));

if (command === 'help' || command === '--help' || command === '-h') {
  printHelp();
  process.exit(0);
}

if (command === 'machine-id') {
  console.log(getMachineFingerprint());
  process.exit(0);
}

if (command === 'keygen') {
  const outDir = path.resolve(flags['out-dir'] || path.resolve(process.cwd(), '.secrets'));
  fs.mkdirSync(outDir, { recursive: true });
  const privPath = path.join(outDir, 'vendor.private.pem');
  const pubPath = path.join(outDir, 'vendor.public.pem');
  if ((fs.existsSync(privPath) || fs.existsSync(pubPath)) && flags.force !== 'true') {
    console.error(`Key files already exist in ${outDir}. Pass --force to overwrite.`);
    process.exit(1);
  }
  const { publicKeyPem, privateKeyPem } = generateKeyPair();
  fs.writeFileSync(privPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(pubPath, publicKeyPem, { encoding: 'utf8', mode: 0o644 });
  console.log(`Generated Ed25519 vendor keypair:`);
  console.log(`  PRIVATE (KEEP SECRET, NEVER SHIP): ${privPath}`);
  console.log(`  PUBLIC  (embed / set LICENSE_PUBLIC_KEY_FILE): ${pubPath}`);
  process.exit(0);
}

if (command === 'issue') {
  const privFile = flags['private-key'];
  const customer = flags.customer;
  if (!privFile || !customer) {
    console.error('Error: --private-key and --customer are required.');
    printHelp();
    process.exit(1);
  }
  const privateKeyPem = fs.readFileSync(path.resolve(privFile), 'utf8');
  const now = new Date();
  let expiresAt;
  if (flags.expires) {
    expiresAt = new Date(flags.expires).toISOString();
  } else {
    const days = Number(flags.days || 365);
    if (!Number.isFinite(days) || days <= 0) {
      console.error('Error: --days must be a positive number.');
      process.exit(1);
    }
    expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  }

  const tier = String(flags.tier || 'office').toLowerCase();
  const modules = flags.modules
    ? flags.modules.split(',').map((s) => s.trim()).filter(Boolean)
    : [...LICENSE_MODULES];
  const deployModes = flags['deploy-modes']
    ? flags['deploy-modes'].split(',').map((s) => s.trim()).filter(Boolean)
    : tier === 'starter' || tier === 'pro'
      ? ['local']
      : [...LICENSE_DEPLOY_MODES];

  const signed = signLicensePayload(
    {
      licenseId: flags['license-id'],
      customer,
      tier,
      maxUsers: flags['max-users'] !== undefined ? Number(flags['max-users']) : 10,
      modules,
      deployModes,
      machineId: flags['machine-id'] || null,
      issuedAt: now.toISOString(),
      expiresAt,
      graceDays: flags['grace-days'] !== undefined ? Number(flags['grace-days']) : 7,
      notes: flags.notes,
    },
    privateKeyPem,
  );

  const json = `${JSON.stringify(signed, null, 2)}\n`;
  if (flags.out) {
    const outPath = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, { encoding: 'utf8', mode: 0o600 });
    console.log(`Signed license written to: ${outPath}`);
    console.log(`License ID: ${signed.payload.licenseId}`);
    console.log(`Customer:   ${signed.payload.customer}`);
    console.log(`Tier:       ${signed.payload.tier} | Seats: ${signed.payload.maxUsers || 'Unlimited'}`);
    console.log(`Modules:    ${signed.payload.modules.join(', ')}`);
    console.log(`Modes:      ${signed.payload.deployModes.join(', ')}`);
    console.log(`Expires:    ${signed.payload.expiresAt}`);
    if (signed.payload.machineId) console.log(`Machine ID: ${signed.payload.machineId}`);
  } else {
    process.stdout.write(json);
  }
  if (flags.base64 === 'true') {
    console.log('\nBase64 License Key (single-line paste for UI):');
    console.log(Buffer.from(json, 'utf8').toString('base64'));
  }
  process.exit(0);
}

if (command === 'verify') {
  const pubFile = flags['public-key'];
  const licFile = flags.file;
  if (!pubFile || !licFile) {
    console.error('Error: --public-key and --file are required.');
    process.exit(1);
  }
  const publicKeyPem = fs.readFileSync(path.resolve(pubFile), 'utf8');
  const raw = fs.readFileSync(path.resolve(licFile), 'utf8');
  const result = verifyLicenseDocument(raw, {
    publicKeyPem,
    machineId: flags['machine-id'] || getMachineFingerprint(),
    deployMode: flags['deploy-mode'] || null,
    requiredModule: flags.module || null,
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.valid ? 0 : 1);
}

console.error(`Unknown command: ${command}`);
printHelp();
process.exit(1);
