const {test, expect} = require('@playwright/test');

test('RTDL node, history and Executor share readable JSON and lossless image copying', async ({page, context}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/**', route => route.fulfill({json: {available: false}}));
  await page.goto('/#chat');
  await page.waitForFunction(() => typeof renderPlan === 'function' && state.activePage === 'chat');
  await page.locator('#toggleInspector').click();
  const original = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 144;
    const ctx = canvas.getContext('2d');
    const colors = ['#e5dacf', '#ddac74', '#c97564', '#8a739d', '#344269'];
    colors.forEach((color, index) => {
      ctx.fillStyle = color;
      ctx.fillRect(index * 64, 0, 64, 144);
    });
    const url = canvas.toDataURL();
    const output = JSON.stringify({frames: [{data: url.slice(url.indexOf(',') + 1).replace(/.{64}/g, '$&\n')}, {url}]});
    state.taskState = {taskId:'A', tasks:[{taskId:'A', goal:'Camera status', status:'done', planIds:['current','previous']}]};
    state.planRecords = ['current','previous'].map(id => ({
      key: id + ':1',
      plan: {planId:id, round:1, nodes:[{index:0, opId:id, call:{
        callId:id, name:'snapshot', providerId:'camera', contractId:'camera/snapshot',
        args:{quality:0.9, depth:false, label:'<img src=x>', filter:null},
      }}]},
      nodeStates:{0:{nodeIndex:0, state:'SUCCEEDED', leafResult:{callId:id,output}}},
      batches:[],
    }));
    renderPlan();
    return output;
  });
  async function inspect(selector) {
    const detail = page.locator(selector);
    const pre = detail.locator('.args');
    await expect(detail.locator('.detail-image img')).toHaveCount(1);
    await expect(detail.locator('.detail-image img')).toHaveJSProperty('naturalWidth', 320);
    await expect(detail.locator('.detail-image img')).toBeInViewport();
    await expect(pre).not.toContainText('iVBOR');
    await expect(pre).toContainText('<img src=x>');
    await expect(pre.locator('img')).toHaveCount(0);
    const layout = await pre.evaluate(el => ({
      colors:new Set(['key','str','lit','num'].map(kind => getComputedStyle(el.querySelector('.hl-' + kind)).color)).size,
      height:el.clientHeight, width:el.clientWidth, content:el.scrollWidth,
      overflow:el.parentElement.scrollWidth - el.parentElement.clientWidth,
    }));
    expect(layout.colors).toBe(4);
    expect(layout.height).toBeGreaterThan(300);
    expect(layout.content).toBeLessThanOrEqual(layout.width);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    await detail.locator('.detail-tools button').click();
    const payload = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    expect((payload.result.leafResult || payload.result).output).toBe(original);
  }
  await page.locator('[data-plan-tree] .bt-node').first().click();
  await inspect('#nodeDetailModal');
  await page.locator('#closeNodeDetail').click();
  await page.locator('#openRtdlHistory').click();
  await page.locator('#rtdlHistoryTrees .bt-node').first().click();
  await inspect('#rtdlHistoryModal');
  await page.locator('#closeRtdlHistory').click();
  await page.locator('[data-sidebar-view="executor"]').click();
  await page.locator('.goal-card .call-detail-trigger').first().click();
  await inspect('#callDetailModal');
  await page.locator('#callDetailBody').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator('#closeCallDetail').click();
  await page.locator('#openActiveRtdl').click();
  await page.locator('#savedRtdlList summary').first().click();
  await page.locator('#savedRtdlList details[open] .call-detail-trigger').first().click();
  await inspect('#callDetailModal');
  await page.locator('#closeCallDetail').click();
  await page.locator('#closeActiveRtdl').click();
  await expect(page.locator('#activeRtdlModal')).toBeHidden();
  await page.locator('#closeInspectorBtn').click();
  await expect(page.locator('#chatSidebar')).not.toHaveClass(/open/);
});
