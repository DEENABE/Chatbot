import { appLaunchTask } from './AppLaunchTask.js';
import { browserTask } from './BrowserTask.js';
import { genericDesktopTask } from './GenericDesktopTask.js';
import { explorerTask } from './ExplorerTask.js';
import { freeformDesktopTask, setInstalledApps } from './FreeformDesktopTask.js';
import { astraTask } from './AstraTask.js';
import { softwareTask } from './SoftwareTask.js';
import { calculatorTask } from './CalculatorTask.js';
import { isCommandReference } from './CommandReference.js';
export { setInstalledApps };
import { sameTarget, targetEvidence } from './ApplicationGoal.js';
// A play request names a file when it gives a path/extension, or a file/location noun plus at least one word that is
// not filler ("jailer 2" in "this movie Downloads this location jailer 2 is there"). "the movie" or "some jazz" do not:
// those stay goals inside the application. The tool engine then matches the words against real files (AppService).
const FILE_NOUN =
  /\b(?:downloads?|downlods?|desktop|documents?|videos?|music|pictures?|folder|location|drive|file|movies?|films?|songs?|tracks?|clip)\b/i;
const FILE_FILLER = new Set(
  'a an the my your this that these those is are was there here it its please some any to play playing watch listen stream open movie movies film films video videos clip song songs music track tracks audio file files location folder from in on at of named called and then which where with using for me downloads download downlods desktop documents document pictures drive'.split(
    ' ',
  ),
);
const nameWords = (q) =>
  q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .some((w) => w && !FILE_FILLER.has(w));
// A media-player category (not one app's workflow): anything named to "play" in it is a file to open.
const MEDIA_PLAYER =
  /\b(?:vlc|mpv|mpc(?:-hc|-be)?|potplayer|kmplayer|gom(?: player)?|media player|movies (?:&|and) tv|groove|winamp|aimp|musicbee|foobar2000|smplayer|kodi)\b/i;
export function namesAFile(query, app = '') {
  const q = String(query || '').trim();
  if (/^[A-Za-z]:[\\/]|\.[a-z0-9]{2,5}$/i.test(q)) return true;
  if (MEDIA_PLAYER.test(String(app))) return nameWords(q);
  if (!FILE_NOUN.test(q)) return false;
  return nameWords(q);
}
// Where the application name ends and the file description starts, when people describe the file before "play":
// "vlc player downlods location movie1" -> app "vlc player", description "downlods location movie1". The first word that
// is a location/file word, a drive or path, or carries a digit starts the description. The tool engine still resolves
// the app name against the installed-app registry.
const DESCRIPTION_START =
  /^(?:downloads?|downlods?|desktop|documents?|videos?|music|pictures?|folder|location|drive|file|movies?|films?|songs?|tracks?|clip|from|in|at|on)$|^[A-Za-z]:[\\/]?|\d/i;
