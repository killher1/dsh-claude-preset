/**
 * Claude Code agent preset: replaces the deployment persona and the harness
 * identity line with the prompt this bundle ships, and shadows DeepSeek Harness
 * tools that have Claude Code equivalents on each bound agent's child scope
 * (`agent.ctx.tools.register`) while leaving DSH-only tools and sections intact.
 *
 * Why `agent.ctx` instead of the preset scope: every plugin inside
 * `preset-claude-code` shares one preset scope layer, so registering duplicate
 * tool names or `tool:*` prompt sections directly in `ctx` throws a same-layer
 * collision error. Every live `Agent` bound to this preset owns a child scope
 * `agent.ctx`, the nearest scope of DSH's scoped tool registry, where
 * registrations cleanly shadow the preset layer without altering DSH internals
 * or other presets.
 *
 * Web tools live in an `AgentToolRegistry` included by `@deepseek-ai/dsh-tool-web`
 * inside the preset, and each Agent sees them only while its model route is
 * ready. A plain agent-scope registration would offer them unconditionally, so
 * each Agent includes a gated source instead: it holds the shadowed definitions
 * and lists them only while the provider's registration is visible for that
 * Agent. `turn/start` refreshes that list before a step captures its tools.
 *
 * `complete` stays false on purpose. A complete section suppresses every other
 * section, including DSH-only capabilities (apply_patch, goal, schedule, jobs,
 * workflow, document) that Claude Code never had.
 * @module dsh-claude-preset
 */

import { CLAUDE_CODE_PROMPT } from './prompt-text.js';
import { SHADOWED_PROMPT_SECTIONS, TOOL_DESCRIPTION_BUILDERS } from './tool-descriptions.js';

/** Cordis plugin name. */
export const name = 'claude-code-prompt';

/** The prompt registry this row contributes to. */
export const inject = ['systemPrompt'];

const PRESET_ID = 'claude-code';

/**
 * Tools whose availability is decided per Agent by `@deepseek-ai/dsh-tool-web`,
 * so their shadow follows the provider's registration instead of a fixed one.
 */
const WEB_TOOL_NAMES = Object.freeze(['web_fetch', 'web_search']);

/** Attempts and spacing of the wait for a provider to register a Web tool for a new Agent. */
const WEB_RETRY_ATTEMPTS = 12;
const WEB_RETRY_MS = 250;

/** Safely invoke a Cordis disposer even if its owning scope has already unwound. */
function safeDispose(dispose) {
  if (typeof dispose !== 'function') return;
  try {
    dispose();
  } catch {
    // Scope may already be disposed during agent teardown or plugin reload.
  }
}

/**
 * A per-Agent tool source that lists its definitions only while folded in.
 * `getAll()` without a scope reports every definition, as inclusion validation
 * requires, and other scopes see nothing.
 * @param agent - the exact Agent whose scope includes this source.
 */
function createGatedSource(agent) {
  /** @type {Map<string, object>} */
  const definitions = new Map();
  let visible = new Set();
  const visibleFor = (scope) => scope === agent;

  return {
    get(name, scope) {
      if (scope !== undefined && (!visibleFor(scope) || !visible.has(name))) return undefined;
      return definitions.get(name);
    },
    getAll(scope) {
      const all = [...definitions.values()];
      if (scope === undefined) return all;
      return visibleFor(scope) ? all.filter((definition) => visible.has(definition.name)) : [];
    },
    /** The shadowed definition held for this name, listed or not. */
    definition(name) {
      return definitions.get(name);
    },
    /** Replace the definition held for its name. */
    set(definition) {
      definitions.set(definition.name, definition);
    },
    /** Fold every held name but the given list out of the Agent's view. */
    setVisible(names) {
      visible = new Set(names);
    },
  };
}

/**
 * Register the Claude Code prompt sections and scoped tool-description shadows.
 * @param ctx - an agent-scope context owned by the selected preset revision.
 */
