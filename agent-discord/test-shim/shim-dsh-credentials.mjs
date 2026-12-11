// Шим @deepseek-ai/dsh-credentials для самопроверки: credentialKey — чистый
// построитель идентификатора записи; саму запись предоставляет стаб
// ctx.credentials.readRecord в selftest.mjs.
export function credentialKey(scope, id) {
  return scope + '/' + id;
}