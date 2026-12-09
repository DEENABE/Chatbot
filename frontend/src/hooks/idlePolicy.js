/** How long the window may sit untouched before it shrinks back to the bubble. */
export const IDLE_COLLAPSE_MS = 3 * 60 * 1000;

/** How long a signed-in session may sit untouched with nothing running before automatic logout. */
export const IDLE_LOGOUT_MS = 5 * 60 * 1000;

/**
 * True whenever the assistant is actively running a query/task or waiting on an
 * in-flight user prompt (chat generation, background chat generation, coding
 * agent task, file/attachment upload, tool execution, software operation,
 * voice/OCR capture, background server task, or confirmation/choice modal).
 */
export function isAppBusy(state = {}, { hidden = false, extraBusy = false } = {}) {
  if (!state || typeof state !== 'object') return Boolean(hidden || extraBusy);
  const hasGeneratingChats =
    state.generatingChats &&
    typeof state.generatingChats === 'object' &&
    Object.keys(state.generatingChats).length > 0;
  return Boolean(
    hidden ||
      extraBusy ||
      state.isGenerating ||
      hasGeneratingChats ||
      state.isCodingBusy ||
      state.isUploadingAttachments ||
      state.isUploadingDocs ||
      state.uploadIndexing ||
      state.softwareOperation ||
      state.micListening ||
      state.avatarSpeaking ||
      state.isOcrProcessing ||
      state.isScreenRecording ||
      (Number(state.activeToolExecutions) || 0) > 0 ||
      (Number(state.activeOperations) || 0) > 0 ||
      (Array.isArray(state.pendingConfirmations) && state.pendingConfirmations.length > 0) ||
      (Array.isArray(state.pendingAppChoices) && state.pendingAppChoices.length > 0) ||
      (Array.isArray(state.pendingSoftwareChoices) && state.pendingSoftwareChoices.length > 0) ||
      state.ocrScreenshot,
  );
}

/**
 * Whether an idle window should now collapse to the bubble. Never while the
 * assistant is working or waiting on the user (a reply streaming in, an
 * approval prompt, a screen capture) or while the window is hidden/minimized —
 * collapsing then would pull the app out from under a task in progress.
 */
export function shouldCollapse({ idleMs, timeoutMs = IDLE_COLLAPSE_MS, busy = false }) {
  return !busy && idleMs >= timeoutMs;
}

/**
 * True only while the assistant is actively computing/streaming/recording/running tools —
 * intentionally excludes unattended human-waiting modals (confirmations, app/software choices,
 * static OCR crop) so an unattended desktop still logs out after IDLE_LOGOUT_MS.
 */
export function isAppActivelyWorking(state = {}, { extraBusy = false } = {}) {
  if (!state || typeof state !== 'object') return Boolean(extraBusy);
  const hasGeneratingChats =
    state.generatingChats &&
    typeof state.generatingChats === 'object' &&
    Object.keys(state.generatingChats).length > 0;
  return Boolean(
    extraBusy ||
      state.isGenerating ||
      hasGeneratingChats ||
      state.isCodingBusy ||
      state.isUploadingAttachments ||
      state.isUploadingDocs ||
      state.uploadIndexing ||
      state.softwareOperation ||
      state.micListening ||
      state.avatarSpeaking ||
      state.isOcrProcessing ||
      state.isScreenRecording ||
      (Number(state.activeToolExecutions) || 0) > 0 ||
      (Number(state.activeOperations) || 0) > 0,
  );
}

/**
 * Whether an idle signed-in session should now log out automatically (5 minutes
 * with no user interaction and no active work). Never while any operation is
 * running in the client or on the backend.
 */
export function shouldIdleLogout({
  idleMs,
  timeoutMs = IDLE_LOGOUT_MS,
  busy = false,
  signedIn = true,
}) {
  return Boolean(signedIn) && !busy && idleMs >= timeoutMs;
}
