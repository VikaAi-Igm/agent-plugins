// Шим @deepseek-ai/dsh-tools для прогонов вне фреймворка (selftest): defineTool
// здесь — просто тождество, потому что фреймворк навешивает собственную
// компиляцию схем; проверяется код самого плагина, а не обвязка dsh-tools.
// Структуру outSchema (явный additionalProperties на каждом object-узле)
// separately проверяет selftest.mjs — см. проверку «output schema walk».
export function defineTool(def) {
  return def;
}