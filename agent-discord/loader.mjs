// Loader hook: подменяет разрешение «@deepseek-ai/dsh-tools»,
// «@deepseek-ai/dsh-credentials» и «@deepseek-ai/dsh-llm» шимами из test-shim/,
// чтобы самопроверка (и live-probe) работали в скретчпад-копированном пакете
// без node_modules. Запуск: node --loader ./loader.mjs selftest.mjs
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const shim = (file) => pathToFileURL(resolvePath(here, 'test-shim', file)).href;

const SHIMS = {
  '@deepseek-ai/dsh-tools': shim('shim-dsh-tools.mjs'),
  '@deepseek-ai/dsh-credentials': shim('shim-dsh-credentials.mjs'),
  '@deepseek-ai/dsh-llm': shim('shim-dsh-llm.mjs'),
};

export async function resolve(specifier, context, nextResolve) {
  if (SHIMS[specifier]) return { url: SHIMS[specifier], shortCircuit: true };
  return nextResolve(specifier, context);
}