export const GENERAL_ASSISTANT_KEY = 'general';

export function isUntouchedDesignIntake(intake) {
  if (!intake || intake.status !== 'collecting_context') return false;
  const analysisStarted = !!intake.analysis?.id
    || !['', 'not_started'].includes(String(intake.analysis?.status || 'not_started'));
  return !String(intake.title || '').trim()
    && !String(intake.goal || '').trim()
    && !(intake.artifactIds || []).length
    && !(intake.artifacts || []).length
    && !(intake.conversation || []).length
    && !(intake.proposedCases || []).length
    && !analysisStarted;
}

export function assistantConversationLabel(key, entry = {}) {
  if (key === GENERAL_ASSISTANT_KEY) return 'General QA';
  if (entry.label) return String(entry.label).slice(0, 80);
  if (key.startsWith('intake:')) return 'New test design';
  if (key.startsWith('session:')) return 'Test design';
  if (key.startsWith('plan:')) return 'Test plan';
  if (key.startsWith('run:')) return 'Execution result';
  if (key.startsWith('insight:')) return 'Quality insight';
  return 'QA conversation';
}

export function orderedAssistantConversations(entries = {}, activeKey = GENERAL_ASSISTANT_KEY) {
  const normalized = Object.entries(entries).map(([key, entry]) => ({
    key,
    ...entry,
    label: assistantConversationLabel(key, entry),
  }));
  const general = normalized.find(item => item.key === GENERAL_ASSISTANT_KEY)
    || { key: GENERAL_ASSISTANT_KEY, type: 'general', label: 'General QA' };
  const contextual = normalized
    .filter(item => item.key !== GENERAL_ASSISTANT_KEY)
    .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  const activeIndex = contextual.findIndex(item => item.key === activeKey);
  if (activeIndex > 0) contextual.unshift(...contextual.splice(activeIndex, 1));
  return [general, ...contextual];
}
