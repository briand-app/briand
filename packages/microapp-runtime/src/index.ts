import { fileURLToPath } from 'node:url';

export const MICROAPP_TEMPLATE_DIR = fileURLToPath(new URL('../template/', import.meta.url));
