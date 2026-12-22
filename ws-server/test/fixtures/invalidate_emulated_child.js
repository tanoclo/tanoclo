'use strict';
// Stands in for the forked REST API process: clears its cache, which must
// also notify the parent over IPC.
const { invalidateEmulatedDevices } = require('../../lib/emulated-local-replies');
invalidateEmulatedDevices();
setTimeout(() => process.exit(0), 2000);
