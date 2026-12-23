import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_CODE_COMPACTION_INSTRUCTION, apply, extractSummaryBlocks,
  normalizeCompactionMode, readSettingsCompactionConfig, replaceTrailingCompactionInstruction,
  resolveCompactionMode } from '../compaction.js';

const BASIC = '@deepseek-ai/dsh-compaction-basic';
const PRUNER = '@deepseek-ai/dsh-compaction-tool-result-pruner';
const COMMAND = '@deepseek-ai/dsh-command-compact';
const WEAVE = 'dsh-compaction-weave/engine';
const WEAVE_COMMAND = 'dsh-compaction-weave/command-compact';

const nativeDirective = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Include:',
  '- Current progress and key decisions made',
  '- Important context, constraints, or user preferences',
  '- What remains to be done (clear next steps)',
  '- Any critical data, examples, or references needed to continue',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  '- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
  '',
].join('\n');
const message = text => ({role: 'user', content: [{type: 'text', text}]});

test('extractSummaryBlocks removes analysis and unwraps last complete summary', () => {
  const blocks = [{ type:'text', text:'<analysis><summary>scratch</summary></analysis><summary>old</summary><summary>final</summary>' }];
  assert.deepEqual(extractSummaryBlocks(blocks), [{type:'text',text:'final'}]);
  assert.equal(extractSummaryBlocks([]).length, 0);
});
test('replace the exact 0.3.0-rc.5 directive, keep prefix by reference', () => {
  const prefix = message('preserve me');
  const original = message(nativeDirective);
  const out = replaceTrailingCompactionInstruction([prefix, original]);
  assert.equal(out.length, 2);
  assert.equal(out[0], prefix);
  assert.equal(out[1].content[0].text, CLAUDE_CODE_COMPACTION_INSTRUCTION);
  assert.equal(original.content[0].text, nativeDirective);
});
test('preserve ordinary messages and messages quoting the directive marker', () => {
  for (const text of ['Fix the tests', 'Explain CONTEXT CHECKPOINT COMPACTION', 'Please create a detailed summary of this conversation']) {
    const original = message(text);
    const out = replaceTrailingCompactionInstruction([original]);
    assert.equal(out.length, 2);
    assert.equal(out[0], original);
    assert.equal(out[1].content[0].text, CLAUDE_CODE_COMPACTION_INSTRUCTION);
  }
});
test('preserve non-text blocks, assistant-only histories and empty histories', () => {
  const mixed = {role:'user', content:[{type:'text',text:nativeDirective},{type:'image',data:'test'}]};
  assert.equal(replaceTrailingCompactionInstruction([mixed])[0], mixed);
  const assistant = {role:'assistant',content:[]};
  assert.equal(replaceTrailingCompactionInstruction([assistant])[0], assistant);
  assert.equal(replaceTrailingCompactionInstruction([])[0].role, 'user');
});
test('normalize aliases and config/env/file precedence', t => {
  const home = mkdtempSync(join(tmpdir(), 'preset-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  writeFileSync(join(home,'settings.yaml'),'claude-code-preset:\n  compaction: basic # comment\n  disableCompaction: false\nother: true\n');
  assert.deepEqual(readSettingsCompactionConfig(home), {compaction:'basic',disableCompaction:false});
  writeFileSync(join(home,'claude-code-preset.json'),JSON.stringify({compaction:'weave'}));
  assert.deepEqual(readSettingsCompactionConfig(home), {compaction:'weave',disableCompaction:false});
  assert.equal(normalizeCompactionMode(' native '),'basic');
  assert.equal(normalizeCompactionMode('bogus'),undefined);
  assert.equal(resolveCompactionMode({}, {DSH_HOME:home}),'weave');
  assert.equal(resolveCompactionMode({}, {DSH_HOME:home,DSH_CLAUDE_PRESET_COMPACTION:'basic'}),'basic');
  assert.equal(resolveCompactionMode({enabled:false}, {DSH_HOME:home,DSH_CLAUDE_PRESET_COMPACTION:'basic'}),'off');
  assert.equal(resolveCompactionMode({mode:'claude'}, {DSH_HOME:home,DSH_CLAUDE_PRESET_DISABLE_COMPACTION:'1'}),'claude');
});

class Basic { async summarize() {} }
class Pruner {}
function Weave(){}
const command = {name:'command-compact',inject:['commands','compaction'],apply(){}};
const weaveCommand = {name:'command-compact-weave',apply(){}};
const modules = {[BASIC]:{BasicCompactionEngine:Basic},[PRUNER]:{default:Pruner},[COMMAND]:command,
 [WEAVE]:{default:Weave},[WEAVE_COMMAND]:{default:weaveCommand}};
function fake(available=modules, fail) {
 const mounted = [], warnings = [], loads = [];
 const ctx = {logger:{info(){},warn(...args){warnings.push(args.join(' '));}},
   loader:{async import(name){loads.push(name);if (!(name in available)) throw new Error('missing fixture '+name);return available[name];}},
   plugin(p,c){mounted.push([p,c]);return {async await(){if (fail?.(p)) throw new Error('injected mount failure');}}}
 };
 return {ctx,mounted,warnings,loads};
}
test('off and enabled=false mount nothing', async ()=>{
 for(const conf of [{mode:'off'},{enabled:false,mode:'weave'}]){
   const f=fake(); await apply(f.ctx,conf);assert.deepEqual(f.mounted,[]);assert.deepEqual(f.loads,[]);
 }
});
test('basic mounts engine, pruner, native command, stripping only preset flags',async()=>{
 const f=fake();await apply(f.ctx,{mode:'basic',auto:false});
 assert.equal(f.mounted[0][0],Basic); assert.deepEqual(f.mounted[0][1],{auto:false});
 assert.equal(f.mounted[1][0],Pruner);assert.equal(f.mounted[2][0].apply,command.apply);
});
test('claude mounts subclass then pruner and native command',async()=>{
 const f=fake();await apply(f.ctx,{mode:'claude'});
 assert.notEqual(f.mounted[0][0],Basic);assert.equal(Object.getPrototypeOf(f.mounted[0][0]),Basic);
 assert.equal(f.mounted[1][0],Pruner);assert.equal(f.mounted[2][0].apply,command.apply);
});
test('weave uses weave command only',async()=>{
 const f=fake();await apply(f.ctx,{mode:'weave'});
 assert.equal(f.mounted[0][0],Weave);assert.equal(f.mounted[2][0].apply,weaveCommand.apply);
 assert.ok(!f.loads.includes(COMMAND));
});
test('missing weave falls back to base and native command',async()=>{
 const f=fake({[BASIC]:modules[BASIC],[PRUNER]:modules[PRUNER],[COMMAND]:modules[COMMAND]});
 await apply(f.ctx,{mode:'weave'});
 assert.equal(f.mounted[0][0],Basic);assert.equal(f.mounted[2][0].apply,command.apply);
 assert.ok(f.warnings.some(x=>x.includes('falling back')));
});
test('missing engine does not mount dangling dependencies',async()=>{
 const f=fake({});await apply(f.ctx,{mode:'claude'});
 assert.deepEqual(f.mounted,[]);assert.ok(f.warnings.some(x=>x.includes('skipping compaction registration')));
});
test('engine mount rejection prevents dependencies',async()=>{
 const f=fake(modules,p=>p===Basic);await apply(f.ctx,{mode:'basic'});
 assert.equal(f.mounted.length,1);assert.ok(f.warnings.some(x=>x.includes('skipping dependent plugins')));
});
test('pruner rejection does not prevent command registration',async()=>{
 const f=fake(modules,p=>p===Pruner);await apply(f.ctx,{mode:'basic'});
 assert.equal(f.mounted.length,3);assert.equal(f.mounted[2][0].apply,command.apply);
 assert.ok(f.warnings.some(x=>x.includes(PRUNER)));
});
test('skill-filesystem config evaluation tolerates missing baseUrl and resolves fallbacks',()=>{
 const yaml=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');
 const group=yaml.split('          - id: skill-filesystem\n')[1].split('          - id: tool-skill\n')[0];
 const expr=group.split('config: !!js |-\n')[1].split('\n').map(s=>s.trim()).join('\n');
 const evaluate = new Function('ctx','process','console', 'return '+expr);
 const fakeProc={argv:['node','/fallback/entry.js'],getBuiltinModule(k){
   if(k==='node:fs')return {statSync:()=>({isDirectory:()=>true})};
   if(k==='node:path')return {dirname:()=>'/pkg',join:(a,b)=>a+'/'+b};
   if(k==='node:module')return {createRequire(base){assert.equal(base,'/fallback/entry.js');return {resolve:()=>'/pkg/package.json'}}};
 }};
 const warnings={warn(){}};
 assert.deepEqual(evaluate({},fakeProc,warnings),{customSkillDirs:['/pkg/skills']});
 const missing={argv:[], getBuiltinModule:fakeProc.getBuiltinModule};
 assert.deepEqual(evaluate({},missing,warnings),{});
});

test('pending engine is disposed before dependent registration',async()=>{
 const f=fake();let disposed=false;
 f.ctx.plugin=(plugin,config)=>{f.mounted.push([plugin,config]);return {state:0,async await(){},async dispose(){disposed=true;}}};
 await apply(f.ctx,{mode:'basic'});
 assert.equal(disposed,true);assert.equal(f.mounted.length,1);
});
