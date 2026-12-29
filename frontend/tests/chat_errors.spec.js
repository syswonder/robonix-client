const { test, expect } = require('@playwright/test');

async function prepareChat(page) {
  await page.route('**/api/**', route => {
    const url = route.request().url();
    const body = url.includes('/api/defaults')
      ? {}
      : url.includes('/api/settings')
        ? { ok: true, settings: {} }
        : { available: false };
    return route.fulfill({ json: body });
  });
  await page.goto('/#dashboard');
  await page.waitForFunction(() => typeof handlePilotEvent === 'function' && state.activePage === 'chat');
}

async function openSidebar(page) {
  const toggle = page.locator('#mobileNavToggle');
  if (await toggle.isVisible()) await toggle.click();
}

test('sidebar new chat is translated before settings load', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('robonix.lang', 'zh'));
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/defaults', async route => {
    await pending;
    await route.fulfill({ json: {} });
  });
  try {
    await page.goto('/#settings', { waitUntil: 'domcontentloaded' });
    const nav = page.locator('#navChatBtn');
    await expect(nav).toHaveText('新对话');
    await expect(nav).toHaveAttribute('title', '新对话');
    await expect(nav).toHaveAttribute('aria-label', '新对话');
  } finally {
    release();
  }
});

test('sidebar new chat starts one session from settings and preserves the previous chat', async ({ page }) => {
  await prepareChat(page);
  const nav = page.locator('#navChatBtn');
  const original = await page.evaluate(() => {
    window.RobonixI18N.setLang('zh');
    state.messages = [{ id: 'm1', role: 'user', text: 'Original task' }];
    renderMessages();
    activatePage('settings');
    return state.sessionId;
  });
  await openSidebar(page);
  await expect(nav).not.toHaveClass(/\bactive\b/);
  await expect(nav).toHaveAccessibleName('新对话');
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await expect(nav).toHaveAccessibleName('New chat');
  const toggle = page.locator('#mobileNavToggle');
  if (await toggle.isVisible()) {
    await nav.click();
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.nav-rail')).toHaveJSProperty('inert', true);
  } else {
    await nav.evaluate(button => {
      button.addEventListener('click', () => { window.firstSession = state.sessionId; }, { once: true });
    });
    await nav.dblclick();
    expect(await page.evaluate(() => state.sessionId === window.firstSession)).toBe(true);
  }
  await expect(page.locator('.empty-chat-hero')).toBeVisible();
  expect(await page.evaluate(() => state.sessionId)).not.toBe(original);
  await expect(page.locator('#newSessionAction')).toBeVisible();
  await openSidebar(page);
  await expect(nav).toHaveClass(/\bactive\b/);
  await expect(nav).toHaveText('New chat');
  await page.locator('.history-open').filter({ hasText: 'Original task' }).click();
  await expect(page.locator('.message.user')).toContainText('Original task');
  expect(await page.evaluate(() => state.sessionId)).toBe(original);
  await openSidebar(page);
  await expect(nav).not.toHaveClass(/\bactive\b/);
  await expect(page.locator('.history-item.active')).toHaveCount(1);
});

test('sidebar new chat exposes a running task and the active history entry reopens it', async ({ page }) => {
  await prepareChat(page);
  const original = await page.evaluate(() => {
    window.RobonixI18N.setLang('en');
    state.messages = [{ id: 'm1', role: 'user', text: 'Running task' }];
    persistCurrentConversation();
    renderMessages();
    setBusy(true);
    activatePage('settings');
    return state.sessionId;
  });
  await openSidebar(page);
  await page.locator('#navChatBtn').click();
  await expect(page.getByText('Abort the running task before starting a new session.')).toBeVisible();
  expect(await page.evaluate(() => state.sessionId)).toBe(original);
  await page.evaluate(() => activatePage('settings'));
  await openSidebar(page);
  await page.locator('.history-item.active .history-open').click();
  await expect(page.locator('.message.user')).toContainText('Running task');
  expect(await page.evaluate(() => state.sessionId)).toBe(original);
  await openSidebar(page);
  await expect(page.locator('#navChatBtn')).not.toHaveClass(/\bactive\b/);
  await expect(page.locator('.history-item.active')).toHaveCount(1);
});

test('structured chat error shows localized details without replay or stored diagnostics', async ({ page }) => {
  let wsAttempts = 0;
  await page.routeWebSocket('**/ws/task', ws => {
    wsAttempts += 1;
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-err-1' }));
      ws.send(JSON.stringify({
        type: 'error',
        error: 'VLM request timed out ({seconds}s)',
        summary: 'VLM request timed out ({seconds}s)',
        summaryParams: { seconds: '30.0' },
        detail: 'gRPC DEADLINE_EXCEEDED: Pilot SubmitTask: open VLM chat stream: no response within 30.0s',
        code: 'DEADLINE_EXCEEDED',
        category: 'vlm_timeout',
        retryable: true,
      }));
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });
  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '检查机器人状态');
  await page.click('#sendButton');

  const errorBubble = page.locator('.message.error');
  await expect(errorBubble).toHaveCount(1);
  await expect(errorBubble.locator('.error-summary')).toContainText('大模型请求超时（30.0 秒未响应）');

  const infoBtn = errorBubble.locator('.error-info-btn');
  await expect(infoBtn).toBeVisible();
  await expect(errorBubble.locator('.error-detail-panel')).toBeHidden();
  await infoBtn.click();
  await expect(errorBubble.locator('.error-detail-panel')).toBeVisible();
  await expect(errorBubble.locator('.error-detail-pre')).toContainText('no response within 30.0s');

  // Switch to English and verify the error bubble updates dynamically.
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await expect(errorBubble.locator('.error-summary')).toContainText('VLM request timed out (30.0s)');
  await expect(errorBubble.locator('.error-retry-btn')).toHaveCount(0);
  expect(wsAttempts).toBe(1);
  await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain('DEADLINE_EXCEEDED');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('Pilot SubmitTask');
});

test('cut-off model replies show a localized error', async ({ page }) => {
  const summary = "The model's reply was cut off";
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({
        type: 'error', category: 'vlm_incomplete', code: 'UNAVAILABLE', error: summary, summary,
      }));
      ws.close();
    });
  });
  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '检查机器人状态');
  await page.click('#sendButton');
  const message = page.locator('.message.error .error-summary');
  await expect(message).toHaveText('大模型回复不完整，任务已中断');
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await expect(message).toHaveText(summary);
});

