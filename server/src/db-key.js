#!/usr/bin/env node
/** Print a new 256-bit key for NOVA_DB_KEY or NOVA_ENCRYPTION_KEY. Keep it safe: losing it loses the data. */
import crypto from 'node:crypto';

console.log(crypto.randomBytes(32).toString('hex'));