function appAndDescription(phrase) {
  const words = String(phrase).trim().split(/\s+/);
  const start = words.findIndex((w, i) => i > 0 && DESCRIPTION_START.test(w));
  return start > 0
    ? { app: words.slice(0, start).join(' '), description: words.slice(start).join(' ') }
    : { app: words.join(' '), description: '' };
}
const playRequest = (phrase, after) => {
  const { app, description } = appAndDescription(phrase);
  const query = [description, after].filter(Boolean).join(' ').trim();
  return query ? { app, query, play: true } : null;
};
export function compoundAppTask(message) {
  const text = String(message || '').trim();
  let m = text.match(
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:open|launch|start)\s+(.+?)\s+(?:and(?: then)?|then)\s+(open|play|load)\s+(.+)$/i,
  );
  // "play" means a file to hand to the application through its native file argument, not a UI goal.
  if (m && /^play$/i.test(m[2])) return playRequest(m[1], m[3]);
  if (m) return { app: m[1].trim(), query: m[3].trim() };
  // "open vlc player play this movie from Downloads", "run vlc, play jailer 2", and the file described before the verb:
  // "open vlc player downlods location movie1 play that video".
  m = text.match(
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:open|launch|start|run)\s+(.+?)\s*(?:,|\b(?:and(?: then)?|then)\b)?\s+(?:play|watch|listen(?:\s+to)?|stream)\b\s*(.*)$/i,
  );
  if (m && !/\b(?:play|watch|listen|stream)\b/i.test(m[1])) {
    const request = playRequest(m[1], m[2]);
    if (request) return request;
  }
  m = text.match(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?(open|play|watch)\s+(.+?)\s+(?:using|with|in|on)\s+(.+)$/i);
  if (m) {
    const play = /^(?:play|watch)$/i.test(m[1]);
    // "play jailer 2 in D drive / in downloads": the last part is where the file is, not an application.
    if (play && LOCATION_ONLY.test(m[3].trim()))
      return { app: 'default', query: `${m[2].trim()} ${m[3].trim()}`, play: true };
    return { app: m[3].trim(), query: m[2].trim(), ...(play ? { play: true } : {}) };
  }
  // "play jailer 2 movie", "watch movie1 from D drive": no player named -> the default app for that file type.
  m = text.match(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:play|watch|listen\s+to)\s+(.+)$/i);
  if (m && namesAFile(m[1])) return { app: 'default', query: m[1].trim(), play: true };
  m = text.match(/^open\s+([A-Za-z]:[\\/].+|[^\\/]+\.(?:pdf|txt|docx|xlsx|mp4|mp3))$/i);
  return m ? { app: 'default', query: m[1].trim() } : null;
}
const LOCATION_ONLY =
  /^(?:(?:the|my)\s+)?(?:[A-Za-z]:[\\/]?\S*|[A-Za-z]\s+drive|drive\s+[A-Za-z]|downloads?|downlods?|desktop|documents?|videos?|music|pictures?)(?:\s+(?:folder|drive|location))?$/i;