test('node_state error, task_state statusReason, and failed session status surface details', async ({ page }) => {
  await prepareChat(page);
  await page.evaluate(() => {
    window.RobonixI18N.setLang('en');
    handlePilotEvent({
      kind: 'node_state',
      sessionId: 's1',
      nodeState: {
        planId: 'p1',
        nodeIndex: 0,
        opId: 'move_base',
        state: 'FAILED',
        operatorDetail: '',
        leafResult: { callId: 'c1', name: 'move', success: false, error: 'nav goal timed out after 10s' },
      },
    });
    handlePilotEvent({
      kind: 'task_state',
      sessionId: 's1',
      taskState: {
        taskId: 't1',
        goal: 'go to kitchen',
        status: 'failed',
        tasks: [{ taskId: 't1', goal: 'go to kitchen', status: 'failed', statusReason: 'navigation planner unreachable' }],
      },
    });
    handlePilotEvent({
      kind: 'status',
      sessionId: 's1',
      status: { sessionId: 's1', state: 2, message: 'VLM stream idle timeout', errorInfo: { summary: 'VLM stream stalled and timed out', detail: 'VLM stream idle timeout' } },
    });
  });

  const timelineText = await page.locator('[data-event-list]').first().textContent();
  expect(timelineText).toContain('nav goal timed out after 10s');
  expect(timelineText).toContain('navigation planner unreachable');
  await expect(page.locator('.message.error .error-summary').last()).toContainText('VLM stream stalled and timed out');
  await expect(page.locator('.message.error .error-detail-pre').last()).toContainText('VLM stream idle timeout');
});

test('unexpected websocket close before done emits error and unlocks busy state', async ({ page }) => {
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-drop' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', 'hello');
  await page.click('#sendButton');

  await expect(page.locator('.message.error .error-summary')).toContainText('任务连接意外断开，执行结果未知。');
  await expect(page.locator('#sendButton')).not.toHaveClass(/\bbusy\b/);
});

test('partial reply followed by a disconnect leaves the execution outcome unknown', async ({ page }) => {
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'pilot_event', event: { kind: 'text_chunk', textChunk: 'Partial reply' } }));
      ws.close();
    });
  });
  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await page.fill('#taskInput', 'hello');
  await page.click('#sendButton');
  await expect(page.locator('.message.error')).toHaveCount(1);
  await expect(page.locator('.message.error')).toContainText('Execution outcome unknown');
  await expect(page.locator('.message.agent')).toContainText('Partial reply');
  await expect(page.locator('#sendButton')).not.toHaveClass(/\bbusy\b/);
});

test('streaming indicator, activity accordion, elapsed duration, and steer placeholder polish work across languages', async ({ page }) => {
  let finishReply;
  const streamingVisible = new Promise(resolve => { finishReply = resolve; });
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(async () => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-polish' }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'task_state',
          sessionId: 's-polish',
          taskState: { taskId: 't-polish', goal: 'inspect room', status: 'in_progress', tasks: [] },
        },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'plan',
          sessionId: 's-polish',
          plan: { planId: 'plan-polish', sessionId: 's-polish', round: 1, rootIndex: 0, nodes: [], calls: [{ callId: 'c1', contractId: 'camera/snapshot' }] },
        },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'text_chunk', sessionId: 's-polish', textChunk: 'Working ' },
      }));
      await streamingVisible;
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'final_text', sessionId: 's-polish', finalText: 'Working cleanly' },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'status', sessionId: 's-polish', status: { sessionId: 's-polish', state: 1, message: '' } },
      }));
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await expect(page.locator('.empty-chat-title')).toHaveText('Robonix');
  await expect(page.locator('.empty-chat-subtitle')).toHaveCount(0);
  await expect(page.locator('#taskInput')).toHaveAttribute('placeholder', /输入消息|输入指令/);

  await page.fill('#taskInput', '检查周围环境');
  await page.click('#sendButton');

  // Streaming pill appears while chunks are arriving, then disappears after final_text.
  await expect(page.locator('.message.agent .assistant-streaming-pill')).toContainText('正在回复');
  finishReply();
  await expect(page.locator('.message.agent .agent-markdown-body')).toContainText('Working cleanly');
  await expect(page.locator('.message.agent .assistant-streaming-pill')).toHaveCount(0);
  await expect(page.locator('.message.agent .assistant-time')).toBeVisible();

  // Transient handshake & heartbeat lines ("已收到指令...", "进行中") were pruned;
  // only real execution steps remain, folded cleanly above the reply.
  const summary = page.locator('.activity-summary').first();
  await expect(summary).toContainText('2 个步骤');
  await expect(page.locator('.activity-line')).toHaveCount(0);
  await summary.click();
  await expect(page.locator('.activity-group').first()).toHaveClass(/\bopen\b/);
  await expect(page.locator('.activity-group .activity-row').last()).toContainText('已完成 · 用时');

  // Switch to English and verify dynamic steer placeholder and elapsed wording update.
  await page.evaluate(() => {
    setBusy(true);
  });
  await expect(page.locator('#composer')).toHaveClass(/\bsteer-active\b/);
  await expect(page.locator('#taskInput')).toHaveAttribute('placeholder', /输入补充指令/);
  await page.evaluate(() => {
    window.RobonixI18N.setLang('en');
  });
  await expect(page.locator('#taskInput')).toHaveAttribute('placeholder', /Steer running task/);
});

test('pure Q&A turn leaves no leftover handshake or planning status bars', async ({ page }) => {
  let finishAnswer;
  const sampled = new Promise(resolve => { finishAnswer = resolve; });
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(async () => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-qa' }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'task_state', sessionId: 's-qa', taskState: { taskId: 'T1', goal: '你好', status: 'in_progress', tasks: [{ taskId: 'T1', status: 'in_progress', planIds: [] }] } },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'status', sessionId: 's-qa', status: { sessionId: 's-qa', state: 0, message: 'Planning the next step' } },
      }));
      await sampled;
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'task_state', sessionId: 's-qa', taskState: { taskId: 'T1', goal: '打招呼', status: 'done', tasks: [{ taskId: 'T1', status: 'done', planIds: [] }] } },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'final_text', sessionId: 's-qa', finalText: 'Just a clean answer.' },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'status', sessionId: 's-qa', status: { sessionId: 's-qa', state: 1, message: '' } },
      }));
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '你好');
  await page.click('#sendButton');
  const liveLine = page.locator('.activity-line.live');
  await expect(liveLine).toContainText('规划下一步');
  const animSample1 = await liveLine.evaluate((el) => ({
    textAnim: getComputedStyle(el.querySelector('.activity-text')).animationName,
    dotAnim: getComputedStyle(el.querySelector('.activity-dot')).animationName,
    bgPos: getComputedStyle(el.querySelector('.activity-text')).backgroundPosition,
    dotShadow: getComputedStyle(el.querySelector('.activity-dot')).boxShadow,
  }));
  await page.waitForTimeout(300);
  const animSample2 = await liveLine.evaluate((el) => ({
    bgPos: getComputedStyle(el.querySelector('.activity-text')).backgroundPosition,
    dotShadow: getComputedStyle(el.querySelector('.activity-dot')).boxShadow,
  }));
  expect({ textAnim: animSample1.textAnim, dotAnim: animSample1.dotAnim }).toEqual({
    textAnim: 'shimmer',
    dotAnim: 'pulseGlow',
  });
  expect(animSample1.bgPos).not.toBe(animSample2.bgPos);
  expect(animSample1.dotShadow).not.toBe(animSample2.dotShadow);
  finishAnswer();

  await expect(page.locator('.message.agent .agent-markdown-body')).toContainText('Just a clean answer.');
  await expect(page.locator('.activity-group')).toHaveCount(0);
  await expect(page.locator('.activity-line')).toHaveCount(0);

  // Verify the sub-header title row lays out cleanly in a horizontal flex row.
  const headerLayout = await page.evaluate(() => {
    const wrap = document.querySelector('.session-title-wrap');
    const icon = wrap.querySelector('.chat-title-icon').getBoundingClientRect();
    const title = wrap.querySelector('.session-title-display').getBoundingClientRect();
    return {
      display: getComputedStyle(wrap).display,
      sameRow: Math.abs(icon.top + icon.height / 2 - (title.top + title.height / 2)) < 6,
    };
  });
  expect(headerLayout).toEqual({ display: 'flex', sameRow: true });

  // Starting a new chat returns straight to the clean hero state without a milestone divider.
  await page.click('#newSessionAction');
  await expect(page.locator('.status-divider')).toHaveCount(0);
  await expect(page.locator('.empty-chat-hero')).toBeVisible();
});

