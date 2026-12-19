import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) { if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context); throw error; }
} });
import Module from 'manifold-3d';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const model = await import('../src/features/cookie-cutter/model.ts');
const curves = await import('../src/features/cookie-cutter/curves.ts');
const { traceMask, prepareOutline } = await import('../src/features/cookie-cutter/trace.ts');
const { buildCutter, binaryStl } = await import('../src/features/cookie-cutter/geometry.ts');
const { cutterGlb, exportCutter3mf } = await import('../src/features/cookie-cutter/export.ts');
const { cutterImageFile, generateCutterImage } = await import('../src/features/cookie-cutter/intake.ts');
const wasm = await Module(); wasm.setup();
const square = [[100,100],[900,100],[900,900],[100,900]];
const settings = model.DEFAULT_SETTINGS;
const details = { ...model.DEFAULT_DETAILS, paths: [
  { points: [[280,300],[350,280],[380,340],[300,370]], closed: true },
  { points: [[620,300],[700,280],[730,340],[650,370]], closed: true },
  { points: [[280,560],[400,650],[600,650],[720,560]], closed: false },
] };
function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x,y), (y*width+x)*4);
  return data;
}
function topology(mesh) {
  const edges = new Map(); let volume = 0;
  const vertex = i => Array.from(mesh.positions.slice(i*3,i*3+3));
  const key = i => vertex(i).map(v=>v.toFixed(5)).join(',');
  for(let i=0;i<mesh.indices.length;i+=3) {
    const ids=Array.from(mesh.indices.slice(i,i+3)),[a,b,c]=ids.map(vertex);
    volume+=(a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]))/6;
    for(let j=0;j<3;j++) { const a=key(ids[j]),b=key(ids[(j+1)%3]),id=[a,b].sort().join('|'); const value=edges.get(id)||{count:0,direction:0};value.count++;value.direction+=a<b?1:-1;edges.set(id,value); }
  }
  assert.ok(volume>0);for(const value of edges.values()){assert.equal(value.count,2);assert.equal(value.direction,0);}
  assert.ok(Math.abs(volume-mesh.volume)<0.02);
}

