export function isAppBusy(state = {}, { hidden = false } = {}) {
  if (!state || typeof state !== 'object') return Boolean(hidden);
  const hasGeneratingChats =
    state.generatingChats &&
    typeof state.generatingChats === 'object' &&
    Object.keys(state.generatingChats).length > 0;
  return Boolean(
    hidden ||
      state.isGenerating ||
      hasGeneratingChats ||
      state.isUploadingAttachments ||
      state.isUploadingDocs,
  );
}
