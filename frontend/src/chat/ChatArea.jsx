import React, { Suspense } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import Welcome from './Welcome.jsx';
import MessageList from './MessageList.jsx';

const DocumentsPanel = React.lazy(() => import('../documents/DocumentsPanel.jsx'));
const MemoryPanel = React.lazy(() => import('../memory/MemoryPanel.jsx'));
const SystemMonitor = React.lazy(() => import('../dashboard/SystemMonitor.jsx'));
const AppPermissionsPanel = React.lazy(() => import('../apps/AppPermissionsPanel.jsx'));
const TranslatorPanel = React.lazy(() => import('../translator/TranslatorPanel.jsx'));
const WorkspacePanel = React.lazy(() => import('../workspace/WorkspacePanel.jsx'));
const TaskMonitor = React.lazy(() => import('../tasks/TaskMonitor.jsx'));

export default function ChatArea({ activeTab }) {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const sendMessage = useAppStore((state) => state.sendMessage);

  if (activeTab === 'documents') {
    return (
      <Suspense fallback={null}>
        <DocumentsPanel />
      </Suspense>
    );
  }

  if (activeTab === 'memories') {
    return (
      <Suspense fallback={null}>
        <MemoryPanel />
      </Suspense>
    );
  }

  if (activeTab === 'workspace') {
    return (
      <Suspense fallback={null}>
        <WorkspacePanel />
      </Suspense>
    );
  }

  if (activeTab === 'tasks') {
    return (
      <Suspense fallback={null}>
        <TaskMonitor />
      </Suspense>
    );
  }

  if (activeTab === 'apps') {
    return (
      <Suspense fallback={null}>
        <AppPermissionsPanel />
      </Suspense>
    );
  }

  if (activeTab === 'diagnostics') {
    return (
      <Suspense fallback={null}>
        <SystemMonitor />
      </Suspense>
    );
  }

  if (activeTab === 'translator') {
    return (
      <Suspense fallback={null}>
        <TranslatorPanel />
      </Suspense>
    );
  }

  return activeChatId || activeMessages.length > 0 ? (
    <MessageList />
  ) : (
    <Welcome onPrompt={(promptText) => sendMessage(promptText)} />
  );
}