export function apply(ctx) {
  // Empty text is dropped at render, so this only removes the harness identity line.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'harness:identity',
    order: ctx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'),
    text: '',
  }), 'claude-code-prompt.identity()');

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    // Literal prose: the text is shipped verbatim, so no {{variable}} scanning.
    text: CLAUDE_CODE_PROMPT,
    interpolate: false,
  }), 'claude-code-prompt.persona()');

  ctx.inject(['tools', 'agents', 'agentPresets'], (shadowCtx) => {
    /**
     * Map<Agent, {
     *   tools: Map<string, { baseDef, dispose }>,
     *   sections: Array<() => void>,
     *   web: { source, dispose, bases } | undefined,
     *   cleanupRegistered: boolean,
     * }>
     */
    const tracked = new Map();
    /** Background attempts left for Agents whose Web tools are not registered yet. */
    const webRetries = new Map();
    let disposed = false;
    let syncing = 0;
    let changeScheduled = false;
    let queue = Promise.resolve();

    const enqueue = (task) => {
      const run = queue.then(() => {
        if (disposed) return undefined;
        return task();
      });
      queue = run.catch(() => undefined);
      return run;
    };

    const withPresetKey = async (fn) => {
      const lease = await shadowCtx.agentPresets.acquireScope(PRESET_ID);
      try {
        if (disposed) return undefined;
        return await fn(lease.key);
      } finally {
        await lease[Symbol.asyncDispose]();
      }
    };

    const detachAgent = (agent) => {
      const entry = tracked.get(agent);
      if (entry === undefined) return;
      tracked.delete(agent);
      webRetries.delete(agent);
      for (const record of entry.tools.values()) safeDispose(record.dispose);
      entry.tools.clear();
      for (const disposeSection of entry.sections) safeDispose(disposeSection);
      entry.sections.length = 0;
      if (entry.web !== undefined) safeDispose(entry.web.dispose);
    };

    const applySections = (agent, entry) => {
      if (entry.sections.length > 0) return;
      for (const { name: sectionName, orderKey } of SHADOWED_PROMPT_SECTIONS) {
        try {
          const dispose = agent.ctx.systemPrompt.section({
            name: sectionName,
            order: shadowCtx.systemPrompt.getSectionOrder(orderKey),
            text: '',
          });
          entry.sections.push(dispose);
        } catch (error) {
          shadowCtx.logger.warn(`claude-code-prompt: failed to shadow section "${sectionName}": ${String(error)}`);
        }
      }
    };

    /**
     * Mirror the provider's per-Agent Web tool availability into the gated
     * source. Folding the source out makes the read return the provider's
     * registration rather than the shadow this source already holds.
     * @returns whether a Web tool is still absent for this Agent.
     */
    const syncWebShadows = (agent, entry, refresh = false) => {
      if (entry.web === undefined) return false;
      entry.web.source.setVisible([]);
      const visible = [];
      let pending = false;
      for (const toolName of WEB_TOOL_NAMES) {
        const buildDescription = TOOL_DESCRIPTION_BUILDERS[toolName];
        if (buildDescription === undefined) continue;
        const baseDef = shadowCtx.tools.get(toolName, agent);
        if (baseDef === undefined) {
          pending = true;
          continue;
        }
        const held = entry.web.source.definition(toolName);
        if (held === undefined || refresh || entry.web.bases.get(toolName) !== baseDef) {
          entry.web.source.set({
            ...baseDef,
            description: buildDescription(baseDef),
          });
          entry.web.bases.set(toolName, baseDef);
        }
        visible.push(toolName);
      }
      entry.web.source.setVisible(visible);
      return pending;
    };

    /** Re-check an Agent later, since its provider registers Web tools asynchronously. */
    const scheduleWebRetry = (agent) => {
      const attempt = (webRetries.get(agent) ?? 0) + 1;
      if (attempt > WEB_RETRY_ATTEMPTS) {
        webRetries.delete(agent);
        return;
      }
      webRetries.set(agent, attempt);
      setTimeout(() => {
        if (disposed || !tracked.has(agent)) {
          webRetries.delete(agent);
          return;
        }
        syncAgentInBackground(agent, 'on Web tool retry');
      }, WEB_RETRY_MS);
    };

    /** Re-sync one Agent in the serialized queue. */
    const syncAgentInBackground = (agent, reason) => {
      if (disposed) return;
      void enqueue(() => withPresetKey((key) => syncAgentsWithKey([agent], key))).catch((error) => {
        shadowCtx.logger.warn(`claude-code-prompt: failed to sync shadows ${reason}: ${String(error)}`);
      });
    };

    const syncAgentsWithKey = async (agents, presetKey, { refresh = false } = {}) => {
      if (disposed || presetKey === undefined) return;
      syncing++;
      try {
        for (const agent of agents) {
          if (disposed) return;
          if (shadowCtx.agentPresets.composedPreset(agent.ctx) !== PRESET_ID) {
            detachAgent(agent);
            continue;
          }
          let entry = tracked.get(agent);
          if (entry === undefined) {
            entry = { tools: new Map(), sections: [], web: undefined, cleanupRegistered: false };
            tracked.set(agent, entry);
          }
          if (!entry.cleanupRegistered) {
            entry.cleanupRegistered = true;
            try {
              agent.ctx.effect(() => () => {
                tracked.delete(agent);
                webRetries.delete(agent);
              }, 'claude-code-prompt.agent-cleanup');
            } catch {
              // Ignore if agent.ctx is already tearing down.
              detachAgent(agent);
              continue;
            }
          }
          if (entry.web === undefined) {
            try {
              const source = createGatedSource(agent);
              entry.web = { source, dispose: agent.ctx.tools.include(source), bases: new Map() };
            } catch (error) {
              shadowCtx.logger.warn(`claude-code-prompt: cannot include Web tool shadows (Session ${agent.id}): ${String(error)}`);
            }
          }
          applySections(agent, entry);
          for (const [toolName, buildDescription] of Object.entries(TOOL_DESCRIPTION_BUILDERS)) {
            if (WEB_TOOL_NAMES.includes(toolName)) continue;
            const baseDef = shadowCtx.tools.get(toolName, presetKey);
            const prev = entry.tools.get(toolName);
            if (prev !== undefined && prev.baseDef === baseDef) continue;
            if (prev !== undefined) {
              safeDispose(prev.dispose);
              entry.tools.delete(toolName);
            }
            if (baseDef !== undefined) {
              const shadowedDef = {
                ...baseDef,
                description: buildDescription(baseDef),
              };
              const dispose = agent.ctx.tools.register(shadowedDef);
              entry.tools.set(toolName, { baseDef, dispose });
            }
          }
          if (syncWebShadows(agent, entry, refresh)) scheduleWebRetry(agent);
          else webRetries.delete(agent);
        }
      } finally {
        syncing--;
      }
    };

    /** Re-sync every tracked Agent, dropping those that left this preset. */
    const syncTrackedInBackground = (reason, options = {}) => {
      if (disposed || tracked.size === 0) return;
      const remaining = [];
      syncing++;
      try {
        for (const agent of [...tracked.keys()]) {
          if (shadowCtx.agentPresets.composedPreset(agent.ctx) !== PRESET_ID) {
            detachAgent(agent);
          } else {
            remaining.push(agent);
          }
        }
      } finally {
        syncing--;
      }
      if (remaining.length === 0) return;
      void enqueue(() => withPresetKey((key) => syncAgentsWithKey(remaining, key, options))).catch((error) => {
        shadowCtx.logger.warn(`claude-code-prompt: failed to sync shadows ${reason}: ${String(error)}`);
      });
    };

    shadowCtx.on('agent/created', async ({ agent }) => {
      await enqueue(() => withPresetKey((key) => syncAgentsWithKey([agent], key, { refresh: true })));
    });

    shadowCtx.on('session/event', (session, event) => {
      if (disposed) return;
      const type = event?.type;
      if (type === 'turn/start') {
        // Runs before a step captures its tool declarations.
        const agent = shadowCtx.agents.get(session.id);
        const entry = agent === undefined ? undefined : tracked.get(agent);
        if (agent === undefined || entry === undefined) return;
        try {
          if (syncWebShadows(agent, entry)) scheduleWebRetry(agent);
        } catch (error) {
          shadowCtx.logger.warn(`claude-code-prompt: failed to refresh Web shadows: ${String(error)}`);
        }
        return;
      }
      if (type !== 'agent-preset/selected' && type !== 'model/selection' && type !== 'request/header') return;
      const agent = shadowCtx.agents.get(session.id);
      if (agent === undefined) return;
      if (shadowCtx.agentPresets.composedPreset(agent.ctx) !== PRESET_ID) {
        syncing++;
        try {
          detachAgent(agent);
        } finally {
          syncing--;
        }
        return;
      }
      syncAgentInBackground(agent, `on ${type}`);
    });

    // Web readiness and credentials change without a preset change.
    for (const eventName of ['credentials/reference-updated', 'credentials/record-updated', 'web/providers-changed']) {
      shadowCtx.on(eventName, () => {
        syncTrackedInBackground(`on ${eventName}`);
      });
    }

    shadowCtx.on('tools/change', () => {
      if (disposed || syncing > 0 || tracked.size === 0 || changeScheduled) return;
      changeScheduled = true;
      queueMicrotask(() => {
        changeScheduled = false;
        if (disposed) return;
        syncTrackedInBackground('on tools/change', { refresh: true });
      });
    });

    shadowCtx.on('agent/disposed', ({ agent }) => {
      syncing++;
      try {
        detachAgent(agent);
      } finally {
        syncing--;
      }
    });

    shadowCtx.effect(() => () => {
      disposed = true;
      syncing++;
      try {
        for (const agent of [...tracked.keys()]) {
          detachAgent(agent);
        }
      } finally {
        syncing--;
      }
    }, 'claude-code-prompt.shadow-cleanup');

    // Attach to any already-live agents after apply() finishes (never acquireScope synchronously in apply()).
    queueMicrotask(() => {
      if (disposed) return;
      const live = shadowCtx.agents.list().filter(
        (agent) => shadowCtx.agentPresets.composedPreset(agent.ctx) === PRESET_ID,
      );
      if (live.length === 0) return;
      void enqueue(() => withPresetKey((key) => syncAgentsWithKey(live, key, { refresh: true }))).catch((error) => {
        shadowCtx.logger.warn(`claude-code-prompt: failed to attach live agents: ${String(error)}`);
      });
    });
  });
}
