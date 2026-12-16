const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const allocations = [];
const context = vm.createContext({ Float32Array: class extends Float32Array {
  constructor(...args) { allocations.push(args[0]); super(...args); }
}});
vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static/gateway.js"), "utf8")
  + "\nglobalThis.decode = {cloud:gatewayDecodeCloud,scan:gatewayDecodeScan,grid:gatewayDecodeGrid};", context);
const fields = [{name:"x",offset:0,datatype:7},{name:"y",offset:4,datatype:7},{name:"z",offset:8,datatype:7}];

test("inconsistent point-cloud layout is rejected before an output allocation", () => {
  allocations.length = 0;
  const result = context.decode.cloud({width:1000000,height:1,point_step:12,row_step:12000000,fields}, new ArrayBuffer(12));
  assert.equal(result, null);
  assert.equal(allocations.length, 0);
});

test("valid padded rows decode coordinates in the correct order", () => {
  const buffer = new ArrayBuffer(32);
  new Float32Array(buffer).set([1,2,3,0,4,5,6,0]);
  const result = context.decode.cloud({width:1,height:2,point_step:12,row_step:16,fields}, buffer);
  assert.deepEqual(Array.from(result), [1,2,3,4,5,6]);
});

test("large valid clouds have a bounded output and malformed grid/scan dimensions fail", () => {
  const result = context.decode.cloud({width:500000,height:1,point_step:12,row_step:6000000,fields}, new ArrayBuffer(6000000));
  assert.ok(result.length <= 400000 * 3);
  assert.equal(context.decode.grid({width:1000000000,height:1}, new ArrayBuffer(4)), null);
  assert.equal(context.decode.scan({ranges_count:-1}, new ArrayBuffer(4)), null);
});


test("camera recovery retries streaming after a temporary snapshot fallback", () => {
  let now = 1000;
  const cameraContext = vm.createContext({
    state: { settings: { gatewayUrl: "http://gateway" } }, location: { origin: "http://client" },
    URL, Date: { now: () => now },
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static/gateway.js"), "utf8")
    + "\nglobalThis.updateCamera=gatewayUpdateCamera;", cameraContext);
  const attributes = {};
  const img = { dataset: {}, getAttribute: name => attributes[name], removeAttribute: name => delete attributes[name],
    set src(value) { attributes.src = value; } };
  const source = { id: "rgb", status: "ready", stream_path: "/api/v1/sources/rgb/stream", snapshot_path: "/api/v1/sources/rgb/snapshot" };
  assert.equal(cameraContext.updateCamera(img, source).stream, true);
  img.onerror();
  now += 1000;
  assert.equal(cameraContext.updateCamera(img, source).stream, false);
  assert.match(attributes.src, /snapshot/);
  now += 3000;
  assert.equal(cameraContext.updateCamera(img, source).stream, true);
  assert.match(attributes.src, /stream$/);
});


test("a silent socket falls back to structured snapshots and render changes replace the socket", async () => {
  const sockets = [], requests = [], samples = [];
  let now = 1000;
  const ctx = vm.createContext({
    state: {settings:{gatewayUrl:'http://gateway'}}, document:{hidden:false}, location:{origin:'http://client'}, URL,
    Date: {now: () => now},
    WebSocket: class { constructor(url){this.url=url;sockets.push(this);} close(){this.closed=true;} },
    fetch: async (url) => {requests.push(url);return {ok:true,status:200,headers:{get:()=>null},json:async()=>({linear_velocity:{x:.03}})};},
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../../src/robonix_client/static/gateway.js'),'utf8')+
    '\nglobalThis.viewApi={open:gatewayOpenView,refresh:gatewayRefreshView};',ctx);
  const source={id:'odom',kind:'odometry',ws_path:'/api/v1/sources/odom/ws',snapshot_path:'/api/v1/sources/odom/snapshot'};
  const view=ctx.viewApi.open(source,{onSample:s=>samples.push(s)});
  await ctx.viewApi.refresh(view,source,{aborted:false});
  assert.equal(requests.length,1);assert.equal(samples.length,1);
  sockets[0].onmessage({data:JSON.stringify({linear_velocity:{x:.04}})});
  await ctx.viewApi.refresh(view,source,{aborted:false});
  assert.equal(requests.length,1);
  now += 9000;
  await ctx.viewApi.refresh(view, source, { aborted: false });
  assert.equal(requests.length, 1);
  sockets[0].onclose();
  await ctx.viewApi.refresh(view, source, { aborted: false });
  assert.equal(requests.length, 2);
  await ctx.viewApi.refresh(view,{...source,kind:'fields',render_query:'?kind=fields',ws_path:source.ws_path+'?kind=fields'}, {aborted:false});
  assert.ok(sockets[1].closed);
  assert.equal(sockets.length, 3);
});