test('purified stream places 0-indexed steps above reply, dedupes calls, and blocks canceled leaks', async ({ page }) => {
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(raw => {
      const msg = JSON.parse(raw);
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-pure' }));
      if (msg.text === '查模式') {
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: { kind: 'status', sessionId: 's-pure', status: { sessionId: 's-pure', state: 0, message: 'turn_id=turn-1' } },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: { kind: 'text_chunk', sessionId: 's-pure', textChunk: '正在确认建图模式。' },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: {
            kind: 'plan',
            sessionId: 's-pure',
            plan: {
              planId: '5833-20',
              sessionId: 's-pure',
              round: 0,
              rootIndex: 0,
              nodes: [
                {
                  index: 0,
                  kindId: 2,
                  kind: 'do',
                  opId: '5833-48',
                  description: '读取当前建图模式',
                  call: { callId: '5833-20:0', name: 'get_mode', contractId: 'robonix/service/map/get_mode' },
                },
                {
                  index: 1,
                  kindId: 2,
                  kind: 'do',
                  opId: '5833-49',
                  description: '读取当前建图模式',
                  call: { callId: '5833-20:1', name: 'get_mode', contractId: 'robonix/service/map/get_mode' },
                },
              ],
              calls: [
                { callId: '5833-20:0', name: 'get_mode', contractId: 'robonix/service/map/get_mode' },
                { callId: '5833-20:1', name: 'get_mode', contractId: 'robonix/service/map/get_mode' },
              ],
            },
          },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: {
            kind: 'node_state',
            sessionId: 's-pure',
            nodeState: {
              planId: '5833-20',
              nodeIndex: 0,
              opId: '5833-48',
              description: '读取当前建图模式',
              state: 'SUCCEEDED',
              leafResult: { callId: '5833-20:0', name: 'get_mode', success: true },
            },
          },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: { kind: 'status', sessionId: 's-pure', status: { sessionId: 's-pure', state: 0, message: 'Planning the next step' } },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: { kind: 'task_state', sessionId: 's-pure', taskState: { taskId: 'T1', status: 'done', tasks: [{ taskId: 'T1', status: 'done', planIds: ['5833-20'] }] } },
        }));
        ws.send(JSON.stringify({
          type: 'pilot_event',
          event: { kind: 'final_text', sessionId: 's-pure', finalText: '当前模式为 mapping。' },
        }));
      }
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '查模式');
  await page.click('#sendButton');
  await expect(page.locator('.message.agent .agent-markdown-body').first()).toContainText('正在确认建图模式。');
  await expect(page.locator('.message.agent.is-continuation .agent-markdown-body')).toContainText('当前模式为 mapping。');

  // Replies and execution steps alternate in the exact order events arrived.
  const childClasses = await page.locator('#messages').evaluate((root) =>
    [...root.children].map((el) => el.className),
  );
  expect(childClasses.length).toBe(4);
  expect(childClasses[0]).toContain('user');
  expect(childClasses[1]).toContain('agent');
  expect(childClasses[1]).not.toContain('is-continuation');
  expect(childClasses[2]).toContain('activity-group');
  expect(childClasses[3]).toContain('agent');
  expect(childClasses[3]).toContain('is-continuation');

  await page.locator('.activity-summary').first().click();
  const rowTexts = await page.locator('.activity-group .activity-row').allInnerTexts();
  expect(rowTexts.some((txt) => txt.includes('调用 get_mode') && !txt.includes('get_mode, get_mode'))).toBe(true);
  expect(rowTexts.some((txt) => txt.includes('已完成：读取当前建图模式'))).toBe(true);
  expect(rowTexts.some((txt) => txt.includes('规划下一步') || txt.includes('进行中') || txt.includes('5833-'))).toBe(false);
  await expect(page.locator('.activity-group .message-link')).toHaveCount(1);

  // Abort followed by delayed CANCELED batch_result and stop status must not duplicate or leak.
  await page.routeWebSocket('**/ws/abort', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-pure' }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'status', sessionId: 's-pure', status: { sessionId: 's-pure', state: 1, message: 'stop requested for this session; 1 RTDL plan(s) left running by earlier turns are being cancelled' } },
      }));
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await page.evaluate(() => {
    setBusy(true);
    state.activeTurnId = 'turn-1';
  });
  await page.click('#stopButton');
  await expect(page.locator('.status-divider')).toHaveCount(1);
  await page.evaluate(() => {
    handlePilotEvent({
      kind: 'batch_result',
      sessionId: 's-pure',
      batchResult: {
        planId: '5833-20',
        round: 1,
        anyFailed: true,
        results: [{
          planId: '5833-20',
          nodeIndex: 0,
          opId: '5833-48',
          state: 'CANCELED',
          leafResult: { callId: '5833-20:0', name: 'get_mode', success: false, error: 'plan was cancelled' },
        }],
      },
    });
  });

  const transcriptText = await page.locator('#messages').innerText();
  expect(transcriptText).not.toContain('stop requested for this session');
  expect(transcriptText).not.toContain('plan was cancelled');
  expect(transcriptText).not.toContain('5833-');
});

