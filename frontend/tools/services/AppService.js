import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { FileAssociationService } from '../apps/FileAssociationService.js';
import { resolveDocumentTarget, targetSchema } from '../apps/DocumentTarget.js';
import { capabilitiesFor } from '../apps/AppCapabilities.js';
import { BaseToolService } from '../BaseToolService.js';
import { ProcessService } from './ProcessService.js';
import { AppRegistryService } from '../apps/AppRegistryService.js';
import { validAppQuery, normalizeAppName } from '../apps/AppQueryNormalizer.js';
import { findAppForCandidate, toCandidate } from '../apps/AppCandidates.js';
import { AppResolverService, editDistance } from '../apps/AppResolverService.js';
import { validateTarget } from '../apps/AppTargetPolicy.js';
import { checkCancellation, executionContext } from '../ExecutionContext.js';
import { AppPermissionStore, PERMISSION_LEVELS, levelSummary } from '../apps/AppPermissionStore.js';
import { isThirdPartyApp, isCatalogApp, catalogEntry, describeApp } from '../apps/AppCatalog.js';
import { APP_INTENTS, INTENT_IDS, buildIntentUri } from '../apps/AppIntentCatalog.js';
import { spawn as spawnIntent } from 'node:child_process';
const publicApp = (a) => ({
  id: a.id,
  name: a.name,
  publisher: a.publisher,
  version: a.version,
  available: a.available,
  capabilities: capabilitiesFor(a),
});
// Spoken file descriptions (see findTargetByWords): words that describe or locate a file but are not part of its name.
const TARGET_FILLER = new Set(
  'a an the my your this that these those is are was there here it its please can could you i want to play playing watch listen stream open run start show find movie movies film films video videos clip song songs music track tracks audio file files document documents location folder drive from in on at of named called and then which where with using for me'.split(
    ' ',
  ),
);
const TARGET_FOLDERS = {
  downloads: 'Downloads',
  download: 'Downloads',
  desktop: 'Desktop',
  documents: 'Documents',
  videos: 'Videos',
  music: 'Music',
  pictures: 'Pictures',
};
const VIDEO_WORDS = new Set(['movie', 'movies', 'film', 'films', 'video', 'videos', 'clip', 'watch']);
const AUDIO_WORDS = new Set(['song', 'songs', 'music', 'track', 'tracks', 'audio', 'listen']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'm4v', 'flv', 'mpg', 'mpeg', 'ts']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'wma', 'opus']);
const MEDIA_EXTENSIONS = new Set([...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS]);
// Never walked when searching a whole drive or folder for a file the user named.
const SKIP_DIRECTORIES = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'appdata',
  '$recycle.bin',
  'system volume information',
  'recovery',
  'perflogs',
  'windowsapps',
  'node_modules',
  '$windows.~bt',
  '$windows.~ws',
  'msocache',
]);
// Words after an application name that start an instruction rather than continue the name (see leadingWordsMatch).
const LEADING_INSTRUCTION =
  /^(?:and|then|to|paste|pasted|type|typed|write|enter|add|calculate|compute|multiply|divide|subtract|play|open|load|go|navigate|visit|show|search|find|look|save|create|make|new|edit|select|click|press|scroll|print|copy|send|start|watch|listen)\b|[\d+*/=×]/i;
