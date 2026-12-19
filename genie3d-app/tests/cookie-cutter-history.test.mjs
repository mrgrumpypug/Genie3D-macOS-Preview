import assert from 'node:assert/strict';
import test from 'node:test';
import { createCutterHistory, cutterHistoryReducer as reduce } from '../src/features/cookie-cutter/history.ts';

const fixture = () => ({ version: 1, name: 'Cutter', points: [[100,100],[900,100],[900,900],[100,900]],
  settings: { size:90,height:16,wall:1.4,edge:.6,rim:4 },
  details: { mode:'outline',width:.8,setback:2,relief:3,paths:[{closed:false,points:[[300,300],[600,600]]}] } });
const edit = (state, update, record = true) => reduce(state, { type:'edit',update,record });
const move = x => current => ({ ...current, points: current.points.map((point, i) => i ? point : [x,point[1]]) });

test('a whole drag is one reversible edit and redo restores its final position', () => {
  let state = createCutterHistory(fixture());
  state = reduce(state,{type:'checkpoint'});
  for (let x=101;x<=120;x++) state=edit(state,move(x),false);
  assert.equal(state.past.length,1);
  state=reduce(state,{type:'undo'});assert.equal(state.present.points[0][0],100);
  state=reduce(state,{type:'redo'});assert.equal(state.present.points[0][0],120);
  assert.equal(state.future.length,0);
});
test('new point and scalar edits after Undo discard the abandoned redo branch', () => {
  for (const update of [move(300), current=>({...current,settings:{...current.settings,size:120}})]) {
    let state=edit(createCutterHistory(fixture()),move(200));
    state=reduce(state,{type:'undo'});assert.equal(state.future.length,1);
    state=edit(state,update);assert.equal(state.future.length,0);
    const changed=structuredClone(state.present);
    state=reduce(state,{type:'undo'});assert.deepEqual(state.present,fixture());
    state=reduce(state,{type:'redo'});assert.deepEqual(state.present,changed);
  }
});
test('checkpoint and ineffective updates do not add history or invalidate Redo', () => {
  let state=edit(createCutterHistory(fixture()),move(200));
  state=reduce(state,{type:'undo'});
  state=reduce(state,{type:'checkpoint'});
  state=edit(state,current=>structuredClone(current),false);
  assert.equal(state.past.length,0);assert.equal(state.future.length,1);
  state=reduce(state,{type:'redo'});assert.equal(state.present.points[0][0],200);
});
test('undo and redo preserve the full name, dimensions and impression design', () => {
  const original=fixture();
  let state=edit(createCutterHistory(original),current=>({...current,name:'Stamp',settings:{...current.settings,size:120},details:{...current.details,mode:'stamp',relief:4,paths:[]}}));
  const changed=structuredClone(state.present);
  state=reduce(state,{type:'undo'});assert.deepEqual(state.present,original);
  state=reduce(state,{type:'redo'});assert.deepEqual(state.present,changed);
});
test('both directions stay bounded and unavailable Undo/Redo are harmless', () => {
  let state=createCutterHistory(fixture());assert.equal(reduce(state,{type:'undo'}),state);assert.equal(reduce(state,{type:'redo'}),state);
  for(let x=101;x<=200;x++) state=edit(state,move(x));
  assert.equal(state.past.length,40);
  for(let i=0;i<100;i++) state=reduce(state,{type:'undo'});
  assert.equal(state.future.length,40);assert.equal(state.present.points[0][0],160);
  for(let i=0;i<100;i++) state=reduce(state,{type:'redo'});
  assert.equal(state.present.points[0][0],200);assert.equal(state.past.length,40);
});
test('loading another document clears both histories and gesture checkpoints', () => {
  let state=edit(createCutterHistory(fixture()),move(200));state=reduce(state,{type:'undo'});
  const next={...fixture(),name:'New document'};state=edit(state,next);state=reduce(state,{type:'clear'});
  assert.deepEqual(state.present,next);assert.equal(state.past.length,0);assert.equal(state.future.length,0);assert.equal(state.checkpointPending,false);
});
