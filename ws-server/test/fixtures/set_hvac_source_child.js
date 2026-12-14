'use strict';
// Stands in for the forked REST API process: a source change must also
// reach the parent over IPC.
const hvac = require('../../lib/hvac-source');
const db = { getPool: () => ({ execute: async () => [{}] }) };
hvac.setSource(db, 1, process.argv[2] || 'device')
    .then(() => setTimeout(() => process.exit(0), 2000))
    .catch(() => process.exit(1));