test('RTDL validation error after in_progress task_state clears busy and active task state', async ({ page }) => {
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-stuck' }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: { kind: 'status', sessionId: 's-stuck', status: { sessionId: 's-stuck', state: 0, message: 'turn_id=turn-stuck' } },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'task_state',
          sessionId: 's-stuck',
          taskState: { taskId: 'T1', goal: '自主探索', status: 'in_progress', tasks: [{ taskId: 'T1', status: 'in_progress', planIds: [] }] },
        },
      }));
      // Server catches gRPC error and sends `error` WITHOUT a trailing `done` frame.
      ws.send(JSON.stringify({
        type: 'error',
        summary: 'Model output failed RTDL validation',
        detail: 'gRPC INVALID_ARGUMENT: Pilot RTDL generation failed',
        code: 'INVALID_ARGUMENT',
        category: 'validation',
      }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '自主探索');
  await page.click('#sendButton');

  await expect(page.locator('.message.error .error-summary')).toContainText('模型输出未通过 RTDL 格式校验');
  await expect(page.locator('#composer')).not.toHaveClass(/\bsteer-active\b/);
  await expect(page.locator('#stopButton')).toBeHidden();
  await expect(page.locator('#sendButton')).not.toHaveClass(/\bbusy\b/);
  const unlocked = await page.evaluate(() => ({
    busy: Boolean(state.busy),
    taskRunning: Boolean(state.taskRunning),
    activeTurnId: state.activeTurnId,
    taskStatus: state.taskState?.status,
  }));
  expect(unlocked).toEqual({
    busy: false,
    taskRunning: false,
    activeTurnId: '',
    taskStatus: 'failed',
  });
});

test('composite sequence child-rollup failure is suppressed in favor of actual leaf error', async ({ page }) => {
  await prepareChat(page);
  await page.evaluate(() => {
    window.RobonixI18N.setLang('zh');
    handlePilotEvent({
      kind: 'plan',
      sessionId: 's-seq',
      plan: {
        planId: '2582-1',
        sessionId: 's-seq',
        round: 0,
        rootIndex: 0,
        nodes: [
          {
            index: 0,
            kindId: 0,
            kind: 'sequence',
            opId: '2582-24',
            description: '原地转身180°：读位姿 → 导航到反向朝向',
            children: [1, 2],
          },
          {
            index: 1,
            kindId: 2,
            kind: 'do',
            opId: '2582-25',
            description: '读取当前地图位姿作为转身起点',
            call: { callId: '2582-1:1', providerId: 'mapping', contractId: 'robonix/service/map/get_pose', name: 'get_pose' },
          },
          {
            index: 2,
            kindId: 2,
            kind: 'do',
            opId: '2582-26',
            description: '导航到反向朝向',
            call: { callId: '2582-1:2', providerId: 'nav2', contractId: 'robonix/action/nav2/navigate', name: 'navigate' },
          },
        ],
        calls: [],
      },
    });
    handlePilotEvent({
      kind: 'node_state',
      sessionId: 's-seq',
      nodeState: {
        planId: '2582-1',
        nodeIndex: 1,
        nodeKindId: 2,
        nodeKind: 'do',
        opId: '2582-25',
        description: '读取当前地图位姿作为转身起点',
        state: 'SUCCEEDED',
        leafResult: { callId: '2582-1:1', name: 'get_pose', success: true },
      },
    });
    handlePilotEvent({
      kind: 'node_state',
      sessionId: 's-seq',
      nodeState: {
        planId: '2582-1',
        nodeIndex: 2,
        nodeKindId: 2,
        nodeKind: 'do',
        opId: '2582-26',
        description: '导航到反向朝向',
        state: 'FAILED',
        leafResult: { callId: '2582-1:2', name: 'navigate', success: false, error: '', output: '{"detail":"goal rejected"}' },
      },
    });
    handlePilotEvent({
      kind: 'node_state',
      sessionId: 's-seq',
      nodeState: {
        planId: '2582-1',
        nodeIndex: 0,
        nodeKindId: 0,
        nodeKind: 'sequence',
        opId: '2582-24',
        description: '原地转身180°：读位姿 → 导航到反向朝向',
        state: 'FAILED',
        operatorDetail: 'RTDL sequence op_id=2582-24 failed because one or more child nodes failed: 原地转身180°：读位姿 → 导航到反向朝向',
      },
    });
  });

  await page.locator('.activity-summary').first().click();
  const rows = await page.locator('.activity-group .activity-row').allInnerTexts();
  expect(rows.some((txt) => txt.includes('已完成：读取当前地图位姿作为转身起点'))).toBe(true);
  expect(rows.some((txt) => txt.includes('执行失败：导航到反向朝向（goal rejected）'))).toBe(true);
  expect(rows.some((txt) => txt.includes('failed because one or more child nodes failed') || txt.includes('op_id='))).toBe(false);

  // Pilot terminal status error messages are classified to Chinese with expandable raw detail.
  await page.evaluate(() => {
    handlePilotEvent({
      kind: 'status',
      sessionId: 's-seq',
      status: { sessionId: 's-seq', state: 2, message: 'Executor EOF during generation', errorInfo: { summary: 'Executor service is unreachable or disconnected', detail: 'Executor EOF during generation' } },
    });
  });
  await expect(page.locator('.message.error .error-summary').last()).toContainText('Executor 执行器不可达或连接中断');
  await expect(page.locator('.message.error .error-info-btn').last()).toBeVisible();
});

