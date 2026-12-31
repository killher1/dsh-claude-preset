/**
 * Dynamic registrar for the `claude-code` agent preset.
 *
 * Instead of statically duplicating DSH's internal tool/workflow plugin list
 * in `cordis.patch.yml` (which breaks whenever DSH adds, renames, or removes
 * internal packages), this plugin reads the running DSH version's live
 * `standard` preset at startup, applies 4 surgical customizations with
 * find-or-skip-with-warning resilience, inherits `standard`'s `baseUrl` so
 * built-in skills continue to resolve, and protects registration with a
 * 3-tier fallback chain:
 *
 *   Tier 1: Full custom (Claude Code prompt + plan-mode + Claude Code compaction + tool overrides)
 *   Tier 2: Degraded    (Claude Code prompt + plan-mode + official DSH compaction + tool overrides)
 *   Tier 3: Fallback    (Pure official `standard` clone registered as `claude-code`)
 *
 * @module dsh-claude-preset/register
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { resolveCompactionMode } from './compaction.js';

/** Cordis plugin name. */
export const name = 'preset-claude-code';

/** Services required before deriving and registering `claude-code`. */
export const inject = ['agentPresets', 'loader'];

export const PRESET_ID = 'claude-code';
export const PRESET_NAME = 'Claude Code';
export const PRESET_ORDER = 5;
export const BASE_PRESET_ID = 'standard';

export const PROMPT_PLUGIN_SPECIFIER = 'dsh-claude-preset';
export const COMPACTION_PLUGIN_SPECIFIER = 'dsh-claude-preset/compaction';

export const COMPACTION_DISABLE_EXPR =
  "(() => { const d = (process.env.DSH_CLAUDE_PRESET_DISABLE_COMPACTION ?? '').trim().toLowerCase(); if (d && d !== '0' && d !== 'false' && d !== 'off') return true; const c = (process.env.DSH_CLAUDE_PRESET_COMPACTION ?? '').trim().toLowerCase(); return c === '0' || c === 'false' || c === 'off' || c === 'disabled'; })()";

export const CLAUDE_CODE_PLAN_MODE_SECTION = `You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.

Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.

Make the plan decision-complete and concise enough to scan quickly while detailed enough to execute without making design decisions:
- Begin with a **Context** section: explain why this change is being made — the problem or need it addresses, what prompted it, and the intended outcome.
- Include only your recommended approach, not all alternatives.
- Name the critical files to be modified (for changes that repeat a pattern across many files, describe the pattern once and list a few representative paths rather than enumerating every file or line number), and identify public API, schema, data-flow, edge-case, and failure-mode changes.
- Reference existing functions and utilities you found that should be reused, with their file paths.
- Include a **Verification** section describing how to test the changes end-to-end (running the code, tests, or tools).

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.
`;

const TIER_SPECS = [
  {
    tier: 1,
    label: 'Tier 1 (full custom: prompt + plan-mode + Claude Code compaction + tool overrides)',
    description: "Agent preset whose system prompt is Claude Code's own prompt text.",
  },
  {
    tier: 2,
    label: 'Tier 2 (degraded: prompt + plan-mode + official DSH compaction)',
    description: "Agent preset whose system prompt is Claude Code's own prompt text (degraded: official compaction).",
  },
  {
    tier: 3,
    label: 'Tier 3 (fallback: pure official standard clone as claude-code)',
    description: 'Agent preset fallback cloned from the official standard preset.',
  },
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.__jsExpr !== 'string';
}

function isJsExpr(value) {
  return value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string';
}

function safeProp(obj, key) {
  if (!obj) return undefined;
  try {
    const val = obj[key];
    if (val !== undefined) return val;
  } catch {
    // Cordis 4.2+ throws when reading an un-injected service property.
  }
  try {
    if (typeof obj.get === 'function') return obj.get(key);
  } catch {
    // Ignore if get() is unavailable.
  }
  return undefined;
}

