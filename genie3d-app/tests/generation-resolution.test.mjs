import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function settingsHarness(saved = {}) {
  const state=[], effects=[], listeners=new Map(), storage=new Map(Object.entries(saved));
  let index=0;
  const react={
    useState(initial) { const i=index++; if (!(i in state)) state[i]=typeof initial==='function'?initial():initial;
      return [state[i],update=>{state[i]=typeof update==='function'?update(state[i]):update;}]; },
    useCallback: fn=>fn,
    useEffect(fn,deps) { const i=index++; if (!state[i] || deps.some((d,j)=>d!==state[i][j])) { state[i]=deps; effects.push(fn); } },
  };
  const exports={};
  const code=ts.transpileModule(readFileSync(new URL('../src/components/useGenerationSettings.ts',import.meta.url),'utf8'),
    {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  vm.runInNewContext(code,{exports,require:name=>name==='react'?react:{useDevStore:selector=>selector({legacyGeneration:false})},console,
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    fetch:async()=>({json:async()=>({tier:'Low'})}),
    window:{addEventListener:(key,fn)=>listeners.set(key,fn),removeEventListener:key=>listeners.delete(key)},
  });
  const render=initial=>{ index=0; const result=exports.useGenerationSettings(initial); while(effects.length) effects.shift()(); return result; };
  return {render,listeners,storage};
}

test('high default and selected lower resolution survive low hardware and reconnect',async()=>{
  const h=settingsHarness();
  let s=h.render();
  assert.equal(s.genSettings.octree,384);
  await new Promise(resolve=>setImmediate(resolve));
  s=h.render();
  assert.equal(s.genSettings.octree,384);
  s.handleSliderChange('octree',128);
  s=h.render();
  h.listeners.get('genie3d:api-reconnected')();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.render().genSettings.octree,128);
  assert.equal(JSON.parse(h.storage.get('genie3d.geometry-settings.v1')).octree,128);
});

test('restored project geometry settings take precedence over saved preference',()=>{
  const h=settingsHarness({'genie3d.geometry-settings.v1':JSON.stringify({octree:512,steps:50,guidance:7})});
  const s=h.render({octree_res:256,steps:30,guidance:5.5,generate_texture:false});
  assert.equal(s.genSettings.octree,256);
});


test('generation presets and octree resolution are independent', () => {
  const h = settingsHarness();
  let s = h.render();
  s.handleSliderChange('octree', 320);
  s = h.render();
  assert.equal(s.activePreset, 'High');
  s.handleSelectPreset('Low');
  s = h.render();
  assert.deepEqual(JSON.parse(JSON.stringify(s.genSettings)), { octree: 320, steps: 20, guidance: 5 });
  s.handleSliderChange('steps', 45);
  s = h.render();
  assert.equal(s.genSettings.octree, 320);
  assert.equal(s.activePreset, 'Custom');
});

test('custom octree values survive preference reload', () => {
  for (const octree of [192, 320, 448]) {
    const h = settingsHarness({ 'genie3d.geometry-settings.v1': JSON.stringify({ octree, steps: 40, guidance: 6 }) });
    assert.equal(h.render().genSettings.octree, octree);
  }
});
