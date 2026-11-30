export const RISK = Object.freeze({
  READ: 'READ',
  SAFE_WRITE: 'SAFE_WRITE',
  DANGEROUS: 'DANGEROUS',
  CRITICAL: 'CRITICAL',
});
export const PERMISSION_LEVEL = Object.freeze({
  READ: 'READ',
  SAFE: 'SAFE',
  WRITE: 'WRITE',
  MODIFY: 'MODIFY',
  DANGEROUS: 'DANGEROUS',
  CRITICAL: 'CRITICAL',
});
export const TRANSPORT = Object.freeze({
  MCP: 'MCP',
  TOOL_ENGINE: 'TOOL_ENGINE',
  BLOCKED: 'BLOCKED',
});
const freeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

function inferPermissionLevel(name, risk) {
  if (risk === RISK.READ) return PERMISSION_LEVEL.READ;
  if (risk === RISK.CRITICAL) return PERMISSION_LEVEL.CRITICAL;
  if (risk === RISK.DANGEROUS) return PERMISSION_LEVEL.DANGEROUS;
  if (name.startsWith('systemSettings.') || name.endsWith('.setAppPermission')) {
    return PERMISSION_LEVEL.MODIFY;
  }
  if (name.startsWith('file.') || name.startsWith('document.')) {
    return PERMISSION_LEVEL.WRITE;
  }
  return PERMISSION_LEVEL.SAFE;
}

/** Centralized Dynamic Tool Registry with startup validation and duplicate prevention. */
export class ToolRegistry {
  #definitions = new Map();
  #disabled = new Set();