const SETTING_NOUN =
  '(?:dark\\s*(?:mode|theme)|light\\s*(?:mode|theme)|night\\s*mode|(?:screen\\s*)?brightness|volume|sound|audio|speakers?|mute|unmute|wi-?fi|wireless|bluetooth|mic(?:rophone)?(?:\\s*(?:mute|volume|level))?|transparency|(?:file\\s*)?extensions|hidden\\s*(?:files|items|folders)|notifications|clipboard\\s*history|(?:screen|display|monitor)\\s*(?:timeout|off)|sleep\\s*(?:timeout|timer|after)|(?:mouse|pointer|cursor)\\s*(?:speed|sensitivity|precision|acceleration)|(?:air|aero)plane\\s*mode|flight\\s*mode|scroll(?:ing)?\\s*(?:speed|lines)|double[- ]?click\\s*(?:speed|time)|key(?:board)?\\s*repeat(?:\\s*(?:rate|speed|delay))?|power\\s*(?:mode|plan|button)|performance\\s*mode|lid(?:\\s*(?:close|closing))?(?:\\s*action)?|(?:primary|main)\\s*(?:mouse\\s*)?button|mouse\\s*buttons|left[- ]?handed|right[- ]?handed|(?:cursor|caret|text\\s*cursor)\\s*blink(?:\\s*(?:rate|speed))?|(?:12|24)[- ]?hour|clock\\s*format|time\\s*format|hibernat(?:e|ion)(?:\\s*(?:timeout|timer|after))?|(?:hard\\s*)?disk\\s*(?:timeout|sleep)|lock\\s*screen\\s*(?:timeout|display)|(?:pointer|mouse|cursor)\\s*trails|(?:menu|submenu)\\s*(?:show\\s*)?delay|(?:window\\s*)?animations?|reduce\\s*motion|window\\s*contents|snap\\s*(?:the\\s*)?(?:pointer|mouse|cursor)\\s*to\\s*(?:the\\s*)?default(?:\\s*button)?|hide\\s*(?:the\\s*)?(?:pointer|cursor|mouse)\\s*while\\s*typing|(?:pointer|mouse|cursor)\\s*location|usb\\s*(?:selective\\s*)?suspend|dim(?:\\s*(?:the\\s*)?(?:display|screen))?\\s*(?:timeout|after)|(?:max(?:imum)?\\s*)?(?:processor|cpu)\\s*(?:state|limit|speed|cap)|limit\\s*(?:the\\s*)?cpu|battery\\s*saver\\s*(?:threshold|level)|wake\\s*timers?|cooling\\s*(?:policy|mode)|text\\s*cursor\\s*(?:width|thickness)|caret\\s*width|horizontal\\s*scroll(?:ing)?(?:\\s*(?:chars|characters|speed))?|click\\s*lock|clicklock|underline\\s*(?:keyboard\\s*)?(?:shortcuts|access\\s*keys)|keyboard\\s*(?:cues|underlines)|(?:minimi[sz]e|maximi[sz]e)(?:\\s*(?:and|/)\\s*maximi[sz]e)?\\s*animations?|hybrid\\s*sleep|unattended\\s*sleep|(?:default|plan)\\s*brightness|battery\\s*saver\\s*brightness|(?:low|critical)\\s*battery\\s*(?:action|level)|battery\\s*(?:low|critical)\\s*(?:action|level)|(?:text\\s*)?(?:cursor|caret)\\s*(?:thicker|thinner|wider|narrower)|taskbar(?:\\s*(?:alignment|position|badges?|buttons?|icons?|to\\s*the\\s*(?:left|center|centre)))?|task\\s*view(?:\\s*button)?|(?:clock|taskbar\\s*clock)\\s*seconds|seconds\\s*(?:in|on)\\s*(?:the\\s*)?(?:taskbar\\s*)?clock|desktop\\s*icons|full\\s*path|(?:open|start)\\s*(?:file\\s*)?explorer\\s*(?:to|in|at)|compact\\s*(?:view|mode)|(?:item\\s*)?check\\s*boxes|thumbnails|recent\\s*(?:items|files|documents)|frequent\\s*folders|quick\\s*access|(?:classic|old|windows\\s*10)\\s*(?:right[- ]?click|context)\\s*menu|(?:accent|title\\s*bar)\\s*colou?r|advertising\\s*id|tips\\s*and\\s*suggestions|game\\s*mode|mono\\s*(?:audio|sound)|scroll\\s*bars?|notification\\s*sounds?|storage\\s*sense|adaptive\\s*brightness|auto(?:matic)?\\s*brightness|(?:camera|webcam|microphone|mic|location)\\s*(?:access|permission|services)|(?:sign[- ]?in|password)\\s*(?:on|at|after)\\s*(?:wake|resume|sleep)|(?:windows\\s*)?firewall|fast\\s*(?:startup|boot)|remote\\s*desktop|rdp|long\\s*(?:file\\s*)?paths?|(?:windows\\s*update\\s*)?active\\s*hours|wsl|windows\\s*subsystem\\s*for\\s*linux|virtual\\s*machine\\s*platform|hyper-?v|windows\\s*sandbox|aero\\s*shake|shake\\s*to\\s*minimi[sz]e)';
const SETTING_VERB =
  '(?:turn|switch|toggle|set|change|enable|disable|increase|decrease|raise|lower|reduce|adjust|mute|unmute|dim|brighten|make|show|hide|stop|start|move|swap|use|limit|cap|restrict|underline|allow|block|deny)';
// The Windows privacy switches people name loosely: "turn off location", "disable the camera", "gps off pannu".
// They are matched only as a WHOLE short command (never inside a longer sentence), so "change the location of this
// file" or "turn off the camera in zoom" are not taken for a system setting.
const PRIVACY_SWITCH =
  '(?:(?:the|my|your|windows|device|pc|laptop|computer)\\s+)*(?:location|gps|camera|webcam)(?:\\s*(?:services?|tracking|access|permissions?))?';
const PRIVACY_WHERE =
  '(?:\\s+(?:on|in|for)\\s+(?:(?:my|the|this)\\s+)?(?:pc|laptop|computer|system|machine|device|windows))?';
