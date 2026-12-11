// Шим @deepseek-ai/dsh-llm для самопроверки: createUserMessage помечает
// сообщение, чтобы стаб-агент мог убедиться, что followup вызван
// со структурой {content:[{type:'text',text}],source:{kind:'user'}}.
export function createUserMessage(message) {
  return { ...message, __shim: 'dsh-llm' };
}