  constructor(definitions = []) {
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  register(definition) {
    if (
      !definition ||
      !/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$/.test(definition.name) ||
      !Object.values(RISK).includes(definition.risk) ||
      !Object.values(TRANSPORT).includes(definition.transport) ||
      !definition.parameterSchema ||
      !Array.isArray(definition.allowedScopes) ||
      !Number.isInteger(definition.timeout) ||
      definition.timeout < 1 ||
      typeof definition.description !== 'string' ||
      typeof definition.verificationRequired !== 'boolean'
    ) {
      throw new Error('Invalid tool definition');
    }
    if (this.#definitions.has(definition.name)) {
      const err = new Error('Duplicate tool name');
      err.code = 'DUPLICATE_TOOL';
      throw err;
    }
    const permissionLevel =
      definition.permissionLevel && Object.values(PERMISSION_LEVEL).includes(definition.permissionLevel)
        ? definition.permissionLevel
        : inferPermissionLevel(definition.name, definition.risk);
    const requiresApproval =
      definition.requiresApproval !== undefined
        ? Boolean(definition.requiresApproval)
        : definition.risk === RISK.DANGEROUS;
    const isDestructive = [RISK.DANGEROUS, RISK.CRITICAL].includes(definition.risk);

    const normalized = freeze(
      structuredClone({
        ...definition,
        permissionLevel,
        inputSchema: definition.inputSchema || definition.parameterSchema,
        outputSchema: definition.outputSchema || {},
        requiresApproval,
        confirmationRequired: requiresApproval,
        executionCategory:
          definition.executionCategory || definition.name.split('.').slice(0, -1).join('.'),
        enabled: definition.enabled !== undefined ? Boolean(definition.enabled) : true,
        retryPolicy: definition.retryPolicy || {
          maxRetries: isDestructive ? 0 : 1,
          backoffMs: 100,
          allowDestructiveRetry: false,
        },
      }),
    );
    if (!normalized.enabled) {
      this.#disabled.add(definition.name);
    }
    this.#definitions.set(definition.name, normalized);
    return normalized;
  }

  unregister(name) {
    this.#disabled.delete(name);
    return this.#definitions.delete(name);
  }

  enable(name) {
    if (!this.#definitions.has(name)) return false;
    this.#disabled.delete(name);
    return true;
  }

  disable(name) {
    if (!this.#definitions.has(name)) return false;
    this.#disabled.add(name);
    return true;
  }

  isEnabled(name) {
    return this.#definitions.has(name) && !this.#disabled.has(name);
  }

  get(name) {
    return this.#definitions.get(name);
  }

  has(name) {
    return this.#definitions.has(name);
  }

  list({ enabledOnly = false } = {}) {
    const all = [...this.#definitions.values()];
    return enabledOnly ? all.filter((d) => !this.#disabled.has(d.name)) : all;
  }

  getMetadata(name) {
    const def = this.#definitions.get(name);
    if (!def) return null;
    return {
      ...def,
      enabled: !this.#disabled.has(name),
    };
  }

  discover({ category, permissionLevel, risk, query, enabledOnly = true } = {}) {
    const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
    return this.list({ enabledOnly }).filter((d) => {
      if (category && d.executionCategory !== category) return false;
      if (permissionLevel && d.permissionLevel !== permissionLevel) return false;
      if (risk && d.risk !== risk) return false;
      if (q && !`${d.name} ${d.description}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  validateStartup() {
    for (const [name, def] of this.#definitions.entries()) {
      if (!def || def.name !== name || !def.parameterSchema) {
        throw new Error(`Registry startup validation failed for ${name}`);
      }
    }
    return { valid: true, count: this.#definitions.size };
  }
}

// Explicit classification: new service methods never inherit permission.
const groups = {
  READ: [
    'inspector.inspect',
    'inspector.resolveControl',
    'browser.readText',
    'browser.getPageTitle',
    'browser.getCurrentUrl',
    'browser.getVisibleElements',
    'browser.waitForElement',
    'browser.waitForNavigation',
    'uiAutomation.findWindow',
    'uiAutomation.waitForWindow',
    'uiAutomation.isWindowOpen',
    'uiAutomation.listControls',
    'uiAutomation.findControl',
    'uiAutomation.waitForControl',
    'uiAutomation.readText',
    'hardware.systemInfo',
    'hardware.cpuUsage',
    'hardware.memoryUsage',
    'hardware.diskInfo',
    'hardware.gpuInfo',
    'hardware.batteryInfo',
    'hardware.networkAdapters',
    'network.ping',
    'network.traceroute',
    'network.dnsLookup',
    'network.portScan',
    'network.netstat',
    'network.ipConfig',
    'network.speedTest',
    'process.list',
    'process.getProcess',
    'services.list',
    'services.getStatus',
    'file.readFile',
    'file.listDir',
    'file.fileInfo',
    'file.searchFiles',
    'app.searchInstalledApps',
    'app.listApps',
    'app.describeApp',
    'app.resolveTarget',
    'app.getCapabilities',
    'app.isAppOpen',
    'app.resolveApp',
    'app.isInstalled',
    'app.getAppInfo',
    'registry.getValue',
    'registry.listKeys',
    'registry.keyExists',
    'powershell.getVersion',
    'windowsRepair.inspectSpooler',
    'windowsRepair.verifySpooler',
  ],
  SAFE_WRITE: [
    'inspector.navigate',
    'browser.openBrowser',
    'browser.attachBrowser',
    'browser.newTab',
    'browser.closeTab',
    'browser.switchTab',
    'browser.navigate',
    'browser.search',
    'browser.click',
    'browser.type',
    'browser.scroll',
    'browser.back',
    'browser.forward',
    'browser.downloads',
    'uiAutomation.focusWindow',
    'uiAutomation.navigateControl',
    'uiAutomation.calculate',
    'uiAutomation.typeInNotepad',
    'file.createDirectory',
    'file.createTextFile',
    'app.open',
    'app.openApp',
    'app.openWithTarget',
    'app.openIntent',
    'app.focusApp',
    'app.refreshAppRegistry',
  ],
  DANGEROUS: [
    'browser.submit',
    'app.closeApp',
    'app.setAppPermission',
    'file.writeFile',
    'file.deleteFile',
    'file.copyFile',
    'file.moveFile',
    'file.open',
    'process.kill',
    'process.startProcess',
    'services.start',
    'services.stop',
    'services.restart',
    'registry.setValue',
    'registry.deleteValue',
    'windowsRepair.startSpooler',
  ],
  CRITICAL: ['powershell.execute', 'powershell.executeScript', 'cmd.execute', 'cmd.executeBatch'],
};
groups.READ.push(
  'desktop.observe',
  'desktop.verify',
  'winget.search',
  'webInstall.find',
  'systemSettings.list',
  'systemSettings.get',
);
groups.READ.push('desktop.read', 'desktop.find', 'desktop.waitFor');
groups.SAFE_WRITE.push(
  'desktop.launch',
  'desktop.click',
  'desktop.doubleClick',
  'desktop.select',
  'desktop.focus',
  'desktop.scroll',
  'desktop.type',
  'desktop.press',
  'desktop.hotkey',
);
groups.DANGEROUS.push('desktop.close', 'desktop.saveAs');
groups.READ = groups.READ.filter((name) => !['winget.search', 'webInstall.find'].includes(name));
groups.SAFE_WRITE.push('systemSettings.set');
groups.SAFE_WRITE.push('desktop.open', 'desktop.act', 'desktop.input');
groups.DANGEROUS.push(
  'desktop.actConfirmed',
  'desktop.inputConfirmed',
  'winget.install',
  'winget.search',
  'webInstall.find',
  'webInstall.download',
  'webInstall.install',
  'systemSettings.setConfirmed',
);
groups.READ.push(
  'explorer.listDrives',
  'explorer.listApprovedRoots',
  'explorer.resolveLocation',
  'explorer.listDirectory',
  'explorer.getFileMetadata',
  'explorer.calculateFolderSize',
  'explorer.searchFiles',
  'explorer.getDirectoryTree',
  'explorer.readFile',
);
// Opening a window shows the folder to the user only; reading inside it needs approveRoot.
groups.SAFE_WRITE.push('explorer.openLocation', 'explorer.revokeRoot');
groups.DANGEROUS.push('explorer.approveRoot');
const mcpReads = new Set([
  'hardware.systemInfo',
  'hardware.cpuUsage',
  'hardware.memoryUsage',
  'hardware.diskInfo',
  'hardware.networkAdapters',
  'process.list',
  'services.list',
  'services.getStatus',
  'network.ipConfig',
  'network.ping',
  'network.netstat',
  'file.readFile',
  'file.listDir',
  'file.fileInfo',
  'file.searchFiles',
]);
groups.READ.push('software.providers', 'software.discover', 'software.resolve', 'software.verify');
groups.DANGEROUS.push(
  'software.discoverOnline',
  'software.download',
  'software.install',
  'software.registerProvider',
  'software.removeProvider',
);
export function createToolRegistry(services) {
  const definitions = [];
  for (const [tool, service] of services)
    for (const a of service.getActionList()) {
      const name = `${tool}.${a.action}`;
      const risk = Object.keys(groups).find((r) => groups[r].includes(name));
      if (!risk) throw new Error(`Missing explicit permission policy: ${name}`);
      // Legacy free-form content setters would persist potentially secret values
      // inside replay metadata. Keep them internal until a payload vault exists.
      definitions.push({
        name,
        description: a.description,
        risk,
        transport:
          risk === 'CRITICAL' || ['file.open', 'file.writeFile', 'registry.setValue'].includes(name)
            ? 'BLOCKED'
            : 'TOOL_ENGINE',
        allowedScopes: ['backend', 'renderer'],
        parameterSchema: a.schema || {},
        timeout:
          name === 'winget.install' || name === 'webInstall.install' || name === 'software.install'
            ? 1260000
            : name === 'webInstall.download' || name === 'software.download'
              ? 900000
              : name === 'software.discoverOnline' || name === 'explorer.calculateFolderSize'
                ? 180000
                : name === 'explorer.searchFiles'
                  ? 90000
                  : name === 'systemSettings.setConfirmed'
                    ? 600000 // a UAC prompt plus Windows optional features can take minutes
                    : tool === 'desktop'
                      ? 90000
                      : [
                            'windowsRepair',
                            'app',
                            'uiAutomation',
                            'browser',
                            'winget',
                            'webInstall',
                            'systemSettings',
                            'software',
                            'explorer',
                          ].includes(tool)
                        ? 60000
                        : 30000,
        verificationRequired: risk !== 'READ',
        mcpExposed: mcpReads.has(name),
      });
    }
  for (const name of [
    'disk.format',
    'boot.modify',
    'security.disableDefender',
    'security.disableFirewall',
    'storage.deletePartition',
    'users.delete',
    'credentials.reset',
    'bitlocker.modify',
    'domain.join',
    'domain.remove',
  ]) {
    definitions.push({
      name,
      description: 'This critical operation is blocked.',
      risk: 'CRITICAL',
      transport: 'BLOCKED',
      allowedScopes: [],
      parameterSchema: {},
      timeout: 30000,
      verificationRequired: true,
    });
  }
  return new ToolRegistry(definitions);
}