const PRIVACY_TANGLISH_TAIL = '(?:pannu|pannunga|pannungal|panni vidu|aaki vidu|aakku|vidu)';
const PRIVACY_COMMAND = new RegExp(
  `^(?:(?:turn|switch|toggle|enable|disable|stop|block|allow|deny)\\s+(?:(?:on|off)\\s+)?${PRIVACY_SWITCH}(?:\\s+(?:on|off))?` +
    `|${PRIVACY_SWITCH}(?:\\s+(?:ah|a|ai))?\\s+(?:on|off|enable|disable|block|allow)(?:\\s+${PRIVACY_TANGLISH_TAIL})?)${PRIVACY_WHERE}$`,
  'i',
);
const commandText = (message) =>
  String(message || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '')
    .replace(/\s+please$/i, '');
/**
 * "turn off gps" -> the exact systemSettings call (location-access, enabled:false). Only for an unambiguous on/off
 * privacy command ("toggle location" has no direction and stays with the model, which can read the current value).
 * The call is a typed proposal: setConfirmed still asks the person first and the result is read back before any success.
 */
export function privacySettingCall(message) {
  const t = commandText(message);
  if (!t || t.length > 200 || !PRIVACY_COMMAND.test(t)) return null;
  const words = t.replace(new RegExp(`${PRIVACY_WHERE}$`, 'i'), '');
  const enabled = /\b(?:off|disable|stop|block|deny)\b/i.test(words)
    ? false
    : /\b(?:on|enable|allow)\b/i.test(words)
      ? true
      : null;
  if (enabled === null) return null;
  const id = /\b(?:camera|webcam)\b/i.test(words) ? 'camera-access' : 'location-access';
  return { tool: 'systemSettings', action: 'setConfirmed', params: { id, enabled } };
}
/**
 * "turn on dark mode", "set volume to 30", "mute", "turn off bluetooth", "volume 30 aaki vidu": an imperative that
 * changes a Windows setting. Questions ("how do I turn on bluetooth") and "open ... settings" are not matched.
 */
