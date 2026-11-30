import React, { useEffect } from 'react';
import { ChevronDown, Moon, SquarePen, Sun } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import WindowControls from '../components/WindowControls.jsx';

/**
 * Header of the chat card (it replaces the old top bar on the chat page): the chat's title, the
 * agent picker, the light/dark switch for the chat, new chat and, in the desktop app, the window
 * controls. Dragging an empty part of the header moves the window, as the top bar did.
 */
export default function ChatHeader({ theme = 'light', onToggleTheme }) {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const conversations = useAppStore((state) => state.conversations);
  const createChat = useAppStore((state) => state.createChat);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const windowMode = useAppStore((state) => state.windowMode);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const setTranscriptWidth = useAppStore((state) => state.setTranscriptWidth);
  const title =
    (activeChatId && (conversations || []).find((chat) => chat.id === activeChatId)?.title) ||
    'New chat';

  // The model list feeds the composer's model picker; the top bar used to load it.
  useEffect(() => {
    fetchModels?.();
  }, [fetchModels]);

  const startDrag = (event) => {
    const target = event.target;
    if (
      windowMode === 'full' ||
      !window.electronAPI?.dragStart ||
      target.closest('select, button, input, a')
    )
      return;
    window.electronAPI.dragStart();
    const onMove = () => window.electronAPI.dragMove();
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.electronAPI.dragEnd();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const dark = theme === 'dark';

  return (
    <header
      onMouseDown={startDrag}
      className={`mm-hdr flex h-16 shrink-0 items-center gap-2.5 border-b px-5 select-none ${windowMode === 'full' ? '' : 'cursor-move'}`}
    >
      <h1 className="mm-title min-w-0 flex-1 truncate text-[17px] font-semibold" title={title}>
        {title}
      </h1>

      <label className="relative flex items-center">
        <span className="sr-only">Transcript width</span>
        <select
          value={transcriptWidth}
          onChange={(event) => setTranscriptWidth(event.target.value)}
          className="mm-field h-10 cursor-pointer appearance-none rounded-xl border pl-3.5 pr-9 text-[13px] font-medium"
          title="Transcript width: Wide, Normal, or Narrow"
          aria-label="Transcript width"
        >
          <option value="wide">Wide</option>
          <option value="normal">Normal</option>
          <option value="narrow">Narrow</option>
        </select>
        <ChevronDown size={15} className="mm-faint pointer-events-none absolute right-3" />
      </label>

      <button
        type="button"
        className="mm-ibtn flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border cursor-pointer"
        onClick={onToggleTheme}
        aria-pressed={dark}
        title={dark ? 'Switch the chat to light' : 'Switch the chat to dark'}
        aria-label={dark ? 'Switch the chat to light' : 'Switch the chat to dark'}
      >
        {dark ? <Sun size={17} /> : <Moon size={17} />}
      </button>
      <button
        type="button"
        className="mm-ibtn flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border cursor-pointer"
        onClick={() => createChat()}
        title="New chat"
        aria-label="New chat"
      >
        <SquarePen size={17} />
      </button>
      {window.electronAPI && (
        <div className="mm-wincontrols ml-1 flex items-center">
          <WindowControls />
        </div>
      )}
    </header>
  );
}
