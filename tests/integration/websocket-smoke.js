import WebSocket from 'ws';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const socketUrl = baseUrl.replace(/^http/, 'ws');
const socket = new WebSocket(socketUrl);
const received = new Set();
const commandErrors = new Set();
const workspaceApps = new Set();
let finished = false;
let commandsSent = false;
let assistantGeneralReply = false;
let designIntakeId = null;
let designIntakeSuperseded = false;

const timeout = setTimeout(() => {
  console.error(`Timed out waiting for WebSocket protocol coverage. Received: ${[...received].join(', ')}; command errors: ${[...commandErrors].join(', ')}; apps: ${[...workspaceApps].join(', ')}; assistant reply: ${assistantGeneralReply}`);
  socket.close();
  process.exitCode = 1;
}, 10_000);

socket.on('open', () => {
  socket.send(JSON.stringify({ type: 'session_init', data: { sessionId: `smoke-${Date.now()}` } }));
});

socket.on('message', async raw => {
  const message = JSON.parse(raw);
  received.add(message.type);
  if (message.type === 'workspace_state' && message.data?.appId) workspaceApps.add(message.data.appId);
  if (message.type === 'ui_testing_error' && message.data?.area) commandErrors.add(message.data.area);
  if (message.type === 'chat_reply' && /lists all projects/i.test(message.data?.text || '')) assistantGeneralReply = true;
  if (message.type === 'design_intake_state'
    && message.data?.id === designIntakeId
    && message.data?.status === 'superseded') designIntakeSuperseded = true;

  const initialized = received.has('apps') && received.has('modules') && received.has('workspace_state') && received.has('agent_state');
  if (initialized && !commandsSent) {
    commandsSent = true;
    const intakeResponse = await fetch(`${baseUrl}/api/apps/testapp/ui-testing/intakes`, { method: 'POST' });
    designIntakeId = (await intakeResponse.json()).id;
    socket.send(JSON.stringify({ type: 'resolve_feature_session_gap', data: { sessionId: 'missing-session', analysisId: 'missing-analysis', gapId: 'missing-gap', optionId: 'missing-option' } }));
    socket.send(JSON.stringify({ type: 'approve_feature_session_cases', data: { sessionId: 'missing-session', analysisId: 'missing-analysis' } }));
    socket.send(JSON.stringify({ type: 'feature_session_chat', data: { sessionId: 'missing-session', text: 'Change the priority of the missing case.' } }));
    socket.send(JSON.stringify({ type: 'design_intake_chat', data: { intakeId: 'missing-intake', text: 'Test team invitations.' } }));
    socket.send(JSON.stringify({ type: 'analyze_design_intake', data: { intakeId: 'missing-intake' } }));
    socket.send(JSON.stringify({ type: 'resolve_design_intake_gap', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', gapId: 'missing-gap', optionId: 'missing-option' } }));
    socket.send(JSON.stringify({ type: 'update_design_intake_gap_drafts', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', answers: [] } }));
    socket.send(JSON.stringify({ type: 'submit_design_intake_gap_answers', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', answers: [] } }));
    socket.send(JSON.stringify({ type: 'confirm_design_intake_cases', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', proposalRevision: 0, action: 'approve', caseIds: [] } }));
    socket.send(JSON.stringify({ type: 'update_design_intake_cases', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', proposalRevision: 0, cases: [] } }));
    socket.send(JSON.stringify({ type: 'undo_design_intake_change', data: { intakeId: 'missing-intake', changeId: 'missing-change' } }));
    socket.send(JSON.stringify({ type: 'approve_design_intake', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', proposalRevision: 0, caseIds: [] } }));
    socket.send(JSON.stringify({ type: 'review_design_intake_repair', data: { intakeId: 'missing-intake', certificationId: 'missing-certification', proposalRevision: 0, repairId: 'missing-repair', decision: 'approve' } }));
    socket.send(JSON.stringify({ type: 'resume_design_intake_certification', data: { intakeId: 'missing-intake', certificationId: 'missing-certification', proposalRevision: 0 } }));
    socket.send(JSON.stringify({ type: 'retry_design_intake_case', data: { intakeId: 'missing-intake', certificationId: 'missing-certification', proposalRevision: 0 } }));
    socket.send(JSON.stringify({ type: 'recheck_design_intake_environment', data: { intakeId: 'missing-intake' } }));
    socket.send(JSON.stringify({ type: 'retry_design_intake_preflight', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', proposalRevision: 0 } }));
    socket.send(JSON.stringify({ type: 'retry_design_intake_preflight_case', data: { intakeId: 'missing-intake', analysisId: 'missing-analysis', proposalRevision: 0, preflightId: 'missing-preflight', caseId: 'missing-case' } }));
    socket.send(JSON.stringify({ type: 'resolve_design_intake_defect', data: { intakeId: 'missing-intake', preflightId: 'missing-preflight', caseId: 'missing-case', decision: 'exclude' } }));
    socket.send(JSON.stringify({ type: 'supersede_design_intake', data: { intakeId: designIntakeId, reason: 'integration_test' } }));
    socket.send(JSON.stringify({ type: 'undo_feature_session_change', data: { sessionId: 'missing-session', changeId: 'missing-change' } }));
    socket.send(JSON.stringify({ type: 'assistant_message', data: { text: 'What does the Projects module do?', context: { type: 'plan', entityId: 'missing-plan' }, workspaceContext: { workspace: 'overview' } } }));
    socket.send(JSON.stringify({ type: 'set_app', data: 'dataapp' }));
  }

  const routedNewCommands = [
    'session_analysis',
    'session_case_approval',
    'session_chat',
    'session_case_change',
    'design_intake',
    'design_intake_gap',
    'design_intake_gap_drafts',
    'design_intake_gap_submission',
    'design_intake_confirmation',
    'design_intake_cases',
    'design_intake_approval',
    'design_intake_certification',
    'design_intake_environment',
    'design_intake_preflight',
    'design_intake_preflight_case',
    'design_intake_defect',
  ].every(area => commandErrors.has(area));
  if (!finished && initialized && routedNewCommands && designIntakeSuperseded && assistantGeneralReply && workspaceApps.has('testapp') && workspaceApps.has('dataapp')) {
    finished = true;
    clearTimeout(timeout);
    await fetch(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${designIntakeId}`, { method: 'DELETE' }).catch(() => {});
    console.log(`WebSocket protocol passed initialization, unified assistant routing, TestApp/DataApp isolation, gated design intake commands, session chat, and undo routing.`);
    socket.close();
  }
});

socket.on('error', error => {
  clearTimeout(timeout);
  console.error(error.message);
  process.exitCode = 1;
});