test('voice unexpected close unlocks busy, consecutive voice turns report duration, and transient statuses do not persist', async ({ page }) => {
  let voiceAttempts = 0;
  await page.routeWebSocket('**/ws/voice', ws => {
    voiceAttempts += 1;
    const attempt = voiceAttempts;
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: `s-voice-${attempt}` }));
      if (attempt === 1) {
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: { kind: 'asr_final', sessionId: 's-voice-1', text: '去客厅' },
        }));
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: {
            kind: 'pilot',
            pilot: {
              kind: 'plan',
              sessionId: 's-voice-1',
              plan: {
                planId: 'vp-1',
                round: 0,
                rootIndex: 0,
                nodes: [{ index: 0, kindId: 2, kind: 'do', call: { providerId: 'nav2', contractId: 'robonix/action/nav2/navigate', name: 'navigate' } }],
                calls: [{ providerId: 'nav2', contractId: 'robonix/action/nav2/navigate', name: 'navigate' }],
              },
            },
          },
        }));
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: { kind: 'pilot', pilot: { kind: 'status', sessionId: 's-voice-1', status: { sessionId: 's-voice-1', state: 1, message: '' } } },
        }));
        ws.send(JSON.stringify({ type: 'done' }));
        ws.close();
      } else {
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: { kind: 'asr_final', sessionId: 's-voice-2', text: '再去厨房' },
        }));
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: {
            kind: 'pilot',
            pilot: { kind: 'task_state', sessionId: 's-voice-2', taskState: { taskId: 'vt2', goal: '去厨房', status: 'in_progress', tasks: [{ taskId: 'vt2', goal: '去厨房', status: 'in_progress' }] } },
          },
        }));
        ws.close();
      }
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.click('.voice-inline');

  await expect(page.locator('.activity-group').first()).toContainText('已完成 · 用时');
  await expect.poll(() => page.evaluate(() => state.busy)).toBe(false);

  // Trigger a second voice turn whose socket drops unexpectedly mid-task.
  await page.click('.voice-inline');
  await expect(page.locator('.message.error .error-summary').last()).toContainText('与 Robonix 语音数据流的连接意外断开');
  await expect.poll(() => page.evaluate(() => ({ busy: state.busy, taskRunning: state.taskRunning, activeTurnId: state.activeTurnId }))).toEqual({
    busy: false,
    taskRunning: false,
    activeTurnId: '',
  });

  const savedTransientCount = await page.evaluate(() => {
    persistCurrentConversation();
    const id = state.sessionId;
    const raw = localStorage.getItem(`robonix.conversation.${id}`);
    const parsed = raw ? JSON.parse(raw) : { messages: [] };
    return (parsed.messages || []).filter((m) => m.transient).length;
  });
  expect(savedTransientCount).toBe(0);
});

test('steps arriving after streaming text_chunk split into a continuation bubble in real time order, re-translate on lang switch, and keep error details open', async ({ page }) => {
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-order' }));
      ws.send(JSON.stringify({ type: 'pilot_event', event: { kind: 'text_chunk', sessionId: 's-order', textChunk: '前半段输出，' } }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'plan',
          sessionId: 's-order',
          plan: {
            planId: 'p-ord',
            round: 0,
            rootIndex: 0,
            nodes: [{ index: 0, kindId: 2, kind: 'do', description: '检查传感器', call: { providerId: 'diag', contractId: 'robonix/service/diag/check', name: 'check' } }],
            calls: [],
          },
        },
      }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'node_state',
          sessionId: 's-order',
          nodeState: {
            planId: 'p-ord',
            nodeIndex: 0,
            nodeKindId: 2,
            nodeKind: 'do',
            description: '检查传感器',
            state: 'FAILED',
            leafResult: { callId: 'c-ord', name: 'check', success: false, error: 'plan was cancelled' },
          },
        },
      }));
      ws.send(JSON.stringify({ type: 'pilot_event', event: { kind: 'text_chunk', sessionId: 's-order', textChunk: '后半段补充。' } }));
      ws.send(JSON.stringify({
        type: 'pilot_event',
        event: {
          kind: 'status',
          sessionId: 's-order',
          status: { sessionId: 's-order', state: 2, message: 'open VLM chat stream: HTTP 401', errorInfo: { summary: 'VLM authentication or permission failed (HTTP {status})', detail: 'open VLM chat stream: HTTP 401', summaryParams: { status: 401 } } },
        },
      }));
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '测试流式顺序');
  await page.click('#sendButton');

  // Real-time order: [user, agent("前半段输出，"), activity-group, agent.is-continuation("后半段补充。"), error]
  await expect(page.locator('.message.agent .agent-markdown-body').first()).toContainText('前半段输出，');
  await expect(page.locator('.message.agent.is-continuation .agent-markdown-body')).toContainText('后半段补充。');
  // VLM HTTP 401 inside "open VLM chat stream" is classified as auth (not generic network error).
  const errorBubble = page.locator('.message.error').last();
  await expect(errorBubble.locator('.error-summary')).toContainText('大模型鉴权或权限验证失败（HTTP 401）');

  const childClasses = await page.locator('#messages').evaluate((root) =>
    [...root.children].map((el) => el.className),
  );
  expect(childClasses.length).toBe(5);
  expect(childClasses[0]).toContain('user');
  expect(childClasses[1]).toContain('agent');
  expect(childClasses[1]).not.toContain('is-continuation');
  expect(childClasses[2]).toContain('activity-group');
  expect(childClasses[3]).toContain('agent');
  expect(childClasses[3]).toContain('is-continuation');
  expect(childClasses[4]).toContain('error');

  // The continuation bubble must not repeat the avatar or the Robonix name.
  const continuation = page.locator('.message.agent.is-continuation');
  await expect(continuation.locator('.assistant-avatar')).toHaveCount(0);
  await expect(continuation.locator('.assistant-name')).toHaveCount(0);
  await expect(continuation.locator('.assistant-header')).toHaveCount(0);

  // Open detail panel, expand activity, switch language zh -> en, verify re-translation and open detail persistence.
  await errorBubble.locator('.error-info-btn').click();
  await expect(errorBubble.locator('.error-detail-panel')).toBeVisible();
  await page.locator('.activity-summary').first().click();
  await expect(page.locator('.activity-row.is-error').first()).toContainText('执行失败：检查传感器（计划已取消）');

  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await expect(page.locator('.activity-row.is-error').first()).toContainText('Failed: 检查传感器 (plan was cancelled)');
  await expect(errorBubble.locator('.error-detail-panel')).toBeVisible();
});

