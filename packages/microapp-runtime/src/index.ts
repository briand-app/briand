import { fileURLToPath } from 'node:url';

export const MICROAPP_TEMPLATE_URL = new URL('../template/', import.meta.url);
export const MICROAPP_TEMPLATE_DIR = fileURLToPath(MICROAPP_TEMPLATE_URL);
