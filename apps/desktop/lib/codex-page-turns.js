'use strict';
// Read-only presentation policy. Explicit final/completion markers are evidence;
// unlabelled assistant text at EOF is never guessed to be a terminal answer.
function recordTime(value) {
  if (typeof value !== 'string' || value.length > 64 ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return;
  const day = value.slice(0, 10);
  const localDay = new Date(day + 'T00:00:00Z');
  const instant = new Date(value);
  if (Number.isFinite(+instant) && Number.isFinite(+localDay) && localDay.toISOString().startsWith(day)) return instant.toISOString();
}
function createTurnReader(emit, policy = {}, saved = {}) {
  const restore = value => value == null ? null : policy.restore ? policy.restore(value) : value;
  let prompt = restore(saved.prompt), mirror = restore(saved.mirror), answer = restore(saved.answer), unknown = restore(saved.unknown);
  let waiting = saved.waiting || false, ambiguous = saved.ambiguous || 0, completedAnswer = restore(saved.completedAnswer);
  let promptTime = saved.promptTime, answerTime = saved.answerTime, unknownTime = saved.unknownTime;
  const check = policy.check || (text => {
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw Object.assign(new Error('MESSAGE_TOO_LARGE'), { code: 'MESSAGE_TOO_LARGE' });
    return text;
  });
  const isText = policy.isText || (text => typeof text === 'string');
  const hasContent = policy.hasContent || (value => isText(value) && value.length > 0);
  const merge = policy.merge || ((_a, b) => b);
  const equal = policy.equal || ((a, b) => a === b);
  function publish(role, text, timestamp) {
    emit(timestamp ? { role, text, timestamp } : { role, text });
  }
  function flushPrompt() {
    if (prompt !== null) { publish('user', prompt, promptTime); waiting = true; prompt = null; }
  }
  function complete(text, completed = false, completionTime) {
    flushPrompt();
    const final = isText(text) && text.length ? text : answer || (completed ? unknown : null);
    if (final && !equal(final, completedAnswer)) {
      const origin = equal(final, answer) ? answerTime : equal(final, unknown) ? unknownTime : undefined;
      publish('assistant', check(final), origin || recordTime(completionTime));
      waiting = false;
    } else if (unknown) ambiguous++;
    answer = unknown = null; answerTime = unknownTime = undefined; mirror = null;
    if (completed) { waiting = false; completedAnswer = final; }
  }
  function isSetup(text) {
    if (policy.setup) return policy.setup(text);
    return /^(?:# AGENTS\.md instructions\b|<environment_context>|<INSTRUCTIONS>|<permissions instructions>|<skills_instructions>)/.test(text.trim());
  }
  return {
    checkpoint: () => ({ prompt, mirror, answer, unknown, promptTime, answerTime, unknownTime, waiting, ambiguous, completedAnswer }),
    accept(record) {
      const p = record?.payload;
      if (!p || typeof p !== 'object') return;
      if (record.type === 'event_msg') {
        if (['task_started', 'turn_started'].includes(p.type)) { complete(); completedAnswer = null; return; }
        if (p.type === 'user_message' && hasContent(p.message)) {
          // A response_item immediately preceding its event is a mirror.
          let next = check(p.message);
          let timestamp = recordTime(record.timestamp);
          if (!mirror && equal(prompt, next)) {
            next = merge(prompt, next); timestamp ||= promptTime; prompt = null;
          }
          complete(); completedAnswer = null;
          // Delay publication until the adjacent response mirror can supply attachments.
          prompt = next; promptTime = timestamp; mirror = next; waiting = true; return;
        }
        if (['task_complete', 'turn_complete'].includes(p.type)) complete(p.last_agent_message, true, record.timestamp);
        if (p.type === 'turn_aborted') { flushPrompt(); answer = unknown = null; waiting = false; }
        return;
      }
      if (record.type !== 'response_item' || p.type !== 'message' || !Array.isArray(p.content)) return;
      const text = policy.join ? policy.join(p.content) : p.content.filter(b => ['input_text', 'output_text'].includes(b?.type) && typeof b.text === 'string')
        .map(b => b.text).join('\n\n');
      if (!hasContent(text)) return;
      if (p.role === 'user') {
        if (equal(mirror, text)) {
          if (prompt) {
            prompt = merge(prompt, text);
            promptTime ||= recordTime(record.timestamp);
          }
          mirror = null;
          return;
        }
        if (isSetup(text)) return;
        complete(); completedAnswer = null; prompt = check(text); promptTime = recordTime(record.timestamp); return;
      }
      if (p.role !== 'assistant') return;
      flushPrompt(); mirror = null;
      if (p.phase === 'final_answer' || p.channel === 'final') {
        answer = check(text); answerTime = recordTime(record.timestamp);
      } else if (!p.phase && !p.channel) {
        unknown = check(text); unknownTime = recordTime(record.timestamp);
      }
    },
    discontinuity() {
      // Preserve an already explicit final, but never promote unlabelled text
      // using completion evidence from the other side of an unreadable boundary.
      complete();
      answer = unknown = prompt = mirror = completedAnswer = null;
      waiting = false;
    },
    finish() { complete(); return { waiting, ambiguous }; },
  };
}
module.exports = { createTurnReader };