export function settingsChangeTask(message) {
  const t = commandText(message);
  if (!t || t.length > 200 || /\b(?:open|launch)\b/i.test(t)) return false;
  if (PRIVACY_COMMAND.test(t)) return true;
  const noun = new RegExp(`\\b${SETTING_NOUN}\\b`, 'i');
  const found = noun.exec(t);
  // A request that names an application ("volume to 50 in vlc", "mute spotify") is that app's own control, not the
  // system setting: leave it to the desktop loop.
  const GENERIC =
    /^(?:pc|laptop|computer|system|machine|device|windows|me|us|now|this|that|it|again|please|speakers?|headphones?|sound|audio|volume|screen|display|battery|ac|plugged|charger|charging|mains|power|wall)$/i;
  const namesApp = (tail) =>
    [
      ...tail.matchAll(
        /\b(?:in|inside|within|on|for|of|using|with)\s+(?:(?:my|the|this)\s+)?([a-z][\w.+#-]*)/gi,
      ),
    ].some((m) => !GENERIC.test(m[1]));
  if (
    /^(?:un)?mute\b/i.test(t) &&
    t
      .replace(/^(?:un)?mute\s*/i, '')
      .split(/\s+/)
      .filter(Boolean)
      .some(
        (w) =>
          !/^(?:the|my|this|sound|audio|volume|speakers?|microphone|mic|everything|pc|laptop|computer|system|it|now|please|on|for|me)$/i.test(
            w,
          ),
      )
  )
    return false;
  if (new RegExp(`^${SETTING_VERB}\\b`, 'i').test(t) && found)
    return !namesApp(t.slice(found.index + found[0].length));
  if (/^(?:dim|brighten)\b/i.test(t)) return !namesApp(t.replace(/^\w+/, ''));
  const make = t.match(
    /^make (?:it|the (?:screen|sound|volume|display)) (?:a bit |bit )?(?:louder|quieter|softer|brighter|dimmer|darker|lighter)\b/i,
  );
  if (make) return !namesApp(t.slice(make[0].length));
  // Tanglish: "bluetooth off pannu", "volume 30 aaki vidu", "dark mode on pannunga"
  return (
    !!found &&
    /\b(?:pannu|pannunga|pannungal|panni vidu|aaki vidu|aakku|vidu)\s*$/i.test(t) &&
    !namesApp(t.slice(found.index + found[0].length))
  );
}
const UPDATE_CHECK =
  /\b(?:check(?:ing)?\s+(?:for\s+)?(?:new\s+|windows\s+)?updates?|(?:windows\s+)?updates?\s+check)\b/i;
const SETTINGS_VERB =
  /\b(?:turn|switch|toggle|enable|disable|change|set|click|press|select|choose|check|uncheck|pause|resume|connect|disconnect|pair|unpair|remove|add|scan|start|stop|show|hide|increase|decrease|reset|apply|allow|block|pannu|pannunga|maathu|podu)\b/i;
/**
 * Windows Settings goals. "check for updates" / "windows update check pannu" -> the documented ms-settings action that starts a
 * scan. "open windows update settings update check", "open bluetooth settings turn on bluetooth" -> the grounded desktop loop on
 * the Settings app (every change asks for confirmation). Questions and install/driver requests are not matched.
 */
export function settingsDesktopTask(message) {
  const text = String(message || '')
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+/g, ' ');
  if (
    !text ||
    text.length > 300 ||
    /^(?:how|what|why|when|where|which|who|explain|describe|tell me|is|are|does|do i|should|can i)\b/i.test(
      text,
    )
  )
    return null;
  if (
    UPDATE_CHECK.test(text) &&
    !/\b(?:install|download|uninstall|driver|drivers|app|apps|store|chrome|vlc|winget)\b/i.test(
      text,
    ) &&
    /\b(?:windows|update|updates|settings|pannu|pannunga|check)\b/i.test(text)
  )
    return {
      call: {
        tool: 'app',
        action: 'openApp',
        params: { query: 'check for updates' },
      },
    };
  const m = text.match(
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:open|go to|launch)\s+(?:the\s+|my\s+)?(windows update(?: settings?)?|[a-z][\w&-]*(?: [a-z][\w&-]*){0,3}? settings?|settings)\s*(?:,|\band then\b|\band\b|\bthen\b|\bla\b|\bpage\b)?\s+(.{3,200})$/i,
  );
  if (!m || !SETTINGS_VERB.test(m[2])) return null;
  return {
    genericDesktop: {
      query: m[1].trim(),
      goal: m[2].trim(),
      task: text,
      settings: true,
    },
  };
}
/**
 * "open <app> <goal>" runs as an Astra task: open the app - installing it through a validated provider (with your
 * approval) when it is missing - and then reach the goal in the grounded desktop loop, or through a documented deep
 * link when the app has one (AppIntents.js). Closing, Settings pages and Calculator keep their dedicated flows.
 */
function astraGoalTask(desktop, text) {
  if (
    !desktop?.goal ||
    desktop.closeOnly ||
    desktop.settings ||
    /^(?:windows\s+)?(?:calculator|calc)$/i.test(desktop.query) ||
    /\b(?:settings?|control panel|file explorer|explorer)\b/i.test(desktop.query)
  )
    return null;
  return {
    requiresTools: true,
    requiresUI: true,
    astra: {
      app: desktop.query,
      steps: [{ op: 'goal', goal: desktop.goal }],
      install: true,
      task: text,
      rules: true,
    },
  };
}
const DOCUMENT_REQUEST =
  /\b(?:create|make|generate|prepare|build|write|draft|produce|export|convert)\b[^.?!\n]{0,60}?\b(?:pdf|word|docx?|excel|xlsx|csv|powerpoint|pptx?|slides?|presentation|document|report|resume|cv|spreadsheet|summary)\b/i;