test('multi-round ReAct stream alternates replies and activity in real time order', async ({ page }) => {
  let releaseFinal;
  const readyForFinal = new Promise(resolve => { releaseFinal = resolve; });
  const sendEvent = (ws, event) => ws.send(JSON.stringify({ type: 'pilot_event', event }));
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(async () => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-react' }));
      sendEvent(ws, { kind: 'status', sessionId: 's-react', status: { sessionId: 's-react', state: 0, message: 'Thinking...' } });
      sendEvent(ws, { kind: 'text_chunk', sessionId: 's-react', textChunk: '先检查电池。' });
      sendEvent(ws, {
        kind: 'plan',
        sessionId: 's-react',
        plan: {
          planId: 'react-1',
          round: 1,
          rootIndex: 0,
          nodes: [{ index: 0, kindId: 2, kind: 'do', description: '检查电池电量', call: { providerId: 'power', contractId: 'robonix/service/power/status', name: 'status' } }],
          calls: [],
        },
      });
      sendEvent(ws, {
        kind: 'node_state',
        sessionId: 's-react',
        nodeState: { planId: 'react-1', nodeIndex: 0, nodeKindId: 2, nodeKind: 'do', description: '检查电池电量', state: 'SUCCEEDED', leafResult: { callId: 'react-1:0', name: 'status', success: true } },
      });
      sendEvent(ws, { kind: 'status', sessionId: 's-react', status: { sessionId: 's-react', state: 0, message: 'Thinking...' } });
      sendEvent(ws, { kind: 'text_chunk', sessionId: 's-react', textChunk: '电量充足，开始前进。' });
      sendEvent(ws, {
        kind: 'plan',
        sessionId: 's-react',
        plan: {
          planId: 'react-2',
          round: 2,
          rootIndex: 0,
          nodes: [{ index: 0, kindId: 2, kind: 'do', description: '前进一米', call: { providerId: 'nav2', contractId: 'robonix/action/nav2/navigate', name: 'navigate' } }],
          calls: [],
        },
      });
      sendEvent(ws, {
        kind: 'node_state',
        sessionId: 's-react',
        nodeState: { planId: 'react-2', nodeIndex: 0, nodeKindId: 2, nodeKind: 'do', description: '前进一米', state: 'SUCCEEDED', leafResult: { callId: 'react-2:0', name: 'navigate', success: true } },
      });
      await readyForFinal;
      sendEvent(ws, {
        kind: 'task_state',
        sessionId: 's-react',
        taskState: {
          taskId: 't-react',
          status: 'done',
          tasks: [{ taskId: 't-react', status: 'done', planIds: ['react-1', 'react-2'] }],
        },
      });
      sendEvent(ws, { kind: 'final_text', sessionId: 's-react', finalText: '已前进一米，任务完成。' });
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '多轮轨迹');
  await page.click('#sendButton');

  // Mid-run: round 2's activity is live and expanded while round 1 folded itself.
  const groups = page.locator('.activity-group');
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0)).not.toHaveClass(/\blive\b/);
  await expect(groups.nth(0)).not.toHaveClass(/\bopen\b/);
  await expect(groups.nth(1)).toHaveClass(/\blive\b/);
  await expect(groups.nth(1)).toHaveClass(/\bopen\b/);
  expect(await page.evaluate(() => state.messages.filter(m => m.transient).length)).toBe(0);

  releaseFinal();
  await expect(page.locator('.message.agent')).toHaveCount(3);
  await expect(page.locator('.message.agent .agent-markdown-body').last()).toContainText('已前进一米，任务完成。');
  await expect(groups.nth(0)).not.toContainText('已完成 · 用时');
  await expect(groups.nth(1).locator('.activity-row', { hasText: '已完成 · 用时' })).toHaveCount(1);

  // Strict real-time alternation: [user, agent1, activity1, agent2, activity2, agent3].
  const childClasses = await page.locator('#messages').evaluate((root) =>
    [...root.children].map((el) => el.className),
  );
  expect(childClasses.length).toBe(6);
  expect(childClasses[0]).toContain('user');
  expect(childClasses[1]).toContain('agent');
  expect(childClasses[1]).not.toContain('is-continuation');
  expect(childClasses[2]).toContain('activity-group');
  expect(childClasses[3]).toContain('agent');
  expect(childClasses[3]).toContain('is-continuation');
  expect(childClasses[4]).toContain('activity-group');
  expect(childClasses[5]).toContain('agent');
  expect(childClasses[5]).toContain('is-continuation');

  // Only the first reply carries the avatar and name; continuations stay bare
  // but still expose their hover timestamp.
  await expect(page.locator('.assistant-avatar')).toHaveCount(1);
  await expect(page.locator('.assistant-name')).toHaveCount(1);
  await expect(page.locator('.message.agent').nth(0).locator('.assistant-name')).toHaveCount(1);
  await expect(page.locator('.message.agent.is-continuation')).toHaveCount(2);
  await expect(page.locator('.message.agent.is-continuation .assistant-avatar')).toHaveCount(0);
  await expect(page.locator('.message.agent.is-continuation .assistant-name')).toHaveCount(0);
  await expect(page.locator('.message.agent .assistant-time')).toHaveCount(3);
  await expect(page.locator('.message.agent.is-continuation .assistant-time')).toHaveCount(2);
  await page.locator('.message.agent.is-continuation').last().hover();
  await expect(page.locator('.message.agent.is-continuation .assistant-time').last()).toHaveCSS('opacity', '1');

  // Completed-in joins activity 2; nothing dangles below the final reply.
  await expect(groups.nth(0)).toContainText('调用 power.status');
  await expect(groups.nth(0)).toContainText('已完成：检查电池电量');
  await expect(groups.nth(1)).toContainText('调用 nav2.navigate');
  await expect(groups.nth(1)).toContainText('已完成：前进一米');
  await expect(page.locator('.activity-line')).toHaveCount(0);
  await expect(page.locator('#messages')).not.toContainText('正在思考');
});

