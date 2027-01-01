import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLAUDE_CODE_COMPACTION_INSTRUCTION,
  createClaudeCodeCompactionEngineClass,
  extractSummaryBlocks,
  replaceTrailingCompactionInstruction,
} from '../compaction.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const patch = (await readFile(join(root, 'cordis.patch.yml'), 'utf8')).replaceAll('\r\n', '\n');
const indexSource = (await readFile(join(root, 'index.js'), 'utf8')).replaceAll('\r\n', '\n');

test('manifest targets DSH 0.4.0-rc.2 and keeps the bundle entry points', async () => {
  assert.equal(manifest.version, '1.0.5-local.1');
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.2');
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-agent-preset'], '^0.4.0-rc.2');
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-compaction-basic'], '^0.4.0-rc.2');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.exports['./compaction'], './compaction.js');
  for (const file of [
    'cordis.patch.yml',
    'index.js',
    'compaction.js',
    'prompt-text.js',
    'tool-descriptions.js',
  ]) {
    await access(join(root, file));
    assert.ok(manifest.files.includes(file), `${file} should be packed`);
  }
});

test('retired DSH modules and their isolation are not declared', () => {
  for (const retired of [
    '@deepseek-ai/dsh-workflow-ptc',
    '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-tool-office',
    'workflowEngine',
  ]) {
    assert.equal(patch.includes(retired), false, `${retired} must stay out of the preset patch`);
  }
});

test('the Claude Code preset keeps all of its active customizations', () => {
  for (const retained of [
    '- id: preset-claude-code',
    "id: claude-code\n",
    'name: Claude Code',
    '- id: claude-code-prompt',
    "name: 'dsh-claude-preset'",
    '- id: tool-subagent-control',
    '- id: tool-subagent',
    '- id: tool-subagent-fork',
    '- id: tool-document',
    '- id: tool-cordis',
  ]) {
    assert.ok(patch.includes(retained), `${retained} should remain in the preset`);
  }
  assert.match(patch, /- id: plan-mode\n\s+name: '@deepseek-ai\/dsh-plan-mode'/);
  assert.ok(patch.includes('When ready, call exit_plan_mode'));
  assert.ok(patch.includes("name: 'dsh-claude-preset/compaction'"));
  assert.ok(patch.includes("name: '@deepseek-ai/dsh-compaction-tool-result-pruner'"));
  assert.equal((patch.match(/- id: tool-subagent$/gm) ?? []).length, 1);
  assert.equal((patch.match(/- id: tool-subagent-fork$/gm) ?? []).length, 1);
});

test('tool lookup prefers the rc.2 API and keeps older lookups as fallbacks', () => {
  const getRegistration = indexSource.indexOf("typeof shadowCtx.tools.getRegistration === 'function'");
  const registered = indexSource.indexOf("typeof shadowCtx.tools.registered === 'function'");
  const get = indexSource.indexOf('return shadowCtx.tools.get(toolName, scope);');
  assert.ok(getRegistration >= 0, 'getRegistration lookup is missing');
  assert.ok(getRegistration < registered, 'getRegistration must be preferred');
  assert.ok(registered < get, 'older lookups must remain as fallbacks');
});

test('compaction keeps the 9-section prompt and strips analysis before framing', () => {
  for (const heading of [
    '1. Primary Request and Intent',
    '2. Key Technical Concepts',
    '3. Files and Code Sections',
    '4. Errors and fixes',
    '5. Problem Solving',
    '6. All user messages',
    '7. Pending Tasks',
    '8. Work Completed',
    '9. Context for Continuing Work',
  ]) {
    assert.ok(CLAUDE_CODE_COMPACTION_INSTRUCTION.includes(heading), `missing ${heading}`);
  }
  assert.deepEqual(
    extractSummaryBlocks([{
      type: 'text',
      text: '<analysis>scratchpad</analysis>\n<summary>clean summary</summary>',
    }]),
    [{ type: 'text', text: 'clean summary' }],
  );
});

test('only the trailing compaction instruction is replaced and inputs stay immutable', () => {
  const first = Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: 'keep me' }]) });
  const last = Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: 'native prompt' }]) });
  const input = Object.freeze([first, last]);
  const output = replaceTrailingCompactionInstruction(input);
  assert.equal(output.length, 2);
  assert.equal(output[0], first);
  assert.notEqual(output[1], last);
  assert.equal(output[1].content[0].text, CLAUDE_CODE_COMPACTION_INSTRUCTION);
  assert.equal(last.content[0].text, 'native prompt');
  assert.equal(input[1], last);
});

test('the compaction subclass intercepts llm.stream and unwraps its summary', async () => {
  class FakeBasicEngine {
    constructor() {
      this.ctx = {
        llm: {
          stream(options) {
            return options;
          },
        },
      };
    }

    async summarize(_input, agent) {
      agent.seen = this.ctx.llm.stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'native DSH instruction' }] }],
      });
      return {
        summary: [{ type: 'text', text: '<analysis>hidden</analysis><summary>kept</summary>' }],
      };
    }
  }

  const Derived = createClaudeCodeCompactionEngineClass(FakeBasicEngine);
  const engine = new Derived();
  const agent = {};
  const result = await engine.summarize({ messages: [] }, agent);
  assert.equal(agent.seen.messages[0].content[0].text, CLAUDE_CODE_COMPACTION_INSTRUCTION);
  assert.deepEqual(result.summary, [{ type: 'text', text: 'kept' }]);
  assert.throws(() => createClaudeCodeCompactionEngineClass(undefined), TypeError);
});