function makeLogger(ctx) {
  const logger = safeProp(ctx, 'logger');
  return {
    info(msg) {
      if (typeof logger?.info === 'function') logger.info(msg);
      else console.info(msg);
    },
    warn(msg) {
      if (typeof logger?.warn === 'function') logger.warn(msg);
      console.warn(msg);
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Derive the `claude-code` plugin list from a live `standard` plugin list.
 *
 * Every surgical delta follows "modify if found, skip with warning if absent":
 * renaming or removing any upstream DSH plugin never throws an exception.
 *
 * @param {readonly object[]} standardPlugins - Live plugin rows from `standard`.
 * @param {{ tier?: 1 | 2 | 3, warn?: (msg: string) => void }} [options]
 * @returns {object[]} Derived plugin list ready for `agentPresets.register()`.
 */
export function deriveClaudeCodePlugins(standardPlugins, options = {}) {
  const tier = options.tier ?? 1;
  const warn = typeof options.warn === 'function' ? options.warn : (msg) => console.warn(msg);

  if (!Array.isArray(standardPlugins)) {
    throw new TypeError('dsh-claude-preset: standardPlugins must be an array');
  }

  const cloned = structuredClone(standardPlugins);
  if (tier === 3) {
    return cloned;
  }

  const matched = {
    persona: false,
    planMode: false,
    compactionGroup: false,
    compactionBasic: false,
    toolFs: false,
  };

  // Resolve `claude` | `weave` | `basic` | `off` once from the same precedence
  // chain compaction.js uses (config > env > settings files), so an explicit
  // `off` can disable the whole inherited compaction group, not only the engine.
  let compactionConfig = {};
  const findCompactionConfig = (rows) => {
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      if (row.id === 'compaction-basic' || row.name === '@deepseek-ai/dsh-compaction-basic') {
        if (isPlainObject(row.config)) compactionConfig = row.config;
      }
      if (Array.isArray(row.config)) findCompactionConfig(row.config);
    }
  };
  findCompactionConfig(cloned);
  let compactionMode = 'claude';
  try {
    compactionMode = resolveCompactionMode(compactionConfig);
  } catch {
    // Fall back to the default mode if settings cannot be read.
  }

  const walk = (rows) => {
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

      if (row.group === true) {
        // Delta 3a (Tier 1 only): honor an explicit `off` mode and env toggle on the compaction group.
        if (tier === 1 && row.id === 'compaction') {
          matched.compactionGroup = true;
          if (compactionMode === 'off') {
            row.disabled = true;
          } else if (row.disabled !== true) {
            row.disabled = isJsExpr(row.disabled)
              ? { __jsExpr: `Boolean(${row.disabled.__jsExpr}) || Boolean(${COMPACTION_DISABLE_EXPR})` }
              : { __jsExpr: COMPACTION_DISABLE_EXPR };
          }
        }
        if (Array.isArray(row.config)) {
          walk(row.config);
        }
        continue;
      }

      // Delta 1: replace `persona` with `claude-code-prompt`.
      if (row.id === 'persona' || row.name === '@deepseek-ai/dsh-persona') {
        matched.persona = true;
        rows[i] = {
          id: 'claude-code-prompt',
          name: PROMPT_PLUGIN_SPECIFIER,
        };
        continue;
      }

      // Delta 2: swap Claude Code planning guidance into `plan-mode`.
      if (row.id === 'plan-mode' || row.name === '@deepseek-ai/dsh-plan-mode') {
        matched.planMode = true;
        row.config = {
          ...(isPlainObject(row.config) ? row.config : {}),
          section: CLAUDE_CODE_PLAN_MODE_SECTION,
        };
        continue;
      }

      // Delta 3b (Tier 1 only): swap `compaction-basic` to the Claude Code compaction engine.
      if (tier === 1 && (row.id === 'compaction-basic' || row.name === '@deepseek-ai/dsh-compaction-basic')) {
        matched.compactionBasic = true;
        row.name = COMPACTION_PLUGIN_SPECIFIER;
        continue;
      }

      // Delta 4: disable `applyPatch` on `tool-fs`.
      if (row.id === 'tool-fs' || row.name === '@deepseek-ai/dsh-tool-fs') {
        matched.toolFs = true;
        row.config = {
          ...(isPlainObject(row.config) ? row.config : {}),
          applyPatch: false,
        };
        continue;
      }
    }
  };

  walk(cloned);

  // Report any missing target cleanly without throwing.
  if (!matched.persona) {
    warn('[dsh-claude-preset] delta skipped: target "persona" (@deepseek-ai/dsh-persona) not found in standard preset');
  }
  if (!matched.planMode) {
    warn('[dsh-claude-preset] delta skipped: target "plan-mode" (@deepseek-ai/dsh-plan-mode) not found in standard preset');
  }
  if (tier === 1) {
    if (!matched.compactionGroup) {
      warn('[dsh-claude-preset] delta skipped: group "compaction" not found in standard preset');
    }
    if (!matched.compactionBasic) {
      warn('[dsh-claude-preset] delta skipped: target "compaction-basic" (@deepseek-ai/dsh-compaction-basic) not found in standard preset');
    }
  }
  if (!matched.toolFs) {
    warn('[dsh-claude-preset] delta skipped: target "tool-fs" (@deepseek-ai/dsh-tool-fs) not found in standard preset');
  }

  return cloned;
}

/** Lazily load `parseEntryYaml` from `@deepseek-ai/cordis-plugin-include` via loader/baseUrl/import. */
async function loadParseEntryYaml(ctx, baseUrls) {
  const specifier = '@deepseek-ai/cordis-plugin-include';
  const attempts = [];
  const loader = safeProp(ctx, 'loader');
  if (typeof loader?.import === 'function') {
    attempts.push(() => loader.import(specifier));
  }
  for (const baseUrl of baseUrls) {
    if (!baseUrl) continue;
    attempts.push(async () => {
      const resolved = createRequire(baseUrl).resolve(specifier);
      return import(pathToFileURL(resolved).href);
    });
  }
  attempts.push(() => import(specifier));

  for (const attempt of attempts) {
    try {
      const mod = await attempt();
      if (typeof mod?.parseEntryYaml === 'function') return mod.parseEntryYaml;
    } catch {
      // Try next resolver path.
    }
  }
  return undefined;
}

/** Find the live `preset-standard` Loader entry, if present in `ctx.loader`. */
function findStandardLoaderEntry(ctx) {
  const loader = safeProp(ctx, 'loader');
  if (!loader || typeof loader.entries !== 'function') return undefined;
  try {
    for (const entry of loader.entries()) {
      const opts = entry?.options;
      if (!opts || entry.disabled) continue;
      const isStandardPreset =
        (opts.name === '@deepseek-ai/dsh-agent-preset' && opts.config?.id === BASE_PRESET_ID)
        || (opts.id === 'preset-standard' && Array.isArray(opts.config?.plugins));
      if (isStandardPreset && Array.isArray(opts.config?.plugins)) {
        const baseUrl = entry.ctx?.baseUrl ?? entry.parent?.tree?.ctx?.baseUrl;
        return {
          plugins: structuredClone(opts.config.plugins),
          baseUrl,
          source: 'loader-entry',
        };
      }
    }
  } catch {
    // Ignore loader iteration issues; caller can still read via agentPresets.readDocument().
  }
  return undefined;
}

/** Choose a safe `baseUrl` that inherits `standard`'s resolution base and can resolve built-in skills. */
export function resolvePresetBaseUrl(ctx, standardBaseUrl, warn = () => {}) {
  const rootCtx = safeProp(ctx, 'root');
  const loaderCtx = safeProp(safeProp(ctx, 'loader'), 'ctx');
  const candidates = [
    standardBaseUrl,
    safeProp(ctx, 'baseUrl'),
    safeProp(loaderCtx, 'baseUrl'),
    safeProp(rootCtx, 'baseUrl'),
  ].filter((v, idx, arr) => typeof v === 'string' && v.length > 0 && arr.indexOf(v) === idx);

  for (const candidate of candidates) {
    try {
      createRequire(candidate).resolve('@deepseek-ai/dsh-agent-preset/package.json');
      return candidate;
    } catch {
      // Try next candidate.
    }
  }

  if (candidates.length > 0) {
    warn(
      `[dsh-claude-preset] none of the candidate baseUrls resolved @deepseek-ai/dsh-agent-preset/package.json; ` +
      `using fallback baseUrl=${candidates[0]}`,
    );
    return candidates[0];
  }
  return undefined;
}

/**
 * Read the live `standard` preset plugin list.
 * Prefers `agentPresets.readDocument('standard')` when already registered (capturing
 * any runtime programmatic mutations), and falls back to `preset-standard` in `ctx.loader`
 * when sibling entries initialize concurrently during startup.
 */
async function readStandardSource(ctx, warn) {
  const maxAttempts = 20;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const loaderEntry = findStandardLoaderEntry(ctx);
    const baseUrlCandidates = [
      loaderEntry?.baseUrl,
      safeProp(ctx, 'baseUrl'),
      safeProp(safeProp(safeProp(ctx, 'loader'), 'ctx'), 'baseUrl'),
      safeProp(safeProp(ctx, 'root'), 'baseUrl'),
    ].filter(Boolean);

    // 1. Prefer live registered `standard` from AgentPresetRegistry when available.
    try {
      if (typeof ctx.agentPresets?.readDocument === 'function') {
        const doc = await ctx.agentPresets.readDocument(BASE_PRESET_ID);
        if (typeof doc?.content === 'string') {
          const parseEntryYaml = await loadParseEntryYaml(ctx, baseUrlCandidates);
          if (typeof parseEntryYaml === 'function') {
            const parsed = parseEntryYaml(doc.content);
            if (Array.isArray(parsed)) {
              return {
                plugins: parsed,
                baseUrl: resolvePresetBaseUrl(ctx, loaderEntry?.baseUrl, warn),
                source: 'agent-preset-registry',
              };
            }
          }
        }
      }
    } catch {
      // `standard` may not have finished registering yet during parallel startup.
    }

    // 2. Fall back to `preset-standard` entry in `ctx.loader` (already populated synchronously).
    if (loaderEntry !== undefined) {
      return {
        plugins: loaderEntry.plugins,
        baseUrl: resolvePresetBaseUrl(ctx, loaderEntry.baseUrl, warn),
        source: loaderEntry.source,
      };
    }

    if (attempt + 1 < maxAttempts) {
      await sleep(50);
    }
  }
  return undefined;
}

