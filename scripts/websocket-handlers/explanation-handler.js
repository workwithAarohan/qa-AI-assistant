import crypto from 'crypto';
import { appendAssistantMessage } from '../explanations/explanation-service.js';

export function createExplanationHandler({ explanationService, send, guardCheck }) {
  return async function handleExplanation({ ws, data, workspace, app }) {
    const question = String(data?.question || '').trim().slice(0, 1000);
    if (question) {
      const guard = guardCheck(question);
      if (!guard.safe) {
        send(ws, 'explanation_fallback', { message: guard.reason });
        return;
      }
    }

    try {
      const facts = explanationService.buildFacts(app.id, data?.context || {}, workspace);
      if (question) {
        appendAssistantMessage(workspace, facts.threadKey, facts.context, {
          id: data?.messageId || crypto.randomUUID(), role: 'user', kind: 'text', text: question, createdAt: new Date().toISOString(),
        });
      }
      const factMessage = {
        id: facts.requestId,
        role: 'assistant',
        kind: 'explanation',
        explanation: facts.explanation,
        createdAt: new Date().toISOString(),
      };
      const thread = appendAssistantMessage(workspace, facts.threadKey, facts.context, factMessage);
      send(ws, 'explanation_facts', { ...facts, message: factMessage, thread });
      send(ws, 'agent_state', 'thinking');

      try {
        const refinement = await explanationService.refine(facts, question, thread.messages);
        factMessage.refinement = refinement;
        thread.updatedAt = new Date().toISOString();
        send(ws, 'explanation_result', { requestId: facts.requestId, threadKey: facts.threadKey, refinement, message: factMessage });
      } catch {
        factMessage.fallback = true;
        send(ws, 'explanation_fallback', {
          requestId: facts.requestId,
          threadKey: facts.threadKey,
          message: 'The evidence-based explanation is available, but conversational refinement is currently unavailable.',
        });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
    } catch (error) {
      send(ws, 'explanation_fallback', { message: error.message || 'This context could not be explained.' });
      send(ws, 'agent_state', 'idle');
    }
  };
}
