import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { webcrypto } from 'node:crypto';
const compile = name => ts.transpileModule(readFileSync(new URL(`../src/features/batch/${name}.ts`, import.meta.url),'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const sheets = {};
vm.runInNewContext(compile('batchSheets'), { exports:sheets, require:()=>({}), crypto:webcrypto, AbortController });
const source = new File(['pixels'],'sheet.png',{type:'image/png'});
const result = { width:100,height:100,version:'sheet-regions-v1',warnings:[],regions:[[0,0,40,100],[50,0,100,100]] };
const tick = () => new Promise(resolve=>setImmediate(resolve));
test('sheet children share the immutable source and have distinct stable job identities', () => {
  const children = sheets.sheetChildren({id:'original',file:source,included:true},result);
  assert.equal(children.length,2); assert.notEqual(children[0].id,children[1].id);
  assert.equal(children[0].sheet,children[1].sheet); assert.equal(children[0].sheet.file,source);
  assert.deepEqual(children[0].bounds,result.regions[0]);
  const single = sheets.sheetChildren({id:'one',file:source,included:true},{...result,regions:[result.regions[0]]});
  assert.equal(single[0].file,source); assert.equal(single[0].bounds,undefined);
  const empty = sheets.sheetChildren({id:'empty',file:source,included:true},{...result,regions:[]});
  assert.equal(empty.length,1); assert.equal(empty[0].selectionStatus,'error');
});
test('detection is serial and disposal discards a late reply',async()=>{
  let finish, calls=0;const changes=[];
  const queue=new sheets.BatchSheetDetection((item,children)=>changes.push([item.id,children]),()=>{calls++;return new Promise(resolve=>{finish=resolve;});});
  queue.sync([{id:'a',file:source,included:true},{id:'b',file:source,included:true}],true);
  assert.equal(calls,1);finish(result);await tick();assert.equal(calls,2);assert.equal(changes.length,1);
  queue.dispose();finish(result);await tick();assert.equal(changes.length,1);
});
test('resource refusal stops further detection until the blocked item is excluded',async()=>{
  const initial=[{id:'a',file:source,included:true},{id:'b',file:source,included:true}];let state=initial,calls=0;
  const queue=new sheets.BatchSheetDetection((item,children)=>{state=state.flatMap(row=>row.id===item.id?children:[row]);},async()=>{calls++;throw new Error('Another job is using the hardware.');});
  queue.sync(state,true);await tick();assert.equal(calls,1);assert.match(state[0].selectionError,/Detection paused/);
  queue.sync(state,true);await tick();assert.equal(calls,1);
  state[0].included=false;queue.sync(state,true);await tick();assert.equal(calls,2);queue.dispose();
});
test('reviewed uploads share the sheet receipt and stop at an unacknowledged child',async()=>{
  const api={};const requests=[];let fail=false;
  vm.runInNewContext(compile('batchApi'),{exports:api,FormData,fetch:async(url,init)=>{
    requests.push({url,body:init.body});
    if(url.endsWith('/sheets')) return {ok:true,json:async()=>({id:'a'.repeat(64)})};
    if(fail) throw new Error('connection lost');
    return {ok:true,json:async()=>({id:init.body.get('upload_id')})};
  }});
  const files=[new File(['a'],'one.png'),new File(['b'],'two.png')];
  const children=sheets.sheetChildren({id:'source',file:source,included:true},result);
  const reviewed=new Map(files.map((file,index)=>[file,{...children[index],file}]));const progress=[];
  await api.uploadBatchImages('group',files,n=>progress.push(n),new AbortController().signal,undefined,reviewed);
  assert.equal(requests.filter(r=>r.url.endsWith('/sheets')).length,1);
  assert.equal(requests[1].body.get('upload_id'),children[0].id);
  assert.equal(requests[1].body.get('bounds'),JSON.stringify(result.regions[0]));
  assert.deepEqual(progress,[1,2]);
  fail=true;progress.length=0;
  await assert.rejects(api.uploadBatchImages('group',files,n=>progress.push(n),new AbortController().signal,undefined,reviewed),/connection lost/);
  assert.deepEqual(progress,[]);
});

test('subject validation rejects empty or mismatched masks and releases bitmaps',async()=>{
  const module={};let closed=0,alpha=0,width=20;
  vm.runInNewContext(compile('batchSheets'),{exports:module,require:()=>({}),
    createImageBitmap:async()=>({width,height:20,close:()=>closed++}),
    document:{createElement:()=>({getContext:()=>({clearRect(){},drawImage(){},getImageData:()=>({data:new Uint8ClampedArray([1,2,3,alpha])})})})}});
  await assert.rejects(module.validateSheetSubject(source,20,20,new AbortController().signal),/empty/);
  alpha=255;await module.validateSheetSubject(source,20,20,new AbortController().signal);
  width=10;await assert.rejects(module.validateSheetSubject(source,20,20,new AbortController().signal),/dimensions/);
  assert.equal(closed,3);
});
