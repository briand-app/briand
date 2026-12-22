import { validateRecord } from './compiled-validators.cjs';
addEventListener('message', (event: MessageEvent) => {
  const { module, path, data } = event.data;
  try {
    postMessage(validateRecord(module, path, data));
  } catch {
    postMessage({ valid: false, errors: ['The module schema could not be validated.'] });
  }
});
