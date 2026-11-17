import path from 'node:path';
import { config } from '../../config.js';
import { createBlackboard, post, setFocus, syncFromAgentState } from './Blackboard.js';
import { createBlackboardStore } from './BlackboardStore.js';

/** Default location, next to agent-checkpoints (see CheckpointStore.js). */
export const defaultBlackboardStore = () =>
  createBlackboardStore(path.join(config.appDataPath, 'storage', 'agent-blackboards'));

const clip = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * Wiring step W1: one Blackboard per orchestrator session, kept in step with AgentState.
 *
 * The board is a *projection*. AgentState / ExecutionController stay the only execution authority, and
 * this observer is fail-open: if the board cannot be written, execution continues unchanged and one
 * `blackboard_error` is logged (unlike checkpoints, which fail closed because recovery depends on them).
 *
 * Only metadata is recorded: the task text (clipped, secrets redacted by Blackboard.post), routing,
 * tool + action + success/error code per step, and the final summary. No tool data or field values.
 *
 * @param {object} input
 * @param {{save:Function, load:Function}|null} input.store null disables the board (e.g. in-memory runs)
 * @param {() => object} input.getState returns the controller's current AgentState
 * @param {string} input.task
 * @param {(type:string, payload:object)=>void} [input.log]
 * @param {boolean} [input.resume] load the existing board for this session if one exists
 * @param {'orchestrator'|'chat'} [input.source] which execution mode produced the board
 * @returns {{observe:(event:{type:string,payload:any})=>void, readonly board:object|null}}
 */
export function attachSessionBlackboard({
  store,
  getState,
  task,
  log = () => {},
  resume = false,
  source = 'orchestrator',
}) {
  let board = null;
  let disabled = !store;
  const owner = () => getState()?.ownerId;
  const fail = (error) => {
    if (disabled) return;
    disabled = true;
    board = null;
    log('blackboard_error', { message: clip(error?.message, 300), code: error?.code || null });
  };
  const persist = () => store.save(board);
  const write = (fn) => {
    if (disabled) return;
    try {
      board = fn(board);
      persist();
    } catch (error) {
      fail(error);
    }
  };
  const init = () => {
    if (disabled || board) return;
    const state = getState();
    if (!state) return; // controller not built yet (resume): try again on the next event
    // Boards are owner-isolated; an anonymous session has nobody to isolate it for, so it gets none.
    if (state.ownerId === null || state.ownerId === undefined) {
      disabled = true;
      return;
    }
    try {
      if (resume) {
        try {
          board = store.load(state.sessionId, state.ownerId);
        } catch (error) {
          if (error.status !== 404) throw error;
          // "Not found" also covers another owner's board: never overwrite it with a new one.
          const existing = store.ownerOf?.(state.sessionId);
          if (existing !== null && existing !== undefined && existing !== String(state.ownerId)) {
            disabled = true;
            return;
          }
        }
      }
      if (!board) {
        const ownerId = state.ownerId;
        board = createBlackboard({ taskId: state.sessionId, ownerId });
        board = post(
          board,
          'requests',
          { task: clip(task ?? state.task, 1500), source },
          { agent: 'HostAgent', ownerId },
        );
        board = setFocus(board, { agent: 'HostAgent', app: null }, { ownerId });
      }
      board = syncFromAgentState(board, state);
      persist();
    } catch (error) {
      fail(error);
    }
  };

  const observe = (event) => {
    if (disabled) return;
    init();
    if (disabled || !event) return;
    const ownerId = owner();
    switch (event.type) {
      case 'state_transition':
        write((b) => syncFromAgentState(b, getState()));
        break;
      case 'router_decision':
        write((b) =>
          post(
            b,
            'notes',
            {
              routedTo: clip(event.payload?.taskType, 60),
              mode: clip(event.payload?.mode, 20),
              via: clip(event.payload?.via, 20),
            },
            { agent: 'HostAgent', ownerId },
          ),
        );
        break;
      case 'step_result': {
        // Chat relays carry the step's tool/action on the event (they send no attempts).
        const request = event.request || getState()?.attempts?.at(-1)?.request || {};
        const payload = event.payload || {};
        write((b) =>
          post(
            setFocus(b, { agent: 'AppAgent', app: b.focus.app }, { ownerId }),
            'trajectories',
            {
              stepIndex: Number.isInteger(payload.stepIndex) ? payload.stepIndex : null,
              tool: clip(request.tool, 60),
              action: clip(request.action, 60),
              success: payload.success === true,
              needsConfirmation: payload.needsConfirmation === true,
              code: payload.error?.code ? clip(payload.error.code, 60) : null,
            },
            { agent: 'AppAgent', ownerId },
          ),
        );
        break;
      }
      case 'final': {
        const p = event.payload || {};
        write((b) =>
          syncFromAgentState(
            post(
              setFocus(b, { agent: 'HostAgent', app: null }, { ownerId }),
              p.success === true ? 'results' : 'errors',
              {
                success: p.success === true,
                phase: clip(p.phase, 30),
                stopped: clip(p.stopped, 60),
                summary: clip(p.summary, 500),
                stepCount: Number.isInteger(p.stepCount) ? p.stepCount : null,
                retryCount: Number.isInteger(p.retryCount) ? p.retryCount : null,
              },
              { agent: 'HostAgent', ownerId },
            ),
            getState(),
          ),
        );
        break;
      }
      default:
        break;
    }
  };
  return {
    observe,
    get board() {
      return board;
    },
  };
}
