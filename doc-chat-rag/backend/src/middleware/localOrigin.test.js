import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedHost,
  isAllowedOrigin,
  isPrivateLanHostname,
} from './localOrigin.js';
import { localServiceUrl } from '../lib/localServiceUrl.js';

test('isPrivateLanHostname distinguishes RFC1918/intranet hosts from public internet hosts', () => {
  // Allowed private / loopback / intranet hosts
  assert.equal(isPrivateLanHostname('127.0.0.1'), true);
  assert.equal(isPrivateLanHostname('localhost'), true);
  assert.equal(isPrivateLanHostname('[::1]'), true);
  assert.equal(isPrivateLanHostname('192.168.1.50'), true);
  assert.equal(isPrivateLanHostname('10.24.0.8'), true);
  assert.equal(isPrivateLanHostname('172.16.4.2'), true);
  assert.equal(isPrivateLanHostname('172.31.255.1'), true);
  assert.equal(isPrivateLanHostname('100.64.10.2'), true);
  assert.equal(isPrivateLanHostname('[fd12:3456:789a::1]'), true);
  assert.equal(isPrivateLanHostname('ai.company.local'), true);
  assert.equal(isPrivateLanHostname('office-ai.lan'), true);
  assert.equal(isPrivateLanHostname('chanakya-srv'), true);

  // Blocked public IPs & public internet domains
  assert.equal(isPrivateLanHostname('8.8.8.8'), false);
  assert.equal(isPrivateLanHostname('172.32.0.1'), false);
  assert.equal(isPrivateLanHostname('192.169.1.1'), false);
  assert.equal(isPrivateLanHostname('evil.com'), false);
  assert.equal(isPrivateLanHostname('attacker.example.org'), false);
});

test('local deployMode strictly rejects non-loopback hosts and origins', () => {
  const localCfg = {
    deployMode: 'local',
    frontendOrigin: 'http://localhost:5173',
    localPort: 3001,
    allowPrivateLanHosts: false,
  };
  assert.equal(isAllowedHost('127.0.0.1:3001', localCfg), true);
  assert.equal(isAllowedHost('localhost:3001', localCfg), true);
  assert.equal(isAllowedHost('192.168.1.50:3001', localCfg), false);
  assert.equal(isAllowedHost('evil.com', localCfg), false);

  assert.equal(isAllowedOrigin('http://localhost:5173', localCfg), true);
  assert.equal(isAllowedOrigin('http://192.168.1.50:3001', localCfg), false);
  assert.equal(isAllowedOrigin('https://evil.com', localCfg), false);
});

test('lan deployMode permits private LAN and allowlisted origins while blocking public hosts', () => {
  const lanCfg = {
    deployMode: 'lan',
    frontendOrigin: 'http://localhost:5173',
    localPort: 3001,
    allowedHosts: ['ai.acme.in'],
    allowedOrigins: ['https://ai.acme.in'],
    allowPrivateLanHosts: true,
  };

  // Host header checks
  assert.equal(isAllowedHost('192.168.1.50:3001', lanCfg), true);
  assert.equal(isAllowedHost('ai.office.local', lanCfg), true);
  assert.equal(isAllowedHost('ai.acme.in', lanCfg), true);
  assert.equal(isAllowedHost('evil.com', lanCfg), false);
  assert.equal(isAllowedHost('8.8.8.8:3001', lanCfg), false);
  assert.equal(isAllowedHost('user:pass@192.168.1.50:3001', lanCfg), false);

  // Origin header checks
  assert.equal(
    isAllowedOrigin('http://192.168.1.50:3001', { ...lanCfg, requestHost: '192.168.1.50:3001' }),
    true,
  );
  assert.equal(
    isAllowedOrigin('https://ai.office.local', { ...lanCfg, requestHost: 'ai.office.local' }),
    true,
  );
  assert.equal(
    isAllowedOrigin('https://ai.acme.in', { ...lanCfg, requestHost: 'ai.acme.in' }),
    true,
  );
  assert.equal(
    isAllowedOrigin('https://evil.com', { ...lanCfg, requestHost: '192.168.1.50:3001' }),
    false,
  );
});

test('localServiceUrl enforces loopback by default and private LAN only when explicitly enabled', () => {
  assert.equal(localServiceUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.throws(() => localServiceUrl('http://192.168.1.20:11434'), /localhost origin/i);

  assert.equal(
    localServiceUrl('http://192.168.1.20:11434', 'OLLAMA_URL', { allowPrivateLan: true }),
    'http://192.168.1.20:11434',
  );
  assert.throws(
    () => localServiceUrl('https://api.openai.com', 'OLLAMA_URL', { allowPrivateLan: true }),
    /private LAN origin/i,
  );
  assert.throws(
    () =>
      localServiceUrl('http://user:pass@192.168.1.20:11434', 'OLLAMA_URL', {
        allowPrivateLan: true,
      }),
    /without credentials/i,
  );
});