async function safeUnregister(fn, warn) {
  if (typeof fn !== 'function') return;
  try {
    await fn();
  } catch (error) {
    warn(`[dsh-claude-preset] failed to unregister previous preset revision: ${String(error)}`);
  }
}

/** Check whether `PRESET_ID` has a live mounted generation (synchronous, never calls loader.await()). */
function hasMountedGeneration(agentPresets) {
  if (typeof agentPresets?.inspectCompositions !== 'function') return true;
  try {
    return agentPresets.inspectCompositions().some((comp) => comp?.id === PRESET_ID);
  } catch {
    return false;
  }
}

/**
 * Cordis plugin entry point: dynamically derives `claude-code` from `standard`
 * and registers it with a 3-tier fallback chain.
 */
export async function apply(ctx) {
  const { info: logInfo, warn: logWarn } = makeLogger(ctx);

  let disposed = false;
  let activeUnregister = null;
  let activeTier = null;
  let lastStandardSignature = null;
  let opQueue = Promise.resolve();

  const serialize = (task) => {
    const run = opQueue.then(() => (disposed ? undefined : task()));
    opQueue = run.catch(() => undefined);
    return run;
  };

  const registerWithFallback = async (source, startTier, { checkPending }) => {
    const registerCtx = source.baseUrl ? ctx.extend({ baseUrl: source.baseUrl }) : ctx;

    for (const spec of TIER_SPECS) {
      if (spec.tier < startTier) continue;
      if (disposed) return null;

      let plugins;
      try {
        plugins = deriveClaudeCodePlugins(source.plugins, {
          tier: spec.tier,
          warn: logWarn,
        });
      } catch (error) {
        logWarn(
          `[dsh-claude-preset] ${spec.label} derivation failed (${String(error)}); ` +
          'degrading to next fallback tier...',
        );
        continue;
      }

      const definition = {
        id: PRESET_ID,
        name: PRESET_NAME,
        description: spec.description,
        order: PRESET_ORDER,
        plugins,
      };

      let unregister;
      try {
        unregister = await registerCtx.agentPresets.register(definition);
      } catch (error) {
        logWarn(
          `[dsh-claude-preset] ${spec.label} register() threw (${String(error)}); ` +
          'degrading to next fallback tier...',
        );
        continue;
      }

      // Immediate mount check (synchronous — never deadlocks Host loader.await()).
      if (!hasMountedGeneration(ctx.agentPresets)) {
        let reason = 'preset failed to mount (no active generation)';
        try {
          // Safe to call resolve() here: when generation is undefined, diagnostic() returns record.broken immediately.
          const resolved = await ctx.agentPresets.resolve(PRESET_ID);
          if (resolved?.broken) reason = resolved.broken;
        } catch (error) {
          reason = String(error);
        }
        logWarn(
          `[dsh-claude-preset] ${spec.label} broken during mount (${reason}); ` +
          (spec.tier < 3 ? `degrading to Tier ${spec.tier + 1}...` : 'no lower fallback tier remains (keeping diagnostic visible).'),
        );
        if (spec.tier < 3) {
          await safeUnregister(unregister, logWarn);
          continue;
        }
        activeUnregister = unregister;
        activeTier = spec.tier;
        return null;
      }

      // Optional post-settlement check for pending rows (only safe after Host loader settles).
      if (checkPending) {
        let broken;
        try {
          const resolved = await ctx.agentPresets.resolve(PRESET_ID);
          broken = resolved?.broken;
        } catch (error) {
          broken = String(error);
        }
        if (broken) {
          logWarn(
            `[dsh-claude-preset] ${spec.label} broken after settlement (${broken}); ` +
            (spec.tier < 3 ? `degrading to Tier ${spec.tier + 1}...` : 'no lower fallback tier remains (keeping diagnostic visible).'),
          );
          if (spec.tier < 3) {
            await safeUnregister(unregister, logWarn);
            continue;
          }
          activeUnregister = unregister;
          activeTier = spec.tier;
          return null;
        }
      }

      activeUnregister = unregister;
      activeTier = spec.tier;
      if (spec.tier === 1) {
        logInfo(
          `[dsh-claude-preset] registered "${PRESET_ID}" via ${spec.label} ` +
          `(source=${source.source}, plugins=${plugins.length})`,
        );
      } else {
        logWarn(
          `[dsh-claude-preset] "${PRESET_ID}" is running in DEGRADED mode: ${spec.label} ` +
          `(source=${source.source}, plugins=${plugins.length})`,
        );
      }
      return spec.tier;
    }

    logWarn(`[dsh-claude-preset] all fallback tiers failed for "${PRESET_ID}"`);
    return null;
  };

  ctx.effect(() => async () => {
    disposed = true;
    const fn = activeUnregister;
    activeUnregister = null;
    activeTier = null;
    await safeUnregister(fn, logWarn);
  }, 'preset-claude-code.unregister');

  const initialSource = await readStandardSource(ctx, logWarn);
  if (!initialSource) {
    logWarn(
      `[dsh-claude-preset] could not read "${BASE_PRESET_ID}" preset from registry or loader; ` +
      `skipping "${PRESET_ID}" registration without crashing host`,
    );
    return;
  }

  lastStandardSignature = JSON.stringify(initialSource.plugins);
  await serialize(() => registerWithFallback(initialSource, 1, { checkPending: false }));

  // Post-settlement audit: catch any custom plugin stuck pending on a missing service.
  queueMicrotask(() => {
    void serialize(async () => {
      if (disposed || activeTier === null || activeTier >= 3) return;
      try {
        if (typeof ctx.loader?.await === 'function') {
          await ctx.loader.await();
        }
        if (disposed || activeTier === null || activeTier >= 3) return;
        const resolved = await ctx.agentPresets.resolve(PRESET_ID);
        if (!resolved?.broken) return;
        logWarn(
          `[dsh-claude-preset] post-settlement check found Tier ${activeTier} broken ` +
          `(${resolved.broken}); degrading to Tier ${activeTier + 1}...`,
        );
        const failedTier = activeTier;
        const prev = activeUnregister;
        activeUnregister = null;
        activeTier = null;
        await safeUnregister(prev, logWarn);
        const latestSource = (await readStandardSource(ctx, logWarn)) ?? initialSource;
        await registerWithFallback(latestSource, failedTier + 1, { checkPending: true });
      } catch (error) {
        logWarn(`[dsh-claude-preset] post-settlement audit error: ${String(error)}`);
      }
    });
  });

  // Follow live config reloads if `standard` changes while DSH is running.
  if (typeof ctx.on === 'function') {
    ctx.on('app-boot/config-reload', () => {
      void serialize(async () => {
        if (disposed) return;
        const nextSource = await readStandardSource(ctx, logWarn);
        if (!nextSource) return;
        const nextSig = JSON.stringify(nextSource.plugins);
        if (nextSig === lastStandardSignature && activeTier === 1) return;
        lastStandardSignature = nextSig;
        const prev = activeUnregister;
        activeUnregister = null;
        activeTier = null;
        await safeUnregister(prev, logWarn);
        await registerWithFallback(nextSource, 1, { checkPending: true });
      });
    });
  }
}

export default { name, inject, apply };
