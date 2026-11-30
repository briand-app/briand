import { config as dotenv } from 'dotenv';
import { loadGatewayConfig } from './gateway-config.js';
dotenv({ path: '.secrets', quiet: true });
dotenv({ path: '.env', quiet: true });
export const config = loadGatewayConfig(process.env);
