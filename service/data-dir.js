// The folder where the service keeps its own state files (device tokens, pairing window, the saved
// network access choice). It is read on every call, so a changed environment is honoured at once.
var path = require('path');

function dataDir() {
    if (process.env.GATEWAY_DIR) return process.env.GATEWAY_DIR;
    if (process.env.BOMBAFLIX_TWEAKS) return path.dirname(process.env.BOMBAFLIX_TWEAKS);
    return process.env.APP_PATH || __dirname;
}

module.exports = { dataDir: dataDir };