test('round-limit final_text replay does not duplicate the last narration across reloads', async ({ page }) => {
  const sendEvent = (ws, event) => ws.send(JSON.stringify({ type: 'pilot_event', event }));
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(raw => {
      const msg = JSON.parse(raw);
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-cap' }));
      if (msg.text === 'single-cap') {
        sendEvent(ws, { kind: 'text_chunk', sessionId: 's-cap', textChunk: 'Checking power.' });
        sendEvent(ws, {
          kind: 'plan',
          sessionId: 's-cap',
          plan: {
            planId: 'cap-1',
            round: 1,
            rootIndex: 0,
            nodes: [{ index: 0, kindId: 2, kind: 'do', description: 'Check battery', call: { providerId: 'power', contractId: 'robonix/service/power/status', name: 'status' } }],
            calls: [],
          },
        });
        sendEvent(ws, { kind: 'final_text', sessionId: 's-cap', finalText: 'Checking power.' });
      } else if (msg.text === 'two-identical-rounds') {
        sendEvent(ws, { kind: 'text_chunk', sessionId: 's-cap', textChunk: 'Checking.' });
        sendEvent(ws, {
          kind: 'plan',
          sessionId: 's-cap',
          plan: {
            planId: 'cap-2a',
            round: 1,
            rootIndex: 0,
            nodes: [{ index: 0, kindId: 2, kind: 'do', description: 'Check sensor A', call: { providerId: 'diag', contractId: 'robonix/service/diag/a', name: 'a' } }],
            calls: [],
          },
        });
        sendEvent(ws, {
          kind: 'node_state',
          sessionId: 's-cap',
          nodeState: { planId: 'cap-2a', nodeIndex: 0, nodeKindId: 2, nodeKind: 'do', description: 'Check sensor A', state: 'SUCCEEDED', leafResult: { callId: 'cap-2a:0', name: 'a', success: true } },
        });
        sendEvent(ws, { kind: 'text_chunk', sessionId: 's-cap', textChunk: 'Checking.' });
        sendEvent(ws, {
          kind: 'plan',
          sessionId: 's-cap',
          plan: {
            planId: 'cap-2b',
            round: 2,
            rootIndex: 0,
            nodes: [{ index: 0, kindId: 2, kind: 'do', description: 'Check sensor B', call: { providerId: 'diag', contractId: 'robonix/service/diag/b', name: 'b' } }],
            calls: [],
          },
        });
        sendEvent(ws, {
          kind: 'node_state',
          sessionId: 's-cap',
          nodeState: { planId: 'cap-2b', nodeIndex: 0, nodeKindId: 2, nodeKind: 'do', description: 'Check sensor B', state: 'SUCCEEDED', leafResult: { callId: 'cap-2b:0', name: 'b', success: true } },
        });
        sendEvent(ws, { kind: 'final_text', sessionId: 's-cap', finalText: 'Checking.' });
      }
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('en'));

  // 1) Single-round limit: text_chunk -> plan -> identical final_text keeps 1 copy.
  await page.fill('#taskInput', 'single-cap');
  await page.click('#sendButton');
  await expect(page.locator('.message.agent')).toHaveCount(1);
  await expect(page.locator('.message.agent .agent-markdown-body')).toHaveText('Checking power.');
  await expect(page.locator('.activity-line')).toHaveCount(1);

  await page.evaluate(() => {
    rememberLastSession(state.sessionId);
    persistCurrentConversation();
  });
  await page.reload();
  await expect(page.locator('.message.agent')).toHaveCount(1);
  await expect(page.locator('.message.agent .agent-markdown-body')).toHaveText('Checking power.');

  // 2) Two separate rounds saying "Checking." + identical final replay keeps 2 copies (not 3, not 1).
  await page.click('#newSessionAction');
  await page.fill('#taskInput', 'two-identical-rounds');
  await page.click('#sendButton');
  await expect(page.locator('.message.agent')).toHaveCount(2);
  await expect(page.locator('.activity-group')).toHaveCount(2);
  await expect(page.locator('.message.agent .agent-markdown-body').nth(0)).toHaveText('Checking.');
  await expect(page.locator('.message.agent .agent-markdown-body').nth(1)).toHaveText('Checking.');

  await page.evaluate(() => {
    rememberLastSession(state.sessionId);
    persistCurrentConversation();
  });
  await page.reload();
  await expect(page.locator('.message.agent')).toHaveCount(2);
  await expect(page.locator('.activity-group')).toHaveCount(2);
  await expect(page.locator('.message.agent .agent-markdown-body').nth(0)).toHaveText('Checking.');
  await expect(page.locator('.message.agent .agent-markdown-body').nth(1)).toHaveText('Checking.');
});

test('transient Thinking notice between streamed text chunks keeps a single reply bubble', async ({ page }) => {
  const sendEvent = (ws, event) => ws.send(JSON.stringify({ type: 'pilot_event', event }));
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-mid-think' }));
      sendEvent(ws, { kind: 'text_chunk', sessionId: 's-mid-think', textChunk: 'Current ' });
      sendEvent(ws, { kind: 'status', sessionId: 's-mid-think', status: { sessionId: 's-mid-think', state: 0, message: 'Thinking...' } });
      sendEvent(ws, { kind: 'text_chunk', sessionId: 's-mid-think', textChunk: 'power' });
      sendEvent(ws, { kind: 'final_text', sessionId: 's-mid-think', finalText: 'Current power' });
      ws.send(JSON.stringify({ type: 'done' }));
      ws.close();
    });
  });

  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await page.fill('#taskInput', 'stream with thinking');
  await page.click('#sendButton');

  await expect(page.locator('.message.agent')).toHaveCount(1);
  await expect(page.locator('.message.agent .agent-markdown-body')).toHaveText('Current power');
  await expect(page.locator('.activity-line')).toHaveCount(0);
  await expect(page.locator('.activity-group')).toHaveCount(0);
});

test('single-item error line shows a single dot and reduced-motion live shimmer text remains legible', async ({ page }) => {
  let taskWs = null;
  await page.routeWebSocket('**/ws/task', ws => {
    taskWs = ws;
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-css' }));
    });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await prepareChat(page);
  await page.evaluate(() => window.RobonixI18N.setLang('zh'));
  await page.fill('#taskInput', '单步错误与弱动效');
  await page.click('#sendButton');

  // Live single-item transient line under reduced motion must not stay transparent.
  await expect(page.locator('.activity-line.live .activity-text')).toBeVisible();
  const liveFillColor = await page.evaluate(() => {
    const el = document.querySelector('.activity-line.live .activity-text');
    const style = el ? getComputedStyle(el) : null;
    return style?.webkitTextFillColor || style?.color || '';
  });
  expect(liveFillColor).not.toBe('rgba(0, 0, 0, 0)');

  // Now finish with a single node_state failure (replaces transient line with 1-item .activity-line.has-error).
  taskWs.send(JSON.stringify({
    type: 'pilot_event',
    event: {
      kind: 'node_state',
      sessionId: 's-css',
      nodeState: {
        planId: 'p-css',
        nodeIndex: 0,
        nodeKindId: 2,
        nodeKind: 'do',
        description: '读取激光雷达',
        state: 'FAILED',
        leafResult: { callId: 'c-css', name: 'scan', success: false, error: 'sensor offline' },
      },
    },
  }));
  taskWs.send(JSON.stringify({ type: 'done' }));
  taskWs.close();

  await expect(page.locator('.activity-line.has-error .activity-row.is-error')).toBeVisible();
  const rowBeforeDisplay = await page.evaluate(() => {
    const errRow = document.querySelector('.activity-line.has-error .activity-row.is-error');
    return errRow ? getComputedStyle(errRow, '::before').display : '';
  });
  expect(rowBeforeDisplay).toBe('none');
});

test('abort stays in-flight until /ws/abort completes even if /ws/voice closes early', async ({ page }) => {
  let voiceWs = null;
  let abortWs = null;
  await page.routeWebSocket('**/ws/voice', ws => {
    voiceWs = ws;
    ws.onMessage(raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'stop') {
        ws.send(JSON.stringify({ type: 'done' }));
        ws.close();
      } else {
        ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-race' }));
        ws.send(JSON.stringify({
          type: 'voice_event',
          event: { kind: 'asr_final', sessionId: 's-race', text: '移动过去' },
        }));
      }
    });
  });
  await page.routeWebSocket('**/ws/abort', ws => {
    abortWs = ws;
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'accepted', sessionId: 's-race' }));
    });
  });

  await prepareChat(page);
  await page.click('.voice-inline');
  await expect(page.locator('#stopButton')).toBeVisible();
  await page.click('#stopButton');

  // Voice stream closes immediately on stop, while /ws/abort is still pending.
  await expect.poll(() => Boolean(voiceWs)).toBe(true);
  await expect.poll(() => Boolean(abortWs)).toBe(true);
  expect(await page.evaluate(() => ({ stopInFlight: state.stopInFlight, busy: state.busy }))).toEqual({
    stopInFlight: true,
    busy: true,
  });
  await expect(page.locator('#stopButton')).toBeDisabled();

  abortWs.send(JSON.stringify({ type: 'done' }));
  abortWs.close();
  await expect.poll(() => page.evaluate(() => ({ stopInFlight: state.stopInFlight, busy: state.busy }))).toEqual({
    stopInFlight: false,
    busy: false,
  });
});

