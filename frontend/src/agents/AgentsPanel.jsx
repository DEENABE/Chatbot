import React, { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowRight,
  BarChart3,
  Bot,
  Code2,
  Cpu,
  FileText,
  MonitorCog,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';

const CUSTOM_AGENTS_STORAGE_KEY = 'chanakya-custom-agents-v1';

const CATEGORIES = [
  'All Agents',
  'Productivity',
  'Development',
  'IT Support',
  'Document',
  'Custom',
];

const BUILT_IN_AGENTS = [
  {
    id: 'research-agent',
    name: 'Research Agent',
    category: 'Productivity',
    description: 'Deep research & structured analysis with citations, executive takeaways, and comparisons.',
    icon: Search,
    color: '#6366f1',
    bgClass: 'from-indigo-500/25 to-blue-500/20 border-indigo-400/35 text-indigo-300',
    bgClassLight: 'from-indigo-100 to-blue-100 border-indigo-200 text-indigo-600',
    badge: 'Local RAG',
    action: 'prompt',
    starterPrompt:
      'Act as a Research Agent. Conduct a thorough, structured analysis with executive summary, key findings, trade-offs, and actionable recommendations on: ',
  },
  {
    id: 'coder-agent',
    name: 'Coder Agent',
    category: 'Development',
    description: 'Plan, write, test & verify code across your local repository with automated diffs.',
    icon: Code2,
    color: '#3b82f6',
    bgClass: 'from-blue-500/25 to-cyan-500/20 border-blue-400/35 text-blue-300',
    bgClassLight: 'from-blue-100 to-cyan-100 border-blue-200 text-blue-600',
    badge: 'Dev Studio',
    action: 'coding',
  },
  {
    id: 'windows-agent',
    name: 'Windows Agent',
    category: 'IT Support',
    description: 'Troubleshoot, repair & automate Windows settings, apps, and system diagnostics safely.',
    icon: MonitorCog,
    color: '#06b6d4',
    bgClass: 'from-cyan-500/25 to-sky-500/20 border-cyan-400/35 text-cyan-300',
    bgClassLight: 'from-cyan-100 to-sky-100 border-cyan-200 text-cyan-600',
    badge: 'Auto-Repair',
    action: 'windows',
  },
  {
    id: 'document-agent',
    name: 'Document Agent',
    category: 'Document',
    description: 'Read, analyze & generate Word, PDF, Excel, and PowerPoint documents locally.',
    icon: FileText,
    color: '#10b981',
    bgClass: 'from-emerald-500/25 to-teal-500/20 border-emerald-400/35 text-emerald-300',
    bgClassLight: 'from-emerald-100 to-teal-100 border-emerald-200 text-emerald-600',
    badge: 'Doc Intel',
    action: 'documents',
  },
  {
    id: 'data-analyst',
    name: 'Data Analyst',
    category: 'Productivity',
    description: 'Analyze spreadsheets, compute KPIs, spot anomalies, and generate visual charts & reports.',
    icon: BarChart3,
    color: '#f59e0b',
    bgClass: 'from-amber-500/25 to-orange-500/20 border-amber-400/35 text-amber-300',
    bgClassLight: 'from-amber-100 to-orange-100 border-amber-200 text-amber-600',
    badge: 'Charts & KPIs',
    action: 'prompt',
    starterPrompt:
      'Act as an Enterprise Data Analyst. Analyze my uploaded spreadsheet or dataset, highlight key trends, anomalies, summary statistics, and present clean tables and chart insights: ',
  },
  {
    id: 'multi-model-agent',
    name: 'Multi-Model Agent',
    category: 'Development',
    description: 'Orchestrate specialized local Ollama models for reasoning, coding, vision, and synthesis.',
    icon: Cpu,
    color: '#8b5cf6',
    bgClass: 'from-violet-500/25 to-purple-500/20 border-violet-400/35 text-violet-300',
    bgClassLight: 'from-violet-100 to-purple-100 border-violet-200 text-violet-600',
    badge: 'Local LLMs',
    action: 'prompt',
    starterPrompt:
      'Analyze this problem from multiple angles (technical architecture, risks, step-by-step plan, and verification checklist): ',
  },
];

function loadCustomAgents() {
  try {
    const raw = window.localStorage?.getItem(CUSTOM_AGENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCustomAgents(list) {
  try {
    window.localStorage?.setItem(CUSTOM_AGENTS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* ignore storage quota errors */
  }
}

/**
 * Specialized AI Agents Hub:
 * - Category filters (All Agents, Productivity, Development, IT Support, Document, Custom)
 * - 6 Enterprise Built-in Agents wired to real local features (Chat, Coding Agent, Auto-Repair, Knowledge Base)
 * - "+ Create Agent" modal to create and persist custom local agent presets
 */
export default function AgentsPanel() {
  const isDark = useAppStore((state) => state.settings.theme === 'dark');
  const createChat = useAppStore((state) => state.createChat);
  const setInputText = useAppStore((state) => state.setInputText);
  const setAutoRepairMode = useAppStore((state) => state.setAutoRepairMode);
  const models = useAppStore((state) => state.models);

  const setTab = useNavStore((state) => state.setTab);
  const openWorkspace = useNavStore((state) => state.openWorkspace);

  const [category, setCategory] = useState('All Agents');
  const [customAgents, setCustomAgents] = useState(() => loadCustomAgents());
  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState({
    name: '',
    category: 'Productivity',
    description: '',
    starterPrompt: '',
  });

  useEffect(() => {
    saveCustomAgents(customAgents);
  }, [customAgents]);

  const allAgents = useMemo(() => {
    const mappedCustom = customAgents.map((item) => ({
      ...item,
      isCustom: true,
      icon: Sparkles,
      bgClass: 'from-fuchsia-500/25 to-violet-500/20 border-fuchsia-400/35 text-fuchsia-300',
      bgClassLight: 'from-fuchsia-100 to-violet-100 border-fuchsia-200 text-fuchsia-600',
      badge: 'Custom',
      action: 'prompt',
    }));
    return [...BUILT_IN_AGENTS, ...mappedCustom];
  }, [customAgents]);

  const visibleAgents = useMemo(() => {
    if (category === 'All Agents') return allAgents;
    if (category === 'Custom') return allAgents.filter((a) => a.isCustom);
    return allAgents.filter((a) => a.category === category);
  }, [allAgents, category]);

  const launchAgent = (agent) => {
    if (agent.action === 'coding') {
      setTab('coding');
      return;
    }
    if (agent.action === 'documents') {
      openWorkspace('knowledge');
      return;
    }
    if (agent.action === 'windows') {
      createChat();
      setAutoRepairMode?.(true);
      setTab('chat');
      return;
    }
    createChat();
    setAutoRepairMode?.(false);
    setInputText(agent.starterPrompt || '');
    setTab('chat');
  };

  const handleCreateAgent = (e) => {
    e.preventDefault();
    if (!draft.name.trim()) return;
    const next = {
      id: `custom-${Date.now()}`,
      name: draft.name.trim(),
      category: draft.category || 'Custom',
      description: draft.description.trim() || 'Custom local enterprise assistant workflow.',
      starterPrompt: draft.starterPrompt.trim() || `Act as ${draft.name.trim()}. `,
    };
    setCustomAgents((prev) => [next, ...prev]);
    setDraft({ name: '', category: 'Productivity', description: '', starterPrompt: '' });
    setModalOpen(false);
    setCategory('All Agents');
  };

  const deleteCustomAgent = (id) => {
    setCustomAgents((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <div className="h-full w-full overflow-y-auto px-4 py-5 sm:px-7 select-none">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-8">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="ch-brand-mark mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl">
              <Bot size={20} />
            </span>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
                AI Agents
              </h1>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                Specialized local AI agents for enterprise productivity — running 100% offline with{' '}
                {models.length || 'local'} Ollama model{models.length === 1 ? '' : 's'}.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="ch-btn-gradient inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold cursor-pointer"
          >
            <Plus size={14} />
            <span>Create Agent</span>
          </button>
        </div>

        {/* Category Filter Tabs */}
        <div
          role="tablist"
          aria-label="Agent categories"
          className="flex flex-wrap items-center gap-1.5"
        >
          {CATEGORIES.map((cat) => {
            const active = category === cat;
            const count =
              cat === 'All Agents'
                ? allAgents.length
                : cat === 'Custom'
                  ? customAgents.length
                  : allAgents.filter((a) => a.category === cat).length;
            return (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCategory(cat)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  active ? 'ch-btn-gradient' : 'app-pill'
                }`}
              >
                <span>{cat}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                    active ? 'bg-white/20 text-white' : 'bg-[var(--bg-surface-subtle)] text-[var(--text-muted)]'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Agent Cards Grid */}
        {visibleAgents.length === 0 ? (
          <div className="ch-cosmic-card flex flex-col items-center justify-center rounded-2xl p-10 text-center">
            <Sparkles size={26} className="mb-2.5 text-[var(--accent-indigo-hover)] opacity-75" />
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              No custom agents yet
            </div>
            <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
              Create your own specialized local agent with a reusable instruction prompt for one-click launching.
            </p>
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="ch-btn-gradient mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold cursor-pointer"
            >
              <Plus size={14} />
              Create Your First Agent
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {visibleAgents.map((agent, idx) => {
              const Icon = agent.icon || Bot;
              return (
                <motion.div
                  key={agent.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: idx * 0.03, duration: 0.24 }}
                  className="ch-cosmic-card ch-cosmic-card-interactive group flex flex-col justify-between rounded-2xl p-5"
                >
                  <div>
                    <div className="mb-3.5 flex items-start justify-between gap-2">
                      <span
                        className={`flex h-11 w-11 items-center justify-center rounded-xl border bg-gradient-to-br transition-transform duration-200 group-hover:scale-105 ${
                          isDark ? agent.bgClass : agent.bgClassLight
                        }`}
                      >
                        <Icon size={20} />
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--text-muted)]">
                          {agent.badge}
                        </span>
                        {agent.isCustom && (
                          <button
                            type="button"
                            onClick={() => deleteCustomAgent(agent.id)}
                            aria-label={`Delete ${agent.name}`}
                            title="Delete custom agent"
                            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-[var(--status-danger)] cursor-pointer"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </div>

                    <h3 className="text-[15px] font-bold tracking-tight text-[var(--text-primary)]">
                      {agent.name}
                    </h3>
                    <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-muted)]">
                      {agent.description}
                    </p>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
                    <span className="text-[10.5px] font-medium text-[var(--text-faint)]">
                      {agent.category}
                    </span>
                    <button
                      type="button"
                      onClick={() => launchAgent(agent)}
                      className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-3 py-1 text-[11.5px] font-semibold text-[var(--accent-indigo-hover)] transition-all hover:bg-[var(--accent-indigo)] hover:text-white cursor-pointer"
                    >
                      <span>Launch</span>
                      <ArrowRight size={12} className="transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      {/* Create Custom Agent Modal */}
      <AnimatePresence>
        {modalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
            onClick={() => setModalOpen(false)}
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 8 }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreateAgent}
              className="ch-cosmic-card w-full max-w-md rounded-3xl p-6 space-y-4"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="ch-brand-mark flex h-8 w-8 items-center justify-center rounded-xl">
                    <Sparkles size={15} />
                  </span>
                  <div>
                    <h2 className="text-sm font-bold text-[var(--text-primary)]">
                      Create Custom Agent
                    </h2>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Saved 100% locally on this device
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  aria-label="Close modal"
                  className="app-pill flex h-8 w-8 items-center justify-center rounded-full cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="space-y-3">
                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Agent Name
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={draft.name}
                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                    placeholder="e.g. Policy Reviewer"
                    className="ch-cosmic-input mt-1 h-9 w-full rounded-xl px-3 text-xs"
                  />
                </label>

                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Category
                  <select
                    value={draft.category}
                    onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value }))}
                    className="ch-cosmic-input mt-1 h-9 w-full rounded-xl px-3 text-xs cursor-pointer"
                  >
                    {CATEGORIES.filter((c) => c !== 'All Agents').map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Description
                  <input
                    type="text"
                    maxLength={140}
                    value={draft.description}
                    onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                    placeholder="What does this agent specialize in?"
                    className="ch-cosmic-input mt-1 h-9 w-full rounded-xl px-3 text-xs"
                  />
                </label>

                <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                  Starter Instruction / Prompt
                  <textarea
                    rows={3}
                    maxLength={800}
                    value={draft.starterPrompt}
                    onChange={(e) => setDraft((d) => ({ ...d, starterPrompt: e.target.value }))}
                    placeholder="e.g. Review the uploaded compliance document and list gaps with severity ratings..."
                    className="ch-cosmic-input mt-1 w-full rounded-xl px-3 py-2 text-xs leading-relaxed"
                  />
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="app-pill rounded-full px-4 py-2 text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="ch-btn-gradient rounded-full px-5 py-2 text-xs font-semibold cursor-pointer"
                >
                  Save Agent
                </button>
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
