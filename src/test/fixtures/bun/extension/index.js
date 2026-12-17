const legacy = require('legacy');
const runtime = require('runtime/package.json');
const shared = require('@fixture/shared');

console.log(legacy.version, runtime.version, legacy.shared === shared);