test('successful abort closes the outstanding task without a disconnect warning', async ({ page }) => {
  let closed = false;
  await page.routeWebSocket('**/ws/task', ws => {
    ws.onClose(() => { closed = true; });
    ws.onMessage(() => ws.send(JSON.stringify({
      type: 'pilot_event', event: { kind: 'status', status: { state: 0, message: 'turn_id=running' } },
    })));
  });
  await page.routeWebSocket('**/ws/abort', ws => {
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'done' })));
  });
  await prepareChat(page);
  await page.fill('#taskInput', 'hello');
  await page.click('#sendButton');
  await page.waitForFunction(() => state.activeTurnId === 'running');
  await page.click('#stopButton');
  await expect.poll(() => closed).toBe(true);
  await expect(page.locator('#stopButton')).toBeHidden();
  expect(await page.evaluate(() => state.messages.filter(m => m.role === 'error'))).toEqual([]);
});

for (const ending of [{ type: 'done' }, { type: 'error', code: 'UNAVAILABLE', summary: 'Service unavailable' }]) {
  test('unfinished task outcome stays unknown after ' + ending.type, async ({ page }) => {
    await page.routeWebSocket('**/ws/task', ws => ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'pilot_event', event: {
        kind: 'task_state', taskState: { status: 'in_progress', tasks: [{ taskId: 't', status: 'in_progress' }] },
      } }));
      ws.send(JSON.stringify({ type: 'pilot_event', event: { kind: 'text_chunk', textChunk: 'Partial' } }));
      ws.send(JSON.stringify(ending));
      ws.close();
    }));
    await prepareChat(page);
    await page.evaluate(() => window.RobonixI18N.setLang('en'));
    await page.fill('#taskInput', 'hello');
    await page.click('#sendButton');
    await expect(page.locator('.message.error')).toContainText('Execution outcome unknown');
    await expect.poll(() => page.evaluate(() => state.taskState.tasks[0].status)).toBe('unknown');
  });
}

test('task reason keeps its HTTP status when switching languages', async ({ page }) => {
  await prepareChat(page);
  await page.evaluate(() => {
    window.RobonixI18N.setLang('zh');
    handlePilotEvent({ kind: 'task_state', taskState: {
      status: 'failed', tasks: [{
        taskId: 'a', status: 'failed', statusReason: 'VLM upstream service error (HTTP 503)',
        reasonKey: 'VLM upstream service error (HTTP {status})', reasonParams: { status: 503 },
      }],
    } });
  });
  await expect(page.locator('#messages')).toContainText('未能完成：大模型上游服务异常（HTTP 503）');
  await page.evaluate(() => window.RobonixI18N.setLang('en'));
  await expect(page.locator('#messages')).toContainText('Task failed: VLM upstream service error (HTTP 503)');
});

test('camera results remain visible once across node and batch events, with a keyboard dismissible preview', async ({ page }) => {
  await prepareChat(page);
  await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 640; c.height = 480;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#3f67a5"; ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = "white"; ctx.font = "48px sans-serif"; ctx.fillText("Camera 01", 150, 220);
    const data = c.toDataURL().split(",")[1];
    state.messages = [{ role: "user", text: "看一下相机", id: "ask" }];
    const result = { planId:"p1", nodeIndex:1, state:"SUCCEEDED", leafResult:{
      name:"camera.snapshot", callId:"c1", success:true, output: JSON.stringify({ payload: { data } }),
    }};
    handlePilotEvent({ kind:"node_state", nodeState:result });
    handlePilotEvent({ kind:"batch_result", batchResult:{ planId:"p1", results:[result] } });
    handlePilotEvent({ kind:"final_text", finalText:"已获取画面。" });
  });
  const thumb = page.locator("#messages .call-preview button");
  await expect(thumb).toHaveCount(1);
  await expect(thumb.locator("img")).toHaveJSProperty("naturalWidth", 640);
  await expect(page.locator("#messages")).toContainText("已获取画面。");
  await expect(page.locator("#messages")).not.toContainText("iVBOR");
  await thumb.click();
  await expect(page.locator("dialog.chat-image-dialog img")).toHaveJSProperty("naturalWidth", 640);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.chat-image-dialog")).toHaveCount(0);

  const id = await page.evaluate(() => {
    rememberLastSession(state.sessionId);
    persistCurrentConversation();
    return state.sessionId;
  });
  await page.reload();
  await expect(thumb.locator("img")).toHaveJSProperty("naturalWidth", 640);
  await page.evaluate(() => newSession());
  await expect(thumb).toHaveCount(0);
  await page.evaluate(id => openConversation(id), id);
  await expect(thumb.locator("img")).toHaveJSProperty("naturalWidth", 640);
  if (process.env.CAMERA_SHOTS) {
    await page.screenshot({path: process.env.CAMERA_SHOTS + "/" + test.info().project.name + ".png"});
  }
});

test('a new tab starts independently while reload and history preserve the selected chat', async ({ page, context }) => {
  await context.route('**/api/**', route => route.fulfill({
    json: route.request().url().includes('/api/defaults') ? {} : { ok: true, settings: {} },
  }));
  await page.goto('/#chat');
  await page.waitForFunction(() => state.activePage === 'chat');
  await page.evaluate(() => {
    const chat = {
      id: 'previous-robot-task', title: 'Previous task', createdAt: Date.now(), updatedAt: Date.now(),
      messages: [{ id: 'm1', role: 'user', text: 'Original message' }],
    };
    localStorage.setItem('robonix.conversations.index', JSON.stringify([chat.id]));
    localStorage.setItem('robonix.conversation.' + chat.id, JSON.stringify(chat));
    sessionStorage.setItem('robonix.lastSessionId', chat.id);
  });
  await page.reload();
  await page.waitForFunction(() => state.sessionId === 'previous-robot-task');
  // A legacy tab may still write this shared pointer.
  await page.evaluate(() => localStorage.setItem('robonix.lastSessionId', 'previous-robot-task'));
  const other = await context.newPage();
  await other.goto('/#chat');
  await other.waitForFunction(() => state.history.some(c => c.id === 'previous-robot-task'));
  expect(await other.evaluate(() => state.sessionId)).not.toBe('previous-robot-task');
  await other.getByText('Previous task', { exact: true }).first().evaluate(el => el.click());
  await expect.poll(() => other.evaluate(() => state.sessionId)).toBe('previous-robot-task');
});