export class AppService extends BaseToolService {
  constructor(gate, options = {}) {
    super('app', gate);
    this.registry = options.registry || new AppRegistryService(options);
    this.permissions =
      options.permissions || new AppPermissionStore({ directory: this.registry.directory });
    this.resolver = options.resolver || new AppResolverService(options.resolverOptions);
    this.activeContexts = new Map();
    this.targetAliases = options.targetAliases || {};
    this.targetRoots = options.targetRoots;
    this.uiFallback = options.uiFallback;
    this.processService = options.processService || new ProcessService(gate);
  }
  get actions() {
    const query = {
      query: { type: 'string', required: true, minLength: 1, maxLength: 200 },
    };
    const action = (handler, description, schema = query) => ({
      handler,
      description,
      schema,
      destructive: false,
    });
    return {
      resolveTarget: action(
        (p) => this.resolveTarget(p),
        'Resolve an explicit file/folder or a configured target name',
        {
          query: { type: 'string', required: true, maxLength: 4096 },
          type: { type: 'string', maxLength: 20 },
        },
      ),
      focusApp: action(
        (p) => this.lifecycle('focusWindow', p),
        'Focus a resolved application window',
      ),
      isAppOpen: action(
        (p) => this.lifecycle('isWindowOpen', p),
        'Check a resolved application window',
      ),
      closeApp: {
        ...action((p) => this.lifecycle('closeWindow', p), 'Close the resolved application window'),
        destructive: true,
      },
      getCapabilities: action(async (p) => {
        const r = await this.resolve(p.query);
        return r.success
          ? {
              success: true,
              app: publicApp(r.app),
              capabilities: capabilitiesFor(r.app),
            }
          : r;
      }, 'Get supported app target types'),
      openWithTarget: action(
        (p) => this.openWithTarget(p),
        'Open and verify a document, folder, media or URL in an installed app',
        {
          app: { type: 'string', required: true, maxLength: 200 },
          target: { type: 'object', required: true, properties: targetSchema },
        },
      ),
      openApp: action(
        (p) => this.openApp(p),
        'Open a discovered installed application by name; never supply paths.',
      ),
      openIntent: action(
        (p) => this.openIntent(p),
        'Open an installed application directly at a task screen through a fixed, validated deep link (for example a pre-filled Teams meeting form). Only opens the form; sending or saving still needs a confirmed UI action.',
        {
          intentId: { type: 'enum', required: true, values: [...INTENT_IDS] },
          slots: { type: 'object', required: true },
        },
      ),
      listApps: action(
        (p) => this.listApps(p),
        'List installed third-party applications the assistant can work with, with category and the user-set permission level (blocked/read/interact/modify). Optional name filter.',
        {
          query: { type: 'string', maxLength: 200 },
          limit: { type: 'number', min: 1, max: 200 },
          withAliases: { type: 'boolean' },
        },
      ),
      describeApp: action(
        (p) => this.describeApp(p),
        'Describe one installed application: category, what the assistant can do in it, and its permission level. Call before planning UI work in an unfamiliar app.',
      ),
      setAppPermission: {
        ...action(
          (p) => this.setAppPermission(p),
          'Set the permission level of an application (user-approved only).',
          {
            appId: { type: 'string', required: true, maxLength: 80 },
            level: {
              type: 'enum',
              required: true,
              values: [...PERMISSION_LEVELS],
            },
          },
        ),
        destructive: true,
      },
      open: action(
        (p) => this.openApp({ query: p.query || p.app }),
        'Open a discovered application',
        {
          query: { type: 'string', maxLength: 200 },
          app: { type: 'string', maxLength: 200 },
        },
      ),
      searchInstalledApps: action(async (p) => {
        await this.registry.ensureTrusted();
        return {
          matches: this.resolver
            .search(p.query, this.registry.apps, this.registry.aliases)
            .map((x) => ({ ...publicApp(x.app), confidence: x.score })),
        };
      }, 'Search installed apps locally by name'),
      resolveApp: action(
        async (p) => this.publicResult(await this.resolve(p.query)),
        'Resolve an installed application',
      ),
      isInstalled: action(
        async (p) => this.publicResult(await this.resolve(p.query)),
        'Check whether an application is installed',
      ),
      getAppInfo: action(
        async (p) => this.publicResult(await this.resolve(p.query)),
        'Get relevant application metadata',
      ),
      refreshAppRegistry: action(
        async () => {
          const r = await this.registry.refresh();
          if (r.retained)
            return {
              ...r,
              success: false,
              status: 'REGISTRY_REFRESH_FAILED',
              code: 'REGISTRY_REFRESH_FAILED',
              message:
                'The installed application registry could not be refreshed. Existing verified records were retained.',
            };
          return {
            ...r,
            success: true,
            status: 'APP_REGISTRY_REFRESHED',
            message: `Application registry refreshed: ${this.registry.apps.filter((a) => a.available).length} launchable records${r.errors?.length ? ' (some optional sources were unavailable)' : ''}.`,
          };
        },
        'Refresh the local installed application registry',
        {},
      ),
    };
  }
  getConfirmationMessage(action, params) {
    if (action !== 'setAppPermission') return undefined;
    const app = this.registry.apps.find((a) => a.id === params.appId);
    return `Change what the assistant may do in ${app?.name || 'this application'} from “${this.permissions.levelFor({ id: params.appId })}” to “${params.level}”?`;
  }
  /** Launch/read/act gate shared by openApp and the desktop service. Returns a failure result or null. */
  permissionFailure(app) {
    const level = this.permissions.levelFor(app);
    return level === 'blocked'
      ? {
          success: false,
          status: 'APP_PERMISSION_DENIED',
          code: 'APP_PERMISSION_DENIED',
          permission: levelSummary(level),
          message: `${app.name} is blocked in App Permissions, so the assistant will not open or control it.`,
        }
      : null;
  }
  async listApps({ query, limit = 40, withAliases = false } = {}) {
    await this.registry.ensureTrusted();
    let apps = this.registry.apps.filter(isCatalogApp);
    if (query && validAppQuery(query)) {
      const ranked = this.resolver.search(query, apps, this.registry.aliases);
      apps = ranked.map((r) => r.app);
    }
    const seen = new Set(),
      entries = [];
    for (const app of apps) {
      const key = String(app.name).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = catalogEntry(app, this.permissions.levelFor(app));
      if (withAliases)
        entry.aliases = (app.aliases || [])
          .filter(
            (a) =>
              typeof a === 'string' &&
              a.length >= 3 &&
              a.length <= 60 &&
              !/\.exe$/i.test(a) &&
              a.toLowerCase() !== key,
          )
          .slice(0, 6);
      entries.push(entry);
    }
    if (!query) entries.sort((a, b) => a.name.localeCompare(b.name));
    return {
      success: true,
      status: 'APPS_LISTED',
      total: entries.length,
      apps: entries.slice(0, Math.min(Number(limit) || 40, 200)),
      levels: Object.fromEntries(PERMISSION_LEVELS.map((l) => [l, levelSummary(l).description])),
      message: 'Use describeApp for details, then desktop_open to launch an app and read its UI.',
    };
  }
  async describeApp({ query }) {
    const r = await this.resolve(query);
    if (!r.success) return r;
    const app = r.app;
    if (!isThirdPartyApp(app))
      return {
        success: true,
        status: 'SYSTEM_APP',
        app: { id: app.id, name: app.name },
        message: `${app.name} is a Windows system tool or setting. It can be opened with openApp; UI control of system tools is not enabled yet.`,
      };
    return {
      success: true,
      status: 'APP_DESCRIBED',
      app: describeApp(app, this.permissions.levelFor(app)),
    };
  }
  async setAppPermission({ appId, level }) {
    await this.registry.ensureTrusted();
    const app = this.registry.apps.find((a) => a.id === appId);
    if (!app || !isThirdPartyApp(app))
      return {
        success: false,
        status: 'APP_NOT_FOUND',
        message: 'That application is not an installed third-party app.',
      };
    const applied = await this.permissions.setLevel(appId, level);
    return {
      success: true,
      status: 'APP_PERMISSION_SET',
      app: { id: app.id, name: app.name },
      permission: levelSummary(applied),
      message: `${app.name}: permission set to ${applied}.`,
    };
  }
  publicResult(r) {
    return r.app ? { ...r, app: publicApp(r.app) } : r;
  }
  /**
   * The application the user picked for exactly this query (ToolEngineRouter `chooseApp` re-runs the ambiguous call with
   * a binding). It is found by registry id alone: no fuzzy matching, no model. Launch, permission and target checks still
   * run afterwards because callers receive an ordinary resolved record. A vanished record falls back to normal resolution.
   */
  async boundApp(query) {
    const binding = executionContext.getStore()?.appBinding;
    if (!binding || normalizeAppName(query) !== binding.query) return null;
    try {
      await this.registry.ensureTrusted();
    } catch {
      checkCancellation();
      return null;
    }
    const app = this.registry.apps.find((a) => a.id === binding.appId && a.available === true);
    return app
      ? {
          success: true,
          status: 'APP_RESOLVED',
          code: 'USER_SELECTED',
          app,
          confidence: 1,
          score: 1,
          matchType: 'USER_SELECTED',
          matchedAgainst: binding.query,
          margin: 1,
        }
      : null;
  }
  /** Makes an ambiguous lookup visible to the tool engine, which turns it into a pending user choice for the calling task. */
  offerChoice(query, result) {
    const sink = executionContext.getStore()?.appChoiceSink;
    if (sink && result.appCandidates?.length)
      sink.appChoice = {
        requestedApp: query,
        candidates: result.appCandidates,
        message: result.message,
      };
  }
  /**
   * Binds the candidate the user picked. The candidate must be one that was offered; its registry record is looked up by
   * canonical identity and re-validated. If it is gone the registry is refreshed once and, when it is still gone, the
   * caller gets a fresh resolution to ask about again. Nothing the user did not pick is ever launched.
   */
  async bindChoice(choice, candidateId) {
    const offered = choice.candidates.find((c) => c.id === candidateId);
    if (!offered)
      return {
        ok: false,
        code: 'APP_CHOICE_INVALID',
        message: 'That application was not one of the offered choices.',
      };
    const refreshFailed = {
      ok: false,
      code: 'REGISTRY_REFRESH_FAILED',
      message:
        'The installed application registry could not be refreshed. No application was selected.',
    };
    // Same rule as openApp: a record whose file is gone is no longer launchable, and only a full rescan drops it for good.
    const lookup = () => {
      const app = findAppForCandidate(this.registry.apps, offered);
      if (!app) return null;
      try {
        validateTarget(app);
        return app;
      } catch (error) {
        if (error.message === 'APP_TARGET_MISSING') app.available = false;
        return null;
      }
    };
    try {
      await this.registry.ensureTrusted();
    } catch {
      checkCancellation();
      return refreshFailed;
    }
    let app = lookup();
    if (!app) {
      try {
        const refresh = await this.registry.refresh();
        if (refresh.retained) return refreshFailed;
      } catch {
        checkCancellation();
        return refreshFailed;
      }
      app = lookup();
    }
    if (app)
      return {
        ok: true,
        app,
        binding: {
          query: normalizeAppName(choice.requestedApp),
          appId: app.id,
        },
      };
    return {
      ok: false,
      code: 'APP_CHOICE_STALE',
      stale: offered,
      fresh: this.resolver.resolve(choice.requestedApp, this.registry.apps, this.registry.aliases),
    };
  }
  /** What to ask about again after a stale choice: the fresh ambiguity's candidates, or the one application that now resolves. */
  freshCandidates(fresh) {
    if (fresh?.appCandidates?.length) return fresh.appCandidates;
    return fresh?.success && fresh.app ? [toCandidate(fresh.app, fresh.score)] : [];
  }
  /**
   * Free-form requests often run the application name straight into the instruction ("notepad pasted 1,000 for
   * 500+500", "vlc player play the movie"), so the whole phrase names no application. Try the leading 1-4 words
   * against the installed-app registry, longest first. Accept only a unique EXACT registry match, and only when the
   * remaining words read as an instruction (a verb or numbers), never as more of a name. No per-app rules.
   */
  leadingWordsMatch(query) {
    const words = String(query).trim().split(/\s+/);
    for (let n = Math.min(words.length - 1, 4); n >= 1; n--) {
      const head = words.slice(0, n).join(' ');
      const rest = words.slice(n).join(' ');
      if (!LEADING_INSTRUCTION.test(rest) || !validAppQuery(head)) continue;
      const r = this.resolver.resolve(head, this.registry.apps, this.registry.aliases);
      if (r.success && r.code === 'MATCHED_EXACT')
        return { ...r, matchedQuery: head, ignoredWords: rest };
    }
    return null;
  }
  /**
   * Find a file from a spoken description ("this movie Downloads this location jailer 2 is there"): drop filler and
   * folder words (typos such as "downlods" included), narrow to a named folder, prefer video/audio files when the request
   * says movie/song, and keep files whose name contains every remaining word. Same roots, depth and budget as the exact
   * search; read-only. Returns every match so an ambiguous request is asked about, never guessed.
   */
  /**
   * Locations the user named: absolute folders ("D:\", "D:\My Movies" — grown word by word while the folder exists) and
   * drives ("D drive", "drive D"). Returns the folders and the request with those words removed.
   */
  async locationsIn(query) {
    const text = String(query);
    const roots = [];
    let rest = text;
    const isDirectory = async (p) => {
      try {
        return (await fs.stat(p)).isDirectory();
      } catch {
        return false;
      }
    };
    for (const m of text.matchAll(/(?:^|[\s"'])([A-Za-z]):(?=[\\/]|\s|$|["'])/g)) {
      const start = m.index + m[0].indexOf(m[1]);
      const parts = text.slice(start).split(/\s+/);
      let best = null;
      let candidate = '';
      for (let i = 0; i < parts.length && i < 8; i++) {
        candidate = i ? `${candidate} ${parts[i]}` : parts[i];
        const trimmed = candidate.replace(/["']/g, '').replace(/[\\/]+$/, '');
        const dir = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
        if (await isDirectory(dir)) best = { dir, text: candidate };
      }
      if (best) {
        roots.push(path.win32.normalize(best.dir));
        rest = rest.replace(best.text, ' ');
      }
    }
    for (const m of text.matchAll(/\b(?:([A-Za-z])\s+drive|drive\s+([A-Za-z]))\b/gi)) {
      const dir = `${(m[1] || m[2]).toUpperCase()}:\\`;
      if (await isDirectory(dir)) {
        roots.push(dir);
        rest = rest.replace(m[0], ' ');
      }
    }
    return { roots: [...new Set(roots)], rest };
  }
  /**
   * Find a file from a spoken description ("jailer 2 movie location D:\", "this movie Downloads this location jailer 2"):
   * understand named locations (drives, folder paths, known folders even misspelled), drop filler words, prefer video or
   * audio files when the request says movie/song, and keep files whose name contains every remaining word. A named drive
   * or folder is searched deeply (system folders skipped, entry and time budget); if the file is not there, the usual
   * media folders are searched and the result says where it was found. Read-only. Every match is returned so an
   * ambiguous request is asked about, never guessed.
   * @returns {Promise<{matches:string[], note:string|null}>}
   */
  async findTargetByWords(query, roots) {
    const { roots: named, rest } = await this.locationsIn(query);
    const words = rest
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
    const folderOf = (w) =>
      Object.keys(TARGET_FOLDERS).find(
        (f) => w === f || (w.length >= 5 && f.length >= 5 && editDistance(w, f) <= 2),
      );
    const home = os.homedir();
    const folders = [...new Set(words.map(folderOf).filter(Boolean))].map((f) =>
      path.join(home, TARGET_FOLDERS[f]),
    );
    const name = words.filter((w) => !TARGET_FILLER.has(w) && !folderOf(w));
    if (!name.length || name.length > 6) return { matches: [], note: null };
    const kind = words.some((w) => VIDEO_WORDS.has(w))
      ? VIDEO_EXTENSIONS
      : words.some((w) => AUDIO_WORDS.has(w))
        ? AUDIO_EXTENSIONS
        : null;
    const fits = (fileName) => {
      const ext = path.extname(fileName).slice(1).toLowerCase();
      if (kind && !kind.has(ext)) return false;
      const tokens = path
        .basename(fileName, path.extname(fileName))
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
      return name.every((w) =>
        tokens.some((t) => t === w || (w.length >= 5 && t.length >= 5 && editDistance(t, w) <= 1)),
      );
    };
    const search = async (searchRoots, { maxDepth, budget, deadlineMs }) => {
      const found = [];
      const deadline = Date.now() + deadlineMs;
      for (const root of searchRoots.slice(0, 8)) {
        const queue = [{ directory: root, depth: 0 }];
        while (queue.length && budget > 0 && Date.now() < deadline) {
          const { directory, depth } = queue.shift();
          let entries;
          try {
            entries = await fs.readdir(directory, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of entries) {
            if (--budget < 0) break;
            if (entry.isSymbolicLink()) continue;
            const p = path.join(directory, entry.name);
            if (entry.isFile() && fits(entry.name)) found.push(p);
            else if (
              entry.isDirectory() &&
              depth < maxDepth &&
              !SKIP_DIRECTORIES.has(entry.name.toLowerCase()) &&
              !entry.name.startsWith('.')
            )
              queue.push({ directory: p, depth: depth + 1 });
          }
        }
      }
      // "play jailer 2" with a subtitle next to the movie: the media file is the one to open.
      const media = found.filter((p) =>
        (kind || MEDIA_EXTENSIONS).has(path.extname(p).slice(1).toLowerCase()),
      );
      return media.length && media.length < found.length ? media : found;
    };
    // Where the user said the file is, then the usual folders, then every drive. The first place with a match wins; when
    // that is not where the user said, the result says where it was found.
    const asked = [...named, ...folders];
    const stages = [
      ...(named.length ? [{ roots: named, maxDepth: 6, budget: 50000, deadlineMs: 12000 }] : []),
      ...(folders.length ? [{ roots: folders, maxDepth: 4, budget: 20000, deadlineMs: 6000 }] : []),
      { roots: roots.filter((r) => !asked.includes(r)), maxDepth: 3, budget: 8000, deadlineMs: 6000 },
      { roots: await this.driveRoots(), maxDepth: 4, budget: 60000, deadlineMs: 15000 },
    ];
    for (const [index, stage] of stages.entries()) {
      const matches = await search(stage.roots, stage);
      if (!matches.length) continue;
      const fromAsked = asked.length && index < (named.length ? 1 : 0) + (folders.length ? 1 : 0);
      return {
        matches,
        note:
          asked.length && !fromAsked
            ? `Not found in ${asked.join(', ')}; found in ${path.dirname(matches[0])}.`
            : null,
      };
    }
    return {
      matches: [],
      note: `No file matching “${name.join(' ')}” was found${asked.length ? ` in ${asked.join(', ')}` : ''}, your usual folders or your drives.`,
    };
  }
  /** Fixed drives, other drives before the Windows drive (fewer system files to skip). */
  async driveRoots() {
    const roots = [];
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`;
      try {
        if ((await fs.stat(root)).isDirectory()) roots.push(root);
      } catch {}
    }
    const system = `${String(process.env.SystemDrive || 'C:').slice(0, 2)}\\`;
    return [...roots.filter((r) => r !== system), ...roots.filter((r) => r === system)];
  }
  async resolve(query, { refreshOnMiss = true } = {}) {
    if (!validAppQuery(query))
      return {
        success: false,
        status: 'APP_INVALID_QUERY',
        message: 'Provide an application name.',
      };
    const bound = await this.boundApp(query);
    if (bound) return bound;
    const refreshFailure = () => ({
      success: false,
      status: 'REGISTRY_REFRESH_FAILED',
      code: 'REGISTRY_REFRESH_FAILED',
      query,
      message:
        'The installed application registry could not be refreshed. No application was selected.',
    });
    const scannedBefore = this.registry.scannedAt;
    try {
      await this.registry.ensureTrusted();
    } catch (error) {
      checkCancellation();
      return refreshFailure();
    }
    let result = this.resolver.resolve(query, this.registry.apps, this.registry.aliases);
    let refreshed = this.registry.scannedAt !== scannedBefore;
    if (!result.success && refreshOnMiss && !refreshed) {
      try {
        const refresh = await this.registry.refresh({ query });
        if (refresh.retained) return refreshFailure();
        refreshed = true;
      } catch (error) {
        checkCancellation();
        return refreshFailure();
      }
      result = this.resolver.resolve(query, this.registry.apps, this.registry.aliases);
    }
    if (result.success && refreshed)
      return {
        ...result,
        matchCode: result.code,
        code: 'REGISTRY_REFRESHED_AND_MATCHED',
        registryRefreshed: true,
      };
    // A failed discovery script leaves only built-in system entries: "not found" would then wrongly mean "not installed"
    // (and lead to an install attempt for an app that is installed). Report the registry failure instead.
    if (
      !result.success &&
      this.registry.errors.some((e) => e === 'discovery_unavailable' || e === 'discovery_script_failed')
    )
      return refreshFailure();
    if (result.status === 'APP_NOT_FOUND') {
      const leading = this.leadingWordsMatch(query);
      if (leading) return leading;
      const blocked = this.resolver.resolve(
        query,
        this.registry.apps
          .filter((a) => a.blockedReason && a.blockedReason !== 'APP_TARGET_MISSING')
          .map((a) => ({ ...a, available: true })),
        this.registry.aliases,
      );
      if (blocked.success)
        return {
          success: false,
          status: 'APP_UNSAFE_TARGET',
          app: publicApp(blocked.app),
          message: `${blocked.app.name} was found, but its launch target is blocked by the application safety policy.`,
        };
      if (this.registry.errors.length)
        return {
          success: false,
          status: 'APP_NOT_FOUND',
          code: 'APP_NOT_FOUND',
          query,
          partialDiscovery: true,
          message:
            'No confident match was found among the available application sources. Provide a more specific application name.',
        };
      const displayName = query;
      return {
        success: false,
        status: 'APP_NOT_INSTALLED',
        code: 'APP_NOT_FOUND',
        query,
        suggestion: { type: 'INSTALL_REQUIRED', displayName },
        message: `${displayName} doesn't appear to be installed on this PC. You can install it and ask me to open it again.`,
      };
    }
    if (result.status === 'AMBIGUOUS_APP') {
      result.message = `Which application do you mean: ${result.matches.map((a) => a.name).join(', ')}?`;
      this.offerChoice(query, result);
    }
    return result;
  }
  async lifecycle(action, params) {
    if (!this.uiService)
      return {
        success: false,
        status: 'UI_FALLBACK_FAILED',
        message: 'UI Automation is unavailable.',
      };
    return this.uiService.generic(action, params);
  }
  async resolveTarget({ query, type = 'UNKNOWN' }) {
    try {
      let configured = {};
      if (this.registry.directory)
        try {
          configured = JSON.parse(
            await fs.readFile(path.join(this.registry.directory, 'app-targets.json'), 'utf8'),
          );
        } catch {}
      const aliasKey = Object.keys({
        ...configured.aliases,
        ...this.targetAliases,
      }).find((k) => k.toLowerCase() === query.toLowerCase());
      let alias = aliasKey && (this.targetAliases[aliasKey] || configured.aliases?.[aliasKey]);
      let note = null;
      const roots =
        this.targetRoots ||
        configured.roots ||
        ['Documents', 'Desktop', 'Downloads', 'Videos', 'Music'].map((p) => path.join(os.homedir(), p));
      // A request that is itself an existing file or folder path keeps the direct path below.
      const unquoted = query.replace(/^(["'])(.*)\1$/, '$2');
      let existingPath = false;
      if (/^[A-Za-z]:[\\/]/.test(unquoted))
        try {
          await fs.stat(unquoted);
          existingPath = true;
        } catch {}
      if (
        !alias &&
        !/^[A-Za-z]:[\\/]|^https?:/i.test(query) &&
        /^[^\\/:*?"<>|]+$/i.test(query) &&
        !/^(my project(?: folder)?|this (?:file|movie|folder))$/i.test(query)
      ) {
        const matches = [];
        let budget = 2000;
        for (const root of roots.slice(0, 8)) {
          const queue = [{ directory: root, depth: 0 }];
          while (queue.length && budget > 0) {
            const { directory, depth } = queue.shift();
            let entries;
            try {
              entries = await fs.readdir(directory, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const entry of entries) {
              if (--budget < 0) break;
              if (entry.isSymbolicLink()) continue;
              const p = path.join(directory, entry.name);
              if (
                (entry.isFile() || entry.isDirectory()) &&
                entry.name.toLowerCase() ===
                  query.replace(/^(?:the |my )?(.+?) (?:folder|directory)$/i, '$1').toLowerCase()
              )
                matches.push(p);
              else if (entry.isDirectory() && depth < 2)
                queue.push({ directory: p, depth: depth + 1 });
            }
          }
        }
        if (matches.length === 1) alias = { type: type === 'UNKNOWN' ? 'UNKNOWN' : type, path: matches[0] };
        else if (matches.length > 1)
          return {
            success: false,
            status: 'AMBIGUOUS_TARGET',
            message: 'Multiple files match. Provide the full path.',
            matches,
          };
      }
      // No file is named exactly like the request ("jailer 2" vs "Jailer 2 [Tamil]-1080P.mp4", "jailer 2 movie location
      // D:\"): understand its locations and match its words.
      if (!alias && !existingPath && !/^https?:/i.test(query)) {
        const found = await this.findTargetByWords(query, roots);
        const matches = found.matches;
        note = found.note;
        if (matches.length > 1)
          return {
            success: false,
            status: 'AMBIGUOUS_TARGET',
            message: `Multiple files match: ${matches
              .slice(0, 5)
              .map((m) => path.basename(m))
              .join(', ')}. Say which one, or give the full path.`,
            matches,
          };
        if (matches.length === 1)
          alias = {
            type: type === 'UNKNOWN' ? 'UNKNOWN' : type,
            path: matches[0],
          };
        // A described file that is nowhere: say what was searched instead of asking for a path that may not exist.
        else if (note && !/^[A-Za-z]:[\\/]/.test(unquoted))
          return { success: false, status: 'TARGET_NOT_FOUND', query, message: note };
      }
      const input =
        alias ||
        (type.toUpperCase() === 'URL'
          ? { type, value: query }
          : { type, path: query.replace(/^(["'])(.*)\1$/, '$2') });
      const target = await resolveDocumentTarget(input);
      return { success: true, status: 'TARGET_RESOLVED', query, target, ...(note ? { note } : {}) };
    } catch (error) {
      return {
        success: false,
        status: error.code || 'TARGET_NOT_FOUND',
        message:
          'The requested target could not be resolved. Provide its full path or configure a named target.',
      };
    }
  }
  async openWithTarget({ app: query, target }) {
    try {
      target = await resolveDocumentTarget(target);
      await this.registry.ensureTrusted();
      const associated = await new FileAssociationService(this.processService)
        .resolve(target, this.registry.apps)
        .catch(() => null);
      // "play jailer 2 movie" with no player named, and the default (e.g. a Store app) cannot take a file argument: any
      // installed app whose capabilities open media files will do ("any video player").
      const mediaPlayer =
        query === 'default' &&
        !associated &&
        target.type === 'FILE' &&
        MEDIA_EXTENSIONS.has(path.extname(target.path || '').slice(1).toLowerCase())
          ? this.registry.apps
              .filter(
                (a) =>
                  a.available !== false &&
                  a.launchType === 'executable' &&
                  capabilitiesFor(a).openMedia,
              )
              .sort((a, b) => String(a.name).localeCompare(String(b.name)))[0]
          : null;
      const resolved =
        query === 'default'
          ? associated || mediaPlayer
            ? { success: true, app: associated || mediaPlayer }
            : {
                success: false,
                status: 'APP_CAPABILITY_UNSUPPORTED',
                message: 'No safely supported registered default app was found.',
              }
          : await this.resolve(query);
      if (!resolved.success) return resolved;
      const app = resolved.app;
      const denied = this.permissionFailure(app, 'read');
      if (denied) return denied;
      validateTarget(app);
      const capabilities = capabilitiesFor(app);
      if (
        app.launchType !== 'executable' ||
        (!capabilities.types.includes(target.type) && associated?.id !== app.id)
      ) {
        if (this.uiFallback) {
          const result = await this.uiFallback({ app, target });
          const verified = result.success === true && result.verification?.status === 'verified';
          return {
            ...result,
            success: verified,
            status: verified ? 'APP_TARGET_OPENED' : result.status || 'UI_FALLBACK_FAILED',
            requestedApp: query,
            app: publicApp(app),
            target,
            strategy: 'UI_AUTOMATION',
          };
        }
        return {
          success: false,
          status: 'APP_CAPABILITY_UNSUPPORTED',
          message:
            'This app has no supported native target adapter or verified UI opening profile.',
        };
      }
      const launch = await this.processService.launchApp(app, target);
      const success = launch.verification?.status === 'verified';
      return {
        ...launch,
        success,
        status: success ? 'APP_TARGET_OPENED' : 'VERIFICATION_FAILED',
        app: publicApp(app),
        requestedApp: query,
        target,
        strategy: 'NATIVE_ARGUMENT',
        message: success
          ? `${target.path || target.value} is open in ${app.name}.`
          : `${app.name} received the target, but the requested target could not be verified in its window.`,
      };
    } catch (error) {
      checkCancellation();
      const code = [
        'TARGET_NOT_FOUND',
        'TARGET_TYPE_UNSUPPORTED',
        'APP_UNSAFE_TARGET',
        'APP_TARGET_MISSING',
      ].includes(error.code || error.message)
        ? error.code || error.message
        : ['EACCES', 'EPERM'].includes(error.code)
          ? 'PERMISSION_DENIED'
          : error.code === 'ENOENT'
            ? 'APP_LAUNCH_FAILED'
            : 'TARGET_OPEN_FAILED';
      return {
        success: false,
        status: code,
        errorCode: code,
        retryable: false,
        message: error.message,
      };
    }
  }
  /** Open a catalogued deep link (AppIntentCatalog). The URI is built here from validated slots, never supplied. */
  async openIntent({ intentId, slots }) {
    let built;
    try {
      built = buildIntentUri(intentId, slots);
    } catch (error) {
      return {
        success: false,
        status: error.code || 'INTENT_INVALID',
        code: error.code || 'INTENT_INVALID',
        message: error.message,
      };
    }
    const { uri, intent } = built;
    const resolved = await this.resolve(intent.appQuery);
    if (!resolved.success)
      return { ...resolved, success: false, status: resolved.status || 'APP_NOT_INSTALLED' };
    const app = resolved.app;
    const denied = this.permissionFailure(app);
    if (denied) return denied;
    if (this.permissions.levelFor(app) === 'read')
      return {
        success: false,
        status: 'APP_PERMISSION_DENIED',
        code: 'APP_PERMISSION_DENIED',
        permission: levelSummary('read'),
        message: `${app.name} is set to “read” in App Permissions; opening a pre-filled form needs “interact”.`,
      };
    // The scheme must be registered by the installed application (HKCR\<scheme> with "URL Protocol").
    const scheme = intent.scheme.replace(/[^a-z0-9-]/gi, '');
    const registered = await this.processService
      ._runPS(
        `$k='Registry::HKEY_CLASSES_ROOT\\${scheme}';$r=(Test-Path $k) -and ($null -ne (Get-Item $k).GetValue('URL Protocol'));@{registered=[bool]$r}|ConvertTo-Json -Compress`,
        8000,
      )
      .catch(() => null);
    if (registered?.registered !== true)
      return {
        success: false,
        status: 'INTENT_HANDLER_MISSING',
        code: 'INTENT_HANDLER_MISSING',
        message: `${app.name} has not registered its ${scheme}: links on this PC. Open ${app.name} once (and sign in), then try again.`,
      };
    checkCancellation();
    const explorer = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    const child = spawnIntent(explorer, [uri], {
      shell: false,
      windowsHide: false,
      detached: true,
      stdio: 'ignore',
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    // Readiness: the app's process has a window. The form itself is verified later by observing the UI.
    const names = String(intent.processHint.source)
      .replace(/^\^\(|\)\$$/g, '')
      .split('|')
      .filter((n) => /^[A-Za-z0-9_-]+$/.test(n))
      .map((n) => `'${n}'`)
      .join(',');
    const evidence = await this.processService
      ._runPS(
        `$deadline=[DateTime]::UtcNow.AddSeconds(20);do{$p=Get-Process -Name ${names} -ErrorAction SilentlyContinue|Where-Object {$_.MainWindowHandle -ne 0}|Select-Object -First 1 Id,MainWindowTitle;if($p){$p|ConvertTo-Json -Compress;break};Start-Sleep -Milliseconds 400}while([DateTime]::UtcNow -lt $deadline)`,
        25000,
      )
      .catch(() => null);
    const ready = Number.isInteger(evidence?.Id) && evidence.Id > 0;
    return {
      success: ready,
      status: ready ? 'APP_INTENT_OPENED' : 'INTENT_NOT_VERIFIED',
      intentId,
      app: publicApp(app),
      processId: evidence?.Id,
      readiness: {
        status: ready ? 'ready' : 'not_ready',
        criterion: 'intent_process_window',
        pid: evidence?.Id,
        observedAt: new Date().toISOString(),
      },
      message: ready
        ? `${app.name}: ${intent.description.replace(/\.\s*Does not send anything\.$/, '')}.`
        : `${app.name} did not show a window after the link was opened.`,
    };
  }
  async openApp({ query }, { inspect = true } = {}) {
    let result = await this.resolve(query);
    if (!result.success) return result;
    const denied = this.permissionFailure(result.app);
    if (denied) return denied;
    try {
      validateTarget(result.app);
    } catch (error) {
      if (error.message !== 'APP_TARGET_MISSING')
        return {
          success: false,
          status: error.message,
          message: 'This application launch target is blocked.',
        };
      result.app.available = false;
      await this.registry.refresh();
      result = await this.resolve(query, { refreshOnMiss: false });
      if (!result.success) return result;
    }
    let launch;
    try {
      launch = await this.processService.launchApp(result.app);
    } catch (error) {
      checkCancellation();
      if (['EACCES', 'EPERM'].includes(error.code))
        return {
          success: false,
          status: 'PERMISSION_DENIED',
          app: publicApp(result.app),
          message: `Windows denied launching ${result.app.name}. The application policy allows opening it, but this OS session requires additional privileges.`,
        };
      // Activation may fail after uninstall. Refresh metadata, but never replay a launch.
      await this.registry.refresh();
      const current = this.resolver.resolve(query, this.registry.apps, this.registry.aliases);
      if (!current.success) return this.resolve(query, { refreshOnMiss: false });
      return {
        success: false,
        status: 'APP_LAUNCH_UNVERIFIED',
        app: publicApp(result.app),
        message: `The launch of ${result.app.name} could not be verified. Check the desktop before trying again.`,
      };
    }
    const success = launch.readiness?.status === 'ready';
    if (success && executionContext.getStore()?.scope)
      this.activeContexts.set(executionContext.getStore().scope, {
        query,
        appId: result.app.id,
        processId: launch.processId,
        windowId: launch.windowId || launch.readiness?.windowId,
        taskId: executionContext.getStore().taskId,
        lastInspection: null,
      });
    if (success && result.app.id === 'bluetooth-settings') {
      try {
        const observed = await this.uiService.generic('listControls', {
          query: 'Settings',
        });
        if (!(observed.controls || []).some((c) => /bluetooth/i.test(c.name)))
          throw new Error('Page not observed');
        launch.pageVerification = {
          status: 'verified',
          criterion: 'bluetooth_visible',
          observedAt: new Date().toISOString(),
        };
      } catch {
        return {
          success: false,
          status: 'VERIFICATION_FAILED',
          message: 'Settings opened, but the Bluetooth page could not be verified.',
        };
      }
    }
    // "Check for updates": the ms-settings action URI starts the scan; read the Windows Update page to report what it shows.
    let special;
    if (success && result.app.id === 'updatecheck-settings' && this.uiService) {
      let state = null;
      for (let i = 0; i < 6 && !state; i++) {
        try {
          const observed = await this.uiService.generic('listControls', {
            query: 'Settings',
          });
          const text = (observed.controls || []).map((c) => c.name || '').join(' | ');
          state = /checking for updates|looking for updates/i.test(text)
            ? 'checking'
            : /you(?:'|\u2019)?re up to date/i.test(text)
              ? 'up_to_date'
              : /updates? (?:are )?available|downloading|installing|pending (?:install|restart)|restart (?:now|required)/i.test(
                    text,
                  )
                ? 'updates_found'
                : null;
        } catch {}
        if (!state) {
          checkCancellation();
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      launch.updateCheck = {
        status: state ? 'verified' : 'unverified',
        criterion: 'windows_update_page',
        state,
        observedAt: new Date().toISOString(),
      };
      special =
        {
          checking: 'Windows Update is checking for updates now.',
          up_to_date: 'Windows Update checked for updates: you are up to date.',
          updates_found:
            'Windows Update checked and shows updates to download, install or restart for. Review them on the Windows Update page.',
        }[state] ||
        'Windows Update opened and a check for updates was requested, but its status could not be read from the page.';
    }
    let inspection;
    if (success && inspect && isThirdPartyApp(result.app) && this.launchObserver) {
      try {
        inspection = await this.launchObserver({ query });
        if (
          inspection.success &&
          (inspection.application?.id !== result.app.id ||
            inspection.application?.processId !== launch.processId ||
            (launch.windowId && inspection.application?.windowId !== launch.windowId))
        )
          throw Object.assign(
            new Error('The inspected window does not belong to the verified launch.'),
            { code: 'TARGET_PROCESS_CHANGED' },
          );
      } catch (error) {
        checkCancellation();
        inspection = {
          success: false,
          status: error.code || 'UI_INSPECTION_FAILED',
          message: error.message,
        };
      }
    }
    const inspectionMessage = inspection
      ? inspection.success && inspection.elements?.length
        ? ' Its window was identified and its interface inspected.'
        : ` The application opened, but its interface could not be inspected (${inspection.status || inspection.code || 'NO_CONTROLS'}${inspection.success && !inspection.elements?.length ? ': no accessible controls' : ''}).`
      : '';
    return {
      success,
      resolutionCode: result.code,
      resolutionScore: result.score,
      status: success ? 'APP_OPENED' : 'APP_LAUNCH_UNVERIFIED',
      app: publicApp(result.app),
      matchConfidence: result.confidence,
      matchType: result.matchType,
      strategy: result.app.source === 'windows_system' ? 'TRUSTED_SYSTEM' : 'DISCOVERED_EXECUTABLE',
      ...launch,
      ...(inspection ? { inspection } : {}),
      message: success
        ? special || `${result.app.name} opened successfully.${inspectionMessage}`
        : `${result.app.name} was launched, but its process could not be verified. Check the desktop before trying again.`,
    };
  }
  async execute(action, params = {}) {
    let result;
    try {
      result = await super.execute(action, params);
    } catch (error) {
      if (
        error.code === 'VALIDATION_ERROR' ||
        error.code === 'ACTION_NOT_FOUND' ||
        error.name === 'AbortError'
      )
        throw error;
      return {
        success: false,
        data: { status: 'APP_DISCOVERY_FAILED' },
        error: {
          code: 'APP_DISCOVERY_FAILED',
          message:
            'The application registry could not be refreshed or checked. Try refreshing it again.',
        },
      };
    }
    if (result.data?.success === false)
      return {
        ...result,
        success: false,
        error: {
          code: result.data.status,
          message: result.data.message || result.data.status,
          retryable: result.data.retryable === true,
        },
      };
    return result;
  }
}