/** Tool-first admission for desktop actions. This never evaluates user expressions. */
export function computerTask(message) {
  const text = String(message || '').trim();
  // A command quoted or cited as an example / test ("\"open notepad\" போன்ற கட்டளைகளுக்கு ... வருகிறதா") is a
  // question about the command, never an instruction to run it.
  if (isCommandReference(text)) return null;
  const software = softwareTask(text);
  if (software) return { requiresTools: true, requiresSoftware: true, software };
  const browser = browserTask(text);
  if (browser) return { requiresTools: true, requiresBrowser: true, call: browser };
  const calculation = calculatorTask(text);
  if (calculation) return calculation;
  // "open vlc … play jailer 2 from Downloads": find the file and open it in that app (verified native launch path). Checked
  // before folders, because the folder only says where the file is.
  // Only when the request points at a file (a folder/location, a path or extension, or a media noun); "open spotify and
  // play some jazz" is a goal inside the app, not a file, and keeps the UI path.
  const playTarget = compoundAppTask(text);
  if (playTarget?.play && namesAFile(playTarget.query, playTarget.app))
    return { requiresTools: true, requiresTarget: true, compound: playTarget };
  // Drives and folders ("open D drive", "list drives", "open desktop", folder sizes).
  const explorer = explorerTask(text);
  if (explorer) return { requiresTools: true, explorer };
  if (/^open settings and show bluetooth[.!]?$/i.test(text))
    return {
      requiresTools: true,
      call: {
        tool: 'app',
        action: 'openApp',
        params: { query: 'Bluetooth Settings' },
      },
    };
  const compound = compoundAppTask(text);
  // Concrete file/URL targets keep the existing verified launch path. UI goals
  // such as opening a network-stream dialog go through the generic UI loop.
  if (
    compound &&
    (!genericDesktopTask(text) ||
      /^(?:[A-Za-z]:[\\/]|https?:\/\/)|\.[a-z0-9]{2,5}$/i.test(compound.query))
  )
    return { requiresTools: true, requiresTarget: true, compound };
  // Troubleshooting context is not itself an instruction to mutate the desktop.
  if (
    /^(?:it|this|that|the (?:problem|issue))\s+(?:started|happened|appeared|occurred|was|is)\b/i.test(
      text,
    ) &&
    !/\b(?:please|can you|could you)\b/i.test(text)
  )
    return null;
  if (
    /^(?:explain|describe|what is (?:a|an)|how (?:do I|can I|to)|write (?:an? )?(?:essay|story|poem|example|tutorial))\b/i.test(
      text,
    )
  )
    return null;
  if (settingsChangeTask(text)) {
    const call = privacySettingCall(text);
    return { requiresTools: true, requiresSettings: true, ...(call ? { call } : {}) };
  }
  // Multi-step application tasks (install if missing -> open -> type/compose -> save to a path -> other goals).
  const settingsGoal = settingsDesktopTask(text);
  if (settingsGoal?.call) return { requiresTools: true, call: settingsGoal.call };
  if (settingsGoal?.genericDesktop)
    return {
      requiresTools: true,
      requiresUI: true,
      genericDesktop: settingsGoal.genericDesktop,
    };
  const implicitDesktop = genericDesktopTask(text);
  if (implicitDesktop?.implicitGoal)
    return (
      astraGoalTask(implicitDesktop, text) || {
        requiresTools: true,
        requiresUI: true,
        genericDesktop: implicitDesktop,
      }
    );
  const astra = astraTask(text);
  if (astra) return { requiresTools: true, requiresUI: true, astra };
  // Notepad++ and other "notepad+..." editors are different applications from Windows Notepad.
  if (/\bnotepad\b(?!\s*\+)/i.test(text) && /\b(?:type|write|enter)\b/i.test(text)) {
    const match = text.match(
      /\b(?:type|write|enter)\s+([\s\S]+?)(?:\s+(?:in|into|using)\s+(?:the\s+)?notepad)?$/i,
    );
    if (match) {
      let value = match[1].trim();
      if (/^(["']).*\1$/s.test(value)) value = value.slice(1, -1);
      return {
        requiresTools: true,
        requiresUI: true,
        call: {
          tool: 'uiAutomation',
          action: 'typeInNotepad',
          params: { text: value },
        },
      };
    }
  }
  const desktop = genericDesktopTask(text);
  if (desktop)
    return (
      astraGoalTask(desktop, text) || {
        requiresTools: true,
        requiresUI: true,
        genericDesktop: desktop,
      }
    );
  // Free-form wording that names an installed app in an action context enters the same verified desktop loop.
  const freeform = freeformDesktopTask(text);
  if (freeform) return { requiresTools: true, requiresUI: true, genericDesktop: freeform };
  const launch = appLaunchTask(text);
  if (launch) return { requiresTools: true, call: launch };
  if (
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:click|double.click|press|paste|scroll|drag|minimize|maximize|close|type)\b/i.test(
      text,
    )
  )
    return { requiresTools: true, requiresUI: true };
  // "Create a PDF with the skills from resume.pdf", "make a Word report": the document engine writes
  // files. Desktop automation only when an app (matched above), drive, folder or the desktop is named.
  if (
    DOCUMENT_REQUEST.test(text) &&
    !/[A-Za-z]:[\\/]|\b(?:desktop|folders?|directory|drives?)\b/i.test(text)
  )
    return null;
  const action =
    /\b(?:open|launch|start|run|close|click|double.click|type|write|create|edit|set|adjust|update|paste|press|select|scroll|drag|move|resize|minimize|maximize|switch|save|delete|rename|copy|install|uninstall|change|enable|disable|refresh|read|list|show|get|check|inspect|find|search|running|installed|current|my)\b/i;
  const target =
    /\b(?:apps?|applications?|programs?|windows?|desktop|calculator|notepad|chrome|edge|vscode|vs code|visual studio code|files?|folders?|directories|directory|projects?|settings|buttons?|screen|computer|pc|disks?|drives?|cpu|ram|memory|processes|process|network|wifi|clipboard|taskbar|volume|brightness|bluetooth)\b|[A-Za-z]:\\|\.(?:txt|docx|pdf|xlsx|csv|pptx|json|png|jpg)\b/i;
  return action.test(text) && target.test(text)
    ? {
        requiresTools: true,
        requiresUI: /\b(?:click|type|paste|press|scroll|drag|window|desktop|button)\b/i.test(text),
      }
    : null;
}
export function currentToolEvidence(history) {
  let start = -1;
  for (let i = 0; i < history.length; i++) if (history[i]?.role === 'user') start = i;
  return history
    .slice(start + 1)
    .filter((h) => h?.role === 'tool')
    .map((h) => {
      try {
        return {
          ...JSON.parse(h.content),
          toolName: h.tool_name,
          toolCallId: JSON.parse(h.content).toolCallId || h.tool_call_id,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
export function executionOnlyReply(task, evidence) {
  const last = evidence.at(-1);
  if (!last)
    return 'No verified action could be selected for this request. Name the application and the action you want; no computer action was performed.';
  if (last.needsConfirmation)
    return last.confirmationMessage || 'Execution is waiting for your confirmation.';
  if (last.needsAppChoice)
    return last.choiceMessage || 'Execution is waiting for you to choose an application.';
  if (last.success !== true)
    return last.error?.message || 'The computer action failed or was blocked.';
  if (task.requiresTarget) {
    const resolved = evidence.findLast(
      (e) =>
        e.toolName === 'app_resolveTarget' &&
        e.success &&
        e.data?.query === task.compound.query &&
        e.data?.status === 'TARGET_RESOLVED',
    );
    const opened = evidence.findLast(
      (e) =>
        e.toolName === 'app_openWithTarget' &&
        e.success &&
        targetEvidence(e.data, resolved?.data?.target, task.compound.app),
    );
    if (!opened) return 'The requested application target has not been opened and verified.';
    return opened.data.message || 'The requested target is open in the application.';
  }
  if (
    task.requiresSettings &&
    !evidence.some(
      (e) =>
        e.success &&
        /^systemSettings_set/.test(e.toolName || '') &&
        e.data?.verification?.status === 'verified',
    )
  )
    return 'The Windows setting change has not been verified.';
  if (
    task.requiresBrowser &&
    !(last.toolName?.startsWith('browser_') && last.data?.verification?.status === 'verified')
  )
    return 'The browser goal has not been verified.';
  if (
    task.requiresUI &&
    !evidence.some(
      (e) =>
        e.success &&
        e.data?.verification?.status === 'verified' &&
        e.toolName?.startsWith('uiAutomation_'),
    )
  )
    return 'Execution blocked: the application opened, but the requested UI action has not been performed or verified.';
  return last.data?.message || `Tool result: ${JSON.stringify(last.data ?? {}).slice(0, 12000)}`;
}