test('opaque drawing traces largest outline, reports discarded pieces and fills holes',()=>{
  const data=image(64,64,(x,y)=>{ const body=x>=8&&x<45&&y>=10&&y<50, hole=x>=20&&x<28&&y>=20&&y<30, island=x>=53&&x<59&&y>=10&&y<16;return [body&&!hole||island?0:255,body&&!hole||island?0:255,body&&!hole||island?0:255,255]; });
  const result=traceMask(data,64,64,'auto',128),points=prepareOutline(result.points,3);
  assert.equal(result.mode,'dark');assert.equal(result.discarded,1);assert.equal(points.length,4);model.validateOutline(points);
  const b=model.bounds(points);assert.ok(Math.abs((b.maxX-b.minX)/(b.maxY-b.minY)-37/40)<1e-6);
});
test('auto trace reads the border for inverted silhouettes and transparent cutouts', () => {
  const shape = (x, y) => x >= 9 && x < 42 && y >= 12 && y < 49;
  const light = image(64, 64, (x, y) => {
    const tone = shape(x, y) ? 250 : 5;
    return [tone, tone, tone, 255];
  });
  const alpha = image(64, 64, (x, y) => [120, 120, 120, shape(x, y) ? 255 : 0]);
  const inverted = traceMask(light, 64, 64, 'auto', 128);
  const cutout = traceMask(alpha, 64, 64, 'auto', 128);
  assert.equal(inverted.mode, 'light');
  assert.equal(cutout.mode, 'alpha');
  assert.deepEqual(prepareOutline(inverted.points, 3), prepareOutline(cutout.points, 3));
});
const diamond=[[500,100],[900,500],[500,900],[100,500]];
test('cubic curves interpolate every anchor with continuous tangents and adaptive chord accuracy',()=>{
  const spans=curves.curveSpans(diamond,true,1);
  for(let i=0;i<spans.length;i++){
    const s=spans[i],previous=spans[(i+spans.length-1)%spans.length];
    assert.deepEqual(s.a,diamond[i]);assert.deepEqual(s.b,diamond[(i+1)%4]);
    assert.deepEqual(s.c1.map((v,j)=>v-s.a[j]),previous.b.map((v,j)=>v-previous.c2[j]));
    const samples=curves.flattenSpan(s,.25);assert.deepEqual(samples[0],s.a);assert.deepEqual(samples.at(-1),s.b);assert.ok(samples.length>10);
    for(let k=0;k<=1000;k++){
      const t=k/1000,q=1-t,p=[0,1].map(j=>q*q*q*s.a[j]+3*q*q*t*s.c1[j]+3*q*t*t*s.c2[j]+t*t*t*s.b[j]);
      let distance=Infinity;for(let v=1;v<samples.length;v++){const a=samples[v-1],b=samples[v],dx=b[0]-a[0],dy=b[1]-a[1],u=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy||1)));distance=Math.min(distance,Math.hypot(p[0]-a[0]-u*dx,p[1]-a[1]-u*dy));}
      assert.ok(distance<=.251,`curve deviation ${distance}`);
    }
  }
});
test('straight mode and explicit sharp corners retain original points while curved hit tests follow the curve',()=>{
  assert.equal(curves.flattenCurve(diamond,true,0),diamond);
  const spans=curves.curveSpans(diamond,true,1,[0]);assert.deepEqual(spans[0].c1,diamond[0]);assert.deepEqual(spans.at(-1).c2,diamond[0]);
  const sample=curves.flattenSpan(curves.curveSpans(diamond,true,1)[0])[5],hit=curves.nearestCurveSegment(sample,diamond,true,1);
  assert.equal(hit.index,0);assert.ok(hit.distance<.51);
  assert.deepEqual(curves.insertCornerIndex([0,2,4],1),[0,3,5]);assert.deepEqual(curves.removeCornerIndex([0,2,4],2),[0,3]);
  const open=curves.flattenCurve([[100,200],[500,800],[900,200]],false,1);assert.deepEqual(open[0],[100,200]);assert.deepEqual(open.at(-1),[900,200]);
});
test('curve settings and corner metadata survive design/history serialization and invalid data is rejected',()=>{
  const design={version:1,name:'Curved',points:diamond,settings,curvature:.8,cornerPoints:[0],details:{...details,paths:details.paths.map(p=>({...p,corners:[0]}))}};
  assert.deepEqual(model.parseDesign(JSON.stringify(design)),design);
  const svg=model.outlineSvg(design);assert.match(svg,/<path d="M .*C /);assert.ok(!svg.includes('<polygon'));
  for(const invalid of [{...design,curvature:-1},{...design,curvature:1.1},{...design,cornerPoints:[4]},{...design,cornerPoints:[1,1]}])assert.throws(()=>model.parseDesign(JSON.stringify(invalid)));
  assert.throws(()=>curves.validateCurvature(NaN));assert.throws(()=>curves.flattenSpan(curves.curveSpans(diamond,true,1)[0],0));
});
test('actual curved cutter and stamp solids remain oriented, connected and exact size with recessed details',()=>{
  for(const amount of [.4,1])for(const mode of ['outline','combined','stamp']){
    const mesh=buildCutter(wasm,diamond,settings,{...details,mode},amount);topology(mesh);
    assert.equal(mesh.dimensions[2],mode==='stamp'?5:16);
    const physical=model.physicalOutline(diamond,settings.size,amount),b=model.bounds(physical);assert.equal(Math.max(b.maxX-b.minX,b.maxY-b.minY),90);
    assert.ok(mesh.triangles>200);
  }
});
test('tiny imported curves enlarged to 250 mm keep bounded tessellation and their requested cavity size',()=>{
  const tiny=diamond.map(([x,y])=>[500+(x-500)/100,500+(y-500)/100]);
  const normal=model.drawingOutline(diamond,1,[],250),small=model.drawingOutline(tiny,1,[],250);
  assert.ok(small.length>=normal.length);
  assert.equal(small.length,curves.flattenCurve(tiny,true,1,[],.03*8/250).length);
  const physical=model.physicalOutline(tiny,250,1),b=model.bounds(physical);assert.equal(b.maxX-b.minX,250);assert.equal(b.maxY-b.minY,250);
  topology(buildCutter(wasm,tiny,{...settings,size:250},undefined,1));
});
test('combined impression ridges are connected, closed and recessed below the cutting tip',()=>{
  const mesh=buildCutter(wasm,square,settings,details);topology(mesh);
  assert.equal(mesh.dimensions[2],settings.height);
  let ridgeVertices=0;
  for(let i=0;i<mesh.positions.length;i+=3){
    const [x,y,z]=mesh.positions.slice(i,i+3);
    if(Math.abs(x)<40&&Math.abs(y)<40&&z>2.01){assert.ok(z<=settings.height-details.setback+.0001);if(Math.abs(z-14)<.0001)ridgeVertices++;}
  }
  assert.ok(ridgeVertices>20);
});
test('separate stamp has exact relief, bed backing, clearance and valid STL/GLB',async()=>{
  const mesh=buildCutter(wasm,square,settings,{...details,mode:'stamp'});topology(mesh);
  assert.ok(Math.abs(mesh.dimensions[0]-(settings.size-1.2))<.001);
  assert.equal(mesh.dimensions[2],2+details.relief);
  assert.equal(Math.min(...Array.from(mesh.positions).filter((_,i)=>i%3===2)),0);
  assert.equal(new DataView(binaryStl(mesh)).getUint32(80,true),mesh.triangles);
  const previous=globalThis.FileReader;
  globalThis.FileReader=class { readAsArrayBuffer(blob){blob.arrayBuffer().then(value=>{this.result=value;this.onloadend?.();});} };
  try{const glb=await cutterGlb(mesh);assert.ok(glb.size>100);}finally{globalThis.FileReader=previous;}
});
test('outer-only retains exactly original cutter even when detail strokes are stored',()=>{
  const plain=buildCutter(wasm,square,settings),outer=buildCutter(wasm,square,settings,{...details,mode:'outline'});
  assert.deepEqual(outer,plain);
});
test('detail schema roundtrips open/closed strokes and rejects malformed or unbounded input',()=>{
  const design={version:1,name:'Face',points:square,settings,details};
  assert.deepEqual(model.parseDesign(JSON.stringify(design)),design);
  assert.match(model.outlineSvg(design),/impression-lines/);
  for(const invalid of [{...details,width:0},{...details,setback:20},{...details,mode:'surprise'},{...details,paths:[]},{...details,paths:[null]},{...details,paths:[{points:[[1,2]],closed:false}]},{...details,paths:[{points:[[1,2],[NaN,3]],closed:false}]},{...details,paths:Array(161).fill(details.paths[0])}]) assert.throws(()=>model.validateDetails(invalid));
  const outside=buildCutter(wasm,square,settings,{...details,paths:[{points:[[0,0],[20,20]],closed:false}]});
  topology(outside);assert.deepEqual(outside.adjustments.removedStrokes,[0]);
});
test('transparent and light-on-dark masks produce the same silhouette independent of RGB transparency',()=>{
  const shape=(x,y)=>x>=8&&x<50&&y>=10&&y<48;
  const alpha=traceMask(image(64,64,(x,y)=>[0,0,0,shape(x,y)?255:0]),64,64,'auto',128);
  const light=traceMask(image(64,64,(x,y)=>[shape(x,y)?255:0,shape(x,y)?255:0,shape(x,y)?255:0,255]),64,64,'light',128);
  assert.equal(alpha.mode,'alpha');assert.deepEqual(prepareOutline(alpha.points,3),prepareOutline(light.points,3));
});
test('empty/full/oversized masks and invalid thresholds fail with actionable errors',()=>{
  assert.throws(()=>traceMask(image(30,30,()=>[255,255,255,255]),30,30,'dark',128),/No usable/);
  assert.throws(()=>traceMask(image(30,30,()=>[0,0,0,255]),30,30,'dark',128),/entire image/);
  assert.throws(()=>traceMask(new Uint8ClampedArray(4),1000,1,'auto',128),/768/);
  assert.throws(()=>traceMask(new Uint8ClampedArray(16),2,2,'auto',NaN),/threshold/);
});
test('validation rejects crossed, touching, folded, nonfinite and excessive contours',()=>{
  for(const points of [ [[100,100],[900,900],[100,900],[900,100]], [[0,0],[900,0],[500,0],[500,700]], [[0,0],[900,0],[500,700],[900,0],[0,900]], [[NaN,100],[900,100],[400,900]], Array(513).fill([100,100]) ]) assert.throws(()=>model.validateOutline(points));
  model.validateOutline(square);
  assert.throws(()=>model.validateSettings({...settings,edge:2}),/edge/);
  assert.throws(()=>model.validateSettings({...settings,wall:2.5,rim:2}),/grip/);
  assert.throws(()=>model.validateSettings({...settings,size:Infinity}),/size/);
});
test('physical outline preserves asymmetry, winding and the requested cavity size',()=>{
  const points=[[100,100],[900,100],[600,350],[100,900]],physical=model.physicalOutline(points,75),b=model.bounds(physical);
  assert.equal(Math.max(b.maxX-b.minX,b.maxY-b.minY),75);assert.ok(model.signedArea(physical)>0);
  assert.deepEqual(physical,model.physicalOutline([...points].reverse(),75));
});
test('actual WASM solid is connected, oriented and watertight at exact mm dimensions',()=>{
  const mesh=buildCutter(wasm,square,settings);assert.deepEqual(mesh.dimensions,[98,98,16]);topology(mesh);
  // Exact volume of the three nested rectangular rings (round corners accounted separately).
  const tip=90*90,roundedArea=w=>(90+2*w)**2-(4-Math.PI)*w*w-tip;
  const expected=roundedArea(4)*2+roundedArea(1.4)*12+roundedArea(.6)*2;
  assert.ok(Math.abs(mesh.volume-expected)<1);
});
test('heart, star and circle remain watertight on repeated builds and at two sizes',()=>{
  for(const kind of ['heart','star','circle'])for(const size of [45,120]) {
    const points=model.sampleOutline(kind),a=buildCutter(wasm,points,{...settings,size}),b=buildCutter(wasm,points,{...settings,size});topology(a);
    assert.deepEqual(a.positions,b.positions);assert.deepEqual(a.indices,b.indices);assert.equal(a.dimensions[2],16);
    assert.ok(Math.abs(Math.max(...a.dimensions.slice(0,2))-size-8)<.05);
  }
});
test('narrow facing walls are joined automatically without changing the editable outline',()=>{
  const notch=[[100,100],[490,100],[490,700],[510,700],[510,100],[900,100],[900,900],[100,900]];
  const original=JSON.stringify(notch),mesh=buildCutter(wasm,notch,settings);
  topology(mesh);assert.ok(mesh.adjustments.wallRegions.length);assert.equal(JSON.stringify(notch),original);
  assert.ok(Math.abs(mesh.dimensions[2]-settings.height)<1e-5);
});

test('offset-created pockets are filled and retain a single printable solid at multiple sizes',()=>{
  const pocket=[[100,100],[490,100],[490,300],[420,300],[420,700],[580,700],[580,300],[510,300],[510,100],[900,100],[900,900],[100,900]];
  for(const size of [60,90,150]){const mesh=buildCutter(wasm,pocket,{...settings,size});topology(mesh);assert.ok(mesh.adjustments.wallRegions.length);}
});

test('near-wall strokes merge, exterior fragments trim, and wholly exterior strokes are identified',()=>{
  const paths=[{points:[[100,350],[400,350]],closed:false},{points:[[50,600],[500,600]],closed:false},{points:[[20,20],[40,40]],closed:false}];
  const source=JSON.stringify(paths),mesh=buildCutter(wasm,square,settings,{...details,paths});
  topology(mesh);assert.deepEqual(mesh.adjustments.removedStrokes,[2]);
  assert.deepEqual(mesh.adjustments.trimmedStrokes,[0,1]);assert.deepEqual(mesh.adjustments.joinedStrokes,[0,1]);
  assert.ok(mesh.adjustments.detailRegions.length);assert.equal(JSON.stringify(paths),source);
  const stamp=buildCutter(wasm,square,settings,{...details,mode:'stamp',paths});topology(stamp);
  assert.equal(stamp.adjustments.joinedStrokes.length,0);assert.ok(stamp.dimensions[0]<settings.size);
});
test('binary STL contains all actual triangles with finite coordinates and mm bounds',()=>{
  const mesh=buildCutter(wasm,square,settings),view=new DataView(binaryStl(mesh));assert.equal(view.getUint32(80,true),mesh.triangles);
  assert.equal(view.byteLength,84+mesh.triangles*50);const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for(let offset=84;offset<view.byteLength;offset+=50)for(let v=0;v<3;v++)for(let k=0;k<3;k++){const value=view.getFloat32(offset+12+v*12+k*4,true);assert.ok(Number.isFinite(value));min[k]=Math.min(min[k],value);max[k]=Math.max(max[k],value);}
  assert.deepEqual(max.map((v,i)=>v-min[i]),[98,98,16]);
});
test('design/SVG roundtrip keeps dimensions and rejects arbitrary or oversized files',()=>{
  const design={version:1,name:'<Unsafe title>',points:square,settings},parsed=model.parseDesign(JSON.stringify(design));assert.deepEqual(parsed,design);
  const svg=model.outlineSvg(design);assert.match(svg,/width="90mm"/);assert.ok(!svg.includes('<Unsafe'));
  assert.throws(()=>model.parseDesign(JSON.stringify({...design,version:2})),/design/);assert.throws(()=>model.parseDesign(' '.repeat(100001)),/large/);
});
test('GLB and existing 3MF upload contract explicitly preserve units and Z-up orientation',async()=>{
  // GLTFExporter uses FileReader in browsers. Minimal Node implementation for its real binary path.
  const previous=globalThis.FileReader;
  globalThis.FileReader=class { readAsArrayBuffer(blob){blob.arrayBuffer().then(value=>{this.result=value;this.onloadend?.();});} };
  const mesh=buildCutter(wasm,square,settings);let request;
  const previousFetch=globalThis.fetch;globalThis.fetch=async(url,options)=>{request={url,...options};return {ok:true,json:async()=>({status:'completed',path:'C:/test/cutter.3mf',size_bytes:100})};};
  try {
    const blob=await cutterGlb(mesh);assert.ok(blob.size>1000);
    const buffer=await blob.arrayBuffer(),view=new DataView(buffer);assert.equal(view.getUint32(0,true),0x46546c67);
    const json=JSON.parse(new TextDecoder().decode(buffer.slice(20,20+view.getUint32(12,true))));
    const pos=json.accessors.find(a=>a.type==='VEC3'&&a.min);assert.ok(Math.abs(pos.max[0]-pos.min[0]-.098)<1e-7);assert.ok(Math.abs(pos.max[1]-pos.min[1]-.016)<1e-7);
    await exportCutter3mf(mesh,'test',new AbortController().signal,'C:/test/cutter.3mf');
    assert.equal(request.body.get('auto_level'),'true');assert.equal(request.body.get('apply_transforms'),'true');assert.equal(request.body.get('repair'),'false');assert.equal(request.body.get('units'),'mm');
    globalThis.fetch=async()=>({ok:false,json:async()=>({detail:'Export rejected'})});
    await assert.rejects(exportCutter3mf(mesh,'test',new AbortController().signal,'C:/test/cutter.3mf'),/Export rejected/);
    const controller=new AbortController();controller.abort();await assert.rejects(exportCutter3mf(mesh,'test',controller.signal,'C:/test/cutter.3mf'),/cancelled/);
  }finally{globalThis.FileReader=previous;globalThis.fetch=previousFetch;}
});
test('Tools menu exposes cutter and the application enables native project persistence',()=>{
  const root=new URL('../src/',import.meta.url),app=readFileSync(new URL('App.tsx',root),'utf8'),drop=readFileSync(new URL('components/DropZone.tsx',root),'utf8');
  assert.match(drop,/label: 'Cookie cutter'/);assert.match(app,/onOpenCookieCutter=\{/);
  assert.match(app, /<CookieCutterWorkspace[^>]*projectManaged/);
});

test('cutter intake accepts exactly one bounded image and preserves its original File',()=>{
  const file=new File(['png'],'shape.png',{type:'image/png'});assert.equal(cutterImageFile([file]),file);
  assert.throws(()=>cutterImageFile([]),/one image/);assert.throws(()=>cutterImageFile([file,file]),/one image/);
  assert.throws(()=>cutterImageFile([new File([],'empty.png')]),/20 MB/);
  assert.throws(()=>cutterImageFile([new File([new Uint8Array(20*1024*1024+1)],'large.png')]),/20 MB/);
});
test('prompt requests the selected local model with flat-silhouette instructions and no 3D view optimizer',async()=>{
  const previous=globalThis.fetch;let calls=0,body;
  globalThis.fetch=async(url,options)=>{calls++;assert.equal(url,'http://127.0.0.1:8765/text2image');assert.equal(options.method,'POST');body=options.body;return {ok:true,json:async()=>({image_b64:btoa('fixture')})};};
  try{const file=await generateCutterImage({kind:'prompt',prompt:'  friendly fox  ',modelId:'flux2-klein-9b'},new AbortController().signal);
    assert.equal(file.type,'image/png');assert.equal(await file.text(),'fixture');assert.equal(calls,1);assert.equal(body.get('model_id'),'flux2-klein-9b');assert.equal(body.get('enable_view_optimizer'),'false');assert.equal(body.get('view_mode'),'auto');assert.match(body.get('prompt'),/friendly fox/);assert.match(body.get('prompt'),/solid black silhouette/);
  }finally{globalThis.fetch=previous;}
});
test('invalid or cancelled prompt never submits a model job',async()=>{
  const previous=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('must not submit');};
  try{
    for(const prompt of ['', ' '.repeat(10),'a'.repeat(2001)])await assert.rejects(generateCutterImage({kind:'prompt',prompt,modelId:'model'},new AbortController().signal),/1–2000/);
    await assert.rejects(generateCutterImage({kind:'prompt',prompt:'fox',modelId:''},new AbortController().signal),/Choose an image model/);
    const controller=new AbortController();controller.abort();await assert.rejects(generateCutterImage({kind:'prompt',prompt:'fox',modelId:'model'},controller.signal),/cancelled/);assert.equal(calls,0);
  }finally{globalThis.fetch=previous;}
});
test('model failure, missing image and late cancelled response never become cutter input',async()=>{
  const previous=globalThis.fetch;
  try{
    globalThis.fetch=async()=>({ok:false,status:409,json:async()=>({error:'Another image or mesh generation is still running.'})});
    await assert.rejects(generateCutterImage({kind:'prompt',prompt:'fox',modelId:'model'},new AbortController().signal),/still running/);
    globalThis.fetch=async()=>({ok:true,json:async()=>({})});await assert.rejects(generateCutterImage({kind:'prompt',prompt:'fox',modelId:'model'},new AbortController().signal),/usable/);
    const controller=new AbortController();globalThis.fetch=async()=>({ok:true,json:async()=>{controller.abort();return {image_b64:btoa('late')};}});await assert.rejects(generateCutterImage({kind:'prompt',prompt:'fox',modelId:'model'},controller.signal),/cancelled/);
  }finally{globalThis.fetch=previous;}
});

const { cricutArtwork, cricutSvg } = await import('../src/features/cookie-cutter/cricut.ts');

test('Cricut uses the cavity size, drawing orientation and closed paths only', () => {
  const design = { version: 1, name: '<image/>', settings, points: [[100,100],[900,100],[100,500]] };
  const art = cricutArtwork(design);
  assert.equal(art.viewBox, '0 0 90 45');
  assert.equal(art.layers.length, 1);
  assert.match(art.layers[0].d, /90 0/);
  assert.match(art.layers[0].d, /0 45/);
  assert.doesNotMatch(art.layers[0].d, /90 45/);
  const svg = cricutSvg(art);
  assert.match(svg, /width="90mm" height="45mm"/);
  assert.doesNotMatch(svg, /<image|<text|stroke|transform|NaN|Infinity/);
  assert.throws(() => cricutArtwork({...design, points: []}));
  assert.throws(() => cricutArtwork({...design, settings: {...settings, size: -1}}));
});

test('Cricut details reuse fitted closed ridge faces only when requested', () => {
  for (const mode of ['stamp','combined']) {
    const design = {points:square, settings, details:{...details, mode, paths:[
      {points:[[0,500],[1000,500]], closed:false}, {points:[[0,0],[20,20]], closed:false},
    ]}};
    const mesh = buildCutter(wasm,square,settings,design.details);
    assert.deepEqual(mesh.adjustments.removedStrokes,[1]);
    assert.equal(cricutArtwork(design).layers.length,1);
    const art = cricutArtwork(design,mesh.detailCutPath);
    assert.equal(art.layers.length,2);
    const path = art.layers[1].d;
    assert.match(path,/^M[^M]+Z$/);
    const coords = path.match(/-?[\d.]+/g).map(Number);
    const xs = coords.filter((_,i)=>!(i%2)), ys = coords.filter((_,i)=>i%2);
    const margin = mode==='stamp' ? .7 : 0;
    assert.ok(Math.abs(Math.min(...xs)-margin)<.001);
    assert.ok(Math.abs(Math.max(...xs)-(90-margin))<.001);
    assert.ok(Math.abs(Math.max(...ys)-Math.min(...ys)-details.width)<.001);
    assert.equal(cricutArtwork({...design,details:{...details,mode:'outline'}},mesh.detailCutPath).layers.length,1);
  }
});

test('Cricut preserves nested holes, merged paths and smoothed outlines', () => {
  const design = {points:diamond,settings,details:{...details,mode:'stamp'},curvature:.8};
  const mesh = buildCutter(wasm,diamond,settings,design.details,.8);
  const art = cricutArtwork(design,mesh.detailCutPath);
  assert.equal(art.layers[1].d.match(/Z/g).length,5);
  assert.equal(art.layers[0].d.match(/L/g).length,model.physicalOutline(diamond,90,.8).length-1);
  assert.equal(cricutSvg(art).match(/fill-rule="evenodd"/g).length,2);
});
